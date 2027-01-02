// The Agent SDK's `query` is made up here, so no test starts Claude. The tools are the real ones, called as
// Claude Code calls them: over MCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClaudeRunner, readSettings } from '../lib/claude-runner.ts';
import { INSTRUCTIONS } from '../lib/instructions.ts';
import { LIBRARY_FILES } from '../lib/libraries.ts';
import { MAX_PAGE_BYTES } from '../lib/pages.ts';

const PAGE = '<!doctype html><title>Poll</title>';
const SESSION = 'session-1';
const TOOLS = ['read_page', 'write_page', 'edit_page', 'make_table'].map((name) => `mcp__page__${name}`);
const ENV = {
    HOME: '/Users/someone',
    USER: 'someone',
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'secret',
    INVOKEDB_API_KEY: 'secret',
    BLOB_READ_WRITE_TOKEN: 'secret',
};

const SWITCHES = {
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
    CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: '1',
};
const EMAIL = 'owner+me@example.com';

const init = (tools = TOOLS, session_id = SESSION) => ({ type: 'system', subtype: 'init', session_id, tools });
const uses = (name, id) => ({
    type: 'assistant',
    message: { id, content: [{ type: 'text', text: 'Hm' }, { type: 'tool_use', name: `mcp__page__${name}` }] },
});
const done = (more) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 2,
    result: 'It’s a poll now.',
    stop_reason: 'end_turn',
    ...more,
});
const failed = (more) => ({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    num_turns: 1,
    errors: [],
    ...more,
});
const limit = (status, resetsAt) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt } });

// Each of `starts` is what one start of Claude Code does: a list of messages, or a generator given the options
// and a way to call a tool
async function run(t, request, ...starts) {
    const folder = mkdtempSync(join(tmpdir(), 'runner-'));
    t.after(() => rmSync(folder, { recursive: true }));
    const calls = [];
    async function* messages({ prompt, options }) {
        calls.push({ prompt, options });
        const start = starts[calls.length - 1];
        if (Array.isArray(start)) return yield* start;
        const client = new Client({ name: 'test', version: '1' });
        const [here, there] = InMemoryTransport.createLinkedPair();
        await options.mcpServers.page.instance.connect(there);
        await client.connect(here);
        const call = async (name, args = {}) => {
            const { content, isError } = await client.callTool({ name, arguments: args });
            return { text: content[0].text, refused: isError === true };
        };
        yield* start({ options, call, client });
    }
    const accountInfo = request.accountInfo ?? (async () => ({ email: EMAIL }));
    const query = (params) => Object.assign(messages(params), { accountInfo });
    const settings = { ...readSettings({}), folder: join(folder, 'empty'), ...request.settings };
    const doing = [];
    const report = await createClaudeRunner({ query, settings, env: ENV })({
        message: 'Make a poll',
        page: null,
        sessionId: null,
        onProgress: (text) => doing.push(text),
        ...request,
    });
    return { report, calls, doing, folder };
}

test('Claude is started with exactly these limits', async (t) => {
    const { calls, folder } = await run(t, { message: '/help @/etc/hosts' }, [init(), done()]);
    assert.equal(calls.length, 1);
    const { mcpServers, abortController, ...options } = calls[0].options;
    // Any option added to the runner has to be added here too
    assert.deepEqual(options, {
        pathToClaudeCodeExecutable: join(homedir(), '.local/bin/claude'),
        cwd: join(folder, 'empty'),
        env: { HOME: '/Users/someone', USER: 'someone', PATH: '/usr/bin', ...SWITCHES },
        model: 'claude-opus-5-6',
        maxTurns: 30,
        systemPrompt: INSTRUCTIONS,
        tools: [],
        strictMcpConfig: true,
        allowedTools: TOOLS,
        permissionMode: 'dontAsk',
        settingSources: [],
        skills: [],
        settings: {
            disableAllHooks: true,
            disableClaudeAiConnectors: true,
            disableBundledSkills: true,
            autoMemoryEnabled: false,
        },
        settingsDelivery: 'initialize',
        verbatimPrompts: true,
    });
    assert.deepEqual(Object.keys(mcpServers), ['page']);
    assert.ok(abortController instanceof AbortController);
    assert.equal(calls[0].prompt, '/help @/etc/hosts');
});

