# Changelog

## 1.24.0 — Allowance preflight: a provider or account about to run out is passed over first

Until now a provider that ran out of its subscription's allowance was found out only when its
process failed: the round was discarded and the review restarted from scratch, with the
provider's next review account (one restart per account that fails) or, under `auto`, once
without the provider. A review now asks each provider's own CLI how much is left before any
reviewer starts, and chooses accordingly.

As in every release that increments the engine version, upgrading refreshes the installed policy
snapshot digest, so a branch's next review after the update is a new lineage.

- **What is read, and how.** For each provider the requirement lets a review use, under the
  inherited login or under each [review account](docs/models.md#accounts) that is signed in and
  not held for its usage limit: `agy usage --json` (the command that is already Antigravity's
  sign-in probe, so it runs once), one usage request to a `claude -p` session with no prompt,
  and one rate-limit request to `codex app-server`. No model is called, no allowance is spent,
  no credential is read and Sentinel calls no provider endpoint itself. The request runs in the
  directory and environment of the sign-in probe before it.
- **Provider programs are started from `PATH` only.** Every process a provider detection starts
  for one provider (its version, its sign-in probe and the allowance request, in a review, in
  `doctor` and in `status`) is now one program, resolved once on `PATH` alone: an absolute path,
  never a file in the checkout, and none when `PATH` has none, in which case a review and
  `doctor` report the provider as `not installed: no … program was found on PATH` and
  `status --allowance` shows no reading for it. Windows looks in the working directory first,
  and these probes run in the repository, so until now a file named as a provider's program in
  the checkout could be started there. The search reads `PATH` as the system does (any letter
  case on Windows, that exact name elsewhere), searches its absolute folders only, skips a
  folder inside the checkout and a link whose target is inside it, and starts the file itself
  with every link followed; a Windows app execution alias, whose target cannot be read, is not
  taken. On Windows a program is a `.com` or `.exe` file whatever `PATHEXT` lists, and a quoted
  `PATH` entry is read without its quotes. `doctor` searches once for each provider its two
  detections probe. A reviewer process is still
  started by the provider's name, in a folder Sentinel creates for it outside the checkout.
- **Which windows.** Antigravity's weekly and 5-hour buckets of the model group that lists the
  review's model by the same words as its identifier; Claude Code's 5-hour and weekly windows,
  which apply to every model; the two windows of Codex's general limit, the one named `codex` or not named. A week scoped to one
  Claude model, other Codex limits and other Antigravity buckets are not read. A reading is the
  window with the least left. Each window is compared with the floor in the unit its CLI gave,
  with no conversion in between, so an amount equal to the floor is never low and one under it,
  however close, always is (text shows a percentage to a tenth, rounded down). A window whose
  reset is not written in a form that is read is not counted (the forms read are seconds since
  the epoch, and an ISO 8601 calendar date and time of day with a zone, in the extended or the
  basic format, of a real date and time of day; a week or an ordinal date and any other
  spelling are not); one that names no reset, or the epoch itself, counts as it is; and a reading under the floor
  is cited by the window that is under it, with a percentage under the floor. A window whose reported reset has passed, when it is read or when the
  review chooses, is not counted; one that names no reset counts as it is.
- **No reading changes nothing.** The Claude Code and Codex requests are experimental at their
  providers. An answer that cannot be read, an error, a non-zero exit or a time limit is no
  reading, and a provider without a reading is chosen exactly as before. A window whose amount
  is outside its range is not counted, and the windows beside it still are. The one failure that is not a missing reading is a probe
  whose process tree could not be verifiably cleaned up: it stops the review, as any provider
  process in that state does.
- **`allowanceFloorPercent`** (new optional key of `.rove-sentinel.json`; 10 by default, a whole
  number from 0 to 90, 0 to turn the choice off). A reading below it is low.
- **A low provider is left out from the start under `auto`** when the providers that are not
  low still give the review one other than the author's own family, and under `both` when two
  providers that are not low remain as well. A Claude-authored change whose Antigravity allowance is low is
  reviewed with Codex without a round being spent on Antigravity. A low provider still reviews
  rather than leave the author's family to review its own change alone. Only a change routed by
  its author's family is affected (Claude, Antigravity, Codex or a person): for any other
  author label the charter names the reviewer and no provider is left out. An explicit provider
  or subset never changes provider.
- **A restart chooses again.** When a provider fails a round and the review restarts without
  it, the restart detects its providers and reads their allowances afresh, and applies the same
  rule; the review restarts while a provider the failed round left out for its allowance could
  review. When the failed round read any allowance, its progress line names no provider set.
- **A low review account is passed over.** An account below the floor ranks after every account
  that is neither low nor held, the author's own included, and before one held for a failure;
  among accounts of the same rank (free, then the author's own, then low, then held) the one its
  CLI says has the most left goes first, compared in whole percents, then the least recently
  used. So the author's own account is now used before another account that is below the
  floor, and the review says which it was. A provider is low when the account it would review
  with is; a provider a review already switched accounts for goes on with its next account
  whatever that has left, and, if that is low, is not what lets another provider be left out. With a floor of 0 the order is the rotation alone, as before.
- **Never a refusal, never a hold.** A reading only reorders accounts or leaves a provider out;
  it never refuses or fails a review, and when every provider is low the review goes on with
  them. Nothing is written to the provider or account holds: the next review asks again.
  `gate --force` still ignores the holds, and the preflight reads the allowance as it is now. A
  provider above the floor can still run out during a round, and the usage-limit fallback then
  applies as before.
- **Evidence.** Progress names what was passed over and what it had left. Reports,
  attestations and text results carry `allowance` (the floor, and per provider what was left,
  in which window, its reset, the account's label, `leftOut`, and the accounts `passedOver` for
  their allowance alone, with what each had left). A provider left out at the start is a `providerFallback`
  with the new `reason: "low-allowance"` and `restarted: false`; it holds nothing, so it has the
  reset its CLI reported in `resetAt`, when it named one, and a null `retryAfter`. When several
  providers were left out at the start, `byProvider` gives each one's reason and time; a
  review that restarted without a provider names those it left out at its own start under
  `alsoLeftOut`. The GitHub
  comment says a provider was left out for its allowance, never an amount or an account.
- **`doctor` and `status --allowance`.** `doctor` shows `allowanceFloorPercent`, each selected
  provider's reading in `providers.availability`, and every signed-in account's in `accounts`.
  `status --allowance` shows the floor and, under `allowance`, the reading of each provider
  that has no review accounts (none when the accounts file cannot be read), and each signed-in
  account's in `accounts`. A login a review
  would not accept (signed out, an API key) has no reading. Plain `status` starts no process
  for a reading: only what it started before, the sign-in probe of each configured review
  account.
- **Process runner.** `runProcess` can keep a process's standard input open until its output is
  accepted (`endInputWhen`), for a server that stops at the end of its input before it answers;
  the time limit and the process-tree cleanup are unchanged.

The research, the bounds and the acceptance criteria are in the
[plan](docs/plans/allowance-preflight.md).

## 1.23.0 — Temporary branch-scoped provider, model, and effort overrides

Adds temporary CLI overrides (`--provider`, `--model`, and `--effort`) on `rove-sentinel gate`
so a developer or coding agent can review a specific branch/PR with any installed provider(s),
model(s), or effort level without modifying `.rove-sentinel.json` or changing the project's
defaults.

As in every release that increments the engine version, upgrading refreshes the installed policy
snapshot digest, so a branch's next review after the update is a new lineage.

- **Temporary `--provider`, `--model`, and `--effort` flags on `gate` (and `gate --detach`).**
  Accepts a single provider (`claude`, `antigravity`, `codex`), a comma-separated provider subset
  (for example `claude,codex`), or `auto` to clear the override; optional `--model` (bare with a
  single targeted provider, or `provider:model` pairs); and optional `--effort` (bare or
  `provider:effort` pairs). Passing any override flag replaces the branch's prior temporary
  override cleanly; `--dry-run` previews without modifying or deleting stored state; a detached
  HEAD without `--branch` applies one-shot without persisting (supplying `--branch NAME`
  persists under that branch name).
- **Sticky `(merge-base, branch)` scope in local state only.** Overrides are persisted in
  Sentinel's local state directory (`branch-overrides/`, bounded to 80 records and expiring
  after 30 days on read as well as prune) — never in repository files. Follow-up commits,
  `git push` reviews, and GitHub PR watcher syncs on the exact same `(merge-base, branch)`
  automatically inherit the override for the duration of the PR; starting a new branch,
  creating/rebasing/merging a branch onto a newer base (changing the merge-base), or running
  `gate --provider auto` automatically returns to installed defaults.
- **Preserves installed policy guardrails and cache honesty.** Under `providers: "both"`,
  temporary overrides still require at least two providers; under an explicit single-provider
  policy, switching providers is refused while `--model`/`--effort` for that provider remain
  allowed; installed `maxEffort` ceilings are preserved unless `--effort` explicitly requests
  a higher valid effort; explicit override provider sets never silently drop a requested
  provider or fall back to unrequested providers on usage limits; model/effort and CLI version
  checks remain fail-closed; and API billing remains blocked. Reports, attestations, `status`
  (`branchOverrides`), terminal summaries, and sanitized PR comments visibly record the active
  override, and changing or clearing the override invalidates stale cached PASS attestations
  (across `gate`, `pre-push`, and the PR watcher), FAIL settlements, PR outcomes, follow-up
  ancestor bases, and shard checkpoints for a different override.

## 1.22.0 — Antigravity CLI provider and availability-aware default routing

Adds first-class support for Google's official Antigravity CLI (`agy` 1.5.22+) as a review
provider alongside Claude Code and Codex, defaulting to **Gemini 4 Neon (`gemini-4-neon`) at
`high` effort** (ceiling `xhigh`) and routing reviews automatically based on which providers
are installed and authenticated on the machine.

As in every release that increments the engine version, upgrading refreshes the installed policy
snapshot digest, so a branch's next review after the update is a new lineage.

- **Official headless Antigravity CLI adapter (`agy`).** Invokes the user's unmodified native
  `agy` binary (`agy.exe` on Windows) in headless `stream-json` mode with `--json-schema`,
  `--sandbox`, `--disable-slash-commands`, and `AGY_CLI_DISABLE_AUTO_UPDATE=true`. Passes a
  per-session read-only `--settings` file that denies file writes, shell commands, web access,
  and MCP tools, disables API-key provider routing and credit overages, and grants read access
  to the canonicalized (`realpath`) detached review checkout and context directory through
  `permissions.allow` rather than `--add-dir` so untrusted repository hooks, MCP servers,
  rules, or skills are never loaded. Scrubs inherited `GEMINI_API_KEY`, `GOOGLE_API_KEY`,
  `GOOGLE_GEMINI_BASE_URL`, and `AGY_ADC_AUTH` alongside Anthropic and OpenAI API keys across
  reviewer processes, daemons, and watcher wrappers, and isolates `agy` subprocesses from
  parent Antigravity/ACP session variables and synthetic/Windows `SSH_*` variables so local
  Windows Credential Manager authentication works consistently inside embedded agent shells,
  Windows SSH sessions, and the scheduled watcher.
- **Google-account authentication and version checks.** Probes `agy --version` (enforcing
  `1.5.22+` when Antigravity is selected) and `agy usage --json` (accepting only signed-in
  Google accounts and rejecting signed-out or API-key-only sessions). Recognizes Antigravity
  quota exhaustion messages (including `resets in <duration>`) for `auto` holds and fallback.
- **Availability-aware default routing.** Under `providers: "auto"`, Sentinel chooses default
  reviewers from the CLIs that are actually installed and authenticated:
  - **Claude-authored (`claude/` or `--author claude`)**: leads with **Antigravity
    (`gemini-4-neon`, `high`)** when `agy` is installed and authenticated, falling back to
    **Codex (`gpt-6.2-sol`, `high`)** when `agy` is unavailable or when `models.codex` is
    explicitly configured without `models.antigravity`, or single-provider Claude if neither is
    available.
  - **Antigravity-authored (`antigravity/`, `agy/`, `gemini/`, or `--author antigravity`)** and
    **Codex-authored (`codex/` or `--author codex`)**: lead with **Claude** when available,
    falling back to the remaining opposing provider if Claude is unavailable, or single-provider
    review if only one CLI is usable.
  - **Human-authored**: pairs **Claude** and **Antigravity** by default (switching the second
    provider to **Codex** when `agy` is unavailable or `models.codex` is explicitly configured
    without `models.antigravity`), or pairs **Codex** and **Antigravity** when Claude is
    unavailable.
  - Adds `providers: "antigravity"`, generalizes `providers: "both"` to require at least two
    authenticated providers, adds `GEMINI.md` and `GEMINI_API_KEY`/`GOOGLE_API_KEY`/
    `AGY_ADC_AUTH` to high-risk rules, and wires `antigravity` into `doctor --test-models` and
    `limits`.

## 1.21.3 — A lane finding keeps its identity when it quotes the review checkout

Nothing needs doing to receive it: it arrives as an ordinary automatic update. As in every
release that increments the engine version, upgrading refreshes the installed policy snapshot
digest, so a branch's next review after the update is a new lineage.

- **A lane finding keeps its identity when it quotes the review checkout.** A deterministic
  lane's finding is its tool's message, and a tool can quote the review checkout, which
  Sentinel makes a new folder every round: `rove-review-` and six random characters, under the
  temporary folder. A finding's identity is its file and its title, so the same finding had a
  new identity every round: a repair round counted it as new rather than persisting, and a
  deferral did not follow it. The review folder's name is now written `rove-review-XXXXXX` in a
  lane finding's title, reason, scenario, proposed test and file, wherever it appears, each of
  its characters as printed or percent-encoded, its letters in either case on Windows and
  macOS, so the finding is the same in every round that runs under the same temporary folder.
  The rest of the text is published as the tool printed it, the checkout's path with it, as
  before: replacing that path in every spelling a tool can print it was tried for this release
  and left out, since a free text does not say where a path starts.

## 1.21.2 — Three watcher fixes: a racing test, an unwritable events folder, a lane's note in a comment

Three fixes found after 1.21.1. Nothing needs doing to receive them: they arrive as an ordinary
automatic update. As in every release that increments the engine version, upgrading refreshes
the installed policy snapshot digest, so a branch's next review after the update is a new
lineage.

- **The output-limit test no longer races its child's exit.** Its child wrote past the bound
  and exited at once, so the test raced that exit against the termination it checks: on a
  loaded host the child's pipes could close after the 100 ms check, its tree was called
  orphaned, and the test failed that way on a Node 24 CI run. The child now keeps running for
  up to 30 seconds, as an overflowing provider does. The same race can still call an exited
  provider's tree orphaned under heavy load; that fails closed (the watcher pauses), and is
  left so, since a closed pipe cannot prove that no descendant still runs.
- **An events folder that cannot be written never stops the GitHub sync.** The pull request
  loop's publish-error and sync events, and the watcher's own GitHub error event, were awaited
  before the work they record: the loop stopped before the other pull requests, and the
  watcher's write replaced the GitHub error with its own and skipped the GitHub failure record
  and its backoff. Those events are now best effort, and the watcher settles a poll's outcome
  and the next poll's time before it writes the poll's records (its event and the failure
  record), so those writes failing can neither turn a poll into another outcome nor move the
  schedule. The watcher also keeps the failure streak itself and writes the whole record each
  time: within a running watcher, a failure whose record could not be written still counts in
  the next one written, and a record a success could not remove is replaced, not added to, by
  the next failure (a restart in between reads the record as it is on disk); a record the
  watcher cannot read is left as it is, read again at the next failed poll, and the failures
  meanwhile join its streak once it can be read (while it stays unreadable, nothing is
  written). Until the next poll writes or removes it, `status` shows the record as it was. A
  poll that fails without a reason counts as a failure.
- **A pull request comment's summary names a lane that did not finish by its status.** A
  completed review's summary quoted each deterministic lane's own note, and a lane that
  failed, timed out or was unavailable can quote a tool's output or a local path; a cleanup
  failure added its folders. Results now carry a public summary for the comment, in which a
  lane that finished keeps its note, which Sentinel writes itself, any other that ran is named
  by its status (for example `eslint: error`; a skipped lane is left out, as before), and a
  cleanup failure is only said to have happened. A result without a public summary publishes
  none of its summary, except a skipped change's. The local report keeps every note. A
  finding's own text is published as before: a lane's finding is its tool's message, which can
  name a local path.

## 1.21.1 — A rerun of an unchanged head settles from the round that reviewed it

A rerun of the same head after `defer` no longer reviews that head again from scratch.
Nothing needs doing to receive it: it arrives as an ordinary automatic update, or through
`rove-sentinel update` where a project turned automatic updates off. As in every release that
increments the engine version, upgrading refreshes the installed policy snapshot digest, so a
branch's next review after the update is a new lineage.

- **The rerun after a deferral settles instead of sampling again.** Deferring a blocking P2
  printed "rerun the gate", and the rerun reviewed the unchanged head as a new round: its
  reviewers drew another sample of the same code and blocked on findings the round before had
  not named, so a repair loop that had reached its exit started over. In 100 rounds across two
  consumer projects, 15 of 18 same-head reruns after a FAIL blocked again that way, and those
  reruns took 34 of the 326 Codex runs. A rerun of a head whose round ended in a FAIL now
  settles from that round when nothing but recorded decisions changed: the same repository,
  base, head, policy, branch, author, risk and round classification, its report and its
  follow-up base's report still kept, every deferral it applied still recorded (checked again
  once the lanes are done), no recorded deferral following a renamed file, no finding waiting
  for native evidence, and no other intent stated than the round read. That is decided before any provider is
  selected or probed, so a settling run neither needs a provider nor advances account rotation.
  The round's verdicts stand, a deferral recorded since applies as it would in any round (never
  to P0/P1), and the deterministic lanes run again and are enforced as a fresh round enforces
  them; when a lane that had hits in the round cannot run to completion, the head is reviewed
  afresh instead. The settling run writes its own report
  (`settledFrom` names the round that reviewed, through any chain of settling runs), replaces
  the head's lineage record without counting the head twice or refunding a late-discovery round
  it spent, and attests when nothing blocks; the attestation carries the settled round's
  provider evidence, marked as reused.
