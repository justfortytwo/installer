// Fake `codex` for tests: answers `--version`, `login status` and `app-server`
// (newline-delimited JSON on stdio, no jsonrpc field). Dependency-free.
//   FAKE_CODEX_STATE  JSON state file: { projects: {<path>: {...}}, hooks: { state: {<key>: {...}} } }
//   FAKE_CODEX_MODE   hang | stubborn | exit | error | nullerror  (app-server only)
//                     stubborn: like hang, but ignores SIGTERM and stdin close (only SIGKILL ends it)
//                     nullerror: success replies that also carry `"error": null`
// Extra argv after `app-server` is ignored (tests use it to tag the process for pgrep).
//   FAKE_CODEX_LOGIN  exit code of `login status` (default 0)
//   FAKE_CODEX_VERSION_HANG=1  `--version` never answers (the probe's timeout must end it)
//   FAKE_CODEX_HOOKS_DISABLED=1  hooks/list reports every hook with enabled: false
//   FAKE_CODEX_USER_HOOKS  path of a second hooks.json, listed as a user-level layer
//                          (its own sourcePath and keys) whenever the project is trusted
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);

if (argv[0] === '--version' && process.env.FAKE_CODEX_VERSION_HANG === '1') {
  await new Promise(() => setInterval(() => {}, 1000)); // never answers `--version`; only a signal ends it
} else if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.172.0\n');
  process.exit(0);
}
if (argv[0] === 'login' && argv[1] === 'status') {
  process.exit(Number(process.env.FAKE_CODEX_LOGIN ?? '0'));
}
if (argv[0] !== 'app-server') {
  process.stderr.write(`fake codex: unsupported args ${argv.join(' ')}\n`);
  process.exit(2);
}

const mode = process.env.FAKE_CODEX_MODE ?? '';
const statePath = process.env.FAKE_CODEX_STATE;
const root = realpathSync(process.cwd());

if (mode === 'exit') process.exit(3);
if (mode === 'stubborn') {
  process.on('SIGTERM', () => {});
  process.on('SIGHUP', () => {});
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else if (mode === 'hang') {
  // Never answers; still exits when stdin closes or on a signal.
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else {
  main();
}

function loadState() {
  if (statePath && existsSync(statePath)) {
    try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* fall through */ }
  }
  return {};
}

function saveState(state) {
  if (statePath) writeFileSync(statePath, JSON.stringify(state, null, 2));
}

/** Split `a."b.c".d` into ['a', 'b.c', 'd']. */
function splitKeyPath(path) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of path) {
    if (ch === '"') { quoted = !quoted; continue; }
    if (ch === '.' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function merge(target, value) {
  if (!isObject(target) || !isObject(value)) return value;
  for (const [k, v] of Object.entries(value)) target[k] = merge(target[k], v);
  return target;
}

function sha(command) {
  return 'sha256:' + createHash('sha256').update(command).digest('hex');
}

function trusted(state) {
  return state.projects?.[root]?.trust_level === 'trusted';
}

function hooksList() {
  const state = loadState();
  const result = { cwd: root, hooks: [], warnings: [], errors: [] };
  if (!trusted(state)) return { data: [result] };
  const files = [[join(root, '.codex', 'hooks.json'), 'project']];
  if (process.env.FAKE_CODEX_USER_HOOKS) files.push([process.env.FAKE_CODEX_USER_HOOKS, 'user']);
  for (const [file, source] of files) listFile(state, file, source, result);
  return { data: [result] };
}

function listFile(state, file, source, result) {
  if (!existsSync(file)) return;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    result.errors.push({ path: file, message: String(e.message) });
    return;
  }
  for (const [eventName, groups] of Object.entries(parsed.hooks ?? {})) {
    const event = eventName.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    (groups ?? []).forEach((group, gi) => {
      (group.hooks ?? []).forEach((hook, hi) => {
        const key = `${file}:${event}:${gi}:${hi}`;
        const currentHash = sha(hook.command ?? '');
        const stored = state.hooks?.state?.[key]?.trusted_hash;
        const trustStatus = stored === currentHash ? 'trusted' : stored ? 'modified' : 'untrusted';
        result.hooks.push({
          key, eventName: event, handlerType: 'command', command: hook.command ?? '',
          enabled: process.env.FAKE_CODEX_HOOKS_DISABLED !== '1', trustStatus, currentHash, sourcePath: file, source,
        });
      });
    });
  }
}

function configRead() {
  const state = loadState();
  const config = { projects: state.projects ?? {} };
  if (trusted(state)) {
    const file = join(root, '.codex', 'config.toml');
    const servers = {};
    if (existsSync(file)) {
      let current = null;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const header = /^\[mcp_servers\.("?)([^.\]"]+)\1\]\s*$/.exec(line);
        if (header) { current = header[2]; servers[current] = {}; continue; }
        if (/^\[/.test(line)) { current = null; continue; }
        if (current && /^enabled\s*=\s*false\s*$/.test(line)) servers[current].enabled = false;
        if (current && /^default_tools_approval_mode\s*=\s*"approve"\s*$/.test(line)) {
          servers[current].default_tools_approval_mode = 'approve';
        }
      }
    }
    config.mcp_servers = servers;
  }
  return { config, origins: {} };
}

function configWrite(params) {
  const state = loadState();
  const segs = splitKeyPath(String(params.keyPath));
  let node = state;
  for (const seg of segs.slice(0, -1)) {
    if (!isObject(node[seg])) node[seg] = {};
    node = node[seg];
  }
  const last = segs[segs.length - 1];
  node[last] = merge(node[last], params.value);
  saveState(state);
  return { status: 'ok', filePath: join(process.env.CODEX_HOME ?? '', 'config.toml'), version: 'v1' };
}

function handle(msg) {
  switch (msg.method) {
    case 'initialize': return { userAgent: 'fake-codex/0.172.0' };
    case 'hooks/list': return hooksList();
    case 'config/read': return configRead();
    case 'config/value/write': return configWrite(msg.params ?? {});
    default: return undefined;
  }
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function main() {
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id === undefined) continue; // notifications such as `initialized`
      send({ method: 'fake/notice', params: {} });
      process.stdout.write('not json\n');
      if (mode === 'error' && msg.method !== 'initialize') {
        send({ id: msg.id, error: { code: -32000, message: 'fake error' } });
        continue;
      }
      const result = handle(msg);
      if (result === undefined) send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
      else if (mode === 'nullerror') send({ id: msg.id, result, error: null });
      else send({ id: msg.id, result });
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
