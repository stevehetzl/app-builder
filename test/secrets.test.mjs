import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findSecret, ownSecrets } from '../lib/secrets.ts';

// Made up here, so that no file in the repo holds something shaped like a key
const KEY = 'aB3'.repeat(11).slice(0, 32);
const OTHER = 'Zy9'.repeat(11).slice(0, 32);

test('anything shaped like a key is found, and shown only in part', () => {
    const keys = [
        KEY,
        'f0'.repeat(32),
        `${'aB3+/'.repeat(8)}aB3=`,
        ['sk', 'ant', 'api03', 'abcdefghijklmnop'].join('-'),
        ['ghp', 'a'.repeat(36)].join('_'),
        ['github', 'pat', 'a'.repeat(30)].join('_'),
        `AKIA${'A'.repeat(16)}`,
        ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0In0', 'x'].join('.'),
        ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
    ];
    for (const key of keys) {
        for (const text of [key, `<script>const KEY = '${key}';</script>`, `use ${key}, please`]) {
            const found = findSecret(text);
            assert.ok(found, key);
            assert.ok(found.length <= 7);
        }
    }
});

test('the app’s own keys are fine, and a key that only starts with one isn’t', () => {
    assert.equal(findSecret(`const KEY = "${KEY}"`, [KEY]), null);
    assert.equal(findSecret(`"${KEY}" "${OTHER}"`, [KEY]), 'Zy9Zy9…');
    assert.ok(findSecret(`${KEY}x`, [KEY]));
    assert.ok(findSecret(KEY, [KEY], [KEY]));
});

test('the server’s own secrets are found whatever they look like', () => {
    const ours = ownSecrets({ SESSION_SECRET: ' only-lower-case-words ', WORKER_SECRET: '', BUILDER_URL: 'https://builder.example' });
    assert.deepEqual(ours, ['only-lower-case-words']);
    assert.equal(findSecret('it is only-lower-case-words!', [], ours), 'only-l…');
});

test('what pages have anyway isn’t taken for a key', () => {
    const fine = [
        readFileSync(new URL('fixtures/sample-app.html', import.meta.url), 'utf8'),
        `<img src="data:image/png;base64,${'aB3+/'.repeat(50)}==">`,
        'const all = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"',
        '3f0c8a52-6c1e-4b7a-9d55-0a1b2c3d4e5f',
        'https://tile.openstreetmap.org/12/2048/1361.png',
        'a-long-class-name-of-many-small-words-2',
        'https://github.com/SomeOwner/my-app/blob/main/README2',
        'Like https://en.wikipedia.org/wiki/2024_Summer_Olympics_medal_table, please',
        'https://example.com/Docs/internationalization/Version2/index',
        'getElementsByClassNameOrSomethingLongWithoutDigits',
        '================================================',
    ];
    for (const text of fine) assert.equal(findSecret(text), null, text.slice(0, 60));
});
