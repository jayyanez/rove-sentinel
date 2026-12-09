import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PROVIDERS, normalizeModels } from './modelSettings.mjs';

export const CONFIG_FILE = '.rove-sentinel.json';

// `rove` is the earlier spelling of `required`. It stays as written, never
// rewritten to the new name: an installed policy's digest covers these values.
const GUI_EVIDENCE_MODES = ['none', 'required', 'rove'];
const REQUIRES_GUI_EVIDENCE = ['required', 'rove'];

export const requiresGuiEvidence = (config) => REQUIRES_GUI_EVIDENCE.includes(config?.guiEvidence);

function relativeFile(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes(':') ||
      value.startsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${label} must be a repository-relative path using forward slashes.`);
  }
  return value;
}

/** Only installation reads repository configuration; reviews use its frozen snapshot. */
export function normalizeConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Sentinel configuration must be an object.');
  const allowed = ['schemaVersion', 'charter', 'lessons', 'guiEvidence', 'guiEvidenceLayout', 'clippy', 'clippyCrates', 'highRiskPaths', 'scriptPaths', 'trustedAuthors', 'providers', 'models', 'lintLanes', 'lintCommands', 'maxShards', 'pathRules', 'p3Mode', 'allowanceFloorPercent'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Unknown Sentinel configuration key: ${key}`);
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1) throw new Error('Unsupported Sentinel configuration schema.');
  const guiEvidence = input.guiEvidence ?? 'none';
  if (!GUI_EVIDENCE_MODES.includes(guiEvidence)) throw new Error('guiEvidence must be none or required.');
  const clippy = input.clippy ?? false;
  if (typeof clippy !== 'boolean') throw new Error('clippy must be a boolean.');
  const trustedAuthors = input.trustedAuthors ?? [];
  if (input.providers !== undefined && !['auto', 'both', ...PROVIDERS].includes(input.providers)) {
    throw new Error('providers must be auto, both, claude, antigravity, or codex.');
  }
  if (input.p3Mode !== undefined && !['require-disposition', 'informational'].includes(input.p3Mode)) {
    throw new Error('p3Mode must be require-disposition or informational.');
  }
  if (!Array.isArray(trustedAuthors) || trustedAuthors.length > 100 ||
      trustedAuthors.some((name) => typeof name !== 'string' || !/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(name))) {
    throw new Error('trustedAuthors must contain at most 100 GitHub logins.');
  }
  return {
    schemaVersion: 1,
    charter: input.charter == null ? null : relativeFile(input.charter, 'charter'),
    lessons: input.lessons == null ? null : relativeFile(input.lessons, 'lessons'),
    guiEvidence,
    clippy,
    trustedAuthors: [...new Set(trustedAuthors.map((name) => name.toLowerCase()))].sort(),
    // Omitted new fields stay omitted so an existing installed policy remains
    // reproducible. Engine defaults are bound separately by GATE_VERSION.
    ...(input.clippyCrates !== undefined ? { clippyCrates: normalizeClippyCrates(input.clippyCrates) } : {}),
    ...(input.guiEvidenceLayout !== undefined ? { guiEvidenceLayout: normalizeGuiEvidenceLayout(input.guiEvidenceLayout) } : {}),
    ...(input.highRiskPaths !== undefined ? { highRiskPaths: normalizeRepositoryPaths(input.highRiskPaths, 'highRiskPaths') } : {}),
    ...(input.scriptPaths !== undefined ? { scriptPaths: normalizeRepositoryPaths(input.scriptPaths, 'scriptPaths') } : {}),
    ...(input.providers !== undefined ? { providers: input.providers } : {}),
    ...(input.models !== undefined ? { models: normalizeModels(input.models) } : {}),
    ...(input.lintLanes !== undefined ? { lintLanes: normalizeLintLanes(input.lintLanes) } : {}),
    ...(input.maxShards !== undefined ? { maxShards: normalizeMaxShards(input.maxShards) } : {}),
    ...(input.lintCommands !== undefined ? { lintCommands: normalizeLintCommands(input.lintCommands) } : {}),
    ...(input.pathRules !== undefined ? { pathRules: normalizePathRules(input.pathRules) } : {}),
    ...(input.p3Mode !== undefined ? { p3Mode: input.p3Mode } : {}),
    ...(input.allowanceFloorPercent !== undefined ? { allowanceFloorPercent: normalizeAllowanceFloor(input.allowanceFloorPercent) } : {}),
  };
}

/**
 * The share of a usage window below which a provider, or one of its review
 * accounts, is passed over while another is usable (1.24.0). 0 turns that
 * choice off; the engine's default applies when the key is omitted.
 */
function normalizeAllowanceFloor(value) {
  if (!Number.isInteger(value) || value < 0 || value > 90) throw new Error('allowanceFloorPercent must be a whole number from 0 to 90.');
  return value;
}

