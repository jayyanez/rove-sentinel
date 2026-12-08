#!/usr/bin/env node

import path from 'node:path';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';

import { GATE_VERSION, LIMITS } from './constants.mjs';
import { initializeRepository } from './init.mjs';
import { HELP } from './help.mjs';
import { formatLimits, sentinelLimits } from './limits.mjs';
import { detectLintTools } from './toolLanes.mjs';
import { firstUseToolsNotice, formatToolsNotice, installPlan, installTools, missingTools } from './tools.mjs';
import { readReviewPolicy, loadInstalledReviewPolicy, policyForLocalCheck } from './context.mjs';
import { checkModels } from './modelCheck.mjs';
import { describeProviderHold, readProviderHolds } from './usageLimits.mjs';
import { describeAccountHold, loadAccounts, readAccountState, requesterAccountKeys } from './accounts.mjs';
import { checkForUpdates, formatUpdateCheck } from './updates.mjs';
import { automaticUpdate, configureAutomaticUpdates, reviewNotices, updateInformation } from './automatic-updates.mjs';
import { registerEngineProcess } from './engine-store.mjs';
import { repairOptions, repairStoppedStep } from './process.mjs';
import { formatRepair, repairRepository } from './repair.mjs';

import { runWatcher } from './daemon.mjs';
import {
  DETACHED_LOG_ENV,
  appendDetachedExitMarker,
  defaultDetachLogPath,
  startDetachedGate,
} from './detach.mjs';
import { currentBranch, findRepoRoot, mergeBase, resolveCommit } from './git.mjs';
import { guiEvidenceRefusal } from './prepush.mjs';
import { deferFindings } from './dispositions.mjs';
import { buildLedgerEntries, formatLedgerResult } from './ledger.mjs';
import { createGateContext, formatGateResult, runGate } from './gate.mjs';
import {
  gateStatus,
  watcherReport,
  installGate,
  pauseReviewGate,
  recoverReviewGate,
  resumeReviewGate,
  uninstallGate,
  verifyPrerequisites,
} from './install.mjs';
import { runPrePush } from './prepush.mjs';

function parseArgs(args) {
  const options = {};
  const positional = [];
  const valueFlags = new Set(['base', 'head', 'branch', 'author', 'risk', 'provider', 'model', 'effort', 'native-evidence', 'repo', 'reason', 'state-root', 'ref-type', 'finding', 'report', 'pr', 'heading', 'log', 'accounts', 'config', 'intent']);
  const freeformValueFlags = new Set(['intent', 'reason', 'native-evidence', 'heading']);
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (!value.startsWith('--')) {
      positional.push(value);
      continue;
    }
    const eq = value.indexOf('=');
    const rawKey = value.slice(2);
    const splitKey = eq === -1 ? rawKey : value.slice(2, eq);
    if (valueFlags.has(splitKey)) {
      if (eq !== -1) {
        const inlineValue = value.slice(eq + 1);
        if (!inlineValue) throw new Error(`--${splitKey} requires a value.`);
        options[splitKey] = inlineValue;
      } else {
        const next = args[index + 1];
        if (!next || (!freeformValueFlags.has(splitKey) && next.startsWith('--'))) {
          throw new Error(`--${splitKey} requires a value.`);
        }
        options[splitKey] = next;
        index += 1;
      }
    } else if (rawKey.startsWith('no-')) {
      options[rawKey.slice(3)] = false;
    } else {
      options[rawKey] = true;
    }
  }
  return { options, positional };
}

function print(value, json = false) {
  process.stdout.write(`${json ? JSON.stringify(value, null, 2) : value}\n`);
}

