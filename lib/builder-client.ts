// The worker's way to our server, which has the pages (lib/worker-api.ts is the other side)
const TIMEOUT_MS = 30_000;
const ATTEMPTS = 4;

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
    async function call(job: string, init: RequestInit): Promise<{ status: number; text: string }> {
        const address = new URL(`/api/worker/jobs/${encodeURIComponent(job)}/page`, url);
        for (let attempt = 1; ; attempt++) {
            let problem: string;
            try {
                const response = await fetchFn(address, {
                    ...init,
                    headers: { authorization: `Bearer ${secret}`, 'content-type': 'text/plain; charset=utf-8' },
                    // The secret is for this address only
                    redirect: 'error',
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
                const { status } = response;
                const text = await response.text();
                if (response.ok) return { status, text };
                if (status === 413 || status === 422) throw new RefusedError(errorIn(text) ?? 'The server refused the page');
                problem = `status ${status}`;
                // Trying again doesn't help, but another claim may, or the right secret
                if (status < 500 && status !== 429) attempt = ATTEMPTS;
            } catch (error) {
                if (error instanceof RefusedError) throw error;
                problem = 'no answer';
            }
            if (attempt >= ATTEMPTS) throw new Error(`The server failed (${problem})`);
            await sleep(attempt * 2000);
        }
    }

    return {
        async readPage(job) {
            const { status, text } = await call(job, { method: 'GET' });
            return status === 204 ? null : text;
        },
        async savePage(job, html) {
            const { text } = await call(job, { method: 'PUT', body: html });
            return Number(JSON.parse(text).number);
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
