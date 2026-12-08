# Allowance preflight: choosing a provider and an account by what is left

Status: implemented in 1.24.0 and verified with the deterministic suite and
live reads on Windows (see [validation](../validation.md)). It builds on the
[provider fallback](provider-usage-limit-fallback.md) and the
[review accounts](review-accounts.md), and replaces the conclusion of the
latter's research that no CLI exposes the remaining allowance.

## The problem

Under `providers: "auto"`, a provider that runs out of its subscription's
allowance is found out only when its process fails: the round is discarded,
the work the other providers did in it is lost, and the review restarts once
from scratch. A review account that ran out is found out the same way, one
discarded round per account. The reviewer that is about to run out is known
beforehand, though: each provider's CLI can say how much of its usage windows
is left.

## Research

Run against signed-in accounts on Windows on 2026-12-08, with Antigravity CLI
1.5.25, Claude Code 2.1.337 and Codex CLI 0.174.0. None of the three calls a
model or spends allowance.

| Provider | The request | What it answers | Standing at the provider |
| --- | --- | --- | --- |
| Antigravity | `agy usage --json` | Per model group, a weekly and a 5-hour bucket: `remaining_fraction` and `reset_time` | A documented command (`agy --help`: "Show account quota usage"), from 1.5.22. Sentinel already runs it as the sign-in probe |
| Claude Code | The `get_usage` control request of a `claude -p` session that reads and writes stream-json | `rate_limits`: the 5-hour and 7-day windows, and weeks scoped to one model, each with a utilization and `resets_at` | The request the Claude Agent SDK sends for its usage method, which the SDK names experimental and subject to change |
| Codex | The `account/rateLimits/read` request of `codex app-server` | `rateLimits`: a primary and a secondary window, each `usedPercent`, `windowDurationMins` and `resetsAt` | Part of the open-source app-server protocol; `codex --help` marks `app-server` experimental |

