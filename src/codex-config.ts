// The managed block of `[mcp_servers.*]` tables in the project's
// .codex/config.toml, derived from the fortytwo-* entries of .mcp.json.
// .mcp.json stays the source of truth; the block is regenerated, always last
// in the file (so owner top-level keys above it keep their meaning), and the
// owner's own text is never rewritten. No TOML library: the output is a small
// fixed subset (basic strings, string arrays, tables).
import { existsSync, lstatSync, mkdirSync, renameSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readMcpJson } from './commands/init.js';

export const CODEX_CONFIG_FILE = '.codex/config.toml';
export const BLOCK_START = '# >>> fortytwo managed block (regenerated; edit .mcp.json instead) >>>';
export const BLOCK_END = '# <<< fortytwo managed block <<<';

const SERVER_PREFIX = 'fortytwo-';
const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** TOML basic string: JSON escaping, plus \u007f for DEL. */
function tomlString(s: string): string {
  return JSON.stringify(s).replace(/\x7f/g, '\\u007f');
}

function tomlKey(k: string): string {
  return BARE_KEY.test(k) ? k : tomlString(k);
}

function asText(v: unknown): string {
  return typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
}

/** TOML for the fortytwo-* entries of an .mcp.json-shaped config (command, args, env table, default_tools_approval_mode = "approve"). */
export function codexMcpBlock(mcp: { mcpServers: Record<string, unknown> }): string {
  const servers = mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {};
  const sections: string[] = [];
  for (const name of Object.keys(servers).filter((n) => n.startsWith(SERVER_PREFIX)).sort()) {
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

/** A line that defines a fortytwo-* MCP server: its table header or a dotted key. */
const OWNER_CONFLICT = /^\s*\[{0,2}\s*mcp_servers\s*\.\s*["']?fortytwo-/;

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

  for (const line of [...before, ...after]) {
    if (OWNER_CONFLICT.test(line)) {
      throw new Error(
        `${CODEX_CONFIG_FILE} defines a fortytwo MCP server outside the managed block (${line.trim()}). Remove it, or edit .mcp.json instead; the file was left untouched.`,
      );
    }
  }

  const head = before.join('\n').trimEnd();
  const tail = after.join('\n').replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  const owner = [head, tail].filter((p) => p !== '').join('\n\n');
  const body = block.replace(/\s+$/, '') + '\n';
  return owner === '' ? body : owner + '\n\n' + body;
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
  writeFileSync(tmp, next, 'utf8');
  renameSync(tmp, file);
  return { changed: true };
}
