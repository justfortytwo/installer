// `fortytwo gate on|off`: the optional safety gate is a hook entry in the
// project's .claude/settings.json plus two owner-tunable policy files.
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALLOWLIST_FILE, CODEX_HOOKS_FILE, MANIFEST_FILE, MIN_CODEX_GATE, SETTINGS_FILE,
  codexHookCommand, disableGate, enableGate, expectedCodexGateHook, findGateHook, gateAssetsDir, gateOn, gateState, hookCommand,
  withGateHook, withoutGateHook,
} from '../src/gate.js';
import { performGate, type GateDeps } from '../src/commands/gate.js';
import { applyStartFlags, parseStartArgs } from '../src/commands/start.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A project with (or without) the gate package installed. */
function project(withGate = true, version = '0.1.2'): string {
  const root = mkdtempSync(join(tmpdir(), 'fortytwo-gate-'));
  dirs.push(root);
  if (withGate) {
    const pkg = join(root, 'node_modules', '@justfortytwo', 'gate');
    mkdirSync(join(pkg, 'dist'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), `{"name":"@justfortytwo/gate","version":"${version}"}`);
    writeFileSync(join(pkg, 'dist', 'gate-hook.js'), '');
  }
  return root;
}
const settings = (root: string) => JSON.parse(readFileSync(join(root, SETTINGS_FILE), 'utf8'));
const COMMAND = 'node "$CLAUDE_PROJECT_DIR/node_modules/@justfortytwo/gate/dist/gate-hook.js"';

describe('hook wiring (pure)', () => {
  it('addresses the hook through CLAUDE_PROJECT_DIR when the gate is inside the project', () => {
    expect(hookCommand('/p', '/p/node_modules/@justfortytwo/gate')).toBe(COMMAND);
  });

  it('uses an absolute path when the gate is installed above the project', () => {
    expect(hookCommand('/ws/p', '/ws/node_modules/@justfortytwo/gate'))
      .toBe('node "/ws/node_modules/@justfortytwo/gate/dist/gate-hook.js"');
  });

  it('adds the hook beside existing settings and hooks, once', () => {
    const before = {
      permissions: { allow: ['Read'] },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] }], Stop: [{ hooks: [] }] },
    };
    const after = withGateHook(before, COMMAND) as typeof before;
    expect(after.permissions).toEqual(before.permissions);
    expect(after.hooks.Stop).toEqual(before.hooks.Stop);
    expect(after.hooks.PreToolUse).toEqual([
      before.hooks.PreToolUse[0],
      { matcher: '*', hooks: [{ type: 'command', command: COMMAND }] },
    ]);
    expect(findGateHook(after)).toBe(COMMAND);
    expect(withGateHook(after, COMMAND)).toBe(after);
    expect(before.hooks.PreToolUse).toHaveLength(1); // input untouched
  });

  it('removes only the gate hook, and empty containers with it', () => {
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] };
    const on = withGateHook({ model: 'x', hooks: { PreToolUse: [mine] } }, COMMAND);
    expect(withoutGateHook(on)).toEqual({ model: 'x', hooks: { PreToolUse: [mine] } });
    expect(withoutGateHook(withGateHook({ model: 'x' }, COMMAND))).toEqual({ model: 'x' });
    // A gate handler sharing a group with another hook leaves the other one.
    const shared = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: COMMAND }, { type: 'command', command: 'mine.sh' }] }] } };
    expect(withoutGateHook(shared)).toEqual({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'mine.sh' }] }] } });
  });

  it('refuses settings whose hooks are not the expected shape', () => {
    expect(() => withGateHook({ hooks: [] }, COMMAND)).toThrow(/hooks/);
    expect(() => withGateHook({ hooks: { PreToolUse: {} } }, COMMAND)).toThrow(/PreToolUse/);
  });
});

