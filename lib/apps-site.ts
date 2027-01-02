// The apps' address, `APPS_ORIGIN`: another site, where the built pages run. A model wrote them, so they
// must never run on the builder's address, where the owner's session is. Nothing here reads or sets a cookie.
import site from '../site.json' with { type: 'json' };
import { DEFAULT_BASE } from './invokedb.ts';
import type { InvokeDB } from './invokedb.ts';
import { LIBRARY_FILES } from './libraries.ts';
import { readPage } from './pages.ts';
import type { BlobClient } from './pages.ts';
import { getApp, getVersion, getVersionByNumber, RANDOM_ID } from './store.ts';

type Env = Record<string, string | undefined>;

// The one host for map images. Its rules: https://operations.osmfoundation.org/policies/tiles/
const MAP_IMAGES = 'https://tile.openstreetmap.org';

// How long Vercel may answer with a published page again, so also how long an app that was switched off
// can still be seen. Vercel keeps an address with another query apart, also if the proxy takes the query off.
const CACHE_SECONDS = 60;

const APP_PAGE = /^\/(a|v)\/[^/]+$/;

export function appsOrigin(env: Env): URL | null {
    const origin = env.APPS_ORIGIN?.trim();
    return origin && URL.canParse(origin) ? new URL(origin) : null;
}

// The address of InvokeDB, as a page calls it
export const apiOrigin = (env: Env) => new URL(env.INVOKEDB_BASE?.trim() || DEFAULT_BASE).origin;

// Where the owner previews a version, or null while there is no apps' address
export function previewUrl(env: Env, id: string): string | null {
    const apps = appsOrigin(env);
    return apps && `${apps.origin}/v/${id}`;
}

// Where visitors open a published app. Vercel keeps each address for a minute, so the version in it shows a newly
// published one at once.
export function publicUrl(env: Env, slug: string, version: number): string | null {
    const apps = appsOrigin(env);
    return apps && `${apps.origin}/a/${slug}?v=${version}`;
}

const isAppsHost = (request: Request, env: Env) => {
    const apps = appsOrigin(env);
    return apps !== null && request.headers.get('host')?.toLowerCase() === apps.host;
};

// What a page may do. Nothing, but for what is listed.
function contentSecurityPolicy(env: Env): string {
    const libraries = `${appsOrigin(env)?.origin}/lib/`;
    const builder = [site.url, ...(env.NODE_ENV === 'production' ? [] : ['http://localhost:*'])];
    return [
        "default-src 'none'",
        `script-src 'unsafe-inline' ${libraries}`,
        `style-src 'unsafe-inline' ${libraries}`,
        `connect-src ${apiOrigin(env)}`,
        `img-src 'self' data: ${MAP_IMAGES}`,
        "form-action 'none'",
        "base-uri 'none'",
        `frame-ancestors ${builder.join(' ')}`,
    ].join('; ');
}

function answer(env: Env, html: string, status = 200, cache = 'no-store'): Response {
    return new Response(html, {
        status,
        headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': contentSecurityPolicy(env),
            'cache-control': cache,
            'x-content-type-options': 'nosniff',
            // The map images' host wants to know the site, but a version's address is a secret
            'referrer-policy': 'strict-origin',
            'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
            'x-robots-tag': 'noindex',
        },
    });
}

// A short message instead of a page. `text` is always ours.
const message = (env: Env, text: string, status: number, cache?: string) =>
    answer(
        env,
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
            `<title>${text}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;` +
            `background:#111;color:#bbb;font:15px system-ui,sans-serif}</style><p>${text}</p></html>`,
        status,
        cache,
    );

const notFound = (env: Env) => message(env, 'There is nothing here', 404);

// What the proxy does with a request, before any route: on the apps' host everything is a 404 but an
// app's page and the libraries. Null lets the request through.
export function guardAppsHost(request: Request, env: Env): Response | null {
    if (!isAppsHost(request, env)) return null;
    const { pathname } = new URL(request.url);
    return APP_PAGE.test(pathname) || LIBRARY_FILES.includes(pathname) ? null : notFound(env);
}

export interface Clients {
    db: InvokeDB | null;
    blob: BlobClient;
    env: Env;
}

// GET /a/<slug>: an app's published version
export function serveApp(request: Request, slug: string, { db, blob, env }: Clients): Promise<Response> {
    return serve(request, env, async () => {
        const app = db && (await getApp(db, slug));
        const cache = `public, max-age=0, s-maxage=${CACHE_SECONDS}, must-revalidate`;
        if (app?.status === 'off') return message(env, 'This app is switched off', 410, cache);
        if (!app || app.status !== 'published' || app.publishedVersion === null) return notFound(env);
        const version = await getVersionByNumber(db, slug, app.publishedVersion);
        const html = version && (await readPage(blob, version.page));
        if (!html) throw new Error(`The published page of ${slug} is missing`);
        return answer(env, html, 200, cache);
    });
}

// GET /v/<id>: one saved version, for the owner's preview
export function serveVersion(request: Request, id: string, { db, blob, env }: Clients): Promise<Response> {
    return serve(request, env, async () => {
        const version = db && RANDOM_ID.test(id) ? await getVersion(db, id) : null;
        if (!version) return notFound(env);
        const html = await readPage(blob, version.page);
        if (!html) throw new Error(`The page of version ${version.number} of ${version.app} is missing`);
        return answer(env, html);
    });
}

// Answers on the apps' host only, whatever the proxy did
async function serve(request: Request, env: Env, find: () => Promise<Response>): Promise<Response> {
    if (!isAppsHost(request, env)) return new Response('Not found', { status: 404 });
    try {
        return await find();
    } catch (error) {
        console.error('An app’s page failed:', error instanceof Error ? error.message : error);
        return message(env, 'This app can’t be loaded right now', 503);
    }
}
