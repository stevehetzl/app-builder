// Makes the builder's tables in InvokeDB. Safe to run again.
//   npm run setup-tables
import { readInvokeDB } from '../lib/invokedb.ts';
import { setupTables } from '../lib/tables.ts';

try {
    const db = readInvokeDB(process.env);
    if (!db) throw new Error('INVOKEDB_API_KEY is not set (see .env.example)');
    await setupTables(db, console.log);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
