// Client for `codex app-server`, Codex CLI's own JSON-RPC API on stdio.
//
// The installer uses it to read Codex's effective config, list hooks and write
// trust entries, so it never edits ~/.codex/config.toml by hand. Wire format:
// newline-delimited JSON, no `jsonrpc` field. initialize -> `initialized`
// notification -> numbered requests. A reply with an `error` member, even null,
// is an error reply. Notifications and non-JSON lines from the
// server are ignored. Every failure (spawn, early exit, timeout, error reply,
// reply of the wrong shape) is a CodexUnavailableError; a value is returned
// only when it was parsed completely.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { constants, copyFileSync, existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { readSelfVersion } from './engine.js';

export interface CodexDeps {
  /** Executable to run; defaults to `CODEX_BIN` from `env` (blank = unset), then `codex` (see codexBin). */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** Covers the whole `withCodex` call (spawn, handshake and `fn`). Default 15000. */
  timeoutMs?: number;
}

/** Codex could not be used: it did not start, exited, timed out or answered wrongly. */
export class CodexUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexUnavailableError';
  }
}

export interface CodexSession {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

const DEFAULT_TIMEOUT_MS = 15000;
const KILL_GRACE_MS = 1000;

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The executable to run: `deps.bin`, else `CODEX_BIN` from `env` (trimmed; blank = unset), else `codex`. Shared with the probe. */
export function codexBin(deps: Pick<CodexDeps, 'bin'>, env: NodeJS.ProcessEnv): string {
  return deps.bin?.trim() || env.CODEX_BIN?.trim() || 'codex';
}

/** Spawns `<bin> app-server` with cwd=root, does initialize/initialized, runs fn, always kills the child. */
export function withCodex<T>(
  root: string,
  fn: (s: CodexSession) => Promise<T>,
  deps: CodexDeps = {},
): Promise<T> {
  const env = deps.env ?? process.env;
  const bin = codexBin(deps, env);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let nextId = 1;
    let buffer = '';
    let failure: Error | null = null;
    let exited = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const pending = new Map<number, Pending>();

    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch (err) {
      reject(new CodexUnavailableError(`cannot resolve ${root}: ${(err as Error).message}`));
      return;
    }

    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(bin, ['app-server'], { cwd: realRoot, env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (err) {
      reject(new CodexUnavailableError(`cannot start ${bin}: ${(err as Error).message}`));
      return;
    }

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (!exited) {
        try { child.stdin.end(); } catch { /* already closed */ }
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL');
        }, KILL_GRACE_MS);
        killTimer.unref();
      }
    };

    const fail = (err: Error): void => {
      if (!failure) failure = err;
      for (const p of pending.values()) p.reject(failure);
      pending.clear();
      if (!settled) {
        settled = true;
        cleanup();
        reject(failure);
      }
    };

    const send = (obj: unknown): void => {
      if (failure) return;
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch (err) {
        fail(new CodexUnavailableError(`cannot write to codex: ${(err as Error).message}`));
      }
    };

    const request = <R>(method: string, params: unknown): Promise<R> =>
      new Promise<R>((res, rej) => {
        if (failure) {
          rej(failure);
          return;
        }
        const id = nextId++;
        pending.set(id, { method, resolve: res as (v: unknown) => void, reject: rej });
        send({ id, method, params });
      });

    child.stdin.on('error', (err) => fail(new CodexUnavailableError(`codex stdin: ${err.message}`)));
    child.on('error', (err) => fail(new CodexUnavailableError(`cannot start ${bin}: ${err.message}`)));
    child.on('exit', (code, signal) => {
      exited = true;
      if (killTimer) clearTimeout(killTimer);
      fail(new CodexUnavailableError(`codex app-server exited (${signal ?? `code ${code}`})`));
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isObject(msg) || 'method' in msg || typeof msg.id !== 'number') continue;
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if ('error' in msg) {
          const e = msg.error;
          const text = isObject(e) && typeof e.message === 'string' ? e.message : (JSON.stringify(e) ?? 'error reply');
          p.reject(new CodexUnavailableError(`codex ${p.method}: ${text}`));
        } else {
          p.resolve(msg.result);
        }
      }
    });

    timer = setTimeout(() => fail(new CodexUnavailableError(`codex app-server timed out after ${timeoutMs} ms`)), timeoutMs);

    const run = async (): Promise<T> => {
      await request('initialize', { clientInfo: { name: 'fortytwo-installer', version: readSelfVersion() ?? 'unknown' } });
      send({ method: 'initialized' });
      return fn({ request });
    };

    run().then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export interface CodexHook {
  key: string;
  eventName: string;
  command: string;
  enabled: boolean;
  trustStatus: string;
  currentHash: string;
  sourcePath: string;
}

