import { LIMITS } from './constants.mjs';
import { PROVIDERS, providerCommand, providerProfiles } from './modelSettings.mjs';
import { antigravityEnvironment, getEnvValue, processTreeCleanupFailureCode, runProcess } from './process.mjs';
import { resolveExecutable } from './toolLanes.mjs';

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
 * - Only the windows that apply to every model of a login are read: Claude
 *   Code's 5-hour and weekly windows, the two windows of Codex's general
 *   limit, and Antigravity's buckets of the group that lists the review's
 *   model. A window scoped to one Claude model, or another Codex limit, is
 *   not read; running out of one is the fallback's to handle.
 * - Every process a provider detection starts for one provider (version,
 *   sign-in and allowance) is one program, resolved once on PATH alone: an
 *   absolute path, never a file in the working directory, and none when PATH
 *   has none. The read runs in the sign-in probe's directory and environment.
 * - A window is compared with the floor in the unit its CLI gave, with no
 *   conversion in between: a fraction against the floor as a fraction, a
 *   share used against what the floor leaves. So an amount equal to the
 *   floor is never low, and one under it, however close, always is. The
 *   percentage a reading carries is for people, and text rounds it down.
 */

export const LOW_ALLOWANCE = 'low-allowance';

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
// What is left from a share already used, in percent: a window used past its
// whole is spent (0); a negative use is not a reading.
const leftOfUsed = (used) => (finite(used) && used >= 0 ? Math.max(0, 100 - used) : null);
// What is left from a fraction: only a fraction from 0 to 1 is a reading.
const leftOfFraction = (fraction) => (finite(fraction) && fraction >= 0 && fraction <= 1 ? fraction * 100 : null);
// How text shows an amount: to a tenth, rounded down. Twelve significant
// digits first, so the binary noise of a conversion is not a tenth (0.29 of
// a window shows as 29%, not 28.9%). Nothing is decided on it, and a window
// under the floor is shown under it by `citedWindow`.
const shown = (value) => Math.floor(Number((value * 10).toPrecision(12))) / 10;
// A model identifier and a listed name as their words, without case or
// punctuation: "gemini-4-neon" and "Gemini 4 Neon" are the same words;
// "gemini-4neon" is not. Every letter, mark and digit counts, of any script,
// in the canonical composed form (NFC), so a name with another letter or an
// accent is another name however the accent is encoded. Nothing else is
// folded: a superscript digit is not the digit, a full-width letter is not
// the letter.
const words = (text) => (typeof text === 'string'
  ? text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim() : '');

// The reset times that are read, and no other: seconds since the epoch, or
// an ISO 8601 calendar date and time of day with a zone, in the extended
// format (2026-01-02T03:04:05Z) or the basic one (20260102T030405Z), with
// optional seconds and a fraction of them after a point or a comma, and Z or
// an offset of hours and optional minutes. A week date, an ordinal date, a
// time without a zone and any other spelling are not read: the window that
// names one is not counted, which leaves the preflight with less to go on
// and never with a wrong amount.
const ISO_EXTENDED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/;
const ISO_BASIC = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(?:(\d{2})(?:[.,](\d+))?)?(?:Z|([+-])(\d{2})(\d{2})?)$/;

/**
 * The instant such a text names: whole milliseconds since the epoch, and
 * whether anything of a millisecond comes after them (`fraction`, more than
 * 0 when it does), kept apart so that an instant a hair after the epoch, or
 * after now, is not taken for it. Both are read from the digits themselves,
 * with no arithmetic on the fraction, so however many digits it has nothing
 * is rounded. Null for any other text, or a date or time of day that does
 * not exist; 24:00 is the end of its day. The instant is computed here: no
 * parser that reads February 30 as March 2 is asked.
 */
