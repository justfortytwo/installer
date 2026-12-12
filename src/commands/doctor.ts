// doctor — the post-verify health check. Run standalone, and also automatically
// at the end of `update` to decide whether an upgrade is healthy or needs rollback.
//
// Each check is independent and reported individually so a partial failure is
// actionable. Exit code is non-zero if ANY required check fails; warn-only
// checks (embedder) never fail the run.
//
// Checks are pure functions of an injected `DoctorDeps`, so they unit-test
// hermetically; `defaultDoctorDeps()` wires the real engine siblings + Ollama +
// the memory DB. CROSS-PACKAGE CONTRACTS asserted: gate's POLICY_SCHEMA_VERSION
// and memory's MEMORY_TOOL_CONTRACT_VERSION must equal what this CLI was built
// against, and installed siblings must satisfy the declared compat ranges.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  loadGate, loadMemory, readInstalledVersion, readSelfCompatRanges, siblingHasBin,
  satisfiesRange, fetchOllamaModels, readMigrationState, type MigrationState,
} from '../engine.js';
import { gateState, gateTooOldForCodex, expectedCodexGateHook, GATE_PKG, MANIFEST_FILE, MIN_CODEX_GATE, type GateState } from '../gate.js';
import type { AgentRuntime } from '../agent.js';
import { RUNTIME_LABEL } from '../gate-carry.js';
import { readRuntimeSafe, invalidRuntimeMessage, unreadableRuntimeMessage, InvalidRuntimeError } from '../agent-check.js';
import { probeCodex, type CodexProbe } from '../codex-probe.js';
import { MANAGED_MARKER } from '../skills.js';
import {
  EMBED_MODEL, DEFAULT_OLLAMA_BASE_URL, DEFAULT_DB_PATH, readProjectSetting,
  SCHEDULER_MCP_BIN, SCHEDULER_MCP_SERVER, SCHEDULER_PACKAGE, isOwnSchedulerEntry,
} from './init.js';

export type { CodexProbe } from '../codex-probe.js';

// The contract versions this CLI was authored against. A sibling advertising a
// different MAJOR has broken the contract — doctor must flag it loudly.
const EXPECTED_POLICY_SCHEMA = 1;
const EXPECTED_MEMORY_CONTRACT = 1;

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  /** A failed required check makes doctor exit non-zero; warn-only checks don't. */
  required: boolean;
}

/**
 * Heartbeat staleness threshold: 3× the scheduler's 30s poll interval.
 * If the heartbeat file is older than this, the daemon is considered stopped.
 */
export const HEARTBEAT_STALE_MS = 90_000;

/** Everything the checks need, injectable so tests stay hermetic. */
export interface DoctorDeps {
  loadGate: () => Promise<{ POLICY_SCHEMA_VERSION?: number } | null>;
  loadMemory: () => Promise<{ MEMORY_TOOL_CONTRACT_VERSION?: number } | null>;
  installedVersion: (spec: string) => string | null;
  /** spec -> declared semver range (from this CLI's fortytwo.compat). */
  compatRanges: Record<string, string>;
  /** Installed Ollama model names, or null if unreachable. */
  ollamaModels: () => Promise<string[] | null>;
  /** The Ollama endpoint ollamaModels queries (named in the embedder check's detail). */
  ollamaBaseUrl?: string;
  embedModel: string;
  migrationState: () => Promise<MigrationState>;
  /** Returns the parsed heartbeat, or null if missing/unreadable. */
  schedulerHeartbeat: () => { pid: number; ts: string } | null;
  /** Returns the current time as an ISO string. */
  now: () => string;
  /** The MCP extension wiring in .mcp.json; omitted = check skipped. */
  mcpExtensions?: () => McpExtensionState | null;
  /** Whether the optional gate hook is wired, and with what; omitted = check skipped. */
  gate?: () => GateState;
  /** Claude runtime: whether .codex/hooks.json has the gate hook (the gate is then on for Codex only). Omitted = false. */
  codexGateWired?: () => boolean;
  /** The scheduler's job-tools wiring; omitted = check skipped. */
  schedulerTools?: () => SchedulerToolsState | null;
  /** The install's agent runtime; may throw on an invalid FORTYTWO_RUNTIME. Omitted = Claude, Codex checks skipped. */
  agentRuntime?: () => AgentRuntime;
  /** How Codex sees the project (read-only); only called on the Codex runtime. */
  codex?: () => Promise<CodexProbe>;
  /** Project files the Codex checks read; only called on the Codex runtime. */
  codexProject?: () => CodexProject;
}

