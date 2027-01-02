// An app's own tables in InvokeDB, and the key that its page uses them with. Claude asks for a table; only the
// server makes it, as its key can change everything in the account. The app's key is public, as it's in the page:
// it can only read or add rows, in that app's tables, from the apps' address.
import { apiOrigin, appsOrigin } from './apps-site.ts';
import { MAX_ROWS_PER_WRITE } from './invokedb.ts';
import type { InvokeDB } from './invokedb.ts';
import { latestKey, saveKey } from './store.ts';
import type { TableAccess } from './store.ts';
import type { ExistingTable } from './tables.ts';

export const MAX_TABLES = 3;
export const COLUMN_TYPES = ['string', 'number', 'date'] as const;
const MAX_COLUMNS = 20;
// For everyone who has the app open together
const REQUESTS_PER_SECOND = 5;
// No `-`, which is what ends the app's slug in the whole name. So no two apps, and no table of the builder's
// own, can have the same one: names are unique in the whole account.
const TABLE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const COLUMN_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
// InvokeDB keeps these for itself
const RESERVED_COLUMNS = ['row', 'row_num', 'rownum'];

export interface TableRequest {
    name: string;
    columns: { name: string; type: (typeof COLUMN_TYPES)[number] }[];
    // What the page may do with its rows
    read: boolean;
    add: boolean;
}

// Claude asked for something it can't have. The message is for Claude.
export class TableRefusedError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

// What was asked for, checked, as it comes from a model
export function readTableRequest(asked: unknown): TableRequest {
    const refuse = (reason: string): never => {
        throw new TableRefusedError(reason);
    };
    if (!isObject(asked)) return refuse('A table needs a name and columns');
    const { name, columns, read, add } = asked;
    if (typeof name !== 'string' || !TABLE_NAME.test(name)) {
        return refuse('A table’s name is 1 to 40 lowercase letters, digits and _, and starts with a letter');
    }
    if (typeof read !== 'boolean' || typeof add !== 'boolean' || !(read || add)) {
        return refuse('Say whether the page may read rows, add rows or both');
    }
    if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_COLUMNS) {
        return refuse(`A table has 1 to ${MAX_COLUMNS} columns`);
    }
    const seen = new Set<string>();
    const checked = columns.map((column: unknown) => {
        const { name: title, type } = isObject(column) ? column : {};
        if (typeof title !== 'string' || !COLUMN_NAME.test(title)) {
            return refuse('A column’s name is 1 to 40 letters, digits and _, and starts with a letter');
        }
        const lower = title.toLowerCase();
        if (RESERVED_COLUMNS.includes(lower)) return refuse(`A column can’t be called ${title}`);
        if (seen.has(lower)) return refuse(`There are two columns called ${title}`);
        seen.add(lower);
        const known = COLUMN_TYPES.find((one) => one === type);
        if (!known) return refuse(`The type of ${title} has to be one of ${COLUMN_TYPES.join(', ')}`);
        return { name: title, type: known };
    });
    return { name, columns: checked, read, add };
}

// The app's tables, by their names: the slug, a `-`, and a name without one
async function ownTables(db: InvokeDB, app: string): Promise<ExistingTable[]> {
    const { tables } = (await db.tool('list_tables')) as { tables: ExistingTable[] };
    const prefix = `${app}-`;
    return tables.filter(({ name }) => name.startsWith(prefix) && TABLE_NAME.test(name.slice(prefix.length)));
}

const CLEAR_MS = 60_000;

// Deletes the rows in all of the app's tables, and says how many that were. It stops after a minute: `all` is false
// if there are rows left then.
export async function clearRows(db: InvokeDB, app: string, clock = Date.now): Promise<{ rows: number; all: boolean }> {
    const end = clock() + CLEAR_MS;
    let rows = 0;
    for (const { name } of await ownTables(db, app)) {
        for (;;) {
            if (clock() >= end) return { rows, all: false };
            const found = await db.query(name, { sort: ['_id'], limit: MAX_ROWS_PER_WRITE });
            if (found.length > 0) await db.remove(name, found.map(({ _id }) => _id));
            rows += found.length;
            // Not until it's empty, as visitors may be adding rows meanwhile
            if (found.length < MAX_ROWS_PER_WRITE) break;
        }
    }
    return { rows, all: true };
}