/** The folders of the crates Clippy runs in; without this list it finds them by their Cargo.toml. */
function normalizeClippyCrates(input) {
  if (!Array.isArray(input) || !input.length || input.length > 64) throw new Error('clippyCrates must be a list of 1 to 64 folders.');
  return [...new Set(input.map((folder) => (folder === '.' ? folder : relativeFile(folder, 'clippyCrates entry'))))].sort();
}

/** Files or folders of the repository; a folder takes in all that is under it. */
function normalizeRepositoryPaths(input, label) {
  if (!Array.isArray(input) || !input.length || input.length > 64) throw new Error(`${label} must be a list of 1 to 64 paths.`);
  return [...new Set(input.map((entry) => relativeFile(typeof entry === 'string' ? entry.replace(/\/$/, '') : entry, `${label} entry`)))].sort();
}

/** True when `file` is one of `paths`, or under one of them. */
export function isUnderPaths(file, paths) {
  return (paths ?? []).some((entry) => file === entry || file.startsWith(`${entry}/`));
}

function normalizePattern(value, label) {
  if (typeof value !== 'string' || !value || value.length > 200) throw new Error(`${label} must be a regular expression of at most 200 characters.`);
  try {
    new RegExp(value);
  } catch (error) {
    throw new Error(`${label} is not a valid regular expression: ${error.message}`);
  }
  return value;
}

/** Where a project keeps its GUI evidence; every field has a default (guiEvidence.mjs). */
function normalizeGuiEvidenceLayout(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('guiEvidenceLayout must be an object.');
  const allowed = ['guiFiles', 'testFiles', 'reviewsFolder', 'controlRegistry', 'controlSources', 'sharedPrimitives', 'captureCommand'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`Unknown guiEvidenceLayout setting: ${key}`);
  }
  const { guiFiles, testFiles, reviewsFolder, controlRegistry, controlSources, sharedPrimitives, captureCommand } = input;
  if (guiFiles !== undefined && (!Array.isArray(guiFiles) || !guiFiles.length || guiFiles.length > 32)) {
    throw new Error('guiEvidenceLayout.guiFiles must be a list of 1 to 32 regular expressions.');
  }
  if (captureCommand !== undefined && (typeof captureCommand !== 'string' || !captureCommand || captureCommand.length > 200)) {
    throw new Error('guiEvidenceLayout.captureCommand must be a command of at most 200 characters.');
  }
  return {
    ...(guiFiles !== undefined ? { guiFiles: guiFiles.map((pattern) => normalizePattern(pattern, 'guiEvidenceLayout.guiFiles entry')) } : {}),
    ...(testFiles !== undefined ? { testFiles: normalizePattern(testFiles, 'guiEvidenceLayout.testFiles') } : {}),
    ...(reviewsFolder !== undefined ? { reviewsFolder: relativeFile(reviewsFolder, 'guiEvidenceLayout.reviewsFolder') } : {}),
    ...(controlRegistry !== undefined ? { controlRegistry: relativeFile(controlRegistry, 'guiEvidenceLayout.controlRegistry') } : {}),
    ...(controlSources !== undefined ? { controlSources: normalizePattern(controlSources, 'guiEvidenceLayout.controlSources') } : {}),
    ...(sharedPrimitives !== undefined ? { sharedPrimitives: normalizePattern(sharedPrimitives, 'guiEvidenceLayout.sharedPrimitives') } : {}),
    ...(captureCommand !== undefined ? { captureCommand } : {}),
  };
}

/**
 * The most shards one round of a large change may have (1.14.0): depth
 * against time. 8 keeps the behavior before 1.14.0; every 8 more add a wave
 * of reviewers.
 */
function normalizeMaxShards(value) {
  if (!Number.isInteger(value) || value < 8 || value > 128) throw new Error('maxShards must be a whole number from 8 to 128.');
  return value;
}

const LINT_LANES = ['shellcheck', 'actionlint', 'gitleaks', 'ruff', 'oxlint', 'hadolint'];
// Built-in names reserved since 1.13.0. Newer built-in lanes (`oxlint`,
// `hadolint`) remain allowed in `lintCommands` so existing installed policies
// stay loadable across upgrades (their project command overrides the built-in
// lane in lint.mjs).
const RESERVED_LINT_COMMAND_NAMES = ['markdownlint', 'clippy', 'shellcheck', 'actionlint', 'gitleaks', 'ruff'];

/**
 * Path-scoped review instructions: each rule matches files via a regular
 * expression and is injected only into shards containing matching files.
 */
