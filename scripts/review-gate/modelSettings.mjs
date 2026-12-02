import { PROVIDER_PROFILE } from './constants.mjs';

export const PROVIDERS = Object.freeze(['claude', 'antigravity', 'codex']);
export const PROVIDER_COMMANDS = Object.freeze({
  claude: 'claude',
  antigravity: 'agy',
  codex: 'codex',
});
export function providerCommand(provider) {
  return PROVIDER_COMMANDS[provider] ?? provider;
}
export const EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// Roles a project may give its own model or effort (1.13.0), by the key used
// in configuration and the profile name used in code.
export const ROLES = Object.freeze({
  scout: 'Scout',
  hypothesis: 'Hypothesis',
  shard: 'Shard',
  reviewer: 'Reviewer',
  coordinator: 'Coordinator',
});
const SETTING_KEYS = ['model', 'effort', 'maxEffort'];
// Codex models that take no `none` or `minimal` effort, each with the first
// Codex CLI measured to accept it under a ChatGPT login (an older one rejects
// the identifier as model_not_found).
export const CODEX_MODEL_CLIENTS = Object.freeze({
  'gpt-6.1-sol': Object.freeze([0, 159, 0]),
  'gpt-6.2-sol': Object.freeze([0, 170, 0]),
});
// First Antigravity CLI version verified with `agy usage --json`, headless
// stream-json stdin, session `--settings`, `--json-schema`, and Gemini 4 Neon.
export const ANTIGRAVITY_MIN_CLIENT = Object.freeze([1, 5, 22]);

/**
 * Whether installed configuration explicitly prefers Codex over Antigravity as
 * the non-Claude peer: true only when the project configured `models.codex`
 * without configuring `models.antigravity`.
 */
export function prefersCodexPeer(config = {}) {
  return Boolean(config?.models?.codex) && !config?.models?.antigravity;
}

/**
 * One provider's settings resolved against `defaults`: the omitted fields
 * come from the defaults, and an omitted ceiling rises to the effort when the
 * effort is above the default ceiling.
 */
function resolveSettings(provider, settings, defaults, label) {
  for (const key of SETTING_KEYS) {
    if (settings[key] !== undefined && typeof settings[key] !== 'string') throw new Error(`${label} ${key} must be a string.`);
  }
  const model = settings.model ?? defaults.model;
  const effort = settings.effort ?? defaults.effort;
  if (typeof model !== 'string' || model.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(model)) {
    throw new Error(`${label} model must be a CLI model identifier of at most 160 characters.`);
  }
  const legacyClaude = provider === 'claude' && /^claude-(?:opus|sonnet)-4-6(?:-|$)/.test(model);
  const neonAntigravity = provider === 'antigravity' && /^gemini-4-neon(?:-|$)/.test(model);
  // A role inherits its provider's ceiling, whatever model it names.
  const defaultCeiling = legacyClaude ? 'high' : defaults.maxEffort;
  const maxEffort = settings.maxEffort ?? (EFFORTS.indexOf(effort) > EFFORTS.indexOf(defaultCeiling) ? effort : defaultCeiling);
  const supported = provider === 'claude' || provider === 'antigravity' || Object.hasOwn(CODEX_MODEL_CLIENTS, model)
    ? EFFORTS.slice(2) : EFFORTS;
  if (!supported.includes(effort) || !supported.includes(maxEffort)) throw new Error(`Invalid ${label} effort or maxEffort for ${model}.`);
  if (legacyClaude && [effort, maxEffort].includes('xhigh')) {
    throw new Error(`${model} does not support xhigh; select high or max explicitly.`);
  }
  if (neonAntigravity && [effort, maxEffort].includes('max')) {
    throw new Error(`${model} does not support max; select low, medium, high, or xhigh explicitly.`);
  }
  if (EFFORTS.indexOf(maxEffort) < EFFORTS.indexOf(effort)) throw new Error(`${label} maxEffort cannot be below effort.`);
  return { model, effort, maxEffort };
}

