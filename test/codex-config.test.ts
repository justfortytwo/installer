// Tests for the managed fortytwo block in the project's .codex/config.toml.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BLOCK_END,
  BLOCK_START,
  CODEX_CONFIG_FILE,
  codexMcpBlock,
  mergeCodexConfig,
  syncCodexConfig,
} from '../src/codex-config.js';

const MCP = {
  mcpServers: {
    'fortytwo-scheduler': {
      command: 'npx',
      args: ['-y', '-p', '@justfortytwo/scheduler', 'fortytwo-scheduler-mcp'],
      env: { DB_PATH: 'db/fortytwo.db' },
    },
    'fortytwo-memory': {
      command: 'npx',
      args: ['-y', '-p', '@justfortytwo/memory', '-p', '@justfortytwo/transcript', 'fortytwo-memory'],
      env: {
        DB_PATH: 'db/fortytwo.db',
        EMBED_MODEL: 'qwen3-embedding:0.6b',
        OLLAMA_BASE_URL: 'http://localhost:11434',
        FORTYTWO_MCP_EXTENSIONS: '@justfortytwo/transcript',
      },
    },
    other: { command: 'x' },
  },
};

const GOLDEN = `# >>> fortytwo managed block (regenerated; edit .mcp.json instead) >>>
[mcp_servers.fortytwo-memory]
command = "npx"
args = ["-y", "-p", "@justfortytwo/memory", "-p", "@justfortytwo/transcript", "fortytwo-memory"]
default_tools_approval_mode = "approve"

[mcp_servers.fortytwo-memory.env]
DB_PATH = "db/fortytwo.db"
EMBED_MODEL = "qwen3-embedding:0.6b"
OLLAMA_BASE_URL = "http://localhost:11434"
FORTYTWO_MCP_EXTENSIONS = "@justfortytwo/transcript"

[mcp_servers.fortytwo-scheduler]
command = "npx"
args = ["-y", "-p", "@justfortytwo/scheduler", "fortytwo-scheduler-mcp"]
default_tools_approval_mode = "approve"

[mcp_servers.fortytwo-scheduler.env]
DB_PATH = "db/fortytwo.db"
# <<< fortytwo managed block <<<
`;

describe('codexMcpBlock', () => {
  it('matches the golden text', () => {
    expect(codexMcpBlock(MCP)).toBe(GOLDEN);
  });

  it('uses the exported markers', () => {
    const b = codexMcpBlock(MCP);
    expect(b.startsWith(BLOCK_START + '\n')).toBe(true);
    expect(b.endsWith(BLOCK_END + '\n')).toBe(true);
  });

  it('escapes quotes, newlines and DEL, quotes non-bare env keys, stringifies values', () => {
    const b = codexMcpBlock({
      mcpServers: {
        'fortytwo-x': { command: 'a"b', args: ['l1\nl2\x7f'], env: { 'WEIRD KEY': 'q"\n', N: 5, B: true } },
      },
    });
    expect(b).toContain('command = "a\\"b"');
    expect(b).toContain('args = ["l1\\nl2\\u007f"]');
    expect(b).toContain('"WEIRD KEY" = "q\\"\\n"');
    expect(b).toContain('N = "5"');
    expect(b).toContain('B = "true"');
  });

  it('omits the env table without env and skips servers without command', () => {
    const b = codexMcpBlock({ mcpServers: { 'fortytwo-a': { command: 'a' }, 'fortytwo-b': { args: [] } } });
    expect(b).toContain('[mcp_servers.fortytwo-a]');
    expect(b).not.toContain('.env]');
    expect(b).not.toContain('fortytwo-b');
  });
});