describe('enableGate / disableGate', () => {
  it('is off on a fresh project', () => {
    const root = project();
    expect(gateOn(root)).toBe(false);
    expect(gateState(root)).toEqual({ hook: null, installed: true, manifest: false, allowlist: false });
  });

  it('on writes the policy files and the hook; off removes only the hook', () => {
    const root = project();
    expect(enableGate(root)).toEqual({ changed: true, created: [MANIFEST_FILE, ALLOWLIST_FILE] });
    expect(settings(root)).toEqual({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: COMMAND }] }] } });
    expect(readFileSync(join(root, MANIFEST_FILE), 'utf8')).toBe(readFileSync(join(gateAssetsDir(), 'capabilities.toml'), 'utf8'));
    expect(gateState(root)).toEqual({ hook: COMMAND, installed: true, manifest: true, allowlist: true });

    expect(enableGate(root)).toEqual({ changed: false, created: [] });
    expect(disableGate(root)).toEqual({ changed: true, created: [] });
    expect(settings(root)).toEqual({});
    expect(existsSync(join(root, MANIFEST_FILE))).toBe(true);
    expect(existsSync(join(root, ALLOWLIST_FILE))).toBe(true);
    expect(disableGate(root)).toEqual({ changed: false, created: [] });
  });

  it('never overwrites policy files the owner already has, and keeps other settings', () => {
    const root = project();
    mkdirSync(join(root, '.claude', 'policy'), { recursive: true });
    writeFileSync(join(root, MANIFEST_FILE), 'default_tier = "read"\n');
    writeFileSync(join(root, SETTINGS_FILE), '{"permissions":{"defaultMode":"acceptEdits"}}');
    expect(enableGate(root).created).toEqual([ALLOWLIST_FILE]);
    expect(readFileSync(join(root, MANIFEST_FILE), 'utf8')).toBe('default_tier = "read"\n');
    expect(settings(root).permissions).toEqual({ defaultMode: 'acceptEdits' });
  });

  it('repairs a missing manifest when the hook is already wired', () => {
    const root = project();
    enableGate(root);
    rmSync(join(root, MANIFEST_FILE));
    expect(enableGate(root)).toEqual({ changed: false, created: [MANIFEST_FILE] });
  });

  it('changes nothing when the gate package is missing or settings.json is broken', () => {
    const bare = project(false);
    expect(() => enableGate(bare)).toThrow(/not installed/);
    expect(existsSync(join(bare, '.claude'))).toBe(false);

    const root = project();
    mkdirSync(join(root, '.claude'));
    writeFileSync(join(root, SETTINGS_FILE), '{ not json');
    expect(() => enableGate(root)).toThrow(/not valid JSON/);
    expect(() => disableGate(root)).toThrow(/not valid JSON/);
    expect(readFileSync(join(root, SETTINGS_FILE), 'utf8')).toBe('{ not json');
    expect(existsSync(join(root, MANIFEST_FILE))).toBe(false);
    expect(gateOn(root)).toBe(false);
    expect(gateState(root).error).toMatch(/not valid JSON/);
  });
});

describe('shipped policy', () => {
  const manifest = readFileSync(join(gateAssetsDir(), 'capabilities.toml'), 'utf8');

  it('holds unknown tools, frees memory, scheduler job tools and skills, and guards the gate itself', () => {
    expect(manifest).toMatch(/^default_tier = "external"$/m);
    expect(manifest).toMatch(/^"Bash" = "external"$/m);
    expect(manifest).toMatch(/^"mcp__fortytwo-memory__\*" = "internal"$/m);
    expect(manifest).toMatch(/^"mcp__fortytwo-scheduler__list_jobs" = "internal"$/m);
    expect(manifest).toMatch(/^"mcp__fortytwo-scheduler__enqueue_job" = "internal"$/m);
    expect(manifest).toMatch(/^"mcp__fortytwo-scheduler__cancel_job" = "irreversible"$/m);
    expect(manifest).not.toMatch(/^"mcp__fortytwo-scheduler__\*"/m);
    expect(manifest).toMatch(/^"Skill" = "internal"$/m);
    expect(manifest).toMatch(/^"apply_patch" = "internal"$/m);
    for (const f of ['.codex/', SETTINGS_FILE, '.claude/policy/', ALLOWLIST_FILE, '.gate/', '.mcp.json', '.env', 'state/', 'node_modules/', '.git', '.git/']) {
      expect(manifest).toContain(`"${f}",`);
    }
    expect(manifest).toMatch(/^outside_project = true$/m);
  });

  it('allowlists only commands that cannot run another program', () => {
    const lines = readFileSync(join(gateAssetsDir(), 'bash-allowlist.jsonl'), 'utf8')
      .split('\n').filter((l) => l && !l.startsWith('#')).map((l) => JSON.parse(l).command_glob as string);
    expect(lines.length).toBeGreaterThan(0);
    for (const glob of lines) expect(glob).toMatch(/^(pwd|date|ls|cat|head|tail|wc|grep)( \*)?$/);
  });
});