/** Project facts the Codex checks need besides what Codex itself reports. */
export interface CodexProject {
  /** AGENTS.md: present with the managed marker, present without it, or absent. */
  bootFile: 'ok' | 'unmarked' | 'missing';
  /** .mcp.json has a `fortytwo-scheduler` entry (Codex must then have it too). */
  schedulerWired: boolean;
  /** `.fortytwo/oneiros/checkpoint.json` exists: the scheduler would re-create the nightly job. */
  oneirosCheckpoint: boolean;
  /** The hook command `fortytwo gate on` writes now; null when the gate is not wired or not installed. */
  gateCommand: string | null;
  /** `.claude/settings.json` has the gate hook (which applies to Claude Code only). */
  claudeHook: boolean;
}

/** Read the project facts the Codex checks need. */
export function readCodexProject(root: string = process.cwd()): CodexProject {
  let bootFile: CodexProject['bootFile'] = 'missing';
  try {
    bootFile = readFileSync(join(root, 'AGENTS.md'), 'utf8').includes(MANAGED_MARKER) ? 'ok' : 'unmarked';
  } catch { /* missing */ }
  let schedulerWired = false;
  try {
    const cfg = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')) as { mcpServers?: Record<string, unknown> };
    schedulerWired = !!cfg.mcpServers?.[SCHEDULER_MCP_SERVER];
  } catch { /* no .mcp.json */ }
  let gateCommand: string | null = null;
  try { gateCommand = expectedCodexGateHook(root)?.command ?? null; } catch { /* gate state unreadable */ }
  let claudeHook = false;
  try { claudeHook = gateState(root, 'claude').hook !== null; } catch { /* unreadable settings */ }
  return {
    bootFile, schedulerWired, gateCommand, claudeHook,
    oneirosCheckpoint: existsSync(join(root, '.fortytwo', 'oneiros', 'checkpoint.json')),
  };
}

/** What the project says about the scheduler's job tools (`fortytwo-scheduler-mcp`). */
export interface SchedulerToolsState {
  /** The installed scheduler ships the MCP bin. */
  shipsMcp: boolean;
  /** The `fortytwo-scheduler` entry in .mcp.json, when there is one. */
  entry: { own: boolean; dbPath?: string } | null;
  /** DB_PATH of the `fortytwo-memory` entry, the database the job tools must share. */
  memoryDbPath?: string;
  /** The gate is on and its manifest has no rule for creating reminders, so every such call is held. */
  gateHoldsTools: boolean;
}

/**
 * Tier rule in a capability manifest that covers creating reminders: the named
 * `enqueue_job` rule the shipped manifest uses, or a hand-written wildcard.
 */
const SCHEDULER_TOOLS_RULE = /^"mcp__(?:fortytwo-scheduler__)?\*"\s*=|^"mcp__fortytwo-scheduler__enqueue_job"\s*=/m;

