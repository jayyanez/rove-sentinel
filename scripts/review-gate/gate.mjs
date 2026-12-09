import { access } from 'node:fs/promises';
import path from 'node:path';
import { acquireReviewLease } from './maintenance.mjs';

import {
  createContextBundle,
  loadInstalledReviewPolicy,
  readOpenBugBriefs,
  reviewPolicySnapshot,
} from './context.mjs';
import {
  changedFiles,
  createDetachedWorktree,
  currentBranch,
  diffStats,
  excludedReviewFiles,
  findRepoRoot,
  inferAuthor,
  isAncestor,
  mergeBase,
  primaryRemote,
  readPatch,
  recoverStaleReviewResources,
  resolveCommit,
  resolveHeadSnapshot,
  runGit,
} from './git.mjs';
import { buildPrStructuralDigest, buildReferenceMapData } from './refmap.mjs';
import { checkoutPathPatterns, runDeterministicLanes, withCheckoutPaths } from './lint.mjs';
import {
  canonicalChangedPath,
  describePriorBlocker,
  isIncompleteReview,
  normalizeReviewerResult,
  promptSafe,
  runCoordinator,
  runHypothesisReviewer,
  runIntegrationReviewer,
  runReviewer,
  runScout,
  runShardReviewer,
} from './providers.mjs';
import {
  newProcessLaunchesBlocked,
  processTreeCleanupFailureCode,
  providerCleanupFailureDetail,
  providerCleanupFailureLatched,
  resetProviderCleanupLatch,
} from './process.mjs';
import { detectSubscriptions, providerHoldRefusal } from './subscriptions.mjs';
import {
  PROVIDERS,
  formatProviderMode,
  isExplicitProviderSubset,
  modelSettings,
  prefersCodexPeer,
  selectProviders,
  validateModelClients,
} from './modelSettings.mjs';
import { formatReviewOverride, resolveBranchOverride } from './overrides.mjs';
import {
  USAGE_LIMIT_HALT_CODE,
  clearProviderHolds,
  describeProviderHold,
  isProviderFailure,
  isProviderUsageLimit,
  markProviderFailure,
  formatProviderFallback,
  heldProviders,
  readProviderHolds,
  recordProviderHolds,
  providerHoldRecord,
} from './usageLimits.mjs';
import { classifyRisk, reviewPlan } from './risk.mjs';
import {
  accountHoldOf,
  accountOverrideRefusal,
  accountsProviderHold,
  checkedRequesterAccounts,
  clearAccountHolds,
  describeAccountHold,
  formatAccounts,
  markAccountsUsed,
  rankAccounts,
  readAccountState,
  recordAccountHolds,
} from './accounts.mjs';
import {
  metadataOnlySections, partitionShards, renameMapFor, renamedPaths, shardCountFor, shardPartShards, splitPatchByFile,
} from './shards.mjs';
import { deferCommand } from './dispositions.mjs';
import {
  allowanceFloor,
  allowanceModels,
  citedWindow,
  currentReadings,
  describeAllowance,
  formatAllowance,
  isLowAllowance,
  leaveOutLowAllowance,
  lowAllowanceRecord,
  subscriptionAllowance,
} from './allowance.mjs';
import { LIMITS } from './constants.mjs';
import {
  carriedFinding,
  renameTargetFor,
  advisoryFindings,
  applyConvergencePolicy,
  blockingFindings,
  convergenceLineage,
  findingKey,
  lateDiscoveriesConsumed,
  settledFindings,
  undisposedAdvisories,
} from './convergence.mjs';
import {
  acquireDispositionLock,
  attestationIdentity,
  ensureState,
  hashText,
  normalizeRepositoryIdentity,
  readAttestation,
  readBranchOverride,
  readDispositions,
  readBranchReviews,
  readLineageReviews,
  readReport,
  readShardCheckpoint,
  recordDisposition,
  removeDisposition,
  recordLineageReview,
  removeAttestation,
  removeBranchOverride,
  removeOutcome,
  removeShardCheckpoint,
  stateRootFor,
  writeAttestation,
  writeBranchOverride,
  writeReport,
  writeShardCheckpoint,
} from './storage.mjs';

export const providerTreeCleanupFailureCode = processTreeCleanupFailureCode;
// An adjudication batch not run because its round had already stopped.
const ADJUDICATION_SKIPPED = 'ADJUDICATION_SKIPPED';

export function describeReviewerFailures(settled, reviewers) {
  return settled.flatMap((result, roleIndex) => result.status === 'rejected'
    ? [`${reviewers[roleIndex] || 'unknown'} reviewer role ${roleIndex}: ${result.reason?.message || String(result.reason)}`]
    : []);
}

/**
 * Why a launch is being skipped, naming the process whose cleanup failure
 * latched the fence: the generic refusal alone hid the cause (PR #519).
 */
export function launchFenceReason(kind) {
  const detail = providerCleanupFailureDetail();
  if (detail) return `${kind} launch skipped: a provider cleanup failure is active (${detail}).`;
  if (newProcessLaunchesBlocked()) return `${kind} launch skipped: the watcher is stopping and new process launches are blocked.`;
  return `${kind} launch skipped: a process-launch fence or provider cleanup failure is active.`;
}

/**
 * A provider that reported its usage limit, or work not started because one
 * did, is not retried: the same subscription would refuse again.
 */
export function stopsOnUsageLimit(error) {
  return isProviderUsageLimit(error) || error?.code === USAGE_LIMIT_HALT_CODE;
}

/**
 * Retry wrapper for provider calls (scout, coordinator, reviewers): one
 * retry, EXCEPT after a provider-tree cleanup failure — retrying would
 * launch another provider process on top of an unverified tree, and a
 * successful retry would erase the only evidence of that tree (§5 fence).
 */
export async function runProviderWithOneRetry(task) {
  const fenced = () => (newProcessLaunchesBlocked() || providerCleanupFailureLatched()
    ? {
        status: 'rejected',
        reason: new Error(launchFenceReason('Provider')),
        retried: false,
      }
    : null);
  // The scout and the adjudication batches queue behind shards in the shared
  // pool, so a sibling may have latched a cleanup failure — or shutdown may
  // have raised the launch fence — before this task gets its slot. Check at
  // launch and again before the retry, exactly like the reviewer waves.
  const blockedBefore = fenced();
  if (blockedBefore) return blockedBefore;
  try {
    return { status: 'fulfilled', value: await task(), retried: false };
  } catch (first) {
    if (processTreeCleanupFailureCode(first)) {
      return { status: 'rejected', reason: first, retried: false };
    }
    if (fenced() || stopsOnUsageLimit(first)) return { status: 'rejected', reason: first, retried: false };
    try {
      return { status: 'fulfilled', value: await task(), retried: true };
    } catch (second) {
      return { status: 'rejected', reason: second, retried: true };
    }
  }
}

/**
 * A shared launch pool (v1.8.0). The scout, the shard wave, the hypothesis
 * wave, and the adjudication batches all draw from ONE bounded set of
 * provider slots, so running them concurrently never bursts past
 * `providerConcurrency` subprocesses however the waves overlap.
 */
