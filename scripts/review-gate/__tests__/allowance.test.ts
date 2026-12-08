import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CLAUDE_USAGE_ARGS,
  CLAUDE_USAGE_INPUT,
  CODEX_USAGE_ARGS,
  CODEX_USAGE_INPUT,
  allowanceFloor,
  allowanceModels,
  antigravityAllowance,
  citedWindow,
  claudeAllowance,
  claudeUsageResponse,
  codexAllowance,
  codexRateLimitsAnswer,
  currentAllowance,
  currentReadings,
  describeAllowance,
  formatAllowance,
  isLowAllowance,
  leaveOutLowAllowance,
  lowAllowanceRecord,
  providerProgram,
  readAllowance,
  resolveOnce,
  subscriptionAllowance,
} from '../allowance.mjs';
import { normalizeConfig } from '../config.mjs';
import { LIMITS } from '../constants.mjs';
import { reviewPolicySnapshot } from '../context.mjs';
import { formatGateResult, runGate } from '../gate.mjs';
import { renderGateComment } from '../github.mjs';
import { gateStatus, providerAllowances, verifyPrerequisites } from '../install.mjs';
import { runProcess } from '../process.mjs';
import { ensureState, readReport } from '../storage.mjs';
import { resolveExecutable } from '../toolLanes.mjs';
import { detectSubscriptions, probeAccountSignIns } from '../subscriptions.mjs';
import { ProviderUsageLimitError, formatProviderFallback, readProviderHolds } from '../usageLimits.mjs';

// Real repositories and Git worktrees: Windows needs more than the default.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const now = Date.parse('2026-11-06T12:00:00.000Z');
const DAY = 24 * 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** `agy usage --json`, as the CLI prints it for a signed-in account. */
const agyUsage = (weekly = 0.16, session = 1) => ({
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t16%',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: weekly, reset_time: iso(now + 4 * DAY) },
            { id: 'gemini-5h', window: '5h', remaining_fraction: session, reset_time: iso(now + 3_600_000) },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.02, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
});

/** Claude Code's answer to `get_usage`. */
const claudeUsage = (weeklyUsed = 29, extra: Record<string, unknown> = {}) => ({
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: { utilization: weeklyUsed, resets_at: iso(now + 5 * DAY) },
    limits: [
      { kind: 'weekly_all', percent: weeklyUsed, resets_at: iso(now + 5 * DAY), scope: null },
      { kind: 'weekly_scoped', percent: 97, resets_at: iso(now + 2 * DAY), scope: { model: { display_name: 'Opus' } } },
    ],
    ...extra,
  },
});

/** Codex's answer to `account/rateLimits/read`. */
const codexUsage = (weeklyUsed = 4) => ({
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: (now + 3_600_000) / 1000 },
    secondary: { usedPercent: weeklyUsed, windowDurationMins: 10080, resetsAt: (now + 2 * DAY) / 1000 },
  },
});

const claudeOutput = (response: unknown) => `${JSON.stringify({ type: 'system', subtype: 'init' })}\n${JSON.stringify({
  type: 'control_response', response: { subtype: 'success', request_id: 'rove-sentinel-usage', response },
})}\n`;
const codexOutput = (result: unknown) => `${JSON.stringify({ id: 0, result: { userAgent: 'x' } })}\n${JSON.stringify({ method: 'remoteControl/status/changed', params: {} })}\n${JSON.stringify({ id: 1, result })}\n`;

