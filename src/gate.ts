// gate.ts — switch the optional safety gate on or off for a project.
//
// The gate (@justfortytwo/gate) is installed with every project but does nothing
// until Claude Code is told to run its PreToolUse hook. "On" means exactly that:
// a hook entry in the project's `.claude/settings.json`. That entry is the single
// switch; nothing else records the state. It is OFF unless the owner asks.
//
// Turning it on also puts a capability manifest and a Bash allowlist in place
// (assets/gate/), because without a manifest the hook fails closed and denies
// every tool call. Both files are the owner's to tune: an existing one is never
// overwritten, and turning the gate off leaves them where they are.
//
// On Codex (runtime 'codex') the same hook entry goes in the project's
// `.codex/hooks.json` instead, with a command that names the project by its
// real path (Codex sets no project variable for hooks). This module only writes
// the files; Codex must also trust the project and the hook, or it skips the
// hook silently: that is codex-trust.ts, called by `fortytwo gate on`.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRuntime } from './agent.js';
import { compareSemver, findSiblingDir, readInstalledVersion } from './engine.js';

export const GATE_PKG = '@justfortytwo/gate';
export const SETTINGS_FILE = join('.claude', 'settings.json');
export const MANIFEST_FILE = join('.claude', 'policy', 'capabilities.toml');
export const ALLOWLIST_FILE = join('rules', 'bash-allowlist.jsonl');
/** Where Codex reads a project's hooks. */
export const CODEX_HOOKS_FILE = '.codex/hooks.json';
/** The first gate release whose hook understands `--runtime codex`. */
export const MIN_CODEX_GATE = '1.1.0';

/** The gate's hook script inside its package; also how its hook entry is recognised. */
const HOOK_SCRIPT = 'gate-hook.js';

interface HookHandler { type?: unknown; command?: unknown; [k: string]: unknown }
interface HookGroup { matcher?: unknown; hooks?: unknown; [k: string]: unknown }
type Settings = Record<string, unknown>;

/** The policy files shipped with this CLI (`<package>/assets/gate`). */
export function gateAssetsDir(): string {
  // src/gate.ts and dist/gate.js both sit one level below the package root.
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'gate');
}

/**
 * The hook command for this project. It goes through `$CLAUDE_PROJECT_DIR` (set
 * by Claude Code for every hook) so it keeps working after the session changes
 * directory and when the project folder is moved or mounted elsewhere. A gate
 * installed above the project (a workspace root) is addressed by absolute path.
 */
export function hookCommand(root: string, gateDir: string): string {
  const script = join(gateDir, 'dist', HOOK_SCRIPT);
  const rel = relative(resolve(root), script);
  if (rel.startsWith('..') || isAbsolute(rel)) return `node "${script}"`;
  return `node "$CLAUDE_PROJECT_DIR/${rel.split(sep).join('/')}"`;
}

/** POSIX single-quote quoting for a shell word. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The Codex hook command for this project. The gate finds the project through
 * FORTYTWO_ROOT (the real path, the key Codex uses too); the blank
 * CLAUDE_PROJECT_DIR stops an inherited value from pointing the gate at
 * another project, since the gate prefers it when set.
 */
export function codexHookCommand(root: string, gateDir: string): string {
  const resolved = join(resolve(gateDir), 'dist', HOOK_SCRIPT);
  const script = existsSync(resolved) ? realpathSync(resolved) : resolved;
  return `CLAUDE_PROJECT_DIR= FORTYTWO_ROOT=${shellQuote(realpathSync(root))} node ${shellQuote(script)} --runtime codex`;
}

type HandlerTest = (h: unknown) => boolean;

function isGateHandler(h: unknown): boolean {
  const command = (h as HookHandler | null)?.command;
  return typeof command === 'string' && command.includes(HOOK_SCRIPT) && command.includes('gate');
}

/**
 * The gate handler fortytwo writes in .codex/hooks.json: the package's
 * `/dist/gate-hook.js` and a trailing `--runtime codex`. Stricter than the
 * Claude test because on Codex a match is rewritten, so an owner's own
 * `mygate-hook.js` must never match.
 */
function isCodexGateHandler(h: unknown): boolean {
  const command = (h as HookHandler | null)?.command;
  return typeof command === 'string' && command.endsWith(' --runtime codex') && command.includes(`/dist/${HOOK_SCRIPT}`);
}

