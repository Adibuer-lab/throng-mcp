import type { PromptResponse, SessionNotification } from '@agentclientprotocol/sdk';
import { statSync } from 'node:fs';
import { Collector } from './acp/collector.ts';
import type { WorkerHooks } from './acp/types.ts';
import { continuation, startWorker } from './acp/worker.ts';
import { type AgentSpec, formatAgentSpec } from './agent-spec.ts';
import type { LoadedConfig } from './config.ts';
import {
    type FailureContext,
    type JsonSchemaObject,
    type RunFailure,
    type RunSuccess,
    ThrongError,
    toThrongError,
} from './contract.ts';
import { harnessFor, harnessIds } from './harnesses/index.ts';
import { applyConfigOption, selectEffort, selectModel } from './harnesses/select.ts';
import { RunLifecycle } from './lifecycle.ts';
import { log } from './log.ts';
import {
    createPermissionBridge,
    deciderFor,
    type Elicitation,
    elicits,
    type PermissionBridge,
    resolvePermissions,
} from './permissions.ts';
import type { Progress } from './progress.ts';
import { buildCorrectivePrompt, buildPrompt } from './prompt.ts';
import type { SessionRegistry } from './registry.ts';
import type { Semaphore } from './semaphore.ts';
import { endTurn, type SessionRecord, updateSessionRecord, writeSessionRecord } from './sessions.ts';
import { compileSchema, parseResult } from './structured/validate.ts';

// The pipeline shared by run_thronglet and send_message (DESIGN §3.2, §3.3, §4.2, §7):
// guards → session queue → semaphore → Worker → harness mode → model/effort → prompt → payload. The adapter's lifetime is in lifecycle.ts.

export interface RunContext {
    loaded: LoadedConfig;
    /** This server's depth (`THRONG_MCP_DEPTH`). */
    depth: number;
    semaphore: Semaphore;
    /** One per process: the per-session turn queue (DESIGN §3.3). */
    sessions: SessionRegistry;
    /** The MCP call's `extra.signal` (client cancel or transport close), or a background turn's detached controller. */
    signal: AbortSignal;
    progress: Progress;
    /** Environment for the adapter PATH lookup; the server's own by default. */
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    cacheDir: string;
    /** How long a cancelled prompt may take to settle before the worker is closed; 5000 by default. */
    cancelGraceMs?: number;
    /** Passed to the Worker (stdin close → SIGTERM → SIGKILL steps); the Worker's default otherwise. */
    exitGraceMs?: number;
    /** Right before the first prompt goes out, once the session record says the turn runs (background acceptance, §3.6). */
    onTurnStarted?: (sessionId: string) => void;
    /** The MCP client's elicitation; undefined when the client lacks the capability (permission_answers `elicit` then fails). */
    elicitation?: Elicitation;
}

export type RunOutcome = { ok: true; payload: RunSuccess } | { ok: false; payload: RunFailure };

export const DEFAULT_CANCEL_GRACE_MS = 5000;
const QUEUE_WARNING_MS = 1000;
const CANCELLED_BY_TOOL = 'cancelled by cancel_thronglet';
const CANCELLED_BY_STEER = 'cancelled by steer';
const MAX_CORRECTIVE_PROMPTS = 2;
/** Stop reasons after which a missing or invalid structured result gets a corrective prompt (DESIGN §6). */
const CORRECTABLE_STOPS: readonly string[] = ['end_turn', 'max_tokens', 'max_turn_requests'];

/** What to start: a new session from the agent spec, or an earlier one from its session record. */
export type RunRequest =
    | { kind: 'new'; spec: AgentSpec; cwd: string; description: string }
    | { kind: 'resume'; sessionId: string; record: SessionRecord };

/** A tool call as the shared pipeline sees it; built by the tool (src/mcp/tools/). */
export interface Call {
    /** Tool name, for the log. */
    tool: string;
    prompt: string;
    /** Already compiled by the tool's input check (schemaField). */
    schema: JsonSchemaObject | undefined;
    timeout_s: number | undefined;
    logFields: Record<string, unknown>;
    /** send_message's steer (DESIGN §3.3): cancel the session's running turn and take the lock next. */
    steer?: boolean;
    /** Throws a ThrongError when there is nothing to start (bad agent spec, no session record). */
    request: () => Promise<RunRequest>;
}

