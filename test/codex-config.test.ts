// Tests for the managed fortytwo block in the project's .codex/config.toml.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BLOCK_END,
  BLOCK_START,
  CODEX_CONFIG_FILE,
  CODEX_MCP_SERVERS,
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
        'fortytwo-memory': { command: 'a"b', args: ['l1\nl2\x7f'], env: { 'WEIRD KEY': 'q"\n', N: 5, B: true } },
      },
    });
    expect(b).toContain('command = "a\\"b"');
    expect(b).toContain('args = ["l1\\nl2\\u007f"]');
    expect(b).toContain('"WEIRD KEY" = "q\\"\\n"');
    expect(b).toContain('N = "5"');
    expect(b).toContain('B = "true"');
  });

  it('replaces lone surrogates with U+FFFD instead of an invalid escape', () => {
    const b = codexMcpBlock({ mcpServers: { 'fortytwo-memory': { command: 'a\ud800b', args: ['\udc00', 'ok\u{1F600}'] } } });
    expect(b).toContain('command = "a�b"');
    expect(b).toContain('args = ["�", "ok\u{1F600}"]');
    expect(b).not.toMatch(/\\ud[89a-f]/i);
  });

  it('keeps env order, except that integer-like keys come first (JS object order)', () => {
    const b = codexMcpBlock({ mcpServers: { 'fortytwo-memory': { command: 'a', env: { Z: 'z', '1': 'one', A: 'a', '0': 'zero' } } } });
    expect(b).toContain('[mcp_servers.fortytwo-memory.env]\n0 = "zero"\n1 = "one"\nZ = "z"\nA = "a"');
  });

  it('omits the env table without env and skips servers without command', () => {
    const b = codexMcpBlock({ mcpServers: { 'fortytwo-memory': { command: 'a' }, 'fortytwo-scheduler': { args: [] } } });
    expect(b).toContain('[mcp_servers.fortytwo-memory]');
    expect(b).not.toContain('.env]');
    expect(b).not.toContain('fortytwo-scheduler');
  });
});

