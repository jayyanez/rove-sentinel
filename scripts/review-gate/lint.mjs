import { realpathSync } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { LIMITS } from './constants.mjs';
import { processTreeCleanupFailureCode, runProcess } from './process.mjs';
import { addedLinesByFile } from './shards.mjs';
import {
  linkNodeModules,
  runActionlintLane,
  runGitleaksLane,
  runHadolintLane,
  runOxlintLane,
  runProjectCommandLane,
  runRuffLane,
  runShellcheckLane,
} from './toolLanes.mjs';

// Deterministic lanes (v1.8.0). The CodeRabbit recall audit counted 14
// markdownlint findings and a Clippy pass among the 84 external findings on
// PRs #417–#430; every one was mechanical and every one cost an external
// round. These lanes run the same tools locally, over CHANGED LINES only,
// with zero model cost and in parallel with the reference map. A lane that
// cannot run (tool missing, timeout, oversize) degrades to an explicit note —
// it never fails the review and it never becomes a PASS on its own.

const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
const RUST_FILE = /\.rs$/i;
const MAX_MARKDOWN_BYTES = 1024 * 1024;
const MARKDOWNLINT_CONFIG_FILES = ['.markdownlint.jsonc', '.markdownlint.json', '.markdownlint.yaml', '.markdownlint.yml'];

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/');
}

/**
 * Shape a deterministic hit as an already-verified finding. It skips the
 * adjudicator (a linter hit is a fact, not a hypothesis) and enters the same
 * convergence policy as a model finding; P3 hits are advisories that need a
 * recorded disposition before the head is pushed.
 */
export function deterministicFinding({ source, index, rule, title, file, line, detail, priority = 'P3' }) {
  return {
    candidate_id: `${source}-${index}`,
    title: `${rule}: ${title}`,
    priority,
    file: normalizePath(file),
    line: Number.isInteger(line) && line >= 1 ? line : null,
    disposition: 'verified',
    reason: detail || title,
    scenario: `Reported by ${source} on a line this diff added.`,
    proposed_test: `Run ${source} on the file; the hit disappears once fixed.`,
    source,
    adjudicatedDisposition: 'deterministic',
  };
}

/**
 * The review checkout in the forms a tool can print it (1.21.3).
 *
 * Only Sentinel's own checkout is matched. createDetachedWorktree makes it
 * <temporary folder>/rove-review-XXXXXX/checkout, the six characters random
 * and that folder holding nothing but the checkout and owner.json: no other
 * path ends in it, and nothing beside it is named checkout-something. So a
 * match needs no boundary before it. It starts at the path's root, wherever
 * the path sits in the text (an option or a word glued before it stays as
 * printed), or at the start of a POSIX path that climbs to it through . or
 * .. segments, and ends before a name's character (a letter, a digit, _ or
 * one beyond ASCII). Any other checkout gets no patterns.
 *
 * One exact pattern a form the checkout is given or resolved in (a short or a
 * long Windows name, macOS /private): each character as printed or
 * percent-encoded, its escapes in either case, as any encoder spells it
 * (encodeURI, Node's pathToFileURL, a URL that keeps brackets); a separator
 * /, \, JSON's doubled or escaped one, %2F or %5C, up to eight in a run; a
 * drive C:, c%3A, MSYS's /c/ or WSL's /mnt/c/; case ignored on Windows and
 * macOS only. A file URL's scheme (file:, up to twelve slashes, an optional
 * localhost in any case) is part of the match
 * where a delimited path could start, so the URL is written one way:
 * file:///<checkout>. Last, a pattern for a form those do not know (a short
 * and a long name mixed): see anyForm below. Every run is bounded and every
 * pattern runs only on text that holds the folder's six random characters,
 * so a long message costs a bounded scan a place.
 */
