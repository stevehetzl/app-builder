// The worker with the server's side of it (lib/worker-api.ts), and a runner that is made up: no test starts Claude
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuilderClient, RefusedError } from '../lib/builder-client.ts';
import { MAX_PAGE_BYTES } from '../lib/pages.ts';
import * as store from '../lib/store.ts';
import { createWorker, LEASE_MS, LIMIT_WAIT_MS } from '../lib/worker.ts';
import { giveWorkerPage, takeWorkerPage } from '../lib/worker-api.ts';
import { fakeBlob, fakeInvokeDB } from './fake-invokedb.mjs';

const START = Date.UTC(2030, 0, 1);
const SECRET = 'made-up-worker-secret-of-32-characters-or-more';
const SESSION = '11111111-2222-4333-8444-555555555555';
const PAGE = '<!doctype html><title>Poll é 🎈</title>';
const JOB = '00000000-0000-4000-8000-000000000001';
const NEXT = '00000000-0000-4000-8000-000000000002';

const report = (more) => ({
    outcome: 'done',
    page: PAGE,
    sessionId: SESSION,
    text: 'It’s a poll.',
    turns: 3,
    seconds: 30,
    ...more,
});

// `runs` are what the runner does for each run: a report, or a function that is given the request
async function setup({ runs = [], secret = SECRET, text = 'Make a poll' } = {}) {
    const invokedb = fakeInvokeDB();
    const { db, rows } = invokedb;
    const blob = fakeBlob();
    const clock = { now: START };
    const requests = [];
    const logged = [];
    const sent = [];
    // Answers of the server to give instead, oldest first
    const broken = [];
    const fetchFn = async (url, init) => {
        sent.push(`${init.method} ${url}`);
        const answer = broken.shift()?.();
        if (answer) return answer;
        const request = new Request(url, { method: init.method, headers: init.headers, body: init.body });
        const id = url.pathname.split('/').at(-2);
        const serve = init.method === 'PUT' ? takeWorkerPage : giveWorkerPage;
        return serve(request, id, { db, blob, env: { WORKER_SECRET: SECRET } });
    };
    const builder = createBuilderClient({ url: 'https://builder.example', secret, fetchFn, sleep: async () => {} });
    const start = () =>
        createWorker({
            db,
            builder,
            run: async (request) => {
                requests.push(request);
                const run = runs.shift();
                return typeof run === 'function' ? run(request) : run;
            },
            log: (line) => logged.push(line),
            now: () => clock.now,
        });
    const ask = async (id, words) => {
        await store.saveMessage(db, { id, app: 'poll', author: 'owner', text: words });
        await store.addJob(db, { id, app: 'poll' });
    };
    await store.createApp(db, { slug: 'poll', title: 'Poll' });
    await ask(JOB, text);
    return {
        ...invokedb,
        blob,
        clock,
        requests,
        logged,
        sent,
        broken,
        builder,
        start,
        ask,
        job: () => rows('jobs')[0],
        answers: async () => (await store.listMessages(db, 'poll')).filter(({ author }) => author === 'claude'),
    };
}

test('a message becomes a version, with Claude’s closing words', async () => {
    const { start, requests, rows, job, answers, db, ask, blob } = await setup({
        runs: [report(), ({ page }) => report({ page: page.replace('Poll', 'Vote'), text: 'It’s a vote.' })],
    });
    const worker = start();
    assert.equal(await worker.round(), true);
    assert.deepEqual([requests[0].message, requests[0].page, requests[0].sessionId], ['Make a poll', null, null]);
    assert.equal(job().state, 'done');
    const [version] = await store.listVersions(db, 'poll');
    assert.deepEqual([version.id, version.number], [JOB, 1]);
    assert.equal(blob.files.get(version.page).toString(), PAGE);
    const [answer] = await answers();
    assert.deepEqual([answer.text, answer.version, answer.turns, answer.seconds], ['It’s a poll.', 1, 3, 30]);
    assert.equal(await worker.round(), false);

    // The next one goes on from there
    await ask(NEXT, 'Call it a vote');
    await worker.round();
    assert.deepEqual([requests[1].page, requests[1].sessionId], [PAGE, SESSION]);
    assert.deepEqual(rows('versions').map(({ number }) => number), [1, 2]);
});

test('an answer without a new page makes no version', async () => {
    const { start, rows, job, answers } = await setup({ runs: [report({ page: null, text: '' })] });
    await start().round();
    const [answer] = await answers();
    assert.deepEqual([job().state, answer.text, answer.version, rows('versions').length], ['done', 'Nothing changed.', null, 0]);
});

test('what Claude does is written to the job', async () => {
    const seen = [];
    const { start, job } = await setup({
        runs: [
            async ({ onProgress }) => {
                onProgress('Reading the page');
                onProgress('Writing the page');
                await new Promise((resolve) => setTimeout(resolve, 20));
                seen.push(job().progress, job().state);
                return report();
            },
        ],
    });
    await start().round();
    assert.deepEqual(seen, ['Writing the page', 'running']);
});