function preToolUseGroups(settings: Settings): HookGroup[] {
  const hooks = settings['hooks'];
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
  const groups = (hooks as Record<string, unknown>)['PreToolUse'];
  return Array.isArray(groups) ? (groups as HookGroup[]) : [];
}

/** The gate hook command wired in these settings, or null when there is none. */
export function findGateHook(settings: Settings, isOurs: HandlerTest = isGateHandler): string | null {
  for (const group of preToolUseGroups(settings)) {
    const handlers = Array.isArray(group?.hooks) ? (group.hooks as unknown[]) : [];
    const hit = handlers.find(isOurs) as HookHandler | undefined;
    if (hit) return hit.command as string;
  }
  return null;
}

/** Settings with the gate hook added (unchanged when one is already there). Input untouched. */
export function withGateHook(settings: Settings, command: string, isOurs: HandlerTest = isGateHandler): Settings {
  if (findGateHook(settings, isOurs) !== null) return settings;
  const hooks = settings['hooks'];
  if (hooks !== undefined && (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks))) {
    throw new Error('"hooks" is not an object');
  }
  const prior = (hooks as Record<string, unknown> | undefined)?.['PreToolUse'];
  if (prior !== undefined && !Array.isArray(prior)) throw new Error('"hooks.PreToolUse" is not an array');
  const group = { matcher: '*', hooks: [{ type: 'command', command }] };
  return { ...settings, hooks: { ...(hooks as object | undefined), PreToolUse: [...((prior as unknown[]) ?? []), group] } };
}

/** Every Codex gate handler in PreToolUse, with its group's matcher. */
function codexGateHandlers(hooks: Settings): { matcher: unknown; command: unknown }[] {
  const found: { matcher: unknown; command: unknown }[] = [];
  for (const group of preToolUseGroups(hooks)) {
    const handlers = Array.isArray(group?.hooks) ? (group.hooks as unknown[]) : [];
    for (const h of handlers) if (isCodexGateHandler(h)) found.push({ matcher: group.matcher, command: (h as HookHandler).command });
  }
  return found;
}

/** True when hooks.json holds exactly one gate handler, with `command`, in a `"*"` group. */
function codexGateIsCanonical(hooks: Settings, command: string): boolean {
  const found = codexGateHandlers(hooks);
  return found.length === 1 && found[0]?.command === command && found[0]?.matcher === '*';
}

/**
 * hooks.json with exactly one gate handler: `command`, in a group whose matcher
 * is `"*"` (so every tool is gated). The first gate handler already in a `"*"`
 * group is kept in place with the new command (its other fields kept); every
 * other gate handler is removed, and a group left empty by that goes with it.
 * Without a `"*"` gate handler a new `"*"` group is appended. Other hooks and
 * groups stay as they are. Unchanged input is returned as is; input untouched.
 */
export function withCodexGateHook(hooks: Settings, command: string): Settings {
  if (codexGateIsCanonical(hooks, command)) return hooks;
  if (codexGateHandlers(hooks).length === 0) return withGateHook(hooks, command, isCodexGateHandler);
  let kept = false;
  const groups = preToolUseGroups(hooks)
    .map((group) => {
      if (!Array.isArray(group?.hooks)) return group;
      const handlers: unknown[] = [];
      for (const h of group.hooks as unknown[]) {
        if (!isCodexGateHandler(h)) { handlers.push(h); continue; }
        if (!kept && group.matcher === '*') {
          kept = true;
          handlers.push({ ...(h as HookHandler), command });
        }
      }
      return { ...group, hooks: handlers };
    })
    .filter((group) => !Array.isArray(group?.hooks) || (group.hooks as unknown[]).length > 0);
  if (!kept) groups.push({ matcher: '*', hooks: [{ type: 'command', command }] });
  return { ...hooks, hooks: { ...(hooks['hooks'] as Record<string, unknown>), PreToolUse: groups } };
}

/** Settings with every gate hook removed; other hooks and settings are kept. Input untouched. */
export function withoutGateHook(settings: Settings, isOurs: HandlerTest = isGateHandler): Settings {
  if (findGateHook(settings, isOurs) === null) return settings;
  const groups = preToolUseGroups(settings)
    .map((group) => (Array.isArray(group?.hooks)
      ? { ...group, hooks: (group.hooks as unknown[]).filter((h) => !isOurs(h)) }
      : group))
    .filter((group) => !Array.isArray(group?.hooks) || (group.hooks as unknown[]).length > 0);
  const hooks = { ...(settings['hooks'] as Record<string, unknown>) };
  if (groups.length > 0) hooks['PreToolUse'] = groups;
  else delete hooks['PreToolUse'];
  const out = { ...settings };
  if (Object.keys(hooks).length > 0) out['hooks'] = hooks;
  else delete out['hooks'];
  return out;
}