test('Claude has four tools, which work on this app only', async (t) => {
    const { report, doing } = await run(t, {}, async function* ({ call, client }) {
        yield init();
        const { tools } = await client.listTools();
        assert.deepEqual(
            tools.map(({ name, inputSchema }) => [name, Object.keys(inputSchema.properties ?? {})]),
            [
                ['read_page', []],
                ['write_page', ['html']],
                ['edit_page', ['find', 'replace']],
                ['make_table', ['name', 'columns', 'read', 'add']],
            ],
        );
        assert.deepEqual(await call('read_page'), {
            text: 'There is no page yet. Make it with write_page.',
            refused: true,
        });
        yield uses('write_page', 'm1');
        assert.equal((await call('write_page', { html: PAGE })).refused, false);
        const large = await call('write_page', { html: 'x'.repeat(MAX_PAGE_BYTES + 1) });
        assert.deepEqual(large, { text: 'The page is 300001 bytes, and the most is 300000', refused: true });
        yield uses('edit_page', 'm2');
        assert.equal((await call('edit_page', { find: 'Poll', replace: 'Vote' })).refused, false);
        assert.deepEqual(await call('read_page'), { text: PAGE.replace('Poll', 'Vote'), refused: false });
        yield done();
    });
    const { seconds, ...rest } = report;
    assert.deepEqual(rest, {
        outcome: 'done',
        page: PAGE.replace('Poll', 'Vote'),
        sessionId: SESSION,
        text: 'It’s a poll now.',
        turns: 2,
    });
    assert.equal(typeof seconds, 'number');
    assert.deepEqual(doing, ['Writing the page', 'Changing the page']);
});

test('make_table asks for one table at a time, and tells Claude what came of it', async (t) => {
    const table = (name) => ({ name, columns: [{ name: 'choice', type: 'string' }], read: true, add: false });
    const asked = [];
    let busy = false;
    const makeTable = async (request) => {
        assert.equal(busy, false);
        busy = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        busy = false;
        asked.push(request);
        if (request.name === 'bad') throw new Error('No');
        return `Use ${request.name}`;
    };
    const { doing } = await run(t, { makeTable }, async function* ({ call }) {
        yield init();
        yield uses('make_table', 'm1');
        assert.deepEqual(await Promise.all(['bad', 'votes'].map((name) => call('make_table', table(name)))), [
            { text: 'No', refused: true },
            { text: 'Use votes', refused: false },
        ]);
        // Not a type it knows
        const wrong = { ...table('links'), columns: [{ name: 'a', type: 'link' }] };
        assert.equal((await call('make_table', wrong).catch(() => ({ refused: true }))).refused, true);
        yield done();
    });
    assert.deepEqual(asked, [table('bad'), table('votes')]);
    assert.deepEqual(doing, ['Making a table']);

    const { report } = await run(t, {}, async function* ({ call }) {
        yield init();
        const { text, refused } = await call('make_table', table('votes'));
        yield done({ result: `${refused}: ${text}` });
    });
    assert.match(report.text, /^true: This app can’t have tables here/);
});

test('read_page asks for room for a page of the largest size', async (t) => {
    const { report } = await run(t, { page: 'x'.repeat(MAX_PAGE_BYTES) }, async function* ({ call, client }) {
        yield init();
        const [readPage] = (await client.listTools()).tools;
        assert.equal(readPage._meta['anthropic/maxResultSizeChars'], MAX_PAGE_BYTES);
        assert.equal((await call('read_page')).text.length, MAX_PAGE_BYTES);
        yield done();
    });
    assert.equal(report.outcome, 'done');
});

