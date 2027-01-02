// Reads and writes the builder's lists: apps, versions, messages, jobs, the worker's last check-in and the
// apps' keys. Every function is given its clients. The server and the worker on the mini both use it, each with a
// key of its own.
//
// InvokeDB has no unique columns and no conditional update. So whoever makes a version, message or job
// picks its id, and sends the same id when trying again: a saved id isn't saved twice, and if two calls
// at the same moment did save it twice, reading gives the first.
import { MAX_CELL_CHARACTERS, MAX_ROWS_PER_WRITE } from './invokedb.ts';
import type { Filter, InvokeDB, Row, SavedRow } from './invokedb.ts';
import { savePage } from './pages.ts';
import type { BlobClient, SavedPage } from './pages.ts';

export type AppStatus = 'draft' | 'published' | 'off';

export interface App {
    slug: string;
    title: string;
    status: AppStatus;
    publishedVersion: number | null;
    // What the gallery says about it, and when that version was published
    line: string | null;
    publishedAt: string | null;
    sessionId: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface Version extends SavedPage {
    id: string;
    app: string;
    number: number;
    createdAt: string;
}

export interface Message {
    id: string;
    app: string;
    order: number;
    author: 'owner' | 'claude';
    text: string;
    // The version it made, and what that took
    version: number | null;
    turns: number | null;
    seconds: number | null;
    createdAt: string;
}

export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export interface Job {
    id: string;
    app: string;
    state: JobState;
    claim: string | null;
    // While it's queued: when it may be taken, or null for at once
    claimedUntil: string | null;
    tries: number;
    // What Claude is doing, or why it failed
    progress: string | null;
    createdAt: string;
    updatedAt: string;
}

const MAX_MESSAGE_CHARACTERS = MAX_CELL_CHARACTERS * MAX_ROWS_PER_WRITE;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SLUG_CHARACTERS = 60;
const MAX_TITLE_CHARACTERS = 100;
const WORKER = 'mini';

const is = (column: string, value: string | number): Filter => ({ column, op: 'eq', value });
const iso = (ms: number) => new Date(ms).toISOString();
const text = (row: Row, column: string) => String(row[column] ?? '');
const textOrNull = (row: Row, column: string) => (row[column] == null ? null : String(row[column]));
const numberOrNull = (row: Row, column: string) => (row[column] == null ? null : Number(row[column]));

// The oldest row with this value. `_id` grows with time, so it is the first one saved.
async function first(db: InvokeDB, table: string, column: string, value: string): Promise<SavedRow | undefined> {
    const [row] = await db.query(table, { filters: [is(column, value)], sort: ['_id'], limit: 1 });
    return row;
}

async function nextNumber(db: InvokeDB, table: string, column: string, app: string): Promise<number> {
    const [last] = await db.query(table, { filters: [is('app', app)], sort: [`-${column}`], limit: 1 });
    return (last ? Number(last[column]) : 0) + 1;
}

function firstOfEach(rows: SavedRow[], column: string): SavedRow[] {
    const seen = new Map<string, SavedRow>();
    for (const row of rows) if (!seen.has(text(row, column))) seen.set(text(row, column), row);
    return [...seen.values()];
}

// Apps

const toApp = (row: SavedRow): App => ({
    slug: text(row, 'slug'),
    title: text(row, 'title'),
    status: text(row, 'status') as AppStatus,
    publishedVersion: numberOrNull(row, 'published_version'),
    line: textOrNull(row, 'line'),
    publishedAt: textOrNull(row, 'published_at'),
    sessionId: textOrNull(row, 'session_id'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
});

function checkTitle(title: string) {
    if (!title.trim() || title.length > MAX_TITLE_CHARACTERS) {
        throw new Error(`A title has 1 to ${MAX_TITLE_CHARACTERS} characters`);
    }
}

// Makes a draft. The slug is the app's id everywhere and never changes.
export async function createApp(db: InvokeDB, { slug, title }: { slug: string; title: string }, now = Date.now()) {
    if (!SLUG.test(slug) || slug.length > MAX_SLUG_CHARACTERS) throw new Error('The slug isn’t valid');
    checkTitle(title);
    if (await getApp(db, slug)) throw new Error('An app with this slug exists');
    await db.insert('apps', [{ slug, title, status: 'draft', created_at: iso(now), updated_at: iso(now) }]);
}

export async function getApp(db: InvokeDB, slug: string): Promise<App | null> {
    const row = await first(db, 'apps', 'slug', slug);
    return row ? toApp(row) : null;
}

// The apps, newest first
export async function listApps(db: InvokeDB, status?: AppStatus): Promise<App[]> {
    const rows = await db.query('apps', { sort: ['_id'] });
    const apps = firstOfEach(rows, 'slug').map(toApp).reverse();
    return status ? apps.filter((app) => app.status === status) : apps;
}

export async function updateApp(
    db: InvokeDB,
    slug: string,
    change: Partial<Pick<App, 'title' | 'status' | 'publishedVersion' | 'line' | 'publishedAt' | 'sessionId'>>,
    now = Date.now(),
) {
    if (change.title !== undefined) checkTitle(change.title);
    const row = await first(db, 'apps', 'slug', slug);
    if (!row) throw new Error('There is no such app');
    const cells: Row = { updated_at: iso(now) };
    if (change.title !== undefined) cells.title = change.title;
    if (change.status !== undefined) cells.status = change.status;
    if (change.publishedVersion !== undefined) cells.published_version = change.publishedVersion;
    if (change.line !== undefined) cells.line = change.line;
    if (change.publishedAt !== undefined) cells.published_at = change.publishedAt;
    if (change.sessionId !== undefined) cells.session_id = change.sessionId;
    await db.update('apps', { _id: row._id, ...cells });
}

// Versions

// A random UUID, as an id has to be to serve its version: the address is all that protects it
export const RANDOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const toVersion = (row: SavedRow): Version => ({
    id: text(row, 'id'),
    app: text(row, 'app'),
    number: Number(row.number),
    page: text(row, 'page'),
    bytes: Number(row.bytes),
    sha256: text(row, 'sha256'),
    createdAt: text(row, 'created_at'),
});

// Saves a page as the app's next version: first the page, then its row, so a version always has a page
export async function saveVersion(
    db: InvokeDB,
    blob: BlobClient,
    { id, app, html }: { id: string; app: string; html: string },
    now = Date.now(),
): Promise<Version> {
    const saved = await getVersion(db, id);
    if (saved) return saved;
    const page = await savePage(blob, app, html);
    const number = await nextNumber(db, 'versions', 'number', app);
    await db.insert('versions', [{ id, app, number, ...page, created_at: iso(now) }]);
    return { id, app, number, ...page, createdAt: iso(now) };
}

export async function getVersion(db: InvokeDB, id: string): Promise<Version | null> {
    const row = await first(db, 'versions', 'id', id);
    return row ? toVersion(row) : null;
}

// An app's version by its number. If two were saved with it at the same moment, the first.
export async function getVersionByNumber(db: InvokeDB, app: string, number: number): Promise<Version | null> {
    const filters = [is('app', app), is('number', number)];
    const [row] = await db.query('versions', { filters, sort: ['_id'], limit: 1 });
    return row ? toVersion(row) : null;
}

// The app's newest version, or null before its first
export async function latestVersion(db: InvokeDB, app: string): Promise<Version | null> {
    const [row] = await db.query('versions', { filters: [is('app', app)], sort: ['-number', '_id'], limit: 1 });
    return row ? toVersion(row) : null;
}

// An app's versions, newest first
export async function listVersions(db: InvokeDB, app: string): Promise<Version[]> {
    const rows = await db.query('versions', { filters: [is('app', app)], sort: ['number', '_id'] });
    return firstOfEach(rows, 'id').map(toVersion).reverse();
}

// Messages

// Cuts a text into pieces that each fit in a cell, never inside a character
export function splitText(whole: string, size = MAX_CELL_CHARACTERS): string[] {
    const parts: string[] = [];
    for (let start = 0; start < whole.length; ) {
        let end = Math.min(start + size, whole.length);
        const code = whole.charCodeAt(end - 1);
        // The first half of a character that takes two, such as an emoji
        if (end < whole.length && code >= 0xd800 && code <= 0xdbff) end--;
        parts.push(whole.slice(start, end));
        start = end;
    }
    return parts;
}

export async function saveMessage(
    db: InvokeDB,
    message: Pick<Message, 'id' | 'app' | 'author' | 'text'> & Partial<Pick<Message, 'version' | 'turns' | 'seconds'>>,
    now = Date.now(),
) {
    const { id, app, author, version = null, turns = null, seconds = null } = message;
    if (!message.text.trim()) throw new Error('The message is empty');
    if (message.text.length > MAX_MESSAGE_CHARACTERS - MAX_ROWS_PER_WRITE) throw new Error('The message is too long');
    if (await first(db, 'messages', 'id', id)) return;
    const order = await nextNumber(db, 'messages', 'order', app);
    const shared = { id, app, order, author, version, turns, seconds, created_at: iso(now) };
    // One call, so a message is never saved in part
    await db.insert(
        'messages',
        splitText(message.text).map((part, index) => ({ ...shared, part: index, text: part })),
    );
}

// An app's chat, oldest first
export async function listMessages(db: InvokeDB, app: string): Promise<Message[]> {
    const rows = await db.query('messages', { filters: [is('app', app)], sort: ['order', '_id'] });
    const messages = new Map<string, { row: SavedRow; parts: Map<number, string> }>();
    for (const row of rows) {
        const id = text(row, 'id');
        const message = messages.get(id) ?? { row, parts: new Map<number, string>() };
        const part = Number(row.part);
        if (!message.parts.has(part)) message.parts.set(part, text(row, 'text'));
        messages.set(id, message);
    }
    return [...messages.values()].map(({ row, parts }) => ({
        id: text(row, 'id'),
        app: text(row, 'app'),
        order: Number(row.order),
        author: text(row, 'author') as Message['author'],
        text: [...parts].sort(([a], [b]) => a - b).map(([, part]) => part).join(''),
        version: numberOrNull(row, 'version'),
        turns: numberOrNull(row, 'turns'),
        seconds: numberOrNull(row, 'seconds'),
        createdAt: text(row, 'created_at'),
    }));
}

// Jobs

const toJob = (row: SavedRow): Job => ({
    id: text(row, 'id'),
    app: text(row, 'app'),
    state: text(row, 'state') as JobState,
    claim: textOrNull(row, 'claim'),
    claimedUntil: textOrNull(row, 'claimed_until'),
    tries: numberOrNull(row, 'tries') ?? 0,
    progress: textOrNull(row, 'progress'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
});

// Queues the answer to a message, whose id is the job's
export async function addJob(db: InvokeDB, { id, app }: { id: string; app: string }, now = Date.now()) {
    if (await first(db, 'jobs', 'id', id)) return;
    await db.insert('jobs', [{ id, app, state: 'queued', tries: 0, created_at: iso(now), updated_at: iso(now) }]);
}

export async function getJob(db: InvokeDB, id: string): Promise<Job | null> {
    const row = await first(db, 'jobs', 'id', id);
    return row ? toJob(row) : null;
}

// An app's jobs, oldest first
export async function listJobs(db: InvokeDB, app: string): Promise<Job[]> {
    const rows = await db.query('jobs', { filters: [is('app', app)], sort: ['_id'] });
    return firstOfEach(rows, 'id').map(toJob);
}

// How many messages were sent since `since`, for all apps, without the cancelled ones
export async function countJobs(db: InvokeDB, since: number): Promise<number> {
    const rows = await db.query('jobs', { filters: [{ column: 'created_at', op: 'gte', value: iso(since) }] });
    return firstOfEach(rows, 'id').filter((row) => row.state !== 'cancelled').length;
}

// Cancels a job that nobody has taken yet. False if it isn't waiting. A worker that takes it at the same
// moment either wins, or finds that the job is no longer its own.
export async function cancelJob(db: InvokeDB, id: string, now = Date.now()): Promise<boolean> {
    const row = await first(db, 'jobs', 'id', id);
    if (row?.state !== 'queued') return false;
    await db.update('jobs', { _id: row._id, state: 'cancelled', updated_at: iso(now) });
    return true;
}

// Queues a failed or cancelled job again, with all its tries. False if it's in another state.
export async function retryJob(db: InvokeDB, id: string, now = Date.now()): Promise<boolean> {
    const row = await first(db, 'jobs', 'id', id);
    if (row?.state !== 'failed' && row?.state !== 'cancelled') return false;
    const cells: Row = { state: 'queued', claim: null, claimed_until: null, tries: 0, progress: null };
    await db.update('jobs', { _id: row._id, ...cells, updated_at: iso(now) });
    return true;
}

// What a job's progress starts with while it's left for another try; the problem follows
export const LEFT = 'Trying again after a problem: ';

// Takes the oldest job that is queued, or whose worker stopped before it was done, or null. It is ours
// until `leaseMs` from now. A job that was tried `maxTries` times is marked failed instead. There is one
// worker: reading the claim back catches a second one started by mistake, though not in every case.
export async function claimJob(
    db: InvokeDB,
    { claim, leaseMs, maxTries }: { claim: string; leaseMs: number; maxTries: number },
    now = Date.now(),
): Promise<Job | null> {
    const open = await db.query('jobs', {
        filters: [{ column: 'state', op: 'in', value: ['queued', 'running'] }],
        sort: ['_id'],
    });
    for (const row of firstOfEach(open, 'id')) {
        const job = toJob(row);
        // Another claim's, or put back until then
        if (job.claimedUntil && Date.parse(job.claimedUntil) > now) continue;
        if (job.tries >= maxTries) {
            const progress = job.progress?.startsWith(LEFT)
                ? `It didn’t work in ${maxTries} tries. The last problem: ${job.progress.slice(LEFT.length)}`
                : `It didn’t work in ${maxTries} tries. The worker’s log may say why.`;
            await db.update('jobs', { _id: row._id, state: 'failed', progress, updated_at: iso(now) });
            continue;
        }
        await db.update('jobs', {
            _id: row._id,
            state: 'running',
            claim,
            claimed_until: iso(now + leaseMs),
            tries: job.tries + 1,
            progress: null,
            updated_at: iso(now),
        });
        const claimed = await getJob(db, job.id);
        return claimed?.claim === claim ? claimed : null;
    }
    return null;
}

// Says how a claimed job is going, and with `leaseMs` keeps it longer. False, and nothing is written, if
// the job is no longer ours: it was finished, or taken again after its time ran out.
export async function updateJob(
    db: InvokeDB,
    { id, claim }: { id: string; claim: string },
    change: { state?: 'done' | 'failed'; progress?: string; leaseMs?: number },
    now = Date.now(),
): Promise<boolean> {
    const row = await first(db, 'jobs', 'id', id);
    if (!row || row.state !== 'running' || row.claim !== claim) return false;
    const cells: Row = { updated_at: iso(now) };
    if (change.state) cells.state = change.state;
    if (change.progress !== undefined) cells.progress = splitText(change.progress)[0] ?? null;
    if (change.leaseMs !== undefined) cells.claimed_until = iso(now + change.leaseMs);
    await db.update('jobs', { _id: row._id, ...cells });
    return true;
}

// Puts a claimed job back in line, not to be taken before `until`, and doesn't count the try. False, and
// nothing is written, if the job is no longer ours.
export async function putBackJob(
    db: InvokeDB,
    { id, claim }: { id: string; claim: string },
    until: number | null = null,
    now = Date.now(),
): Promise<boolean> {
    const row = await first(db, 'jobs', 'id', id);
    if (!row || row.state !== 'running' || row.claim !== claim) return false;
    await db.update('jobs', {
        _id: row._id,
        state: 'queued',
        claim: null,
        claimed_until: until === null ? null : iso(until),
        tries: Math.max(0, toJob(row).tries - 1),
        progress: null,
        updated_at: iso(now),
    });
    return true;
}

// The keys of the apps' pages

// One of an app's tables, and what its page may do there
export interface TableAccess {
    table: string;
    read: boolean;
    add: boolean;
}

// Saves a key that was made for an app. Older ones stay, as pages that have them keep working.
export async function saveKey(
    db: InvokeDB,
    { app, key, tables }: { app: string; key: string; tables: TableAccess[] },
    now = Date.now(),
) {
    await db.insert('keys', [{ app, key, tables: JSON.stringify(tables), created_at: iso(now) }]);
}

// The key that an app uses now, with its tables, or null if it has none
export async function latestKey(db: InvokeDB, app: string): Promise<{ key: string; tables: TableAccess[] } | null> {
    const [row] = await db.query('keys', { filters: [is('app', app)], sort: ['-_id'], limit: 1 });
    return row ? { key: text(row, 'key'), tables: JSON.parse(text(row, 'tables')) } : null;
}

// Every key that was made for an app, as older versions of its page have older ones
export async function listKeys(db: InvokeDB, app: string): Promise<string[]> {
    return (await db.query('keys', { filters: [is('app', app)], sort: ['_id'] })).map((row) => text(row, 'key'));
}

// The worker

// Notes that the worker on the mini is running
export async function checkIn(db: InvokeDB, now = Date.now()) {
    const row = await first(db, 'worker', 'name', WORKER);
    if (row) await db.update('worker', { _id: row._id, seen_at: iso(now) });
    else await db.insert('worker', [{ name: WORKER, seen_at: iso(now) }]);
}

// When the worker last checked in, or null if it never did
export async function lastCheckIn(db: InvokeDB): Promise<string | null> {
    const row = await first(db, 'worker', 'name', WORKER);
    return row ? textOrNull(row, 'seen_at') : null;
}