describe('codexMcpBlock: which entries are copied', () => {
  it('copies only the entries the installer writes, not every fortytwo-* name', () => {
    expect(CODEX_MCP_SERVERS).toEqual(['fortytwo-memory', 'fortytwo-scheduler']);
    const b = codexMcpBlock({ mcpServers: { 'fortytwo-memory': { command: 'm' }, 'fortytwo-extra': { command: 'x' }, 'fortytwo-': { command: 'y' } } });
    expect(b).toContain('[mcp_servers.fortytwo-memory]');
    expect(b).not.toContain('fortytwo-extra');
    expect(b).not.toContain('[mcp_servers.fortytwo-]');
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
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    expect(mergeCodexConfig('model = "x"\n\n' + old, block)).toBe('model = "x"\n\n' + block);
  });

  it('moves the block to the end when owner text follows it', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    const out = mergeCodexConfig('a = 1\n\n' + old + '\n[u]\nb = 2\n\n[t]\nc = 3\n', block);
    expect(out).toBe('a = 1\n\n[u]\nb = 2\n\n[t]\nc = 3\n\n' + block);
  });

  it('throws on headerless owner keys after an existing block, naming the line', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    const n = old.split('\n').length - 1;
    expect(() => mergeCodexConfig('a = 1\n\n' + old + '\n# note\n\nb = 2\n', block)).toThrow(
      new RegExp(`line ${n + 6} \\(b\\) follows`),
    );
  });

  it('names the line and the key in an error, never the value (it may be a secret)', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    const message = (owner: string): string => {
      try { mergeCodexConfig(owner, block); } catch (e) { return (e as Error).message; }
      throw new Error('expected a refusal');
    };
    const after = message(old + 'API_KEY = "s3cret"\n');
    expect(after).toContain('(API_KEY) follows the managed block');
    expect(after).not.toContain('s3cret');
    for (const [owner, key] of [
      ['mcp_servers.fortytwo-memory.command = "s3cret"\n', '(mcp_servers.fortytwo-memory.command)'],
      ['mcp_servers = { fortytwo-memory = { command = "s3cret" } }\n', '(mcp_servers)'],
      ['[mcp_servers]\n"fortytwo-memory" = { env = { KEY = "s3cret" } }\n', '(fortytwo-memory)'],
      ['[ mcp_servers."fortytwo-memory" ] # s3cret\ncommand = "x"\n', '([mcp_servers.fortytwo-memory])'],
    ] as const) {
      const m = message(owner);
      expect(m, owner).toContain(key);
      expect(m, owner).not.toContain('s3cret');
    }
  });

  it('still moves text after the block when it starts with a table header', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    expect(mergeCodexConfig('a = 1\n\n' + old + '\n# note\n[t]\nb = 2\n', block)).toBe(
      'a = 1\n\n# note\n[t]\nb = 2\n\n' + block,
    );
    expect(mergeCodexConfig(old + '\n\n# only a comment\n', block)).toBe('# only a comment\n\n' + block);
  });

  it('writes the block with CRLF when the owner text uses CRLF throughout', () => {
    const crlf = (t: string) => t.replace(/\n/g, '\r\n');
    const once = mergeCodexConfig('a = 1\r\nb = 2\r\n', block);
    expect(once).toBe(crlf('a = 1\nb = 2\n\n' + block));
    expect(mergeCodexConfig(once, block)).toBe(once);
    expect(mergeCodexConfig('a = 1\nb = 2\n', block)).not.toContain('\r');
  });

  it('is idempotent', () => {
    const once = mergeCodexConfig('model = "x"\n', block);
    expect(mergeCodexConfig(once, block)).toBe(once);
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    const moved = mergeCodexConfig('a = 1\n\n' + old + '\n[u]\nb = 2\n', block);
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

  it.each([
    ['key under [mcp_servers], inline table', '[mcp_servers]\nfortytwo-memory = { command = "x" }\n'],
    ['key under [mcp_servers], dotted', '[mcp_servers]\nfortytwo-memory.command = "x"\n'],
    ['key under [mcp_servers], basic-quoted', '[mcp_servers]\n"fortytwo-memory".command = "x"\n'],
    ['key under [mcp_servers], literal-quoted', "[mcp_servers]\n  'fortytwo-memory' = {}\n"],
    ['inline mcp_servers with a fortytwo server', 'mcp_servers = { fortytwo-memory = { command = "x" } }\n'],
    ['any inline mcp_servers', 'mcp_servers = { other = { command = "x" } }\n'],
    ['top-level dotted quoted key', 'mcp_servers."fortytwo-memory".command = "x"\n'],
    ['array-of-tables header', '[[mcp_servers.fortytwo-memory]]\n'],
    ['literal-quoted header', "[mcp_servers.'fortytwo-memory']\n"],
  ])('throws on owner config our block would break (%s)', (_n, owner) => {
    expect(() => mergeCodexConfig(owner, block)).toThrow(/fortytwo-/);
  });

  it('names the offending line and says what to do', () => {
    expect(() => mergeCodexConfig('a = 1\n\nmcp_servers = {}\n', block)).toThrow(/line 3.*[Rr]emove.*re-run/s);
  });

  it('reports the original line number for text after an existing block', () => {
    const old = codexMcpBlock({ mcpServers: { 'fortytwo-scheduler': { command: 'o' } } });
    const lines = old.split('\n').length - 1;
    expect(() => mergeCodexConfig(old + 'mcp_servers = {}\n', block)).toThrow(new RegExp(`line ${lines + 1}\\b`));
  });

  it.each([
    ['other server', '[mcp_servers.other]\ncommand = "x"\n'],
    ['other key under [mcp_servers]', '[mcp_servers]\nother = { command = "x" }\n'],
    ['name in a string value', 'note = "fortytwo-memory"\n'],
    ['name in a comment', '# [mcp_servers.fortytwo-memory]\nx = 1 # mcp_servers.fortytwo-memory.y = 1\n'],
    ['other.mcp_servers table', '[other.mcp_servers.fortytwo-memory]\nx = 1\n'],
    ['mcp_servers key in another table', '[other]\nmcp_servers = 1\n'],
    ['multi-line string content', 'x = TQ\n[mcp_servers.fortytwo-memory]\nmcp_servers = {}\nTQ\ny = 1\n'.replaceAll('TQ', '"' + '"' + '"')],
    ['multi-line literal string content', "x = '''\nmcp_servers = {}\n'''\n"],
  ])('does not throw on harmless owner text (%s)', (_n, owner) => {
    expect(() => mergeCodexConfig(owner, block)).not.toThrow();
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

  it.skipIf(process.platform === 'win32')('keeps the owner file mode, creates new files 0600, leaves no temp file', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    syncCodexConfig(root);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    chmodSync(file(), 0o640);
    writeFileSync(file(), 'model = "x"\n', { mode: 0o640 });
    chmodSync(file(), 0o640);
    syncCodexConfig(root);
    expect(statSync(file()).mode & 0o777).toBe(0o640);
    expect(readdirSync(join(root, '.codex'))).toEqual(['config.toml']);
  });

  it.skipIf(process.platform === 'win32')('keeps an existing file mode exactly, whatever the umask', () => {
    writeFileSync(join(root, '.mcp.json'), JSON.stringify(MCP));
    mkdirSync(join(root, '.codex'));
    writeFileSync(file(), 'model = "x"\n');
    chmodSync(file(), 0o664);
    syncCodexConfig(root);
    expect(statSync(file()).mode & 0o777).toBe(0o664);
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