export function createLaunchPool(concurrency = LIMITS.providerConcurrency) {
  const size = Math.max(1, concurrency);
  let active = 0;
  const waiters = [];
  const acquire = () => new Promise((resolve) => {
    if (active < size) {
      active += 1;
      resolve();
    } else {
      waiters.push(resolve);
    }
  });
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  };
  return {
    async run(task) {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

/**
 * Run async task thunks with at most `concurrency` in flight. Order of
 * results matches the input order. A caller may pass a shared pool so
 * several waves share one bound.
 */
export async function mapWithConcurrency(tasks, worker, concurrency = LIMITS.providerConcurrency, { pool } = {}) {
  const launch = pool || createLaunchPool(concurrency);
  return await Promise.all(tasks.map((task, index) => launch.run(() => worker(task, index))));
}

export async function settleReviewersWithRetry(tasks, {
  concurrency = LIMITS.providerConcurrency,
  pool,
  // Whether a failed first attempt gets the same task again. A caller that
  // retries another way (the shard wave) declines here and is told so.
  shouldRetry = () => true,
  // Told each task's final result as soon as it is known (1.13.0), so its
  // candidates can go to adjudication while the other tasks still run.
  onSettled = () => {},
} = {}) {
  // One retry total (charter: "retried once" — two attempts, never three),
  // and a provider-tree cleanup failure halts NEW launches instead of
  // retrying: an unverified process tree must not accumulate more provider
  // processes (§5 safety fence).
  let halted = false;
  return await mapWithConcurrency(tasks, async (task, index) => {
    const result = await settleOne(task, index);
    onSettled(result, index);
    return result;
  }, concurrency, { pool });

  async function settleOne(task, index) {
    if (halted) {
      return {
        status: 'rejected',
        // Name the process whose cleanup failure halted the lanes (the latch
        // kept it); the generic line hid the cause from every queued reviewer.
        reason: new Error(providerCleanupFailureDetail()
          ? launchFenceReason('Reviewer')
          : 'Reviewer launch halted after a provider process-tree cleanup failure.'),
        retried: false,
      };
    }
    // During watcher shutdown the process-launch fence is up: drain queued
    // lanes instead of spawning tasks that would each fail (and retry)
    // against the block. The cleanup latch closes the race where a cleanup
    // failure has occurred but its rejection has not yet reached any lane's
    // catch (and therefore the local halt flag).
    if (newProcessLaunchesBlocked() || providerCleanupFailureLatched()) {
      return {
        status: 'rejected',
        reason: new Error(launchFenceReason('Reviewer')),
        retried: false,
      };
    }
    try {
      return { status: 'fulfilled', value: await task(), retried: false };
    } catch (first) {
      if (processTreeCleanupFailureCode(first)) {
        halted = true;
        return { status: 'rejected', reason: first, retried: false };
      }
      // A sibling may have tripped the cleanup fence — or shutdown may have
      // raised the launch fence — while this task was in flight: re-check
      // before the retry, or the retry itself launches forbidden provider
      // work.
      if (halted || newProcessLaunchesBlocked() || providerCleanupFailureLatched() || stopsOnUsageLimit(first)) {
        return { status: 'rejected', reason: first, retried: false };
      }
      if (!shouldRetry(first, index)) {
        return { status: 'rejected', reason: first, retried: false, retryDeclined: true };
      }
      try {
        return { status: 'fulfilled', value: await task(), retried: true };
      } catch (second) {
        if (processTreeCleanupFailureCode(second)) halted = true;
        return { status: 'rejected', reason: second, retried: true };
      }
    }
  }
}

/**
 * The shard wave (1.12.0). A shard of several parts whose reviewer reported
 * its review incomplete is not given the same instruction again: its one
 * retry hands the shard over one part per reviewer, each a fresh reviewer
 * that is given a single file to read and so cannot lose a part by reading
 * several in one command. Every part must complete for the shard to count;
 * the parts' candidates are merged under the shard's role. A part reviewer
 * is not retried: the charter's two attempts per hunk hold. Any other
 * failure, and an incomplete shard of one part, gets the ordinary retry.
 */
export async function settleShardWave(shards, runShard, {
  concurrency = LIMITS.providerConcurrency, pool, onSettled = () => {},
} = {}) {
  const parts = shards.map((shard) => shardPartShards(shard));
  // A shard that declined the ordinary retry is handed over part by part as
  // soon as it does (1.13.0), not after the whole wave.
  const partRetries = [];
  const settled = await settleReviewersWithRetry(
    shards.map((shard) => () => runShard(shard)),
    {
      concurrency,
      pool,
      shouldRetry: (error, index) => !(isIncompleteReview(error) && parts[index].length > 1),
      onSettled: (whole, index) => {
        if (!whole.retryDeclined) {
          onSettled(whole, index);
          return;
        }
        partRetries[index] = retryByParts(whole, index).then((final) => {
          onSettled(final, index);
          return final;
        });
      },
    },
  );
  return await Promise.all(settled.map((whole, index) => (whole.retryDeclined ? partRetries[index] : whole)));

  async function retryByParts(whole, index) {
    const settledParts = await settleReviewersWithRetry(
      parts[index].map((part) => () => runShard(part)),
      { concurrency, pool, shouldRetry: () => false },
    );
    const delivery = 'part-by-part';
    const failed = settledParts
      .map((result, partIndex) => ({ result, partIndex }))
      .filter(({ result }) => result.status !== 'fulfilled');
    if (failed.length) {
      // A process-tree cleanup failure keeps its own error: the fail-closed
      // classification the watcher's pause keys on is read from it.
      const cleanup = failed.find(({ result }) => processTreeCleanupFailureCode(result.reason));
      if (cleanup) return { status: 'rejected', reason: cleanup.result.reason, retried: true, delivery };
      const message = (reason) => reason?.message || String(reason);
      const combined = new Error(`${message(whole.reason)} The retry, one part per reviewer, then failed in ${failed.length} of ${settledParts.length} part(s): ${failed.map(({ result, partIndex }) => `part ${partIndex + 1}: ${message(result.reason)}`).join(' | ')}`);
      // The provider's failure only when every attempt failed as the provider's.
      if (isProviderFailure(whole.reason) && failed.every(({ result }) => isProviderFailure(result.reason))) markProviderFailure(combined);
      return {
        status: 'rejected',
        reason: combined,
        retried: true,
        delivery,
      };
    }
    const reviews = settledParts.map((result) => result.value);
    const { provider, roleIndex } = reviews[0];
    return {
      status: 'fulfilled',
      retried: true,
      delivery,
      value: {
        provider,
        roleIndex,
        summary: `Reviewed one part per reviewer (${reviews.length} parts) after the whole-shard review was incomplete. ${reviews.map((review, partIndex) => `Part ${partIndex + 1}: ${String(review.summary ?? '').slice(0, 600)}`).join(' ')}`,
        // Each part numbered its candidates from zero under the same role.
        candidates: reviews.flatMap((review) => review.candidates)
          .map((candidate, position) => ({ ...candidate, id: `${provider}-${roleIndex}-${position}` })),
      },
    };
  }
}

/**
 * What one shard reviewer was assigned, as a digest (1.12.0). A completed
 * review is kept for a rerun of the same identity only under the digest of
 * the same assignment: the same hunks, provider, round, lineage inputs and
 * prior blockers. Charter, lessons, models and versions are bound by the
 * identity the checkpoint is stored under.
 */
export function shardAssignmentDigest({
  shard, provider, round, followUpBaseSha = null, priorBlocking = [], patchDigest, branch = null, author = null, risk = null, prIntent = '', reviewOverrideDigest = null,
}) {
  const blockers = (findings) => (findings || []).map((finding) => [finding.priority, finding.file, finding.title]);
  return hashText(JSON.stringify({
    version: 1,
    index: shard.index,
    kind: shard.kind,
    kinds: shard.kinds ?? null,
    files: shard.files,
    changedLines: shard.changedLines,
    reverify: Boolean(shard.reverify),
    shardPatch: hashText(shard.patch, 64),
    patchDigest,
    provider,
    round,
    followUpBaseSha,
    branch,
    author,
    risk,
    ...(prIntent ? { prIntentDigest: hashText(prIntent, 32) } : {}),
    ...(reviewOverrideDigest ? { reviewOverrideDigest } : {}),
    priorBlocking: blockers(priorBlocking),
    reverifyBlockers: blockers(shard.reverifyBlockers),
    unassignedBlockers: blockers(shard.unassignedBlockers),
  }), 40);
}

/**
 * A kept shard review, validated the way a provider's answer is: anything
 * that would not pass as a fresh answer from this provider reads as absent,
 * and the shard is reviewed again.
 */
export function keptShardReview(entry, provider, roleIndex) {
  const review = entry?.review;
  if (!review || review.provider !== provider) return null;
  try {
    return {
      review: normalizeReviewerResult(
        { summary: review.summary, candidates: review.candidates },
        provider,
        roleIndex,
        { maxCandidates: LIMITS.maxCandidates },
      ),
      completedAt: typeof entry.completedAt === 'string' ? entry.completedAt : null,
      delivery: entry.delivery === 'part-by-part' ? 'part-by-part' : 'whole',
      executions: Array.isArray(entry.executions) ? entry.executions.filter((record) => record && typeof record === 'object') : [],
    };
  } catch {
    return null;
  }
}

/**
 * The fail-closed summary for shards that failed after their retry (1.12.0):
 * what a rerun costs now, and what to do when the same shard fails again —
 * "Rerun the gate" alone was the only advice on a failure no rerun could fix.
 */
export function shardFailureSummary({ failed, kept = 0, repeated = [] }) {
  const hours = Math.round(LIMITS.shardCheckpointMaxAgeMs / (60 * 60 * 1000));
  return [
    `${failed} shard reviewer(s) failed after retry, leaving their hunks unreviewed; the gate failed closed.`,
    kept
      ? `Rerun the gate: the ${kept} shard review(s) that completed are kept for this exact base, head and policy for ${hours} hours, so only the failed shard(s) are reviewed again.`
      : 'Rerun the gate.',
    repeated.length
      ? `Shard(s) ${repeated.map((entry) => entry.shard).join(', ')} failed in ${Math.max(...repeated.map((entry) => entry.runs))} consecutive runs of this head, so another rerun alone is unlikely to pass.`
      : 'If the same shard fails again, another rerun alone is unlikely to pass.',
    "Read that reviewer's account below: it says which read failed. A timeout or a provider error: check the provider's CLI (rove-sentinel doctor) and try again later. A shard part that keeps coming back truncated is an engine limit: move the shard's largest file, named below, into a change of its own so the rest can pass. A required context read (charter, lessons, briefs) that keeps failing fails every shard the same way, and splitting the change does not help. Report either with this report (docs/troubleshooting.md).",
  ].join(' ');
}

/** A failed shard as the fail-closed error names it: size, largest file, history. */
function describeFailedShard(shard, provider, reason, runs) {
  const kb = (text) => `${Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 1024))} KB`;
  const largest = splitPatchByFile(shard.patch)
    .reduce((best, section) => (!best || section.text.length > best.text.length ? section : best), null);
  const facts = [
    shard.files.join(', '),
    `${shardPartShards(shard).length} part(s), ${kb(shard.patch)}`,
    ...(largest && shard.files.length > 1 ? [`largest: ${largest.file} ${kb(largest.text)}`] : []),
    ...(runs > 1 ? [`failed in ${runs} consecutive runs of this head`] : []),
  ];
  return `shard ${shard.index + 1}, ${provider} shard reviewer role ${shard.index} (${facts.join('; ')}): ${reason?.message || String(reason)}`;
}

/**
 * First provider-tree cleanup failure among settled reviewer results, if any.
 * The gate must fail closed on it even when sibling reviewers succeeded:
 * completing the review would leave unverified provider processes behind
 * without pausing automatic work.
 */
export function reviewerCleanupFailure(settled) {
  for (const result of settled) {
    if (result.status !== 'rejected') continue;
    const code = processTreeCleanupFailureCode(result.reason);
    if (code) return { code, reason: result.reason };
  }
  return null;
}

/**
 * Adjudication is skipped only when there is nothing to adjudicate, or when
 * a follow-up round carries P3 candidates alone: a follow-up's P2 candidate
 * IS adjudicated (v1.8.0) — the two unadjudicated cheap-follow-up P2s of the
 * 2026-09-01 audit both became CodeRabbit actionables.
 */
export function shouldSkipCoordinator(candidates, { followUp = false, priorBlocking = [] } = {}) {
  if (!candidates.length) return true;
  if (!followUp) return false;
  // A re-reported prior blocker is adjudicated whatever priority its reviewer
  // gave it: as an unadjudicated P3 advisory it would leave the blocking
  // lineage without anyone deciding it is fixed (1.11.2).
  const priorKeys = new Set(priorBlocking.map((finding) => findingKey(finding)));
  return candidates.every((candidate) => candidate.priority === 'P3' && !priorKeys.has(findingKey(candidate)));
}

/** Split candidates into fresh-context adjudication batches. */
export function adjudicationBatches(candidates, size = LIMITS.coordinatorBatchSize) {
  const batches = [];
  for (let index = 0; index < candidates.length; index += size) {
    batches.push(candidates.slice(index, index + size));
  }
  return batches;
}

function advisoryFromCandidate(candidate, reason) {
  return {
    candidate_id: candidate.id,
    title: candidate.title,
    priority: candidate.priority,
    file: candidate.file,
    line: candidate.line,
    disposition: 'advisory',
    reason,
    scenario: candidate.scenario,
    proposed_test: candidate.proposed_test,
    enforcement: 'advisory',
    adjudicatedDisposition: 'unadjudicated',
    advisoryReason: reason,
    requiresDisposition: false,
    findingKey: findingKey(candidate),
  };
}

export async function createGateContext(repoRootInput = process.cwd(), options = {}) {
  const repoRoot = await findRepoRoot(repoRootInput);
  const { name: remoteName, url: remote } = await primaryRemote(repoRoot, options.remoteName);
  const repository = normalizeRepositoryIdentity(remote, repoRoot);
  const stateRoot = options.stateRoot || stateRootFor(repository);
  const paths = await ensureState(stateRoot);
  return { repoRoot, remote, remoteName, repository, stateRoot, paths };
}

/**
 * `priorBlocking`: the blockers a follow-up round re-verifies. A reviewer
 * that could not settle one reports it again, often with low confidence; it
 * still reaches adjudication, because the gate reads an omitted blocker as
 * fixed and an unverified one must not vanish under the confidence floor
 * (1.11.2).
 */
export function cleanCandidates(reviews, { priorBlocking = [] } = {}) {
  const priorKeys = new Set(priorBlocking.map((finding) => findingKey(finding)));
  const qualifying = reviews
    .flatMap((review) => review.candidates)
    .filter((candidate) => candidate.confidence >= LIMITS.candidateConfidenceFloor || priorKeys.has(findingKey(candidate)));
  // Independent reviewers frequently converge on the same defect. Merging is
  // a deterministic IDENTITY merge, never a judgment call, so the key is the
  // full identity — file, integer line, priority, AND normalized title.
  // Same-location candidates with different titles may be distinct defects
  // and all reach adjudication. The survivor is the highest-confidence
  // candidate kept WHOLE (id, category, scenario, evidence, test all from
  // the same reviewer — never a stitched hybrid), annotated with how many
  // reviewers corroborated it.
  const byKey = new Map();
  const candidates = [];
  for (const candidate of qualifying) {
    const key = candidateIdentityKey(candidate);
    const existingIndex = key === null ? -1 : (byKey.has(key) ? byKey.get(key) : -1);
    if (existingIndex === -1) {
      if (key !== null) byKey.set(key, candidates.length);
      candidates.push({ ...candidate, corroboratingReviewers: 1 });
      continue;
    }
    const existing = candidates[existingIndex];
    const corroboratingReviewers = existing.corroboratingReviewers + 1;
    candidates[existingIndex] = candidate.confidence > existing.confidence
      ? { ...candidate, corroboratingReviewers }
      : { ...existing, corroboratingReviewers };
  }
  if (candidates.length > LIMITS.maxCandidates) {
    throw new Error(`Independent reviewers produced ${candidates.length} qualifying candidates; the bounded adjudication limit is ${LIMITS.maxCandidates}. The gate refuses to drop candidates or attest an incomplete review.`);
  }
  return candidates;
}

/**
 * The candidates `cleanCandidates` holds back under the confidence floor
 * (1.13.0), as a bounded report record. They are evidence for recall
 * analysis only: nothing here is adjudicated, enforced or shown as a finding.
 */
export function lowConfidenceCandidates(reviews, {
  priorBlocking = [], max = LIMITS.maxReportedLowConfidence,
} = {}) {
  const priorKeys = new Set(priorBlocking.map((finding) => findingKey(finding)));
  const held = reviews
    .flatMap((review) => review.candidates)
    .filter((candidate) => candidate.confidence < LIMITS.candidateConfidenceFloor && !priorKeys.has(findingKey(candidate)))
    .sort((a, b) => b.confidence - a.confidence || String(a.id).localeCompare(String(b.id)));
  return {
    total: held.length,
    candidates: held.slice(0, Math.max(0, max)).map((candidate) => ({
      id: candidate.id,
      provider: candidate.provider,
      title: candidate.title,
      priority: candidate.priority,
      confidence: candidate.confidence,
      category: candidate.category,
      file: candidate.file,
      line: candidate.line,
      scenario: String(candidate.scenario ?? '').slice(0, 600),
    })),
  };
}

/**
 * The candidates one round may adjudicate (1.14.0): 50, or four per shard
 * when a large change has more shards, at most 200. A round past it fails
 * closed rather than dropping candidates.
 */
export function roundCandidateBound(shardCount) {
  return Math.min(LIMITS.maxRoundCandidates, Math.max(LIMITS.maxCandidates, 4 * Math.max(0, shardCount)));
}

/**
 * The identity two reviewers' candidates must share to be merged: file,
 * integer line, priority and normalized title (see cleanCandidates). A
 * candidate without a file or an integer line is never merged.
 */
export function candidateIdentityKey(candidate) {
  const normalizedTitle = String(candidate.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return Number.isInteger(candidate.line) && typeof candidate.file === 'string'
    ? `${candidate.file}\0${candidate.line}\0${candidate.priority}\0${normalizedTitle}`
    : null;
}

/**
 * Whether two distinct candidates likely refer to the same underlying defect
 * (same file within `lineWindow` lines, or same file sharing >= 2 significant
 * title tokens). Used to group related candidates into the same adjudication
 * batch and surface real multi-reviewer corroboration.
 */
export function areCandidatesRelated(a, b, { lineWindow = LIMITS.proximityLineWindow } = {}) {
  if (!a || !b || !a.file || a.file !== b.file) return false;
  if (Number.isInteger(a.line) && Number.isInteger(b.line) && Math.abs(a.line - b.line) <= lineWindow) {
    return true;
  }
  const tokens = (text) => new Set(
    String(text || '').toLowerCase().split(/[^a-z0-9_]+/).filter((word) => word.length >= 4),
  );
  const left = tokens(a.title);
  const right = tokens(b.title);
  let overlap = 0;
  for (const word of left) {
    if (right.has(word)) overlap += 1;
    if (overlap >= 2) return true;
  }
  return false;
}

/**
 * Partition scout hypotheses evenly into at most `maxGroups` cross-file
 * integration reviewer batches so large hypothesis waves run in 1-2 CLI
 * processes instead of spawning one full CLI per hypothesis.
 */
export function groupHypotheses(hypotheses, maxGroups = LIMITS.maxIntegrationReviewers) {
  const list = Array.isArray(hypotheses) ? hypotheses : [];
  if (!list.length) return [];
  const count = Math.max(1, Math.min(maxGroups, list.length));
  const groups = Array.from({ length: count }, () => []);
  list.forEach((hypothesis, index) => groups[index % count].push(hypothesis));
  return groups.filter((group) => group.length > 0);
}

/**
 * Reconcile explicit `prior_blocker_verdicts` returned by a follow-up shard
 * reviewer against the prior blockers assigned to that shard. Any assigned
 * blocker marked `still_present` or `unverified` — or omitted from the
 * reviewer's verdict array — is mechanically ensured a candidate entry so it
 * always reaches adjudication instead of vanishing silently.
 */
export function reconcilePriorBlockerVerdicts(review, assignedBlockers = []) {
  if (!review || !Array.isArray(review.prior_blocker_verdicts) || !assignedBlockers.length) return review;
  const candidateKeys = new Set((review.candidates || []).map((candidate) => findingKey(candidate)));
  // Group all verdicts by canonical blocker identity so duplicate or
  // conflicting verdicts for the same blocker can never clear it via last-wins.
  const verdictsByKey = new Map();
  for (const verdict of review.prior_blocker_verdicts) {
    const key = findingKey(verdict);
    if (!verdictsByKey.has(key)) verdictsByKey.set(key, []);
    verdictsByKey.get(key).push(verdict);
  }
  const extra = [];
  for (const blocker of assignedBlockers) {
    const key = findingKey(blocker);
    if (candidateKeys.has(key)) continue;
    const verdicts = verdictsByKey.get(key) || [];
    const single = verdicts.length === 1 ? verdicts[0] : null;
    const evidence = typeof single?.evidence === 'string' ? single.evidence.trim() : '';
    if (single?.status === 'fixed' && evidence.length > 0) continue;
    const reason = verdicts.length === 0
      ? 'Follow-up reviewer omitted this assigned prior blocker from prior_blocker_verdicts; mechanically re-queued for adjudication.'
      : verdicts.length > 1
        ? `Follow-up reviewer returned ${verdicts.length} conflicting/duplicate prior_blocker_verdicts for this blocker (${verdicts.map((v) => v.status).join(', ')}); mechanically re-queued for adjudication.`
        : single.status === 'fixed'
          ? 'Follow-up reviewer marked assigned prior blocker "fixed" without concrete evidence; mechanically re-queued for adjudication.'
          : `Follow-up reviewer marked assigned prior blocker "${single.status}": ${evidence || '(no evidence provided)'}`;
    extra.push({
      id: `${review.provider}-${review.roleIndex}-reverify-${extra.length}`,
      provider: review.provider,
      roleIndex: review.roleIndex,
      title: blocker.title,
      priority: blocker.priority || 'P2',
      confidence: 100,
      category: 'prior-blocker-reverification',
      file: blocker.file,
      line: Number.isInteger(blocker.line) && blocker.line >= 1 ? blocker.line : null,
      scenario: blocker.scenario || 'Prior blocking finding carried from the previous reviewed head.',
      evidence: reason,
      proposed_test: 'Verify the prior blocker is fixed at head.',
    });
    candidateKeys.add(key);
  }
  return extra.length ? { ...review, candidates: [...review.candidates, ...extra] } : review;
}

/**
 * Adjudication that starts while the reviewers still run (1.13.0). It used
 * to wait for the last shard and hypothesis, then adjudicate everything:
 * on this repository that tail was the longest stage of a review. Each
 * completed review's candidates join the stream as it settles, with the same
 * floor, identity merge and bound as cleanCandidates; a full batch goes to a
 * fresh adjudicator at once, and what remains when every reviewer has
 * settled goes in smaller batches, so the tail is short.
 *
 * A candidate already sent cannot be replaced by a higher-confidence
 * duplicate that arrives later; the duplicate only adds to its
 * corroboration. In a follow-up round a P3 candidate that is not a prior
 * blocker waits: if nothing else needs adjudication, all of them stay
 * unadjudicated advisories, exactly as before. `stop` ends dispatching (a
 * round that will fail closed); `drain` waits for what was sent.
 */
export function createAdjudicationStream({
  dispatch,
  canonicalize = async (review) => review,
  priorBlocking = [],
  followUp = false,
  batchSize = LIMITS.coordinatorBatchSize,
  tailBatchSize = LIMITS.coordinatorTailBatchSize,
  maxCandidates = LIMITS.maxCandidates,
  onDispatch = () => {},
}) {
  const priorKeys = new Set(priorBlocking.map((finding) => findingKey(finding)));
  const entries = [];
  const byKey = new Map();
  const pending = [];
  const held = [];
  const sent = [];
  let forced = !followUp;
  let overflow = false;
  let stopped = false;
  let queue = Promise.resolve();
  const needsAdjudication = (candidate) => !followUp || candidate.priority !== 'P3' || priorKeys.has(findingKey(candidate));
  const send = (list) => {
    if (!list.length) return;
    const batchIndex = sent.length;
    const batch = list.map((entry) => {
      entry.dispatched = true;
      return entry.candidate;
    });
    sent.push(Promise.resolve(dispatch(batch, batchIndex)).then((settled) => ({ batch, settled })));
    onDispatch(batch, batchIndex);
  };
  const flushFull = () => {
    while (!stopped && !overflow && pending.length >= batchSize) send(pending.splice(0, batchSize));
  };
  const accept = (review) => {
    for (const candidate of review.candidates) {
      if (!(candidate.confidence >= LIMITS.candidateConfidenceFloor || priorKeys.has(findingKey(candidate)))) continue;
      const key = candidateIdentityKey(candidate);
      const existing = key === null ? null : byKey.get(key);
      if (existing) {
        existing.corroborating += 1;
        existing.candidate = !existing.dispatched && candidate.confidence > existing.candidate.confidence
          ? { ...candidate, corroboratingReviewers: existing.corroborating }
          : { ...existing.candidate, corroboratingReviewers: existing.corroborating };
        continue;
      }
      // Proximity/title corroboration across independent reviewers: keep both
      // candidates so distinct bugs on adjacent lines are never dropped, but
      // annotate related ids/providers so the adjudicator sees corroboration
      // and can consolidate exact duplicates cleanly.
      const relatedIds = [];
      for (const prior of entries) {
        const differentReviewer = prior.candidate.provider !== candidate.provider || prior.candidate.roleIndex !== candidate.roleIndex;
        if (differentReviewer && areCandidatesRelated(prior.candidate, candidate)) {
          relatedIds.push(prior.candidate.id);
          if (!prior.dispatched) {
            const list = Array.isArray(prior.candidate.relatedCandidates) ? prior.candidate.relatedCandidates : [];
            if (!list.includes(candidate.id)) {
              prior.candidate = { ...prior.candidate, relatedCandidates: [...list, candidate.id] };
            }
          }
        }
      }
      const entry = {
        candidate: {
          ...candidate,
          corroboratingReviewers: 1,
          ...(relatedIds.length ? { relatedCandidates: relatedIds } : {}),
        },
        corroborating: 1,
        dispatched: false,
      };
      entries.push(entry);
      if (key !== null) byKey.set(key, entry);
      if (entries.length > maxCandidates) {
        overflow = true;
        continue;
      }
      if (needsAdjudication(entry.candidate)) forced = true;
      (needsAdjudication(entry.candidate) || forced ? pending : held).push(entry);
    }
    if (forced && held.length) pending.push(...held.splice(0));
    flushFull();
  };
  const settledBatches = async () => {
    const results = await Promise.all(sent);
    return results;
  };
  // A review that cannot be read (a canonicalization failure) is kept as an
  // error for the caller of `candidates` or `finish`; a draining caller that
  // is already failing closed keeps its own error.
  let streamError = null;
  const rethrow = () => {
    if (streamError) throw streamError;
  };
  return {
    add(review) {
      queue = queue.then(async () => {
        if (streamError || !Array.isArray(review?.candidates)) return;
        accept(await canonicalize(review));
      }).catch((error) => {
        streamError ??= error;
      });
      return queue;
    },
    stop() {
      stopped = true;
    },
    /** Whether nothing more may be adjudicated: stopped, or past the bound. */
    get halted() {
      return stopped || overflow;
    },
    /** Wait for every batch sent; returns them with their settled results. */
    async drain() {
      await queue;
      return await settledBatches();
    },
    /** Every candidate in arrival order, after the floor and the merge. */
    async candidates() {
      await queue;
      rethrow();
      return { candidates: entries.map((entry) => entry.candidate), overflow, count: entries.length };
    },
    /**
     * Send what remains in tail batches (grouped by file so related candidates
     * land in the same batch for clean consolidation) and wait for every batch.
     */
    async finish() {
      await queue;
      rethrow();
      if (!overflow && !stopped && forced) {
        const rest = pending.splice(0);
        // Cluster same-file candidates adjacent while preserving first-seen file order.
        const byFile = new Map();
        for (const entry of rest) {
          const file = entry.candidate.file || '';
          if (!byFile.has(file)) byFile.set(file, []);
          byFile.get(file).push(entry);
        }
        const grouped = [...byFile.values()].flat();
        const size = Math.max(1, tailBatchSize);
        for (let index = 0; index < grouped.length; index += size) send(grouped.slice(index, index + size));
      }
      return await settledBatches();
    },
  };
}

function assertAdjudicationCoverage(candidates, adjudication) {
  const expected = new Set(candidates.map((candidate) => candidate.id));
  const actual = new Set();
  for (const finding of adjudication.findings) {
    if (!expected.has(finding.candidate_id)) {
      throw new Error(`Coordinator returned unknown candidate_id ${finding.candidate_id}.`);
    }
    if (actual.has(finding.candidate_id)) {
      throw new Error(`Coordinator returned duplicate candidate_id ${finding.candidate_id}.`);
    }
    actual.add(finding.candidate_id);
  }
  const missing = [...expected].filter((id) => !actual.has(id));
  if (missing.length) throw new Error(`Coordinator omitted candidate_id(s): ${missing.join(', ')}.`);
}

/**
 * For a follow-up round, pick the reviewed lineage head (pass OR fail) the
 * incremental diff should be taken from: an ancestor of the current head
 * whose report still exists, and among several the closest one. Returns null
 * when no reviewed head is a usable ancestor (e.g. after a rebase) — the
 * head then receives a full review.
 */
export async function selectFollowUpBase(repoRoot, priorReviews, headSha, {
  countCommits = async (from, to) => Number(await runGit(repoRoot, [
    'rev-list', '--count', `${from}..${to}`,
  ])),
  ancestorCheck = (ancestor, descendant) => isAncestor(repoRoot, ancestor, descendant),
  // The lineage record alone is not proof that the head was reviewed: the
  // report is the review. A pruned or missing report escalates to a full
  // review rather than granting a reduced plan on a record's word.
  reviewCheck = async () => true,
} = {}) {
  let best = null;
  for (const review of priorReviews) {
    const passHead = typeof review === 'string' ? review : review.headSha;
    if (passHead === headSha) continue;
    try {
      if (!(await reviewCheck(review))) continue;
      if (!(await ancestorCheck(passHead, headSha))) continue;
      const distance = await countCommits(passHead, headSha);
      if (!Number.isFinite(distance)) continue;
      if (!best || distance < best.distance) best = { passHead, distance };
    } catch {
      continue;
    }
  }
  return best?.passHead ?? null;
}

/**
 * Persist an error report best-effort and ALWAYS return the fail-closed
 * error carrying its classification. A failed report write must never
 * replace the error — losing a process-tree cleanup code there would stop
 * the watcher's mandatory pause, letting later runs launch more providers
 * on top of an unverified tree (§5 fence).
 */
export async function buildFailClosedError({ paths, baseReport, summary, errors, code = null, extra = {} }) {
  let report = null;
  let persistError = null;
  try {
    report = await writeReport(paths, {
      ...baseReport,
      status: 'error',
      summary,
      errors,
      ...extra,
    });
  } catch (error) {
    persistError = error;
  }
  const detail = [
    ...errors,
    ...(persistError ? [`Report persistence also failed: ${persistError.message || String(persistError)}`] : []),
  ].join(' | ');
  const wrapped = new Error(`${summary} ${detail}`);
  wrapped.reportId = report?.id ?? null;
  if (code) wrapped.code = code;
  return wrapped;
}

function reportBase({ identity, branch, author, risk, riskReasons, files, excludedFiles, metadataOnlyFiles = [], stats, plan }) {
  return {
    schemaVersion: 2,
    createdAt: new Date().toISOString(),
    identity,
    branch,
    author,
    risk,
    riskReasons,
    files,
    excludedFiles,
    metadataOnlyFiles,
    stats,
    plan,
  };
}

export async function reconcileCleanupFailure({
  cleanupErrors,
  operationError,
  completedResult,
  revokePass,
}) {
  if (!cleanupErrors.length) return;
  const messages = cleanupErrors.map((error) => error?.message || String(error));
  const detail = messages.join(' | ');
  const cleanupCode = cleanupErrors
    .map(providerTreeCleanupFailureCode)
    .find((code) => code === 'ORPHANED_PROCESS_TREE') ||
    cleanupErrors.map(providerTreeCleanupFailureCode).find(Boolean) ||
    null;
  if (operationError) {
    operationError.message = `${operationError.message} Cleanup also failed: ${detail}`;
    if (cleanupCode && !providerTreeCleanupFailureCode(operationError)) {
      operationError.code = cleanupCode;
    }
    return;
  }
  if (completedResult && completedResult.status !== 'pass') {
    completedResult.cleanupErrors = messages;
    completedResult.summary = `${completedResult.summary} Temporary resource cleanup also failed: ${detail}`;
    // The detail names local folders; a pull request comment says only that
    // it happened (1.21.2). The detail stays in the gate's output and the
    // watcher's outcome record (the report was written before cleanup).
    if (typeof completedResult.publicSummary === 'string') {
      completedResult.publicSummary = `${completedResult.publicSummary} Temporary resource cleanup also failed; the detail stays on the reviewing machine.`;
    }
    if (cleanupCode) {
      const cleanupError = new Error(`Review result was preserved but process-tree cleanup could not be verified: ${detail}`);
      cleanupError.code = cleanupCode;
      cleanupError.reportId = completedResult.reportId ?? null;
      cleanupError.completedResult = completedResult;
      throw cleanupError;
    }
    return;
  }
  await revokePass();
  const cleanupError = new Error(`Review completed but temporary resource cleanup failed: ${detail}`);
  if (cleanupCode) cleanupError.code = cleanupCode;
  cleanupError.reportId = completedResult?.reportId ?? null;
  cleanupError.completedResult = completedResult ?? null;
  throw cleanupError;
}

/** Stage telemetry (v1.8.0): where the wall clock of a review actually goes. */
export function createStageClock() {
  const stages = [];
  return {
    async time(name, task) {
      const startedAt = Date.now();
      try {
        return await task();
      } finally {
        stages.push({ name, startedAt: new Date(startedAt).toISOString(), ms: Date.now() - startedAt });
      }
    },
    /** A stage whose start and end are not one call (streamed adjudication). */
    record(name, startedAt, ms) {
      stages.push({ name, startedAt: new Date(startedAt).toISOString(), ms });
    },
    snapshot() {
      return stages.map((stage) => ({ ...stage }));
    },
  };
}

/**
 * Follow-up shards (v1.8.0): the incremental diff, plus a re-verification
 * shard for every prior-blocker file the increment does not touch, built
 * from that file's full-branch hunks — a blocker outside the increment must
 * still be handed to a reviewer, or a persisting defect silently vanishes
 * from enforcement (gate self-review).
 */
export function followUpShards({
  followUpPatch, patch, incrementFiles, priorBlocking, maxShards, excludedFiles = [], scriptPaths = [], couplings = [],
}) {
  const bound = Math.max(1, maxShards);
  const fullSections = splitPatchByFile(patch);
  const renamedTo = new Map([...renamedPaths(patch), ...renamedPaths(followUpPatch)]);
  const textualIncrement = new Set(splitPatchByFile(followUpPatch)
    .filter((section) => !section.metadataReason)
    .map((section) => section.file));
  const covered = new Set((incrementFiles || []).filter((file) => textualIncrement.has(file)));
  const uncovered = [...new Set((priorBlocking || [])
    .map((finding) => String(finding.file || ''))
    .map((file) => (renamedTo.has(file) ? renamedTo.get(file) : file))
    .filter((file) => file && !covered.has(file)))];
  const sections = uncovered.length
    ? fullSections.filter((section) => uncovered.includes(section.file))
    : [];
  if (!sections.length) return partitionShards(followUpPatch, { maxShards: bound, excludedFiles, scriptPaths, couplings });
  const incremental = partitionShards(followUpPatch, { maxShards: Math.max(1, bound - 1), excludedFiles, scriptPaths, couplings });
  const reverifyPatch = `${sections.map((section) => section.text).join('\n')}\n`;
  const reverify = partitionShards(reverifyPatch, {
    maxShards: Math.max(1, bound - incremental.length), excludedFiles, scriptPaths, couplings,
  }).map((shard) => ({ ...shard, reverify: true }));
  return [...incremental, ...reverify].map((shard, index) => ({ ...shard, index }));
}

// A recorded deferral removes a prior blocker from the set — except a P0/P1
// (a P2 deferred earlier and re-adjudicated up keeps its key), which no
// deferral can soften and which must reach carriedFinding's always-blocking
// rule.
export function priorBlockingFromReviews(reviews, deferrals) {
  const byKey = new Map();
  for (const review of reviews) {
    for (const finding of review.blockingFindings || []) {
      if (!finding?.key) continue;
      const alwaysBlocking = finding.priority === 'P0' || finding.priority === 'P1';
      if (!alwaysBlocking && deferrals.has(finding.key)) continue;
      byKey.set(finding.key, finding);
    }
  }
  return byKey;
}

const SETTLE_DISPOSITIONS = new Set(['verified', 'dismissed', 'advisory']);

/**
 * Whether this run may settle from its head's own recorded round at all
 * (1.21.1): never under `--force`, never on a restart after a provider or
 * account failure, never for a skipped change, and only when the head's
 * record is a FAIL. Pure.
 */
export function settleAllowed({ force = false, providerFallback = null, accountFallback = null, risk, ownRecord }) {
  return !force && !providerFallback && !accountFallback && risk !== 'skip'
    && ownRecord?.status === 'fail' && typeof ownRecord.reportId === 'string';
}

/**
 * Whether a recorded deferral would follow a rename of this head: a fresh
 * round re-records it under the new path before it enforces anything, which
 * settling does not do, so such a head is reviewed. The rule is the fresh
 * round's own (renameTargetFor), given which recorded files exist at the
 * head. Pure.
 */
export function deferralsFollowRenames(deferrals, renamedTo, { existingFiles = new Set() } = {}) {
  if (!(renamedTo instanceof Map) || renamedTo.size === 0) return false;
  return [...(deferrals?.values?.() ?? [])].some((record) => renameTargetFor(
    record, renamedTo, { currentFileExists: existingFiles.has(record?.file) },
  ) !== null);
}

/** The recorded files a head holds, read from Git objects (no checkout). */
async function filesAtHead(repoRoot, headSha, files) {
  const present = new Set();
  for (const file of new Set(files.filter((entry) => typeof entry === 'string' && entry))) {
    const result = await runGit(repoRoot, ['cat-file', '-e', `${headSha}:${file}`], { allowFailure: true, result: true })
      .catch(() => null);
    if (result?.code === 0) present.add(file);
  }
  return present;
}

/**
 * The lane result a restart inherits, only when it ran under this run's
 * exact identity (repository, base, head, policy digest and versions): a
 * restart reloads the installed policy, which an install may have replaced
 * meanwhile, and lanes run under another policy are not this round's. Pure.
 */
export function handedLanesFor(inherited, identity) {
  if (!inherited || typeof inherited !== 'object' || !inherited.identity || !identity) return null;
  return Object.entries(identity).every(([key, value]) => inherited.identity[key] === value) ? inherited : null;
}

/** Each lane that ran, as the local report names it: its own note. */
export function laneNotesOf(lanes) {
  return lanes.filter((lane) => lane.status !== 'skipped').map((lane) => `${lane.lane}: ${lane.note}`);
}

/**
 * Each lane that ran, as a pull request comment names it (1.21.2): a lane
 * that finished keeps its note, the counts Sentinel writes itself; any
 * other names only its status, since its note can quote a tool's output or
 * a local path. The local report keeps every note. Pure.
 */
export function publicLaneNotes(lanes) {
  return lanes.filter((lane) => lane.status !== 'skipped')
    .map((lane) => `${lane.lane}: ${lane.status === 'ok' ? lane.note : String(lane.status)}`);
}

/** The round a settling run names: the one that ran reviewers (1.21.1). */
function settledFromOf(source) {
  return source.settledFrom?.reportId
    ? { reportId: source.settledFrom.reportId, reviewedAt: source.settledFrom.reviewedAt ?? null }
    : { reportId: source.id, reviewedAt: source.createdAt ?? null };
}

/**
 * Why a stored report cannot settle this rerun of its head, or null when it
 * can (1.21.1): a FAIL of this exact identity, branch, author and risk,
 * classified as this rerun classifies it (the same round and follow-up
 * base), whose findings are well formed, and which read the intent this
 * rerun states, if it states one. It is reviewed again, as
 * before, when a finding waits for native evidence (the evidence a rerun
 * brings is weighed by a fresh adjudication), when a deferral it applied is
 * no longer recorded (without its record the finding would block again), or
 * when a recorded deferral follows a renamed file. Pure.
 */
export function settleSourceMismatch(report, {
  identity, branch, author, risk, round, followUpBaseSha, deferrals = new Map(), prIntentDigest = null, pendingRenames = false, reviewOverrideDigest = null,
}) {
  if (!report || typeof report !== 'object') return 'no report';
  if (report.status !== 'fail') return `its status is ${report.status}`;
  for (const [key, expected] of Object.entries(identity || {})) {
    if (report.identity?.[key] !== expected) return `its ${key} differs`;
  }
  if ((report.branch ?? null) !== (branch ?? null)) return 'its branch differs';
  if (report.author !== author) return 'its author differs';
  if (report.risk !== risk) return 'its risk differs';
  if ((report.reviewOverrideDigest ?? null) !== (reviewOverrideDigest ?? null)) {
    return 'its temporary provider/model override differs';
  }
  // A rerun that states no intent (as the printed defer command does) settles;
  // one that states another intent than the round read is reviewed with it.
  if (prIntentDigest && (report.prIntentDigest ?? null) !== prIntentDigest) return 'the rerun states another intent';
  if ((report.round ?? report.convergence?.round) !== round) return 'its round differs';
  if ((report.followUpBaseSha ?? null) !== (followUpBaseSha ?? null)) return 'its follow-up base differs';
  if (!Array.isArray(report.findings) || !report.findings.length) return 'it carries no findings';
  if (report.findings.some((finding) => finding?.disposition === 'needs_native_evidence')) return 'a finding waits for native evidence';
  const malformed = report.findings.some((finding) => !finding || typeof finding !== 'object'
    || typeof finding.title !== 'string' || typeof finding.file !== 'string'
    || !/^P[0-3]$/.test(String(finding.priority)) || !SETTLE_DISPOSITIONS.has(finding.disposition));
  if (malformed) return 'a finding is malformed';
  if (report.findings.some((finding) => finding.deferral && !deferrals.has(finding.findingKey || findingKey(finding)))) {
    return 'a deferral it applied is no longer recorded';
  }
  return pendingRenames ? 'a recorded deferral follows a renamed file' : null;
}

// Which provider and account reviewed is the settled round's, never this
// rerun's selection: no provider runs here.
const REVIEW_EVIDENCE_FIELDS = ['providerFallback', 'accounts', 'accountFallbacks', 'allowance', 'reviewOverride', 'reviewOverrideDigest'];

/** The report fields of a settling run, before its outcome (1.21.1). */
function settleReportBase({
  source, identity, branch, author, risk, files, excludedFiles, metadataOnlyFiles, stats, reviewPolicy, effectiveConfig, round,
  followUpBaseSha, priorBlocking, deferrals, lateDiscoveriesUsed, repairRoundsUsed,
}) {
  return {
    ...reportBase({
      identity, branch, author, risk: risk.level, riskReasons: risk.reasons, files, excludedFiles, metadataOnlyFiles, stats, plan: source.plan ?? null,
    }),
    // The intent the reviewers read (a rerun settles only when it states none
    // or the same), so a later rerun is compared with it.
    ...(source.prIntentDigest ? { prIntentDigest: source.prIntentDigest } : {}),
    convergence: {
      round,
      followUpBaseSha,
      repairRoundsUsed,
      repairRoundBudget: LIMITS.lineageRepairRoundBudget,
      priorBlockingFindings: priorBlocking.size,
      lateDiscoveriesUsed,
      lateDiscoveryQuota: LIMITS.lateDiscoveryBlockingQuota,
      deferrals: deferrals.size,
    },
    providerSelection: Array.isArray(source.providerSelection) ? source.providerSelection : [],
    providerSelectionVerified: source.providerSelectionVerified ?? false,
    modelDiversity: source.modelDiversity ?? 'no-model-review',
    modelSettings: source.modelSettings ?? modelSettings(effectiveConfig ?? reviewPolicy.config),
    ...Object.fromEntries(REVIEW_EVIDENCE_FIELDS.filter((field) => source[field]).map((field) => [field, source[field]])),
  };
}

/**
 * Settle an unchanged head from the round that reviewed it (1.21.1). No
 * provider is selected or launched: that round's verdicts stand, the
 * decisions recorded since apply (settledFindings, from the one snapshot of
 * them eligibility was checked against, checked again after the lanes), and
 * the deterministic lanes run again and are enforced as a fresh round
 * enforces them. It returns `{ result }`, or `{ fallbackLanes }` when a lane
 * with hits in the round cannot run to completion or an applied deferral was
 * removed meanwhile: the head is then reviewed afresh, and that review, and
 * any restart of it after a provider or account failure under the same
 * installed policy, enforces the lane
 * result this run already has, with the time the lanes took, instead of
 * running the lanes again (a partial lane need not report the same hits
 * twice). The result is a completed round of its
 * own: a report, the lineage record (whose budgets the same head neither
 * grows nor refunds), and an attestation when nothing blocks.
 */
async function settleFromReport(settle) {
  const {
    context, source, sourceRecord, identity, lineage, headSha, baseSha, files, patch, followUpPatch, incrementFiles,
    reviewPolicy, deterministicLanes, progress, round, followUpBaseSha, priorBlocking, deferrals,
    lateDiscoveriesUsed, repairRoundsUsed, risk,
  } = settle;
  // A chain of settling runs names the round that reviewed, never a run
  // that launched no reviewer.
  const settledFrom = settledFromOf(source);
  progress(`Settling ${headSha.slice(0, 12)} from report ${settledFrom.reportId}, which reviewed this exact head, base, policy and intent: the deterministic lanes run again, and no reviewer runs if every lane that had hits finishes and the deferrals it applies are still recorded (gate --force reviews the head afresh).`);
  const baseReport = settleReportBase(settle);
  const clock = createStageClock();
  const worktree = await createDetachedWorktree(context.repoRoot, headSha);
  let operationError;
  let completedResult;
  try {
    // A lane finding names the review folder rove-review-XXXXXX, the same every round (1.21.3).
    const checkoutPatterns = checkoutPathPatterns(worktree.checkout);
    const lanesSettled = await clock.time('deterministic-lanes', () => deterministicLanes({
      config: reviewPolicy.config,
      checkout: worktree.checkout,
      repoRoot: context.repoRoot,
      files,
      patch,
      baseSha,
      stateRoot: context.stateRoot,
    })).then((value) => withCheckoutPaths(value, checkoutPatterns))
      .then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }));
    if (lanesSettled.status === 'rejected') {
      const laneCode = processTreeCleanupFailureCode(lanesSettled.reason) || null;
      throw await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: laneCode
          ? 'A deterministic lane process tree could not be verifiably cleaned up; the gate failed closed.'
          : 'A deterministic lane failed unexpectedly; the gate failed closed.',
        errors: [lanesSettled.reason?.message || String(lanesSettled.reason)],
        code: laneCode,
      });
    }
    const lanes = lanesSettled.value || { lanes: [], findings: [] };
    // The fresh hits replace the round's only when every lane that had hits
    // in it ran to completion. A lane that is unavailable, timed out, failed
    // or was skipped cannot say which of its hits remain: the head is then
    // reviewed afresh, as a round with partial lanes always was.
    const completed = new Set(lanes.lanes.filter((lane) => lane.status === 'ok').map((lane) => lane.lane));
    const unrechecked = [...new Set((source.findings || [])
      .filter((finding) => finding?.adjudicatedDisposition === 'deterministic' && !completed.has(finding.source))
      .map((finding) => String(finding.source || 'a lane')))];
    // What a fresh review takes over when this settlement cannot stand: the
    // lanes' result and the time they took.
    const laneStage = clock.snapshot().find((stage) => stage.name === 'deterministic-lanes');
    // The identity they ran under travels with them: a restart that reloads
    // another installed policy runs the lanes again (handedLanesFor).
    const fallbackLanes = { value: lanes, startedAt: laneStage?.startedAt ?? null, ms: laneStage?.ms ?? 0, identity: { ...identity } };
    if (unrechecked.length) {
      progress(`${unrechecked.join(', ')} could not recheck the round's hits; ${headSha.slice(0, 12)} is reviewed afresh.`);
      return { fallbackLanes };
    }
    // The lanes' hits are classified exactly as the settled round classified
    // them: the same round, increment, prior blockers and budgets.
    const renamedTo = renameMapFor(patch, followUpPatch);
    const priorBlockingKeys = new Set(round === 'follow-up'
      ? [...priorBlocking.values()].map((finding) => findingKey(
        renamedTo.has(finding.file) ? { ...finding, file: renamedTo.get(finding.file) } : finding,
      ))
      : []);
    const enforcedFindings = [
      ...settledFindings(source.findings, deferrals),
      ...applyConvergencePolicy(lanes.findings, {
        round,
        incrementFiles: incrementFiles ? new Set(incrementFiles) : null,
        priorBlockingKeys,
        deferrals,
        lateDiscoveriesUsed,
        repairRoundsUsed,
        p3Mode: reviewPolicy.config.p3Mode ?? 'require-disposition',
      }),
    ];
    // Every deferral this run applies must still be recorded once the lanes
    // are done (a disposition write prunes the shared records): otherwise
    // the head is reviewed afresh rather than attested on a decision the
    // push check would not find.
    const recorded = await readDispositions(context.paths, lineage);
    if (enforcedFindings.some((finding) => finding.deferral && !recorded.has(finding.findingKey || findingKey(finding)))) {
      progress(`A deferral this settlement applied is no longer recorded; ${headSha.slice(0, 12)} is reviewed afresh.`);
      return { fallbackLanes };
    }
    const verified = blockingFindings(enforcedFindings);
    const advisories = advisoryFindings(enforcedFindings);
    const dismissed = enforcedFindings.filter((finding) => finding.disposition === 'dismissed');
    const status = verified.length ? 'fail' : 'pass';
    const pending = undisposedAdvisories(enforcedFindings, recorded);
    const summaryWith = (laneNotes) => [
      `Settled from report ${settledFrom.reportId}, the round that reviewed this exact head, base, policy and intent${settledFrom.reviewedAt ? ` (${settledFrom.reviewedAt})` : ''}: no reviewer ran, its verdicts stand and the deferrals recorded since apply.`,
      advisories.length
        ? `${advisories.length} lower-severity finding(s) remain visible as non-blocking advisories under the bounded-convergence policy${pending.length ? `; ${pending.length} of them need a fix or a recorded deferral before this head can be pushed` : ''}.`
        : '',
      laneNotes.length ? `Deterministic lanes — ${laneNotes.join('; ')}.` : '',
    ].filter(Boolean).join(' ');
    const summary = summaryWith(laneNotesOf(lanes.lanes));
    const publicSummary = summaryWith(publicLaneNotes(lanes.lanes));
    // A late-discovery round the head spent stays spent, even when the
    // deferral now makes that finding an advisory.
    const resultConvergence = {
      ...baseReport.convergence,
      lateDiscoveriesUsed: Math.max(
        lateDiscoveriesUsed + lateDiscoveriesConsumed(enforcedFindings),
        Number.isInteger(sourceRecord?.lateDiscoveries) ? sourceRecord.lateDiscoveries : 0,
      ),
      blockingReasons: verified.map((finding) => finding.blockingReason),
      undisposedAdvisories: pending.length,
    };
    const providerExecutions = (Array.isArray(source.providerExecutions) ? source.providerExecutions : [])
      .filter((record) => record && typeof record === 'object')
      .map((record) => ({ ...record, reused: true }));
    const shards = (Array.isArray(source.shards) ? source.shards : [])
      .filter((shard) => shard && typeof shard === 'object')
      .map((shard) => ({ ...shard, reused: true, reviewedAt: shard.reviewedAt ?? settledFrom.reviewedAt }));
    const report = await writeReport(context.paths, {
      ...baseReport,
      providerExecutions,
      settledFrom,
      convergence: resultConvergence,
      status,
      summary,
      publicSummary,
      round,
      followUpBaseSha,
      shards,
      deterministicLanes: lanes.lanes,
      stages: clock.snapshot(),
      reviewerSummaries: Array.isArray(source.reviewerSummaries) ? source.reviewerSummaries : [],
      errors: Array.isArray(source.errors) ? source.errors : [],
      findings: enforcedFindings,
      lowConfidenceCandidates: source.lowConfidenceCandidates ?? null,
      actionableCount: verified.length,
      advisoryCount: advisories.length,
      nativeEvidence: null,
    });
    // The same head's record is replaced, never added: its reviewed-head
    // count and late discoveries are what the settled round left them.
    await recordLineageReview(context.paths, lineage, {
      headSha,
      reportId: report.id,
      status,
      blockingFindings: verified.map((finding) => ({
        key: finding.findingKey || findingKey(finding),
        title: finding.title,
        file: finding.file,
        priority: finding.priority,
        line: finding.line ?? null,
        scenario: finding.scenario ?? '',
      })),
      lateDiscoveries: resultConvergence.lateDiscoveriesUsed,
      reviewedHeads: repairRoundsUsed + 1,
    });
    if (status !== 'pass') {
      completedResult = { ...report, reportId: report.id };
      return { result: completedResult };
    }
    const reviewers = [...new Set(providerExecutions.map((record) => record.provider).filter((provider) => PROVIDERS.includes(provider)))];
    completedResult = await writeAttestation(context.paths, identity, {
      risk: risk.level,
      mode: advisories.length ? 'reviewed-with-advisories' : 'reviewed',
      round,
      summary,
      publicSummary,
      providers: reviewers.length ? reviewers : [...new Set(source.plan?.reviewers ?? [])],
      providerExecutions,
      modelDiversity: baseReport.modelDiversity,
      ...Object.fromEntries(REVIEW_EVIDENCE_FIELDS.filter((field) => baseReport[field]).map((field) => [field, baseReport[field]])),
      reportId: report.id,
      settledFrom,
      providerSelection: baseReport.providerSelection,
      modelSettings: baseReport.modelSettings,
      lineage,
      followUpBaseSha,
      shards,
      findings: advisories,
      dismissedFindings: dismissed,
      actionableCount: 0,
      advisoryCount: advisories.length,
      convergence: resultConvergence,
      stages: report.stages,
      deterministicLanes: lanes.lanes,
      nativeEvidence: null,
    });
    return { result: completedResult };
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    try {
      await worktree.cleanup();
    } catch (error) {
      cleanupErrors.push(error);
    }
    await reconcileCleanupFailure({
      cleanupErrors,
      operationError,
      completedResult,
      revokePass: () => removeAttestation(context.paths, identity),
    });
  }
}

