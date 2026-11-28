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

describe('the review checkout in a lane finding (1.21.3)', () => {
  const checkout = String.raw`C:\Users\example\AppData\Local\Temp\2\rove-review-AbC\checkout`;
  // The filesystem resolves it to a long name with a space, as a user name can be.
  const patterns = checkoutPathPatterns(checkout, { platform: 'win32', resolve: () => String.raw`C:\Users\Example User\AppData\Local\Temp\2\rove-review-AbC\checkout` });
  const finding = (fields: Record<string, string>) => withCheckoutPaths({ lanes: [], findings: [{ title: 't', reason: 'r', scenario: 's', proposed_test: 'p', file: 'src/a.ts', ...fields }] }, patterns).findings[0];

  it('names the checkout by its token in every form a tool prints it', () => {
    for (const [printed, expected] of [
      [String.raw`import("C:/Users/example/AppData/Local/Temp/2/rove-review-AbC/checkout/src/a").A`, 'import("<checkout>/src/a").A'],
      [String.raw`c:\users\EXAMPLE\appdata\local\temp\2\rove-review-abc\checkout\src\a.ts`, String.raw`<checkout>\src\a.ts`],
      [String.raw`"C:\\Users\\example\\AppData\\Local\\Temp\\2\\rove-review-AbC\\checkout\\a"`, String.raw`"<checkout>\\a"`],
      [String.raw`couldn't read \\?\C:\Users\Example User\AppData\Local\Temp\2\rove-review-AbC\checkout\Cargo.toml`, String.raw`couldn't read \\?\<checkout>\Cargo.toml`],
      ['at file:///C:/Users/Example%20User/AppData/Local/Temp/2/rove-review-AbC/checkout/src/a.js:3', 'at file:///<checkout>/src/a.js:3'],
      [String.raw`cannot open C:\Users\example\AppData\Local\Temp\2\rove-review-AbC\checkout.`, 'cannot open <checkout>.'],
    ]) {
      expect(finding({ title: printed }).title).toBe(expected);
    }
    // Text, reason, scenario and proposed test alike.
    expect(finding({ reason: `${checkout}\\b.ts`, scenario: `${checkout}\\c.ts`, proposed_test: `${checkout}\\d.ts` })).toMatchObject({ reason: String.raw`<checkout>\b.ts`, scenario: String.raw`<checkout>\c.ts`, proposed_test: String.raw`<checkout>\d.ts` });
  });

  it('makes a file inside the checkout relative to it, and leaves everything else as printed', () => {
    expect(finding({ file: String.raw`${checkout}\src\lib\b.ts` }).file).toBe('src/lib/b.ts');
    expect(finding({ file: 'src/lib/b.ts' }).file).toBe('src/lib/b.ts');
    for (const other of [String.raw`C:\Users\example\AppData\Local\Temp\2\rove-review-AbC\checkout2\x`, String.raw`C:\Users\example\.cargo\registry\x.rs`, 'checkout/src/a.ts']) {
      expect(finding({ title: other }).title).toBe(other);
    }
  });

  it('matches case only where the filesystem ignores it, and never a top-level folder alone', () => {
    const posix = checkoutPathPatterns('/tmp/rove-review-AbC/checkout', { platform: 'linux', resolve: () => '/private/tmp/rove-review-AbC/checkout' });
    const clean = (text: string) => withCheckoutPaths({ findings: [{ title: text }] }, posix).findings[0].title;
    expect(clean('/private/tmp/rove-review-AbC/checkout/a and /tmp/rove-review-AbC/checkout/b')).toBe('<checkout>/a and <checkout>/b');
    expect(clean('/tmp/rove-review-abc/checkout/a')).toBe('/tmp/rove-review-abc/checkout/a');
    expect(checkoutPathPatterns('/checkout', { platform: 'linux', resolve: () => '/checkout' })).toEqual([]);
    expect(checkoutPathPatterns('', { platform: 'linux' })).toEqual([]);
  });
});

