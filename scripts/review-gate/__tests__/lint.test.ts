import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkoutPathPatterns,
  markdownlintModuleUrl,
  deterministicFinding,
  clippyCratesFor,
  parseClippyMessages,
  runClippyLane,
  runDeterministicLanes,
  runMarkdownlintLane,
  withCheckoutPaths,
} from '../lint.mjs';
import { addedLinesByFile } from '../shards.mjs';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function makeCheckout(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rove-review-lint-'));
  temporaryDirectories.push(root);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

function markdownPatch(file: string, addedLineNumbers: number[]) {
  // One hunk per added line, new-side numbering.
  return addedLineNumbers.map((line) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${line},0 +${line},1 @@`,
    '+added',
  ].join('\n')).join('\n');
}

function clippyMessage({ level, message, code, file, line, help }: {
  level: string; message: string; code?: string; file: string; line: number; help?: string;
}) {
  return JSON.stringify({
    reason: 'compiler-message',
    message: {
      level,
      message,
      code: code ? { code } : null,
      spans: [{ file_name: file, line_start: line, is_primary: true }],
      children: help ? [{ level: 'help', message: help }] : [],
    },
  });
}

describe('deterministic lanes', () => {
  it('reports markdownlint hits only on added lines and honors the repository config', async () => {
    const checkout = await makeCheckout({
      'docs/a.md': '# Title\n\n> quoted\n\n> quoted again\n\nSome text\twith a tab\n',
      '.markdownlint.jsonc': '{\n  // house style: blank lines inside blockquotes\n  "MD028": false /* decided once */\n}\n',
    });
    // Line 3/5 form the MD028 blank-line-in-blockquote case (disabled by
    // config); line 7 carries a hard tab (MD010). Only line 7 is "added".
    const patch = markdownPatch('docs/a.md', [7]);
    const { lint } = await import('markdownlint/promise');
    const inProcess = (input: { strings: Record<string, string>; config?: unknown }) => lint({ strings: input.strings, config: input.config as never });
    const lane = await runMarkdownlintLane({ checkout, files: ['docs/a.md'], patch, lintRunner: inProcess });
    expect(lane.status).toBe('ok');
    expect(lane.findings.map((finding) => [finding.file, finding.line, finding.priority])).toEqual([
      ['docs/a.md', 7, 'P3'],
    ]);
    expect(lane.findings[0].title).toMatch(/^MD010/);
    expect(lane.findings[0].adjudicatedDisposition).toBe('deterministic');
    expect(lane.findings[0].disposition).toBe('verified');

    // The same file with the MD028 rule enabled and line 4 added reports it.
    const enabled = await makeCheckout({ 'docs/a.md': '# Title\n\n> quoted\n\n> quoted again\n' });
    const withRule = await runMarkdownlintLane({ checkout: enabled, files: ['docs/a.md'], patch: markdownPatch('docs/a.md', [4]), lintRunner: inProcess });
    // The default path lints in a child process, bounded by runProcess.
    const viaChild = await runMarkdownlintLane({ checkout: enabled, files: ['docs/a.md'], patch: markdownPatch('docs/a.md', [4]) });
    expect(viaChild.findings.map((finding) => finding.title)).toEqual([expect.stringMatching(/^MD028/)]);
    expect(withRule.findings.map((finding) => finding.title)).toEqual([
      expect.stringMatching(/^MD028/),
    ]);
  });

  it('skips the Markdown lane when no Markdown file changed and degrades when the module is missing', async () => {
    const checkout = await makeCheckout({});
    await expect(runMarkdownlintLane({ checkout, files: ['src/a.ts'], patch: '' })).resolves.toMatchObject({ status: 'skipped', findings: [] });
    await expect(runMarkdownlintLane({
      checkout,
      files: ['docs/a.md'],
      patch: '',
      loadModule: async () => { throw new Error('not installed'); },
    })).resolves.toMatchObject({ status: 'unavailable', findings: [] });
  });

  it('parses clippy JSON: warnings on added lines only, compile errors anywhere', () => {
    const patch = [
      'diff --git a/src-tauri/src/lib.rs b/src-tauri/src/lib.rs',
      '--- a/src-tauri/src/lib.rs',
      '+++ b/src-tauri/src/lib.rs',
      '@@ -10,0 +10,1 @@',
      '+added',
    ].join('\n');
    const output = [
      '{"reason":"compiler-artifact","target":{"name":"dep"}}',
      clippyMessage({ level: 'warning', message: 'unneeded `return` statement', code: 'clippy::needless_return', file: 'src/lib.rs', line: 10, help: 'remove `return`' }),
      clippyMessage({ level: 'warning', message: 'too many arguments', code: 'clippy::too_many_arguments', file: 'src/lib.rs', line: 40 }),
      clippyMessage({ level: 'error', message: 'mismatched types', code: 'E0308', file: 'src/core/a.rs', line: 5 }),
      'not json',
    ].join('\n');
    const parsed = parseClippyMessages(output, { addedLines: addedLinesByFile(patch), crateRoot: 'src-tauri' });
    expect(parsed).toMatchObject({ warnings: 2, errors: 1, truncated: false });
    // Compile errors are listed first so a bound can never drop them.
    expect(parsed.findings.map((finding) => [finding.file, finding.line, finding.priority])).toEqual([
      ['src-tauri/src/core/a.rs', 5, 'P2'],
      ['src-tauri/src/lib.rs', 10, 'P3'],
    ]);
    // An error without a source span (manifest, linker) is still a head that
    // does not compile: reported against the crate manifest.
    const unlocated = parseClippyMessages(JSON.stringify({
      reason: 'compiler-message', message: { level: 'error', message: 'linking failed', code: null, spans: [] },
    }), { addedLines: new Map(), crateRoot: 'src-tauri' });
    expect(unlocated.findings).toEqual([expect.objectContaining({ file: 'src-tauri/Cargo.toml', line: null, priority: 'P2' })]);
    // A compile error behind a wall of warnings survives the bound.
    const flood = [
      ...Array.from({ length: 5 }, (_, index) => clippyMessage({ level: 'warning', message: `w${index}`, code: 'clippy::x', file: 'src/lib.rs', line: 10 })),
      clippyMessage({ level: 'error', message: 'late error', code: 'E0001', file: 'src/lib.rs', line: 10 }),
    ].join('\n');
    const bounded = parseClippyMessages(flood, { addedLines: addedLinesByFile(patch), crateRoot: 'src-tauri', maxFindings: 3 });
    expect(bounded.findings[0]).toMatchObject({ priority: 'P2', candidate_id: 'clippy-0' });
    expect(bounded.findings).toHaveLength(3);
    expect(bounded.truncated).toBe(true);
    // The bound holds even for an error flood, and truncated stays exact.
    const errorFlood = Array.from({ length: 4 }, (_, index) => clippyMessage({ level: 'error', message: `e${index}`, code: 'E0001', file: 'src/lib.rs', line: index + 1 })).join('\n');
    const errorsBounded = parseClippyMessages(errorFlood, { addedLines: new Map(), maxFindings: 3 });
    expect(errorsBounded.findings).toHaveLength(3);
    expect(errorsBounded.truncated).toBe(true);
    expect(parsed.findings[1].reason).toContain('remove `return`');
    expect(parsed.findings[0].title).toContain('Rust compile error');
  });

  it('places a compiler message relative to the folder rustc ran in', async () => {
    const warning = (file: string) => clippyMessage({ level: 'warning', message: 'w', code: 'clippy::x', file, line: 3 });
    const added = new Map([['rust/app/src/lib.rs', new Set([3])]]);
    const files = (output: string, spanRoot?: string) =>
      parseClippyMessages(output, { addedLines: added, crateRoot: 'rust/app', spanRoot }).findings.map((finding) => finding.file);
    expect(files(warning('src/lib.rs'))).toEqual(['rust/app/src/lib.rs']);
    expect(files(warning('app/src/lib.rs'), 'rust')).toEqual(['rust/app/src/lib.rs']);
    expect(files(warning('rust/app/src/lib.rs'), '')).toEqual(['rust/app/src/lib.rs']);

    // The lane asks Cargo for the workspace; the same name inside the crate does not mislead it.
    const checkout = await makeCheckout({ 'rust/Cargo.toml': '', 'rust/app/Cargo.toml': '', 'rust/app/src/lib.rs': '', 'rust/app/app/src/lib.rs': '' });
    const stateRoot = await makeCheckout({});
    const patch = 'diff --git a/rust/app/src/lib.rs b/rust/app/src/lib.rs\n--- a/rust/app/src/lib.rs\n+++ b/rust/app/src/lib.rs\n@@ -3,0 +3,1 @@\n+x\n';
    const located = (manifest: string) => async (_program: string, args: string[]) => (args[0] === 'locate-project'
      ? { stdout: `${manifest}\n`, stderr: '', code: 0 }
      : { stdout: warning('app/src/lib.rs'), stderr: '', code: 0 });
    const lane = await runClippyLane({ checkout, files: ['rust/app/src/lib.rs'], crates: ['rust/app'], patch, stateRoot, run: located(path.join(checkout, 'rust', 'Cargo.toml')) });
    expect(lane.findings.map((finding) => finding.file)).toEqual(['rust/app/src/lib.rs']);
    // A manifest outside the checkout, or an answer that is no path, falls back to the crate.
    for (const answer of [path.join(stateRoot, 'Cargo.toml'), 'not a path']) {
      const fallback = await runClippyLane({ checkout, files: ['rust/app/src/lib.rs'], crates: ['rust/app'], patch: '', stateRoot, run: async (_program: string, args: string[]) => (args[0] === 'locate-project'
        ? { stdout: answer, stderr: '', code: 0 }
        : { stdout: clippyMessage({ level: 'error', message: 'e', code: 'E0308', file: 'src/lib.rs', line: 3 }), stderr: '', code: 101 }) });
      expect(fallback.findings.map((finding) => finding.file)).toEqual(['rust/app/src/lib.rs']);
    }
    expect(parseClippyMessages(JSON.stringify({
      reason: 'compiler-message', message: { level: 'error', message: 'no manifest', spans: [] },
    }), {}).findings[0].file).toBe('Cargo.toml');
  });

  it('finds crates by their Cargo.toml: all on the way to the file, the root only when alone', async () => {
    const checkout = await makeCheckout({
      'Cargo.toml': '[workspace]\n',
      'crates/app/Cargo.toml': '[package]\n',
      'crates/app/shim/Cargo.toml': '[package]\n',
      'desktop/Cargo.toml': '[package]\n',
    });
    await expect(clippyCratesFor({
      checkout,
      files: ['crates/app/src/lib.rs', 'crates/app/shim/src/main.rs', 'desktop/src/main.rs', 'build.rs', 'tools/one.rs'],
    })).resolves.toEqual(['', 'crates/app', 'crates/app/shim', 'desktop']);
    await expect(clippyCratesFor({ checkout, files: ['crates/app/src/lib.rs'] })).resolves.toEqual(['crates/app']);
    const noRoot = await makeCheckout({ 'app/Cargo.toml': '[package]\n' });
    await expect(clippyCratesFor({ checkout: noRoot, files: ['app/src/lib.rs', 'loose/one.rs'] })).resolves.toEqual(['app']);
  });

  it('follows the configured crates over what it would find, the deepest folder first', async () => {
    const checkout = await makeCheckout({
      'Cargo.toml': '[workspace]\n',
      'a/Cargo.toml': '[package]\n',
      'a/inner/Cargo.toml': '[package]\n',
      'b/Cargo.toml': '[package]\n',
    });
    await expect(clippyCratesFor({ checkout, files: ['a/inner/src/lib.rs', 'b/src/lib.rs'], configured: ['a', 'a/inner'] })).resolves.toEqual(['a/inner']);
    await expect(clippyCratesFor({ checkout, files: ['b/src/lib.rs', 'build.rs'], configured: ['.', 'a'] })).resolves.toEqual(['']);
    await expect(clippyCratesFor({ checkout, files: ['abc/src/lib.rs'], configured: ['a'] })).resolves.toEqual([]);
    await expect(clippyCratesFor({ checkout, files: ['gone/src/lib.rs'], configured: ['gone'] })).resolves.toEqual([]);
  });

  it('runs each crate of a change once, in its own folder, under one bound, and names what it left out', async () => {
    const checkout = await makeCheckout({ 'a/Cargo.toml': '', 'b/Cargo.toml': '', 'c/Cargo.toml': '' });
    const stateRoot = await makeCheckout({});
    const patch = ['a', 'b'].map((crate) => `diff --git a/${crate}/src/lib.rs b/${crate}/src/lib.rs\n--- a/${crate}/src/lib.rs\n+++ b/${crate}/src/lib.rs\n@@ -3,0 +3,1 @@\n+x\n`).join('');
    await writeFile(path.join(checkout, 'a/lib.rs'), '');
    const run = vi.fn(async () => ({ stdout: clippyMessage({ level: 'warning', message: 'w', code: 'clippy::x', file: 'src/lib.rs', line: 3 }), stderr: '', code: 0 }));
    const lane = await runClippyLane({ checkout, files: ['a/src/lib.rs', 'a/src/two.rs', 'b/src/lib.rs'], patch, stateRoot, run });
    const clippyFolders = run.mock.calls.filter(([, args]) => (args as unknown as string[])[0] === 'clippy').map(([, , options]) => (options as unknown as { cwd: string }).cwd);
    expect(clippyFolders).toEqual([path.join(checkout, 'a'), path.join(checkout, 'b')]);
    expect(lane).toMatchObject({ status: 'ok', note: expect.stringContaining('a: 1 warning(s)') });
    expect(lane.findings.map((finding) => [finding.candidate_id, finding.file])).toEqual([['clippy-0', 'a/src/lib.rs'], ['clippy-1', 'b/src/lib.rs']]);

    const capped = await runClippyLane({ checkout, files: ['a/x.rs', 'b/x.rs', 'c/x.rs'], patch: '', stateRoot, run, maxCrates: 2 });
    expect(capped.note).toContain('1 more crate(s) not run: c');

    const flooded = await runClippyLane({ checkout, files: ['a/src/lib.rs', 'b/src/lib.rs'], patch, stateRoot, run, maxFindings: 1 });
    expect(flooded.findings).toHaveLength(1);
    expect(flooded.note).toContain('bounded to 1');
  });

  it('reports a diagnostic of a shared dependency once', async () => {
    const checkout = await makeCheckout({ 'a/Cargo.toml': '', 'a/inner/Cargo.toml': '', 'a/inner/src/lib.rs': '' });
    const stateRoot = await makeCheckout({});
    const run = vi.fn(async (_program: string, _args: string[], options: { cwd: string }) => ({
      stdout: clippyMessage({ level: 'error', message: 'mismatched types', code: 'E0308', file: options.cwd.endsWith('inner') ? 'src/lib.rs' : 'inner/src/lib.rs', line: 3 }),
      stderr: '',
      code: 101,
    }));
    const lane = await runClippyLane({ checkout, files: ['a/inner/src/lib.rs'], patch: '', stateRoot, run });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'clippy')).toHaveLength(2);
    expect(lane.findings.map((finding) => finding.file)).toEqual(['a/inner/src/lib.rs']);
  });

  it('keeps the findings of a crate when a later one fails, and stops once cargo is missing', async () => {
    const checkout = await makeCheckout({ 'a/Cargo.toml': '', 'b/Cargo.toml': '', 'c/Cargo.toml': '' });
    const stateRoot = await makeCheckout({});
    const files = ['a/src/lib.rs', 'b/src/lib.rs', 'c/src/lib.rs'];
    const located = { stdout: clippyMessage({ level: 'error', message: 'mismatched types', code: 'E0308', file: 'src/lib.rs', line: 3 }), stderr: '', code: 101 };
    const timeout = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    let crate = 0;
    const timedOut = vi.fn(async (_program: string, args: string[]) => {
      if (args[0] !== 'clippy') return { stdout: '', stderr: '', code: 1 };
      crate += 1;
      if (crate === 2) throw timeout;
      return located;
    });
    const lane = await runClippyLane({ checkout, files, patch: '', stateRoot, run: timedOut });
    expect(lane.status).toBe('timeout');
    expect(lane.findings.map((finding) => finding.file)).toEqual(['a/src/lib.rs', 'c/src/lib.rs']);

    const missing = Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' });
    const noCargo = vi.fn(async () => { throw missing; });
    await expect(runClippyLane({ checkout, files, patch: '', stateRoot, run: noCargo })).resolves.toMatchObject({ status: 'unavailable' });
    expect(noCargo).toHaveBeenCalledTimes(1);

    const out = await runClippyLane({ checkout, files, patch: '', stateRoot, run: noCargo, timeoutMs: 0 });
    expect(out).toMatchObject({ status: 'timeout', note: expect.stringContaining('not started') });
    expect(noCargo).toHaveBeenCalledTimes(1);
  });

  it('passes the installed crate list to the lane', async () => {
    const checkout = await makeCheckout({ 'a/Cargo.toml': '', 'b/Cargo.toml': '' });
    const stateRoot = await makeCheckout({});
    const run = vi.fn(async () => ({ stdout: '', stderr: '', code: 0 }));
    await runDeterministicLanes({ checkout, files: ['a/x.rs', 'b/x.rs'], patch: '', stateRoot, run, config: { clippy: true, clippyCrates: ['b'], lintLanes: { shellcheck: false, actionlint: false, gitleaks: false, ruff: false } } });
    expect(run.mock.calls.filter(([, args]) => (args as unknown as string[])[0] === 'clippy').map(([, , options]) => (options as unknown as { cwd: string }).cwd)).toEqual([path.join(checkout, 'b')]);
  });

  it('runs clippy only for Rust changes, with a dedicated target directory, and degrades on timeout or a missing cargo', async () => {
    const checkout = await makeCheckout({ 'src-tauri/Cargo.toml': '[package]\nname = "x"\n' });
    const stateRoot = await makeCheckout({});
    await expect(runClippyLane({ checkout, files: ['src/a.ts'], patch: '', stateRoot })).resolves.toMatchObject({ status: 'skipped' });

    const run = vi.fn(async () => ({ stdout: clippyMessage({ level: 'warning', message: 'w', code: 'clippy::x', file: 'src/lib.rs', line: 3 }), stderr: '', code: 0 }));
    const patch = 'diff --git a/src-tauri/src/lib.rs b/src-tauri/src/lib.rs\n--- a/src-tauri/src/lib.rs\n+++ b/src-tauri/src/lib.rs\n@@ -3,0 +3,1 @@\n+x\n';
    const lane = await runClippyLane({ checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot, run });
    expect(lane.status).toBe('ok');
    expect(lane.findings).toHaveLength(1);
    expect(run).toHaveBeenCalledWith('cargo', ['clippy', '--no-deps', '--quiet', '--message-format', 'json'], expect.objectContaining({
      cwd: path.join(checkout, 'src-tauri'),
      env: expect.objectContaining({ CARGO_TARGET_DIR: path.join(stateRoot, 'cargo-target') }),
      allowFailure: true,
    }));

    // A non-zero cargo exit without a located compiler error is never "ok".
    await expect(runClippyLane({
      checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot,
      run: async () => ({ stdout: '', stderr: 'error: failed to parse manifest', code: 101 }),
    })).resolves.toMatchObject({ status: 'error', note: expect.stringContaining('failed to parse manifest'), findings: [] });
    // A non-zero exit WITH a located compile error keeps the ok status and the P2.
    await expect(runClippyLane({
      checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot,
      run: async () => ({ stdout: clippyMessage({ level: 'error', message: 'mismatched types', code: 'E0308', file: 'src/lib.rs', line: 3 }), stderr: '', code: 101 }),
    })).resolves.toMatchObject({ status: 'ok', findings: [expect.objectContaining({ priority: 'P2' })] });
    const timeout = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    await expect(runClippyLane({ checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot, run: async () => { throw timeout; } }))
      .resolves.toMatchObject({ status: 'timeout', findings: [] });
    const missing = Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' });
    await expect(runClippyLane({ checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot, run: async () => { throw missing; } }))
      .resolves.toMatchObject({ status: 'unavailable', findings: [] });
    // The §5 process-tree fence is never swallowed by a lane.
    const orphan = Object.assign(new Error('tree lost'), { code: 'ORPHANED_PROCESS_TREE' });
    await expect(runClippyLane({ checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot, run: async () => { throw orphan; } }))
      .rejects.toBe(orphan);
  });

  it('aggregates lane findings with unique deterministic candidate ids', async () => {
    const checkout = await makeCheckout({
      'docs/a.md': '# A\n\ntext\twith tab\n',
      'src-tauri/Cargo.toml': '[package]\nname = "x"\n',
    });
    const stateRoot = await makeCheckout({});
    const patch = [
      markdownPatch('docs/a.md', [3]),
      'diff --git a/src-tauri/src/lib.rs b/src-tauri/src/lib.rs\n--- a/src-tauri/src/lib.rs\n+++ b/src-tauri/src/lib.rs\n@@ -3,0 +3,1 @@\n+x',
    ].join('\n');
    const run = async () => ({ stdout: clippyMessage({ level: 'warning', message: 'w', code: 'clippy::x', file: 'src/lib.rs', line: 3 }), stderr: '', code: 0 });
    const result = await runDeterministicLanes({ checkout, files: ['docs/a.md', 'src-tauri/src/lib.rs'], patch, stateRoot, run, config: { clippy: true } });
    // (`run` is the fake for cargo; the Markdown lane's child process is real here.)
    expect(result.lanes.slice(0, 2).map((lane) => [lane.lane, lane.status])).toEqual([['markdownlint', 'ok'], ['clippy', 'ok']]);
    // The linter lanes follow; none of them reports a finding here.
    expect(result.lanes.slice(2).map((lane) => lane.lane)).toEqual(['shellcheck', 'actionlint', 'gitleaks', 'ruff', 'oxlint', 'hadolint']);
    expect(result.findings.map((finding) => finding.candidate_id)).toEqual(['deterministic-0', 'deterministic-1']);
    // A lane that could not produce diagnostics stays a note, never a finding.
    const errored = await runDeterministicLanes({
      checkout, files: ['src-tauri/src/lib.rs'], patch, stateRoot, config: { clippy: true },
      run: async () => ({ stdout: '', stderr: 'error: failed to parse manifest', code: 101 }),
    });
    expect(errored.findings).toEqual([]);
    expect(errored.lanes.find((lane) => lane.lane === 'clippy')).toMatchObject({ status: 'error' });
    // A hung linter — or a hung module load — degrades to a timeout note.
    const hung = await runMarkdownlintLane({
      checkout: await makeCheckout({ 'docs/a.md': '# A\n' }), files: ['docs/a.md'], patch: '', timeoutMs: 20,
      loadModule: async () => ({ readConfig: async () => ({}) }), lintRunner: () => new Promise(() => {}),
    });
    expect(hung).toMatchObject({ status: 'timeout', findings: [] });
    const hungConfig = await runMarkdownlintLane({
      checkout: await makeCheckout({ 'docs/a.md': '# A\n', '.markdownlint.jsonc': '{}' }), files: ['docs/a.md'], patch: '', timeoutMs: 20,
      loadModule: async () => ({ readConfig: () => new Promise(() => {}) }),
    });
    expect(hungConfig).toMatchObject({ status: 'timeout', findings: [] });
    const hungLoad = await runMarkdownlintLane({
      checkout: await makeCheckout({ 'docs/a.md': '# A\n' }), files: ['docs/a.md'], patch: '', timeoutMs: 20,
      loadModule: () => new Promise(() => {}),
    });
    expect(hungLoad).toMatchObject({ status: 'timeout', findings: [] });
    // The lint child process receives only the time that remains of the
    // lane's single deadline, and its timeout (runProcess terminates the
    // tree) is the lane's timeout.
    const childRun = vi.fn(async (_command: string, _args: string[], options: { timeoutMs: number }) => {
      expect(options.timeoutMs).toBeLessThanOrEqual(500);
      throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    });
    const childTimeout = await runMarkdownlintLane({
      checkout: await makeCheckout({ 'docs/a.md': '# A\n' }), files: ['docs/a.md'], patch: '', timeoutMs: 500, run: childRun,
    });
    expect(childTimeout).toMatchObject({ status: 'timeout', findings: [] });
    expect(childRun).toHaveBeenCalledTimes(1);
    // The child imports markdownlint by the URL resolved from the gate's own
    // installation and runs in the gate directory, so `--repo` from another
    // directory cannot make it resolve nothing.
    const captured = vi.fn(async (_command: string, _args: string[], _options: { cwd: string }) => ({ stdout: '{}', stderr: '', code: 0 }));
    await runMarkdownlintLane({ checkout: await makeCheckout({ 'docs/a.md': '# A\n' }), files: ['docs/a.md'], patch: '', run: captured });
    const [, childArgs, childOptions] = captured.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    expect(childArgs[2]).toContain(markdownlintModuleUrl());
    expect(markdownlintModuleUrl()).toMatch(/^file:.*markdownlint/);
    expect(path.resolve(childOptions.cwd)).toBe(path.resolve(process.cwd(), 'scripts/review-gate'));
    expect(markdownlintModuleUrl(() => { throw new Error('unresolvable'); })).toBe('markdownlint/promise');
    // A process-tree cleanup failure from the child is never swallowed.
    const orphan = Object.assign(new Error('tree lost'), { code: 'ORPHANED_PROCESS_TREE' });
    await expect(runMarkdownlintLane({
      checkout: await makeCheckout({ 'docs/a.md': '# A\n' }), files: ['docs/a.md'], patch: '', run: async () => { throw orphan; },
    })).rejects.toBe(orphan);
    expect(deterministicFinding({ source: 's', index: 0, rule: 'R', title: 't', file: 'a\\b.md', line: 0, detail: '' })).toMatchObject({
      file: 'a/b.md', line: null, priority: 'P3',
    });
  });
});

describe('the review folder in a lane finding (1.21.3)', () => {
  // Sentinel's own checkout: <temporary folder>/rove-review-<six random characters>/checkout.
  const win = String.raw`C:\Users\example\AppData\Local\Temp\2\rove-review-Ab12Cd\checkout`;
  const linux = '/tmp/rove-review-Ab12Cd/checkout';
  const matcher = (checkout: string, platform: string) => checkoutPathPatterns(checkout, { platform });
  const clean = (matchers: unknown[], text: string) => withCheckoutPaths({ findings: [{ title: text }] }, matchers as never).findings[0].title;

  it('builds a matcher only for Sentinel\'s own checkout', () => {
    for (const other of ['/tmp/x/checkout', '/tmp/rove-review-AbC/checkout', '/tmp/rove-review-Ab12Cd/other', '/checkout', '']) {
      expect(checkoutPathPatterns(other, { platform: 'linux' })).toEqual([]);
    }
    expect(matcher(linux, 'linux')).toHaveLength(1);
  });

  it('names the folder rove-review-XXXXXX in every field, and leaves the rest as printed', () => {
    const x = (text: string) => text.replace('Ab12Cd', 'XXXXXX');
    const [finding] = withCheckoutPaths({ lanes: [], findings: [{
      title: `${win}\\a.ts`, reason: `${win}\\b.ts`, scenario: `${win}\\c.ts`, proposed_test: `${win}\\d.ts`, file: `${win}\\src\\e.ts`, line: 3,
    }] }, matcher(win, 'win32')).findings;
    expect(finding).toEqual({ title: x(`${win}\\a.ts`), reason: x(`${win}\\b.ts`), scenario: x(`${win}\\c.ts`), proposed_test: x(`${win}\\d.ts`), file: x(`${win}\\src\\e.ts`), line: 3 });
    // Text without the folder, another review's folder and the six characters alone stay.
    for (const kept of ['src/a.ts', '/tmp/rove-review-Zz99Yy/checkout/a', 'Ab12Cd', 'rove-review-Ab12C', 'rove-review-Ab12Cx']) {
      expect(clean(matcher(linux, 'linux'), kept)).toBe(kept);
    }
    expect(withCheckoutPaths({ findings: [{ title: 't', file: undefined }] }, matcher(linux, 'linux')).findings[0]).toMatchObject({ title: 't' });
    expect(withCheckoutPaths({ lanes: [] }, matcher(linux, 'linux'))).toEqual({ lanes: [] });
  });

  it('reads the folder as printed or percent-encoded, in either case where the system ignores it', () => {
    for (const printed of [
      'file:///C:/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout/a.ts',
      'C:\\\\Users\\\\example\\\\AppData\\\\rove-review-Ab12Cd\\\\checkout',
      'ROVE-REVIEW-AB12CD', 'rove-review-ab12cd', 'rove%2Dreview%2D%41b12Cd', 'rove%2dreview%2d%61%62%31%32%63%64',
    ]) {
      expect(clean(matcher(win, 'win32'), printed)).toMatch(/rove-review-XXXXXX/);
      expect(clean(matcher(win, 'win32'), printed)).not.toMatch(/ab12cd/i);
    }
    expect(clean(matcher(linux, 'darwin'), '/TMP/ROVE-REVIEW-AB12CD/checkout')).toBe('/TMP/rove-review-XXXXXX/checkout');
    // Linux keeps case, but reads an escape's digits in either case.
    expect(clean(matcher(linux, 'linux'), '/tmp/rove-review-ab12cd/checkout')).toBe('/tmp/rove-review-ab12cd/checkout');
    expect(clean(matcher(linux, 'linux'), '/tmp/rove-review-%41b12Cd/checkout')).toBe('/tmp/rove-review-XXXXXX/checkout');
    expect(clean(matcher(linux, 'linux'), '/tmp/rove%2dreview-Ab12Cd/checkout')).toBe('/tmp/rove-review-XXXXXX/checkout');
  });

  it('gives a finding the same title whichever round\'s folder it quoted', () => {
    const other = (text: string) => text.replace(/ab12cd/gi, 'Zz99Yy');
    for (const [checkout, platform, sample] of [
      [win, 'win32', `error at ${win}\\src\\a.ts:3`],
      [win, 'win32', `at file:///${win.replace(/\\/g, '/')}/a.js`],
      [win, 'win32', `-I${win.toUpperCase()}\\inc`],
      [linux, 'linux', `"path": "${linux}/a", "to": "${linux}/b"`],
    ]) {
      expect(clean(matcher(other(checkout), platform), other(sample))).toBe(clean(matcher(checkout, platform), sample));
      expect(clean(matcher(checkout, platform), sample)).not.toMatch(/Ab12Cd/i);
    }
  });

  it('scans a long message in one pass', () => {
    const started = Date.now();
    for (const text of ['x'.repeat(1_000_000), '%'.repeat(1_000_000), 'rove-review-'.repeat(80_000), `${'rove-review-Ab12C'.repeat(60_000)}d`]) {
      clean(matcher(win, 'win32'), text);
    }
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
