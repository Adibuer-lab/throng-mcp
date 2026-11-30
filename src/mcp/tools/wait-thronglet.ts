import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { waitThronglet } from '../../wait.ts';
import type { ToolEnv } from '../tools.ts';

const inputSchema = {
    session_id: z.string().describe('session_id from run_thronglet'),
    timeout_s: z
        .number()
        .positive()
        .optional()
        .describe(
            'How long to wait in seconds; default from config (21600). Elapsed → the session state, not an error'
        ),
};

export const name = 'wait_thronglet';

export function register(server: McpServer, env: ToolEnv): void {
    server.registerTool(
        name,
        {
            description:
                "Waits until a session has no running or queued turn and returns the last turn's result: the same JSON as " +
                'run_thronglet, or its error. With timeout_s elapsed returns {session_id, state, queued} instead. ' +
                'Idempotent: the result is stored with the session.',
            inputSchema: z.object(inputSchema),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        (args, call) =>
            env.call(call, ({ signal, progress }) =>
                waitThronglet(args, {
                    sessions: env.sessions,
                    cacheDir: env.cacheDir,
                    signal,
                    progress,
                    defaultTimeoutS: env.loaded.config.limits.timeout_s,
                })
            )
    );
}
