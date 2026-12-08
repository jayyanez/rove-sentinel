import { GATE_VERSION, LIMITS, PROVIDER_PROFILE } from './constants.mjs';
import { ANTIGRAVITY_MIN_CLIENT, CODEX_MODEL_CLIENTS } from './modelSettings.mjs';

// What this engine version accepts and where it stops (1.24.0), from the
// limits it enforces, so an agent in a consuming project can ask the
// installed engine (`rove-sentinel limits`) instead of carrying a rule it
// learned from an earlier version. Every release reviews this file: the
// `superseded` list names the workarounds earlier versions needed and this
// one does not, with the version that made each unnecessary.

const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;
const mib = (bytes) => `${bytes / (1024 * 1024)} MiB`;
const minutes = (ms) => `${Math.round(ms / 60_000)} min`;

export function sentinelLimits() {
  const codexModel = PROVIDER_PROFILE.codexReviewer.model;
  const antigravityModel = PROVIDER_PROFILE.antigravityReviewer.model;
  return {
    version: GATE_VERSION,
    review: [
      {
        id: 'patch-size',
        limit: mib(LIMITS.maxPatchBytes),
        text: `Git's diff of the change under review, with ${LIMITS.patchContextLines} context lines a side, is at most ${mib(LIMITS.maxPatchBytes)} (reviewers then get at most ${kb(LIMITS.patchContextSideBytes)} of context a side). A larger change fails closed, push after push, because the diff is measured against the base: split it into separately reviewed branches, or land part of it first.`,
      },
      {
        id: 'file-size',
        limit: 'none',
        text: `No limit on a changed file's size or a line's length. A shard larger than one read is written in parts of at most ${kb(LIMITS.shardPartMaxBytes)} and a longer line is cut across parts; a shard of up to ${kb(LIMITS.inlineShardMaxBytes)} travels in the reviewer's prompt and is not read at all.`,
      },
      {
        id: 'prompt-material',
        limit: kb(LIMITS.inlineRequiredMaxBytes),
        text: `The context, charter, selected lessons and open briefs travel in every prompt when together they fit ${kb(LIMITS.inlineRequiredMaxBytes)}; otherwise reviewers read them from files in parts. A larger charter or lessons file costs reads, not correctness.`,
      },
      {
        id: 'shards',
        limit: `${LIMITS.shardMaxCountHigh} up to ~${Math.round((LIMITS.shardMaxCountHigh * LIMITS.shardCountBytes) / 1024)} KB, then up to ${LIMITS.maxReviewShards}`,
        text: `A change is reviewed in shards of about ${LIMITS.shardTargetLines} changed lines: ${LIMITS.shardMaxCountHigh} in a high-risk round up to about ${Math.round((LIMITS.shardMaxCountHigh * LIMITS.shardCountBytes) / 1024)} KB of patch (${LIMITS.shardMaxCountMedium} in a medium one up to ${Math.round((LIMITS.shardMaxCountMedium * LIMITS.shardCountBytes) / 1024)} KB, 2 in a low one up to ${Math.round((2 * LIMITS.shardCountBytes) / 1024)} KB), then one more shard per ${kb(LIMITS.shardCountBytes)}, up to the project's maxShards (${LIMITS.maxReviewShards} by default, 8 to ${LIMITS.maxReviewShardsCeiling}). Reviewers run ${LIMITS.providerConcurrency} at a time, so 16 shards take a second wave, a few minutes. Past the cap shards grow and the report says they were reviewed more thinly. A shard's reviewer has ${minutes(LIMITS.shardTimeoutMs)}, a minute more per further ${kb(LIMITS.shardTimeoutStepBytes)}, at most ${minutes(LIMITS.shardTimeoutMaxMs)}.`,
      },
      {
        id: 'candidates',
        limit: String(LIMITS.maxCandidates),
        text: `At most ${LIMITS.maxCandidates} distinct candidates per round reach adjudication (4 per shard in a round of more than 12 shards, at most ${LIMITS.maxRoundCandidates}) ; ${LIMITS.shardMaxCandidates} per shard, ${LIMITS.maxHypothesisCandidates} per hypothesis, ${LIMITS.integrationMaxCandidates} per grouped integration pass; more fails the round closed. Candidates under confidence ${LIMITS.candidateConfidenceFloor} are not adjudicated; the report keeps up to ${LIMITS.maxReportedLowConfidence} of them.`,
      },
      {
        id: 'linters',
        limit: 'installed tools',
        text: 'shellcheck, actionlint, gitleaks, ruff, oxlint and hadolint run when installed on the host (rove-sentinel tools lists them, installs managed packages after asking — all six via Homebrew on macOS, or shellcheck/actionlint/gitleaks/ruff via winget on Windows — and prints manual install links for tools without a managed package such as oxlint and hadolint on Windows); project commands run only from installed policy. A missing tool is a note in the report, not a pass.',
      },
      {
        id: 'clippy',
        limit: `${LIMITS.maxClippyCrates} crates`,
        text: `With clippy on, at most ${LIMITS.maxClippyCrates} crates of a change are linted, one after another under one bound of ${minutes(LIMITS.clippyTimeoutMs)}; the lane's note names any left out. A timeout is a note, not a pass.`,
      },
      {
        id: 'skip',
        limit: '.md .markdown .rst .adoc',
        text: 'A change of only Markdown, reStructuredText or AsciiDoc files outside the review policy is skipped without a model call. Plain .txt and .mdx files are reviewed.',
      },
    ],
    workflow: [
      {
        id: 'push',
        limit: `${LIMITS.maxPushCandidateRefs} refs, 1 unreviewed`,
        text: `One push may carry at most ${LIMITS.maxPushCandidateRefs} refs to check and at most one that still needs a review. The hook waits ${minutes(LIMITS.hookWaitTimeoutMs)} for it, and longer while the watcher is reviewing that very request (at most ${Math.round(LIMITS.hookWaitActiveMaxMs / 3_600_000)} hours).`,
      },
      {
        id: 'push-input',
        limit: mib(LIMITS.maxHookInputBytes),
        text: `The ref list Git hands the pre-push hook is at most ${mib(LIMITS.maxHookInputBytes)} (tens of thousands of refs); past it the push is refused.`,
      },
      {
        id: 'repair-rounds',
        limit: String(LIMITS.lineageRepairRoundBudget),
        text: `After ${LIMITS.lineageRepairRoundBudget} reviewed heads on one base, a blocking P2 a repair introduced may be deferred with a published reason; ${LIMITS.lateDiscoveryBlockingQuota} late discoveries may block before later ones become advisories. P0 and P1 always block.`,
      },
      {
        id: 'rerun',
        limit: `${Math.round(LIMITS.shardCheckpointMaxAgeMs / 3_600_000)} hours`,
        text: `A round that failed closed keeps its completed shard reviews for ${Math.round(LIMITS.shardCheckpointMaxAgeMs / 3_600_000)} hours for the exact head; a rerun reviews only the rest.`,
      },
      {
        id: 'settle',
        limit: 'no reviewer',
        text: 'A rerun of a head whose round ended in a FAIL, after a deferral or with nothing changed, settles from that round while its report and its follow-up base\'s report are kept: no provider is selected or runs, its verdicts stand, the deferrals recorded since apply and the deterministic lanes run again. It is reviewed again when the round waits for native evidence, a deferral the round applied is no longer recorded, a recorded deferral follows a renamed file, a lane with hits in the round cannot run to completion, the rerun states another --intent, or the rerun changes the temporary --provider/--model/--effort override; gate --dry-run says whether a rerun can settle (the lanes and the records are checked again when it runs), and gate --force reviews the head afresh.',
      },
      {
        id: 'branch-override',
        limit: 'merge-base + branch (30 days)',
        text: 'gate --provider <auto|claude|antigravity|codex|p1,p2[,p3]>, --model <MODEL|provider:MODEL[,...]>, and --effort <LEVEL|provider:LEVEL[,...]> temporarily override the review providers, models, and effort for the current (merge-base, branch) in local Sentinel state only — never in repository files and never as the project\'s new default. Follow-up rounds, pre-push reviews, and PR watcher syncs on that exact (merge-base, branch) inherit the override automatically for up to 30 days until the branch name or merge-base changes (for example a new branch, a branch off a newer base, or rebasing/merging the base branch into this branch) or gate --provider auto clears it (passing any override flag replaces the prior branch override; --dry-run previews without modifying state; a detached HEAD without --branch applies one-shot only). Installed policy guardrails still bind every override: providers: "both" still requires at least two providers, an explicit single-provider policy refuses switching providers, installed maxEffort ceilings are preserved unless --effort explicitly requests a higher valid effort, explicit override sets do not fall back to unrequested providers on usage limits, and model/effort/CLI checks remain fail-closed. Changing or clearing an override invalidates stale cached PASS attestations, settlements, outcomes, and follow-up bases from a different override. status lists active branch overrides.',
      },
      {
        id: 'provider-fallback',
        limit: '1 restart per review',
        text: `Under providers: auto, a review whose provider work fails after its retry (any cause), or reports its usage limit (no retry), restarts once from scratch without that provider, and says so; a second failure fails closed. The provider is then held out of auto reviews for ${minutes(LIMITS.providerHoldReprobeMs)} after a failure, or until the reset it reported after a usage limit (${minutes(LIMITS.providerHoldReprobeMs)} when none could be read, at most ${Math.round(LIMITS.providerHoldMaxMs / 86_400_000)} days), or until it completes work. Under both, claude, antigravity or codex an active round that hits a usage limit never falls back to another provider (configured accounts of that provider still rotate first), and a recorded hold refuses new reviews whenever it leaves the requirement unsatisfied (fewer than two providers for both, or the named provider) until its reset. gate --force tries every provider; status lists the holds.`,
      },
      {
        id: 'local-installation',
        limit: 'core.hooksPath unset',
        text: 'install --local keeps nothing in the repository\'s files: its pre-push hook is in Git\'s own hooks folder and calls a Sentinel installed outside the repository by its path, and its configuration is a file outside the repository or the defaults. Git runs that folder\'s hooks only while core.hooksPath is unset, so install --local refuses while it is set, or while another pre-push hook is there, and preserves both. It also needs hard links in the Git directory (not FAT or some network shares), and refuses before changing anything without them.',
      },
      {
        id: 'engine-store',
        limit: '5 installed versions',
        text: 'Automatic updates keep at most 5 engine versions per OS user. When the store is full, a new release first removes versions nothing uses, then copies kept only for a project\'s rollback, oldest first; versions a project has active or pending, or a running process uses, are never removed, and the download fails with the versions that hold it. A downloaded release activates only when the watcher is running and not paused: review commands, status and updates say what holds it and the command that lifts it, and review commands report a pause older than a day.',
      },
      {
        id: 'repair',
        limit: 'one command',
        text: 'Every blocked state (a paused or stopped watcher, a stale lock, an interrupted or failed update, a full store) either fixes itself when that is provably safe, or ends its message with: Run: npx --no-install rove-sentinel repair. repair verifies each state, acts when the checks pass, and otherwise prints the processes or records that stopped it and the next command. It lifts only a pause recorded as a failed cleanup\'s or an update\'s, never one a person set or may have set (one typed while repair runs is the exception the 1.20.2 changelog names). It stops review processes only with --stop-orphans, and only those it can trace to this repository\'s reviews (a process naming a review directory without an owner record is listed, never stopped); rolling back an interrupted activation stops and restarts the watcher, as an activation does. A repair that stops with an error before it can report still ends with a Next line: the bootstrap line of the troubleshooting guide, which runs the repair of a verified release; when that repair stops too, it says to stop and report.',
      },
      {
        id: 'allowance-preflight',
        limit: `${LIMITS.allowanceFloorPercent}% floor by default`,
        text: `Before a review starts, Sentinel asks the own CLI of each provider the requirement lets it use, and of each review account it may use (signed in, not held for a usage limit), how much of its subscription's usage windows is left (agy usage --json, Claude Code's usage request, Codex's app-server rate-limit request): no model call, no credential read, one bounded request each, to the program found on PATH. It reads Antigravity's buckets of the group that lists the model, Claude Code's 5-hour and weekly windows and Codex's general limit; a week scoped to one Claude model is not read. An account with less than allowanceFloorPercent (${LIMITS.allowanceFloorPercent} by default, 0 to 90, 0 to turn the choice off) of a window left is passed over while another account is usable, the author's own included; for a change routed by its author's family, under auto a provider below it is left out while a provider other than the author's own family remains, and under both while two providers remain as well, and the review says so (providerFallback with reason low-allowance, and allowance in the report). A reading never refuses or fails a review, nothing is held, and a provider whose CLI gives no reading is chosen as before; the Claude Code and Codex requests are experimental at their providers. status --allowance and doctor show the readings. A provider above the floor can still run out during a round: the usage-limit fallback then applies as before (the provider's next account, or under auto one restart without it).`,
      },
      {
        id: 'review-accounts',
        limit: `${LIMITS.maxAccountsPerProvider} accounts per provider`,
        text: `A user may declare up to ${LIMITS.maxAccountsPerProvider} accounts of each CLI (a CLAUDE_CONFIG_DIR or CODEX_HOME folder and a label) in a per-user accounts file, never in the repository. Reviewers avoid the author's own account while another that is not below the allowance floor is usable, and among the rest choose the one its CLI says has the most left (in whole percents), then the least recently used; with allowanceFloorPercent 0, or no reading, the rotation alone decides. An account that fails or reports its usage limit is held, as a provider would be, and the review restarts from scratch with the provider's next account, under any provider requirement: one restart per failing account, plus the one provider restart under auto. Only labels reach reports.`,
      },
      {
        id: 'codex-client',
        limit: `Codex ${CODEX_MODEL_CLIENTS[codexModel].join('.')}`,
        text: `The default Codex model, ${codexModel}, needs Codex CLI ${CODEX_MODEL_CLIENTS[codexModel].join('.')} or later (gpt-6.1-sol, the default before 1.20.0, needs ${CODEX_MODEL_CLIENTS['gpt-6.1-sol'].join('.')}). Under auto or both, an older Codex CLI is filtered out with its version error recorded when the remaining compatible providers still satisfy the requirement; otherwise the review or doctor refuses before any model work and names the version. Sentinel never picks another model. Update Codex, or pin a model it supports in the project's models.`,
      },
      {
        id: 'antigravity-client',
        limit: `Antigravity ${ANTIGRAVITY_MIN_CLIENT.join('.')}`,
        text: `The Antigravity provider (${antigravityModel} at high with ceiling xhigh by default) needs Antigravity CLI (agy) ${ANTIGRAVITY_MIN_CLIENT.join('.')} or later, authenticated through a signed-in Google account (API keys are scrubbed and rejected by agy usage --json). Under auto or both, an older agy CLI is filtered out with its version error recorded when the remaining compatible providers still satisfy the requirement; otherwise the review or doctor refuses before model work. When agy is installed and authenticated, Claude-authored and human-authored reviews default to Antigravity instead of Codex unless models.codex is explicitly configured without models.antigravity (or providers selects codex).`,
      },
    ],
    superseded: [
      {
        rule: 'Split a changed source file over about 40 KB before a review',
        unnecessarySince: '1.13.0',
        why: 'A follow-up reviewer had to read each prior blocker\'s whole file, and a file over one tool output (~38 KB) failed the round closed. It now reads the code around the reported location, by line range.',
      },
      {
        rule: 'Split a change whose review patch passes 4 MiB',
        unnecessarySince: '1.14.0',
        why: 'The bound is 8 MiB, and a change past about 830 KB gets more shards instead of larger ones (see maxShards).',
      },
      {
        rule: 'Keep changed lines under about 2 KB (table rows, minified text)',
        unnecessarySince: '1.12.0',
        why: 'Context is bounded by bytes, and a line longer than a part is cut across parts.',
      },
      {
        rule: 'Keep a follow-up delta small so the adjudicator can read it whole',
        unnecessarySince: '1.13.0',
        why: 'The patch is a lookup, not a required read, and an adjudicator is told it is assigned candidates, not a diff.',
      },
      {
        rule: 'Avoid shards of about 70 KB (Codex never saw them whole)',
        unnecessarySince: '1.11.1',
        why: 'Shards are written in parts that each fit one read; since 1.13.0 a shard of up to 96 KB is in the prompt.',
      },
      {
        rule: 'Run recover and install after a restart to bring a watcher back',
        unnecessarySince: '1.16.1',
        why: 'A start replaces a lock when the machine booted after that lock\'s last heartbeat and its process is gone. Any other dead process\'s lock is cleared, and an installed watcher started, by rove-sentinel repair.',
      },
      {
        rule: 'Commit Sentinel\'s dependency, configuration and hook to use the push gate',
        unnecessarySince: '1.19.0',
        why: 'install --local puts the hook in Git\'s own hooks folder and reads its configuration from a file outside the repository; nothing goes into the repository\'s files.',
      },
      {
        rule: 'Ignore output/ for the logs of gate --detach',
        unnecessarySince: '1.19.0',
        why: 'The default log is in the repository\'s state folder, outside the checkout.',
      },
      {
        rule: 'Move an old version out of the engine store by hand when updates stop with "Runtime storage is full"',
        unnecessarySince: '1.20.1',
        why: 'A full store removes copies kept only for a project\'s rollback, oldest first, and a project whose checkout is gone keeps only its active version. Active, pending and running versions are never removed.',
      },
      {
        rule: 'List provider processes by hand before resuming after a safety pause, and start the watcher\'s scheduled task by hand after recover',
        unnecessarySince: '1.20.1',
        why: 'rove-sentinel repair checks for processes left by this repository\'s reviews and resumes when none remain, except a pause from an engine before 1.20.1, which records no kind: that one it leaves to resume, on a person\'s word; recover and resume start the watcher the way install does.',
      },
      {
        rule: 'Delete a download.lock or queue lock left by a process that is gone',
        unnecessarySince: '1.20.1',
        why: 'A download removes a store lock whose owner is provably gone (by PID and start time), and repair removes a dead submitter\'s queue lock.',
      },
      {
        rule: 'Run install from an elevated shell on Windows',
        unnecessarySince: '1.16.1',
        why: 'The watcher\'s task names its own user, so a limited token may create and replace it. A task already registered from an elevated shell stays an administrator\'s.',
      },
      {
        rule: 'Check a provider\'s remaining allowance by hand, and pass gate --provider to steer a review away from a provider or account that is about to run out',
        unnecessarySince: '1.24.0',
        why: 'Each review reads, from its own CLI, what each provider and review account it may use has left, and passes over one below allowanceFloorPercent while another is usable; status --allowance and doctor show the readings.',
      },
      {
        rule: 'Edit .rove-sentinel.json and reinstall policy just to review one PR with a different provider or model',
        unnecessarySince: '1.23.0',
        why: 'gate --provider, --model, and --effort apply temporarily to the current (base, branch) in local state across follow-up rounds, pre-push, and PR watcher syncs without changing repository files or defaults; gate --provider auto clears the override.',
      },
    ],
  };
}

export function formatLimits(limits = sentinelLimits()) {
  const section = (title, entries) => [
    title,
    ...entries.map((entry) => `  - ${entry.text}`),
  ];
  return [
    `Rove Sentinel ${limits.version}: what this installed engine accepts and where it stops.`,
    'These come from the engine itself. Check a Sentinel rule from notes or an earlier version against them before following it.',
    '',
    ...section('Review', limits.review),
    '',
    ...section('Workflow', limits.workflow),
    '',
    'No longer needed (workarounds for earlier versions):',
    ...limits.superseded.map((entry) => `  - ${entry.rule}: unnecessary since ${entry.unnecessarySince}. ${entry.why}`),
  ].join('\n');
}

