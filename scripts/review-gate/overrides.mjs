import { EFFORTS, PROVIDERS, normalizeModels } from './modelSettings.mjs';
import { hashText, readBranchOverride } from './storage.mjs';

/**
 * Temporary, branch/PR-scoped provider, model, and effort overrides (1.23.0).
 *
 * Overrides live only in Sentinel's local state directory keyed by
 * `(baseSha, branch)` — never in repository files and never as the project's
 * new default — and automatically apply across follow-up rounds, pre-push
 * reviews, and PR watcher syncs until the branch moves onto a new base, a new
 * branch starts, or `--provider auto` clears the override.
 *
 * Overrides remain bounded by the installed policy's guardrails: they never
 * reduce `providers: "both"` below two providers, never switch away from an
 * explicit single-provider policy, never bypass model/effort or CLI version
 * validation, and never enable API billing.
 */

export function parseProviderOverride(raw) {
  if (raw === undefined || raw === null) {
    return { provided: false, clear: false, providers: null };
  }
  if (typeof raw !== 'string') {
    throw new Error('--provider must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--provider requires a non-empty value (auto, claude, antigravity, codex, or a comma-separated list).');
  }
  const parts = trimmed.split(',').map((part) => part.trim().toLowerCase());
  if (parts.some((part) => !part)) {
    throw new Error(`Invalid --provider value "${trimmed}": empty provider entry.`);
  }
  if (parts.length === 1 && parts[0] === 'auto') {
    return { provided: true, clear: true, providers: null };
  }
  const seen = new Set();
  for (const part of parts) {
    if (part === 'auto') {
      throw new Error(`Invalid --provider value "${trimmed}": "auto" cannot be combined with explicit providers.`);
    }
    if (!PROVIDERS.includes(part)) {
      throw new Error(`Invalid --provider value "${part}". Expected auto, or a comma-separated subset of ${PROVIDERS.join(', ')}.`);
    }
    if (seen.has(part)) {
      throw new Error(`Duplicate provider "${part}" in --provider.`);
    }
    seen.add(part);
  }
  return {
    provided: true,
    clear: false,
    providers: PROVIDERS.filter((provider) => seen.has(provider)),
  };
}

