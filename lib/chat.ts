// The owner's side of building an app: its routes, as functions that are told who is asking. Each refuses
// everyone but the owner before it reads anything else.
import { previewUrl } from './apps-site.ts';
import { MAX_PROMPT_CHARACTERS, MAX_TITLE_CHARACTERS } from './chat-state.ts';
import type { ChatMessage, ChatState } from './chat-state.ts';
import type { InvokeDB } from './invokedb.ts';
import * as store from './store.ts';
import type { App, Job, Message } from './store.ts';

type Env = Record<string, string | undefined>;

export interface Asker {
    // From getOwner()
    owner: { login: string } | null;
    db: InvokeDB | null;
    env: Env;
    now?: number;
}

// The worker checks in every minute
export const OFFLINE_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_MESSAGES_PER_DAY = 30;
const MAX_BODY_CHARACTERS = 100_000;
const MAX_SLUG_WORDS = 50;

const isOpen = (job: Job) => job.state === 'queued' || job.state === 'running';

export const json = (body: object, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
export const refuse = (status: number, error: string) => json({ error }, status);

// How many messages may be sent in 24 hours. A value that isn't a whole number counts as not set.
export function messagesPerDay(env: Env): number {
    const value = env.MESSAGES_PER_DAY?.trim() ?? '';
    return /^\d{1,4}$/.test(value) ? Number(value) : DEFAULT_MESSAGES_PER_DAY;
}

// Answers the owner, and nobody else
export async function forOwner(
    request: Request,
    { owner, db, now = Date.now() }: Asker,
    work: (db: InvokeDB, now: number) => Promise<Response>,
): Promise<Response> {
    if (!owner) return refuse(401, 'Only the owner can do this');
    // The cookie is SameSite=Lax, but the owner's other sites are the same site
    const from = request.headers.get('sec-fetch-site');
    if (request.method !== 'GET' && from && from !== 'same-origin') return refuse(403, 'Not from this site');
    if (!db) return refuse(503, 'InvokeDB isn’t set up');
    try {
        return await work(db, now);
    } catch (error) {
        console.error('The chat failed:', error instanceof Error ? error.message : error);
        return refuse(503, 'That didn’t work. Please try again.');
    }
}

// The fields of a JSON body. What isn't one, or is far too long, has none.
export async function fields(request: Request): Promise<Record<string, unknown>> {
    const text = await request.text();
    if (text.length > MAX_BODY_CHARACTERS) return {};
    try {
        const body = JSON.parse(text);
        return body && typeof body === 'object' ? body : {};
    } catch {
        return {};
    }
}

function slugOf(title: string, taken: Set<string>): string {
    const words = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const slug = words.slice(0, MAX_SLUG_WORDS).replace(/^-|-$/g, '') || 'app';
    if (!taken.has(slug)) return slug;
    let number = 2;
    while (taken.has(`${slug}-${number}`)) number++;
    return `${slug}-${number}`;
}

// POST /api/apps {title}: makes an empty app
export function startApp(request: Request, asker: Asker): Promise<Response> {
    return forOwner(request, asker, async (db, now) => {
        const { title } = await fields(request);
        const name = typeof title === 'string' ? title.trim() : '';
        if (!name || name.length > MAX_TITLE_CHARACTERS) {
            return refuse(400, `A name has 1 to ${MAX_TITLE_CHARACTERS} characters`);
        }
        const slug = slugOf(name, new Set((await store.listApps(db)).map((app) => app.slug)));
        await store.createApp(db, { slug, title: name }, now);
        return json({ slug }, 201);
    });
}

function toChatMessage(message: Message, job: Job | undefined, now: number): ChatMessage {
    const { id, author, text, version, turns, seconds } = message;
    const shown: ChatMessage = { id, author, text, version, turns, seconds, state: null, note: null, waitsUntil: null };
    if (author !== 'owner' || job?.state === 'done') return shown;
    if (!job) return { ...shown, state: 'unsent' };
    const state = job.state === 'queued' ? 'waiting' : job.state;
    const later = job.state === 'queued' && job.claimedUntil !== null && Date.parse(job.claimedUntil) > now;
    return { ...shown, state, note: job.progress, waitsUntil: later ? job.claimedUntil : null };
}

// What the chat page shows of an app, or null if there is no such app
export async function readChat(db: InvokeDB, slug: string, env: Env, now = Date.now()): Promise<ChatState | null> {
    // The jobs first: a job that ends in between then shows as running until the next look, not as done
    // without its answer
    const [app, jobs]: [App | null, Job[]] = await Promise.all([store.getApp(db, slug), store.listJobs(db, slug)]);
    if (!app) return null;
    const [messages, versions, seen] = await Promise.all([
        store.listMessages(db, slug),
        store.listVersions(db, slug),
        store.lastCheckIn(db),
    ]);
    return {
        slug,
        title: app.title,
        messages: messages.map((message) => toChatMessage(message, jobs.find((job) => job.id === message.id), now)),
        versions: versions.map(({ number, id }) => ({ number, url: previewUrl(env, id) })),
        status: app.status,
        publishedVersion: app.publishedVersion,
        line: app.line,
        busy: jobs.some(isOpen),
        online: seen !== null && now - Date.parse(seen) < OFFLINE_MS,
    };
}

// The chat as it is now, as an answer
export async function chat(db: InvokeDB, slug: string, env: Env, now: number): Promise<Response> {
    const state = await readChat(db, slug, env, now);
    return state ? json(state) : refuse(404, 'There is no such app');
}

// GET /api/apps/<slug>: the chat as it is now
export function getChat(request: Request, slug: string, asker: Asker): Promise<Response> {
    return forOwner(request, asker, (db, now) => chat(db, slug, asker.env, now));
}

// Why no more messages can be sent now, or null if they can
async function usedUp(db: InvokeDB, env: Env, now: number): Promise<Response | null> {
    const most = messagesPerDay(env);
    if ((await store.countJobs(db, now - DAY_MS)) < most) return null;
    return refuse(429, `That’s the limit of ${most} messages in 24 hours`);
}

// POST /api/apps/<slug>/messages {id, text}: saves a message and queues it for the worker. The browser picks
// the id, a random UUID, and sends the same one when it tries again. It's also the id of the version that the
// message makes, so that is never saved twice.
export function sendMessage(request: Request, slug: string, asker: Asker): Promise<Response> {
    return forOwner(request, asker, async (db, now) => {
        const { id, text } = await fields(request);
        if (typeof id !== 'string' || !store.RANDOM_ID.test(id)) return refuse(400, 'The message has no valid id');
        if (typeof text !== 'string' || !text.trim()) return refuse(400, 'The message is empty');
        if (text.length > MAX_PROMPT_CHARACTERS) {
            return refuse(400, `A message has at most ${MAX_PROMPT_CHARACTERS} characters`);
        }
        if (!(await store.getApp(db, slug))) return refuse(404, 'There is no such app');
        const jobs = await store.listJobs(db, slug);
        if (!jobs.some((job) => job.id === id)) {
            if (jobs.some(isOpen)) return refuse(409, 'Claude is still on your last message');
            const refused = await usedUp(db, asker.env, now);
            if (refused) return refused;
            await store.saveMessage(db, { id, app: slug, author: 'owner', text: text.trim() }, now);
            await store.addJob(db, { id, app: slug }, now);
        }
        return chat(db, slug, asker.env, now);
    });
}

// POST /api/apps/<slug>/job {id, action}: `cancel` takes back a message that waits, and `retry` sends the
// last one again if it has no answer
export function changeJob(request: Request, slug: string, asker: Asker): Promise<Response> {
    return forOwner(request, asker, async (db, now) => {
        const { id, action } = await fields(request);
        if (action !== 'cancel' && action !== 'retry') return refuse(400, 'There is no such action');
        const message = (await store.listMessages(db, slug)).at(-1);
        if (!message || message.id !== id || message.author !== 'owner') {
            return refuse(409, 'That isn’t the last message any more');
        }
        const job = await store.getJob(db, message.id);
        if (action === 'cancel') {
            if (!(await store.cancelJob(db, message.id, now))) return refuse(409, 'It can’t be cancelled any more');
        } else if (!job || !isOpen(job)) {
            // A failed one is counted already
            const refused = job?.state === 'failed' ? null : await usedUp(db, asker.env, now);
            if (refused) return refused;
            if (job) await store.retryJob(db, message.id, now);
            else await store.addJob(db, { id: message.id, app: slug }, now);
        }
        return chat(db, slug, asker.env, now);
    });
}