function isoTime(text) {
  const match = ISO_EXTENDED.exec(text) ?? ISO_BASIC.exec(text);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1, 6).map(Number);
  const second = Number(match[6] ?? 0);
  const offsetHours = Number(match[9] ?? 0);
  const offsetMinutes = Number(match[10] ?? 0);
  // setUTCFullYear: Date.UTC reads a year under 100 as one of the 1900s.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  // The first three digits of the fraction are its milliseconds; any digit
  // after them that is not 0 is a part of a millisecond more.
  const digits = match[7] ?? '';
  const millis = Number(`${digits}000`.slice(0, 3));
  const more = /[1-9]/.test(digits.slice(3));
  const endOfDay = hour === 24 && minute === 0 && second === 0 && millis === 0 && !more;
  if ((hour > 23 && !endOfDay) || minute > 59 || second > 59 || offsetHours > 23 || offsetMinutes > 59) return null;
  const offset = (match[8] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  // Whole numbers only, so nothing is rounded away.
  const whole = date.getTime() + ((hour * 60 + minute) * 60 + second) * 1000 - offset + millis;
  return { whole, fraction: more ? 0.5 : 0 };
}

/**
 * The same, for a number of seconds since the epoch; null outside the range
 * of a date. A number carries what a double can: a part of a millisecond
 * too small for the product to hold is not seen.
 */
function secondsTime(seconds) {
  const ms = seconds * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return { whole: Math.floor(ms), fraction: ms - Math.floor(ms) };
}

/**
 * A window from the amount its answer gives, `{ usedPercent }` or
 * `{ remainingFraction }`, kept beside the percentage left so the floor is
 * compared with what the CLI said (`lowWindow`), and the reset it names: its
 * ISO time when it is ahead. No reset named, or the epoch itself, is no
 * reset, and the window counts as it is. Any other time that is not ahead
 * means the window has refilled since the amount was measured: such a window
 * is not one (null), and neither is one whose reset is no readable time, nor
 * an amount outside its range.
 */
function windowOf(window, amount, reset, now) {
  const remainingPercent = 'usedPercent' in amount ? leftOfUsed(amount.usedPercent) : leftOfFraction(amount.remainingFraction);
  if (remainingPercent === null) return null;
  const unreset = { window, remainingPercent, resetAt: null, ...amount };
  // No reset named: the window counts as it is.
  if (reset === undefined || reset === null) return unreset;
  const time = typeof reset === 'number' ? secondsTime(reset) : typeof reset === 'string' ? isoTime(reset) : null;
  // A reset that is no time that is read (unreadable, not a real date, or
  // outside the range of one) leaves it unknown whether the amount still
  // holds: not a window.
  if (!time) return null;
  if (time.whole === 0 && time.fraction === 0) return unreset;
  const ahead = time.whole > now || (time.whole === now && time.fraction > 0);
  // Recorded to the millisecond, rounded up: never a time before the reset.
  return ahead ? { ...unreset, resetAt: new Date(time.whole + (time.fraction > 0 ? 1 : 0)).toISOString() } : null;
}

/**
 * Whether a window is under the floor, in the unit its CLI gave: a fraction
 * left against the floor as a fraction, a share used against what the floor
 * leaves of the whole. A window that carries only a percentage (a test's) is
 * compared on it.
 */
function lowWindow(entry, floorPercent) {
  if (!isObject(entry)) return false;
  if (finite(entry.remainingFraction)) return entry.remainingFraction < floorPercent / 100;
  if (finite(entry.usedPercent)) return entry.usedPercent > 100 - floorPercent;
  return finite(entry.remainingPercent) && entry.remainingPercent < floorPercent;
}

/**
 * One reading from the windows that apply: the window with the least left
 * decides. Null when no window could be read.
 */
function reading(windows) {
  const usable = windows.filter(Boolean);
  return usable.length ? { ...leastLeft(usable), windows: usable } : null;
}

/**
 * Whether `a` has less left than `b`, in the unit both were given in when it
 * is the same one (the windows of one answer always are): two fractions, or
 * two shares used, are compared as they are, never as percentages.
 */