/** Read the job-tools state; null when .mcp.json is missing or unreadable. */
export function readSchedulerTools(root: string = process.cwd()): SchedulerToolsState | null {
  let servers: Record<string, { env?: Record<string, unknown> } | undefined>;
  try {
    const cfg = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')) as { mcpServers?: typeof servers };
    servers = cfg.mcpServers ?? {};
  } catch {
    return null;
  }
  const sched = servers[SCHEDULER_MCP_SERVER];
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const schedDb = str(sched?.env?.DB_PATH);
  const memDb = str(servers['fortytwo-memory']?.env?.DB_PATH);
  let gateHoldsTools = false;
  if (gateState(root).hook !== null && existsSync(join(root, MANIFEST_FILE))) {
    try {
      gateHoldsTools = !SCHEDULER_TOOLS_RULE.test(readFileSync(join(root, MANIFEST_FILE), 'utf8'));
    } catch { /* unreadable manifest: the gate check reports it */ }
  }
  return {
    shipsMcp: siblingHasBin(SCHEDULER_PACKAGE, SCHEDULER_MCP_BIN, root),
    entry: sched ? { own: isOwnSchedulerEntry(sched), ...(schedDb !== undefined ? { dbPath: schedDb } : {}) } : null,
    ...(memDb !== undefined ? { memoryDbPath: memDb } : {}),
    gateHoldsTools,
  };
}

/** Problems with the job-tools wiring (pure; every problem is warn-only). */
export function schedulerToolsProblems(s: SchedulerToolsState | null): string[] {
  if (!s) return [];
  const problems: string[] = [];
  if (s.shipsMcp && !s.entry) {
    problems.push(`${SCHEDULER_PACKAGE} ships ${SCHEDULER_MCP_BIN}, but .mcp.json has no ${SCHEDULER_MCP_SERVER} entry: the assistant cannot schedule reminders (re-run \`fortytwo init\` or \`fortytwo update\`)`);
  }
  if (s.entry?.own && !s.shipsMcp) {
    problems.push(`.mcp.json launches ${SCHEDULER_MCP_BIN}, but the installed ${SCHEDULER_PACKAGE} does not ship it (run \`fortytwo update\`)`);
  }
  if (s.entry && s.memoryDbPath !== undefined && s.entry.dbPath !== s.memoryDbPath) {
    problems.push(`${SCHEDULER_MCP_SERVER} uses DB_PATH ${s.entry.dbPath ?? '(unset)'} but fortytwo-memory uses ${s.memoryDbPath}: reminders would go to a database the daemon does not read`);
  }
  if (s.entry && s.gateHoldsTools) {
    problems.push(`the safety gate holds every ${SCHEDULER_MCP_SERVER} call: add \`"mcp__${SCHEDULER_MCP_SERVER}__list_jobs" = "internal"\` and \`"mcp__${SCHEDULER_MCP_SERVER}__enqueue_job" = "internal"\` under [tiers] in ${MANIFEST_FILE}`);
  }
  return problems;
}

/** What .mcp.json says about the memory server's extensions. */
export interface McpExtensionState {
  memoryEntry: boolean;
  extensions: string[];
  /** The entry's launch args, when it has an args array. */
  args?: string[];
}

const TRANSCRIPT_PKG = '@justfortytwo/transcript';
const MEMORY_PKG = '@justfortytwo/memory';

/** Read FORTYTWO_MCP_EXTENSIONS off the `fortytwo-memory` entry; null if .mcp.json is missing/unreadable. */
export function readMcpExtensions(root: string = process.cwd()): McpExtensionState | null {
  try {
    const cfg = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')) as {
      mcpServers?: Record<string, { env?: Record<string, unknown>; args?: unknown } | undefined>;
    };
    const entry = cfg.mcpServers?.['fortytwo-memory'];
    if (!entry) return { memoryEntry: false, extensions: [] };
    const raw = entry.env?.FORTYTWO_MCP_EXTENSIONS;
    const extensions = typeof raw === 'string' ? raw.split(',').map((x) => x.trim()).filter(Boolean) : [];
    const args = Array.isArray(entry.args) ? entry.args.map(String) : undefined;
    return { memoryEntry: true, extensions, ...(args ? { args } : {}) };
  } catch {
    return null;
  }
}

/** True when `args` passes `-p <pkg>` to npx. */
function hasPackageArg(args: string[], pkg: string): boolean {
  return args.some((a, i) => a === '-p' && args[i + 1] === pkg);
}

