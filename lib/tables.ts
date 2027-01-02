// The builder's own tables in InvokeDB, and what makes them.
import type { InvokeDB } from './invokedb.ts';

export const FOLDER = 'builder';

type ColumnType = 'string' | 'number' | 'date';

// Each table's columns. Table names are unique in the whole account, built apps' tables included.
export const TABLES = {
    apps: {
        slug: 'string',
        title: 'string',
        status: 'string',
        published_version: 'number',
        line: 'string',
        published_at: 'date',
        session_id: 'string',
        created_at: 'date',
        updated_at: 'date',
    },
    versions: {
        id: 'string',
        app: 'string',
        number: 'number',
        page: 'string',
        bytes: 'number',
        sha256: 'string',
        created_at: 'date',
    },
    // A long message is several rows, one for each `part`
    messages: {
        id: 'string',
        app: 'string',
        order: 'number',
        part: 'number',
        author: 'string',
        text: 'string',
        version: 'number',
        turns: 'number',
        seconds: 'number',
        created_at: 'date',
    },
    // `id` is the id of the message it answers
    jobs: {
        id: 'string',
        app: 'string',
        state: 'string',
        claim: 'string',
        claimed_until: 'date',
        tries: 'number',
        progress: 'string',
        created_at: 'date',
        updated_at: 'date',
    },
    worker: { name: 'string', seen_at: 'date' },
    // The keys in the built apps' pages, and what each may do. The newest of an app is the one it uses.
    keys: { app: 'string', key: 'string', tables: 'string', created_at: 'date' },
} satisfies Record<string, Record<string, ColumnType>>;

export interface ExistingTable {
    name: string;
    folder: string | null;
    columns: { name: string; type: string }[];
}

// Makes the missing tables and columns, and changes nothing that exists. Safe to run again. Throws if a
// table of ours is in another folder or has a column of another type, as it may be someone else's.
export async function setupTables(db: InvokeDB, log: (line: string) => void): Promise<void> {
    const { tables: existing } = (await db.tool('list_tables')) as { tables: ExistingTable[] };
    const wanted = Object.entries(TABLES).map(([name, columns]) => ({
        name,
        columns: Object.entries(columns).map(([column, type]) => ({ name: column, type })),
        found: existing.find((table) => table.name === name),
    }));

    // All checked before anything is made
    for (const { name, columns, found } of wanted) {
        if (!found) continue;
        if (found.folder !== FOLDER) throw new Error(`The table ${name} exists outside the folder ${FOLDER}`);
        for (const column of columns) {
            const type = found.columns.find((have) => have.name === column.name)?.type;
            if (type && type !== column.type) throw new Error(`${name}.${column.name} is ${type}, not ${column.type}`);
        }
    }

    // The list doesn't show an empty folder. Making one that exists is refused, and if it was refused
    // for another reason, making the first table in it fails too.
    if (!existing.some((table) => table.folder === FOLDER)) {
        await db.tool('create_folder', { name: FOLDER }).then(
            () => log(`Made the folder ${FOLDER}`),
            (error: Error) => log(`Didn’t make the folder ${FOLDER}: ${error.message}`),
        );
    }
    for (const { name, columns, found } of wanted) {
        if (!found) {
            await db.tool('create_table', { name, folder: FOLDER, columns });
            log(`Made ${name}`);
            continue;
        }
        const missing = columns.filter((column) => !found.columns.some((have) => have.name === column.name));
        if (missing.length > 0) await db.tool('add_columns', { table: name, columns: missing });
        log(missing.length > 0 ? `Added to ${name}: ${missing.map((column) => column.name).join(', ')}` : `${name} is ready`);
    }
}
