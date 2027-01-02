import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearRows } from '../lib/app-tables.ts';
import { factsOf } from '../lib/chat-state.ts';
import { changeGallery, listGallery, readPublished } from '../lib/gallery.ts';
import * as store from '../lib/store.ts';
import { fakeBlob, fakeInvokeDB, KEY } from './fake-invokedb.mjs';

const NOW = Date.UTC(2030, 0, 2);
const DAY = 24 * 60 * 60_000;
const ENV = { APPS_ORIGIN: 'https://apps.example', SESSION_SECRET: 'the words of a made-up session secret' };
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LINE = 'Vote for lunch';
// Shaped like InvokeDB's, and made here so that the repo holds none
const APP_KEY = 'aB3'.repeat(11).slice(0, 32);
const OTHER_KEY = 'Zy9'.repeat(11).slice(0, 32);

async function setup() {
    const fake = fakeInvokeDB();
    const { db } = fake;
    const blob = fakeBlob();
    await store.createApp(db, { slug: 'poll', title: 'Poll' }, NOW);
    // A message and Claude's answer, with a version if there is a page
    const turn = async (n, { ask = `Ask ${n}`, answer = `Answer ${n}`, html = `<p>Page ${n}` } = {}) => {
        await store.saveMessage(db, { id: id(n), app: 'poll', author: 'owner', text: ask }, NOW);
        if (answer === null) return;
        const version = html && (await store.saveVersion(db, blob, { id: id(n), app: 'poll', html }, NOW)).number;
        const made = { version: version || null, turns: 3, seconds: 31 };
        await store.saveMessage(db, { id: `${id(n)}-answer`, app: 'poll', author: 'claude', text: answer, ...made }, NOW);
    };
    const change = async (body, { owner = { login: 'made-up-owner' }, slug = 'poll', now = NOW, headers } = {}) => {
        const request = new Request('https://builder.example/api', { method: 'POST', body: JSON.stringify(body), headers });
        const response = await changeGallery(request, slug, { owner, db, blob, env: ENV, now });
        return { status: response.status, body: await response.json() };
    };
    return {
        ...fake,
        blob,
        turn,
        change,
        publish: (version, options) => change({ action: 'publish', version, line: LINE }, options),
        gallery: async () => (await listGallery(db)).map(({ slug }) => slug),
        read: (slug = 'poll') => readPublished(db, slug, ENV),
    };
}

test('a draft is nowhere to be seen, and a published app is, with its line and date', async () => {
    const { turn, publish, gallery, read, db } = await setup();
    await turn(1);
    assert.deepEqual([await gallery(), await read(), await read('other')], [[], null, null]);

    const { status, body } = await publish(1);
    assert.deepEqual([status, body.status, body.publishedVersion, body.line], [200, 'published', 1, LINE]);
    assert.deepEqual(await listGallery(db), [{ slug: 'poll', title: 'Poll', line: LINE, date: '2030-01-02T00:00:00.000Z' }]);
    assert.deepEqual(await read(), {
        slug: 'poll',
        title: 'Poll',
        line: LINE,
        date: '2030-01-02T00:00:00.000Z',
        version: 1,
        url: 'https://apps.example/a/poll?v=1',
        messages: [
            { author: 'owner', text: 'Ask 1', version: null, turns: null, seconds: null },
            { author: 'claude', text: 'Answer 1', version: 1, turns: 3, seconds: 31 },
        ],
    });
});

test('later messages stay private until the next publish, and an older version takes them back', async () => {
    const { turn, publish, read } = await setup();
    const texts = async () => (await read()).messages.map(({ text }) => text);
    await turn(1);
    await publish(1);
    await turn(2, { html: null });
    await turn(3);
    await turn(4, { answer: null });
    assert.deepEqual(await texts(), ['Ask 1', 'Answer 1']);
    await publish(2);
    assert.deepEqual(await texts(), ['Ask 1', 'Answer 1', 'Ask 2', 'Answer 2', 'Ask 3', 'Answer 3']);
    await publish(1);
    assert.deepEqual([(await read()).version, await texts()], [1, ['Ask 1', 'Answer 1']]);
});

test('visitors get no id, and no message that got no answer', async () => {
    const { turn, publish, read, db } = await setup();
    await turn(1, { ask: 'Taken back', answer: null });
    await turn(2);
    await turn(3);
    await publish(1);
    const all = JSON.stringify([await read(), await listGallery(db)]);
    for (const hidden of [id(1), id(2), id(3), 'Taken back', 'Ask 3', 'Answer 3']) assert.ok(!all.includes(hidden), hidden);
});

test('a switched-off app is hidden until it’s on again', async () => {
    const { turn, publish, change, gallery, read } = await setup();
    await turn(1);
    for (const action of ['off', 'on']) assert.equal((await change({ action })).status, 409);
    await publish(1);
    assert.equal((await change({ action: 'off' })).body.status, 'off');
    assert.deepEqual([await gallery(), await read()], [[], null]);
    assert.equal((await change({ action: 'on' })).body.status, 'published');
    assert.deepEqual([await gallery(), (await read()).version], [['poll'], 1]);
});

test('the app published last is first', async () => {
    const { turn, publish, gallery, db } = await setup();
    await turn(1);
    await store.createApp(db, { slug: 'game', title: 'Game' });
    const at = new Date(NOW + DAY).toISOString();
    await store.updateApp(db, 'game', { status: 'published', publishedVersion: 1, line: 'Play', publishedAt: at });
    await publish(1);
    assert.deepEqual(await gallery(), ['game', 'poll']);
    await publish(1, { now: NOW + 2 * DAY });
    assert.deepEqual(await gallery(), ['poll', 'game']);
});

