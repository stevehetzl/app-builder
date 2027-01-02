// An InvokeDB in memory, behind a `fetch`, with the rules the code depends on: known columns only, 2,000
// characters in a cell, 100 rows in a write, blank text stored as empty, and pages of rows.
import { createInvokeDB } from '../lib/invokedb.ts';
import { FOLDER, TABLES } from '../lib/tables.ts';

export const KEY = 'made-up-key';

const columnsOf = (columns) => Object.entries(columns).map(([name, type]) => ({ name, type }));
const builderTables = () =>
    Object.entries(TABLES).map(([name, columns]) => ({ name, folder: FOLDER, columns: columnsOf(columns), rows: [] }));

const refuse = (status, message) => Response.json({ message }, { status });
const compare = (a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);

export function fakeInvokeDB({ tables = builderTables(), folders = [FOLDER], pageSize = 100 } = {}) {
    const calls = [];
    const appKeys = [];
    // Answers to give instead, oldest first. A function is called, and may return nothing to go on.
    const instead = [];
    let ids = 0;

    function checkCells(table, row) {
        for (const [name, value] of Object.entries(row)) {
            if (name === '_id') continue;
            if (!table.columns.some((column) => column.name === name)) return `${name} is not a valid column`;
            if (value !== null && String(value).length > 2000) return 'Field values cannot be longer than 2000 characters';
        }
    }
    const stored = (row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'string' && !v.trim() ? null : v]));

    const actions = {
        query(table, { filters = [], sort = ['_id'], limit = 100, cursor }) {
            const matches = (row) =>
                filters.every(({ column, op, value }) => {
                    if (op === 'eq') return row[column] === value;
                    if (op === 'in') return value.includes(row[column]);
                    if (op === 'gte') return row[column] >= value;
                    throw new Error(`The fake has no ${op}`);
                });
            const keys = sort.includes('_id') ? sort : [...sort, '_id'];
            const found = table.rows.filter(matches).sort((a, b) => {
                for (const key of keys) {
                    const name = key.replace(/^-/, '');
                    const order = compare(a[name], b[name]);
                    if (order) return key.startsWith('-') ? -order : order;
                }
                return 0;
            });
            const start = Number(cursor ?? 0);
            const end = start + Math.min(limit, pageSize);
            return Response.json({ data: found.slice(start, end), next_cursor: end < found.length ? String(end) : null });
        },
        create(table, rows) {
            if (rows.length === 0 || rows.length > 100) return refuse(400, 'Wrong number of rows');
            const problem = rows.map((row) => checkCells(table, row)).find(Boolean);
            if (problem) return refuse(403, problem);
            const empty = Object.fromEntries(table.columns.map(({ name }) => [name, null]));
            for (const row of rows) {
                table.rows.push({ _id: String(++ids).padStart(24, '0'), ...empty, ...stored(row) });
            }
            return new Response(null, { status: 201 });
        },
        update(table, rows) {
            for (const row of rows) {
                const problem = checkCells(table, row);
                if (problem) return refuse(403, problem);
                const found = table.rows.find(({ _id }) => _id === row._id);
                if (found) Object.assign(found, stored(row));
            }
            return Response.json(rows.length);
        },
        delete(table, ids) {
            if (ids.length === 0) return refuse(400, 'DELETE body is empty');
            const before = table.rows.length;
            table.rows = table.rows.filter(({ _id }) => !ids.includes(_id));
            return Response.json(before - table.rows.length, { status: 201 });
        },
    };

    const tools = {
        list_tables: () => ({ tables: tables.map(({ name, folder, columns }) => ({ name, folder, columns })) }),
        create_folder({ name }) {
            if (folders.includes(name)) throw new Error('The name is in use');
            folders.push(name);
        },
        create_table({ name, folder, columns }) {
            if (!folders.includes(folder)) throw new Error('No such folder');
            if (tables.some((table) => table.name === name)) throw new Error('The name is in use');
            tables.push({ name, folder, columns: [...columns], rows: [] });
        },
        create_app_key({ app_name, tables: wanted, ...rest }) {
            if (!wanted.every(({ table }) => tables.some(({ name }) => name === table))) throw new Error('No such table');
            const key = `made-up-app-key-${appKeys.length + 1}`;
            appKeys.push({ key, app_name, tables: wanted, ...rest });
            return { key };
        },
        add_columns({ table, columns }) {
            tables.find(({ name }) => name === table).columns.push(...columns);
        },
    };

    async function fetchFn(address, init) {
        const url = new URL(address);
        const body = JSON.parse(init.body);
        const tool = url.pathname === '/mcp';
        const what = tool ? body.params.name : `${url.pathname.split('/').pop()} ${url.searchParams.get('table')}`;
        calls.push({ what, method: init.method, url: address, headers: init.headers, body });
        const answer = await instead.shift()?.();
        if (answer) return answer;
        if (init.headers.authorization !== `Bearer ${KEY}`) return refuse(401, 'Unauthorized');
        if (tool) {
            try {
                const result = tools[what](body.params.arguments);
                return Response.json({ result: { structuredContent: result ?? {} } });
            } catch (error) {
                return Response.json({ result: { isError: true, content: [{ type: 'text', text: error.message }] } });
            }
        }
        const [action, name] = what.split(' ');
        const table = tables.find((one) => one.name === name);
        return table ? actions[action](table, body) : refuse(404, 'No such table');
    }

    const waits = [];
    const db = createInvokeDB({
        base: 'https://invokedb.example/',
        key: KEY,
        fetchFn,
        sleep: async (ms) => waits.push(ms),
    });
    return {
        db,
        calls,
        instead,
        waits,
        tables,
        folders,
        appKeys,
        rows: (name) => tables.find((table) => table.name === name).rows,
    };
}

// A Blob store in memory. Like the real one, it refuses a path that exists.
export function fakeBlob() {
    const files = new Map();
    const puts = [];
    return {
        files,
        puts,
        async put(path, content, options) {
            puts.push({ path, options });
            if (files.has(path) && !options.allowOverwrite) throw new Error('This blob already exists');
            files.set(path, Buffer.from(content));
            return { pathname: path };
        },
        async get(path) {
            return files.has(path) ? { statusCode: 200, stream: new Response(files.get(path)).body } : null;
        },
    };
}
