import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { profileFor, providerCommand, providerProfiles } from './modelSettings.mjs';
import {
  antigravityStreamInput,
  buildAntigravityArgs,
  buildAntigravitySettings,
  buildClaudeArgs,
  buildCodexArgs,
  parseAntigravityOutput,
  parseClaudeOutput,
  readBoundedJson,
} from './providers.mjs';
import { antigravityEnvironment, runProcess, subscriptionEnvironment } from './process.mjs';
import { removeTreeWithRetries } from './cleanup.mjs';

/** Explicit paid probe: subscription authentication alone does not prove model access. */
export async function checkModels(repoRoot, { config = {}, selected, runner = runProcess } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'sentinel-model-check-'));
  const checks = [];
  let operationError;
  try {
    const schema = { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    const schemaPath = path.join(directory, 'check.schema.json');
    await writeFile(schemaPath, JSON.stringify(schema), 'utf8');
    const settingsPath = path.join(directory, 'agy-settings.json');
    const env = subscriptionEnvironment({ ...process.env, ROVE_REVIEW_ALLOW_API_BILLING: undefined });
    delete env.ROVE_REVIEW_ALLOW_API_BILLING;
    const agyEnv = antigravityEnvironment(env);
    for (const provider of selected) {
      if (provider === 'antigravity') {
        const resolvedDir = await realpath(directory).catch(() => directory);
        const dirs = resolvedDir === directory ? [directory] : [directory, resolvedDir];
        await writeFile(settingsPath, `${JSON.stringify(buildAntigravitySettings({ checkout: dirs, contextDirectory: dirs }), null, 2)}\n`, 'utf8');
      }
      // Every model and effort any role can request (1.13.0: roles may differ).
      const probes = new Map();
      for (const { model, effort, maxEffort } of providerProfiles(provider, config)) {
        for (const level of [effort, maxEffort]) probes.set(`${model} ${level}`, { model, effort: level });
      }
      for (const [index, { model, effort }] of [...probes.values()].entries()) {
        const profile = { ...profileFor(provider, 'Reviewer', config), model };
        const outputPath = path.join(directory, `${provider}-${index}-${effort}.json`);
        const prompt = 'This is a model-access probe. Do not use tools or read files. Return exactly {"ok":true}.';
        const options = {
          checkout: directory, contextDirectory: directory, schema, schemaPath, settingsPath,
          outputPath, prompt, ...profile, effort,
        };
        const args = provider === 'claude'
          ? buildClaudeArgs(options)
          : provider === 'antigravity'
            ? buildAntigravityArgs({ ...options, stdin: true })
            : buildCodexArgs(options);
        const runOptions = provider === 'antigravity'
          ? {
            cwd: directory,
            env: agyEnv,
            input: antigravityStreamInput(prompt),
            timeoutMs: 60_000,
          }
          : { cwd: directory, env, timeoutMs: 60_000 };
        const result = await runner(providerCommand(provider), args, runOptions);
        const value = provider === 'claude'
          ? parseClaudeOutput(result.stdout)
          : provider === 'antigravity'
            ? parseAntigravityOutput(result.stdout)
            : await readBoundedJson(outputPath);
        if (value?.ok !== true) throw new Error(`${provider} ${profile.model}/${effort} did not complete the model-access probe.`);
        checks.push({ provider, model: profile.model, effort, status: 'pass' });
      }
    }
    return checks;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try { await removeTreeWithRetries(directory); }
    catch (cleanupError) {
      throw new Error(`Model-check cleanup failed: ${cleanupError.message}${operationError ? `; original failure: ${operationError.message}` : ''}`, { cause: cleanupError });
    }
  }
}