export function checkoutPathPatterns(checkout, { platform = process.platform, resolve = (target) => realpathSync.native(target) } = {}) {
  if (typeof checkout !== 'string') return [];
  const segments = checkout.replace(/[\\/]+$/, '').split(/[\\/]+/);
  const folder = segments.length >= 2 ? segments[segments.length - 2] : '';
  if (segments[segments.length - 1] !== 'checkout' || !/^rove-review-[A-Za-z0-9]{6}$/.test(folder)) return [];
  const forms = new Set([checkout]);
  try { forms.add(resolve(checkout)); } catch {}
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Windows and macOS ignore case in file names by default.
  const flags = platform === 'win32' || platform === 'darwin' ? 'gi' : 'g';
  const hexDigit = (digit) => (/[A-F]/.test(digit) ? `[${digit}${digit.toLowerCase()}]` : digit);
  const hex = (byte) => `%${[...byte.toString(16).toUpperCase().padStart(2, '0')].map(hexDigit).join('')}`;
  const utf8 = new TextEncoder();
  // A character as printed or percent-encoded; no encoder encodes a letter or a digit.
  const character = (c) => (/[A-Za-z0-9]/.test(c) ? c : `(?:${escape(c)}|${[...utf8.encode(c)].map(hex).join('')})`);
  const name = (segment) => [...segment].map(character).join('');
  const separator = '(?:[\\\\/]|%2[Ff]|%5[Cc])';
  // Up to eight: a separator JSON-escaped three times.
  const separators = `${separator}{1,8}`;
  const end = '(?![\\w\\u0080-\\uFFFF])';
  // Delimited: at the start of the text or right after a space, a straight
  // quote or backquote, a bracket or brace, < or >, =, :, a comma, ; or |.
  const delimited = '(?<![^\\s"\'`()<>\\[\\]{}=:,;|])';
  const localhost = '[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]';
  const fileScheme = `${delimited}[Ff][Ii][Ll][Ee]:(?:${separator}{0,12}${localhost}(?=${separator}))?${separator}{0,12}`;
  // Up to 256 characters of a path holding no delimiter, nor an encoded drive's %3A.
  const pathRun = `(?:(?!%3[Aa])[^\\s"'\`()<>\\[\\]{}|,;=:]){0,256}?`;
  // Glued to an option, as a compiler prints a path: - or -- and a letter
  // with up to 15 more letters, digits, _ or - (-I/usr/..., -isystem/usr/...,
  // -Wl,-L/usr/...), or / and up to 15 letters before a drive (/IC:\...,
  // /FoC:\...), the option itself starting after anything but a path's own
  // characters.
  const option = `(?<=(?<![\\w.~%/\\\\-])--?[A-Za-z][\\w-]{0,15})|(?<=(?<![\\w.~%/\\\\-])/[A-Za-z]{1,15})(?=[A-Za-z](?::|%3[Aa]))`;
  // A POSIX path that climbs to the checkout through . or .. segments
  // (/home/example/proj/../../tmp/...), delimited or after an option, is matched
  // from its own start, so nothing of the folders it climbs from is left; it
  // begins with a separator, or with . as a relative path does. A / option
  // is read as a path's first folder there (/I/home/example/../../tmp/...),
  // since nothing tells the two apart.
  const climb = `(?:(?:${separator}|\\.)(?:${pathRun}${separator})?)?\\.{1,2}(?=${separator})`;
  const root = (first) => {
    const drive = /^([A-Za-z]):$/.exec(first);
    if (!drive) return name(first);
    const letter = `[${drive[1].toUpperCase()}${drive[1].toLowerCase()}]`;
    // MSYS's /c/ and WSL's /mnt/c/ are POSIX paths, which may climb too.
    return `(?:${letter}(?::|%3[Aa])|(?:(?:${delimited}|${option})${climb})?${separators}(?:mnt${separators})?${letter}(?=${separator}))`;
  };
  const sources = new Set();
  for (const form of forms) {
    const [first, ...rest] = form.replace(/[\\/]+$/, '').split(/[\\/]+/);
    // An absolute POSIX or UNC path begins with its separators.
    const body = rest.map(name).join(separators);
    sources.add(first === ''
      ? `(?:${fileScheme}(?:${climb})?|(?:${delimited}|${option})${climb})?${separators}${body}`
      : `(?:${fileScheme})?${root(first)}${separators}${body}`);
  }
  const needle = flags.includes('i') ? folder.slice(-6).toLowerCase() : folder.slice(-6);
  const patterns = [...sources]
    .sort((a, b) => b.length - a.length)
    .map((source) => Object.assign(new RegExp(`${source}${end}`, flags), { needle }));
  // Last, a path in a form the patterns above do not know, found by the
  // folder's name right after a separator. It starts at a drive, a root or a
  // file URL, delimited or glued to an option as a compiler prints one, and
  // holds no delimiter, nor an encoded drive's %3A, within the 256 characters
  // before the folder (so /Ic%3A%5C... is read as the option /I and the drive
  // c%3A, not as a path from its first slash). A drive after an option is
  // followed by a backslash or written c%3A, so a PATH list's /bin:/c/... is
  // not read as the option /bi and the drive n:. An encoded drive may follow
  // a URL path's separator (/c%3A/...).
  const encodedDrive = `${separators}[A-Za-z]%3[Aa]`;
  const anyForm = new RegExp(
    `(?:(?:${fileScheme}|${delimited})(?:[A-Za-z](?::|%3[Aa])|${encodedDrive})?|(?:${option})(?:[A-Za-z](?::(?=\\\\)|%3[Aa])|${encodedDrive})?)${separator}(?:${pathRun}${separator})?${name(folder)}${separators}checkout${end}`,
    flags,
  );
  patterns.push(Object.assign(anyForm, { needle }));
  return patterns;
}

