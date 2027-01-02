import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as chat from '../lib/chat.ts';
import * as store from '../lib/store.ts';
import { fakeBlob, fakeInvokeDB, KEY } from './fake-invokedb.mjs';

const NOW = Date.UTC(2030, 0, 2);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const OWNER = { login: 'made-up-owner' };
const ENV = { APPS_ORIGIN: 'https://apps.example', MESSAGES_PER_DAY: '3' };
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLAIM = { claim: 'a', leaseMs: 3 * MINUTE, maxTries: 3 };

async function setup() {
    const invokedb = fakeInvokeDB();
    await store.createApp(invokedb.db, { slug: 'poll', title: 'Poll' }, NOW);
    const asker = { owner: OWNER, db: invokedb.db, env: ENV, now: NOW };
    const ask = async (route, body, { more = {}, slug = 'poll', headers } = {}) => {
        const init = body === undefined ? { headers } : { method: 'POST', body: JSON.stringify(body), headers };
        const request = new Request('https://builder.example/api', init);
        const args = route === chat.startApp ? [request] : [request, slug];
        const response = await route(...args, { ...asker, ...more });
        return { status: response.status, body: await response.json() };
    };
    return {
        ...invokedb,
        ask,
        send: (n, text = 'Hello', options) => ask(chat.sendMessage, { id: id(n), text }, options),
        change: (n, action, options) => ask(chat.changeJob, { id: id(n), action }, options),
        look: async (now = NOW) => (await ask(chat.getChat, undefined, { more: { now } })).body,
    };
}

test('a visitor is refused on every route, before anything is read or saved', async () => {
    const { ask, calls } = await setup();
    calls.length = 0;
    const visitor = { more: { owner: null } };
    for (const [route, body] of [
        [chat.startApp, { title: 'New' }],
        [chat.getChat, undefined],
        [chat.sendMessage, { id: id(1), text: 'Hello' }],
        [chat.changeJob, { id: id(1), action: 'cancel' }],
    ]) {
        assert.equal((await ask(route, body, visitor)).status, 401, route.name);
    }
    assert.deepEqual(calls, []);
});