test('a visitor and another site are refused every action, before anything is read', async () => {
    const { turn, change, calls, rows } = await setup();
    await turn(1);
    const before = structuredClone(rows('apps'));
    calls.length = 0;
    for (const body of [{ action: 'publish', version: 1, line: LINE }, { action: 'off' }, { action: 'on' }, { action: 'clear' }]) {
        assert.equal((await change(body, { owner: null })).status, 401, body.action);
        assert.equal((await change(body, { headers: { 'sec-fetch-site': 'same-site' } })).status, 403, body.action);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(rows('apps'), before);
});

test('a wrong version, line, app or action is refused, and nothing is published', async () => {
    const { turn, change, publish, gallery, db, blob } = await setup();
    await turn(1);
    // Saved, but its answer isn't yet
    await store.saveVersion(db, blob, { id: id(2), app: 'poll', html: '<p>Two' });
    for (const [body, status] of [
        [{}, 400],
        [{ action: 'delete' }, 400],
        [{ action: 'publish', version: 1 }, 400],
        [{ action: 'publish', version: 1, line: ' ' }, 400],
        [{ action: 'publish', version: 1, line: 'a'.repeat(161) }, 400],
        [{ action: 'publish', version: '1', line: LINE }, 400],
        [{ action: 'publish', version: 9, line: LINE }, 404],
        [{ action: 'publish', version: 2, line: LINE }, 409],
    ]) {
        assert.equal((await change(body)).status, status, JSON.stringify(body).slice(0, 80));
    }
    assert.equal((await publish(1, { slug: 'other' })).status, 404);
    blob.files.clear();
    assert.equal((await publish(1)).status, 409);
    assert.deepEqual(await gallery(), []);
});

test('a page, chat or line with a secret isn’t published, and the app’s own keys are fine', async () => {
    const { turn, publish, change, gallery, db } = await setup();
    await store.saveKey(db, { app: 'poll', key: APP_KEY, tables: [] });
    // Another key after it: the older page still has the first
    await store.saveKey(db, { app: 'poll', key: 'aB4'.repeat(11).slice(0, 32), tables: [] });
    await store.saveKey(db, { app: 'game', key: OTHER_KEY, tables: [] });
    const refused = async (version, where) => {
        const { status, body } = await publish(version);
        assert.equal(status, 422);
        assert.match(body.error, where);
        assert.ok(!body.error.includes(OTHER_KEY));
        assert.deepEqual(await gallery(), []);
    };
    await turn(1, { html: `<script>const KEY = '${APP_KEY}'</script>` });
    await turn(2, { html: `<script>const KEY = '${OTHER_KEY}'</script>` });
    await refused(2, /The page has/);
    const line = { action: 'publish', version: 1, line: `Use ${OTHER_KEY}` };
    assert.equal((await change(line)).status, 422);
    // Version 1 comes before the trouble
    assert.equal((await publish(1)).status, 200);
    await change({ action: 'off' });

    await turn(3, { ask: `My key is ${OTHER_KEY}` });
    await refused(3, /A message of yours has/);
    const other = await setup();
    await other.turn(1, { answer: `I found ${ENV.SESSION_SECRET}` });
    const { status, body } = await other.publish(1);
    assert.equal(status, 422);
    assert.match(body.error, /An answer of Claude’s has/);
});

test('clearing deletes the rows of the app’s own tables, and no others', async () => {
    const { change, tables, rows } = await setup();
    const table = (name, count) =>
        tables.push({ name, folder: 'x', columns: [], rows: Array.from({ length: count }, (_, i) => ({ _id: `${name}${i}` })) });
    table('poll-votes', 250);
    table('poll-notes', 1);
    table('poll-two-votes', 3);
    table('polls', 2);
    const { status, body } = await change({ action: 'clear' });
    assert.deepEqual([status, body.cleared, body.slug], [200, { rows: 251, all: true }, 'poll']);
    assert.deepEqual(
        ['poll-votes', 'poll-notes', 'poll-two-votes', 'polls', 'apps'].map((name) => rows(name).length),
        [0, 0, 3, 2, 1],
    );
    assert.deepEqual((await change({ action: 'clear' })).body.cleared, { rows: 0, all: true });
});

test('clearing stops in time, and says that there is more', async () => {
    const { db, tables, rows } = await setup();
    tables.push({ name: 'poll-votes', columns: [], rows: Array.from({ length: 250 }, (_, i) => ({ _id: String(i) })) });
    let time = 0;
    assert.deepEqual(await clearRows(db, 'poll', () => (time += 25_000)), { rows: 200, all: false });
    assert.equal(rows('poll-votes').length, 50);
});

test('a failure is a short answer without a key', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const { turn, publish, instead } = await setup();
    await turn(1);
    instead.push(() => Response.json({ message: KEY }, { status: 401 }));
    assert.deepEqual(await publish(1), { status: 503, body: { error: 'That didn’t work. Please try again.' } });
    assert.ok(!JSON.stringify(logged.mock.calls[0].arguments).includes(KEY));
});

test('an answer’s facts are short', () => {
    assert.equal(factsOf({ version: 2, seconds: 31, turns: 1 }), 'Version 2 · 31 s · 1 turn');
    assert.equal(factsOf({ version: null, seconds: 125, turns: 3 }), '2 min 5 s · 3 turns');
    assert.equal(factsOf({ version: null, seconds: null, turns: null }), '');
});