describe('the review checkout in any form a tool prints it (1.21.3)', () => {
  // Sentinel's own folder: rove-review- and six random characters.
  const checkout = String.raw`C:\Users\example\APPDAT~1\Local\Temp\2\rove-review-Ab12Cd\checkout`;
  const patterns = checkoutPathPatterns(checkout, { platform: 'win32', resolve: () => checkout });
  const clean = (text: string) => withCheckoutPaths({ findings: [{ title: text }] }, patterns).findings[0].title;

  it('names it by its own random folder whatever comes before it', () => {
    for (const [printed, expected] of [
      ['at file:///C:/Users/example/APPDAT%7E1/Local/Temp/2/rove-review-Ab12Cd/checkout/src/a.js:3', 'at file:///<checkout>/src/a.js:3'],
      ['file:///c%3A/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout/src/a.ts', 'file:///<checkout>/src/a.ts'],
      ['/c/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout/src/a.ts:1', '<checkout>/src/a.ts:1'],
      ['(/mnt/c/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout/src/a.ts)', '(<checkout>/src/a.ts)'],
    ]) {
      expect(clean(printed)).toBe(expected);
    }
    // Another folder of the same temporary folder is not this review's.
    expect(clean(String.raw`C:\Users\example\APPDAT~1\Local\Temp\2\rove-review-Ab12Cd\checkout2\x`)).toBe(String.raw`C:\Users\example\APPDAT~1\Local\Temp\2\rove-review-Ab12Cd\checkout2\x`);
  });

  it('takes only the path, never the text before it, and scans a long message in bounded time', () => {
    const at = (rest: string) => `/c/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout${rest}`;
    expect(clean(`error:${at('/a.ts')}`)).toBe('error:<checkout>/a.ts');
    expect(clean(`PATH=/x:${at('/bin')}`)).toBe('PATH=/x:<checkout>/bin');
    expect(clean(`${at('/a.ts')}:${at('/b.ts')}`)).toBe('<checkout>/a.ts:<checkout>/b.ts');
    // A megabyte of one unbroken word, without and with the folder's name in it.
    const started = Date.now();
    expect(clean('x'.repeat(1_000_000))).toBe('x'.repeat(1_000_000));
    const long = `/c/${'y'.repeat(1_000_000)}/rove-review-Ab12Cd/checkoutX`;
    expect(clean(long)).toBe(long);
    // Many places a path could start, each before the folder's name.
    const starts = `${'[/zzzzzzzzzz'.repeat(70_000)}rove-review-Ab12Cd`;
    expect(clean(starts)).toBe(starts);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('keeps a file URL\'s own slashes on POSIX, and ignores case on macOS', () => {
    const posix = checkoutPathPatterns('/tmp/x/checkout', { platform: 'linux', resolve: () => '/tmp/x/checkout' });
    expect(withCheckoutPaths({ findings: [{ title: 'file:///tmp/x/checkout/a.js' }] }, posix).findings[0].title).toBe('file:///<checkout>/a.js');
    const mac = checkoutPathPatterns('/tmp/x/checkout', { platform: 'darwin', resolve: () => '/tmp/x/checkout' });
    expect(withCheckoutPaths({ findings: [{ title: '/TMP/X/checkout/a.js' }] }, mac).findings[0].title).toBe('<checkout>/a.js');
  });

  it('builds patterns for a name a URL cannot encode, and no random-folder pattern for any other folder', () => {
    expect(() => checkoutPathPatterns('/tmp/x\uD800y/checkout', { platform: 'linux', resolve: () => '/tmp/x\uD800y/checkout' })).not.toThrow();
    const other = checkoutPathPatterns('/tmp/elsewhere/checkout', { platform: 'linux', resolve: () => '/tmp/elsewhere/checkout' });
    expect(withCheckoutPaths({ findings: [{ title: '/srv/elsewhere/checkout/a' }] }, other).findings[0].title).toBe('/srv/elsewhere/checkout/a');
  });
});

describe('where a checkout path starts and ends (1.21.3)', () => {
  const sentinelCheckout = (platform: string) => checkoutPathPatterns('/tmp/rove-review-Ab12Cd/checkout', { platform, resolve: () => '/tmp/rove-review-Ab12Cd/checkout' });
  const run = (patterns: RegExp[], text: string, file = 'src/a.ts') => withCheckoutPaths({ findings: [{ title: text, file }] }, patterns).findings[0];

  it('starts a path after a closing bracket, a brace or >, as after an opening one', () => {
    const patterns = sentinelCheckout('linux');
    for (const before of [')', ']', '>', '{', '}']) {
      expect(run(patterns, `see${before}/mnt/c/x/rove-review-Ab12Cd/checkout/a`).title).toBe(`see${before}<checkout>/a`);
    }
  });

  it('keeps case on Linux, for the random folder too', () => {
    const patterns = sentinelCheckout('linux');
    expect(run(patterns, '/mnt/c/x/rove-review-Ab12Cd/checkout/a').title).toBe('<checkout>/a');
    expect(run(patterns, '/mnt/c/x/ROVE-REVIEW-AB12CD/checkout/a').title).toBe('/mnt/c/x/ROVE-REVIEW-AB12CD/checkout/a');
  });

  it('never takes part of a longer path or name', () => {
    const plain = checkoutPathPatterns('/tmp/x/checkout', { platform: 'linux', resolve: () => '/tmp/x/checkout' });
    expect(run(plain, '/backup/tmp/x/checkout/a').title).toBe('/backup/tmp/x/checkout/a');
    expect(run(plain, 'file:///tmp/x/checkout/a').title).toBe('file:///<checkout>/a');
    for (const longer of ['/tmp/x/checkout~1/a', '/tmp/x/checkout%20x/a', '/tmp/x/checkout.old/a']) {
      expect(run(plain, longer).title).toBe(longer);
    }
    expect(run(sentinelCheckout('linux'), '/mnt/c/x/old-rove-review-Ab12Cd/checkout/a').title).toBe('/mnt/c/x/old-rove-review-Ab12Cd/checkout/a');
  });

  it('spells a file URL one way, whichever pattern matched it', () => {
    const exact = run(sentinelCheckout('linux'), 'file:///tmp/rove-review-Ab12Cd/checkout/a').title;
    const fallback = run(sentinelCheckout('linux'), 'file:///mnt/c/x/rove-review-Ab12Cd/checkout/a').title;
    expect(exact).toBe('file:///<checkout>/a');
    expect(fallback).toBe('file:///<checkout>/a');
  });

  it('leaves a repository file whose name begins with <checkout> as it is', () => {
    expect(run(sentinelCheckout('linux'), 't', '<checkout>/notes.md').file).toBe('<checkout>/notes.md');
    expect(run(sentinelCheckout('linux'), 't', '/tmp/rove-review-Ab12Cd/checkout/src/b.ts').file).toBe('src/b.ts');
  });

  const windowsCheckout = String.raw`C:\Users\example\AppData\Local\Temp\2\rove-review-Ab12Cd\checkout`;
  const windows = () => checkoutPathPatterns(windowsCheckout, { platform: 'win32', resolve: () => windowsCheckout });

  it('writes a file URL only where a pattern matched one, never after a word or in text it did not match', () => {
    expect(run(windows(), `profile:${windowsCheckout}\\x`).title).toBe('profile:<checkout>\\x');
    expect(run(windows(), `Makefile:${windowsCheckout}\\x`).title).toBe('Makefile:<checkout>\\x');
    expect(run(windows(), 'see file://<checkout>/a and FILE:<checkout>').title).toBe('see file://<checkout>/a and FILE:<checkout>');
    expect(run(sentinelCheckout('linux'), 'FILE:///tmp/rove-review-Ab12Cd/checkout/a').title).toBe('file:///<checkout>/a');
    // A scheme starts where a path could: not after a path's own characters.
    const linux = '/tmp/rove-review-Ab12Cd/checkout';
    expect(run(sentinelCheckout('linux'), `PATH=/srv/file:${linux}/.bin:/usr/bin`).title).toBe('PATH=/srv/file:<checkout>/.bin:/usr/bin');
    expect(run(sentinelCheckout('linux'), `config.file:${linux}/a.json`).title).toBe('config.file:<checkout>/a.json');
    expect(run(windows(), `C:\\tools\\file:${windowsCheckout}\\bin`).title).toBe('C:\\tools\\file:<checkout>\\bin');
    // JSON's escaped slashes are a file URL's slashes too.
    expect(run(sentinelCheckout('linux'), '"file:\\/\\/\\/tmp\\/rove-review-Ab12Cd\\/checkout\\/a.ts"').title).toBe('"file:///<checkout>\\/a.ts"');
  });

  it('takes a path glued to an option, as a compiler prints one, the same in every round', () => {
    const other = (platform: string) => checkoutPathPatterns('/tmp/rove-review-Zz99Yy/checkout', { platform, resolve: () => '/tmp/rove-review-Zz99Yy/checkout' });
    for (const [printed, expected] of [
      ['-I/tmp/rove-review-Ab12Cd/checkout/include', '-I<checkout>/include'],
      ['gcc -I/mnt/c/x/rove-review-Ab12Cd/checkout/include -o x', 'gcc -I<checkout>/include -o x'],
      ['-isystem/tmp/rove-review-Ab12Cd/checkout/i', '-isystem<checkout>/i'],
      ['-Wl,-L/tmp/rove-review-Ab12Cd/checkout/lib', '-Wl,-L<checkout>/lib'],
      ['[-I/tmp/rove-review-Ab12Cd/checkout/i]', '[-I<checkout>/i]'],
      ['x:-I/tmp/rove-review-Ab12Cd/checkout/i', 'x:-I<checkout>/i'],
      ['--sysroot/tmp/rove-review-Ab12Cd/checkout/s', '--sysroot<checkout>/s'],
    ]) {
      expect(run(sentinelCheckout('linux'), printed).title).toBe(expected);
      expect(run(other('linux'), printed.replace(/Ab12Cd/g, 'Zz99Yy')).title).toBe(expected);
    }
    const otherWindows = windowsCheckout.replace('Ab12Cd', 'Zz99Yy');
    const windows2 = checkoutPathPatterns(otherWindows, { platform: 'win32', resolve: () => otherWindows });
    for (const [checkout, patterns] of [[windowsCheckout, windows()], [otherWindows, windows2]] as const) {
      // The exact form, and the random folder's (a short name that was not resolved).
      for (const path of [checkout, checkout.replace('AppData', 'APPDAT~1')]) {
        expect(run(patterns, `cl /I${path}\\inc`).title).toBe('cl /I<checkout>\\inc');
        expect(run(patterns, `/Fo${path}\\x.obj`).title).toBe('/Fo<checkout>\\x.obj');
        expect(run(patterns, `[-isystem${path}\\inc]`).title).toBe('[-isystem<checkout>\\inc]');
      }
      // A URL's encoded drive after an option.
      const encoded = checkout.replace('AppData', 'APPDAT~1').replace(/\\/g, '%5C').replace('C:', 'c%3A');
      expect(run(patterns, `-I${encoded}%5Cinc`).title).toBe('-I<checkout>%5Cinc');
    }
    expect(run(sentinelCheckout('linux'), '-IC%3A/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout/inc').title).toBe('-I<checkout>/inc');
    // Not a one-letter folder before a POSIX path, nor an option inside a word or a path.
    const plain = checkoutPathPatterns('/tmp/x/checkout', { platform: 'linux', resolve: () => '/tmp/x/checkout' });
    for (const kept of [' /b/tmp/x/checkout/a', 'x-I/tmp/x/checkout/a', '/a/-b/tmp/x/checkout/a', 'see the-docs/tmp/x/checkout/a']) {
      expect(run(plain, kept).title).toBe(kept);
    }
    // A PATH list's /bin: or a linker's /OUT: is not an option glued to a drive.
    const msys = '/c/Users/example/AppData/Local/Temp/2/rove-review-Ab12Cd/checkout';
    expect(run(windows(), `PATH=/usr/bin:/bin:${msys}/node_modules/.bin`).title).toBe('PATH=/usr/bin:/bin:<checkout>/node_modules/.bin');
    expect(run(sentinelCheckout('linux'), `PATH=/bin:/mnt${msys}/bin`).title).toBe('PATH=/bin:<checkout>/bin');
    expect(run(windows(), `link /OUT:${msys}/a.exe /LIBPATH:${msys}/lib`).title).toBe('link /OUT:<checkout>/a.exe /LIBPATH:<checkout>/lib');
    // Many options before the folder's name cost a bounded check each.
    const started = Date.now();
    for (const options of [`${' -aaaaaaaaaaaaaaa/'.repeat(60_000)}rove-review-Ab12Cd`, `${'+-a/'.repeat(250_000)}rove-review-Ab12Cd`]) {
      expect(run(sentinelCheckout('linux'), options).title).toBe(options);
    }
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it('reads a URL\'s escapes in either case and the name\'s own letters as the file system does', () => {
    const accented = '/tmp/caf\u00e9/x/checkout';
    const linux = checkoutPathPatterns(accented, { platform: 'linux', resolve: () => accented });
    expect(run(linux, 'file:///tmp/caf%c3%a9/x/checkout/a').title).toBe('file:///<checkout>/a');
    expect(run(linux, 'file:///tmp/CAF%C3%A9/x/checkout/a').title).toBe('file:///tmp/CAF%C3%A9/x/checkout/a');
    const mac = checkoutPathPatterns(accented, { platform: 'darwin', resolve: () => accented });
    expect(run(mac, 'file:///tmp/CAF%c3%A9/x/checkout/a').title).toBe('file:///<checkout>/a');
    // An escaped separator after the folder ends its name as a plain one does.
    expect(run(linux, 'file:///tmp/caf%C3%A9/x/checkout%2Fa').title).toBe('file:///<checkout>%2Fa');
    expect(run(sentinelCheckout('linux'), '/mnt/c/x/rove-review-Ab12Cd%2fcheckout%2fa').title).toBe('<checkout>%2fa');
    const encoded = 'C:%5CUsers%5Cexample%5CAppData%5CLocal%5CTemp%5C2%5Crove-review-Ab12Cd%5Ccheckout%5Ca';
    expect(run(windows(), encoded).title).toBe('<checkout>%5Ca');
  });
});