describe('fortytwo gate (command)', () => {
  async function run(argv: string[], over: Partial<GateDeps> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const calls: string[] = [];
    const code = await performGate({
      state: () => ({ hook: null, installed: true, manifest: false, allowlist: false }),
      enable: () => { calls.push('on'); return { changed: true, created: [MANIFEST_FILE] }; },
      disable: () => { calls.push('off'); return { changed: true, created: [] }; },
      running: () => false,
      runtime: 'claude',
      trust: async () => { throw new Error('trust must not run on claude'); },
      out: (s) => out.push(s), err: (s) => err.push(s),
      ...over,
    }, argv);
    return { code, out: out.join(''), err: err.join(''), calls };
  }

  it('shows the state and changes nothing without an argument', async () => {
    const off = await run([]);
    expect(off).toMatchObject({ code: 0, calls: [] });
    expect(off.out).toMatch(/Safety gate: off/);
    const on = await run(['status'], { state: () => ({ hook: 'node x/gate-hook.js', installed: true, manifest: true, allowlist: true }) });
    expect(on.out).toMatch(/Safety gate: on/);
    expect(on.out).not.toMatch(/refused/);
  });

  it('says so when the gate is on but cannot work', async () => {
    const r = await run([], { state: () => ({ hook: 'node x/gate-hook.js', installed: true, manifest: false, allowlist: false }) });
    expect(r.out).toMatch(/Every tool call is being refused: .*capabilities\.toml is missing/);
  });

  it('turns it on and off, and asks for a restart when fortytwo is running', async () => {
    const on = await run(['on'], { running: () => true });
    expect(on).toMatchObject({ code: 0, calls: ['on'] });
    expect(on.out).toMatch(/safety gate on/);
    expect(on.out).toMatch(/restart it to apply/);
    const off = await run(['off']);
    expect(off).toMatchObject({ code: 0, calls: ['off'] });
    expect(off.out).toMatch(/safety gate off/);
    expect(off.out).toMatch(/Restart Fortytwo to apply/);
  });

  it('prints the Claude Code text unchanged', async () => {
    const r = await run(['on']);
    expect(r.out).toBe([
      `✓ wrote ${MANIFEST_FILE}`,
      `✓ safety gate on (hook added to ${SETTINGS_FILE})`,
      `Held: everything not listed as safe in ${MANIFEST_FILE}, and any Bash command not in ${ALLOWLIST_FILE}.`,
      'Approve or deny from Telegram (buttons on the held action), or with `npx fortytwo-gate list` and `npx fortytwo-gate approve <id>`.',
      'It applies to every Claude Code session in this folder, including ones you open by hand.',
      'Restart Fortytwo to apply (Claude Code reads hooks when a session starts).',
      '',
    ].join('\n'));
    expect((await run(['--help'])).out).toContain(`Adds the gate's hook to ${SETTINGS_FILE} and`);
  });

  it('reports an unchanged state without a restart note', async () => {
    const r = await run(['off'], { disable: () => ({ changed: false, created: [] }) });
    expect(r.out).toBe('Safety gate is already off.\n');
  });

  describe('off for both runtimes', () => {
    const OFF = `✓ safety gate off (hook removed from ${SETTINGS_FILE}; policy files kept)\n`;
    const RESTART = 'Restart Fortytwo to apply (Claude Code reads hooks when a session starts).\n';

    it('prints exactly what it did before when .codex/hooks.json has no gate hook', async () => {
      const r = await run(['off'], { disableOther: () => ({ changed: false, created: [] }) });
      expect(r).toMatchObject({ code: 0, err: '', out: OFF + RESTART });
      const already = await run(['off'], { disable: () => ({ changed: false, created: [] }), disableOther: () => ({ changed: false, created: [] }) });
      expect(already.out).toBe('Safety gate is already off.\n');
    });

    it('also removes the Codex hook and says so', async () => {
      const r = await run(['off'], { disableOther: () => ({ changed: true, created: [] }) });
      expect(r).toMatchObject({ code: 0, err: '', out: `${OFF}✓ also removed the gate hook for Codex\n${RESTART}` });
      const onlyOther = await run(['off'], { disable: () => ({ changed: false, created: [] }), disableOther: () => ({ changed: true, created: [] }) });
      expect(onlyOther).toMatchObject({ code: 0, out: `✓ also removed the gate hook for Codex\n${RESTART}` });
    });

    it('an unreadable file for the other runtime is a ! line and exit 1; this runtime\'s hook is still removed', async () => {
      const r = await run(['off'], { disableOther: () => { throw new Error('.codex/hooks.json is not valid JSON; fix it and run this again'); } });
      expect(r.code).toBe(1);
      expect(r.calls).toEqual(['off']);
      expect(r.out).toBe(OFF + RESTART);
      expect(r.err).toBe('! could not remove the gate hook for Codex: .codex/hooks.json is not valid JSON; fix it and run this again\n');
    });
  });

  it('reports a failure as "nothing was changed"', async () => {
    const r = await run(['on'], { enable: () => { throw new Error('boom'); } });
    expect(r.code).toBe(1);
    expect(r.err).toBe('gate: boom. Nothing was changed.\n');
  });

  it('rejects anything else', async () => {
    expect((await run(['enable'])).code).toBe(2);
    expect((await run(['on', 'now'])).code).toBe(2);
    expect(await run(['--help'])).toMatchObject({ code: 0, calls: [] });
  });
});