// Git feeds the pre-push ref updates on stdin. Consume the STREAM rather than
// the raw descriptor. Two descriptor-based spellings are both wrong here:
// `fs/promises`'s readFile rejects a numeric fd outright ("path must be of
// type string"), which rejected every push; and `readFileSync(0)` can fail
// with EAGAIN once fd 0 is non-blocking, which on POSIX is caused by merely
// touching `process.stdin` — so a TTY guard written against that property
// creates the very hazard it looks defensive about. Reading the stream leaves
// readiness to libuv, so a payload split across chunks is assembled rather
// than truncated, on every platform.
//
// `isatty(0)` answers the interactive case WITHOUT constructing that stream,
// so an operator invocation reports no refs instead of blocking on EOF.
// Bounded: the reader retains every chunk and the parser then builds a ref
// array from all of it, so an oversized payload would grow until the heap gave
// out. Refuse past the bound instead — throwing here ends the iteration, which
// destroys the stream, and the hook's own catch reports it as a failed push.
async function readHookInput() {
  if (isatty(0)) return '';
  // Count BYTES, so keep the chunks as Buffers and decode once at the end.
  // Decoding first and measuring `String.length` would count UTF-16 code
  // units, and a non-BMP character costs four UTF-8 bytes but only two of
  // those — a limit named and reported in bytes would then pass nearly twice
  // its stated size. Ref names may legitimately be non-ASCII.
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > LIMITS.maxHookInputBytes) {
      throw new Error(
        `Pre-push input exceeded ${LIMITS.maxHookInputBytes} bytes. Push fewer refs at once, or report this if an ordinary push reached that size.`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The installed policy's configuration, or the repository's when none is installed. */
function warnOfWatcher(watcher, scheduler) {
  if (watcher?.state === 'stopped') process.stderr.write(`The review watcher is stopped: ${watcher.reason} ${watcher.action}\n`);
  if (watcher?.state === 'failing') process.stderr.write(`The review watcher runs but is failing: ${watcher.reason} ${watcher.action}\n`);
  if (watcher?.state === 'unknown') process.stderr.write(`The review watcher's state is unknown: ${watcher.reason}\n`);
  else if (scheduler?.error) process.stderr.write(`The scheduler could not be read: ${scheduler.error}\n`);
}

async function installedConfig(repoRoot) {
  try {
    const root = await findRepoRoot(repoRoot);
    const context = await createGateContext(root);
    return (await loadInstalledReviewPolicy(context.paths)).config;
  } catch {
    try {
      return (await readReviewPolicy(await findRepoRoot(repoRoot))).config;
    } catch {
      return {};
    }
  }
}

/** The first time a review runs on this machine with tools missing, say so. */
async function toolsNoticeOnce(repoRoot) {
  try {
    const notice = await firstUseToolsNotice({ config: await installedConfig(repoRoot) });
    if (notice) process.stderr.write(`${notice}\n`);
  } catch {
    // A notice never changes a review.
  }
}

async function ask(question) {
  const { createInterface } = await import('node:readline/promises');
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await prompt.question(question);
  } finally {
    prompt.close();
  }
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  const { options, positional } = parseArgs(rest);
  const repoRoot = options.repo || process.cwd();
  registerEngineProcess(GATE_VERSION, fileURLToPath(import.meta.url));
  if (options.help) {
    print(HELP);
    return;
  }
  if (command === '--version' || command === 'version') {
    print(GATE_VERSION);
    return;
  }
  // The linter tools this machine lacks, and installing them (1.13.0).
  if (command === 'tools') {
    const config = await installedConfig(repoRoot);
    const missing = await missingTools({ config });
    if (!options.install) {
      const plan = installPlan(missing);
      print(options.json
        ? { missing, manager: plan.manager, instructions: plan.instructions }
        : formatToolsNotice(missing) || 'Every linter tool Sentinel uses is installed on this machine.', Boolean(options.json));
      return;
    }
    // Every outcome is printed as JSON under --json, like the install result.
    const outcome = (text, value) => print(options.json ? value : text, Boolean(options.json));
    if (!missing.length) {
      outcome('Every linter tool Sentinel uses is installed on this machine.', { installed: [], failed: [], missing: [], note: 'every linter tool is already installed' });
      return;
    }
    const plan = installPlan(missing);
    if (!plan.manager) {
      outcome(formatToolsNotice(missing), { installed: [], failed: [], missing, note: plan.note || 'no supported package manager on this platform; install them by hand', instructions: plan.instructions });
      process.exitCode = 1;
      return;
    }
    if (!options.yes) {
      const consent = isatty(0) ? await ask(`Install ${plan.managed.join(', ')} with ${plan.manager}? [y/N] `) : '';
      if (!/^y(?:es)?$/i.test(consent.trim())) {
        const note = isatty(0) ? 'Nothing was installed.' : `Nothing was installed: rerun with --yes to install ${plan.managed.join(', ')} with ${plan.manager}.`;
        outcome(note, { installed: [], failed: [], missing, note: isatty(0) ? 'declined' : 'consent required: rerun with --yes' });
        process.exitCode = 1;
        return;
      }
    }
    const result = await installTools({ config, progress: (message) => process.stderr.write(`${message}\n`) });
    print(options.json ? result : [
      result.installed.length ? `Installed: ${result.installed.join(', ')}.` : null,
      ...result.failed.map((entry) => `Could not install ${entry.tool}: ${entry.detail}`),
      !result.installed.length && !result.failed.length ? `Nothing was installed: ${result.note}.` : null,
      ...(result.instructions || []).map((line) => `  ${line}`),
      result.missing.length ? `Still missing: ${result.missing.join(', ')}.` : 'Every linter tool Sentinel uses is installed. Running reviews pick them up; restart the watcher if it cannot find them.',
    ].filter(Boolean).join('\n'), Boolean(options.json));
    if (result.missing.length) process.exitCode = 1;
    return;
  }
  // What this engine accepts (1.13.0): no repository or policy needed.
  if (command === 'limits') {
    print(options.json ? sentinelLimits() : formatLimits(), Boolean(options.json));
    return;
  }
  // An update the watcher keeps waiting, and a pause left for days, are said where people look.
  if (['gate', 'pre-push', 'doctor', 'status'].includes(command) && process.env.ROVE_SENTINEL_UPDATE_NOTIFICATIONS !== '0') {
    try {
      // The state the command itself uses: a review's --state-root selects another one.
      const context = await createGateContext(repoRoot, { stateRoot: ['gate', 'pre-push'].includes(command) ? options['state-root'] : undefined });
      for (const notice of await reviewNotices(context.paths, path.basename(context.repoRoot))) process.stderr.write(`${notice}\n`);
    } catch { /* Notifications cannot change review behavior. */ }
  }
  if (command === 'update-check') {
    const result = await checkForUpdates({ force: Boolean(options.force),
      enabled: options['update-check'] !== false && process.env.ROVE_SENTINEL_UPDATE_CHECK !== '0' });
    print(options.json ? result : formatUpdateCheck(result), Boolean(options.json));
    return;
  }
  if (command === 'auto-update' || command === 'update') {
    const result = await automaticUpdate({ repoRoot, force: command === 'update' });
    print(result, true);
    if (['failed', 'recovery-required', 'download-failed'].includes(result.status)) process.exitCode = 1;
    return;
  }
  if (command === 'updates') {
    const context = await createGateContext(repoRoot);
    if (options.enable && options.disable) throw new Error('Choose --enable or --disable.');
    print(options.enable || options.disable
      ? await configureAutomaticUpdates(context, Boolean(options.enable)) : await updateInformation(context.paths), true);
    return;
  }
  if (command === 'init') {
    print(await initializeRepository(repoRoot), true);
    return;
  }
  if (command === 'doctor') {
    const root = await findRepoRoot(repoRoot);
    // First: a stopped watcher matters most when a later check fails.
    const { watcher, scheduler } = await watcherReport(root);
    warnOfWatcher(watcher, scheduler);
    // Desired configuration is used only for an explicit pre-install probe.
    const context = await createGateContext(root);
    // --config probes a local installation's configuration file before installing.
    const policy = options.config ? await readReviewPolicy(root, { configFile: options.config })
      : options['project-config'] ? await readReviewPolicy(root)
      : await loadInstalledReviewPolicy(context.paths).catch(async (error) => {
        if (!String(error.message).includes('no installed policy snapshot')) throw error;
        return readReviewPolicy(root);
      });
    const accounts = await loadAccounts({ file: options.accounts });
    const result = await verifyPrerequisites(root, { config: policy.config, accounts });
    result.lintTools = await detectLintTools({ config: policy.config });
    const missingLintTools = await missingTools({ config: policy.config });
    if (missingLintTools.length) result.lintToolsInstall = formatToolsNotice(missingLintTools);
    if (options['test-models']) result.modelChecks = await checkModels(root, {
      config: policy.config, selected: result.providers.selected,
    });
    result.updates = await checkForUpdates({ enabled: options['update-check'] !== false
      && process.env.ROVE_SENTINEL_UPDATE_CHECK !== '0' });
    result.watcher = watcher;
    result.scheduler = scheduler;
    // Live usage-limit records; the probe above does not apply them.
    result.providerHolds = await readProviderHolds(context.paths).catch(() => ({}));
    for (const [provider, record] of Object.entries(result.providerHolds)) {
      process.stderr.write(`${describeProviderHold(provider, record)}.\n`);
    }
    if (accounts) {
      // By label: never a folder.
      result.accountHolds = (await readAccountState(context.paths).catch(() => ({ holds: {} }))).holds;
      for (const [provider, holds] of Object.entries(result.accountHolds)) {
        for (const [label, record] of Object.entries(holds)) process.stderr.write(`${describeAccountHold(provider, label, record)}.\n`);
      }
    }
    print(result, true);
    return;
  }
  if (command === 'gate' && options.detach) {
    const root = await findRepoRoot(repoRoot);
    print(await startDetachedGate({
      cliPath: fileURLToPath(import.meta.url),
      args: rest,
      cwd: process.cwd(),
      // By default in the repository's state folder, never in its files.
      logPath: options.log ? path.resolve(options.log)
        : defaultDetachLogPath((await createGateContext(root, { stateRoot: options['state-root'] })).stateRoot),
      exclusive: !options.log,
    }), true);
    return;
  }
  if (command === 'gate') {
    if (!options.json) await toolsNoticeOnce(repoRoot);
    const result = await runGate({
      repoRoot,
      base: options.base,
      head: options.head,
      branch: options.branch,
      author: options.author,
      risk: options.risk,
      provider: options.provider,
      model: options.model,
      effort: options.effort,
      nativeEvidence: options['native-evidence'],
      prIntent: options.intent,
      stateRoot: options['state-root'],
      force: options.force,
      dryRun: options['dry-run'],
      progress: (message) => process.stderr.write(`${message}\n`),
      accounts: await loadAccounts({ file: options.accounts }),
      // This shell asks for the review: its account is the author's.
      requesterAccounts: requesterAccountKeys(process.env),
    });
    print(options.json ? result : formatGateResult(result), options.json);
    if (!['pass', 'planned'].includes(result.status)) process.exitCode = 1;
    return;
  }
  if (command === 'defer') {
    const result = await deferFindings({
      repoRoot,
      stateRoot: options['state-root'],
      base: options.base,
      head: options.head,
      branch: options.branch,
      reportId: options.report,
      findingIds: String(options.finding || '').split(',').map((id) => id.trim()).filter(Boolean),
      reason: options.reason,
    });
    print(result, true);
    return;
  }
  if (command === 'ledger') {
    const result = await buildLedgerEntries({
      repoRoot,
      stateRoot: options['state-root'],
      pr: options.pr ?? positional[0],
      write: Boolean(options.write),
      heading: options.heading,
    });
    print(options.json ? result : formatLedgerResult(result), options.json);
    return;
  }
  if (command === 'watch') {
    const result = await runWatcher({
      repoRoot,
      stateRoot: options['state-root'],
      once: options.once,
      github: options.github !== false,
      progress: options.daemon ? () => {} : (message) => process.stderr.write(`${message}\n`),
    });
    if (!options.daemon) print(result, true);
    return;
  }
  if (command === 'pre-push') {
    const input = await readHookInput();
    const result = await runPrePush({
      repoRoot,
      stateRoot: options['state-root'],
      remoteName: positional[0],
      input,
    });
    print(result, true);
    return;
  }
  if (command === 'design-evidence') {
    // Same check the pre-push hook runs, so an agent can settle it before
    // pushing. Committed history only: the base is the real merge base of
    // --base (default origin/main) and --head (default HEAD).
    const root = await findRepoRoot(repoRoot);
    const headSha = await resolveCommit(root, options.head || 'HEAD');
    const baseSha = await mergeBase(root, await resolveCommit(root, options.base || 'origin/main'), headSha);
    const branch = options.branch || await currentBranch(root);
    if (!branch) {
      throw new Error('design-evidence needs a branch name to derive the evidence folder; pass --branch NAME on a detached HEAD.');
    }
    // `--ref-type tag` checks a tag the way the hook will (any reviews
    // folder); the default is the branch rule, whatever the name looks like.
    const refType = options['ref-type'] === undefined ? 'branch' : String(options['ref-type']);
    if (refType !== 'branch' && refType !== 'tag') {
      throw new Error(`--ref-type must be "branch" or "tag"; received ${JSON.stringify(refType)}.`);
    }
    const policy = await policyForLocalCheck((await createGateContext(root, { stateRoot: options['state-root'] })).paths, root);
    const refusal = await guiEvidenceRefusal({
      repoRoot: root, identity: { baseSha, headSha }, branch, refType, config: policy.config,
    });
    if (refusal) {
      process.stderr.write(`${refusal}\n`);
      process.exitCode = 1;
      return;
    }
    print(`GUI evidence gate: ${branch} at ${headSha.slice(0, 12)} carries its evidence (or is not a GUI diff).`);
    return;
  }
  if (command === 'install') {
    // An engine update installs with --preserve-policy, and keeps the choice.
    // A local installation leaves pull requests alone unless --github says otherwise.
    const github = options['preserve-policy'] ? undefined
      : options.local ? options.github === true : options.github !== false;
    const result = await installGate({ repoRoot, dryRun: options['dry-run'], start: options.start !== false, github,
      preservePolicy: Boolean(options['preserve-policy']), accountsFile: options.accounts,
      local: Boolean(options.local), configFile: options.config,
      // The Sentinel this command was started as: a local hook calls it by its path.
      launcherPath: process.argv[1] });
    if (!options['dry-run'] && !options['preserve-policy']) await configureAutomaticUpdates(await createGateContext(repoRoot), process.env.ROVE_SENTINEL_AUTO_UPDATE !== '0', { onlyIfMissing: true });
    if (!options['dry-run']) {
      const notice = formatToolsNotice(await missingTools({ config: await installedConfig(repoRoot) }));
      if (notice) process.stderr.write(`${notice}\n`);
    }
    print(result, true);
    return;
  }
  if (command === 'uninstall') {
    print(await uninstallGate({ repoRoot, dryRun: options['dry-run'] }), true);
    return;
  }
  if (command === 'status') {
    const result = await gateStatus({ repoRoot, accountsFile: options.accounts, allowance: options.allowance === true });
    result.updates = await checkForUpdates({ enabled: options['update-check'] !== false
      && process.env.ROVE_SENTINEL_UPDATE_CHECK !== '0' });
    result.engine = await updateInformation((await createGateContext(repoRoot)).paths);
    warnOfWatcher(result.watcher, result.scheduler);
    print(result, true);
    return;
  }
  if (command === 'repair') {
    const report = await repairRepository({ repoRoot, dryRun: Boolean(options['dry-run']), stopOrphans: Boolean(options['stop-orphans']) });
    print(options.json ? report : formatRepair(report), Boolean(options.json));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'pause') {
    print(await pauseReviewGate({ repoRoot, reason: options.reason }), true);
    return;
  }
  if (command === 'resume') {
    const result = await resumeReviewGate({ repoRoot });
    print(result, true);
    if (result.watcher?.started === false) process.exitCode = 1;
    return;
  }
  if (command === 'recover') {
    const result = await recoverReviewGate({ repoRoot, reason: options.reason });
    print(result, true);
    if (result.watcher?.started === false) process.exitCode = 1;
    return;
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    print(HELP);
    return;
  }
  throw new Error(`Unknown review-gate command: ${command} ${positional.join(' ')}`.trim());
}

// A detached gate (see detach.mjs) reports its exit code in its log.
const detachedLog = process.env[DETACHED_LOG_ENV];
if (detachedLog) {
  delete process.env[DETACHED_LOG_ENV];
  process.once('exit', (code) => appendDetachedExitMarker(detachedLog, process.exitCode ?? code));
}

main().catch((error) => {
  process.stderr.write(`Shared review gate: ${error?.message || String(error)}\n`);
  // A repair that stops before it can report still says what to do next.
  if (process.argv[2] === 'repair') {
    const argv = process.argv.slice(3);
    const options = repairOptions(argv);
    const report = { repository: options.repo ?? process.cwd(), dryRun: options.dryRun, ok: false, steps: [repairStoppedStep(error, argv)] };
    print(options.json ? report : formatRepair(report), options.json);
  }
  process.exitCode = 1;
});
