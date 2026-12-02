import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maybeStartUpdateWorker } from './automatic-updates.mjs';

import { CHARTER_VERSION, GATE_VERSION, LIMITS } from './constants.mjs';
import { loadInstalledReviewPolicy } from './context.mjs';
import { createGateContext, runGate } from './gate.mjs';
import { ACCOUNTS_FILE_VARIABLE, loadAccounts } from './accounts.mjs';
import { recoverStaleReviewResources } from './git.mjs';
import { syncPullRequests } from './github.mjs';
import {
  blockNewProcessLaunches,
  deleteEnvKeys,
  processTreeCleanupFailureCode,
  providerCleanupFailureRecord,
  safetyPauseReason,
  terminateActiveProcesses,
} from './process.mjs';
import {
  acquireDaemonLock,
  clearDaemonError,
  clearGithubFailure,
  claimNextRequest,
  completeRequest,
  hasQueuedRequests,
  pauseGate,
  recordEvent,
  readJson,
  readPause,
  readWatcherGithub,
  readGithubStreak,
  removeStoredJson,
  recoverClaims,
  sleep,
  statePaths,
  writeHeartbeat,
  writeDaemonError,
  writeGithubFailure,
} from './storage.mjs';

export async function loadWatcherPolicy(context) {
  return await loadInstalledReviewPolicy(context.paths);
}

export async function pauseForUnrecoverableProviderTree(
  context,
  error,
  { pause = pauseGate } = {},
) {
  const cleanupCode = processTreeCleanupFailureCode(error);
  if (!cleanupCode) {
    return false;
  }
  await pause(context.paths, safetyPauseReason(cleanupCode),
    { kind: 'provider-cleanup', provider: providerCleanupFailureRecord() });
  return true;
}

export async function runWithHeartbeat(
  context,
  details,
  work,
  {
    write = writeHeartbeat,
    intervalMs = LIMITS.heartbeatMs,
    requireInitialWrite = true,
  } = {},
) {
  const heartbeatDetails = {
    repoRoot: context.repoRoot,
    ownerToken: context.daemonOwnerToken,
    ...details,
    gateVersion: GATE_VERSION,
    charterVersion: CHARTER_VERSION,
    policyDigest: context.policy?.policyDigest,
  };
  try {
    await write(context.paths, heartbeatDetails);
  } catch (error) {
    if (requireInitialWrite) throw error;
  }
  let pendingHeartbeat = null;
  const heartbeat = setInterval(() => {
    if (pendingHeartbeat) return;
    const operation = write(context.paths, heartbeatDetails)
      .catch(() => {})
      .finally(() => {
        if (pendingHeartbeat === operation) pendingHeartbeat = null;
      });
    pendingHeartbeat = operation;
  }, intervalMs);
  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    await pendingHeartbeat;
  }
}

export function detachedWatcherEnvironment(source = process.env) {
  const env = { ...source };
  return scrubLongLivedWatcherEnvironment(env);
}

export function scrubLongLivedWatcherEnvironment(environment = process.env, { platform = process.platform } = {}) {
  return deleteEnvKeys(environment, [
    'ROVE_REVIEW_ALLOW_API_BILLING',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GEMINI_BASE_URL',
    'AGY_ADC_AUTH',
  ], { platform });
}

/**
 * The environment every detached watcher start uses (an install, its
 * rollback, the hook): the accounts file its installation recorded in
 * `watcher-accounts.json`, and no other. Without a record, or with one that
 * cannot be read, the watcher reads the default file, whatever the starting
 * shell names. Synchronous: the start attaches its listeners at once.
 */
export function detachedStartEnvironment(stateRoot, environment = process.env) {
  const env = { ...environment };
  delete env[ACCOUNTS_FILE_VARIABLE];
  if (!stateRoot) return env;
  try {
    const record = JSON.parse(readFileSync(statePaths(stateRoot).watcherAccounts, 'utf8'));
    if (typeof record?.accountsFile === 'string' && path.isAbsolute(record.accountsFile)) env[ACCOUNTS_FILE_VARIABLE] = record.accountsFile;
  } catch {
    // No record, or an unreadable one: the default file.
  }
  return env;
}