test('two workers never carry out the same job', async () => {
    const { start, requests, rows } = await setup({ runs: [report(), report()] });
    await Promise.all([start().round(), start().round()]);
    assert.equal(requests.length, 1);
    assert.equal(rows('versions').length, 1);
});

test('a job whose worker stopped half way is taken again, and the late one saves nothing', async () => {
    let goOn;
    const waits = new Promise((resolve) => (goOn = resolve));
    let started;
    const begun = new Promise((resolve) => (started = resolve));
    const { start, clock, rows, answers, job } = await setup({
        runs: [
            async () => {
                started();
                await waits;
                return report({ text: 'Late', page: `${PAGE}late` });
            },
            report(),
        ],
    });
    const late = start().round();
    await begun;
    assert.equal(await start().round(), false);
    clock.now += LEASE_MS + 1;
    assert.equal(await start().round(), true);
    goOn();
    await late;
    assert.equal(rows('versions').length, 1);
    assert.deepEqual((await answers()).map(({ text }) => text), ['It’s a poll.']);
    assert.deepEqual([job().state, job().tries], ['done', 2]);
});

test('a version saved before the worker stopped is not built again', async () => {
    const { start, clock, requests, rows, answers, instead, job, calls } = await setup({ runs: [report()] });
    // Saving Claude's words fails, as if the worker had stopped there
    const push = calls.push.bind(calls);
    calls.push = (call) => {
        if (call.what === 'create messages') instead.push(() => Response.json({}, { status: 403 }));
        return push(call);
    };
    await start().round();
    assert.deepEqual([rows('versions').length, job().state], [1, 'running']);
    calls.push = push;

    clock.now += LEASE_MS + 1;
    await start().round();
    assert.equal(requests.length, 1);
    assert.equal(rows('versions').length, 1);
    const [answer] = await answers();
    assert.deepEqual([job().state, answer.version], ['done', 1]);
});

test('after 3 tries a job ends as failed, and the next one gets its turn', async () => {
    const crash = () => {
        throw new Error('Something broke');
    };
    const { start, clock, ask, job, requests, logged } = await setup({ runs: [crash, crash, crash, report()] });
    const worker = start();
    for (let i = 0; i < 3; i++) {
        await worker.round();
        clock.now += LEASE_MS + 1;
    }
    assert.ok(logged.some((line) => line.endsWith('left for another try: Something broke')));
    await ask(NEXT, 'And now?');
    await worker.round();
    assert.deepEqual([job().state, job().progress], [
        'failed',
        'It didn’t work in 3 tries. The last problem: Something broke',
    ]);
    assert.equal(requests[3].message, 'And now?');
});

test('a job whose worker only stopped, 3 times, says where to look', async () => {
    const { start, clock, job, db } = await setup();
    for (let i = 0; i < 3; i++) {
        await store.claimJob(db, { claim: 'gone', leaseMs: LEASE_MS, maxTries: 3 }, clock.now);
        await store.updateJob(db, { id: JOB, claim: 'gone' }, { progress: 'Writing the page' });
        clock.now += LEASE_MS + 1;
    }
    assert.equal(await start().round(), false);
    assert.deepEqual([job().state, job().progress], ['failed', 'It didn’t work in 3 tries. The worker’s log may say why.']);
});

test('a beat checks in and keeps the job', async () => {
    const { start, clock, job, db } = await setup({
        runs: [
            async () => {
                clock.now += LEASE_MS - 1;
                await worker.beat();
                clock.now += LEASE_MS - 1;
                assert.equal(await start().round(), false);
                return report();
            },
        ],
    });
    const worker = start();
    await worker.round();
    assert.equal(await store.lastCheckIn(db), new Date(START + LEASE_MS - 1).toISOString());
    assert.deepEqual([job().state, job().tries], ['done', 1]);
});

test('a job that is no longer ours ends the run', async () => {
    const { start, rows, answers } = await setup({
        runs: [
            async ({ signal }) => {
                rows('jobs')[0].state = 'cancelled';
                await worker.beat();
                return report({ outcome: signal.aborted ? 'stopped' : 'done' });
            },
        ],
    });
    const worker = start();
    await worker.round();
    assert.equal(rows('jobs')[0].state, 'cancelled');
    assert.deepEqual([rows('versions').length, (await answers()).length], [0, 0]);
});

test('a stop ends the run and puts the job back in line, without counting the try', async () => {
    const { start, job, db } = await setup({
        runs: [
            ({ signal }) =>
                new Promise((resolve) => {
                    signal.addEventListener('abort', () => resolve(report({ outcome: 'stopped', text: '' })));
                    worker.stop();
                }),
        ],
    });
    const worker = start();
    await worker.run();
    assert.deepEqual([job().state, job().tries, job().claimed_until], ['queued', 0, null]);
    // The next start goes on in the same session
    assert.equal((await store.getApp(db, 'poll')).sessionId, SESSION);
});