export async function runGate(options = {}) {
  const context = await createGateContext(options.repoRoot || process.cwd(), { stateRoot: options.stateRoot });
  const release = await acquireReviewLease(context.paths);
  try { return await runGateWithProviderFallback(context.paths, options); }
  finally { await release(); }
}

/** A short, single-line account of why a provider failed. */
function shortReason(reason, max = 160) {
  const text = String(reason?.message || reason || 'unknown error').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The restarts after a provider failed (owner's decisions), under the lease
 * the caller holds. A round that failed closed because a provider's work
 * failed after its retry (any cause), or because a provider reported its
 * usage limit (no retry), was failed closed with its own report. The review
 * then starts again from scratch (no kept shard review):
 *
 * - with another eligible account of that provider, when the review chose
 *   one of the user's review accounts for it and another one is usable
 *   (docs/plans/review-accounts.md), under any requirement: the account is
 *   held, left out for the rest of the review, and the switch recorded;
 * - otherwise, under `providers: "auto"` only, ONCE, with the providers that
 *   remain: the dropped provider (or its account) is held out of later
 *   `auto` reviews for a while, and the report and the attestation say which
 *   provider was dropped and why.
 *
 * Every restart leaves out one more account, or the provider, so a review
 * runs at most one round per configured account plus the one provider
 * fallback. It never restarts after a process-tree cleanup failure or with
 * the launch fence up, for an error that is not a provider's (Git, a
 * deterministic lane, the gate itself), when the round's veto was set, or
 * when no provider remains; an explicit requirement never drops a provider.
 */
async function runGateWithProviderFallback(paths, options) {
  const progress = options.progress ?? (() => {});
  let providerFallback = null;
  const excluded = {};
  const switches = [];
  // Set by the first round that fails: the commits and branch it resolved.
  let target = null;
  // Set by the first round that fails after a settlement fell through, and
  // replaced by a later round that ran the lanes again under a newly
  // installed policy: the lane result a restart of the same identity
  // enforces (1.21.1).
  let inheritedLanes = null;
  for (let round = 0; ; round += 1) {
    try {
      return await runGateWithLease({
        ...options,
        ...(target ? { base: target.base, head: target.head, branch: target.branch } : {}),
        inheritedLanes,
        providerFallback,
        accountFallback: switches.length || Object.keys(excluded).length
          ? { excluded: { ...excluded }, switches: [...switches] } : null,
      });
    } catch (error) {
      const failures = Array.isArray(error?.providerFailures) ? error.providerFailures : [];
      if (!failures.length) throw error;
      if (processTreeCleanupFailureCode(error) || providerCleanupFailureLatched() || newProcessLaunchesBlocked()) throw error;
      // A guard past the structural bound above; never reached by design.
      if (round > LIMITS.maxAccountsPerProvider * PROVIDERS.length + 1) throw error;
      const failed = [...new Set(failures.map((failure) => failure.provider))];
      // Without the target it reviewed, no restart could be the same review.
      if (!error.reviewTarget?.head) throw error;
      target ??= error.reviewTarget;
      // The newest result wins: a round that ran the lanes again under a
      // newly installed policy hands over its own (handedLanesFor still
      // checks each restart's identity).
      inheritedLanes = error.settledLanes ?? inheritedLanes;
      const chosen = error.accountSelection ?? {};
      // The round that just failed chose the account an earlier switch went to.
      for (const entry of switches) if (entry.to === undefined && chosen[entry.provider]) entry.to = chosen[entry.provider];
      const switching = failed.filter((provider) => chosen[provider] && error.accountAlternatives?.[provider]?.length);
      const dropped = failed.filter((provider) => !switching.includes(provider));
      // A provider this round left out for its allowance (1.24.0) is not
      // gone: the restart reads the allowances again and reviews with it when
      // the provider that replaced it is the one that failed.
      const preflight = error.allowancePreflight ?? { low: [], leftOut: [], author: null, read: false };
      let remaining = [...(error.providerSelection ?? []), ...preflight.leftOut];
      if (dropped.length) {
        if (error.providerMode !== 'auto') throw error;
        if (providerFallback) {
          error.message = `${error.message} The review had already restarted once without ${providerFallback.dropped.join(' and ')}; it does not restart again.`;
          throw error;
        }
        remaining = remaining.filter((provider) => !dropped.includes(provider));
        if (!remaining.length) {
          error.message = `${error.message} No other selected provider remains, so the review cannot restart.`;
          throw error;
        }
      }
      // The restart detects its providers and reads their allowances again,
      // so when this round met a low provider the restart's own choice is
      // not known once this round read an allowance: the progress line
      // then names no provider set.
      const rechosen = preflight.read === true;
      // A usage limit outranks a failure of the same provider: it has a reset.
      const failureOf = (provider) => failures.find((failure) => failure.provider === provider && failure.reason === 'usage-limit')
        ?? failures.find((failure) => failure.provider === provider);
      const recorded = error.providerHoldRecords ?? {};
      const holds = Object.fromEntries(failed.map((provider) => [provider, recorded[provider] ?? providerHoldRecord(failureOf(provider))]));
      // A usage limit was recorded with the round; a failure is recorded only
      // now, when the review falls back without that provider or account.
      const newlyFailed = failed.filter((provider) => holds[provider].reason === 'provider-failure');
      const providerFailed = newlyFailed.filter((provider) => !chosen[provider]);
      const accountFailed = newlyFailed.filter((provider) => chosen[provider]);
      if (providerFailed.length) {
        const written = await recordProviderHolds(paths, providerFailed.map((provider) => failureOf(provider))).catch(() => null);
        for (const provider of providerFailed) if (written?.[provider]) holds[provider] = written[provider];
      }
      if (accountFailed.length) {
        const written = await recordAccountHolds(paths, accountFailed.map((provider) => ({ ...failureOf(provider), label: chosen[provider] }))).catch(() => null);
        for (const provider of accountFailed) holds[provider] = accountHoldOf(written, provider, chosen[provider]) ?? holds[provider];
      }
      // An account this review fell back from is not chosen again in it.
      for (const provider of failed) if (chosen[provider]) excluded[provider] = [...(excluded[provider] ?? []), chosen[provider]];
      // Nothing of the discarded round is kept for a later review either.
      if (error.reviewIdentity) await removeShardCheckpoint(paths, error.reviewIdentity).catch(() => {});
      const subject = (provider) => (chosen[provider] ? `${provider} account "${chosen[provider]}"` : provider);
      const why = (provider) => (holds[provider].reason === 'usage-limit'
        ? `${subject(provider)} usage limit reached (retry after ${holds[provider].retryAfter})`
        : `${subject(provider)} failed${failureOf(provider).retried ? ' twice' : ''} (${shortReason(failureOf(provider).message)})`);
      for (const provider of switching) {
        progress(`${why(provider)}; restarting this review with another ${provider} account.`);
        const hold = holds[provider];
        switches.push({ provider, from: chosen[provider], reason: hold.reason, resetAt: hold.resetAt, retryAfter: hold.retryAfter });
      }
      if (dropped.length) {
        progress(rechosen
          ? `${dropped.map(why).join('; ')}; restarting this review without ${dropped.join(' and ')}: its providers are detected and chosen again, by the allowance each has left.`
          : `${dropped.map(why).join('; ')}; restarting this review with ${remaining.join(' and ')} only.`);
        const hold = holds[dropped[0]];
        providerFallback = {
          dropped,
          reason: hold.reason,
          resetAt: hold.resetAt,
          retryAfter: hold.retryAfter,
          message: hold.message,
          // Only the providers this round dropped, never a snapshot of
          // every live hold taken before the round cleared its successes.
          limits: Object.fromEntries(dropped.map((provider) => [provider, holds[provider]])),
        };
      }
    }
  }
}

async function runGateWithLease({
  repoRoot: repoRootInput = process.cwd(),
  base = 'origin/main',
  head = 'HEAD',
  branch: branchOverride,
  author: authorOverride = 'auto',
  risk: riskOverride,
  provider: providerOverride,
  model: modelOverride,
  effort: effortOverride,
  nativeEvidence,
  prIntent = '',
  force = false,
  dryRun = false,
  progress = () => {},
  reviewer = runReviewer,
  // One injected `reviewer` seam serves both the lens fallback and the shard
  // wave (tests), unless a dedicated shard reviewer is supplied.
  shardReviewer = reviewer === runReviewer ? runShardReviewer : reviewer,
  hypothesisReviewer = runHypothesisReviewer,
  // Grouped cross-file integration reviewer is the production default when no
  // custom per-hypothesis test seam is injected.
  integrationReviewer = hypothesisReviewer === runHypothesisReviewer ? runIntegrationReviewer : null,
  dualPass = shardReviewer === runShardReviewer,
  cacheStaggerMs = shardReviewer === runShardReviewer ? LIMITS.promptCacheStaggerMs : 0,
  scout = runScout,
  coordinator = runCoordinator,
  consolidateDuplicates = coordinator === runCoordinator,
  deterministicLanes = runDeterministicLanes,
  policy,
  stateRoot,
  availableProviders,
  // Test seam: reviewers read the context and their shard from files instead
  // of receiving them in the prompt.
  inlineMaterial = true,
  // Set only by the restart after a usage limit: the providers it
  // dropped, their records and why. It is evidence, not a request.
  providerFallback = null,
  // The user's review accounts (`loadAccounts`), or null: none configured,
  // and the review is what it was without them. The caller loads them; a
  // queued request never carries them.
  accounts = null,
  // The author's account digests (`requesterAccountKeys` of the process
  // that asked for the review), or null when it is not known.
  requesterAccounts = null,
  // Set only by the restarts: the accounts this review fell back from.
  accountFallback = null,
  // Test seam, read only when the providers are injected too
  // (`availableProviders`, a reviewer): the allowance readings a provider
  // detection would have gathered, `{ providers, accounts }` (allowance.mjs).
  allowance: injectedAllowance = null,
  // Set only by the restarts: the lane result a settlement that fell
  // through handed to the round that failed (1.21.1).
  inheritedLanes = null,
} = {}) {
  const context = await createGateContext(repoRootInput, { stateRoot });
  // Reviews are serialized (one per daemon, or one foreground run); the
  // cleanup latch belongs to the run that observes the failure. Cross-run
  // policy (pause until operator recovery) is the watcher's job.
  resetProviderCleanupLatch();
  const reviewPolicy = policy
    ? reviewPolicySnapshot(policy)
    : await loadInstalledReviewPolicy(context.paths);
  await recoverStaleReviewResources(context.repoRoot);
  // The branch selects lineage history and author deferrals, so the commit
  // and the branch name must come from ONE observation of the checkout: for
  // the `HEAD` form both are read by a single git process; an explicit head
  // is additionally required to sit on the checked-out branch.
  const requestedBaseSha = await resolveCommit(context.repoRoot, base);
  let headSha;
  let branch;
  if (head === 'HEAD' && branchOverride === undefined) {
    const snapshot = await resolveHeadSnapshot(context.repoRoot);
    headSha = snapshot.sha;
    branch = snapshot.branch;
  } else {
    [headSha, branch] = await Promise.all([
      resolveCommit(context.repoRoot, head),
      branchOverride === undefined ? currentBranch(context.repoRoot) : Promise.resolve(branchOverride),
    ]);
  }
  if (branchOverride === undefined && branch && head !== 'HEAD') {
    const branchTip = await resolveCommit(context.repoRoot, branch).catch(() => null);
    const onBranch = branchTip === headSha ||
      (branchTip !== null && await isAncestor(context.repoRoot, headSha, branchTip).catch(() => false));
    if (!onBranch) {
      throw new Error(`The review target ${headSha.slice(0, 12)} is not on the checked-out branch ${branch} (tip ${String(branchTip || 'unknown').slice(0, 12)}), so its lineage cannot be inferred: rerun the gate after the checkout settles, or pass --branch explicitly.`);
    }
  }
  const baseSha = await mergeBase(context.repoRoot, requestedBaseSha, headSha);
  const identity = attestationIdentity({
    repository: context.repository,
    baseSha,
    headSha,
    policyDigest: reviewPolicy.policyDigest,
  });
  const isRestart = Boolean(providerFallback || accountFallback);
  const hasCliOverride = providerOverride !== undefined || modelOverride !== undefined || effortOverride !== undefined;
  const storedOverride = branch
    ? await readBranchOverride(context.paths, { baseSha, branch }, { removeCorrupt: !dryRun })
    : null;
  const resolvedOverride = resolveBranchOverride({
    cli: hasCliOverride ? { provider: providerOverride, model: modelOverride, effort: effortOverride } : null,
    stored: hasCliOverride ? null : storedOverride,
    installedConfig: reviewPolicy.config,
    branch,
  });
  let previousOverrideDigest = null;
  if (storedOverride) {
    try {
      previousOverrideDigest = resolveBranchOverride({
        stored: storedOverride,
        installedConfig: reviewPolicy.config,
        branch,
      }).reviewOverrideDigest;
    } catch {
      previousOverrideDigest = 'incompatible';
    }
  }
  const branchOverrideChanged = Boolean(branch) && hasCliOverride && previousOverrideDigest !== resolvedOverride.reviewOverrideDigest;
  const effectiveConfig = resolvedOverride.effectiveConfig;
  const reviewOverride = resolvedOverride.reviewOverride;
  const reviewOverrideDigest = resolvedOverride.reviewOverrideDigest;
  if (hasCliOverride && resolvedOverride.clear && branch && !dryRun && !isRestart) {
    await removeBranchOverride(context.paths, { baseSha, branch });
    if (storedOverride) {
      progress(`Cleared temporary branch override for ${branch} (${baseSha.slice(0, 12)}); returning to installed policy defaults.`);
    }
  }
  let staleAttestation = false;
  if (!force && !dryRun) {
    let existing;
    try {
      existing = await readAttestation(context.paths, identity);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await removeAttestation(context.paths, identity);
    }
    if (existing) {
      if ((existing.reviewOverrideDigest ?? null) === (reviewOverrideDigest ?? null)) {
        if (hasCliOverride && resolvedOverride.active && branch && !isRestart) {
          await writeBranchOverride(context.paths, { baseSha, branch }, resolvedOverride.record);
        }
        return { ...existing, cached: true, reportId: existing.reportId ?? null };
      }
      staleAttestation = true;
    }
  } else if (force && !dryRun) {
    await removeAttestation(context.paths, identity);
    // A forced run is a fresh review: no shard review of an earlier round of
    // this head is kept either.
    await removeShardCheckpoint(context.paths, identity);
  }

  const [files, stats, patch] = await Promise.all([
    changedFiles(context.repoRoot, baseSha, headSha),
    diffStats(context.repoRoot, baseSha, headSha),
    readPatch(context.repoRoot, baseSha, headSha),
  ]);
  const excludedFiles = excludedReviewFiles(files);
  // Changes with no text to read own no shard; the context lists them.
  const metadataOnlyFiles = metadataOnlySections(patch, { excludedFiles });
  const risk = classifyRisk({
    config: reviewPolicy.config,
    files,
    patch,
    changedLines: stats.changedLines,
    override: riskOverride,
  });
  const providerMode = resolvedOverride.effectiveProviderMode;
  // A held provider (its usage limit, or a failure the review fell back
  // from) is left out under `auto` until its hold expires; a usage limit
  // refuses an explicit requirement. `--force` tries every provider again;
  // the restart keeps out the providers it dropped.
  const usageLimits = risk.level === 'skip' || dryRun ? {} : {
    // On the restart the disk is read after the first round cleared the
    // providers that worked; under --force it is not read at all, and only
    // the providers that hit their limit in that round stay out.
    ...(force ? {} : await readProviderHolds(context.paths)),
    ...(providerFallback?.limits ?? {}),
  };
  const dropped = providerFallback?.dropped ?? [];
  const author = inferAuthor(branch, authorOverride);
  const lineage = convergenceLineage(identity, branch);
  const lineageReviews = risk.level === 'skip'
    ? []
    : await readLineageReviews(context.paths, lineage);
  // Reassigned only when a settlement that lost a deferral falls through to
  // a fresh review, which must read the records as they now are.
  let deferrals = risk.level === 'skip'
    ? new Map()
    : await readDispositions(context.paths, lineage);
  // A follow-up round is justified by ATTENTION FOCUS: the incremental diff
  // since the closest REVIEWED ancestor (pass or fail) is what the shard wave
  // reviews, and that head's blocking findings are re-verified explicitly.
  // Reviewing a repair as a repair — instead of as a fresh, nondeterministic
  // full review of the whole branch — is what keeps a repair loop finite
  // (v1.8.0). After a rebase no reviewed head is an ancestor, so the head
  // gets a full review.
  let followUpBaseSha = null;
  let followUpPatch = null;
  let incrementFiles = null;
  // `--force` discards the cached attestation, never the round shape: a
  // forced rerun of a follow-up head must classify exactly as it did.
  if (lineageReviews.some((review) => review.headSha !== headSha)) {
    try {
      followUpBaseSha = await selectFollowUpBase(context.repoRoot, lineageReviews, headSha, {
        reviewCheck: async (review) => {
          if (!review.reportId) return false;
          const report = await readReport(context.paths, review.reportId);
          if (!report) return false;
          return (report.reviewOverrideDigest ?? null) === (reviewOverrideDigest ?? null);
        },
      });
      if (followUpBaseSha) {
        followUpPatch = await readPatch(context.repoRoot, followUpBaseSha, headSha);
        incrementFiles = await changedFiles(context.repoRoot, followUpBaseSha, headSha);
      }
    } catch {
      followUpBaseSha = null;
      followUpPatch = null;
      incrementFiles = null;
    }
  }
  const followUp = followUpBaseSha !== null && typeof followUpPatch === 'string';
  const round = followUp ? 'follow-up' : 'full';
  // Only reviews of ANCESTOR heads carry blockers into this head: after a
  // divergent force-push the abandoned side's findings are not this head's.
  const ancestorReviews = [];
  for (const review of lineageReviews) {
    if (review.headSha === headSha) continue;
    try {
      if (await isAncestor(context.repoRoot, review.headSha, headSha)) ancestorReviews.push(review);
    } catch {
      // An unresolvable head (pruned object) carries nothing forward.
    }
  }
  // The closest reviewed ancestor's record IS the current blocker state
  // (every round re-verifies or carries every blocker it inherited), so only
  // that snapshot carries blockers forward; older ancestors' cleared keys do
  // not resurrect.
  const followUpReview = followUpBaseSha
    ? ancestorReviews.filter((review) => review.headSha === followUpBaseSha)
    : [];
  let priorBlocking = priorBlockingFromReviews(followUpReview, deferrals);
  const lateDiscoveriesUsed = ancestorReviews.reduce(
    (max, review) => Math.max(max, review.lateDiscoveries || 0),
    0,
  );
  // The count travels in each record (like late discoveries): the closest
  // ancestor's record alone yields the budget used, so repository-wide
  // retention pruning of older ancestors cannot reset it. The ancestor count
  // covers records written before the field existed.
  // A forced rerun of this same head keeps the count its own record carries
  // (retention may have pruned every ancestor by then).
  const ownRecord = lineageReviews.find((review) => review.headSha === headSha);
  // The budget is the BRANCH's on this base: heads reviewed under an earlier
  // policy digest or gate/charter version the branch itself bumped count
  // too (charter §4) — a bump restarts the lineage, never the author's
  // repair effort. Only ancestors of this head count, as within a lineage.
  const branchReviews = risk.level === 'skip' ? [] : await readBranchReviews(context.paths, lineage);
  const branchAncestors = [];
  for (const review of branchReviews) {
    if (review.samePolicy || review.headSha === headSha) continue;
    try {
      if (await isAncestor(context.repoRoot, review.headSha, headSha)) branchAncestors.push(review);
    } catch {
      // An unresolvable head carries nothing forward.
    }
  }
  // One slot per exact head: a head reviewed under two policies is one head.
  const reviewedAncestorHeads = new Set([...ancestorReviews, ...branchAncestors].map((review) => review.headSha));
  const repairRoundsUsed = Math.max(
    reviewedAncestorHeads.size,
    ...ancestorReviews.map((review) => review.reviewedHeads || 0),
    ...branchAncestors.map((review) => review.reviewedHeads || 0),
    Math.max(0, (ownRecord?.reviewedHeads || 0) - 1),
  );
  // A rerun of a head this lineage already reviewed to a FAIL settles from
  // that round (1.21.1), before any provider is selected or probed. Like a
  // PASS, which is reused whatever intent a later run states, a FAIL is
  // bound to its identity, and a rerun that states another intent than the
  // round read is reviewed with it. The
  // commit, base and policy are the same, so a new review would only draw
  // another sample of the same code — a sample no head without a deferral
  // ever gets, and one that found other blockers in unchanged code instead
  // of confirming the decision just recorded. The round's verdicts stand,
  // the deferrals recorded since apply, and the deterministic lanes run
  // again. `--force` reviews afresh, and a restart after a provider failure
  // never settles.
  const prIntentDigest = typeof prIntent === 'string' && prIntent.trim() ? hashText(prIntent.trim(), 32) : null;
  const settleSource = settleAllowed({ force, providerFallback, accountFallback, risk: risk.level, ownRecord })
    ? await readReport(context.paths, ownRecord.reportId).catch(() => null)
    : null;
  const headRenames = settleSource ? renameMapFor(patch, followUpPatch) : new Map();
  const pendingRenames = headRenames.size > 0 && deferralsFollowRenames(deferrals, headRenames, {
    existingFiles: await filesAtHead(context.repoRoot, headSha, [...deferrals.values()].map((record) => record?.file)),
  });
  const settleFrom = settleSource && settleSourceMismatch(settleSource, {
    identity, branch, author, risk: risk.level, round, followUpBaseSha, deferrals, prIntentDigest, pendingRenames, reviewOverrideDigest,
  }) === null ? settleSource : null;
  let settledLanes = handedLanesFor(inheritedLanes, identity);
  // Set when this round had to run the lanes again because the result it
  // inherited ran under another policy: its own result, under its own
  // identity, is what a further restart enforces instead.
  let rerunLanes = null;
  if (inheritedLanes && !settledLanes) {
    progress('The installed review policy changed since the lanes ran; they run again.');
  }
  if (settleFrom) {
    const settle = {
      context, source: settleFrom, sourceRecord: ownRecord, identity, lineage, branch, author, headSha, baseSha,
      files, excludedFiles, metadataOnlyFiles, stats, patch, followUpPatch, incrementFiles, reviewPolicy, effectiveConfig,
      deterministicLanes, progress, round, followUpBaseSha, priorBlocking, deferrals, lateDiscoveriesUsed,
      repairRoundsUsed, risk, prIntentDigest,
    };
    if (dryRun) {
      return {
        status: 'planned',
        ...settleReportBase(settle),
        round,
        settlesFrom: settledFromOf(settleFrom).reportId,
        ...(resolvedOverride.clear ? { reviewOverrideCleared: true } : {}),
        ...(typeof prIntent === 'string' && prIntent.trim() ? { prIntent: prIntent.trim() } : {}),
      };
    }
    if (hasCliOverride && resolvedOverride.active && branch && !isRestart) {
      await writeBranchOverride(context.paths, { baseSha, branch }, resolvedOverride.record);
    }
    // A settlement that cannot stand hands its lane result to the fresh
    // review below, which reads the records as they now are.
    const settled = await settleFromReport(settle);
    if (settled.result) return settled.result;
    settledLanes = settled.fallbackLanes;
    deferrals = await readDispositions(context.paths, lineage);
    priorBlocking = priorBlockingFromReviews(followUpReview, deferrals);
  }
  // Review accounts (docs/plans/review-accounts.md): a provider the accounts
  // file declares is held, chosen and fallen back from per account. A
  // provider without accounts, and a review with none, are as before.
  const accountProviders = accounts && risk.level !== 'skip' && !dryRun
    ? PROVIDERS.filter((provider) => accounts[provider]?.length) : [];
  // An inherited credential that overrides the account folder would make a
  // recorded label name the wrong account: refused before any provider work.
  // Only a provider the requirement lets this review use: a codex
  // requirement never runs Claude, whatever its accounts or token.
  const usableProviders = isExplicitProviderSubset(providerMode)
    ? providerMode
    : PROVIDERS.includes(providerMode) ? [providerMode] : PROVIDERS;
  for (const provider of accountProviders.filter((candidate) => usableProviders.includes(candidate))) {
    const refusal = accountOverrideRefusal(provider, process.env);
    if (refusal) throw new Error(refusal);
  }
  const authorAccounts = checkedRequesterAccounts(requesterAccounts);
  const accountState = accountProviders.length ? await readAccountState(context.paths) : { holds: {}, lastUsed: {} };
  const accountHolds = (provider) => (force ? {} : accountState.holds[provider] ?? {});
  const accountExcluded = (provider) => accountFallback?.excluded?.[provider] ?? [];
  const switchedAccounts = new Set((accountFallback?.switches ?? []).map((entry) => entry.provider));
  for (const provider of accountProviders) {
    // A provider-wide hold is not read for a provider with accounts.
    delete usageLimits[provider];
    // A provider this review already switched accounts for goes on while one
    // of them is not limited: only usage limits hold it out.
    const holds = switchedAccounts.has(provider)
      ? Object.fromEntries(Object.entries(accountHolds(provider)).filter(([, record]) => record.reason === 'usage-limit'))
      : accountHolds(provider);
    const hold = accountsProviderHold(provider, accounts[provider], holds, { excluded: accountExcluded(provider) });
    if (hold) usageLimits[provider] = hold;
  }
  // Allowance preflight (1.24.0, allowance.mjs): what each provider's CLI
  // says is left of its usage windows, by provider and by account label.
  // Empty until the providers are detected, and whenever nothing was read.
  const floorPercent = allowanceFloor(effectiveConfig);
  let allowanceReadings = { providers: {}, accounts: {} };
  // Whether any CLI gave this round a reading, one that has since expired
  // included: a restart then detects and chooses anew.
  let allowanceWasRead = false;
  const wasRead = (readings) => [...Object.values(readings?.providers ?? {}),
    ...Object.values(readings?.accounts ?? {}).flatMap((byLabel) => Object.values(byLabel ?? {}))].some(Boolean);
  // The author's own account is excluded only for the author's provider.
  const accountCandidates = (provider, signedIn = null) => rankAccounts(accounts[provider], {
    holds: accountHolds(provider),
    lastUsed: accountState.lastUsed[provider],
    authorKey: provider === author ? authorAccounts?.[provider] ?? null : null,
    excluded: accountExcluded(provider),
    signedIn,
    allowance: allowanceReadings.accounts?.[provider] ?? {},
    floorPercent,
  });
  let subscriptions;
  let selectedProviders;
  if (risk.level === 'skip') {
    selectedProviders = [];
  } else if (dryRun || availableProviders !== undefined || reviewer !== runReviewer) {
    const candidates = (availableProviders ?? PROVIDERS).filter((provider) => !dropped.includes(provider)
      && (!accountProviders.includes(provider) || accountCandidates(provider).length));
    const refusal = providerHoldRefusal(providerMode, usageLimits, providerMode === 'auto' || providerMode === 'both' ? candidates : undefined);
    if (refusal) throw new Error(refusal);
    const held = heldProviders(providerMode, candidates, usageLimits);
    selectedProviders = selectProviders(providerMode, candidates.filter((provider) => !held.includes(provider)));
    if (!dryRun && injectedAllowance) {
      allowanceWasRead = wasRead(injectedAllowance);
      allowanceReadings = currentReadings(injectedAllowance);
    }
  } else {
    subscriptions = await detectSubscriptions(context.repoRoot, {
      mode: providerMode,
      holds: usageLimits,
      exclude: dropped,
      ...(accountProviders.length ? { accounts: Object.fromEntries(accountProviders.map((provider) => [provider, accountCandidates(provider)])) } : {}),
      allowance: { models: allowanceModels(effectiveConfig) },
    });
    selectedProviders = subscriptions.selected;
    const gathered = subscriptionAllowance(subscriptions);
    allowanceWasRead = wasRead(gathered);
    // As of one instant, now that every probe has answered.
    allowanceReadings = currentReadings(gathered);
  }
  if (subscriptions) {
    const before = [...subscriptions.selected];
    selectedProviders = validateModelClients(effectiveConfig, subscriptions);
    for (const provider of before.filter((candidate) => !selectedProviders.includes(candidate))) {
      progress(`Skipping incompatible ${provider} CLI: ${subscriptions.availability[provider]?.error || 'unsupported client version'}`);
    }
  }
  const signedInAccounts = (provider) => subscriptions?.accounts?.[provider]?.filter((account) => account.signedIn).map((account) => account.label) ?? null;
  // A provider is low when its login is, or, with accounts, when the
  // account it would review with is. Such a provider is left out only while
  // the review keeps, without it, a provider that is not low and not the
  // author's own (leaveOutLowAllowance): never the last provider, never the
  // last one of another family than the author's, never one an explicit
  // requirement names. A provider left out
  // is recorded as one held would be, but nothing is written: the next
  // review reads the allowance again.
  // The account a provider would review with speaks for it: the first
  // ranked, which is low only when no account that is neither low nor held
  // is left.
  const firstAccount = (provider) => accountCandidates(provider, signedInAccounts(provider))[0] ?? null;
  const providerReading = (provider) => (accountProviders.includes(provider)
    ? firstAccount(provider)?.allowance ?? null
    : allowanceReadings.providers?.[provider] ?? null);
  const lowProvider = (provider) => (accountProviders.includes(provider)
    ? firstAccount(provider)?.lowAllowance === true
    : isLowAllowance(allowanceReadings.providers?.[provider], floorPercent));
  const lowProviders = selectedProviders.filter(lowProvider);
  // A provider this review already switched accounts for goes on with its
  // next account, as the switch announced, whatever that account has left.
  const allowanceChoice = leaveOutLowAllowance(providerMode, selectedProviders, lowProviders, { author, keep: [...switchedAccounts] });
  selectedProviders = allowanceChoice.selected;
  for (const provider of allowanceChoice.leftOut) {
    // Cited by the window that is under the floor, which the choice was made on.
    const left = citedWindow(providerReading(provider), floorPercent);
    usageLimits[provider] = lowAllowanceRecord(left, floorPercent);
    progress(`${provider} left out of this review: ${describeAllowance(left, { below: floorPercent })}, below the ${floorPercent}% floor; reviewing with ${selectedProviders.join(' and ')}.`);
  }
  // A low provider that stays: kept because the review already switched
  // accounts for it, or because nothing can take its place.
  const stayingLow = lowProviders.filter((provider) => !allowanceChoice.leftOut.includes(provider));
  const keptForSwitch = stayingLow.filter((provider) => switchedAccounts.has(provider));
  const irreplaceable = stayingLow.filter((provider) => !keptForSwitch.includes(provider));
  for (const provider of keptForSwitch) {
    progress(`${provider} is below the ${floorPercent}% allowance floor; this review already switched accounts for it and goes on with its next account.`);
  }
  if (irreplaceable.length) {
    progress(`${irreplaceable.join(' and ')} ${irreplaceable.length > 1 ? 'are' : 'is'} below the ${floorPercent}% allowance floor, and no other provider can take ${irreplaceable.length > 1 ? 'their' : 'its'} place in this review; it goes on with ${irreplaceable.length > 1 ? 'them' : 'it'}.`);
  }
  // One account per selected provider that has accounts: the best ranked of
  // those signed in. The rest are the restart's alternatives.
  const accountSelection = {};
  const accountAlternatives = {};
  const accountsPassedOver = {};
  for (const provider of selectedProviders.filter((candidate) => accountProviders.includes(candidate))) {
    const ranked = accountCandidates(provider, signedInAccounts(provider));
    if (!ranked.length) throw new Error(`No configured ${provider} account is signed in and free for this review.`);
    accountSelection[provider] = ranked[0];
    accountAlternatives[provider] = ranked.slice(1).map((account) => account.label);
    // The accounts a better one was chosen over for their allowance alone:
    // low, not held (a held one ranks last for its hold) and not the
    // author's own (an account of another holder that is not low outranks
    // it whatever it has left). They stay the last alternatives of a restart.
    const passedOver = ranked[0].lowAllowance ? []
      : ranked.slice(1).filter((account) => account.lowAllowance === true && !account.held && !account.authorOwn);
    if (passedOver.length) {
      accountsPassedOver[provider] = passedOver;
      progress(`${provider} ${passedOver.map((account) => `account "${account.label}" has ${describeAllowance(citedWindow(account.allowance, floorPercent), { below: floorPercent }).replace(' its ', ' the ')}`).join(', ')}, below the ${floorPercent}% floor; this review uses "${ranked[0].label}".`);
    }
    if (ranked[0].authorOwn) {
      // With accounts passed over for their allowance, "usable" would
      // contradict the line above: none is usable above the floor.
      progress(`No other ${provider} account is usable${passedOver.length ? ' at or above the allowance floor' : ''}; this review uses the author's own ${provider} account "${ranked[0].label}".`);
    }
  }
  if (!dryRun && !isRestart) {
    if (hasCliOverride && resolvedOverride.active) {
      if (branch) {
        await writeBranchOverride(context.paths, { baseSha, branch }, resolvedOverride.record);
        progress(`Temporary branch override active for ${branch} (${baseSha.slice(0, 12)}): ${formatReviewOverride(reviewOverride)}.`);
      } else {
        progress(`Temporary one-shot override active (detached HEAD; not persisted): ${formatReviewOverride(reviewOverride)}.`);
      }
    } else if (!hasCliOverride && resolvedOverride.active) {
      progress(`Using temporary branch override for ${branch} (${baseSha.slice(0, 12)}): ${formatReviewOverride(reviewOverride)}.`);
    }
    if (staleAttestation) {
      await removeAttestation(context.paths, identity);
    }
    if (staleAttestation || branchOverrideChanged) {
      await removeShardCheckpoint(context.paths, identity);
      await removeOutcome(context.paths, identity);
    }
  }
  if (Object.keys(accountSelection).length) {
    // The rotation's record is best effort: it never fails a review.
    await markAccountsUsed(context.paths, Object.entries(accountSelection).map(([provider, account]) => ({ provider, label: account.label })))
      .catch(() => {});
  }
  // Labels only: which account reviewed for each provider, whether it was
  // the author's own (null when the author's account is not known), and
  // every account this review fell back from.
  const switches = accountFallback?.switches ?? [];
  const accountEvidence = {
    ...(Object.keys(accountSelection).length ? {
      accounts: Object.fromEntries(Object.entries(accountSelection).map(([provider, account]) => [provider, {
        label: account.label,
        ...(provider === author ? { authorOwn: authorAccounts ? account.authorOwn : null } : {}),
      }])),
    } : {}),
    ...(switches.length ? {
      // A switch names the account the next round chose: this one's, unless
      // a later round already did.
      accountFallbacks: switches.map((entry) => ({ ...entry, to: entry.to ?? accountSelection[entry.provider]?.label ?? null })),
    } : {}),
  };
  // Nothing about the provider set is silent: a provider left out for a hold
  // (under `auto`, or under `both` when at least two unheld providers remain),
  // at the start or by a restart, is named in the report and attestation with
  // the reason and its retry time.
  const limitedOut = (providerMode === 'auto' || providerMode === 'both') && risk.level !== 'skip'
    ? PROVIDERS.filter((provider) => usageLimits[provider] && !selectedProviders.includes(provider)
      && (availableProviders === undefined || availableProviders.includes(provider)))
    : [];
  // Each provider left out at the start, with its own reason and time: one
  // may be held for its usage limit and another left out for its allowance.
  const limitedOutRecords = Object.fromEntries(limitedOut.map((provider) => {
    const { reason = 'usage-limit', resetAt = null, retryAfter = null } = usageLimits[provider];
    return [provider, { reason, resetAt, retryAfter }];
  }));
  // The providers a restarted round left out at its own start, besides
  // those the restart dropped (whose records are in `usageLimits` too).
  const alsoLeftOut = Object.fromEntries(Object.entries(limitedOutRecords)
    .filter(([provider]) => !(providerFallback?.dropped ?? []).includes(provider)));
  const providerFallbackEvidence = providerFallback
    // A restart names the provider it restarted without; those this round
    // also left out at its start are named beside it.
    ? { ...fallbackEvidence(providerFallback), restarted: true, ...(Object.keys(alsoLeftOut).length ? { alsoLeftOut } : {}) }
    : limitedOut.length
      ? {
        ...fallbackEvidence({ dropped: limitedOut, ...usageLimits[limitedOut[0]] }),
        ...(limitedOut.length > 1 ? { byProvider: limitedOutRecords } : {}),
        restarted: false,
      }
      : null;
  // What each provider this review considered had left, as read at its
  // start: the chosen account's for a provider with accounts (the account it
  // would have reviewed with, for one left out), and the accounts passed
  // over for their allowance. Each is cited by the window the choice was
  // made on. A provider whose CLI gave no reading is not listed.
  const amountLeft = (value) => {
    const { remainingPercent, window, resetAt } = citedWindow(value, floorPercent);
    return { remainingPercent, window, resetAt: resetAt ?? null };
  };
  const allowanceProviders = Object.fromEntries([...selectedProviders, ...allowanceChoice.leftOut].map((provider) => {
    const account = accountSelection[provider] ?? (accountProviders.includes(provider) ? firstAccount(provider) : null);
    const left = account ? account.allowance ?? null : providerReading(provider);
    const passedOver = accountsPassedOver[provider] ?? [];
    // Listed when its reading or an account passed over is known: a chosen
    // account whose CLI gave no reading still names those it was chosen over.
    return left || passedOver.length ? [provider, {
      ...(account ? { account: account.label } : {}),
      ...(left ? amountLeft(left) : {}),
      ...(allowanceChoice.leftOut.includes(provider) ? { leftOut: true } : {}),
      ...(passedOver.length ? {
        passedOver: passedOver.map((passed) => ({ account: passed.label, ...amountLeft(passed.allowance) })),
      } : {}),
    }] : null;
  }).filter(Boolean));
  // Carried with the account evidence into every report and attestation.
  if (Object.keys(allowanceProviders).length) accountEvidence.allowance = { floorPercent, providers: allowanceProviders };
  // Provider work that failed the round after its retry, by provider: under
  // `auto` the review falls back without that provider (owner's decision).
  const providerFailures = [];
  const failedProvider = (provider, reason, retried) => {
    // Only the provider's own failure (its process once launched, or its
    // output, as the runner marked it) after its retry was spent. A usage
    // limit is collected by the guard; work it stopped, a launch refusal, a
    // cleanup failure and a local error before the launch are not this
    // provider's failure.
    if (retried === true && PROVIDERS.includes(provider) && isProviderFailure(reason)
      && !processTreeCleanupFailureCode(reason) && !stopsOnUsageLimit(reason)) {
      providerFailures.push({ provider, reason: 'provider-failure', message: shortReason(reason, LIMITS.providerHoldMessageChars), retried });
    }
  };
  // The one rule for a fallback: a round's stop may fall back only when
  // EVERY failure that caused it is a provider's: a usage limit (or work a
  // usage limit stopped), or a failure the runner marked as the provider's
  // after its retry was spent. One local, infrastructure or setup error, or
  // a cleanup failure, among them, and the round fails closed without a
  // restart. Safety stops (a cleanup failure, a lane, the gate) never pass
  // through here, so they never fall back. `failures` are settled results
  // ({ reason, retried }) of every failure that fails the round.
  const providerAttributed = ({ reason, retried }) => !processTreeCleanupFailureCode(reason)
    && (stopsOnUsageLimit(reason) || (isProviderFailure(reason) && retried === true));
  // The authority is the round's veto (deny by default): set by the guard
  // below for ANY call of a stage that can fail the round that threw
  // anything but the provider's own marked failure or usage limit, on any
  // attempt, whatever later replaced that error. The per-stop list is
  // checked as well.
  let roundVeto = null;
  const fallbackStop = (error, failures) => (!roundVeto && failures.every(providerAttributed)
    ? Object.assign(error, { providerFallbackEligible: true })
    : error);
  // Every provider call of this round goes through one guard: a
  // usage limit is collected, and once one is reported no further provider
  // work starts, since the round can no longer attest. A provider that
  // completes work has its usage-limit record cleared when the round ends.
  const usageLimitHits = [];
  const succeededProviders = new Set();
  //
  // The guard is also the fallback's choke point. A stage whose failure fails
  // the round (`vetoes`: a shard, a lens reviewer, the adjudicator) sets the
  // round's veto when a call throws anything but the provider's marked
  // failure or its usage limit: a local or setup error, a cleanup failure, a
  // process a stopping watcher ended. Its halt below, and a skip the gate
  // raises for a batch of a stopped round, never call the seam, so they
  // neither set nor clear it. A tolerated stage (the scout, a hypothesis)
  // never vetoes.
  const guardUsageLimits = (seam, { vetoes }) => async (args) => {
    if (usageLimitHits.length) {
      const halt = new Error(`Provider work not started: ${usageLimitHits[0].provider} reported its usage limit in this round.`);
      halt.code = USAGE_LIMIT_HALT_CODE;
      throw halt;
    }
    if (vetoes && (newProcessLaunchesBlocked() || providerCleanupFailureLatched())) {
      roundVeto ??= 'a process-launch fence or a provider cleanup failure was active';
    }
    try {
      const value = await seam(args);
      if (PROVIDERS.includes(args?.provider)) succeededProviders.add(args.provider);
      return value;
    } catch (error) {
      if (isProviderUsageLimit(error)) {
        if (!usageLimitHits.length) progress(`${error.provider} reported its usage limit; no further provider work starts in this round.`);
        usageLimitHits.push({ provider: error.provider, resetAt: error.resetAt, message: error.limitMessage });
      } else if (vetoes && (processTreeCleanupFailureCode(error) || !isProviderFailure(error))) {
        roundVeto ??= shortReason(error);
      }
      throw error;
    }
  };
  const rawShardReviewer = shardReviewer;
  const rawCoordinator = coordinator;
  reviewer = guardUsageLimits(reviewer, { vetoes: true });
  shardReviewer = guardUsageLimits(rawShardReviewer, { vetoes: true });
  // Optional cross-model second-opinion shard reviewer never vetoes fallback.
  const secondaryShardReviewer = guardUsageLimits(rawShardReviewer, { vetoes: false });
  coordinator = guardUsageLimits(rawCoordinator, { vetoes: true });
  const consolidationCoordinator = guardUsageLimits(rawCoordinator, { vetoes: false });
  hypothesisReviewer = guardUsageLimits(hypothesisReviewer, { vetoes: false });
  if (integrationReviewer) integrationReviewer = guardUsageLimits(integrationReviewer, { vetoes: false });
  scout = guardUsageLimits(scout, { vetoes: false });
  const usageLimitFailure = async (errors, code = null, failures = []) => {
    const providers = [...new Set(usageLimitHits.map((hit) => hit.provider))];
    return fallbackStop(await buildFailClosedError({
      paths: context.paths,
      baseReport,
      summary: `${providers.join(' and ')} reported ${providers.length > 1 ? 'their' : 'its'} subscription usage limit during the review; this round's evidence was discarded and the gate failed closed${providerMode === 'auto' ? '' : `. The explicit provider requirement ${formatProviderMode(providerMode)} does not fall back to another provider`}.`,
      errors: [
        ...usageLimitHits.map((hit) => `${hit.provider}: ${hit.message}${hit.resetAt ? ` (resets ${new Date(hit.resetAt).toISOString()})` : ''}`),
        ...errors,
      ],
      // A process-tree cleanup failure beside the limit keeps its code: the
      // watcher's pause keys on it, and no restart follows it.
      code,
    }), failures);
  };
  const providerExecutions = [];
  const preferCodex = prefersCodexPeer(reviewPolicy.config);
  const basePlan = reviewPlan(risk.level, author, { followUp, providers: selectedProviders, preferCodex });
  // A change past ~830 KB gets more shards than one wave (1.14.0), up to the
  // project's maxShards; the shards of a smaller change are unchanged.
  const plan = basePlan.maxShards
    ? {
      ...basePlan,
      maxShards: shardCountFor(followUp ? followUpPatch : patch, {
        base: basePlan.maxShards, maxShards: reviewPolicy.config.maxShards ?? LIMITS.maxReviewShards,
      }),
    }
    : basePlan;
  const convergence = {
    round,
    followUpBaseSha,
    repairRoundsUsed,
    repairRoundBudget: LIMITS.lineageRepairRoundBudget,
    priorBlockingFindings: priorBlocking.size,
    lateDiscoveriesUsed,
    lateDiscoveryQuota: LIMITS.lateDiscoveryBlockingQuota,
    deferrals: deferrals.size,
  };
  const baseReport = {
    ...reportBase({
      identity,
      branch,
      author,
      risk: risk.level,
      riskReasons: risk.reasons,
      files,
      excludedFiles,
      metadataOnlyFiles,
      stats,
      plan,
    }),
    ...(prIntentDigest ? { prIntentDigest } : {}),
    convergence,
    providerSelection: selectedProviders,
    providerSelectionVerified: Boolean(subscriptions),
    modelDiversity: selectedProviders.length > 1 ? 'multiple-providers' : selectedProviders.length === 1 ? 'single-provider' : 'no-model-review',
    modelSettings: modelSettings(effectiveConfig),
    ...(reviewOverride ? { reviewOverride, reviewOverrideDigest } : {}),
    providerExecutions,
    ...(providerFallbackEvidence ? { providerFallback: providerFallbackEvidence } : {}),
    ...accountEvidence,
  };
  if (dryRun) {
    return {
      status: 'planned',
      ...baseReport,
      ...(resolvedOverride.clear ? { reviewOverrideCleared: true } : {}),
      ...(typeof prIntent === 'string' && prIntent.trim() ? { prIntent: prIntent.trim() } : {}),
    };
  }

  if (risk.level === 'skip') {
    const report = await writeReport(context.paths, {
      ...baseReport,
      status: 'pass',
      mode: 'skipped',
      summary: risk.reasons.join('; '),
      findings: [],
    });
    return await writeAttestation(context.paths, identity, {
      risk: risk.level,
      mode: 'skipped',
      summary: report.summary,
      providers: [],
      reportId: report.id,
      providerSelection: selectedProviders,
      modelSettings: modelSettings(effectiveConfig),
      ...(reviewOverride ? { reviewOverride, reviewOverrideDigest } : {}),
    });
  }

  const clock = createStageClock();
  progress(`Preparing isolated ${headSha.slice(0, 12)} review (${risk.level} risk, ${round} round).`);
  // The reference map reads Git objects only (`git grep <head>`, `log`,
  // `cat-file`), never working-tree files, so it is built from the
  // repository while the review checkout is created (1.13.0). It degrades to
  // an explicit placeholder rather than failing the review.
  const emptyRefMapData = () => ({
    markdown: '',
    symbolSections: [],
    calleeSnippets: [],
    siblings: [],
    siblingSources: new Map(),
    couplings: [],
    fileSymbols: new Map(),
    truncationNote: '',
    sweepFailures: 0,
  });
  const referenceMapPromise = clock.time('reference-map', () => buildReferenceMapData({
    checkout: context.repoRoot, headSha, patch, files,
  }).catch(() => emptyRefMapData()));
  let worktree;
  try {
    worktree = await createDetachedWorktree(context.repoRoot, headSha);
  } catch (error) {
    // Its Git processes end before the failure is reported.
    await referenceMapPromise;
    throw error;
  }
  let bundle;
  let operationError;
  let completedResult;
  try {
    // Deterministic pre-computed evidence: bidirectional reference map
    // (downstream callers + enclosing symbols + upstream callee definitions +
    // untouched co-change siblings), PR structural digest, and open bug briefs.
    progress('Building deterministic reference map and invariant context.');
    let openBriefs = '';
    try {
      openBriefs = await readOpenBugBriefs(worktree.checkout, files);
    } catch {
      openBriefs = '';
    }
    const refMapData = await referenceMapPromise;
    const patchSections = splitPatchByFile(patch, { scriptPaths: reviewPolicy.config.scriptPaths });
    const prDigest = buildPrStructuralDigest({ files, patchSections, refMapData, metadataOnlyFiles });
    bundle = await createContextBundle({
      checkout: worktree.checkout,
      policyRoot: context.repoRoot,
      policy: reviewPolicy,
      baseSha,
      headSha,
      branch,
      author,
      risk: risk.level,
      riskReasons: risk.reasons,
      files,
      excludedFiles,
      metadataOnlyFiles,
      stats,
      patch,
      referenceMap: refMapData.markdown,
      referenceMapData: refMapData,
      prDigest,
      prIntent,
      openBriefs,
      followUpPatch,
      followUpBaseSha,
      inlineMaterial,
    });

    bundle.modelConfig = effectiveConfig;
    bundle.providerExecutions = providerExecutions;
    // Each provider process gets its account's folder in its environment;
    // nothing else of the bundle carries it.
    bundle.accounts = Object.fromEntries(Object.entries(accountSelection)
      .map(([provider, account]) => [provider, { label: account.label, folder: account.folder }]));

    // Deterministic lanes (v1.8.0) run alongside everything else. They can
    // only reject through the process-tree fence, which must reach the same
    // fail-closed path as a provider cleanup failure.
    // A settlement that fell through already ran them under this round's
    // exact identity (handedLanesFor checked it): its result is the round's,
    // and so is the time they took (1.21.1).
    if (settledLanes) {
      const startedAt = Date.parse(settledLanes.startedAt);
      clock.record('deterministic-lanes', Number.isFinite(startedAt) ? startedAt : Date.now(), settledLanes.ms ?? 0);
    }
    // A lane finding names the review folder rove-review-XXXXXX, the same every round (1.21.3).
    const checkoutPatterns = checkoutPathPatterns(worktree.checkout);
    const lanesPromise = (settledLanes
      ? Promise.resolve(settledLanes.value)
      : clock.time('deterministic-lanes', async () => withCheckoutPaths(await deterministicLanes({
        config: reviewPolicy.config,
        checkout: worktree.checkout,
        repoRoot: context.repoRoot,
        files,
        patch,
        baseSha,
        stateRoot: context.stateRoot,
      }), checkoutPatterns))).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason }),
    );

    // The shard wave starts immediately; the scout runs beside it and its
    // hypotheses join the same pool when it returns. Nothing model-side waits
    // for the scout any more (v1.8.0).
    const pool = createLaunchPool(LIMITS.providerConcurrency);
    // The scout takes the FIRST pool slot: submitted before the shard wave,
    // so eight shards on eight slots cannot serialize it behind them (gate
    // self-review, 1.8.0). Its promise is awaited after the wave is launched.
    const reviewerErrors = [];
    let scoutFailed = false;
    let hypotheses = [];
    let hypothesisProviders = [];
    let hypothesisPromise = Promise.resolve([]);
    const scoutPromise = plan.useScout
      ? clock.time('scout', () => pool.run(() => runProviderWithOneRetry(() => scout({
        provider: plan.coordinator,
        checkout: worktree.checkout,
        bundle,
        maxHypotheses: plan.maxHypotheses,
      }))))
      : null;
    // Prior blockers travel to the shard prompts under the path the repair
    // gave their file, so the re-verification instruction lands in the shard
    // that now holds it.
    // Renames show up in the incremental diff (a file the branch itself
    // added is merely "added" in the full patch), so both are consulted —
    // on a full round too, so a recorded deferral still follows its file
    // when retention forced the full review.
    const renamedTo = renameMapFor(patch, followUpPatch);
    const priorBlockingList = followUp
      ? [...priorBlocking.values()].map((finding) => (
        renamedTo.has(finding.file) ? { ...finding, file: renamedTo.get(finding.file) } : finding
      ))
      : [];
    const shards = followUp
      ? followUpShards({
        followUpPatch, patch, incrementFiles, priorBlocking: priorBlockingList, maxShards: plan.maxShards, excludedFiles, scriptPaths: reviewPolicy.config.scriptPaths, couplings: refMapData.couplings,
      })
      : partitionShards(patch, { maxShards: plan.maxShards, excludedFiles, scriptPaths: reviewPolicy.config.scriptPaths, couplings: refMapData.couplings });
    // A prior blocker in a file no shard holds (a usage-site file the branch
    // never changed) is flagged so every shard reviewer may re-verify it by
    // reading the file at head.
    const shardedFiles = new Set(shards.flatMap((shard) => shard.files));
    const unassignedBlockers = priorBlockingList.filter((finding) => !shardedFiles.has(finding.file));
    // Each unassigned blocker gets exactly ONE owning shard (round-robin),
    // and a shard never owns more than its result bound can carry. A blocker
    // no shard can own this round is NOT lost: it is carried forward below as
    // still present, so it keeps blocking until a round re-verifies it.
    const carriedForward = [];
    // In-shard blockers a shard can re-verify are bounded by its result
    // budget too; the excess is carried forward (still blocking), never
    // silently omitted by a compliant reviewer.
    const inShardCap = LIMITS.maxCandidates - LIMITS.shardMaxCandidates;
    for (const shard of shards) {
      const inShard = priorBlockingList.filter((finding) => shard.files.includes(finding.file));
      shard.reverifyBlockers = inShard.slice(0, inShardCap);
      carriedForward.push(...inShard.slice(inShardCap));
      shard.unassignedBlockers = [];
    }
    const capacity = (shard) => LIMITS.maxCandidates - LIMITS.shardMaxCandidates
      - shard.reverifyBlockers.length
      - shard.unassignedBlockers.length;
    unassignedBlockers.forEach((finding, index) => {
      const owner = shards.length
        ? [...shards].sort((a, b) => capacity(b) - capacity(a))[0]
        : null;
      if (owner && capacity(owner) > 0) owner.unassignedBlockers.push(finding);
      else if (shards.length) carriedForward.push(finding);
      // With no shard at all the lens reviewers receive the whole list.
      void index;
    });
    const shardProviders = shards.map((_, index) => plan.reviewers[index % plan.reviewers.length]);
    // Shard reviews a round of this exact identity completed before it failed
    // closed are kept (1.12.0): only the shards that did not complete are
    // reviewed again. Candidates are adjudicated afresh either way.
    const patchDigest = hashText(patch, 64);
    const assignments = shards.map((shard, index) => shardAssignmentDigest({
      shard, provider: shardProviders[index], round, followUpBaseSha, priorBlocking: priorBlockingList, patchDigest, branch, author, risk: risk.level, prIntent, reviewOverrideDigest,
    }));
    // The restart after a usage limit starts from scratch, as --force does.
    const checkpoint = force || providerFallback || accountFallback ? null : await readShardCheckpoint(context.paths, identity).catch(() => null);
    const keptShards = shards.map((_, index) => keptShardReview(checkpoint?.shards[assignments[index]], shardProviders[index], index));
    const keptCount = keptShards.filter(Boolean).length;
    for (const kept of keptShards) {
      for (const record of kept?.executions ?? []) providerExecutions.push({ ...record, reused: true });
    }
    // Past the shard cap shards grow again, and a reviewer covers more than
    // fits its prompt: the review is thinner, and the report says so.
    // A shard holds whole file sections, so it outgrows the prompt either
    // because the cap was reached or because one file's section is that large;
    // only the first is helped by more shards.
    const largestShard = Math.max(0, ...shards.map((shard) => Buffer.byteLength(shard.patch, 'utf8')));
    if (largestShard > LIMITS.inlineShardMaxBytes) {
      // Sized in UTF-8 bytes, as the inline bound is.
      const largestFile = splitPatchByFile(patch)
        .map((section) => ({ ...section, bytes: Buffer.byteLength(section.text, 'utf8') }))
        .reduce((best, section) => (!best || section.bytes > best.bytes ? section : best), null);
      const fileTooLarge = largestFile && largestFile.bytes > LIMITS.inlineShardMaxBytes;
      const capReached = shards.length >= plan.maxShards;
      const causes = [
        ...(capReached ? [`the change needs more than the ${plan.maxShards} shards this project allows at about ${Math.round(LIMITS.shardWaveBytes / 1024)} KB each (raise maxShards in .rove-sentinel.json: each 8 more shards add a wave of reviewers, a few minutes)`] : []),
        ...(fileTooLarge ? [`${promptSafe(largestFile.file)} alone has ${Math.ceil(largestFile.bytes / 1024)} KB of changes, and a shard holds whole files, so more shards cannot split it (split that file's change)`] : []),
      ];
      const note = `Shards reach ${Math.ceil(largestShard / 1024)} KB, more than a prompt carries, and are reviewed more thinly, from files in parts: ${causes.join('; and ') || 'whole files did not pack into smaller shards'}.`;
      reviewerErrors.push(note);
      progress(note);
    }
    const waves = Math.ceil((shards.length - keptCount) / LIMITS.providerConcurrency);
    progress(`Reviewing ${shards.length - keptCount} shard(s)${waves > 1 ? ` in ${waves} waves of up to ${LIMITS.providerConcurrency}` : ''}${keptCount ? ` (${keptCount} more completed in an earlier round of this exact head and are kept)` : ''}${plan.useScout ? ` while scouting up to ${plan.maxHypotheses} hypotheses` : ''}.`);
    // The prior-blocker list travels as a bundle file, never inline in the
    // provider's argument vector: fifty persisted entries would exceed the
    // Windows command-line limit and fail every shard.
    const priorBlockingPath = priorBlockingList.length
      ? await bundle.writeArtifact('prior-blocking.md', [
        '# Prior blocking findings to re-verify',
        '',
        // Model-produced text, escaped exactly like the inline prompt list.
        ...priorBlockingList.map((finding) => describePriorBlocker(finding, { scenario: true })),
        ...shards.flatMap((shard) => (shard.unassignedBlockers?.length ? [
          '',
          `## owned by shard ${shard.index + 1} (files no shard holds)`,
          '',
          ...shard.unassignedBlockers.map((finding) => describePriorBlocker(finding, { scenario: true })),
        ] : [])),
        '',
      ].join('\n'))
      : null;
    // Each shard's model passes are recorded under its number, so a kept
    // review carries its own provenance into the round that reuses it.
    const shardExecutions = shards.map(() => []);
    // Prompt prefix cache warming: when launching multiple shards for the same
    // provider with shared inline context, let the first launch of that
    // provider start immediately and stagger subsequent ones slightly so they
    // hit the warm prefix cache instead of cold-missing simultaneously.
    const firstLaunchByProvider = new Set();
    const waitForCacheWarm = async (provider) => {
      if (!cacheStaggerMs || !bundle.inline || shards.length < 3) return;
      if (newProcessLaunchesBlocked() || providerCleanupFailureLatched() || usageLimitHits.length) return;
      if (!firstLaunchByProvider.has(provider)) {
        firstLaunchByProvider.add(provider);
        return;
      }
      const deadline = Date.now() + cacheStaggerMs;
      while (Date.now() < deadline) {
        if (newProcessLaunchesBlocked() || providerCleanupFailureLatched() || usageLimitHits.length) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
      }
      if (newProcessLaunchesBlocked() || providerCleanupFailureLatched()) {
        throw new Error(launchFenceReason('Reviewer'));
      }
    };
    // A model-written path is matched to the exact changed-file path when the
    // checkout's directory listings identify it (see canonicalChangedPath),
    // so the identity and increment checks below compare the same string.
    // Known paths: the changed files AND the files of the prior blockers a
    // follow-up re-verifies (a blocker may sit in an unchanged usage-site
    // file), so a re-verification path canonicalizes to the prior key.
    const knownFiles = [...new Set([...files, ...priorBlockingList.map((finding) => finding.file)])];
    const canonicalByModelPath = new Map();
    const canonicalize = async (modelFiles) => {
      for (const file of new Set(modelFiles)) {
        if (canonicalByModelPath.has(file)) continue;
        canonicalByModelPath.set(file, await canonicalChangedPath(file, knownFiles, { checkout: worktree.checkout }));
      }
    };
    const canonicalFile = (file) => canonicalByModelPath.get(file) ?? file;
    const canonicalReview = async (review) => {
      await canonicalize(review.candidates.map((candidate) => candidate.file));
      return { ...review, candidates: review.candidates.map((candidate) => ({ ...candidate, file: canonicalFile(candidate.file) })) };
    };
    const runShard = async (shard) => {
      const provider = shardProviders[shard.index];
      await waitForCacheWarm(provider);
      const result = await shardReviewer({
        provider,
        roleIndex: shard.index,
        lane: 'shard',
        round,
        checkout: worktree.checkout,
        bundle: {
          ...bundle,
          providerExecutions: {
            push(record) {
              record.shard = shard.index + 1;
              providerExecutions.push(record);
              shardExecutions[shard.index].push(record);
            },
          },
        },
        shard,
        priorBlocking: priorBlockingList,
        priorBlockingPath,
      });
      if (round === 'follow-up') {
        const assigned = [...(shard.reverifyBlockers || []), ...(shard.unassignedBlockers || [])];
        if (assigned.length && Array.isArray(result?.prior_blocker_verdicts)) {
          await canonicalize([
            ...(result.candidates || []).map((candidate) => candidate.file),
            ...result.prior_blocker_verdicts.map((verdict) => verdict.file),
          ]);
          const canonicalized = {
            ...result,
            candidates: (result.candidates || []).map((candidate) => ({ ...candidate, file: canonicalFile(candidate.file) })),
            prior_blocker_verdicts: result.prior_blocker_verdicts.map((verdict) => ({ ...verdict, file: canonicalFile(verdict.file) })),
          };
          return reconcilePriorBlockerVerdicts(canonicalized, assigned);
        }
        return reconcilePriorBlockerVerdicts(result, assigned);
      }
      return result;
    };
    // Adjudication runs while the reviewers do (1.13.0): each review's
    // candidates join the stream as it settles. A round that will fail closed
    // stops sending, and a batch still queued for a slot is then skipped.
    let adjudicationHalted = false;
    let adjudicationStartedAt = null;
    // Room for every inherited blocker too: a full round of many shards may
    // leave more blockers than a small follow-up's own bound.
    const candidateBound = Math.min(LIMITS.maxRoundCandidates, Math.max(roundCandidateBound(shards.length), priorBlockingList.length + LIMITS.maxCandidates));
    const adjudicationStream = createAdjudicationStream({
      maxCandidates: candidateBound,
      followUp,
      priorBlocking: priorBlockingList,
      canonicalize: canonicalReview,
      // Every attempt, the retry included, checks the halt first: a round
      // that will fail closed launches no further adjudicator.
      dispatch: (batch, batchIndex) => pool.run(() => runProviderWithOneRetry(() => {
        if (adjudicationHalted || adjudicationStream.halted) {
          // Not a failure of the batch: the round had already stopped.
          throw Object.assign(new Error('Adjudication skipped: the round failed closed.'), { code: ADJUDICATION_SKIPPED });
        }
        return coordinator({
          provider: plan.coordinator,
          checkout: worktree.checkout,
          bundle,
          candidates: batch,
          batchIndex,
        }).then((value) => {
          // A batch that does not account for each of its candidates exactly
          // once is malformed output: it gets the batch's one retry.
          try {
            assertAdjudicationCoverage(batch, value);
          } catch (error) {
            throw markProviderFailure(error);
          }
          return value;
        });
      })),
      onDispatch: (batch) => {
        adjudicationStartedAt ??= Date.now();
        progress(`Adjudicating ${batch.length} candidate finding(s) in a fresh ${plan.coordinator} batch.`);
      },
    });
    // Stop adjudicating and wait for the batches already running. Returns a
    // batch that left an unverified process tree as `cleanup` (its
    // classification must reach the fail-closed error, which the watcher's
    // pause keys on), and every batch that failed as `failures`, which the
    // fallback's eligibility weighs with the round's other failures. A batch
    // skipped because the round had stopped is not a failure.
    const haltAdjudication = async () => {
      adjudicationHalted = true;
      adjudicationStream.stop();
      const sent = await adjudicationStream.drain();
      const failures = sent.map(({ settled }) => settled)
        .filter((settled) => settled?.status === 'rejected' && settled.reason?.code !== ADJUDICATION_SKIPPED);
      const failed = failures.find((settled) => processTreeCleanupFailureCode(settled.reason));
      return {
        cleanup: failed
          ? { code: processTreeCleanupFailureCode(failed.reason), message: `${plan.coordinator} coordinator: ${failed.reason?.message || String(failed.reason)}` }
          : null,
        failures,
      };
    };
    // A failed shard fails the round closed; a failed hypothesis or lens does
    // not, unless it left an unverified process tree.
    const streamShard = (result) => {
      if (result.status === 'fulfilled') adjudicationStream.add(result.value);
      else adjudicationStream.stop();
    };
    // Once the stream stops (a failed shard, a cleanup failure, the bound), a
    // batch still waiting for a slot is skipped when its slot comes.
    const streamOther = (result) => {
      if (result.status === 'fulfilled') adjudicationStream.add(result.value);
      else if (processTreeCleanupFailureCode(result.reason)) adjudicationStream.stop();
    };
    for (const kept of keptShards) if (kept) adjudicationStream.add(kept.review);
    const shardPromise = clock.time('shards', async () => {
      const settledPending = await settleShardWave(shards.filter((_, index) => !keptShards[index]), runShard, { pool, onSettled: streamShard });
      return shards.map((_, index) => (keptShards[index]
        ? { status: 'fulfilled', value: keptShards[index].review, retried: false, reused: true }
        : settledPending.shift()));
    });
    // Cross-model second opinion on small diffs (low risk, 1 shard) or the
    // largest code shard on high risk (when <= 4 shards), running concurrently
    // in the same pool with the opposite provider so no single model's blind
    // spot lets a bug through on small or critical code changes.
    let secondaryShardProviders = [];
    let secondaryShardPromise = Promise.resolve([]);
    const preferredOrder = preferCodex ? ['claude', 'codex', 'antigravity'] : ['claude', 'antigravity', 'codex'];
    const orderedSelected = preferredOrder.filter((provider) => selectedProviders.includes(provider));
    const dualPassProviders = author === 'grok' ? [...new Set(plan.reviewers)] : orderedSelected;
    if (dualPass && round === 'full' && dualPassProviders.length > 1 && shards.length > 0 && !providerFallback) {
      const targetShards = risk.level === 'low' && shards.length === 1
        ? [shards[0]]
        : risk.level === 'high' && shards.length <= 4
          ? [shards.filter((s) => s.kind === 'code').sort((a, b) => b.changedLines - a.changedLines)[0]].filter(Boolean)
          : [];
      if (targetShards.length) {
        secondaryShardProviders = targetShards.map((shard) => dualPassProviders.find((p) => p !== shardProviders[shard.index]) || dualPassProviders[0]);
        const secondaryTasks = targetShards.map((shard, idx) => () => secondaryShardReviewer({
          provider: secondaryShardProviders[idx],
          roleIndex: shards.length + 100 + idx,
          lane: 'shard-second-opinion',
          round,
          checkout: worktree.checkout,
          bundle: {
            ...bundle,
            providerExecutions: {
              push(record) {
                record.shard = shard.index + 1;
                record.secondOpinion = true;
                providerExecutions.push(record);
              },
            },
          },
          shard,
          priorBlocking: [],
          priorBlockingPath: null,
          secondaryFocus: 'concurrency/async interleaving, state transitions, error paths, security boundaries, and subtle caller/callee contract mismatches',
        }));
        secondaryShardPromise = clock.time('cross-model-second-opinion', () => settleReviewersWithRetry(secondaryTasks, { pool, onSettled: streamOther }));
      }
    }

    // Saved as soon as the wave settles, before anything can fail the round
    // closed, and removed once the round ends in a report: whatever stops it
    // in between, the rerun starts from the shards that completed.
    const keepCompletedShards = async (settled) => {
      const runs = settled.map((result, index) => {
        if (result.status === 'fulfilled') return 0;
        const before = checkpoint?.failures[assignments[index]]?.runs;
        return (Number.isInteger(before) && before > 0 ? before : 0) + 1;
      });
      if (!shards.length) return { shardRuns: runs, checkpointSaved: false };
      const completedAt = new Date().toISOString();
      try {
        await writeShardCheckpoint(context.paths, identity, {
          shards: Object.fromEntries(settled.flatMap((result, index) => (result.status === 'fulfilled'
            ? [[assignments[index], keptShards[index] ?? {
              review: result.value,
              completedAt,
              delivery: result.delivery ?? 'whole',
              executions: shardExecutions[index].map((record) => ({ ...record })),
            }]]
            : []))),
          failures: Object.fromEntries(settled.flatMap((result, index) => (result.status === 'fulfilled'
            ? []
            : [[assignments[index], { shard: index + 1, runs: runs[index] }]]))),
        });
        return { shardRuns: runs, checkpointSaved: true };
      } catch (error) {
        reviewerErrors.push(`The completed shard reviews could not be kept for a rerun: ${error?.message || String(error)}`);
        return { shardRuns: runs, checkpointSaved: false };
      }
    };

    if (scoutPromise) {
      const scoutAttempt = await scoutPromise;
      if (scoutAttempt.status === 'fulfilled') {
        hypotheses = (scoutAttempt.value?.hypotheses || []).slice(0, plan.maxHypotheses);
      } else {
        // A scout that left an unverified provider process tree fails the
        // review closed: launching more work on top of it would violate the
        // §5 fence. Let the in-flight shard wave settle first so its own
        // cleanup evidence is not lost.
        const scoutCleanupCode = processTreeCleanupFailureCode(scoutAttempt.reason);
        if (scoutCleanupCode) {
          // The shard reviews that completed beside the scout are kept too.
          await keepCompletedShards(await shardPromise);
          await secondaryShardPromise;
          await lanesPromise;
          const { cleanup: adjudicationCleanup } = await haltAdjudication();
          throw await buildFailClosedError({
            paths: context.paths,
            baseReport,
            summary: 'The scout provider process tree could not be verifiably cleaned up; the gate failed closed without spending further provider work.',
            errors: [scoutAttempt.reason?.message || String(scoutAttempt.reason), ...(adjudicationCleanup ? [adjudicationCleanup.message] : [])],
            code: scoutCleanupCode,
          });
        }
        scoutFailed = true;
        reviewerErrors.push(`scout: ${scoutAttempt.reason?.message || String(scoutAttempt.reason)}`);
      }
      if (hypotheses.length) {
        if (integrationReviewer) {
          const groups = groupHypotheses(hypotheses, LIMITS.maxIntegrationReviewers);
          progress(`Testing ${hypotheses.length} cross-file hypothes${hypotheses.length === 1 ? 'is' : 'es'} in ${groups.length} grouped integration reviewer(s).`);
          hypothesisProviders = groups.map((_, roleIndex) => plan.reviewers[roleIndex % plan.reviewers.length]);
          const integrationTasks = groups.map((group, roleIndex) => () => integrationReviewer({
            provider: hypothesisProviders[roleIndex],
            roleIndex: shards.length + roleIndex,
            checkout: worktree.checkout,
            bundle,
            hypotheses: group,
          }));
          hypothesisPromise = clock.time('hypotheses', () => settleReviewersWithRetry(integrationTasks, { pool, onSettled: streamOther }));
        } else {
          progress(`Testing ${hypotheses.length} narrow hypothes${hypotheses.length === 1 ? 'is' : 'es'}.`);
          hypothesisProviders = hypotheses.map((_, roleIndex) => plan.reviewers[roleIndex % plan.reviewers.length]);
          // Hypothesis role indexes are offset past the shard wave so candidate
          // ids stay unique across both waves.
          const hypothesisTasks = hypotheses.map((hypothesis, roleIndex) => () => hypothesisReviewer({
            provider: hypothesisProviders[roleIndex],
            roleIndex: shards.length + roleIndex,
            checkout: worktree.checkout,
            bundle,
            hypothesis,
          }));
          hypothesisPromise = clock.time('hypotheses', () => settleReviewersWithRetry(hypothesisTasks, { pool, onSettled: streamOther }));
        }
      }
    }
    const settledShards = await shardPromise;
    const { shardRuns, checkpointSaved } = await keepCompletedShards(settledShards);
    const shardRecords = shards.map(({ index, kind, files: shardFiles, changedLines, reverify }) => ({
      index, kind, files: shardFiles.length, changedLines, provider: shardProviders[index], reverify: Boolean(reverify),
      ...(settledShards[index].delivery ? { delivery: settledShards[index].delivery } : {}),
      ...(keptShards[index] ? { reused: true, reviewedAt: keptShards[index].completedAt, delivery: keptShards[index].delivery } : {}),
    }));
    const settledSecondary = await secondaryShardPromise;
    const settledHypotheses = await hypothesisPromise;
    // A shard-less diff (every changed file excluded from the textual patch
    // or without a textual hunk)
    // still gets the lens reviewer, so no reviewable head goes unreviewed.
    let settledLens = [];
    if (!shards.length) {
      progress(`Running ${plan.reviewers.length} bounded lens reviewer(s).`);
      // With no shard to own them, the lens reviewers re-verify the prior
      // blockers (as a bundle file) — as many as their result bound can
      // carry alongside new findings; the rest is carried forward.
      const lensCap = LIMITS.maxCandidates - LIMITS.maxReviewerCandidates;
      const lensBlockers = priorBlockingList.slice(0, lensCap);
      carriedForward.push(...priorBlockingList.slice(lensCap));
      settledLens = await clock.time('lens', () => settleReviewersWithRetry(
        plan.reviewers.map((provider, roleIndex) => async () => {
          const result = await reviewer({
            provider, roleIndex, checkout: worktree.checkout, bundle, round, priorBlocking: lensBlockers, priorBlockingPath,
          });
          if (round === 'follow-up' && lensBlockers.length) {
            if (Array.isArray(result?.prior_blocker_verdicts)) {
              await canonicalize([
                ...(result.candidates || []).map((candidate) => candidate.file),
                ...result.prior_blocker_verdicts.map((verdict) => verdict.file),
              ]);
              const canonicalized = {
                ...result,
                candidates: (result.candidates || []).map((candidate) => ({ ...candidate, file: canonicalFile(candidate.file) })),
                prior_blocker_verdicts: result.prior_blocker_verdicts.map((verdict) => ({ ...verdict, file: canonicalFile(verdict.file) })),
              };
              return reconcilePriorBlockerVerdicts(canonicalized, lensBlockers);
            }
            return reconcilePriorBlockerVerdicts(result, lensBlockers);
          }
          return result;
        }),
        { pool, onSettled: streamOther },
      ));
      reviewerErrors.push(...describeReviewerFailures(settledLens, plan.reviewers));
    }
    const settledReviewers = [...settledShards, ...settledSecondary, ...settledHypotheses, ...settledLens];
    // A failed shard is described once, with its files and size, in the
    // fail-closed error below; other paths keep the role line.
    const shardFailureLines = describeReviewerFailures(settledShards, shardProviders.map((provider) => `${provider} shard`));
    reviewerErrors.push(...shardFailureLines);
    reviewerErrors.push(...describeReviewerFailures(settledSecondary, secondaryShardProviders.map((provider) => `${provider} second-opinion shard`)));
    reviewerErrors.push(...describeReviewerFailures(settledHypotheses, hypothesisProviders.map((provider) => `${provider} hypothesis`)));
    const reviews = settledReviewers.filter((result) => result.status === 'fulfilled').map((result) => result.value);
    const lanesSettled = await lanesPromise;
    if (inheritedLanes && !settledLanes && lanesSettled.status === 'fulfilled') {
      const laneStage = clock.snapshot().find((stage) => stage.name === 'deterministic-lanes');
      rerunLanes = { value: lanesSettled.value, startedAt: laneStage?.startedAt ?? null, ms: laneStage?.ms ?? 0, identity: { ...identity } };
    }
    if (lanesSettled.status === 'rejected') {
      const { cleanup: adjudicationCleanup } = await haltAdjudication();
      // Whichever wave produced a cleanup classification, it must reach the
      // fail-closed error: the watcher's mandatory pause keys on it.
      const laneCode = processTreeCleanupFailureCode(lanesSettled.reason) || reviewerCleanupFailure(settledReviewers)?.code || adjudicationCleanup?.code || null;
      throw await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: laneCode
          ? 'A deterministic lane process tree could not be verifiably cleaned up; the gate failed closed.'
          : 'A deterministic lane failed unexpectedly; the gate failed closed.',
        errors: [...reviewerErrors, lanesSettled.reason?.message || String(lanesSettled.reason), ...(adjudicationCleanup ? [adjudicationCleanup.message] : [])],
        code: laneCode,
      });
    }
    // A usage limit anywhere in the round (a shard, the scout, a hypothesis,
    // a lens or an adjudication batch) leaves it without the provider set it
    // was planned for: it fails closed, and under `auto` the review restarts.
    if (usageLimitHits.length) {
      const { cleanup: adjudicationCleanup, failures: drainedBatches } = await haltAdjudication();
      const cleanupFailure = reviewerCleanupFailure(settledReviewers);
      // Every other failure that fails this round on its own counts too: a
      // failed shard, or every lens reviewer.
      const lensAllFailed = settledLens.length > 0 && settledLens.every((result) => result.status === 'rejected');
      throw await usageLimitFailure([
        ...reviewerErrors,
        ...(cleanupFailure ? [cleanupFailure.reason?.message || String(cleanupFailure.reason)] : []),
        ...(adjudicationCleanup ? [adjudicationCleanup.message] : []),
      ], cleanupFailure?.code || adjudicationCleanup?.code || null, [
        ...settledShards.filter((result) => result.status === 'rejected'),
        ...(lensAllFailed ? settledLens : []),
        ...drainedBatches,
      ]);
    }
    const lanes = lanesSettled.value || { lanes: [], findings: [] };
    // A shard is the ONLY reviewer of its hunks: a shard that failed after its
    // retry leaves them unreviewed, and a PASS over unreviewed hunks is the
    // silent gap sharded coverage exists to close. Fail closed — carrying any
    // sibling's process-tree cleanup classification, which the watcher's
    // mandatory pause keys on, whichever wave produced it.
    const failedShards = settledShards
      .map((result, index) => ({ result, shard: shards[index] }))
      .filter(({ result }) => result.status !== 'fulfilled');
    if (failedShards.length) {
      const { cleanup: adjudicationCleanup, failures: drainedBatches } = await haltAdjudication();
      for (const { result, shard } of failedShards) failedProvider(shardProviders[shard.index], result.reason, result.retried);
      throw fallbackStop(await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: shardFailureSummary({
          failed: failedShards.length,
          kept: checkpointSaved ? shards.length - failedShards.length : 0,
          repeated: failedShards
            .map(({ shard }) => ({ shard: shard.index + 1, runs: shardRuns[shard.index] }))
            .filter((entry) => entry.runs > 1),
        }),
        errors: [
          ...reviewerErrors.filter((line) => !shardFailureLines.includes(line)),
          ...failedShards.map(({ result, shard }) => describeFailedShard(shard, shardProviders[shard.index], result.reason, shardRuns[shard.index])),
          ...(adjudicationCleanup ? [adjudicationCleanup.message] : []),
        ],
        code: reviewerCleanupFailure(settledReviewers)?.code || adjudicationCleanup?.code || null,
        extra: {
          shards: shardRecords.map((record, index) => ({ ...record, completed: settledShards[index].status === 'fulfilled' })),
        },
      }), [...failedShards.map(({ result }) => result), ...drainedBatches]);
    }
    if (!reviews.length) {
      const { cleanup: adjudicationCleanup, failures: drainedBatches } = await haltAdjudication();
      settledLens.forEach((result, roleIndex) => {
        if (result.status === 'rejected') failedProvider(plan.reviewers[roleIndex], result.reason, result.retried);
      });
      const messages = [
        ...(reviewerErrors.length ? reviewerErrors : ['every required reviewer failed']),
        ...(adjudicationCleanup ? [adjudicationCleanup.message] : []),
      ];
      throw fallbackStop(await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: 'Every required review provider failed; the gate failed closed.',
        errors: messages,
        code: settledReviewers
          .filter((result) => result.status === 'rejected')
          .map((result) => providerTreeCleanupFailureCode(result.reason))
          .find(Boolean) || adjudicationCleanup?.code || null,
      }), [...settledLens.filter((result) => result.status === 'rejected'), ...drainedBatches]);
    }
    // A provider-tree cleanup failure fails the review closed even when
    // sibling reviewers succeeded: attesting or completing normally would
    // leave unverified provider processes running without pausing the
    // watcher (§5 safety fence).
    const partialCleanupFailure = reviewerCleanupFailure(settledReviewers);
    if (partialCleanupFailure) {
      const { cleanup: adjudicationCleanup } = await haltAdjudication();
      throw await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: 'A reviewer provider process tree could not be verifiably cleaned up; the gate failed closed without spending further provider work.',
        errors: [...reviewerErrors, partialCleanupFailure.reason?.message || String(partialCleanupFailure.reason), ...(adjudicationCleanup ? [adjudicationCleanup.message] : [])],
        code: partialCleanupFailure.code,
      });
    }
    const canonicalReviews = await Promise.all(reviews.map(canonicalReview));
    const streamed = await adjudicationStream.candidates();
    const candidates = streamed.candidates;
    if (streamed.overflow) {
      const { cleanup: adjudicationCleanup } = await haltAdjudication();
      // The kept reviews are what exceeded the bound: reusing them would
      // fail every rerun the same way, so the rerun reviews afresh.
      await removeShardCheckpoint(context.paths, identity).catch(() => {});
      throw await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: 'The independent candidate set exceeded its safe bound; the gate failed closed.',
        errors: [
          `Independent reviewers produced ${streamed.count} qualifying candidates; the bounded adjudication limit for this round is ${candidateBound}. The gate refuses to drop candidates or attest an incomplete review.`,
          ...(adjudicationCleanup ? [adjudicationCleanup.message] : []),
        ],
        code: adjudicationCleanup?.code || null,
        extra: {
          reviewerSummaries: reviews.map(({ provider, roleIndex, summary }) => ({
            provider,
            roleIndex,
            summary,
          })),
        },
      });
    }
    const heldBack = lowConfidenceCandidates(canonicalReviews, { priorBlocking: priorBlockingList });
    let adjudication = { summary: `Independent reviewers found no candidates at confidence ${LIMITS.candidateConfidenceFloor} or higher.`, findings: [] };
    let usedCoordinator = false;
    if (candidates.length && shouldSkipCoordinator(candidates, { followUp, priorBlocking: priorBlockingList })) {
      adjudication = {
        summary: 'Follow-up round found only P3 candidates; adjudication was skipped.',
        findings: candidates.map((candidate) => advisoryFromCandidate(
          candidate,
          'Follow-up rounds do not adjudicate P3 candidates.',
        )),
      };
    } else if (candidates.length) {
      usedCoordinator = true;
      let adjudicationRetried = false;
      let adjudicationFailures = [];
      try {
        const sentBatches = await adjudicationStream.finish();
        const startedAt = adjudicationStartedAt ?? Date.now();
        clock.record('adjudication', startedAt, Date.now() - startedAt);
        const settledBatches = sentBatches.map(({ settled }) => settled);
        // Among several failed batches, a process-tree cleanup failure must
        // win: it is the classification the watcher's mandatory pause keys on.
        const failedBatches = settledBatches.filter((result) => result.status !== 'fulfilled');
        const failed = failedBatches.find((result) => providerTreeCleanupFailureCode(result.reason)) || failedBatches[0];
        if (failed) {
          adjudicationRetried = failed.retried === true;
          adjudicationFailures = failedBatches.filter((result) => result.reason?.code !== ADJUDICATION_SKIPPED);
          throw failed.reason;
        }
        // Identity across heads comes from the REVIEWER's title (the one a
        // follow-up reviewer is told to reuse verbatim); the adjudicator keeps
        // its recalibrated priority, file and line.
        const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
        await canonicalize(settledBatches.flatMap((result) => result.value.findings.map((finding) => finding.file)));
        adjudication = {
          summary: settledBatches.map((result) => result.value.summary).join(' '),
          findings: settledBatches.flatMap((result) => result.value.findings).map((finding) => {
            const candidate = candidateById.get(finding.candidate_id);
            return candidate ? { ...finding, title: candidate.title, file: canonicalFile(finding.file) } : { ...finding, file: canonicalFile(finding.file) };
          }),
        };
        assertAdjudicationCoverage(candidates, adjudication);
        // Cross-batch duplicate consolidation: when streaming adjudication split
        // overlapping verified findings on the same file/region across different
        // batches (e.g. primary shard + second-opinion + integration passes), run
        // one bounded consolidation pass on only the colliding subset. Only
        // "Duplicate of <surviving verified id>" dismissals are accepted so a
        // real defect can never be silently dropped.
        if (consolidateDuplicates && sentBatches.length > 1) {
          const batchIndexById = new Map();
          sentBatches.forEach(({ batch }, idx) => {
            for (const item of batch) batchIndexById.set(item.id, idx);
          });
          const verifiedFindings = adjudication.findings.filter((finding) => finding.disposition === 'verified');
          const colliding = verifiedFindings.filter((a) => verifiedFindings.some((b) => (
            a.candidate_id !== b.candidate_id
            && batchIndexById.get(a.candidate_id) !== batchIndexById.get(b.candidate_id)
            && areCandidatesRelated(a, b, { lineWindow: 5 })
          )));
          if (colliding.length >= 2 && colliding.length <= LIMITS.maxCandidates) {
            progress(`Consolidating ${colliding.length} overlapping verified finding(s) across adjudication batches.`);
            const collidingCandidates = colliding.map((finding) => {
              const orig = candidateById.get(finding.candidate_id);
              return {
                ...(orig || {}),
                id: finding.candidate_id,
                title: finding.title,
                priority: finding.priority,
                file: finding.file,
                line: finding.line,
                scenario: finding.scenario || orig?.scenario || '',
                evidence: finding.reason || orig?.evidence || '',
                proposed_test: finding.proposed_test || orig?.proposed_test || '',
                confidence: orig?.confidence ?? 90,
                category: orig?.category || 'verified-overlap',
              };
            });
            const consolidation = await clock.time('consolidation', () => pool.run(() => runProviderWithOneRetry(() => (
              consolidationCoordinator({
                provider: plan.coordinator,
                checkout: worktree.checkout,
                bundle,
                candidates: collidingCandidates,
                batchIndex: sentBatches.length,
              })
            ))));
            if (consolidation.status === 'fulfilled') {
              const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
              const priorityRank = (priority) => (Object.hasOwn(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority] : 3);
              const priorKeys = new Set(priorBlockingList.map((item) => findingKey(item)));
              const verdicts = new Map((consolidation.value?.findings || []).map((f) => [f.candidate_id, f]));
              const collidingById = new Map(colliding.map((f) => [f.candidate_id, f]));
              const survivingVerified = new Set(
                colliding
                  .filter((f) => verdicts.get(f.candidate_id)?.disposition !== 'dismissed')
                  .map((f) => f.candidate_id),
              );
              adjudication = {
                ...adjudication,
                findings: adjudication.findings.map((finding) => {
                  const verdict = verdicts.get(finding.candidate_id);
                  if (!verdict || verdict.disposition !== 'dismissed') return finding;
                  const dupMatch = /^Duplicate of ([A-Za-z0-9._-]+)\b/i.exec(String(verdict.reason || '').trim());
                  if (!dupMatch || !survivingVerified.has(dupMatch[1]) || dupMatch[1] === finding.candidate_id) return finding;
                  const survivor = collidingById.get(dupMatch[1]);
                  if (!survivor) return finding;
                  // The dismissed finding and its named survivor must themselves be
                  // cross-batch related peers (not two unrelated pairs in `colliding`).
                  if (batchIndexById.get(finding.candidate_id) === batchIndexById.get(survivor.candidate_id)) return finding;
                  if (!areCandidatesRelated(finding, survivor, { lineWindow: 5 })) return finding;
                  // Never let a lower-priority survivor drop a higher-priority verified defect.
                  if (priorityRank(finding.priority) < priorityRank(survivor.priority)) return finding;
                  // Never let a differently titled survivor erase a persisting prior blocker's identity.
                  if (priorKeys.has(findingKey(finding)) && findingKey(survivor) !== findingKey(finding)) return finding;
                  return { ...finding, disposition: 'dismissed', reason: verdict.reason };
                }),
              };
            } else if (processTreeCleanupFailureCode(consolidation.reason)) {
              throw consolidation.reason;
            }
          }
        }
      } catch (error) {
        failedProvider(plan.coordinator, error, adjudicationRetried);
        // Every failed batch, or the error raised after them (a coverage or
        // canonicalization error of the gate's own), decides.
        throw fallbackStop(await buildFailClosedError({
          paths: context.paths,
          baseReport,
          summary: 'The required candidate adjudication failed; the gate failed closed.',
          errors: [`${plan.coordinator} coordinator: ${error?.message || String(error)}`],
          code: providerTreeCleanupFailureCode(error),
        }), adjudicationFailures.length ? adjudicationFailures : [{ reason: error, retried: false }]);
      }
    }

    if (usageLimitHits.length) throw await usageLimitFailure([]);
    // A prior blocker keeps its identity through a rename of its file: the
    // key convergence compares against is the one a reviewer produces at the
    // new path with the unchanged title.
    const priorBlockingKeys = new Set(priorBlockingList.map((finding) => findingKey(finding)));
    // A recorded deferral follows its file through a rename, exactly like a
    // prior blocker does — and the decision is RE-RECORDED under the new
    // key, so the pre-push check finds the same record the attestation
    // snapshot points at.
    const deferralsAtHead = new Map(deferrals);
    if (renamedTo.size && (deferrals.size || risk.level !== 'skip')) {
      // The same per-lineage lock every disposition writer takes; the set to
      // propagate is computed from the records re-read UNDER it, so a
      // disposition recorded while the reviewers ran is neither overwritten
      // nor left behind.
      const releaseDispositionLock = await acquireDispositionLock(context.paths, lineage);
      try {
        // The records on disk now are the truth: a key re-recorded while the
        // reviewers ran replaces the pre-review snapshot's copy.
        for (const [key, record] of await readDispositions(context.paths, lineage)) {
          deferralsAtHead.set(key, record);
        }
        for (const record of [...deferralsAtHead.values()]) {
          const currentFileExists = typeof record.file === 'string' && record.file
            ? await access(path.join(worktree.checkout, record.file)).then(() => true, () => false)
            : false;
          const renamedFile = renameTargetFor(record, renamedTo, { currentFileExists });
          if (!renamedFile) continue;
          const renamedKey = findingKey({ file: renamedFile, title: record.title });
          if (deferralsAtHead.has(renamedKey)) {
            // Destination already recorded (an earlier run whose source
            // removal failed): the stale source still goes.
            if (record.key !== renamedKey) {
              await removeDisposition(context.paths, lineage, record.key);
              deferralsAtHead.delete(record.key);
            }
            continue;
          }
          const previousFiles = [...(record.previousFiles || []), record.file];
          const renamedRecord = await recordDisposition(context.paths, lineage, {
            key: renamedKey,
            title: record.title,
            file: renamedFile,
            priority: record.priority,
            reason: record.reason,
            headSha: record.headSha,
            source: record.source || 'author',
            previousFiles,
          });
          deferralsAtHead.set(renamedKey, {
            ...record, key: renamedKey, file: renamedFile, previousFiles, at: renamedRecord.createdAt,
          });
          // The decision now lives under the new key; the old path is gone
          // from the head, so its key must not defer a later finding at a
          // reused path.
          await removeDisposition(context.paths, lineage, record.key);
          deferralsAtHead.delete(record.key);
        }
      } finally {
        await releaseDispositionLock();
      }
    }
    // Blockers no reviewer could re-verify this round stay verified and
    // persisting: silence is never evidence that a known defect is gone.
    // Every one of them is enforced (a recorded deferral makes it an
    // advisory); none is folded into a synthetic entry. Their number is
    // bounded by the lineage's own records, and a lineage that has
    // accumulated more unverified blockers than the adjudication bound is
    // beyond incremental review: it fails closed and names the way out.
    // A carried blocker whose file no longer exists at this head is settled
    // by the deletion itself — deterministic evidence, unlike reviewer
    // silence; the report notes it.
    const carriedGone = [];
    for (const finding of [...carriedForward]) {
      const present = typeof finding.file === 'string' && finding.file
        ? await access(path.join(worktree.checkout, finding.file)).then(() => true, () => false)
        : true;
      if (!present) carriedGone.push(finding);
    }
    if (carriedGone.length) {
      const gone = new Set(carriedGone);
      carriedForward.splice(0, carriedForward.length, ...carriedForward.filter((finding) => !gone.has(finding)));
      reviewerErrors.push(`${carriedGone.length} prior blocker(s) dropped: their file no longer exists at this head (${carriedGone.map((finding) => finding.file).join(', ')}).`);
    }
    if (carriedForward.length > LIMITS.maxRoundCandidates) {
      throw await buildFailClosedError({
        paths: context.paths,
        baseReport,
        summary: `${carriedForward.length} prior blockers could not be re-verified in this follow-up round, more than the ${LIMITS.maxRoundCandidates}-finding bound; fix or defer (npx --no-install rove-sentinel defer, using the earlier report that verified them) enough of them to fit, then rerun.`,
        errors: reviewerErrors,
      });
    }
    const carried = carriedForward.map((finding, index) => carriedFinding(
      finding, index, { deferral: deferralsAtHead.get(findingKey(finding)) ?? null },
    ));
    const enforcedFindings = [
      ...applyConvergencePolicy(
      [...adjudication.findings, ...lanes.findings],
      {
        round,
        incrementFiles: incrementFiles ? new Set(incrementFiles) : null,
        priorBlockingKeys,
        deferrals: deferralsAtHead,
        lateDiscoveriesUsed,
        repairRoundsUsed,
        p3Mode: reviewPolicy.config.p3Mode ?? 'require-disposition',
      },
      ),
      ...carried,
    ];
    const verified = blockingFindings(enforcedFindings);
    const advisories = advisoryFindings(enforcedFindings);
    const dismissed = enforcedFindings.filter((finding) => finding.disposition === 'dismissed');
    const native = enforcedFindings.filter(
      (finding) => finding.disposition === 'needs_native_evidence',
    );
    const evidenceAccepted = native.length > 0 && typeof nativeEvidence === 'string' && nativeEvidence.trim().length >= 8;
    const status = verified.length
      ? 'fail'
      : native.length && !evidenceAccepted
        ? 'needs_native_evidence'
        : 'pass';
    const pending = undisposedAdvisories(enforcedFindings, deferralsAtHead);
    const summaryWith = (laneNotes) => [
      adjudication.summary,
      advisories.length
        ? `${advisories.length} lower-severity finding(s) remain visible as non-blocking advisories under the bounded-convergence policy${pending.length ? `; ${pending.length} of them need a fix or a recorded deferral before this head can be pushed` : ''}.`
        : '',
      laneNotes.length ? `Deterministic lanes — ${laneNotes.join('; ')}.` : '',
      carriedForward.length ? `${carriedForward.length} prior blocker(s) could not be re-verified this round and are carried forward as still present.` : '',
    ].filter(Boolean).join(' ');
    const summary = summaryWith(laneNotesOf(lanes.lanes));
    const publicSummary = summaryWith(publicLaneNotes(lanes.lanes));
    const resultConvergence = {
      ...convergence,
      // A late-discovery round this head already spent stays spent on a rerun
      // of it, as its reviewed-head count does (1.21.1).
      lateDiscoveriesUsed: Math.max(
        lateDiscoveriesUsed + lateDiscoveriesConsumed(enforcedFindings),
        Number.isInteger(ownRecord?.lateDiscoveries) ? ownRecord.lateDiscoveries : 0,
      ),
      blockingReasons: verified.map((finding) => finding.blockingReason),
      undisposedAdvisories: pending.length,
    };
    const stages = clock.snapshot();
    const report = await writeReport(context.paths, {
      ...baseReport,
      convergence: resultConvergence,
      status,
      summary,
      publicSummary,
      round,
      followUpBaseSha,
      shards: shardRecords,
      deterministicLanes: lanes.lanes,
      stages,
      reviewerSummaries: reviews.map(({ provider, roleIndex, summary: reviewerSummary }) => ({
        provider,
        roleIndex,
        summary: reviewerSummary,
      })),
      errors: reviewerErrors,
      findings: enforcedFindings,
      lowConfidenceCandidates: heldBack,
      actionableCount: verified.length + (evidenceAccepted ? 0 : native.length),
      advisoryCount: advisories.length,
      nativeEvidence: evidenceAccepted ? nativeEvidence.trim() : null,
    });

    // Native-evidence findings are unresolved actionable work too: they
    // travel with the lineage so a follow-up round re-verifies their files
    // even when the repair does not touch them — until the evidence settles
    // them, after which they are not blockers for the next head.
    await recordLineageReview(context.paths, lineage, {
      headSha,
      reportId: report.id,
      providerSelection: selectedProviders,
      modelSettings: modelSettings(effectiveConfig),
      status,
      blockingFindings: [
        ...[...verified, ...(evidenceAccepted ? [] : native)].map((finding) => ({
          key: finding.findingKey || findingKey(finding),
          title: finding.title,
          file: finding.file,
          priority: finding.priority,
          line: finding.line ?? null,
          scenario: finding.scenario ?? '',
        })),
      ],
      lateDiscoveries: resultConvergence.lateDiscoveriesUsed,
      reviewedHeads: repairRoundsUsed + 1,
    });
    // The round ended in a report: nothing is left to resume.
    await removeShardCheckpoint(context.paths, identity).catch(() => {});
    if (status !== 'pass') {
      completedResult = { ...report, reportId: report.id, scoutFailed };
      return completedResult;
    }
    const mode = evidenceAccepted
      ? advisories.length
        ? 'reviewed-with-native-evidence-and-advisories'
        : 'reviewed-with-native-evidence'
      : advisories.length
        ? 'reviewed-with-advisories'
        : 'reviewed';
    completedResult = await writeAttestation(context.paths, identity, {
      risk: risk.level,
      mode,
      round,
      summary,
      publicSummary,
      providers: [...new Set([...plan.reviewers, ...(usedCoordinator ? [plan.coordinator] : [])])],
      providerExecutions,
      modelDiversity: baseReport.modelDiversity,
      ...(baseReport.providerFallback ? { providerFallback: baseReport.providerFallback } : {}),
      ...accountEvidence,
      reportId: report.id,
      providerSelection: selectedProviders,
      modelSettings: modelSettings(effectiveConfig),
      ...(reviewOverride ? { reviewOverride, reviewOverrideDigest } : {}),
      lineage,
      followUpBaseSha,
      shards: report.shards,
      findings: advisories,
      dismissedFindings: dismissed,
      actionableCount: 0,
      advisoryCount: advisories.length,
      convergence: resultConvergence,
      stages,
      deterministicLanes: lanes.lanes,
      nativeEvidence: evidenceAccepted ? nativeEvidence.trim() : null,
    });
    return completedResult;
  } catch (error) {
    operationError = error;
    if (usageLimitHits.length && error && typeof error === 'object') {
      // What the restart needs, and the record `status` and `doctor` show
      // under any provider requirement. Under `auto` the checkpoint of a
      // round that mixed providers is not kept: the restart starts afresh.
      error.providerMode = providerMode;
      error.providerSelection = selectedProviders;
      error.allowancePreflight = { low: lowProviders, leftOut: allowanceChoice.leftOut, author, read: allowanceWasRead };
      // A provider reviewing under one of the user's accounts is held per
      // account; any other per provider, as before.
      const accountLabel = (provider) => accountSelection[provider]?.label;
      try {
        const recorded = await recordProviderHolds(context.paths, usageLimitHits.filter((hit) => !accountLabel(hit.provider)));
        const accountHits = usageLimitHits.filter((hit) => accountLabel(hit.provider)).map((hit) => ({ ...hit, label: accountLabel(hit.provider) }));
        const accountRecorded = accountHits.length ? await recordAccountHolds(context.paths, accountHits) : {};
        error.providerHoldRecords = Object.fromEntries(usageLimitHits.map((hit) => [hit.provider, accountLabel(hit.provider)
          ? accountHoldOf(accountRecorded, hit.provider, accountLabel(hit.provider)) : recorded[hit.provider]]));
      } catch (recordError) {
        error.providerHoldRecords = Object.fromEntries(usageLimitHits.map((hit) => [hit.provider, providerHoldRecord(hit)]));
        error.message = `${error.message} The usage-limit record could not be written: ${recordError?.message || String(recordError)}`;
      }
      const limited = [...new Set(usageLimitHits.map((hit) => hit.provider))];
      const describeHold = (provider) => {
        const record = error.providerHoldRecords[provider] ?? providerHoldRecord(usageLimitHits.find((hit) => hit.provider === provider));
        return accountLabel(provider) ? describeAccountHold(provider, accountLabel(provider), record) : describeProviderHold(provider, record);
      };
      error.message = `${error.message} ${limited.map(describeHold).join('; ')}.`;
      if (providerMode === 'auto') await removeShardCheckpoint(context.paths, identity).catch(() => {});
    }
    if ((usageLimitHits.length || providerFailures.length) && error?.providerFallbackEligible === true && !roundVeto) {
      // Every provider whose work failed this round, a usage limit first:
      // what the restart under `auto` needs, and nothing else.
      error.providerFailures = [
        ...usageLimitHits.map((hit) => ({ ...hit, reason: 'usage-limit', retried: false })),
        ...providerFailures,
      ];
      error.providerMode = providerMode;
      error.providerSelection = selectedProviders;
      error.allowancePreflight = { low: lowProviders, leftOut: allowanceChoice.leftOut, author, read: allowanceWasRead };
      error.reviewIdentity = identity;
      // The exact commits and branch this round reviewed: every restart
      // reviews them again, never what HEAD or the base names by then.
      error.reviewTarget = { base: baseSha, head: headSha, branch };
      // The lane result a settlement handed over, or the one this round ran
      // in its place under a newly installed policy: the restart enforces it
      // rather than running the lanes again (1.21.1).
      error.settledLanes = settledLanes ?? rerunLanes;
      // Labels only: the account each provider used, and the others usable.
      error.accountSelection = Object.fromEntries(Object.entries(accountSelection).map(([provider, account]) => [provider, account.label]));
      error.accountAlternatives = accountAlternatives;
    }
    throw error;
  } finally {
    const cleared = [...succeededProviders].filter((provider) => !usageLimitHits.some((hit) => hit.provider === provider));
    const clearedProviders = cleared.filter((provider) => !accountSelection[provider]);
    const clearedAccounts = cleared.filter((provider) => accountSelection[provider])
      .map((provider) => ({ provider, label: accountSelection[provider].label }));
    if (clearedProviders.length) await clearProviderHolds(context.paths, clearedProviders).catch(() => {});
    if (clearedAccounts.length) await clearAccountHolds(context.paths, clearedAccounts).catch(() => {});
    const cleanupErrors = [];
    for (const cleanup of [bundle?.cleanup, worktree.cleanup]) {
      if (!cleanup) continue;
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    await reconcileCleanupFailure({
      cleanupErrors,
      operationError,
      completedResult,
      revokePass: () => removeAttestation(context.paths, identity),
    });
  }
}