function lessLeft(a, b) {
  if (finite(a.remainingFraction) && finite(b.remainingFraction)) return a.remainingFraction < b.remainingFraction;
  if (finite(a.usedPercent) && finite(b.usedPercent)) return a.usedPercent > b.usedPercent;
  return a.remainingPercent < b.remainingPercent;
}
const leastLeft = (windows) => windows.reduce((least, entry) => (lessLeft(entry, least) ? entry : least));

/**
 * A reading as of `now`: a window whose reported reset has passed has been
 * refilled, and is not counted. Null when no window remains.
 */
export function currentAllowance(value, now = Date.now()) {
  if (!isObject(value) || !Array.isArray(value.windows)) return null;
  const live = value.windows.filter((entry) => isObject(entry) && finite(entry.remainingPercent)
    && (entry.resetAt === null || entry.resetAt === undefined || Date.parse(entry.resetAt) > now));
  return live.length ? { ...leastLeft(live), windows: live } : null;
}

const ANTIGRAVITY_WINDOWS = Object.freeze({ '5h': '5-hour', weekly: 'weekly' });

/**
 * The model names a group's description lists, in the one form the CLI
 * writes ("Models within this group: A, B"), each compared whole, word for
 * word: a model is never matched by a longer or a shorter name that contains
 * it, nor by one whose words differ. A description under any other heading
 * lists no model.
 */
function groupModels(group) {
  const description = typeof group.description === 'string' ? group.description : '';
  const colon = description.indexOf(':');
  if (colon < 0 || words(description.slice(0, colon)) !== 'models within this group') return new Set();
  return new Set(description.slice(colon + 1).split(',').map(words).filter(Boolean));
}

/**
 * From `agy usage --json`: the windows of every group whose description
 * lists one of the review's models by name. A model no group lists gives no
 * reading.
 */
export function antigravityAllowance(status, { models = [], now = Date.now() } = {}) {
  const groups = status?.command?.data?.groups;
  // Only the usage command's own answer: another SUCCESS answer is not one.
  if (status?.status !== 'SUCCESS' || status.command?.name !== 'usage' || !Array.isArray(groups)) return null;
  const wanted = models.map(words).filter(Boolean);
  const windows = [];
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue;
    const listed = groupModels(group);
    if (!wanted.some((model) => listed.has(model))) continue;
    for (const bucket of group.buckets) {
      // Only the weekly and 5-hour buckets, named by that very string:
      // another kind, or another type of name, is not read.
      if (!isObject(bucket) || typeof bucket.window !== 'string' || !Object.hasOwn(ANTIGRAVITY_WINDOWS, bucket.window)) continue;
      windows.push(windowOf(ANTIGRAVITY_WINDOWS[bucket.window], { remainingFraction: bucket.remaining_fraction }, bucket.reset_time, now));
    }
  }
  return reading(windows);
}

/**
 * From Claude Code's `get_usage` answer: the 5-hour and weekly windows, which
 * apply to every model. A week scoped to one model is not read: its display
 * name cannot be matched to a configured identifier or alias for certain.
 */
export function claudeAllowance(response, { now = Date.now() } = {}) {
  const limits = response?.rate_limits;
  if (response?.rate_limits_available !== true || !isObject(limits)) return null;
  const windows = [];
  for (const [window, entry] of [['5-hour', limits.five_hour], ['weekly', limits.seven_day]]) {
    if (isObject(entry)) windows.push(windowOf(window, { usedPercent: entry.utilization }, entry.resets_at, now));
  }
  return reading(windows);
}

const codexWindow = (minutes) => (minutes === 300 ? '5-hour' : minutes === 10080 ? 'weekly'
  : Number.isFinite(minutes) && minutes > 0 ? `${Math.round(minutes)}-minute` : 'quota');

