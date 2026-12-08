import { antigravityEnvironment, runProcess, strictSubscriptionEnvironment, processTreeCleanupFailureCode } from './process.mjs';
import { PROVIDERS, formatProviderMode, isExplicitProviderSubset, providerCommand, selectProviders } from './modelSettings.mjs';
import { describeProviderHold, heldProviders } from './usageLimits.mjs';
import { ACCOUNT_VARIABLES, accountOverrideRefusal } from './accounts.mjs';
import { providerProgram, readAllowance } from './allowance.mjs';
import { LIMITS } from './constants.mjs';

/** The providers a requirement asks for, less any a restart dropped. */
function wantedProviders(mode, exclude = []) {
  if (isExplicitProviderSubset(mode)) return PROVIDERS.filter((provider) => mode.includes(provider));
  return PROVIDERS.includes(mode) ? [mode] : PROVIDERS.filter((provider) => !exclude.includes(provider));
}

/**
 * Why a review cannot start because of provider holds, or null. `auto`
 * leaves a held provider out, and fails only when every candidate is held
 * for its usage limit; `both` fails when holds leave fewer than two
 * candidates; an explicit provider or subset refuses immediately.
 */
export function providerHoldRefusal(mode, holds = {}, candidates = wantedProviders(mode)) {
  const held = heldProviders(mode, candidates, holds);
  if (!held.length) return null;
  const reasons = held.map((provider) => describeProviderHold(provider, holds[provider])).join('; ');
  if (mode === 'auto') {
    return held.length === candidates.length
      ? `No review provider is available: ${reasons}. Rerun after that time, or with --force to try them again now.`
      : null;
  }
  if (mode === 'both' && candidates.length - held.length >= 2) return null;
  return `Provider requirement ${formatProviderMode(mode)} cannot be satisfied: ${reasons}. Sentinel does not fall back to another provider under an explicit requirement; rerun after that time, or with --force to try again now.`;
}

/**
 * Why a provider's sign-in does not satisfy subscription authentication, or
 * null. Only the CLI's own status command runs; no credential is read.
 * `seen`, when given, receives Antigravity's usage answer (`usageStatus`):
 * its sign-in probe is the command that also reports the allowance, when the
 * answer is within the bound of an allowance read. `command` is the program
 * to start: the one `providerProgram` resolved.
 */
