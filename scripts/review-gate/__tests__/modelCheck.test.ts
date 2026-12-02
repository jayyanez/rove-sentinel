import { access, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { checkModels } from '../modelCheck.mjs';
import { LIMITS } from '../constants.mjs';

describe('explicit model-access probes', () => {
  it('rejects oversized structured output and removes the probe directory', async () => {
    let directory = '';
    const runner = async (_command, args, options) => {
      directory = options.cwd;
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      await writeFile(outputPath, JSON.stringify({ ok: true, extra: 'x'.repeat(LIMITS.maxProcessOutputBytes) }));
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(checkModels('repo', { selected: ['codex'], runner })).rejects.toThrow(/output exceeded/);
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('probes every model and effort a role can request, once each (1.13.0)', async () => {
    const calls: string[] = [];
    const runner = async (_command, args) => {
      calls.push(`${args[args.indexOf('--model') + 1]}/${args.find((arg: string) => arg.startsWith('model_reasoning_effort='))}`);
      const outputPath = args[args.indexOf('--output-last-message') + 1];
      await writeFile(outputPath, JSON.stringify({ ok: true }));
      return { code: 0, stdout: '', stderr: '' };
    };
    const config = { models: { codex: { effort: 'high', roles: { scout: { effort: 'medium' }, shard: { effort: 'high' } } } } };
    const checks = await checkModels('repo', { selected: ['codex'], runner, config });
    expect(checks.map((check) => check.effort)).toEqual(['medium', 'xhigh', 'high']);
    expect(new Set(calls).size).toBe(calls.length);
    expect(calls).toEqual([
      'gpt-6.2-sol/model_reasoning_effort="medium"',
      'gpt-6.2-sol/model_reasoning_effort="xhigh"',
      'gpt-6.2-sol/model_reasoning_effort="high"',
    ]);
  });

  it('probes Antigravity via agy stream-json with read-only settings and cleans up its probe directory', async () => {
    let directory = '';
    const calls: Array<{ command: string; model: string; effort: string; hasSettings: boolean; input: string }> = [];
    const runner = async (command: string, args: string[], options: { cwd: string; env: Record<string, string>; input: string }) => {
      directory = options.cwd;
      expect(options.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
      expect(args).toContain('--disable-slash-commands');
      expect(args).toContain('--sandbox');
      expect(args).toContain('--input-format');
      expect(args).toContain('stream-json');
      expect(args).not.toContain('--add-dir');
      calls.push({
        command,
        model: args[args.indexOf('--model') + 1],
        effort: args[args.indexOf('--effort') + 1],
        hasSettings: args.includes('--settings'),
        input: options.input,
      });
      return {
        code: 0,
        stdout: `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { ok: true } } })}\n`,
        stderr: '',
      };
    };
    const checks = await checkModels('repo', { selected: ['antigravity'], runner });
    expect(checks).toEqual([
      { provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', status: 'pass' },
      { provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh', status: 'pass' },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.command === 'agy' && call.model === 'gemini-4-neon' && call.hasSettings)).toBe(true);
    expect(JSON.parse(calls[0].input)).toMatchObject({ event: 'user', message: { content: expect.stringContaining('{"ok":true}') } });
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
