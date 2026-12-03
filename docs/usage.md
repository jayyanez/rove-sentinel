# Use Rove Sentinel

[Installation](installation.md) · [Configuration](configuration.md)

## Your first review

After installation, create a branch, make a small change, run your project's
tests, and commit it. Sentinel reviews committed history; unstaged and staged
changes that are not committed are not the review target.

```powershell
git fetch origin
git switch -c feature/example
# Make your change and run your project's tests.
git add path/to/changed-file
git commit -m "Describe the change"
npx --no-install rove-sentinel gate --base origin/main --head HEAD --author human
```

Use `--author codex`, `--author claude`, or `--author antigravity` when that
agent implemented the change. Without an explicit author, Sentinel infers it
from supported branch prefixes (`codex/`, `claude/`, `antigravity/`, `agy/`,
`gemini/`, `grok/`) and otherwise treats it as human-authored. In the default
`auto` mode, Sentinel uses the available subscription-authenticated
provider(s). Risk, authorship, and installed provider requirements determine
each stage's routing; see [models and subscriptions](models.md). One provider
is sufficient.

The result identifies the exact base and head, the policy, and a retained report.
A successful process exits with code 0; a failed or unsuccessful review exits
nonzero. Fix verified findings, commit the repairs, and run the same command
again. Compatible ancestor reviews support focused follow-up review.

## Temporary provider and model overrides for a PR

From 1.23.0, you (or a coding agent running Sentinel on your behalf) can
temporarily choose which provider(s), model(s), and reasoning effort review a
single branch/PR without editing `.rove-sentinel.json` or changing the
project's defaults:

```powershell
# Review every round of this branch/base with Codex only (regardless of author):
npx --no-install rove-sentinel gate --base origin/main --head HEAD --provider codex

# Pin a specific model and effort for this branch/base:
npx --no-install rove-sentinel gate --base origin/main --head HEAD --provider codex --model gpt-6.2-sol --effort xhigh

# Cross-model review with a specific provider subset (e.g. Claude + Codex, excluding Antigravity):
npx --no-install rove-sentinel gate --base origin/main --head HEAD --provider claude,codex --model claude:claude-sonnet-5-5,codex:gpt-6.2-sol

# Preview the override without saving or running models:
npx --no-install rove-sentinel gate --base origin/main --head HEAD --provider codex --dry-run

# Clear the temporary branch override and return to installed policy defaults:
npx --no-install rove-sentinel gate --base origin/main --head HEAD --provider auto
```

How temporary overrides work:

- **PR/branch scope only, never in repository files.** Sentinel stores the
  override strictly in its local state folder keyed by `(merge-base, branch)`
  (expiring after 30 days). Follow-up commits, `git push` reviews, and PR
  watcher syncs on that exact `(merge-base, branch)` automatically inherit the
  override for the rest of the PR. Because the key is the branch name plus its
  merge-base with the target branch, starting a new branch or branching from a
  newer base automatically returns to installed defaults, while moving the
  target branch alone leaves an open PR's merge-base (and override) unchanged;
  rebasing or merging the newer target branch into the open PR changes the
  merge-base and resets the override (rerun with `--provider ...` if you want
  to keep it after rebasing or merging base), and `gate --provider auto` clears
  it at any time.
- **Replacement semantics.** Passing any of `--provider`, `--model`, or
  `--effort` replaces the branch's prior temporary override (it does not
  accumulate old flags). Running `gate` without those flags inherits the active
  branch override. On a detached HEAD without `--branch`, the override applies
  one-shot only and is not persisted (passing `--branch NAME` persists under
  that branch name). `--dry-run` never modifies or deletes stored state.
- **Installed policy guardrails still apply.** Under `providers: "auto"`, any
  non-empty subset of `claude`, `antigravity`, and `codex` is permitted. Under
  `providers: "both"`, `--provider` must still select at least two providers.
  Under an explicit single-provider policy (for example `providers: "codex"`),
  `--provider` cannot switch to another provider, though `--model` and
  `--effort` for that provider remain allowed. Installed `maxEffort` ceilings
  are preserved unless `--effort` explicitly requests a higher valid effort.
  Explicit override provider sets never fall back to unrequested providers on
  usage limits, and API billing remains blocked.
- **Visible and cache-safe.** Reports, attestations, `status`
  (`branchOverrides`), terminal summaries, and PR comments record the active
  override. Changing or clearing the override invalidates stale cached PASS
  attestations (in `gate`, `pre-push`, and the PR watcher), FAIL settlements,
  PR outcomes, and follow-up ancestor bases from a different override so the
  entire branch diff is reviewed cleanly under the requested settings.
- **Works with `--detach`.** `gate --detach` forwards `--provider`, `--model`,
  and `--effort` to the detached review process unchanged.

## Review before pushing