async function authError(provider, { run, repoRoot, env, seen = null, command }) {
  const args = provider === 'claude'
    ? ['auth', 'status']
    : provider === 'antigravity'
      ? ['usage', '--json']
      : ['login', 'status'];
  const probeEnv = provider === 'antigravity' ? antigravityEnvironment(env) : env;
  const auth = await run(command, args, { cwd: repoRoot, env: probeEnv, timeoutMs: 30_000, allowFailure: true });
  if (provider === 'antigravity') {
    const combined = `${auth.stdout || ''}\n${auth.stderr || ''}`;
    if (auth.code !== 0) {
      if (/GEMINI_API_KEY|\bAPI key\b/i.test(combined)) {
        return 'Antigravity CLI is configured with a Gemini API key rather than a signed-in Google account.';
      }
      if (/Please sign in|authentication required|not signed in/i.test(combined)) {
        return 'Antigravity CLI is not authenticated. Run `agy` interactively to sign in.';
      }
      return 'antigravity authentication check failed.';
    }
    let status;
    try { status = JSON.parse(auth.stdout); }
    catch { return 'Antigravity CLI usage status returned invalid JSON.'; }
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      return 'Antigravity CLI usage status returned an unexpected shape.';
    }
    if (status.loggedIn === false) return 'Antigravity CLI is not authenticated.';
    if (status.authMethod === 'api_key') return 'Antigravity CLI is not authenticated through a Google account subscription.';
    if (status.status === 'ERROR' || (typeof status.error === 'string' && status.error.trim())) {
      return `Antigravity CLI usage check returned an error: ${String(status.error || 'unknown error').slice(0, 200)}`;
    }
    if (status.status !== undefined && status.status !== 'SUCCESS') {
      return `Antigravity CLI usage check returned status ${String(status.status).slice(0, 80)}.`;
    }
    // Fail closed: require positive account/usage evidence matching real
    // `agy usage --json` output rather than certifying an arbitrary object.
    const hasUsageCommand = status.status === 'SUCCESS'
      && status.command?.name === 'usage'
      && Array.isArray(status.command?.data?.groups);
    const hasSuccessResponse = status.status === 'SUCCESS'
      && typeof status.response === 'string'
      && status.response.trim().length > 0;
    const hasNonEmptyQuotas = Array.isArray(status.quotas) && status.quotas.length > 0;
    const hasNonEmptyGroups = Array.isArray(status.groups) && status.groups.length > 0;
    const hasExplicitLogin = status.loggedIn === true
      && (status.authMethod === undefined || /^(?:google|oauth)$/i.test(String(status.authMethod)));
    if (!hasUsageCommand && !hasSuccessResponse && !hasNonEmptyQuotas && !hasNonEmptyGroups && !hasExplicitLogin) {
      return 'Antigravity CLI usage status returned an unexpected shape.';
    }
    // A larger answer is still a sign-in, never an allowance reading.
    if (seen) seen.usageStatus = Buffer.byteLength(auth.stdout, 'utf8') <= LIMITS.allowanceProbeOutputBytes ? status : null;
    return null;
  }
  if (auth.code !== 0) return `${provider} authentication check failed.`;
  if (provider === 'claude') {
    let status;
    try { status = JSON.parse(auth.stdout); }
    catch { return 'Claude Code authentication status returned invalid JSON.'; }
    if (!status || typeof status !== 'object' || Array.isArray(status) || typeof status.loggedIn !== 'boolean' || typeof status.authMethod !== 'string') {
      return 'Claude Code authentication status returned an unexpected shape.';
    }
    if (!status.loggedIn) return 'Claude Code is not authenticated.';
    if (status.authMethod !== 'claude.ai') return 'Claude Code is not authenticated through a Claude subscription.';
    return null;
  }
  return /^Logged in using ChatGPT\s*$/im.test(`${auth.stdout || ''}\n${auth.stderr || ''}`)
    ? null : 'Codex is not authenticated through ChatGPT.';
}

/** Why a provider cannot be probed at all: PATH has no program for it. */
const notInstalled = (provider) => `${provider} is not installed: no ${providerCommand(provider)} program was found on PATH.`;

/**
 * What a provider's inherited login has left of its allowance, or null: no
 * reading is given for a login that does not satisfy subscription
 * authentication, exactly as a review would not use it. The sign-in check
 * and the read start the same program, resolved once on PATH, with the same
 * directory and environment.
 */
export async function signedInAllowance(provider, { run = runProcess, repoRoot, env = process.env, models = [], resolve } = {}) {
  const safeEnv = strictSubscriptionEnvironment(env);
  const seen = {};
  let command;
  try {
    command = await providerProgram(provider, { run, env: safeEnv, cwd: repoRoot, resolve });
    if (!command || await authError(provider, { run, repoRoot, env: safeEnv, seen, command })) return null;
  } catch (error) {
    if (processTreeCleanupFailureCode(error)) throw error;
    return null;
  }
  return readAllowance(provider, { run, env: safeEnv, cwd: repoRoot, models, usageStatus: seen.usageStatus, program: command });
}

/**
 * Each provider's program, resolved once, for a caller that runs more than
 * one detection (doctor): `{ claude: '<absolute path>', codex: null }`.
 */
export async function providerPrograms(repoRoot, { run = runProcess, env = process.env, resolve } = {}) {
  const safeEnv = strictSubscriptionEnvironment(env);
  return Object.fromEntries(await Promise.all(PROVIDERS.map(async (provider) => [
    provider, await providerProgram(provider, { run, env: safeEnv, cwd: repoRoot, resolve }),
  ])));
}

