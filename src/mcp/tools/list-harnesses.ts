import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { readDepth } from '../../config.ts';
import { listHarnesses } from '../../list.ts';
import type { ToolEnv } from '../tools.ts';

export const name = 'list_harnesses';

export function register(server: McpServer, env: ToolEnv): void {
    server.registerTool(
        name,
        {
            description:
                'Lists valid agent values for run_thronglet: installed harnesses with their models and effort levels, ' +
                'installed or configured ones that cannot run with the reason, and the server limits. Built-in harnesses ' +
                'that are not installed are not listed.',
            inputSchema: z.object({}),
            // Not read-only: each probe opens a session, and Cursor persists it under ~/.cursor/acp-sessions.
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        async () => {
            const { loaded } = env;
            const out = await env.track(
                listHarnesses(loaded, { handshakeMs: loaded.config.limits.handshake_s * 1000, depth: readDepth() })
            );
            return { content: [{ type: 'text', text: JSON.stringify(out) }] };
        }
    );
}
