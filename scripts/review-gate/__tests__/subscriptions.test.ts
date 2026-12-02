import { describe, expect, it, vi } from 'vitest';
import { detectSubscriptions } from '../subscriptions.mjs';

const COMMAND_FOR: Record<string, string> = { claude: 'claude', antigravity: 'agy', codex: 'codex' };

function probe(available: string[], badAuth = '') {
  const allowedCommands = new Set(available.map((provider) => COMMAND_FOR[provider] ?? provider));
  return vi.fn(async (command, args, options) => {
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.env.OPENAI_API_KEY).toBeUndefined();
    expect(options.env.GEMINI_API_KEY).toBeUndefined();
    expect(options.env.GOOGLE_API_KEY).toBeUndefined();
    expect(options.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(options.env.AGY_ADC_AUTH).toBeUndefined();
    expect(options.env.ROVE_REVIEW_ALLOW_API_BILLING).toBeUndefined();
    if (command === 'agy') expect(options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    if (!allowedCommands.has(command)) throw new Error('ENOENT');
    if (args[0] === '--version') return { code: 0, stderr: '', stdout: command === 'agy' ? '1.5.22' : `${command} 1.0` };
    if (command === 'claude') return { code: 0, stderr: '', stdout: badAuth || '{"loggedIn":true,"authMethod":"claude.ai"}' };
    if (command === 'agy') {
      expect(args).toEqual(['usage', '--json']);
      return { code: 0, stderr: '', stdout: badAuth || '{"quotas":[{"modelGroup":"gemini-pro","remaining":0.95}]}' };
    }
    return { code: 0, stderr: '', stdout: badAuth || 'Logged in using ChatGPT' };
  });
}

const env = {
  ANTHROPIC_API_KEY: 'do-not-use',
  OPENAI_API_KEY: 'do-not-use',
  GEMINI_API_KEY: 'do-not-use',
  GOOGLE_API_KEY: 'do-not-use',
  GOOGLE_GEMINI_BASE_URL: 'https://api.example.com',
  AGY_ADC_AUTH: 'true',
  ROVE_REVIEW_ALLOW_API_BILLING: '1',
};
describe('available subscription providers', () => {
  it.each([
    [['claude']],
    [['antigravity']],
    [['codex']],
    [['claude', 'antigravity']],
    [['claude', 'codex']],
    [['antigravity', 'codex']],
    [['claude', 'antigravity', 'codex']],
  ])('uses the installed authenticated set %j', async (available) => {
    expect((await detectSubscriptions('repo', { run: probe(available), env })).selected).toEqual(available);
  });
  it('refuses neither and refuses an unsatisfied explicit requirement', async () => {
    await expect(detectSubscriptions('repo', { run: probe([]), env })).rejects.toThrow(/at least one/);
    await expect(detectSubscriptions('repo', { mode: 'both', run: probe(['codex']), env })).rejects.toThrow(/both/);
    await expect(detectSubscriptions('repo', { mode: 'antigravity', run: probe(['claude', 'codex']), env })).rejects.toThrow(/antigravity/);
    expect((await detectSubscriptions('repo', { mode: 'both', run: probe(['claude', 'antigravity']), env })).selected)
      .toEqual(['claude', 'antigravity']);
    expect((await detectSubscriptions('repo', { mode: 'both', run: probe(['claude', 'codex']), env })).selected)
      .toEqual(['claude', 'codex']);
  });
  it('never probes a provider excluded by installed policy', async () => {
    const codexRun = probe(['claude', 'antigravity', 'codex']);
    expect((await detectSubscriptions('repo', { mode: 'codex', run: codexRun, env })).selected).toEqual(['codex']);
    expect(codexRun.mock.calls.every(([command]) => command === 'codex')).toBe(true);
    const agyRun = probe(['claude', 'antigravity', 'codex']);
    expect((await detectSubscriptions('repo', { mode: 'antigravity', run: agyRun, env })).selected).toEqual(['antigravity']);
    expect(agyRun.mock.calls.every(([command]) => command === 'agy')).toBe(true);
  });
  it('does not certify API credentials, misleading text or malformed authentication', async () => {
    await expect(detectSubscriptions('repo', { run: probe(['claude'], '{"loggedIn":true,"authMethod":"api_key"}'), env })).rejects.toThrow(/subscription/);
    await expect(detectSubscriptions('repo', { run: probe(['codex'], 'Not logged in using ChatGPT'), env })).rejects.toThrow(/ChatGPT/);
    await expect(detectSubscriptions('repo', { run: probe(['claude'], '{}'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], 'not json'), env })).rejects.toThrow(/invalid JSON/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{}'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '[]'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{"status":"SUCCESS"}'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{"quotas":[]}'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{"status":"PENDING"}'), env })).rejects.toThrow(/status PENDING/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{"loggedIn":true,"authMethod":"custom"}'), env })).rejects.toThrow(/unexpected shape/);
    await expect(detectSubscriptions('repo', { run: probe(['antigravity'], '{"status":"ERROR","error":"Please sign in"}'), env })).rejects.toThrow(/Please sign in/);
    await expect(detectSubscriptions('repo', {
      run: probe(['antigravity'], '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[]}]}}}'),
      env,
    })).resolves.toMatchObject({ selected: ['antigravity'] });
    const apiKeyAgy = vi.fn(async (command, args) => {
      if (command !== 'agy') throw new Error('ENOENT');
      if (args[0] === '--version') return { code: 0, stdout: '1.5.22', stderr: '' };
      return { code: 2, stdout: '', stderr: 'Usage is unavailable when connected with GEMINI_API_KEY.' };
    });
    await expect(detectSubscriptions('repo', { run: apiKeyAgy, env })).rejects.toThrow(/Gemini API key/);
    const signedOutAgy = vi.fn(async (command, args) => {
      if (command !== 'agy') throw new Error('ENOENT');
      if (args[0] === '--version') return { code: 0, stdout: '1.5.22', stderr: '' };
      return { code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' };
    });
    await expect(detectSubscriptions('repo', { run: signedOutAgy, env })).rejects.toThrow(/not authenticated/);
  });
  it('does not hide optional-provider process cleanup failures', async () => {
    const error = Object.assign(new Error('unverified process tree'), { code: 'PROCESS_TREE_CLEANUP_FAILED' });
    const run = vi.fn(async () => { throw error; });
    await expect(detectSubscriptions('repo', { run, env })).rejects.toBe(error);
  });
  it('strips nested Antigravity harness and synthetic SSH env vars when probing agy', async () => {
    const seen: Array<Record<string, string | undefined>> = [];
    const run = vi.fn(async (command, args, options) => {
      if (command !== 'agy') throw new Error('ENOENT');
      seen.push(options.env);
      if (args[0] === '--version') return { code: 0, stdout: '1.5.22', stderr: '' };
      return { code: 0, stdout: '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}', stderr: '' };
    });
    const nestedEnv = {
      ...env,
      ANTIGRAVITY_AGENT: '1',
      ANTIGRAVITY_APP_DATA_DIR: '/isolated/app-data',
      AGY_ACP_FORCE_FILE_STORAGE: '1',
      GEMINI_HOME: '/isolated/gemini-home',
      SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
      SSH_CLIENT: '127.0.0.1 0 22',
    };
    const result = await detectSubscriptions('repo', { mode: 'antigravity', run, env: nestedEnv });
    expect(result.selected).toEqual(['antigravity']);
    expect(seen).toHaveLength(2);
    for (const callEnv of seen) {
      expect(callEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
      expect(callEnv.ANTIGRAVITY_AGENT).toBeUndefined();
      expect(callEnv.ANTIGRAVITY_APP_DATA_DIR).toBeUndefined();
      expect(callEnv.AGY_ACP_FORCE_FILE_STORAGE).toBeUndefined();
      expect(callEnv.GEMINI_HOME).toBeUndefined();
      expect(callEnv.SSH_CONNECTION).toBeUndefined();
      expect(callEnv.SSH_CLIENT).toBeUndefined();
    }
  });
  it('appends other providers install/auth errors to post-probe hold refusals', async () => {
    const run = vi.fn(async (command, args) => {
      if (command === 'agy') {
        if (args[0] === '--version') return { code: 0, stdout: '1.5.22', stderr: '' };
        return { code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage.' };
      }
      throw new Error('ENOENT');
    });
    const holds = {
      claude: { reason: 'usage-limit', retryAfter: '2026-12-03T00:00:00.000Z', resetAt: '2026-12-03T00:00:00.000Z', message: 'limit' },
      codex: { reason: 'usage-limit', retryAfter: '2026-12-03T00:00:00.000Z', resetAt: '2026-12-03T00:00:00.000Z', message: 'limit' },
    };
    await expect(detectSubscriptions('repo', { mode: 'auto', run, env, holds }))
      .rejects.toThrow(/No review provider is available: claude usage limit reached.*Other providers: antigravity: Antigravity CLI is not authenticated/);
  });
});
