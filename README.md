# pi-improved

Everything this fork changes about plain [pi](https://github.com/earendil-works/pi-mono), as a
single pi extension.

The point is that **there is no fork**. Plain pi stays untouched, and every behavioural change
lives here as extension code. Upgrading pi is a version bump, not a merge.

## What it changes

| Change | Why | How |
|---|---|---|
| `read` / `edit` / `write` preserve a file's encoding | Plain pi reads and writes everything as UTF-8. On a Windows codebase containing Windows-1252 sources, one edit rewrites every non-ASCII byte as `U+FFFD` — lossy and irreversible. | Encoding-aware `operations` handed to pi's own tool factories |
| `read` returns at most 200 lines and requires `offset` | Plain pi allows 2000 lines and an optional offset, so a model can pull a whole file into context and lose track of position. | Tighter schema + `limit` clamped before delegating |
| `read_image` shows the model an image file | `read` only handled text: its operations never detected images, so a PNG came back as its bytes read as text although plain pi's description promises images. `read_image` is a separate tool the model finds by name; `read` now answers an image file with a pointer to it. | pi's own read tool, handed operations that detect images (`detectSupportedImageMimeTypeFromFile`) |
| Scaleway Generative APIs available as a provider | Not supported upstream. | `pi.registerProvider` |
| `--list-providers` prints provider ids as JSON | The IDE extensions shell out to the bundled CLI to populate their provider picker and need a machine-readable list from the binary they actually run. | `pi.registerFlag` + `session_start` |
| A tool that returns the same result 15× in one run ends the run | A model that has lost the plot repeats one call until something external kills it. This used to be detected in the Visual Studio host, so the TUI had no equivalent and the model was severed mid-turn with nothing in the transcript saying why. | `tool_execution_end` counts identical results, `tool_call` returns `{ block, terminate, reason }` |
| `--host "Visual Studio 2022"` names the host in the system prompt, `--no-project` disables every tool and prepends a German notice, and the default tool set gains `grep`/`find`/`ls` | Every product variant and a terminal session should agree on what "normal" looks like. None of this is company- or product-specific — pi-label_intern (loaded only by the one product variant that needs Label Software's own conventions) used to carry it, which meant a terminal session or any other variant got a different agent. | `pi.registerFlag`, `before_agent_start` for the prompt, `session_start` + `pi.setActiveTools` for the tools |

**Default tools and pi's own tool settings (pi 1.x).** pi now has a `defaultTools` setting and
`--tools +name,-name` modifiers. `tools.ts` works with them: its set (`read, read_image, write, edit,
grep, find, ls, bash`) takes the place of pi's built-in default, so `defaultTools` plain names replace
it, `+name`/`-name` (setting or `--tools`) change it, and `--exclude-tools`/`-xt` (patterns too)
remove from it. It steps aside only for `--tools` with plain names, `--no-tools` and
`--no-builtin-tools`. Without this, `pi -t +codemode` silently dropped grep/find/ls, because pi
applied the modifier to its own smaller default. The setting is read with `pi.getSettings()`; pi's
modifier helpers are not exported, so their few lines are mirrored.

## Autopilot (`--autopilot <run-dir>`, `src/autopilot.ts`)

Keeps one session working on one goal for hours, without anyone typing "continue". Inert
without the flag. The run directory holds one file per writer:

| File | Written by | Content |
|---|---|---|
| `run.json` | whoever creates the run (the VS host, or you) | `{ goal, maxMinutes?, maxTurns?, maxCostUsd? }` |
| `control.json` | the creator, any time | `{ action: "run" \| "pause" \| "stop" }` |
| `state.json` | this extension only (write-then-rename) | status, turns, active time, cost, the model's last report |

How it keeps going: pi's `agent_before_settle` hook is the last point where a run can request
one more provider request. Each time the model stops, the autopilot appends a continuation
message (goal, last report, budget left) and continues - unless the model reported `done` or
`blocked` through the `autopilot_update` tool, `control.json` says pause or stop, a budget
is used up, `STALL_LIMIT` (3) completed runs in a row made no tool call (`stalled`), or
`ERROR_LIMIT` (3) runs in a row ended in a provider error (backing off 30 s × n in between;
`failed`). `event.context.canContinue` is not consulted: it describes the session before the
appended entry, and pi re-validates afterwards itself. Paused and blocked runs stay up and poll
`control.json` for a stop; a prompt resumes them. `session_start` kicks a fresh run off with
the goal, resumes a running one after a restart ("neu gestartet" + the last report), and shuts
a finished one down again. A run whose `run.json` says `keepOpen` (the IDE's runs: someone is
watching) does not exit at done, budget, stalled or failed: it waits like a blocked run, and the
next prompt carries on in the same session with fresh stall/error counters. Only a stop ends it.

Permissions are not the autopilot's business: an autopilot run is started with pi-safeguards'
`--unattended`, so an "ask" is refused and logged rather than waiting on a dialog. The
Visual Studio host's detached runner (`pi-IDE-Extensions/runner/`) supplies `--session-dir`,
`--session-id`, `--autopilot` and `--unattended`, restarts pi after a crash, and serves the
IDE's attach pipe. By hand: `pi --autopilot <dir> --unattended <dir>/denied.jsonl` with a
`run.json` in `<dir>`.

## Sub-agents and the team room (`src/team/`)

Long work does not fit one context window: refactoring ten large features in one session
fills it after two, and every compaction after that loses detail. So any session (TUI, IDE
chat, autopilot run) can be the **lead** of a team and delegate:

| Tool | Who | What |
|---|---|---|
| `subagent_start` | lead | a sub-agent in the background: its own pi process and context, a self-contained task, optionally `readOnly` (no write/edit) |
| `subagent_wait` | lead | until a sub-agent finishes or someone writes to the lead; returns the final reports (≤ 4000 chars each) and the messages |
| `subagent_status`, `subagent_stop` | lead | the team at a glance; stop one |
| `team_post` | everyone | information to one member or `*`, without waiting |
| `team_ask` / `team_reply` | everyone | a question that waits for its answer / the answer |
| `team_wait` | everyone | wait for the next message, e.g. further instructions |

The lead's context grows by the reports, not by the work. Sub-agents run in parallel (default
4, `--max-subagents` or a run's `maxParallel`) and coordinate through the room, like people in
one office: post what they change, ask before touching shared files, wait for instructions.
Messages for a busy member are injected before its next model call (`steer`); a member waiting
in a tool gets them there instead.

- **Same agent, same rules.** A sub-agent is started with the lead's own command line: the
  same bundle, every `--extension` (pi-safeguards' sandbox and policy, MCP servers, this
  extension), `--host`, `--kuerzel`, the lead's model and thinking level. It always runs
  unattended (pi-safeguards' `--unattended`, only passed when pi-safeguards is loaded, since it
  owns the flag); sub-agents cannot start sub-agents. pi's own `subagent` example was the model,
  but it does not pass the parent's extensions, so its children would run without the sandbox.
- **The room** (`room.ts`) is `<team>/messages/`, one file per message written via rename, so
  parallel writers never interleave. `<team>/agents/<name>.json` (written by the lead) holds
  each sub-agent's status, steps, cost and final report; `<team>/sessions/` their sessions.
- **Where the team lives:** `<run-dir>/team` in an autopilot run (its cost counts against the
  run's budget), else `<temp>/pi-team/<pid>-<id>`.
- pi activates extension tools by default, so the lead-only tools are removed from members,
  and `autopilot_update` from sessions that are no run.
- `/subagents` shows the team in a terminal.

## `/autopilot` in a terminal

`/autopilot start <goal> [--hours N --turns N --cost N --parallel N]` turns the current
session into a foreground run (in `<config-dir>/autopilot/<id>`, next to the IDE's runs);
`/autopilot status | pause | resume | stop | list`. Attended: you are there, so pi-safeguards
still asks. The session stays open when the run ends - only an `--autopilot` process (the
IDE's runner) exits with its run.

## Design rule

**Never reimplement a pi behaviour we only want to adjust.**

The encoding work is the clearest example. In the old monorepo it was a change across seven core
files that altered `EditOperations.writeFile`'s signature, which then conflicted on every upstream
merge. Here it is a set of `operations` passed to pi's exported factories:

```ts
const editOperations: EditOperations = {
  readFile:  async (p) => transcodeToUtf8(await fsReadFile(p)),
  writeFile: async (p, content) => fsWriteFile(p, encodeBuffer(content, await targetEncoding(p))),
  access:    (p) => fsAccess(p, constants.R_OK | constants.W_OK),
};
```

Reads hand the tool clean UTF-8; writes convert back to the file's original encoding. The tool
keeps its UTF-8 assumption and is not modified at all — so its logic, result shapes, renderers and
future upstream fixes all still apply.

## What is deliberately *not* here

Some behaviour the IDE extensions need cannot be expressed through the extension API, because pi
exposes no hook for it. Those live as patches in the consuming repo
(`pi-IDE-Extensions/patches/`), each one documented with why it cannot be an extension:

- **Settings persistence for model / thinking level chosen over RPC.** `setModel(model, { persist })`
  writes `settings.json`, but extensions get no settings API, so the RPC handler cannot be fixed
  from here.
- **Flat config-directory layout** (`~/.<app>/models.json` rather than `~/.<app>/agent/models.json`).
- **Product branding and log paths** per extension variant.

Keeping that list short — and visible — is the whole point of the split.

## Gotchas discovered while building this

- **`pi.getFlag()` returns the default inside a factory.** pi applies CLI flag values
  (`applyExtensionFlagValues`) *after* every extension factory has run, so a flag must be read from
  an event hook. `--list-providers` uses `session_start`. The upstream docs example checks the flag
  in the factory body, which does not work.
- **Relative imports must use `.ts`**, not `.js` — extensions are loaded from source by jiti.
- **Overriding a built-in tool does not inherit `promptSnippet` / `promptGuidelines`**, though
  renderers *are* inherited per slot when omitted.

## Layout

```
src/
  index.ts                     extension entry: wires everything together
  encoding.ts                  encoding detection / transcoding
  tools/file-tools.ts          read, edit, write overrides + read pagination
  tools/image-tool.ts          read_image
  providers/scaleway.ts        Scaleway provider registration
  providers/scaleway.models.json  static catalog snapshot (pricing, thinking maps)
  list-providers.ts            --list-providers flag
  context.ts                   --host / --no-project system-prompt context, README fallback
  tools.ts                     default tool set (adds grep/find/ls; honours defaultTools, +/-name, -xt)
test/
  encoding.test.ts             unit tests for detection and round-tripping
  file-tools.test.ts           integration tests against pi's real tools
  context.test.ts              unit tests for context.ts
  tools.test.ts                unit tests for tools.ts
```

## Development

```bash
npm install
npm test          # unit + integration tests
npm run check     # biome + tsc
```

The integration tests need a pi checkout, resolved from `vendor/pi` or a sibling `../pi`. They skip
themselves when neither is present, so the unit tests still run anywhere.

Try it against a pi checkout:

```bash
cd ../pi
npx tsx packages/coding-agent/src/cli.ts -e ../pi-improved/src/index.ts --list-providers
```