- **The same model verdicts for the same commit.** A rerun of an unchanged head without a
  deferral that settles gives the round's model verdicts again instead of a new sample; only the
  deterministic lanes' hits can change. One that cannot settle is reviewed afresh, as before, and
  that review, and any restart of it after a provider or account failure, enforces the lane
  result the settling attempt already has, while the installed policy is the one those lanes ran
  under. A restart under a policy installed meanwhile runs the lanes again, and the restarts
  after it enforce that newer result. `gate --force` still reviews the head afresh, and a
  restart after a provider failure never settles. `gate --dry-run` says when a rerun would
  settle and from which round; `defer` says when its rerun is reviewed again because the round
  waits for native evidence, and otherwise points to `gate --dry-run`.
- **A rerun of the same head keeps the late-discovery round it spent.** A fresh rerun of a head
  (`--force`, or one that cannot settle) no longer gives back a late-discovery round when its
  finding is now deferred, as its reviewed-head count was already kept.
- **The pull request comment names no review account and publishes no error text.** The
  comment the watcher publishes on a pull request is as public as its repository, and which
  accounts a person reviews with is their own setup. It no longer lists the accounts, an
  account fallback or the author's own account. An ERROR comment says the review could not
  complete and that the reason is recorded on the reviewing machine, in the watcher's outcome
  record for the head (a round that failed closed also keeps it in its report), instead of the
  error itself: an error can name accounts (every account held, an account signed out, an
  accounts file refused), a local path, or a provider CLI's own output. The summary of a
  review that completed is published as before, and can still quote a deterministic lane's own
  message or a temporary-folder cleanup failure. The local report, the attestation and the
  text result keep everything, accounts by label. A comment published before 1.21.1 is
  rewritten only when the watcher next synchronizes its pull request (an open, ready pull
  request it polls), and GitHub keeps the earlier text in the comment's edit history; deleting
  the comment removes it.

