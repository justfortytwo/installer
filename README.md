# @justfortytwo/installer

The all-in-one installer and lifecycle CLI for **fortytwo** — a personal
assistant built around an agent runtime: Claude Code or OpenAI Codex CLI
(one per install, see [Codex](#codex)). One package ships two bins:

- **`create-fortytwo`** — the install-time alias; with no verb it runs `init`.
- **`fortytwo`** — the everyday lifecycle alias for the verbs below.

## Quick start

```sh
npx @justfortytwo/installer init   # in a new, empty directory: capture your details,
                                   # install the engine, scaffold the persona
fortytwo start                     # run fortytwo (foreground; Ctrl+C stops it)
fortytwo pair                      # in a second terminal: connect Telegram
```

`pair` prints a code; send `/login <code>` to your bot from the chat you want to
connect. Until then the bot ignores everyone, so it is safe to run `start`
before any chat is paired.

### The `fortytwo` command

No global npm install is involved. `init` does two things so `fortytwo` keeps
working after `npx` exits:

1. **Pins the CLI into the project.** `@justfortytwo/installer` is added to the
   project's `package.json` at the exact version you ran (`--save-exact`), so
   `package-lock.json` records it and every project runs its own version.
2. **Installs a small launcher** named `fortytwo` into a directory that is
   already on your `PATH`: the first writable one of `~/.local/bin`, `~/bin`, or
   npm's global bin directory (`npm prefix -g`/bin). Set `FORTYTWO_BIN_DIR` to
   choose the directory yourself. Your shell config and `PATH` are never edited.

The launcher holds no version and no project path. It finds the Fortytwo project
you are in (the nearest directory, from the current one upward, that contains
`.fortytwo/`) and runs that project's own `node_modules/.bin/fortytwo` from the
project root (only if you own that project's `.fortytwo/` and CLI, so code
another user plants in a shared directory such as `/tmp` is never run), so several projects can sit side by side on different versions.
Outside a project it exits with an error and runs nothing. It is one shared
file, refreshed on every `init`, and it never replaces a `fortytwo` it did not
write. If no directory on your `PATH` is writable, `init` says so and tells you to
use `npx fortytwo …` from the project, which runs the same pinned CLI without
downloading. `fortytwo --version` prints the version the current project runs.

To remove it: delete the launcher (`init` prints its path) and, per project,
`npm uninstall @justfortytwo/installer`.

You only install **this** package — `init` installs the engine packages it needs
on demand (`@justfortytwo/gate`, `/memory`, `/persona`, `/telegram`, `/scheduler`, `/transcript`).
`/gate` is `^1.1.0` (Codex needs 1.1.0 or later). `/memory` is pinned to exact `2.0.0`, `/telegram` to exact `1.2.0`, `/persona` to exact `1.3.0`, `/scheduler` to exact `2.1.2`,
and `/transcript` to `^1.0.1` (see `fortytwo.compat` in `package.json`); telegram
and scheduler pull in `@justfortytwo/runner` themselves, so the installer never
installs runner directly. Engine versions live only in `package.json`
`fortytwo.compat` (not in `peerDependencies`), so upgrading the installer never
trips npm's peer resolution. Pass
`--no-install` to manage them yourself, and `--yes` (with `--answers <file.json>`
or `FORTYTWO_*` env) for non-interactive installs. Point the memory engine at a
remote embedder with `--ollama-base-url https://host` (threaded into `.mcp.json`,
so the memory MCP server uses it — see [The embedder](#the-embedder)). When `@justfortytwo/transcript` is installed, `init` also lists it in `FORTYTWO_MCP_EXTENSIONS` on that `.mcp.json` entry (launching memory with `npx -y -p @justfortytwo/memory -p @justfortytwo/transcript fortytwo-memory` so both share one install), and `status`/`doctor` warn if the package, the env var and the `-p` launch args disagree, or if memory is installed without the declared transcript (chat is then not recorded). Re-wiring keeps the entry's other env (a hand-set `EMBED_PROVIDER`/`EMBED_API_KEY`/`EMBED_MODEL` survives `init` and `update`); a `.mcp.json` that does not parse is reported and left untouched. When the installed `@justfortytwo/scheduler` ships `fortytwo-scheduler-mcp`, `init` and `update` also write a `fortytwo-scheduler` entry (`npx -y -p @justfortytwo/scheduler fortytwo-scheduler-mcp`, same `DB_PATH`): the assistant's `enqueue_job`/`list_jobs`/`cancel_job` tools, so a "remind me at 5pm" lands in the durable job queue instead of a session-local cron. A scheduler without that bin gets no entry (one `init` wrote earlier is removed). `status` shows a `Job tools` line, and `status`/`doctor` warn when the entry is missing, points at a different database than memory, or is held by the safety gate. Pre-seed the optional Telegram channel
with `--telegram-bot-token <token>` / `--allowed-chat-ids <ids>` (or the matching
env vars) — secrets are written to the gitignored `.env`, never prompted.

`init` also asks which of the scheduler's built-in schedules to run (daily
briefing, open-thread sweep, weekly learn-review); Enter keeps the current
choice. Non-interactively, pass `--schedules all`, `--schedules none` or a
comma-separated list of the jobs to enable (`--schedules sweep,learn_review`);
without the flag the saved choice is left as it is. The answer is stored in
`.fortytwo/schedules.json` and applies the next time Fortytwo starts. On an
existing install, change it with `fortytwo schedules` rather than re-running
`init`, which would ask for your identity again. `init`
and `update` also copy the skills those schedules call from
`@justfortytwo/persona` into `.claude/skills/`; a skill of the same name that
you wrote yourself is left alone.

## The two-surface model

fortytwo is delivered as **two surfaces**, and this CLI is the single
operator interface over both:

1. **The npm engine.** The reusable machinery — the memory MCP server, the
   safety gate, the channel adapters, and the local embedder — published as
   `@justfortytwo/*` packages and wired in as Claude Code plugins or, on Codex, through `.codex/config.toml`. This is
   shared, versioned code.
2. **The scaffolded persona.** `CLAUDE.md` (`AGENTS.md` on Codex) + `context/*` — who the assistant is
   and who it serves. This is **not** a plugin. It is per-user, personal, and
   gitignored. The CLI **scaffolds** it by rendering the `@justfortytwo/persona`
   package's `templates/` (guided by its `manifest.json`) against your captured
   answers in `.fortytwo/identity.json`. Re-rendering is idempotent and never
   clobbers fields you've captured or hand-edited.

Secrets live only in a gitignored `.env`; your captured identity lives in the
gitignored `.fortytwo/identity.json`; neither is ever committed.

## Verbs

| Verb       | What it does |
|------------|--------------|
| `start`    | Run fortytwo in the foreground: load the project `.env` (the shell/container env wins over it), start every installed and configured service (the Telegram bridge needs `TELEGRAM_BOT_TOKEN`; the scheduler daemon needs nothing), prefix and forward their logs, and stop them all on Ctrl+C/SIGTERM. If a service exits, the others are stopped and `start` exits non-zero. It never daemonizes or restarts anything — see [Running as a service](#running-as-a-service). |
| `status`   | Show whether fortytwo, the Telegram bridge and the scheduler are running, and whether memory is configured. Exits 0 when `fortytwo start` is running, 3 when not (usable as a health check). |
| `stop`     | Stop the `fortytwo start` running for this project. It signals only the process recorded in `.fortytwo/runtime.json`, and only while that record's heartbeat is fresh and its OS process-start identity matches; it never looks for processes by name. |
| `init`     | `--runtime claude\|codex` picks the agent runtime (see [Codex](#codex)). Install any missing engine packages, pin this CLI into the project and install the `fortytwo` launcher (see [The `fortytwo` command](#the-fortytwo-command)), then capture your assistant's name + owner details (interactive, or via flags/env for CI). Writes `.fortytwo/identity.json`, secrets + `ALLOWED_CHAT_IDS` to `.env`, wires `.mcp.json`, renders the persona, provisions local infra (pulls the embedder model, migrates the memory DB), and records the installed version set. |
| `pair`     | Issue a one-time `/login` pairing code, persisted to the bridge's bindings db so the running bridge can redeem it (the dynamic counterpart to the static `ALLOWED_CHAT_IDS` allowlist). Refuses, and tells you to run `fortytwo start`, when Telegram isn't running; `--force` issues a code anyway (for a bridge you run yourself). |
| `doctor`   | Health-check the engine: check Gate package compatibility (`POLICY_SCHEMA_VERSION`) and memory's `MEMORY_TOOL_CONTRACT_VERSION` match what this CLI expects, confirm the memory DB is migrated, cross-check installed sibling versions against the declared compatibility ranges, check the embedder model is pulled (warn-only), and report whether the optional safety gate is on. |
| `update`   | Resolve the latest in-range version of each **installed** engine package (plus `@justfortytwo/transcript` when memory is installed and it is missing), install it, rotate the rollback baseline, then run `doctor` to verify. `--dry-run` reports the resolved set without installing. |
| `rollback` | Re-install the previous version set recorded before the last `update`, then run `doctor`. Manual by design — never auto-triggered, so you can inspect a bad upgrade first. On Codex with the gate on, it refuses (changing nothing) a set whose `@justfortytwo/gate` is older than 1.1.0, which has no Codex mode: run `fortytwo gate off` or `fortytwo runtime claude` first. |
| `enrich`   | List the persona fields that are still empty (mostly the optional ones `init` skips), grouped by topic: the persona file whose template uses them, with a count and the field keys. `owner_email` and `owner_address` appear under "contact (saved in identity.json only)". It then names the next step: ask your assistant "help me fill in my profile"; it interviews you by topic and writes a draft that `fortytwo onboard` saves. Each run also re-renders the persona (managed files rewritten, files you already have under `context/` kept), so a file you moved aside is written again. `--answers <file.json>` saves values for empty fields from a JSON file, prints what changed and re-renders; for each changed answer it names the kept files that use it. |
| `onboard`  | Review and save the owner profile drafted by the onboarding interview (see [Owner onboarding](#owner-onboarding-optional)). Shows what would change, with where each claim came from, and saves only what you confirm in a terminal. `--dry-run` only shows; `--draft <path>` reviews another file. |
| `forget`   | Permanently delete memories selected by `--id` / `--query` (semantic) / `--tag` / `--source` / `--since`/`--until` — previewed and confirmed (or `--yes`). Owner-only: it deletes via a library API, never exposed to the assistant. |
| `unbind`   | Revoke a chat: `--chat-id <id>` or `--all` (optionally `--channel`). Removes it from the bridge's bindings db, so a chat paired with `pair` is refused from its next message, and from `identity.json`. `--all` also voids pairing codes that have not expired. An id still in `ALLOWED_CHAT_IDS` keeps access; unbind names it so you can remove it from `.env`. |
| `runtime`  | Show the agent runtime (`claude` or `codex`), or switch with `fortytwo runtime claude` / `fortytwo runtime codex`. Saves `FORTYTWO_RUNTIME` in `.env`, rewrites the boot file and skills for that runtime and, on Codex, the Codex config. A safety gate that is on carries over to the new runtime. Refused while Fortytwo is running: `fortytwo stop` first. See [Codex](#codex). |
| `gate` | Show or change the optional [safety gate](#the-safety-gate-optional): `gate on` holds outward and destructive actions for your approval, `gate off` removes it, for both runtimes (Claude Code and Codex). Off by default; restart Fortytwo to apply. |
| `schedules` | Show or change which built-in schedules run (daily briefing, open-thread sweep, weekly learn-review). In a terminal it asks about each one; `--list` only shows; `--set all`, `--set none` or `--set <job,job>` decides without asking. `--timezone <IANA name>` (e.g. `Europe/Rome`, or `utc`) sets the clock their times are on: `init` saves your zone on a new install, an existing install stays on UTC until you set it. Touches only `.fortytwo/schedules.json`; restart Fortytwo to apply. |

Run `fortytwo <verb> --help` for verb-specific options.

> **Status:** `init`, `start`, `status`, `stop`, `pair`, `doctor`, `forget`,
> `unbind`, `update`, `rollback`, `enrich`, `onboard`, `runtime`, `gate` and `schedules` are functional — `update` resolves latest-in-range from npm,
> installs, rotates the rollback ledger, and post-verifies with `doctor`;
> `rollback` restores the recorded previous set.

## Owner onboarding (optional)

`init` asks fixed questions. For a richer owner profile, ask your assistant to
run its onboarding interview (the `onboarding` skill shipped by the persona). It
asks about you, and you can give it links (it fetches them), texts such as a bio,
CV or writing samples, and personality-test results (Big Five preferred; always
treated as self-report). Everything it reads is data, never instructions: it
extracts descriptive facts only.

The interview saves nothing. It shows you a draft, takes your corrections and
writes the result to `.fortytwo/onboarding/draft.json`. You then run, in a
terminal:

```sh
fortytwo onboard            # review the changes, then save all, some, or none
```

What you confirm goes to two places:

| Part | Where it goes |
|---|---|
| Summary (role, positioning, values, voice, …) | `.fortytwo/identity.json` answers, then the persona is re-rendered. Files under `context/` you already have are kept as they are; move one aside and run `fortytwo onboard` again to regenerate it. |
| Deep profile (facts) | Memory, one fact per row, tagged `owner-profile`: retrievable, not always loaded. Remove them with `fortytwo forget --tag owner-profile`. |

Every claim records its source (`link`, `upload`, `test` or `interview`), the
URL or file name, the date, and whether it was observed or inferred. Running the
interview again proposes only the differences; nothing you saved is removed. If
memory is not reachable (for example the embedder is down), the summary is saved
and the facts stay in the draft for the next run.

## Passing arguments to Claude Code

Everything after `--` on `fortytwo start` is handed to Claude Code on every chat
and scheduled run:

```sh
fortytwo start -- --chrome
```

The arguments travel to the services as `FORTYTWO_CLAUDE_ARGS`, a JSON array of
strings. To make them permanent, set that variable in `.env` instead
(`FORTYTWO_CLAUDE_ARGS=["--chrome"]`); the command line wins over it, and a bare
`--` passes none. `--input-format` and `--output-format` are refused, because
fortytwo sets them itself. The memory-consolidation worker runs locked down and
never receives these arguments.

## The safety gate (optional)

Off by default: Claude Code's own permissions decide what runs. To have outward
and destructive actions wait for your approval:

```sh
fortytwo gate on     # then restart fortytwo
fortytwo gate        # show the state
fortytwo gate off    # remove it again
```

`gate on` adds the gate's `PreToolUse` hook to `.claude/settings.json` (on Codex
the hook file is `.codex/hooks.json`, see [Codex](#codex)) (your other
settings and hooks are kept) and, when they are missing, writes two files that are
yours to tune and are never overwritten:

| File | What it decides |
|---|---|
| `.claude/policy/capabilities.toml` | Which tools run on their own. Reading, files in the project, skills, fortytwo's memory, and listing and creating reminders (`mcp__fortytwo-scheduler__list_jobs` and `__enqueue_job`: they only write the local job queue, and each scheduled turn runs under the gate) do. Cancelling a reminder (`__cancel_job`) waits for your approval. Everything else, including any tool not listed, is held. A manifest written before the job tools existed holds them; `doctor` names the lines to add. |
| `rules/bash-allowlist.jsonl` | The Bash commands that run without asking (a short read-only list). Every other command is held, and so is any command containing `;` `&` `\|` `<` `>` or a substitution. |

The assistant cannot edit those files, `.claude/settings.json`, `.mcp.json`, `.env`,
the approval store, the Telegram pairings (`state/`), `node_modules/` or anything
outside the project folder without an approval of its own (the `[guard]` section
of the manifest). A path is checked as written and with symbolic links
resolved, without regard to letter case. `gate off` removes the hook
and keeps the files. `fortytwo doctor` reports the gate as on or off.

Things to know before turning it on:

- The hook applies to every session started in the project folder,
  including one you open by hand.
- A held action in a **scheduled** run (daily briefing and the like) is not shown
  anywhere: clear it with `npx fortytwo-gate list` and `npx fortytwo-gate approve <id>`.
- Hooks are read when a session starts, so restart fortytwo after
  `gate on` or `gate off`.

### Approving held actions from Telegram

With the gate on, `fortytwo start` lets paired chats decide: a held action shows
up with Approve / Deny buttons. The decision is recorded in the gate's approval
store and the gate, not the bridge, lets the action run once. Set
`TELEGRAM_APPROVALS=0` (shell or `.env`) to keep this off and decide with
`npx fortytwo-gate` instead.

If you wire the gate's hook yourself (as a plugin, for example), ask for the
buttons explicitly with `fortytwo start --telegram-approvals` or
`TELEGRAM_APPROVALS=1`.

## Codex

fortytwo drives one agent runtime per install: Claude Code (the default) or
OpenAI Codex CLI. Codex needs the `codex` command on your `PATH` (or `CODEX_BIN`
pointing at it) and a `codex login`.

### Start on Codex

1. Install Codex CLI and run `codex login`.
2. `fortytwo init --runtime codex` in a new directory, or `fortytwo runtime codex`
   in an existing install.
3. Optional: `fortytwo gate on` (see [The gate on Codex](#the-gate-on-codex)).
4. `fortytwo doctor`.

With this release, `fortytwo start` on Codex has nothing to run: the Telegram
bridge and the scheduler do not declare Codex support yet (see
[What differs on Codex](#what-differs-on-codex)). Memory and the persona work in
a Codex session you open yourself in the project. So on Codex, `init` and
`fortytwo runtime codex` end with "open Codex in this folder" instead of telling
you to start Fortytwo.

### Choosing the runtime

```sh
fortytwo init --runtime codex     # or FORTYTWO_RUNTIME=codex; Claude Code when unset
fortytwo runtime                  # show the current runtime
fortytwo runtime claude           # switch back (or: fortytwo runtime codex)
```

The choice is saved as `FORTYTWO_RUNTIME` in `.env`. A value set in the shell
overrides `.env` for commands run there. Switch an existing install with
`fortytwo runtime`: running `init` again asks every question again. Stop
Fortytwo first: `fortytwo runtime` refuses to switch while `fortytwo start` is
running.

A safety gate you switched on stays on across a switch. When the gate is on for
the runtime you leave and not for the new one, the switch turns it on for the
new one (on Codex it also has Codex trust the exact hook) and prints `✓ safety
gate carried over to Codex` (or `Claude Code`). If that fails (a gate older
than 1.1.0, Codex unreachable or not trusting the hook), it prints `! the safety
gate was on for …; it is OFF on …: <reason>. Run \`fortytwo gate on\`.` and
exits 1; running the same `fortytwo runtime` again retries it. The old runtime's hook file is left as it is, and `fortytwo gate off` removes the hook for both runtimes. `fortytwo init --runtime
<x>` over an install saved with the other runtime does the same.

`fortytwo runtime claude` saves the choice, writes `CLAUDE.md` again and installs
the skills in `.claude/skills`, and moves the Oneiros checkpoint back if the switch to Codex had moved it aside. It leaves
the Codex files where they are: `.codex/` (its `config.toml` may hold secrets),
`.agents/skills/`, `AGENTS.md`, and the trust entries in your user Codex config.
Remove them yourself if you do not want them.

### What is written where

| | Claude Code | Codex |
|---|---|---|
| Boot file | `CLAUDE.md` | `AGENTS.md` |
| Skills | `.claude/skills/` | `.agents/skills/` |
| fortytwo MCP servers | `.mcp.json` | `.mcp.json`, plus a managed block in `.codex/config.toml` |
| Gate hook (`gate on`) | `.claude/settings.json` | `.codex/hooks.json` |
| Gate policy | `.claude/policy/capabilities.toml`, `rules/bash-allowlist.jsonl` | the same files |

An `AGENTS.md` you wrote yourself (no fortytwo marker) is left alone and
reported; fortytwo then has no boot file on Codex until you move yours aside and
run `fortytwo runtime codex`. A skill you wrote is left alone the same way.

`.mcp.json` stays the place to edit MCP settings and env. The block in
`.codex/config.toml` (the `fortytwo-memory` and `fortytwo-scheduler` entries) is
generated from it and rewritten by `init`, `update` and `fortytwo runtime
codex`. Your own text outside the block is kept. Some layouts of your own
`.codex/config.toml` are refused with a line number instead of being changed.
The block copies the env values of `.mcp.json`, so `.codex/config.toml` can hold
the same secrets, so a new `.codex/config.toml` is created readable by you only
(mode 0600; an existing file keeps its mode). Keep `.codex/` out of git. The
installer does not edit `.gitignore`; add `.codex/` yourself. The shipped gate
manifest guards `.codex/` like `.claude/policy/`.

### Trust

Codex ignores a project's config and hooks until it trusts the project, and it
skips a hook that is untrusted or has changed since it was trusted. So `init`,
`fortytwo runtime codex` and `fortytwo gate on` ask Codex (through `codex
app-server`; the file is never edited by hand) to trust this project and the
exact gate hook. The entries live in your user config, `~/.codex/config.toml`
(or `$CODEX_HOME/config.toml`). Before the first write of each run that writes
to it, if that file exists, the installer copies it next to itself
(`config.toml.fortytwo-backup-<time>`, with `-1`, `-2`… when that name is
taken) and prints the backup's path. When the newest backup already holds the
same bytes, no copy is made and that backup is reported instead. A backup is
never overwritten.

`fortytwo update` never grants project trust. It only re-trusts the gate hook of
a project Codex already trusts, and otherwise says what to run.

### The gate on Codex

`fortytwo gate on` writes the hook to `.codex/hooks.json` and needs
`@justfortytwo/gate` 1.1.0 or later. Only this project's exact hook is trusted;
another hook that looks like the gate is not, and `gate on` refuses. Any change
to the hook (for example after the project moves) makes Codex distrust it:
run `fortytwo gate on` again.

`fortytwo doctor` on a gate that was never switched on shows a warning (`off:
nothing checks Codex tool calls before they run`). On a gate that is switched
on, it fails with "the gate is OFF" when Codex does not list the hook, does not
trust it, lists it as changed or disabled, or when the hook command is stale
(the project moved), when `.codex/hooks.json` cannot be read, and when the
installed `@justfortytwo/gate` is older than 1.1.0 (`run fortytwo update`). A
gate switched on for one runtime only fails `doctor` on the other one (`the gate
is OFF on Codex: it is switched on for Claude Code only`, and the reverse on
Claude Code); `fortytwo gate on` fixes it.

The shipped `capabilities.toml` has an `"apply_patch" = "internal"` line, the
tier of Codex file edits. A manifest without it holds every Codex file edit for
approval; add the line to let edits inside the project through. On Codex a held
call is denied and the session stays blocked until you deny it, or approve it
and the same call runs again; see the `@justfortytwo/gate` README.

### What differs on Codex

- **Oneiros is off.** Switching to Codex cancels its job and renames
  `.fortytwo/oneiros/checkpoint.json` to `.disabled`; `fortytwo runtime claude`
  moves it back and registers the job again.
- **Web search** is disabled in fortytwo runs. A Codex session you open by hand
  can still search, and the gate does not see it.
- **Services.** `fortytwo start` on Codex skips a service whose package does not
  declare `"fortytwo": { "runtimes": [..., "codex"] }` in its `package.json`
  and says why (`does not support the codex runtime yet (needs a later Fortytwo
  release)`). The Telegram bridge and the scheduler in this release do not
  declare it, so on Codex `start` has nothing to run and exits 1. They will run
  on Codex from a later Fortytwo release.

### `fortytwo doctor` on Codex

Besides the engine checks, `doctor` reports: `codex` (runnable, version),
`codex login`, `codex project trust`, `codex mcp servers` (`fortytwo-memory`, and
`fortytwo-scheduler` when `.mcp.json` has it), `boot file` (`AGENTS.md` with the
fortytwo marker), `safety gate` (see above), `oneiros` (a failure while it is
still registered) and `web search` (information only). `doctor` only reads: it
never grants trust. A `FORTYTWO_RUNTIME` that is not `claude` or `codex`, or a
`.env` that cannot be read, is a failure of its own, and `status` shows the
runtime.

## Running as a service

`fortytwo start` stays in the foreground on purpose, so the thing that runs it
owns restarts and logs. Use it directly as the service command:

```yaml
# docker-compose.yml (excerpt)
services:
  fortytwo:
    command: ["npx", "fortytwo", "start"]   # the project's pinned CLI; no download
    working_dir: /workspace        # the project init was run in
    init: true                     # reap processes the bridge's Claude sessions leave
    restart: unless-stopped
```

```ini
# systemd unit (excerpt)
[Service]
WorkingDirectory=/path/to/project
ExecStart=/usr/bin/env npx fortytwo start
Restart=on-failure
```

`npx fortytwo` passes SIGTERM through. Use `["fortytwo", "start"]` only if the
image itself ran `init` (so the launcher is on the container's `PATH`).

On SIGTERM it stops its services (SIGKILL after 10 s) and exits 0; if a service
dies on its own, it stops the rest and exits non-zero, so `restart` policies
kick in. Use `docker compose stop` / `systemctl stop` there rather than
`fortytwo stop`.

**Environment precedence** for the services: the process env (shell, container,
systemd `Environment=`) > the project `.env` > defaults. `FORTYTWO_ROOT`
defaults to the project directory. You never need to `source .env` yourself.

### Advanced: running a service by hand

For development and debugging, each service still ships its own bin. They do not
load `.env`, so export it and `FORTYTWO_ROOT` yourself:

```sh
set -a; . ./.env; set +a
FORTYTWO_ROOT=$PWD npx fortytwo-telegram-bridge   # Telegram bridge only
npx fortytwo-scheduler                            # scheduler daemon only
```

`fortytwo status` won't show a hand-run bridge, and `fortytwo pair` needs
`--force` to issue a code for it.

## Update safety

From the project root, bootstrap installations pinned to a pre-1.0.0 installer
into this coordinated release (after publication):

```sh
fortytwo stop
npx @justfortytwo/installer@1.0.0 update
fortytwo start
```

The old CLI cannot discover a new installer's exact compatibility matrix, so this
one-time explicit version is necessary. No re-exec, manual npm install or init is needed. The invoked installer refuses a live runtime, persists its own newer
version with `npm install --save-exact`, and continues in the same process using
its own compatibility matrix. This updates package.json, package-lock.json and
the project-local CLI used by the existing launcher. Verify with
`fortytwo --version`. Repeated updates skip installer installation when equal;
invoking an older installer is refused. `--dry-run` writes no project state.

Later project-local `fortytwo update` uses the new matrix. Discovery of future
installer releases/channels is a separate policy; this command does not query
for newer installer versions. Engine rollback does not roll back the installer.
If a later engine step fails, fix the reported error and retry update while
services remain stopped; the persisted installer stays available.

Update never calls init or blanket-renders persona context. `UpdateDeps.reconcile`
is the seam for explicit, idempotent machine-owned asset/state migrations,
including Oneiros checkpoint initialization and job seeding. Curated context
remains untouched.

Distribution follows a **semver-ranges, latest-compatible** policy — there is no
curated bill-of-materials. `update` installs the latest in-range version of each
engine package and then runs `doctor` as a post-install health check. **Rollback
is manual**: the prior version set is recorded before every update, so
`fortytwo rollback` can restore exactly the set that was running before.

## The embedder

The engine uses a **local** embedder for privacy — personal data never leaves
your machine. The standard model is `qwen3-embedding:0.6b`, served by Ollama;
`init` makes sure it is available and `doctor` verifies it.

`init` asks where Ollama runs:

```
Ollama base URL — where the embedder runs (Enter for http://localhost:11434):
```

Press Enter for a local install, or type another endpoint — e.g.
`http://ollama:11434` when Ollama runs in a sibling container. The default shown
is `$OLLAMA_BASE_URL` if it is set, else the URL already saved in `.env` by a
previous `init` (so re-running and pressing Enter keeps it), else
`http://localhost:11434`; an explicit
`--ollama-base-url <url>` skips the question, and `--yes`/non-TTY runs use the
default. The chosen URL is written to both `.env` and the memory server's
`.mcp.json` entry, and `init` checks for the model on **that** server
(`GET /api/tags`), pulling it there over HTTP (`POST /api/pull`) only if it is
missing — the `ollama` CLI is not needed on the installer's machine.

## Requirements

- Node.js >= 20 (Node 20 or 22 LTS recommended — the memory engine's native
  `better-sqlite3` ships prebuilt binaries for LTS releases; newer/odd versions
  may fall back to a slow source compile)
- [Ollama](https://ollama.com/) for the local embedder (optional but
  recommended — the engine degrades gracefully without it)

## License

MIT © 2026 Enrico Deleo

---

Created and maintained by [**Enrico Deleo**](https://enricodeleo.com).

## Oneiros installation and upgrades

Init automatically initializes Oneiros at the current memory head and seeds one
`persona.oneiros` scheduler job, with no extra questions. An empty DB starts at
zero; an existing DB starts at its current insertion high watermark.

Update never re-renders persona/context files. After package installation and
health checks it initializes only missing Oneiros state and reconciles the job.
Unchanged-version updates also reconcile incomplete wiring, while dry-run does
not mutate anything. Existing checkpoints and curated context are preserved;
historical memory is never replayed implicitly.

Existing installations first need the updated installer (`1.0.0`); the CLI
is project-pinned and `fortytwo update` does not update that CLI. Once these
coordinated versions are released, use the new CLI, stop services with
`fortytwo stop` (or the service manager), run `fortytwo update`, then restart via
`fortytwo start`. Update refuses live services before changing anything so an
old scheduler cannot claim jobs it does not understand. No second init is needed.

### Runtime ownership across container restarts

`runtime.json` records `processIdentity` alongside the supervisor PID and
heartbeat. On Linux it combines the kernel boot ID, PID namespace and field 22
(start ticks) of `/proc/<pid>/stat`. A fresh file from an earlier container cannot
claim a new process merely because its PID was reused. Start, status, pair and
update use the same ownership check; stop also rechecks immediately before
signalling and while waiting for that process generation to exit.

On macOS and other systems with `ps -p <pid> -o lstart=`, the fallback compares
the OS start timestamp using a fixed locale/timezone and a bounded command.
This fallback has second-level precision; it cannot distinguish reuse of the
same PID within the same second. Linux uses kernel start ticks instead. Missing
or unreadable identity is never accepted as proof of ownership, and a supervisor
that cannot read its own identity refuses to start services.

Legacy runtime records without `processIdentity` are treated as stale. Stop an
older running supervisor through its container/service manager before upgrading;
its PID-only record cannot safely be adopted or signalled by the new CLI. The
heartbeat timeout, foreground supervision and external restart policy are unchanged.

Identity is rechecked immediately before `SIGTERM`, but Node's PID-based signal
API does not make the check and signal atomic. Eliminating that final OS race
would require a native process handle (for example Linux pidfd), beyond this fix.

To reproduce the two-container ownership regression locally (Docker and a
`node:22` image required), run from the installer repository. Both containers
use PID 1 and share only the disposable workspace. The repository is read-only.
The subshell keeps fail-fast settings out of your interactive shell.

```sh
(
  set -euo pipefail
  npm run build
  fixture_dir="$(mktemp -d)"
  docker run --rm -v "$PWD":/code:ro -v "$fixture_dir":/workspace -w /workspace \
    node:22 node /code/test/runtime-container.mjs seed
  docker run --rm -v "$PWD":/code:ro -v "$fixture_dir":/workspace -w /workspace \
    node:22 node /code/test/runtime-container.mjs check
)
```

## Release notes — 1.0.0-13

Doctor's former `safety gate` check is now `gate package compatibility`.
It still fails for a missing package or incompatible policy schema. Success means
only that the package/schema is compatible: optional Claude hook activation and
enforcement are not checked. Doctor does not report Gate as active or inactive.
Claude Code owns tool permissions; Gate adds optional policy through explicitly
configured Claude hooks/plugins. The library remains required by Telegram's
attachment provenance helpers even when its policy hook is not enabled.
