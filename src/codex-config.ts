// The managed block of `[mcp_servers.*]` tables in the project's
// .codex/config.toml, derived from the fortytwo-* entries of .mcp.json.
// .mcp.json stays the source of truth; the block is regenerated, always last
// in the file (so owner top-level keys above it keep their meaning), and the
// owner's own text is never rewritten. No TOML library: the output is a small
// fixed subset (basic strings, string arrays, tables).
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readMcpJson } from './commands/init.js';

export const CODEX_CONFIG_FILE = '.codex/config.toml';
export const BLOCK_START = '# >>> fortytwo managed block (regenerated; edit .mcp.json instead) >>>';
export const BLOCK_END = '# <<< fortytwo managed block <<<';

const SERVER_PREFIX = 'fortytwo-';
/**
 * The only .mcp.json entries copied into the managed block: the ones the
 * installer itself writes. Copied entries get their tools pre-approved, so a
 * name pattern would be too wide. The owner-config conflict check stays on the
 * `fortytwo-` prefix.
 */
export const CODEX_MCP_SERVERS: readonly string[] = ['fortytwo-memory', 'fortytwo-scheduler'];
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** TOML basic string: JSON escaping, plus \u007f for DEL. */
function tomlString(s: string): string {
  // A lone surrogate has no TOML escape (\u takes scalar values only): U+FFFD instead.
  const wellFormed = s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
  return JSON.stringify(wellFormed).replace(/\x7f/g, '\\u007f');
}

function tomlKey(k: string): string {
  return BARE_KEY.test(k) ? k : tomlString(k);
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
}

/**
 * TOML for the CODEX_MCP_SERVERS entries of an .mcp.json-shaped config
 * (command, args, env table, default_tools_approval_mode = "approve"). Env keys
 * are written in object order, so integer-like keys (`0`, `1`) come first, as
 * JavaScript orders them. Real env var names are never integers.
 */
export function codexMcpBlock(mcp: { mcpServers: Record<string, unknown> }): string {
  const servers = mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {};
  const sections: string[] = [];
  for (const name of Object.keys(servers).filter((n) => CODEX_MCP_SERVERS.includes(n)).sort()) {
    const entry = servers[name];
    if (!entry || typeof entry !== 'object') continue;
    const { command, args, env } = entry as { command?: unknown; args?: unknown; env?: unknown };
    if (typeof command !== 'string' || command === '') continue;
    const table = `mcp_servers.${tomlKey(name)}`;
    const lines = [`[${table}]`, `command = ${tomlString(command)}`];
    if (Array.isArray(args)) lines.push(`args = [${args.map((a) => tomlString(asText(a))).join(', ')}]`);
    lines.push('default_tools_approval_mode = "approve"');
    const envLines =
      env && typeof env === 'object' && !Array.isArray(env)
        ? Object.entries(env as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => `${tomlKey(k)} = ${tomlString(asText(v))}`)
        : [];
    if (envLines.length > 0) lines.push('', `[${table}.env]`, ...envLines);
    sections.push(lines.join('\n'));
  }
  return [BLOCK_START, sections.join('\n\n'), BLOCK_END].filter((p) => p !== '').join('\n') + '\n';
}

/**
 * Parses a dotted key (bare, "basic" or 'literal' parts, any spacing) from the
 * start of `s`. Returns the parts and the index after the key, or null.
 */
function parseKeyPath(s: string, from: number): { parts: string[]; end: number } | null {
  const parts: string[] = [];
  let i = from;
  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++;
    const c = s[i];
    let part = '';
    if (c === '"' || c === "'") {
      i++;
      while (i < s.length && s[i] !== c) {
        if (c === '"' && s[i] === '\\' && i + 1 < s.length) i++;
        part += s[i];
        i++;
      }
      if (s[i] !== c) return null;
      i++;
    } else {
      const m = /^[A-Za-z0-9_-]+/.exec(s.slice(i));
      if (!m) return null;
      part = m[0];
      i += part.length;
    }
    parts.push(part);
    while (s[i] === ' ' || s[i] === '\t') i++;
    if (s[i] !== '.') return { parts, end: i };
    i++;
  }
}

/**
 * The key a TOML line defines (`a.b`, or `[a.b]` for a table header), never its
 * value: error messages name it instead of the line, since a value can be a secret.
 */