function bad(method: string, what: string): CodexUnavailableError {
  return new CodexUnavailableError(`codex ${method}: unexpected reply (${what})`);
}

function describeError(e: unknown): string {
  if (typeof e === 'string') return e;
  if (isObject(e) && typeof e.path === 'string' && typeof e.message === 'string') return `${e.path}: ${e.message}`;
  return JSON.stringify(e) ?? String(e);
}

export async function listHooks(
  s: CodexSession,
  root: string,
): Promise<{ hooks: CodexHook[]; errors: string[] }> {
  const method = 'hooks/list';
  const res = await s.request<unknown>(method, { cwds: [realpathSync(root)] });
  if (!isObject(res) || !Array.isArray(res.data)) throw bad(method, 'no data array');
  const hooks: CodexHook[] = [];
  const errors: string[] = [];
  for (const entry of res.data as unknown[]) {
    if (!isObject(entry) || !Array.isArray(entry.hooks)) throw bad(method, 'entry without hooks array');
    if (entry.errors !== undefined && !Array.isArray(entry.errors)) throw bad(method, 'errors is not an array');
    for (const h of entry.hooks as unknown[]) {
      if (
        !isObject(h) ||
        typeof h.key !== 'string' ||
        typeof h.eventName !== 'string' ||
        typeof h.command !== 'string' ||
        typeof h.enabled !== 'boolean' ||
        typeof h.trustStatus !== 'string' ||
        typeof h.currentHash !== 'string' ||
        typeof h.sourcePath !== 'string'
      ) {
        throw bad(method, 'malformed hook');
      }
      hooks.push({
        key: h.key,
        eventName: h.eventName,
        command: h.command,
        enabled: h.enabled,
        trustStatus: h.trustStatus,
        currentHash: h.currentHash,
        sourcePath: h.sourcePath,
      });
    }
    for (const e of (entry.errors ?? []) as unknown[]) errors.push(describeError(e));
  }
  return { hooks, errors };
}

export async function readEffectiveConfig(s: CodexSession, root: string): Promise<Record<string, unknown>> {
  const method = 'config/read';
  const res = await s.request<unknown>(method, { cwd: realpathSync(root), includeLayers: false });
  if (!isObject(res) || !isObject(res.config)) throw bad(method, 'no config object');
  return res.config;
}

export async function writeConfigValue(
  s: CodexSession,
  keyPath: string,
  value: unknown,
): Promise<{ filePath: string }> {
  const method = 'config/value/write';
  const res = await s.request<unknown>(method, { keyPath, value, mergeStrategy: 'upsert' });
  if (!isObject(res) || res.status !== 'ok' || typeof res.filePath !== 'string') throw bad(method, 'status not ok');
  return { filePath: res.filePath };
}

/** `<CODEX_HOME or ~/.codex>/config.toml`. */
export function codexUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME ? env.CODEX_HOME : join(env.HOME || homedir(), '.codex');
  return join(home, 'config.toml');
}

const BACKUP_INFIX = '.fortytwo-backup-';

/** Sort key of a backup name's suffix: `<stamp>` or `<stamp>-<n>` (n numeric, so -10 sorts after -2). */
function backupOrder(suffix: string): [string, number] {
  const m = /^(.*?)(?:-(\d+))?$/.exec(suffix);
  return [m?.[1] ?? suffix, m?.[2] ? Number(m[2]) : 0];
}

/**
 * The backup of the user config for a run that is about to write it; null when
 * there is no file yet. A new `config.toml.fortytwo-backup-<time>` (with `-1`,
 * `-2`… when that name exists) unless the newest existing backup is
 * byte-identical to the file, which is then returned. Never overwrites one.
 */
export function backupUserConfig(env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): string | null {
  const path = codexUserConfigPath(env);
  if (!existsSync(path)) return null;
  const dir = dirname(path);
  const prefix = basename(path) + BACKUP_INFIX;
  const existing = readdirSync(dir)
    .filter((f) => f.startsWith(prefix))
    .map((f) => ({ f, key: backupOrder(f.slice(prefix.length)) }))
    .sort((a, b) => (a.key[0] < b.key[0] ? -1 : a.key[0] > b.key[0] ? 1 : a.key[1] - b.key[1]));
  const newest = existing.at(-1);
  const current = readFileSync(path);
  if (newest && readFileSync(join(dir, newest.f)).equals(current)) return join(dir, newest.f);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (let n = 0; ; n++) {
    const target = join(dir, prefix + stamp + (n === 0 ? '' : `-${n}`));
    if (existsSync(target)) continue;
    try {
      copyFileSync(path, target, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    return target;
  }
}
