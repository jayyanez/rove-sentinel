export const HELP = `Rove Sentinel — committed code review with Claude Code, Antigravity, and Codex

Start here:
  rove-sentinel doctor                 Check tools and authentication
  rove-sentinel doctor --test-models   Also test model access (uses subscription quota)
  rove-sentinel init                   Create configuration and hook adapters
  rove-sentinel install --dry-run      Preview trusted policy installation
  rove-sentinel install                Install and start the local watcher
  rove-sentinel install --local [--config FILE]
                                       Install with nothing in the repository's files
  rove-sentinel status [--allowance]   Inspect health and local records; --allowance also asks
                                       each provider's CLI what is left of its allowance
  rove-sentinel update-check           Check for a newer stable release
  rove-sentinel updates                Inspect automatic engine updates
  rove-sentinel repair                 Fix a paused or stopped watcher, a stale lock or a stuck update
  rove-sentinel limits [--json]        What this engine version accepts and where it stops
  rove-sentinel tools [--install [--yes]]  Linter tools this machine lacks; install them (asks first)

Review:
  gate [--base REF] [--head REF] [--branch NAME]
       [--author auto|claude|antigravity|codex|grok|human] [--risk low|medium|high]
       [--provider auto|claude|antigravity|codex|p1,p2[,p3]]
       [--model MODEL|provider:MODEL[,...]] [--effort LEVEL|provider:LEVEL[,...]]
       [--intent TEXT] [--native-evidence TEXT] [--force] [--dry-run] [--json]
       [--detach [--log PATH]] [--state-root PATH] [--accounts FILE]
  defer --report ID --finding ID[,ID...]|all --reason TEXT
       [--base REF] [--head REF] [--branch NAME]

Operations:
  watch [--once] [--no-github] [--daemon]
  repair [--dry-run] [--json] [--stop-orphans]
                                       Verify and fix what blocks reviews or updates; says the next command
  pause --reason TEXT
  resume                              Also starts a watcher that is not running
  recover --reason TEXT               Clears a stopped watcher's state and starts it again
  uninstall [--dry-run]
  install [--dry-run] [--no-start] [--no-github] [--accounts FILE]
  install --local [--config FILE] [--github] [--dry-run] [--no-start] [--accounts FILE]
  update-check [--force] [--json] [--no-update-check]
  updates [--enable|--disable]         Configure background engine updates
  update                              Retry an update now (normally automatic)

status and doctor include an advisory update check (success: 24 hours; failure: 1 hour).
Use --no-update-check or ROVE_SENTINEL_UPDATE_CHECK=0 to disable network checks.
Windows watchers update the engine automatically in separate versioned folders.
Existing reviews finish first. Use updates --disable to keep the current engine.
ROVE_SENTINEL_AUTO_UPDATE=0 disables background installation, separately from notices.

Optional integrations:
  ledger --pr N [--write] [--heading TEXT] [--json]
  design-evidence [--base REF] [--head REF] [--branch NAME]

Several accounts of one CLI (CLAUDE_CONFIG_DIR, CODEX_HOME folders) are declared in a
per-user accounts file, never in the repository: --accounts FILE or
ROVE_SENTINEL_ACCOUNTS names it; status and doctor list them by label.

Use --repo ROOT to target a checkout. Default review base: origin/main.
At least one native AI CLI must be installed and subscription-authenticated.
Configure providers and per-provider model/effort/maxEffort in .rove-sentinel.json,
then install from your trusted stable checkout. doctor --project-config probes
the desired configuration; plain doctor uses installed policy. The grok author label does
not enable a Grok provider. Uncommitted changes are not reviewed.

Temporary PR/branch provider overrides (never written to repository files or defaults):
  gate --provider codex                         Use Codex for every round of this branch/base
  gate --provider codex --model gpt-6.2-sol --effort xhigh
  gate --provider claude,codex                  Cross-model review with Claude + Codex only
  gate --provider auto                          Clear the branch override and return to defaults
Overrides stay bound to the branch and merge-base in Sentinel's local state across follow-up
rounds, git push, and PR watcher syncs (for up to 30 days) until the branch name or merge-base
changes (for example a new branch, a branch off a newer base, or rebasing/merging the base
branch into this branch) or --provider auto clears them. Passing any of
--provider/--model/--effort replaces the branch's temporary override; --dry-run previews
without saving or deleting state; a detached HEAD without --branch applies one-shot only.
Installed policy guardrails still apply (for example, providers: "both" still requires at least
two providers, and explicit single-provider policy refuses switching providers). status lists
active branch overrides.

A local installation (install --local) keeps nothing in the repository's files: run
it from a Sentinel installed outside the repository (npm install --global, or a folder
of its own). Its pre-push hook goes in Git's own hooks folder and calls that Sentinel;
its configuration is --config FILE (outside the repository) or the defaults, never
.rove-sentinel.json; its watcher leaves pull requests alone unless --github.
doctor --config FILE probes that configuration.

--detach starts a hidden background review and returns its PID and log path
(in the repository's state folder unless --log names one); it does not mean PASS. Read the log's final [review-gate] exit <code> marker.
Verified P0/P1 always block. Copy the report's complete deferral command for
eligible findings; a recorded reason is required before pushing advisories.

The pre-push command is reserved for Git hooks. design-evidence validates
the optional GUI evidence format; it does not take screenshots.

Installation and examples: https://github.com/jayyanez/rove-sentinel#readme`;
