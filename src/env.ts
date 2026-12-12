// env — read settings from .env content and from a project's .env.
//
// Pure parsing plus one fs read, shared by init, the lifecycle commands and
// agent.ts. The CLI never loads .env into process.env, so a command run inside
// the project reads it through readProjectSetting (shell env first, then .env).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The value of `key` in .env content (last assignment wins; surrounding quotes stripped), or undefined. */
export function readEnvValue(content: string, key: string): string | undefined {
  return parseEnvContent(content)[key] || undefined;
}

/** All `KEY=value` assignments in .env content (last wins; surrounding quotes stripped; other lines ignored). */
export function parseEnvContent(content: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) vars[m[1]!] = m[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return vars;
}

/**
 * A runtime setting for a command run inside the project: the shell env wins,
 * else the value `init` saved in `<root>/.env`. The CLI never loads .env into
 * process.env, so without this fallback doctor/forget silently used defaults
 * (e.g. localhost Ollama) whenever the variable was not exported.
 */
export function readProjectSetting(key: string, root: string = process.cwd()): string | undefined {
  const fromShell = process.env[key]?.trim();
  if (fromShell) return fromShell;
  const envPath = join(root, '.env');
  return existsSync(envPath) ? readEnvValue(readFileSync(envPath, 'utf8'), key) : undefined;
}
