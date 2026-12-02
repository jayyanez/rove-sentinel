import { isUnderPaths } from './config.mjs';
import { LIMITS } from './constants.mjs';
import { PROVIDERS } from './modelSettings.mjs';

// Prose markup only (1.13.0). Plain `.txt` names build and dependency inputs
// (CMakeLists.txt, requirements.txt) and MDX carries executable JSX, so
// neither may mint the model-free documentation skip.
const DOC_ONLY = /\.(?:md|markdown|rst|adoc)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/i;

const HIGH_RISK_PATHS = [
  // What instructs an agent, in any repository.
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/,
  /^\.(?:agents|claude|grok)\/skills\//,
  // Sentinel's own files: its hook and configuration in any repository, and its
  // engine and policy templates where they live. A project adds its own paths
  // with `highRiskPaths`.
  /^\.githooks\//,
  /^\.rove-sentinel\.json$/,
  /^docs\/review-gate-recall-ledger\.md$/,
  /^scripts\/review-gate\//,
  /^templates\//,
  /^(?!.*\.(?:md|markdown|rst|adoc)$).*(?:permissions|capabilities)/i,
  // Generic trust boundaries (1.13.0): CI definitions run with repository
  // secrets and write tokens; database migrations change persisted data.
  /^\.github\/workflows\//,
  /(?:^|\/)\.gitlab-ci\.ya?ml$/i,
  /(?:^|\/)migrations?\//i,
  // Dependency manifests, and any tool's own configuration file.
  /(?:package|pnpm-lock)\.(?:json|yaml|yml)$/i,
  /\.(?:config|conf)\.(?:[^/]*\.)?(?!(?:md|markdown|rst|adoc|txt)$)[a-z0-9]+$/i,
];

const HIGH_RISK_TOKENS = [
  /\b(?:credential|secret|certificate|sandbox|bypass|spawn_blocking)\b/i,
  /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|AGY_ADC_AUTH|keyring)\b/,
];

const RISK_RANK = { skip: 0, low: 1, medium: 2, high: 3 };

export function changedPatchText(patch) {
  return String(patch || '')
    .split(/\r?\n/)
    .filter((line) => (
      (line.startsWith('+') && !line.startsWith('+++')) ||
      (line.startsWith('-') && !line.startsWith('---'))
    ))
    .join('\n');
}

function classifyAutomaticRisk({ files, patch, changedLines, config = {} }) {
  if (files.length === 0) return { level: 'skip', reasons: ['no changed files'] };
  const reasons = [];
  const riskyPaths = files.filter((file) => [config.charter, config.lessons].includes(file) || isUnderPaths(file, config.highRiskPaths) || HIGH_RISK_PATHS.some((pattern) => pattern.test(file)));
  if (riskyPaths.length) reasons.push(`high-risk paths: ${riskyPaths.slice(0, 5).join(', ')}`);
  if (!riskyPaths.length && files.every((file) => DOC_ONLY.test(file))) {
    return { level: 'skip', reasons: ['documentation-only diff'] };
  }
  if (HIGH_RISK_TOKENS.some((pattern) => pattern.test(changedPatchText(patch)))) {
    reasons.push('credential, sandbox, or host-secret boundary changed');
  }
  if (files.length > 20 || changedLines > 1000) {
    reasons.push(`large change surface: ${files.length} files / ${changedLines} lines`);
  }
  if (reasons.length) return { level: 'high', reasons };

  if (files.every((file) => TEST_FILE.test(file)) && changedLines <= 250) {
    return { level: 'low', reasons: ['bounded test-only change'] };
  }
  if (files.length <= 2 && changedLines <= 80) {
    return { level: 'low', reasons: ['small non-trivial change'] };
  }
  return {
    level: 'medium',
    reasons: [`ordinary change surface: ${files.length} files / ${changedLines} lines`],
  };
}

export function isOrdinaryDocumentationSkip(files, config) {
  const list = Array.isArray(files) ? files : [];
  if (list.length === 0) return false;
  return classifyAutomaticRisk({ files: list, patch: '', changedLines: 0, config }).level === 'skip'
    && list.every((file) => DOC_ONLY.test(file));
}

export function classifyRisk({ files, patch = '', changedLines = 0, override, config }) {
  if (override && !['low', 'medium', 'high'].includes(override)) {
    throw new Error(`Unknown risk override: ${override}`);
  }
  const automatic = classifyAutomaticRisk({ files, patch, changedLines, config });
  if (!override) return automatic;
  if (RISK_RANK[override] > RISK_RANK[automatic.level]) {
    return {
      level: override,
      reasons: [...automatic.reasons, `explicit minimum risk: ${override}`],
    };
  }
  return {
    ...automatic,
    reasons: [...automatic.reasons, `explicit risk floor ${override} did not reduce ${automatic.level}`],
  };
}

