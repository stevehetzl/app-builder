// The worker's way to our server, which has the pages and makes the apps' tables (lib/worker-api.ts is the other side)
import type { TableRequest } from './app-tables.ts';

const TIMEOUT_MS = 30_000;
const ATTEMPTS = 4;
// Several calls to InvokeDB, one after the other
const TABLE_TIMEOUT_MS = 100_000;

// The server won't take it, and wouldn't the next time either. The message can be shown to the owner.
export class RefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RefusedError';
    }
}

export interface BuilderClient {
    // The newest page of the job's app, or null if it has none yet
    readPage(job: string): Promise<string | null>;
    // Saves the page that a job made, and gives its version's number. Safe to call again.
    savePage(job: string, html: string): Promise<number>;
    // Gives the job's app a table, and what Claude is told about it. Tried once: a second call while the first is
    // still at work could make two keys. After that it's safe to call again.
    makeTable(job: string, asked: TableRequest): Promise<string>;
}

interface Options {
    url: string;
    secret: string;
    fetchFn?: typeof fetch;
    sleep?: (ms: number) => Promise<unknown>;
}

export function createBuilderClient({
    url,
    secret,
    fetchFn = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: Options): BuilderClient {
    async function call(
        job: string,
        what: 'page' | 'tables',
        init: RequestInit,
        { attempts = ATTEMPTS, timeout = TIMEOUT_MS } = {},
    ): Promise<{ status: number; text: string }> {
        const address = new URL(`/api/worker/jobs/${encodeURIComponent(job)}/${what}`, url);
        for (let attempt = 1; ; attempt++) {
            let problem: string;
            try {
                const response = await fetchFn(address, {
                    ...init,
                    headers: { authorization: `Bearer ${secret}`, 'content-type': 'text/plain; charset=utf-8' },
                    // The secret is for this address only
                    redirect: 'error',
                    signal: AbortSignal.timeout(timeout),
                });
                const { status } = response;
                const text = await response.text();
                if (response.ok) return { status, text };
                if (status === 413 || status === 422) throw new RefusedError(errorIn(text) ?? 'The server refused it');
                problem = `status ${status}`;
                // Trying again doesn't help, but another claim may, or the right secret
                if (status < 500 && status !== 429) attempt = attempts;
            } catch (error) {
                if (error instanceof RefusedError) throw error;
                problem = 'no answer';
            }
            if (attempt >= attempts) throw new Error(`The server failed (${problem})`);
            await sleep(attempt * 2000);
        }
    }

    return {
        async readPage(job) {
            const { status, text } = await call(job, 'page', { method: 'GET' });
            return status === 204 ? null : text;
        },
        async savePage(job, html) {
            const { text } = await call(job, 'page', { method: 'PUT', body: html });
            return Number(JSON.parse(text).number);
        },
        async makeTable(job, asked) {
            const init = { method: 'POST', body: JSON.stringify(asked) };
            const { text } = await call(job, 'tables', init, { attempts: 1, timeout: TABLE_TIMEOUT_MS });
            return String(JSON.parse(text).text);
        },
    };
}

function errorIn(text: string): string | null {
    try {
        const { error } = JSON.parse(text);
        return typeof error === 'string' ? error : null;
    } catch {
        return null;
    }
}