/** Runs one run_thronglet / send_message call. Never throws: every failure is a `{ ok: false }` payload with an ErrorCode. */
export async function runCall(call: Call, ctx: RunContext): Promise<RunOutcome> {
    const now = ctx.now ?? Date.now;
    const t0 = now();
    let waitedMs = 0;
    const durationS = () => Math.round((now() - t0 - waitedMs) / 100) / 10;

    const warnings: string[] = [];
    const collector = new Collector();
    // The turn's own controller on the session's registry entry: cancel_thronglet aborts it (DESIGN §3.8), a steer
    // aborts it with its message as the reason (§3.3).
    const cancel = new AbortController();
    const signal = AbortSignal.any([ctx.signal, cancel.signal]);
    const cancelledByTool = () => {
        const reason: unknown = cancel.signal.reason;
        return typeof reason === 'string' ? reason : CANCELLED_BY_TOOL;
    };
    const lifecycle = new RunLifecycle(signal, () =>
        cancel.signal.aborted ? cancelledByTool() : 'cancelled by the client'
    );
    let bridge: PermissionBridge | undefined;
    let sessionId: string | undefined;
    /** Releases the session's turn lock; given back once the adapter is gone and the record is updated. */
    let unlockSession: (() => void) | undefined;
    /** The session whose lock this call holds: only the holder writes the turn's fields into the record. */
    let lockedId: string | undefined;
    /** Takes `cancel` off the session's registry entry; called once the outcome is fixed. */
    let detachTurn: (() => void) | undefined;
    /** Mode the permission setup requests; the agent may fall back to another one (claude: auto → acceptEdits). */
    let requestedMode: string | undefined;
    /** Text of the most recent turn that had any; the collector only keeps the current turn. */
    let lastText = '';

    const warn = (text: string) => {
        if (!warnings.includes(text)) warnings.push(text);
    };
    const allWarnings = () => [...new Set([...warnings, ...collector.warnings])];
    const context = (): FailureContext => {
        if (sessionId === undefined) return {};
        const out: FailureContext = { session_id: sessionId, usage: collector.usage };
        const text = collector.text || lastText;
        if (text) out.text = text;
        return out;
    };

    const onUpdate = (notification: SessionNotification) => {
        collector.handle(notification);
        const { update } = notification;
        if (update.sessionUpdate === 'tool_call') ctx.progress.tool(update.title);
        else if (update.sessionUpdate === 'agent_message_chunk') ctx.progress.text(collector.text.length);
        else if (
            update.sessionUpdate === 'current_mode_update' &&
            requestedMode &&
            update.currentModeId !== requestedMode
        ) {
            warn(`permission mode "${requestedMode}" not applied: the agent switched to "${update.currentModeId}"`);
        }
    };

    const run = async (): Promise<RunSuccess> => {
        const request = await call.request();
        const target =
            request.kind === 'new'
                ? {
                      harness: request.spec.harness,
                      model: request.spec.model,
                      effort: request.spec.effort,
                      cwd: request.cwd,
                  }
                : request.record;

        // Guards, all before spawn.
        const { loaded } = ctx;
        // A broken config might have meant stricter permissions: never run on the defaults.
        if (loaded.error) throw new ThrongError('harness_unavailable', `config error: ${loaded.error}`);
        const { config } = loaded;
        const def = harnessFor(target.harness, config);
        if (!def) {
            const where =
                request.kind === 'new'
                    ? `agent spec "${formatAgentSpec(request.spec)}"`
                    : `session ${request.sessionId}`;
            throw new ThrongError(
                'harness_unavailable',
                `Unknown harness "${target.harness}" in ${where}; valid harnesses: ${harnessIds(config).join(', ')}`
            );
        }
        const { mode, answers, answersKey } = resolvePermissions(config, target.harness);
        if (answers === 'elicit' && !ctx.elicitation) {
            const instead = /(^|\.)permissions$/.test(answersKey)
                ? 'auto, allow_all or deny_all'
                : 'auto, allow or deny';
            throw new ThrongError(
                'elicitation_unsupported',
                `${answersKey} "elicit" needs an MCP client that supports elicitation, and this one does not; set ${answersKey} in the throng config to ${instead}`
            );
        }
        const toHuman = elicits(answers, ctx.elicitation);
        const permissions = createPermissionBridge(
            decision => {
                log.info('permission', { tool: call.tool, session: sessionId, ...decision });
                // The caller learns what the agent was refused: nobody may have seen the request.
                if (decision.refused) warn(`permission refused: ${decision.title} (${decision.kind})`);
            },
            deciderFor(answers, {
                ...(ctx.elicitation ? { elicitation: ctx.elicitation } : {}),
                elicitationTimeoutMs: config.limits.elicitation_s * 1000,
                description: request.kind === 'new' ? request.description : request.record.description,
            })
        );
        bridge = permissions;
        const maxDepth = config.limits.max_depth;
        if (ctx.depth + 1 > maxDepth) {
            throw new ThrongError(
                'depth_exceeded',
                `nested run would be at depth ${ctx.depth + 1}, max_depth is ${maxDepth} (this server runs at depth ${ctx.depth})`
            );
        }
        collector.preTurnNoise = def.preTurnNoise ?? [];
        const resolution = def.resolve(config, ctx.env);
        if (!resolution.available) throw new ThrongError('harness_unavailable', resolution.reason);
        // spawn would fail with ENOENT anyway; checking first gives a message that names the cause.
        if (!isDirectory(target.cwd)) {
            const what = request.kind === 'resume' ? "the session record's cwd" : 'cwd';
            throw new ThrongError('spawn_failed', `${what} does not exist or is not a directory: ${target.cwd}`);
        }

        // Queue wait (the session's own queue, then the semaphore) counts neither toward timeout_s nor toward
        // duration_s (DESIGN §7). Session lock first: a turn waiting for its session holds no slot.
        const onQueued = (behind: 'session' | 'slot') => (waiting: number) => ctx.progress.queued(waiting, behind);
        // `acquire` puts `cancel` on the registry entry synchronously, before the call starts to wait.
        const lockSession = async (id: string, front = false) => {
            detachTurn = () => ctx.sessions.detachTurn(id, cancel);
            unlockSession = await ctx.sessions.acquire(id, {
                signal,
                controller: cancel,
                onQueued: onQueued('session'),
                front,
            });
            lockedId = id;
        };
        const queuedAt = now();
        try {
            if (request.kind === 'resume') {
                // Steer: only the running turn is cancelled; the queued ones run after this one.
                if (call.steer && !signal.aborted) ctx.sessions.holder(request.sessionId)?.abort(CANCELLED_BY_STEER);
                await lockSession(request.sessionId, call.steer);
            }
            await lifecycle.acquire(ctx.semaphore, onQueued('slot'));
        } finally {
            waitedMs = now() - queuedAt;
        }
        if (waitedMs > QUEUE_WARNING_MS) warnings.push(`queued ${(waitedMs / 1000).toFixed(1)} s`);
        lifecycle.arm(call.timeout_s ?? config.limits.timeout_s);
        ctx.progress.started();

        if (answers === 'auto' && !ctx.elicitation) {
            log.info('permission_answers auto: the client has no form elicitation, permission requests are rejected', {
                tool: call.tool,
                harness: target.harness,
            });
        }
        const setup = def.permissionSetup(mode);
        if (setup.warning) warn(setup.warning);
        const { launch } = resolution;
        const hooks: WorkerHooks = {
            onUpdate,
            onPermission: request => {
                if (toHuman) ctx.progress.tool(`permission: ${request.toolCall.title ?? request.toolCall.toolCallId}`);
                return permissions.answer(request);
            },
            onWarning: warn,
        };
        const worker = await lifecycle.start(
            startWorker(
                {
                    command: launch.command,
                    args: [...launch.args, ...(setup.args ?? [])],
                    env: { ...launch.env, ...setup.env },
                    cwd: target.cwd,
                    depth: ctx.depth,
                    ...(def.authMethodId !== undefined ? { authMethodId: def.authMethodId } : {}),
                    ...(def.loginHint !== undefined ? { loginHint: def.loginHint } : {}),
                },
                request.kind === 'new'
                    ? {
                          kind: 'new',
                          cwd: target.cwd,
                          mcpServers: [],
                          ...(setup.newSessionMeta ? { meta: setup.newSessionMeta } : {}),
                      }
                    : {
                          kind: 'resume',
                          sessionId: request.sessionId,
                          cwd: target.cwd,
                          mcpServers: [],
                          ...(def.continueViaLoad ? { allowLoad: true } : {}),
                      },
                hooks,
                {
                    handshakeMs: config.limits.handshake_s * 1000,
                    ...(ctx.exitGraceMs !== undefined ? { exitGraceMs: ctx.exitGraceMs } : {}),
                }
            )
        );

        sessionId = worker.session.sessionId;
        if (request.kind === 'new') {
            // A brand-new id is never contended, but the lock is taken before the record exists: a send_message that
            // reads the record must queue behind this turn.
            await lockSession(sessionId);
            const createdAt = new Date(now()).toISOString();
            await writeSessionRecord(ctx.cacheDir, sessionId, {
                harness: target.harness,
                model: target.model,
                ...(target.effort ? { effort: target.effort } : {}),
                cwd: target.cwd,
                description: request.description,
                created_at: createdAt,
                last_used_at: createdAt,
                resumable: continuation(worker.session.agentCapabilities, def.continueViaLoad === true) !== undefined,
                turn_started_at: createdAt,
                turn_pid: process.pid,
            }).catch((err: unknown) => {
                log.warn('session record not written', { session: sessionId, error: errorText(err) });
                warnings.push(
                    `session record not written (${errorText(err)}); send_message will not find this session`
                );
            });
        }

        // A fresh adapter process starts in its defaults, so a resumed session gets mode, the harness mode's config
        // options, model and effort again (§3.3). The mode is strict: failing to set it fails the run; the config options
        // are best effort (§4.1). Model before effort: effort values may depend on it.
        if (setup.modeId) {
            requestedMode = setup.modeId;
            await lifecycle.guard(worker.setMode(setup.modeId));
        }
        for (const option of setup.configOptions ?? []) {
            const warning = await lifecycle.guard(applyConfigOption(def, worker, option));
            if (warning) warn(warning);
        }
        await lifecycle.guard(selectModel(worker, target.model));
        if (target.effort) {
            const warning = await lifecycle.guard(selectEffort(def, worker, target.effort));
            if (warning) warnings.push(warning);
        }

        const turn = async (text: string): Promise<PromptResponse> => {
            collector.startTurn();
            const response = await lifecycle.turn(worker.prompt(text), ctx.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS, {
                onCancel: () => bridge?.cancelAll(),
                onLateStop: late => collector.endTurn(late),
            });
            collector.endTurn(response);
            if (collector.text) lastText = collector.text;
            return response;
        };

        if (request.kind === 'resume') {
            const startedAt = new Date(now()).toISOString();
            await updateSessionRecord(ctx.cacheDir, sessionId, {
                turn_started_at: startedAt,
                turn_pid: process.pid,
            }).catch((err: unknown) =>
                log.warn('session record not updated', { session: sessionId, error: errorText(err) })
            );
        }
        // Structured output (DESIGN §6): the result is read from each turn's final message, with at most two re-prompts.
        const compiled = call.schema ? compileSchema(call.schema) : undefined;
        ctx.onTurnStarted?.(sessionId);
        let response = await turn(buildPrompt(call.prompt, call.schema));
        for (let corrective = 0; compiled; corrective++) {
            const parsed = parseResult(collector.finalText, compiled);
            if (parsed.kind === 'ok') return finish(response, sessionId, parsed);
            if (!CORRECTABLE_STOPS.includes(response.stopReason)) break;
            if (corrective === MAX_CORRECTIVE_PROMPTS) {
                throw parsed.kind === 'invalid'
                    ? new ThrongError('structured_invalid', `last result does not match the schema: ${parsed.errors}`)
                    : new ThrongError(
                          'structured_missing',
                          `agent's final message held no JSON after ${MAX_CORRECTIVE_PROMPTS} corrective prompts`
                      );
            }
            log.info('structured result missing or invalid, sending a corrective prompt', {
                tool: call.tool,
                session: sessionId,
                attempt: corrective + 1,
                last: parsed.kind,
            });
            response = await turn(buildCorrectivePrompt(parsed));
        }
        return finish(response, sessionId);
    };

    /** `structured` is the turn's valid result, returned in place of `text`. */
    const finish = (response: PromptResponse, id: string, structured?: { result: unknown }): RunSuccess => {
        const text = collector.text;
        switch (response.stopReason) {
            case 'end_turn':
                if (!text && !structured)
                    throw new ThrongError('empty_result', 'agent ended the turn without a message');
                break;
            case 'max_tokens':
            case 'max_turn_requests':
                break;
            case 'refusal':
                throw new ThrongError('refusal', 'agent refused the task (stop_reason refusal)');
            case 'cancelled':
                throw new ThrongError('cancelled', 'agent cancelled the turn itself (stop_reason cancelled)');
            default:
                throw new ThrongError('agent_error', `unknown stop_reason ${JSON.stringify(response.stopReason)}`);
        }
        const payload: RunSuccess = {
            session_id: id,
            ...(structured ? { structured: structured.result } : { text }),
            stop_reason: response.stopReason,
            usage: collector.usage,
            duration_s: durationS(),
        };
        const all = allWarnings();
        if (all.length) payload.warnings = all;
        return payload;
    };

    const failure = (err: unknown): RunFailure => {
        const e = toThrongError(err, context());
        const payload: RunFailure = { code: e.code, message: e.message, duration_s: durationS() };
        if (e.context.session_id !== undefined) payload.session_id = e.context.session_id;
        if (e.context.text) payload.text = e.context.text;
        if (e.context.usage !== undefined) payload.usage = e.context.usage;
        const all = [...new Set([...(e.context.warnings ?? []), ...allWarnings()])];
        if (all.length) payload.warnings = all;
        return payload;
    };

    let outcome: RunOutcome;
    try {
        outcome = { ok: true, payload: await run() };
    } catch (err) {
        outcome = { ok: false, payload: failure(err) };
    }
    // The outcome is fixed here: from now on cancel_thronglet finds nothing to cancel. One that came after the last
    // guard but before this point still wins, so its `cancelled_turn: true` and the recorded outcome agree.
    detachTurn?.();
    // A cancel_thronglet / steer abort names itself, whichever wait it interrupted (a slot wait has its own message).
    if (cancel.signal.aborted) {
        if (outcome.ok) outcome = { ok: false, payload: failure(new ThrongError('cancelled', cancelledByTool())) };
        else if (outcome.payload.code === 'cancelled') outcome.payload.message = cancelledByTool();
    }

    try {
        ctx.progress.done();
        bridge?.cancelAll();
        await lifecycle.close();
        // A failure before the lock (guards, a cancel while queued) leaves the record to the turn that holds it.
        if (lockedId !== undefined) {
            const id = lockedId;
            await updateSessionRecord(ctx.cacheDir, id, endTurn(outcome, new Date(now()))).catch((err: unknown) =>
                log.warn('session record not updated', { session: id, error: errorText(err) })
            );
        }
    } catch (err) {
        log.error('run cleanup failed', { error: errorText(err) });
    } finally {
        if (unlockSession) lifecycle.whenGone(unlockSession);
    }
    log.info(`${call.tool} done`, {
        ...call.logFields,
        code: outcome.ok ? 'ok' : outcome.payload.code,
        session: sessionId,
        duration_s: outcome.payload.duration_s,
    });
    return outcome;
}

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
