// render.ts — materialize the PERSONA SURFACE.
//
// Two-surface model:
//   1. The npm "engine" (memory MCP, safety gate, channel adapters, embedder) —
//      installed as @justfortytwo/* packages, wired as Claude Code plugins.
//   2. The PERSONA — CLAUDE.md + context/* . This is NOT a plugin. It is per-user,
//      gitignored, and personal. The CLI SCAFFOLDS it by rendering the
//      @justfortytwo/persona package's `templates/` against the user's captured
//      `.fortytwo/identity.json`, guided by that package's manifest.
//
// IDEMPOTENCE CONTRACT: re-rendering must NOT clobber captured fields. A user who
// hand-edits context/SOUL.md after init keeps those edits on the next
// `update`/`enrich` re-render. Strategy: MANAGED outputs are (re)written every
// run; CAPTURED outputs are written only on first render (when absent).

import { readFileSync, writeFileSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Identity, Answers } from './state.js';
import { findSiblingDir } from './engine.js';
import type { AgentRuntime } from './agent.js';
import { MANAGED_MARKER, throughSymlink } from './skills.js';

/** Maps each persona template to an output path + render mode. */
export interface PersonaFile {
  /** Template path, relative to the persona package's templates dir. */
  template: string;
  /** Output path, relative to the project root. */
  output: string;
  /** CAPTURED = write-once (user-owned after); MANAGED = re-render every run. */
  mode: 'captured' | 'managed';
  /** Per-runtime output path override (relative to the project root). */
  outputs?: Partial<Record<AgentRuntime, string>>;
}

/** One persona manifest field (drives `fortytwo init` prompts + answer resolution). */
export interface PersonaManifestField {
  key: string;
  prompt: string;
  type: string;
  required?: boolean;
  default?: unknown;
}

/** The persona package's manifest, resolved for rendering. */
export interface PersonaManifest {
  manifestVersion: number;
  files: PersonaFile[];
  /** The raw field descriptors (for init's prompt + answer resolution). */
  fields: PersonaManifestField[];
  /** Field keys the renderer must have a value for (manifest fields, required=true). */
  requiredVars: string[];
  /** Field keys that are optional (required=false). */
  optionalVars: string[];
  /** Absolute path to the package's `templates/` dir. */
  templatesDir: string;
}

export interface RenderOptions {
  /** Project root that receives CLAUDE.md + context/*. Defaults to cwd. */
  root?: string;
  /** Resolved location of the @justfortytwo/persona package (for loadPersonaManifest). */
  personaPackageDir?: string;
  /** If true, report what WOULD be written without touching disk. */
  dryRun?: boolean;
  /** Injected file map (hermetic/testable; bypasses loadPersonaManifest). */
  files?: PersonaFile[];
  /** Directory the `template` paths are resolved against (hermetic/testable). */
  templatesDir?: string;
  /** Agent runtime the persona is rendered for. Defaults to 'claude'. */
  runtime?: AgentRuntime;
}

export interface RenderResult {
  written: string[];
  skipped: string[]; // captured outputs left untouched because they already exist
  /** Codex boot file (AGENTS.md) left alone: the owner's own, or behind a symlink. Always [] on Claude. */
  foreign: string[];
}

/** The boot file's name on Claude, and its Codex counterpart. */
const CLAUDE_BOOT = 'CLAUDE.md';
const CODEX_BOOT = 'AGENTS.md';

/** True when `path` exists and is a regular file (not a directory, symlink or other). */
function isRegularFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

/** A `{{key}}` reference in a persona template (the key is group 1). */
export const TEMPLATE_VAR = /\{\{\s*([\w.]+)\s*\}\}/g;

/** The distinct answer keys a template references, in order of first use. */
export function templateKeys(template: string): string[] {
  return [...new Set([...template.matchAll(TEMPLATE_VAR)].map((m) => m[1]!))];
}

/**
 * Substitute `{{key}}` references with captured answers (flat, keyed by the
 * persona manifest field keys — snake_case, exactly what templates use).
 *   - string value: inlined as-is.
 *   - list value (array): joined with "\n- " so it slots after a leading "- "
 *     in the template (the markdown bullet convention the templates rely on).
 * Fails LOUDLY on a referenced variable that's missing/null — a half-filled
 * persona (blank owner name, blank agent name) is worse than a clear error at
 * scaffold time. Own-property only: `{{toString}}`/`{{__proto__}}` fail loud,
 * they never resolve a prototype member into the rendered persona.
 */
export function renderTemplate(template: string, answers: Answers): string {
  return template.replace(TEMPLATE_VAR, (_m, key: string) => {
    const has = Object.prototype.hasOwnProperty.call(answers, key);
    const v = has ? (answers as Record<string, unknown>)[key] : undefined;
    if (v === undefined || v === null) {
      throw new Error(`renderTemplate: missing required variable {{${key}}} in identity`);
    }
    return Array.isArray(v) ? v.join('\n- ') : String(v);
  });
}

/**
 * Locate the persona package and read its manifest. With `personaPackageDir`
 * (tests, or an explicitly-resolved path) we read `<dir>/manifest.json`;
 * otherwise we locate `@justfortytwo/persona` in the TARGET PROJECT's
 * node_modules (from `projectRoot`, not from this module: under npx the installer
 * runs from npm's exec cache, a separate tree) so we honor the installed version. The manifest's `files`
 * map drives rendering; `fields` (required flag) gives the required/optional
 * var split; templates live under `<packageDir>/templates`.
 */