/**
 * The project's `.claude/settings.json` ({} when absent). Throws when the file
 * is not a JSON object: it is the owner's file, so it is never replaced blind.
 */
export function readSettings(root: string): Settings {
  return readJsonObject(root, SETTINGS_FILE);
}

/** `parserDetail` false leaves out the parser's message, which quotes the file's text. */
function readJsonObject(root: string, file: string, parserDetail = true): Settings {
  const path = join(root, file);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(parserDetail
      ? `${file} is not valid JSON (${(e as Error).message}); fix it and run this again`
      : `${file} is not valid JSON; fix it and run this again`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object; fix it and run this again`);
  }
  return parsed as Settings;
}

function writeSettings(root: string, settings: Settings, file: string = SETTINGS_FILE): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
}

/** Throws when `.codex` or `.codex/hooks.json` in the project is a symbolic link: never written through. */
function refuseCodexSymlinks(root: string): void {
  const parts = CODEX_HOOKS_FILE.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/');
    let link = false;
    try { link = lstatSync(join(root, rel)).isSymbolicLink(); } catch { return; } // absent: nothing below it either
    if (link) throw new Error(`${rel} is a symbolic link; fortytwo does not write ${CODEX_HOOKS_FILE} through it`);
  }
}

/** The project's `.codex/hooks.json` ({} when absent); same never-replace-blind rule as settings.json. */
export function readCodexHooks(root: string): Settings {
  refuseCodexSymlinks(root);
  return readJsonObject(root, CODEX_HOOKS_FILE, false);
}

function writeCodexHooks(root: string, hooks: Settings): void {
  refuseCodexSymlinks(root);
  writeSettings(root, hooks, CODEX_HOOKS_FILE);
}

/** Whether the manifest gives Codex's file-edit tool its own tier. */
function manifestHasPatchTier(root: string): boolean {
  try {
    return /^"apply_patch"\s*=/m.test(readFileSync(join(root, MANIFEST_FILE), 'utf8'));
  } catch {
    return false;
  }
}

export interface GateState {
  /** The wired hook command; null = the gate is off. */
  hook: string | null;
  /** Whether @justfortytwo/gate (with its hook script) is installed in the project. */
  installed: boolean;
  manifest: boolean;
  allowlist: boolean;
  /** Why the state could not be read (settings.json unreadable); the gate is then treated as off. */
  error?: string;
  /** Codex only: the gate hook is not exactly one handler with the command `fortytwo gate on` would write now, under matcher "*" (moved project, old flag, gate missing, other matcher, duplicates). */
  stale?: boolean;
  /** Codex only: the manifest has an `"apply_patch"` line, so Codex file edits get their own tier. */
  patchTier?: boolean;
  /** Codex only: the installed @justfortytwo/gate version (null when unknown); below MIN_CODEX_GATE it has no Codex mode. */
  version?: string | null;
}

/** True when this gate version cannot run as a Codex hook (null = unknown = no). */
export function gateTooOldForCodex(version: string | null): boolean {
  return version === null || compareSemver(version, MIN_CODEX_GATE) < 0;
}

export function gateState(root: string, runtime: AgentRuntime = 'claude'): GateState {
  const gateDir = findSiblingDir(GATE_PKG, root);
  const state: GateState = {
    hook: null,
    installed: gateDir !== null && existsSync(join(gateDir, 'dist', HOOK_SCRIPT)),
    manifest: existsSync(join(root, MANIFEST_FILE)),
    allowlist: existsSync(join(root, ALLOWLIST_FILE)),
  };
  if (runtime === 'codex') {
    state.stale = false;
    state.patchTier = state.manifest && manifestHasPatchTier(root);
    state.version = readInstalledVersion(GATE_PKG, root);
  }
  try {
    if (runtime === 'codex') {
      const hooks = readCodexHooks(root);
      state.hook = findGateHook(hooks, isCodexGateHandler);
      state.stale = state.hook !== null && (gateDir === null || !codexGateIsCanonical(hooks, codexHookCommand(root, gateDir)));
    } else {
      state.hook = findGateHook(readSettings(root));
    }
  } catch (e) {
    state.error = (e as Error).message;
  }
  return state;
}

/**
 * What `trustCodexProject` should trust: the hook command `fortytwo gate on`
 * writes for this project, or null when the gate is not wired on Codex (or the
 * gate package is missing), so no hook gets trusted.
 */
export function expectedCodexGateHook(root: string): { command: string } | null {
  const gateDir = findSiblingDir(GATE_PKG, root);
  if (gateDir === null || gateState(root, 'codex').hook === null) return null;
  return { command: codexHookCommand(root, gateDir) };
}

/** True when the gate hook is wired for this project. Never throws. */
export function gateOn(root: string): boolean {
  return gateState(root).hook !== null;
}

export interface GateChange {
  /** False when the gate was already in the requested state. */
  changed: boolean;
  /** Policy files created by this call (relative to the project root). */
  created: string[];
  /** Codex only, set when true: an existing gate hook was rewritten rather than added. */
  replaced?: boolean;
}

function copyIfAbsent(root: string, file: string, asset: string, created: string[]): void {
  const target = join(root, file);
  if (existsSync(target)) return;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(join(gateAssetsDir(), asset), 'utf8'), 'utf8');
  created.push(file);
}

/**
 * Turn the gate on: put the policy files in place when missing, then wire the
 * hook. Throws (changing nothing) when the gate package is not installed or
 * settings.json cannot be read.
 */
export function enableGate(root: string, runtime: AgentRuntime = 'claude'): GateChange {
  const gateDir = findSiblingDir(GATE_PKG, root);
  if (!gateDir || !existsSync(join(gateDir, 'dist', HOOK_SCRIPT))) {
    throw new Error(`${GATE_PKG} is not installed in this project (run \`fortytwo update\`)`);
  }
  if (runtime === 'codex') return enableCodexGate(root, gateDir);
  const settings = readSettings(root);
  const next = withGateHook(settings, hookCommand(root, gateDir));
  // Policy first: a wired hook without a manifest denies every tool call.
  const created: string[] = [];
  copyIfAbsent(root, MANIFEST_FILE, 'capabilities.toml', created);
  copyIfAbsent(root, ALLOWLIST_FILE, 'bash-allowlist.jsonl', created);
  if (next !== settings) writeSettings(root, next);
  return { changed: next !== settings, created };
}