function formatFindingReason(finding) {
  return `${finding.reason}${finding.advisoryReason ? ` (${finding.advisoryReason})` : ''}`;
}

function formatStages(stages) {
  if (!Array.isArray(stages) || !stages.length) return '';
  const label = (ms) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${Math.round(ms / 1000)}s`);
  return `Stages: ${stages.map((stage) => `${stage.name} ${label(stage.ms)}`).join(' · ')}`;
}

function formatLocation(finding) {
  return `${finding.file}${finding.line ? `:${finding.line}` : ''}`;
}

/** The fallback as reports and attestations record it. */
function fallbackEvidence({ dropped, reason, resetAt, retryAfter, message }) {
  return { dropped, reason, resetAt, retryAfter, message };
}

export function formatGateResult(result) {
  const head = result.identity?.headSha?.slice(0, 12) || 'unknown';
  const overrideLine = result.reviewOverride
    ? `Temporary ${result.reviewOverride.scope === 'one-shot' ? 'one-shot' : 'branch'} override: ${formatReviewOverride(result.reviewOverride)}`
    : '';
  if (result.status === 'planned') {
    const planSuffix = overrideLine
      ? ` ${overrideLine}.`
      : result.reviewOverrideCleared
        ? ' Clears temporary branch override (returns to installed policy defaults).'
        : '';
    if (result.settlesFrom) {
      return `PLAN ${head}: ${result.risk} risk; ${result.round || 'full'} round; settles from report ${result.settlesFrom} of this exact head with the recorded deferrals, without a reviewer, unless a lane that had hits cannot run to completion or an applied deferral is removed first (gate --force reviews it afresh).${planSuffix}`;
    }
    return `PLAN ${head}: ${result.risk} risk; ${result.round || 'full'} round; ${result.plan.reviewers.join(' + ') || 'no'} reviewers; up to ${result.plan.maxShards ?? 0} shard(s); coordinator ${result.plan.coordinator || 'none'}.${planSuffix}`;
  }
  const dismissed = (result.dismissedFindings || (result.findings || []).filter((finding) => finding.disposition === 'dismissed'));
  const dismissedLines = dismissed.map(
    (finding) => `- DISMISSED ${finding.priority} ${formatLocation(finding)} — ${finding.title}: ${finding.reason}`,
  );
  const pending = (result.findings || []).filter((finding) => finding.disposition === 'advisory' && finding.requiresDisposition);
    const deferrableBlockers = (result.findings || []).filter((finding) => finding.disposition === 'verified' && finding.deferrable === true);
  const budgetReached = result.convergence?.repairRoundsUsed >= (result.convergence?.repairRoundBudget ?? Infinity);
  const budgetHint = deferrableBlockers.length
    ? `\n${budgetReached ? `This branch has used ${result.convergence.repairRoundsUsed} reviewed heads on this base (budget ${result.convergence.repairRoundBudget}): the` : 'The'} persisting${budgetReached ? ', late-discovery, repair-introduced and new' : ' and late-discovery'} blocker(s) above may be deferred with a published reason instead of another round —\n  ${deferCommand({ headSha: result.identity?.headSha, reportId: result.reportId, baseSha: result.identity?.baseSha, branch: result.lineage?.branch ?? result.branch, findingIds: deferrableBlockers.map((finding) => finding.candidate_id) })}`
    : '';
  const pendingHint = pending.length
    ? `\n${pending.length} advisor${pending.length === 1 ? 'y' : 'ies'} need a fix or a recorded deferral before this head can be pushed: fix and rerun, or\n  ${deferCommand({ headSha: result.identity?.headSha, reportId: result.reportId, baseSha: result.identity?.baseSha, branch: result.lineage?.branch ?? result.branch, findingIds: pending.map((finding) => finding.candidate_id) })}`
    : '';
  const stages = formatStages(result.stages);
  const selection = result.providerSelection?.length ? `Providers: ${result.providerSelection.join(' + ')}${result.providerSelection.length === 1 ? ' (single-provider review; no cross-model diversity)' : ''}` : '';
  const trailer = [selection, overrideLine, formatProviderFallback(result.providerFallback), ...formatAccounts(result), formatAllowance(result.allowance), stages, ...dismissedLines].filter(Boolean).join('\n');
  if (result.status === 'pass') {
    const cache = result.cached ? ' (cached exact-SHA attestation)' : '';
    const advisories = (result.findings || []).filter((finding) => finding.disposition === 'advisory');
    const lines = advisories.map(
      (finding) =>
        `- ADVISORY ${finding.priority} ${formatLocation(finding)} — ${finding.title}: ${formatFindingReason(finding)}`,
    );
    return `PASS ${head}: ${result.summary}${cache}${lines.length ? `\n${lines.join('\n')}` : ''}${pendingHint}${trailer ? `\n${trailer}` : ''}`;
  }
  const findings = (result.findings || []).filter((finding) => finding.disposition !== 'dismissed');
  const lines = findings.map(
    (finding) =>
      `- ${finding.disposition === 'advisory' ? 'ADVISORY ' : ''}${finding.priority} ${formatLocation(finding)} — ${finding.title}: ${formatFindingReason(finding)}${finding.blockingReason && finding.blockingReason !== 'first-review' && finding.blockingReason !== 'always' ? ` [${finding.blockingReason}]` : ''}${finding.candidate_id ? ` (${finding.candidate_id})` : ''}`,
  );
  return `${String(result.status).toUpperCase()} ${head}: ${result.summary}${lines.length ? `\n${lines.join('\n')}` : ''}${budgetHint}${pendingHint}${trailer ? `\n${trailer}` : ''}`;
}