test('the owner’s email address, which Claude Code tells Claude, stays out of what is published', async (t) => {
    const mentions = async function* ({ call }) {
        yield init();
        const { text, refused } = await call('write_page', { html: `<p>${EMAIL.toUpperCase()}</p>` });
        yield done({ result: `${refused}: ${text} ${EMAIL} or ${EMAIL.toUpperCase()}` });
    };
    const { report } = await run(t, {}, mentions);
    assert.equal(report.page, null);
    assert.match(report.text, /^true: The page has the owner’s email address in it/);
    assert.ok(report.text.endsWith(' (email address) or (email address)'));

    const error = await run(t, {}, [init(), failed({ errors: [`${EMAIL} is signed out`] })]);
    assert.equal(error.report.reason, '(email address) is signed out');

    // Unless the owner asked for it, now or before
    const asked = await run(t, { message: `Put ${EMAIL} on it` }, mentions);
    assert.equal(asked.report.page, `<p>${EMAIL.toUpperCase()}</p>`);
    assert.ok(asked.report.text.includes(EMAIL));
    const before = await run(t, { page: `<b>${EMAIL}</b>` }, mentions);
    assert.equal(before.report.page, `<p>${EMAIL.toUpperCase()}</p>`);
});

test('a run fails if the address to keep out can’t be found', async (t) => {
    const accountInfo = async () => {
        throw new Error('No account');
    };
    const { report } = await run(t, { accountInfo }, [init(), done()]);
    assert.deepEqual([report.outcome, report.reason], ['failed', 'No account']);
    const none = await run(t, { accountInfo: async () => ({}) }, [init(), done()]);
    assert.equal(none.report.outcome, 'done');
});

test('a run is stopped if Claude Code gives Claude any other tool', async (t) => {
    const { report } = await run(t, {}, [init([...TOOLS, 'Bash']), done()]);
    assert.equal(report.outcome, 'failed');
    assert.match(report.reason, /other tools: Bash/);
});

test('the next message resumes the session, with the saved page as the draft', async (t) => {
    const { report, calls } = await run(t, { page: PAGE, sessionId: SESSION }, async function* ({ call }) {
        yield init();
        assert.equal((await call('read_page')).text, PAGE);
        yield done();
    });
    assert.equal(calls[0].options.resume, SESSION);
    assert.equal(report.outcome, 'done');
    assert.equal(report.page, null);
});

test('a session that is gone is replaced by a new one, which starts from the saved page', async (t) => {
    const gone = failed({ startup_failure_reason: 'resume_target_not_found', errors: ['No conversation found'] });
    const { report, calls } = await run(t, { page: PAGE, sessionId: 'old' }, [gone], async function* ({ call }) {
        yield init(TOOLS, 'new');
        assert.equal((await call('read_page')).text, PAGE);
        yield done();
    });
    assert.deepEqual(calls.map(({ options }) => options.resume), ['old', undefined]);
    assert.equal(calls[1].prompt, 'Make a poll');
    assert.equal(report.outcome, 'done');
    assert.equal(report.sessionId, 'new');
});

test('another failure doesn’t start a new session, and keeps the old one', async (t) => {
    const { report, calls } = await run(t, { sessionId: 'old' }, [failed({ errors: ['Not signed in'] })]);
    assert.equal(calls.length, 1);
    assert.equal(report.outcome, 'failed');
    assert.equal(report.reason, 'Not signed in');
    assert.equal(report.sessionId, 'old');
});

test('a failed run says why', async (t) => {
    const reason = async (...start) => (await run(t, {}, start)).report;
    assert.equal((await reason(init(), done({ is_error: true, result: 'API Error: 500' }))).reason, 'API Error: 500');
    assert.equal((await reason(init(), done({ stop_reason: 'refusal' }))).reason, 'Claude declined this request');
    assert.equal((await reason(init())).reason, 'Claude Code stopped without an answer');
    assert.equal((await reason(failed({ errors: ['x'.repeat(1000)] }))).reason.length, 300);
    const { report } = await run(t, {}, async function* () {
        yield init();
        throw new Error('Claude Code exited with code 1');
    });
    assert.deepEqual([report.outcome, report.reason, report.text], ['failed', 'Claude Code exited with code 1', '']);
});