describe('an allowance read from a provider CLI answer', () => {
  it('reads the Antigravity windows of the group that names the review model', () => {
    const left = antigravityAllowance(agyUsage(), { models: ['gemini-4-neon'], now });
    // Each window carries the amount as the CLI gave it, beside the percentage.
    expect(left).toEqual({
      window: 'weekly', remainingPercent: 16, resetAt: iso(now + 4 * DAY), remainingFraction: 0.16,
      windows: [
        { window: 'weekly', remainingPercent: 16, resetAt: iso(now + 4 * DAY), remainingFraction: 0.16 },
        { window: '5-hour', remainingPercent: 100, resetAt: iso(now + 3_600_000), remainingFraction: 1 },
      ],
    });
    // The window with the least left decides, whichever it is.
    expect(antigravityAllowance(agyUsage(0.9, 0.03), { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', remainingPercent: 3 });
    // Another group's allowance says nothing about this model; a reset that is not ahead is not a reset.
    expect(antigravityAllowance(agyUsage(), { models: ['claude-opus-5-5'], now })).toEqual({
      window: 'weekly', remainingPercent: 2, resetAt: null, remainingFraction: 0.02,
      windows: [{ window: 'weekly', remainingPercent: 2, resetAt: null, remainingFraction: 0.02 }],
    });
  });

  it('gives no reading for a model no group names, or an answer that is not the usage report', () => {
    expect(antigravityAllowance(agyUsage(), { models: ['some-other-model'], now })).toBeNull();
    expect(antigravityAllowance(agyUsage(), { models: [], now })).toBeNull();
    expect(antigravityAllowance({ ...agyUsage(), status: 'ERROR' }, { models: ['gemini-4-neon'], now })).toBeNull();
    expect(antigravityAllowance({ status: 'SUCCESS', response: 'signed in' }, { models: ['gemini-4-neon'], now })).toBeNull();
    // Another command's SUCCESS answer is not the usage report, whatever it carries.
    const other = agyUsage();
    other.command.name = 'models';
    expect(antigravityAllowance(other, { models: ['gemini-4-neon'], now })).toBeNull();
    expect(antigravityAllowance(null, { models: ['gemini-4-neon'], now })).toBeNull();
    const malformed = agyUsage();
    malformed.command.data.groups[0].buckets = [{ id: 'x', window: 'weekly', remaining_fraction: 'most' as unknown as number, reset_time: 'soon' }];
    expect(antigravityAllowance(malformed, { models: ['gemini-4-neon'], now })).toBeNull();
  });

  it('matches a model by its whole listed name, never by a longer or shorter one', () => {
    // "gemini-4" is not "Gemini 4 Neon", and "gemini-4-neon-preview" is not either.
    expect(antigravityAllowance(agyUsage(), { models: ['gemini-4'], now })).toBeNull();
    expect(antigravityAllowance(agyUsage(), { models: ['gemini-4-neon-preview'], now })).toBeNull();
    expect(antigravityAllowance(agyUsage(), { models: ['neon'], now })).toBeNull();
    // The words must be the same: joined differently, it is another identifier.
    expect(antigravityAllowance(agyUsage(), { models: ['gemini-4neon'], now })).toBeNull();
    expect(antigravityAllowance(agyUsage(), { models: ['gemini4neon'], now })).toBeNull();
    expect(antigravityAllowance(agyUsage(), { models: ['Gemini_4.Neon'], now })).toMatchObject({ remainingPercent: 16 });
    expect(antigravityAllowance(agyUsage(), { models: ['gemini-4-carbon'], now })).toMatchObject({ remainingPercent: 16 });
    // A group that lists no model names says nothing about any model, and neither
    // does a description under another heading than the one the CLI writes.
    const unlisted = agyUsage();
    for (const description of ['', 'Gemini 4 Neon, Gemini 4 Carbon', 'Not available for: Gemini 4 Neon', 'Models: Gemini 4 Neon']) {
      unlisted.command.data.groups[0].description = description;
      expect([description, antigravityAllowance(unlisted, { models: ['gemini-4-neon'], now })]).toEqual([description, null]);
    }
    unlisted.command.data.groups[0].description = 'MODELS  within this group : Gemini 4 Neon';
    expect(antigravityAllowance(unlisted, { models: ['gemini-4-neon'], now })).toMatchObject({ remainingPercent: 16 });
    // Every letter of a name counts, of any script: a name with one more is another model.
    const lettered = agyUsage();
    lettered.command.data.groups[0].description = 'Models within this group: Gemini 4 Neon \u03b2, Gemini 4 Neon\u00e9';
    expect(antigravityAllowance(lettered, { models: ['gemini-4-neon'], now })).toBeNull();
    expect(antigravityAllowance(lettered, { models: ['gemini-4-neon-\u03b2'], now })).toMatchObject({ remainingPercent: 16 });
    // Nothing but the encoding of an accent is folded: a superscript digit is not the digit,
    // and a full-width letter is not the letter.
    for (const other of ['Gemini ⁴ Neon', 'Gemini 4 Ｎeon', 'Gemini ４ Neon']) {
      lettered.command.data.groups[0].description = `Models within this group: ${other}`;
      expect([other, antigravityAllowance(lettered, { models: ['gemini-4-neon'], now })]).toEqual([other, null]);
    }
    // An accent counts too, however it is encoded: as one letter, or as a letter and a mark after it.
    for (const accented of ['Gemini 4 Neo\u0144', 'Gemini 4 Neon\u0301']) {
      lettered.command.data.groups[0].description = `Models within this group: ${accented}`;
      expect(antigravityAllowance(lettered, { models: ['gemini-4-neon'], now })).toBeNull();
      expect(antigravityAllowance(lettered, { models: ['gemini-4-neo\u0144'], now })).toMatchObject({ remainingPercent: 16 });
      expect(antigravityAllowance(lettered, { models: ['gemini-4-neon\u0301'], now })).toMatchObject({ remainingPercent: 16 });
    }
  });

  it('takes no amount outside its range for a reading, and never rounds one up', () => {
    // A fraction is from 0 to 1; a use is 0 or more, and past 100 the window is spent.
    for (const fraction of [-0.2, 1.7, Number.NaN, Infinity]) {
      expect(antigravityAllowance(agyUsage(fraction, fraction), { models: ['gemini-4-neon'], now })).toBeNull();
    }
    expect(antigravityAllowance(agyUsage(-1, 0.4), { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', remainingPercent: 40 });
    expect(claudeAllowance(claudeUsage(-5), { now })).toBeNull();
    expect(claudeAllowance(claudeUsage(130), { now })).toMatchObject({ remainingPercent: 0 });
    expect(codexAllowance(codexUsage(-1), { now })).toMatchObject({ window: '5-hour', windows: [expect.objectContaining({ window: '5-hour' })] });
    expect(codexAllowance({ rateLimits: { primary: { usedPercent: -3, windowDurationMins: 300 } } }, { now })).toBeNull();
    // An amount is compared exactly as given: just under a floor of 10 it is
    // under it, however close, and text never shows it as having reached it.
    for (const used of [90.04, 90.000001, 90.00000000005, 90.0000000000001]) {
      const justUnder = claudeAllowance(claudeUsage(used), { now });
      expect(justUnder.remainingPercent).toBe(100 - used);
      expect(justUnder.remainingPercent).toBeLessThan(10);
      expect(isLowAllowance(justUnder, 10)).toBe(true);
      // Cited as a window under the floor, it is shown under it.
      expect(describeAllowance(citedWindow(justUnder, 10), { below: 10 })).toMatch(/^9\.9% of its weekly allowance left/);
    }
    // Text shows a tenth, rounded down, of the amount and not of its binary noise.
    expect(describeAllowance({ window: 'weekly', remainingPercent: 0.29 * 100, resetAt: null })).toBe('29% of its weekly allowance left');
    expect(describeAllowance({ window: 'weekly', remainingPercent: 12.39, resetAt: null })).toBe('12.3% of its weekly allowance left');
    expect(isLowAllowance(claudeAllowance(claudeUsage(90), { now }), 10)).toBe(false);
    expect(antigravityAllowance(agyUsage(0.165), { models: ['gemini-4-neon'], now }).remainingPercent).toBe(0.165 * 100);
    // An amount equal to the floor is not under it, whatever its percentage is in binary:
    // 0.29 of a window is 28.999999999999996 percent, and is not below a floor of 29.
    const atFloor = antigravityAllowance(agyUsage(0.29), { models: ['gemini-4-neon'], now });
    expect(atFloor.remainingPercent).toBeLessThan(29);
    expect(atFloor).toMatchObject({ remainingFraction: 0.29 });
    expect(isLowAllowance(atFloor, 29)).toBe(false);
    expect(isLowAllowance(atFloor, 30)).toBe(true);
    expect(isLowAllowance(antigravityAllowance(agyUsage(0.2899999), { models: ['gemini-4-neon'], now }), 29)).toBe(true);
    for (const floor of [1, 7, 10, 29, 57, 58, 90]) {
      expect(isLowAllowance(antigravityAllowance(agyUsage(floor / 100), { models: ['gemini-4-neon'], now }), floor)).toBe(false);
      expect(isLowAllowance(claudeAllowance(claudeUsage(100 - floor), { now }), floor)).toBe(false);
      expect(isLowAllowance(claudeAllowance(claudeUsage(100 - floor + 1e-9), { now }), floor)).toBe(true);
      expect(isLowAllowance(codexAllowance({ rateLimits: { primary: { usedPercent: 100 - floor, windowDurationMins: 300 } } }, { now }), floor)).toBe(false);
    }
    // A reading under the floor is cited by the window that is under it, in its own unit,
    // whatever the converted percentages say, and never shown as having reached the floor.
    const hair = 0.09999999999999999;
    expect(hair).toBeLessThan(0.1);
    const tied = antigravityAllowance(agyUsage(0.1, hair), { models: ['gemini-4-neon'], now });
    expect(isLowAllowance(tied, 10)).toBe(true);
    expect(citedWindow(tied, 10)).toMatchObject({ window: '5-hour', remainingFraction: hair, resetAt: iso(now + 3_600_000) });
    // Its recorded percentage is under the floor too, so no line shows the floor for it.
    expect(citedWindow(tied, 10).remainingPercent).toBeLessThan(10);
    expect(formatAllowance({ floorPercent: 10, providers: { antigravity: { ...citedWindow(tied, 10), leftOut: true } } }))
      .toBe(`Allowance left (floor 10%): antigravity 9.9% (5-hour, resets ${iso(now + 3_600_000)}), left out.`);
    // Two windows under the floor whose percentages are the very same number: the one
    // with less left in the CLI's own unit is cited, whichever comes first.
    const below = (value: number) => { const view = new DataView(new ArrayBuffer(8)); view.setFloat64(0, value); view.setBigUint64(0, view.getBigUint64(0) - 1n); return view.getFloat64(0); };
    let larger = below(0.1);
    while (larger * 100 !== below(larger) * 100) larger = below(larger);
    const smaller = below(larger);
    expect(smaller).toBeLessThan(larger);
    expect(larger).toBeLessThan(0.1);
    expect(smaller * 100).toBe(larger * 100);
    for (const [weekly, session, cited] of [[larger, smaller, '5-hour'], [smaller, larger, 'weekly']] as Array<[number, number, string]>) {
      const equal = antigravityAllowance(agyUsage(weekly, session), { models: ['gemini-4-neon'], now });
      expect(equal.windows[0].remainingPercent).toBe(equal.windows[1].remainingPercent);
      expect(citedWindow(equal, 10)).toMatchObject({ window: cited, remainingFraction: smaller });
    }
    expect(citedWindow(claudeAllowance(claudeUsage(95, { five_hour: { utilization: 95.00000000000001, resets_at: iso(now + 60_000) } }), { now }), 10))
      .toMatchObject({ window: '5-hour' });
    expect(describeAllowance(citedWindow(tied, 10), { below: 10 })).toBe(`9.9% of its 5-hour allowance left (resets ${iso(now + 3_600_000)})`);
    expect(lowAllowanceRecord(citedWindow(tied, 10), 10, { now })).toMatchObject({ resetAt: iso(now + 3_600_000), message: '9.9% of its 5-hour allowance left, below the 10% floor' });
    // Not low at this floor: the window with the least left, as before.
    expect(citedWindow(tied, 5)).toMatchObject({ window: tied.window });
    expect(citedWindow(tied)).toMatchObject({ window: tied.window });
    expect(citedWindow(null, 10)).toBeNull();
    expect(describeAllowance({ window: 'weekly', remainingPercent: 12.34, resetAt: null }, { below: 10 })).toBe('12.3% of its weekly allowance left');
    // Low when any window is, whichever is reported as having the least left.
    expect(isLowAllowance({ window: 'weekly', remainingPercent: 50, windows: [{ window: 'weekly', remainingPercent: 50 }, { window: '5-hour', usedPercent: 95, remainingPercent: 5 }] }, 10)).toBe(true);
    expect(isLowAllowance({ window: 'weekly', remainingPercent: 5, resetAt: null }, 10)).toBe(true);
    // The window with the least left is chosen on the exact amounts: here the 5-hour one, by a hair.
    expect(antigravityAllowance(agyUsage(0.1000001, 0.1), { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour' });
    expect(antigravityAllowance(agyUsage(0.1, 0.1000001), { models: ['gemini-4-neon'], now })).toMatchObject({ window: 'weekly' });
  });

  it('reads only the weekly and 5-hour buckets of Antigravity, and none that has refilled', () => {
    const other = agyUsage(0.6, 0.7);
    other.command.data.groups[0].buckets.push({ id: 'gemini-monthly', window: 'monthly', remaining_fraction: 0.01, reset_time: iso(now + 20 * DAY) });
    other.command.data.groups[0].buckets.push({ id: 'unnamed', remaining_fraction: 0.02, reset_time: iso(now + DAY) } as never);
    // A name that is not the string itself is not that window, whatever it converts to.
    other.command.data.groups[0].buckets.push({ id: 'list', window: ['weekly'], remaining_fraction: 0.001, reset_time: iso(now + DAY) } as never);
    other.command.data.groups[0].buckets.push({ id: 'proto', window: 'constructor', remaining_fraction: 0.001, reset_time: iso(now + DAY) } as never);
    expect(antigravityAllowance(other, { models: ['gemini-4-neon'], now })).toMatchObject({
      window: 'weekly', remainingPercent: 60, windows: [{ window: 'weekly' }, { window: '5-hour' }],
    });
    // Its reset passed before it was read: the amount is of a window that has refilled.
    const stale = agyUsage(0.01, 0.5);
    stale.command.data.groups[0].buckets[0].reset_time = iso(now - 60_000);
    expect(antigravityAllowance(stale, { models: ['gemini-4-neon'], now })).toEqual({
      window: '5-hour', remainingPercent: 50, resetAt: iso(now + 3_600_000), remainingFraction: 0.5,
      windows: [{ window: '5-hour', remainingPercent: 50, resetAt: iso(now + 3_600_000), remainingFraction: 0.5 }],
    });
    stale.command.data.groups[0].buckets[1].reset_time = iso(now);
    expect(antigravityAllowance(stale, { models: ['gemini-4-neon'], now })).toBeNull();
    expect(claudeAllowance(claudeUsage(99, { seven_day: { utilization: 99, resets_at: iso(now - 1000) } }), { now })).toBeNull();
    expect(codexAllowance({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: (now - 1000) / 1000 }, secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: (now + DAY) / 1000 } } }, { now }))
      .toMatchObject({ window: 'weekly', remainingPercent: 80, windows: [{ window: 'weekly' }] });
    // An ISO 8601 calendar date and time with a zone, in the extended or the basic format, names
    // the same instant in each of the forms that are read. Other forms are in the list further down.
    const ahead = new Date(now).getUTCFullYear() + 1;
    const instant = Date.UTC(ahead, 2, 5, 10, 30, 0);
    for (const written of [`${ahead}-03-05T10:30:00Z`, `${ahead}-03-05T10:30Z`, `${ahead}-03-05T10:30:00.000000Z`, `${ahead}-03-05T12:30:00+02:00`,
      `${ahead}-03-05T12:30+0200`, `${ahead}-03-05T12:30:00+02`, `${ahead}-03-05T05:00:00-05:30`, `${ahead}-03-05T10:30:00+00:00`,
      // The basic format, a decimal comma, and 24:00 as the end of the day before.
      `${ahead}0305T103000Z`, `${ahead}0305T1030Z`, `${ahead}0305T123000+0200`, `${ahead}0305T123000,000+02`, `${ahead}-03-05T10:30:00,0Z`,
      `${ahead}-03-04T24:00:00-10:30`, `${ahead}0304T2400-1030`]) {
      const named = agyUsage(0.5, 0.6);
      named.command.data.groups[0].buckets[0].reset_time = written;
      expect([written, antigravityAllowance(named, { models: ['gemini-4-neon'], now }).resetAt]).toEqual([written, new Date(instant).toISOString()]);
    }
    const leap = agyUsage(0.5, 0.6);
    leap.command.data.groups[0].buckets[0].reset_time = '2028-02-29T00:00:00.123456+00:00';
    // Recorded to the millisecond, rounded up: never a time before the reset.
    expect(antigravityAllowance(leap, { models: ['gemini-4-neon'], now }).resetAt).toBe('2028-02-29T00:00:00.124Z');
    // A reset a fraction of a millisecond ahead is ahead, when it is read and when the review chooses.
    for (const soon of [(now + 0.5) / 1000, new Date(now).toISOString().replace('Z', '5Z'), new Date(now).toISOString().replace(/\.(\d{3})Z$/, ',$10001+00:00')]) {
      const close = agyUsage(0.01, 0.5);
      close.command.data.groups[0].buckets[0].reset_time = soon as never;
      const read = antigravityAllowance(close, { models: ['gemini-4-neon'], now });
      expect(read).toMatchObject({ window: 'weekly', remainingPercent: 1, resetAt: iso(now + 1) });
      expect(currentAllowance(read, now)).toMatchObject({ window: 'weekly' });
      expect(currentAllowance(read, now + 1)).toMatchObject({ window: '5-hour' });
    }
    // The fraction is read digit by digit: however long, it is never rounded
    // into another millisecond, another second, or away.
    const second = new Date(now).toISOString().slice(0, 19);
    for (const [written, recorded] of [
      [`${second}.9999999999999999999999Z`, now + 1000],
      [`${second}.99999999999999999999999999999999Z`, now + 1000],
      [`${second}.0000000000000000000000001Z`, now + 1],
      [`${second}.0009999999999999999999999Z`, now + 1],
      [`${second}.001Z`, now + 1],
      [`${second}.0010000000000000000000001Z`, now + 2],
      [`${second}.5Z`, now + 500],
    ] as Array<[string, number]>) {
      const long = agyUsage(0.01, 0.5);
      long.command.data.groups[0].buckets[0].reset_time = written;
      expect([written, antigravityAllowance(long, { models: ['gemini-4-neon'], now }).resetAt]).toEqual([written, iso(recorded)]);
    }
    const longEpoch = agyUsage(0.01, 0.5);
    longEpoch.command.data.groups[0].buckets[0].reset_time = '1970-01-01T00:00:00.0000000000000000000000000000000000000001Z';
    expect(antigravityAllowance(longEpoch, { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', windows: [{ window: '5-hour' }] });
    longEpoch.command.data.groups[0].buckets[0].reset_time = '1970-01-01T00:00:00.0000000000000000000000000000000000000000Z';
    expect(antigravityAllowance(longEpoch, { models: ['gemini-4-neon'], now })).toMatchObject({ window: 'weekly', resetAt: null });
    const exactlyNow = agyUsage(0.01, 0.5);
    exactlyNow.command.data.groups[0].buckets[0].reset_time = iso(now);
    expect(antigravityAllowance(exactlyNow, { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour' });
    // An instant just after the epoch is not the epoch: it is a reset that has passed.
    for (const justAfter of ['1970-01-01T00:00:00.0001Z', '1970-01-01T00:00:00.000000001+00:00', 0.0000001,
      // The same hair after the epoch behind an offset: nothing of it is rounded away.
      '1970-01-01T02:00:00.00000000000000000001+02:00', '19700101T020000,0000000000000000000001+0200']) {
      const after = agyUsage(0.01, 0.5);
      after.command.data.groups[0].buckets[0].reset_time = justAfter as never;
      expect(antigravityAllowance(after, { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', windows: [{ window: '5-hour' }] });
    }
    for (const epoch of ['1970-01-01T00:00:00Z', '1970-01-01T00:00Z', '1970-01-01T00:00:00.000+00:00', '1970-01-01T02:00:00+02:00', '19700101T000000Z', '1969-12-31T24:00:00Z', 0]) {
      const none = agyUsage(0.01, 0.5);
      none.command.data.groups[0].buckets[0].reset_time = epoch as never;
      expect(antigravityAllowance(none, { models: ['gemini-4-neon'], now })).toMatchObject({ window: 'weekly', remainingPercent: 1, resetAt: null });
    }
    // The epoch itself is no reset: such a window counts as it is. A time before it is a reset that has passed.
    expect(antigravityAllowance(agyUsage(), { models: ['claude-opus-5-5'], now })).toMatchObject({ remainingPercent: 2, resetAt: null });
    const before = agyUsage(0.01, 0.5);
    before.command.data.groups[0].buckets[0].reset_time = '1969-12-31T23:59:00Z';
    expect(antigravityAllowance(before, { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', windows: [{ window: '5-hour' }] });
    expect(codexAllowance({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: -60 } } }, { now })).toBeNull();
    // A reset that is no readable time leaves it unknown whether the amount holds:
    // that window is not one, and the windows beside it still are. A date that
    // is not on the calendar is no time, whatever a lenient parser makes of it.
    const year = new Date(now).getUTCFullYear() + 1;
    for (const unreadable of ['soon', '', 'not-a-date', {}, [], true, Number.NaN, Infinity, 1e30, -1e30, '+275760-09-13T00:00:00.001Z',
      `${year}-02-30T00:00:00Z`, `${year}-13-01T00:00:00Z`, `${year}-04-31T12:00:00Z`, `${year}-01-01T10:61:00Z`,
      // 24:00 is the end of a day; no other time of day reaches 24.
      `${year}-01-01T24:00:01Z`, `${year}-01-01T24:30:00Z`, `${year}-01-01T24:00:00.5Z`, `${year}-01-01T25:00:00Z`,
      `${year}-01-01T10:00:00+24:00`, `${year}-01-01T10:00:00+01:60`, `${year}0230T000000Z`,
      // Not among the forms that are read: a date alone, no zone, a week or an ordinal date, a mixed format.
      `${year}-01-01`, `${year}-01-01T10:00:00`, `${year}-W01-1T10:00:00Z`, `${year}-001T10:00:00Z`, `${year}0101T10:00:00Z`,
      `January 1, ${year}`, `${year}/01/01 10:00`]) {
      const odd = agyUsage(0.01, 0.5);
      odd.command.data.groups[0].buckets[0].reset_time = unreadable as never;
      expect(antigravityAllowance(odd, { models: ['gemini-4-neon'], now })).toMatchObject({ window: '5-hour', remainingPercent: 50, windows: [{ window: '5-hour' }] });
      expect(claudeAllowance(claudeUsage(99, { five_hour: { utilization: 20, resets_at: iso(now + 60_000) }, seven_day: { utilization: 99, resets_at: unreadable } }), { now }))
        .toMatchObject({ window: '5-hour', remainingPercent: 80, windows: [{ window: '5-hour' }] });
      expect(codexAllowance({ rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: unreadable }, secondary: { usedPercent: 20, windowDurationMins: 10080 } } }, { now }))
        .toMatchObject({ window: 'weekly', remainingPercent: 80, windows: [{ window: 'weekly' }] });
    }
  });

  it('counts no window whose reported reset has passed', () => {
    const value = antigravityAllowance(agyUsage(0.04, 0.5), { models: ['gemini-4-neon'], now });
    expect(value).toMatchObject({ window: 'weekly', remainingPercent: 4 });
    expect(currentAllowance(value, now)).toEqual(value);
    // The 5-hour window (50%) resets in an hour, the weekly one (4%) in four days.
    expect(currentAllowance(value, now + 2 * 3_600_000)).toMatchObject({ window: 'weekly', remainingPercent: 4, windows: [{ window: 'weekly' }] });
    const session = antigravityAllowance(agyUsage(0.9, 0.02), { models: ['gemini-4-neon'], now });
    expect(isLowAllowance(session, 10)).toBe(true);
    const later = currentAllowance(session, now + 2 * 3_600_000);
    expect(later).toMatchObject({ window: 'weekly', remainingPercent: 90 });
    expect(isLowAllowance(later, 10)).toBe(false);
    expect(currentAllowance(value, now + 30 * DAY)).toBeNull();
    // A window without a reset is counted as it is; anything but a reading is none.
    expect(currentAllowance({ window: 'weekly', remainingPercent: 3, resetAt: null, windows: [{ window: 'weekly', remainingPercent: 3, resetAt: null }] }, now + 30 * DAY))
      .toMatchObject({ remainingPercent: 3 });
    expect(currentAllowance(null, now)).toBeNull();
    expect(currentAllowance({ window: 'weekly', remainingPercent: 3 }, now)).toBeNull();
    expect(currentReadings({ providers: { antigravity: session, codex: null }, accounts: { claude: { team: value } } }, now + 2 * 3_600_000)).toEqual({
      providers: { antigravity: later, codex: null },
      accounts: { claude: { team: expect.objectContaining({ window: 'weekly', remainingPercent: 4 }) } },
    });
    expect(currentReadings(null, now)).toEqual({ providers: {}, accounts: {} });
  });

  it('reads the Claude Code windows that apply to every model, and no model-scoped week', () => {
    const weekly = {
      window: 'weekly', remainingPercent: 71, resetAt: iso(now + 5 * DAY), usedPercent: 29,
      windows: [{ window: 'weekly', remainingPercent: 71, resetAt: iso(now + 5 * DAY), usedPercent: 29 }],
    };
    expect(claudeAllowance(claudeUsage(), { now })).toEqual(weekly);
    // The fixture's Opus week is nearly spent. It is not read, under any
    // spelling of the model: a display name cannot be matched for certain.
    for (const models of [['claude-opus-5-5'], ['opus'], ['claude-sonnet-5-5']]) {
      expect(claudeAllowance(claudeUsage(10, { seven_day_opus: { utilization: 99.5, resets_at: null } }), { models, now } as never))
        .toMatchObject({ window: 'weekly', remainingPercent: 90 });
    }
    expect(claudeAllowance(claudeUsage(10, { five_hour: { utilization: 100, resets_at: iso(now + 60_000) } }), { now }))
      .toMatchObject({ window: '5-hour', remainingPercent: 0, windows: [{ window: '5-hour' }, { window: 'weekly' }] });
  });

  it('gives no Claude Code reading when the answer has none', () => {
    expect(claudeAllowance({ rate_limits_available: false, rate_limits: null }, { models: ['claude-opus-5-5'], now })).toBeNull();
    expect(claudeAllowance({ rate_limits_available: true, rate_limits: { five_hour: null, seven_day: null } }, { models: [], now })).toBeNull();
    expect(claudeAllowance({ rate_limits_available: true, rate_limits: { seven_day: { utilization: 'high' } } }, { models: [], now })).toBeNull();
    expect(claudeAllowance(null, { now })).toBeNull();
  });

  it('reads the windows of the general Codex limit', () => {
    expect(codexAllowance(codexUsage(), { now })).toEqual({
      window: '5-hour', remainingPercent: 60, resetAt: iso(now + 3_600_000), usedPercent: 40,
      windows: [
        { window: '5-hour', remainingPercent: 60, resetAt: iso(now + 3_600_000), usedPercent: 40 },
        { window: 'weekly', remainingPercent: 96, resetAt: iso(now + 2 * DAY), usedPercent: 4 },
      ],
    });
    expect(codexAllowance(codexUsage(100), { now })).toMatchObject({ window: 'weekly', remainingPercent: 0 });
    // No reset named (none, or the epoch): the window counts as it is.
    for (const resetsAt of [0, undefined, null]) {
      expect(codexAllowance({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 1440, resetsAt }, secondary: null } }, { now }))
        .toEqual({ window: '1440-minute', remainingPercent: 88, resetAt: null, usedPercent: 12, windows: [{ window: '1440-minute', remainingPercent: 88, resetAt: null, usedPercent: 12 }] });
    }
    expect(codexAllowance({ rateLimits: { primary: null, secondary: null } }, { now })).toBeNull();
    // Only the general limit: one under another name is scoped to something else.
    const scoped = codexUsage(99);
    for (const [limitId, read] of [['codex', true], [null, true], [undefined, true], ['codex_other_model', false], ['', false], [7, false]] as Array<[unknown, boolean]>) {
      scoped.rateLimits.limitId = limitId as never;
      expect([limitId, codexAllowance(scoped, { now }) !== null]).toEqual([limitId, read]);
    }
    expect(codexAllowance({}, { now })).toBeNull();
    expect(codexAllowance(null, { now })).toBeNull();
  });

  it('finds each CLI answer among its output lines', () => {
    expect(claudeUsageResponse(claudeOutput(claudeUsage()))).toMatchObject({ rate_limits_available: true });
    expect(claudeUsageResponse(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'rove-sentinel-usage', error: 'no' } })}\n`)).toBeNull();
    expect(claudeUsageResponse(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'another', response: claudeUsage() } })}\n`)).toBeNull();
    expect(claudeUsageResponse('not json\n{"type":')).toBeNull();
    expect(codexRateLimitsAnswer(codexOutput(codexUsage()))).toMatchObject({ rateLimits: { limitId: 'codex' } });
    // None yet: the input stays open. An error is an answer, and no reading.
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 0, result: {} })}\n{"id":1,"resu`)).toBeUndefined();
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 1, error: { code: -32600, message: 'not signed in' } })}\n`)).toBeNull();
    // An answer that carries an error is an error, whatever else it carries.
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 1, error: { message: 'stale' }, result: codexUsage() })}\n`)).toBeNull();
    // A message with the number and neither a result nor an error is not the answer.
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 1 })}\n`)).toBeUndefined();
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 1 })}\n${JSON.stringify({ id: 1, result: codexUsage() })}\n`)).toMatchObject({ rateLimits: {} });
    // While the server still writes, a line without its end is not read: it may be growing.
    const answer = JSON.stringify({ id: 1, result: codexUsage() });
    expect(codexRateLimitsAnswer(answer, { growing: true })).toBeUndefined();
    expect(codexRateLimitsAnswer(`${answer}\n`, { growing: true })).toMatchObject({ rateLimits: {} });
    // Once it has exited, its last line is read with or without a line end.
    expect(codexRateLimitsAnswer(answer)).toMatchObject({ rateLimits: {} });
    expect(claudeUsageResponse(claudeOutput(claudeUsage()).trimEnd())).toMatchObject({ rate_limits_available: true });
    // A request the server sends with the same number is not the answer.
    expect(codexRateLimitsAnswer(`${JSON.stringify({ id: 1, method: 'server/request', params: {} })}\n`)).toBeUndefined();
  });
});

