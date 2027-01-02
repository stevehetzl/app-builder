// A small client for InvokeDB's API (https://invokedb.com/docs), given its key and `fetch`.
// The key is only ever sent to InvokeDB, and no error holds it.

export const MAX_CELL_CHARACTERS = 2000;
export const MAX_ROWS_PER_WRITE = 100;
export const DEFAULT_BASE = 'https://api.invokedb.com';
const TIMEOUT_MS = 15_000;
const ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 5;

export type Cell = string | number | null;
export type Row = Record<string, Cell>;
// A row as InvokeDB gives it, with the `_id` that an update needs
export type SavedRow = Row & { _id: string };

export interface Filter {
    column: string;
    op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'empty';
    value: string | number | boolean | (string | number)[];
}

export interface Query {
    filters?: Filter[];
    // Column names, with a `-` in front for descending
    sort?: string[];
    // The most rows wanted. Without it, all of them.
    limit?: number;
}

export interface InvokeDB {
    query(table: string, query?: Query): Promise<SavedRow[]>;
    insert(table: string, rows: Row[]): Promise<void>;
    update(table: string, row: Row & { _id: string }): Promise<void>;
    // Deletes rows by their `_id`, for good
    remove(table: string, ids: string[]): Promise<void>;
    // Calls a tool of InvokeDB's MCP server, which makes folders and tables
    tool(name: string, args?: object): Promise<unknown>;
}

// InvokeDB refused, or didn't answer (then without a `status`)
export class InvokeDBError extends Error {
    status?: number;
    constructor(message: string, status?: number) {
        super(message);
        this.name = 'InvokeDBError';
        this.status = status;
    }
}

interface Options {
    base?: string;
    key: string;
    fetchFn?: typeof fetch;
    sleep?: (ms: number) => Promise<unknown>;
}

// The client for the environment's key, or null without one
export function readInvokeDB(env: Record<string, string | undefined>): InvokeDB | null {
    const key = env.INVOKEDB_API_KEY?.trim();
    return key ? createInvokeDB({ key, base: env.INVOKEDB_BASE?.trim() || undefined }) : null;
}

export function createInvokeDB({
    base = DEFAULT_BASE,
    key,
    fetchFn = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: Options): InvokeDB {
    const root = base.replace(/\/+$/, '');

    // `repeatable`: whether the call can be made again when it's not known if the first one worked.
    // A 429 was refused before anything was done, so it's always tried again.
    async function call(what: string, method: string, path: string, body: object, repeatable: boolean) {
        for (let attempt = 1; ; attempt++) {
            const last = attempt === ATTEMPTS;
            let response: Response;
            let text: string;
            try {
                response = await fetchFn(root + path, {
                    method,
                    headers: {
                        authorization: `Bearer ${key}`,
                        'content-type': 'application/json',
                        accept: 'application/json, text/event-stream',
                    },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
                text = await response.text();
            } catch {
                if (!repeatable || last) throw new InvokeDBError(`InvokeDB didn’t answer (${what})`);
                await sleep(attempt * 1000);
                continue;
            }
            const { status } = response;
            if (!last && (status === 429 || (repeatable && status >= 500))) {
                const asked = Number(response.headers.get('retry-after')) || attempt;
                await sleep(Math.min(asked, MAX_WAIT_SECONDS) * 1000);
                continue;
            }
            if (!response.ok) throw new InvokeDBError(`InvokeDB refused (${what}, status ${status})`, status);
            try {
                return text ? JSON.parse(text) : null;
            } catch {
                throw new InvokeDBError(`InvokeDB’s answer isn’t JSON (${what})`, status);
            }
        }
    }

    const rows = (action: string, method: string, table: string, body: object, repeatable: boolean) =>
        call(`${action} ${table}`, method, `/api/v1/${action}?table=${encodeURIComponent(table)}`, body, repeatable);

    return {
        async query(table, { filters, sort, limit = Infinity } = {}) {
            const found: SavedRow[] = [];
            let cursor: string | undefined;
            do {
                const page = Math.min(100, limit - found.length);
                const answer = await rows('query', 'POST', table, { filters, sort, limit: page, cursor }, true);
                found.push(...answer.data);
                cursor = answer.next_cursor ?? undefined;
            } while (cursor && found.length < limit);
            return found;
        },
        async insert(table, added) {
            if (added.length > MAX_ROWS_PER_WRITE) throw new Error(`At most ${MAX_ROWS_PER_WRITE} rows at a time`);
            await rows('create', 'POST', table, added, false);
        },
        async update(table, row) {
            await rows('update', 'PUT', table, [row], true);
        },
        async remove(table, ids) {
            if (ids.length > MAX_ROWS_PER_WRITE) throw new Error(`At most ${MAX_ROWS_PER_WRITE} rows at a time`);
            await rows('delete', 'POST', table, ids, true);
        },
        async tool(name, args = {}) {
            const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
            const { error, result } = await call(name, 'POST', '/mcp', body, false);
            const problem = error?.message ?? (result?.isError ? result.content?.[0]?.text : undefined);
            if (problem || !result) throw new InvokeDBError(`${name}: ${problem ?? 'no result'}`);
            return result.structuredContent;
        },
    };
}