function lineKey(text: string): string {
  const t = text.trim();
  const header = /^\[\[?/.exec(t)?.[0] ?? '';
  const key = parseKeyPath(t, header.length);
  if (!key) return 'no readable key';
  const name = key.parts.join('.');
  return header === '' ? name : `${header}${name}${header === '[[' ? ']]' : ']'}`;
}

/**
 * The code part of a line: comments removed, and anything after the opening of
 * a multi-line string dropped. `open` carries the multi-line delimiter in
 * effect between lines.
 */
function codePart(line: string, open: { delim: string | null }): string {
  if (open.delim) {
    if (line.includes(open.delim)) open.delim = null;
    return '';
  }
  let out = '';
  let i = 0;
  while (i < line.length) {
    const c = line[i] as string;
    if (c === '#') break;
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (line.startsWith(triple, i)) {
        const close = line.indexOf(triple, i + 3);
        if (close < 0) {
          open.delim = triple;
          return out;
        }
        out += line.slice(i, close + 3);
        i = close + 3;
        continue;
      }
      let j = i + 1;
      while (j < line.length && line[j] !== c) {
        if (c === '"' && line[j] === '\\') j++;
        j++;
      }
      out += line.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * True when the line (under the table `table`) defines a fortytwo-* server in
 * `mcp_servers`, or assigns `mcp_servers` itself (an inline table cannot be
 * extended by our `[mcp_servers.*]` headers).
 */
function conflictsWithBlock(code: string, table: string[]): { conflict: boolean; table: string[] } {
  const t = code.trim();
  if (t === '') return { conflict: false, table };
  const clash = (path: string[]): boolean =>
    path[0] === 'mcp_servers' && (path.length === 1 || (path[1] ?? '').startsWith(SERVER_PREFIX));
  if (t.startsWith('[')) {
    const start = t.startsWith('[[') ? 2 : 1;
    const key = parseKeyPath(t, start);
    if (!key) return { conflict: false, table };
    return { conflict: clash(key.parts) && key.parts.length > 1, table: key.parts };
  }
  const key = parseKeyPath(t, 0);
  if (!key || t[key.end] !== '=') return { conflict: false, table };
  return { conflict: clash([...table, ...key.parts]), table };
}

/** Replaces the managed block, or appends it at the end. Throws when text OUTSIDE the block defines a fortytwo-* server. */
export function mergeCodexConfig(existing: string, block: string): string {
  const lines = existing.split('\n');
  const starts: number[] = [];
  const ends: number[] = [];
  lines.forEach((l, i) => {
    if (l.trim() === BLOCK_START) starts.push(i);
    if (l.trim() === BLOCK_END) ends.push(i);
  });
  const first = starts[0];
  const last = ends[0];
  if (starts.length > 1 || ends.length > 1 || starts.length !== ends.length || (first !== undefined && last !== undefined && last < first)) {
    throw new Error(`${CODEX_CONFIG_FILE} has an unbalanced fortytwo managed block (one start and one end marker expected); fix it by hand, it was left untouched.`);
  }
  const before = first === undefined ? lines : lines.slice(0, first);
  const after = last === undefined ? [] : lines.slice(last + 1);

  // Owner text only, in file order (the block's own lines are skipped).
  const owner: Array<{ text: string; no: number }> = [
    ...before.map((text, i) => ({ text, no: i + 1 })),
    ...after.map((text, i) => ({ text, no: (last ?? 0) + i + 2 })),
  ];
  const open: { delim: string | null } = { delim: null };
  let table: string[] = [];
  for (const { text, no } of owner) {
    const res = conflictsWithBlock(codePart(text, open), table);
    table = res.table;
    if (res.conflict) {
      throw new Error(
        `${CODEX_CONFIG_FILE} line ${no} (${lineKey(text)}) defines or replaces fortytwo-* MCP servers outside the managed block. Remove it (edit .mcp.json instead) and re-run; the file was left untouched.`,
      );
    }
  }

  // Keys without a table header after an old block belonged to the block's last
  // table; moving them above the block would change their meaning.
  for (let i = 0; i < after.length; i++) {
    const text = after[i] as string;
    if (text.trim() === '' || text.trim().startsWith('#')) continue;
    if (!text.trim().startsWith('[')) {
      throw new Error(
        `${CODEX_CONFIG_FILE} line ${(last ?? 0) + i + 2} (${lineKey(text)}) follows the managed block without a table header, so it cannot be moved safely. Move it above the block or under a [table] header and re-run; the file was left untouched.`,
      );
    }
    break;
  }

  const head = before.join('\n').trimEnd();
  const tail = after.join('\n').replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  const ownerText = [head, tail].filter((p) => p !== '').join('\n\n');
  const body = block.replace(/\s+$/, '') + '\n';
  const merged = ownerText === '' ? body : ownerText + '\n\n' + body;
  // An owner file that uses CRLF throughout keeps CRLF.
  const crlf = (existing.match(/\r\n/g) ?? []).length;
  return crlf > 0 && crlf === (existing.match(/\n/g) ?? []).length ? merged.replace(/\r?\n/g, '\r\n') : merged;
}

function refuseSymlink(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${path} is a symbolic link; refusing to write through it. Replace it with a real file or directory and re-run.`);
  }
}

/** Reads .mcp.json and writes the managed block into .codex/config.toml. */
export function syncCodexConfig(root: string): { changed: boolean } {
  const mcp = readMcpJson(root);
  const servers = mcp && mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {};
  const block = codexMcpBlock({ mcpServers: servers });

  const file = join(root, CODEX_CONFIG_FILE);
  const dir = dirname(file);
  refuseSymlink(dir);
  refuseSymlink(file);

  const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (current === null && !block.includes('[mcp_servers.')) return { changed: false };
  const next = mergeCodexConfig(current ?? '', block);
  if (next === current) return { changed: false };

  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  // Keep the owner's file mode; a new file is private (env values from .mcp.json land in it).
  const mode = current === null ? 0o600 : statSync(file).mode & 0o777;
  writeFileSync(tmp, next, { encoding: 'utf8', mode });
  try {
    // writeFileSync's mode is masked by the umask; set it exactly.
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { changed: true };
}
