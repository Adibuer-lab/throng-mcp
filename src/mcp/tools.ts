import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { TurnPending } from '../contract.ts';
import { startBackground } from '../background.ts';
import { type LoadedConfig, readDepth } from '../config.ts';
import type { Elicitation } from '../permissions.ts';
import type { RunContext, RunOutcome } from '../run.ts';
import type { SessionRegistry } from '../registry.ts';
import type { Semaphore } from '../semaphore.ts';
import { createProgress } from './progress.ts';
import { type ToolResult, toolResult } from './result.ts';
import { clientAcceptsTasks, registerTaskMethods, type TaskScope, type TaskStore } from './tasks.ts';
import * as cancelThronglet from './tools/cancel-thronglet.ts';
import * as listHarnesses from './tools/list-harnesses.ts';
import * as listThronglets from './tools/list-thronglets.ts';
import * as runThronglet from './tools/run-thronglet.ts';
import * as sendMessage from './tools/send-message.ts';
import * as waitThronglet from './tools/wait-thronglet.ts';

const TOOLS = [cancelThronglet, listHarnesses, listThronglets, runThronglet, sendMessage, waitThronglet];

/** Every tool name registerTools registers. */
export const TOOL_NAMES: readonly string[] = TOOLS.map(tool => tool.name);

export interface ToolDeps {
    loaded: LoadedConfig;
    /** One per process (DESIGN §7). */
    semaphore: Semaphore;
    /** One per process: the per-session turn queue (DESIGN §3.3). */
    sessions: SessionRegistry;
    cacheDir: string;
    /** One per process: calls in flight, which shutdown waits for; a connection may build more than one server. */
    inflight: Set<Promise<unknown>>;
}

/** The SDK's request context of a tool call. */
type CallContext = Pick<ServerContext, 'mcpReq'>;

/** What a tool file gets to register itself. */
export interface ToolEnv {
    loaded: LoadedConfig;
    sessions: SessionRegistry;
    cacheDir: string;
    /**
     * A call that lasts as long as its turn: a task when the request asks for one (DESIGN §3.9), otherwise the call
     * holds until `work` resolves and reports progress meanwhile. One JSON text block, isError on failure.
     */
    call(
        ctx: CallContext,
        work: (scope: TaskScope) => Promise<RunOutcome | { pending: TurnPending }>
    ): Promise<ToolResult>;
    /** Shared body of run_thronglet and send_message: `call` with the run's context. */
    callRun(ctx: CallContext, start: (ctx: RunContext) => Promise<RunOutcome>): Promise<ToolResult>;
    /**
     * The same with `background: true` (DESIGN §3.6): the run is detached from the call, which returns the
     * `TurnPending` once the turn runs (or is queued behind `sessionId`'s turn), or the failure that came before the turn.
     * Until then the call reports progress and its cancel stops the run.
     */
    callBackground(
        ctx: CallContext,
        start: (ctx: RunContext) => Promise<RunOutcome>,
        sessionId?: string
    ): Promise<ToolResult>;
    /** Marks a call in flight, so that shutdown waits for it. */
    track<T>(call: Promise<T>): Promise<T>;
}

/**
 * Registers every tool; one file per tool under tools/. Every result is one JSON text block (decision-2). `tasks`: the
 * Tasks extension's store, given on a 2026-07-28 connection only (DESIGN §3.9).
 */
export function registerTools(server: McpServer, deps: ToolDeps, tasks?: TaskStore): void {
    const { loaded, semaphore, sessions, cacheDir, inflight } = deps;
    const track = <T>(call: Promise<T>): Promise<T> => {
        inflight.add(call);
        call.finally(() => inflight.delete(call)).catch(() => {
            /* ignored */
        });
        return call;
    };

    // Capabilities are known only after initialize, so this is read per call. Background turns use it too: elicitInput
    // is server-level and does not need the call to stay open. A 2026-07-28 connection has no initialize and no
    // server-to-client requests: there the client capabilities are unset, and a question reaches the human only as a
    // task's input request. Both accessors are the SDK's 2025-era API, deprecated only for 2026-07-28.
    const elicitation = (): { elicitation: Elicitation } | undefined =>
        // eslint-disable-next-line @typescript-eslint/no-deprecated
        server.server.getClientCapabilities()?.elicitation?.form
            ? {
                  elicitation: {
                      ask: (params, { signal, timeoutMs }) =>
                          // eslint-disable-next-line @typescript-eslint/no-deprecated
                          server.server.elicitInput(params, { signal, timeout: timeoutMs }),
                  },
              }
            : undefined;

    const env: ToolEnv = {
        loaded,
        sessions,
        cacheDir,
        track,
        async call(ctx, work) {
            const { envelope, signal } = ctx.mcpReq;
            if (tasks && clientAcceptsTasks(envelope)) {
                const handle = tasks.start(envelope, async scope => toolResult(await track(work(scope))));
                // tools/call results are typed as CallToolResult, which hides the wire-only resultType; the SDK passes a
                // handler's resultType through to the wire.
                return handle as unknown as ToolResult;
            }
            const progress = createProgress(ctx.mcpReq);
            const outcome = await track(work({ signal, progress, ...elicitation() }));
            // A progress notification written after the result hits the client as an unknown token. Bounded: done() already
            // stopped new sends. After an abort the SDK drops the result anyway, so don't wait.
            if (!signal.aborted) await progress.idle();
            return toolResult(outcome);
        },
        callRun(ctx, start) {
            return env.call(ctx, scope =>
                start({ loaded, depth: readDepth(), semaphore, sessions, cacheDir, ...scope })
            );
        },
        async callBackground(ctx, start, sessionId) {
            const { signal } = ctx.mcpReq;
            const progress = createProgress(ctx.mcpReq);
            const result = await startBackground(
                start,
                { loaded, depth: readDepth(), semaphore, sessions, cacheDir, ...elicitation() },
                { ...(sessionId !== undefined ? { sessionId } : {}), track, progress, signal }
            );
            if (!signal.aborted) await progress.idle();
            return toolResult(result);
        },
    };

    for (const tool of TOOLS) tool.register(server, env);
    if (tasks) registerTaskMethods(server, tasks);
}