/**
 * Mismatches between installed extension packages, this CLI's compat contract
 * and the .mcp.json memory entry (pure; every problem is warn-only).
 * `compatRanges` given: also flag a declared transcript that is not installed
 * while memory is (chat then goes nowhere).
 */
export function extensionWiringProblems(
  state: McpExtensionState | null,
  installedVersion: (spec: string) => string | null,
  compatRanges: Record<string, string> = {},
): string[] {
  const problems: string[] = [];
  if (TRANSCRIPT_PKG in compatRanges && installedVersion(MEMORY_PKG) !== null && installedVersion(TRANSCRIPT_PKG) === null) {
    problems.push(`${TRANSCRIPT_PKG} is declared by this CLI but not installed: chat is not being recorded (run \`fortytwo update\` or \`fortytwo init\`)`);
  }
  if (!state?.memoryEntry) return problems;
  if (installedVersion(TRANSCRIPT_PKG) !== null && !state.extensions.includes(TRANSCRIPT_PKG)) {
    problems.push(`${TRANSCRIPT_PKG} is installed but not listed in FORTYTWO_MCP_EXTENSIONS in .mcp.json (re-run \`fortytwo init\` to wire it)`);
  }
  for (const ext of state.extensions) {
    if (installedVersion(ext) === null) {
      problems.push(`FORTYTWO_MCP_EXTENSIONS names ${ext}, which is not installed (npm install ${ext})`);
    }
    if (state.args && !hasPackageArg(state.args, ext)) {
      problems.push(`FORTYTWO_MCP_EXTENSIONS names ${ext}, but the fortytwo-memory args lack \`-p ${ext}\`, so npx cannot load it (re-run \`fortytwo init\` to re-wire)`);
    }
  }
  return problems;
}

async function checkMcpExtensions(deps: DoctorDeps): Promise<CheckResult> {
  // Warn-only: an unwired extension loses its tools but memory itself still works.
  const name = 'mcp extensions';
  const problems = extensionWiringProblems(deps.mcpExtensions?.() ?? null, deps.installedVersion, deps.compatRanges);
  if (problems.length > 0) return { name, ok: false, required: false, detail: problems.join('; ') };
  return { name, ok: true, required: false, detail: 'MCP extensions consistent with installed packages' };
}

async function checkSchedulerTools(deps: DoctorDeps): Promise<CheckResult> {
  // Warn-only: without the job tools the assistant cannot schedule, but nothing else breaks.
  const name = 'scheduler tools';
  const state = deps.schedulerTools?.() ?? null;
  const problems = schedulerToolsProblems(state);
  if (problems.length > 0) return { name, ok: false, required: false, detail: problems.join('; ') };
  if (state?.entry) return { name, ok: true, required: false, detail: `${SCHEDULER_MCP_SERVER} job tools wired in .mcp.json` };
  return { name, ok: true, required: false, detail: 'job tools not wired (the installed scheduler does not ship them)' };
}

async function checkGate(deps: DoctorDeps): Promise<CheckResult> {
  const name = 'gate package compatibility';
  const gate = await deps.loadGate();
  if (!gate) {
    return { name, ok: false, required: true, detail: '@justfortytwo/gate is not installed' };
  }
  const v = gate.POLICY_SCHEMA_VERSION;
  if (v !== EXPECTED_POLICY_SCHEMA) {
    return { name, ok: false, required: true, detail: `policySchema version ${v} != expected ${EXPECTED_POLICY_SCHEMA}` };
  }
  return { name, ok: true, required: true, detail: `Gate package present; policySchema v${v} compatible.` };
}