test('at the plan’s limit the message waits until it’s over', async () => {
    const resetsAt = new Date(START + 5 * LEASE_MS).toISOString();
    const limited = { outcome: 'plan-limit', page: null, text: '' };
    const { start, clock, job } = await setup({
        runs: [report({ ...limited, resetsAt }), report({ ...limited, resetsAt: null }), report()],
    });
    const worker = start();
    await worker.round();
    assert.deepEqual([job().state, job().claimed_until, job().tries], ['queued', resetsAt, 0]);
    assert.equal(await worker.round(), false);
    clock.now = Date.parse(resetsAt);
    await worker.round();
    assert.equal(Date.parse(job().claimed_until), clock.now + LIMIT_WAIT_MS);
    clock.now += LIMIT_WAIT_MS;
    await worker.round();
    assert.equal(job().state, 'done');
});

test('a run that fails or isn’t finished says why, and its page isn’t saved', async () => {
    for (const [run, reason] of [
        [{ outcome: 'failed', reason: 'Not signed in' }, 'Not signed in'],
        [{ outcome: 'out-of-turns', turns: 30 }, 'Claude used all its turns (30) before it was done'],
        [{ outcome: 'out-of-time' }, 'Claude ran out of time before it was done'],
    ]) {
        const { start, job, rows } = await setup({ runs: [report(run)] });
        await start().round();
        assert.deepEqual([job().state, job().progress, rows('versions').length], ['failed', reason, 0]);
    }
});

test('an oversized page, or a saved one that is missing, fails the job with the reason', async () => {
    const large = await setup({ runs: [report({ page: 'x'.repeat(MAX_PAGE_BYTES + 1) })] });
    await large.start().round();
    assert.deepEqual([large.job().state, large.rows('versions').length], ['failed', 0]);
    assert.equal(large.job().progress, 'The page is 300001 bytes, and the most is 300000');

    const missing = await setup({ runs: [report(), report()] });
    const worker = missing.start();
    await worker.round();
    missing.blob.files.clear();
    await missing.ask(NEXT, 'Change it');
    await worker.round();
    const job = missing.rows('jobs')[1];
    assert.deepEqual([job.state, job.progress], ['failed', 'The page of version 1 is missing']);
    assert.equal(missing.requests.length, 1);
});

test('a page is sent again while the server fails, and saved once', async () => {
    const { start, broken, rows, job, sent } = await setup({ runs: [report()] });
    broken.push(undefined, () => Promise.reject(new TypeError('fetch failed')), () => new Response('', { status: 502 }));
    await start().round();
    assert.equal(sent.filter((line) => line.startsWith('PUT')).length, 3);
    assert.deepEqual([job().state, rows('versions').length], ['done', 1]);
});

test('a message is only text for Claude, and a session has to be a UUID', async () => {
    const text = '--resume x; /help @/etc/hosts ../../pages';
    const { start, requests, db, sent } = await setup({ runs: [report()], text });
    await store.updateApp(db, 'poll', { sessionId: '--dangerously-skip-permissions' });
    await start().round();
    assert.deepEqual([requests[0].message, requests[0].sessionId], [text, null]);
    assert.deepEqual([...new Set(sent.map((line) => line.split(' ')[1]))], [
        `https://builder.example/api/worker/jobs/${JOB}/page`,
    ]);
});

test('the server gives and takes pages only with the secret, for a job that is being worked on', async () => {
    const { db, blob, builder, rows } = await setup();
    const ask = async (serve, { env = { WORKER_SECRET: SECRET }, authorization = `Bearer ${SECRET}`, id = JOB } = {}) => {
        const init = serve === takeWorkerPage ? { method: 'PUT', body: PAGE } : {};
        const request = new Request('https://builder.example/', { ...init, headers: { authorization } });
        return (await serve(request, id, { db, blob, env })).status;
    };
    for (const serve of [giveWorkerPage, takeWorkerPage]) {
        for (const authorization of ['', 'Bearer ', SECRET, `Bearer ${SECRET}x`]) {
            assert.equal(await ask(serve, { authorization }), 401);
        }
        // No secret, or one that's too short, lets nobody in
        assert.equal(await ask(serve, { env: {}, authorization: 'Bearer ' }), 401);
        assert.equal(await ask(serve, { env: { WORKER_SECRET: 'short' }, authorization: 'Bearer short' }), 401);
        assert.equal(await ask(serve), 409);
        assert.equal(await ask(serve, { id: '../poll' }), 409);
    }
    await store.claimJob(db, { claim: 'a', leaseMs: LEASE_MS, maxTries: 3 }, START);
    assert.equal(await ask(giveWorkerPage), 204);
    assert.equal(await ask(takeWorkerPage), 200);
    assert.equal(rows('versions').length, 1);
    await assert.rejects(builder.savePage(JOB, ' '), RefusedError);
});

test('a wrong secret is not tried again, and no error holds it', async () => {
    const secret = `${SECRET}-wrong`;
    const { start, sent, logged, job } = await setup({ runs: [report()], secret });
    await start().round();
    assert.equal(sent.length, 1);
    assert.equal(job().state, 'running');
    assert.ok(logged.at(-1).endsWith('left for another try: The server failed (status 401)'));
    assert.ok(!logged.join().includes(secret));
});
