// The public gallery: what visitors see of an app, and what the owner does with it. Visitors only ever get what
// `listGallery` and `readPublished` give: nothing of a draft or a switched-off app, no message after the published
// version, and no id, as a message's id is the address of its version.
import { clearRows } from './app-tables.ts';
import { publicUrl } from './apps-site.ts';
import { chat, fields, forOwner, json, readChat, refuse } from './chat.ts';
import type { Asker } from './chat.ts';
import { MAX_LINE_CHARACTERS, publishedPart } from './chat-state.ts';
import type { ChatMessage } from './chat-state.ts';
import type { InvokeDB } from './invokedb.ts';
import { readPage } from './pages.ts';
import type { BlobClient } from './pages.ts';
import { findSecret, ownSecrets } from './secrets.ts';
import * as store from './store.ts';
import type { App } from './store.ts';

type Env = Record<string, string | undefined>;

export interface GalleryApp {
    slug: string;
    title: string;
    line: string;
    // When its version was published
    date: string;
}

export interface PublishedApp extends GalleryApp {
    version: number;
    // Where the app runs, or null while there is no apps' address
    url: string | null;
    messages: Pick<ChatMessage, 'author' | 'text' | 'version' | 'turns' | 'seconds'>[];
}

const toGalleryApp = ({ slug, title, line, publishedAt, updatedAt }: App): GalleryApp => ({
    slug,
    title,
    line: line ?? '',
    date: publishedAt ?? updatedAt,
});

// The published apps, the last one published first
export async function listGallery(db: InvokeDB): Promise<GalleryApp[]> {
    const apps = (await store.listApps(db, 'published')).filter((app) => app.publishedVersion !== null);
    return apps.map(toGalleryApp).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}

// A published app with its chat up to the published version, or null for any other app
export async function readPublished(db: InvokeDB, slug: string, env: Env): Promise<PublishedApp | null> {
    const app = await store.getApp(db, slug);
    if (app?.status !== 'published' || app.publishedVersion === null) return null;
    const part = publishedPart(await store.listMessages(db, slug), app.publishedVersion) ?? [];
    return {
        ...toGalleryApp(app),
        version: app.publishedVersion,
        url: publicUrl(env, slug, app.publishedVersion),
        messages: part.map(({ author, text, version, turns, seconds }) => ({ author, text, version, turns, seconds })),
    };
}

// POST /api/apps/<slug>/gallery {action}: `publish` {version, line} makes a version public with the chat up to it,
// `off` and `on` switch a published app, and `clear` deletes the rows in the app's tables
export function changeGallery(request: Request, slug: string, asker: Asker & { blob: BlobClient }): Promise<Response> {
    const { blob, env } = asker;
    return forOwner(request, asker, async (db, now) => {
        const { action, version, line } = await fields(request);
        if (action !== 'publish' && action !== 'off' && action !== 'on' && action !== 'clear') {
            return refuse(400, 'There is no such action');
        }
        const app = await store.getApp(db, slug);
        if (!app) return refuse(404, 'There is no such app');

        if (action === 'publish') {
            const refused = await publish(db, blob, env, app, version, line, now);
            if (refused) return refused;
        } else if (action === 'clear') {
            const cleared = await clearRows(db, slug);
            return json({ ...(await readChat(db, slug, env, now)), cleared });
        } else {
            if (app.publishedVersion === null) return refuse(409, 'The app isn’t published');
            await store.updateApp(db, slug, { status: action === 'off' ? 'off' : 'published' }, now);
        }
        return chat(db, slug, env, now);
    });
}

// Publishes, or says why not
async function publish(
    db: InvokeDB,
    blob: BlobClient,
    env: Env,
    app: App,
    number: unknown,
    asked: unknown,
    now: number,
): Promise<Response | null> {
    const line = typeof asked === 'string' ? asked.trim().replace(/\s+/g, ' ') : '';
    if (!line || line.length > MAX_LINE_CHARACTERS) {
        return refuse(400, `The line about the app has 1 to ${MAX_LINE_CHARACTERS} characters`);
    }
    if (typeof number !== 'number' || !Number.isInteger(number)) return refuse(400, 'Say which version');
    const version = await store.getVersionByNumber(db, app.slug, number);
    if (!version) return refuse(404, 'There is no such version');
    const messages = publishedPart(await store.listMessages(db, app.slug), number);
    if (!messages) return refuse(409, 'Claude hasn’t answered with that version yet');
    const html = await readPage(blob, version.page);
    if (html === null) return refuse(409, `The page of version ${number} is missing`);

    // Neither a version's page nor a saved message ever changes, so what is checked here is what visitors get
    const allowed = await store.listKeys(db, app.slug);
    const places = [
        { where: 'The page', text: html },
        { where: 'The name', text: app.title },
        { where: 'The line', text: line },
        ...messages.map(({ author, text }) => ({
            where: author === 'owner' ? 'A message of yours' : 'An answer of Claude’s',
            text,
        })),
    ];
    for (const { where, text } of places) {
        const found = findSecret(text, allowed, ownSecrets(env));
        if (found) return refuse(422, `Not published. ${where} has something that looks like a key: ${found}`);
    }
    const change = { status: 'published', publishedVersion: number, line, publishedAt: new Date(now).toISOString() } as const;
    await store.updateApp(db, app.slug, change, now);
    return null;
}
