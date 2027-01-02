// What the worker on the mini asks of the server: the page of the app that a job is for, to save the new one, and
// to make a table for that app. The worker has no access to the store with the pages, and can't make tables. It
// names a job, and never an app or a path.
import { makeTable, readTableRequest, TableRefusedError } from './app-tables.ts';
import { MAX_PAGE_BYTES, PageTooLargeError, readPage } from './pages.ts';
import type { BlobClient } from './pages.ts';
import type { InvokeDB } from './invokedb.ts';
import { sameText } from './session.ts';
import { getApp, getJob, latestVersion, RANDOM_ID, saveVersion } from './store.ts';
import type { Job } from './store.ts';

type Env = Record<string, string | undefined>;

interface Clients {
    db: InvokeDB | null;
    blob: BlobClient;
    env: Env;
}

const MIN_SECRET_CHARACTERS = 32;

const json = (body: object, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const refuse = (status: number, error: string) => json({ error }, status);

function isWorker(request: Request, env: Env): boolean {
    const secret = env.WORKER_SECRET?.trim() ?? '';
    if (secret.length < MIN_SECRET_CHARACTERS) return false;
    return sameText(request.headers.get('authorization') ?? '', `Bearer ${secret}`);
}

// Answers the worker, for a job that is being worked on
async function forWorker(
    request: Request,
    id: string,
    { db, env }: Omit<Clients, 'blob'>,
    work: (db: InvokeDB, job: Job) => Promise<Response>,
): Promise<Response> {
    if (!isWorker(request, env)) return refuse(401, 'Only the worker can do this');
    if (!db) return refuse(503, 'InvokeDB isn’t set up');
    try {
        const job = RANDOM_ID.test(id) ? await getJob(db, id) : null;
        if (job?.state !== 'running' || !(await getApp(db, job.app))) return refuse(409, 'The job isn’t being worked on');
        return await work(db, job);
    } catch (error) {
        console.error('The worker’s request failed:', error instanceof Error ? error.message : error);
        return refuse(503, 'The server failed');
    }
}

// GET /api/worker/jobs/<id>/page: the app's newest page, or a 204 if it has none yet
export function giveWorkerPage(request: Request, id: string, clients: Clients): Promise<Response> {
    return forWorker(request, id, clients, async (db, job) => {
        const version = await latestVersion(db, job.app);
        if (!version) return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        const html = await readPage(clients.blob, version.page);
        if (html === null) return refuse(422, `The page of version ${version.number} is missing`);
        // As text, so that it's never run on this address
        return new Response(html, {
            headers: {
                'content-type': 'text/plain; charset=utf-8',
                'x-content-type-options': 'nosniff',
                'cache-control': 'no-store',
            },
        });
    });
}

// PUT /api/worker/jobs/<id>/page: saves the body as the app's next version. Its id is the job's, so sending it
// again gives the version that was saved.
export function takeWorkerPage(request: Request, id: string, clients: Clients): Promise<Response> {
    return forWorker(request, id, clients, async (db, job) => {
        const tooLarge = (bytes: number) => refuse(413, new PageTooLargeError(bytes).message);
        const announced = Number(request.headers.get('content-length'));
        if (announced > MAX_PAGE_BYTES) return tooLarge(announced);
        const html = await request.text();
        const bytes = Buffer.byteLength(html);
        if (bytes > MAX_PAGE_BYTES) return tooLarge(bytes);
        if (!html.trim()) return refuse(422, 'The page is empty');
        const { number } = await saveVersion(db, clients.blob, { id: job.id, app: job.app, html });
        return json({ number });
    });
}

// POST /api/worker/jobs/<id>/tables: gives the app the table in the body, and answers with what Claude is told
// about it. Asking again gives the same table.
export function giveWorkerTable(request: Request, id: string, clients: Omit<Clients, 'blob'>): Promise<Response> {
    return forWorker(request, id, clients, async (db, job) => {
        const asked: unknown = await request.json().catch(() => null);
        try {
            return json({ text: await makeTable(db, clients.env, job.app, readTableRequest(asked)) });
        } catch (error) {
            if (error instanceof TableRefusedError) return refuse(422, error.message);
            throw error;
        }
    });
}