describe('fortytwo start with the gate on', () => {
  const none = parseStartArgs([]);
  it('turns Telegram approvals on by default', () => {
    expect(applyStartFlags({}, none, true)['TELEGRAM_APPROVALS']).toBe('1');
  });
  it('leaves an explicit choice alone', () => {
    expect(applyStartFlags({ TELEGRAM_APPROVALS: '0' }, none, true)['TELEGRAM_APPROVALS']).toBe('0');
  });
  it('does nothing with the gate off', () => {
    expect('TELEGRAM_APPROVALS' in applyStartFlags({}, none, false)).toBe(false);
    expect('TELEGRAM_APPROVALS' in applyStartFlags({}, none)).toBe(false);
  });
});

describe('the gate on Codex: hook command', () => {
  const GATE = '/g/node_modules/@justfortytwo/gate';
  const real = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'fortytwo-gate-'))); dirs.push(d); return d; };

  it('quotes a plain path, a space, a quote and a dollar', () => {
    const plain = real();
    expect(codexHookCommand(plain, GATE))
      .toBe(`CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='${plain}' node '${GATE}/dist/gate-hook.js' --runtime codex`);
    for (const name of ['my project', "it's", 'a$HOME']) {
      const root = join(real(), name);
      mkdirSync(root);
      const q = `'${root.replace(/'/g, `'\\''`)}'`;
      expect(codexHookCommand(root, GATE)).toBe(`CLAUDE_PROJECT_DIR= FORTYTWO_ROOT=${q} node '${GATE}/dist/gate-hook.js' --runtime codex`);
    }
    const odd = join(real(), "it's");
    mkdirSync(odd);
    expect(codexHookCommand(odd, GATE)).toContain(`/it'\\''s'`);
  });

  it('resolves a symlinked root to the real path', () => {
    const target = real();
    const link = join(real(), 'link');
    symlinkSync(target, link);
    expect(codexHookCommand(link, GATE)).toContain(`FORTYTWO_ROOT='${target}' `);
  });
});

describe('the gate on Codex: files', () => {
  const codex = () => {
    const root = realpathSync(project(true, MIN_CODEX_GATE));
    return { root, cmd: codexHookCommand(root, join(root, 'node_modules', '@justfortytwo', 'gate')) };
  };
  const hooks = (root: string) => JSON.parse(readFileSync(join(root, CODEX_HOOKS_FILE), 'utf8'));

  it('an unparseable .codex/hooks.json is reported without its content', () => {
    const { root } = codex();
    mkdirSync(join(root, '.codex'), { recursive: true });
    writeFileSync(join(root, CODEX_HOOKS_FILE), '{ "env": s3cret }');
    const error = gateState(root, 'codex').error;
    expect(error).toBe('.codex/hooks.json is not valid JSON; fix it and run this again');
    expect(() => enableGate(root, 'codex')).toThrow('.codex/hooks.json is not valid JSON; fix it and run this again');
  });

  it('gateState on Codex carries the installed gate version', () => {
    expect(gateState(project(true, '1.0.9'), 'codex').version).toBe('1.0.9');
    expect(gateState(project(true, '1.0.9')).version).toBeUndefined();
  });

  it('refuses a gate older than MIN_CODEX_GATE and writes nothing', () => {
    const root = project(true, '1.0.9');
    expect(() => enableGate(root, 'codex')).toThrow(/1\.0\.9.*1\.1\.0/);
    expect(existsSync(join(root, '.codex'))).toBe(false);
    expect(existsSync(join(root, MANIFEST_FILE))).toBe(false);
  });

  it('on writes .codex/hooks.json and the policy files; off removes only the hook', () => {
    const { root, cmd } = codex();
    expect(enableGate(root, 'codex')).toEqual({ changed: true, created: [MANIFEST_FILE, ALLOWLIST_FILE] });
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd }] }] } });
    expect(existsSync(join(root, SETTINGS_FILE))).toBe(false);
    expect(gateState(root, 'codex')).toEqual({ hook: cmd, installed: true, manifest: true, allowlist: true, stale: false, patchTier: true, version: MIN_CODEX_GATE });
    expect(enableGate(root, 'codex')).toEqual({ changed: false, created: [] });
    expect(disableGate(root, 'codex')).toEqual({ changed: true, created: [] });
    expect(hooks(root)).toEqual({});
    expect(existsSync(join(root, MANIFEST_FILE))).toBe(true);
    expect(gateState(root, 'codex')).toMatchObject({ hook: null, stale: false });
  });

  it('keeps other hooks and replaces a stale gate command in place', () => {
    const { root, cmd } = codex();
    mkdirSync(join(root, '.codex'));
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine.sh' }] };
    const old = `CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='/old' node '/old/dist/gate-hook.js' --runtime codex`;
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({
      other: 1,
      hooks: { PreToolUse: [mine, { matcher: '*', hooks: [{ type: 'command', command: old, timeout: 30 }] }], Stop: [{ hooks: [] }] },
    }));
    expect(gateState(root, 'codex')).toMatchObject({ hook: old, stale: true });
    expect(enableGate(root, 'codex').changed).toBe(true);
    expect(hooks(root)).toEqual({
      other: 1,
      hooks: { PreToolUse: [mine, { matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 30 }] }], Stop: [{ hooks: [] }] },
    });
    expect(gateState(root, 'codex').stale).toBe(false);
  });

  it('says when a stale hook was replaced', () => {
    const { root } = codex();
    mkdirSync(join(root, '.codex'));
    const old = `CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='/old' node '/old/dist/gate-hook.js' --runtime codex`;
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: old }] }] } }));
    expect(enableGate(root, 'codex')).toMatchObject({ changed: true, replaced: true });
  });

  it('moves a gate hook under another matcher into its own "*" group', () => {
    const { root, cmd } = codex();
    mkdirSync(join(root, '.codex'));
    const mine = { type: 'command', command: 'mine.sh' };
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [mine, { type: 'command', command: cmd }] }] },
    }));
    expect(gateState(root, 'codex')).toMatchObject({ hook: cmd, stale: true });
    expect(enableGate(root, 'codex').changed).toBe(true);
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [
      { matcher: 'Bash', hooks: [mine] },
      { matcher: '*', hooks: [{ type: 'command', command: cmd }] },
    ] } });
    expect(gateState(root, 'codex').stale).toBe(false);
  });

  it('leaves exactly one gate hook when there are several', () => {
    const { root, cmd } = codex();
    mkdirSync(join(root, '.codex'));
    const old = `CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='/old' node '/old/dist/gate-hook.js' --runtime codex`;
    const mine = { type: 'command', command: 'mine.sh' };
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({
      hooks: { PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: old }, mine] },
        { matcher: '*', hooks: [{ type: 'command', command: cmd }] },
      ] },
    }));
    expect(gateState(root, 'codex').stale).toBe(true);
    enableGate(root, 'codex');
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [
      { matcher: '*', hooks: [{ type: 'command', command: cmd }, mine] },
    ] } });
    expect(gateState(root, 'codex').stale).toBe(false);
    // Two copies of the expected command collapse to one as well.
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd }, { type: 'command', command: cmd }] }] },
    }));
    expect(gateState(root, 'codex').stale).toBe(true);
    enableGate(root, 'codex');
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: cmd }] }] } });
  });

  it("never rewrites or removes an owner's hook that only looks like the gate", () => {
    const { root, cmd } = codex();
    mkdirSync(join(root, '.codex'));
    const owner = { matcher: '*', hooks: [{ type: 'command', command: 'node mygate-hook.js --runtime codex' }] };
    writeFileSync(join(root, CODEX_HOOKS_FILE), JSON.stringify({ hooks: { PreToolUse: [owner] } }));
    expect(gateState(root, 'codex').hook).toBeNull();
    expect(expectedCodexGateHook(root)).toBeNull();
    enableGate(root, 'codex');
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [owner, { matcher: '*', hooks: [{ type: 'command', command: cmd }] }] } });
    expect(expectedCodexGateHook(root)).toEqual({ command: cmd });
    disableGate(root, 'codex');
    expect(hooks(root)).toEqual({ hooks: { PreToolUse: [owner] } });
    expect(disableGate(root, 'codex').changed).toBe(false);
  });

  it('realpaths the gate script', () => {
    const { root } = codex();
    const target = join(root, 'node_modules', '@justfortytwo', 'gate');
    const link = join(root, 'linked-gate');
    symlinkSync(target, link);
    expect(codexHookCommand(root, link)).toBe(codexHookCommand(root, target));
  });

  it('never overwrites an unparseable hooks.json, and refuses a symlinked one', () => {
    const { root } = codex();
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, CODEX_HOOKS_FILE), '{ not json');
    expect(() => enableGate(root, 'codex')).toThrow(/\.codex\/hooks\.json is not valid JSON/);
    expect(() => disableGate(root, 'codex')).toThrow(/\.codex\/hooks\.json/);
    expect(readFileSync(join(root, CODEX_HOOKS_FILE), 'utf8')).toBe('{ not json');
    expect(existsSync(join(root, MANIFEST_FILE))).toBe(false);

    const other = codex().root;
    const elsewhere = join(other, 'elsewhere.json');
    writeFileSync(elsewhere, '{}');
    mkdirSync(join(other, '.codex'));
    symlinkSync(elsewhere, join(other, CODEX_HOOKS_FILE));
    expect(() => enableGate(other, 'codex')).toThrow(/symbolic link/);
    expect(readFileSync(elsewhere, 'utf8')).toBe('{}');
    expect(existsSync(join(other, MANIFEST_FILE))).toBe(false);
  });

  it('reports patchTier from the manifest and leaves Claude settings alone', () => {
    const { root } = codex();
    mkdirSync(join(root, '.claude', 'policy'), { recursive: true });
    writeFileSync(join(root, MANIFEST_FILE), 'default_tier = "external"\n');
    enableGate(root, 'codex');
    expect(gateState(root, 'codex').patchTier).toBe(false);
    expect(gateState(root)).toEqual({ hook: null, installed: true, manifest: true, allowlist: true });
  });
});

describe('fortytwo gate (command) on Codex', () => {
  const CMD = "CLAUDE_PROJECT_DIR= FORTYTWO_ROOT='/p' node '/p/node_modules/@justfortytwo/gate/dist/gate-hook.js' --runtime codex";
  const onState = { hook: CMD, installed: true, manifest: true, allowlist: true, stale: false, patchTier: true };
  const okTrust = { projectTrusted: true, wroteProject: true, hooksTrusted: ['k'], hooksListed: ['k'], backup: '/h/config.toml.fortytwo-backup-1', userConfig: '/h/config.toml' };

  async function run(argv: string[], over: Partial<GateDeps> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const calls: string[] = [];
    const code = await performGate({
      state: () => onState,
      enable: () => { calls.push('on'); return { changed: true, created: [] }; },
      disable: () => { calls.push('off'); return { changed: true, created: [] }; },
      running: () => false,
      runtime: 'codex',
      trust: async () => { calls.push('trust'); return okTrust; },
      out: (s) => out.push(s), err: (s) => err.push(s),
      ...over,
    }, argv);
    return { code, out: out.join(''), err: err.join(''), calls };
  }

  it('on: writes the files, then has Codex trust the hook', async () => {
    const r = await run(['on']);
    expect(r).toMatchObject({ code: 0, calls: ['on', 'trust'], err: '' });
    expect(r.out).toContain('✓ safety gate on (hook added to .codex/hooks.json)\n');
    expect(r.out).toContain('✓ Codex trusts this project and the gate hook (/h/config.toml; backup: /h/config.toml.fortytwo-backup-1)\n');
    expect(r.out).not.toMatch(/apply_patch/);
    expect(r.out).toContain('every Codex session');
    expect(r.out).not.toMatch(/Claude Code/);
    expect(r.out.indexOf('safety gate on')).toBeLessThan(r.out.indexOf('Codex trusts'));
  });

  it('on: warns when the manifest has no apply_patch line', async () => {
    const r = await run(['on'], { state: () => ({ ...onState, patchTier: false }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`! ${MANIFEST_FILE} has no "apply_patch" line: every Codex file edit will wait for approval. Add \`"apply_patch" = "internal"\` next to Write/Edit to let workspace edits through.\n`);
  });

  it('on: says "hook updated" when a stale hook was replaced', async () => {
    const r = await run(['on'], { enable: () => ({ changed: true, created: [], replaced: true }) });
    expect(r.out).toContain('✓ safety gate on (hook updated in .codex/hooks.json)\n');
  });

  it('on: says the project is now trusted when trust fails after that write', async () => {
    const report = { ...okTrust, hooksTrusted: [], hooksListed: [], backup: null };
    const r = await run(['on'], { trust: async () => { throw Object.assign(new Error('boom'), { report }); } });
    expect(r.code).toBe(1);
    expect(r.err).toBe('Codex now trusts this project (/h/config.toml; backup: none needed)\n'
      + '! the hook is written but Codex does not trust it yet, so the gate is OFF: boom. Fix it and run `fortytwo gate on` again.\n');
  });

  it('on: says the gate is OFF and exits 1 when Codex does not trust the hook', async () => {
    const r = await run(['on'], { trust: async () => { throw new Error('codex app-server timed out after 15000 ms'); } });
    expect(r.code).toBe(1);
    expect(r.err).toBe('! the hook is written but Codex does not trust it yet, so the gate is OFF: codex app-server timed out after 15000 ms. Fix it and run `fortytwo gate on` again.\n');
  });

  it('on: says the gate is OFF when Codex does not list the gate hook', async () => {
    const r = await run(['on'], { trust: async () => ({ ...okTrust, hooksTrusted: [], hooksListed: [] }) });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/the gate is OFF: Codex does not list the gate hook/);
  });

  it('on: still checks trust when the hook was already in place', async () => {
    const r = await run(['on'], {
      enable: () => ({ changed: false, created: [] }),
      trust: async () => ({ ...okTrust, wroteProject: false, hooksTrusted: [], backup: null }),
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe('✓ Codex already trusts this project and the gate hook (/h/config.toml)\nSafety gate is already on.\n');
  });

  it('off: also removes the Claude Code hook and says so', async () => {
    const r = await run(['off'], { disableOther: () => ({ changed: true, created: [] }) });
    expect(r.code).toBe(0);
    expect(r.out).toContain('✓ safety gate off (hook removed from .codex/hooks.json; policy files kept)\n✓ also removed the gate hook for Claude Code\n');
  });

  it('off: removes the hook from .codex/hooks.json without touching trust', async () => {
    const r = await run(['off']);
    expect(r).toMatchObject({ code: 0, calls: ['off'] });
    expect(r.out).toContain('✓ safety gate off (hook removed from .codex/hooks.json; policy files kept)\n');
    expect(r.out).toContain('Codex reads hooks');
  });

  it('status is offline and points to doctor for trust', async () => {
    const r = await run([], { state: () => ({ ...onState, stale: true, patchTier: false }) });
    expect(r.calls).toEqual([]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(CMD);
    expect(r.out).toContain(CODEX_HOOKS_FILE);
    expect(r.out).toMatch(/out of date/);
    expect(r.out).toMatch(/"apply_patch"/);
    expect(r.out.endsWith('Whether Codex trusts the hook is checked by `fortytwo doctor`.\n')).toBe(true);
    const off = await run([], { state: () => ({ hook: null, installed: true, manifest: false, allowlist: false, stale: false, patchTier: false }) });
    expect(off.out).toMatch(/Safety gate: off\. Codex's own/);
  });
});
