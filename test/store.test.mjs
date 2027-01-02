import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InvokeDBError } from '../lib/invokedb.ts';
import { MAX_PAGE_BYTES, PageTooLargeError, readPage, savePage } from '../lib/pages.ts';
import * as store from '../lib/store.ts';
import { fakeBlob, fakeInvokeDB } from './fake-invokedb.mjs';

const NOW = Date.UTC(2030, 0, 1);
const MINUTE = 60_000;
const HTML = '<!doctype html><title>Poll é 🎈</title>';

test('an app starts as a draft, and can be changed and listed', async () => {
    const { db } = fakeInvokeDB();
    await store.createApp(db, { slug: 'poll', title: 'Poll' }, NOW);
    await store.createApp(db, { slug: 'arcade-game', title: 'Game' }, NOW + 1);
    assert.deepEqual(await store.getApp(db, 'poll'), {
        slug: 'poll',
        title: 'Poll',
        status: 'draft',
        publishedVersion: null,
        line: null,
        publishedAt: null,
        sessionId: null,
        createdAt: '2030-01-01T00:00:00.000Z',
        updatedAt: '2030-01-01T00:00:00.000Z',
    });

    await store.updateApp(db, 'poll', { status: 'published', publishedVersion: 2, sessionId: 's1' }, NOW + MINUTE);
    const poll = await store.getApp(db, 'poll');
    assert.deepEqual(
        [poll.title, poll.status, poll.publishedVersion, poll.sessionId, poll.updatedAt],
        ['Poll', 'published', 2, 's1', '2030-01-01T00:01:00.000Z'],
    );
    await store.updateApp(db, 'poll', { sessionId: null });
    assert.equal((await store.getApp(db, 'poll')).sessionId, null);

    const slugs = async (status) => (await store.listApps(db, status)).map((app) => app.slug);
    assert.deepEqual(await slugs(), ['arcade-game', 'poll']);
    assert.deepEqual(await slugs('published'), ['poll']);
    assert.equal(await store.getApp(db, 'other'), null);
});

test('a taken or unusable slug or title is refused', async () => {
    const { db, rows } = fakeInvokeDB();
    await store.createApp(db, { slug: 'poll', title: 'Poll' });
    const wrong = ['poll', '', 'Poll', '../poll', 'a b', '-a', 'a--b', 'a'.repeat(61)].map((slug) => ({ slug, title: 'A' }));
    wrong.push({ slug: 'new', title: ' ' }, { slug: 'new', title: 'a'.repeat(101) });
    for (const app of wrong) await assert.rejects(store.createApp(db, app));
    await assert.rejects(store.updateApp(db, 'poll', { title: '' }));
    await assert.rejects(store.updateApp(db, 'other', { title: 'Other' }));
    assert.equal(rows('apps').length, 1);
});

test('versions are numbered for each app, and their pages come back unchanged', async () => {
    const { db } = fakeInvokeDB();
    const blob = fakeBlob();
    const one = await store.saveVersion(db, blob, { id: 'v1', app: 'poll', html: HTML }, NOW);
    await store.saveVersion(db, blob, { id: 'v2', app: 'poll', html: `${HTML}2` });
    const other = await store.saveVersion(db, blob, { id: 'v3', app: 'game', html: HTML });
    assert.equal(one.bytes, Buffer.byteLength(HTML));
    assert.deepEqual(await store.getVersion(db, 'v1'), one);
    assert.equal(other.number, 1);
    assert.deepEqual((await store.listVersions(db, 'poll')).map(({ id, number }) => [id, number]), [['v2', 2], ['v1', 1]]);
    assert.equal(await readPage(blob, one.page), HTML);
    assert.equal(await readPage(blob, 'pages/poll/none.html'), null);
    assert.equal(await store.getVersion(db, 'none'), null);
    assert.ok(blob.puts.every(({ options }) => options.access === 'private' && options.allowOverwrite === false));
});

test('a version saved again is stored once, also when its row failed the first time', async () => {
    const { db, instead, rows } = fakeInvokeDB();
    const blob = fakeBlob();
    const version = { id: 'v1', app: 'poll', html: HTML };
    // Is it saved? What is the last number? Then adding the row fails.
    instead.push(undefined, undefined, () => new Response(null, { status: 500 }));
    await assert.rejects(store.saveVersion(db, blob, version), InvokeDBError);
    assert.equal(rows('versions').length, 0);

    const first = await store.saveVersion(db, blob, version, NOW);
    assert.deepEqual(await store.saveVersion(db, blob, version, NOW + 1), first);
    assert.equal(rows('versions').length, 1);
    assert.equal(blob.files.size, 1);
});