async function checkSafetyGate(deps: DoctorDeps): Promise<CheckResult> {
  // Never required: the gate is optional, and a broken one must not make `update`
  // roll back. A wired hook that cannot work is still said loudly: it fails
  // closed, so the assistant can call no tool at all.
  const name = 'safety gate';
  const state = deps.gate?.();
  if (!state) return { name, ok: true, required: false, detail: 'not checked' };
  if (state.error) return { name, ok: false, required: false, detail: `cannot tell: ${state.error}` };
  if (state.hook === null) {
    if (deps.codexGateWired?.()) return { name, ok: false, required: true, detail: ON_OTHER_ONLY('claude') };
    return { name, ok: true, required: false, detail: 'off (optional; turn on with `fortytwo gate on`)' };
  }
  const problems: string[] = [];
  if (!state.installed) problems.push('@justfortytwo/gate is not installed');
  if (!state.manifest) problems.push(`${MANIFEST_FILE} is missing`);
  if (problems.length > 0) {
    return { name, ok: false, required: false, detail: `on, but every tool call is refused: ${problems.join('; ')} (run \`fortytwo gate on\` to repair, or \`fortytwo gate off\`)` };
  }
  return { name, ok: true, required: false, detail: `on${state.allowlist ? '' : ' (no Bash allowlist: every Bash command is held)'}` };
}

/** The gate is switched on for the other runtime only: a switch left it behind. */
const ON_OTHER_ONLY = (runtime: AgentRuntime): string => {
  const other: AgentRuntime = runtime === 'codex' ? 'claude' : 'codex';
  return `the gate is OFF on ${RUNTIME_LABEL[runtime]}: it is switched on for ${RUNTIME_LABEL[other]} only; run \`fortytwo gate on\``;
};

const isPreToolUse = (e: string): boolean => e.toLowerCase().replace(/[_-]/g, '') === 'pretooluse';

async function checkCodexSafetyGate(deps: DoctorDeps, probe: CodexProbe, project: CodexProject): Promise<CheckResult> {
  // Required on Codex: Codex silently ignores a hook it does not trust, so a
  // gate that is wired but not trusted means every tool call goes ungated.
  const name = 'safety gate';
  const state = deps.gate?.();
  if (!state) return { name, ok: true, required: false, detail: 'not checked' };
  if (state.error) return { name, ok: false, required: true, detail: `the gate is OFF or cannot be checked: ${state.error}` };
  if (state.hook === null) {
    if (project.claudeHook) {
      return { name, ok: false, required: true, detail: `${ON_OTHER_ONLY('codex')} — the hook in .claude/settings.json applies to Claude Code only` };
    }
    return { name, ok: false, required: false, detail: 'off: nothing checks Codex tool calls before they run (optional; `fortytwo gate on` switches it on)' };
  }
  if (state.installed && state.version !== undefined && gateTooOldForCodex(state.version)) {
    return { name, ok: false, required: true, detail: `the gate is OFF: ${GATE_PKG} ${state.version ?? '(unknown version)'} does not support Codex (needs >= ${MIN_CODEX_GATE}); run \`fortytwo update\`` };
  }
  if (probe.error) {
    return { name, ok: false, required: true, detail: `the gate is OFF or cannot be checked: ${probe.error}` };
  }
  const reasons: string[] = [];
  if (state.stale) reasons.push('the hook in .codex/hooks.json is not the one `fortytwo gate on` writes now (moved project, old flag or duplicates)');
  if (!state.installed) reasons.push('@justfortytwo/gate is not installed');
  if (!state.manifest) reasons.push(`${MANIFEST_FILE} is missing`);
  if (probe.hookErrors.length > 0) reasons.push(`Codex cannot read the project hooks (${probe.hookErrors.join('; ')})`);
  if (probe.gateHooks.length === 0) reasons.push('Codex lists no gate hook from .codex/hooks.json');
  else if (probe.gateHooks.length > 1) reasons.push(`Codex lists ${probe.gateHooks.length} gate hooks`);
  else {
    const h = probe.gateHooks[0]!;
    if (project.gateCommand === null || h.command !== project.gateCommand) reasons.push('Codex lists a gate hook with a different command than `fortytwo gate on` writes');
    if (!isPreToolUse(h.eventName)) reasons.push(`the gate hook is on ${h.eventName}, not PreToolUse`);
    if (h.trustStatus !== 'trusted') reasons.push(`Codex does not trust the gate hook (${h.trustStatus})`);
    if (!h.enabled) reasons.push('Codex lists the gate hook as disabled');
  }
  if (reasons.length > 0) {
    return { name, ok: false, required: true, detail: `the gate is OFF: ${reasons.join('; ')}; run \`fortytwo gate on\`` };
  }
  if (!state.patchTier) {
    return { name, ok: false, required: false, detail: 'on, but the manifest has no `"apply_patch"` line, so Codex file edits are not tiered (run `fortytwo gate on` to refresh the manifest)' };
  }
  return { name, ok: true, required: true, detail: `on and trusted by Codex${state.allowlist ? '' : ' (no Bash allowlist: every Bash command is held)'}` };
}

