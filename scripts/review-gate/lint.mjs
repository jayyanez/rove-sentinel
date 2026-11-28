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
 * Text with its %XX escapes decoded twice where they spell UTF-8 (a URL
 * inside a URL), and for each character of it where it starts and ends in
 * the text as printed (1.21.3). Text without % is its own view.
 */
function decodedView(text) {
  const once = decodedOnce(text);
  if (!once.from || !once.view.includes('%')) return once;
  const twice = decodedOnce(once.view);
  if (!twice.from) return once;
  return { view: twice.view, from: twice.from.map((j) => once.from[j]), to: twice.to.map((j) => once.to[j - 1]) };
}

function decodedOnce(text) {
  if (!text.includes('%')) return { view: text, from: null, to: null };
  const characters = [];
  const from = [];
  const to = [];
  for (let i = 0; i < text.length;) {
    if (text[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      const lead = parseInt(text.slice(i + 1, i + 3), 16);
      const bytes = lead < 0x80 ? 1 : lead >= 0xC2 && lead < 0xE0 ? 2 : lead >= 0xE0 && lead < 0xF0 ? 3 : lead >= 0xF0 && lead < 0xF5 ? 4 : 0;
      const encoded = text.slice(i, i + 3 * bytes);
      if (bytes && encoded.length === 3 * bytes && /^(?:%[0-9A-Fa-f]{2})+$/.test(encoded)) {
        let decoded = null;
        try { decoded = decodeURIComponent(encoded); } catch { /* not UTF-8: kept as printed */ }
        if (decoded !== null) {
          for (let k = 0; k < decoded.length; k += 1) {
            characters.push(decoded[k]);
            from.push(i);
            to.push(i + encoded.length);
          }
          i += encoded.length;
          continue;
        }
      }
    }
    characters.push(text[i]);
    from.push(i);
    to.push(i + 1);
    i += 1;
  }
  return { view: characters.join(''), from, to };
}

/**
 * The review checkout's matcher (1.21.3): one, for Sentinel's own checkout,
 * or none for any other.
 *
 * createDetachedWorktree makes the checkout <temporary folder>/
 * rove-review-XXXXXX/checkout, the six characters random and that folder
 * holding nothing but the checkout and owner.json, so the folder's name is
 * this review's wherever it appears. The matcher reads a copy of the text
 * with its %XX escapes decoded, twice for a URL inside a URL (a file URL as
 * any encoder spells it). It finds the folder by its name (or, on Windows, its
 * 8.3 short name, ROVE-R~1 or a hashed RO27DF~1 before checkout) after a
 * separator (/, \, JSON's doubled or escaped one, %2F, %5C) or opening a word,
 * then up to sixteen segments without spaces or delimiters to checkout; the
 * folder alone (owner.json's path) becomes <checkout>/.. . The path is
 * replaced as a prefix: what follows checkout stays as printed, so a name
 * beside it reads as one (<checkout>.old) and nothing of the folder's path is
 * ever left. A folder opening a word starts the path. After a separator, it
 * takes the path back to where it starts: first the folders
 * before it in a form the checkout is given or resolved in (a short or long
 * Windows name, macOS /private; a drive as C:, c%3A, MSYS's /c/ or WSL's
 * /mnt/c/), then whatever path comes before those (the \\?\ prefix, an alias
 * such as /proc/self/root, folders it climbs from through ..). The path
 * stops at the start of the text, a delimiter (a space, a tab, a line break,
 * a quote or backquote, <, >, =, :, a comma, ; or |), an opening bracket it
 * does not close, or an option glued before it as a compiler prints one (-
 * or -- and a letter with up to 15 more letters, digits, _ or -, or / and up
 * to 15 letters before a drive, after anything but a path's own characters).
 * It goes on across the checkout's own drive letter when no form spelled it,
 * a character an escape spelled, a bracket pair or a closing bracket alone,
 * an apostrophe within a name, and a space when what follows it is a name and
 * some word before it, within four spaces, starts like a path (a folder with
 * spaces in its name), taking the words between; a / option before such a
 * path reads as its first folder, since nothing tells the two apart. A file
 * URL's scheme before a delimited path is part of the match. The match,
 * mapped back to the text as printed, becomes <checkout>, or
 * file:///<checkout> for a file URL. Case is ignored on Windows and macOS
 * only. A path is taken back at most 2,048 characters and never into an
 * earlier match, so the work is linear in the text.
 */
export function checkoutPathPatterns(checkout, { platform = process.platform, resolve = (target) => realpathSync.native(target) } = {}) {
  if (typeof checkout !== 'string') return [];
  const segments = checkout.replace(/[\\/]+$/, '').split(/[\\/]+/);
  const folder = segments.length >= 2 ? segments[segments.length - 2] : '';
  if (segments[segments.length - 1] !== 'checkout' || !/^rove-review-[A-Za-z0-9]{6}$/.test(folder)) return [];
  const forms = new Set([checkout]);
  try { forms.add(resolve(checkout)); } catch {}
  // Windows and macOS ignore case in file names by default.
  const ignoreCase = platform === 'win32' || platform === 'darwin';
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const run = '[\\\\/]{1,16}';
  const joint = `${run}(?:\\.${run}){0,4}`;
  // On Windows the folder may also be printed by its 8.3 short name: ROVE-R~1
  // to ~4, then a hashed one such as RO27DF~1, taken only before checkout.
  const windows = platform === 'win32';
  const shortName = '(?:rove-r~\\d{1,6}|ro[0-9a-f]{4}~\\d{1,6}(?=[\\\\/]{1,16}checkout))';
  const folderName = windows ? `(?:${escape(folder)}|${shortName})` : escape(folder);
  // The folder after a separator or opening a word, then up to sixteen
  // segments (., .., a folder, without spaces or delimiters; each read one
  // way only, so a text without checkout costs a bounded scan) before
  // checkout; or the folder alone (its owner record), named <checkout>/.. .
  const anchor = new RegExp(
    `(?:${joint}|(?<![^\\s"'\`(<\\[{=:,;|]))${folderName}(?:(?:${run}[^\\\\/\\s"'\`<>=:,;|]{1,255}?){0,16}?${run}checkout|(?![\\w\\u0080-\\uFFFF]))`,
    ignoreCase ? 'gi' : 'g',
  );
  const hashedShortName = /ro[0-9a-f]{4}~\d/i;
  const drives = new Set();
  const prefixes = [];
  for (const form of forms) {
    const [first, ...rest] = form.replace(/[\\/]+$/, '').split(/[\\/]+/).slice(0, -2);
    if (first === undefined || (first === '' && !rest.length)) continue;
    const drive = /^([A-Za-z]):$/.exec(first);
    let root = first === '' ? run : escape(first);
    if (drive) {
      drives.add(drive[1].toLowerCase());
      const letter = `[${drive[1].toUpperCase()}${drive[1].toLowerCase()}]`;
      root = `(?:${letter}:|${run}(?:mnt${run})?${letter}(?=[\\\\/]))`;
    }
    const body = rest.map(escape).join(joint);
    const source = first === '' ? `${root}${body}` : `${root}${rest.length ? `${joint}${body}` : ''}`;
    prefixes.push(new RegExp(`${source}$`, ignoreCase ? 'i' : ''));
  }
  const needle = ignoreCase ? folder.slice(-6).toLowerCase() : folder.slice(-6);
  const holds = (text) => {
    const read = ignoreCase ? text.toLowerCase() : text;
    return read.includes(needle) || (windows && (read.includes('rove-r~') || hashedShortName.test(read)));
  };
  const stops = ' \t\r\n"\'`<>=:,;|';
  const closers = { ')': '(', ']': '[', '}': '{' };
  const ownCharacter = /[\w.~%/\\-]/;
  // An option glued to the path that starts at i.
  const optionEndsAt = (view, i, bound) => {
    let k = i;
    while (k > bound && i - k < 17 && /[\w-]/.test(view[k - 1])) k -= 1;
    if (/^--?[A-Za-z][\w-]*$/.test(view.slice(k, i)) && (k === 0 || !ownCharacter.test(view[k - 1]))) return true;
    if (!/[A-Za-z]/.test(view[i] ?? '') || view[i + 1] !== ':') return false;
    let m = i;
    while (m > bound && i - m < 15 && /[A-Za-z]/.test(view[m - 1])) m -= 1;
    return m < i && view[m - 1] === '/' && (m - 1 === 0 || !ownCharacter.test(view[m - 2]));
  };
  // The checkout's own drive letter before the path that starts at i.
  const driveBefore = (view, i, bound) => view[i - 1] === ':' && /[\\/]/.test(view[i] ?? '') && i - 2 >= bound
    && drives.has((view[i - 2] ?? '').toLowerCase())
    && (i - 2 === 0 || !/[\w.~%-]/.test(view[i - 3]) || optionEndsAt(view, i - 2, bound));
  // Brackets paired within a match's reach, a line at most, %XX-spelled or
  // not, in one pass: an opening bracket closed there and a closing one
  // opened there belong to the path; a closing one opened nowhere is one of
  // a name's characters; an opening one closed nowhere ends the path.
  const pairsIn = (view, bound, end, encoded) => {
    const openerOf = new Map();
    const closed = new Set();
    let open = { '(': [], '[': [], '{': [] };
    for (let j = bound; j < end; j += 1) {
      const c = view[j];
      if ((c === '\n' || c === '\r') && !encoded(j)) open = { '(': [], '[': [], '{': [] };
      else if (open[c]) open[c].push(j);
      else if (closers[c] && open[closers[c]].length) {
        const opener = open[closers[c]].pop();
        openerOf.set(j, opener);
        closed.add(opener);
      }
    }
    return { openerOf, closed };
  };
  // A character a %XX escape spelled is part of a URL's path, never a
  // delimiter or a bracket of the text around it; so is an apostrophe within
  // a name (O'Brien).
  const nameCharacter = /[\w\u0080-￿]/;
  const inName = (view, j, encoded) => encoded(j)
    || (view[j] === "'" && nameCharacter.test(view[j - 1] ?? '') && nameCharacter.test(view[j + 1] ?? '')
      && !(/[A-Za-z]/.test(view[j + 1]) && view[j + 2] === ':'));
  // A path that starts with a name, after a space: its folder's name holds the
  // space. A root, a drive, ~/, ./ or ../ starts a path of its own.
  const namedStart = (view, i) => !/[\\/]/.test(view[i]) && !(/[A-Za-z]/.test(view[i]) && view[i + 1] === ':')
    && !/^(?:~|\.{1,2})(?:[\\/]|$)/.test(view.slice(i, i + 3));
  // Within the spaces left, a word before this space starts like a path, the
  // words between it and the space all of one name.
  const pathBefore = (view, space, bound, budget, encoded, pairs) => {
    let end = space;
    for (let n = 0; n < budget; n += 1) {
      while (end > bound && view[end - 1] === ' ') end -= 1;
      let t = end;
      while (t > bound) {
        const c = view[t - 1];
        if (inName(view, t - 1, encoded)) t -= 1;
        else if (closers[c]) t = pairs.openerOf.get(t - 1) ?? t - 1;
        else if ('([{'.includes(c) ? !pairs.closed.has(t - 1) : stops.includes(c)) break;
        else t -= 1;
      }
      if (t === end) return false;
      if (/^(?:--?[A-Za-z][\w-]{0,15})?(?:[\\/]|[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/])/.test(view.slice(t, end))) return true;
      if (t <= bound || view[t - 1] !== ' ') return false;
      end = t - 1;
    }
    return false;
  };
  const walkBack = (view, start, bound, rooted, encoded, pairs) => {
    let i = start;
    let spaces = 0;
    while (i > bound) {
      if (optionEndsAt(view, i, bound)) break;
      const c = view[i - 1];
      if (c === ':' && !rooted && driveBefore(view, i, bound)) {
        i -= 2;
        rooted = true;
        continue;
      }
      if (inName(view, i - 1, encoded)) {
        i -= 1;
        continue;
      }
      if (c === ':') break;
      if (closers[c]) {
        i = pairs.openerOf.get(i - 1) ?? i - 1;
        continue;
      }
      if ('([{'.includes(c)) {
        if (!pairs.closed.has(i - 1)) break;
        i -= 1;
        continue;
      }
      if (c === ' ' && spaces < 4 && namedStart(view, i) && pathBefore(view, i - 1, bound, 4 - spaces, encoded, pairs)) {
        spaces += 1;
        i -= 1;
        continue;
      }
      if (stops.includes(c)) break;
      i -= 1;
    }
    return i;
  };
  const schemeBefore = (view, s, floor) => s - 5 >= floor && view.slice(s - 5, s).toLowerCase() === 'file:'
    && (s - 5 === 0 || /[\s"'`()<>[\]{}=:,;|]/.test(view[s - 6]));
  const clean = (text) => {
    if (!text.includes('%') && !holds(text)) return text;
    const { view, from, to } = decodedView(text);
    if (!holds(view)) return text;
    const encoded = from ? (j) => to[j] - from[j] > 1 : () => false;
    const pieces = [];
    let last = 0;
    let floor = 0;
    for (const match of view.matchAll(anchor)) {
      const a = match.index;
      const b = a + match[0].length;
      if (a < floor) continue;
      let s = a;
      let scheme = false;
      // A folder opening a word has no folders before it in the text.
      if (/^[\\/]/.test(match[0])) {
        const bound = Math.max(floor, a - 2048);
        const window = view.slice(Math.max(bound, a - 1024), a);
        let length = 0;
        for (const prefix of prefixes) {
          const found = prefix.exec(window);
          if (found && found[0].length > length) length = found[0].length;
        }
        const pairs = pairsIn(view, bound, b, encoded);
        s = walkBack(view, a - length, bound, length > 0 || !prefixes.length, encoded, pairs);
        scheme = schemeBefore(view, s, floor);
        if (scheme) s -= 5;
      }
      const token = scheme ? 'file:///<checkout>' : '<checkout>';
      pieces.push(text.slice(last, from ? from[s] : s), /checkout$/i.test(match[0]) ? token : `${token}/..`);
      last = to ? to[b - 1] : b;
      floor = b;
    }
    if (!pieces.length) return text;
    pieces.push(text.slice(last));
    return pieces.join('');
  };
  return [{ needle, ignoreCase, clean }];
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
export function withCheckoutPaths(result, matchers) {
  if (!result || !Array.isArray(result.findings) || !matchers.length) return result;
  const clean = (value) => (typeof value === 'string' ? matchers.reduce((text, matcher) => matcher.clean(text), value) : value);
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
