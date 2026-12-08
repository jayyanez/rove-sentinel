import os from 'node:os';

import { LIMITS } from './constants.mjs';
import { PROVIDERS, providerCommand, providerProfiles } from './modelSettings.mjs';
import { antigravityEnvironment, processTreeCleanupFailureCode, runProcess } from './process.mjs';

/**
 * Allowance preflight (1.24.0, docs/plans/allowance-preflight.md): how much
 * of a subscription's usage windows is left, read from the provider's own CLI
 * before a review starts, so that a provider or a review account about to run
 * out is passed over while another one is usable, instead of failing the
 * round first.
 *
 * What this module guarantees, and no more:
 *
 * - A reading comes only from the CLI's own answer to a local request: `agy
 *   usage --json`, the `get_usage` control request of `claude -p`, and the
 *   `account/rateLimits/read` request of `codex app-server`. No credential is
 *   read, no endpoint is called by Sentinel, and no model is called.
 * - The two last interfaces are experimental at their providers. Anything
 *   but a well-formed answer is no reading (null), and no reading changes
 *   nothing: the review is chosen as it was before 1.24.0.
 * - A reading only reorders or leaves out; it never refuses a review. The
 *   usage-limit fallback (usageLimits.mjs) still handles a provider that runs
 *   out during a round.
 */

export const LOW_ALLOWANCE = 'low-allowance';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
// What is left from a share already used, in percent: a window used past its
// whole is spent (0); a negative use is not a reading.
const leftOfUsed = (used) => (finite(used) && used >= 0 ? Math.max(0, 100 - used) : null);
// What is left from a fraction: only a fraction from 0 to 1 is a reading.
const leftOfFraction = (fraction) => (finite(fraction) && fraction >= 0 && fraction <= 1 ? fraction * 100 : null);
// Shown to a tenth, rounded down: a reading never rounds up to a floor it is under.
const tenth = (value) => Math.floor(value * 10 + 1e-9) / 10;
// A model identifier and a display name compared without case or punctuation.
const token = (text) => (typeof text === 'string' ? text.toLowerCase().replace(/[^a-z0-9]+/g, '') : '');
// A name the provider's answer supplied, as one short printable word group.
const clean = (text) => String(text ?? '')
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u001f\u007f]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 40);

/** A reset the answer names, as an ISO time, when it is still ahead. */
function resetTime(value, now) {
  const ms = typeof value === 'number' ? value * 1000 : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) && ms > now ? new Date(ms).toISOString() : null;
}

/**
 * One reading from the windows that apply: the window with the least left
 * decides. Null when no window could be read.
 */
function reading(windows) {
  const usable = windows.filter((entry) => entry.remainingPercent !== null);
  if (!usable.length) return null;
  const lowest = usable.reduce((least, entry) => (entry.remainingPercent < least.remainingPercent ? entry : least));
  const shown = ({ window, remainingPercent, resetAt }) => ({ window, remainingPercent: tenth(remainingPercent), resetAt });
  return { ...shown(lowest), windows: usable.map(shown) };
}

const ANTIGRAVITY_WINDOWS = Object.freeze({ '5h': '5-hour', weekly: 'weekly' });

/**
 * The model names a group's description lists ("Models within this group:
 * A, B"), each compared whole: a model is never matched by a longer or a
 * shorter name that contains it.
 */
function groupModels(group) {
  const description = typeof group.description === 'string' ? group.description : '';
  const list = description.includes(':') ? description.slice(description.indexOf(':') + 1) : description;
  return new Set(list.split(',').map(token).filter(Boolean));
}

/**
 * From `agy usage --json`: the windows of every group whose description
 * lists one of the review's models by name. A model no group lists gives no
 * reading.
 */
export function antigravityAllowance(status, { models = [], now = Date.now() } = {}) {
  const groups = status?.command?.data?.groups;
  if (status?.status !== 'SUCCESS' || !Array.isArray(groups)) return null;
  const wanted = models.map(token).filter(Boolean);
  const windows = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    const listed = groupModels(group);
    if (!wanted.some((model) => listed.has(model))) continue;
    for (const bucket of group.buckets) {
      if (!isObject(bucket)) continue;
      windows.push({
        window: Object.hasOwn(ANTIGRAVITY_WINDOWS, bucket.window) ? ANTIGRAVITY_WINDOWS[bucket.window] : clean(bucket.window ?? bucket.id) || 'quota',
        remainingPercent: leftOfFraction(bucket.remaining_fraction),
        resetAt: resetTime(bucket.reset_time, now),
      });
    }
  }
  return reading(windows);
}

/**
 * From Claude Code's `get_usage` answer: the 5-hour and weekly windows, and a
 * weekly window scoped to a model when one of the review's models is that one.
 */