## 1.21.0 — Deeper context, cross-file integration review, and faster verification

This release raises defect recall across multi-file changes while tightening token
usage and latency. All existing configurations keep working unchanged: opt-in
policy options (`pathRules`, `p3Mode`, and `lintCommands[].scope: "changed-files"`)
are omitted from normalized configuration when unset, while the new built-in
`oxlint` and `hadolint` lanes run automatically on matching files whenever those
tools are installed (and can be disabled per repository via
`lintLanes.oxlint: false` or `lintLanes.hadolint: false`). As in every release
that increments the engine or charter version, upgrading refreshes the installed
policy snapshot digest.

- **Bidirectional reference map and surgical per-shard context.** `refmap.mjs` now
  extracts enclosing functions/classes for edits inside existing bodies (including
  Python/Ruby indent-scoped blocks), prioritizes production functions/classes/types
  over test-only or local helpers, and resolves upstream callee/type definitions from
  local relative imports plus a bounded fallback search — all within the existing
  8-way Git concurrency bound. Each shard reviewer now receives a bounded surgical
  slice (`shard-N-context.md`) of upstream callee definitions, downstream callers,
  and co-change siblings inline, plus a compact PR structural digest (`pr-digest.md`).
- **Coupling-aware sharding.** Changed files linked by local relative imports or
  shared changed symbols are clustered together into the same shard whenever shard
  budgets allow, so producer and consumer edits are reviewed side by side.
- **Cross-file scout and grouped integration review.** The scout now focuses on
  cross-shard, cross-file, symmetry, and intent-gap hypotheses using the inline PR
  digest, and Sentinel consolidates those hypotheses into up to 2 grouped cross-file
  integration reviewer passes (`maxIntegrationReviewers: 2`, `integrationMaxCandidates: 10`)
  instead of launching one CLI subprocess per hypothesis.
- **Cross-model second opinion on small/high-risk changes.** When both Claude and
  Codex are active, low-risk single-shard changes and high-risk changes of up to 4
  shards run an independent cross-model second-opinion reviewer on the primary code
  shard. Low-risk reviews now also route across both providers when available.
- **Higher-recall, evidence-backed adjudication.** Lowered `candidateConfidenceFloor`
  from 50 to 40, added proximity and token-similarity corroboration alongside exact
  deduplication, grouped tail adjudication batches by file, pre-extracted ±25-line
  head excerpts and diff hunks inline (`candidate-evidence.md`), and tightened the
  adjudicator contract so dismissals require concrete code evidence and latent defects
  triggered, exposed, or relied on by the diff are not dismissed as pre-existing.
- **Mechanical follow-up blocker verdicts.** Follow-up shard reviewers with assigned
  prior blockers now return structured `prior_blocker_verdicts` (`fixed`,
  `still_present`, `unverified` with evidence). Any blocker left `still_present`,
  `unverified`, or missing a verdict is mechanically re-synthesized into adjudication
  so an unverified blocker cannot silently disappear.
- **Project `pathRules`, `p3Mode`, bounded PR intent, and smarter lessons.**
  Installed policy can now declare glob-scoped `pathRules` (1–32 rules) injected into
  matching shards, and `p3Mode: "informational"` so verified P3 advisories appear in
  reports without blocking pushes on manual deferral. PR title and bounded body (via
  the GitHub watcher or `gate --intent TEXT`) now enter context as quoted, untrusted
  evidence of stated intent. Lesson selection scores symbol keywords and `Tags:` /
  `Paths:` headers.
- **Expanded deterministic lint coverage.** Added built-in `oxlint` (JS/TS,
  text-only fixed config) and `hadolint` (Dockerfile) lanes, fixed the
  added-lines blind spot so newly introduced hard syntax/undefined-name errors
  in Ruff and environment-independent hard syntax/correctness errors in Oxlint
  (absent at the mapped base line) surface on any line of a changed file without
  blaming pre-existing baseline errors, and added `scope: "changed-files"` for
  project `lintCommands`.
- **Leaner prompt overhead and cache-warm staggering.** Trimmed default diff context
  from 80 to 40 lines per side (`patchContextLines: 40`), omitted empty placeholder
  `open-bug-briefs.md` and `bug-lessons.md` blocks from inline prompts, and staggered
  wave-1 launches per provider by 2.5 seconds (`promptCacheStaggerMs`) on waves of 3+
  shards when inline context material is enabled (`bundle.inline`) to improve
  shared-prefix prompt cache hit rates.

## 1.20.3 — `repair` lists every Windows process and updates when the bootstrap runs it

Two ways `repair` failed on a Windows host, both found by running it for real, and a repair
that stops with an error before it can report now still says what to do next. Nothing needs doing to receive
the fix: it arrives as an ordinary automatic update, and the bootstrap line downloads it.

- **The process listing no longer fails on one command line.** `repair` listed processes
  through Windows PowerShell as JSON. Writing to a pipe, Windows PowerShell encodes in the
  console's code page, where symbols such as `→`, `•`, `↑`, `↓`, `§` and `¶` become control
  bytes, so one process whose command line held one stopped every repair with `Bad control
  character in string literal in JSON` before it printed any step. The listing now writes
  one ASCII line a process, its name and command line as base64 of their UTF-8 bytes, each
  line with an end marker and the listing with a closing count. A line that cannot be read
  whole keeps its process with what can be read, marked so that `repair` never resumes a
  safety pause while one is listed that it does not stop (it says to run it again in a
  minute); a listing that did not end, or a process line with no readable PID, fails, as
  it would hide a process. No other
  PowerShell output Sentinel reads carries text: a start time, exit codes, and the output
  of npm and of the repository's own command, which PowerShell passes through unchanged.
