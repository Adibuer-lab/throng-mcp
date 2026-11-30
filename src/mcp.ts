#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import pkg from '../package.json' with { type: 'json' };
import { closeAllWorkers } from './acp/worker.ts';
import { loadConfig, readDepth } from './config.ts';
import { shadowedHarnesses } from './harnesses/index.ts';
import { log } from './log.ts';
import { TaskStore } from './mcp/tasks.ts';
import { registerTools } from './mcp/tools.ts';
import { SessionRegistry } from './registry.ts';
import { Semaphore } from './semaphore.ts';
import { cacheDir, markInterrupted, rotate } from './sessions.ts';

// Entry point: `node src/mcp.ts` in development, `dist/mcp.js` when published. stdout belongs to the MCP transport;
// logs go to stderr.

// Member access rather than destructuring: the bundle then inlines only the version, not the whole package.json.
const version = pkg.version;

const loaded = loadConfig();
if (loaded.error) log.error('config error: run_thronglet refuses to run until it is fixed', { error: loaded.error });
for (const id of shadowedHarnesses(loaded.config))
    log.warn(`custom_harnesses.${id} shadows the built-in ${id} harness`, { config: loaded.path });

const cache = cacheDir();
await rotate(cache);
await markInterrupted(cache);

// Process-wide state; the factory below may build more than one server for one connection (a discovery probe, then
// the served protocol era).
const deps = {
    loaded,
    semaphore: new Semaphore(loaded.config.limits.max_concurrency),
    sessions: new SessionRegistry(),
    cacheDir: cache,
    inflight: new Set<Promise<unknown>>(),
};
const tasks = new TaskStore();

// Both protocol eras: 2025-11-25 and earlier through initialize, 2026-07-28 per request (with the Tasks extension).
const stdio = serveStdio(
    ({ era }) => {
        const server = new McpServer({ name: 'throng', version });
        registerTools(server, deps, era === 'modern' ? tasks : undefined);
        return server;
    },
    { onerror: err => log.error('mcp transport error', { error: err.message }) }
);

let stopping = false;
async function shutdown(why: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    log.info('throng stopping', { why });
    try {
        await stdio.close();
    } catch (err) {
        log.error('close failed', { error: err instanceof Error ? err.message : String(err) });
    }
    // Workers first: with their adapters gone, the calls waiting on them settle quickly.
    await closeAllWorkers();
    await Promise.allSettled(deps.inflight);
    process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.stdin.on('end', () => void shutdown('stdin closed'));

log.info('throng started', { version, pid: process.pid, depth: readDepth(), config: loaded.path });
