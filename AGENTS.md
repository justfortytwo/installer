# AGENTS.md — @justfortytwo/installer

## Purpose

`@justfortytwo/installer` is the all-in-one install and lifecycle CLI for **fortytwo**, a personal assistant built around an agent runtime: Claude Code (default) or OpenAI Codex CLI, one per install (`FORTYTWO_RUNTIME`). One entry point (`dist/index.js`) ships as two bins:

- `create-fortytwo` runs `init` when called with no verb.
- `fortytwo <verb>` is used day to day.

The verbs are `init`, `start`, `status`, `stop`, `pair`, `schedules`, `gate`, `runtime`, `doctor`, `update`, `rollback`, `enrich`, `onboard`, `forget` and `unbind` (see README.md for what each does).

The CLI covers both of fortytwo's surfaces:
1. **The npm engine**: the `@justfortytwo/{memory,gate,persona,telegram,scheduler,transcript}` packages.
2. **The scaffolded persona**: the boot file (`CLAUDE.md`, or `AGENTS.md` on Codex) and `context/*`, rendered from the `@justfortytwo/persona` templates against `.fortytwo/identity.json`. This surface is per-user and gitignored. It is not a plugin.

## Layout

```
src/
  index.ts          verb dispatch (resolveVerb/main); runs only when invoked as a bin (realpath guard)
  engine.ts         project-rooted sibling lookup (findSiblingDir) + dynamic import, installed-version lookup,
                    fortytwo.compat reader, minimal semver caret matcher, Ollama + migration probes
  state.ts          .fortytwo/identity.json (answers) + .fortytwo/state.json (version set / rollback ledger)
  agent.ts          AgentRuntime ('claude'|'codex'), FORTYTWO_RUNTIME parsing and resolution (flag, env, saved .env, prompt)
  env.ts            readEnvValue: one value from a project .env
  codex-app-server.ts  client for `codex app-server` (withCodex, codexBin, listHooks, readEffectiveConfig, writeConfigValue, user-config backup); every failure is a CodexUnavailableError
  codex-config.ts   the managed `[mcp_servers.*]` block in .codex/config.toml generated from .mcp.json (syncCodexConfig, mergeCodexConfig, CODEX_MCP_SERVERS)
  codex-trust.ts    trustCodexProject: has Codex trust the project and the exact gate hook, then proves it by re-listing
  render.ts         persona renderer (managed vs captured outputs, idempotent)
  shim.ts           the user-level `fortytwo` launcher (POSIX sh) init installs on PATH
  runtime.ts        foreground supervisor behind `fortytwo start` + .fortytwo/runtime.json ownership
  oneiros.ts        registers persona's nightly oneiros job and its memory checkpoint
  skills.ts         copies persona's shipped skills into .claude/skills (.agents/skills on Codex) (init + update; never overwrites a foreign file)
  surface.ts        applyRuntimeSurface: on Codex writes .codex/config.toml, refreshes the gate hook and has Codex trust the project (init, update, `fortytwo runtime`); no-op on Claude. `gateProblem` says why a wired gate is still OFF; an unreadable .codex/hooks.json is a `!` line and ok:false
  gate-carry.ts     startGateCarry/finishGateCarry: a gate that is on for the runtime being left is switched on for the new one (`fortytwo runtime`, `init --runtime` over an install saved with the other runtime); RUNTIME_LABEL
  agent-check.ts    readRuntimeSafe/invalidRuntimeMessage: FORTYTWO_RUNTIME read without throwing, for doctor/status/start
  codex-probe.ts    probeCodex: the READ-ONLY CodexProbe behind `doctor` on Codex (version, login, trust, MCP servers, gate hooks)
  gate.ts           optional safety gate: the hook entry is the single on/off switch (`.claude/settings.json` on Claude Code, `.codex/hooks.json` on Codex, needs gate >= 1.1.0); policy files come from assets/gate/ and are never overwritten
  schedules.ts      asks which built-in scheduler jobs run; the scheduler owns the list and .fortytwo/schedules.json
  onboard.ts        owner-profile draft: format, validation, diff against identity.json + memory, provenance
  transcript-migration.ts  one-off, idempotent move of chat rows from memory into the transcript
  commands/
    init.ts         answer resolution, .env merge, .mcp.json, engine auto-install, provisioning
    doctor.ts       health checks (DoctorDeps injection); scheduler heartbeat check
    update.ts       update + rollback logic (rollback.ts just re-exports runRollback)
    start.ts, status.ts, stop.ts   thin wrappers over runtime.ts
    pair.ts, unbind.ts, forget.ts
    enrich.ts       `fortytwo enrich`: list empty persona fields by topic, or merge --answers into identity.json; re-render (performEnrich with injected deps)
    onboard.ts      `fortytwo onboard`: confirm-then-save the interview draft (performOnboard with injected deps)
    runtime.ts      `fortytwo runtime [claude|codex]`: show or switch the runtime (refused while `fortytwo start` runs); applyRuntime re-renders the boot file, skills, Codex surface and Oneiros and carries the gate over (performRuntime with injected deps)
    gate.ts         `fortytwo gate [on|off]`: thin command over ../gate.ts (performGate with injected deps)
    schedules.ts    `fortytwo schedules`: list/ask/--set the built-in schedule choice (performSchedules with injected deps)
test/               vitest suites (*.test.ts), incl. e2e.test.ts
  setup-codex-guard.ts   vitest setupFiles entry (vitest.config.ts): CODEX_BIN and CODEX_HOME forced to temp paths for every test file
  global-codex-guard.ts  vitest globalSetup: the run's parent temp dir for those paths, removed when the run ends
  helpers/codex.ts, fixtures/codex-app-server.mjs   fake `codex` launcher + app-server fixture used by every Codex test
  codex-real.test.ts   opt-in against the real codex: `FORTYTWO_REAL_CODEX=1 npx vitest run test/codex-real.test.ts` (skipped by default; needs codex on PATH, no login)
.github/workflows/ci.yml   delegates to justfortytwo/.github node-ci.yml
```