describe('the allowance floor', () => {
  const left = (remainingPercent: number) => ({ window: 'weekly', remainingPercent, resetAt: null, windows: [] });

  it('is the engine default unless a project sets its own, from 0 to 90', () => {
    expect(allowanceFloor({})).toBe(LIMITS.allowanceFloorPercent);
    expect(LIMITS.allowanceFloorPercent).toBe(10);
    expect(allowanceFloor(normalizeConfig({ allowanceFloorPercent: 25 }))).toBe(25);
    expect(allowanceFloor(normalizeConfig({ allowanceFloorPercent: 0 }))).toBe(0);
    // An omitted key stays omitted: an installed policy's digest is unchanged.
    expect(normalizeConfig({})).not.toHaveProperty('allowanceFloorPercent');
    for (const bad of [-1, 91, 10.5, '10', null]) {
      expect(() => normalizeConfig({ allowanceFloorPercent: bad })).toThrow('allowanceFloorPercent must be a whole number from 0 to 90.');
    }
  });

  it('is low only below the floor, never without a reading, never at a floor of 0', () => {
    expect(isLowAllowance(left(9.9), 10)).toBe(true);
    expect(isLowAllowance(left(10), 10)).toBe(false);
    expect(isLowAllowance(left(0), 10)).toBe(true);
    expect(isLowAllowance(left(0), 0)).toBe(false);
    expect(isLowAllowance(null, 10)).toBe(false);
    expect(isLowAllowance(undefined, 10)).toBe(false);
    expect(isLowAllowance({ window: 'weekly' }, 10)).toBe(false);
  });

  it('matches readings against every model a provider role can request', () => {
    expect(allowanceModels({})).toEqual({ claude: ['claude-opus-5-5'], antigravity: ['gemini-4-neon'], codex: ['gpt-6.2-sol'] });
    expect(allowanceModels(normalizeConfig({ models: { claude: { model: 'claude-opus-5-5', roles: { scout: { model: 'claude-sonnet-5-5' } } } } })).claude)
      .toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
  });

  it.each([
    // mode, selected, low, author, left out
    ['auto', ['claude', 'antigravity', 'codex'], ['antigravity'], 'claude', ['antigravity']],
    ['auto', ['claude', 'antigravity', 'codex'], ['claude'], 'claude', ['claude']],
    ['auto', ['claude', 'antigravity', 'codex'], ['claude', 'antigravity'], 'claude', ['claude', 'antigravity']],
    // Only the author's own family would remain: the low provider reviews.
    ['auto', ['claude', 'antigravity'], ['antigravity'], 'claude', []],
    ['auto', ['claude', 'antigravity', 'codex'], ['antigravity', 'codex'], 'claude', []],
    ['auto', ['claude', 'codex'], ['claude'], 'codex', []],
    // An author that is no provider: any provider that is not low will do.
    ['auto', ['claude', 'antigravity'], ['antigravity'], 'human', ['antigravity']],
    ['auto', ['claude', 'antigravity'], ['claude', 'antigravity'], 'human', []],
    // An author label that is no review provider: the charter names its reviewer, and nobody is left out.
    ['auto', ['claude', 'codex'], ['claude'], 'grok', []],
    ['auto', ['claude', 'antigravity', 'codex'], ['antigravity'], 'grok', []],
    ['both', ['claude', 'antigravity', 'codex'], ['claude'], 'another-label', []],
    ['auto', ['claude', 'codex'], ['claude'], null, []],
  ])('under %j with %j selected and %j low, for a %s author, leaves out %j', (mode, selected, low, author, leftOut) => {
    const choice = leaveOutLowAllowance(mode, selected, low, { author });
    expect(choice.leftOut).toEqual(leftOut);
    expect(choice.selected).toEqual(selected.filter((provider) => !leftOut.includes(provider)));
  });

  it.each([
    // A low provider the review keeps (it switched accounts for it) is never left out,
    // and, being low, is not what lets another provider be left out.
    ['auto', ['claude', 'antigravity', 'codex'], ['claude', 'antigravity'], 'human', ['claude'], ['antigravity']],
    ['auto', ['claude', 'codex'], ['claude', 'codex'], 'human', ['claude'], []],
    ['auto', ['claude', 'codex'], ['claude', 'codex'], 'claude', ['claude'], []],
    ['auto', ['claude', 'codex'], ['claude'], 'human', ['claude'], []],
    // Under both, two providers that are not low must remain: the one kept does not count.
    ['both', ['claude', 'antigravity', 'codex'], ['claude', 'antigravity'], 'human', ['claude'], []],
    ['both', ['claude', 'antigravity'], ['claude', 'antigravity'], 'human', ['claude'], []],
    ['both', ['claude', 'antigravity', 'codex'], ['antigravity'], 'human', ['claude'], ['antigravity']],
    ['codex', ['codex'], ['codex'], 'human', ['codex'], []],
  ])('under %j with %j selected, %j low and %j kept, leaves out %j', (mode, selected, low, author, keep, leftOut) => {
    const choice = leaveOutLowAllowance(mode, selected, low, { author, keep });
    expect(choice.leftOut).toEqual(leftOut);
    expect(choice.selected).toEqual(selected.filter((provider) => !leftOut.includes(provider)));
  });

  it.each([
    ['explicit', ['antigravity'], ['antigravity'], 'claude', []],
    ['auto', ['codex'], ['codex'], 'claude', []],
    ['auto', ['claude', 'codex'], [], 'claude', []],
    // `both` keeps two providers.
    ['both', ['claude', 'antigravity', 'codex'], ['antigravity'], 'claude', ['antigravity']],
    ['both', ['claude', 'antigravity'], ['antigravity'], 'human', []],
    ['both', ['claude', 'antigravity', 'codex'], ['antigravity', 'codex'], 'human', []],
    // An explicit requirement never changes provider.
    ['antigravity', ['antigravity'], ['antigravity'], 'claude', []],
    [['claude', 'antigravity'], ['claude', 'antigravity'], ['antigravity'], 'human', []],
  ])('under %j with %j selected and %j low, for a %s author, leaves out %j', (mode, selected, low, author, leftOut) => {
    const choice = leaveOutLowAllowance(mode, selected, low, { author });
    expect(choice.leftOut).toEqual(leftOut);
    expect(choice.selected).toEqual(selected.filter((provider) => !leftOut.includes(provider)));
  });

  it('records a provider left out as a hold would be, and says so in one line', () => {
    const value = { window: 'weekly', remainingPercent: 4, resetAt: iso(now + DAY), windows: [] };
    expect(describeAllowance(value)).toBe(`4% of its weekly allowance left (resets ${iso(now + DAY)})`);
    // Nothing is held: there is a reset, when the CLI named one, and never a retry time.
    expect(lowAllowanceRecord(value, 10, { now })).toEqual({
      reason: 'low-allowance', since: iso(now), resetAt: iso(now + DAY), retryAfter: null,
      message: '4% of its weekly allowance left, below the 10% floor',
    });
    expect(lowAllowanceRecord({ ...value, resetAt: null }, 10, { now })).toMatchObject({ resetAt: null, retryAfter: null });
    expect(formatProviderFallback({ dropped: ['antigravity'], reason: 'low-allowance', resetAt: iso(now + DAY), retryAfter: null, restarted: false }))
      .toBe(`Provider fallback: antigravity left out with its allowance below the floor (resets ${iso(now + DAY)}); the review was planned without it.`);
    expect(formatProviderFallback({ dropped: ['antigravity'], reason: 'low-allowance', resetAt: null, retryAfter: null, restarted: false }))
      .toBe('Provider fallback: antigravity left out with its allowance below the floor; the review was planned without it.');
    // Several left out at the start: each with its own reason and time.
    expect(formatProviderFallback({
      dropped: ['antigravity', 'codex'], reason: 'low-allowance', resetAt: iso(now + DAY), retryAfter: null, restarted: false,
      byProvider: {
        antigravity: { reason: 'low-allowance', resetAt: iso(now + DAY), retryAfter: null },
        codex: { reason: 'usage-limit', resetAt: null, retryAfter: iso(now + 2 * DAY) },
      },
    })).toBe(`Provider fallback: antigravity left out with its allowance below the floor (resets ${iso(now + DAY)}), codex left out after its usage limit (retry after ${iso(now + 2 * DAY)}); the review was planned without it.`);
    // A restart names the provider it restarted without, and those left out from its start.
    expect(formatProviderFallback({
      dropped: ['codex'], reason: 'usage-limit', retryAfter: iso(now + DAY), restarted: true,
      alsoLeftOut: { antigravity: { reason: 'low-allowance', resetAt: null, retryAfter: null } },
    })).toBe(`Provider fallback: codex left out after its usage limit (retry after ${iso(now + DAY)}); the review restarted from scratch without it. Left out from the start as well: antigravity left out with its allowance below the floor.`);
    // The wording of the earlier reasons is unchanged.
    expect(formatProviderFallback({ dropped: ['codex'], reason: 'usage-limit', retryAfter: 'x', restarted: true }))
      .toBe('Provider fallback: codex left out after its usage limit (retry after x); the review restarted from scratch without it.');
    expect(formatProviderFallback({ dropped: ['claude', 'codex'], reason: 'provider-failure', retryAfter: 'x', restarted: false }))
      .toBe('Provider fallback: claude and codex left out after it failed and its retry failed (retry after x); the review was planned without it.');
    expect(formatProviderFallback({ dropped: ['codex'], reason: 'usage-limit', retryAfter: null, resetAt: null, restarted: true })).toContain('(retry after unknown)');
    expect(formatAllowance({
      floorPercent: 10,
      providers: {
        claude: {
          account: 'team', remainingPercent: 71, window: 'weekly', resetAt: null,
          passedOver: [{ account: 'spare', remainingPercent: 3, window: '5-hour', resetAt: iso(now + DAY) }],
        },
        antigravity: { remainingPercent: 4, window: 'weekly', resetAt: iso(now + DAY), leftOut: true },
      },
    })).toBe(`Allowance left (floor 10%): claude account "team" 71% (weekly), account "spare" 3% (5-hour, resets ${iso(now + DAY)}) passed over; antigravity 4% (weekly, resets ${iso(now + DAY)}), left out.`);
    // A chosen account whose CLI gave no reading still names those it was chosen over.
    expect(formatAllowance({
      floorPercent: 10,
      providers: { claude: { account: 'team', passedOver: [{ account: 'spare', remainingPercent: 3, window: 'weekly', resetAt: null }] } },
    })).toBe('Allowance left (floor 10%): claude account "team" not read, account "spare" 3% (weekly) passed over.');
    expect(formatAllowance(undefined)).toBe('');
    expect(formatAllowance({ floorPercent: 10, providers: {} })).toBe('');
  });
});