function checkCodexRows(probe: CodexProbe, project: CodexProject): CheckResult[] {
  const why = probe.error ? ` (${probe.error})` : '';
  const results: CheckResult[] = [];
  results.push(probe.version !== null
    ? { name: 'codex', ok: true, required: true, detail: probe.version }
    : { name: 'codex', ok: false, required: true, detail: 'codex is not runnable: install Codex CLI or set CODEX_BIN' });
  results.push(probe.loggedIn === true
    ? { name: 'codex login', ok: true, required: true, detail: 'logged in' }
    : { name: 'codex login', ok: false, required: true, detail: probe.loggedIn === null ? 'could not check the login: run `codex login`' : 'not logged in: run `codex login`' });
  results.push(probe.projectTrusted === true
    ? { name: 'codex project trust', ok: true, required: true, detail: 'project trusted' }
    : { name: 'codex project trust', ok: false, required: true, detail: `${probe.projectTrusted === null ? `cannot tell${why}` : 'project not trusted by Codex, so it ignores .codex/'}: run \`fortytwo runtime codex\`` });
  const need = ['fortytwo-memory', ...(project.schedulerWired ? [SCHEDULER_MCP_SERVER] : [])];
  const missing = need.filter((n) => !probe.mcpServers.includes(n));
  results.push(missing.length === 0
    ? { name: 'codex mcp servers', ok: true, required: true, detail: need.join(', ') }
    : { name: 'codex mcp servers', ok: false, required: true, detail: `Codex has no ${missing.join(', ')}${why}: run \`fortytwo runtime codex\`` });
  results.push(project.bootFile === 'ok'
    ? { name: 'boot file', ok: true, required: true, detail: 'AGENTS.md present' }
    : { name: 'boot file', ok: false, required: true, detail: project.bootFile === 'missing' ? 'missing: run `fortytwo runtime codex`' : "AGENTS.md is not Fortytwo's, so Codex does not load the Fortytwo boot file: move it aside and run `fortytwo runtime codex`" });
  return results;
}

function checkCodexTail(project: CodexProject): CheckResult[] {
  return [
    project.oneirosCheckpoint
      ? { name: 'oneiros', ok: false, required: true, detail: 'still registered: run `fortytwo runtime codex` to switch it off (Codex cannot run it isolated)' }
      : { name: 'oneiros', ok: false, required: false, detail: 'off on Codex (Codex cannot run it isolated)' },
    { name: 'web search', ok: true, required: false, detail: 'disabled in fortytwo runs; a Codex session you open by hand can still search, and the gate does not see it' },
  ];
}

async function checkMemoryContract(deps: DoctorDeps): Promise<CheckResult> {
  const name = 'memory-mcp contract';
  const mem = await deps.loadMemory();
  if (!mem) {
    return { name, ok: false, required: true, detail: '@justfortytwo/memory is not installed' };
  }
  const v = mem.MEMORY_TOOL_CONTRACT_VERSION;
  if (v !== EXPECTED_MEMORY_CONTRACT) {
    return { name, ok: false, required: true, detail: `memory tool contract version ${v} != expected ${EXPECTED_MEMORY_CONTRACT}` };
  }
  return { name, ok: true, required: true, detail: `memory present, tool contract v${v}` };
}