## Commands (from package.json)

- `npm ci`: install dev dependencies (typescript, @types/node, vitest). The package has **no runtime dependencies**.
- `npm run build`: runs `tsc -p tsconfig.json`, compiling `src/` to `dist/` (gitignored).
- `npm test`: runs `vitest run`. `vitest.config.ts` only adds the Codex guard (`test/global-codex-guard.ts`, `test/setup-codex-guard.ts`) (not compiled: `tsconfig.json` includes `src/` only; not shipped: not in `files`). To run one file: `npx vitest run test/doctor.test.ts`.
- `prepublishOnly` runs the build.
- No lint or format script is configured.

Requires Node >= 20 (`engines`). Node 20 or 22 LTS is recommended because memory's `better-sqlite3` ships prebuilt binaries for those versions.

## Testing notes

- `test/e2e.test.ts` and the doctor/forget/pair paths import the **real** sibling packages, for example `@justfortytwo/memory` with its `FakeEmbedder` and a real sqlite DB. These siblings are not declared in `package.json` at all (only in `fortytwo.compat`), so `npm ci` does **not** install them. Locally, those tests need the siblings resolvable through `node_modules`, either installed or linked. In CI, the shared workflow takes `siblings: "gate memory persona telegram scheduler transcript"`; it must list every `fortytwo.compat` package, or e2e `init` runs a real `npm install` in the sandbox that prunes the linked siblings. `linkEngineInto` throws early if one is missing.
- Tests use `mkdtempSync(tmpdir())` sandboxes, and e2e tests `process.chdir` into them. Restore cwd and env in `afterEach`. A test that chdirs into a sandbox and needs real siblings must call `linkEngineInto(dir)` (`test/helpers/engine.ts`), since siblings resolve from the project, not from this repo.
- **Tests never start the real `codex`.** They use the fake launcher (`makeFakeCodex`, `CODEX_BIN`) and a temp `CODEX_HOME`; pass the env through `deps.env`, never mutate the process env without restoring it. Only `test/codex-real.test.ts` uses the real binary, and only with `FORTYTWO_REAL_CODEX` set.
- **Gotcha: tests run with `CODEX_BIN` and `CODEX_HOME` forced to temp paths by `test/setup-codex-guard.ts`; never remove it.** A call that forgets its `deps` then fails with `CodexUnavailableError` instead of reaching the real `codex` and the owner's `~/.codex/config.toml` (this happened once during development). `test/codex-guard.test.ts` proves the guard is active. A test that changes `CODEX_BIN`/`CODEX_HOME` (or `FORTYTWO_RUNTIME`) restores the previous value in `afterEach`, never leaves it deleted. `HOME` is not changed.
- Unit tests target the pure, exported helpers rather than the fs/spawn wrappers. Examples: `resolveAnswers`, `mergeEnvContent`, `buildMcpConfig`, `engineInstallSpecs`, `pickLatestInRange`, `performUpdate`/`performRollback` with injected deps, and `runDoctorChecks(deps)`. Keep new logic in that testable form.