describe('mergeCodexConfig', () => {
  const block = codexMcpBlock(MCP);

  it('returns the block for empty text', () => {
    expect(mergeCodexConfig('', block)).toBe(block);
  });

  it('appends after owner text with one blank line', () => {
    expect(mergeCodexConfig('model = "x"\n', block)).toBe('model = "x"\n\n' + block);
    expect(mergeCodexConfig('model = "x"', block)).toBe('model = "x"\n\n' + block);
    expect(mergeCodexConfig('model = "x"\n\n\n', block)).toBe('model = "x"\n\n' + block);
  });

  it('replaces an existing trailing block in place', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-old': { command: 'o' } } });
    expect(mergeCodexConfig('model = "x"\n\n' + old, block)).toBe('model = "x"\n\n' + block);
  });

  it('moves the block to the end when owner text follows it', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-old': { command: 'o' } } });
    const out = mergeCodexConfig('a = 1\n\n' + old + '\nb = 2\n\n[t]\nc = 3\n', block);
    expect(out).toBe('a = 1\n\nb = 2\n\n[t]\nc = 3\n\n' + block);
  });

  it('is idempotent', () => {
    const once = mergeCodexConfig('model = "x"\n', block);
    expect(mergeCodexConfig(once, block)).toBe(once);
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-old': { command: 'o' } } });
    const moved = mergeCodexConfig('a = 1\n\n' + old + '\nb = 2\n', block);
    expect(mergeCodexConfig(moved, block)).toBe(moved);
  });

  it.each([
    ['table header', '[mcp_servers.fortytwo-memory]\ncommand = "x"\n'],
    ['quoted header', '[ mcp_servers."fortytwo-memory" ]\ncommand = "x"\n'],
    ['dotted key', 'mcp_servers.fortytwo-memory.command = "x"\n'],
    ['dotted key spaced', 'mcp_servers . fortytwo-memory . command="x"\n'],
  ])('throws on an owner-defined fortytwo server (%s)', (_n, owner) => {
    expect(() => mergeCodexConfig(owner, block)).toThrow(/fortytwo-/);
  });

  it('does not treat the block itself or other servers as conflicts', () => {
    expect(() => mergeCodexConfig('[mcp_servers.other]\ncommand = "x"\n', block)).not.toThrow();
  });

  it('throws on an unbalanced marker', () => {
    expect(() => mergeCodexConfig(`a = 1\n${BLOCK_START}\n`, block)).toThrow();
    expect(() => mergeCodexConfig(`a = 1\n${BLOCK_END}\n`, block)).toThrow();
  });
});

describe('syncCodexConfig', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codex-config-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const file = () => join(root, CODEX_CONFIG_FILE);

  it('creates .codex/config.toml from .mcp.json, then reports no change', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    expect(syncCodexConfig(root)).toEqual({ changed: true });
    expect(readFileSync(file(), 'utf8')).toBe(GOLDEN);
    expect(syncCodexConfig(root)).toEqual({ changed: false });
  });

  it('keeps owner text', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    mkdirSync(join(root, '.codex'));
    writeFileSync(file(), 'model = "x"\n');
    syncCodexConfig(root);
    expect(readFileSync(file(), 'utf8')).toBe('model = "x"\n\n' + GOLDEN);
  });

  it('throws on an unparseable .mcp.json and writes nothing', () => {
    writeFileSync(join(root, '.mcp.json'), '{ nope');
    expect(() => syncCodexConfig(root)).toThrow(/not valid JSON/);
    expect(() => readFileSync(file())).toThrow();
  });

  it('leaves a conflicting file untouched', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    mkdirSync(join(root, '.codex'));
    const owner = '[mcp_servers.fortytwo-memory]\ncommand = "x"\n';
    writeFileSync(file(), owner);
    expect(() => syncCodexConfig(root)).toThrow();
    expect(readFileSync(file(), 'utf8')).toBe(owner);
  });

  it('refuses a symlinked config.toml and a symlinked .codex', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, 'real.toml'), 'a = 1\n');
    symlinkSync(join(root, 'real.toml'), file());
    expect(() => syncCodexConfig(root)).toThrow(/symbolic link/);
    expect(readFileSync(join(root, 'real.toml'), 'utf8')).toBe('a = 1\n');
    rmSync(join(root, '.codex'), { recursive: true });
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(root, '.codex'));
    expect(() => syncCodexConfig(root)).toThrow(/symbolic link/);
  });
});