// Gives the app this table, made if it isn't there yet, and tells Claude how the page uses it. Safe to call again,
// also after a call that stopped half way. `app` is the slug of the app that the job is for.
export async function makeTable(
    db: InvokeDB,
    env: Record<string, string | undefined>,
    app: string,
    asked: TableRequest,
): Promise<string> {
    // Before anything is made: a key without this would work from any website
    const website = appsOrigin(env)?.origin;
    if (!website) throw new Error('APPS_ORIGIN isn’t set');

    const prefix = `${app}-`;
    const own = await ownTables(db, app);
    const table = prefix + asked.name;
    const found = own.find(({ name }) => name === table);
    if (!found) {
        if (own.length >= MAX_TABLES) {
            const names = own.map(({ name }) => name.slice(prefix.length)).join(', ');
            throw new TableRefusedError(`An app has at most ${MAX_TABLES} tables, and this one has: ${names}`);
        }
        const folder = `app-${app}`;
        // The list doesn't show an empty folder, and making one that exists is refused. If it was refused for
        // another reason, making the table in it fails too.
        if (!own.some((one) => one.folder === folder)) await db.tool('create_folder', { name: folder }).catch(() => {});
        await db.tool('create_table', { name: table, folder, columns: asked.columns });
    }

    const last = await latestKey(db, app);
    // A table that the owner deleted is left out
    const others = (last?.tables ?? []).filter((one) => one.table !== table && own.some(({ name }) => name === one.table));
    const access = [...others, { table, read: asked.read, add: asked.add }].sort((a, b) => (a.table < b.table ? -1 : 1));
    let key = last?.key;
    if (!key || JSON.stringify(last?.tables) !== JSON.stringify(access)) {
        const made = (await db.tool('create_app_key', {
            app_name: app,
            tables: access,
            websites: [website],
            requests_per_second: REQUESTS_PER_SECOND,
        })) as { key?: unknown } | undefined;
        if (typeof made?.key !== 'string' || !made.key) throw new Error('InvokeDB gave no key');
        key = made.key;
        await saveKey(db, { app, key, tables: access });
    }
    return explain({ table, columns: found?.columns ?? asked.columns, existed: !!found, access, key, api: `${apiOrigin(env)}/api/v1` });
}

interface Made {
    table: string;
    columns: { name: string; type: string }[];
    existed: boolean;
    access: TableAccess[];
    key: string;
    api: string;
}

function explain({ table, columns, existed, access, key, api }: Made): string {
    const may = ({ read, add }: TableAccess) => [read && 'read', add && 'add'].filter(Boolean).join(' and ');
    const mine = access.find((one) => one.table === table);
    const lines = [
        existed ? `The table ${table} was there already. Its columns stay as they are:` : `The table ${table} is made. Its columns:`,
        ...columns.map(({ name, type }) => `- ${name} (${type})`),
        '',
        `The app’s key, for all its tables: ${key}`,
        'If the page has another key, put this one in its place.',
        ...access.map((one) => `- ${one.table}: the page can ${may(one)} rows`),
        'It can never change or delete a row, and it works only on the app’s own address.',
        '',
        `Every call is a POST to ${api}/<action>?table=${table} with the headers "Authorization: Bearer <key>" and "Content-Type: application/json", and a JSON body:`,
    ];
    if (mine?.add) {
        lines.push(
            '- create adds rows. Body: [{"<column>": <value>}], at most 100 rows. Don’t read the answer’s body, only response.ok.',
        );
    }
    if (mine?.read) {
        lines.push(
            '- query reads rows. Body: {"filters": [{"column": "<column>", "op": "eq", "value": <value>}], "sort": ["-<column>"], "limit": 100}, each part optional. It answers {"data": [{"_id": "…", "<column>": <value>}], "next_cursor": "…" or null}. At most 100 rows at a time; send next_cursor back as "cursor" for more. The ops are eq, ne, gt, gte, lt, lte, and in with a list. Sorting by "-_id" gives the newest first.',
            '- aggregate adds rows up, and is the way to count: never read all the rows for a total. Body: {"filters": […], "group_by": ["<column>"], "aggregates": [{"op": "count"}], "limit": 100}. It answers {"data": [{"group": {"<column>": <value>}, "values": {"count": 3}}]}. The other ops are sum, avg, min and max, with a "column" (number or date), and their values are called sum_<column> and so on. Without group_by there is one total.',
        );
    }
    lines.push(
        'A text is at most 2,000 characters, a date is an ISO string, and an empty cell is null. No column is filled in by itself.',
        `A 429 means too many requests: wait, then try again. Everyone who has the app open shares about ${REQUESTS_PER_SECOND} requests a second, so if the page looks for new rows, do it every 15 seconds or more, and only while the page is visible.`,
    );
    return lines.join('\n');
}
