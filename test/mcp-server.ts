import { fileURLToPath } from 'node:url';
import { Client, type ElicitRequest, type ElicitResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { TASKS_EXTENSION } from '../src/mcp/tasks.ts';
import { expect } from 'vitest';

// The real server over stdio, driven by an MCP client: src/mcp.test.ts on the sources, scripts/pack.test.ts on dist/.

export const fakeAgent = fileURLToPath(new URL('./fake-agent/agent.ts', import.meta.url));

/** The parent env without THRONG_MCP_* (the tests may run inside a throng session), plus `vars`. */
export function serverEnv(vars: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !key.startsWith('THRONG_MCP_')) env[key] = value;
    }
    return { ...env, ...vars };
}

/** Config file content whose `claude` harness is the fake agent in `scenario`; `tag` marks its processes for pgrep. */
export function fakeClaudeConfig(
    tag: string,
    scenario: string,
    agentEnv: Record<string, string> = {},
    extra = ''
): string {
    return [
        'harnesses:',
        '  claude:',
        `    command: ${JSON.stringify(process.execPath)}`,
        `    args: [${JSON.stringify(fakeAgent)}, "--tag=${tag}"]`,
        `    env: ${JSON.stringify({ FAKE_SCENARIO: scenario, ...agentEnv })}`,
        extra,
        '',
    ].join('\n');
}

export interface ServerConnection {
    client: Client;
    pid: number;
    /** Everything the server wrote to stderr so far. */
    stderr: () => string;
    close: () => Promise<void>;
}

/** Starts `node <entry>` in `cwd` and connects a client; `onElicit` gives the client the elicitation capability. */
export async function connectServer(opts: {
    entry: string;
    cwd: string;
    env: Record<string, string>;
    onElicit?: (request: ElicitRequest) => ElicitResult;
}): Promise<ServerConnection> {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [opts.entry],
        cwd: opts.cwd,
        env: opts.env,
        stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const { onElicit } = opts;
    const client = new Client(
        { name: 'throng-test', version: '0' },
        onElicit ? { capabilities: { elicitation: {} } } : {}
    );
    if (onElicit) client.setRequestHandler('elicitation/create', request => onElicit(request));
    await client.connect(transport);
    const pid = transport.pid;
    if (!pid) expect.unreachable('server pid');
    return { client, pid, stderr: () => stderr, close: () => client.close() };
}

/** The tool result's single JSON text block, parsed. */
export function payloadOf(result: Record<string, unknown>): unknown {
    const content = result.content as { type: string; text: string }[];
    expect(content.length).toBe(1);
    expect(content[0]?.type).toBe('text');
    return JSON.parse(content[0]?.text ?? '');
}

export interface ModernConnection {
    /**
     * One JSON-RPC request on protocol revision 2026-07-28. `tasks` lists the Tasks extension in the request's client
     * capabilities, `elicitation` form elicitation.
     */
    request(
        method: string,
        params: Record<string, unknown>,
        caps?: { tasks?: boolean; elicitation?: boolean }
    ): Promise<JsonRpcResponse>;
    close: () => Promise<void>;
}

interface JsonRpcResponse {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
}

/**
 * Starts `node <entry>` and speaks 2026-07-28 to it as raw JSON-RPC over the SDK's stdio transport: every request
 * carries its own envelope, as there is no initialize. The SDK's Client can't take a task handle as a tools/call result,
 * hence no Client.
 */
export async function connectModern(opts: {
    entry: string;
    cwd: string;
    env: Record<string, string>;
}): Promise<ModernConnection> {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [opts.entry],
        cwd: opts.cwd,
        env: opts.env,
        stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>();
    transport.onmessage = message => {
        if (!('id' in message) || typeof message.id !== 'number') return;
        pending.get(message.id)?.resolve(message as JsonRpcResponse);
        pending.delete(message.id);
    };
    transport.onclose = () => {
        for (const { reject } of pending.values()) reject(new Error(`server closed; stderr:\n${stderr.slice(-2000)}`));
        pending.clear();
    };
    await transport.start();
    let nextId = 0;
    return {
        request(method, params, { tasks = false, elicitation = false } = {}) {
            const id = ++nextId;
            const _meta = {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': { name: 'throng-test', version: '0' },
                'io.modelcontextprotocol/clientCapabilities': {
                    ...(tasks ? { extensions: { [TASKS_EXTENSION]: {} } } : {}),
                    ...(elicitation ? { elicitation: { form: {} } } : {}),
                },
            };
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                transport.send({ jsonrpc: '2.0', id, method, params: { ...params, _meta } }).catch(reject);
            });
        },
        close: () => transport.close(),
    };
}