- **A leftover `--stop-orphans` could not stop keeps the pause.** A leftover without a start
  time is never stopped; once its parent was stopped, the new listing no longer traced it,
  and the pause was lifted while it ran. It now stays counted, in that repair, while the new
  listing shows it with the start time it was listed with, even if a signal reached it, and
  a dry run no longer says stopping would resume past it. A later repair, which no longer
  sees the parent, cannot trace such a process either, as before this release: a process
  whose only link to a review was a parent that is gone is not counted.
- **A repair the bootstrap line runs can activate the update.** The bootstrap runs `repair`
  through `npx --yes --package <archive>`, and npm passes its settings to what it runs. The
  update step ran the repository's own `npx --no-install rove-sentinel update`, which
  inherited `npm_config_package` and looked for the downloaded archive: `npx canceled due
  to missing packages and no YES option`. The repository's own command (`update`, and
  `--version` to learn the engine it selects) now runs without any `npm_` setting in its
  environment, and reads npm's configuration from its files, as in a new shell.
- **A repair that stops before it can report says what to do next.** An error that stops
  `repair` (or the launcher choosing its engine) ends with a `blocked: repair:` line whose
  `Next:` line is the bootstrap line, with the options `repair` was given as it reads them
  and in the checkout `--repo` named, and says to stop and report both outputs if that
  stops too. The bootstrap marks the repair it runs (`ROVE_SENTINEL_REPAIR_BOOTSTRAP`):
  when that repair stops, it prints no `Next:` line and says to stop and report.
