import { randomUUID } from 'node:crypto';
import {
    CLIENT_CAPABILITIES_META_KEY,
    type ClientCapabilities,
    type ElicitRequestFormParams,
    type ElicitResult,
    type McpServer,
    MissingRequiredClientCapabilityError,
    ProtocolError,
    ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MAX_TIMER_MS } from '../lifecycle.ts';
import { log } from '../log.ts';
import type { Elicitation } from '../permissions.ts';
import type { Progress } from '../progress.ts';
import { queuedMessage, writingMessage } from './progress.ts';
import type { ToolResult } from './result.ts';

// MCP Tasks extension (io.modelcontextprotocol/tasks, protocol revision 2026-07-28): a long tools/call answers with a
// task handle at once and the client polls tasks/get for the result (DESIGN §3.9). Tasks live in this process only: a
// stdio server ends with its client, and an unknown id is answered with InvalidParams.

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

/** Polling hint for tasks/get: a permission question waiting on the human surfaces within one interval. */
const POLL_INTERVAL_MS = 5000;
/** How long a finished task stays readable, so that a client polling late still gets its result. */
const RETAIN_MS = 60 * 60 * 1000;

type TaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';
const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

interface Question {
    request: { method: 'elicitation/create'; params: ElicitRequestFormParams };
    answer: (result: ElicitResult) => void;
}

interface TaskRecord {
    taskId: string;
    status: TaskStatus;
    statusMessage?: string;
    createdAt: string;
    lastUpdatedAt: string;
    result?: ToolResult;
    /** Message of an internal failure (`failed`). */
    error?: string;
    controller: AbortController;
    questions: Map<string, Question>;
}

type TaskChange = Partial<Pick<TaskRecord, 'status' | 'statusMessage' | 'result' | 'error'>>;

/** The CreateTaskResult of a tools/call: the task's state with `resultType: 'task'`. */
export type TaskHandle = Record<string, unknown> & { resultType: 'task' };

/** What a task-backed run gets in place of the call's own signal, progress and elicitation. */
export interface TaskScope {
    signal: AbortSignal;
    progress: Progress;
    elicitation?: Elicitation;
}

/** The client capabilities a 2026-07-28 request carries in its envelope. */
function clientCapabilities(envelope: Record<string, unknown> | undefined): ClientCapabilities | undefined {
    return envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
}