function normalizePathRules(input) {
  if (!Array.isArray(input) || !input.length || input.length > 32) {
    throw new Error('pathRules must be a list of 1 to 32 rules.');
  }
  return input.map((rule, index) => {
    const label = `pathRules[${index}]`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error(`${label} must be an object.`);
    for (const key of Object.keys(rule)) {
      if (!['match', 'instructions'].includes(key)) throw new Error(`Unknown ${label} setting: ${key}`);
    }
    const match = normalizePattern(rule.match, `${label}.match`);
    if (typeof rule.instructions !== 'string' || !rule.instructions.trim() || rule.instructions.length > 1000) {
      throw new Error(`${label}.instructions must be a non-empty string of at most 1000 characters.`);
    }
    return { match, instructions: rule.instructions.trim() };
  });
}

/** Return the pathRules matching at least one file in `files`. */
export function matchingPathRules(files, pathRules) {
  if (!Array.isArray(pathRules) || !pathRules.length || !Array.isArray(files) || !files.length) return [];
  const normalized = files.map((file) => String(file || '').replace(/\\/g, '/'));
  return pathRules.filter((rule) => {
    try {
      const pattern = new RegExp(rule.match);
      return normalized.some((file) => pattern.test(file));
    } catch {
      return false;
    }
  });
}

/** Built-in linter lanes a project turns off; every lane is on by default. */
function normalizeLintLanes(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('lintLanes must be an object.');
  for (const [lane, enabled] of Object.entries(input)) {
    if (!LINT_LANES.includes(lane)) throw new Error(`Unknown lint lane: ${lane}. Expected one of ${LINT_LANES.join(', ')}.`);
    if (typeof enabled !== 'boolean') throw new Error(`lintLanes.${lane} must be true or false.`);
  }
  return Object.fromEntries(LINT_LANES.filter((lane) => lane in input).map((lane) => [lane, input[lane]]));
}

/**
 * Project lint commands (1.13.0). They execute the project's toolchain and
 * configuration from the reviewed head, so only installed (trusted) policy
 * can list them.
 */
function normalizeLintCommands(input) {
  if (!Array.isArray(input) || input.length > 8) throw new Error('lintCommands must be a list of at most 8 commands.');
  const names = new Set();
  return input.map((command, index) => {
    const label = `lintCommands[${index}]`;
    if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error(`${label} must be an object.`);
    for (const key of Object.keys(command)) {
      if (!['name', 'run', 'format', 'files', 'scope', 'timeoutMinutes', 'nodeModules'].includes(key)) throw new Error(`Unknown ${label} setting: ${key}`);
    }
    if (typeof command.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(command.name)) throw new Error(`${label}.name must be lower-case letters, digits and dashes.`);
    if (RESERVED_LINT_COMMAND_NAMES.includes(command.name) || names.has(command.name)) throw new Error(`${label}.name ${command.name} is already used.`);
    names.add(command.name);
    if (!Array.isArray(command.run) || !command.run.length || command.run.length > 64 ||
        command.run.some((arg) => typeof arg !== 'string' || !arg || arg.length > 500)) {
      throw new Error(`${label}.run must be a list of 1 to 64 non-empty strings: the program and its arguments.`);
    }
    if (!['unix', 'tsc'].includes(command.format)) throw new Error(`${label}.format must be unix or tsc.`);
    if (command.files !== undefined) {
      if (typeof command.files !== 'string' || !command.files || command.files.length > 200) throw new Error(`${label}.files must be a regular expression of at most 200 characters.`);
      try {
        new RegExp(command.files);
      } catch (error) {
        throw new Error(`${label}.files is not a valid regular expression: ${error.message}`);
      }
    }
    if (command.scope !== undefined && !['added-lines', 'changed-files', 'all'].includes(command.scope)) throw new Error(`${label}.scope must be added-lines, changed-files, or all.`);
    if (command.timeoutMinutes !== undefined && (!Number.isInteger(command.timeoutMinutes) || command.timeoutMinutes < 1 || command.timeoutMinutes > 15)) {
      throw new Error(`${label}.timeoutMinutes must be a whole number from 1 to 15.`);
    }
    if (command.nodeModules !== undefined && typeof command.nodeModules !== 'boolean') throw new Error(`${label}.nodeModules must be true or false.`);
    return {
      name: command.name,
      run: [...command.run],
      format: command.format,
      ...(command.files !== undefined ? { files: command.files } : {}),
      scope: command.scope ?? 'added-lines',
      timeoutMinutes: command.timeoutMinutes ?? 5,
      nodeModules: command.nodeModules ?? false,
    };
  });
}

/**
 * A repository's `.rove-sentinel.json`, or the defaults when it has none. A
 * `file` named explicitly (a local installation's configuration, kept outside
 * the repository) must exist: a missing one is never read as the defaults.
 */
export async function readConfig(repoRoot, { file } = {}) {
  try {
    return normalizeConfig(JSON.parse(await readFile(file ?? path.join(repoRoot, CONFIG_FILE), 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT' && !file) return normalizeConfig();
    throw error;
  }
}