test('a run that used all its turns gives the page as far as it got', async (t) => {
    const { report } = await run(t, {}, async function* ({ call }) {
        yield init();
        await call('write_page', { html: PAGE });
        yield failed({ subtype: 'error_max_turns', num_turns: 30 });
        throw new Error('Reached maximum number of turns (30)');
    });
    assert.deepEqual([report.outcome, report.page, report.turns], ['out-of-turns', PAGE, 30]);
});

test('a run that takes too long is stopped', async (t) => {
    const settings = { maxMinutes: 0.0005 };
    const { report } = await run(t, { settings }, async function* ({ options }) {
        yield init();
        yield uses('read_page', 'm1');
        yield uses('write_page', 'm1');
        yield uses('write_page', 'm2');
        await new Promise((_, no) => {
            options.abortController.signal.addEventListener('abort', () => no(new Error('Aborted')));
        });
    });
    assert.deepEqual([report.outcome, report.turns, report.sessionId], ['out-of-time', 2, SESSION]);
});

test('a run can be stopped from outside, also before it starts', async (t) => {
    const waits = async function* ({ options }) {
        yield init();
        await new Promise((_, no) => {
            const { signal } = options.abortController;
            const stop = () => no(new Error('Aborted'));
            if (signal.aborted) stop();
            signal.addEventListener('abort', stop);
        });
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const { report } = await run(t, { signal: controller.signal }, waits);
    assert.deepEqual([report.outcome, report.sessionId], ['stopped', SESSION]);
    const early = await run(t, { signal: AbortSignal.abort() }, waits);
    assert.equal(early.report.outcome, 'stopped');
});

test('a used-up plan is told apart, with when it resets if that is known', async (t) => {
    const refused = done({ is_error: true, result: 'You’ve hit your limit' });
    const first = await run(t, {}, [init(), limit('rejected', 1798740000), refused]);
    assert.equal(first.report.outcome, 'plan-limit');
    assert.equal(first.report.resetsAt, '2026-12-31T18:00:00.000Z');
    const noEvent = { type: 'assistant', error: 'rate_limit', message: { id: 'm1', content: [] } };
    const second = await run(t, {}, [init(), noEvent, refused]);
    assert.deepEqual([second.report.outcome, second.report.resetsAt], ['plan-limit', null]);
});

test('a warning about the plan, or extra usage that took over, doesn’t end a run', async (t) => {
    for (const status of ['allowed_warning', 'rejected']) {
        const { report } = await run(t, {}, [init(), limit(status, 1798740000), done()]);
        assert.equal(report.outcome, 'done');
    }
});

test('the settings have defaults, and a wrong number is refused', () => {
    const { model, maxTurns, maxMinutes, claude } = readSettings({
        BUILDER_MODEL: 'claude-sonnet-5-6',
        BUILD_MAX_TURNS: '5',
        BUILD_MAX_MINUTES: ' 2 ',
        CLAUDE_PATH: '/opt/claude',
    });
    assert.deepEqual([model, maxTurns, maxMinutes, claude], ['claude-sonnet-5-6', 5, 2, '/opt/claude']);
    const defaults = readSettings({ BUILDER_MODEL: '', BUILD_MAX_TURNS: '' });
    assert.deepEqual([defaults.model, defaults.maxTurns, defaults.maxMinutes], ['claude-opus-5-6', 30, 15]);
    for (const wrong of ['0', '-1', '1.5', 'ten', '99999']) {
        assert.throws(() => readSettings({ BUILD_MAX_TURNS: wrong }), /BUILD_MAX_TURNS has to be/);
    }
});

test('the instructions name every library that the apps’ address has', () => {
    for (const file of LIBRARY_FILES.filter((path) => /\.(js|css)$/.test(path))) {
        assert.ok(INSTRUCTIONS.includes(file), file);
    }
});
