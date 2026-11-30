import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ElicitResult } from '@modelcontextprotocol/server';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, type LoadedConfig } from './config.ts';
import type { RunFailure, RunSuccess } from './contract.ts';
import { HARNESSES } from './harnesses/index.ts';
import type { PermissionSetup } from './harnesses/types.ts';
import { log } from './log.ts';
import { createProgress, type ProgressNotification } from './mcp/progress.ts';
import type { Elicitation } from './permissions.ts';
import { noProgress, type Progress } from './progress.ts';
import { buildCorrectivePrompt, EXECUTOR_PREFIX } from './prompt.ts';
import { runThronglet } from './mcp/tools/run-thronglet.ts';
import { sendMessage } from './mcp/tools/send-message.ts';
import { SessionRegistry } from './registry.ts';
import type { RunContext, RunOutcome } from './run.ts';
import { Semaphore } from './semaphore.ts';
import { type SessionRecord, writeSessionRecord } from './sessions.ts';
import { type FakeCall, type FakeScenario, readFakeCalls } from '../test/fake-agent/index.ts';

const root = mkdtempSync(join(tmpdir(), 'throng-run-'));
const fakeAgent = fileURLToPath(new URL('../test/fake-agent/agent.ts', import.meta.url));
// PATH for the adapter lookup: only `node`, so no real adapter or harness binary is ever found.
const bin = join(root, 'bin');
mkdirSync(bin);
symlinkSync(process.execPath, join(bin, 'node'));
const env = { PATH: bin };
const work = join(root, 'work');
mkdirSync(work);

const tags: string[] = [];
afterAll(() => {
    for (const tag of tags) {
        try {
            execFileSync('pkill', ['-9', '-f', tag]);
        } catch {
            // nothing matched
        }
    }
    rmSync(root, { recursive: true, force: true });
});

function tagAlive(tag: string): boolean {
    try {
        execFileSync('pgrep', ['-f', tag]);
        return true;
    } catch {
        return false;
    }
}