/**
 * Wait for EVERY probe, then fail: a probe's process-tree cleanup failure is
 * raised only once its siblings have finished, never while they still run
 * (and that failure before any other rejection).
 */
export async function settleEvery(promises) {
  const results = await Promise.allSettled(promises);
  const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (failures.length) throw failures.find((failure) => processTreeCleanupFailureCode(failure)) ?? failures[0];
  return results.map((result) => result.value);
}

/**
 * Each configured account's sign-in, by provider and label, probed with only
 * that account's variable set: `{ claude: [{ label, signedIn, error? }] }`.
 * With `allowance` (`{ models }`, the review's models by provider), a
 * signed-in account also carries `allowance`: its reading, or null when its
 * CLI gave none (allowance.mjs). Every process started for a provider's
 * accounts is that provider's program, resolved once on PATH (`resolve`
 * replaces how it is found), or the one `programs` already names for the
 * provider; with none on PATH no account is signed in.
 */
export async function probeAccountSignIns(repoRoot, accounts, {
  run = runProcess, env = process.env, allowance = null, resolve, programs = null,
} = {}) {
  const safeEnv = strictSubscriptionEnvironment(env);
  const result = {};
  await settleEvery(Object.entries(accounts ?? {}).map(async ([provider, list]) => {
    const command = programs && Object.hasOwn(programs, provider)
      ? programs[provider] : await providerProgram(provider, { run, env: safeEnv, cwd: repoRoot, resolve });
    result[provider] = await settleEvery(list.map(async (account) => {
      // A credential variable that overrides the folder would report another
      // login: the account is not counted as signed in.
      let error = accountOverrideRefusal(provider, safeEnv);
      if (error) return { label: account.label, signedIn: false, error };
      if (!command) return { label: account.label, signedIn: false, error: notInstalled(provider) };
      const accountEnv = { ...safeEnv, [ACCOUNT_VARIABLES[provider]]: account.folder };
      try {
        error = await authError(provider, { run, repoRoot, env: accountEnv, command });
      } catch (failure) {
        if (processTreeCleanupFailureCode(failure)) throw failure;
        error = `${provider} authentication check could not run.`;
      }
      if (error) return { label: account.label, signedIn: false, error };
      return {
        label: account.label,
        signedIn: true,
        // The program, directory and environment of the sign-in probe above.
        ...(allowance ? {
          allowance: await readAllowance(provider, {
            run, env: accountEnv, cwd: repoRoot, models: allowance.models?.[provider] ?? [], program: command,
          }),
        } : {}),
      };
    }));
  }));
  return result;
}

/**
 * Probe native subscription authentication without a model call or API billing.
 * `holds` are the live provider holds: under `auto` a held provider is
 * unavailable (a failure hold only while another provider is available),
 * and an explicit requirement that names a usage-limited one is refused.
 * `exclude` names providers the restart after a failure dropped. `accounts`
 * are the review accounts to probe, by provider (docs/plans/review-accounts.md):
 * such a provider is available when one of them is signed in, and the result
 * lists each one's sign-in by label. A provider without accounts is probed
 * with the inherited login, as before. With `allowance` (`{ models }`), each
 * available provider without accounts, and each signed-in account, carries
 * the `allowance` its CLI reported, or null (allowance.mjs); `accounts:
 * false` in it leaves the accounts unread, for a caller that reads them
 * itself. Every process started for one provider (version, sign-in,
 * allowance) is one program, resolved once on PATH and never a file in
 * `repoRoot`; a provider with none on PATH is not available. `resolve`
 * replaces how the program is found, and `programs` names the program a
 * caller already resolved for a provider (null: none on PATH). Detection only gathers the readings: what a review does with them
 * is the caller's.
 */
