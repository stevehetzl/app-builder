// An app's tables and key, asked for as the worker does: through the server's route, by the job's id
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuilderClient, RefusedError } from '../lib/builder-client.ts';
import * as store from '../lib/store.ts';
import { createWorker } from '../lib/worker.ts';
import { giveWorkerTable } from '../lib/worker-api.ts';
import { fakeInvokeDB, KEY } from './fake-invokedb.mjs';

const SECRET = 'made-up-worker-secret-of-32-characters-or-more';
const JOB = '00000000-0000-4000-8000-000000000001';
const ENV = { WORKER_SECRET: SECRET, APPS_ORIGIN: 'https://apps.example/', INVOKEDB_BASE: 'https://invokedb.example' };
const VOTES = { name: 'votes', columns: [{ name: 'choice', type: 'string' }], read: true, add: true };
const NOTES = { name: 'notes', columns: [{ name: 'text', type: 'string' }, { name: 'at', type: 'date' }], read: false, add: true };

async function setup(t, { env = ENV, secret = SECRET, running = true, app = 'poll' } = {}) {
    const fake = fakeInvokeDB();
    const { db } = fake;
    // What the server logs
    const logged = [];
    t.mock.method(console, 'error', (...words) => logged.push(words.join(' ')));
    await store.createApp(db, { slug: app, title: 'Poll' });
    await store.saveMessage(db, { id: JOB, app, author: 'owner', text: 'Make a poll' });
    await store.addJob(db, { id: JOB, app });
    if (running) await store.claimJob(db, { claim: 'a', leaseMs: 60_000, maxTries: 3 });
    const sent = [];
    const fetchFn = async (url, init) => {
        sent.push(`${init.method} ${url}`);
        return giveWorkerTable(new Request(url, init), url.pathname.split('/').at(-2), { db, env });
    };
    const builder = createBuilderClient({ url: 'https://builder.example', secret, fetchFn, sleep: async () => {} });
    fake.calls.length = 0;
    return {
        ...fake,
        logged,
        sent,
        builder,
        ask: (request) => builder.makeTable(JOB, request),
        made: () => fake.calls.map(({ what }) => what).filter((what) => what.startsWith('create_')),
        own: () => fake.tables.filter(({ name }) => name.startsWith(`${app}-`)),
    };
}

// Lets `count` calls to InvokeDB through, then breaks one
const breakAfter = ({ instead }, count, answer = () => Promise.reject(new TypeError('fetch failed'))) =>
    instead.push(...Array.from({ length: count }, () => () => undefined), answer);

test('an app gets its table in its own folder, and a key for that only', async (t) => {
    const { ask, own, folders, appKeys, sent, logged } = await setup(t);
    const text = await ask(VOTES);
    assert.deepEqual(sent, [`POST https://builder.example/api/worker/jobs/${JOB}/tables`]);
    assert.ok(folders.includes('app-poll'));
    assert.deepEqual(own().map(({ name, folder, columns }) => ({ name, folder, columns })), [
        { name: 'poll-votes', folder: 'app-poll', columns: VOTES.columns },
    ]);
    const [{ key, ...limits }] = appKeys;
    assert.deepEqual(limits, {
        app_name: 'poll',
        tables: [{ table: 'poll-votes', read: true, add: true }],
        websites: ['https://apps.example'],
        requests_per_second: 5,
    });
    assert.ok(text.includes(key));
    assert.ok(text.includes('https://invokedb.example/api/v1/<action>?table=poll-votes'));
    for (const word of ['choice (string)', '- create ', '- query ', '- aggregate ']) assert.ok(text.includes(word), word);
    assert.ok(!text.includes(KEY) && !text.includes(SECRET));
    assert.deepEqual(logged, []);
});

test('Claude is told only of the calls that the page may make', async (t) => {
    const { ask } = await setup(t);
    const add = await ask(NOTES);
    assert.ok(add.includes('- create ') && !add.includes('- query ') && !add.includes('- aggregate '));
    const read = await ask({ ...VOTES, add: false });
    assert.ok(!read.includes('- create ') && read.includes('- query '));
});

