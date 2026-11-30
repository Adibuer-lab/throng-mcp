import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { cancelThronglet, stopBoundMs } from '../../cancel.ts';
import { errorResult, jsonResult } from '../result.ts';
import type { ToolEnv } from '../tools.ts';

export const name = 'cancel_thronglet';

export function register(server: McpServer, env: ToolEnv): void {
    server.registerTool(
        name,
        {
            description:
                "Cancels the session's running turn (session/cancel) and drops its queued messages; a pending wait_thronglet " +
                'returns the cancelled error. The session is idle afterwards and accepts a new send_message. No-op on an idle session.',
            inputSchema: z.object({ session_id: z.string().describe('session_id from run_thronglet') }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        },
        async args => {
            try {
                const out = await env.track(
                    cancelThronglet(args.session_id, {
                        sessions: env.sessions,
                        cacheDir: env.cacheDir,
                        stopMs: stopBoundMs({ handshakeMs: env.loaded.config.limits.handshake_s * 1000 }),
                    })
                );
                return jsonResult(out);
            } catch (err) {
                return errorResult(err);
            }
        }
    );
}