export function normalizeModels(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('models must be an object.');
  const result = {};
  for (const [provider, settings] of Object.entries(input)) {
    if (!PROVIDERS.includes(provider)) throw new Error(`Unsupported model provider: ${provider}`);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${provider} model settings must be an object.`);
    for (const key of Object.keys(settings)) {
      if (![...SETTING_KEYS, 'roles'].includes(key)) throw new Error(`Unknown ${provider} model setting: ${key}`);
    }
    const resolved = resolveSettings(provider, settings, PROVIDER_PROFILE[`${provider}Reviewer`], provider);
    // Per-role settings (1.13.0) resolve against the provider's own; a role
    // left out uses the provider's settings. Only the roles a project names
    // are kept, so an existing installed policy stays reproducible.
    if (settings.roles !== undefined) {
      if (!settings.roles || typeof settings.roles !== 'object' || Array.isArray(settings.roles)) {
        throw new Error(`${provider} roles must be an object.`);
      }
      const roles = {};
      for (const [role, roleSettings] of Object.entries(settings.roles)) {
        if (!Object.hasOwn(ROLES, role)) throw new Error(`Unknown ${provider} role: ${role}. Expected one of ${Object.keys(ROLES).join(', ')}.`);
        if (!roleSettings || typeof roleSettings !== 'object' || Array.isArray(roleSettings)) throw new Error(`${provider} ${role} settings must be an object.`);
        for (const key of Object.keys(roleSettings)) {
          if (!SETTING_KEYS.includes(key)) throw new Error(`Unknown ${provider} ${role} setting: ${key}`);
        }
        roles[role] = resolveSettings(provider, roleSettings, resolved, `${provider} ${role}`);
      }
      resolved.roles = Object.fromEntries(Object.keys(ROLES).filter((role) => roles[role]).map((role) => [role, roles[role]]));
    }
    result[provider] = resolved;
  }
  return result;
}

export function profileFor(provider, role, config = {}) {
  const defaults = PROVIDER_PROFILE[`${provider}${role}`];
  if (!defaults) throw new Error(`Unsupported review profile: ${provider}/${role}`);
  const settings = normalizeModels(config.models)[provider];
  const roleKey = Object.keys(ROLES).find((key) => ROLES[key] === role);
  const { roles, ...providerSettings } = settings || {};
  return { ...defaults, ...providerSettings, ...(roleKey && roles?.[roleKey] ? roles[roleKey] : {}), role };
}

export function modelSettings(config = {}) {
  const models = normalizeModels(config.models);
  return Object.fromEntries(PROVIDERS.map((provider) => {
    const { model, effort, maxEffort } = models[provider] ?? PROVIDER_PROFILE[`${provider}Reviewer`];
    const roles = models[provider]?.roles;
    return [provider, { model, effort, maxEffort, ...(roles && Object.keys(roles).length ? { roles } : {}) }];
  }));
}

/** Every distinct model and effort pair a provider's roles can request. */
export function providerProfiles(provider, config = {}) {
  const seen = new Map();
  for (const role of Object.values(ROLES)) {
    const { model, effort, maxEffort } = profileFor(provider, role, config);
    const key = `${model}\0${effort}\0${maxEffort}`;
    if (!seen.has(key)) seen.set(key, { model, effort, maxEffort });
  }
  return [...seen.values()];
}

export function isExplicitProviderSubset(mode) {
  return Array.isArray(mode)
    && mode.length > 0
    && mode.every((provider) => PROVIDERS.includes(provider))
    && new Set(mode).size === mode.length;
}

export function formatProviderMode(mode) {
  return Array.isArray(mode) ? mode.join(',') : String(mode);
}

export function selectProviders(mode = 'auto', available = PROVIDERS) {
  const explicitSubset = isExplicitProviderSubset(mode);
  if (!explicitSubset && !['auto', 'both', ...PROVIDERS].includes(mode)) {
    throw new Error(`Invalid provider requirement: ${formatProviderMode(mode)}`);
  }
  if (!Array.isArray(available) || available.some((provider) => !PROVIDERS.includes(provider))) throw new Error('Invalid available provider set.');
  const present = PROVIDERS.filter((provider) => available.includes(provider));
  if (mode === 'auto') {
    if (!present.length) {
      throw new Error('Provider requirement auto cannot be satisfied; install and authenticate at least one native Claude Code, Antigravity, or Codex CLI.');
    }
    return present;
  }
  if (mode === 'both') {
    if (present.length < 2) {
      throw new Error('Provider requirement both cannot be satisfied; install and authenticate at least two native Claude Code, Antigravity, or Codex CLIs.');
    }
    return present;
  }
  if (explicitSubset) {
    const required = PROVIDERS.filter((provider) => mode.includes(provider));
    const missing = required.filter((provider) => !available.includes(provider));
    if (missing.length) {
      throw new Error(`Provider requirement ${required.join(',')} cannot be satisfied; install and authenticate ${missing.join(' and ')}.`);
    }
    return required;
  }
  if (!available.includes(mode)) {
    throw new Error(`Provider requirement ${mode} cannot be satisfied; install and authenticate ${mode}.`);
  }
  return [mode];
}

function clientCompatibilityError(provider, config, availability) {
  const versionText = availability?.[provider]?.version;
  const match = typeof versionText === 'string' ? versionText.match(/\b(\d+)\.(\d+)\.(\d+)\b/) : null;
  if (provider === 'antigravity') {
    const minText = ANTIGRAVITY_MIN_CLIENT.join('.');
    if (!match) {
      return `antigravity ${minText} or later is required; detected version could not be parsed (${String(versionText || 'empty').slice(0, 80)}). Update Antigravity CLI (agy) to ${minText} or later.`;
    }
    const version = match.slice(1).map(Number);
    const differing = version.findIndex((part, index) => part !== ANTIGRAVITY_MIN_CLIENT[index]);
    if (differing !== -1 && version[differing] < ANTIGRAVITY_MIN_CLIENT[differing]) {
      return `antigravity ${minText} or later is required; detected ${version.join('.')}. Update Antigravity CLI (agy) to ${minText} or later.`;
    }
    return null;
  }
  for (const profile of providerProfiles(provider, config)) {
    const minimum = provider === 'codex' && Object.hasOwn(CODEX_MODEL_CLIENTS, profile.model) ? CODEX_MODEL_CLIENTS[profile.model]
      : provider === 'claude' && profile.model === 'claude-opus-5-5' ? [2, 1, 280]
      : provider === 'claude' && profile.model === 'claude-sonnet-5-5' ? [2, 1, 284] : null;
    if (!minimum || !match) continue;
    const version = match.slice(1).map(Number);
    const differing = version.findIndex((part, index) => part !== minimum[index]);
    if (differing !== -1 && version[differing] < minimum[differing]) {
      return `${provider} ${minimum.join('.')} or later is required for ${profile.model}; detected ${version.join('.')}. Update the native CLI, or explicitly configure a model it supports. No fallback model was selected.`;
    }
  }
  return null;
}

export function validateModelClients(config, subscriptions) {
  const mode = config?.providers ?? 'auto';
  const compatible = [];
  const incompatible = [];
  for (const provider of subscriptions.selected) {
    const error = clientCompatibilityError(provider, config, subscriptions.availability);
    if (error) incompatible.push({ provider, error });
    else compatible.push(provider);
  }
  if (!incompatible.length) return subscriptions.selected;
  const satisfied = mode === 'auto'
    ? compatible.length >= 1
    : mode === 'both'
      ? compatible.length >= 2
      : isExplicitProviderSubset(mode)
        ? mode.every((provider) => compatible.includes(provider))
        : compatible.includes(mode);
  if (!satisfied) {
    throw new Error(incompatible.map((entry) => entry.error).join(' '));
  }
  subscriptions.selected = compatible;
  for (const { provider, error } of incompatible) {
    subscriptions.availability[provider] = {
      ...(subscriptions.availability[provider] ?? {}),
      available: false,
      error,
    };
  }
  return compatible;
}
