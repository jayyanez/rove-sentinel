import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { reviewPolicySnapshot } from '../context.mjs';
import { stripDetachFlags } from '../detach.mjs';
import {
  createGateContext,
  formatGateResult,
  runGate,
  settleSourceMismatch,
  shardAssignmentDigest,
} from '../gate.mjs';
import { renderGateComment, syncPullRequests } from '../github.mjs';
import { gateStatus } from '../install.mjs';
import { profileFor, selectProviders, validateModelClients } from '../modelSettings.mjs';
import {
  formatReviewOverride,
  parseEffortOverride,
  parseModelOverride,
  parseProviderOverride,
  resolveBranchOverride,
} from '../overrides.mjs';
import { runPrePush } from '../prepush.mjs';
import {
  attestationIdentity,
  atomicWriteJson,
  branchOverrideFileName,
  ensureState,
  listBranchOverrides,
  pauseGate,
  readAttestation,
  readBranchOverride,
  readOutcome,
  removeBranchOverride,
  resumeGate,
  writeBranchOverride,
  writeOutcome,
} from '../storage.mjs';
import { detectSubscriptions, providerHoldRefusal } from '../subscriptions.mjs';
import { ProviderUsageLimitError, providerHoldRecord } from '../usageLimits.mjs';

if (process.platform === 'win32') {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
}

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const temporaryDirectories: string[] = [];

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function makeRepository(branch = 'claude/override-feature') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-repo-'));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, 'docs', 'bugs'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'docs', 'shared-review-charter.md'), '# Charter\n');
  await writeFile(path.join(root, 'docs', 'bugs', 'lessons.md'), '# Lessons\n');
  await writeFile(path.join(root, 'src', 'app.ts'), 'export const value = 1;\n');
  git(root, 'init', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'commit.gpgSign', 'false');
  git(root, 'remote', 'add', 'origin', 'https://github.com/example/sentinel-override-test.git');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'update-ref', 'refs/remotes/origin/main', base);
  git(root, 'checkout', '-b', branch);
  await writeFile(path.join(root, 'src', 'app.ts'), 'export const value = 2;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'first branch change');
  const head = git(root, 'rev-parse', 'HEAD');
  const policy = reviewPolicySnapshot({ charter: '# Charter\n', lessons: '# Lessons\n' });
  return { root, base, head, branch, policy };
}