/**
 * Codex: refuse a gate too old for `--runtime codex`, then wire the hook in
 * .codex/hooks.json as exactly one `"*"` handler (see withCodexGateHook): a
 * stale, misplaced or duplicated gate hook is repaired. Trust is not handled
 * here (codex-trust.ts).
 */
function enableCodexGate(root: string, gateDir: string): GateChange {
  const version = readInstalledVersion(GATE_PKG, root);
  if (gateTooOldForCodex(version)) {
    throw new Error(`${GATE_PKG} ${version ?? '(unknown version)'} is too old for Codex: it needs ${MIN_CODEX_GATE} or later (run \`fortytwo update\`)`);
  }
  const hooks = readCodexHooks(root);
  const command = codexHookCommand(root, gateDir);
  const existed = findGateHook(hooks, isCodexGateHandler) !== null;
  const next = withCodexGateHook(hooks, command);
  // Policy first: a wired hook without a manifest denies every tool call.
  const created: string[] = [];
  copyIfAbsent(root, MANIFEST_FILE, 'capabilities.toml', created);
  copyIfAbsent(root, ALLOWLIST_FILE, 'bash-allowlist.jsonl', created);
  if (next !== hooks) writeCodexHooks(root, next);
  return next !== hooks && existed ? { changed: true, created, replaced: true } : { changed: next !== hooks, created };
}

/** Turn the gate off: remove its hook. The policy files and pending approvals stay (and, on Codex, its trust entries). */
export function disableGate(root: string, runtime: AgentRuntime = 'claude'): GateChange {
  if (runtime === 'codex') {
    const hooks = readCodexHooks(root);
    const next = withoutGateHook(hooks, isCodexGateHandler);
    if (next !== hooks) writeCodexHooks(root, next);
    return { changed: next !== hooks, created: [] };
  }
  const settings = readSettings(root);
  const next = withoutGateHook(settings);
  if (next !== settings) writeSettings(root, next);
  return { changed: next !== settings, created: [] };
}