export function claudeAllowance(response, { models = [], now = Date.now() } = {}) {
  const limits = response?.rate_limits;
  if (response?.rate_limits_available !== true || !isObject(limits)) return null;
  const wanted = models.map(token).filter(Boolean);
  const windows = [];
  const add = (window, entry, used = entry?.utilization) => {
    if (!isObject(entry)) return;
    windows.push({ window, remainingPercent: leftOfUsed(used), resetAt: resetTime(entry.resets_at, now) });
  };
  add('5-hour', limits.five_hour);
  add('weekly', limits.seven_day);
  for (const entry of Array.isArray(limits.limits) ? limits.limits : []) {
    if (!isObject(entry) || entry.kind !== 'weekly_scoped') continue;
    const name = entry.scope?.model?.display_name;
    const scope = token(name);
    if (scope && wanted.some((model) => model.includes(scope))) add(`weekly (${clean(name)})`, entry, entry.percent);
  }
  for (const scope of ['opus', 'sonnet']) {
    if (wanted.some((model) => model.includes(scope))) add(`weekly (${scope})`, limits[`seven_day_${scope}`]);
  }
  return reading(windows);
}

const codexWindow = (minutes) => (minutes === 300 ? '5-hour' : minutes === 10080 ? 'weekly'
  : Number.isFinite(minutes) && minutes > 0 ? `${Math.round(minutes)}-minute` : 'quota');

/** From Codex's `account/rateLimits/read` answer: the windows of its general limit. */
export function codexAllowance(result, { now = Date.now() } = {}) {
  const limits = result?.rateLimits;
  if (!isObject(limits)) return null;
  const windows = [];
  for (const key of ['primary', 'secondary']) {
    const entry = limits[key];
    if (!isObject(entry)) continue;
    windows.push({
      window: codexWindow(entry.windowDurationMins),
      remainingPercent: leftOfUsed(entry.usedPercent),
      resetAt: resetTime(entry.resetsAt, now),
    });
  }
  return reading(windows);
}

/** A project's floor (`allowanceFloorPercent`), or the engine's. */
export function allowanceFloor(config = {}) {
  return Number.isInteger(config?.allowanceFloorPercent) ? config.allowanceFloorPercent : LIMITS.allowanceFloorPercent;
}

/** The models a provider's roles can request, by provider: what a reading is matched against. */
export function allowanceModels(config = {}) {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider, [...new Set(providerProfiles(provider, config).map((profile) => profile.model))]]));
}

/** Below the floor. No reading, or a floor of 0, is never low. */
export function isLowAllowance(value, floorPercent = LIMITS.allowanceFloorPercent) {
  return isObject(value) && typeof value.remainingPercent === 'number' && floorPercent > 0 && value.remainingPercent < floorPercent;
}

/** "4% of its weekly allowance left (resets 2026-01-02T03:04:05.000Z)" */
export function describeAllowance(value) {
  return `${value.remainingPercent}% of its ${value.window} allowance left${value.resetAt ? ` (resets ${value.resetAt})` : ''}`;
}

/**
 * The providers a review leaves out because their allowance is low. All of
 * them, or none: they are left out only when the providers that are not low
 * still give the review a provider other than the author's own family (any
 * provider, for an author that is none of them: a person, or an author label
 * that is no review provider), under `auto`; under `both` two providers must
 * remain as well. So a low provider is used rather than leave the author's
 * own family to review alone, or no provider at all, and an explicit
 * provider or subset is never left out. A provider left out is, for the
 * review's plan, a provider that is not available: the plan's own order of
 * preference then applies to those that remain.
 */
export function leaveOutLowAllowance(mode, selected = [], low = [], { author = null } = {}) {
  const out = selected.filter((provider) => low.includes(provider));
  const kept = selected.filter((provider) => !out.includes(provider));
  const independent = kept.some((provider) => provider !== author);
  const allowed = mode === 'auto' ? independent : mode === 'both' ? independent && kept.length >= 2 : false;
  return out.length && allowed ? { selected: kept, leftOut: out } : { selected, leftOut: [] };
}

/**
 * The record of a provider left out for its allowance, in the shape of a
 * provider hold so the review's evidence names it the same way. It is never
 * written to disk and holds nothing: the next review reads the allowance
 * again, so its `retryAfter` is only the reset the CLI reported, or null.
 */
export function lowAllowanceRecord(value, floorPercent, { now = Date.now() } = {}) {
  return {
    reason: LOW_ALLOWANCE,
    since: new Date(now).toISOString(),
    resetAt: value.resetAt,
    retryAfter: value.resetAt,
    message: `${describeAllowance({ ...value, resetAt: null })}, below the ${floorPercent}% floor`,
  };
}

/** The readings a provider detection gathered: by provider, and by account label. */
export function subscriptionAllowance(subscriptions) {
  const providers = {};
  const accounts = {};
  for (const [provider, state] of Object.entries(subscriptions?.availability ?? {})) {
    if (state?.available && state.allowance !== undefined) providers[provider] = state.allowance;
  }
  for (const [provider, list] of Object.entries(subscriptions?.accounts ?? {})) {
    for (const account of Array.isArray(list) ? list : []) {
      if (!account?.signedIn || account.allowance === undefined) continue;
      (accounts[provider] ??= {})[account.label] = account.allowance;
    }
  }
  return { providers, accounts };
}