async function checkCompat(deps: DoctorDeps): Promise<CheckResult> {
  const name = 'fortytwo.compat';
  const drift: string[] = [];
  const seen: string[] = [];
  for (const [spec, range] of Object.entries(deps.compatRanges)) {
    const installed = deps.installedVersion(spec);
    if (installed === null) continue; // optional sibling not installed — not a drift
    seen.push(`${spec}@${installed}`);
    if (!satisfiesRange(installed, range)) drift.push(`${spec}@${installed} ∉ ${range}`);
  }
  if (drift.length > 0) {
    return { name, ok: false, required: true, detail: `compat drift: ${drift.join('; ')}` };
  }
  return { name, ok: true, required: true, detail: seen.length ? `in range: ${seen.join(', ')}` : 'no engine siblings installed' };
}

async function checkEmbedder(deps: DoctorDeps): Promise<CheckResult> {
  // Warn-only: a missing embedder degrades semantic recall (FakeEmbedder
  // fallback) but never blocks the assistant — mirrors wakeup.sh.
  const name = 'embedder model';
  const models = await deps.ollamaModels();
  const at = deps.ollamaBaseUrl ? ` at ${deps.ollamaBaseUrl}` : '';
  if (models === null) {
    return { name, ok: false, required: false, detail: `Ollama unreachable${at} (semantic recall will degrade)` };
  }
  if (!models.includes(deps.embedModel)) {
    return { name, ok: false, required: false, detail: `model ${deps.embedModel} not pulled${at} (run: ollama pull ${deps.embedModel})` };
  }
  return { name, ok: true, required: false, detail: `${deps.embedModel} present${at}` };
}

async function checkMigrations(deps: DoctorDeps): Promise<CheckResult> {
  const name = 'db migrations';
  const state = await deps.migrationState();
  switch (state) {
    case 'ok':
      return { name, ok: true, required: true, detail: 'memory DB migrated' };
    case 'missing':
      return { name, ok: false, required: true, detail: 'no memory DB found — run `fortytwo init` first' };
    case 'pending':
      return { name, ok: false, required: true, detail: 'memory DB present but not migrated' };
    case 'unavailable':
      return { name, ok: false, required: false, detail: 'memory package not installed — cannot check migrations' };
  }
}

async function checkSchedulerHeartbeat(deps: DoctorDeps): Promise<CheckResult> {
  // Warn-only: a missing or stale scheduler daemon degrades proactive scheduling
  // but never blocks the assistant — mirrors the embedder check pattern.
  const name = 'scheduler daemon';
  const hb = deps.schedulerHeartbeat();
  if (hb === null) {
    return { name, ok: false, required: false, detail: 'scheduler daemon not running (no heartbeat found)' };
  }
  const nowMs = new Date(deps.now()).getTime();
  const tsMs = new Date(hb.ts).getTime();
  if (nowMs - tsMs > HEARTBEAT_STALE_MS) {
    return { name, ok: false, required: false, detail: `scheduler heartbeat stale — last seen ${hb.ts} (daemon may be stopped)` };
  }
  return { name, ok: true, required: false, detail: `scheduler daemon alive (pid ${hb.pid}, last seen ${hb.ts})` };
}

/**
 * Run all checks, return per-check results + aggregate. Reused by `update` as
 * the post-install verify step. Aggregate ok = every required check passed.
 */