test('asking again gives the same table and key, whatever the columns', async (t) => {
    const { ask, appKeys, made, own } = await setup(t);
    const first = await ask(VOTES);
    const before = made().length;
    const again = await ask({ ...VOTES, columns: NOTES.columns });
    assert.equal(made().length, before);
    assert.deepEqual([own().length, appKeys.length], [1, 1]);
    assert.ok(again.includes('was there already') && again.includes('choice (string)') && !again.includes('at (date)'));
    const keyOf = (text) => text.match(/made-up-app-key-\d+/)[0];
    assert.ok(keyOf(again) === keyOf(first));
});

test('another table, or other access, gets a new key for all the app’s tables', async (t) => {
    const { ask, appKeys, folders } = await setup(t);
    await ask(VOTES);
    const text = await ask(NOTES);
    assert.ok(text.includes(appKeys[1].key) && !text.includes(appKeys[0].key));
    assert.deepEqual(appKeys[1].tables, [
        { table: 'poll-notes', read: false, add: true },
        { table: 'poll-votes', read: true, add: true },
    ]);
    await ask({ ...VOTES, add: false });
    assert.deepEqual(appKeys[2].tables[1], { table: 'poll-votes', read: true, add: false });
    assert.equal(appKeys.length, 3);
    assert.equal(folders.filter((name) => name === 'app-poll').length, 1);
});

test('a table that the owner deleted is not in the next key', async (t) => {
    const { ask, appKeys, tables } = await setup(t);
    await ask(VOTES);
    tables.splice(tables.findIndex(({ name }) => name === 'poll-votes'), 1);
    await ask(NOTES);
    assert.deepEqual(appKeys[1].tables.map(({ table }) => table), ['poll-notes']);
});

test('a fourth table is refused, and Claude is told which there are', async (t) => {
    const { ask, own, appKeys } = await setup(t);
    for (const name of ['a', 'b', 'c']) await ask({ ...VOTES, name });
    await assert.rejects(ask({ ...VOTES, name: 'd' }), (error) => {
        assert.ok(error instanceof RefusedError);
        assert.equal(error.message, 'An app has at most 3 tables, and this one has: a, b, c');
        return true;
    });
    assert.deepEqual([own().length, appKeys.length], [3, 3]);
    await ask({ ...VOTES, name: 'b' });
});

test('an app never gets another app’s table, or one of the builder’s', async (t) => {
    const { ask, tables, folders, own, appKeys } = await setup(t, { app: 'builder' });
    // Of an app called builder-two
    tables.push({ name: 'builder-two-votes', folder: 'app-builder-two', columns: [], rows: [] });
    for (const name of ['a', 'b', 'jobs']) await ask({ ...VOTES, name });
    assert.ok(folders.includes('app-builder'));
    assert.equal(own().length, 4);
    assert.deepEqual(appKeys.at(-1).tables.map(({ table }) => table), ['builder-a', 'builder-b', 'builder-jobs']);
    await assert.rejects(ask({ ...VOTES, name: 'two-votes' }), RefusedError);
});

test('a bad name, column or access is refused before anything is asked of InvokeDB', async (t) => {
    const { ask, made } = await setup(t);
    const column = (name, type = 'string') => ({ ...VOTES, columns: [{ name, type }] });
    for (const [request, reason] of [
        [null, /needs a name/],
        [[], /needs a name/],
        [{ ...VOTES, name: '../jobs' }, /table’s name/],
        [{ ...VOTES, name: 'Votes' }, /table’s name/],
        [{ ...VOTES, name: 'x'.repeat(41) }, /table’s name/],
        [{ ...VOTES, columns: [] }, /1 to 20 columns/],
        [{ ...VOTES, columns: Array.from({ length: 21 }, (_, i) => ({ name: `c${i}`, type: 'string' })) }, /1 to 20 columns/],
        [{ ...VOTES, columns: [null] }, /column’s name/],
        [column('_id'), /column’s name/],
        [column('owner@example.com'), /column’s name/],
        [column('Row_Num'), /can’t be called Row_Num/],
        [column('a', 'link'), /type of a has to be/],
        [{ ...VOTES, columns: [...VOTES.columns, { name: 'Choice', type: 'number' }] }, /two columns/],
        [{ ...VOTES, read: false, add: false }, /read rows, add rows/],
        [{ ...VOTES, read: 'yes' }, /read rows, add rows/],
    ]) {
        await assert.rejects(ask(request), (error) => {
            assert.ok(error instanceof RefusedError);
            assert.match(error.message, reason);
            return true;
        });
    }
    assert.deepEqual(made(), []);
});