function decoratePlan(plan, risk, { followUp = false } = {}) {
  if (risk === 'skip') {
    return {
      ...plan, useScout: false, followUp: false, maxHypotheses: 0, maxShards: 0,
    };
  }
  // A follow-up round (v1.8.0) reviews the incremental diff since the closest
  // reviewed head with one cross-model shard wave — bounded, focused, and
  // re-verifying that head's blocking findings — instead of a fresh full
  // review of the whole branch. P2 candidates it finds are still adjudicated.
  if (followUp) {
    return {
      reviewers: [plan.reviewers[0]],
      coordinator: plan.coordinator,
      useScout: false,
      followUp: true,
      maxHypotheses: 0,
      maxShards: LIMITS.shardMaxCountMedium,
    };
  }
  // Sharded coverage (v1.8.0) replaces the whole-diff coverage lane: every
  // changed hunk is read in full by exactly one shard reviewer, and the shard
  // wave starts alongside the scout instead of after it. Low-risk work keeps
  // one reviewer and no scout, but still reads the diff as shards.
  const useScout = risk === 'medium' || risk === 'high';
  return {
    ...plan,
    useScout,
    followUp: false,
    maxHypotheses: risk === 'high' ? 8 : risk === 'medium' ? 4 : 0,
    // The shards of one wave; a change past 1 MB gets more (shardCountFor).
    maxShards: risk === 'high'
      ? LIMITS.shardMaxCountHigh
      : risk === 'medium'
        ? LIMITS.shardMaxCountMedium
        : 2,
  };
}

function sameFamilyPlan(provider, risk) {
  const count = risk === 'low' ? 1 : risk === 'medium' ? 2 : 3;
  return {
    reviewers: Array.from({ length: count }, () => provider),
    coordinator: provider,
  };
}

function pickFirst(order, available) {
  return order.find((provider) => available.includes(provider)) ?? available[0];
}

export function reviewPlan(risk, author, options = {}) {
  if (!['claude', 'antigravity', 'codex', 'grok', 'human'].includes(author)) {
    throw new Error(`Unknown author family: ${author}. Expected claude, antigravity, codex, grok, or human.`);
  }
  if (risk === 'skip') return decoratePlan({ reviewers: [], coordinator: null }, risk, options);
  let available = PROVIDERS;
  if (options.providers) {
    if (!Array.isArray(options.providers) || !options.providers.length ||
        options.providers.some((provider) => !PROVIDERS.includes(provider))) throw new Error('Invalid review provider set.');
    available = [...new Set(options.providers)];
    if (available.length === 1) {
      return decoratePlan(sameFamilyPlan(available[0], risk), risk, options);
    }
  }
  const nonClaudeOrder = options.preferCodex ? ['codex', 'antigravity'] : ['antigravity', 'codex'];
  // Grok is an author label, not a review provider (docs/architecture.md and
  // templates/charter.md 1.22.0): prefer Claude whenever Claude is available,
  // and fall back to an available provider when Claude is absent so Sentinel
  // never dispatches an uninstalled `claude` CLI (matching the existing
  // single-provider fallback).
  if (author === 'grok') {
    return decoratePlan(sameFamilyPlan(pickFirst(['claude', ...nonClaudeOrder], available), risk), risk, options);
  }
  if (author === 'human') {
    if (available.includes('claude')) {
      const lead = pickFirst(nonClaudeOrder, available);
      if (risk === 'low') return decoratePlan({ reviewers: ['claude', lead], coordinator: lead }, risk, options);
      if (risk === 'medium') return decoratePlan({ reviewers: ['claude', lead], coordinator: lead }, risk, options);
      return decoratePlan({ reviewers: ['claude', lead, 'claude'], coordinator: lead }, risk, options);
    }
    const lead = pickFirst(nonClaudeOrder, available);
    const other = available.find((provider) => provider !== lead) ?? lead;
    if (risk === 'low') return decoratePlan({ reviewers: [other, lead], coordinator: lead }, risk, options);
    if (risk === 'medium') return decoratePlan({ reviewers: [other, lead], coordinator: lead }, risk, options);
    return decoratePlan({ reviewers: [other, lead, other], coordinator: lead }, risk, options);
  }
  const crossOrder = author === 'claude'
    ? nonClaudeOrder
    : author === 'antigravity'
      ? ['claude', 'codex']
      : ['claude', 'antigravity'];
  const crossModel = pickFirst(crossOrder, available);
  const authorModel = available.includes(author)
    ? author
    : (available.find((provider) => provider !== crossModel) ?? crossModel);
  if (risk === 'low') return decoratePlan({ reviewers: [crossModel], coordinator: crossModel }, risk, options);
  if (risk === 'medium') {
    return decoratePlan({ reviewers: [crossModel, authorModel], coordinator: crossModel }, risk, options);
  }
  return decoratePlan({
    reviewers: [crossModel, authorModel, crossModel],
    coordinator: crossModel,
  }, risk, options);
}