/** Whether this tools/call may be answered with a task: the client listed the extension in the request's capabilities. */
export function clientAcceptsTasks(envelope: Record<string, unknown> | undefined): boolean {
    return clientCapabilities(envelope)?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/** Whether the request's client takes form elicitation: `form`, or an empty `elicitation` object (form only). */
function clientElicits(envelope: Record<string, unknown> | undefined): boolean {
    const elicitation = clientCapabilities(envelope)?.elicitation;
    return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

export class TaskStore {
    readonly #tasks = new Map<string, TaskRecord>();
    #questionKeys = 0;

    /**
     * Creates the task, starts `work` detached from the request, and returns the CreateTaskResult. The run gets the
     * task's elicitation when the request's client takes form elicitation.
     */
    start(envelope: Record<string, unknown> | undefined, work: (scope: TaskScope) => Promise<ToolResult>): TaskHandle {
        const now = new Date().toISOString();
        const task: TaskRecord = {
            taskId: randomUUID(),
            status: 'working',
            createdAt: now,
            lastUpdatedAt: now,
            controller: new AbortController(),
            questions: new Map(),
        };
        this.#tasks.set(task.taskId, task);
        const scope: TaskScope = { signal: task.controller.signal, progress: this.#progress(task) };
        if (clientElicits(envelope)) scope.elicitation = this.#elicitation(task);
        work(scope).then(
            result => this.#finish(task, { status: 'completed', result }),
            (err: unknown) => {
                const error = err instanceof Error ? err.message : String(err);
                log.error('task failed', { task: task.taskId, error });
                this.#finish(task, { status: 'failed', error });
            }
        );
        return { resultType: 'task', ...this.#view(task) };
    }

    get(taskId: string): Record<string, unknown> {
        const task = this.#find(taskId);
        const view = this.#view(task);
        if (task.status === 'input_required')
            view.inputRequests = Object.fromEntries([...task.questions].map(([key, q]) => [key, q.request]));
        if (task.status === 'completed') view.result = task.result;
        if (task.status === 'failed') view.error = { code: ProtocolErrorCode.InternalError, message: task.error };
        return view;
    }

    /** Hands each answer to the question waiting on its key; unknown or answered keys are ignored. */
    update(taskId: string, responses: Record<string, unknown>): void {
        const { questions } = this.#find(taskId);
        for (const [key, response] of Object.entries(responses)) questions.get(key)?.answer(response as ElicitResult);
    }

    cancel(taskId: string): void {
        const task = this.#find(taskId);
        if (TERMINAL.has(task.status)) return;
        task.controller.abort();
        this.#finish(task, { status: 'cancelled', statusMessage: 'cancelled by the client' });
    }

    #find(taskId: string): TaskRecord {
        const task = this.#tasks.get(taskId);
        if (!task) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Failed to retrieve task: Task not found');
        return task;
    }

    #view(task: TaskRecord): Record<string, unknown> {
        return {
            taskId: task.taskId,
            status: task.status,
            ...(task.statusMessage !== undefined ? { statusMessage: task.statusMessage } : {}),
            createdAt: task.createdAt,
            lastUpdatedAt: task.lastUpdatedAt,
            ttlMs: null,
            pollIntervalMs: POLL_INTERVAL_MS,
        };
    }

    /** Changes a task that hasn't ended; a terminal state is final. */
    #set(task: TaskRecord, change: TaskChange): void {
        if (TERMINAL.has(task.status)) return;
        Object.assign(task, change);
        task.lastUpdatedAt = new Date().toISOString();
    }

    #finish(task: TaskRecord, end: TaskChange & { status: TaskStatus }): void {
        if (TERMINAL.has(task.status)) return;
        this.#set(task, end);
        setTimeout(() => this.#tasks.delete(task.taskId), RETAIN_MS).unref();
    }

    /** Progress as the task's statusMessage, read on the next tasks/get. */
    #progress(task: TaskRecord): Progress {
        const say = (statusMessage: string) => this.#set(task, { statusMessage });
        return {
            queued: position => say(queuedMessage(position)),
            started: () => say('running'),
            waiting: () => say('waiting'),
            tool: title => say(title),
            text: chars => say(writingMessage(chars)),
            done: () => undefined,
            idle: () => Promise.resolve(),
        };
    }

    /** A question to the human as one of the task's input requests, answered through tasks/update. */
    #elicitation(task: TaskRecord): Elicitation {
        return {
            ask: (params, { signal, timeoutMs }) =>
                new Promise<ElicitResult>((resolve, reject) => {
                    const key = `elicitation-${++this.#questionKeys}`;
                    const stop = AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeoutMs, MAX_TIMER_MS))]);
                    const settle = () => {
                        stop.removeEventListener('abort', onStop);
                        task.questions.delete(key);
                        if (task.status === 'input_required' && task.questions.size === 0)
                            this.#set(task, { status: 'working' });
                    };
                    const onStop = () => {
                        settle();
                        reject(stop.reason instanceof Error ? stop.reason : new Error('elicitation cancelled'));
                    };
                    stop.addEventListener('abort', onStop, { once: true });
                    task.questions.set(key, {
                        request: { method: 'elicitation/create', params },
                        answer: result => {
                            settle();
                            resolve(result);
                        },
                    });
                    this.#set(task, { status: 'input_required' });
                }),
        };
    }
}

/** tasks/get, tasks/update and tasks/cancel, served to clients that list the extension; the server advertises it. */
export function registerTaskMethods(server: McpServer, store: TaskStore): void {
    const requireExtension = (envelope: Record<string, unknown> | undefined) => {
        if (!clientAcceptsTasks(envelope))
            throw new MissingRequiredClientCapabilityError({
                requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
            });
    };
    const params = z.object({ taskId: z.string() });
    server.server.setRequestHandler('tasks/get', { params }, ({ taskId }, ctx) => {
        requireExtension(ctx.mcpReq.envelope);
        return store.get(taskId);
    });
    server.server.setRequestHandler('tasks/update', { params }, ({ taskId }, ctx) => {
        requireExtension(ctx.mcpReq.envelope);
        store.update(taskId, ctx.mcpReq.inputResponses ?? {});
        return {};
    });
    server.server.setRequestHandler('tasks/cancel', { params }, ({ taskId }, ctx) => {
        requireExtension(ctx.mcpReq.envelope);
        store.cancel(taskId);
        return {};
    });
    server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