test('every page and route of the builder asks who it is', () => {
    const files = (folder) =>
        readdirSync(new URL(`../app/${folder}`, import.meta.url), { recursive: true })
            .filter((file) => /(^|\/)(page\.tsx|route\.ts)$/.test(file))
            .map((file) => `${folder}/${file}`);
    const read = (file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8');
    const pages = files('build');
    const routes = files('api/apps');
    assert.deepEqual([pages.length, routes.length], [2, 5]);
    for (const file of pages) assert.match(read(file), /if \(!\(await getOwner\(\)\)\) notFound\(\);/, file);
    for (const file of routes) assert.match(read(file), /owner: await getOwner\(\)/, file);
    // And there are no others but the worker's, which wants its secret
    assert.deepEqual(files('api').filter((file) => !routes.includes(file)).sort(), [
        'api/worker/jobs/[id]/page/route.ts',
        'api/worker/jobs/[id]/tables/route.ts',
    ]);
});

test('another site can’t send for the owner', async () => {
    const { send, rows } = await setup();
    for (const site of ['cross-site', 'same-site', 'none']) {
        assert.equal((await send(1, 'Hello', { headers: { 'sec-fetch-site': site } })).status, 403);
    }
    assert.equal(rows('messages').length, 0);
    assert.equal((await send(1, 'Hello', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
});

test('a new app gets a readable address of its own', async () => {
    const { ask } = await setup();
    const slug = async (title) => (await ask(chat.startApp, { title })).body.slug;
    assert.equal(await slug('Poll'), 'poll-2');
    assert.equal(await slug(' poll! '), 'poll-3');
    assert.equal(await slug('Café & Crème'), 'cafe-creme');
    assert.equal(await slug('投票'), 'app');
    assert.equal(await slug(`${'a'.repeat(49)} b`), 'a'.repeat(49));
    for (const title of ['', ' ', 'a'.repeat(101), 5, undefined]) {
        assert.equal((await ask(chat.startApp, { title })).status, 400);
    }
});

test('a message is saved and queued, once however often it is sent', async () => {
    const { send, rows } = await setup();
    const { body } = await send(1, ' Make a poll ');
    assert.equal(body.busy, true);
    assert.deepEqual(body.messages, [
        {
            id: id(1),
            author: 'owner',
            text: 'Make a poll',
            version: null,
            turns: null,
            seconds: null,
            state: 'waiting',
            note: null,
            waitsUntil: null,
        },
    ]);
    assert.equal((await send(1, 'Make a poll')).status, 200);
    assert.deepEqual([rows('messages').length, rows('jobs').length], [1, 1]);
    // One at a time
    assert.equal((await send(2)).status, 409);
    assert.equal(rows('messages').length, 1);
});

test('a wrong message, app or action is refused', async () => {
    const { ask, send, change, rows } = await setup();
    assert.equal((await send(1, ' ')).status, 400);
    assert.equal((await send(1, 'a'.repeat(10_001))).status, 400);
    assert.equal((await ask(chat.sendMessage, { id: '1', text: 'Hello' })).status, 400);
    assert.equal((await ask(chat.sendMessage, null)).status, 400);
    assert.equal((await send(1, 'Hello', { slug: 'other' })).status, 404);
    assert.equal((await ask(chat.getChat, undefined, { slug: 'other' })).status, 404);
    assert.equal((await change(1, 'delete')).status, 400);
    assert.equal((await change(1, 'cancel')).status, 409);
    assert.deepEqual([rows('messages').length, rows('jobs').length], [0, 0]);
});

test('a message that was saved but not queued can be sent again', async () => {
    const { send, change, look, instead, rows } = await setup();
    // The app, the jobs, the count, two reads and the message, and then the job fails
    instead.push(...Array(6).fill(undefined), undefined, () => Response.json({}, { status: 500 }));
    assert.equal((await send(1)).status, 503);
    assert.deepEqual([rows('messages').length, rows('jobs').length], [1, 0]);
    assert.equal((await look()).messages[0].state, 'unsent');
    assert.equal((await change(1, 'retry')).body.messages[0].state, 'waiting');
    assert.equal(rows('jobs').length, 1);
});

test('the daily limit holds for all apps, and a cancelled message doesn’t count', async () => {
    const { send, change, db, rows } = await setup();
    await store.createApp(db, { slug: 'game', title: 'Game' });
    await store.addJob(db, { id: 'old', app: 'game' }, NOW - 25 * HOUR);
    await store.addJob(db, { id: 'g1', app: 'game' }, NOW - 23 * HOUR);
    await store.addJob(db, { id: 'g2', app: 'game' }, NOW);
    await send(1);
    assert.equal((await change(1, 'cancel')).status, 200);
    assert.equal((await send(2)).status, 200);
    await change(2, 'cancel');
    await store.addJob(db, { id: 'g3', app: 'game' }, NOW);

    const refused = await send(3);
    assert.deepEqual([refused.status, refused.body.error], [429, 'That’s the limit of 3 messages in 24 hours']);
    assert.equal((await change(2, 'retry')).status, 429);
    assert.equal(rows('messages').length, 2);
});

test('the limit is 30 unless it’s set to a whole number', () => {
    const limit = (MESSAGES_PER_DAY) => chat.messagesPerDay({ MESSAGES_PER_DAY });
    assert.deepEqual([limit('5'), limit(' 0 '), limit('10000')], [5, 0, 30]);
    for (const wrong of [undefined, '', '-1', '1.5', 'many']) assert.equal(limit(wrong), 30);
});

test('a waiting message can be cancelled, and one that Claude has can’t', async () => {
    const { send, change, db } = await setup();
    await send(1);
    const { body } = await change(1, 'cancel');
    assert.deepEqual([body.busy, body.messages[0].state], [false, 'cancelled']);
    assert.equal(await store.claimJob(db, CLAIM, NOW), null);
    await send(2);
    assert.equal((await change(1, 'retry')).status, 409);
    await store.claimJob(db, CLAIM, NOW);
    assert.equal((await change(2, 'cancel')).status, 409);
    // Trying again what goes on already changes nothing
    assert.equal((await change(2, 'retry')).body.messages[1].state, 'running');
});

test('the chat shows how the message goes', async () => {
    const { send, change, look, db } = await setup();
    const mine = { id: id(1), claim: 'a' };
    await send(1);
    await store.claimJob(db, CLAIM, NOW);
    await store.updateJob(db, mine, { progress: 'Writing the page' });
    const running = await look();
    assert.deepEqual([running.messages[0].state, running.messages[0].note], ['running', 'Writing the page']);

    await store.putBackJob(db, mine, NOW + HOUR, NOW);
    const limited = (await look()).messages[0];
    assert.deepEqual([limited.state, limited.waitsUntil], ['waiting', '2030-01-02T01:00:00.000Z']);
    assert.equal((await look(NOW + 2 * HOUR)).messages[0].waitsUntil, null);

    await store.claimJob(db, CLAIM, NOW + HOUR);
    await store.updateJob(db, mine, { state: 'failed', progress: 'Not signed in' });
    const failed = await look();
    assert.deepEqual([failed.busy, failed.messages[0].state, failed.messages[0].note], [false, 'failed', 'Not signed in']);

    assert.equal((await change(1, 'retry')).body.messages[0].state, 'waiting');
    assert.equal((await store.claimJob(db, CLAIM, NOW)).tries, 1);
    await store.saveVersion(db, fakeBlob(), { id: id(1), app: 'poll', html: '<p>Poll' });
    await store.updateJob(db, mine, { state: 'done' });
    const done = await look();
    assert.deepEqual([done.busy, done.messages[0].state], [false, null]);
    assert.deepEqual(done.versions, [{ number: 1, url: `https://apps.example/v/${id(1)}` }]);
});

test('the mini is offline when it hasn’t checked in for 2 minutes, and a message then waits', async () => {
    const { send, look, db } = await setup();
    assert.equal((await look()).online, false);
    await store.checkIn(db, NOW);
    assert.equal((await look(NOW + 2 * MINUTE - 1)).online, true);
    assert.equal((await look(NOW + 2 * MINUTE)).online, false);
    const { body } = await send(1, 'Hello', { more: { now: NOW + HOUR } });
    assert.deepEqual([body.online, body.messages[0].state], [false, 'waiting']);
});

test('without InvokeDB, or while it fails, the answer is short and holds no key', async (t) => {
    const { send, instead } = await setup();
    assert.equal((await send(1, 'Hello', { more: { db: null } })).status, 503);
    const logged = t.mock.method(console, 'error', () => {});
    instead.push(() => Response.json({ message: `wrong key ${KEY}` }, { status: 401 }));
    const { status, body } = await send(1);
    assert.deepEqual([status, body], [503, { error: 'That didn’t work. Please try again.' }]);
    assert.ok(!JSON.stringify(logged.mock.calls[0].arguments).includes(KEY));
});