test('a version whose page can’t be saved has no row', async () => {
    const { db, rows } = fakeInvokeDB();
    const blob = { ...fakeBlob(), put: () => Promise.reject(new Error('Blob is down')) };
    await assert.rejects(store.saveVersion(db, blob, { id: 'v1', app: 'poll', html: HTML }), /Blob is down/);
    assert.equal(rows('versions').length, 0);
});

test('a page has up to 300,000 bytes, and is not empty', async () => {
    const blob = fakeBlob();
    await savePage(blob, 'poll', 'a'.repeat(MAX_PAGE_BYTES));
    await assert.rejects(savePage(blob, 'poll', 'a'.repeat(MAX_PAGE_BYTES + 1)), PageTooLargeError);
    // Two bytes each
    await assert.rejects(savePage(blob, 'poll', 'é'.repeat(MAX_PAGE_BYTES / 2 + 1)), PageTooLargeError);
    await assert.rejects(savePage(blob, 'poll', ' \n'));
    assert.equal(blob.puts.length, 1);
});

test('a chat comes back in order, with long messages whole', async () => {
    const { db, rows } = fakeInvokeDB({ pageSize: 2 });
    const long = `${'a'.repeat(1999)}🎈${' b\n'.repeat(1500)}`;
    await store.saveMessage(db, { id: 'm1', app: 'poll', author: 'owner', text: 'Make a poll' }, NOW);
    await store.saveMessage(db, { id: 'm2', app: 'poll', author: 'claude', text: long, version: 1, turns: 4, seconds: 31.5 });
    await store.saveMessage(db, { id: 'm3', app: 'game', author: 'owner', text: 'Make a game' });
    await store.saveMessage(db, { id: 'm4', app: 'poll', author: 'owner', text: 'Bigger' });
    const chat = await store.listMessages(db, 'poll');
    assert.deepEqual(chat.map(({ id, order }) => [id, order]), [['m1', 1], ['m2', 2], ['m4', 3]]);
    assert.equal(chat[1].text, long);
    assert.deepEqual([chat[1].author, chat[1].version, chat[1].turns, chat[1].seconds], ['claude', 1, 4, 31.5]);
    assert.deepEqual([chat[0].text, chat[0].version, chat[0].createdAt], ['Make a poll', null, '2030-01-01T00:00:00.000Z']);
    assert.ok(rows('messages').length > 5);
});

test('a text is never cut inside a character', () => {
    assert.deepEqual(store.splitText('ab🎈c', 3), ['ab', '🎈c']);
    assert.deepEqual(store.splitText('abc', 3), ['abc']);
    assert.deepEqual(store.splitText('abcd', 3), ['abc', 'd']);
});

test('a message saved again is stored once, and read once even if two calls stored it', async () => {
    const { db, rows } = fakeInvokeDB();
    const message = { id: 'm1', app: 'poll', author: 'claude', text: 'a'.repeat(4500) };
    await store.saveMessage(db, message);
    await store.saveMessage(db, message);
    assert.equal(rows('messages').length, 3);

    await db.insert('messages', rows('messages').map((row) => ({ ...row, _id: undefined, order: 2 })));
    const chat = await store.listMessages(db, 'poll');
    assert.deepEqual(chat.map(({ text, order }) => [text, order]), [[message.text, 1]]);
});

test('an empty message, or one over what a write can hold, is refused', async () => {
    const { db, calls } = fakeInvokeDB();
    for (const text of ['', ' \n', 'a'.repeat(200_000)]) {
        await assert.rejects(store.saveMessage(db, { id: 'm1', app: 'poll', author: 'owner', text }));
    }
    assert.deepEqual(calls, []);
    // The longest, with every piece cut short by an emoji
    await store.saveMessage(db, { id: 'm1', app: 'poll', author: 'owner', text: `a${'🎈'.repeat(99_949)}` });
});

const claim = (name) => ({ claim: name, leaseMs: 5 * MINUTE, maxTries: 2 });

test('jobs are claimed oldest first, each by one claim', async () => {
    const { db, rows } = fakeInvokeDB();
    await store.addJob(db, { id: 'm1', app: 'poll' }, NOW);
    await store.addJob(db, { id: 'm1', app: 'poll' }, NOW);
    await store.addJob(db, { id: 'm2', app: 'game' }, NOW);
    assert.equal(rows('jobs').length, 2);

    const job = await store.claimJob(db, claim('a'), NOW);
    assert.deepEqual(
        [job.id, job.state, job.tries, job.claim, job.claimedUntil],
        ['m1', 'running', 1, 'a', '2030-01-01T00:05:00.000Z'],
    );
    assert.equal((await store.claimJob(db, claim('b'), NOW)).id, 'm2');
    assert.equal(await store.claimJob(db, claim('c'), NOW), null);
});