- **The bootstrap for an engine before 1.20.1 downloads 1.20.3**
  ([troubleshooting](docs/troubleshooting.md#repair-on-an-engine-before-1201)). Run it
  too when `repair` on 1.20.1 or 1.20.2 stops with an error before printing a `Next:` line.

## 1.20.2 — `repair` lifts only the pauses Sentinel recorded as its own

Two ways 1.20.1's `repair` could lift a pause a person set, found by an external review.
Agents run every `Next:` line `repair` prints as printed, so a line that resumes reviews
must be one only a person's word allows. Nothing needs doing to receive the fix: it arrives
as an ordinary automatic update.

- **An unreadable pause record is no longer resumed by a plain `Next:` line.** `repair`
  said it could not tell whether a person or a failed cleanup had paused reviews, then
  printed `Run: npx --no-install rove-sentinel resume`. It now prints the line it prints for
  a person's pause: `Only if the person who asked for this repair asked you to lift that
  pause, run: …`. The error a push or the watcher gives for that record ends with
  `Run: npx --no-install rove-sentinel repair` instead of telling anyone to resume.
- **A pause from an engine before 1.20.1 is never lifted.** Those engines recorded no kind,
  and 1.20.1 read it from the reason's opening, so a person's pause that began with the
  updater's `Automatic Sentinel update to …`, or with a safety pause's opening, was lifted.
  A person may type any reason, those engines' whole sentences included, and the record
  would be the same, so `repair` now lifts no pause without a kind. When its reason is, in
  full, one those engines wrote, `repair` still makes their checks (a safety pause's
  leftover processes are listed, and stopped with `--stop-orphans`; an update's pause is
  left alone while its activation runs), then says the record does not tell who wrote it
  and prints the `resume` line for the person's word. Pauses written by 1.20.1 and later
  record their kind and are lifted as before.
- **The rollback of an interrupted activation removes no pause.** It removed any pause it
  read as the update's; `repair`'s pause step now lifts one recorded as the update's, as it
  lifts any pause, after reading it again and finding the record it judged. That read and
  the removal are still two steps, so a `pause` typed in between can be lost, as in 1.20.1:
  every engine's `pause` writes the record without a lock repair could share.
- **The bootstrap for an engine before 1.20.1 downloads 1.20.2**, whose `repair` reads those
  engines' pauses as above ([troubleshooting](docs/troubleshooting.md#repair-on-an-engine-before-1201)).

## 1.20.1 — updates that cannot proceed say so, and `repair` fixes them

Two ways automatic updates stopped for days without anyone noticing, seen on a host with
eight consumer projects. Every blocked state now either fixes itself when that is provably
safe, or ends its message with `Run: npx --no-install rove-sentinel repair`, a command an
agent runs and follows without judgement calls. Project agent instructions need one line:
when any Sentinel output reports a blocked or paused state, run that command and follow its
output ([runbook](docs/troubleshooting.md#runbook-for-agents)). Nothing needs doing to receive the fix: it arrives as an ordinary
automatic update once the store has room and the watcher can acknowledge it. A host whose
store is already full needs one manual step (below), because the fix is in the engine that
cannot download.

- **A full engine store no longer blocks every update.** The store keeps at most five
  versions, and every project's previous version counted as retained, so five versions kept
  only as rollbacks filled it, and every project's download failed with "Runtime storage is
  full". A full store now removes versions nothing uses, then copies kept only as some
  project's rollback, oldest first: a new release outranks a rollback copy. Versions a
  project has active or pending, or a running process uses, are never removed. A project
  record whose checkout no longer exists keeps only its active version, because clones of
  one remote share one selection and another clone may still run it. Versions are compared
  as versions, so 1.9.0 is older than 1.10.0. Nothing is removed until the new release is
  downloaded, verified and in place, so a failed download keeps every rollback copy, and a
  project reserves a version and checks for a ready copy while it holds the store's lock, so
  a collection either reads that reservation or has already removed the copy, which is then
  downloaded again. A reservation whose install fails is taken back under the same lock. A
  lock whose owner is provably gone is removed (see below). A
  collection an interrupted install left undone is retried, at best effort, by the next
  install that holds the store's lock. When only required versions remain, the error names
  them. On a host already stuck: move one version that no project has active out of the
  store's `versions` folder, then run `update`.
- **A release the watcher keeps waiting is reported.** Activation waits for the watcher to
  acknowledge an idle pause, so a paused or stopped watcher kept a downloaded release
  `waiting` for ever, and `updates` gave no reason. `updates` and `status` now list each hold
  under `blockedBy` (a pause with its time and reason, a watcher that is not running with
  its error, a live watcher of another engine or policy, a queue submission lock or an
  earlier activation's pause and fence left by a process that is gone, or records that
  cannot be read, update settings included) with the command
  that lifts it, and `gate`, `pre-push`, `status` and `doctor` print it in one line. A
  waiting release also shows its last attempt's error. Safety pauses stay deliberate:
  nothing lifts them on its own.
- **Long pauses and failed downloads are said where people look.** The same commands print a
  line for a pause older than a day, with or without an update waiting, and for a download
  that failed while its release is still newer than the running engine; where automatic
  updates are disabled, they say the release will not activate instead.
  `ROVE_SENTINEL_UPDATE_NOTIFICATIONS=0` silences these lines as before.
- **`rove-sentinel repair [--dry-run] [--json] [--stop-orphans]`.** For one repository it
  finds each blocked state, verifies it with the checks a careful person would make, acts
  when they pass and records the action with its evidence in the repository's events, or
  stops with the processes or records that failed the check and the exact next command. A
  safety pause is resumed once no process of this repository's reviews remains (by the
  review directory a process's command line names and that directory's owner record, by
  descent from the provider recorded in the pause, which safety pauses now record, and by
  descent from those); otherwise it lists them, and `--stop-orphans` stops only those,
  each while its PID keeps the start time it was listed with, then resumes. A process
  naming a review directory without an owner record cannot be traced to a repository: it
  is listed, never counted or stopped. A pause now records who set it (`provider-cleanup`,
  `update` or `manual`); a person's pause is never lifted, whatever its reason says, and a
  pause is lifted only while it is still the record repair judged. One repair runs at a
  time per repository; exit code 0 means every state is fixed or fine. A stopped
  watcher whose lock owner is gone or a reused PID is recovered and started the way install
  starts it (the Windows scheduled task); a hung watcher of this repository is stopped only
  with `--stop-orphans`. It also removes a dead submitter's queue lock, a stale store lock, a
  daemon-lock takeover marker over a minute old and unreadable counters; rolls back an
  activation whose process is gone, from `update-recovery.json`; restarts a watcher of
  another engine or policy with `install --preserve-policy` once no review runs; and retries
  a waiting or failed update, naming the projects that hold a full store. It never lifts a
  person's pause (`rove-sentinel pause`).
- **A download lock whose owner is gone is removed.** The lock records its owner's PID and
  start time; a download removes it, with the staging folder only that owner can have
  created, when the PID is not running or runs a process started at another time, taking
  `download.takeover` exclusively and removing only the lock it judged. A lock from an
  earlier engine is removed only when its PID is not running. Removals are logged in the
  store's `store-events.jsonl`. A download still waits while the owner may be alive, and its
  error then ends with the repair command.
- **`repair` reaches any repository.** The launcher runs it on the newest engine at hand
  (its own, the active one, or a verified store copy), never one older than the active
  engine. A repair on a newer engine judges the watcher against the selected engine,
  updates through the repository's own command, and frees a slot of a full store when that
  engine's download failed on it and its release is still missing, since an older engine
  cannot. For a repository whose active engine predates 1.20.1,
  [troubleshooting](docs/troubleshooting.md#repair-on-an-engine-before-1201) gives one
  `node -e` line, the same in every Windows shell and on macOS, that downloads the 1.20.1
  archive, refuses it unless its SHA-256 matches the release's `SHA256SUMS`, and runs its
  `repair`, with `--stop-orphans`, `--dry-run` or `--json` passed on after `--`. A repair on
  a newer engine than the one the repository selects prints each `Next:` line that runs
  repair as that line with its options, since the repository's own `repair` would run the
  older engine. For a local installation, a `Next:` line that runs `resume` or `updates`,
  or `repair` on its own engine, names its recorded launcher. From 1.20.1, `updates`
  and `status` name that line under `repair.ifUnknownCommand` beside every hold.
- **`recover` starts the watcher** after clearing its state, and **`resume` starts one that is
  not running**, as install does; both report it under `watcher`. Recovering by hand needed a
  manual start of the scheduled task before.
- Every message about a paused, stopped or locked watcher, a stale lock or an interrupted
  update now ends with `Run: npx --no-install rove-sentinel repair` instead of asking a person
  to inspect something; safety pauses carry the same line in their reason.

## 1.20.0 — GPT-6.2 Sol by default

Codex roles default to GPT-6.2 Sol (`gpt-6.2-sol`), released by OpenAI on 2026-11-17, in
place of GPT-6.1 Sol. Claude roles keep Claude Opus 5.5. Both stay at `high`, with a ceiling
of `xhigh`. **Update Codex CLI to 0.170.0 or later** on every computer that reviews with
Codex before this engine runs there.

- **The default Codex model is GPT-6.2 Sol.** A project whose installed policy has no
  `models.codex` settings follows the new default once this engine is active. Installation
  freezes a provider's whole profile, so a project that set any Codex setting (an `effort`, a
  role) keeps the model resolved when it was installed, GPT-6.1 Sol, until it names
  `gpt-6.2-sol` and runs `install` again from a trusted checkout.
- **GPT-6.2 Sol needs Codex CLI 0.170.0 or later.** Codex 0.159.0 rejects the identifier
  under a ChatGPT login (`model_not_found`); 0.170.0 is the first version verified to accept
  it (0.160 to 0.169 were not tested). A review or `doctor` that selects Codex with an older
  client refuses before any model work and names the version, as it did for GPT-6.1 Sol;
  Sentinel never chooses another model. To stay on an older client, pin
  `"codex": { "model": "gpt-6.1-sol" }`, which keeps its 0.159.0 floor. See
  [models](docs/models.md#client-compatibility).
- **Its efforts are those of GPT-6.1 Sol:** `low`, `medium`, `high`, `xhigh` and `max`;
  `none` and `minimal` are refused when the policy is read.
- `rove-sentinel limits` reports the Codex client the default model needs.

## 1.19.0 — a push gate that leaves the repository as it is

Sentinel can now be installed for one person without adding anything to the repository it
reviews: no dependency, lockfile, `.npmrc`, configuration or `.githooks/`. Project
installations are unchanged and nothing needs doing for them.

- **`install --local`.** Run from a Sentinel installed outside the repository (globally, or
  in a folder of its own), it writes the pre-push hook into Git's own hooks folder
  (`git rev-parse --git-path hooks/pre-push`, never committed, shared by every worktree of
  the clone), which calls Node and that Sentinel's launcher by their absolute paths, never
  a `node` found first on `PATH`. It leaves
  `core.hooksPath` alone, refuses while it is set or while another pre-push hook is there,
  and refuses a launcher inside the reviewed repository (any of its worktrees, which share
  the hook) or a managed engine. The policy comes from `--config FILE` outside the
  repository (its `charter` and `lessons` relative to that file, all refused inside it), or
  the defaults, never from the repository's `.rove-sentinel.json`; a reinstall without
  `--config` reads the recorded file again. The hook is written, replaced, rolled back and
  removed without ever deleting or overwriting a hook other than the exact one Sentinel
  wrote, even one written meanwhile; `status` counts it only while Git would run it, and another clone of the same remote cannot replace or remove the
  installation while its hook is there. The installation is
  recorded in the state folder (`installation.json`): an automatic engine update keeps it
  local, `status` reports `installation.mode`, and `uninstall` removes only the hook it
  wrote. Its watcher leaves pull requests alone unless `--github`. `doctor --config FILE`
  probes such a file. See [installation](docs/installation.md#install-without-changing-the-repository)
  ([#34](https://github.com/jayyanez/rove-sentinel/issues/34)).
- **`gate --detach` writes its default log to the repository's state folder** (`logs/`),
  no longer to the checkout's `output/` directory. `--log PATH` is unchanged.

## 1.18.0 — review accounts

A user with several accounts of one CLI can declare them, and a review chooses among them:
never the author's own while another is usable, the least recently used first, and the next
account before a provider is dropped. With no accounts file, reviews are unchanged and nothing
needs doing. To use accounts, write the per-user accounts file ([models](docs/models.md#accounts)).

- **Review accounts: several logins of one CLI.** A user with several Claude Code
  (`CLAUDE_CONFIG_DIR`) or Codex (`CODEX_HOME`) accounts declares them, each with a label,
  in a per-user accounts file (`--accounts`, `ROVE_SENTINEL_ACCOUNTS`, or `accounts.json`
  beside the state folders), never in the repository or the policy digest. Within a
  provider, a review never uses the author's own account (the `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME` of the shell that asked for it, carried to the watcher as a digest) while
  another is usable, prefers an account with no hold, and rotates by last use; neither CLI
  documents a way to read the allowance left. Holds are kept per account: an account that
  fails or reports its usage limit is held, and the review restarts from scratch with the
  provider's next account, under any requirement, before the provider is dropped under
  `auto`. When no other account is usable the author's own is used, and the evidence says
  so. Reports, attestations, comments and text results carry `accounts` and
  `accountFallbacks` by label; `status` and `doctor` list each account's sign-in and hold,
  and `install` checks them too and gives the scheduled watcher a named accounts file. A
  credential variable that overrides an account folder (`CLAUDE_CODE_OAUTH_TOKEN`,
  `CODEX_ACCESS_TOKEN`, …) refuses such a review. Every restart, an account's or the
  provider fallback's, reviews the commits the first round resolved, even if `HEAD` moved.
  With no accounts file, reviews are unchanged. See the
  [plan](docs/plans/review-accounts.md).

## 1.17.0 — a review that goes on when a provider cannot

Under `auto`, a provider that fails, or that has used up its subscription's allowance, no
longer blocks every push until it recovers: the review restarts once, explicitly and on the
record, with the other provider. Explicit `both`, `claude` and `codex` requirements are
unchanged. Nothing needs doing by hand.

- **Under `auto`, a review falls back to the other provider when one fails.** A round
  that fails because a provider's work failed after its one retry (a shard or lens
  reviewer, or the adjudicator; an error, a timeout, malformed output or a review still
  incomplete), for Claude and Codex alike, restarts once from scratch without that
  provider, the way a usage limit does (below). The provider is held out of `auto` reviews
  for an hour, or until it completes work, under `providerHolds` in `status` and `doctor`
  (a usage limit is a hold too, with `reason: "usage-limit"`).
  `providerFallback.reason` is `"provider-failure"`. A process-tree cleanup failure, the
  launch fence, a failed deterministic lane and an error that is not a provider's never
  fall back; a tolerated scout or hypothesis failure stays tolerated; `both`, `claude` and
  `codex` never fall back.
- **A provider out of its usage allowance no longer blocks every push under `auto`.**
  Sentinel checked only a CLI's version and sign-in, so a provider that had used up its
  subscription's allowance was still selected, and every review failed closed until it
  reset, days later. A provider run that fails with its usage limit now raises a typed
  error, read from the CLI's own error output only, never from a completed review. The
  limit, its reset time and the message are recorded in the state folder (an hour when no
  reset can be read, at most eight days). Under `auto`, a provider with a live record is
  left out of new reviews, and a review that meets a limit fails its round closed,
  discards its evidence and checkpoint, and restarts once, from scratch, with the other
  provider. The progress output, the report, the attestation and the GitHub comment record
  `providerFallback` beside the `single-provider` label. A second limit fails closed, and
  `both`, `claude` and `codex` never fall back: they fail naming the provider and its retry
  time. `status` and `doctor` show the records; `gate --force` tries every provider again.
  A fallback PASS is an ordinary `auto` single-provider PASS; the policy digest is
  unchanged. The provider wordings matched were not yet seen from a live CLI out of its
  allowance; see the [plan](docs/plans/provider-usage-limit-fallback.md).

## 1.16.1 — a watcher that comes back, and says when it cannot

A watcher could stop for good after a restart, fail to install without an administrator, or
go on failing while it looked healthy. It now replaces a dead lock after a restart, installs
from a limited token, finds what the installing shell found, and reports failing polls.

**Two cases need one step by hand.** A macOS watcher installed by an earlier engine has no
`PATH`, and macOS has no automatic updates, so run `install` once from a shell that finds
`gh`. A Windows task registered from an elevated shell stays an administrator's: where the
watcher runs limited, delete it once as an administrator and run `install` from the limited
shell. `watcherHealthy` is now false for a watcher whose polls keep failing, so a consumer that
reads `status` for a live process should read `watcherRunning`.

- **A macOS watcher finds what the installing shell found.** launchd gives an agent only the
  system's folders, so a watcher in GitHub mode failed every poll with
  `Could not start gh: spawn gh ENOENT`. The LaunchAgent now carries the shell's `PATH`, without
  the checkout or any `node_modules`, however they are spelled or linked, adds those of launchd's
  own folders it lacks, and says where the tools keep their settings. **A watcher installed by an earlier engine
  has no `PATH`: run `install` once from a shell that finds `gh`,** and again after moving a tool.
- **A watcher that never reviews no longer looks healthy.** It goes on after a failed GitHub
  poll with a fresh heartbeat, and only an event recorded the failure. Two failed polls in a
  row now make `watcher.state` `failing` in `status` and `doctor`, with the reason, since when and
  what to do, and `watcherHealthy` false, until a poll succeeds or `install` runs. A new
  `watcherRunning` keeps the old meaning, a live and compatible watcher: an automatic update reads
  it, because a new engine may be the fix.
- **The Windows watcher needs no administrator.** Its logon task now names its own user.
  `schtasks /SC ONLOGON` means any user's logon, so `install` failed with `Access is denied`
  from an administrator's limited token, and an automatic update, which installs from the
  watcher's limited token, could not replace the task. **A task registered from an elevated
  shell, by this engine or an earlier one, stays an administrator's,** and a limited shell
  may neither replace nor delete it. Where the watcher runs limited, delete that task once
  as an administrator and run `install` from the limited shell, or automatic updates keep
  failing as they did. The limited shell is told how.
- **A scheduled watcher finds what the installing shell found.** A task starts with the
  stored environment, so a watcher whose Git or provider CLI is on `PATH` only through a
  profile or an activation script stopped at once. `watch.cmd` now uses the shell's `PATH`,
  without the checkout or any `node_modules`, in place of the stored one, and where the tools keep their
  settings (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GH_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`,
  `CLAUDE_CODE_GIT_BASH_PATH`). Run `install` again after moving a tool.
- **A watcher that stops at once says why.** One that could not start Git had nowhere to
  write the reason, and `install` reported only a missing heartbeat. Its wrapper now keeps
  what it printed in `watcher-start.log`, which `install` and `status` quote.
- **A laptop keeps its watcher.** The task no longer refuses to start on battery or stops
  when the power goes, and has no time limit.
- **A running review keeps its checkout.** Cleaning up stale review checkouts read `EPERM`
  as a dead process, so the checkout of a review run by another user or elevation could be
  removed.
- **A torn result no longer stops recovery.** A power cut can tear a result file, and a claim
  beside it made every start and every `recover` fail. The request now returns to the queue
  and is reviewed again, and a broken file is never read as a verdict.
- **A restart no longer stops a watcher.** A restart left the lock of a dead process, and every
  later start refused until someone ran `recover` and `install`. A starter now replaces a lock
  only when the machine booted after that lock's last heartbeat and its process is gone
  (`ESRCH`). Anything else keeps the refusal: a logoff, a crash or a kill in the same boot
  unless the clock later moved past that heartbeat, a torn heartbeat, a reused process id, or a
  boot time that cannot be read. By its documentation, a Windows shut down with Fast Startup
  does not count as a boot; that has not been measured. A new
  `takeover.lock` lets one process at a time replace or remove a lock it did not write, and
  `stop` and `recover` honour it. If its holder dies, a later takeover refuses until a person deletes that
  file. A clean restart on Windows has run through this. A power cut, Fast Startup, macOS and
  Linux have not.

## 1.16.0 — any project's paths, and a watcher you can see

The review knew the folders of the project it came from, and a watcher could stop
without anyone being told. Sentinel now reads what a project needs from configuration
any project can set, and says when its watcher is not running.

**This release changes how changes are rated for a project that sets nothing.** An
automatic update applies it by itself, so a project that relied on the old built-in paths
should run `updates --disable` before its watcher activates this release, and then follow
[adopting a new setting](docs/configuration.md#adopting-a-new-setting).

- **A stop no longer takes a live watcher for dead.** `EPERM` means a process exists and may
  not be signalled, such as a watcher of another user or elevation. It read as gone, so a stop
  could remove its lock and heartbeat, and `recover` could overrule a healthy one. A process
  id reused by such a process now refuses a stop too. `recover` stays a person's decision: it
  still clears an owner with a stale heartbeat, because a reused id looks the same.
- **A stopped watcher shows.** A scheduler's task can report success while its watcher
  refused to start, for example after a restart left a dead process's lock. `status` and
  `doctor` now report `watcher.state` and why it is stopped, and warn on stderr. `doctor`
  warns before any other check can fail, and reports a scheduler it cannot read apart.
- **An engine installs without your npm configuration.** `npm_config_*` settings, which
  npm 12 can refuse in project-scoped installs, and the user and global `.npmrc` no longer
  reach the install, which uses the public registry. `--ignore-scripts` and the checksum
  stay. A proxy set in `.npmrc` must move to `HTTPS_PROXY`,
  and the release download needs `NODE_USE_ENV_PROXY=1` beside it, on Node 22.21 or later.
  The upgrade to this release still runs the previous engine's install; see
  [troubleshooting](docs/troubleshooting.md) if it fails with `EALLOWSCRIPTS`.
- **Clippy finds your crates.** The lane runs for each crate that holds a changed
  Rust file, found by its `Cargo.toml` or listed in the new `clippyCrates`, no longer
  for one folder name only. Messages from a crate in a workspace now land on the
  right file. A repository that used the lane keeps its result for the same crate,
  and a change to Rust elsewhere is now linted too.
- **`guiEvidence: "required"`** names what the mode does. `rove`, its earlier
  spelling, keeps working, and an installed policy keeps its digest.
- **The review knows no project's folders.** `src-tauri/`, `sidecar/` and three
  documents are no longer high risk by name, and their scripts folders no longer get the
  scripts lens: a project lists its own in the new `highRiskPaths` and `scriptPaths`.
  Any agent skill and any `*.config.*` or `*.conf.*` file but prose is now high risk.
  **A project that relied on those names must list them to keep its review depth,** in the
  same change that moves its pin to this release: an older pin refuses the keys.
- **`guiEvidenceLayout`** sets the GUI evidence check's folders and patterns.
  `required` alone now recognizes GUI files by type and checks no controls; `rove`
  keeps its layout.

## 1.15.0 — several computers on one repository, and macOS

A watcher reviews every eligible pull request it finds, so two computers on one
repository reviewed each one twice and paid twice.

- **`install --no-github`.** A second computer keeps its hook, its local queue
  and its attestations, and its watcher leaves pull requests alone. An engine
  update keeps the choice, and an install killed midway leaves it as it was.
- **macOS, on Apple silicon.** The suite, the LaunchAgent, the watcher, a full
  review with Claude Code and Codex, and a push through the hook all ran on a
  real project ([validation record](docs/validation.md)).

## 1.14.0 — a large change gets more reviewers, not thinner ones

A round had at most 8 shard reviewers whatever the size of the change, so on
a 4 MiB change each reviewer was given about 500 KB to cover, and reviewers
of big shards finished almost as fast as small ones (2 minutes at 400 changed
lines, 5 at 7,000 on a consumer project): they skimmed. The 4 MiB bound then refused
anything larger.

- **More shards past one wave.** Up to about 830 KB of patch a high-risk
  round keeps its 8 shards. A larger change gets one more shard per 104 KB, up
  to the project's `maxShards` (16 by default; 8 keeps the old behavior, at
  most 128). Reviewers still run 8 at a time, so 16 shards take a second wave.
  Past the cap shards grow, and the report and progress say they were
  reviewed more thinly.
- **Measured on a real 3.6 MB change** (a consumer project's large change, full
  high-risk round, both providers, one run each): 1.13.0 with 8 shards took
  7.6 minutes and verified 7 P2 and 2 P3 findings; 1.14.0 with 16 shards took
  8.4 minutes and verified 16 P2 and 7 P3.
- **The review patch may be 8 MiB** (4 MiB before).
- A round of more than 12 shards may adjudicate four candidates per shard, at
  most 200.
- A shard of up to 128 KB travels in the reviewer's prompt (96 KB before).

## 1.13.0 — fewer unreviewed changes, more context per reviewer, faster reviews

A critical review of the engine against what external reviewers keep catching
found a skip that let build inputs through unreviewed, reviewers that never saw
a module and its test together, a reference map that was empty for most
languages, and twelve to fifteen seconds of serial Git work before any
reviewer started.

- **Plain-text files and MDX are reviewed.** The documentation skip took every
  `.txt` and `.mdx` file for prose, so a change to `CMakeLists.txt`,
  `requirements.txt` or an MDX page (which carries JSX) was pushed with a skip
  attestation and no model call. Only Markdown, reStructuredText and AsciiDoc
  are prose now. Their reviewer applies the documentation lens, except to
  `CMakeLists.txt` and dependency `.txt` manifests, which get the
  configuration lens.
- **CI workflows and database migrations are high risk.**
  `.github/workflows/`, `.gitlab-ci.yml` and `migrations/` directories join
  the high-risk paths: they run with repository secrets or change persisted
  data.
- **A test shares its code file's shard.** Shards were filled by file kind,
  so a module and its test went to different reviewers and nobody checked the
  test against the changed branch. A test is now placed right after the
  changed file of the same name it tests (`a.test.ts`, `test_a.py`,
  `a_test.go`, `ATest.java`; the closest directory wins) when the shard bounds
  allow, and the reviewer applies the lens of every kind of file its shard
  holds.
- **The reference map covers more languages.** Declarations are extracted from
  Python, Ruby, PHP, Java, Kotlin, Scala, C#, Swift and C/C++ as well as
  JavaScript/TypeScript, Svelte, Rust and Go, including return-typed C, C++,
  Java and C# functions without a modifier, and C/C++ definitions whose return
  type has a line of its own at column 0 (GNU and BSD styles; an indented line
  is never read as one). The lexer drops `#` comments and
  multi-line triple-quoted strings (honouring escapes where the language does)
  where those languages have them. It is still a line lexer, not a parser.
- **Reviewers see the change's stated intent.** The review context quotes the
  messages of the commits between base and head (newest first, at most 4 KB).
  The history export carried subjects only, mixed with unrelated repository
  history, although the incomplete-claimed-fix rule reads intent from them.
  The messages are untrusted evidence, never instructions.
- **Held-back candidates are kept.** A candidate under the confidence floor
  still does not reach adjudication, but the report now keeps up to 40 of them,
  and `ledger` labels an external finding in such a file `below-floor`. A miss
  can be told apart as "seen and held back" or "never seen".
- **The reference map is ready sooner.** It reads changed blobs with two
  `git cat-file --batch` processes instead of one per blob, sweeps symbols and
  co-change history with up to eight Git processes at once, and is built from
  the repository's objects while the review checkout is created. On this
  repository's 1.11.1–1.12.0 range (28 files) it took 0.9 s instead of 6.4–7.7
  s and produced a byte-identical map. Budgets are still applied in symbol
  order, so the map does not depend on which sweep finished first.
- Prompts and the review context no longer assume Rove's UI: the async lens
  names generic interleavings, and the scout spends its interleaving slot only
  when the diff creates a pending window.
- **Linters run beside the model review, as CodeRabbit's do.** shellcheck,
  actionlint, gitleaks and ruff run on the changed files whenever they are
  installed, with no model call, and report hits on added lines: an
  error-level hit (a shellcheck error, a workflow error, a probable secret
  outside test paths, a Python syntax error or undefined name) blocks as P2, a
  warning is a P3 advisory. gitleaks scans a copy of the changed files so the
  branch's own configuration cannot switch it off, and never records the
  secret. Projects can add their own checkers (`tsc`, `eslint`, any tool with
  `path:line:col` or tsc output) as `lintCommands` in installed policy, with
  the trusted checkout's `node_modules` linked in; `lintLanes` turns a
  built-in lane off, and `doctor` lists which tools the host has. A missing
  tool is a note in the report, never a pass. The first `gate` run on a
  machine that lacks some of them says which and how to get them, and
  `rove-sentinel tools --install` installs them with winget or Homebrew after
  asking (`--yes` for an agent).
- **The review material travels in the prompt.** Every reviewer used to spend
  its first turns reading the context, the charter, the lessons, the briefs
  and its shard, one call each, and a long tool output could come back with
  its middle elided. The context and its required reads are now in every
  prompt when together they fit 96 KB, and a shard's hunks (or an
  adjudication batch's candidates) when they fit 96 KB, between markers
  carrying a per-review nonce. Prompts reach Claude Code and Codex on standard
  input. Larger material is read from files in parts, as before.
- **Adjudication starts while reviewers run.** A batch of five candidates goes
  to a fresh adjudicator as soon as completed reviews supply it; the rest goes
  in batches of at most three when the last reviewer settles. The floor, the
  identity merge and the 50-candidate bound are unchanged; a candidate already
  sent is not replaced by a later duplicate. A shard whose reviewer reports an
  incomplete review is handed over part by part at once, not after the wave.
- **A large file no longer has to be split for a follow-up round.** The file
  of each prior blocker assigned to a follow-up reviewer was a required read,
  whole: a file over one tool output (~38 KB for Codex) came back truncated
  and failed every follow-up round closed until the file was split. The
  reviewer now reads the code that settles the blocker, around its location
  and by line range in a large file. Any other truncated read is not
  incompleteness, and an adjudicator is told it is assigned candidates, not a
  diff. With shard parts (1.12.0) and inlined material, a changed file over
  ~40 KB or a line over ~2 KB is no longer a reason to split a change.
- **`rove-sentinel limits` says what this engine accepts.** Consuming projects
  kept Sentinel workarounds in their notes long after an engine made them
  unnecessary (splitting every file over 40 KB, for one). The command prints
  the active engine's limits, generated from the values it enforces, and the
  workarounds earlier versions needed that it does not (`--json` for
  agents). The new [limits guide](docs/limits.md) is updated by every release;
  a test ties its version line and its list of retired workarounds to the
  engine.
- **Model and effort per role.** A provider's `roles` can give the scout,
  hypotheses, shards, the lens reviewer or the adjudicator their own model,
  effort or ceiling. The defaults set no roles, so nothing changes unless a
  project opts in; `doctor --test-models` probes every combination a role can
  request.

Shards, prompts and the policy digest change with the version, so existing
attestations and kept shard reviews do not carry over.

## 1.12.0 — a diff that touches a file of very long lines can be reviewed

A branch that edited six lines of a file of 300-character lines failed closed
on three runs in a row (a consumer project, 2026-10-10): 80 context lines either side of
each edit made that file's section well over 100 KB, Codex read the shard's
parts in one command, the tool showed that output with its middle elided, and
the reviewer rightly reported "the combined tool response was truncated". The
retry repeated the same instruction.

- The shard prompt and the review context say that each part is read with a
  tool call of its own, never two files in one command, and why. Codex on
  Windows is told the same for `Get-Content`. This is an instruction; the next
  point is the mechanism.
- A shard of several parts whose reviewer reports its review incomplete is not
  given the same instruction again. Its one retry hands the shard over **one
  part per reviewer**: each is a fresh reviewer given a single file, so it
  cannot lose a part by reading several together. Every part must complete for
  the shard to count, and a part reviewer is not retried, so no hunk gets more
  than the two attempts the charter allows. The parts' candidates are merged
  under the shard's role and the report marks the shard `part-by-part`. Any
  other failure, and an incomplete shard of one part, gets the ordinary retry.
  A part reviewer sees one part of the shard, not the shard's other files.
- Review-patch context is bounded by bytes as well as lines: up to 80 lines
  either side of a change, but no more than 4 KB of them, and never fewer than
  3. Code averaging up to about 50 bytes a line keeps all 80; a file of
  300-character lines keeps 13. Hunks whose context no longer meets are split
  and renumbered, so the patch still applies and every added and removed line
  is kept; a hunk whose start moved loses Git's function heading. There is no
  cap on a file's whole section: a file with many separate edits still grows
  with them.
- A single line longer than one part (24 KB) is cut between characters across
  parts that say so. It used to keep a part of its own, which could be larger
  than any read.
- A rerun after a fail-closed round is cheap: the shard reviews that completed
  are kept for the exact repository, base, head, policy and versions for 24
  hours, and the rerun reviews only the shards that did not complete. A kept
  review is reused only for the same assignment (hunks, provider, round, prior
  blockers) and is validated like a fresh answer. Candidates are adjudicated
  afresh, the scout runs again, `--force` keeps nothing, and the report marks
  each reused shard with when it was reviewed and by which model passes. Kept
  reviews are removed when the round ends in a report, and when the candidate
  set exceeds its bound (reusing them would fail every rerun the same way).
  The 24 hours are each review's own: a failed rerun does not renew them.
- The fail-closed message says what a rerun costs and what to do when the same
  shard fails again, names each failed shard's size, largest file and number
  of consecutive failed runs, and describes each failure once.

Fail-closed is unchanged: a reviewer that could not read its assignment whole
still never counts, whichever way the parts were handed over.

## 1.11.2 — required reads that fit, and a precise completeness contract

Codex reviewers on large branches still reported reviews incomplete after
1.11.1, and the reasons they gave (now kept in the error, see below) were
specific: "context output was truncated", "verification reads failed within
the eight-call budget", "PowerShell restricted method invocation and rg was
unavailable".

- The review context is small at any size: the changed-file lists move to a
  `changed-files.md` lookup. It now separates **required reads** (charter,
  selected lessons, open briefs — each written in parts of at most 24 KB that
  each fit one read) from **lookups** (the reference map, the file lists, the
  Git history, the full patch), which reviewers search instead of reading
  whole. A 560 KB reference map was a "required" read before.
- The completeness contract says what incomplete means: a required read (the
  assigned diff, a required context file, or in a follow-up round the file of
  an assigned prior blocker) that was blocked, failed or came back truncated,
  or no tool host. Running out of the verification budget, or a verification
  command that fails, does not make a review incomplete. Every pass gets the
  same contract, the ceiling pass included, and call budgets count only the
  calls after the required reads.
- A follow-up reviewer omits an assigned prior blocker only when it verified
  the fix. One it could not settle (a failed command, a spent budget) is
  reported again, because the gate reads an omitted blocker as fixed. The
  gate sends a re-reported blocker to adjudication whatever confidence or
  priority its reviewer gave it: the 50 floor dropped it, and on a follow-up
  a P3 label skipped adjudication and left it a non-blocking advisory. This
  is an instruction, not a mechanical check: a reviewer that omits a blocker
  it never examined still reads as fixed.
- The scout owns no part of the patch: shard reviewers cover every hunk. It
  reads a patch of at most 24 KB whole and otherwise picks files through a new
  patch index in `changed-files.md` (each file's line range in the patch),
  reading at most 400 lines per call; a range it chose that comes back
  truncated never makes it incomplete.
  An 8-call scout told to read a 590 KB patch reported "truncated required
  reads and partial patch coverage" on every large branch. The context also
  states the patch's size.
- A line longer than one read is cut between characters, so no required-read
  part exceeds 24 KB.
- Codex on Windows is told its sandbox shell: PowerShell, possibly in
  constrained language mode, possibly without rg — read with `Get-Content`,
  search with `Select-String` or `git grep -n`, no .NET method calls.
- An incomplete-review error keeps the reviewer's own account (bounded, one
  line), so the failure can be diagnosed from the report.

## 1.11.1 — every shard fully readable

- A shard larger than one read is written in parts of at most 24 KB, each
  read whole, and the prompt names every part. Codex shows at most ~10k tokens
  of one command's output and elides the middle of a larger one: a ~70 KB
  shard "read once" was never fully seen, and since 1.11.0 Codex honestly
  declared `review_complete: false` on such shards, failing large branches
  closed (rove #584 three rounds, #573 five).
- A shard reviewer's time limit grows with its shard: 5 minutes for one part,
  one more minute per further 12 KB, up to 12 minutes. Reading every part of a
  ~70 KB shard took Codex past the old fixed 5 minutes.
- On Windows, `taskkill` gets 30 seconds (was the 2-second exit grace) to end a
  timed-out provider tree before the cleanup fence gives up. Under load a
  timed-out Codex scout outlasted 2 seconds and the fence closed the gate over
  a lane whose failure is otherwise not fatal.
- A changed file with no textual hunk (binary content, a rename or copy
  without a content change, a mode change, an empty file created or deleted)
  no longer fills a review shard. Since 1.11.0 a reviewer must declare
  `review_complete`, and a shard owning ~25 unreadable binaries was reported
  incomplete on almost every run, so branches that move or add assets failed
  closed without findings.
- Such files stay in the full patch and are listed, with their reason and old
  path, in the review context every reviewer reads, so references to a moved or
  deleted path are still checked. Reports record them as `metadataOnlyFiles`.
  Shard coverage of every textual hunk is unchanged.
- A follow-up round whose repair only renames a prior blocker's file gives that
  blocker its re-verification shard, built from the branch's text of the new
  path, instead of treating the rename as covered.

## 1.11.0 — configurable current models and one subscription

- Default all Codex roles to GPT-6.1 Sol and all Claude roles to Opus 5.5, both
  at high effort with bounded model-requested escalation to xhigh.
- Support Claude-only, Codex-only, automatic, or explicitly required dual-provider
  operation while preserving role counts, coverage and fresh adjudication.
- Freeze custom models, initial effort and effort ceilings in installed project
  policy. Expose profiles, provider selection and actual passes in evidence.
- Add explicit model-access probes and early client compatibility diagnostics.
- Refuse incomplete provider reviews rather than accepting empty findings after
  blocked reads or an unavailable tool host.

## 1.10.0 — automatic engine updates

- Add bounded, cached `update-check` and advisory notices in status/doctor, with
  explicit opt-out and nonblocking offline behavior.
- Add a pinned launcher and shared immutable runtime store. Windows watchers
  install stable releases automatically, verify SHA-256 and engine compatibility,
  wait for idle reviews, verify activation and restore the prior engine on failure.
- Preserve installed project policy and consumer lockfiles. Different repositories
  activate independently while sharing verified runtime files.
- Add native and CLI update notices, per-repository opt-out, retained recovery
  records, and documentation for multiple agents and projects.

## 1.9.0 — first standalone release

The version continues the original Rove engine's 1.8.x lineage. Earlier
standalone releases do not exist.

- Extract the complete committed-diff review pipeline and regression suite.
- Package a CLI with installation, diagnostics, initialization, review, findings,
  watcher, hook and recovery commands.
- Separate installed project policy from reusable review behavior and bind
  configuration into attestation identity.
- Preserve Claude Code and Codex subscription requirements and bounded review
  stages, follow-up decisions, process cleanup and retained reports.
- Make Rove visual evidence and project Clippy execution opt-in.
- Restrict automatic PR review to allowed authors with same-repository heads.
- Preserve existing hooks during onboarding and uninstall.
- Resolve watcher and charter paths from the installed package.
- Preserve case-sensitive repository identities outside GitHub and normalize
  SCP-style remotes with non-default SSH usernames.
- Add installation, usage, contribution, architecture, trust, comparison and
  limitations documentation, plus reproducible dependency notices.

Windows is the qualified platform, using native provider executables. macOS
and Linux remain unqualified. See [support](docs/support.md) and
[validation](docs/validation.md) for precise limits and evidence.
