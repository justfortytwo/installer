// Tests for trustCodexProject against the fake codex in test/fixtures.
// Nothing here starts the real codex or touches the real ~/.codex.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexUnavailableError } from '../src/codex-app-server.js';
import { isGateHook, trustCodexProject, type TrustReport } from '../src/codex-trust.js';
import { CODEX_HOOKS_FILE, enableGate } from '../src/gate.js';
import { fakeCodexPids, makeFakeCodex } from './helpers/codex.js';

let dir: string;
let root: string;
let bin: string;
let state: string;
let home: string;

const GATE_CMD = (r: string) => `CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='${r}' node '${r}/node_modules/@justfortytwo/gate/dist/gate-hook.js' --runtime codex`;

function deps(extra: Record<string, string> = {}) {
  return { bin, env: { ...process.env, CODEX_HOME: home, FAKE_CODEX_STATE: state, ...extra } };
}

function hooksFile(commands: string[]): void {
  writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks: commands.map((command) => ({ type: 'command', command })) }] },
  }));
}

const keyOf = (i: number) => `${join(root, CODEX_HOOKS_FILE)}:pre_tool_use:0:${i}`;
const fakeState = () => JSON.parse(readFileSync(state, 'utf8')) as {
  projects?: Record<string, { trust_level?: string }>;
  hooks?: { state?: Record<string, { trusted_hash?: string }> };
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'codex-trust-')));
  root = join(dir, 'project');
  mkdirSync(join(root, '.codex'), { recursive: true });
  home = join(dir, 'codex-home');
  mkdirSync(home);
  state = join(dir, 'state.json');
  bin = makeFakeCodex(dir);
});

afterEach(async () => {
  const deadline = Date.now() + 3000;
  while (fakeCodexPids(dir).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  expect(fakeCodexPids(dir)).toEqual([]);
  rmSync(dir, { recursive: true, force: true });
});

describe('isGateHook', () => {
  it('needs the gate script and the codex flag', () => {
    expect(isGateHook({ command: GATE_CMD('/p') })).toBe(true);
    expect(isGateHook({ command: 'node "$CLAUDE_PROJECT_DIR/node_modules/@justfortytwo/gate/dist/gate-hook.js"' })).toBe(false);
    expect(isGateHook({ command: 'echo --runtime codex' })).toBe(false);
  });
});

describe('trustCodexProject', () => {
  it('trusts a fresh project and its gate hook, with no backup when there is no user config', async () => {
    hooksFile([GATE_CMD(root)]);
    const report = await trustCodexProject(root, deps());
    expect(report).toEqual<TrustReport>({
      projectTrusted: true,
      wroteProject: true,
      hooksTrusted: [keyOf(0)],
      hooksListed: [keyOf(0)],
      backup: null,
      userConfig: join(home, 'config.toml'),
    });
    const s = fakeState();
    expect(s.projects?.[root]?.trust_level).toBe('trusted');
    expect(s.hooks?.state?.[keyOf(0)]?.trusted_hash).toMatch(/^sha256:/);
  });

  it('writes nothing on a second call', async () => {
    hooksFile([GATE_CMD(root)]);
    await trustCodexProject(root, deps());
    const before = readFileSync(state, 'utf8');
    const report = await trustCodexProject(root, deps());
    expect(report).toMatchObject({ projectTrusted: true, wroteProject: false, hooksTrusted: [], hooksListed: [keyOf(0)], backup: null });
    expect(readFileSync(state, 'utf8')).toBe(before);
  });

  it('re-trusts a gate hook whose command changed', async () => {
    hooksFile([GATE_CMD(root)]);
    await trustCodexProject(root, deps());
    const oldHash = fakeState().hooks?.state?.[keyOf(0)]?.trusted_hash;
    hooksFile([GATE_CMD(join(root, 'moved'))]);
    const report = await trustCodexProject(root, deps());
    expect(report).toMatchObject({ wroteProject: false, hooksTrusted: [keyOf(0)] });
    expect(fakeState().hooks?.state?.[keyOf(0)]?.trusted_hash).not.toBe(oldHash);
  });

  it('leaves a hook that is not the gate untrusted', async () => {
    hooksFile(['echo hi', GATE_CMD(root)]);
    const report = await trustCodexProject(root, deps());
    expect(report.hooksTrusted).toEqual([keyOf(1)]);
    expect(fakeState().hooks?.state?.[keyOf(0)]).toBeUndefined();
  });

  it('returns normally when no gate hook is listed (the gate may be off)', async () => {
    hooksFile(['echo hi']);
    const report = await trustCodexProject(root, deps());
    expect(report).toMatchObject({ projectTrusted: true, wroteProject: true, hooksTrusted: [], hooksListed: [] });
  });

  it('backs up an existing user config once, right before the first write', async () => {
    writeFileSync(join(home, 'config.toml'), 'model = "x"\n');
    hooksFile([GATE_CMD(root)]);
    const first = await trustCodexProject(root, deps());
    expect(first.backup).not.toBeNull();
    expect(readFileSync(first.backup!, 'utf8')).toBe('model = "x"\n');
    const second = await trustCodexProject(root, deps());
    expect(second.backup).toBeNull();
    hooksFile([GATE_CMD(join(root, 'moved'))]);
    const third = await trustCodexProject(root, deps());
    expect(third.backup).toBe(first.backup);
    expect(readdirSync(home).filter((f) => f.includes('fortytwo-backup'))).toHaveLength(1);
  });

  it('throws after the project write when hooks.json has errors, with the report attached', async () => {
    writeFileSync(join(root, CODEX_HOOKS_FILE), '{ nope');
    const err = await trustCodexProject(root, deps()).then(() => null, (e: unknown) => e as Error & { report?: TrustReport });
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain('hooks.json');
    expect(err?.report).toMatchObject({ projectTrusted: true, wroteProject: true, hooksTrusted: [] });
    expect(fakeState().projects?.[root]?.trust_level).toBe('trusted');
  });

  it('throws naming the hook when the gate hook is disabled', async () => {
    hooksFile([GATE_CMD(root)]);
    const err = await trustCodexProject(root, deps({ FAKE_CODEX_HOOKS_DISABLED: '1' })).then(() => null, (e: unknown) => e as Error & { report?: TrustReport });
    expect(err?.message).toContain(keyOf(0));
    expect(err?.message).toMatch(/disabled/);
    expect(err?.report?.wroteProject).toBe(true);
    expect(fakeState().hooks?.state?.[keyOf(0)]).toBeUndefined();
  });

  it('fails with CodexUnavailableError when codex answers with errors', async () => {
    hooksFile([GATE_CMD(root)]);
    await expect(trustCodexProject(root, deps({ FAKE_CODEX_MODE: 'error' }))).rejects.toBeInstanceOf(CodexUnavailableError);
    expect(existsSync(state)).toBe(false);
  });

  it('trusts what enableGate wrote (end to end)', async () => {
    const pkg = join(root, 'node_modules', '@justfortytwo', 'gate');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"name":"@justfortytwo/gate","version":"1.1.0"}');
    writeFileSync(join(pkg, 'dist', 'gate-hook.js'), '');
    enableGate(root, 'codex');
    const report = await trustCodexProject(root, deps());
    expect(report.hooksTrusted).toEqual([keyOf(0)]);
    expect(report.hooksListed).toEqual([keyOf(0)]);
  });
});
