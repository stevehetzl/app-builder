// Builds a page from a prompt with the real Claude, on the plan of whoever is signed in to Claude Code here.
//   npm run build-page -- "<prompt>"
//   npm run build-page -- --continue <folder> "<prompt>"    goes on from a page it made
// The page goes in a new folder in out/, with its session, and the time and turns are printed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeRunner, readSettings } from '../lib/claude-runner.ts';

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { continue: { type: 'string' } } });
    const message = positionals.join(' ').trim();
    if (!message) throw new Error('Usage: npm run build-page -- [--continue <folder>] "<prompt>"');
    const from = values.continue;
    if (from && !existsSync(from)) throw new Error(`There is no folder ${from}`);

    const run = createClaudeRunner({ query, settings: readSettings(process.env), env: process.env });
    const { page, sessionId, text, turns, seconds, ...outcome } = await run({
        message,
        page: from ? read(join(from, 'page.html')) : null,
        sessionId: from ? read(join(from, 'session.txt')) : null,
        onProgress: console.log,
    });

    if (text) console.log(`\n${text}\n`);
    console.log(Object.values(outcome).join(': '), `(${seconds} seconds, ${turns} turns)`);
    if (page === null) {
        console.log('The page didn’t change');
    } else {
        const folder = join('out', new Date().toISOString().slice(0, 19).replaceAll(':', '-'));
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'page.html'), page);
        if (sessionId) writeFileSync(join(folder, 'session.txt'), sessionId);
        console.log(`${Buffer.byteLength(page)} bytes, in ${join(folder, 'page.html')}`);
    }
    if (outcome.outcome !== 'done') process.exitCode = 1;
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