export async function runDoctorChecks(deps: DoctorDeps): Promise<{ results: CheckResult[]; ok: boolean }> {
  let runtime: AgentRuntime = 'claude';
  let runtimeProblem: string | null = null;
  if (deps.agentRuntime) {
    try {
      runtime = deps.agentRuntime();
    } catch (e) {
      runtimeProblem = e instanceof InvalidRuntimeError ? invalidRuntimeMessage(e.value) : unreadableRuntimeMessage((e as Error).message);
    }
  }
  const codex = runtime === 'codex' && deps.codex !== undefined;
  let probe: CodexProbe | null = null;
  if (codex) {
    try {
      probe = await deps.codex!();
    } catch (e) {
      probe = { version: null, loggedIn: null, projectTrusted: null, mcpServers: [], gateHooks: [], hookErrors: [], error: (e as Error).message };
    }
  }
  const project: CodexProject = deps.codexProject?.() ?? { bootFile: 'missing', schedulerWired: false, oneirosCheckpoint: false, gateCommand: null, claudeHook: false };

  const results = await Promise.all([
    checkGate(deps),
    checkMemoryContract(deps),
    checkCompat(deps),
    checkEmbedder(deps),
    checkMigrations(deps),
    checkSchedulerHeartbeat(deps),
    checkMcpExtensions(deps),
    checkSchedulerTools(deps),
    probe ? checkCodexSafetyGate(deps, probe, project) : checkSafetyGate(deps),
  ]);
  if (probe) results.push(...checkCodexRows(probe, project), ...checkCodexTail(project));
  if (runtimeProblem !== null) results.push({ name: 'runtime', ok: false, required: true, detail: runtimeProblem });
  const ok = results.every((r) => r.ok || !r.required);
  return { results, ok };
}

/** Wire the real engine siblings, Ollama, and memory DB into the checks. */
export function defaultDoctorDeps(): DoctorDeps {
  // Shell env first, else what init saved in the project's .env. An unreadable
  // .env falls back to the defaults here; the `runtime` check reports it.
  const setting = (key: string): string | undefined => {
    try { return readProjectSetting(key); } catch { return undefined; }
  };
  const ollamaBaseUrl = setting('OLLAMA_BASE_URL') ?? DEFAULT_OLLAMA_BASE_URL;
  const dbPath = setting('DB_PATH') ?? DEFAULT_DB_PATH;
  const embedModel = setting('EMBED_MODEL') ?? EMBED_MODEL;
  // Must match heartbeatPath() in @justfortytwo/scheduler/src/heartbeat.ts.
  const hbPath = join(dirname(dbPath), 'scheduler.heartbeat');
  const root = process.cwd();
  const reading = readRuntimeSafe(root);
  const codexRuntime = 'runtime' in reading && reading.runtime === 'codex';
  return {
    loadGate,
    loadMemory,
    installedVersion: readInstalledVersion,
    compatRanges: readSelfCompatRanges(),
    ollamaModels: () => fetchOllamaModels(ollamaBaseUrl),
    ollamaBaseUrl,
    embedModel,
    migrationState: () => readMigrationState(dbPath),
    schedulerHeartbeat: () => {
      try {
        const raw = readFileSync(hbPath, 'utf-8');
        return JSON.parse(raw) as { pid: number; ts: string };
      } catch {
        return null;
      }
    },
    now: () => new Date().toISOString(),
    mcpExtensions: () => readMcpExtensions(),
    gate: () => gateState(root, codexRuntime ? 'codex' : 'claude'),
    codexGateWired: () => gateState(root, 'codex').hook !== null,
    schedulerTools: () => readSchedulerTools(),
    agentRuntime: () => {
      if ('invalid' in reading) throw new InvalidRuntimeError(reading.invalid);
      if ('unreadable' in reading) throw new Error(reading.unreadable);
      return reading.runtime;
    },
    codex: () => probeCodex(root),
    codexProject: () => readCodexProject(root),
  };
}

export async function runDoctor(_argv: string[]): Promise<number> {
  const { results, ok } = await runDoctorChecks(defaultDoctorDeps());
  for (const r of results) {
    const mark = r.ok ? 'ok  ' : r.required ? 'FAIL' : 'warn';
    process.stdout.write(`[${mark}] ${r.name}: ${r.detail}\n`);
  }
  process.stdout.write(ok ? '\ndoctor: healthy\n' : '\ndoctor: required checks failed\n');
  return ok ? 0 : 1;
}