## Code conventions

- ESM with `"module": "NodeNext"` and `verbatimModuleSyntax`. Relative imports use `.js` suffixes, and type-only imports use `import type`.
- `strict` and `noUncheckedIndexedAccess` are on, so handle `undefined` from indexing (e.g. `argv[i]`).
- Style: two-space indent, single quotes, semicolons. Every file opens with an explanatory header comment.
- Commands export `runX(argv): Promise<number>`, where the number is the exit code. Arguments are parsed by hand with no CLI framework.
- Side effects such as npm, ollama and fs go behind injectable `*Deps` interfaces (`DoctorDeps`, `UpdateDeps`, `RollbackDeps`) so they can be tested.
- Commit style: `feat(scope): …`, `fix(scope): …`, `docs: …`, `release: installer X.Y.Z …`.

## Architecture notes and gotchas

- **Engine siblings are undeclared at the npm level.** Reach them only through `loadSibling`/`loadGate`/`loadMemory`/`loadTelegram` in `engine.ts`, which use dynamic import and return `null` if the package is missing. Never add a static import of an `@justfortytwo/*` package, because a partial install must not crash the CLI.
- **`fortytwo.compat` is the only version list.** `init` (auto-install), `doctor` (range cross-check) and `update` (latest-in-range) all read it. The siblings used to be duplicated as optional `peerDependencies`; that was removed because the two lists drifted (`fix(pkg): reconcile peerDependencies with fortytwo.compat`) and because npm validates optional peers against already-installed packages, so upgrading the installer past a sibling's range hard-failed with `ERESOLVE`. Do not re-add `@justfortytwo/*` to `dependencies`/`peerDependencies`; a test enforces this.
- **Siblings resolve from the TARGET PROJECT, never from the installer.** Under `npx create-fortytwo` the installer runs from npm's exec cache (`~/.npm/_npx/<hash>/node_modules`), a separate tree from the project where `init` installs the engine. `findSiblingDir` (engine.ts) walks up `node_modules` from the project root (`process.cwd()`); `loadSibling`, `readInstalledVersion` and `loadPersonaManifest` all go through it, and `loadSibling` imports the resolved ESM entry by file URL. Never use a bare `import(spec)`, `createRequire(import.meta.url)` or `require.resolve` for siblings (the latter also fails on gate/telegram's import-only `exports`). There is deliberately no fallback to the installer's own tree. `test/topology.test.ts` guards this.
- `satisfiesRange` is a deliberately minimal matcher. It handles exact versions and `^` ranges, including npm's 0.x rule. Do not add a semver dependency, and do not use range forms it cannot parse.
- **Shipped skills (`src/skills.ts`):** persona's `manifest.skills` files are machine-owned runtime assets, so `init` AND `update` copy them into `.claude/skills/` (this is not persona rendering; update still never renders `context/*`). Outputs are confined to `.claude/skills`. A target that lacks the `Managed by fortytwo` marker is the owner's own skill: report it, never overwrite it. A persona without `skills` or without a manifest is a no-op.
- **Built-in schedules (`src/schedules.ts`):** the scheduler owns the job list (`RECURRING_DEFS`) and the file format (`readSchedules`/`writeSchedules`, `.fortytwo/schedules.json`); the installer only asks. Interactive init asks per job (Enter keeps the saved choice), `--schedules` decides without asking, and a non-interactive init without the flag writes nothing. An old scheduler without that API is skipped. The file also carries the time zone the built-in times are read in (`timezone`, scheduler >= 1.0.6): `init` saves the owner's zone only when none is saved and it is not UTC, `update` never touches it, `fortytwo schedules --timezone` sets it. On an existing install the choice is changed with `fortytwo schedules`, NOT by re-running `init`: `resolveAnswers` does not read the saved `identity.json`, so a re-run without env/flags prompts for every required field and replaces the saved answers.
- **Render idempotence:** MANAGED outputs are rewritten on every run. CAPTURED outputs are written once and belong to the user afterwards. Never clobber user edits. `render.ts` also guards against path traversal and prototype pollution, so keep those guards.
- **Owner onboarding (`src/onboard.ts`, `commands/onboard.ts`):** persona's `onboarding` skill runs the interview in the agent and only writes `.fortytwo/onboarding/draft.json`; `fortytwo onboard` is the only writer of the result and saves nothing without a TTY confirmation (no `--yes`, on purpose: the draft comes from untrusted fetched/uploaded content). `summary` claims must be `owner_*` fields of the installed persona and merge into `identity.json` `answers` (provenance in `profileProvenance`, which render never reads), then the persona renders as usual (captured files kept). `facts` go to memory tagged `owner-profile`, keyed by `meta.profileKey`; a changed fact supersedes the old row. Diffs are additive (omitted keys are never removed). Test results (`source: test`) are facts only, never summary values. Memory is opened like the MCP server does (`.mcp.json` `fortytwo-memory` env); when it is unavailable the summary still saves and the command exits 1.
- **Enrich (`commands/enrich.ts`):** it does not prompt (the field-by-field TTY prompts and `--all` were removed: about 41 questions in a row). A bare run prints the manifest fields still empty in `identity.json` `answers` (`emptyFields`), grouped by topic (`groupByTopic`: the first persona output, in manifest order, whose template references the key via `templateKeys`; keys no template uses, `owner_email`/`owner_address`, go under "contact (saved in identity.json only)"), then points to the assistant: "help me fill in my profile" runs persona's onboarding interview, and `fortytwo onboard` saves the draft. `--answers <file.json>` fills empty fields only and never replaces a value: `answersFromFile` reports keys that are not persona fields (`unknown`) apart from fields that already have a value (`alreadySet`, pointed to the assistant and `fortytwo onboard`), and a missing or malformed file exits 2 even when nothing is empty. `mergeAnswers` takes only empty manifest fields and fills absent ones with `''`/`[]` so render never sees a hole. No change means no write, but the render always runs (bare run included, like onboard), so a captured file the owner moved aside is regenerated. The split with onboard: onboard saves values the agent DRAFTED from untrusted content (confirmation, provenance, memory facts); enrich `--answers` saves values the owner wrote, so it has no confirmation step and no memory. Both write the same `answers`; changing a value that is already set goes through onboard (which records its `profileProvenance`), never through enrich. Captured files stay as they are: the report names, per changed key, the kept captured files whose template uses it (`templateKeys` over the template source) and never counts "written" files as proof.
- `state.json` writes are atomic (a tmp file, then rename). Rollback is **single-step** (`previous` only) and **manual**; it is never triggered automatically. On Codex with the gate wired, `performRollback` refuses (exit 1, before installing anything) a previous set whose `@justfortytwo/gate` is older than `MIN_CODEX_GATE` (`RollbackDeps.codexGateOn`). Re-recording an identical set must not overwrite `previous`.
- Secrets and `ALLOWED_CHAT_IDS` go only to the gitignored `.env`. `identity.json` holds non-secret answers. Never commit either file, and never prompt for secrets that flags or env can supply.
- `init` and `update` write the `fortytwo-memory` entry in `.mcp.json` (`writeMcpJson`/`buildMcpConfig`). Without transcript it launches `npx -y @justfortytwo/memory`; with `@justfortytwo/transcript` installed it launches `npx -y -p @justfortytwo/memory -p @justfortytwo/transcript fortytwo-memory` and sets `FORTYTWO_MCP_EXTENSIONS`. The entry's env passes `DB_PATH`/`EMBED_MODEL`/`OLLAMA_BASE_URL`; the memory server reads those from there, not from `.env`. Re-wiring keeps every other existing env key (e.g. `EMBED_PROVIDER`, `EMBED_API_KEY`) and an existing `EMBED_MODEL`. A `.mcp.json` that does not parse is reported and never overwritten. When the installed scheduler's package.json has the `fortytwo-scheduler-mcp` bin (`siblingHasBin`), `buildMcpConfig` also writes the `fortytwo-scheduler` entry (`npx -y -p @justfortytwo/scheduler fortytwo-scheduler-mcp`, env `DB_PATH` = memory's, other env keys kept); without the bin it removes only an entry it wrote (`isOwnSchedulerEntry`). `status` (`Job tools`) and `doctor` (`scheduler tools`, warn-only) read it through `readSchedulerTools`/`schedulerToolsProblems`. The shipped gate manifest names the job tools: `list_jobs` and `enqueue_job` are `internal`, `cancel_job` is `irreversible` (owner approval); `doctor` checks for the `enqueue_job` rule (or a wildcard). The defaults are `db/fortytwo.db`, `qwen3-embedding:0.6b` and `http://localhost:11434`.
- `update` installs memory companions (`MEMORY_COMPANIONS`: transcript) that compat declares but the project lacks, whenever memory is installed; other absent siblings stay absent. A failed chat migration is reported (`chat migration skipped: …`) and never aborts `init`/`update`.
- Answer precedence in `resolveAnswers`: answers-file, then `FORTYTWO_*` env, then flags, then the manifest default.
- **CLI availability (`src/shim.ts`, `cliInstallSpec` in init):** `npx` runs the installer from a throwaway cache, so init (1) pins `@justfortytwo/installer@<own version>` into the project with `--save-exact` (skipped when that exact version is already there or under `--no-install`; `FORTYTWO_INSTALLER_SPEC` swaps in a local tarball for dev/CI) and (2) writes one generic launcher into the first writable dir ALREADY on PATH (`~/.local/bin`, `~/bin`, `npm prefix -g`/bin; `FORTYTWO_BIN_DIR` overrides). The launcher carries no version or project path: it walks up to the nearest `.fortytwo/` and execs that project's `node_modules/.bin/fortytwo` from the project root, but only when that `.fortytwo/` and CLI are owned by the current user (`[ -O ]`; blocks code planted by other users in shared ancestors like `/tmp`); keep that check. Never edit shell rc files or PATH; never overwrite a `fortytwo` without the `fortytwo-shim` marker; ignore npm's transient `node_modules/.bin`/`_npx` PATH entries. The installer must stay OUT of `fortytwo.compat` so `update` never moves the CLI (a test enforces this). Tests that run init must set `FORTYTWO_BIN_DIR` to a sandbox.
- **Runtime lifecycle (`start`/`status`/`stop`):** `fortytwo start` is a foreground supervisor only. It spawns each service's own bin (`fortytwo-telegram-bridge`, `fortytwo-scheduler`) with `node`, cwd = project, env = process env > `.env` > `FORTYTWO_ROOT=<project>`, never detached, and never restarts them (Docker/systemd own that). No service logic belongs here. `.fortytwo/runtime.json` (supervisor pid + heartbeat + children) is the only ownership record; it counts as live only with a fresh heartbeat (`RUNTIME_STALE_MS`) and a living pid. `stop` signals only that pid; never add process discovery by name. `pair` refuses to print a code unless Telegram is running under `start` (`--force` overrides). `unbind` removes matching chats from the same bindings db (opened only if it exists, through `loadTelegram`), so revocation needs no restart; it never edits `.env` and only names ids still in `ALLOWED_CHAT_IDS`.
- **Cross-repo path contracts:**
  - `pair` must write to the same bindings DB that the telegram bridge reads: `state/telegram-bindings.db`, or `TELEGRAM_BINDINGS_DB` if set (shell or `.env`). The bridge resolves it against `FORTYTWO_ROOT`, which `start` sets to the project.
  - `doctor` reads `<dirname(DB_PATH)>/scheduler.heartbeat`, which must match `heartbeatPath()` in `../scheduler/src/heartbeat.ts`. Its stale threshold is 90s (3 × the scheduler's 30s poll).
  - If you change a path on one side, change it on the other side too.
- **Doctor, status and start on Codex:** `runDoctorChecks` reads `deps.agentRuntime()`; absent or `claude` returns exactly the Claude checks. On Codex one `deps.codex()` probe (`probeCodex`: `--version`, `login status`, one app-server session for config + hooks; it never writes trust, never calls `writeConfigValue`, never throws) adds `codex`, `codex login`, `codex project trust`, `codex mcp servers` (`fortytwo-memory`, plus `fortytwo-scheduler` only when `.mcp.json` has it), `boot file` (AGENTS.md with `MANAGED_MARKER`), `oneiros` (required failure while `.fortytwo/oneiros/checkpoint.json` exists, else a warn row) and `web search`. `safety gate`: a gate never switched on (no hook in `.codex/hooks.json`, none in `.claude/settings.json`) is a warn row (`off: nothing checks Codex tool calls before they run…`); a gate switched on for Claude Code only is a REQUIRED failure (`the gate is OFF on Codex: it is switched on for Claude Code only; run \`fortytwo gate on\``, plus the note that the `.claude/settings.json` hook applies to Claude Code only), and the Claude `safety gate` row mirrors it when only `.codex/hooks.json` has the hook (`DoctorDeps.codexGateWired`; without a `.codex/hooks.json` gate hook the Claude row is unchanged); an unreadable hooks file fails; a wired gate whose installed `@justfortytwo/gate` is older than 1.1.0 (`GateState.version`, Codex only) fails with `the gate is OFF: @justfortytwo/gate <v> does not support Codex (needs >= 1.1.0); run \`fortytwo update\``; it becomes REQUIRED when the gate is wired: exactly one hook Codex lists from this project's `.codex/hooks.json` naming `gate-hook`, command === `expectedCodexGateHook(root).command`, PreToolUse, `trusted`, enabled, no hook errors, not `stale`; otherwise `the gate is OFF: …; run \`fortytwo gate on\``, because Codex silently ignores a hook it does not trust. The runtime is read typed (`readRuntimeSafe`: `runtime`, `invalid` or `unreadable`): an invalid `FORTYTWO_RUNTIME` is a required `runtime` failure (the rest runs as Claude), and an unreadable `.env` is reported as `cannot read .env: …` instead of being mistaken for the default (and `defaultDoctorDeps` falls back to the defaults for its other settings instead of throwing, so `doctor` and `status` still run); `start` refuses both. The probe is read-only: one app-server session plus two short spawns (`--version`, `login status`) run in parallel and killed on timeout. `status` shows `Runtime    invalid ("x")` and `start` refuses with exit 1. `planServices(root, env, specs, runtime)` on Codex skips a service whose package.json lacks `"fortytwo": { "runtimes": [..., "codex"] }` (missing/unparseable = claude only); the skip reason is `<pkg> does not support the codex runtime yet (needs a later Fortytwo release)`. Compat pins telegram and scheduler to versions without that field, so with 1.4.0 `start` on Codex has nothing to run and exits 1; on Claude the field is never read. Because of that, `init` on Codex ends with `Fortytwo is ready for Codex: open Codex in this folder. \`fortytwo start\` has nothing to run on Codex in this release (…)` and `fortytwo runtime codex` with `Open Codex in this folder. …` instead of "Start it with"/"Restart Fortytwo to apply" whenever `codexStartsNothing(root)` (runtime.ts, the same plan `start` makes) is true; the Claude lines are unchanged. `start` on Codex with nothing runnable exits 1 with `nothing to start on the codex runtime yet`. Tests reaching the default probe must set `CODEX_BIN` to the fake launcher and `CODEX_HOME` to a temp dir.
- **Codex surface (`surface.ts`, `codex-*.ts`):**
  - Trust goes through `codex app-server` (`config/value/write`), never by editing `~/.codex/config.toml`; before the first write of each run that writes, the user config is copied to `config.toml.fortytwo-backup-<time>` (`-1`, `-2`… when that name exists), unless the newest backup is byte-identical to it, which is then reported as this run's backup; a backup is never overwritten.
  - Project trust is opt-in: `trustCodexProject(..., { writeProjectTrust: true })`. `init`, `fortytwo runtime codex` and `gate on` pass it; `update` never does (it only re-trusts the gate hook of an already trusted project, and says what to run otherwise).
  - Trust is by exact hook: only the command `expectedCodexGateHook(root)` from this project's `.codex/hooks.json`, on PreToolUse. A look-alike in that file fails the call; look-alikes from other config layers are ignored. A changed command is untrusted again to Codex.
  - The managed block is always last in `.codex/config.toml`, between `BLOCK_START` and `BLOCK_END`; owner text outside it is kept, CRLF is kept, and layouts the block would break (a `fortytwo-*` server defined outside it, keys after it without a table header) are refused with a line number. Only `CODEX_MCP_SERVERS` (`fortytwo-memory`, `fortytwo-scheduler`) are copied from `.mcp.json`, with `default_tools_approval_mode = "approve"`, so do not widen that list by name pattern. `.mcp.json` stays the source of truth; the file can hold the same secrets (the installer adds no `.gitignore` entry for `.codex/`).
  - Oneiros is off on Codex: `removeOneiros` (oneiros.ts) cancels its job and renames `.fortytwo/oneiros/checkpoint.json` to `.disabled`, because the scheduler daemon re-seeds Oneiros on every start whenever the checkpoint file exists. `fortytwo runtime claude` renames it back and re-registers the job, only when a `.disabled` file existed.
  - `.codex/config.toml` is created 0600; an existing file keeps its mode. The user-config backup is made only if that file exists. Switching to Claude leaves `.codex/`, `AGENTS.md`, `.agents/skills` and the trust entries behind.
  - Errors about `.codex/config.toml` name the line number and the key (`lineKey`), never the line's text, and an unparseable `.codex/hooks.json` is reported without the parser's message: both can quote a secret.
  - The gate across a switch: `fortytwo runtime <x>` (and `init --runtime <x>` over an install whose saved runtime differs) switches the gate on for `x` when it is wired for the runtime being left and not for `x`, before the surface step (so on Codex the exact hook gets trusted), and prints `✓ safety gate carried over to <Claude Code|Codex>`; when it cannot (gate older than 1.1.0, hooks file unreadable, trust fails) it prints `! the safety gate was on for <old>; it is OFF on <x>: <reason>. Run \`fortytwo gate on\`.` and exits 1. The old runtime's hook file is left as it is; `fortytwo gate off` therefore removes the hook for both runtimes (`GateDeps.disableOther`, each file with its own recogniser and the never-overwrite-an-unparseable-file rule; an unreadable other file is a `!` line and exit 1, the current hook is still removed; `✓ also removed the gate hook for <runtime>` only when one was removed). `fortytwo runtime <x>` with the runtime already `x` retries a failed carry-over (it is measured against the other runtime). `fortytwo runtime <x>` refuses (exit 1, nothing written) while `liveRuntime(root)` is set; showing the runtime still works.
  - A service runs on Codex only when its package.json declares `"fortytwo": { "runtimes": [..., "codex"] }` (`planServices`).
- `doctor` checks fail as **required** or as warn-only. Ollama/embedder and the scheduler daemon are warn-only. It asserts the gate's `POLICY_SCHEMA_VERSION` and memory's `MEMORY_TOOL_CONTRACT_VERSION`.
- Some docs are stale. The header comment in `src/index.ts` still says update/rollback/forget "await publish", but they are wired. The README's list of auto-installed packages leaves out `scheduler`, which is now in `fortytwo.compat`. Treat code and `package.json` as the source of truth.

## Sibling repos (`../`)

Each is a separate git repo under the `justfortytwo` org:
- `gate`: the PreToolUse safety gate.
- `memory`: the memory MCP server, DB migrations and embedder.
- `persona`: `templates/` and `manifest.json`, consumed by `render.ts`.
- `telegram`: the channel adapter and bindings store.
- `scheduler`: the `fortytwo-scheduler` daemon and its heartbeat. It also owns the `jobs` table and the job API (`listActive`, `enqueue`, ...): code that opens the DB runs memory's `runMigrations` and then the scheduler's `runSchedulerMigrations` (init's `provision`, `reconcileOneiros`) before touching jobs.
- `transcript`: the chat transcript store and memory MCP extension; chat moves here from memory.

The workspace also contains `docs`, `marketplace`, `runner`, `salience` and `website`. The installer does not reference them directly.

Only edit this repo unless the task explicitly spans siblings.

## fortytwo project context

This repository is part of **fortytwo**, a local-first personal-assistant spine built around existing agent runtimes and tool ecosystems.

The umbrella project is **fortytwo**. It is not intended to replace Claude Code, Codex, MCP servers, plugins, skills, or other agent runtimes. The project provides the durable personal-assistant infrastructure around them: memory, lifecycle, scheduling, channels, optional policy enforcement, and related supporting components.

Claude Code is currently the primary/reference runtime, but the architecture should avoid unnecessary coupling to a specific model provider. In particular, components should remain usable when Claude Code itself is configured against alternative compatible model providers.

The main bootstrap and lifecycle entry point is the **installer** repository (`justfortytwo/installer`).

### Canonical project locations

- Website: `forty-two.it`
- GitHub organization: `github.com/justfortytwo`
- Architecture/design documentation: `justfortytwo/docs`

### Repositories

The fortytwo project is intentionally split into small, focused repositories.

- **`justfortytwo/installer`**
  Main installer and lifecycle CLI (`create-fortytwo` / `fortytwo`). This is the primary bootstrap entry point for assembling a fortytwo installation.

- **`justfortytwo/runner`**
  Thin Claude Code process/session runtime. Owns process lifecycle and stream transport, including one-shot runs and persistent interactive sessions. It must not become an agent framework.

- **`justfortytwo/memory`**
  Durable semantic-memory MCP server backed by local storage and retrieval infrastructure.

- **`justfortytwo/scheduler`**
  Durable scheduling and proactive job execution. Owns *when* work should happen, not how the agent reasons about or performs that work.

- **`justfortytwo/telegram`**
  Telegram transport/channel adapter. Owns Telegram identity, pairing, message transport, attachment handling, and mapping chats to live agent sessions. It should delegate agent process lifecycle to `runner`.

- **`justfortytwo/persona`**
  Persona and context templates rendered by the installer into an individual fortytwo installation.

- **`justfortytwo/gate`**
  Optional external safety/policy enforcement layer for tool execution and approvals. Keep this separate from the agent runtime's own reasoning and permissions.

- **`justfortytwo/salience`**
  Optional model-driven salience extraction used to enrich durable memory.

- **`justfortytwo/marketplace`**
  Claude Code plugin marketplace and umbrella plugin used as a distribution surface for fortytwo components.

- **`justfortytwo/docs`**
  Cross-repository architecture, design, contracts, and project documentation.

- **`justfortytwo/website`**
  Public website for the project, served as `forty-two.it`.

- **`justfortytwo/.github`**
  GitHub organization metadata and shared organization-level project information.

### Cross-repository architecture

When changing one repository, treat the sibling repositories as parts of the same system.

The intended high-level ownership is:

```text
channels / scheduler
        |
        v
      runner
        |
        v
   agent runtime
  (Claude Code today)
        |
        +---- MCPs / plugins / skills / tools
        |
        +---- fortytwo memory

optional surrounding components:
- gate
- salience

bootstrap / distribution / documentation:
- installer
- persona
- marketplace
- docs
- website
```

A useful rule when deciding where code belongs:

> fortytwo should add continuity and infrastructure around an existing agent, not reimplement capabilities already owned by the agent runtime or its MCP/plugin ecosystem.

Examples:

- agent reasoning, planning, subagents, tools, MCP orchestration, and plugins belong to the agent runtime;
- Claude process/session lifecycle belongs to `runner`;
- durable memory belongs to `memory`;
- durable time and scheduled execution belong to `scheduler`;
- Telegram transport and Telegram identity belong to `telegram`;
- installation and lifecycle management belong to `installer`;
- browser automation should normally come from an existing MCP/plugin rather than a fortytwo-specific browser implementation.

Before introducing a new abstraction, check the relevant sibling repositories and the agent runtime's existing capabilities to avoid duplicating functionality elsewhere in the fortytwo stack.

<!-- openwolf:begin -->
# OpenWolf

This project uses OpenWolf for context management. Read and follow .wolf/OPENWOLF.md at session start. Check .wolf/cerebrum.md before generating code. Grep .wolf/anatomy.md for a file's path before reading it (never read the whole index).
<!-- openwolf:end -->
