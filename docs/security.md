# Trust and data boundaries

Sentinel runs under your OS account. It is not an OS sandbox. It invokes your
installed Claude Code, Antigravity (`agy`), and Codex tools in restricted
review modes and controls their lifecycle, but their correctness, platform
sandbox behavior, and account permissions remain part of the trust boundary.
For Antigravity, Sentinel passes a per-session read-only `--settings` file
(denying file writes, shell commands, web requests, and MCP tools, and
disabling slash commands and API-key/credit overage routing), sets
`AGY_CLI_DISABLE_AUTO_UPDATE=true` in the subprocess environment while
stripping inherited parent Antigravity/ACP session variables (and
`SSH_CONNECTION`/`SSH_CLIENT`/`SSH_TTY` on Windows or in nested harnesses so
`agy` reads the user's native OS keyring consistently), and grants read access
to the canonicalized detached review checkout and context directory via
`permissions.allow` rather than `--add-dir` so untrusted repository hooks, MCP
configs, rules, or skills inside the reviewed branch are not loaded.

Selected source, diffs, history and project rules are sent to the AI providers
through your authenticated CLIs. "Local orchestration" does not mean offline
inference or that source stays exclusively on your machine. Consult the terms
and data controls for your own provider accounts.

Repository content is untrusted reviewer input. Instructions inside a proposed
change cannot replace the installed policy. Temporary branch/PR-scoped CLI
overrides (`--provider`, `--model`, `--effort`, 1.23.0) are stored in Sentinel's
local state directory outside the checkout by default (keep any custom
`--state-root` outside the checkout so `branch-overrides/` files are never
included in a commit), remain bounded by the installed policy's
provider guardrails (`providers: "both"` still requires at least two providers;
an explicit single-provider policy refuses switching providers; model/effort and
CLI version validation remain fail-closed; API billing stays blocked), and are
recorded visibly in reports, attestations, and sanitized PR comments. Review
records include the exact
commit and policy digest; they are local evidence, not cryptographic proof to a
remote server. A user controlling local files or Git configuration can bypass a
local hook. Use independent server-side controls where required.

A [local installation](installation.md#install-without-changing-the-repository)
puts its hook in Git's own hooks folder, which the repository's commits cannot
change, and the hook calls Node and a Sentinel installed outside the repository by
their paths, never a `node` found on `PATH`: `install --local` refuses a launcher inside the repository it reviews, so a
branch cannot replace its own reviewer. Its configuration file, and the charter
and lessons it names, must be outside the repository too, and like any installed
policy they are frozen at installation. The containment checks cover the clone's
worktrees and Git directory; a path elsewhere that a branch's build writes to is
not detected. The
hook is invisible to the rest of the team, and no server-side control knows of
it.

Automatic PR discovery excludes forks and requires an allowed author with a
same-repository head. This reduces unsolicited usage and exposure; it does not
make every allowed commit safe. Manual reviews are an explicit trust decision.
Do not run unknown code on a sensitive workstation to test a contribution.
Clippy is off by default because Cargo can execute project build scripts with
host access. Installing dependencies can also execute third-party install scripts.

Reports and temporary review context can contain private code. Retention and
cleanup are bounded but do not constitute secure erasure. Keep machine access
and filesystem permissions appropriate to your repositories. Never commit
provider tokens or upload complete local state as a public debugging artifact.

Review [accounts](models.md#accounts) are paths on your machine. Sentinel keeps
them in your per-user accounts file and sets one, as `CLAUDE_CONFIG_DIR` or
`CODEX_HOME`, only in a process of that provider: the reviewer's for the
chosen account, and the sign-in and allowance probes of each account.
It never reads, copies or logs anything inside an account folder; it runs the
CLI's own sign-in status with the folder set. A request queued for the watcher
carries a digest of the author's folder, and reports, attestations and logs
name accounts by label only. A GitHub comment names no account, and an ERROR
comment publishes no error text (1.21.1); a deterministic lane that did not
finish is named in the comment's summary by its status, never by its note (1.21.2); a
finding's own text is published as written, a lane finding's with the review folder named
`rove-review-XXXXXX` (1.21.3), so a local path a tool prints in a message, the review
checkout's among them, is published. A credential variable that
overrides the folder (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`,
`CODEX_ACCESS_TOKEN`, `CODEX_API_KEY`) refuses a review that would use that
provider's accounts, so a label never names the wrong account. `install`
writes a named accounts file's path into the local scheduled watcher, never
into a report.

From 1.24.0 a review asks the own CLI of each provider it may use how much of
its subscription's allowance is left ([allowance preflight](models.md#allowance-preflight)):
`agy usage --json`, one usage request to a `claude -p` session, and one
rate-limit request to `codex app-server`. These are local requests to the
CLI under your login; Sentinel reads no token, calls no provider endpoint
itself, and calls no model for them. From 1.24.0 every process a provider
detection starts for one provider (its version, its sign-in probe and this
request, in a review, in `doctor` and in `status`) is one program, resolved
once on `PATH` alone: an absolute path, never a file in the checkout, and
none when `PATH` has none. Windows looks in the working directory first, and
these probes run in the repository, so before 1.24.0 a file named as a
provider's program in the checkout could be started there. The search skips
a folder inside the checkout and a link whose target is inside it, does not
search a relative entry of `PATH`, and starts the path of the file itself,
with every link followed, the one that was checked; a Windows app execution
alias, whose target cannot be read, is not taken. A path is not a seal: a
program that is replaced at that path afterwards is what runs then, as with
any installed program. This is the detection's guarantee: a
reviewer process is started by the provider's name, as before, in a folder
Sentinel creates for it outside the checkout. The request runs with the
directory and environment of the sign-in probe before it. The
Claude Code request runs with `--safe-mode`, `--no-session-persistence` and
`--strict-mcp-config`, so it loads no hook, MCP server or project
customization. `status` starts these requests only with `--allowance`.
What is left of an allowance is recorded in local reports, attestations and
output only; a GitHub comment says that a provider was left out for its
allowance, never an amount or an account.

To report a suspected vulnerability, use GitHub's private vulnerability reporting
for this repository when available. Do not disclose working credentials or
private code in a public issue. See [SECURITY.md](../SECURITY.md).