/** One line of a text result: what each provider had left, and who was left out. */
export function formatAllowance(evidence) {
  const entries = Object.entries(isObject(evidence?.providers) ? evidence.providers : {});
  if (!entries.length) return '';
  const amount = (entry) => `${entry.remainingPercent}% (${entry.window}${entry.resetAt ? `, resets ${entry.resetAt}` : ''})`;
  const parts = entries.map(([provider, entry]) => {
    const who = entry.account ? `${provider} account "${entry.account}"` : provider;
    const passedOver = (Array.isArray(entry.passedOver) ? entry.passedOver : [])
      .map((account) => `, account "${account.account}" ${amount(account)} passed over`).join('');
    return `${who} ${amount(entry)}${entry.leftOut ? ', left out' : ''}${passedOver}`;
  });
  return `Allowance left (floor ${evidence.floorPercent}%): ${parts.join('; ')}.`;
}

// --- Reading an allowance from the provider's own CLI ----------------------

const CLAUDE_REQUEST_ID = 'rove-sentinel-usage';
// No customization is loaded and no session is kept: the process answers the
// one control request and ends with its input.
export const CLAUDE_USAGE_ARGS = Object.freeze([
  '-p', '--safe-mode', '--no-session-persistence', '--strict-mcp-config',
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
]);
export const CLAUDE_USAGE_INPUT = `${JSON.stringify({
  type: 'control_request',
  request_id: CLAUDE_REQUEST_ID,
  request: { subtype: 'get_usage', skip_behaviors: true },
})}\n`;

const CODEX_REQUEST_ID = 1;
export const CODEX_USAGE_ARGS = Object.freeze(['app-server']);
export const CODEX_USAGE_INPUT = `${[
  { method: 'initialize', id: 0, params: { clientInfo: { name: 'rove_sentinel', title: 'Rove Sentinel', version: '1' } } },
  { method: 'initialized' },
  { method: 'account/rateLimits/read', id: CODEX_REQUEST_ID },
].map((message) => JSON.stringify(message)).join('\n')}\n`;

function jsonLines(stdout) {
  const messages = [];
  for (const raw of typeof stdout === 'string' ? stdout.split(/\r?\n/) : []) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const message = JSON.parse(line);
      if (isObject(message)) messages.push(message);
    } catch {
      // Not a message: a partial line, or other output.
    }
  }
  return messages;
}

/** Claude Code's answer to the usage request among its output lines, or null. */
export function claudeUsageResponse(stdout) {
  const answer = jsonLines(stdout).find((message) => message.type === 'control_response'
    && message.response?.request_id === CLAUDE_REQUEST_ID);
  return answer?.response?.subtype === 'success' && isObject(answer.response.response) ? answer.response.response : null;
}

/** Codex's answer to the rate-limit request among its output lines: its result, an error (null), or undefined while none came. */
export function codexRateLimitsAnswer(stdout) {
  const answer = jsonLines(stdout).find((message) => message.id === CODEX_REQUEST_ID && !('method' in message));
  if (!answer) return undefined;
  return isObject(answer.result) ? answer.result : null;
}

/**
 * One provider's allowance as its own CLI reports it, under the login `env`
 * selects, or null when it cannot be read. `usageStatus` is an `agy usage
 * --json` answer already at hand (the sign-in probe's). Only a process tree
 * whose cleanup could not be verified is raised, as for any provider process.
 */
export async function readAllowance(provider, {
  run = runProcess, env = process.env, models = [], usageStatus, now = Date.now(), cwd = os.tmpdir(),
} = {}) {
  const bounds = {
    cwd, timeoutMs: LIMITS.allowanceProbeTimeoutMs, maxOutputBytes: LIMITS.allowanceProbeOutputBytes, allowFailure: true,
  };
  try {
    if (provider === 'antigravity') {
      let status = usageStatus;
      if (status === undefined) {
        const result = await run(providerCommand(provider), ['usage', '--json'], { ...bounds, env: antigravityEnvironment(env) });
        if (result.code !== 0) return null;
        status = JSON.parse(result.stdout);
      }
      return antigravityAllowance(status, { models, now });
    }
    if (provider === 'claude') {
      const result = await run(providerCommand(provider), [...CLAUDE_USAGE_ARGS], { ...bounds, env, input: CLAUDE_USAGE_INPUT });
      return result.code === 0 ? claudeAllowance(claudeUsageResponse(result.stdout), { models, now }) : null;
    }
    if (provider === 'codex') {
      const result = await run(providerCommand(provider), [...CODEX_USAGE_ARGS], {
        ...bounds,
        env,
        input: CODEX_USAGE_INPUT,
        // The server stops at the end of its input: it is kept open until it answers.
        endInputWhen: (stdout) => codexRateLimitsAnswer(stdout) !== undefined,
      });
      return result.code === 0 ? codexAllowance(codexRateLimitsAnswer(result.stdout), { now }) : null;
    }
  } catch (error) {
    if (processTreeCleanupFailureCode(error)) throw error;
  }
  return null;
}