describe('reading an allowance from the provider CLI', () => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });

  it('asks Claude Code with one control request, in a session that loads no customization', async () => {
    const run = vi.fn(async () => ok(claudeOutput(claudeUsage())));
    const env = { CLAUDE_CONFIG_DIR: 'account-folder' };
    expect(await readAllowance('claude', { run, env, cwd: 'checkout', now })).toMatchObject({ window: 'weekly', remainingPercent: 71 });
    expect(run).toHaveBeenCalledTimes(1);
    const [command, args, options] = run.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(command).toBe('claude');
    expect(args).toEqual([...CLAUDE_USAGE_ARGS]);
    expect(args).toEqual(expect.arrayContaining(['-p', '--safe-mode', '--no-session-persistence', '--strict-mcp-config']));
    // No prompt: only the usage request is on standard input, and it ends there.
    expect(JSON.parse(CLAUDE_USAGE_INPUT)).toEqual({ type: 'control_request', request_id: 'rove-sentinel-usage', request: { subtype: 'get_usage', skip_behaviors: true } });
    expect(options).toMatchObject({ env, input: CLAUDE_USAGE_INPUT, allowFailure: true, timeoutMs: LIMITS.allowanceProbeTimeoutMs, maxOutputBytes: LIMITS.allowanceProbeOutputBytes });
    expect(options.endInputWhen).toBeUndefined();
    // In the directory of the sign-in probe, so both read the same login.
    expect(options.cwd).toBe('checkout');
  });

  it('starts the provider program found on PATH, never one in the working directory', async () => {
    const file = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const checkout = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-checkout-'));
    const bin = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-bin-'));
    temporaryDirectories.push(checkout, bin);
    for (const directory of [checkout, bin]) {
      await writeFile(path.join(directory, file), '');
      await chmod(path.join(directory, file), 0o755);
    }
    const real = async (target: string) => (await import('node:fs/promises')).realpath(target);
    // The real resolver is used with the real runner: PATH decides, and the checkout is excluded even when PATH lists it.
    // PATHEXT lists no program extension here: a provider's program is found whatever it lists.
    const pathOf = (...directories: string[]) => ({ PATH: directories.join(path.delimiter), PATHEXT: '.CMD;.PS1' });
    expect(await providerProgram('claude', { run: runProcess, env: pathOf(bin), cwd: checkout })).toBe(path.join(await real(bin), file));
    expect(await providerProgram('claude', { run: runProcess, env: pathOf(checkout, bin), cwd: checkout })).toBe(path.join(await real(bin), file));
    expect(await providerProgram('claude', { run: runProcess, env: pathOf(checkout), cwd: checkout })).toBeNull();
    expect(await providerProgram('claude', { run: runProcess, env: pathOf(), cwd: checkout })).toBeNull();
    // PATH alone: a package manager's folder that is not on PATH has no provider program.
    const managed = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-managed-'));
    temporaryDirectories.push(managed);
    await mkdir(path.join(managed, 'Microsoft', 'WinGet', 'Links'), { recursive: true });
    await writeFile(path.join(managed, 'Microsoft', 'WinGet', 'Links', 'claude.exe'), '');
    const winget = { env: { PATH: '', PATHEXT: '.EXE', LOCALAPPDATA: managed }, platform: 'win32' };
    expect(await resolveExecutable('claude', winget)).toMatch(/claude\.exe$/);
    expect(await resolveExecutable('claude', { ...winget, managed: false })).toBeNull();
    // A link in a PATH folder that points into the checkout is not outside it.
    const links = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-links-'));
    temporaryDirectories.push(links);
    const linked = await symlink(path.join(checkout, file), path.join(links, file)).then(() => true, () => false);
    if (linked) {
      expect(await providerProgram('claude', { run: runProcess, env: pathOf(links), cwd: checkout })).toBeNull();
      expect(await providerProgram('claude', { run: runProcess, env: pathOf(links, bin), cwd: checkout })).toBe(path.join(await real(bin), file));
      // Elsewhere the link leads to the program, and the file itself is what is
      // started: the link may be pointed at another file afterwards.
      expect(await providerProgram('claude', { run: runProcess, env: pathOf(links), cwd: bin })).toBe(path.join(await real(checkout), file));
    }
    if (process.platform === 'win32') {
      expect(await providerProgram('claude', { run: runProcess, env: { ...pathOf(), LOCALAPPDATA: managed }, cwd: checkout })).toBeNull();
      // The search path is PATH whatever its letter case, as Windows reads it.
      expect(await providerProgram('claude', { run: runProcess, env: { pAtH: bin, PathExt: '.CMD' }, cwd: checkout })).toBe(path.join(await real(bin), file));
    } else {
      // Off Windows the variable is PATH, exactly: another spelling is another variable.
      expect(await providerProgram('claude', { run: runProcess, env: { Path: bin }, cwd: checkout })).toBeNull();
      expect(await providerProgram('claude', { run: runProcess, env: { PATH: bin, Path: checkout }, cwd: checkout })).toBe(path.join(await real(bin), file));
      // A file the user may not execute is passed, as the system's own lookup passes it.
      const locked = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-locked-'));
      temporaryDirectories.push(locked);
      await writeFile(path.join(locked, file), '');
      await chmod(path.join(locked, file), 0o644);
      expect(await providerProgram('claude', { run: runProcess, env: pathOf(locked, bin), cwd: checkout })).toBe(path.join(await real(bin), file));
      expect(await providerProgram('claude', { run: runProcess, env: pathOf(locked), cwd: checkout })).toBeNull();
      expect(await resolveExecutable('claude', { env: pathOf(locked) })).toBe(path.join(await real(locked), file));
    }
    // No program on PATH: no process at all, and no reading.
    const run = vi.fn(async () => ok(claudeOutput(claudeUsage())));
    const seen: unknown[] = [];
    const none = async (name: string, options: unknown) => { seen.push([name, options]); return null; };
    for (const provider of ['claude', 'codex', 'antigravity']) {
      expect(await readAllowance(provider, { run, env: { PATH: 'bin' }, cwd: checkout, models: ['gemini-4-neon'], resolve: none, now })).toBeNull();
    }
    expect(run).not.toHaveBeenCalled();
    expect(seen[0]).toEqual(['claude', {
      env: { PATH: 'bin', ...(process.platform === 'win32' ? { PATHEXT: '.COM;.EXE' } : {}) },
      exclude: [checkout], managed: false, executable: true, canonical: true, platform: process.platform,
    }]);
    // Windows reads a quoted PATH entry without its quotes; elsewhere a quote is part of a name.
    const quoted = { env: { PATH: `"${bin}"`, PATHEXT: '.EXE' }, managed: false };
    if (process.platform === 'win32') {
      expect(await resolveExecutable('claude', { ...quoted, platform: 'win32' })).toBe(path.join(await real(bin), file));
      expect(await providerProgram('claude', { run: runProcess, env: { PATH: `"${bin}";"${checkout}"` }, cwd: checkout })).toBe(path.join(await real(bin), file));
      expect(await providerProgram('claude', { run: runProcess, env: { PATH: `"${checkout}"` }, cwd: checkout })).toBeNull();
    } else {
      expect(await resolveExecutable('claude', quoted)).toBeNull();
    }
    const anyProgram = { PATH: bin, PATHEXT: '.EXE' };
    const bare = path.parse(file).name;
    expect(await resolveExecutable(bare, { env: anyProgram })).toBe(path.join(await real(bin), file));
    // A folder directly under a volume root is inside it: the root already ends with the separator.
    const root = path.parse(checkout).root;
    expect(await resolveExecutable(bare, { env: anyProgram, exclude: [root] })).toBeNull();
    expect(await resolveExecutable(bare, { env: anyProgram, exclude: [root], canonical: true })).toBeNull();
    // A Windows app execution alias cannot be read, so it is no file that was checked:
    // a caller that needs the file itself does not take it.
    const apps = path.join(await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-apps-')), 'WindowsApps');
    temporaryDirectories.push(path.dirname(apps));
    await mkdir(apps);
    const dangling = await symlink(path.join(apps, 'missing-target.exe'), path.join(apps, 'claude.exe')).then(() => true, () => false);
    if (dangling) {
      const alias = { env: { PATH: apps, PATHEXT: '.EXE' }, platform: 'win32', managed: false };
      expect(await resolveExecutable('claude', alias)).toMatch(/claude\.exe$/);
      expect(await resolveExecutable('claude', { ...alias, canonical: true })).toBeNull();
    }
    // The program a resolver names is the one started.
    const found = async () => path.join(bin, file);
    expect(await readAllowance('claude', { run, env: {}, cwd: checkout, resolve: found, now })).toMatchObject({ remainingPercent: 71 });
    expect((run.mock.calls[0] as unknown as [string])[0]).toBe(path.join(bin, file));
  });

  it('asks the Codex app-server, and keeps its input open only until it answers', async () => {
    const run = vi.fn(async () => ok(codexOutput(codexUsage())));
    expect(await readAllowance('codex', { run, env: { CODEX_HOME: 'home' }, cwd: 'checkout', now })).toMatchObject({ window: '5-hour', remainingPercent: 60 });
    const [command, args, options] = run.mock.calls[0] as unknown as [string, string[], { input: string; endInputWhen: (stdout: string) => boolean; env: unknown; cwd: string }];
    expect(command).toBe('codex');
    expect(args).toEqual([...CODEX_USAGE_ARGS]);
    expect(options.env).toEqual({ CODEX_HOME: 'home' });
    expect(options.cwd).toBe('checkout');
    expect(CODEX_USAGE_INPUT.trim().split('\n').map((line) => JSON.parse(line).method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read']);
    expect(options.endInputWhen('')).toBe(false);
    expect(options.endInputWhen(`${JSON.stringify({ id: 0, result: {} })}\n`)).toBe(false);
    expect(options.endInputWhen(codexOutput(codexUsage()))).toBe(true);
    expect(options.endInputWhen(`${JSON.stringify({ id: 1, error: { message: 'no' } })}\n`)).toBe(true);
    // The input stays open over an answer that is still arriving, and over a message that is not one.
    expect(options.endInputWhen(JSON.stringify({ id: 1, result: codexUsage() }))).toBe(false);
    expect(options.endInputWhen(`${JSON.stringify({ id: 1 })}\n`)).toBe(false);
    // An answer that also carries an error ends the wait, and is no reading.
    const both = vi.fn(async () => ok(`${JSON.stringify({ id: 1, error: { message: 'stale' }, result: codexUsage() })}\n`));
    expect(await readAllowance('codex', { run: both, now })).toBeNull();
  });

  it('reuses the Antigravity usage answer the sign-in probe already has, and asks only without one', async () => {
    const run = vi.fn(async () => ok(JSON.stringify(agyUsage(0.5))));
    expect(await readAllowance('antigravity', { run, usageStatus: agyUsage(), models: ['gemini-4-neon'], now })).toMatchObject({ remainingPercent: 16 });
    expect(run).not.toHaveBeenCalled();
    expect(await readAllowance('antigravity', { run, env: { GEMINI_API_KEY: 'key', PATH: 'bin' }, models: ['gemini-4-neon'], now })).toMatchObject({ remainingPercent: 50 });
    const [command, args, options] = run.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }];
    expect([command, args]).toEqual(['agy', ['usage', '--json']]);
    expect(options.env.GEMINI_API_KEY).toBeUndefined();
    expect(options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
  });

  it('counts no window that reset while the CLI was answering', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now);
      // The weekly window is spent and resets in a minute; the CLI takes two to answer.
      const slow = (stdout: string) => async () => { vi.setSystemTime(now + 120_000); return ok(stdout); };
      const claude = claudeOutput(claudeUsage(100, { seven_day: { utilization: 100, resets_at: iso(now + 60_000) } }));
      expect(await readAllowance('claude', { run: slow(claude) })).toBeNull();
      vi.setSystemTime(now);
      expect(await readAllowance('claude', { run: async () => ok(claude) })).toMatchObject({ window: 'weekly', remainingPercent: 0 });
      vi.setSystemTime(now);
      const codex = codexOutput({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: (now + 60_000) / 1000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: (now + DAY) / 1000 } } });
      expect(await readAllowance('codex', { run: slow(codex) })).toMatchObject({ window: 'weekly', remainingPercent: 90 });
      vi.setSystemTime(now);
      const agy = agyUsage(0.5, 0.01);
      agy.command.data.groups[0].buckets[1].reset_time = iso(now + 60_000);
      expect(await readAllowance('antigravity', { run: slow(JSON.stringify(agy)), models: ['gemini-4-neon'] })).toMatchObject({ window: 'weekly', remainingPercent: 50 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a non-zero exit', async () => ({ code: 1, stdout: claudeOutput(claudeUsage()), stderr: 'not signed in' })],
    ['a non-zero exit after a Codex answer', async () => ({ code: 1, stdout: codexOutput(codexUsage()), stderr: 'crashed' })],
    ['a non-zero exit after an Antigravity answer', async () => ({ code: 2, stdout: JSON.stringify(agyUsage()), stderr: '' })],
    ['an answer of another shape', async () => ok('{"type":"result","is_error":true}\n')],
    ['an error answer', async () => ok(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'rove-sentinel-usage', error: 'unknown request' } })}\n`)],
    ['no output', async () => ok('')],
    ['a time limit', async () => { throw Object.assign(new Error('claude exceeded its 30000ms time limit'), { code: 'TIMEOUT' }); }],
    ['a CLI that is not installed', async () => { throw Object.assign(new Error('Could not start claude'), { code: 'SPAWN_ERROR' }); }],
  ])('gives no reading, and no error, after %s', async (_what, run) => {
    expect(await readAllowance('claude', { run, models: ['claude-opus-5-5'], now })).toBeNull();
    expect(await readAllowance('codex', { run, now })).toBeNull();
    expect(await readAllowance('antigravity', { run, models: ['gemini-4-neon'], now })).toBeNull();
  });

  it('raises only a process tree whose cleanup could not be verified', async () => {
    for (const code of ['PROCESS_TREE_CLEANUP_FAILED', 'ORPHANED_PROCESS_TREE']) {
      const run = async () => { throw Object.assign(new Error('tree may remain'), { code }); };
      for (const provider of ['claude', 'codex', 'antigravity']) {
        await expect(readAllowance(provider, { run, models: ['gemini-4-neon'], now })).rejects.toMatchObject({ code });
      }
    }
    expect(await readAllowance('another-provider', { run: async () => ok('') })).toBeNull();
  });
});

/** The fixtures' resets are ahead of `now`: the code under test reads the clock. */
function atFixtureTime() {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); });
}

describe('provider detection with allowance readings', () => {
  atFixtureTime();
  const env = {};
  const probe = (answers: { claude?: unknown; codex?: unknown; antigravity?: unknown } = {}) => vi.fn(async (command: string, args: string[]) => {
    if (args[0] === '--version') return { code: 0, stdout: command === 'agy' ? '1.5.25' : `${command} 1.0`, stderr: '' };
    if (command === 'claude' && args[0] === 'auth') return { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: '' };
    if (command === 'claude') return { code: 0, stdout: 'claude' in answers ? claudeOutput(answers.claude) : '', stderr: '' };
    if (command === 'codex' && args[0] === 'login') return { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
    if (command === 'codex') return { code: 0, stdout: 'codex' in answers ? codexOutput(answers.codex) : '', stderr: '' };
    return { code: 0, stdout: JSON.stringify(answers.antigravity ?? agyUsage()), stderr: '' };
  });
  const allowance = { models: allowanceModels({}) };

  it('reads nothing unless asked, as before 1.24.0', async () => {
    const run = probe({ claude: claudeUsage(), codex: codexUsage() });
    const result = await detectSubscriptions('repo', { run, env });
    expect(result.selected).toEqual(['claude', 'antigravity', 'codex']);
    expect(result.availability.claude).toEqual({ available: true, version: 'claude 1.0' });
    expect(run.mock.calls.filter(([, args]) => args[0] === '-p' || args[0] === 'app-server')).toEqual([]);
    expect(subscriptionAllowance(result)).toEqual({ providers: {}, accounts: {} });
  });

  it('carries each available provider allowance, asking Antigravity only once', async () => {
    const run = probe({ claude: claudeUsage(), codex: codexUsage() });
    const result = await detectSubscriptions('repo', { run, env, allowance });
    // Detection only gathers: every signed-in provider stays selected.
    expect(result.selected).toEqual(['claude', 'antigravity', 'codex']);
    expect(result.availability.antigravity.allowance).toMatchObject({ window: 'weekly', remainingPercent: 16 });
    expect(result.availability.codex.allowance).toMatchObject({ window: '5-hour', remainingPercent: 60 });
    // Only the windows that apply to every model: the fixture's Opus week is not read.
    expect(result.availability.claude.allowance).toMatchObject({ window: 'weekly', remainingPercent: 71 });
    // Each read ran where its sign-in probe did.
    for (const [command, args, options] of run.mock.calls as unknown as Array<[string, string[], { cwd: string }]>) {
      if (args[0] === '-p' || args[0] === 'app-server') expect([command, options.cwd]).toEqual([command, 'repo']);
    }
    expect(run.mock.calls.filter(([command, args]) => command === 'agy' && args[0] === 'usage')).toHaveLength(1);
    expect(subscriptionAllowance(result).providers).toMatchObject({ claude: { remainingPercent: 71 }, antigravity: { remainingPercent: 16 }, codex: { remainingPercent: 60 } });
  });

  it('starts one program per provider, resolved once, for its version, sign-in and allowance', async () => {
    const program = (name: string) => path.join('trusted', 'bin', name);
    const run = vi.fn(async (command: string, args: string[]) => {
      const name = path.basename(command);
      if (args[0] === '--version') return { code: 0, stdout: name === 'agy' ? '1.5.25' : `${name} 1.0`, stderr: '' };
      if (name === 'claude') return { code: 0, stdout: args[0] === 'auth' ? '{"loggedIn":true,"authMethod":"claude.ai"}' : claudeOutput(claudeUsage()), stderr: '' };
      if (name === 'codex') return { code: 0, stdout: args[0] === 'login' ? 'Logged in using ChatGPT' : codexOutput(codexUsage()), stderr: '' };
      return { code: 0, stdout: JSON.stringify(agyUsage()), stderr: '' };
    });
    const resolved: Array<[string, unknown]> = [];
    const resolve = async (name: string, options: { exclude: string[] }) => { resolved.push([name, options.exclude]); return name === 'codex' ? null : program(name); };
    const result = await detectSubscriptions('repo', { run, env, allowance, resolve });
    // Codex has no program on PATH: it is not available, and nothing was started for it.
    expect(result.selected).toEqual(['claude', 'antigravity']);
    expect(result.availability.codex).toEqual({ available: false, error: 'codex is not installed: no codex program was found on PATH.' });
    expect(result.availability.antigravity.allowance).toMatchObject({ remainingPercent: 16 });
    expect(result.availability.claude.allowance).toMatchObject({ remainingPercent: 71 });
    // Every process is the resolved program, never a bare name, and the checkout is excluded from the search.
    expect(run.mock.calls.map(([command]) => command).sort()).toEqual([program('agy'), program('agy'), program('claude'), program('claude'), program('claude')]);
    expect(resolved.every(([, exclude]) => JSON.stringify(exclude) === JSON.stringify(['repo']))).toBe(true);

    // Review accounts: the sign-in probe and the read of each account start the same resolved program.
    run.mockClear();
    const accounts = { claude: [{ label: 'team', folder: 'claude-team' }], codex: [{ label: 'main', folder: 'codex-main' }] };
    const signIns = await probeAccountSignIns('repo', accounts, { run, env, allowance, resolve });
    expect(signIns.claude).toEqual([{ label: 'team', signedIn: true, allowance: expect.objectContaining({ remainingPercent: 71 }) }]);
    expect(signIns.codex).toEqual([{ label: 'main', signedIn: false, error: 'codex is not installed: no codex program was found on PATH.' }]);
    expect(run.mock.calls.map(([command]) => command)).toEqual([program('claude'), program('claude')]);
    // The same without allowances: the sign-in probe alone, from the resolved program.
    run.mockClear();
    await probeAccountSignIns('repo', accounts, { run, env, resolve });
    expect(run.mock.calls.map(([command, args]) => [command, args[0]])).toEqual([[program('claude'), 'auth']]);
    // A detection with accounts resolves the provider once: its version check
    // and every account's probes start that one program.
    run.mockClear();
    resolved.length = 0;
    const detected = await detectSubscriptions('repo', { run, env, allowance, resolve, mode: 'claude', accounts: { claude: accounts.claude } });
    expect(detected.selected).toEqual(['claude']);
    expect(resolved.map(([name]) => name)).toEqual(['claude']);
    expect(run.mock.calls.map(([command, args]) => [command, args[0]])).toEqual([[program('claude'), '--version'], [program('claude'), 'auth'], [program('claude'), '-p']]);
    // Doctor runs two detections (the providers, and every account): one search per provider serves both.
    run.mockClear();
    resolved.length = 0;
    const withGit = vi.fn(async (command: string, args: string[], options: unknown) => (['git', 'gh'].includes(command)
      ? { code: 0, stdout: `${command} ok`, stderr: '' } : run(command, args, options as never)));
    const doctor = await verifyPrerequisites('repo', { run: withGit, env, config: { providers: 'claude' }, accounts, resolve });
    // Claude is asked for by both detections and searched once; Codex only by the accounts probe;
    // Antigravity, which the requirement leaves out and has no accounts, is not searched for at all.
    expect(resolved.map(([name]) => name).sort()).toEqual(['claude', 'codex']);
    expect(doctor.accounts.claude).toEqual([{ label: 'team', signedIn: true, allowance: expect.objectContaining({ remainingPercent: 71 }) }]);
    expect(doctor.accounts.codex).toEqual([{ label: 'main', signedIn: false, error: 'codex is not installed: no codex program was found on PATH.' }]);
    expect(new Set(run.mock.calls.map(([command]) => command))).toEqual(new Set([program('claude')]));
    // The search is not awaited before the other checks start: a slow one holds back only its own provider.
    const order: string[] = [];
    const slow = async (name: string) => { await new Promise((done) => setTimeout(done, 80)); order.push(`found ${name}`); return program(name); };
    const timed = vi.fn(async (command: string, args: string[], options: unknown) => {
      if (['git', 'gh'].includes(command)) { order.push(command); return { code: 0, stdout: `${command} ok`, stderr: '' }; }
      return run(command, args, options as never);
    });
    await verifyPrerequisites('repo', { run: timed, env, config: { providers: 'claude' }, resolve: slow });
    expect(order.slice(0, 2).sort()).toEqual(['gh', 'git']);
    expect(order).toContain('found claude');
    const counted = vi.fn(async (name: string) => `/bin/${name}`);
    const once = resolveOnce(counted);
    expect(await Promise.all([once('claude', {}), once('claude', {}), once('codex', {})])).toEqual(['/bin/claude', '/bin/claude', '/bin/codex']);
    expect(counted).toHaveBeenCalledTimes(2);
    // A program the caller already resolved is the one used, with no second search.
    run.mockClear();
    resolved.length = 0;
    await probeAccountSignIns('repo', { claude: accounts.claude }, { run, env, resolve, programs: { claude: program('other-claude') } });
    expect(resolved).toEqual([]);
    expect(run.mock.calls.map(([command]) => command)).toEqual([program('other-claude')]);
  });

  it('takes no reading from an Antigravity answer whose sign-in fields are not what the CLI writes', async () => {
    for (const odd of [{ loggedIn: 'true' }, { loggedIn: 1 }, { loggedIn: null }, { authMethod: 7 }, { authMethod: ['google'] },
      // A method that is not a Google sign-in, whatever else the answer carries.
      { authMethod: 'none' }, { authMethod: '' }, { loggedIn: true, authMethod: 'token' }]) {
      const run = probe({ antigravity: { ...agyUsage(0.01), ...odd } });
      const result = await detectSubscriptions('repo', { run, env, allowance, mode: 'antigravity' });
      // The sign-in is judged as before; the reading is not taken.
      expect([odd, result.availability.antigravity.allowance]).toEqual([odd, null]);
    }
    for (const plain of [{}, { loggedIn: true }, { loggedIn: true, authMethod: 'google' }]) {
      const run = probe({ antigravity: { ...agyUsage(0.01), ...plain } });
      const result = await detectSubscriptions('repo', { run, env, allowance, mode: 'antigravity' });
      expect(result.availability.antigravity.allowance).toMatchObject({ remainingPercent: 1 });
    }
  });

  it('takes a sign-in answer past the bound of an allowance read for a sign-in only', async () => {
    const large = { ...agyUsage(0.01), response: 'x'.repeat(LIMITS.allowanceProbeOutputBytes) };
    const run = probe({ antigravity: large });
    const result = await detectSubscriptions('repo', { run, env, allowance, mode: 'antigravity' });
    expect(result.selected).toEqual(['antigravity']);
    expect(result.availability.antigravity).toMatchObject({ available: true, allowance: null });
    // It is not asked again for it either.
    expect(run.mock.calls.filter(([command, args]) => command === 'agy' && args[0] === 'usage')).toHaveLength(1);
  });

  it('keeps a provider whose CLI gives no reading available, with none', async () => {
    const run = probe();
    const result = await detectSubscriptions('repo', { run, env, allowance });
    expect(result.selected).toEqual(['claude', 'antigravity', 'codex']);
    expect(result.availability.claude).toEqual({ available: true, version: 'claude 1.0', allowance: null });
    expect(result.availability.codex.allowance).toBeNull();
    expect(subscriptionAllowance(result).providers).toMatchObject({ claude: null, codex: null });
  });

  it('reads no allowance of a provider that is not signed in', async () => {
    const run = vi.fn(async (command: string, args: string[]) => {
      if (args[0] === '--version') return { code: 0, stdout: `${command} 1.0`, stderr: '' };
      if (command === 'claude' && args[0] === 'auth') return { code: 0, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' };
      if (command === 'codex' && args[0] === 'login') return { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
      return { code: 0, stdout: codexOutput(codexUsage()), stderr: '' };
    });
    const result = await detectSubscriptions('repo', { run, env, allowance, mode: 'auto', exclude: ['antigravity'] });
    expect(result.selected).toEqual(['codex']);
    expect(result.availability.claude).not.toHaveProperty('allowance');
    expect(run.mock.calls.some(([command, args]) => command === 'claude' && args[0] === '-p')).toBe(false);
  });

  it('reads each signed-in review account under its own folder only', async () => {
    const accounts = {
      claude: [{ label: 'personal', folder: 'claude-personal' }, { label: 'team', folder: 'claude-team' }, { label: 'away', folder: 'claude-away' }],
      codex: [{ label: 'main', folder: 'codex-main' }],
    };
    const used: Record<string, number> = { 'claude-personal': 99, 'claude-team': 20 };
    const run = vi.fn(async (command: string, args: string[], options: { env: Record<string, string> }) => {
      if (args[0] === '--version') return { code: 0, stdout: `${command} 1.0`, stderr: '' };
      const dir = options.env.CLAUDE_CONFIG_DIR;
      if (command === 'claude' && args[0] === 'auth') return { code: 0, stdout: JSON.stringify({ loggedIn: dir !== 'claude-away', authMethod: 'claude.ai' }), stderr: '' };
      if (command === 'claude') return { code: 0, stdout: claudeOutput({ rate_limits_available: true, rate_limits: { seven_day: { utilization: used[dir], resets_at: iso(Date.now() + DAY) } } }), stderr: '' };
      if (command === 'codex' && args[0] === 'login') return { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
      return { code: 0, stdout: options.env.CODEX_HOME === 'codex-main' ? codexOutput(codexUsage()) : '', stderr: '' };
    });
    const signIns = await probeAccountSignIns('repo', accounts, { run, env, allowance });
    expect(signIns.claude).toEqual([
      { label: 'personal', signedIn: true, allowance: expect.objectContaining({ remainingPercent: 1 }) },
      { label: 'team', signedIn: true, allowance: expect.objectContaining({ remainingPercent: 80 }) },
      { label: 'away', signedIn: false, error: 'Claude Code is not authenticated.' },
    ]);
    expect(signIns.codex[0].allowance).toMatchObject({ remainingPercent: expect.any(Number) });
    // Without the option, the entries are what they were.
    expect((await probeAccountSignIns('repo', accounts, { run, env })).claude[0]).toEqual({ label: 'personal', signedIn: true });
    const detected = await detectSubscriptions('repo', { run, env, mode: 'claude', accounts: { claude: accounts.claude }, allowance });
    expect(subscriptionAllowance(detected)).toEqual({
      providers: {},
      accounts: { claude: { personal: expect.objectContaining({ remainingPercent: 1 }), team: expect.objectContaining({ remainingPercent: 80 }) } },
    });
  });
});

// --- The gate ----------------------------------------------------------------

const temporaryDirectories: string[] = [];
afterEach(async () => {
  // Windows may hold a just-removed worktree's handles for a moment.
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A change of two shards: `src/a.ts` and `src/b.ts`, 300 lines each. */
async function makeRepository() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-'));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, 'src'), { recursive: true });
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'remote', 'add', 'origin', 'https://github.com/example-owner/example-repo.git');
  await writeFile(path.join(root, 'README.md'), '# base\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  for (const name of ['a', 'b']) {
    await writeFile(path.join(root, 'src', `${name}.ts`), Array.from({ length: 300 }, (_, index) => `export const ${name}${index} = ${index};`).join('\n'));
  }
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'two shards');
  const head = git(root, 'rev-parse', 'HEAD');
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-allowance-state-'));
  temporaryDirectories.push(stateRoot);
  return { root, base, head, stateRoot };
}

function policy(config: Record<string, unknown> = {}) {
  return reviewPolicySnapshot({ charter: '# Charter\n', lessons: '# Lessons\n', ...(Object.keys(config).length ? { config } : {}) });
}

const left = (remainingPercent: number, window = 'weekly') => ({
  window, remainingPercent, resetAt: iso(Date.now() + 4 * DAY), windows: [{ window, remainingPercent, resetAt: iso(Date.now() + 4 * DAY) }],
});

async function review(options: Record<string, unknown> = {}) {
  const { root, base, head, stateRoot } = await makeRepository();
  const progress: string[] = [];
  const providers: string[] = [];
  const inner = options.shardReviewer as undefined | ((call: { provider: string; roleIndex: number }) => unknown);
  const run = () => runGate({
    repoRoot: root, stateRoot, base, head, author: 'claude', risk: 'high', policy: policy(),
    availableProviders: ['claude', 'antigravity', 'codex'],
    scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
    deterministicLanes: async () => ({ lanes: [], findings: [] }),
    progress: (line: string) => progress.push(line),
    ...options,
    shardReviewer: async (call: { provider: string; roleIndex: number }) => {
      providers.push(call.provider);
      return inner ? inner(call) : { provider: call.provider, roleIndex: call.roleIndex, summary: 'Reviewed.', candidates: [] };
    },
  });
  return { run, progress, providers, paths: await ensureState(stateRoot) };
}

describe('a review whose lead provider is low on allowance', () => {
  it('uses Antigravity for a Claude-authored change while nothing says it is low', async () => {
    for (const allowance of [undefined, { providers: { antigravity: left(10), claude: left(71), codex: left(96) } }, { providers: { antigravity: null } }]) {
      const { run, providers } = await review({ ...(allowance ? { allowance } : {}) });
      const result = await run();
      expect(result.status).toBe('pass');
      expect(result.providerSelection).toEqual(['claude', 'antigravity', 'codex']);
      expect(providers).toContain('antigravity');
      expect(providers).not.toContain('codex');
      expect(result).not.toHaveProperty('providerFallback');
    }
  });

  it('reviews with Codex instead, from the start, and says why everywhere', async () => {
    const { run, providers, progress, paths } = await review({
      allowance: { providers: { antigravity: left(4), claude: left(71), codex: left(96) } },
    });
    const result = await run();
    expect(result.status).toBe('pass');
    // No round was spent on Antigravity: it was never called.
    expect(providers).not.toContain('antigravity');
    expect(providers).toContain('codex');
    expect(result.providerSelection).toEqual(['claude', 'codex']);
    expect(result.modelDiversity).toBe('multiple-providers');
    expect(result.providerFallback).toMatchObject({
      dropped: ['antigravity'], reason: 'low-allowance', restarted: false, resetAt: expect.any(String),
      message: '4% of its weekly allowance left, below the 10% floor',
    });
    expect(result.providerFallback).not.toHaveProperty('reasons');
    expect(result.allowance).toEqual({
      floorPercent: 10,
      providers: {
        claude: { remainingPercent: 71, window: 'weekly', resetAt: expect.any(String) },
        codex: { remainingPercent: 96, window: 'weekly', resetAt: expect.any(String) },
        antigravity: { remainingPercent: 4, window: 'weekly', resetAt: expect.any(String), leftOut: true },
      },
    });
    expect(progress.some((line) => /^antigravity left out of this review: 4% of its weekly allowance left \(resets .+\), below the 10% floor; reviewing with claude and codex\.$/.test(line))).toBe(true);
    const report = await readReport(paths, result.reportId);
    expect(report.providerFallback).toMatchObject({ dropped: ['antigravity'], reason: 'low-allowance' });
    expect(report.allowance.providers.antigravity).toMatchObject({ leftOut: true });
    const text = formatGateResult(result);
    expect(text).toContain('Provider fallback: antigravity left out with its allowance below the floor');
    expect(text).toMatch(/Provider fallback: antigravity left out with its allowance below the floor \(resets [^)]+\); the review was planned without it\./);
    expect(text).toMatch(/Allowance left \(floor 10%\): claude 71% \(weekly, resets [^)]+\); codex 96% \(weekly, resets [^)]+\); antigravity 4% \(weekly, resets [^)]+\), left out\./);
    // The pull request comment names the provider and the reason, never how much is left.
    const comment = renderGateComment(result);
    expect(comment).toContain('antigravity left out with its allowance below the floor');
    expect(comment).not.toMatch(/4%|71%|96%|Allowance left/);
    // Nothing is held: the next review reads the allowance again.
    expect(await readProviderHolds(paths)).toEqual({});
    expect(await run()).toMatchObject({ cached: true, providerSelection: ['claude', 'codex'], allowance: { floorPercent: 10 } });
  });

  it('keeps the low provider rather than leave the author own family to review alone', async () => {
    const { run, providers, progress } = await review({
      availableProviders: ['claude', 'antigravity'],
      allowance: { providers: { antigravity: left(4), claude: left(71) } },
    });
    const result = await run();
    expect(result.status).toBe('pass');
    expect(result.providerSelection).toEqual(['claude', 'antigravity']);
    expect(providers).toContain('antigravity');
    expect(result).not.toHaveProperty('providerFallback');
    expect(result.allowance.providers.antigravity).toEqual({ remainingPercent: 4, window: 'weekly', resetAt: expect.any(String) });
    expect(progress).toContain('antigravity is below the 10% allowance floor, and no other provider can take its place in this review; it goes on with it.');
  });

  it('brings the low provider back when the one that replaced it reaches its usage limit', async () => {
    const { run, providers, progress } = await review({
      allowance: { providers: { antigravity: left(4), claude: left(71), codex: left(96) } },
      shardReviewer: async ({ provider, roleIndex }: { provider: string; roleIndex: number }) => {
        if (provider === 'codex') {
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new ProviderUsageLimitError('codex', { resetAt: Date.now() + DAY, message: "You've hit your usage limit." });
        }
        return { provider, roleIndex, summary: 'Reviewed.', candidates: [] };
      },
    });
    const result = await run();
    expect(result.status).toBe('pass');
    // The restart without Codex would leave Claude reviewing Claude's change alone.
    expect(result.providerSelection).toEqual(['claude', 'antigravity']);
    expect(result.providerFallback).toMatchObject({ dropped: ['codex'], reason: 'usage-limit', restarted: true });
    expect(providers).toContain('antigravity');
    expect(progress.some((line) => line.startsWith('antigravity left out of this review'))).toBe(true);
    // The restart reads the allowances again: the line says what it chooses from, not what it will choose.
    expect(progress.some((line) => /codex usage limit reached \(retry after .+\); restarting this review without codex: its providers are detected and chosen again, by the allowance each has left\./.test(line))).toBe(true);
    expect(progress.some((line) => line.startsWith('antigravity is below the 10% allowance floor, and no other provider can take its place'))).toBe(true);
    expect(result.providerFallback).not.toHaveProperty('alsoLeftOut');
  });

  it('restarts with the providers left out for their allowance when the only one kept reaches its limit', async () => {
    // Claude and Antigravity are low, so Codex reviews alone; then Codex runs out.
    const { run, providers, progress } = await review({
      allowance: { providers: { antigravity: left(4), claude: left(2), codex: left(96) } },
      shardReviewer: async ({ provider, roleIndex }: { provider: string; roleIndex: number }) => {
        if (provider === 'codex') throw new ProviderUsageLimitError('codex', { resetAt: Date.now() + DAY, message: "You've hit your usage limit." });
        return { provider, roleIndex, summary: 'Reviewed.', candidates: [] };
      },
    });
    const result = await run();
    expect(result.status).toBe('pass');
    expect(result.providerSelection).toEqual(['claude', 'antigravity']);
    expect(result.providerFallback).toMatchObject({ dropped: ['codex'], reason: 'usage-limit', restarted: true });
    expect(providers.filter((provider) => provider !== 'codex').length).toBeGreaterThan(0);
    expect(progress.some((line) => /^claude left out of this review: 2% of its weekly allowance left .+ reviewing with codex\.$/.test(line))).toBe(true);
    expect(progress.some((line) => line.endsWith('restarting this review without codex: its providers are detected and chosen again, by the allowance each has left.'))).toBe(true);
    expect(progress).toContain('claude and antigravity are below the 10% allowance floor, and no other provider can take their place in this review; it goes on with them.');
  });

  it('keeps a low provider left out across a restart that another provider can still carry, and says so', async () => {
    // A person's change: Claude alone is still a provider of another family.
    const { run, providers, progress } = await review({
      author: 'human',
      allowance: { providers: { antigravity: left(4), claude: left(71), codex: left(96) } },
      shardReviewer: async ({ provider, roleIndex }: { provider: string; roleIndex: number }) => {
        if (provider === 'codex') {
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new ProviderUsageLimitError('codex', { resetAt: Date.now() + DAY, message: "You've hit your usage limit." });
        }
        return { provider, roleIndex, summary: 'Reviewed.', candidates: [] };
      },
    });
    const result = await run();
    expect(result.status).toBe('pass');
    expect(result.providerSelection).toEqual(['claude']);
    expect(providers).not.toContain('antigravity');
    expect(result.providerFallback).toMatchObject({
      dropped: ['codex'], reason: 'usage-limit', restarted: true,
      alsoLeftOut: { antigravity: { reason: 'low-allowance', resetAt: expect.any(String), retryAfter: null } },
    });
    expect(result.allowance.providers.antigravity).toMatchObject({ leftOut: true });
    expect(progress.some((line) => line.endsWith('restarting this review without codex: its providers are detected and chosen again, by the allowance each has left.'))).toBe(true);
    expect(progress.filter((line) => line.startsWith('antigravity left out of this review')).map((line) => line.split('; ')[1])).toEqual(['reviewing with claude and codex.', 'reviewing with claude.']);
    expect(formatGateResult(result)).toMatch(/the review restarted from scratch without it\. Left out from the start as well: antigravity left out with its allowance below the floor \(resets [^)]+\)\./);
    // The comment escapes punctuation; it names both providers and no amount.
    const comment = renderGateComment(result);
    expect(comment).toContain('codex left out after its usage limit');
    expect(comment).toContain('antigravity left out with its allowance below the floor');
    expect(comment).not.toMatch(/4%|71%/);
  });

  it('follows the project floor: 0 turns the choice off, a higher one leaves out sooner', async () => {
    const allowance = { providers: { antigravity: left(4), claude: left(71), codex: left(96) } };
    const off = await review({ allowance, policy: policy({ allowanceFloorPercent: 0 }) });
    expect((await off.run()).providerSelection).toEqual(['claude', 'antigravity', 'codex']);
    expect(off.providers).toContain('antigravity');
    const higher = await review({ allowance: { providers: { antigravity: left(40), claude: left(71), codex: left(96) } }, policy: policy({ allowanceFloorPercent: 50 }) });
    const result = await higher.run();
    expect(result.providerSelection).toEqual(['claude', 'codex']);
    expect(result.providerFallback.message).toBe('40% of its weekly allowance left, below the 50% floor');
    expect(result.allowance.floorPercent).toBe(50);
  });

  it('never changes the provider of an explicit requirement, and keeps two under both', async () => {
    const allowance = { providers: { antigravity: left(0), claude: left(71), codex: left(96) } };
    const explicit = await review({ allowance, policy: policy({ providers: 'antigravity' }) });
    const single = await explicit.run();
    expect(single.providerSelection).toEqual(['antigravity']);
    expect(single).not.toHaveProperty('providerFallback');
    expect(explicit.progress).toContain('antigravity is below the 10% allowance floor, and no other provider can take its place in this review; it goes on with it.');

    const subset = await review({ allowance, provider: 'claude,antigravity' });
    expect((await subset.run()).providerSelection).toEqual(['claude', 'antigravity']);

    const both = await review({ allowance, policy: policy({ providers: 'both' }) });
    const three = await both.run();
    expect(three.providerSelection).toEqual(['claude', 'codex']);
    expect(three.providerFallback).toMatchObject({ dropped: ['antigravity'], reason: 'low-allowance', restarted: false });

    const pair = await review({ allowance, policy: policy({ providers: 'both' }), availableProviders: ['claude', 'antigravity'], author: 'human' });
    expect((await pair.run()).providerSelection).toEqual(['claude', 'antigravity']);
  });

  it('names each provider own reason when one is held and another is low', async () => {
    const { run, paths } = await review({ allowance: { providers: { antigravity: left(2), claude: left(71), codex: left(96) } }, author: 'human' });
    const { recordProviderHolds } = await import('../usageLimits.mjs');
    await recordProviderHolds(paths, [{ provider: 'codex', resetAt: Date.now() + DAY, message: 'usage limit reached' }]);
    const result = await run();
    expect(result.providerSelection).toEqual(['claude']);
    expect(result.providerFallback).toMatchObject({
      dropped: ['antigravity', 'codex'], restarted: false,
      byProvider: {
        antigravity: { reason: 'low-allowance', resetAt: expect.any(String), retryAfter: null },
        codex: { reason: 'usage-limit', retryAfter: expect.any(String) },
      },
    });
    expect(formatGateResult(result)).toMatch(/antigravity left out with its allowance below the floor \(resets [^)]+\), codex left out after its usage limit \(retry after [^)]+\); the review was planned without it\./);
  });

  it('leaves nobody out for a window that has already refilled, or for an author label the charter routes', async () => {
    // The low window's reset has passed: the provider is not low any more.
    const refilled = { window: '5-hour', remainingPercent: 1, resetAt: iso(Date.now() - 60_000), windows: [
      { window: '5-hour', remainingPercent: 1, resetAt: iso(Date.now() - 60_000) },
      { window: 'weekly', remainingPercent: 80, resetAt: iso(Date.now() + DAY) },
    ] };
    const fresh = await review({ allowance: { providers: { antigravity: refilled, claude: left(71), codex: left(96) } } });
    const result = await fresh.run();
    expect(result.providerSelection).toEqual(['claude', 'antigravity', 'codex']);
    expect(result).not.toHaveProperty('providerFallback');
    expect(result.allowance.providers.antigravity).toEqual({ remainingPercent: 80, window: 'weekly', resetAt: expect.any(String) });

    // A Grok-authored change goes to Claude, low or not: the charter names its reviewer.
    const grok = await review({ author: 'grok', allowance: { providers: { claude: left(2), antigravity: left(90), codex: left(96) } } });
    const routed = await grok.run();
    expect(routed.providerSelection).toEqual(['claude', 'antigravity', 'codex']);
    expect(new Set(grok.providers)).toEqual(new Set(['claude']));
    expect(routed).not.toHaveProperty('providerFallback');
    expect(grok.progress).toContain('claude is below the 10% allowance floor, and no other provider can take its place in this review; it goes on with it.');
  });

  it('reads nothing for a plan: a dry run starts no provider process and leaves nobody out', async () => {
    const { run, providers } = await review({ dryRun: true, allowance: { providers: { antigravity: left(1) } } });
    const result = await run();
    expect(result.status).toBe('planned');
    expect(providers).toEqual([]);
    expect(result.plan.reviewers).toContain('antigravity');
  });
});

describe('the readings status and doctor show', () => {
  atFixtureTime();

  it('reads the allowance of each provider without accounts, null when its CLI gives none', async () => {
    const run = vi.fn(async (command: string, args: string[]) => {
      if (command === 'claude' && args[0] === 'auth') return { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: '' };
      if (command === 'claude') return { code: 0, stdout: claudeOutput(claudeUsage(40)), stderr: '' };
      if (command === 'codex') throw Object.assign(new Error('Could not start codex'), { code: 'SPAWN_ERROR' });
      return { code: 0, stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } }, args }), stderr: '' };
    });
    const readings = await providerAllowances(['claude', 'antigravity', 'codex'], { repoRoot: 'repo', run, env: { ANTHROPIC_API_KEY: 'key' }, config: { models: { claude: { model: 'claude-sonnet-5-5' } } } });
    expect(readings).toEqual({ claude: expect.objectContaining({ window: 'weekly', remainingPercent: 60 }), antigravity: null, codex: null });
    expect(run.mock.calls.every(([, , options]) => (options as { env: Record<string, string> }).env.ANTHROPIC_API_KEY === undefined)).toBe(true);
    expect(await providerAllowances([], { run })).toEqual({});
  });

  it('shows no reading for a login a review would not accept', async () => {
    // Signed in with an API key: the usage answer is well formed, and the gate refuses that login.
    const apiKey = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ ...agyUsage(), authMethod: 'api_key' }), stderr: '' }));
    expect(await providerAllowances(['antigravity'], { repoRoot: 'repo', run: apiKey })).toEqual({ antigravity: null });
    const signedOut = vi.fn(async (command: string, args: string[]) => (args[0] === 'auth'
      ? { code: 0, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }
      : args[0] === 'login' ? { code: 0, stdout: 'Not logged in', stderr: '' }
        : { code: 0, stdout: command === 'claude' ? claudeOutput(claudeUsage()) : codexOutput(codexUsage()), stderr: '' }));
    expect(await providerAllowances(['claude', 'codex'], { repoRoot: 'repo', run: signedOut })).toEqual({ claude: null, codex: null });
    // Neither was asked for its usage.
    expect(signedOut.mock.calls.map(([, args]) => (args as string[])[0])).toEqual(['auth', 'login']);
    const signedIn = vi.fn(async () => ({ code: 0, stdout: JSON.stringify(agyUsage()), stderr: '' }));
    expect(await providerAllowances(['antigravity'], { repoRoot: 'repo', run: signedIn })).toEqual({ antigravity: expect.objectContaining({ remainingPercent: 16 }) });
    expect(signedIn).toHaveBeenCalledTimes(1);
    const tree = async () => { throw Object.assign(new Error('tree may remain'), { code: 'PROCESS_TREE_CLEANUP_FAILED' }); };
    await expect(providerAllowances(['claude'], { repoRoot: 'repo', run: tree })).rejects.toMatchObject({ code: 'PROCESS_TREE_CLEANUP_FAILED' });
  });

});

describe('status', () => {
  it('starts no provider process for a status that did not ask for allowances', async () => {
    const { root, stateRoot } = await makeRepository();
    const run = vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }));
    const context = { repoRoot: root, stateRoot, paths: await ensureState(stateRoot), repository: 'example-owner/example-repo' };
    const dependencies = { createContext: async () => context, getHooksPath: async () => '.githooks', run, loadUserAccounts: async () => null };
    const plain = await gateStatus({ repoRoot: root }, dependencies);
    expect(plain).not.toHaveProperty('allowance');
    expect(run.mock.calls.some(([command]) => ['claude', 'codex', 'agy'].includes(command as unknown as string))).toBe(false);
    const asked = await gateStatus({ repoRoot: root, allowance: true }, dependencies);
    expect(asked.allowance).toEqual({ floorPercent: 10, providers: { claude: null, antigravity: null, codex: null } });
    expect(run.mock.calls.filter(([command]) => ['claude', 'codex', 'agy'].includes(command as unknown as string))).toHaveLength(3);
    // With an accounts file that cannot be read a review does not start, so no inherited login is asked.
    run.mockClear();
    const broken = await gateStatus({ repoRoot: root, allowance: true }, { ...dependencies, loadUserAccounts: async () => { throw new Error('invalid accounts file'); } });
    expect(broken.accounts).toEqual({ error: 'invalid accounts file' });
    expect(broken.allowance).toEqual({ floorPercent: 10, providers: {} });
    expect(run.mock.calls.some(([command]) => ['claude', 'codex', 'agy'].includes(command as unknown as string))).toBe(false);
  });
});
