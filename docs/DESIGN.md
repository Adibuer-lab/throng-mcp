# throng-mcp — design

Date: 2026-09-27. Status: agreed; stages in §10, tasks in `backlog/`.

## 1. Purpose

MCP server `throng`. Tools: `run_thronglet` (launch a harness with a model, get the result, or run it in the background), `send_message` (next turn into an earlier session, queued or steering), `wait_thronglet`, `list_thronglets`, `cancel_thronglet` (background sessions), `list_harnesses` (discovery). Harnesses in v1: Claude Code, Codex, OpenCode; Gemini CLI, Cursor CLI and GitHub Copilot CLI came later. Transport to harnesses is ACP (Agent Client Protocol) v1. The harness edits the live tree at `cwd`; no sandboxes.

Out of scope: runner/DSL, message bus, UI, OTel, worktree/apply-back, trust gates.

## 2. Facts the design rests on (verified 2026-09-27)

### 2.1 Environment

node 24.11.1, pnpm 11.10, claude 2.1.282, codex 0.156.1, opencode 1.18.30. `cursor-agent` was not installed then, so Cursor was left out of v1; it came later ([harnesses.md](harnesses.md#cursor-cli)).

### 2.2 `@agentclientprotocol/sdk` 1.5.0 (`PROTOCOL_VERSION = 1`)

- Client API: `acp.client({name}).onRequest(...).onNotification(...).connectWith(ndJsonStream(stdin, stdout), ctx => ...)`. Inside: `ctx.buildSession(cwd).withMcpServer(...).start()` → `ActiveSession` with `prompt()` and `nextUpdate()`.
- `session/resume` is stable (`agentCapabilities.sessionCapabilities.resume`), no history replay. `session/fork` is unstable.
- Config options are stable: `{id, category: 'model'|'thought_level'|'mode'|..., type:'select', currentValue, options[]}`. Set via `setSessionConfigOption({sessionId, configId, value})`. Match on `category`, not `id`.
- `request_permission`: `options[{optionId, name, kind: allow_once|allow_always|reject_once|reject_always}]`. Answer `{outcome:{outcome:'selected', optionId}}` or `{outcome:{outcome:'cancelled'}}`. Pick by `kind`: ids differ per agent.
- `usage_update {used, size, cost?}` is stable. `PromptResponse.usage {inputTokens, outputTokens, ...}` is unstable but all three adapters send it.
- `StopReason`: `end_turn | max_tokens | max_turn_requests | refusal | cancelled`.
- None of the three adapters needs client fs/terminal capabilities; we don't advertise them.

### 2.3 Adapters

How each harness CLI or adapter behaves over ACP (versions checked, capabilities, modes, auth, quirks) is in [harnesses.md](harnesses.md), not here: it is knowledge about third-party CLIs, and the design depends on it only through the harness definitions (§4.1).

The ACP registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) lists ACP agents with their npm packages or binaries. It gives launch commands only; model/effort/mode knobs differ per adapter. throng doesn't read it: the install hints are fixed in the harness definitions (§4.1).

### 2.4 Claude Code 2.1.282 as an MCP client

- **Auto-background**: an MCP call running longer than 120 s in an interactive main session is moved to a background task (`CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`). The result arrives as a notification; stop via `TaskStop`. Doesn't trigger inside subagents (there the call stays synchronous). Doesn't background while an elicitation is pending.
- **Idle timeout** for stdio servers: 30 min without a response or `notifications/progress`; progress resets it (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, 0 = off).
- **Hard wall-clock** per call: `MCP_TOOL_TIMEOUT`, default 1e8 ms (~27.8 h), or per-server `timeout` in settings. Not settable per call; progress doesn't extend it.
- Elicitation form and URL modes are supported (`elicitation_dialog`, `elicitation_url_dialog`). `notifications/cancelled` is sent on cancel.
- Nested-claude CLI flags aren't needed: everything goes through the adapter and `_meta.claudeCode.options`.

Consequence: wrapper subagents that shell out to a nested harness CLI aren't needed. The main session calls `run_thronglet` directly, several in parallel, and long calls go to the background by themselves.

## 3. External contract

### 3.1 Agent spec string

One string names harness, model and effort: `<harness>/<model>[:<effort>]`.

- `claude/opus`, `claude/opus:max`, `codex/gpt-6-sol:xhigh`, `opencode/openrouter/moonshotai/kimi-k3:high`, `gemini/gemini-2.5-pro`, `cursor/gpt-5.4-nano`, `copilot/auto`.
- First path segment is the harness: a built-in one (§4.1) or a custom harness defined in the config (§8); the rest up to the last `:` is the model as the harness understands it (for opencode that's already `provider/model`).
- The `:<effort>` suffix is recognized only when it's one of `low | medium | high | xhigh | max`, so model names with their own `:tag` survive.

### 3.2 `run_thronglet`

```ts
input: {
  agent: string;              // §3.1
  prompt: string;             // self-contained: the nested session doesn't see the conversation
  cwd: string;                // absolute
  description: string;        // what this thronglet is for; shown by list_thronglets, stored in the session record (§8)
  background?: boolean;       // default false; true returns as soon as the turn runs, see §3.6
  schema?: JsonSchemaObject;  // structured output, see §6
  timeout_s?: number;         // default 21600 (6 h), config limits.timeout_s; per turn
}

output (success): {
  session_id: string;         // the harness's own ACP session id; for send_message, and for `claude --resume` / `codex resume` by hand
  text?: string;              // final agent message (last prompt turn); omitted when `structured` is returned
  structured?: unknown;       // only with schema
  stop_reason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal';
  usage: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
  duration_s: number;
  warnings?: string[];        // adapter notices, effort not applied, etc.
}

output (failure, MCP tool error: isError = true): {
  code: ErrorCode;
  message: string;            // the actual text: adapter stderr excerpt, ajv errors, list of valid models; not a paraphrase
  session_id?: string;        // when the ACP session exists: lets the caller send_message after timeout / structured_invalid
  text?: string;              // what the agent said before failing, if anything
  usage?: { ... };
  duration_s: number;
  warnings?: string[];
}
```

Both are a single JSON text block in `content[0].text`; no `structuredContent`, no `outputSchema`. Invalid input is rejected by the SDK's zod validation before our code runs (MCP SDK 1.30 reports it as a tool error whose text is the validation message, not the payload above); everything else that goes wrong is a tool error with the payload above, never an exception.

`text` is the concatenated `agent_message_chunk`s of the last turn; `usage` tokens come from `PromptResponse.usage`, summed over the call's prompt turns, and `cost_usd` from `usage_update`, which claude and opencode send and codex doesn't (§4.3). Gemini CLI reports neither, so its `usage` stays empty.

```ts
type ErrorCode =
  | 'harness_unavailable'    // unknown harness, adapter command not found (for a built-in harness the message carries the install command, §4.1), or a config error (message starts with `config error:`); checked before spawn; or the adapter answers the handshake with Authentication required (-32000); the message names the login command when the harness has one (§4.2)
  | 'depth_exceeded'         // §7
  | 'elicitation_unsupported'// permission_answers 'elicit' configured but the client lacks the capability; before spawn
  | 'session_not_found'      // send_message / wait / cancel: unknown id, or the harness can't continue the session (§3.3)
  | 'spawn_failed'           // the adapter process could not start, or cwd is not a directory
  | 'handshake_timeout'      // initialize + session setup exceeded limits.handshake_s (§4.2)
  | 'handshake_failed'       // the adapter answered the handshake with any other error
  | 'model_rejected'         // value not among options; message lists the valid ones
  | 'timeout'                // the turn exceeded timeout_s
  | 'cancelled'              // the client (Esc, TaskStop), a steer, cancel_thronglet or the agent itself; the message names the source
  | 'transport_lost'         // the adapter exited or closed its stdio mid-turn, or the server running the turn died (§3.7)
  | 'empty_result'           // end_turn without a single agent_message_chunk and without a structured result; wait_thronglet: the record holds no turn result
  | 'structured_missing' | 'structured_invalid'   // after 2 corrective re-prompts
  | 'refusal'                // stop_reason refusal is reported as an error
  | 'agent_error';           // anything else the adapter reported; cancel_thronglet: see §3.8
```

### 3.3 `send_message`

A thronglet session is a sequence of turns (decision-6): `run_thronglet` creates the session and runs the first turn, `send_message` runs the next one. There is no separate resume tool.

```ts
input: {
  session_id: string;         // from run_thronglet
  prompt: string;
  steer?: boolean;            // default false; true interrupts a running turn, see below
  background?: boolean;       // default false, see §3.6
  schema?: JsonSchemaObject;
  timeout_s?: number;
}
output: same as run_thronglet; session_id stays the same
```

Harness, model, effort and `cwd` come from the session record (§8); the caller doesn't repeat them.

Every turn runs in a fresh adapter process that picks the session up; the nested session keeps its own context:

- `session/resume` when the agent advertises it (no history replay).
- `session/load` when the harness definition opts into it (`continueViaLoad`, §4.1; Cursor, Copilot) and the agent advertises `loadSession` but not resume. Load replays the history before it answers; throng drops those updates, so they reach neither `text` nor `warnings`.
- Either way the process is new, so the permission mode, model and effort are applied again, exactly as after `session/new`.

When the session can't be continued:

- Unknown id, or the harness can't continue the session → tool error `session_not_found`.
- The record keeps whether the session can be continued, as the handshake that created it showed (`resumable`, §8). A session recorded as `resumable: false` (Gemini CLI, [harnesses.md](harnesses.md#gemini-cli)) is one turn: `send_message` to it fails before any guard, lock or adapter process. A record without the field (written by an earlier version) gets the same error from the next turn's handshake.
- A custom harness that is no longer in the config fails the turn with `harness_unavailable` before spawn, unless its id is also a built-in one: the record names only the id, so the built-in harness then takes the session (its adapter usually rejects the foreign session id with `session_not_found`).

**Queue.** Turns on one session are serialized by throng: a message that arrives while a turn runs waits for `stop` and starts the next turn, FIFO, one message = one turn with its own `schema` and `timeout_s`. Never two adapter processes on one session. The adapters don't serialize themselves: a concurrent `session/prompt` reaches the model in all three, but the request/response pairing breaks differently in each, and codex-acp never answers the first prompt (spike 2026-10-02, THRONG-9 notes). A synchronous `send_message` on a busy session waits in the queue (progress reports it) and returns when the session is idle again, like `wait_thronglet`. The wait counts toward neither `timeout_s` nor `duration_s`.

**Steer.** `steer: true` is the one way to reach a running turn: `session/cancel`, then this message as the very next turn, ahead of the queue, which is kept after it. Works on all three adapters: the cancelled prompt resolves within a second and the next reply remembers the interrupted work. The in-flight tool call is aborted and a half-applied edit may remain; the tool description says so. The cancelled turn fails with `cancelled` ("cancelled by steer") for its own caller; the steered turn's result becomes the session's last result. With `background: true` a steer on a running session is accepted as `queued`: the cancelled turn has to end first. On an idle session `steer` changes nothing. A steer at a session that cannot resume is refused before the running turn is cancelled: that turn completes and delivers its result. Two steers before the cancelled turn has ended run newest first: the latest steer is the current intent, the earlier one follows it, nothing is dropped.

### 3.4 `list_harnesses`

```ts
input: {}
output: {
  harnesses: Array<{
    harness: string;         // 'claude' | 'codex' | 'opencode' | 'gemini' | 'cursor' | 'copilot', or a custom harness id from the config (§4.1)
    command: string[];       // what will actually be launched
    version?: string;        // adapter's initialize.agentInfo.version: adapters are user-installed, versions drift
    models: string[];
    efforts: string[];       // config option category 'thought_level'; empty when the harness has none
  }>;
  unavailable: Array<{ harness: string; reason: string }>;   // installed or configured but not usable: config error, configured command not found, probe failed
  limits: { max_concurrency; max_depth; default_timeout_s; current_depth };
}
```

Every available harness is started through ACP on each call (in parallel, no prompt, `session/new` in a throwaway temp dir, seconds, no tokens) to read the current `models`/`efforts`. A harness whose probe fails (handshake error, timeout) goes to `unavailable` with the error text. No caching.

A built-in harness that is not installed (its adapter is not on PATH and `harnesses.<id>.command` is not set) is in neither list: the calling model can't run it, and a row per missing harness would cost context on every call. `run_thronglet` on it fails with `harness_unavailable` naming what to install (§4.1).

### 3.5 Registration

```bash
claude mcp add --scope user throng -- npx -y throng-mcp@0.9.1
```

Run by the user, not by the tasks: nothing outside the project directory is touched by the work itself. Tool names in Claude: `mcp__throng__run_thronglet`, `mcp__throng__send_message`, `mcp__throng__wait_thronglet`, `mcp__throng__list_thronglets`, `mcp__throng__cancel_thronglet`, `mcp__throng__list_harnesses`.

### 3.6 Background turns and `wait_thronglet`

`background: true` on `run_thronglet` and `send_message` returns as soon as the ACP session exists and the turn is running; handshake, model selection and depth errors still fail the call itself:

```ts
output (background): { session_id: string; state: 'running' | 'queued'; queued: number }
```

`state: 'queued'` is a `send_message` accepted behind the session's running turn; `queued` counts the messages waiting behind the running turn. For a message accepted as `queued`, failures that come after the acceptance go to `wait_thronglet`. A call waiting for a semaphore slot (§7) returns only once it has one and its handshake is done, reporting `queued (n)` in progress; cancelling the call before the acceptance cancels the run, after it the turn keeps running.

The turn continues inside the server process. The semaphore slot (§7) is held only while a turn runs; an idle session holds none.

```ts
wait_thronglet
input: { session_id: string; timeout_s?: number }   // default: the call timeout (§7)
output: the last turn's payload, success or tool error, exactly as the synchronous call would have returned it
        — only when the session is idle: no running turn and an empty queue;
        timeout_s elapsed → { session_id, state: 'running' | 'queued', queued: number }, a normal result, not an error
```

Results and failures are written to the session record (§8), so `wait_thronglet` is idempotent and answers after a server restart. It sends progress heartbeats like a run, so the client's idle timeout doesn't fire. A turn running in another throng server is polled through its record (§8); a turn whose server is gone is marked `transport_lost` (§3.7) by `wait_thronglet` itself if no server start has done it yet.

### 3.7 `list_thronglets`

```ts
input: {}
output: {
  thronglets: Array<{
    session_id: string;
    description: string;
    agent: string;            // §3.1 spec as given
    cwd: string;
    state: 'running' | 'queued' | 'idle' | 'failed';
    queued: number;
    accepts_messages: boolean; // false: the harness can't continue the session (§3.3), send_message fails
    created_at: string;
    last_used_at: string;
    last_error?: { code: ErrorCode; message: string };   // when failed
  }>;
}
```

Session records on disk (§8) merged with the live state of this server process, most recently used first. `failed`: the last turn ended with an error; `idle`: it succeeded or no turn has finished yet. A record that can't be read is skipped and logged. Live state is per process: a thronglet started by another server instance (e.g. a nested session's own throng) shows with the state its record carries and `queued: 0`: that server's queue isn't visible here. A record whose turn was running in a server process that is gone (its `turn_pid` is dead, §8) is marked `failed` at startup with `last_error` = `transport_lost`, "turn interrupted: the throng server process that ran it is gone"; it is never shown as `running`.

`accepts_messages` is `false` for a session recorded as `resumable: false` (§8): its harness can continue it neither through `session/resume` nor through `session/load` (§3.3), so `send_message` to it fails with `session_not_found`. A Cursor session is `true`: it continues through `session/load`.

### 3.8 `cancel_thronglet`

```ts
input: { session_id: string }
output: { session_id: string; state: 'idle'; cancelled_turn: boolean }
```

`session/cancel` of the running turn (§4.2 cancel path), the queue is dropped, a pending `wait_thronglet` resolves with the `cancelled` failure payload; the session is idle again and accepts a new `send_message`. The cancelled turn's error is `cancelled` ("cancelled by cancel_thronglet") and becomes the session's last result; queued calls, synchronous or background, fail `cancelled` too. Returns once the session is idle. On an idle session, or on a turn whose result is already final and which is only closing its adapter, a no-op success with `cancelled_turn: false`; that result stands. Unknown id → `session_not_found`. `agent_error` when the turn runs in another throng server process (cancel it from the session that started it), or doesn't stop within the longer of `limits.handshake_s` and the 5 s cancel grace, plus 20 s (80 s by default).


### 3.9 MCP tasks (protocol revision 2026-07-28)

The server speaks both MCP protocol eras on stdio (`serveStdio` of `@modelcontextprotocol/server`): `initialize` and 2025-11-25 or earlier, or 2026-07-28 with its per-request envelope. On 2026-07-28 it advertises the Tasks extension (`io.modelcontextprotocol/tasks`) in `server/discover`.

- A `tools/call` of `run_thronglet`, `send_message` (without `background`) or `wait_thronglet` whose request lists the extension in its client capabilities is answered at once with a task handle: `{resultType: 'task', taskId, status: 'working', createdAt, lastUpdatedAt, ttlMs: null, pollIntervalMs: 5000}`. The work runs detached from the request, as a background turn does (§3.6). A request without the extension gets the result as before; a task is never returned to it.
- `tasks/get` returns the task's state: `statusMessage` carries what progress notifications carry on a blocking call (queued, running, tool titles, agent text). `completed` holds the tool result exactly as the blocking call returns it, tool errors (`isError`) included; `failed` holds a JSON-RPC error for an internal failure only.
- `tasks/cancel` cancels the turn (the same path as a client cancel of the call) and the task becomes `cancelled`.
- A permission question (§5, `permission_answers` `elicit` or `auto`) is an input request of the task when the request's client capabilities include form elicitation: the task becomes `input_required` with `inputRequests` `{<key>: {method: 'elicitation/create', params}}`, and the answer comes back through `tasks/update` `inputResponses`. An unanswered question is withdrawn after `limits.elicitation_s`. 2026-07-28 has no server-to-client requests, so a call without a task, `background: true` included, and a task of a client without elicitation count as having no elicitation (§5: `elicit` fails with `elicitation_unsupported`, `auto` answers `deny`).
- `tasks/get`, `tasks/update` and `tasks/cancel` require the extension on the request (`-32021` otherwise); an unknown task is `-32602`. Tasks live in the server process only, like the client connection: they end with it.

## 4. Architecture

```
src/
  mcp.ts                    — entry: config, semaphore, serveStdio (both protocol eras), shutdown hooks
  mcp/
    tools.ts                — shared registration: progress, in-flight tracking, one JSON text block per result
    tools/                  — one file per tool: input schema, description, mapping to run.ts / list.ts / registry.ts
    progress.ts             — notifications/progress
    tasks.ts                — MCP Tasks extension: task store, tasks/get, tasks/update, tasks/cancel (§3.9)
  contract.ts               — tool inputs and results, ErrorCode, ThrongError (§3)
  config.ts                 — defaults + ~/.config/throng/config.yaml + env (THRONG_MCP_CONFIG, THRONG_MCP_DEPTH)
  agent-spec.ts             — parse '<harness>/<model>[:<effort>]'
  harnesses/
    types.ts                — HarnessDefinition
    claude.ts codex.ts opencode.ts gemini.ts cursor.ts copilot.ts
    index.ts discovery.ts   — harness lookup, PATH resolution, install hints
    select.ts               — model/effort selection by option category
  acp/
    process.ts              — spawn in own process group, kill tree, descendant snapshot
    worker.ts               — Worker: connect/initialize/authenticate/newSession|resumeSession|loadSession/setOptions/prompt/cancel/close
    collector.ts            — fold session/update → text, final message, usage, warnings
  sessions.ts               — session records on disk (§8)
  registry.ts               — live sessions of this process: state, queue, running turn, waiters (§3.3, §3.6)
  permissions.ts            — harness_mode and permission_answers from config; answers to request_permission; bridge to MCP elicitation
  structured/
    validate.ts             — ajv, and the result from the final message (§6)
  run.ts                    — orchestration of one run/resume call
  lifecycle.ts              — slot, cancel/timeout race, worker start/cancel/close for one call
  list.ts                   — list_harnesses: probe every harness
  prompt.ts                 — prompt prefix, the result format with the schema, corrective prompts (§6)
  progress.ts               — Progress interface (the MCP implementation is mcp/progress.ts)
  semaphore.ts log.ts
  **/*.test.ts              — vitest, next to the module under test
test/
  fake-agent/               — minimal ACP agent on @agentclientprotocol/sdk (agent side), scenarios via env
scripts/smoke/              — runs against real harnesses (manual); smoke.test.ts drives it against the fake agent
```

Layers: `mcp/` knows about MCP and nothing else calls it; `run.ts` gets progress and the cancel signal through plain interfaces and knows about Worker; Worker knows about ACP and the process, not about MCP; HarnessDefinition is plain data plus 3 hooks. Swapping the transport (ACP v2) = a new Worker with the same interface.

### 4.1 Harnesses and discovery

throng-mcp ships no adapters and no harnesses (decision-3). The user installs both; throng finds them on PATH.

How each built-in harness is wired (adapter command, install hint, auth, model, effort, both harness modes, continuation) is tabled in [harnesses.md](harnesses.md#overview).

Gemini runs with `GEMINI_CLI_TRUST_WORKSPACE=true` under both harness modes, not only `auto`: without it the folder is untrusted and `yolo` is refused. The caller chose `cwd`, and nobody is there to answer a trust dialog.

Availability is decided by the adapter command only. Adapter not on PATH and no `harnesses.<id>.command` → the harness is not installed (`notInstalled`): `list_harnesses` leaves it out (§3.4), and `run_thronglet` fails with `harness_unavailable` and `<command> not found on PATH; install: <hint>` before spawn. A configured command that is not found is a broken config rather than a missing install: `unavailable` with `<value> (harnesses.<id>.command) not found on PATH; install: <hint>` (`not found or not executable` for a path), and the same text in `harness_unavailable`. The harness binary is optional: when `claude`/`codex` is on PATH, its absolute path goes into `CLAUDE_CODE_EXECUTABLE`/`CODEX_PATH` (unless config sets them), so the adapter runs the user's installed and logged-in harness; otherwise the adapter falls back to its bundled platform package, and if that is missing too, the probe fails at handshake and the adapter's error lands in `reason`. Everything past "the command exists" is checked by the probe (§3.4), not by guessing.

Install hints are fixed in each harness definition. For an npm adapter the hint is `npm i -g <package>` without a version: the user installs the latest adapter, `list_harnesses` shows which one. OpenCode and Cursor ship as binaries, so their hints point to OpenCode's install docs and Cursor's install script. `npm i -g --omit=optional` skips the platform packages (~500 MB for both adapters, decision-1); it's safe only with the harness on PATH and isn't documented.

Config (§8) can override `command`/`args`/`env` per harness, e.g. to point at an adapter outside PATH.

```ts
interface HarnessDefinition {                 // src/harnesses/types.ts
  id: string;                                 // a built-in id, or a custom harness's config key
  resolve(config, env?): { available: true; launch: { command; args; env } }
    | { available: false; reason: string; notInstalled?: true };   // notInstalled: built-in adapter not on PATH, no command override
  mapEffort(level: Effort, options: string[]): string | undefined;   // our level → option value; undefined = not applicable → warning
  permissionSetup(mode: 'auto' | 'ask'): {                            // harness_mode only; the answers are throng's (§5)
    modeId?: string;
    env?: Record<string,string>;
    newSessionMeta?: object;
    configOptions?: Array<{ id: string; value: string | boolean }>;   // session/set_config_option by id, after the mode
    args?: string[];                                                   // appended to the launch args
    warning?: string;                                                  // the mode has no native setup; goes into the result's warnings
  };
  preTurnNoise?: RegExp[];   // agent messages outside a turn that are routine for the harness: dropped, not warnings (§4.3)
  authMethodId?: string;     // `authenticate` after `initialize` when the agent lists it in `authMethods` (Cursor: cursor_login)
  continueViaLoad?: boolean; // continue sessions through `session/load` when the agent has `loadSession` but no resume (§3.3)
}
```

`permissionSetup` covers the ways agents switch approval: a session mode, env of the adapter process, `session/new._meta`, a config option (`allow_all=on`, `brave_mode=true`) and a launch flag. The mode is strict: failing to set it fails the run. `configOptions` are best effort: an option the agent does not advertise, or one it rejects, becomes a warning and the turn runs in whatever asking mode the agent is in, where the server's answers (§5) still apply. `args` and `env` apply to the processes of a run; the `list_harnesses` probe has no harness mode and launches without them.

Model is set strictly: the value must be in `options` of the matching config option, otherwise `model_rejected` with the list. A requested model that is not a listed value but is the name before the `[` of exactly one listed value resolves to that value (Cursor: `gpt-5.4-nano` → `gpt-5.4-nano[reasoning=medium]`); a name shared by several values is `model_rejected` naming those values. An agent without a `model` config option that lists models in the session's unstable `models` field (Gemini CLI) is checked against that list the same way and set with `session/set_model`; the config option wins when both exist. `list_harnesses` shows the full values. Effort: `mapEffort` picks the option value; `undefined` → `warnings`, not an error.

**Custom harnesses** (decision-8). Any other ACP agent is described by the user in the config (§8): a `custom_harnesses.<id>` entry defines a harness with that id. Nothing about it is inferred, the ACP registry included: the entry is the whole definition, built as a `HarnessDefinition` from config data. `custom_harnesses` is a section of its own, apart from the built-in overrides in `harnesses`, so a built-in harness added later never changes the meaning of an existing config: a custom id equal to a built-in one wins, the built-in harness is unreachable under that id, and the server logs one line at start saying so.

- Launch: `command` (required: a name looked up on PATH, or a path), `args`, `env`. Command not found → `unavailable` / `harness_unavailable` with `<command> (custom_harnesses.<id>.command) not found on PATH` (or `not found or not executable` for a path), no install hint.
- `permissionSetup`: harness mode `auto` takes the entry's `auto_mode`, `ask` takes `ask_mode`. Each block has `mode` → `modeId`, `config_options` (`{ <option id>: <value> }`) → `configOptions`, `args`, `env`. An absent block is an empty setup: the agent stays in the mode it starts in. For `auto` that also sets `warning` ("custom_harnesses.<id>.auto_mode is not set: <id> runs in the mode it starts in"): the agent may ask about everything, and `permission_answers` (§5) decide each request.
- `mapEffort`: the level itself when the `thought_level` option offers exactly that value, otherwise `undefined` (warning). Model as for built-in harnesses.
- No `newSessionMeta`, no `preTurnNoise`, no `authMethodId`, no `continueViaLoad`: an agent that needs them, or anything else not expressible as data, gets a built-in definition.

### 4.2 Worker (acp/worker.ts)

One turn = one adapter process on one ACP session; the next turn of the same session is a new process with `session/resume`, or `session/load` (§3.3). No pool and no keep-alive between turns (YAGNI; adapter start is seconds, the harness keeps the context).

Sequence:
1. `spawn` (detached, own group, `stdio: [pipe, pipe, pipe]`, stderr → 64 KB ring buffer for error messages). `THRONG_MCP_DEPTH = depth + 1` in the child env.
2. `connectWith(ndJsonStream)`, `initialize` (`clientCapabilities: { fs: {readTextFile:false, writeTextFile:false}, terminal:false }`). Then `authenticate { methodId }` when the harness definition names an `authMethodId` and the agent lists it in `authMethods` (Cursor). An error there → `handshake_failed` with the agent's message, except Authentication required: that error (ACP code -32000) at any handshake step, `authenticate` included, → `harness_unavailable` with `<step> failed: <agent message>`, plus `; log in: <command>` when the definition sets a `loginHint` (codex: `codex login`).
3. `session/new { cwd, mcpServers: [] }` (+ `_meta` from the harness), or for every later turn `session/resume { sessionId, cwd, mcpServers: [] }` when the agent advertises `sessionCapabilities.resume`, else `session/load` with the same params when the definition sets `continueViaLoad` and the agent advertises `loadSession`; the updates that arrive while `session/load` is pending (the replayed history) are dropped. Neither, or an error from either → `session_not_found` (Authentication required is `harness_unavailable`, step 2). Steps 1–3 run under the handshake timeout (60 s) → `handshake_timeout`.
4. Mode (`setSessionMode`), the harness mode's config options (§4.1), model, effort via `setSessionConfigOption` (model via `session/set_model` for an agent that only has the `models` list). Runs after `session/resume` and `session/load` as well: a fresh adapter process starts in its defaults.
5. `prompt` → `nextUpdate()` loop until `stop`. Every event → collector + progress.
6. Structured-output re-prompts (§6): step 5 again.
7. `close()`: close stdin, wait 5 s for exit, then `SIGTERM` to the group, 5 s more → `SIGKILL`; finish off the descendant snapshot (`pgrep -P`, recursive, taken before close).

Cancel (MCP `extra.signal` abort, i.e. Esc/TaskStop): `session/cancel` → wait for `stop` up to 5 s → step 7. All pending `request_permission` are answered `{outcome:'cancelled'}`. Result: tool error `cancelled`. Call timeout takes the same path with `timeout`.

Server shutdown (`SIGTERM`/`SIGINT`/EOF on stdin): step 7 for every live worker, then exit.

Client methods `fs/*`, `terminal/*`: not advertised; if an agent calls them anyway we answer JSON-RPC method not found. An `fs/*` call is only logged to stderr (OpenCode calls `fs/write_text_file` after writing the file itself); a `terminal/*` call also adds one warning per worker.

### 4.3 Collector

From the `session/update` stream:
- `agent_message_chunk` (text) of the current turn → `text`. Each new `prompt` resets the buffer; the last turn is returned.
- The final message (`finalText`): the turn's agent text after its last `tool_call`. Every `tool_call` in a turn resets it. Structured output reads the result from it (§6).
- `agent_message_chunk` outside a turn → `warnings` ("agent message before the task"), unless it matches the harness's `preTurnNoise` (§4.1), then it is dropped.
- `agent_thought_chunk`: ignored.
- `tool_call` / `tool_call_update`: title → progress.
- `usage_update` → `cost_usd` (last value; it's cumulative); `PromptResponse.usage` → tokens (summed across turns).
- `notice` (unstable, but claude sends it) → `warnings`.
- everything else: ignored.

## 5. Permissions

Two settings, from config only (§8): globally, and per harness under `harnesses.<id>` or `custom_harnesses.<id>`. They are deliberately not tool parameters, so the calling model can't grant itself more than the config allows (decision-9).

- `harness_mode: auto | ask`, default `auto`: the mode throng puts the harness in (§4.1). `auto` is the harness's own auto-approve mode, which decides most actions itself; `ask` is its asking mode, which sends edits, shell and MCP tools to `request_permission`.
- `permission_answers: auto | allow | deny | elicit`, default `deny`: how throng answers `request_permission`, with an option chosen by `kind`.

| `permission_answers` | server answer |
|---|---|
| `deny` | `reject_once`; if absent, `cancelled` |
| `allow` | `allow_once`; if absent, `reject_once`, else `cancelled` |
| `elicit` | per the user's answer (below); without client support, `elicitation_unsupported` before spawn |
| `auto` | as `elicit` when the client supports form elicitation, otherwise as `deny` |

The two keys combine freely. A per-harness value overrides the global one key by key, the per-harness entry being the custom harness's when one exists, else the built-in override. Example: global `permission_answers: elicit` and `harnesses.codex.harness_mode: ask` run codex in ask + elicit and every other harness in auto + elicit.

The defaults, auto + deny, trust the harness's own auto mode and nothing more: what that mode does not approve on its own is refused. Answering `allow_once` there would widen the default whenever a harness asks a lot (Claude's `acceptEdits` fallback, Codex's "potentially unsafe" checks). `harness_mode: auto` with `permission_answers: allow` is effectively bypass: the harness approves what it can and throng approves the rest. It is allowed, since only the config can set it.

`permissions: auto | allow_all | deny_all | elicit` is a shorthand for a pair, accepted at the same three places:

| `permissions` | `harness_mode` | `permission_answers` |
|---|---|---|
| `auto` | `auto` | `deny` |
| `allow_all` | `ask` | `allow` |
| `deny_all` | `ask` | `deny` |
| `elicit` | `ask` | `elicit` |

At one place, `permissions` next to `harness_mode` or `permission_answers` is a config error (`harnesses.codex: permissions is a shorthand for harness_mode and permission_answers; set either permissions or those two`). The shorthand expands before the per-key resolution, so a place with `permissions` sets both keys there.

throng approves no request by itself: every `request_permission` goes to the answers (decision-11).

throng answers only the requests a harness sends. What a harness does without asking is not gated: Cursor applies file edits on its own under both harness modes ([harnesses.md](harnesses.md#cursor-cli)), so `ask` + `deny` still lets it edit `cwd`.

Always `*_once`, never `allow_always`: Claude's `allow-with-updates` writes a rule into the project settings.

Elicitation (`elicit`, and `auto` with a capable client):
- At call start check `server.getClientCapabilities()?.elicitation?.form` (the SDK normalizes an empty `elicitation: {}` into `{form: {}}`; a URL-only client would fail every ask). Checked per call, not at registration: capabilities arrive with initialize. On 2026-07-28 there is no initialize: the capabilities come with each request, and a question reaches the human only inside a task (§3.9). Missing under `elicit` → tool error `elicitation_unsupported`, no spawn; the message names the config key the value came from (`permission_answers`, `harnesses.<id>.permission_answers`, or a `permissions` key for the shorthand) and the values to use instead. Missing under `auto` → answered as `deny`, one `log.info` line per call in the server log. Every request that ends refused (`deny`, `auto` without a human, a declined or unanswered elicitation) is listed in the result's `warnings` as `permission refused: <title> (<kind>)`: nobody may have seen it, and the caller can change course; requests answered `cancelled` because the run itself ended are not.
- `elicitInput` in form mode: `message` = `[<description>] <toolCall.title>` + kind + `rawInput` (JSON, truncated to 2 KB) + locations, where `<description>` is the thronglet's description (`run_thronglet`'s, or the session record's for `send_message`), whitespace collapsed to one line and cut at 80 chars so the calling model can't forge the lines below it; `agent` when empty; field `decision` is a titled `oneOf` of the kinds present in `options`. Not `enumNames` (deprecated).
- `accept` → the chosen optionId; `decline` → `reject_once` (or `cancelled`); `cancel` → `cancelled`.
- Wait timeout 10 min (`limits.elicitation_s`) → `cancelled` (the agent gets a rejection, the call continues). A pending dialog holds the turn until then.
- While an elicitation is pending Claude Code doesn't background the call; that's its behavior, nothing for us to do. Dialogs can come from background and parallel thronglets; the description in the message tells them apart.
- A nested throng server (§7) has no elicitation: there `auto` answers as `deny` and an explicit `elicit` fails.

## 6. Structured output

One mechanism for all harnesses: the result is the agent's final message, read as JSON (decision-11). No MCP server is injected, session requests carry `mcpServers: []`, and no permission request is involved.
- With `schema` the prompt (`buildPrompt`, `src/prompt.ts`) gets a result-format paragraph after the task: end the turn with a final message that is only one JSON value matching the JSON Schema below. A ```` ```json ```` fence around it is fine. The schema follows verbatim, pretty-printed (`JSON.stringify(schema, null, 2)`).
- The final message is the turn's agent text after its last `tool_call` (`Collector.finalText`, §4.3), so narration before tool calls does not count. `parseResult` (`src/structured/validate.ts`) takes the whole trimmed message as JSON, else the content of its last fenced code block (three or more backticks or tildes, any info string), else there is no result. JSON with prose before or after it, outside a fence, is no result.
- A parsed value is validated with ajv: the engine follows `$schema` (`Ajv2020` for 2020-12, draft-07 `Ajv` otherwise, also when `$schema` is absent), since the dialects differ in keyword semantics (`items` tuples vs `prefixItems`). Options: `allErrors`, non-strict, formats not checked.
- After a turn that ends with `end_turn`, `max_tokens` or `max_turn_requests` and no valid result: a corrective prompt, at most 2. No JSON: "Your final message was not a JSON value. If you have not finished the task, finish it first. Then end the turn with a final message that is only the JSON value matching the JSON Schema from the task." JSON the schema rejects: "Your JSON does not match the schema: <ajv errors>. Reply with only the corrected JSON value." After the last one, tool error `structured_missing` ("agent's final message held no JSON after 2 corrective prompts") or `structured_invalid` ("last result does not match the schema: <errors>"), decided by the last turn, with `text` (the last turn's, or the latest non-empty one) and `session_id` in the payload, so the caller sees what the agent said and can resume. `refusal` / `cancelled` fail as without a schema.
- With a valid result the response carries `structured` and omits `text`. A turn with a valid result is never `empty_result`. A turn with no agent text is a missing result and gets a corrective prompt.
- The same applies to a `send_message` turn with its own `schema`.
- Check: ajv compiles the schema in the tool's input validation, before spawn. An invalid schema is an input error.

## 7. Limits and guards

- Semaphore per server process: `max_concurrency = 10`, counted in running turns; idle background sessions hold no slot. Queue wait (semaphore or the session's own queue, §3.3) doesn't count toward `timeout_s`; while queued we send progress "queued (n)".
- Depth: the server reads `THRONG_MCP_DEPTH` (default 0), sets `+1` for the child; `depth + 1 > max_depth (2)` → tool error `depth_exceeded` before spawn. A nested claude session sees the same user-scope server; the guard exists for it.
- `timeout_s` default 21600. Handshake 60 s. Elicitation 10 min. All in config.
- Progress (`notifications/progress`, when a `progressToken` arrived): on every `tool_call` (title), on agent text (at most once per 2 s), heartbeat every 30 s with elapsed time. This keeps Claude Code's idle timeout (30 min) from firing on long turns.
- Prompt prefix (`prompt.ts`), always: the agent runs as a nested session and its final message goes back to the caller as the result. No rules on how to work (orchestration, workflows, commits): that is the caller's prompt, not the server's business.

## 8. Config, sessions, logs

`~/.config/throng/config.yaml` (optional, path via `THRONG_MCP_CONFIG`). Session records live under `~/.cache/throng` (path via `THRONG_MCP_CACHE_DIR`). All env vars of the server use the `THRONG_MCP_` prefix.
```yaml
harness_mode: auto           # auto | ask; global default
permission_answers: deny     # auto | allow | deny | elicit; global default
# permissions: auto          # shorthand for the pair above: auto | allow_all | deny_all | elicit (§5)
harnesses:
  opencode:
    command: /opt/opencode
    args: [acp]
    env: { X: "1" }
  codex:
    harness_mode: ask        # per-harness override, key by key
    permission_answers: elicit
  claude:
    env: { ANTHROPIC_BASE_URL: "..." }
custom_harnesses:            # §4.1; ids are letters, digits, ".", "_", "-"
  kimi:
    command: kimi            # required
    args: [acp]
    env: { X: "1" }
    permissions: allow_all   # the shorthand works per harness too
    auto_mode:               # harness_mode auto
      mode: yolo
      config_options: { permission: bypass }
      args: []
      env: {}
    ask_mode:                # harness_mode ask; same keys
      mode: default
limits:
  timeout_s: 21600
  handshake_s: 60
  elicitation_s: 600
  max_concurrency: 10
  max_depth: 2
```
Config validation with zod; an error goes to stderr at server start and into `list_harnesses.reason`. `harnesses` takes only the built-in ids. `permissions` next to `harness_mode` or `permission_answers` at the same place is a config error (§5). A custom harness entry without `command`, or an id outside letters, digits, `.`, `_`, `-`, is a config error.

Session records: `~/.cache/throng/sessions/<session_id>.json` = `{ harness, model, effort, cwd, description, created_at, last_used_at, resumable?, turn_started_at?, turn_pid?, last_result? | last_error? }`, keyed by the harness's own ACP session id (UUID-like in all three; collisions across harnesses are not a practical concern). Written when the ACP session exists, updated on every turn: `turn_started_at` and `turn_pid` (the server process running the turn) are set while a turn runs and cleared with the turn's `last_result` (the success payload) or `last_error` (the failure payload). Only the turn that holds the session lock writes these fields: a call that fails before taking the lock (guards, a cancel while queued) returns its error to the caller and leaves the record alone. `resumable` is written once, with the record: whether a later turn can continue the session, as the handshake of the turn that created it showed: the adapter advertised `sessionCapabilities.resume`, or the harness continues through `session/load` (`continueViaLoad`, §4.1) and the adapter advertised `loadSession`. A record without it (written by an earlier version) is treated as resumable until the handshake says otherwise.

Records are shared by every throng server instance on the machine (each harness spawns its own, §3.5), so `turn_pid` is what tells "running in another process" from "died": at startup a record with `turn_started_at` whose `turn_pid` is not alive (or is this process's own pid, which can't own a turn yet) gets `last_error` = `transport_lost`, "turn interrupted: the throng server process that ran it is gone" (§3.7); a record owned by a live pid is left alone, and `wait_thronglet` on it polls the record once a second. Records survive server restarts. The queue is not persisted: messages queued behind a turn that dies with the server are lost, and `list_thronglets` says so through the failed state.

Logs: server stderr has short lines (worker start/stop, errors, every permission decision, each call's outcome). throng keeps no transcripts: the full history of a session is in the harness's own log, found by `session_id` (Claude Code `~/.claude/projects/`, Codex `~/.codex/sessions/`, OpenCode its storage). Rotation: session records older than 14 days are deleted at start.

## 9. Package, language, tests

- `package.json`: published to npm, `type: module`, `bin: { throng-mcp: dist/mcp.js }`, `files: [dist, skills, docs, README.md, LICENSE]`, `engines.node: ^22.13 || >=24`. pnpm. Runtime libraries: `@modelcontextprotocol/server` ^2, `@agentclientprotocol/sdk` ^1.5.0, `ajv` ^8, `zod` ^4, `yaml` ^2; they are `devDependencies` bundled into `dist/`, so the package has no runtime dependencies. Other dev: `typescript` (6.x: typescript-eslint has no support for the 7.x native compiler package yet), `@types/node`, `vitest`, `eslint` + `typescript-eslint` (`strictTypeChecked` + `stylisticTypeChecked`), `prettier`, `lefthook`, `tsdown`, `@changesets/cli` + `@changesets/changelog-github`, `@modelcontextprotocol/client` (tests and smoke). No adapters (§4.1).
- Development, tests and smoke run the sources with `node src/mcp.ts`, no transpilation (type stripping, Node >= 22.18 or 24): no `enum`, `namespace`, parameter properties, `import =`. tsconfig: `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `module: nodenext`, `noEmit`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `resolveJsonModule`. Imports with `.ts`.
- Published as a tsdown bundle (`tsdown.config.ts`), since Node refuses to strip types under `node_modules`: one ESM entry for Node 22, `dist/mcp.js` (the bin). The bundle is self-contained: tsdown bundles `devDependencies`, which hold every runtime library, and a rolldown plugin (`scripts/build/third-party-licenses.ts`) writes `dist/THIRD_PARTY_LICENSES.md` with the name, version, license and license text of every package with code in the bundle. `package.json` (the version) is a JSON import, inlined into the bundle. `dist/` is ignored by git, prettier and eslint.
- Scripts: `pnpm build` (`tsdown`; also `prepack`), `pnpm typecheck` (`tsc --noEmit`), `pnpm test` (`vitest --run`; `pnpm test:watch` for watch mode), `pnpm lint` (`eslint .`), `pnpm fmt` (`prettier --write`), `pnpm smoke:<harness>`. The `ci:*` variants are what GitHub Actions runs (`.github/workflows/ci.yml`: lint, typecheck, prettier check, `ci:build`, tests on Node 22, 24 and 26, `ci:changesets` = `changeset status --since=origin/main`). Releases: `pnpm changeset` (`changeset add`); `.github/workflows/release.yml` on push to main runs `ci:version` (`changeset version`, then `scripts/sync-version.ts` copies the version into `server.json`, the plugin manifest and the pinned `npx` commands) or `ci:publish` (`ci:build` + `changeset publish`) through `changesets/action`. The lefthook pre-commit hook runs fmt, lint --fix and typecheck.
- `scripts/pack.test.ts` (part of `pnpm test`) checks the package as npm ships it: `pnpm pack` into a temp dir, the tarball holds only `dist/`, `skills/`, `docs/`, README, LICENSE and `package.json`. Its `package.json` has no `dependencies` or `peerDependencies`, `dist/THIRD_PARTY_LICENSES.md` is there and names `@modelcontextprotocol/server` and `zod`, and `dist/` is under 2 MB. Unpacked, with no `node_modules` at all, `node dist/mcp.js` answers `list_harnesses` and returns `structured` for a `run_thronglet` with a `schema` on the fake agent.
- Tests without an LLM: `test/fake-agent` is an ACP agent on the agent-side SDK, scenarios via env (`FAKE_SCENARIO=echo|permission|json-valid|json-fenced|json-after-tool|json-invalid-then-valid|json-missing|resume|hang|crash-on-prompt|notice`, the full list in `test/fake-agent/index.ts`). They cover Worker, collector, permissions (all 8 harness_mode × permission_answers combinations, the `permissions` shorthand, elicit and auto through a fake MCP client with and without the capability), structured (whole-message and fenced JSON, narration before a tool call ignored, both re-prompt branches), the Tasks extension on 2026-07-28 over a raw JSON-RPC driver (`test/mcp-server.ts`), resume, timeouts, cancel, tree kill (fake-agent spawns a grandchild `sleep`, gone after close), depth, semaphore, agent-spec parsing.
- Smoke on real harnesses (manual, one at a time; commands in [development.md](development.md#smoke), per-stage lists in the backlog tasks): claude/codex/opencode × `auto`, opencode with a custom provider, Esc → no orphans, a call > 2 min from the main session goes to the background; v2 adds codex+schema, resume with a follow-up question, elicit from an interactive session.

## 10. Stages

- **v1 = MVP**: `run_thronglet` with the `auto` policy, `list_harnesses`, three harnesses. Enough to call it from a real session.
- **v2**: structured output, permission policies `allow_all | deny_all | elicit`, sessions as turns (decision-6): `send_message` with a per-session queue and `steer` replaces `resume_thronglet`, background turns with `wait_thronglet`, `list_thronglets`, `cancel_thronglet` (THRONG-9, 11, 12, 13).
- Later: §11.

Tasks, their acceptance criteria and dependencies live in Backlog.md: milestones `v1` and `v2` (`backlog task list -m v1 --plain`).

## 11. Later iterations (not v1)

- File access modes `read-only | read-write | sandbox`: read-only = Claude `plan` mode + `deny_all` on edit kinds, Codex `read-only` sandbox via `CODEX_CONFIG`, OpenCode `permission.edit = deny`. Sandbox is an open question.
- ACP v2: `session/prompt` no longer closes the turn, stop arrives in `state_update`; `tool_call` merges into `tool_call_update`. Isolated in Worker/collector.