function runCli(args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end();
  });
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe('temporary override parsing, validation, and policy guardrails', () => {
  it('parses single providers, multi-provider subsets, and auto clear canonically', () => {
    expect(parseProviderOverride(undefined)).toEqual({ provided: false, clear: false, providers: null });
    expect(parseProviderOverride('auto')).toEqual({ provided: true, clear: true, providers: null });
    expect(parseProviderOverride('  CODEX  ')).toEqual({ provided: true, clear: false, providers: ['codex'] });
    expect(parseProviderOverride('codex,claude')).toEqual({ provided: true, clear: false, providers: ['claude', 'codex'] });
    expect(parseProviderOverride('codex,antigravity,claude')).toEqual({
      provided: true, clear: false, providers: ['claude', 'antigravity', 'codex'],
    });
    expect(() => parseProviderOverride('')).toThrow(/non-empty/);
    expect(() => parseProviderOverride('grok')).toThrow(/Invalid --provider/);
    expect(() => parseProviderOverride('auto,codex')).toThrow(/cannot be combined/);
    expect(() => parseProviderOverride('codex,codex')).toThrow(/Duplicate provider/);
    expect(() => parseProviderOverride('codex,')).toThrow(/empty provider entry/);
    expect(() => parseProviderOverride(false as unknown as string)).toThrow(/must be a string/);
  });

  it('parses bare and provider-qualified --model and --effort values', () => {
    expect(parseModelOverride('gpt-6.1-sol', { targetProviders: ['codex'] })).toEqual({ codex: 'gpt-6.1-sol' });
    expect(parseModelOverride('codex:gpt-6.1-sol', { targetProviders: ['claude', 'antigravity', 'codex'] }))
      .toEqual({ codex: 'gpt-6.1-sol' });
    expect(parseModelOverride('claude:claude-sonnet-5-5,codex:gpt-6.1-sol', { targetProviders: ['claude', 'codex'] }))
      .toEqual({ claude: 'claude-sonnet-5-5', codex: 'gpt-6.1-sol' });
    expect(() => parseModelOverride('gpt-6.1-sol', { targetProviders: ['claude', 'codex'] }))
      .toThrow(/requires a single provider/);
    expect(() => parseModelOverride('codex:a,codex:b', { targetProviders: ['codex'] }))
      .toThrow(/Duplicate provider/);
    expect(() => parseModelOverride('grok:x,codex:y', { targetProviders: ['codex'] }))
      .toThrow(/Unknown provider/);

    expect(parseEffortOverride('xhigh', { targetProviders: ['claude', 'codex'] }))
      .toEqual({ claude: 'xhigh', codex: 'xhigh' });
    expect(parseEffortOverride('claude:high,codex:xhigh', { targetProviders: ['claude', 'codex'] }))
      .toEqual({ claude: 'high', codex: 'xhigh' });
    expect(() => parseEffortOverride('grok:high', { targetProviders: ['codex'] }))
      .toThrow(/Unknown provider/);
  });

  it('validates model/effort compatibility and replaces installed per-role settings for overridden providers', () => {
    const installedConfig = {
      providers: 'auto',
      models: {
        claude: { model: 'claude-opus-5-5', effort: 'high', roles: { coordinator: { effort: 'xhigh' } } },
        codex: { model: 'gpt-6.2-sol', effort: 'high', maxEffort: 'high', roles: { coordinator: { model: 'gpt-6.1-sol', effort: 'medium' } } },
      },
    };
    const resolved = resolveBranchOverride({
      cli: { provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      installedConfig,
      branch: 'feat/test',
    });
    expect(resolved.active).toBe(true);
    expect(resolved.effectiveProviderMode).toEqual(['codex']);
    expect(profileFor('codex', 'Coordinator', resolved.effectiveConfig)).toMatchObject({
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      maxEffort: 'xhigh',
    });
    // Untouched provider keeps its installed per-role config intact.
    expect(profileFor('claude', 'Coordinator', resolved.effectiveConfig)).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'xhigh',
    });

    // Preserves installed maxEffort ceiling on model-only and lower-effort overrides,
    // raising it only when --effort explicitly requests a higher valid effort.
    const cappedConfig = {
      providers: 'auto',
      models: {
        claude: { model: 'claude-opus-5-5', effort: 'high', maxEffort: 'high' },
      },
    };
    const modelOnlyCapped = resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-sonnet-5-5' },
      installedConfig: cappedConfig,
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', modelOnlyCapped.effectiveConfig)).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      maxEffort: 'high',
    });

    const highCeilingConfig = {
      providers: 'auto',
      models: {
        claude: { model: 'claude-opus-5-5', effort: 'high', maxEffort: 'max' },
      },
    };
    const loweredEffort = resolveBranchOverride({
      cli: { provider: 'claude', effort: 'medium' },
      installedConfig: highCeilingConfig,
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', loweredEffort.effectiveConfig)).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'medium',
      maxEffort: 'max',
    });

    const legacySwitch = resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-opus-4-6' },
      installedConfig: { providers: 'auto', models: { claude: { model: 'claude-opus-5-5', effort: 'high', maxEffort: 'xhigh' } } },
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', legacySwitch.effectiveConfig)).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'high',
      maxEffort: 'high',
    });

    const legacySwitchWithEffort = resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-opus-4-6', effort: 'medium' },
      installedConfig: { providers: 'auto', models: { claude: { model: 'claude-opus-5-5', effort: 'high', maxEffort: 'xhigh' } } },
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', legacySwitchWithEffort.effectiveConfig)).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'medium',
      maxEffort: 'high',
    });

    const legacySwitchWithMax = resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-opus-4-6', effort: 'max' },
      installedConfig: { providers: 'auto', models: { claude: { model: 'claude-opus-5-5', effort: 'high', maxEffort: 'xhigh' } } },
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', legacySwitchWithMax.effectiveConfig)).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'max',
      maxEffort: 'max',
    });

    // Model-only switch to Claude 4.6 also clamps inherited effort: 'xhigh' to 'high'.
    const legacyFromXhighEffort = resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-opus-4-6' },
      installedConfig: { providers: 'auto', models: { claude: { model: 'claude-opus-5-5', effort: 'xhigh', maxEffort: 'xhigh' } } },
      branch: 'feat/test',
    });
    expect(profileFor('claude', 'Shard', legacyFromXhighEffort.effectiveConfig)).toMatchObject({
      model: 'claude-opus-4-6',
      effort: 'high',
      maxEffort: 'high',
    });

    // Override digest includes scope so detached one-shot and named-branch overrides never collide.
    const branchScoped = resolveBranchOverride({
      cli: { provider: 'codex' },
      installedConfig: { providers: 'auto' },
      branch: 'feat/test',
    });
    const detachedScoped = resolveBranchOverride({
      cli: { provider: 'codex' },
      installedConfig: { providers: 'auto' },
      branch: '',
    });
    expect(branchScoped.reviewOverrideDigest).not.toBe(detachedScoped.reviewOverrideDigest);

    // Rejects unsupported efforts fail-closed.
    expect(() => resolveBranchOverride({
      cli: { provider: 'antigravity', effort: 'max' },
      installedConfig: { providers: 'auto' },
      branch: 'feat/test',
    })).toThrow(/does not support max/);
    expect(() => resolveBranchOverride({
      cli: { provider: 'codex', effort: 'none' },
      installedConfig: { providers: 'auto' },
      branch: 'feat/test',
    })).toThrow(/Invalid codex effort/);
    expect(() => resolveBranchOverride({
      cli: { provider: 'claude', model: 'claude-opus-4-6', effort: 'xhigh' },
      installedConfig: { providers: 'auto' },
      branch: 'feat/test',
    })).toThrow(/does not support xhigh/);

    // Bare --effort paired with qualified --model targets only that provider.
    const modelScoped = resolveBranchOverride({
      cli: { model: 'codex:gpt-6.2-sol', effort: 'max' },
      installedConfig: { providers: 'auto' },
      branch: 'feat/test',
    });
    expect(modelScoped.record).toEqual({ models: { codex: { model: 'gpt-6.2-sol', effort: 'max' } } });
    expect(modelScoped.effectiveProviderMode).toBe('auto');
  });

  it('enforces installed provider guardrails on both CLI and stored overrides', () => {
    // Installed `both` refuses single-provider override, accepts 2-provider subset.
    expect(() => resolveBranchOverride({
      cli: { provider: 'codex' },
      installedConfig: { providers: 'both' },
      branch: 'feat/both',
    })).toThrow(/providers: "both".*cannot reduce/);
    const twoOfThree = resolveBranchOverride({
      cli: { provider: 'claude,codex' },
      installedConfig: { providers: 'both' },
      branch: 'feat/both',
    });
    expect(twoOfThree.effectiveProviderMode).toEqual(['claude', 'codex']);

    // Installed single provider refuses switching providers, accepts model/effort for itself.
    expect(() => resolveBranchOverride({
      cli: { provider: 'claude' },
      installedConfig: { providers: 'codex' },
      branch: 'feat/codex',
    })).toThrow(/providers: "codex".*cannot switch/);
    expect(() => resolveBranchOverride({
      cli: { model: 'claude:claude-opus-5-5' },
      installedConfig: { providers: 'codex' },
      branch: 'feat/codex',
    })).toThrow(/not in the active provider set \(codex\)/);
    const sameProviderModel = resolveBranchOverride({
      cli: { model: 'gpt-6.1-sol', effort: 'xhigh' },
      installedConfig: { providers: 'codex' },
      branch: 'feat/codex',
    });
    expect(sameProviderModel.effectiveProviderMode).toBe('codex');
    expect(sameProviderModel.record).toEqual({ models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } } });

    // Tightened installed policy refuses a previously stored single-provider override with clear guidance.
    expect(() => resolveBranchOverride({
      stored: { providers: ['codex'] },
      installedConfig: { providers: 'both' },
      branch: 'feat/tightened',
    })).toThrow(/incompatible with the installed policy.*--provider auto/);
  });

  it('formats concise sanitized override summaries', () => {
    expect(formatReviewOverride({ providers: ['codex'] })).toBe('providers=codex');
    expect(formatReviewOverride({
      providers: ['claude', 'codex'],
      models: { claude: { model: 'claude-sonnet-5-5' }, codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    })).toBe('providers=claude,codex; claude=claude-sonnet-5-5, codex=gpt-6.1-sol (effort xhigh)');
    expect(formatReviewOverride({ models: { codex: { effort: 'medium' } } })).toBe('codex=effort medium');
  });
});