/**
 * From Codex's `account/rateLimits/read` answer: the windows of its general
 * limit, the one named `codex` (or not named). A limit under another name
 * is scoped to something else and is not read.
 */
export function codexAllowance(result, { now = Date.now() } = {}) {
  const limits = result?.rateLimits;
  if (!isObject(limits)) return null;
  if (limits.limitId !== undefined && limits.limitId !== null && limits.limitId !== 'codex') return null;
  const windows = [];
  for (const key of ['primary', 'secondary']) {
    const entry = limits[key];
    if (!isObject(entry)) continue;
    windows.push(windowOf(codexWindow(entry.windowDurationMins), { usedPercent: entry.usedPercent }, entry.resetsAt, now));
  }
  return reading(windows);
}

/** A project's floor (`allowanceFloorPercent`), or the engine's. */
export function allowanceFloor(config = {}) {
  return Number.isInteger(config?.allowanceFloorPercent) ? config.allowanceFloorPercent : LIMITS.allowanceFloorPercent;
}

/** The models a provider's roles can request, by provider: what Antigravity's model groups are matched against. */
export function allowanceModels(config = {}) {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider, [...new Set(providerProfiles(provider, config).map((profile) => profile.model))]]));
}

/**
 * Below the floor: one of its windows is (`lowWindow`). No reading, or a
 * floor of 0, is never low.
 */
export function isLowAllowance(value, floorPercent = LIMITS.allowanceFloorPercent) {
  if (!isObject(value) || !(floorPercent > 0)) return false;
  const windows = Array.isArray(value.windows) && value.windows.length ? value.windows : [value];
  return windows.some((entry) => lowWindow(entry, floorPercent));
}

/**
 * The window a reading is cited by, in every message and record. For a
 * reading under the floor, the window that is under it, in its own unit,
 * with the least left: the one the choice was made on, whatever the
 * percentages say, with a percentage that is under the floor too. Otherwise
 * the window with the least left.
 */
export function citedWindow(value, floorPercent = 0) {
  if (!isObject(value)) return null;
  const windows = Array.isArray(value.windows) && value.windows.length ? value.windows : [value];
  const low = floorPercent > 0 ? windows.filter((entry) => lowWindow(entry, floorPercent)) : [];
  if (!low.length) return leastLeft(windows);
  const cited = leastLeft(low);
  // Under the floor in its own unit, so its percentage is recorded and shown
  // under it as well: a fraction a hair below the floor may convert to the
  // floor itself. A billionth of a percent under it is under it at the
  // precision text shows.
  const justUnder = floorPercent - 1e-9;
  return { ...cited, remainingPercent: Math.min(cited.remainingPercent, justUnder) };
}

/**
 * "4% of its weekly allowance left (resets 2026-01-02T03:04:05.000Z)". With
 * the floor a window is under, the percentage shown is under it too: a
 * fraction a hair below the floor may convert to the floor itself.
 */
export function describeAllowance(value, { below } = {}) {
  const percent = below > 0 && lowWindow(value, below) ? Math.min(shown(value.remainingPercent), shown(below - 0.1)) : shown(value.remainingPercent);
  return `${percent}% of its ${value.window} allowance left${value.resetAt ? ` (resets ${value.resetAt})` : ''}`;
}

/**
 * The providers a review leaves out because their allowance is low. All of
 * them, or none: they are left out only when the providers that are not low
 * still give the review a provider other than the author's own family (any
 * provider, for a person's change), under `auto`; under `both` two providers
 * must remain as well. So a low provider is used rather than leave the
 * author's own family to review alone, or no provider at all, and an
 * explicit provider or subset is never left out. Only a change whose review
 * is routed by the author's family is affected: for any other author label
 * (one that is no review provider, whose reviewer the charter names) no
 * provider is left out. A provider left out is, for the review's plan, a
 * provider that is not available. `keep` names low providers that stay in
 * the review whatever the others do (one the review already switched
 * accounts for): they are never left out, and, being low, they neither are
 * the provider that lets another one be left out nor count as one of the
 * two that `both` needs.
 */
