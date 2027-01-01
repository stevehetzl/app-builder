import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InvokeDBError, readInvokeDB } from '../lib/invokedb.ts';
import { FOLDER, setupTables, TABLES } from '../lib/tables.ts';
import { fakeInvokeDB, KEY } from './fake-invokedb.mjs';

const down = () => {
    throw new TypeError(`fetch failed with ${KEY}`);
};
const status = (code, headers) => () => new Response(`made-up body with ${KEY}`, { status: code, headers });

test('there is no client without a key', () => {
    for (const key of [undefined, '', ' ']) assert.equal(readInvokeDB({ INVOKEDB_API_KEY: key }), null);
    assert.ok(readInvokeDB({ INVOKEDB_API_KEY: KEY }));
});

test('a query reads every page, or stops at its limit', async () => {
    const { db, calls } = fakeInvokeDB({ pageSize: 2 });
    await db.insert('worker', ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name })));
    const names = async (query) => (await db.query('worker', query)).map((row) => row.name).join('');
    assert.equal(await names(), 'abcde');
    assert.equal(await names({ sort: ['-name'], limit: 3 }), 'edc');
    assert.equal(calls[0].url, 'https://invokedb.example/api/v1/create?table=worker');
    assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`);
});

test('a read or an update is tried three times when InvokeDB is down', async () => {
    const { db, calls, instead, waits } = fakeInvokeDB();
    instead.push(down, status(503));
    assert.deepEqual(await db.query('apps'), []);
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [1000, 2000]);

    instead.push(down, down, down);
    await assert.rejects(db.update('apps', { _id: '1' }), InvokeDBError);
    assert.equal(calls.length, 6);
});

test('adding rows is not tried again, as the first time may have worked', async () => {
    for (const answer of [down, status(502)]) {
        const { db, calls, instead } = fakeInvokeDB();
        instead.push(answer);
        await assert.rejects(db.insert('apps', [{ slug: 'poll' }]), InvokeDBError);
        assert.equal(calls.length, 1);
    }
});

test('too many requests is waited out, as long as InvokeDB asks up to five seconds', async () => {
    const { db, instead, waits, rows } = fakeInvokeDB();
    instead.push(status(429, { 'retry-after': '2' }), status(429, { 'retry-after': '600' }));
    await db.insert('apps', [{ slug: 'poll' }]);
    assert.deepEqual(waits, [2000, 5000]);
    assert.equal(rows('apps').length, 1);
});

test('no error holds the key or what InvokeDB answered', async () => {
    const answers = [[down, down, down], [status(401)], [status(200)], [status(500), status(500), status(500)]];
    for (const answer of answers) {
        const { db, instead } = fakeInvokeDB();
        instead.push(...answer);
        await assert.rejects(db.query('apps'), (error) => {
            assert.ok(error instanceof InvokeDBError);
            assert.ok(!`${error.stack}${error.cause}`.includes(KEY));
            assert.doesNotMatch(error.message, /made-up/);
            return true;
        });
    }
});

test('setup makes the folder and the tables, and a second run changes nothing', async () => {
    const fake = fakeInvokeDB({ tables: [], folders: [] });
    await setupTables(fake.db, () => {});
    assert.deepEqual(fake.folders, [FOLDER]);
    assert.deepEqual(fake.tables.map((table) => table.name), Object.keys(TABLES));
    assert.ok(fake.tables.every((table) => table.folder === FOLDER));

    fake.calls.length = 0;
    await setupTables(fake.db, () => {});
    assert.deepEqual(fake.calls.map((call) => call.what), ['list_tables']);
});

test('setup finishes a run that stopped, and adds a missing column', async () => {
    const empty = fakeInvokeDB({ tables: [], folders: [FOLDER] });
    await setupTables(empty.db, () => {});
    assert.equal(empty.tables.length, Object.keys(TABLES).length);

    const fake = fakeInvokeDB();
    fake.tables.pop();
    fake.tables[0].columns.pop();
    await setupTables(fake.db, () => {});
    assert.deepEqual(
        fake.calls.map((call) => call.what),
        ['list_tables', 'add_columns', 'create_table'],
    );
});

test('setup stops before it makes anything if a table isn’t as expected', async () => {
    const elsewhere = fakeInvokeDB();
    elsewhere.tables.at(-1).folder = null;
    const otherType = fakeInvokeDB();
    otherType.tables.at(-1).columns[0].type = 'number';
    for (const fake of [elsewhere, otherType]) {
        fake.tables.shift();
        await assert.rejects(setupTables(fake.db, () => {}), /worker/);
        assert.deepEqual(fake.calls.map((call) => call.what), ['list_tables']);
    }
});
