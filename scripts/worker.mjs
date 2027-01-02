// The worker on the Mac mini: builds the pages that the owner asks for in the chat, with the Claude Code that
// is signed in there. It only calls out. pm2 runs it (ecosystem.config.cjs, docs/setup.md). By hand:
//   npm run worker
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createBuilderClient } from '../lib/builder-client.ts';
import { createClaudeRunner, readSettings } from '../lib/claude-runner.ts';
import { readInvokeDB } from '../lib/invokedb.ts';
import { createWorker } from '../lib/worker.ts';

const { env } = process;
const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

const db = readInvokeDB(env);
const url = env.BUILDER_URL?.trim();
const secret = env.WORKER_SECRET?.trim();
if (!db || !url || !secret) {
    console.error('The worker needs INVOKEDB_API_KEY, BUILDER_URL and WORKER_SECRET, in .env.worker');
    process.exit(1);
}

const settings = readSettings(env);
const worker = createWorker({
    db,
    builder: createBuilderClient({ url, secret }),
    run: createClaudeRunner({ query, settings, env }),
    log,
});

for (const name of ['SIGINT', 'SIGTERM']) {
    process.on(name, () => {
        log('Stopping');
        worker.stop();
    });
}

log(`Started, with ${settings.model}`);
await worker.run();
log('Stopped');