Measured: the Antigravity read takes about 3 seconds, the Claude Code one
about 1.2 seconds, the Codex one under a second. Claude Code answers the
control request and exits when its input ends, with no prompt on it. The
Codex app-server stops at the end of its input before it answers, so its
input is kept open until the answer arrives. Each read is per account: it
follows `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, as the sign-in probes do.

Not used, on purpose: reading a stored token and calling a provider's web
endpoint with it. Sentinel reads no credential, and such a call is not the
CLI's own interface.

## Intended behaviour

1. **Reading.** A review that detects its providers also reads the allowance
   of each provider the requirement lets it use: of the inherited login for
   a provider without review accounts, otherwise of each account that is
   signed in, not held for its usage limit and not already fallen back from.
   A reading is the window with the least left; each window is compared
   with the floor in the unit its CLI gave (a fraction against the floor as
   a fraction, a share used against what the floor leaves), so an amount
   equal to the floor is never low. The windows are: Antigravity's weekly and 5-hour buckets of the group whose
   description lists the review's model by the same words as its identifier;
   Claude Code's 5-hour and weekly windows; the two windows of Codex's
   general limit. A window whose reported reset has passed, when it is read
   or when the review chooses, is not counted; one that names no reset, or
   the epoch itself, counts as it is, and one whose reset is not written in
   a form that is read is not counted: the forms read are seconds since the
   epoch, and an ISO 8601 calendar date and time of day with a zone, in the
   extended or the basic format, of a real date and time of day. Any other
   spelling, a week or an ordinal date among them, is not read, which leaves
   the preflight with less to go on and never with a wrong amount. A reading
   under the floor is cited by the window that is under it, with a
   percentage under it. Anything but a well-formed answer from a process
   that exited normally is no reading. A window whose amount is outside its
   range is not counted, and the windows beside it still are.
2. **Not read.** A week scoped to one Claude model (its display name cannot
   be matched to a configured identifier or alias for certain) and any Codex
   limit but the general one. Running out of one is the fallback's to handle.
3. **The floor.** A reading below `allowanceFloorPercent` of a window
   (10 by default, 0 to 90; 0 turns the choice off) is low. No reading is
   never low.
4. **Accounts.** Within a provider, an account that is low ranks after every
   account that is not, the author's own included, and before one held for a
   failure. Among accounts of one rank the one with the most left goes
   first, compared in whole percents, then the least recently used. A
   usage-limit hold still keeps an account out. With a floor of 0 the order
   is the rotation alone. A provider a review already switched accounts for
   goes on with its next account, whatever that has left; if that account is
   low the provider is still low, and is not what lets another be left out.
5. **Providers.** A provider is low when its login is, or when the account
   it would review with is. Low providers are left out, all of them or none,
   only when the providers that are not low still give the review a provider
   other than the author's own family: under `auto`, and under `both` when
   two providers that are not low remain as well. So a low provider still reviews rather than
   leave the author's family to review its own change alone. Only a change
   routed by its author's family is affected (Claude, Antigravity, Codex or
   a person); for any other author label the charter names the reviewer and
   no provider is left out. An explicit provider or subset never changes
   provider.
6. **Restarts.** A restart after a provider failed detects its providers and
   reads their allowances afresh, and applies the same rule. The providers
   it may use include those the failed round left out for their allowance,
   so the review does not fail closed for want of a provider while one of
   them could review.
7. **Nothing silent, nothing stored.** Progress names the provider or
   account passed over and what it had left. The report, the attestation and
   the text result carry `allowance` (the floor, and per provider what was
   left, in which window, its reset, the account's label, `leftOut`, and the
   accounts `passedOver`). A provider left out at the start is also a
   `providerFallback` with `reason: "low-allowance"` and `restarted: false`,
   with the reset its CLI reported and no retry time; `byProvider` and
   `alsoLeftOut` name each provider's own reason when several are left out.
   The pull request comment names the provider and the reason, never an
   amount or an account. No hold is written: the next review reads the
   allowance again.
8. **`doctor` and `status --allowance`** show the floor and each signed-in
   account's reading; `doctor` also shows the reading of each provider its
   requirement selects, and `status --allowance` of each provider that has no
   review accounts. A login a review would not accept has no reading. Plain
   `status` reads nothing and starts only what it started before: the
   sign-in probe of each configured review account.

## What it guarantees, and no more

- A reading never refuses a review and never fails one: it only reorders
  accounts and, under `auto` or `both`, leaves a provider out while the rule
  above holds. With no reading the review is chosen as before 1.24.0.
- The read is one bounded process per provider or account, run as every
  provider process is. Only a process tree whose cleanup could not be
  verified is raised, as for a sign-in probe; any other failure is no reading.
- Every process a provider detection starts for one provider (version,
  sign-in and allowance) is one program, resolved once on `PATH` alone:
  never a file in the working directory or a link into it, the file itself
  with every link followed, and none when `PATH` has none; a relative entry
  of `PATH` is not searched and a Windows app execution alias is not taken. The read runs
  with the directory and environment of the sign-in probe. A reviewer
  process is outside this guarantee: it is started by name, as before, in a
  folder Sentinel creates.
- The Claude Code and Codex interfaces are experimental at their providers.
  If one changes or goes away, its provider has no reading and the
  usage-limit fallback handles a provider that runs out, as before.
- The preflight does not predict a review's cost. A provider above the floor
  can still run out during a round; the fallback applies then.
- The readings are taken as of one instant, once every probe has answered.
  An allowance that changes after that instant is the fallback's to handle.

## Security

No credential is read or sent. Every probe of a provider starts the program
resolved on `PATH`, never one in the checkout (Windows looks in the working
directory first). The Claude Code request runs with `--safe-mode`,
`--no-session-persistence` and `--strict-mcp-config`, so no project or user
customization, hook or MCP server is loaded for it. The readings are amounts
of a person's own subscription: they stay in local state and local output,
and are left out of the pull request comment, as account labels are.

## Acceptance

1. Parsing: each provider's answer, the least-left window, a model group
   only for a model it lists by the same words, no model-scoped Claude week,
   a reading at and just under the floor, an answer of another shape as no
   reading, and a malformed window (a reset in the past or unreadable, an
   amount outside its range) as no window, the windows beside it still
   counting.
2. Reading: the exact request of each CLI, started from `PATH` and never
   from the working directory, in the sign-in probe's directory;
   Antigravity's answer reused from the sign-in probe within the read's
   bound; a non-zero exit, another shape, an error answer, a time limit and
   a missing program as no reading; a cleanup failure raised.
3. The process runner keeps input open until the output is accepted, ends it
   then, and still ends a server that never answers at the time limit.
4. Ranking: most left first, no reading after a reading, low after the
   author's own and before a failure hold, a usage limit never, the rotation
   alone at a floor of 0.
5. The gate: a low lead provider replaced from the start with no reviewer
   call to it; kept when only the author's family would remain; brought back
   when its replacement reaches a usage limit; a restart when the only
   provider kept fails; an author label the charter routes; a window that
   has refilled; `both` and explicit requirements; the project floor; a low
   account passed over; every account low; a switch of accounts kept;
   evidence in the report, the text result and the comment.
6. `pnpm verify` passes. Live: each CLI's read, `status --allowance` and
   `doctor`, and one review that leaves a low provider out.
