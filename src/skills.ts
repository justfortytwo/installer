// skills.ts — copy the Claude Code skills that ship in @justfortytwo/persona
// into the project's `.claude/skills/`.
//
// These are MACHINE-OWNED runtime assets, not owner context: the scheduler's
// built-in jobs call them by name (daily-briefing, learn-review), so `init`
// and every `update` rewrite them from the installed persona package. That is
// why update may call this even though it never renders persona context.
//
// A file at a target path that fortytwo did not write (no MANAGED_MARKER) is
// the owner's own skill and is left alone, never overwritten. So is a target
// reached through a symlink (e.g. `.claude/skills` linked to a dotfiles repo):
// this runs unattended on update and must never write outside the project.

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { findSiblingDir } from './engine.js';
import type { AgentRuntime } from './agent.js';

/** Present in every skill file fortytwo ships; marks a target as safe to rewrite. */
export const MANAGED_MARKER = 'Managed by fortytwo';

/** The only directory this module writes into per runtime, relative to the project root. */
const SKILLS_OUTPUT_DIRS: Record<AgentRuntime, string> = {
  claude: join('.claude', 'skills'),
  codex: join('.agents', 'skills'),
};

interface SkillEntry { source: string; output: string; outputs?: Partial<Record<AgentRuntime, string>> }

/** Where a skill lands for `runtime`: `outputs.codex`, else the `.claude/skills/` prefix swapped for `.agents/skills/`. */
function skillOutput(entry: SkillEntry, runtime: AgentRuntime): string {
  if (runtime === 'claude') return entry.output;
  return entry.outputs?.codex ?? entry.output.replace(/^\.claude\/skills\//, '.agents/skills/');
}

export interface SkillsResult {
  /** Outputs created or rewritten (relative to the project root). */
  written: string[];
  /** Outputs already identical to the shipped file. */
  unchanged: string[];
  /** Outputs left alone: the existing file was not written by fortytwo, or the path goes through a symlink. */
  foreign: string[];
}

/**
 * Bring the project's shipped skills in line with the installed persona
 * package. A persona that is not installed, or that predates skills (no
 * `skills` in its manifest), is a no-op.
 */
export function reconcileSkills(root: string, personaPackageDir?: string, runtime: AgentRuntime = 'claude'): SkillsResult {
  const result: SkillsResult = { written: [], unchanged: [], foreign: [] };
  const projectRoot = resolve(root);
  const found = personaPackageDir ?? findSiblingDir('@justfortytwo/persona', projectRoot);
  if (!found) return result;
  const pkgDir = resolve(found);

  // No manifest means there is nothing to copy. Update runs this unattended
  // right after installing packages, so a persona without one must not abort it.
  const manifestPath = join(pkgDir, 'manifest.json');
  if (!existsSync(manifestPath)) return result;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { skills?: SkillEntry[] };
  const skillsDir = SKILLS_OUTPUT_DIRS[runtime];
  const outDir = join(projectRoot, skillsDir);

  // Defense-in-depth, same as renderPersona: the manifest ships in the trusted
  // persona package, but a path must never escape its root. Outputs are also
  // confined to the runtime's skills dir, since this runs unattended on every
  // update. Every entry is checked before any file is written.
  const planned = (manifest.skills ?? []).map((entry) => {
    const srcPath = resolve(pkgDir, entry.source);
    if (!srcPath.startsWith(pkgDir + sep)) {
      throw new Error(`reconcileSkills: source path escapes the persona package: ${entry.source}`);
    }
    const output = skillOutput(entry, runtime);
    if (!output.trim()) throw new Error(`reconcileSkills: empty output path for ${entry.source}`);
    const outPath = resolve(projectRoot, output);
    if (!outPath.startsWith(outDir + sep)) {
      throw new Error(`reconcileSkills: output path is outside ${skillsDir}: ${output}`);
    }
    return { srcPath, output, outPath };
  });

  for (const { srcPath, output, outPath } of planned) {
    if (throughSymlink(projectRoot, outPath)) { result.foreign.push(output); continue; }

    const shipped = readFileSync(srcPath, 'utf8');
    if (existsSync(outPath)) {
      const current = readFileSync(outPath, 'utf8');
      if (current === shipped) { result.unchanged.push(output); continue; }
      if (!current.includes(MANAGED_MARKER)) { result.foreign.push(output); continue; }
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, shipped, 'utf8');
    result.written.push(output);
  }
  return result;
}

/**
 * True when any existing component of `target` below `root` is a symbolic
 * link, including the file itself (also a dangling one). The lexical
 * containment check cannot see these: a link inside `.claude/skills` would
 * redirect the write to wherever it points.
 */
export function throughSymlink(root: string, target: string): boolean {
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false; // does not exist yet: nothing below it can be a link
    }
  }
  return false;
}

/** One report line per outcome that the owner should know about ([] when nothing changed). */
export function skillsReport(r: SkillsResult, runtime: AgentRuntime = 'claude'): string[] {
  const lines: string[] = [];
  if (r.written.length > 0) lines.push(`✓ installed ${r.written.length} skill file(s) in ${runtime === 'codex' ? '.agents/skills' : '.claude/skills'}`);
  for (const f of r.foreign) lines.push(`! left ${f} alone (not written by Fortytwo, or behind a symlink); the built-in schedule will use what is there`);
  return lines;
}