async function waitFor(what: string, check: () => boolean, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) expect.unreachable(`timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function loadYaml(yaml: string): LoadedConfig {
    const path = join(root, `config-${randomUUID()}.yaml`);
    writeFileSync(path, yaml);
    return loadConfig({ THRONG_MCP_CONFIG: path });
}

/** Config whose `claude` harness is the fake agent in `scenario`; `agentEnv` is added to the adapter's env. */
function fakeClaude(
    scenario: FakeScenario,
    extra = '',
    agentEnv: Record<string, string> = {}
): { loaded: LoadedConfig; tag: string } {
    const tag = `fake-agent-${randomUUID()}`;
    tags.push(tag);
    const loaded = loadYaml(
        [
            'harnesses:',
            '  claude:',
            `    command: ${JSON.stringify(process.execPath)}`,
            `    args: [${JSON.stringify(fakeAgent)}, "--tag=${tag}"]`,
            `    env: ${JSON.stringify({ FAKE_SCENARIO: scenario, ...agentEnv })}`,
            extra,
            '',
        ].join('\n')
    );
    expect(loaded.error, loaded.error).toBe(undefined);
    return { loaded, tag };
}

function makeCtx(loaded: LoadedConfig, overrides: Partial<RunContext> = {}): RunContext {
    return {
        loaded,
        depth: 0,
        semaphore: new Semaphore(10),
        sessions: new SessionRegistry(),
        signal: new AbortController().signal,
        progress: noProgress,
        env,
        cacheDir: mkdtempSync(join(root, 'cache-')),
        cancelGraceMs: 1000,
        exitGraceMs: 300,
        ...overrides,
    };
}

function ok(outcome: RunOutcome): RunSuccess {
    expect(outcome.ok, `expected success, got ${JSON.stringify(outcome.payload)}`).toBe(true);
    return outcome.payload as RunSuccess;
}

function failed(outcome: RunOutcome, code: RunFailure['code']): RunFailure {
    expect(outcome.ok, `expected failure, got ${JSON.stringify(outcome.payload)}`).toBe(false);
    const payload = outcome.payload as RunFailure;
    expect(payload.code, payload.message).toBe(code);
    expect(typeof payload.duration_s).toBe('number');
    return payload;
}

interface RecordingProgress extends Progress {
    calls: string[];
}

function recordingProgress(): RecordingProgress {
    const calls: string[] = [];
    return {
        calls,
        queued: n => calls.push(`queued ${n}`),
        started: () => calls.push('started'),
        waiting: () => calls.push('waiting'),
        tool: title => calls.push(`tool ${title}`),
        text: () => calls.push('text'),
        done: () => calls.push('done'),
        idle: () => Promise.resolve(),
    };
}

/** The schema the fake agent's json-* scenarios are written against. */
const RESULT_SCHEMA = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
};

const input = (agent: string, extra: Record<string, unknown> = {}) => ({
    agent,
    prompt: 'do the thing',
    cwd: work,
    description: 'test run',
    ...extra,
});

describe('runThronglet', () => {
    it('echo: success payload, session record', async () => {
        const { loaded, tag } = fakeClaude('echo');
        const ctx = makeCtx(loaded);
        const payload = ok(await runThronglet(input('claude/fake-small'), ctx));
        expect(payload.text?.startsWith('echo: '), payload.text).toBe(true);
        expect(payload.text?.includes('do the thing')).toBe(true);
        const firstSentence = EXECUTOR_PREFIX.slice(0, EXECUTOR_PREFIX.indexOf('.') + 1);
        expect(payload.text?.includes(firstSentence), 'executor prefix missing').toBe(true);
        expect(payload.text ?? '').toMatch(/\[model=fake-small effort=low\]$/);
        expect(payload.stop_reason).toBe('end_turn');
        expect(payload.usage).toStrictEqual({ input_tokens: 10, output_tokens: 5, cost_usd: 0.01 });
        expect(typeof payload.duration_s).toBe('number');
        expect(payload.warnings).toBe(undefined);
        expect(payload.session_id.startsWith('fake-')).toBe(true);
        expect(tagAlive(tag), 'adapter still running').toBe(false);

        const record = JSON.parse(
            readFileSync(join(ctx.cacheDir, 'sessions', `${payload.session_id}.json`), 'utf8')
        ) as SessionRecord;
        expect(record.harness).toBe('claude');
        expect(record.model).toBe('fake-small');
        expect(record.cwd).toBe(work);
        expect(record.description).toBe('test run');
        expect(record.effort).toBe(undefined);
        expect(record.resumable).toBe(true);
        expect(Date.parse(record.created_at) <= Date.parse(record.last_used_at)).toBe(true);
    });

    it('an adapter without the resume capability → the record says resumable: false', async () => {
        const { loaded } = fakeClaude('no-resume');
        const ctx = makeCtx(loaded);
        const payload = ok(await runThronglet(input('claude/fake-small'), ctx));
        const record = JSON.parse(
            readFileSync(join(ctx.cacheDir, 'sessions', `${payload.session_id}.json`), 'utf8')
        ) as SessionRecord;
        expect(record.resumable).toBe(false);
    });

    it('model and effort from the agent spec', async () => {
        const { loaded } = fakeClaude('echo');
        const large = ok(await runThronglet(input('claude/fake-large:high'), makeCtx(loaded)));
        expect(large.text ?? '').toMatch(/\[model=fake-large effort=high\]$/);

        const max = ok(await runThronglet(input('claude/fake-small:max'), makeCtx(loaded)));
        expect(
            max.warnings?.some(w => w.includes('"max"')),
            JSON.stringify(max.warnings)
        ).toBe(true);

        const nope = failed(await runThronglet(input('claude/nope'), makeCtx(loaded)), 'model_rejected');
        expect(nope.message).toMatch(/fake-small, fake-large/);
        expect(nope.session_id?.startsWith('fake-')).toBe(true);
    });

    it('schema: a final message that is only JSON → structured, no text, no MCP servers in the session request', async () => {
        const callLog = join(mkdtempSync(join(root, 'calls-')), 'calls.jsonl');
        const { loaded, tag } = fakeClaude('json-valid', '', { FAKE_CALL_LOG: callLog });
        const payload = ok(await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded)));
        expect(payload.structured).toStrictEqual({ answer: 'pong' });
        expect('text' in payload, JSON.stringify(payload)).toBe(false);
        expect(payload.stop_reason).toBe('end_turn');
        expect(payload.warnings).toBe(undefined);
        const calls = readFakeCalls(callLog);
        expect(calls.filter(c => c.event === 'new')).toStrictEqual([{ event: 'new', mcpServers: [] }]);
        const start = calls.find(c => c.event === 'start');
        expect(start?.event === 'start' && start.argv, 'no launch args added').toStrictEqual([`--tag=${tag}`]);
        expect(
            calls.filter(c => c.event === 'prompt'),
            'one turn'
        ).toHaveLength(1);
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('schema: JSON in a fenced block after narration → structured', async () => {
        const { loaded } = fakeClaude('json-fenced');
        const payload = ok(await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded)));
        expect(payload.structured).toStrictEqual({ answer: 'pong' });
        expect('text' in payload).toBe(false);
    });

    it('schema: the narration before the last tool call is not part of the final message', async () => {
        const { loaded } = fakeClaude('json-after-tool');
        const payload = ok(await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded)));
        expect(payload.structured).toStrictEqual({ answer: 'pong' });
        expect(payload.usage).toStrictEqual({ input_tokens: 10, output_tokens: 5 });
    });

    it('schema: invalid JSON, then a corrective prompt with the ajv errors → structured, usage of both turns', async () => {
        const { loaded } = fakeClaude('json-invalid-then-valid');
        const payload = ok(await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded)));
        expect(payload.structured).toStrictEqual({ answer: 'pong' });
        expect('text' in payload).toBe(false);
        expect(payload.usage).toStrictEqual({ input_tokens: 20, output_tokens: 10 });
    });

    it('schema: no JSON in any final message → structured_missing after 2 corrective prompts', async () => {
        const { loaded, tag } = fakeClaude('json-missing');
        const result = await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded));
        const payload = failed(result, 'structured_missing');
        expect(payload.message).toBe("agent's final message held no JSON after 2 corrective prompts");
        expect(payload.text).toBe(`turn 3: ${buildCorrectivePrompt({ kind: 'missing' })}`);
        expect(payload.session_id?.startsWith('fake-')).toBe(true);
        expect(payload.usage).toStrictEqual({ input_tokens: 30, output_tokens: 15 });
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('schema: JSON that never matches → structured_invalid with the ajv errors', async () => {
        const { loaded } = fakeClaude('json-invalid-always');
        const result = await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded));
        const payload = failed(result, 'structured_invalid');
        expect(payload.message).toBe('last result does not match the schema: result/answer must be string');
        expect(payload.text).toBe('turn 3{"answer":1}');
        expect(payload.session_id?.startsWith('fake-')).toBe(true);
        expect(payload.usage).toStrictEqual({ input_tokens: 30, output_tokens: 15 });
    });

    it('schema: a non-correctable stop is not re-prompted', async () => {
        const { loaded } = fakeClaude('refuse');
        const result = await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded));
        const payload = failed(result, 'refusal');
        expect(payload.usage).toStrictEqual({ input_tokens: 10, output_tokens: 5 });
    });

    it('schema under ask + deny: structured, with no permission request involved', async () => {
        const info = vi.spyOn(log, 'info');
        try {
            const { loaded } = fakeClaude('json-valid', 'permissions: deny_all');
            const payload = ok(
                await runThronglet(input('claude/fake-small', { schema: RESULT_SCHEMA }), makeCtx(loaded))
            );
            expect(payload.structured).toStrictEqual({ answer: 'pong' });
            expect(info).not.toHaveBeenCalledWith('permission', expect.anything());
        } finally {
            info.mockRestore();
        }
    });

    it('a request shaped like the old submit_result is not approved by throng: deny rejects it', async () => {
        const info = vi.spyOn(log, 'info');
        try {
            const { loaded } = fakeClaude('submit-like-ask', 'permissions: deny_all');
            const payload = ok(await runThronglet(input('claude/fake-small'), makeCtx(loaded)));
            expect(payload.text).toBe('rejected');
            expect(info).toHaveBeenCalledWith(
                'permission',
                expect.objectContaining({ title: 'mcp__throng_result__submit_result', choice: 'decline' })
            );
        } finally {
            info.mockRestore();
        }
    });

    it('unknown harness → harness_unavailable', async () => {
        const { loaded } = fakeClaude('echo');
        const payload = failed(await runThronglet(input('nope/x'), makeCtx(loaded)), 'harness_unavailable');
        expect(payload.session_id).toBe(undefined);
    });

    it('unknown harness: the message names it and lists the built-in ids; ids are case-sensitive', async () => {
        const { loaded } = fakeClaude('echo');
        const nope = failed(await runThronglet(input('nope/pro'), makeCtx(loaded)), 'harness_unavailable');
        expect(nope.message).toBe(
            'Unknown harness "nope" in agent spec "nope/pro"; valid harnesses: claude, codex, opencode, gemini, cursor, copilot'
        );
        const upper = failed(await runThronglet(input('Claude/opus-5-5'), makeCtx(loaded)), 'harness_unavailable');
        expect(upper.message).toContain('"Claude"');
    });

    it('a config error comes before the unknown-harness check', async () => {
        const broken = failed(
            await runThronglet(input('nope/x'), makeCtx(loadYaml('limits: [\n'))),
            'harness_unavailable'
        );
        expect(broken.message.startsWith('config error:'), broken.message).toBe(true);
    });

    it('adapter missing → harness_unavailable with the install hint, before spawn', async () => {
        const payload = failed(await runThronglet(input('claude/opus'), makeCtx(loadYaml(''))), 'harness_unavailable');
        expect(payload.message).toMatch(
            /claude-agent-acp not found on PATH; install: npm i -g @agentclientprotocol\/claude-agent-acp/
        );
    });

    it('depth guard', async () => {
        const { loaded, tag } = fakeClaude('echo', 'limits: { max_depth: 2 }');
        const payload = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(loaded, { depth: 2 })),
            'depth_exceeded'
        );
        expect(payload.message).toMatch(/depth 3.*max_depth is 2/);
        expect(tagAlive(tag)).toBe(false);
    });

    it('a config error refuses to run', async () => {
        const broken = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(loadYaml('limits: [\n'))),
            'harness_unavailable'
        );
        expect(broken.message.startsWith('config error:'), broken.message).toBe(true);
    });

    it('timeout → timeout with session_id, adapter gone', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const started = Date.now();
        const payload = failed(
            await runThronglet(input('claude/fake-small', { timeout_s: 1 }), makeCtx(loaded)),
            'timeout'
        );
        expect(Date.now() - started < 2500, `took ${Date.now() - started} ms`).toBe(true);
        expect(payload.session_id).toBeTruthy();
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('client cancel → cancelled, adapter gone', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const controller = new AbortController();
        const ctx = makeCtx(loaded, { signal: controller.signal });
        const running = runThronglet(input('claude/fake-small'), ctx);
        // Cancel once the session exists (its record is written right after the handshake), not on a fixed timer.
        const sessions = join(ctx.cacheDir, 'sessions');
        await waitFor('session record', () => existsSync(sessions) && readdirSync(sessions).length > 0);
        controller.abort();
        const payload = failed(await running, 'cancelled');
        expect(payload.session_id).toBeTruthy();
        expect(payload.usage, 'cancelled turn without usage').toStrictEqual({});
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('adapter crash mid-prompt → transport_lost with stderr', async () => {
        const { loaded, tag } = fakeClaude('crash-on-prompt');
        const payload = failed(await runThronglet(input('claude/fake-small'), makeCtx(loaded)), 'transport_lost');
        expect(payload.message).toMatch(/boom/);
        expect(payload.session_id).toBeTruthy();
        expect(tagAlive(tag)).toBe(false);
    });

    it('stop reasons: empty_result, refusal, max_turn_requests', async () => {
        const empty = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('empty').loaded)),
            'empty_result'
        );
        expect(empty.session_id).toBeTruthy();
        expect(empty.usage).toStrictEqual({ input_tokens: 10, output_tokens: 5 });

        const refusal = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('refuse').loaded)),
            'refusal'
        );
        expect(refusal.text).toBe('I will not do that.');

        const maxTurns = ok(await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('max-turns').loaded)));
        expect(maxTurns.stop_reason).toBe('max_turn_requests');
        expect(maxTurns.text?.startsWith('echo: ')).toBe(true);
    });

    it('adapter notices become warnings', async () => {
        const payload = ok(await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('notice').loaded)));
        expect(payload.warnings).toStrictEqual(['warning: fake notice — mode fell back']);
    });

    it('auto: a request_permission the harness still raises is rejected', async () => {
        const payload = ok(await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('permission').loaded)));
        expect(payload.text).toBe('rejected');
    });

    it('a permission-mode fallback announced by the agent lands in warnings, not in text', async () => {
        const payload = ok(await runThronglet(input('claude/fake-small'), makeCtx(fakeClaude('mode-fallback').loaded)));
        expect(payload.text?.startsWith('echo: '), payload.text).toBe(true);
        expect(payload.warnings).toStrictEqual([
            'permission mode "auto" not applied: the agent switched to "ask"',
            'agent message before the task: Auto mode unavailable; using Ask instead.',
        ]);
    });

    it('semaphore: the second call queues, cancel while queued and while running', async () => {
        const { loaded, tag } = fakeClaude('hang', 'limits: { max_concurrency: 1 }');
        const semaphore = new Semaphore(loaded.config.limits.max_concurrency);
        const first = new AbortController();
        const second = new AbortController();
        const secondProgress = recordingProgress();
        const firstCtx = makeCtx(loaded, { semaphore, signal: first.signal });
        const running = runThronglet(input('claude/fake-small'), firstCtx);
        const queued = runThronglet(
            input('claude/fake-small'),
            makeCtx(loaded, { semaphore, signal: second.signal, progress: secondProgress })
        );
        await waitFor('first session', () => readdirSync(firstCtx.cacheDir).includes('sessions'));
        expect(secondProgress.calls).toStrictEqual(['queued 1']);
        expect(semaphore.waiting).toBe(1);
        second.abort();
        const queuedPayload = failed(await queued, 'cancelled');
        expect(queuedPayload.session_id).toBe(undefined);
        expect(secondProgress.calls).toStrictEqual(['queued 1', 'done']);
        first.abort();
        failed(await running, 'cancelled');
        expect(tagAlive(tag)).toBe(false);
        expect(semaphore.waiting).toBe(0);
        (await semaphore.acquire())();
    });

    it('cancel during the handshake answers at once; the slot is held until the adapter is gone', async () => {
        const { loaded, tag } = fakeClaude('handshake-hang', 'limits: { handshake_s: 1 }');
        const semaphore = new Semaphore(1);
        const controller = new AbortController();
        const call = runThronglet(
            input('claude/fake-small'),
            makeCtx(loaded, { semaphore, signal: controller.signal })
        );
        await waitFor('adapter', () => tagAlive(tag));
        const started = Date.now();
        controller.abort();
        const payload = failed(await call, 'cancelled');
        expect(Date.now() - started < 500, `took ${Date.now() - started} ms`).toBe(true);
        expect(payload.session_id).toBe(undefined);
        let granted = false;
        const next = semaphore.acquire().then(release => ((granted = true), release));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(granted, 'slot released while the adapter was still up').toBe(false);
        (await next)();
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('missing cwd → spawn_failed before spawn', async () => {
        const { loaded } = fakeClaude('echo');
        const payload = failed(
            await runThronglet(input('claude/fake-small', { cwd: join(root, 'nope') }), makeCtx(loaded)),
            'spawn_failed'
        );
        expect(payload.message).toMatch(/cwd does not exist or is not a directory/);
    });

    it('progress: tool titles and text on echo, heartbeat on a long run', async () => {
        const sent: string[] = [];
        const extra = {
            _meta: { progressToken: 'p' },
            notify: (n: ProgressNotification) => {
                sent.push(n.params.message ?? '');
                return Promise.resolve();
            },
        };
        ok(
            await runThronglet(
                input('claude/fake-small'),
                makeCtx(fakeClaude('echo').loaded, { progress: createProgress(extra) })
            )
        );
        expect(sent.includes('read README.md'), JSON.stringify(sent)).toBe(true);
        expect(
            sent.some(m => m.startsWith('agent is writing…')),
            JSON.stringify(sent)
        ).toBe(true);

        sent.length = 0;
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        const progress = createProgress(extra, { heartbeatMs: 30 });
        failed(
            await runThronglet(
                input('claude/fake-small'),
                makeCtx(fakeClaude('hang').loaded, { progress, signal: controller.signal })
            ),
            'cancelled'
        );
        expect(
            sent.some(m => /^running 0m0\ds$/.test(m)),
            JSON.stringify(sent)
        ).toBe(true);
    });
});

describe('permission settings', () => {
    type Asked = Parameters<Elicitation['ask']>;

    /** Answers each ask with `answer`; records what it was asked. */
    function fakeElicitation(answer: (...asked: Asked) => Promise<ElicitResult>): Elicitation & { asked: Asked[] } {
        const asked: Asked[] = [];
        return {
            asked,
            ask: (...args) => {
                asked.push(args);
                return answer(...args);
            },
        };
    }

    const policyRun = (policy: string, overrides: Partial<RunContext> = {}, limits = '') => {
        const { loaded, tag } = fakeClaude('permission', `permissions: ${policy}\n${limits}`);
        return { tag, run: runThronglet(input('claude/fake-small'), makeCtx(loaded, overrides)) };
    };

    it('allow_all → allowed; deny_all → rejected', async () => {
        expect(ok(await policyRun('allow_all').run).text).toBe('allowed');
        expect(ok(await policyRun('deny_all').run).text).toBe('rejected');
    });

    /** A run under `harness_mode` × `permission_answers` (config root), its calls and what it logged. */
    async function splitRun(mode: string, answers: string, overrides: Partial<RunContext> = {}) {
        const callLog = join(mkdtempSync(join(root, 'calls-')), 'calls.jsonl');
        const { loaded, tag } = fakeClaude('permission', `harness_mode: ${mode}\npermission_answers: ${answers}`, {
            FAKE_CALL_LOG: callLog,
        });
        const outcome = await runThronglet(input('claude/fake-small'), makeCtx(loaded, overrides));
        const modes = readFakeCalls(callLog).flatMap(c => (c.event === 'set_mode' ? [c.modeId] : []));
        return { outcome, modes, tag };
    }

    // The client accepts allow_once, so an elicited request is allowed too; `asked` tells it from `allow`.
    const answered = { allow: ['allowed', 0], deny: ['rejected', 0], elicit: ['allowed', 1], auto: ['allowed', 1] };
    for (const mode of ['auto', 'ask'] as const) {
        for (const [answers, [text, asked]] of Object.entries(answered)) {
            it(`harness_mode ${mode} × permission_answers ${answers}: mode ${mode === 'auto' ? 'auto' : 'default'}, request ${text}`, async () => {
                const elicitation = fakeElicitation(() =>
                    Promise.resolve({ action: 'accept', content: { decision: 'allow_once' } })
                );
                const { outcome, modes } = await splitRun(mode, answers, { elicitation });
                const payload = ok(outcome);
                expect(payload.text).toBe(text);
                expect(payload.warnings).toStrictEqual(
                    text === 'rejected' ? ['permission refused: write notes.txt (edit)'] : undefined
                );
                expect(modes).toStrictEqual([mode === 'auto' ? 'auto' : 'default']);
                expect(elicitation.asked).toHaveLength(asked as number);
            });
        }
    }

    it('permission_answers auto without an elicitation: rejected and reported in warnings, one log line', async () => {
        const info = vi.spyOn(log, 'info');
        try {
            const progress = recordingProgress();
            const { outcome, modes } = await splitRun('auto', 'auto', { progress });
            const payload = ok(outcome);
            expect(payload.text).toBe('rejected');
            expect(payload.warnings).toStrictEqual(['permission refused: write notes.txt (edit)']);
            expect(modes).toStrictEqual(['auto']);
            expect(progress.calls).not.toContain('tool permission: write notes.txt');
            const fallback = info.mock.calls.filter(([message]) => message.startsWith('permission_answers auto'));
            expect(fallback).toHaveLength(1);
        } finally {
            info.mockRestore();
        }
    });

    it('permission_answers auto with an elicitation: the dialog is shown and its answer reaches the agent', async () => {
        const decline = fakeElicitation(() => Promise.resolve({ action: 'decline' }));
        const progress = recordingProgress();
        const { outcome } = await splitRun('auto', 'auto', { elicitation: decline, progress });
        expect(ok(outcome).text).toBe('rejected');
        expect(decline.asked).toHaveLength(1);
        expect(decline.asked[0]?.[0].message.split('\n')[0]).toBe('[test run] write notes.txt');
        expect(progress.calls).toContain('tool permission: write notes.txt');
    });

    it('elicit: accept → allowed, decline → rejected; asked with the title and the elicitation_s timeout', async () => {
        const accept = fakeElicitation(() =>
            Promise.resolve({ action: 'accept', content: { decision: 'allow_once' } })
        );
        const progress = recordingProgress();
        expect(ok(await policyRun('elicit', { elicitation: accept, progress }).run).text).toBe('allowed');
        expect(accept.asked).toHaveLength(1);
        const [[params, opts]] = accept.asked as [Asked];
        expect(params.message.split('\n')[0]).toBe('[test run] write notes.txt');
        expect(opts.timeoutMs).toBe(600_000);
        expect(progress.calls).toContain('tool permission: write notes.txt');

        const decline = fakeElicitation(() => Promise.resolve({ action: 'decline' }));
        expect(ok(await policyRun('elicit', { elicitation: decline }).run).text).toBe('rejected');
    });

    it('elicit: an unanswered elicitation times out → cancelled, the run goes on', async () => {
        // Rejects after timeoutMs, as elicitInput does with its `timeout` option.
        const silent = fakeElicitation(
            (_params, { timeoutMs }) =>
                new Promise((_, reject) => setTimeout(() => reject(new Error('Request timed out')), timeoutMs))
        );
        const { run } = policyRun('elicit', { elicitation: silent }, 'limits: { elicitation_s: 0.2 }');
        expect(ok(await run).text).toBe('cancelled');
        expect(silent.asked[0]?.[1].timeoutMs).toBe(200);
    });

    it('elicit without an elicitation on the context → elicitation_unsupported, no spawn', async () => {
        const { run, tag } = policyRun('elicit');
        const payload = failed(await run, 'elicitation_unsupported');
        expect(payload.message).toMatch(/set permissions in the throng config to auto, allow_all or deny_all/);
        expect(tagAlive(tag)).toBe(false);

        // The per-harness override is the key named.
        const override = fakeClaude('permission', '    permissions: elicit');
        const claude = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(override.loaded)),
            'elicitation_unsupported'
        );
        expect(claude.message).toMatch(/set harnesses\.claude\.permissions in/);
        expect(tagAlive(override.tag)).toBe(false);
    });

    it('explicit permission_answers elicit without an elicitation → elicitation_unsupported naming the key, no spawn', async () => {
        const global = await splitRun('auto', 'elicit');
        const payload = failed(global.outcome, 'elicitation_unsupported');
        expect(payload.message).toBe(
            'permission_answers "elicit" needs an MCP client that supports elicitation, and this one does not; set permission_answers in the throng config to auto, allow or deny'
        );
        expect(global.modes).toStrictEqual([]);
        expect(tagAlive(global.tag)).toBe(false);

        const override = fakeClaude('permission', '    permission_answers: elicit');
        const claude = failed(
            await runThronglet(input('claude/fake-small'), makeCtx(override.loaded)),
            'elicitation_unsupported'
        );
        expect(claude.message).toMatch(
            /set harnesses\.claude\.permission_answers in the throng config to auto, allow or deny$/
        );
        expect(tagAlive(override.tag)).toBe(false);
    });

    it('cancel while the elicitation is pending → cancelled; ask saw the abort; the decision log says cancelled', async () => {
        const info = vi.spyOn(log, 'info');
        try {
            const pending = fakeElicitation(
                (_params, { signal }) =>
                    new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
            );
            const controller = new AbortController();
            const { run, tag } = policyRun('elicit', { elicitation: pending, signal: controller.signal });
            await waitFor('the elicitation', () => pending.asked.length === 1);
            controller.abort();
            failed(await run, 'cancelled');
            expect(pending.asked[0]?.[1].signal.aborted).toBe(true);
            expect(info).toHaveBeenCalledWith(
                'permission',
                expect.objectContaining({ title: 'write notes.txt', choice: 'cancelled' })
            );
            expect(tagAlive(tag), 'adapter still running').toBe(false);
        } finally {
            info.mockRestore();
        }
    });
});

describe('permission setup: config options and launch args', () => {
    const advertised = [
        {
            id: 'allow_all',
            name: 'Allow all',
            type: 'select',
            currentValue: 'off',
            options: [
                { value: 'off', name: 'Off' },
                { value: 'on', name: 'On' },
            ],
        },
        { id: 'brave_mode', name: 'Brave mode', type: 'boolean', currentValue: false },
    ];

    /** Runs `body` with the claude definition's permissionSetup returning `setup`; the fake advertises `advertised`. */
    async function withSetup(
        setup: PermissionSetup,
        body: (h: { ctx: RunContext; calls: () => FakeCall[]; tag: string }) => Promise<void>,
        agentEnv: Record<string, string> = {}
    ): Promise<void> {
        const callLog = join(mkdtempSync(join(root, 'calls-')), 'calls.jsonl');
        const { loaded, tag } = fakeClaude('echo', '', {
            FAKE_CONFIG_OPTIONS: JSON.stringify(advertised),
            FAKE_CALL_LOG: callLog,
            ...agentEnv,
        });
        const spy = vi.spyOn(HARNESSES.claude, 'permissionSetup').mockReturnValue(setup);
        try {
            await body({ ctx: makeCtx(loaded), calls: () => readFakeCalls(callLog), tag });
        } finally {
            spy.mockRestore();
        }
    }

    /** The calls without argv, as `<event> <id>=<value>` strings; `^` marks a resumed session. */
    const summary = (calls: FakeCall[]) =>
        calls.map(c => {
            if (c.event === 'start') return 'start';
            const r = 'resumed' in c && c.resumed ? '^' : '';
            if (c.event === 'set_mode') return `${r}set_mode ${c.modeId}`;
            if (c.event === 'set_config_option')
                return `${r}set_config_option ${c.configId}=${JSON.stringify(c.value)}`;
            return `${r}prompt`;
        });

    it('config options go in order between the mode and the model, on new and resumed sessions; args reach both processes', async () => {
        await withSetup(
            {
                modeId: 'default',
                configOptions: [
                    { id: 'allow_all', value: 'on' },
                    { id: 'brave_mode', value: true },
                ],
                args: ['--yolo', '--level=max'],
            },
            async ({ ctx, calls, tag }) => {
                const first = ok(await runThronglet(input('claude/fake-small'), ctx));
                expect(first.warnings).toBe(undefined);
                expect(summary(calls())).toStrictEqual([
                    'start',
                    'set_mode default',
                    'set_config_option allow_all="on"',
                    'set_config_option brave_mode=true',
                    'set_config_option model="fake-small"',
                    'prompt',
                ]);

                const second = ok(await sendMessage({ session_id: first.session_id, prompt: 'again' }, ctx));
                expect(second.warnings).toBe(undefined);
                expect(summary(calls()).slice(6)).toStrictEqual([
                    'start',
                    '^set_mode default',
                    '^set_config_option allow_all="on"',
                    '^set_config_option brave_mode=true',
                    '^set_config_option model="fake-small"',
                    '^prompt',
                ]);

                const argvs = calls().flatMap(c => (c.event === 'start' ? [c.argv] : []));
                expect(argvs).toStrictEqual([
                    [`--tag=${tag}`, '--yolo', '--level=max'],
                    [`--tag=${tag}`, '--yolo', '--level=max'],
                ]);
            }
        );
    });

    it('an option the agent does not advertise or rejects → warning, the turn runs', async () => {
        await withSetup(
            {
                configOptions: [
                    { id: 'missing', value: 'on' },
                    { id: 'allow_all', value: 'maybe' },
                    { id: 'brave_mode', value: true },
                ],
            },
            async ({ ctx, calls }) => {
                const payload = ok(await runThronglet(input('claude/fake-small'), ctx));
                expect(payload.text).toMatch(/^echo: /);
                expect(payload.warnings).toHaveLength(2);
                expect(payload.warnings?.[0]).toBe(
                    'permission option "missing" not applied: claude does not advertise it'
                );
                expect(payload.warnings?.[1]).toMatch(
                    /^permission option "allow_all" not applied: claude rejected it: .*invalid value maybe for allow_all/
                );
                expect(summary(calls())).toStrictEqual([
                    'start',
                    'set_config_option allow_all="maybe"',
                    'set_config_option brave_mode=true',
                    'set_config_option model="fake-small"',
                    'prompt',
                ]);
            }
        );
    });

    it('a rejection warning carries the agent error text, not the adapter stderr', async () => {
        await withSetup(
            { configOptions: [{ id: 'allow_all', value: 'maybe' }] },
            async ({ ctx }) => {
                const payload = ok(await runThronglet(input('claude/fake-small'), ctx));
                expect(payload.warnings).toHaveLength(1);
                const warning = payload.warnings?.[0] ?? '';
                expect(warning).toMatch(
                    /^permission option "allow_all" not applied: claude rejected it: .*invalid value maybe for allow_all/
                );
                expect(warning).not.toMatch(/adapter stderr|noisy adapter log line/);
            },
            { FAKE_STDERR: 'noisy adapter log line' }
        );
    });
});

describe('sendMessage', () => {
    /** Writes a session record by hand, as a run_thronglet call would have. */
    async function record(ctx: RunContext, sessionId: string, fields: Partial<SessionRecord> = {}): Promise<void> {
        const at = new Date().toISOString();
        const base: SessionRecord = {
            harness: 'claude',
            model: 'fake-small',
            cwd: work,
            description: '',
            created_at: at,
            last_used_at: at,
        };
        await writeSessionRecord(ctx.cacheDir, sessionId, { ...base, ...fields });
    }

    it('an elicitation names the resumed thronglet by its record description; none → agent', async () => {
        for (const [description, title] of [
            ['resumed one', '[resumed one] write notes.txt'],
            ['', '[agent] write notes.txt'],
        ] as const) {
            const { loaded } = fakeClaude('permission', 'permission_answers: elicit');
            const asked: string[] = [];
            const ctx = makeCtx(loaded, {
                elicitation: {
                    ask: params => {
                        asked.push(params.message.split('\n')[0] ?? '');
                        return Promise.resolve({ action: 'accept', content: { decision: 'allow_once' } });
                    },
                },
            });
            await record(ctx, 'fake-p', { description });
            expect(ok(await sendMessage({ session_id: 'fake-p', prompt: 'x' }, ctx)).text).toBe('allowed');
            expect(asked).toStrictEqual([title]);
        }
    });

    it('follow-up into the same session: memory kept, model and effort re-applied from the record', async () => {
        const { loaded, tag } = fakeClaude('resume-memory', '', {
            FAKE_MEMORY_DIR: mkdtempSync(join(root, 'memory-')),
        });
        const ctx = makeCtx(loaded);
        const first = ok(await runThronglet(input('claude/fake-large:high', { prompt: 'remember: banana' }), ctx));
        expect(first.text).toBe('noted [model=fake-large effort=high]');
        const recordPath = join(ctx.cacheDir, 'sessions', `${first.session_id}.json`);
        const before = JSON.parse(readFileSync(recordPath, 'utf8')) as SessionRecord;
        await new Promise(resolve => setTimeout(resolve, 10));

        const second = ok(await sendMessage({ session_id: first.session_id, prompt: 'what did I say?' }, ctx));
        expect(second.session_id).toBe(first.session_id);
        expect(second.text).toBe('you said: remember: banana [model=fake-large effort=high]');
        expect(second.stop_reason).toBe('end_turn');
        expect(second.usage).toStrictEqual({ input_tokens: 10, output_tokens: 5, cost_usd: 0.01 });
        expect(second.warnings).toBe(undefined);
        expect(tagAlive(tag), 'adapter still running').toBe(false);

        const after = JSON.parse(readFileSync(recordPath, 'utf8')) as SessionRecord;
        expect(after.created_at).toBe(before.created_at);
        expect(
            Date.parse(after.last_used_at) > Date.parse(before.last_used_at),
            `${before.last_used_at} → ${after.last_used_at}`
        ).toBe(true);
        expect(after.last_result).toStrictEqual(second);
        expect({ ...after, last_used_at: undefined, last_result: undefined }).toStrictEqual({
            ...before,
            last_used_at: undefined,
            last_result: undefined,
        });
    });

    it('unknown or unsafe id → session_not_found before spawn', async () => {
        const { loaded, tag } = fakeClaude('resume-memory');
        const ctx = makeCtx(loaded);
        const unknown = failed(await sendMessage({ session_id: 'fake-nope', prompt: 'x' }, ctx), 'session_not_found');
        expect(unknown.message).toMatch(
            /^no session record for "fake-nope" \(records live 14 days under .*\/sessions\)$/
        );
        expect(unknown.session_id).toBe(undefined);
        const unsafe = failed(await sendMessage({ session_id: '../etc', prompt: 'x' }, ctx), 'session_not_found');
        expect(unsafe.message).toMatch(/no session record for "\.\.\/etc"/);
        expect(tagAlive(tag)).toBe(false);
        expect(readdirSync(ctx.cacheDir), 'nothing written for a call that never started').toStrictEqual([]);
    });

    it('corrupt record → session_not_found', async () => {
        const { loaded } = fakeClaude('echo');
        const ctx = makeCtx(loaded);
        mkdirSync(join(ctx.cacheDir, 'sessions'));
        writeFileSync(
            join(ctx.cacheDir, 'sessions', 'fake-bad.json'),
            JSON.stringify({ harness: 42, model: 'x', cwd: work })
        );
        writeFileSync(join(ctx.cacheDir, 'sessions', 'fake-junk.json'), '{');
        expect(
            failed(await sendMessage({ session_id: 'fake-bad', prompt: 'x' }, ctx), 'session_not_found').message
        ).toMatch(/corrupt/);
        expect(
            failed(await sendMessage({ session_id: 'fake-junk', prompt: 'x' }, ctx), 'session_not_found').message
        ).toMatch(/unreadable/);
    });

    it('record with resumable: false → session_not_found before spawn, record untouched', async () => {
        const callLog = join(mkdtempSync(join(root, 'calls-')), 'calls.jsonl');
        const { loaded } = fakeClaude('echo', '', { FAKE_CALL_LOG: callLog });
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-one-turn', { resumable: false });
        const path = join(ctx.cacheDir, 'sessions', 'fake-one-turn.json');
        const before = readFileSync(path, 'utf8');
        for (const steer of [false, true]) {
            const payload = failed(
                await sendMessage({ session_id: 'fake-one-turn', prompt: 'x', ...(steer ? { steer } : {}) }, ctx),
                'session_not_found'
            );
            expect(payload.message).toBe(
                "session fake-one-turn cannot take another message: the claude harness can't continue a session, so its sessions are one turn"
            );
            expect(payload.session_id).toBe(undefined);
        }
        expect(readFakeCalls(callLog), 'no adapter process spawned').toStrictEqual([]);
        expect(readFileSync(path, 'utf8')).toBe(before);
        expect(ctx.sessions.busy('fake-one-turn')).toBe(false);
    });

    it('resumable: true → the session resumes', async () => {
        const { loaded } = fakeClaude('echo');
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-resumable', { resumable: true });
        const payload = ok(await sendMessage({ session_id: 'fake-resumable', prompt: 'x' }, ctx));
        expect(payload.text).toMatch(/^resumed: echo: /);
    });

    it('old record without resumable, harness without resume capability → session_not_found at the handshake', async () => {
        const { loaded, tag } = fakeClaude('no-resume');
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-a');
        const payload = failed(await sendMessage({ session_id: 'fake-a', prompt: 'x' }, ctx), 'session_not_found');
        expect(payload.message).toMatch(/session\/resume/);
        expect(tagAlive(tag)).toBe(false);
    });

    it('adapter rejects the id → session_not_found with its message', async () => {
        const { loaded, tag } = fakeClaude('resume-memory', '', {
            FAKE_MEMORY_DIR: mkdtempSync(join(root, 'memory-')),
        });
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-forgotten');
        const payload = failed(
            await sendMessage({ session_id: 'fake-forgotten', prompt: 'x' }, ctx),
            'session_not_found'
        );
        expect(payload.message).toMatch(/unknown session fake-forgotten/);
        expect(tagAlive(tag)).toBe(false);
    });

    it('adapter missing → harness_unavailable; record cwd gone → spawn_failed', async () => {
        const { loaded } = fakeClaude('echo');
        const ctx = makeCtx(loaded);
        await record(ctx, 'codex-a', { harness: 'codex', model: 'gpt' });
        const codex = failed(await sendMessage({ session_id: 'codex-a', prompt: 'x' }, ctx), 'harness_unavailable');
        expect(codex.message).toMatch(/codex-acp not found on PATH; install: npm i -g @agentclientprotocol\/codex-acp/);

        const gone = join(root, `gone-${randomUUID()}`);
        mkdirSync(gone);
        await record(ctx, 'fake-gone', { cwd: gone });
        rmSync(gone, { recursive: true });
        const spawn = failed(await sendMessage({ session_id: 'fake-gone', prompt: 'x' }, ctx), 'spawn_failed');
        expect(spawn.message.includes(gone), spawn.message).toBe(true);
    });

    it('timeout → timeout with the session_id, adapter gone', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-hang');
        const started = Date.now();
        const payload = failed(
            await sendMessage({ session_id: 'fake-hang', prompt: 'x', timeout_s: 1 }, ctx),
            'timeout'
        );
        expect(Date.now() - started < 2500, `took ${Date.now() - started} ms`).toBe(true);
        expect(payload.session_id).toBe('fake-hang');
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('the guards of a new run apply: elicit without elicitation, depth', async () => {
        const elicit = fakeClaude('echo', 'permissions: elicit');
        const elicitCtx = makeCtx(elicit.loaded);
        await record(elicitCtx, 'fake-a');
        const policy = failed(
            await sendMessage({ session_id: 'fake-a', prompt: 'x' }, elicitCtx),
            'elicitation_unsupported'
        );
        expect(policy.message).toMatch(/set permissions in the throng config/);
        expect(tagAlive(elicit.tag)).toBe(false);

        const deep = fakeClaude('echo', 'limits: { max_depth: 2 }');
        const deepCtx = makeCtx(deep.loaded, { depth: 2 });
        await record(deepCtx, 'fake-a');
        failed(await sendMessage({ session_id: 'fake-a', prompt: 'x' }, deepCtx), 'depth_exceeded');
        expect(tagAlive(deep.tag)).toBe(false);
    });

    it('schema on send_message: structured from the resumed turn, no MCP servers', async () => {
        const callLog = join(mkdtempSync(join(root, 'calls-')), 'calls.jsonl');
        const { loaded, tag } = fakeClaude('json-after-tool', '', { FAKE_CALL_LOG: callLog });
        const ctx = makeCtx(loaded);
        await record(ctx, 'fake-a');
        const payload = ok(await sendMessage({ session_id: 'fake-a', prompt: 'x', schema: RESULT_SCHEMA }, ctx));
        expect(payload.session_id).toBe('fake-a');
        expect(payload.structured).toStrictEqual({ answer: 'pong' });
        expect('text' in payload).toBe(false);
        const resumes = readFakeCalls(callLog).filter(c => c.event === 'resume');
        expect(resumes).toStrictEqual([{ event: 'resume', mcpServers: [] }]);
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });
});

describe('session queue', () => {
    /** Progress that logs into a shared `events` list as `<name> <event>`; `onStarted` runs just before `started` is logged. */
    function loggingProgress(name: string, events: string[], onStarted?: () => void): Progress {
        return {
            queued: n => events.push(`${name} queued ${n}`),
            started: () => {
                onStarted?.();
                events.push(`${name} started`);
            },
            waiting: () => {
                /* not logged */
            },
            tool: () => {
                /* not logged */
            },
            text: () => {
                /* not logged */
            },
            done: () => events.push(`${name} done`),
            idle: () => Promise.resolve(),
        };
    }

    async function record(ctx: RunContext, sessionId: string): Promise<void> {
        const at = new Date().toISOString();
        await writeSessionRecord(ctx.cacheDir, sessionId, {
            harness: 'claude',
            model: 'fake-small',
            cwd: work,
            description: '',
            created_at: at,
            last_used_at: at,
        });
    }

    it('two send_message calls on one session: the second queues, starts after the first adapter is gone', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const sessions = new SessionRegistry();
        const events: string[] = [];
        let adapterAtBStart: boolean | undefined;
        const aCtx = makeCtx(loaded, { sessions, progress: loggingProgress('A', events) });
        await record(aCtx, 'fake-q');
        // A holds the session for 2 s so B's wait clears the 1 s `queued` warning threshold with margin.
        const a = sendMessage({ session_id: 'fake-q', prompt: 'A', timeout_s: 2 }, aCtx);
        await waitFor('A holds the session', () => sessions.busy('fake-q'));
        const bCtx = makeCtx(loaded, {
            sessions,
            cacheDir: aCtx.cacheDir,
            progress: loggingProgress('B', events, () => (adapterAtBStart = tagAlive(tag))),
        });
        const bStarted = Date.now();
        const b = sendMessage({ session_id: 'fake-q', prompt: 'B', timeout_s: 1 }, bCtx);
        await waitFor('B queued', () => sessions.waiting('fake-q') === 1);

        failed(await a, 'timeout');
        const bPayload = failed(await b, 'timeout');
        const bWall = Date.now() - bStarted;
        expect(events).toStrictEqual(['A started', 'B queued 1', 'A done', 'B started', 'B done']);
        expect(adapterAtBStart, "A's adapter still up when B started").toBe(false);
        expect(bPayload.session_id).toBe('fake-q');
        expect(bPayload.duration_s < 2.5, `duration_s ${bPayload.duration_s}, wall ${bWall} ms`).toBe(true);
        expect(bPayload.duration_s * 1000 < bWall - 500, `duration_s ${bPayload.duration_s}, wall ${bWall} ms`).toBe(
            true
        );
        expect(
            bPayload.warnings?.some(w => /^queued \d+\.\d s$/.test(w)),
            JSON.stringify(bPayload.warnings)
        ).toBe(true);
        expect(sessions.busy('fake-q')).toBe(false);
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('two echo turns on one session both succeed, one after the other', async () => {
        const { loaded, tag } = fakeClaude('echo', '', { FAKE_TURN_MS: '800' });
        const sessions = new SessionRegistry();
        const events: string[] = [];
        const aCtx = makeCtx(loaded, { sessions, progress: loggingProgress('A', events) });
        await record(aCtx, 'fake-e');
        const a = sendMessage({ session_id: 'fake-e', prompt: 'first message' }, aCtx);
        await waitFor('A holds the session', () => sessions.busy('fake-e'));
        const b = sendMessage(
            { session_id: 'fake-e', prompt: 'second message' },
            makeCtx(loaded, { sessions, cacheDir: aCtx.cacheDir, progress: loggingProgress('B', events) })
        );
        const aPayload = ok(await a);
        const bPayload = ok(await b);
        expect(events).toStrictEqual(['A started', 'B queued 1', 'A done', 'B started', 'B done']);
        expect(aPayload.text?.includes('first message'), aPayload.text).toBe(true);
        expect(bPayload.text?.startsWith('resumed: echo: '), bPayload.text).toBe(true);
        expect(bPayload.text?.includes('second message'), bPayload.text).toBe(true);
        expect(bPayload.text?.includes('first message'), bPayload.text).toBe(false);
        expect(sessions.busy('fake-e')).toBe(false);
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('abort while queued → cancelled; the lock is released and a later call proceeds', async () => {
        const hang = fakeClaude('hang');
        const sessions = new SessionRegistry();
        const first = new AbortController();
        const second = new AbortController();
        const aCtx = makeCtx(hang.loaded, { sessions, signal: first.signal });
        await record(aCtx, 'fake-c');
        const a = sendMessage({ session_id: 'fake-c', prompt: 'A' }, aCtx);
        await waitFor('A holds the session', () => sessions.busy('fake-c'));
        const bProgress = recordingProgress();
        const b = sendMessage(
            { session_id: 'fake-c', prompt: 'B' },
            makeCtx(hang.loaded, { sessions, cacheDir: aCtx.cacheDir, signal: second.signal, progress: bProgress })
        );
        await waitFor('B queued', () => sessions.waiting('fake-c') === 1);
        second.abort();
        const bPayload = failed(await b, 'cancelled');
        expect(bPayload.message).toBe("cancelled while waiting for the session's running turn to end");
        expect(bProgress.calls).toStrictEqual(['queued 1', 'done']);
        expect(sessions.waiting('fake-c')).toBe(0);
        expect(sessions.busy('fake-c'), 'A still holds the session').toBe(true);

        // A may still be in its handshake: then the lock is held until that lingering adapter is gone.
        first.abort();
        failed(await a, 'cancelled');
        await waitFor('lock released', () => !sessions.busy('fake-c'));
        expect(tagAlive(hang.tag), 'lock released while the adapter was still up').toBe(false);

        const echo = fakeClaude('echo');
        const cProgress = recordingProgress();
        const c = ok(
            await sendMessage(
                { session_id: 'fake-c', prompt: 'third message' },
                makeCtx(echo.loaded, { sessions, cacheDir: aCtx.cacheDir, progress: cProgress })
            )
        );
        expect(c.text?.includes('third message'), c.text).toBe(true);
        expect(
            cProgress.calls.some(call => call.startsWith('queued')),
            JSON.stringify(cProgress.calls)
        ).toBe(false);
    });

    it('cancel during the handshake: the session stays locked until the adapter is gone', async () => {
        const { loaded, tag } = fakeClaude('handshake-hang', 'limits: { handshake_s: 1 }');
        const sessions = new SessionRegistry();
        const controller = new AbortController();
        const ctx = makeCtx(loaded, { sessions, signal: controller.signal });
        await record(ctx, 'fake-h');
        const call = sendMessage({ session_id: 'fake-h', prompt: 'x' }, ctx);
        await waitFor('adapter', () => tagAlive(tag));
        controller.abort();
        failed(await call, 'cancelled');
        expect(sessions.busy('fake-h'), 'lock released while the adapter was still up').toBe(true);
        await waitFor('lock released', () => !sessions.busy('fake-h'));
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });

    it('run_thronglet: the new session is busy while its turn runs, idle after close', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const sessions = new SessionRegistry();
        const controller = new AbortController();
        const ctx = makeCtx(loaded, { sessions, signal: controller.signal });
        const running = runThronglet(input('claude/fake-small'), ctx);
        const dir = join(ctx.cacheDir, 'sessions');
        // Not the atomic write's temp file (`<id>.json.<uuid>.tmp`): the record itself.
        const recordName = () => (existsSync(dir) ? readdirSync(dir).find(name => name.endsWith('.json')) : undefined);
        await waitFor('session record', () => recordName() !== undefined);
        const id = recordName()?.replace(/\.json$/, '') ?? '';
        expect(sessions.busy(id), `${id} not busy`).toBe(true);
        controller.abort();
        const payload = failed(await running, 'cancelled');
        expect(payload.session_id).toBe(id);
        expect(sessions.busy(id)).toBe(false);
        expect(tagAlive(tag), 'adapter still running').toBe(false);
    });
});

describe('turn record', () => {
    const recordAt = (ctx: RunContext, id: string) => join(ctx.cacheDir, 'sessions', `${id}.json`);
    const readRecord = (ctx: RunContext, id: string) =>
        JSON.parse(readFileSync(recordAt(ctx, id), 'utf8')) as SessionRecord;

    it('onTurnStarted fires once, after the record exists, before the agent text; last_result is the payload', async () => {
        const { loaded } = fakeClaude('echo');
        const events: string[] = [];
        const progress = { ...recordingProgress(), text: () => events.push('text') };
        const cacheDir = mkdtempSync(join(root, 'cache-'));
        const ctx = makeCtx(loaded, {
            cacheDir,
            progress,
            onTurnStarted: id => {
                const path = join(cacheDir, 'sessions', `${id}.json`);
                const record = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as SessionRecord) : undefined;
                events.push(`turn ${id} record=${record ? 'yes' : 'no'} pid=${record?.turn_pid}`);
            },
        });
        const payload = ok(await runThronglet(input('claude/fake-small'), ctx));
        expect(events[0]).toBe(`turn ${payload.session_id} record=yes pid=${process.pid}`);
        expect(events.filter(e => e.startsWith('turn ')).length).toBe(1);
        expect(events.slice(1).every(e => e === 'text') && events.length > 1, JSON.stringify(events)).toBe(true);

        const record = readRecord(ctx, payload.session_id);
        expect(record.last_result).toStrictEqual(payload);
        expect(record.last_error).toBe(undefined);
        expect(record.turn_started_at).toBe(undefined);
        expect(record.turn_pid).toBe(undefined);
    });

    it('send_message: turn fields while the turn runs, then last_error replaces last_result', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const ctx = makeCtx(loaded);
        const at = new Date().toISOString();
        const previous: RunSuccess = {
            session_id: 'fake-t',
            text: 'old',
            stop_reason: 'end_turn',
            usage: {},
            duration_s: 1,
        };
        await writeSessionRecord(ctx.cacheDir, 'fake-t', {
            harness: 'claude',
            model: 'fake-small',
            cwd: work,
            description: '',
            created_at: at,
            last_used_at: at,
            last_result: previous,
        });
        const started: string[] = [];
        const call = sendMessage(
            { session_id: 'fake-t', prompt: 'x', timeout_s: 1 },
            { ...ctx, onTurnStarted: id => started.push(id) }
        );
        await waitFor('turn started', () => started.length > 0);
        const running = readRecord(ctx, 'fake-t');
        expect(running.turn_pid).toBe(process.pid);
        expect(Date.parse(running.turn_started_at ?? '') >= Date.parse(at)).toBe(true);
        expect(running.last_result).toStrictEqual(previous);

        const payload = failed(await call, 'timeout');
        const after = readRecord(ctx, 'fake-t');
        expect(after.last_error).toStrictEqual(payload);
        expect(after.last_error?.code).toBe('timeout');
        expect(after.last_result).toBe(undefined);
        expect(after.turn_started_at).toBe(undefined);
        expect(after.turn_pid).toBe(undefined);
        expect(started).toStrictEqual(['fake-t']);
        expect(tagAlive(tag)).toBe(false);
    });

    it('run_thronglet: a timeout lands in last_error; a failure after the handshake too (model_rejected)', async () => {
        const hang = fakeClaude('hang');
        const ctx = makeCtx(hang.loaded);
        const timedOut = failed(await runThronglet(input('claude/fake-small', { timeout_s: 1 }), ctx), 'timeout');
        expect(readRecord(ctx, timedOut.session_id ?? '').last_error).toStrictEqual(timedOut);

        const echo = fakeClaude('echo');
        const echoCtx = makeCtx(echo.loaded);
        let turns = 0;
        const rejected = failed(
            await runThronglet(input('claude/nope'), { ...echoCtx, onTurnStarted: () => turns++ }),
            'model_rejected'
        );
        expect(turns).toBe(0);
        const record = readRecord(echoCtx, rejected.session_id ?? '');
        expect(record.last_error).toStrictEqual(rejected);
        expect(record.turn_started_at).toBe(undefined);
    });

    it('a failure before the session lock leaves the record alone', async () => {
        const { loaded } = fakeClaude('echo');
        const ctx = makeCtx(loaded);
        const gone = join(root, `gone-${randomUUID()}`);
        const at = new Date().toISOString();
        await writeSessionRecord(ctx.cacheDir, 'fake-g', {
            harness: 'claude',
            model: 'fake-small',
            cwd: gone,
            description: '',
            created_at: at,
            last_used_at: at,
        });
        const before = readFileSync(recordAt(ctx, 'fake-g'), 'utf8');
        failed(await sendMessage({ session_id: 'fake-g', prompt: 'x' }, ctx), 'spawn_failed');
        expect(readFileSync(recordAt(ctx, 'fake-g'), 'utf8')).toBe(before);
    });

    it('a synchronous turn cancelled through its registry controller: cancelled by cancel_thronglet, recorded, lock released', async () => {
        const { loaded, tag } = fakeClaude('hang');
        const sessions = new SessionRegistry();
        const ctx = makeCtx(loaded, { sessions });
        let id = '';
        const running = runThronglet(input('claude/fake-small'), { ...ctx, onTurnStarted: sid => (id = sid) });
        await waitFor('turn started', () => id !== '');
        await waitFor('adapter', () => tagAlive(tag));
        const turns = sessions.turns(id);
        expect(turns.length).toBe(1);
        turns[0]?.abort();
        const payload = failed(await running, 'cancelled');
        expect(payload.message).toBe('cancelled by cancel_thronglet');
        expect(payload.session_id).toBe(id);
        expect(readRecord(ctx, id).last_error?.code).toBe('cancelled');
        expect(tagAlive(tag), 'adapter still running').toBe(false);
        expect(sessions.busy(id), 'lock still held').toBe(false);
        expect(sessions.turns(id)).toStrictEqual([]);
    });
});