function parseQualifiedEntries(raw, { flagName, lowercaseValue = false }) {
  const parts = raw.split(',').map((part) => part.trim());
  const map = {};
  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid ${flagName} value "${raw}": empty entry.`);
    }
    const colon = part.indexOf(':');
    if (colon <= 0) {
      throw new Error(`Invalid ${flagName} entry "${part}". When listing multiple entries, qualify each as provider:value (for example codex:value).`);
    }
    const provider = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (!PROVIDERS.includes(provider)) {
      throw new Error(`Unknown provider "${provider}" in ${flagName}. Expected one of ${PROVIDERS.join(', ')}.`);
    }
    if (!value) {
      throw new Error(`Missing value for ${provider} in ${flagName}.`);
    }
    if (Object.hasOwn(map, provider)) {
      throw new Error(`Duplicate provider "${provider}" in ${flagName}.`);
    }
    map[provider] = lowercaseValue ? value.toLowerCase() : value;
  }
  return map;
}

export function parseModelOverride(raw, { targetProviders }) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new Error('--model must be a string.');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--model requires a non-empty value.');
  if (trimmed.includes(',')) {
    return parseQualifiedEntries(trimmed, { flagName: '--model', lowercaseValue: false });
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const prefix = trimmed.slice(0, colon).trim().toLowerCase();
    const rest = trimmed.slice(colon + 1).trim();
    if (PROVIDERS.includes(prefix)) {
      if (!rest) throw new Error(`Missing model identifier for ${prefix} in --model.`);
      return { [prefix]: rest };
    }
  }
  if (!Array.isArray(targetProviders) || targetProviders.length !== 1) {
    throw new Error(
      `Bare --model "${trimmed}" requires a single provider (pass --provider claude|antigravity|codex, or qualify as provider:model such as codex:${trimmed}).`,
    );
  }
  return { [targetProviders[0]]: trimmed };
}

export function parseEffortOverride(raw, { targetProviders }) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new Error('--effort must be a string.');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--effort requires a non-empty value.');
  if (trimmed.includes(',')) {
    return parseQualifiedEntries(trimmed, { flagName: '--effort', lowercaseValue: true });
  }
  const colon = trimmed.indexOf(':');
  if (colon !== -1) {
    return parseQualifiedEntries(trimmed, { flagName: '--effort', lowercaseValue: true });
  }
  const effort = trimmed.toLowerCase();
  const targets = Array.isArray(targetProviders) && targetProviders.length ? targetProviders : PROVIDERS;
  return Object.fromEntries(targets.map((provider) => [provider, effort]));
}

function validateStoredOverrideShape(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new Error('Stored branch override record must be an object.');
  }
  let providers = null;
  if (stored.providers !== undefined && stored.providers !== null) {
    if (!Array.isArray(stored.providers) || !stored.providers.length) {
      throw new Error('Stored branch override providers must be a non-empty array.');
    }
    const seen = new Set();
    for (const provider of stored.providers) {
      if (!PROVIDERS.includes(provider) || seen.has(provider)) {
        throw new Error(`Invalid provider entry in stored branch override: ${String(provider)}.`);
      }
      seen.add(provider);
    }
    providers = PROVIDERS.filter((provider) => seen.has(provider));
  }
  let models = null;
  if (stored.models !== undefined && stored.models !== null) {
    if (typeof stored.models !== 'object' || Array.isArray(stored.models)) {
      throw new Error('Stored branch override models must be an object.');
    }
    models = {};
    for (const [provider, settings] of Object.entries(stored.models)) {
      if (!PROVIDERS.includes(provider)) {
        throw new Error(`Unknown provider "${provider}" in stored branch override models.`);
      }
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error(`Invalid model override settings for ${provider} in stored branch override.`);
      }
      for (const key of Object.keys(settings)) {
        if (key !== 'model' && key !== 'effort') {
          throw new Error(`Unsupported key "${key}" in stored branch override for ${provider}.`);
        }
      }
      const entry = {};
      if (settings.model !== undefined) {
        if (typeof settings.model !== 'string' || !settings.model.trim()) {
          throw new Error(`Invalid model override for ${provider} in stored branch override.`);
        }
        entry.model = settings.model.trim();
      }
      if (settings.effort !== undefined) {
        if (typeof settings.effort !== 'string' || !settings.effort.trim()) {
          throw new Error(`Invalid effort override for ${provider} in stored branch override.`);
        }
        entry.effort = settings.effort.trim().toLowerCase();
      }
      if (Object.keys(entry).length) models[provider] = entry;
    }
    if (!Object.keys(models).length) models = null;
  }
  return { providers, models };
}

function validateAndBuildEffective({ providers, models, installedConfig = {}, branch = null, clear = false }) {
  const installedProviders = installedConfig?.providers ?? 'auto';
  if (providers) {
    if (installedProviders === 'both' && providers.length < 2) {
      throw new Error(
        `Installed policy requires providers: "both" (at least two providers); temporary --provider ${providers.join(',')} cannot reduce the review to a single provider. Select at least two providers (for example --provider claude,codex), or clear with --provider auto.`,
      );
    }
    if (PROVIDERS.includes(installedProviders) && (providers.length !== 1 || providers[0] !== installedProviders)) {
      throw new Error(
        `Installed policy requires providers: "${installedProviders}"; temporary --provider ${providers.join(',')} cannot switch to another provider. You may still pass --model or --effort for ${installedProviders}, or clear with --provider auto.`,
      );
    }
  }
  const effectiveProviderMode = providers ?? installedProviders;
  const allowedModelProviders = Array.isArray(effectiveProviderMode)
    ? effectiveProviderMode
    : PROVIDERS.includes(effectiveProviderMode)
      ? [effectiveProviderMode]
      : PROVIDERS;

  let canonicalModels = null;
  if (models && Object.keys(models).length) {
    canonicalModels = {};
    for (const provider of Object.keys(models)) {
      if (!allowedModelProviders.includes(provider)) {
        throw new Error(
          `Temporary model/effort override names ${provider}, which is not in the active provider set (${allowedModelProviders.join(', ')}).`,
        );
      }
    }
    for (const provider of PROVIDERS) {
      if (!models[provider]) continue;
      const patch = models[provider];
      const entry = {
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      };
      if (Object.keys(entry).length) canonicalModels[provider] = entry;
    }
    if (!Object.keys(canonicalModels).length) canonicalModels = null;
  }

  const canonicalProviders = providers ? PROVIDERS.filter((provider) => providers.includes(provider)) : null;
  if (!canonicalProviders && !canonicalModels) {
    return {
      active: false,
      clear,
      record: null,
      reviewOverride: null,
      reviewOverrideDigest: null,
      effectiveConfig: installedConfig,
      effectiveProviderMode: installedProviders,
    };
  }

  // Merge model/effort overrides onto the installed models configuration.
  // An explicit override for a provider applies uniformly across all of its
  // roles while preserving any installed `maxEffort` ceiling (raising it only
  // to an explicitly requested higher `--effort`, or clamping Claude 4.6's
  // unsupported `xhigh` ceiling down to `high` when switching to that model).
  const mergedModels = { ...(installedConfig?.models || {}) };
  if (canonicalModels) {
    for (const [provider, patch] of Object.entries(canonicalModels)) {
      const existing = installedConfig?.models?.[provider];
      const base = existing && typeof existing === 'object' ? { ...existing } : {};
      delete base.roles;
      if (patch.model !== undefined) base.model = patch.model;
      if (patch.effort !== undefined) base.effort = patch.effort;
      const legacyClaude = provider === 'claude' && typeof base.model === 'string' && /^claude-(?:opus|sonnet)-4-6(?:-|$)/.test(base.model);
      if (patch.model !== undefined && patch.effort === undefined && legacyClaude && base.effort === 'xhigh') {
        base.effort = 'high';
      }
      if (typeof base.maxEffort === 'string') {
        if (
          patch.effort !== undefined
          && EFFORTS.includes(patch.effort)
          && EFFORTS.includes(base.maxEffort)
          && EFFORTS.indexOf(patch.effort) > EFFORTS.indexOf(base.maxEffort)
        ) {
          base.maxEffort = patch.effort;
        } else if (
          patch.model !== undefined
          && patch.effort !== 'xhigh'
          && legacyClaude
          && base.maxEffort === 'xhigh'
        ) {
          base.maxEffort = 'high';
        }
      }
      mergedModels[provider] = base;
    }
  }
  const normalizedModels = normalizeModels(mergedModels);
  const record = {
    ...(canonicalProviders ? { providers: canonicalProviders } : {}),
    ...(canonicalModels ? { models: canonicalModels } : {}),
  };
  const reviewOverride = {
    scope: branch ? 'branch' : 'one-shot',
    ...record,
  };
  const reviewOverrideDigest = hashText(JSON.stringify(reviewOverride), 40);
  const effectiveConfig = {
    ...installedConfig,
    providers: effectiveProviderMode,
    models: normalizedModels,
  };
  return {
    active: true,
    clear: false,
    record,
    reviewOverride,
    reviewOverrideDigest,
    effectiveConfig,
    effectiveProviderMode,
  };
}

/**
 * Resolve the effective temporary override for a review run from either explicit
 * CLI flags (`cli`) or a persisted branch override record (`stored`).
 *
 * Passing any CLI override flag (`provider`, `model`, `effort`) replaces the
 * branch's stored override rather than merging with it; `--provider auto`
 * without `--model` or `--effort` clears the stored override completely.
 */
export function resolveBranchOverride({
  cli = null,
  stored = null,
  installedConfig = {},
  branch = null,
} = {}) {
  const hasCli = Boolean(
    cli && (cli.provider !== undefined || cli.model !== undefined || cli.effort !== undefined),
  );
  if (hasCli) {
    const parsedProvider = parseProviderOverride(cli.provider);
    const installedProviders = installedConfig?.providers ?? 'auto';
    const providerTargets = parsedProvider.providers
      ?? (PROVIDERS.includes(installedProviders) ? [installedProviders] : PROVIDERS);
    const modelMap = parseModelOverride(cli.model, { targetProviders: providerTargets });
    const effortTargets = parsedProvider.providers
      ?? (modelMap ? PROVIDERS.filter((provider) => Object.hasOwn(modelMap, provider)) : null)
      ?? (PROVIDERS.includes(installedProviders) ? [installedProviders] : PROVIDERS);
    const effortMap = parseEffortOverride(cli.effort, { targetProviders: effortTargets });
    const merged = {};
    for (const provider of PROVIDERS) {
      const model = modelMap?.[provider];
      const effort = effortMap?.[provider];
      if (model !== undefined || effort !== undefined) {
        merged[provider] = {
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
        };
      }
    }
    return validateAndBuildEffective({
      providers: parsedProvider.providers,
      models: Object.keys(merged).length ? merged : null,
      installedConfig,
      branch,
      clear: parsedProvider.clear && !Object.keys(merged).length,
    });
  }

  if (stored) {
    try {
      const parsed = validateStoredOverrideShape(stored);
      return validateAndBuildEffective({
        providers: parsed.providers,
        models: parsed.models,
        installedConfig,
        branch,
        clear: false,
      });
    } catch (error) {
      throw new Error(
        `Stored temporary branch override${branch ? ` for ${branch}` : ''} is incompatible with the installed policy: ${error?.message || String(error)} Rerun with --provider auto to clear it.`,
        { cause: error },
      );
    }
  }

  return validateAndBuildEffective({
    providers: null,
    models: null,
    installedConfig,
    branch,
    clear: false,
  });
}

/**
 * Active stored branch override digest for `(baseSha, branch)`, validated
 * against the installed policy, or null when no override is active. Used by
 * `pre-push` and the GitHub PR watcher so attestation and outcome reuse match
 * `runGate`'s exact override-compatibility contract.
 */
export async function activeBranchOverrideDigest(
  paths,
  { baseSha, branch, installedConfig = {}, now = Date.now(), removeCorrupt = true } = {},
) {
  if (!baseSha || !branch) return null;
  const stored = await readBranchOverride(paths, { baseSha, branch }, { now, removeCorrupt });
  if (!stored) return null;
  return resolveBranchOverride({ stored, installedConfig, branch }).reviewOverrideDigest;
}

/** Sanitized, single-line summary safe for terminal output and PR comments. */
export function formatReviewOverride(override) {
  if (!override || typeof override !== 'object') return '';
  const parts = [];
  if (Array.isArray(override.providers) && override.providers.length) {
    parts.push(`providers=${override.providers.join(',')}`);
  }
  const models = override.models && typeof override.models === 'object' ? override.models : null;
  if (models) {
    const modelParts = PROVIDERS.filter((provider) => models[provider]).map((provider) => {
      const entry = models[provider];
      if (entry.model && entry.effort) return `${provider}=${entry.model} (effort ${entry.effort})`;
      if (entry.model) return `${provider}=${entry.model}`;
      if (entry.effort) return `${provider}=effort ${entry.effort}`;
      return '';
    }).filter(Boolean);
    if (modelParts.length) parts.push(modelParts.join(', '));
  }
  return parts.join('; ');
}
