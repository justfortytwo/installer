// Additive runtime reconciliation: never renders or writes owner context.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findSiblingDir, loadSibling } from './engine.js';
interface Cursor { database: string; position: number }
interface Handle { k: { destroy(): Promise<void> }; raw: { close(): void } }
interface Memory {
  openDb(path: string): Handle;
  runMigrations(k: unknown): Promise<void>;
  memoryHead(h: Handle): Cursor;
}
interface Persona { initialize(root: string, head: Cursor): void }
interface Scheduler {
  // The jobs table (migration 004_jobs) is the scheduler's; older schedulers left it to memory.
  runSchedulerMigrations?(k: unknown): Promise<void>;
  seedOneiros(h: Handle, now: string, next: (cron: string, now: string) => string): void;
  recurrenceNext(cron: string, now: string): string;
  listActive?(h: Handle): Array<{ id: number; kind: string }>;
  cancel?(h: Handle, id: number, opts?: { kinds?: readonly string[] }): { ok: boolean; reason?: string };
}

const ONEIROS_KIND = 'persona.oneiros';
const checkpointPath = (root: string): string => join(root, '.fortytwo', 'oneiros', 'checkpoint.json');
const disabledPath = (root: string): string => `${checkpointPath(root)}.disabled`;
export async function reconcileOneiros(root: string, dbPath: string): Promise<void> {
  // Respect intentionally partial installs. Installed-but-broken packages fail loud.
  const specs = ['@justfortytwo/persona', '@justfortytwo/memory', '@justfortytwo/scheduler'];
  if (specs.some(s => !findSiblingDir(s,root))) return;
  const persona = await loadSibling<Persona>(specs[0]!,root);
  const memory = await loadSibling<Memory>(specs[1]!,root);
  const scheduler = await loadSibling<Scheduler>(specs[2]!,root);
  if (!persona?.initialize || !memory?.memoryHead || !scheduler?.seedOneiros) throw new Error('Oneiros requires compatible persona, memory and scheduler packages');
  const path = resolve(root,dbPath); mkdirSync(dirname(path),{recursive:true});
  const h = memory.openDb(path);
  try {
    await memory.runMigrations(h.k);
    // seedOneiros writes to the jobs table, so create it before seeding.
    await scheduler.runSchedulerMigrations?.(h.k);
    persona.initialize(root,memory.memoryHead(h));
    scheduler.seedOneiros(h,new Date().toISOString(),scheduler.recurrenceNext);
  } finally { await h.k.destroy(); h.raw.close(); }
}

export interface OneirosSwitch {
  /** The job was cancelled or the checkpoint moved aside by this call. */
  changed: boolean;
  /** Things that kept it from being fully off/on; never thrown. */
  problems: string[];
}

/**
 * Switch Oneiros off (Codex cannot run it isolated): cancel its pending job and
 * move the checkpoint aside. The scheduler daemon re-seeds Oneiros on every
 * start whenever checkpoint.json exists, so cancelling alone would not last.
 * No-op when persona, memory or the scheduler's cancel API is missing.
 */
export async function removeOneiros(root: string, dbPath: string): Promise<OneirosSwitch> {
  const result: OneirosSwitch = { changed: false, problems: [] };
  const specs = ['@justfortytwo/persona', '@justfortytwo/memory', '@justfortytwo/scheduler'];
  if (specs.some((s) => !findSiblingDir(s, root))) return result;
  try {
    const memory = await loadSibling<Memory>(specs[1]!, root);
    const scheduler = await loadSibling<Scheduler>(specs[2]!, root);
    const path = resolve(root, dbPath);
    if (memory && scheduler?.listActive && scheduler.cancel && existsSync(path)) {
      const h = memory.openDb(path);
      try {
        await memory.runMigrations(h.k);
        await scheduler.runSchedulerMigrations?.(h.k);
        for (const job of scheduler.listActive(h).filter((j) => j.kind === ONEIROS_KIND)) {
          const res = scheduler.cancel(h, job.id, { kinds: [ONEIROS_KIND] });
          if (res.ok) result.changed = true;
          else result.problems.push(`Oneiros job ${job.id} was not cancelled (${res.reason ?? 'unknown'}); run the command again`);
        }
      } finally { await h.k.destroy(); h.raw.close(); }
    }
  } catch (e) {
    result.problems.push(`could not cancel the Oneiros job: ${(e as Error).message}`);
  }
  const live = checkpointPath(root);
  if (existsSync(live)) {
    try {
      rmSync(disabledPath(root), { force: true }); // the live checkpoint is the newer one
      renameSync(live, disabledPath(root));
      result.changed = true;
    } catch (e) {
      result.problems.push(`could not move the Oneiros checkpoint aside: ${(e as Error).message}`);
    }
  }
  return result;
}

/** Undo removeOneiros' rename: only when a .disabled exists and no live checkpoint does. True when it moved the file back. */
export function restoreOneirosCheckpoint(root: string): { restored: boolean; problems: string[] } {
  const off = disabledPath(root);
  if (!existsSync(off) || existsSync(checkpointPath(root))) return { restored: false, problems: [] };
  try {
    renameSync(off, checkpointPath(root));
    return { restored: true, problems: [] };
  } catch (e) {
    return { restored: false, problems: [`could not restore the Oneiros checkpoint: ${(e as Error).message}`] };
  }
}