export async function startDaemonDetached(
  repoRoot,
  stateRoot,
  { spawnProcess = spawn, environment = process.env } = {},
) {
  const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const args = [cliPath, 'watch', '--daemon', '--repo', repoRoot];
  if (stateRoot) args.push('--state-root', stateRoot);
  const child = spawnProcess(process.execPath, args, {
    cwd: repoRoot,
    env: detachedWatcherEnvironment(detachedStartEnvironment(stateRoot, environment)),
    detached: true,
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return child.pid;
}

export async function waitForWatcherDelay(milliseconds, { signal, shouldStop }) {
  try {
    await sleep(milliseconds, { signal });
  } catch (error) {
    if (!shouldStop()) throw error;
  }
}

export async function pollDaemonStopRequest(
  context,
  stop,
  { read = readJson } = {},
) {
  const request = await read(context.paths.stopRequest).catch(() => null);
  if (
    request?.pid !== process.pid ||
    request?.ownerToken !== context.daemonOwnerToken
  ) return false;
  stop();
  return true;
}

function monitorDaemonStopRequests(context, stop, { intervalMs = 250 } = {}) {
  let pending = null;
  const poll = () => {
    if (pending) return;
    const operation = pollDaemonStopRequest(context, stop)
      .catch(() => false)
      .finally(() => {
        if (pending === operation) pending = null;
      });
    pending = operation;
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

export async function handleRequestFailure(
  context,
  claim,
  error,
  {
    complete = completeRequest,
    record = recordEvent,
    pause = pauseGate,
  } = {},
) {
  const failure = error instanceof Error ? error : new Error(String(error));
  const cleanupCode = processTreeCleanupFailureCode(failure);
  const secondaryErrors = [];
  if (cleanupCode) {
    try {
      await pauseForUnrecoverableProviderTree(context, failure, { pause });
    } catch (pauseError) {
      secondaryErrors.push(`automatic pause failed: ${pauseError?.message || String(pauseError)}`);
    }
  }
  try {
    await complete(context.paths, claim, {
      status: 'error',
      error: failure.message,
      reportId: failure.reportId || null,
    });
  } catch (persistenceError) {
    secondaryErrors.push(`request completion failed: ${persistenceError?.message || String(persistenceError)}`);
  }
  try {
    await record(context.paths, {
      type: 'request-error',
      requestId: claim.request?.id,
      message: failure.message,
    });
  } catch (persistenceError) {
    secondaryErrors.push(`error event persistence failed: ${persistenceError?.message || String(persistenceError)}`);
  }
  if (secondaryErrors.length) {
    failure.message = `${failure.message} Secondary failure(s): ${secondaryErrors.join(' | ')}`;
  }
  if (cleanupCode) throw failure;
  if (secondaryErrors.length) throw failure;
}

async function processOne(context, progress) {
  const claim = await claimNextRequest(context.paths);
  if (!claim) return false;
  return await runWithHeartbeat(
    context,
    { activity: 'review', requestId: claim.request?.id },
    async () => {
      try {
        if (claim.request?.type !== 'gate' || !claim.request.options) {
          throw new Error('Unsupported or malformed review-gate request.');
        }
        const requestContext = await createGateContext(
          claim.request.options.repoRoot || context.repoRoot,
          { stateRoot: context.stateRoot },
        );
        if (requestContext.repository !== context.repository) {
          throw new Error('Queued review checkout does not belong to the daemon repository identity.');
        }
        const result = await runGate({
          ...claim.request.options,
          repoRoot: requestContext.repoRoot,
          stateRoot: context.stateRoot,
          policy: context.policy,
          progress,
          // The watcher's own accounts file, read for each review; the
          // request carries only the author's account digests.
          accounts: await loadAccounts(),
        });
        await completeRequest(context.paths, claim, { status: result.status, result });
      } catch (error) {
        await handleRequestFailure(context, claim, error);
      }
      return true;
    },
  );
}

export async function drainQueuedRequests(
  context,
  progress,
  {
    shouldStop = () => false,
    processRequest = processOne,
    readPaused = readPause,
    heartbeat = writeHeartbeat,
  } = {},
) {
  let paused = await readPaused(context.paths);
  while (!shouldStop() && !paused && await processRequest(context, progress)) {
    await heartbeat(context.paths, {
      repoRoot: context.repoRoot,
      ownerToken: context.daemonOwnerToken,
      gateVersion: GATE_VERSION,
      charterVersion: CHARTER_VERSION,
      policyDigest: context.policy?.policyDigest,
      activity: 'review',
    });
    paused = await readPaused(context.paths);
  }
  return paused;
}

/**
 * The GitHub failure streak after one poll (1.21.2): null after a success, one
 * more failure since the streak's first otherwise. Pure.
 */
export function nextGithubStreak(streak, failed, at = new Date()) {
  if (!failed) return null;
  return streak
    ? { count: streak.count + 1, since: streak.since ?? at.toISOString() }
    : { count: 1, since: at.toISOString() };
}

/**
 * The watcher's GitHub failure streak after one poll (1.21.2). `streak` is
 * undefined until the record is read, null after a success, or the streak;
 * `unread` holds the failures counted while the record could not be read.
 * `onDisk` is what a read at this failed poll found: the record's streak,
 * null for none, or undefined when it could not be read. A success ends both;
 * a failure while the record cannot be read is kept in `unread`, and joins
 * the record's streak once it can be read. Pure.
 */
export function githubStreakAfterPoll({ streak, unread = null }, { failed, onDisk, at = new Date() }) {
  if (!failed) return { streak: null, unread: null };
  let known = streak;
  let pending = unread;
  if (known === undefined && onDisk !== undefined) {
    known = pending
      ? { count: (onDisk?.count ?? 0) + pending.count, since: onDisk?.since ?? pending.since }
      : onDisk;
    pending = null;
  }
  if (known === undefined) return { streak: undefined, unread: nextGithubStreak(pending, true, at) };
  return { streak: nextGithubStreak(known, true, at), unread: null };
}

export async function runWatcher({
  repoRoot = process.cwd(),
  stateRoot,
  once = false,
  github = true,
  progress = () => {},
  syncPulls = syncPullRequests,
  recoverResources = recoverStaleReviewResources,
  recoverQueuedClaims = recoverClaims,
  pause = pauseGate,
  acquireLock = acquireDaemonLock,
} = {}) {
  // A watcher is long-lived even when started manually in the foreground.
  // One-shot API-billing authority must never survive into later reviews.
  scrubLongLivedWatcherEnvironment(process.env);
  const context = await createGateContext(repoRoot, { stateRoot });
  try {
    context.policy = await loadWatcherPolicy(context);
    await clearDaemonError(context.paths);
    const lock = await acquireLock(context.paths, {
      announceOwner: (ownerToken) => writeHeartbeat(context.paths, {
        repoRoot: context.repoRoot,
        ownerToken,
        gateVersion: GATE_VERSION,
        charterVersion: CHARTER_VERSION,
        policyDigest: context.policy.policyDigest,
      }),
    });
    if (!lock) return { alreadyRunning: true, stateRoot: context.stateRoot };
    context.daemonOwnerToken = lock.ownerToken;
    if (lock.replaced) {
      await recordEvent(context.paths, { type: 'restart-lock-replaced', previousLockPid: lock.replaced.pid, lastHeartbeatAt: lock.replaced.lastHeartbeatAt }).catch(() => {});
    }

    let stopped = false;
    let nextGithubAt = 0;
    let githubBackoffMs = LIMITS.githubPollMs;
    // The GitHub failure streak this watcher counts: read from disk at its
    // first failed poll, null after a success (1.21.2).
    let githubStreak;
    // Failures counted while the record could not be read (1.21.2).
    let githubUnread = null;
    let watcherBackoffMs = LIMITS.queuePollMs;
    let watcherDelayDetails = { activity: 'idle' };
    let stopTermination = null;
    let releaseProcessLaunchBlock = null;
    const stopController = new AbortController();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      stopController.abort(new Error('Shared review watcher stopping.'));
      releaseProcessLaunchBlock = blockNewProcessLaunches();
      stopTermination = terminateActiveProcesses();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const stopMonitoring = monitorDaemonStopRequests(context, stop);

    try {
      const recoverState = async () => {
        await recoverResources(context.repoRoot);
        await recoverQueuedClaims(context.paths);
      };
      // An owner that announced itself keeps its heartbeat fresh while it
      // recovers: a stale one would let `recover` remove this live lock.
      if (lock.replaced) {
        await runWithHeartbeat(context, { activity: 'recovering' }, recoverState);
      } else {
        await recoverState();
      }
      do {
        try {
          await writeHeartbeat(context.paths, {
            repoRoot: context.repoRoot,
            ownerToken: context.daemonOwnerToken,
            gateVersion: GATE_VERSION,
            charterVersion: CHARTER_VERSION,
            policyDigest: context.policy.policyDigest,
          });
          if (!once) await maybeStartUpdateWorker(context).catch(() => {});
          const paused = await drainQueuedRequests(context, progress, {
            shouldStop: () => stopped,
          });
          if (paused) {
            await writeHeartbeat(context.paths, {
              repoRoot: context.repoRoot,
              ownerToken: context.daemonOwnerToken,
              gateVersion: GATE_VERSION,
              charterVersion: CHARTER_VERSION,
              policyDigest: context.policy.policyDigest,
              activity: 'paused',
            });
          } else if (github && Date.now() >= nextGithubAt && await readWatcherGithub(context.paths)) {
            // The poll's outcome and the next poll's time are settled before
            // anything is recorded, and the records are best effort: storage
            // that fails can neither turn this outcome into another nor move
            // the schedule (1.21.2).
            let pollFailed = false;
            let pollError;
            try {
              await runWithHeartbeat(
                context,
                { activity: 'github-review' },
                () => syncPulls({
                  context,
                  // A pull request's author account is not known here.
                  runGate: async (options) => runGate({ ...options, policy: context.policy, accounts: await loadAccounts() }),
                  progress,
                  shouldStop: () => stopped,
                  shouldYield: async () => (
                    !await readWatcherGithub(context.paths) ||
                    Boolean(await readPause(context.paths)) ||
                    await hasQueuedRequests(context.paths)
                  ),
                }),
              );
            } catch (error) {
              // A rejection without a reason is a failure too.
              pollFailed = true;
              pollError = error ?? new Error('The GitHub poll failed without a reason.');
            }
            githubBackoffMs = pollFailed
              ? Math.min(githubBackoffMs * 2, LIMITS.githubMaxBackoffMs)
              : LIMITS.githubPollMs;
            nextGithubAt = Date.now() + githubBackoffMs;
            // The watcher keeps the failure streak itself and writes the whole
            // record each time: a failure whose record could not be written
            // still counts in the next write, and a record a success could
            // not remove is replaced, not added to, by the next failure.
            // A record the watcher cannot read is left as it is, read again at
            // the next failed poll, and the failures meanwhile join its streak
            // once it can be read (githubStreakAfterPoll).
            const pollAt = new Date();
            const onDisk = pollFailed && githubStreak === undefined ? await readGithubStreak(context.paths) : undefined;
            ({ streak: githubStreak, unread: githubUnread } = githubStreakAfterPoll(
              { streak: githubStreak, unread: githubUnread },
              { failed: pollFailed, onDisk, at: pollAt },
            ));
            if (pollFailed) {
              await recordEvent(context.paths, {
                type: 'github-error',
                message: pollError?.message || String(pollError),
              }).catch(() => {});
              if (githubStreak !== undefined) {
                await writeGithubFailure(context.paths, pollError, githubStreak, pollAt).catch(() => {});
              }
              progress(`GitHub watcher error; retrying in ${Math.round(githubBackoffMs / 1000)}s: ${pollError?.message || String(pollError)}`);
            } else {
              await clearGithubFailure(context.paths).catch(() => {});
            }
          }
          watcherBackoffMs = LIMITS.queuePollMs;
          watcherDelayDetails = { activity: paused ? 'paused' : 'idle' };
        } catch (error) {
          if (once) throw error;
          const message = (error?.message || String(error)).slice(0, 2000);
          watcherBackoffMs = Math.min(
            Math.max(LIMITS.queuePollMs, watcherBackoffMs * 2),
            LIMITS.githubMaxBackoffMs,
          );
          await recordEvent(context.paths, {
            type: 'watcher-loop-error',
            message,
          }).catch(() => {});
          await writeHeartbeat(context.paths, {
            repoRoot: context.repoRoot,
            ownerToken: context.daemonOwnerToken,
            gateVersion: GATE_VERSION,
            charterVersion: CHARTER_VERSION,
            policyDigest: context.policy.policyDigest,
            activity: 'error',
            error: message,
          }).catch(() => {});
          watcherDelayDetails = { activity: 'error', error: message };
          progress(`Shared review watcher loop error; retrying in ${Math.round(watcherBackoffMs / 1000)}s: ${message}`);
        }
        if (!once && !stopped) {
          await runWithHeartbeat(
            context,
            watcherDelayDetails,
            () => waitForWatcherDelay(watcherBackoffMs, {
              signal: stopController.signal,
              shouldStop: () => stopped,
            }),
            { requireInitialWrite: false },
          );
        }
      } while (!once && !stopped);
      return { alreadyRunning: false, stopped, stateRoot: context.stateRoot };
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      await stopMonitoring();
      await stopTermination;
      try {
        await Promise.all([
          removeStoredJson(context.paths.heartbeat),
          removeStoredJson(context.paths.stopRequest),
        ]);
      } finally {
        try {
          await lock.release();
        } finally {
          releaseProcessLaunchBlock?.();
        }
      }
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    await pauseForUnrecoverableProviderTree(context, failure, { pause }).catch((pauseError) => {
      failure.message = `${failure.message} Automatic pause also failed: ${pauseError?.message || String(pauseError)}`;
    });
    await writeDaemonError(context.paths, failure).catch(() => {});
    throw failure;
  }
}
