import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { guardAppsHost, serveApp, serveVersion } from '../lib/apps-site.ts';
import { LIBRARY_FILES } from '../lib/libraries.ts';
import * as store from '../lib/store.ts';
import site from '../site.json' with { type: 'json' };
import { fakeBlob, fakeInvokeDB, KEY } from './fake-invokedb.mjs';

const APPS = 'https://apps.example';
const ENV = { APPS_ORIGIN: APPS, NODE_ENV: 'production' };
const HTML = readFileSync(new URL('fixtures/sample-app.html', import.meta.url), 'utf8');
const ID = '3f0c8a52-6c1e-4b7a-9d55-0a1b2c3d4e5f';

// A request whose cookies can't be read without the test failing
function ask(address) {
    const request = new Request(address, { headers: { host: new URL(address).host } });
    const { headers } = request;
    const get = headers.get.bind(headers);
    headers.get = (name) => {
        assert.notEqual(name.toLowerCase(), 'cookie');
        return get(name);
    };
    return request;
}

async function setup() {
    const invokedb = fakeInvokeDB();
    const clients = { db: invokedb.db, blob: fakeBlob(), env: ENV };
    await store.createApp(clients.db, { slug: 'poll', title: 'Poll' });
    await store.saveVersion(clients.db, clients.blob, { id: ID, app: 'poll', html: HTML });
    await store.updateApp(clients.db, 'poll', { status: 'published', publishedVersion: 1 });
    return {
        ...invokedb,
        clients,
        app: (slug = 'poll', origin = APPS) => serveApp(ask(`${origin}/a/${slug}`), slug, clients),
        version: (id = ID, origin = APPS) => serveVersion(ask(`${origin}/v/${id}`), id, clients),
    };
}

const directives = (response) =>
    Object.fromEntries(
        response.headers
            .get('content-security-policy')
            .split('; ')
            .map((line) => [line.split(' ')[0], line.split(' ').slice(1).join(' ')]),
    );

test('the apps’ host has only app pages and the libraries', async () => {
    const guard = (path, env = ENV) => guardAppsHost(ask(APPS + path), env);
    for (const path of ['/a/poll', `/v/${ID}`, ...LIBRARY_FILES]) assert.equal(guard(path), null, path);
    const missing = ['/', '/auth/github', '/auth/callback?code=1', '/a', '/a/', '/a/poll/x', '/A/poll', '/lib/', '/lib/x.js',
        '/lib/../auth/github', '/_next/static/x.js', '/favicon.ico', '/apps/poll', '//a/poll'];
    for (const path of missing) {
        const response = guard(path);
        assert.equal(response?.status, 404, path);
        assert.equal(response.headers.get('set-cookie'), null);
        assert.equal(directives(response)['default-src'], "'none'");
    }
    assert.equal(guard('/a/poll?x=1').href, `${APPS}/a/poll`);
});

test('other hosts keep their routes, and never serve an app', async () => {
    const { app, version } = await setup();
    for (const origin of [site.url, 'http://localhost:3000', 'https://x.apps.example']) {
        assert.equal(guardAppsHost(ask(`${origin}/auth/github`), ENV), null);
        for (const response of [await app('poll', origin), await version(ID, origin)]) {
            assert.equal(response.status, 404);
            assert.equal(await response.text(), 'Not found');
        }
    }
});

test('without the apps’ address no host serves an app, and the site works', async () => {
    const { clients } = await setup();
    for (const APPS_ORIGIN of [undefined, '', 'nonsense']) {
        const env = { APPS_ORIGIN };
        assert.equal(guardAppsHost(ask(`${APPS}/`), env), null);
        assert.equal((await serveApp(ask(`${APPS}/a/poll`), 'poll', { ...clients, env })).status, 404);
    }
});

test('a published app and a version come back unchanged, with the security policy', async () => {
    const { app, version } = await setup();
    for (const response of [await app(), await version()]) {
        assert.equal(response.status, 200);
        assert.equal(await response.text(), HTML);
        assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
        assert.equal(response.headers.get('set-cookie'), null);
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(response.headers.get('referrer-policy'), 'strict-origin');
        assert.deepEqual(directives(response), {
            'default-src': "'none'",
            'script-src': `'unsafe-inline' ${APPS}/lib/`,
            'style-src': `'unsafe-inline' ${APPS}/lib/`,
            'connect-src': 'https://api.invokedb.com',
            'img-src': "'self' data: https://tile.openstreetmap.org",
            'form-action': "'none'",
            'base-uri': "'none'",
            'frame-ancestors': site.url,
        });
    }
    // Vercel may keep the published page for a minute, and never a preview
    assert.equal((await app()).headers.get('cache-control'), 'public, max-age=0, s-maxage=60, must-revalidate');
    assert.equal((await version()).headers.get('cache-control'), 'no-store');
});

test('the published version is the one shown, until another is', async () => {
    const { clients, app } = await setup();
    await store.saveVersion(clients.db, clients.blob, { id: 'v2', app: 'poll', html: 'second' });
    assert.equal(await (await app()).text(), HTML);
    await store.updateApp(clients.db, 'poll', { publishedVersion: 2 });
    assert.equal(await (await app()).text(), 'second');
});

test('an app that is off shows a short message, and its versions can still be previewed', async () => {
    const { clients, app, version } = await setup();
    await store.updateApp(clients.db, 'poll', { status: 'off' });
    const response = await app();
    assert.equal(response.status, 410);
    assert.match(await response.text(), /This app is switched off/);
    assert.match(response.headers.get('cache-control'), /s-maxage=60,/);
    assert.equal((await version()).status, 200);
});

test('a draft, an unknown app and an unknown or guessable version are a 404', async () => {
    const { clients, app, version } = await setup();
    await store.createApp(clients.db, { slug: 'draft', title: 'Draft' });
    await store.saveVersion(clients.db, clients.blob, { id: 'v1', app: 'draft', html: HTML });
    const responses = [app('draft'), app('other'), version('v1'), version(ID.replace('3f', '4f'))];
    for (const response of await Promise.all(responses)) {
        assert.equal(response.status, 404);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.doesNotMatch(await response.text(), /Lunch/);
    }
    const unset = { ...clients, db: null };
    assert.equal((await serveApp(ask(`${APPS}/a/poll`), 'poll', unset)).status, 404);
});

test('a failure is a short message that isn’t kept, and its log holds no key', async (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const { clients, app, version, instead } = await setup();
    clients.blob.files.clear();
    instead.push(() => new Response(null, { status: 401 }));
    for (const response of [await app(), await app(), await version()]) {
        assert.equal(response.status, 503);
        assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal(log.mock.callCount(), 3);
    assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes(KEY));
});

test('the listed libraries are the files there are, and the sample page uses only those', () => {
    const folder = new URL('../public/', import.meta.url);
    const files = readdirSync(new URL('lib/', folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => `${entry.parentPath}/${entry.name}`.split('/public').pop());
    assert.deepEqual(files.map((file) => file.replace(/\/+/g, '/')).sort(), [...LIBRARY_FILES].sort());
    for (const [, path] of HTML.matchAll(/(?:src|href)="(\/[^"]*)"/g)) assert.ok(LIBRARY_FILES.includes(path), path);
});