/**
 * A lane result whose findings name the review checkout by `<checkout>`
 * (1.21.3). A tool's message can quote the checkout, which sits under the
 * user's temporary folder and changes every round: the token keeps that
 * folder out of a published comment and keeps a finding's identity, which
 * its title is part of, the same from one round to the next. A finding's
 * file inside the checkout becomes relative to it. Other local paths are left
 * as the tool printed them. Pure.
 */
export function withCheckoutPaths(result, patterns) {
  if (!result || !Array.isArray(result.findings) || !patterns.length) return result;
  // The pattern's own flag says whether case counts.
  const holds = (text, pattern) => (pattern.ignoreCase ? text.toLowerCase() : text).includes(pattern.needle);
  const clean = (value) => (typeof value === 'string'
    ? patterns.reduce((text, pattern) => (pattern.needle && !holds(text, pattern)
      ? text
      // A pattern's match holds a file URL's scheme, so the URL has one
      // spelling whichever pattern matched it, and the finding's identity
      // does not depend on which one did; text no pattern matched is left
      // as the tool wrote it.
      : text.replace(pattern, (match) => (/^file:/i.test(match) ? 'file:///<checkout>' : '<checkout>'))), value)
    : value);
  return {
    ...result,
    findings: result.findings.map((finding) => {
      const file = clean(finding.file);
      return {
        ...finding,
        title: clean(finding.title),
        reason: clean(finding.reason),
        scenario: clean(finding.scenario),
        proposed_test: clean(finding.proposed_test),
        // Only a file the token replaced becomes relative: a repository file
        // whose name begins with <checkout> stays as it is.
        file: typeof file === 'string' && file !== finding.file && /^<checkout>[\\/]+/.test(file)
          ? file.replace(/^<checkout>[\\/]+/, '').replace(/\\/g, '/')
          : file,
      };
    }),
  };
}

