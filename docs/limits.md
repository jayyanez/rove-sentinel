# What Sentinel accepts, and where it stops

**Engine version:** 1.24.0

Every release updates this page. A limit or a workaround written down under an
earlier version may no longer apply: Sentinel's limits come from the engine
that reviews, and engines update automatically.

## Ask the installed engine

In a project that uses Sentinel, run:

```powershell
npx --no-install rove-sentinel limits
npx --no-install rove-sentinel limits --json
```

It prints the limits of the engine active for that repository, generated
from the values it enforces, and the workarounds earlier versions needed that
this one does not. Engines before 1.13.0 do not have the command.

**For coding agents in consuming projects.** Do not carry a Sentinel limit
or workaround in project notes, agent instructions or memory without the
engine version it was observed with. Before restructuring code for Sentinel
(splitting files, shortening lines, splitting a branch), run `limits` and
follow what it reports; a workaround it lists as no longer needed is not
needed.
When a review still fails, read the report's own account of why
([troubleshooting](troubleshooting.md)) rather than a rule from memory.

## Limits of 1.24.0

| Area | Limit | What happens past it |
| --- | --- | --- |
| Change under review | Git's diff with 40 context lines a side: 8 MiB | The round fails closed on every push, because the diff is measured against the base: split the change into separately reviewed branches, or land part of it first |
| A changed file's size, a line's length | None | Shards are written in parts of 24 KB, longer lines cut across parts; a shard of up to 128 KB is in the prompt |
| Context and required reads in the prompt | 96 KB together | They are read from files in parts instead |
| Shards per round | 8 high risk up to about 830 KB of patch (4 medium up to 416 KB, 2 low up to 208 KB); then one more per 104 KB, up to `maxShards` (16 by default, 8 to 128) | Past the cap shards grow and the report says they were reviewed more thinly. Coupled changed files stay together where shard budgets allow, and a shard holds whole files, so one very large file's changes stay in one shard. 8 reviewers run at a time: 16 shards add a second wave, a few minutes |
| Candidates per round | 50 after merging duplicates (4 per shard past 12 shards, at most 200; 8 per shard, 4 per hypothesis, 10 per grouped integration pass) | The round fails closed |
| Confidence floor | 40 | Not adjudicated; the report keeps up to 40 |
| Linters | shellcheck, actionlint, gitleaks, ruff, oxlint, hadolint when installed (`tools --install` installs all six via Homebrew on macOS, or shellcheck/actionlint/gitleaks/ruff via winget on Windows with manual links for oxlint/hadolint); project `lintCommands` from installed policy | A missing tool is a note in the report, not a pass |
| Clippy, when a project turns it on | 8 crates of a change, under one 8-minute bound | The lane's note names the crates left out; a timeout is a note, not a pass |
| Documentation skip | Only `.md`, `.markdown`, `.rst`, `.adoc` outside the review policy | Everything else, `.txt` and `.mdx` included, is reviewed |
| One push | 16 refs to check, 1 still needing review; the hook waits 120 minutes, and longer while the watcher reviews that very request (at most 12 hours) | The push is refused |
| Pre-push input | Git's ref list for one push: 4 MiB | The push is refused |
| Repair rounds | 6 reviewed heads on one base; 2 blocking late discoveries | Eligible P2 findings become deferrable with a reason; P0/P1 always block |
| Rerun after a fail-closed round | Completed shards kept 24 hours for the exact head | Older ones are reviewed again |
| Rerun of a head whose round ended in a FAIL | Settles from that round while its report and its follow-up base's report are kept (50 reports) | No provider is selected or runs: its verdicts stand, the deferrals recorded since apply and the lanes run again. It is reviewed afresh when the round waits for native evidence, a deferral the round applied is no longer recorded, a recorded deferral follows a renamed file, a lane with hits in the round cannot run to completion, the rerun states another `--intent`, the rerun changes the temporary `--provider`/`--model`/`--effort` override, either report is pruned, or under `gate --force`; `gate --dry-run` says whether a rerun can settle; the lanes and the records are checked again when it runs |
| Temporary PR/branch overrides (`--provider`, `--model`, `--effort`) | Scoped to `(merge-base, branch)` in local state only (80 retained records, 30 days) | Applies automatically across follow-up rounds, `git push`, and PR watcher syncs on that exact `(merge-base, branch)` for up to 30 days until the branch name or merge-base changes (for example a new branch, a branch off a newer base, or rebasing/merging the base branch into the PR) or `gate --provider auto` clears it (passing any override flag replaces the prior branch override; `--dry-run` previews without modifying state; a detached HEAD without `--branch` applies one-shot only). Installed policy guardrails still bind every override: `providers: "both"` still requires at least two providers, an explicit single-provider policy refuses switching providers, installed `maxEffort` ceilings are preserved unless `--effort` explicitly requests a higher valid effort, explicit override sets do not fall back to unrequested providers on usage limits, and model/effort/CLI checks remain fail-closed ([usage](usage.md#temporary-provider-and-model-overrides-for-a-pr)) |
| A provider that fails a round, or reports its usage limit | One restart per review. Held out of `auto` reviews for 1 hour after a failure; until the reported reset after a usage limit (1 hour when none could be read, at most 8 days) | Under `auto` the review restarts once without it; a second failure fails closed. Under `both`, `claude`, `antigravity`, or `codex`, an active round that hits a usage limit never falls back to another provider (configured accounts of that provider still rotate first), and a recorded hold refuses new reviews whenever it leaves the requirement unsatisfied (fewer than two providers for `both`, or the named provider) until the reset |
| Allowance preflight | A floor of 10% of a usage window by default (`allowanceFloorPercent`, 0 to 90; 0 turns the choice off); before a review, one bounded request to the own CLI of each provider the requirement lets it use, and of each review account it may use (signed in, not held for a usage limit), with no model call. Read: Antigravity's buckets of the group that lists the model, Claude Code's 5-hour and weekly windows, Codex's general limit; not a week scoped to one Claude model | An account below the floor is passed over while another is usable, the author's own included. For a change routed by its author's family, under `auto` a provider below it is left out while a provider other than the author's own family remains, and under `both` while two providers remain as well; the review says so, and an explicit provider never changes. A reading never refuses or fails a review, nothing is held, and a provider whose CLI gives no reading is chosen as before. A provider above the floor can still run out during a round: the usage-limit fallback then applies as before (the provider's next account, or under `auto` one restart without it). See [allowance preflight](models.md#allowance-preflight) |
| Local installation (`install --local`) | Its hook is in Git's own hooks folder, which Git runs only while `core.hooksPath` is unset, on a file system with hard links | `install --local` refuses while `core.hooksPath` is set or another pre-push hook is there, and preserves both; it refuses a Git directory without hard links before changing anything. See [installation](installation.md#install-without-changing-the-repository) |
| Codex CLI for the default model | 0.170.0 or later for GPT-6.2 Sol, the default from 1.20.0 (0.159.0 for GPT-6.1 Sol) | Under `auto` or `both`, an incompatible Codex CLI is filtered out (recording its version error) when the remaining compatible providers still satisfy the requirement; otherwise the review or `doctor` refuses before model work, naming the version. No other model is chosen. Update Codex, or pin a model it supports ([models](models.md#client-compatibility)) |
| Antigravity CLI (`agy`) | 1.5.22 or later for Gemini 4 Neon (`gemini-4-neon`) at `high` with ceiling `xhigh`, authenticated through a signed-in Google account | Under `auto` or `both`, an incompatible `agy` CLI is filtered out (recording its version error) when the remaining compatible providers still satisfy the requirement; otherwise the review or `doctor` refuses before model work. API-key-only auth is rejected. When `agy` is installed and signed in, Claude-authored and human-authored reviews default to Antigravity unless `models.codex` is explicitly configured without `models.antigravity` (or `providers` selects `codex`) ([models](models.md)) |
| Managed engines (automatic updates) | 5 installed versions per OS user | A new release first removes versions nothing uses, then copies kept only for a project's rollback, oldest first. Versions a project has active or pending, or a running process uses, stay; when only those remain the download fails and names them. See [updates](updates.md#isolation-and-recovery) |
| Blocked states | One command: `npx --no-install rove-sentinel repair` | It verifies and fixes each state, or prints what stops it and the next command. It lifts only a pause recorded as a failed cleanup's or an update's, never one a person set or may have set (one typed while repair runs is the exception the [changelog](../CHANGELOG.md) of 1.20.2 names). It stops review processes only with `--stop-orphans`, only those traced to this repository's reviews; rolling back an interrupted activation stops and restarts the watcher, as an activation does. A repair that stops with an error before it can report still ends with a `Next:` line: the [bootstrap line](troubleshooting.md#repair-on-an-engine-before-1201); when the repair that line runs stops too, it says to stop and report. See the [runbook](troubleshooting.md#runbook-for-agents) |
| Review accounts | 8 per provider, declared in a per-user file; one restart per account that fails, plus the one provider restart | A failing account is held as a provider would be, and the review restarts with the provider's next account, under any requirement; the provider is dropped (under `auto` only) when none remains. See [models](models.md#accounts) |

The exact values are in `scripts/review-gate/constants.mjs`; the
[architecture](architecture.md) explains each stage.

## Workarounds that are no longer needed

| Workaround | Needed before | Why it is no longer needed |
| --- | --- | --- |
| Split a change whose review patch passes 4 MiB | 1.14.0 | The bound is 8 MiB, and a large change gets more shards instead of larger ones |
| Split a source file over about 40 KB before a review | 1.13.0 | A follow-up reviewer read each prior blocker's whole file; one over a tool output (~38 KB) failed the round closed. It now reads the code around the reported location |
| Keep changed lines under about 2 KB | 1.12.0 | Context is bounded by bytes, and a long line is cut across parts |
| Keep a follow-up delta small for the adjudicator | 1.13.0 | The patch is a lookup, and an adjudicator is assigned candidates, not a diff |
| Avoid shards of about 70 KB | 1.11.1 | Shards are written in parts that each fit one read |
| Run `recover` and `install` after a restart to bring a watcher back | 1.16.1 | A start replaces a lock when the machine booted after that lock's last heartbeat and its process is gone. Any other dead process's lock is cleared, and an installed watcher started, by `repair` |
| Commit Sentinel's dependency, configuration and hook to use the push gate | 1.19.0 | `install --local` puts the hook in Git's own hooks folder and reads its configuration from a file outside the repository |
| Ignore `output/` for the logs of `gate --detach` | 1.19.0 | The default log is in the repository's state folder, outside the checkout |
| Move an old version out of the engine store by hand when updates stop with "Runtime storage is full" | 1.20.1 | A full store removes copies kept only for a project's rollback, oldest first, and a project whose checkout is gone keeps only its active version |
| List provider processes by hand before resuming after a safety pause, and start the watcher's scheduled task by hand after `recover` | 1.20.1 | `repair` checks for processes left by this repository's reviews and resumes when none remain, except a pause from an engine before 1.20.1, which records no kind: that one it leaves to `resume`, on a person's word; `recover` and `resume` start the watcher as install does |
| Delete a `download.lock` or queue lock left by a process that is gone | 1.20.1 | A download removes a store lock whose owner is provably gone, and `repair` removes a dead submitter's queue lock |
| Run `install` from an elevated shell on Windows | 1.16.1 | The watcher's task names its own user, so a limited token may create and replace it. A task already registered from an elevated shell stays an administrator's |
| Check a provider's remaining allowance by hand, and pass `gate --provider` to steer a review away from a provider or account that is about to run out | 1.24.0 | Each review reads, from its own CLI, what each provider and review account it may use has left, and passes over one below `allowanceFloorPercent` while another is usable; `status --allowance` and `doctor` show the readings |
| Edit `.rove-sentinel.json` and reinstall policy just to review one PR with a different provider or model | 1.23.0 | `gate --provider`, `--model`, and `--effort` apply temporarily to the current `(base, branch)` in local state across follow-up rounds, `git push`, and PR watcher syncs without changing repository files or defaults; `gate --provider auto` clears the override |

## Limits that remain

These are real in 1.24.0; work within them rather than around them.

- The 8 MiB patch bound has no setting. Measure a long branch before it
  approaches the bound. In PowerShell:

  ```powershell
  git diff --unified=40 --output=review.patch "$(git merge-base origin/main HEAD)...HEAD"
  (Get-Item review.patch).Length
  ```

  In Git Bash:
  `git diff --unified=40 "$(git merge-base origin/main HEAD)...HEAD" | wc -c`.
- AI review can miss defects and report false ones; a PASS is not a
  guarantee. Reference discovery is a line lexer, not a parser.
- A logoff, a crash or a kill within one boot leaves a lock that
  `npx --no-install rove-sentinel repair` clears, which first verifies that the lock's process is gone
  ([troubleshooting](troubleshooting.md#runbook-for-agents)).
- A scheduled watcher carries the installing shell's `PATH`, up to 8,000
  characters, without the checkout or any `node_modules`. Run `install` again
  after moving a tool.
- Windows is the qualified platform; macOS on Apple silicon is qualified as a
  second computer ([support](support.md)).