export function loadPersonaManifest(personaPackageDir?: string, projectRoot: string = process.cwd()): PersonaManifest {
  let pkgDir: string;
  if (personaPackageDir) {
    pkgDir = resolve(personaPackageDir);
  } else {
    const found = findSiblingDir('@justfortytwo/persona', projectRoot);
    if (!found) {
      throw new Error(
        `@justfortytwo/persona is not installed in ${resolve(projectRoot)} (looked in node_modules up from there). ` +
        'Run `fortytwo init` (it installs the engine) or `npm install @justfortytwo/persona`.',
      );
    }
    pkgDir = found;
  }
  const manifestPath = join(pkgDir, 'manifest.json');
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    manifestVersion?: number;
    files?: PersonaFile[];
    fields?: PersonaManifestField[];
  };
  const fields = raw.fields ?? [];
  return {
    manifestVersion: raw.manifestVersion ?? 1,
    files: raw.files ?? [],
    fields,
    requiredVars: fields.filter((f) => f.required).map((f) => f.key),
    optionalVars: fields.filter((f) => !f.required).map((f) => f.key),
    templatesDir: join(pkgDir, 'templates'),
  };
}

/**
 * Render the whole persona surface. Idempotent and non-clobbering:
 *   - MANAGED outputs: always (re)written from templates.
 *   - CAPTURED outputs: written only if they don't already exist; if present,
 *     left exactly as the user edited them (recorded in `skipped`).
 * The file map + templates dir come from the persona manifest unless injected
 * via opts (hermetic tests).
 */
export function renderPersona(identity: Identity, opts: RenderOptions = {}): RenderResult {
  const root = resolve(opts.root ?? process.cwd());
  let files = opts.files;
  let tplRoot = opts.templatesDir ? resolve(opts.templatesDir) : undefined;
  if (!files || !tplRoot) {
    const manifest = loadPersonaManifest(opts.personaPackageDir, root);
    files = files ?? manifest.files;
    tplRoot = tplRoot ?? resolve(manifest.templatesDir);
  }
  const written: string[] = [];
  const skipped: string[] = [];
  const foreign: string[] = [];
  const runtime = opts.runtime ?? 'claude';
  const outputOf = (f: PersonaFile): string =>
    runtime === 'codex' ? (f.outputs?.codex ?? (f.output === CLAUDE_BOOT ? CODEX_BOOT : f.output)) : f.output;
  // Fail before writing anything: an empty output or the project root itself
  // (writeFileSync would hit the directory), a path outside the project, or, on
  // Codex, two entries on one path (they would silently overwrite each other).
  const projectRoot = resolve(root);
  const seen = new Set<string>();
  for (const f of files) {
    const output = outputOf(f);
    if (!output.trim()) throw new Error(`renderPersona: empty output path for ${f.template}`);
    const p = resolve(projectRoot, output);
    if (p === projectRoot) throw new Error(`renderPersona: output path is the project root: ${output}`);
    if (!p.startsWith(projectRoot + sep)) throw new Error(`renderPersona: output path escapes project root: ${output}`);
    if (runtime === 'codex' && seen.has(p)) throw new Error(`renderPersona: two persona files resolve to the same output: ${output}`);
    seen.add(p);
  }
  const bootPath = resolve(root, CODEX_BOOT);
  for (const f of files) {
    const output = outputOf(f);
    // Defense-in-depth: even though the manifest ships in the trusted persona
    // package, never let an output/template path escape its root via `..`.
    const outPath = resolve(root, output);
    if (outPath !== root && !outPath.startsWith(root + sep)) {
      throw new Error(`renderPersona: output path escapes project root: ${output}`);
    }
    if (f.mode === 'captured' && existsSync(outPath)) {
      skipped.push(output);
      continue;
    }
    // The owner may keep their own AGENTS.md, so the guard keys on the resolved path, whatever entry produced it.
    const isBoot = runtime === 'codex' && outPath === bootPath;
    // `includes` is enough: a file fortytwo wrote always carries the marker; an owner file that quotes it counts as ours (same rule as skills).
    if (isBoot && f.mode === 'managed' && (throughSymlink(root, outPath) ||
        (existsSync(outPath) && !(isRegularFile(outPath) && readFileSync(outPath, 'utf8').includes(MANAGED_MARKER))))) {
      foreign.push(output);
      continue;
    }
    const tplPath = resolve(tplRoot, f.template);
    if (!tplPath.startsWith(tplRoot + sep)) {
      throw new Error(`renderPersona: template path escapes templates dir: ${f.template}`);
    }
    let rendered = renderTemplate(readFileSync(tplPath, 'utf8'), identity.answers);
    // An older persona's boot template has no marker; without it the next render would call our own file foreign.
    if (isBoot && !rendered.includes(MANAGED_MARKER)) rendered += `\n<!-- ${MANAGED_MARKER} -->\n`;
    if (!opts.dryRun) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, rendered, 'utf8');
    }
    written.push(output);
  }
  return { written, skipped, foreign };
}