test('a claimed job takes progress until it is done', async () => {
    const { db } = fakeInvokeDB();
    await store.addJob(db, { id: 'm1', app: 'poll' }, NOW);
    await store.claimJob(db, claim('a'), NOW);
    const mine = { id: 'm1', claim: 'a' };
    assert.equal(await store.updateJob(db, mine, { progress: 'p'.repeat(3000), leaseMs: 9 * MINUTE }, NOW), true);
    const job = await store.getJob(db, 'm1');
    assert.deepEqual([job.progress.length, job.claimedUntil], [2000, '2030-01-01T00:09:00.000Z']);

    assert.equal(await store.updateJob(db, { id: 'm1', claim: 'b' }, { state: 'failed' }), false);
    assert.equal(await store.updateJob(db, mine, { state: 'done' }), true);
    assert.equal(await store.updateJob(db, mine, { progress: 'late' }), false);
    assert.equal((await store.getJob(db, 'm1')).state, 'done');
    assert.equal(await store.claimJob(db, claim('c'), NOW + 60 * MINUTE), null);
});

test('a job whose worker stopped is taken again, and fails after the last try', async () => {
    const { db } = fakeInvokeDB();
    await store.addJob(db, { id: 'm1', app: 'poll' }, NOW);
    await store.claimJob(db, claim('a'), NOW);
    assert.equal(await store.claimJob(db, claim('b'), NOW + 4 * MINUTE), null);
    assert.equal((await store.claimJob(db, claim('b'), NOW + 6 * MINUTE)).tries, 2);
    // The first worker, back again, can't write to it
    assert.equal(await store.updateJob(db, { id: 'm1', claim: 'a' }, { state: 'done' }), false);

    await store.addJob(db, { id: 'm2', app: 'poll' });
    assert.equal((await store.claimJob(db, claim('c'), NOW + 12 * MINUTE)).id, 'm2');
    assert.equal((await store.getJob(db, 'm1')).state, 'failed');
});

test('a job that another claim took in between is not ours', async () => {
    const { db, instead, rows } = fakeInvokeDB();
    await store.addJob(db, { id: 'm1', app: 'poll' });
    // The list, our claim, and then another one before it's read back
    instead.push(undefined, undefined, () => void (rows('jobs')[0].claim = 'b'));
    assert.equal(await store.claimJob(db, claim('a')), null);
});

test('the worker’s check-in is one row', async () => {
    const { db, rows } = fakeInvokeDB();
    assert.equal(await store.lastCheckIn(db), null);
    await store.checkIn(db, NOW);
    await store.checkIn(db, NOW + MINUTE);
    assert.equal(await store.lastCheckIn(db), '2030-01-01T00:01:00.000Z');
    assert.equal(rows('worker').length, 1);
});

test('every read and write fails with the same kind of error while InvokeDB is down', async () => {
    const { db, instead } = fakeInvokeDB();
    const blob = fakeBlob();
    const all = [
        () => store.createApp(db, { slug: 'poll', title: 'Poll' }),
        () => store.getApp(db, 'poll'),
        () => store.listApps(db),
        () => store.updateApp(db, 'poll', { status: 'off' }),
        () => store.saveVersion(db, blob, { id: 'v1', app: 'poll', html: HTML }),
        () => store.getVersion(db, 'v1'),
        () => store.latestVersion(db, 'poll'),
        () => store.listVersions(db, 'poll'),
        () => store.saveMessage(db, { id: 'm1', app: 'poll', author: 'owner', text: 'Hello' }),
        () => store.listMessages(db, 'poll'),
        () => store.addJob(db, { id: 'm1', app: 'poll' }),
        () => store.getJob(db, 'm1'),
        () => store.listJobs(db, 'poll'),
        () => store.countJobs(db, NOW),
        () => store.cancelJob(db, 'm1'),
        () => store.retryJob(db, 'm1'),
        () => store.putBackJob(db, { id: 'm1', claim: 'a' }),
        () => store.claimJob(db, claim('a')),
        () => store.updateJob(db, { id: 'm1', claim: 'a' }, { state: 'done' }),
        () => store.listKeys(db, 'poll'),
        () => store.checkIn(db),
        () => store.lastCheckIn(db),
    ];
    for (const run of all) {
        instead.push(...Array(3).fill(() => Promise.reject(new TypeError('fetch failed'))));
        await assert.rejects(run(), InvokeDBError, String(run));
        assert.equal(instead.length, 0);
    }
});