describe('explicit provider subset selection, client validation, and holds', () => {
  it('selects and validates exact explicit provider subsets without silently dropping any provider', async () => {
    expect(selectProviders(['claude', 'codex'], ['claude', 'antigravity', 'codex'])).toEqual(['claude', 'codex']);
    expect(() => selectProviders(['claude', 'codex'], ['claude', 'antigravity']))
      .toThrow(/claude,codex cannot be satisfied.*codex/);

    const subs = {
      selected: ['claude', 'codex'],
      availability: {
        claude: { available: true, version: '2.1.300 (Claude Code)' },
        codex: { available: true, version: 'codex-cli 0.160.0' },
      },
    };
    expect(() => validateModelClients({ providers: ['claude', 'codex'] }, subs))
      .toThrow(/codex 0\.170\.0 or later is required for gpt-6\.2-sol/);

    const limitHold = providerHoldRecord({ reason: 'usage-limit', message: 'usage limit reached' });
    const failureHold = providerHoldRecord({ reason: 'provider-failure', message: 'failed' });
    expect(providerHoldRefusal(['claude', 'codex'], { codex: limitHold }))
      .toMatch(/Provider requirement claude,codex cannot be satisfied.*codex usage limit/);
    expect(providerHoldRefusal(['claude', 'codex'], { antigravity: limitHold })).toBeNull();
    expect(providerHoldRefusal(['claude', 'codex'], { codex: failureHold })).toBeNull();

    // detectSubscriptions probes ONLY the explicit subset (never spawns agy).
    const commands: string[] = [];
    const run = vi.fn(async (command: string, args: string[]) => {
      commands.push(command);
      if (args[0] === '--version') {
        return { code: 0, stdout: command === 'claude' ? '2.1.300 (Claude Code)\n' : 'codex-cli 0.175.0\n', stderr: '' };
      }
      if (command === 'claude') {
        return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' };
      }
      return { code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
    });
    const detected = await detectSubscriptions(process.cwd(), { mode: ['claude', 'codex'], run });
    expect(detected.selected).toEqual(['claude', 'codex']);
    expect(commands).not.toContain('agy');
  });
});

describe('branch-scoped temporary overrides in runGate, pre-push, status, and PR comments', () => {
  it('persists per (baseSha, branch), inherits on follow-ups, isolates other branches/bases, and clears on --provider auto', async () => {
    const repo = await makeRepository('claude/override-lifecycle');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-state-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const observedModels: Array<{ provider: string; model: string; effort: string }> = [];
    const reviewer = vi.fn(async ({ provider, roleIndex, bundle }) => {
      const profile = profileFor(provider, 'Shard', bundle.modelConfig);
      observedModels.push({ provider, model: profile.model, effort: profile.effort });
      return { provider, roleIndex, summary: 'Reviewed cleanly', candidates: [] };
    });
    const baseOptions = {
      repoRoot: repo.root,
      stateRoot,
      policy: repo.policy,
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    };

    // Round 1: set temporary override to Codex + custom model + xhigh.
    const round1 = await runGate({
      ...baseOptions,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      provider: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'xhigh',
    });
    expect(round1.status).toBe('pass');
    expect(round1.providerSelection).toEqual(['codex']);
    expect(round1.modelSettings.codex).toMatchObject({ model: 'gpt-6.1-sol', effort: 'xhigh', maxEffort: 'xhigh' });
    expect(round1.reviewOverride).toEqual({
      scope: 'branch',
      providers: ['codex'],
      models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    });
    expect(observedModels.length).toBeGreaterThan(0);
    expect(observedModels.every((entry) => entry.provider === 'codex' && entry.model === 'gpt-6.1-sol' && entry.effort === 'xhigh')).toBe(true);
    expect(formatGateResult(round1)).toContain('Temporary branch override: providers=codex; codex=gpt-6.1-sol (effort xhigh)');
    expect(renderGateComment(round1)).toContain('- Temporary branch override: providers\\=codex\\; codex\\=gpt\\-6\\.1\\-sol \\(effort xhigh\\)');
    // Repository working tree remains completely clean (no config file written).
    expect(git(repo.root, 'status', '--porcelain')).toBe('');

    // Stored in local state and visible in gateStatus.
    const stored = await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch });
    expect(stored).toMatchObject({ providers: ['codex'], models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } } });
    const status = await gateStatus(
      { repoRoot: repo.root },
      {
        createContext: (root: string) => createGateContext(root, { stateRoot }),
        run: async () => ({ code: 1, stdout: '', stderr: '' }),
      },
    );
    expect(status.branchOverrides).toEqual([
      expect.objectContaining({
        branch: repo.branch,
        baseSha: repo.base,
        providers: ['codex'],
        models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
      }),
    ]);

    // Pre-push accepts the PASS attestation written under the temporary branch override.
    const pushOut: string[] = [];
    const pushResult = await runPrePush({
      repoRoot: repo.root,
      stateRoot,
      remoteName: 'origin',
      input: `refs/heads/${repo.branch} ${repo.head} refs/heads/${repo.branch} ${'0'.repeat(40)}\n`,
      output: (line: string) => pushOut.push(line),
    });
    expect(pushResult).toEqual({ reviewed: 1, bypassed: 0 });
    expect(pushOut.join('\n')).toContain('Temporary branch override: providers=codex');

    // Rerunning gate WITHOUT flags on the same head hits the cached exact-SHA PASS.
    reviewer.mockClear();
    const cached = await runGate({ ...baseOptions, base: repo.base, head: repo.head, branch: repo.branch });
    expect(cached).toMatchObject({ cached: true, status: 'pass', providerSelection: ['codex'] });
    expect(reviewer).not.toHaveBeenCalled();

    // Round 2 (new commit on the SAME base + branch) WITHOUT flags automatically inherits Codex + gpt-6.1-sol + xhigh.
    await writeFile(path.join(repo.root, 'src', 'app.ts'), 'export const value = 3;\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'follow-up commit');
    const head2 = git(repo.root, 'rev-parse', 'HEAD');
    observedModels.length = 0;
    const round2 = await runGate({ ...baseOptions, base: repo.base, head: head2, branch: repo.branch });
    expect(round2.status).toBe('pass');
    expect(round2.providerSelection).toEqual(['codex']);
    expect(observedModels.every((entry) => entry.provider === 'codex' && entry.model === 'gpt-6.1-sol' && entry.effort === 'xhigh')).toBe(true);

    // Another branch off the SAME base does NOT inherit the override and uses defaults (antigravity for claude author).
    git(repo.root, 'checkout', '-b', 'claude/other-pr', repo.base);
    await writeFile(path.join(repo.root, 'src', 'app.ts'), 'export const value = 99;\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'other branch change');
    const otherHead = git(repo.root, 'rev-parse', 'HEAD');
    observedModels.length = 0;
    const otherResult = await runGate({ ...baseOptions, base: repo.base, head: otherHead, branch: 'claude/other-pr' });
    expect(otherResult.status).toBe('pass');
    expect(otherResult.reviewOverride).toBeUndefined();
    expect(otherResult.providerSelection).toEqual(['claude', 'antigravity', 'codex']);
    expect(observedModels.some((entry) => entry.provider === 'antigravity' && entry.model === 'gemini-4-neon')).toBe(true);

    // Moving `main` forward (new baseSha) with the SAME branch name automatically returns to defaults.
    git(repo.root, 'checkout', 'main');
    await writeFile(path.join(repo.root, 'src', 'main-advance.ts'), 'export const moved = true;\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'advance main');
    const newBase = git(repo.root, 'rev-parse', 'HEAD');
    git(repo.root, 'checkout', '-B', repo.branch, newBase);
    await writeFile(path.join(repo.root, 'src', 'app.ts'), 'export const value = 100;\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'new PR on reused branch name');
    const newBaseHead = git(repo.root, 'rev-parse', 'HEAD');
    observedModels.length = 0;
    const newBaseResult = await runGate({ ...baseOptions, base: newBase, head: newBaseHead, branch: repo.branch });
    expect(newBaseResult.status).toBe('pass');
    expect(newBaseResult.reviewOverride).toBeUndefined();
    expect(observedModels.some((entry) => entry.provider === 'antigravity')).toBe(true);

    // Passing a new override replaces the prior one completely (no leftover codex model/effort).
    await writeBranchOverride(paths, { baseSha: newBase, branch: repo.branch }, {
      providers: ['codex'],
      models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    });
    const replaced = await runGate({
      ...baseOptions,
      base: newBase,
      head: newBaseHead,
      branch: repo.branch,
      provider: 'claude',
    });
    expect(replaced.status).toBe('pass');
    expect(replaced.providerSelection).toEqual(['claude']);
    expect(replaced.reviewOverride).toEqual({ scope: 'branch', providers: ['claude'] });
    expect(await readBranchOverride(paths, { baseSha: newBase, branch: repo.branch }))
      .toMatchObject({ providers: ['claude'] });
    expect((await readBranchOverride(paths, { baseSha: newBase, branch: repo.branch })).models).toBeUndefined();

    // `--provider auto` clears the branch override and re-reviews under installed defaults.
    observedModels.length = 0;
    const cleared = await runGate({
      ...baseOptions,
      base: newBase,
      head: newBaseHead,
      branch: repo.branch,
      provider: 'auto',
    });
    expect(cleared.status).toBe('pass');
    expect(cleared.reviewOverride).toBeUndefined();
    expect(await readBranchOverride(paths, { baseSha: newBase, branch: repo.branch })).toBeNull();
    expect(observedModels.some((entry) => entry.provider === 'antigravity')).toBe(true);
  });

  it('invalidates cached PASS, settlement, and shard checkpoints when the override changes without corrupting state on preflight failure', async () => {
    const repo = await makeRepository('claude/override-invalidation');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-cache-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const reviewer = vi.fn(async ({ provider, roleIndex }) => ({
      provider,
      roleIndex,
      summary: 'Reviewed',
      candidates: [],
    }));
    const baseOptions = {
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    };

    // Initial default PASS (no override).
    const defaultPass = await runGate({
      ...baseOptions,
      availableProviders: ['claude', 'antigravity', 'codex'],
    });
    expect(defaultPass.status).toBe('pass');
    const identity = attestationIdentity({
      repository: defaultPass.identity.repository,
      baseSha: repo.base,
      headSha: repo.head,
      policyDigest: repo.policy.policyDigest,
    });

    // Preflight failure when requesting an unavailable provider keeps the prior PASS and persists no broken override.
    await expect(runGate({
      ...baseOptions,
      availableProviders: ['claude', 'antigravity'],
      provider: 'codex',
    })).rejects.toThrow(/codex cannot be satisfied/);
    expect(await readAttestation(paths, identity)).toMatchObject({ status: 'pass' });
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch })).toBeNull();

    // Switching to Codex when Codex returns a verified P1 blocker does NOT return the cached default PASS
    // and revokes the stale PASS attestation.
    const failingReviewer = vi.fn(async ({ provider, roleIndex }) => ({
      provider,
      roleIndex,
      summary: 'Found a real bug',
      candidates: [{
        id: `${provider}-${roleIndex}-0`,
        priority: 'P1',
        title: 'Broken value',
        file: 'src/app.ts',
        line: 1,
        confidence: 95,
        scenario: 'Exported constant is wrong',
        evidence: 'src/app.ts:1',
        reason: 'Must not equal 2',
      }],
    }));
    const coordinator = vi.fn(async ({ candidates }) => ({
      summary: 'Verified blocker',
      findings: candidates.map((candidate: { id: string; priority: string; title: string; file: string; line: number; scenario: string; reason: string }) => ({
        candidate_id: candidate.id,
        disposition: 'verified',
        priority: candidate.priority,
        title: candidate.title,
        file: candidate.file,
        line: candidate.line,
        scenario: candidate.scenario,
        reason: candidate.reason,
      })),
    }));
    const codexFail = await runGate({
      ...baseOptions,
      availableProviders: ['claude', 'antigravity', 'codex'],
      provider: 'codex',
      reviewer: failingReviewer,
      coordinator,
    });
    expect(codexFail.status).toBe('fail');
    expect(codexFail.providerSelection).toEqual(['codex']);
    expect(await readAttestation(paths, identity)).toBeNull();

    // Rerunning WITHOUT flags (inheriting Codex) settles from the Codex FAIL without invoking reviewers.
    const settleReviewer = vi.fn(async () => {
      throw new Error('reviewer must not run when settling under the same override');
    });
    const settled = await runGate({
      ...baseOptions,
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer: settleReviewer,
      coordinator,
    });
    expect(settled.status).toBe('fail');
    expect(settled.settledFrom?.reportId).toBe(codexFail.reportId);
    expect(settleReviewer).not.toHaveBeenCalled();

    // Switching override to Antigravity refuses to settle from the Codex FAIL and runs Antigravity afresh.
    expect(settleSourceMismatch(codexFail, {
      identity,
      branch: repo.branch,
      author: 'claude',
      risk: codexFail.risk,
      round: 'full',
      followUpBaseSha: null,
      reviewOverrideDigest: 'different-digest',
    })).toMatch(/temporary provider\/model override differs/);

    reviewer.mockClear();
    const antigravityPass = await runGate({
      ...baseOptions,
      availableProviders: ['claude', 'antigravity', 'codex'],
      provider: 'antigravity',
      reviewer,
    });
    expect(antigravityPass.status).toBe('pass');
    expect(antigravityPass.providerSelection).toEqual(['antigravity']);
    expect(reviewer).toHaveBeenCalled();

    // Shard assignment digest varies with reviewOverrideDigest.
    const shard = { index: 0, kind: 'code', files: ['src/app.ts'], changedLines: 2, patch: '+const x = 1;\n' };
    const digestA = shardAssignmentDigest({
      shard, provider: 'codex', round: 'full', patchDigest: 'abc', reviewOverrideDigest: 'override-a',
    });
    const digestB = shardAssignmentDigest({
      shard, provider: 'codex', round: 'full', patchDigest: 'abc', reviewOverrideDigest: 'override-b',
    });
    expect(digestA).not.toBe(digestB);
  });

  it('never falls back to an unrequested provider on usage limits under an explicit override', async () => {
    const repo = await makeRepository('claude/override-no-fallback');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-limit-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const reviewer = vi.fn(async ({ provider }) => {
      throw new ProviderUsageLimitError(provider, { message: 'usage limit reached' });
    });
    await expect(runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      provider: 'codex',
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    })).rejects.toThrow(/explicit provider requirement codex does not fall back/);
    expect(reviewer.mock.calls.every(([call]) => call.provider === 'codex')).toBe(true);
  });

  it('keeps --dry-run side-effect-free and detached HEAD overrides one-shot without persisting', async () => {
    const repo = await makeRepository('claude/override-dryrun');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-dry-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const plan = await runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      provider: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'xhigh',
      dryRun: true,
    });
    expect(plan.status).toBe('planned');
    expect(plan.plan.reviewers).toEqual(['codex']);
    expect(plan.reviewOverride).toMatchObject({ scope: 'branch', providers: ['codex'] });
    expect(formatGateResult(plan)).toContain('Temporary branch override: providers=codex; codex=gpt-6.1-sol (effort xhigh).');
    expect(await listBranchOverrides(paths)).toEqual([]);

    // --dry-run --provider auto previews clearing without deleting an existing stored override.
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
    const clearPlan = await runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      provider: 'auto',
      dryRun: true,
    });
    expect(clearPlan.reviewOverrideCleared).toBe(true);
    expect(formatGateResult(clearPlan)).toContain('Clears temporary branch override');
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch })).not.toBeNull();

    // Detached HEAD applies one-shot only and writes nothing into branch-overrides.
    const detachedStateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-detached-'));
    temporaryDirectories.push(detachedStateRoot);
    const detachedPaths = await ensureState(detachedStateRoot);
    await atomicWriteJson(detachedPaths.policy, repo.policy);
    const oneShot = await runGate({
      repoRoot: repo.root,
      stateRoot: detachedStateRoot,
      base: repo.base,
      head: repo.head,
      branch: '',
      policy: repo.policy,
      provider: 'codex',
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer: async ({ provider, roleIndex }) => ({ provider, roleIndex, summary: 'OK', candidates: [] }),
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    });
    expect(oneShot.status).toBe('pass');
    expect(oneShot.reviewOverride).toEqual({ scope: 'one-shot', providers: ['codex'] });
    expect(formatGateResult(oneShot)).toContain('Temporary one-shot override: providers=codex');
    expect(await readdir(detachedPaths.branchOverrides)).toEqual([]);
  });

  it('forwards --provider, --model, and --effort through gate --detach and CLI argument parsing', async () => {
    expect(stripDetachFlags([
      '--detach',
      '--provider', 'claude,codex',
      '--model', 'codex:gpt-6.1-sol',
      '--effort', 'xhigh',
      '--log', 'out.log',
      '--base', 'origin/main',
    ])).toEqual([
      '--provider', 'claude,codex',
      '--model', 'codex:gpt-6.1-sol',
      '--effort', 'xhigh',
      '--base', 'origin/main',
    ]);

    const repo = await makeRepository('claude/override-cli');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-cli-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const cliResult = await runCli([
      'gate',
      '--repo', repo.root,
      '--state-root', stateRoot,
      '--base', repo.base,
      '--head', repo.head,
      '--branch', repo.branch,
      '--provider', 'codex',
      '--model', 'gpt-6.1-sol',
      '--effort', 'xhigh',
      '--dry-run',
      '--json',
    ]);
    expect(cliResult.code).toBe(0);
    const parsed = JSON.parse(cliResult.stdout);
    expect(parsed.status).toBe('planned');
    expect(parsed.providerSelection).toEqual(['codex']);
    expect(parsed.modelSettings.codex).toMatchObject({ model: 'gpt-6.1-sol', effort: 'xhigh', maxEffort: 'xhigh' });
    expect(parsed.reviewOverride).toEqual({
      scope: 'branch',
      providers: ['codex'],
      models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    });
  });

  it('inherits the stored branch override during GitHub PR watcher sync and publishes it in the PR comment', async () => {
    const repo = await makeRepository('claude/override-pr-sync');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-gh-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, {
      providers: ['claude', 'codex'],
      models: { codex: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    });

    const context = {
      ...(await createGateContext(repo.root, { stateRoot })),
      policy: repo.policy,
    };
    const publishedBodies: string[] = [];
    const seenProviders: string[] = [];
    const outcomes = await syncPullRequests({
      context,
      listPullRequests: async () => [{
        number: 77,
        headRefOid: repo.head,
        baseRefOid: repo.base,
        headRefName: repo.branch,
        baseRefName: 'main',
        isDraft: false,
        isCrossRepository: false,
        title: 'Test temporary override',
        body: '',
        author: { login: 'example' },
      }],
      ensureCommit: async () => {},
      resolveMergeBase: async () => repo.base,
      runGate: async (opts: Record<string, unknown>) => runGate({
        ...opts,
        policy: repo.policy,
        availableProviders: ['claude', 'antigravity', 'codex'],
        reviewer: async ({ provider, roleIndex }: { provider: string; roleIndex: number }) => {
          seenProviders.push(provider);
          return { provider, roleIndex, summary: 'OK', candidates: [] };
        },
        scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
        deterministicLanes: async () => ({ lanes: [], findings: [] }),
      }),
      publish: async (_root: string, _slug: string, _pr: number, result: Record<string, unknown>) => {
        publishedBodies.push(renderGateComment(result));
        return { changed: true, commentId: 1 };
      },
    });
    expect(outcomes).toEqual([{ pr: 77, status: 'pass', published: true }]);
    expect(seenProviders.length).toBeGreaterThan(0);
    expect(seenProviders.every((provider) => provider === 'claude' || provider === 'codex')).toBe(true);
    expect(seenProviders).not.toContain('antigravity');
    expect(publishedBodies[0]).toContain('- Selected providers: claude, codex');
    expect(publishedBodies[0]).toContain('Temporary branch override: providers\\=claude\\,codex\\; codex\\=gpt\\-6\\.1\\-sol \\(effort xhigh\\)');
  });

  it('recovers cleanly with --provider auto when a stored branch override conflicts with a newly tightened installed policy', async () => {
    const repo = await makeRepository('claude/override-tighten-recover');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-tighten-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
    const strictPolicy = reviewPolicySnapshot({
      charter: '# Charter\n',
      lessons: '# Lessons\n',
      config: { providers: 'both' },
    });
    await atomicWriteJson(paths.policy, strictPolicy);

    const reviewer = vi.fn(async ({ provider, roleIndex }) => ({ provider, roleIndex, summary: 'OK', candidates: [] }));
    const common = {
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: strictPolicy,
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    };

    await expect(runGate(common)).rejects.toThrow(/incompatible with the installed policy.*--provider auto/);
    const recovered = await runGate({ ...common, provider: 'auto' });
    expect(recovered.status).toBe('pass');
    expect(recovered.reviewOverride).toBeUndefined();
    expect(recovered.providerSelection).toEqual(['claude', 'antigravity', 'codex']);
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch })).toBeNull();
  });

  it('enforces 30-day override expiration on read/list, recovers .json.previous in status, and leaves malformed files untouched on --dry-run', async () => {
    const repo = await makeRepository('claude/override-storage');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-storage-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    // 1. Expired override (> 30 days) is ignored by both readBranchOverride and listBranchOverrides.
    const file = path.join(paths.branchOverrides, branchOverrideFileName({ baseSha: repo.base, branch: repo.branch }));
    const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    await atomicWriteJson(file, {
      schemaVersion: 1,
      baseSha: repo.base,
      branch: repo.branch,
      providers: ['codex'],
      updatedAt: oldDate,
    });
    expect(await listBranchOverrides(paths)).toEqual([]);
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { removeCorrupt: false })).toBeNull();
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch })).toBeNull();

    // 2. Active override surviving only as .json.previous is discovered by listBranchOverrides,
    // while a stray non-canonical filename copying the same payload is ignored.
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
    await rename(file, `${file}.previous`);
    const strayFile = path.join(paths.branchOverrides, 'stray-copy.json');
    await atomicWriteJson(strayFile, {
      schemaVersion: 1,
      baseSha: repo.base,
      branch: 'claude/stray-branch',
      providers: ['claude'],
      updatedAt: new Date().toISOString(),
    });
    expect(await readBranchOverride(paths, { baseSha: repo.base, branch: repo.branch })).toMatchObject({ providers: ['codex'] });
    expect(await listBranchOverrides(paths)).toEqual([
      expect.objectContaining({ branch: repo.branch, baseSha: repo.base, providers: ['codex'] }),
    ]);
    await rm(strayFile, { force: true });

    // 3. Dry-run does not delete a malformed override file.
    await rm(`${file}.previous`, { force: true });
    await writeFile(file, '{not-valid-json', 'utf8');
    const plan = await runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      dryRun: true,
    });
    expect(plan.status).toBe('planned');
    await expect(access(file)).resolves.toBeUndefined();
  });

  it('forces a full review when an override changes or clears instead of following up from an ancestor reviewed under a different override', async () => {
    const repo = await makeRepository('claude/override-followup-scope');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-followup-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const reviewer = vi.fn(async ({ provider, roleIndex }) => ({ provider, roleIndex, summary: 'OK', candidates: [] }));
    const common = {
      repoRoot: repo.root,
      stateRoot,
      policy: repo.policy,
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    };

    // H1 reviewed under Codex override.
    const h1Result = await runGate({
      ...common,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      provider: 'codex',
    });
    expect(h1Result.status).toBe('pass');
    expect(h1Result.round).toBe('full');

    // H2: small follow-up commit.
    await writeFile(path.join(repo.root, 'src', 'app.ts'), 'export const value = 3;\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'small tweak');
    const head2 = git(repo.root, 'rev-parse', 'HEAD');

    // Under the SAME Codex override (inherited), H2 is a follow-up from H1.
    const sameOverridePlan = await runGate({
      ...common,
      base: repo.base,
      head: head2,
      branch: repo.branch,
      dryRun: true,
    });
    expect(sameOverridePlan.convergence.round).toBe('follow-up');
    expect(sameOverridePlan.convergence.followUpBaseSha).toBe(repo.head);

    // Clearing the override with --provider auto must NOT follow up from the Codex-reviewed H1: it runs a full review.
    const clearedResult = await runGate({
      ...common,
      base: repo.base,
      head: head2,
      branch: repo.branch,
      provider: 'auto',
    });
    expect(clearedResult.status).toBe('pass');
    expect(clearedResult.round).toBe('full');
    expect(clearedResult.followUpBaseSha).toBeNull();
  });

  it('preserves completed shard checkpoints across retries of an unchanged detached one-shot override', async () => {
    const repo = await makeRepository('claude/override-detached-retry');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-detached-retry-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    // Two large independent code files (> shardTargetLines total) force 2 shards.
    const makeLines = (prefix: string) => Array.from({ length: 400 }, (_, i) => `export const ${prefix}_${i} = ${i};`).join('\n') + '\n';
    await writeFile(path.join(repo.root, 'src', 'partA.ts'), makeLines('alpha'));
    await writeFile(path.join(repo.root, 'src', 'partB.ts'), makeLines('beta'));
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'add two large files for multi-shard retry test');
    const head2 = git(repo.root, 'rev-parse', 'HEAD');

    let failShard1 = true;
    const shardCalls: number[] = [];
    const shardReviewer = vi.fn(async ({ provider, roleIndex, shard }) => {
      shardCalls.push(shard.index);
      if (shard.index === 1 && failShard1) {
        throw new Error('transient shard 1 failure');
      }
      return { provider, roleIndex, summary: 'Shard OK', candidates: [] };
    });

    const opts = {
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: head2,
      branch: '',
      risk: 'high',
      policy: repo.policy,
      provider: 'codex',
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer: shardReviewer,
      shardReviewer,
      dualPass: false,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    };

    await expect(runGate(opts)).rejects.toThrow(/shard reviewer\(s\) failed/i);
    expect(shardCalls).toContain(0);
    expect(shardCalls).toContain(1);

    // Retry the exact same detached one-shot override: shard 0 is reused, only shard 1 runs.
    failShard1 = false;
    shardCalls.length = 0;
    const retryPass = await runGate(opts);
    expect(retryPass.status).toBe('pass');
    expect(shardCalls).toEqual([1]);
    expect(retryPass.shards.find((entry: { index: number }) => entry.index === 0)?.reused).toBe(true);
  });

  it('makes pre-push and the PR watcher reject stale PASS/FAIL verdicts from a different override and discard superseded in-flight watcher results', async () => {
    const repo = await makeRepository('claude/override-hook-watcher');
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-hook-watcher-'));
    temporaryDirectories.push(stateRoot);
    const paths = await ensureState(stateRoot);
    await atomicWriteJson(paths.policy, repo.policy);

    const reviewer = vi.fn(async ({ provider, roleIndex }) => ({ provider, roleIndex, summary: 'OK', candidates: [] }));
    // Produce a PASS under Codex override.
    const codexPass = await runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      provider: 'codex',
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    });
    expect(codexPass.status).toBe('pass');
    const identity = codexPass.identity;

    // While paused, pre-push accepts the PASS attestation when the branch override matches Codex.
    await pauseGate(paths, 'maintenance pause for pre-push test');
    await expect(runPrePush({
      repoRoot: repo.root,
      stateRoot,
      remoteName: 'origin',
      input: `refs/heads/${repo.branch} ${repo.head} refs/heads/${repo.branch} ${'0'.repeat(40)}\n`,
      output: () => {},
    })).resolves.toEqual({ reviewed: 1, bypassed: 0 });

    // Clear the branch override: pre-push must reject the stale Codex PASS attestation (treats it as unattested -> paused refusal).
    await removeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch });
    await expect(runPrePush({
      repoRoot: repo.root,
      stateRoot,
      remoteName: 'origin',
      input: `refs/heads/${repo.branch} ${repo.head} refs/heads/${repo.branch} ${'0'.repeat(40)}\n`,
      output: () => {},
    })).rejects.toThrow(/Shared review gate is paused/);

    // Switch override to Antigravity: pre-push also rejects the stale Codex PASS attestation.
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['antigravity'] });
    await expect(runPrePush({
      repoRoot: repo.root,
      stateRoot,
      remoteName: 'origin',
      input: `refs/heads/${repo.branch} ${repo.head} refs/heads/${repo.branch} ${'0'.repeat(40)}\n`,
      output: () => {},
    })).rejects.toThrow(/Shared review gate is paused/);

    // Clear override again and resume for watcher tests below.
    await removeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch });
    await resumeGate(paths);

    // PR watcher: stale Codex PASS on disk must NOT be reused after the branch override was cleared.
    const context = {
      ...(await createGateContext(repo.root, { stateRoot })),
      policy: repo.policy,
    };
    const pr = {
      number: 88,
      headRefOid: repo.head,
      baseRefOid: repo.base,
      headRefName: repo.branch,
      baseRefName: 'main',
      isDraft: false,
      isCrossRepository: false,
      title: 'Override sync test',
      body: '',
      author: { login: 'example' },
    };
    const runGateSpy = vi.fn(async (opts: Record<string, unknown>) => runGate({
      ...opts,
      policy: repo.policy,
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    }));
    const publishSpy = vi.fn(async () => ({ changed: true, commentId: 1 }));
    const passAfterClear = await syncPullRequests({
      context,
      listPullRequests: async () => [pr],
      ensureCommit: async () => {},
      resolveMergeBase: async () => repo.base,
      runGate: runGateSpy,
      publish: publishSpy,
    });
    expect(passAfterClear).toEqual([{ pr: 88, status: 'pass', published: true }]);
    expect(runGateSpy).toHaveBeenCalledTimes(1);

    // PR watcher: cached FAIL outcome from Codex must NOT be reused after switching override to Antigravity.
    await writeOutcome(paths, identity, {
      status: 'fail',
      attempts: 1,
      nextRetryAt: null,
      result: {
        status: 'fail',
        identity,
        risk: 'low',
        summary: 'Old codex failure',
        reviewOverrideDigest: codexPass.reviewOverrideDigest,
        findings: [],
      },
    });
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['antigravity'] });
    runGateSpy.mockClear();
    const rerunAfterOverrideSwitch = await syncPullRequests({
      context,
      listPullRequests: async () => [pr],
      ensureCommit: async () => {},
      resolveMergeBase: async () => repo.base,
      runGate: runGateSpy,
      publish: publishSpy,
    });
    expect(rerunAfterOverrideSwitch).toEqual([{ pr: 88, status: 'pass', published: true }]);
    expect(runGateSpy).toHaveBeenCalledTimes(1);

    // PR watcher race: if CLI switches the branch override while the watcher's runGate is running and returns FAIL,
    // the watcher must discard the superseded FAIL without writing it to outcomes or publishing it.
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['claude'] });
    publishSpy.mockClear();
    const raced = await syncPullRequests({
      context,
      listPullRequests: async () => [pr],
      ensureCommit: async () => {},
      resolveMergeBase: async () => repo.base,
      runGate: async () => {
        // Concurrent CLI switches override to codex while watcher was running claude.
        await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
        return {
          status: 'fail',
          identity,
          risk: 'low',
          summary: 'Superseded claude failure',
          reviewOverrideDigest: 'old-claude-digest',
          findings: [],
        };
      },
      publish: publishSpy,
    });
    expect(raced).toEqual([{ pr: 88, status: 'superseded', published: false }]);
    expect(publishSpy).not.toHaveBeenCalled();
    expect(await readOutcome(paths, identity)).toBeNull();

    // PR watcher race on a REUSED PASS: if override changes between attestation read and publish
    // (e.g. during applyDeferrals), the watcher discards the superseded PASS instead of publishing it.
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
    const freshCodexPass = await runGate({
      repoRoot: repo.root,
      stateRoot,
      base: repo.base,
      head: repo.head,
      branch: repo.branch,
      policy: repo.policy,
      provider: 'codex',
      availableProviders: ['claude', 'antigravity', 'codex'],
      reviewer,
      scout: async () => ({ summary: 'No hypotheses', hypotheses: [] }),
      deterministicLanes: async () => ({ lanes: [], findings: [] }),
    });
    expect(freshCodexPass.status).toBe('pass');
    publishSpy.mockClear();
    const reusedRace = await syncPullRequests({
      context,
      listPullRequests: async () => [pr],
      ensureCommit: async () => {},
      resolveMergeBase: async () => repo.base,
      runGate: async () => { throw new Error('runGate must not run for reused PASS'); },
      applyDeferrals: async (_paths: unknown, res: Record<string, unknown>) => {
        await removeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch });
        return res;
      },
      publish: publishSpy,
    });
    expect(reusedRace).toEqual([{ pr: 88, status: 'superseded', published: false }]);
    expect(publishSpy).not.toHaveBeenCalled();

    // Multi-ref pre-push: a cached PASS on ref 1 must be rejected before returning if its branch
    // override changes during ref 2's processing (e.g. a concurrent docs-skip or daemon wait).
    await writeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch }, { providers: ['codex'] });
    git(repo.root, 'checkout', '-b', 'claude/docs-second-ref', repo.base);
    await writeFile(path.join(repo.root, 'docs', 'extra.md'), '# Extra\n');
    git(repo.root, 'add', '.');
    git(repo.root, 'commit', '-m', 'docs only second ref');
    const docsHead = git(repo.root, 'rev-parse', 'HEAD');
    const multiRefInput = [
      `refs/heads/${repo.branch} ${repo.head} refs/heads/${repo.branch} ${'0'.repeat(40)}`,
      `refs/heads/claude/docs-second-ref ${docsHead} refs/heads/claude/docs-second-ref ${'0'.repeat(40)}`,
    ].join('\n') + '\n';
    await expect(runPrePush({
      repoRoot: repo.root,
      stateRoot,
      remoteName: 'origin',
      input: multiRefInput,
      output: () => {},
      attestDocsSkip: async (args: Record<string, unknown>) => {
        // Override for ref 1 changes while ref 2 is being attested.
        await removeBranchOverride(paths, { baseSha: repo.base, branch: repo.branch });
        return await runGate({
          repoRoot: args.repoRoot,
          stateRoot: args.stateRoot,
          base: (args.identity as { baseSha: string }).baseSha,
          head: (args.identity as { headSha: string }).headSha,
          branch: args.branch,
          policy: args.policy,
        });
      },
    })).rejects.toThrow(/temporary provider\/model override changed/i);

    // Status exposes branchOverridesError when branchOverrides cannot be read as a directory.
    const brokenStateRoot = await mkdtemp(path.join(os.tmpdir(), 'sentinel-override-status-err-'));
    temporaryDirectories.push(brokenStateRoot);
    const brokenContext = await createGateContext(repo.root, { stateRoot: brokenStateRoot });
    await rm(brokenContext.paths.branchOverrides, { recursive: true, force: true });
    await writeFile(brokenContext.paths.branchOverrides, 'not-a-directory', 'utf8');
    const brokenStatus = await gateStatus(
      { repoRoot: repo.root },
      {
        createContext: async () => brokenContext,
        run: async () => ({ code: 1, stdout: '', stderr: '' }),
      },
    );
    expect(brokenStatus.branchOverrides).toEqual([]);
    expect(typeof brokenStatus.branchOverridesError).toBe('string');
    expect(brokenStatus.branchOverridesError.length).toBeGreaterThan(0);
  });
});