test('nothing is made with a wrong secret, or for an app with no job running', async (t) => {
    const wrong = await setup(t, { secret: `${SECRET}-wrong` });
    await assert.rejects(wrong.ask(VOTES), /status 401/);
    const waiting = await setup(t, { running: false });
    await assert.rejects(waiting.ask(VOTES), /status 409/);
    const over = await setup(t);
    await store.updateJob(over.db, { id: JOB, claim: 'a' }, { state: 'done' });
    await assert.rejects(over.ask(VOTES), /status 409/);
    await assert.rejects(over.builder.makeTable('../poll', VOTES), /status 409/);
    for (const one of [wrong, waiting, over]) {
        assert.deepEqual(one.made(), []);
        // It doesn't help to try again
        assert.ok(one.sent.length <= 2);
    }
});

test('without the apps’ address nothing is made, as the key would work from anywhere', async (t) => {
    const { ask, made } = await setup(t, { env: { ...ENV, APPS_ORIGIN: '' } });
    await assert.rejects(ask(VOTES), /status 503/);
    assert.deepEqual(made(), []);
});

test('after InvokeDB failed half way, asking again finishes the work', async (t) => {
    // In order: the job, the app, the list, the folder, the table, the last key, the new key, saving it
    for (const [count, keys] of [[3, 1], [4, 1], [6, 1], [7, 2]]) {
        const fake = await setup(t);
        breakAfter(fake, count);
        if (count === 3) {
            // The folder wasn't made, so the table can't be either
            await assert.rejects(fake.ask(VOTES), /status 503/);
            assert.equal(fake.own().length, 0);
        } else {
            await assert.rejects(fake.ask(VOTES), /status 503/);
        }
        const text = await fake.ask(VOTES);
        assert.equal(fake.own().length, 1);
        assert.equal(fake.appKeys.length, keys);
        assert.ok(text.includes(fake.appKeys.at(-1).key));
        assert.ok(fake.logged.length > 0);
        for (const secret of [KEY, SECRET, ...fake.appKeys.map(({ key }) => key)]) {
            assert.ok(!fake.logged.join().includes(secret));
        }
    }
});

test('the worker asks for the app of its own job, and logs no key', async (t) => {
    const { db, builder, instead, tables, appKeys } = await setup(t, { running: false });
    const logged = [];
    const told = [];
    const run = async ({ makeTable }) => {
        told.push(await makeTable({ ...VOTES, app: 'other' }));
        await makeTable({ ...VOTES, name: 'No' }).catch((error) => told.push(error.message));
        instead.push(() => undefined, () => undefined, () => Promise.reject(new TypeError('fetch failed')));
        await makeTable(NOTES).catch((error) => told.push(error.message));
        return { outcome: 'done', page: null, sessionId: null, text: 'Done', turns: 1, seconds: 1 };
    };
    // The page isn't what this is about
    await createWorker({ db, builder: { ...builder, readPage: async () => null }, run, log: (line) => logged.push(line) }).round();
    assert.ok(told[0].includes(appKeys[0].key));
    assert.match(told[1], /table’s name/);
    assert.match(told[2], /^The table couldn’t be made just now/);
    assert.deepEqual(tables.slice(-1).map(({ name }) => name), ['poll-votes']);
    assert.ok(logged.some((line) => line.includes('a table couldn’t be made: The server failed (status 503)')));
    assert.ok(!logged.join().includes(appKeys[0].key));
});
