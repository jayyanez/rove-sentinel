# Models, reasoning effort, and subscriptions

From Sentinel 1.11, one authenticated native provider CLI is sufficient. The
default `auto` mode selects all subscription-authenticated providers available
at the start of a new review. A selected provider that fails during that review
is never silently dropped; under `auto`, one that fails after its retry, or
reports its subscription's usage limit, is dropped explicitly, once, as
[below](#provider-failures-usage-limits-and-fallback). From 1.24.0 a review
first asks each provider's own CLI how much of its allowance is left, and
passes over a provider or account that is about to run out while another is
usable ([allowance preflight](#allowance-preflight)).
API keys do not satisfy subscription authentication.

## Defaults and customization

By default all roles use the same project-selected model and initial effort
per provider; a project can set them per role (see below).
The defaults are Claude Opus 5.5 (`claude-opus-5-5`), Gemini 4 Neon
(`gemini-4-neon`, via the Antigravity CLI `agy`), and GPT-6.2 Sol
(`gpt-6.2-sol`; GPT-6.1 Sol before 1.20.0), all at `high`, with a ceiling of
`xhigh`.

Add these optional fields to your project's `.rove-sentinel.json`:

```json
{
  "schemaVersion": 1,
  "providers": "auto",
  "models": {
    "claude": { "model": "claude-opus-5-5", "effort": "high", "maxEffort": "xhigh" },
    "antigravity": { "model": "gemini-4-neon", "effort": "high", "maxEffort": "xhigh" },
    "codex": { "model": "gpt-6.2-sol", "effort": "high", "maxEffort": "xhigh" }
  }
}
```

You can omit `models` to follow the defaults in each new engine release. When
you specify a provider's settings, installation resolves omitted fields and
freezes that profile; engine updates preserve the custom configuration.

| Setting | Choices and behavior |
| --- | --- |
| `providers` | `auto` (default), `both` (at least two authenticated providers), `claude`, `antigravity`, or `codex` |
| `model` | A native CLI model identifier or supported alias available to your account |
| `effort` | Initial reasoning effort; `high` by default |
| `maxEffort` | Highest allowed second-pass effort; `xhigh` by default (`high` for Claude 4.6), or the initial effort if that is higher |

Claude accepts `low`, `medium`, `high`, `xhigh`, and `max`, depending on the
model. Antigravity accepts `low`, `medium`, `high`, `xhigh`, and `max` (Gemini 4
Neon accepts `low` through `xhigh`, never `none`, `minimal`, or `max`). Codex
can also accept `none` and `minimal` on models supporting them.
Sentinel rejects malformed identifiers, unknown settings, effort ceilings below
the initial effort, and known incompatible choices. Other model capabilities
and account access must be checked by the native CLI. A syntactically accepted
identifier is not a promise that the provider grants your account access.

### Availability-aware default routing

Under `providers: "auto"`, Sentinel probes which native CLIs are installed and
authenticated (`claude`, `agy`, and `codex`) and chooses the default reviewer
pair from what is usable on the machine:

- **Claude-authored changes (`claude/` or `--author claude`)**: lead with
  **Antigravity (`gemini-4-neon`, `high`)** when `agy` is installed and
  authenticated; fall back to **Codex (`gpt-6.2-sol`, `high`)** when `agy` is
  not installed or signed in (or when `models.codex` is explicitly configured
  without `models.antigravity`); fall back to single-provider Claude if neither
  is available.
- **Antigravity-authored changes (`antigravity/`, `agy/`, `gemini/`, or `--author antigravity`)**:
  lead with **Claude**, falling back to **Codex** when Claude is unavailable,
  or single-provider Antigravity if neither is available.
- **Codex-authored changes (`codex/` or `--author codex`)**: lead with
  **Claude**, falling back to **Antigravity** when Claude is unavailable, or
  single-provider Codex if neither is available.
- **Human-authored changes**: pair **Claude** and **Antigravity** by default
  (switching the second provider to **Codex** when `agy` is unavailable or
  `models.codex` is explicitly configured without `models.antigravity`), or
  pair **Codex** and **Antigravity** when Claude is unavailable.

To keep Codex (`gpt-6.2-sol`) as the peer reviewer for Claude-authored changes
even when `agy` is installed and signed in, configure `models.codex` explicitly
in `.rove-sentinel.json` (or set `"providers": "codex"`):

```json
{
  "schemaVersion": 1,
  "models": {
    "codex": { "model": "gpt-6.2-sol", "effort": "high", "maxEffort": "xhigh" }
  }
}
```

For example, to use only Codex with an available GPT-6 Sol model:

```json
{
  "schemaVersion": 1,
  "providers": "codex",
  "models": {
    "codex": { "model": "gpt-6-sol", "effort": "medium", "maxEffort": "high" }
  }
}
```

### Per-role settings

From 1.13, a provider's `roles` can give one review role its own `model`,
`effort` or `maxEffort`. The roles are `scout`, `hypothesis`, `shard`,
`reviewer` (the whole-diff lens reviewer used when no shard exists) and
`coordinator` (adjudication). A role you leave out uses the provider's
settings, and an omitted field of a named role comes from the provider. For
example, to scout and test hypotheses at medium effort while shards and
adjudication stay at high:

```json
{
  "schemaVersion": 1,
  "models": {
    "claude": { "effort": "high", "roles": { "scout": { "effort": "medium" }, "hypothesis": { "effort": "medium" } } },
    "codex": { "effort": "high", "roles": { "scout": { "effort": "medium" }, "hypothesis": { "effort": "medium" } } }
  }
}
```

Role settings are part of the installed policy and its digest, appear under
`roles` in `status`, reports and attestations, and are checked by
`doctor --test-models`, which probes every distinct model and effort a role
can request. The defaults have no role settings: every role uses the
provider's settings, as before. A lower effort is faster and finds less; the
engine does not pick it for you.

To prevent escalation, set `maxEffort` equal to `effort`. Exact versioned model
identifiers make selection reproducible. Aliases such as `opus` may change at
the provider; use them only if you intend to follow that alias. Models offered
by the OpenAI API are not necessarily available with ChatGPT CLI sign-in.

### Temporary overrides for a single PR

When you want a different provider, model, or effort for **one PR only** without
changing `.rove-sentinel.json` or reinstalling policy, pass `--provider`,
`--model`, and/or `--effort` to `rove-sentinel gate` (for example
`gate --provider codex --model gpt-6.2-sol --effort xhigh`, or
`gate --provider claude,codex`). Sentinel stores that override in local state
keyed by `(merge-base, branch)` (records expire after 30 days) so follow-up
rounds, `git push`, and PR watcher syncs on that exact `(merge-base, branch)`
inherit it automatically. Changing the branch name or merge base (for example a
new branch, or rebasing/merging onto a newer base) switches to a different
lookup key rather than deleting the earlier record, so returning to the same
`(merge-base, branch)` before retention removes it applies the record again
unless `gate --provider auto` clears it. Installed provider guardrails and CLI
compatibility checks still apply; installed `maxEffort` ceilings are preserved
by default, except that an explicit `--effort` above the installed ceiling (for
example `--effort xhigh` when installed `maxEffort` is `high`) raises the
temporary ceiling to that requested valid effort while leaving the installed
policy unchanged. See
[temporary provider and model overrides](usage.md#temporary-provider-and-model-overrides-for-a-pr).

## Check and apply a change

1. Edit and review the configuration on a branch. Its proposed settings cannot
   approve their own change: the branch is reviewed with the installed policy.
2. Run `rove-sentinel doctor --project-config` to check the desired provider
   requirements and report resolved model settings without making a model call.
3. Optionally run `rove-sentinel doctor --project-config --test-models`. This
   makes small real calls at the initial and ceiling efforts for each selected
   provider and consumes your own subscription allowance. It does not enable
   API billing. A failure names the unavailable model or CLI error.
4. After accepting the change, run `rove-sentinel install` from your trusted
   stable checkout. Existing active reviews must finish before replacement.
5. `rove-sentinel status` displays installed requirements and profiles. Plain
   `doctor` and `doctor --test-models` use installed policy.

The exact installed configuration is included in the policy digest. Different
models, efforts or required providers cannot reuse a PASS issued under the old
configuration. Reports and attestations record selected providers and actual
requested model/effort passes. In `auto`, a completed single-provider review
remains valid for its exact commit and policy if another provider subsequently
becomes available; use `gate --force` for a fresh selection. Choose `both` if
the presence of at least two authenticated providers is a requirement.

## Escalation and review independence

A provider returns `effort_request: null` when it can complete its assignment.
If it needs materially harder reasoning, it can return a concrete reason of at
most 500 characters. Sentinel discards the provisional output and starts the
same assignment in a fresh process at `maxEffort` once. Tool, candidate and
concurrency limits are unchanged. Each pass retains the role's bounded timeout;
one stage attempt can therefore spend up to twice that timeout. The existing
single technical retry remains bounded; for a shard of several parts whose
reviewer reported its review incomplete, that retry is one fresh reviewer per
part. A failed or still-incomplete final pass cannot approve the review.

Every provider must explicitly return `review_complete`. It is `false` when a
required read was blocked, failed or came back truncated — the assigned diff
(every part), a required read the review context lists, or in a follow-up round
the code that settles a prior blocker assigned to the reviewer, which is read
around its location (by line range in a large file, never whole) — or when no
tool host was available. Any other truncated read is not incompleteness. A spent verification budget or a failing verification command is not
incompleteness. An empty finding list cannot substitute for completing the
assigned review. The error of an incomplete review keeps the reviewer's own
account. A follow-up reviewer omits an assigned prior blocker only when it
verified the fix; one it could not settle is reported again, because the gate
reads an omitted blocker as fixed.

Single-provider mode preserves the risk-based role counts, shard coverage,
scouting, separate verification and fresh adjudication contexts, cleanup fences
and convergence rules. Its report says `single-provider` because separate
contexts do not provide cross-model diversity. Having two or more providers
available keeps Sentinel's author/risk routing; some low-risk or author-specific
plans still use only one provider.

## Provider failures, usage limits and fallback

Under `auto`, a review falls back to the remaining provider(s) when one
provider's work fails the round, whatever the cause: a shard or lens reviewer,
or the adjudicator, that still fails after its one retry, through an error, a
timeout, malformed output or a review it still reports incomplete. The same
holds for Claude, Antigravity, and Codex. A provider that reports its
subscription's usage limit is not retried, since it would refuse again: the
review falls back at once. Sentinel recognizes a usage limit from the CLI's own
error output, only when a provider run failed and left no answer, and reads the
reset time it reports; a review that completed is never read for it, whatever
its text quotes.

The round that failed ends with its own report, and its evidence, kept shard
reviews included, is discarded. The review then restarts once, from scratch,
with the providers that remain. If none remains, or the restart fails as
well, the review fails closed. The provider it fell back from is held out of
later `auto` reviews: until the reset its CLI reported for a usage limit (an
hour when none could be read, at most eight days), and for an hour after a
failure. A hold expires by itself, and a provider that completes work in a
review has its hold removed. A failure hold never leaves a review without a
provider: when every provider is held, those held for a failure are tried.

| Requirement | A provider is held | A provider's work fails the round |
| --- | --- | --- |
| `auto` | Left out of the review; if every provider is held for its usage limit, the review fails and names each retry time | The review restarts once without it, and holds it. A second failure fails closed |
| `both`, `claude`, `antigravity`, `codex` | A usage limit refuses the review when it leaves the requirement unsatisfied, naming the provider and its retry time; a failure hold is not read | The round fails closed. Nothing falls back, and only a usage limit is held |

A review never falls back over a safety stop: a provider process tree whose
cleanup could not be verified (the watcher pauses on it), the launch fence of
a stopping watcher, a failed deterministic lane, or an error that is not a
provider's, such as Git's, the gate's own, or a local error before the
provider was launched (an artifact that could not be written), even when a
usage limit happened in the same round. A scout or a hypothesis reviewer
that fails is tolerated as before, and only its usage limit fails the round.

The fallback is never silent. Progress says, for example, `codex failed twice
(…); restarting this review with claude only.` or `codex usage limit reached
(retry after …); restarting this review with claude only.` The report, the
attestation, the GitHub comment and the text result carry `providerFallback`
(`dropped`, `reason` (`"usage-limit"`, `"provider-failure"`, or from 1.24.0
`"low-allowance"` for a provider the [allowance preflight](#allowance-preflight)
left out), `resetAt`, `retryAfter`, `message` and `restarted`) besides the
`single-provider` label.
A review that left a provider out from the start because of its hold says the
same with `restarted: false`. `status` and `doctor` list the live holds, of
both kinds, under `providerHolds`.

A fallback PASS is an ordinary `auto` single-provider PASS for its exact
commit and policy; the policy digest does not change. If a project needs at
least two authenticated providers on every review, it sets `both`, which never
falls back during an active round.

`gate --force` ignores the holds and tries every held provider again, for
example after an allowance was raised. It does not skip the
[allowance preflight](#allowance-preflight), which reads what each provider
has left now and may still leave a low one out. Which provider messages are recognized as a
usage limit, and which of them were not yet seen from a live CLI, is in the
[plan](plans/provider-usage-limit-fallback.md).

## Allowance preflight

The fallback above acts after a provider has failed, and the round it failed
in is lost. From 1.24.0 a review asks first. When it detects its providers, it
also asks the own CLI of each provider it may use how much of the
subscription's usage windows is left: the providers the requirement allows,
under the inherited login, or under each review account that is signed in,
not held for its usage limit and not already fallen back from in this review.

| Provider | Sentinel runs | It reads |
| --- | --- | --- |
| Antigravity | `agy usage --json`, the command that is already its sign-in probe | The weekly and 5-hour buckets of the model group that lists the review's model |
| Claude Code | One usage request to a `claude -p` session, with no prompt | The 5-hour and weekly windows that apply to every model |
| Codex | One rate-limit request to `codex app-server` | The two windows of its general limit (the one named `codex`, or not named) |

No model is called and no allowance is spent; no token is read and Sentinel
calls no provider endpoint itself. From 1.24.0 every process a provider
detection starts for one provider (its version, its sign-in probe and this
request, in a review, in `doctor` and in `status`) is one program, resolved
once on `PATH` alone: an absolute path, never a file in the checkout, and
none when `PATH` has none, in which case a review and `doctor` report the
provider as not installed and `status --allowance` shows no reading for it.
The search is the system's own, less the working directory: the
variable `PATH` as the system reads it (whatever its letter case on Windows,
that exact name elsewhere), its absolute folders in order, a file the user
may execute. On Windows that is a `.com` or `.exe` file, whatever `PATHEXT`
lists (a `.cmd` or `.ps1` wrapper is not a program, as the
[installation guide](installation.md) says), and an entry written between
quotes is read without them. A relative entry of `PATH` is not searched, a
folder inside the checkout is skipped, and so is a link whose target is
inside it; what is started is the path of the file itself, with every link
followed, the one that was checked. A Windows app execution alias is not taken:
its target cannot be read. `doctor`, which probes the providers and every
account, searches once for each provider either of them probes. The request runs in the
directory and environment of the sign-in probe before it, so both read the
same login. A reading is the window with the least left. Each window is
compared with the floor in the unit its CLI gave, with no conversion in
between: a fraction left against the floor as a fraction, a share used
against what the floor leaves. So an amount equal to the floor is never low,
and one under it, however close, always is; the percentage a reading shows
is for people, and text rounds it down to a tenth. A window whose reported reset has passed,
when it is read or when the review chooses, has refilled and is not counted;
a window that names no reset, or the epoch itself, counts as it is, and one
whose reset is not written in a form Sentinel reads is not counted, nor is
one whose amount is outside its range; the windows beside such a window
still count. The forms read are seconds since the epoch, and an ISO 8601
calendar date and time of day with a zone, in the extended format
(`2026-01-02T03:04:05Z`) or the basic one, with hours and minutes, optional
seconds and a fraction of the seconds, of a real date and time of day.
Any other spelling, a week or an ordinal date among them, is not read: its
window is not counted, which leaves the preflight with less to go on and
never with a wrong amount, and the fallback covers a provider that then runs
out. A reading under the floor is cited, in every
message and record, by the window that is under it, with a percentage that
is under the floor too. The Claude Code and Codex
requests are experimental at their providers: an answer Sentinel cannot read,
an error or a time limit is simply no reading, and a provider without a
reading is chosen exactly as before. One failure is
not a missing reading: a probe whose process tree could not be verifiably
cleaned up stops the review, as any provider process in that state does.

What is not read: a week scoped to one Claude model, any Codex limit other
than its general one, and any Antigravity bucket other than the weekly and
5-hour ones. For Antigravity the models of every role of the provider are
looked up, a role the round does not run included, and the reading is the
least left among the groups that list one of them: it may be lower than the
round needs, and it says nothing of a model no group lists. A model group of Antigravity applies only when
its description lists the model by the same words as the configured
identifier (`gemini-4-neon` is "Gemini 4 Neon"); any other spelling gives no
reading. Running out of a window that is not read is the fallback's to handle.

A reading below the floor, `allowanceFloorPercent` in `.rove-sentinel.json`
(10 by default, a whole number from 0 to 90), is low:

- **A low provider is left out under `auto`** when the providers that are not
  low still give the review one other than the author's own family, and
  under `both` when two providers that are not low remain as well. A Claude-authored change
  whose Antigravity allowance is low is reviewed with Codex from the start.
  If Codex is not available either, Antigravity still reviews: Sentinel does
  not leave Claude to review its own change alone to save an allowance, and
  the fallback takes over if Antigravity then runs out.
- **Only a change routed by its author's family is affected**: one written
  with Claude, Antigravity or Codex, or by a person. For any other author
  label the charter names the reviewer, and no provider is left out.
- **An explicit provider or subset never changes provider**, and a review is
  never refused or failed for an allowance. When every provider is low the
  review goes on with them: a low provider is never what lets another one be
  left out.
- **A restart chooses again.** When a provider fails a round and the review
  restarts without it, the restart detects its providers and reads their
  allowances afresh, and applies the same rule. A provider the failed round
  left out for its allowance is not gone: the review restarts while one of
  those could review, and such a provider reviews after all when the review
  would otherwise have no provider of another family than the author's, or
  none. When the failed round read any allowance, its progress line says
  `restarting this review without codex: its providers are detected and
  chosen again, by the allowance each has left`, and names no provider set.
- **Nothing is held.** The next review asks again, so an allowance that was
  raised or has reset is used at once.
- **It does not predict a review's cost.** A provider above the floor can
  still run out during a round; the fallback then applies as before (the
  provider's next account, or under `auto` a restart without it).

Progress names what was passed over, for example `antigravity left out of
this review: 4% of its weekly allowance left (resets …), below the 10% floor;
reviewing with claude and codex.` The report, the attestation and the text
result carry `allowance`: the floor, and for each provider the review
considered what was left, in which window, when it resets, the account's
label, `leftOut`, and under `passedOver` each account passed over for its
allowance alone (low, not held, and not the author's own) with what it had
left. Amounts are recorded as percentages converted from what the CLI gave,
without rounding; a window under the floor is recorded with a percentage
under it. A provider left out at the start is also a
`providerFallback` with `reason: "low-allowance"` and `restarted: false`.
Nothing is held, so it has the reset its CLI reported in `resetAt` (null when
it named none), `retryAfter` is null, and the text says `resets …`, never
`retry after`. The top-level `reason` and times of a `providerFallback` are
those of the first provider it lists: when several were left out at the
start, `byProvider` gives each one's own `reason`, `resetAt` and
`retryAfter`, and a review that restarted without a provider names those it
left out at its own start under `alsoLeftOut`, in the same form. The GitHub comment says a
provider was left out for its allowance, never how much was left.

`doctor` shows the floor (`allowanceFloorPercent`), the reading of each
selected provider that has no review accounts in `providers.availability`,
and every signed-in account's in `accounts`. `status --allowance` shows the floor and, under `allowance`, the
reading of each provider that has no review accounts (none when the
accounts file cannot be read, since a review does not start then), and each
signed-in account's in `accounts`; plain `status` starts no process for a reading,
only what it started before: the sign-in probe of each configured review
account. Both read for the installed policy's models, so under a temporary
`--model` override of Antigravity a review may read another model group. A
login a review would not accept, such as an API key, has no reading. Set
`"allowanceFloorPercent": 0` to turn the choice off; the readings are still
shown. The research and the bounds are in the
[plan](plans/allowance-preflight.md).

## Accounts

You may have several accounts (subscriptions) of Claude Code or Codex. Claude Code
chooses its account by the folder in `CLAUDE_CONFIG_DIR` (default
`~/.claude`), and Codex by the folder in `CODEX_HOME` (default `~/.codex`).
Antigravity uses your OS keyring under your signed-in Google account and does
not participate in multi-account folder rotation.
Declare the accounts Sentinel may review with in a per-user accounts file,
each with a label of your own:

```json
{
  "schemaVersion": 1,
  "accounts": {
    "claude": [
      { "label": "personal", "configDir": "<absolute path of a CLAUDE_CONFIG_DIR>" },
      { "label": "team", "configDir": "<absolute path of another one>" }
    ],
    "codex": [
      { "label": "main", "home": "<absolute path of a CODEX_HOME>" }
    ]
  }
}
```

The file is machine-local and never part of a repository or its policy
digest. Sentinel reads it from `--accounts <file>` (`gate`, `status`,
`doctor`, `install`), else the file `ROVE_SENTINEL_ACCOUNTS` names, else
`accounts.json` beside its per-repository state:
`%LOCALAPPDATA%\Rove\shared-review-gate\` on Windows,
`~/Library/Application Support/Rove/shared-review-gate/` on macOS. The
watcher reads, for each review, the file its installation named:
`install --accounts` (or `ROVE_SENTINEL_ACCOUNTS` at install) records it, and
every start of that watcher (its scheduled task or LaunchAgent, a start by the
push hook, an install's rollback) uses it, whatever the starting shell names;
without one it reads the default. Install again to change it. Unknown keys,
an unknown provider, more than 8 accounts of a provider, a label other than
1 to 32 letters, digits, `.`, `_` or `-`, a label used twice for one provider,
a relative folder and one folder under two labels are refused.

With no file, or no account declared for a provider, that provider reviews
under the login Sentinel inherits, exactly as before. With accounts:

- **Which account reviews.** Routing still prefers the provider the author
  did not write with. Within a provider, Sentinel never uses the author's own
  account while another is signed in, not held and, from 1.24.0, not below
  the allowance floor. The author's account is
  the `CLAUDE_CONFIG_DIR` or `CODEX_HOME` of the shell that ran `gate` or the
  push (its CLI's default folder when unset); the hook passes it to the watcher.
  Among the eligible accounts, from 1.24.0, the one whose CLI says it has the
  most left goes first, compared in whole percents, then the one used least
  recently ([allowance preflight](#allowance-preflight)); an account whose
  CLI gives no reading goes after those that give one, and with no reading at
  all the order is the rotation alone, as before.
- **An account that is about to run out.** An account below the allowance
  floor is passed over while another is usable: it ranks after every account
  that is neither low nor held, the author's own included, and before one
  held for a failure, and is used only when nothing but held accounts is
  left. The author's own account, when it is not low itself, is
  therefore used before another account that is below the floor, and the
  review says so; when every account is low, one that is not the author's
  still goes first. A provider is low
  when the account it would review with is: the first ranked, which is low
  only when no account that is neither low nor held is left. Such a provider
  is left out as the preflight describes. With `"allowanceFloorPercent": 0` no account is
  low and the order is the rotation alone.
- **The author's own account, last.** When no other account of that
  provider is usable, or the others are below the allowance floor and the
  author's own is not, the review uses the author's own, and the progress,
  the report, the attestation and the text result say so, and which of the
  two it was.
- **A switch of accounts is kept.** Once a review has switched accounts for a
  provider, it goes on with that provider's next account whatever that
  account has left: the provider is not left out for its allowance in the
  restart the switch announced. If that account is low the provider is still
  low, so it is not what lets another low provider be left out, nor one of
  the two that `both` needs.
- **Holds and restarts per account.** An account that reports its usage limit,
  or whose work fails the round after its retry, is held as a provider would
  be, and the review restarts from scratch with the provider's next account,
  under any requirement: `both`, `claude` and `codex` never change provider,
  but they may change account. Only when none of its accounts remains is the
  provider dropped, under `auto` only, as above. A review restarts at most
  once per account that fails, plus once for the provider.
- **Each reviewer process** gets only its account's variable set; no other
  authentication variable changes, and no credential is read. A credential
  variable that would override the account folder (`CLAUDE_CODE_OAUTH_TOKEN`
  or `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` for Claude, `CODEX_ACCESS_TOKEN` or
  `CODEX_API_KEY` for Codex) refuses a review that would use that provider's
  accounts, naming the variable: unset it where Sentinel runs. Without
  accounts these variables change nothing.
- **Restarts review the same commits.** A restart, for an account or a
  provider, reviews the base, head and branch the first round resolved, even
  if `HEAD` has moved since.
- **Evidence by label, kept local.** Reports, attestations and text results
  carry `accounts` (the label per provider, and `authorOwn` for the author's
  provider: `true`, `false`, or `null` when the review's requester is not
  known, as for a pull request found on GitHub) and `accountFallbacks`; each
  provider execution names its `account`. Folders never appear. The GitHub
  comment names no account at all (1.21.1): it is as public as its
  repository, and the accounts a person reviews with are their own setup. An
  ERROR comment does not publish the error either, since an error can name an
  account; the reason stays on the reviewing machine, in the watcher's
  outcome record for the head (and the report of a round that failed closed).
- `status` lists each account by label, signed in or not, with its hold and
  last review, and with `--allowance` what its CLI says is left; `doctor` and `install` probe every configured account, those
  of a provider the requirement leaves out included, list them under
  `accounts`, and `doctor` prints the holds. `gate --force`
  ignores account holds as it does provider holds. `doctor --test-models`
  still calls the models under the inherited login only.

## Client compatibility

GPT-6.2 Sol, the default from 1.20.0, was qualified on Windows with Codex CLI
0.170.0, the first version verified. The older 0.159.0 client rejected that
identifier with ChatGPT authentication (`model_not_found`). Sentinel requires
0.170.0 or later when this model is selected; it does not replace an old client
or silently choose another model. Under `auto` or `both`, an incompatible
optional CLI is filtered out (recording its version error in `availability`)
when the remaining compatible providers still satisfy the requirement; otherwise
Sentinel refuses before model work and names the version. A project with no installed `models.codex`
settings follows the default; one that set any Codex setting keeps the model
frozen at its installation until it reinstalls. A project on the default, on a
computer with an older Codex, either updates Codex or pins
`"model": "gpt-6.1-sol"`, which still needs 0.159.0 or later (0.154.0 rejected
it). Both models take `low` through `max` effort, never `none` or `minimal`.
Claude Opus 5.5 needs Claude Code 2.1.280 or later; Sonnet 5.5 needs 2.1.284.
This does not guarantee account access. Default Opus 5.5 was qualified with
Claude Code 2.1.284 at both effort levels.
Antigravity (`gemini-4-neon` at `high` with ceiling `xhigh`) needs Antigravity
CLI (`agy`) 1.5.22 or later (which added `agy usage --json`), signed in with
your Google account via `agy`. Inherited `GEMINI_API_KEY`, `GOOGLE_API_KEY`,
`GOOGLE_GEMINI_BASE_URL`, and `AGY_ADC_AUTH` variables are scrubbed on normal
runs, and `agy usage --json` rejects API-key-only sessions. Default Gemini 4
Neon was qualified on Windows with Antigravity CLI 1.5.22 at both `high` and
`xhigh` effort levels; details are in [validation](validation.md).

Read the providers' current documentation for their model lists and controls:
[OpenAI model selection](https://learn.chatgpt.com/docs/models),
[GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol),
[Claude Code model configuration](https://code.claude.com/docs/en/model-config),
and [Antigravity CLI models](https://antigravity.google/docs/models).
Use the native CLIs' model pickers to inspect models offered to your account.

`gate --dry-run` plans the configured routing without probing authentication or
starting provider processes. Its provider selection is unverified; use `doctor`
to check the actual installed tools and subscriptions.