```powershell
npx --no-install rove-sentinel gate --base origin/main --head HEAD --detach
git push -u origin HEAD
```

The detached command returns immediately with a PID and a log path in the
repository's state folder. **That return is not a PASS.** Read the log and its final
`[review-gate] exit 0` marker before pushing. The pre-push hook checks the exact
ref, base, policy digest, and versions; a changed commit needs a compatible
attestation. Missing evidence queues a review and waits within a bounded timeout.
Commit the repair, not just the working file.

Ordinary prose-only diffs receive a documented skip attestation without model
calls. Prose means Markdown, reStructuredText and AsciiDoc files; plain `.txt`
files (such as `requirements.txt` or `CMakeLists.txt`) and MDX are reviewed.
Changes to review policy or agent instructions still require review, and CI
workflow and database migration changes are reviewed as high risk.

## Understand and resolve findings

P0 and P1 findings always block. Verified P2 findings normally block. Bounded
follow-up rules can make eligible P2 findings advisory. P3 findings are advisory,
but verified advisories still need a fix or an explicit recorded deferral before
pushing. Never interpret "advisory" as permission to forget a finding.

When the report offers a deferral, copy its generated command. It includes the
report ID, finding identity, and target commit. Supply a concrete reason; P0/P1
cannot be deferred. A typical command has this shape:

```powershell
npx --no-install rove-sentinel defer --report REPORT_ID --finding FINDING_ID --reason "Explain the accepted limitation and follow-up"
```

Use the actual IDs and any base/head arguments printed by your report. A changed
head or incompatible report must be reviewed again; a deferral cannot manufacture
a review of a different commit.

After deferring a blocking finding, rerun the gate on the same head. An
unchanged head settles from its latest round, without another model review:
that round's verdicts stand, your deferrals apply, the deterministic lanes run
again, and the head passes once nothing undeferred blocks. Rerunning an
unchanged head without a deferral gives the same model verdicts; only the
lanes' hits can change. The head is reviewed again when its round waits for
native evidence, a deferral the round applied is no longer recorded, a recorded
deferral follows a renamed file, a lane with hits in the round cannot run to
completion, the round's report or its follow-up base's report has been pruned,
or the rerun states another `--intent` than the round read, or the rerun
changes the temporary `--provider`/`--model`/`--effort` override (a head that
passed is reused whatever intent a later run states, provided its override
matches). `gate --dry-run` says whether a
rerun can settle; the lanes and the records are checked again when it runs. Use `gate --force` only when you want a fresh review of the same
commit.

## GitHub pull requests

The installed watcher polls ready, non-draft PRs on github.com. By default it
reviews only same-repository PRs authored by the repository owner. Configure an
explicit `trustedAuthors` list for a team or organization. Fork PRs and PRs with
missing provenance are excluded. Review external contributions deliberately in
a suitable isolated environment; see [security boundaries](security.md).

For eligible PRs it publishes an exact-head status comment using your `gh`
account. It does not merge PRs or create a GitHub required status check. The
machine, watcher, network, and the selected authenticated CLI(s) must remain available.

## Useful commands

| Command | Purpose |
| --- | --- |
| `doctor` | Check installed tools and authentication |
| `status` | Inspect policy versions, watcher health, state paths and timing |
| `update-check` | Check for a newer stable release without installing it |
| `updates` | Inspect automatic engine activation; `--enable` or `--disable` controls it |
| `update` | Retry the automatic updater now; normally no manual command is needed |
| `gate --dry-run --base origin/main --head HEAD` | Inspect routing without model review |
| `gate --provider codex --base origin/main --head HEAD` | Temporarily override review provider (plus optional `--model` / `--effort`) for this branch/base; `--provider auto` clears it |
| `gate --json --base origin/main --head HEAD` | Emit a structured result |
| `watch --once --no-github` | Process the local queue without PR discovery |
| `pause --reason "Maintenance"` | Pause new review work |
| `repair [--dry-run] [--stop-orphans]` | Verify and fix whatever keeps reviews or updates blocked, or name what stops it and the next command; see the [runbook](troubleshooting.md#runbook-for-agents) |
| `resume` | Resume ordinary paused work, and start the watcher when none runs |
| `recover --reason "Investigated the stale watcher state"` | Recover stale locks and claims, then start the watcher; refuses a healthy watcher and does not clear a pause |
| `ledger --pr 123` | Draft an optional comparison ledger from external review comments |
| `limits` | What the active engine accepts and where it stops, and which earlier workarounds no longer apply |
| `tools [--install [--yes]]` | Linter tools this machine lacks, and installing them with winget or Homebrew after you confirm |
| `help` | List commands and flags |

The `ledger` command does not invoke CodeRabbit or Greptile. The `design-evidence`
command validates the optional GUI evidence format; it does not capture
screenshots or assess visual quality.
