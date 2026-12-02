import { describe, expect, it } from 'vitest';

import { classifyRisk, isOrdinaryDocumentationSkip, reviewPlan } from '../risk.mjs';
import { LIMITS } from '../constants.mjs';

describe('shared review risk routing', () => {
  it('treats ordinary prose as a hook skip and policy Markdown as a review', () => {
    expect(isOrdinaryDocumentationSkip(['docs/design/example.md'])).toBe(true);
    expect(isOrdinaryDocumentationSkip([])).toBe(false);
    expect(isOrdinaryDocumentationSkip(['AGENTS.md'])).toBe(false);
    expect(isOrdinaryDocumentationSkip(['docs/note.md', 'src/lib/example.ts'])).toBe(false);
  });

  it('skips documentation-only changes', () => {
    for (const file of ['docs/example.md', 'docs/example.markdown', 'docs/example.adoc']) {
      expect(classifyRisk({ files: [file], changedLines: 40 })).toEqual({
        level: 'skip',
        reasons: ['documentation-only diff'],
      });
    }
  });

  it('reviews plain-text and MDX files instead of skipping them as prose (1.13.0)', () => {
    // `.txt` names build and dependency inputs (CMakeLists.txt,
    // requirements.txt) and MDX carries executable JSX: neither is prose
    // markup, so neither may mint a model-free skip attestation.
    for (const file of ['CMakeLists.txt', 'requirements.txt', 'requirements-dev.txt', 'docs/page.mdx', 'public/robots.txt', 'NOTES.txt']) {
      expect(isOrdinaryDocumentationSkip([file])).toBe(false);
      expect(classifyRisk({ files: [file], patch: '+x', changedLines: 1 }).level).not.toBe('skip');
    }
    expect(isOrdinaryDocumentationSkip(['docs/guide.md', 'requirements.txt'])).toBe(false);
    expect(isOrdinaryDocumentationSkip(['docs/guide.rst', 'docs/guide.adoc'])).toBe(true);
  });

  it('routes CI definitions and database migrations as high risk (1.13.0)', () => {
    for (const file of ['.github/workflows/ci.yml', '.gitlab-ci.yml', 'db/migrations/0042_add_index.sql', 'src/migration/v2.ts']) {
      expect(classifyRisk({ files: [file], patch: '+x', changedLines: 2 }).level).toBe('high');
    }
    expect(classifyRisk({ files: ['src/lib/migrate-helpers.ts'], patch: '+x', changedLines: 2 }).level).toBe('low');
  });

  it('reviews Markdown that controls the gate or either agent adapter as high risk', () => {
    for (const file of [
      'docs/review-gate-recall-ledger.md',
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      '.agents/skills/rove-review/SKILL.md',
      '.claude/skills/rove-review/SKILL.md',
      '.grok/skills/rove-review/SKILL.md',
      'src/AGENTS.md',
      'packages/CLAUDE.md',
    ]) {
      expect(classifyRisk({ files: [file], changedLines: 4 })).toMatchObject({ level: 'high' });
    }
  });

  it('does not let a risky word in an ordinary bug-brief path defeat the docs skip', () => {
    for (const file of [
      'docs/bugs/fixed/webview-cors-dev-toggle.md',
      'README-security.md',
    ]) {
      expect(classifyRisk({ files: [file], changedLines: 12 })).toEqual({
        level: 'skip',
        reasons: ['documentation-only diff'],
      });
    }
  });

  describe('for a repository that sets nothing', () => {
    const rate = (file: string, config = {}) => classifyRisk({ files: [file], changedLines: 12, config }).level;

    it('gives no folder name a higher risk', () => {
      for (const file of ['src-tauri/src/lib.rs', 'sidecar/mesh/main.go', 'native/src/lib.rs']) expect(rate(file)).toBe('low');
    });

    it('skips documents that only one project treated as policy', () => {
      for (const file of ['docs/shared-review-charter.md', 'docs/engineering-process.md', 'docs/bugs/lessons.md']) expect(rate(file)).toBe('skip');
    });

    it('rates what holds for any repository as high', () => {
      for (const file of [
        '.claude/skills/deploy/SKILL.md', '.agents/skills/any/notes.md', '.grok/skills/any/SKILL.md',
        'eslint.config.js', 'tailwind.config.ts', 'next.config.mjs', 'vite.config.ts', 'svelte.config.js', 'src/tauri.conf.json', 'app/package.json',
        'vite.config.mts', 'rollup.config.cts', 'tool.config.jsonc', 'tool.config.toml', 'nginx.conf.json', 'webpack.config.dev.js', 'tool.config.local.json',
      ]) expect(rate(file)).toBe('high');
    });

    it('leaves near names alone', () => {
      for (const file of ['src/config.ts', 'src/app.configure.ts', 'src/skills/one.ts', '.claude/settings.ts']) expect(rate(file)).toBe('low');
      for (const file of ['docs/tool.config.md', 'docs/app.conf.rst', 'docs/tool.config.v2.md']) expect(rate(file)).toBe('skip');
    });
  });

  it('rates what a project lists in highRiskPaths as high, a file or all under a folder', () => {
    const config = { highRiskPaths: ['docs/engineering-process.md', 'sidecar', 'src-tauri'] };
    const rate = (file: string) => classifyRisk({ files: [file], changedLines: 12, config });
    for (const file of ['docs/engineering-process.md', 'sidecar/mesh/main.go', 'src-tauri/src/lib.rs']) {
      expect(rate(file)).toMatchObject({ level: 'high', reasons: [expect.stringContaining(file)] });
    }
    expect(rate('sidecar2/main.go').level).toBe('low');
    expect(rate('src/sidecar/main.go').level).toBe('low');
    expect(isOrdinaryDocumentationSkip(['docs/engineering-process.md'], config)).toBe(false);
  });

  it('routes native and config changes as high risk', () => {
    const result = classifyRisk({
      files: ['src-tauri/src/lib.rs'],
      patch: '+const timer = setInterval(cleanup, 1000);',
      changedLines: 12,
      config: { highRiskPaths: ['src-tauri'] },
    });
    expect(result.level).toBe('high');
    expect(result.reasons.some((reason) => reason.includes('src-tauri'))).toBe(true);
    expect(classifyRisk({
      files: ['vite.config.ts'], patch: '+export default {};', changedLines: 1,
    })).toMatchObject({ level: 'high' });
  });

  it('does not treat ordinary store or persist wording as high risk', () => {
    expect(classifyRisk({
      files: [
        'src/lib/stores/exampleStore.svelte.ts',
        'src/lib/stores/otherStore.svelte.ts',
        'src/lib/example.ts',
      ],
      patch: '+export function persist() { cleanup(); }',
      changedLines: 90,
    })).toMatchObject({ level: 'medium' });
  });

  it('still treats credential and sandbox tokens as high risk', () => {
    expect(classifyRisk({
      files: ['src/lib/example.ts'],
      patch: '+const credential = readSecret();',
      changedLines: 4,
    })).toMatchObject({ level: 'high' });
  });

  it('keeps a bounded test-only change low risk', () => {
    expect(
      classifyRisk({ files: ['src/lib/example/__tests__/small.test.ts'], changedLines: 25 }),
    ).toMatchObject({ level: 'low' });
  });

  it('does not call a visual-baseline-only commit an empty change', () => {
    expect(classifyRisk({
      files: ['tests/visual/chrome.spec.ts-snapshots/app-win32.png'],
      patch: '',
      changedLines: 0,
    })).toMatchObject({ level: 'low' });
  });

  it('ignores risky words that appear only in unchanged diff context', () => {
    expect(classifyRisk({
      files: ['src/lib/example.ts'],
      patch: [
        'diff --git a/src/lib/example.ts b/src/lib/example.ts',
        ' context uses writeFile and setTimeout',
        '-export const answer = 41;',
        '+export const answer = 42;',
      ].join('\n'),
      changedLines: 2,
    })).toMatchObject({ level: 'low' });
  });

  it('never allows an operator override to mint a skipped review', () => {
    expect(() => classifyRisk({ files: ['src/example.ts'], override: 'skip' })).toThrow(
      'Unknown risk override: skip',
    );
    expect(classifyRisk({ files: ['src/example.ts'], override: 'high' })).toMatchObject({
      level: 'high',
    });
    expect(classifyRisk({
      files: ['scripts/review-gate/gate.mjs'], changedLines: 5, override: 'low',
    })).toMatchObject({ level: 'high' });
  });

  it('inverts the lead model against the author family', () => {
    expect(reviewPlan('high', 'codex')).toEqual({
      reviewers: ['claude', 'codex', 'claude'],
      coordinator: 'claude',
      useScout: true,
      followUp: false,
      maxHypotheses: 8,
      maxShards: LIMITS.shardMaxCountHigh,
    });
    expect(reviewPlan('medium', 'claude')).toEqual({
      reviewers: ['antigravity', 'claude'],
      coordinator: 'antigravity',
      useScout: true,
      followUp: false,
      maxHypotheses: 4,
      maxShards: LIMITS.shardMaxCountMedium,
    });
    expect(reviewPlan('medium', 'antigravity')).toEqual({
      reviewers: ['claude', 'antigravity'],
      coordinator: 'claude',
      useScout: true,
      followUp: false,
      maxHypotheses: 4,
      maxShards: LIMITS.shardMaxCountMedium,
    });
    expect(reviewPlan('low', 'grok')).toEqual({
      reviewers: ['claude'],
      coordinator: 'claude',
      useScout: false,
      followUp: false,
      maxHypotheses: 0,
      maxShards: 2,
    });
    expect(reviewPlan('medium', 'grok')).toEqual({
      reviewers: ['claude', 'claude'],
      coordinator: 'claude',
      useScout: true,
      followUp: false,
      maxHypotheses: 4,
      maxShards: LIMITS.shardMaxCountMedium,
    });
    expect(reviewPlan('high', 'grok')).toEqual({
      reviewers: ['claude', 'claude', 'claude'],
      coordinator: 'claude',
      useScout: true,
      followUp: false,
      maxHypotheses: 8,
      maxShards: LIMITS.shardMaxCountHigh,
    });
    expect(reviewPlan('skip', 'grok')).toEqual({
      reviewers: [],
      coordinator: null,
      useScout: false,
      followUp: false,
      maxHypotheses: 0,
      maxShards: 0,
    });
    expect(reviewPlan('high', 'codex', { followUp: true })).toEqual({
      reviewers: ['claude'],
      coordinator: 'claude',
      useScout: false,
      followUp: true,
      maxHypotheses: 0,
      maxShards: LIMITS.shardMaxCountMedium,
    });
    expect(() => reviewPlan('skip', 'cluade')).toThrow('Unknown author family');
  });

  // Sharded coverage exists so recall is never capped at what the scout
  // imagined or at what a 12-read budget can reach in a 300 KB diff: every
  // scouted plan carries a bounded shard wave led by the cross-model
  // reviewer, and a follow-up round keeps a smaller cross-model wave.
  it('keeps the shard wave cross-model-led on every plan', () => {
    expect(reviewPlan('high', 'claude').reviewers[0]).toBe('antigravity');
    expect(reviewPlan('high', 'antigravity').reviewers[0]).toBe('claude');
    expect(reviewPlan('medium', 'codex').reviewers[0]).toBe('claude');
    expect(reviewPlan('low', 'claude').maxShards).toBe(2);
    expect(reviewPlan('medium', 'claude', { followUp: true })).toMatchObject({ reviewers: ['antigravity'], maxShards: LIMITS.shardMaxCountMedium });
  });

  it('picks the default reviewer based on installed availability and explicit Codex preference', () => {
    // Claude author: Antigravity by default when installed; falls back to Codex when Antigravity is absent;
    // uses Codex when preferCodex is set (e.g. models.codex configured explicitly).
    expect(reviewPlan('high', 'claude', { providers: ['claude', 'antigravity', 'codex'] })).toMatchObject({
      reviewers: ['antigravity', 'claude', 'antigravity'],
      coordinator: 'antigravity',
    });
    expect(reviewPlan('high', 'claude', { providers: ['claude', 'codex'] })).toMatchObject({
      reviewers: ['codex', 'claude', 'codex'],
      coordinator: 'codex',
    });
    expect(reviewPlan('high', 'claude', { providers: ['claude', 'antigravity', 'codex'], preferCodex: true })).toMatchObject({
      reviewers: ['codex', 'claude', 'codex'],
      coordinator: 'codex',
    });
    // Antigravity author: Claude when available, Codex when Claude is absent, single-provider Antigravity otherwise.
    expect(reviewPlan('high', 'antigravity', { providers: ['claude', 'antigravity', 'codex'] })).toMatchObject({
      reviewers: ['claude', 'antigravity', 'claude'],
      coordinator: 'claude',
    });
    expect(reviewPlan('high', 'antigravity', { providers: ['antigravity', 'codex'] })).toMatchObject({
      reviewers: ['codex', 'antigravity', 'codex'],
      coordinator: 'codex',
    });
    expect(reviewPlan('low', 'antigravity', { providers: ['antigravity'] })).toMatchObject({
      reviewers: ['antigravity'],
      coordinator: 'antigravity',
    });
    // Codex author: Claude when available, Antigravity when Claude is absent, single-provider Codex otherwise.
    expect(reviewPlan('high', 'codex', { providers: ['claude', 'antigravity', 'codex'] })).toMatchObject({
      reviewers: ['claude', 'codex', 'claude'],
      coordinator: 'claude',
    });
    expect(reviewPlan('high', 'codex', { providers: ['antigravity', 'codex'] })).toMatchObject({
      reviewers: ['antigravity', 'codex', 'antigravity'],
      coordinator: 'antigravity',
    });
    // Human author: Claude + Antigravity by default; Claude + Codex when Antigravity is absent or preferCodex is set;
    // Antigravity + Codex when Claude is absent.
    expect(reviewPlan('high', 'human', { providers: ['claude', 'antigravity', 'codex'] })).toMatchObject({
      reviewers: ['claude', 'antigravity', 'claude'],
      coordinator: 'antigravity',
    });
    expect(reviewPlan('high', 'human', { providers: ['claude', 'codex'] })).toMatchObject({
      reviewers: ['claude', 'codex', 'claude'],
      coordinator: 'codex',
    });
    expect(reviewPlan('high', 'human', { providers: ['claude', 'antigravity', 'codex'], preferCodex: true })).toMatchObject({
      reviewers: ['claude', 'codex', 'claude'],
      coordinator: 'codex',
    });
    expect(reviewPlan('high', 'human', { providers: ['antigravity', 'codex'] })).toMatchObject({
      reviewers: ['codex', 'antigravity', 'codex'],
      coordinator: 'antigravity',
    });
    // Grok author: Claude if available, else Antigravity, else Codex.
    expect(reviewPlan('medium', 'grok', { providers: ['antigravity', 'codex'] })).toMatchObject({
      reviewers: ['antigravity', 'antigravity'],
      coordinator: 'antigravity',
    });
    expect(reviewPlan('medium', 'grok', { providers: ['antigravity', 'codex'], preferCodex: true })).toMatchObject({
      reviewers: ['codex', 'codex'],
      coordinator: 'codex',
    });
  });
});