export async function detectSubscriptions(repoRoot, {
  mode = 'auto', run = runProcess, env = process.env, holds = {}, exclude = [], accounts = null, allowance = null, resolve,
  programs = null,
} = {}) {
  const safeEnv = strictSubscriptionEnvironment(env);
  const wanted = wantedProviders(mode, exclude);
  const refusal = providerHoldRefusal(mode, holds, wanted);
  if (refusal) throw new Error(refusal);
  const held = heldProviders(mode, wanted, holds);
  const availability = {};
  const accountStatus = {};
  const probe = async (provider) => {
    // Set only for a provider without accounts, when allowances are read.
    let reading;
    try {
      const probeEnv = provider === 'antigravity' ? antigravityEnvironment(safeEnv) : safeEnv;
      const command = programs && Object.hasOwn(programs, provider)
        ? programs[provider] : await providerProgram(provider, { run, env: safeEnv, cwd: repoRoot, resolve });
      if (!command) throw new Error(notInstalled(provider));
      const version = await run(command, ['--version'], { cwd: repoRoot, env: probeEnv, timeoutMs: 30_000, allowFailure: true });
      if (version.code !== 0) throw new Error(`${provider} version check failed.`);
      const list = accounts?.[provider];
      if (list?.length) {
        const status = (await probeAccountSignIns(repoRoot, { [provider]: list }, {
          // The program the version check above started, for every account.
          run, env: safeEnv, allowance: allowance?.accounts === false ? null : allowance, programs: { [provider]: command },
        }))[provider];
        accountStatus[provider] = status;
        if (!status.some((account) => account.signedIn)) {
          throw new Error(`No configured ${provider} account is signed in through its subscription: ${status.map((account) => `${account.label}: ${account.error}`).join(' ')}`);
        }
      } else {
        const seen = {};
        const error = await authError(provider, { run, repoRoot, env: safeEnv, seen, command });
        if (error) throw new Error(error);
        if (allowance) {
          // The program, directory and environment of the sign-in probe above.
          reading = await readAllowance(provider, {
            run, env: safeEnv, cwd: repoRoot, models: allowance.models?.[provider] ?? [], usageStatus: seen.usageStatus,
            program: command,
          });
        }
      }
      const versionText = `${version.stdout || version.stderr || ''}`.trim().split(/\r?\n/)[0];
      availability[provider] = { available: true, version: versionText, ...(reading !== undefined ? { allowance: reading } : {}) };
    } catch (error) {
      // An optional provider is not allowed to hide an unverified process tree.
      if (processTreeCleanupFailureCode(error)) throw error;
      availability[provider] = { available: false, error: error?.message || String(error) };
    }
  };
  await settleEvery(wanted.filter((provider) => !held.includes(provider)).map(probe));
  // A failure hold never costs the review its last provider.
  if (mode === 'auto' && !wanted.some((provider) => availability[provider]?.available)) {
    await settleEvery(held.filter((provider) => holds[provider]?.reason === 'provider-failure').map(probe));
  }
  for (const provider of held) {
    availability[provider] ??= { available: false, error: describeProviderHold(provider, holds[provider]), hold: holds[provider] };
  }
  const available = wanted.filter((provider) => availability[provider]?.available);
  const probeErrors = wanted
    .filter((provider) => !availability[provider]?.available && !held.includes(provider) && availability[provider]?.error)
    .map((provider) => `${provider}: ${availability[provider].error}`);
  const otherDetails = probeErrors.length ? ` Other providers: ${probeErrors.join(' ')}` : '';
  if (mode === 'auto' && !available.length && held.length) {
    const holdRefusal = providerHoldRefusal(mode, holds, held);
    if (holdRefusal) throw new Error(`${holdRefusal}${otherDetails}`);
  }
  if (mode === 'both' && available.length < 2 && held.length) {
    const holdRefusal = providerHoldRefusal(mode, holds, [...available, ...held]);
    if (holdRefusal) throw new Error(`${holdRefusal}${otherDetails}`);
  }
  let selected;
  try { selected = selectProviders(mode, available); }
  catch (error) {
    const details = wanted.filter((provider) => !availability[provider]?.available)
      .map((provider) => availability[provider]?.error).join(' ');
    throw new Error(`${error.message} ${details}`.trim());
  }
  return { selected, availability, ...(Object.keys(accountStatus).length ? { accounts: accountStatus } : {}) };
}