export function leaveOutLowAllowance(mode, selected = [], low = [], { author = null, keep = [] } = {}) {
  const notLow = selected.filter((provider) => !low.includes(provider));
  const out = selected.filter((provider) => low.includes(provider) && !keep.includes(provider));
  const remaining = selected.filter((provider) => !out.includes(provider));
  const routedByFamily = PROVIDERS.includes(author) || author === 'human';
  const independent = routedByFamily && notLow.some((provider) => provider !== author);
  // Under `both` two providers that are not low must remain: one kept low
  // does not count towards them.
  const allowed = mode === 'auto' ? independent : mode === 'both' ? independent && notLow.length >= 2 : false;
  return out.length && allowed ? { selected: remaining, leftOut: out } : { selected, leftOut: [] };
}

/**
 * The record of a provider left out for its allowance, in the shape of a
 * provider hold so the review's evidence names it the same way. It is never
 * written to disk and holds nothing: the next review reads the allowance
 * again, so it has the reset the CLI reported (or null) and no retry time.
 */
export function lowAllowanceRecord(value, floorPercent, { now = Date.now() } = {}) {
  return {
    reason: LOW_ALLOWANCE,
    since: new Date(now).toISOString(),
    resetAt: value.resetAt ?? null,
    retryAfter: null,
    message: `${describeAllowance({ ...value, resetAt: null }, { below: floorPercent })}, below the ${floorPercent}% floor`,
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

/**
 * The readings as of one instant, taken once every probe has answered:
 * `currentAllowance` of each, so a window that refilled while the probes ran
 * decides nothing.
 */
export function currentReadings(readings, now = Date.now()) {
  const fresh = (values) => Object.fromEntries(Object.entries(isObject(values) ? values : {})
    .map(([key, value]) => [key, value ? currentAllowance(value, now) : null]));
  return {
    providers: fresh(readings?.providers),
    accounts: Object.fromEntries(Object.entries(isObject(readings?.accounts) ? readings.accounts : {})
      .map(([provider, byLabel]) => [provider, fresh(byLabel)])),
  };
}

/** One line of a text result: what each provider had left, and who was left out. */
export function formatAllowance(evidence) {
  const entries = Object.entries(isObject(evidence?.providers) ? evidence.providers : {});
  if (!entries.length) return '';
  const amount = (entry) => (typeof entry.remainingPercent === 'number'
    ? `${shown(entry.remainingPercent)}% (${entry.window}${entry.resetAt ? `, resets ${entry.resetAt}` : ''})`
    : 'not read');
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

function jsonLines(stdout, { growing = false } = {}) {
  const messages = [];
  const text = typeof stdout === 'string' ? stdout : '';
  // While the process still writes, whole lines only: what follows the last
  // line end may still be growing.
  const complete = growing ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
  for (const raw of complete.split(/\r?\n/)) {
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

/**
 * Codex's answer to the rate-limit request among its whole output lines: its
 * result, null for an error (alone or beside a result), or undefined while
 * none came. An answer is a message with that request's number and a result
 * or an error; one with neither is not one. `growing`: the process is still
 * writing, and a line without its end is not read yet.
 */
export function codexRateLimitsAnswer(stdout, { growing = false } = {}) {
  const answer = jsonLines(stdout, { growing }).find((message) => message.id === CODEX_REQUEST_ID && !('method' in message)
    && ('result' in message || 'error' in message));
  if (!answer) return undefined;
  return isObject(answer.result) && !('error' in answer) ? answer.result : null;
}

/** How a provider's program is found: on PATH, or by its bare name for an injected runner (tests). */
export function programResolver(run = runProcess) {
  return run === runProcess ? resolveExecutable : async (name) => name;
}

/**
 * A resolver that searches once per program name, for a caller that runs
 * more than one detection: each asks only for the providers it probes, and
 * a second request for one is answered from the first.
 */
export function resolveOnce(resolve) {
  const found = new Map();
  return (name, options) => {
    if (!found.has(name)) found.set(name, Promise.resolve().then(() => resolve(name, options)));
    return found.get(name);
  };
}

/**
 * A provider's program as a provider detection starts it: the file its name
 * leads to on PATH alone (no package manager's folder), by its own absolute
 * path with every link followed, a file the user may execute, never a file
 * in `cwd` (Windows looks in the working directory first, and that directory
 * is a checkout), or null when PATH has none. A Windows app execution alias
 * is not taken: its target cannot be read, so it is no file that was checked. An injected
 * runner (tests) is given the bare name.
 */
export async function providerProgram(provider, { run = runProcess, env = process.env, cwd, resolve, platform = process.platform } = {}) {
  const find = resolve ?? programResolver(run);
  // The search path as the system reads it: PATH, whatever its letter case
  // on Windows, and that exact name elsewhere.
  // On Windows a program is a .com or .exe file, as a process started
  // without a shell finds it, whatever PATHEXT lists.
  const search = { PATH: getEnvValue(env, 'PATH', { platform }) ?? '', ...(platform === 'win32' ? { PATHEXT: '.COM;.EXE' } : {}) };
  // The file itself, not a link to it: what was checked is what is started.
  return find(providerCommand(provider), { env: search, exclude: [cwd], managed: false, executable: true, canonical: true, platform });
}

/**
 * One provider's allowance as its own CLI reports it, under the login `env`
 * selects, or null when it cannot be read. `cwd` is the directory the
 * sign-in probe ran in, and `program` the program it started (resolved here
 * when the caller has none). `usageStatus` is an `agy usage --json` answer
 * already at hand (the sign-in probe's). Only a process tree whose cleanup
 * could not be verified is raised, as for any provider process.
 */
export async function readAllowance(provider, {
  run = runProcess, env = process.env, models = [], usageStatus, now: fixedNow, cwd, resolve, program: given,
} = {}) {
  // Read once the CLI has answered: a window that reset meanwhile is not counted.
  const clock = () => fixedNow ?? Date.now();
  const bounds = {
    cwd, timeoutMs: LIMITS.allowanceProbeTimeoutMs, maxOutputBytes: LIMITS.allowanceProbeOutputBytes, allowFailure: true,
  };
  try {
    if (provider === 'antigravity' && usageStatus !== undefined) return antigravityAllowance(usageStatus, { models, now: clock() });
    if (!PROVIDERS.includes(provider)) return null;
    const program = given ?? await providerProgram(provider, { run, env, cwd, resolve });
    if (!program) return null;
    if (provider === 'antigravity') {
      const result = await run(program, ['usage', '--json'], { ...bounds, env: antigravityEnvironment(env) });
      return result.code === 0 ? antigravityAllowance(JSON.parse(result.stdout), { models, now: clock() }) : null;
    }
    if (provider === 'claude') {
      const result = await run(program, [...CLAUDE_USAGE_ARGS], { ...bounds, env, input: CLAUDE_USAGE_INPUT });
      return result.code === 0 ? claudeAllowance(claudeUsageResponse(result.stdout), { now: clock() }) : null;
    }
    if (provider === 'codex') {
      const result = await run(program, [...CODEX_USAGE_ARGS], {
        ...bounds,
        env,
        input: CODEX_USAGE_INPUT,
        // The server stops at the end of its input: it is kept open until it answers.
        endInputWhen: (stdout) => codexRateLimitsAnswer(stdout, { growing: true }) !== undefined,
      });
      return result.code === 0 ? codexAllowance(codexRateLimitsAnswer(result.stdout), { now: clock() }) : null;
    }
  } catch (error) {
    if (processTreeCleanupFailureCode(error)) throw error;
  }
  return null;
}