async function readBounded(target, maxBytes) {
  const handle = await open(target, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) return null;
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function loadMarkdownlintModule() {
  return await import('markdownlint/promise');
}

/**
 * Lint in a CHILD process so the lane's bound is a real one: a hung or
 * pathological lint is terminated through the same process fence every
 * provider uses, instead of a race that leaves the work running.
 */
const GATE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const gateRequire = createRequire(import.meta.url);

// The child imports markdownlint from the GATE's installation, not from
// wherever the caller ran (`--repo` from another directory would otherwise
// resolve nothing and the lane would report no findings).
export function markdownlintModuleUrl(resolve = (specifier) => pathToFileURL(gateRequire.resolve(specifier)).href) {
  try {
    return resolve('markdownlint/promise');
  } catch {
    return 'markdownlint/promise';
  }
}

async function lintInChildProcess({ strings, config, timeoutMs, run, moduleUrl = markdownlintModuleUrl() }) {
  const script = [
    `const { lint } = await import(${JSON.stringify(moduleUrl)});`,
    'const chunks = [];',
    'for await (const chunk of process.stdin) chunks.push(chunk);',
    "const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
    'const results = await lint({ strings: input.strings, config: input.config || undefined });',
    'process.stdout.write(JSON.stringify(results));',
  ].join('\n');
  const result = await run(process.execPath, ['--input-type=module', '-e', script], {
    cwd: GATE_DIRECTORY,
    input: JSON.stringify({ strings, config }),
    timeoutMs,
    maxOutputBytes: 8 * 1024 * 1024,
  });
  return JSON.parse(result.stdout);
}

/**
 * Strip `//` and `/* *\/` comments outside string literals so a `.jsonc`
 * config parses; markdownlint's own reader takes parsers for that.
 */
export function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let index = 0;
  const source = String(text || '');
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (inString) {
      out += char;
      if (char === '\\' && next !== undefined) {
        out += next;
        index += 2;
        continue;
      }
      if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

const JSONC_PARSERS = [(text) => JSON.parse(stripJsonComments(text))];

/**
 * markdownlint over the changed Markdown files, reporting only hits on added
 * lines. The repository's own `.markdownlint.jsonc` decides the rule set once
 * for this lane AND for CodeRabbit (which honors the same file), instead of
 * the same MD028 hit being dismissed on nine consecutive PRs.
 */
function withTimeout(promise, timeoutMs, label) {
  let timer;
  const bound = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} timed out after ${timeoutMs} ms.`), { code: 'TIMEOUT' }));
    }, timeoutMs);
  });
  return Promise.race([promise, bound]).finally(() => clearTimeout(timer));
}

export async function runMarkdownlintLane(options) {
  const timeoutMs = options.timeoutMs ?? LIMITS.markdownlintTimeoutMs;
  // ONE deadline for the whole lane. The in-process setup (module load,
  // config read, bounded file reads) is checked against it, and the lint
  // child process receives exactly the time that remains, so nothing keeps
  // running after the lane reports a timeout: the child is terminated by
  // runProcess through the same process fence every provider uses.
  const deadline = Date.now() + timeoutMs;
  try {
    return await markdownlintLaneBody({ ...options, timeoutMs, deadline });
  } catch (error) {
    if (processTreeCleanupFailureCode(error)) throw error;
    if (error?.code === 'TIMEOUT') {
      return { lane: 'markdownlint', status: 'timeout', note: `markdownlint exceeded ${Math.round(timeoutMs / 1000)} seconds`, findings: [] };
    }
    throw error;
  }
}

function remainingMs(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw Object.assign(new Error('markdownlint lane deadline passed.'), { code: 'TIMEOUT' });
  return remaining;
}

async function markdownlintLaneBody({
  checkout,
  files,
  patch,
  loadModule = loadMarkdownlintModule,
  maxFindings = LIMITS.maxDeterministicFindings,
  timeoutMs = LIMITS.markdownlintTimeoutMs,
  deadline = Date.now() + timeoutMs,
  run = runProcess,
  lintRunner = null,
}) {
  const targets = (files || []).map(normalizePath).filter((file) => MARKDOWN_FILE.test(file));
  if (!targets.length) return { lane: 'markdownlint', status: 'skipped', note: 'no Markdown file changed', findings: [] };
  let module;
  try {
    module = await withTimeout(loadModule(), remainingMs(deadline), 'markdownlint module load');
  } catch (error) {
    if (error?.code === 'TIMEOUT') throw error;
    return { lane: 'markdownlint', status: 'unavailable', note: `markdownlint could not be loaded: ${error?.message || String(error)}`, findings: [] };
  }
  let config = null;
  for (const name of MARKDOWNLINT_CONFIG_FILES) {
    const candidate = path.join(checkout, name);
    try {
      await access(candidate);
    } catch {
      continue;
    }
    try {
      config = await withTimeout(module.readConfig(candidate, JSONC_PARSERS), remainingMs(deadline), 'markdownlint config');
      break;
    } catch (error) {
      if (error?.code === 'TIMEOUT') throw error;
      return { lane: 'markdownlint', status: 'unavailable', note: `${name} could not be parsed: ${error?.message || String(error)}`, findings: [] };
    }
  }
  const strings = {};
  const oversize = [];
  for (const file of targets) {
    try {
      const text = await withTimeout(readBounded(path.join(checkout, file), MAX_MARKDOWN_BYTES), remainingMs(deadline), 'markdownlint read');
      if (text === null) oversize.push(file);
      else strings[file] = text;
    } catch (error) {
      if (error?.code === 'TIMEOUT') throw error;
      // Deleted or unreadable at head: nothing to lint.
    }
  }
  if (!Object.keys(strings).length) {
    return { lane: 'markdownlint', status: 'skipped', note: 'changed Markdown files are absent at head', findings: [] };
  }
  let results;
  try {
    const budget = remainingMs(deadline);
    results = lintRunner
      ? await withTimeout(lintRunner({ strings, config: config || undefined }), budget, 'markdownlint')
      : await lintInChildProcess({ strings, config: config || undefined, timeoutMs: budget, run });
  } catch (error) {
    if (processTreeCleanupFailureCode(error)) throw error;
    if (error?.code === 'TIMEOUT') throw error;
    return { lane: 'markdownlint', status: 'error', note: `markdownlint failed: ${error?.message || String(error)}`, findings: [] };
  }
  const added = addedLinesByFile(patch);
  const findings = [];
  let total = 0;
  for (const [file, hits] of Object.entries(results || {})) {
    const addedLines = added.get(file);
    for (const hit of hits || []) {
      total += 1;
      if (!addedLines || !addedLines.has(hit.lineNumber)) continue;
      findings.push(deterministicFinding({
        source: 'markdownlint',
        index: findings.length,
        rule: (hit.ruleNames || ['MD'])[0],
        title: hit.ruleDescription || 'Markdown rule violation',
        file,
        line: hit.lineNumber,
        detail: [hit.ruleDescription, hit.errorDetail, hit.errorContext ? `context: ${hit.errorContext}` : null]
          .filter(Boolean).join(' — '),
      }));
    }
  }
  const bounded = findings.slice(0, maxFindings);
  return {
    lane: 'markdownlint',
    status: 'ok',
    note: `${total} hit(s) in ${Object.keys(strings).length} file(s); ${findings.length} on added lines${findings.length > bounded.length ? ` (bounded to ${bounded.length})` : ''}${oversize.length ? `; skipped oversize: ${oversize.join(', ')}` : ''}`,
    findings: bounded,
  };
}

/**
 * Parse `cargo clippy --message-format json` output. Warnings count only on
 * added lines; a compile ERROR is reported wherever it is, because a head
 * that does not compile is a defect the deterministic gates never see
 * (`pnpm verify` builds no Rust). `spanRoot` is the folder rustc ran in, which
 * its file names are relative to: the crate's, or its workspace's.
 */
export function parseClippyMessages(output, { addedLines, crateRoot = '', spanRoot = crateRoot, maxFindings = LIMITS.maxDeterministicFindings } = {}) {
  const findings = [];
  let warnings = 0;
  let errors = 0;
  const seen = new Set();
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    if (!rawLine.startsWith('{')) continue;
    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (parsed?.reason !== 'compiler-message' || !parsed.message) continue;
    const { message } = parsed;
    if (message.level !== 'warning' && message.level !== 'error') continue;
    const span = (message.spans || []).find((entry) => entry.is_primary) || (message.spans || [])[0];
    if (message.level === 'warning') warnings += 1;
    else errors += 1;
    const rule = message.code?.code || (message.level === 'error' ? 'rustc' : 'clippy');
    if (!span?.file_name) {
      // An error without a span (a manifest or linker failure) is still a
      // head that does not compile: report it against the crate manifest.
      if (message.level !== 'error') continue;
      const key = `unlocated:${rule}:${message.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(deterministicFinding({
        source: 'clippy',
        index: findings.length,
        rule,
        title: `Rust compile error: ${message.message}`,
        file: path.posix.join(crateRoot, 'Cargo.toml'),
        line: null,
        detail: `rustc reported an error without a source location in this head: ${message.message}`,
        priority: 'P2',
      }));
      continue;
    }
    const file = normalizePath(path.posix.join(spanRoot, normalizePath(span.file_name)));
    const line = span.line_start;
    const onAddedLine = addedLines?.get(file)?.has(line);
    if (message.level === 'warning' && !onAddedLine) continue;
    const key = `${file}:${line}:${rule}:${message.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push(deterministicFinding({
      source: 'clippy',
      index: findings.length,
      rule,
      title: message.level === 'error' ? `Rust compile error: ${message.message}` : message.message,
      file,
      line,
      detail: message.level === 'error'
        ? `rustc reported an error in this head: ${message.message}`
        : `${message.message}${message.children?.find((child) => child.level === 'help')?.message ? ` (${message.children.find((child) => child.level === 'help').message})` : ''}`,
      priority: message.level === 'error' ? 'P2' : 'P3',
    }));
  }
  // Compile errors are never truncated away behind warnings: they come
  // first, and only the warning tail is bounded.
  const compileErrors = findings.filter((finding) => finding.priority === 'P2');
  const warningFindings = findings.filter((finding) => finding.priority !== 'P2');
  const bounded = [...compileErrors, ...warningFindings].slice(0, maxFindings)
    .map((finding, index) => ({ ...finding, candidate_id: `clippy-${index}` }));
  return { findings: bounded, warnings, errors, truncated: findings.length > bounded.length };
}

/**
 * The crates of the changed Rust files, as folders of the checkout ('' is its
 * root). Installed policy can list them (`clippyCrates`): a file then belongs to
 * the deepest listed folder that holds it. Otherwise crates are found by their
 * manifests: every one on the way to the file, because a crate nested in another
 * is usually built by it and can break it. The one at the root counts only when
 * there is no other, for in a repository of several crates it is usually just
 * their workspace, and may be unrelated to them.
 */
export async function clippyCratesFor({ checkout, files, configured = null }) {
  const manifests = new Map();
  const hasManifest = (folder) => {
    if (!manifests.has(folder)) {
      manifests.set(folder, access(path.join(checkout, folder, 'Cargo.toml')).then(() => true, () => false));
    }
    return manifests.get(folder);
  };
  const listed = configured?.map((folder) => (folder === '.' ? '' : folder))
    .sort((left, right) => right.length - left.length);
  const crates = new Set();
  for (const file of files) {
    if (listed) {
      const crate = listed.find((folder) => !folder || file.startsWith(`${folder}/`));
      if (crate !== undefined && await hasManifest(crate)) crates.add(crate);
      continue;
    }
    const parts = file.split('/').slice(0, -1);
    const above = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
    const holding = [];
    for (const folder of above) {
      if (await hasManifest(folder)) holding.push(folder);
    }
    if (!holding.length && await hasManifest('')) holding.push('');
    for (const folder of holding) crates.add(folder);
  }
  return [...crates].sort();
}

/**
 * The folder of the checkout rustc runs in for a crate: Cargo runs it in the
 * workspace's root, as Cargo itself reports, and that is the crate's own folder
 * outside a workspace. Anything unexpected falls back to the crate.
 */
async function rustcFolder({ checkout, crate, run, env, timeoutMs }) {
  const located = await run('cargo', ['locate-project', '--workspace', '--message-format', 'plain'], {
    cwd: path.join(checkout, crate),
    env,
    timeoutMs,
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
  });
  const manifest = String(located.stdout || '').trim();
  if (located.code !== 0 || !path.isAbsolute(manifest) || path.basename(manifest) !== 'Cargo.toml') return crate;
  try {
    const relative = path.relative(await realpath(checkout), await realpath(path.dirname(manifest)));
    return relative.startsWith('..') || path.isAbsolute(relative) ? crate : normalizePath(relative);
  } catch {
    return crate;
  }
}

async function clippyCrate({ checkout, crate, added, stateRoot, run, deadline, boundMs, env }) {
  const crateDir = path.join(checkout, crate);
  const remaining = () => Math.max(1, deadline - Date.now());
  let result;
  let spanRoot;
  try {
    spanRoot = await rustcFolder({ checkout, crate, run, env, timeoutMs: remaining() });
    result = await run('cargo', ['clippy', '--no-deps', '--quiet', '--message-format', 'json'], {
      cwd: crateDir,
      env: { ...env, CARGO_TARGET_DIR: path.join(stateRoot, 'cargo-target') },
      timeoutMs: remaining(),
      allowFailure: true,
      maxOutputBytes: 16 * 1024 * 1024,
    });
  } catch (error) {
    // The §5 process-tree fence applies to every subprocess the gate launches.
    if (processTreeCleanupFailureCode(error)) throw error;
    if (error?.code === 'TIMEOUT') {
      return { status: 'timeout', note: `cargo clippy exceeded ${Math.round(boundMs / 60000)} minutes (a cold cache resumes on the next review)`, findings: [] };
    }
    if (error?.code === 'ENOENT' || /ENOENT/.test(error?.message || '')) {
      return { status: 'unavailable', note: 'cargo is not installed on this host', findings: [] };
    }
    return { status: 'error', note: `cargo clippy failed: ${error?.message || String(error)}`, findings: [] };
  }
  const parsed = parseClippyMessages(result.stdout, {
    addedLines: added,
    crateRoot: crate,
    spanRoot,
  });
  const compileErrors = parsed.findings.filter((finding) => finding.priority === 'P2');
  if (result.code !== 0 && !compileErrors.length) {
    // Cargo failed without a parseable compiler error (manifest, lockfile,
    // dependency resolution, toolchain): never a silent "ok".
    const stderr = String(result.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    return {
      status: 'error',
      note: `cargo clippy exited with code ${result.code} without a located compiler error${stderr ? `: ${stderr.slice(0, 400)}` : ''}`,
      findings: parsed.findings,
    };
  }
  return {
    status: 'ok',
    note: `${parsed.warnings} warning(s), ${parsed.errors} error(s); ${parsed.findings.length} reported${parsed.truncated ? ' (bounded)' : ''}`,
    findings: parsed.findings,
  };
}

/**
 * Clippy over the head checkout's crates that hold a changed Rust file, one
 * after another under one time bound. They share a dedicated target directory
 * under the gate's state root, so the cache is warm across reviews without
 * contending with the developer's own build. The first run on a machine is a
 * cold check and may hit the bound; the lane then reports a timeout note and
 * the next run resumes from the cached artifacts.
 */
export async function runClippyLane({
  checkout,
  files,
  patch,
  stateRoot,
  crates: configured = null,
  run = runProcess,
  timeoutMs = LIMITS.clippyTimeoutMs,
  maxCrates = LIMITS.maxClippyCrates,
  maxFindings = LIMITS.maxDeterministicFindings,
  env = process.env,
}) {
  const targets = (files || []).map(normalizePath).filter((file) => RUST_FILE.test(file));
  if (!targets.length) return { lane: 'clippy', status: 'skipped', note: 'no Rust file changed', findings: [] };
  const crates = await clippyCratesFor({ checkout, files: targets, configured });
  if (!crates.length) return { lane: 'clippy', status: 'skipped', note: 'no Cargo.toml at head holds a changed Rust file', findings: [] };
  const added = addedLinesByFile(patch);
  const deadline = Date.now() + timeoutMs;
  const outcomes = [];
  for (const crate of crates.slice(0, maxCrates)) {
    const outcome = deadline > Date.now()
      ? await clippyCrate({ checkout, crate, added, stateRoot, run, deadline, boundMs: timeoutMs, env })
      : { status: 'timeout', note: 'not started: the lane ran out of time', findings: [] };
    outcomes.push({ crate, ...outcome });
    if (outcome.status === 'unavailable') break;
  }
  // A crate and one it depends on report the same diagnostic: keep it once.
  const merged = [...new Map(outcomes.flatMap((outcome) => outcome.findings)
    .map((finding) => [`${finding.file}:${finding.line}:${finding.title}`, finding])).values()];
  const bounded = [...merged.filter((finding) => finding.priority === 'P2'), ...merged.filter((finding) => finding.priority !== 'P2')]
    .slice(0, maxFindings).map((finding, index) => ({ ...finding, candidate_id: `clippy-${index}` }));
  const leftOut = crates.slice(outcomes.length);
  const notes = crates.length === 1
    ? outcomes[0].note
    : outcomes.map((outcome) => `${outcome.crate || '.'}: ${outcome.note}`).join('; ');
  return {
    lane: 'clippy',
    status: ['error', 'timeout', 'unavailable'].find((status) => outcomes.some((outcome) => outcome.status === status)) ?? 'ok',
    note: `${notes}${merged.length > bounded.length ? `; bounded to ${bounded.length}` : ''}${leftOut.length ? `; ${leftOut.length} more crate(s) not run: ${leftOut.map((crate) => crate || '.').join(', ')}` : ''}`,
    findings: bounded,
  };
}

/**
 * The error to fail the lanes with: among several rejected lanes, a
 * process-tree cleanup failure wins, because the watcher's mandatory pause
 * keys on its classification (1.13.0).
 */
export function laneFailure(settled) {
  const rejected = settled.filter((result) => result.status === 'rejected');
  if (!rejected.length) return null;
  return (rejected.find((result) => processTreeCleanupFailureCode(result.reason)) || rejected[0]).reason;
}

/**
 * Run every deterministic lane that applies to the diff, in parallel, and
 * return their findings plus a per-lane note for the report. Nothing here
 * can reject except a process-tree cleanup failure, which must reach the
 * gate's fence.
 */
export async function runDeterministicLanes({ checkout, files, patch, baseSha = null, stateRoot, run, env, config, repoRoot = null, resolve }) {
  const toolOptions = { checkout, files, patch, ...(baseSha ? { baseSha } : {}), ...(run ? { run } : {}), ...(env ? { env } : {}), ...(resolve ? { resolve } : {}) };
  const enabled = (lane) => config?.lintLanes?.[lane] !== false;
  const off = (lane) => Promise.resolve({ lane, status: 'skipped', note: 'turned off in installed policy', findings: [] });
  // Project commands share one node_modules link, made before they start and
  // removed after the last one ends.
  const commands = Array.isArray(config?.lintCommands) ? config.lintCommands : [];
  const projectCommandNames = new Set(commands.map((command) => command.name));
  const builtinEnabled = (lane) => enabled(lane) && !projectCommandNames.has(lane);
  const skippedBuiltin = (lane) => (projectCommandNames.has(lane)
    ? Promise.resolve({ lane, status: 'skipped', note: 'overridden by project lintCommands entry', findings: [] })
    : off(lane));
  const nodeModules = commands.some((command) => command.nodeModules) && repoRoot
    ? await linkNodeModules(checkout, repoRoot).catch((error) => ({ linked: false, note: `node_modules could not be linked: ${error?.message || String(error)}`, release: async () => {} }))
    : null;
  // Every lane settles before the node_modules link is removed, a lane that
  // failed its process-tree cleanup included: a sibling still running would
  // otherwise lose its dependencies mid-run. That failure is then rethrown.
  let settled;
  try {
    settled = await Promise.allSettled([
      runMarkdownlintLane({ checkout, files, patch }),
      config?.clippy === true
        ? runClippyLane({ checkout, files, patch, stateRoot, run, env, crates: config.clippyCrates })
        : Promise.resolve({ lane: 'clippy', status: 'skipped', note: 'execution of project build scripts is not enabled in installed policy', findings: [] }),
      enabled('shellcheck') ? runShellcheckLane(toolOptions) : off('shellcheck'),
      enabled('actionlint') ? runActionlintLane(toolOptions) : off('actionlint'),
      enabled('gitleaks') ? runGitleaksLane(toolOptions) : off('gitleaks'),
      enabled('ruff') ? runRuffLane(toolOptions) : off('ruff'),
      builtinEnabled('oxlint') ? runOxlintLane(toolOptions) : skippedBuiltin('oxlint'),
      builtinEnabled('hadolint') ? runHadolintLane(toolOptions) : skippedBuiltin('hadolint'),
      ...commands.map((command) => runProjectCommandLane({ ...toolOptions, command }).then((lane) => (
        command.nodeModules && nodeModules?.note && lane.status !== 'ok' ? { ...lane, note: `${lane.note}; ${nodeModules.note}` } : lane
      ))),
    ]);
  } finally {
    await nodeModules?.release();
  }
  const failure = laneFailure(settled);
  if (failure) throw failure;
  const lanes = settled.map((result) => result.value);
  // A lane that could not produce diagnostics (a host hiccup, a timeout, an
  // unparseable manifest) is a NOTE in the report and the summary, exactly
  // as the charter states — never a finding that blocks a push or needs a
  // disposition. Its findings, when it did produce them, are enforced.
  const findings = lanes.flatMap((lane) => lane.findings).map((finding, index) => ({
    ...finding,
    candidate_id: `deterministic-${index}`,
  }));
  return {
    lanes: lanes.map(({ lane, status, note }) => ({ lane, status, note })),
    findings,
  };
}
