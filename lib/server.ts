// The server's own clients, with its keys. `server-only` fails the build if code for the browser
// imports this file. Tests and the worker use the other files and pass their own clients.
import 'server-only';
import { get, put } from '@vercel/blob';
import { readInvokeDB } from './invokedb.ts';
import type { BlobClient } from './pages.ts';

// Null while InvokeDB isn't set up
export const serverDB = () => readInvokeDB(process.env);

// @vercel/blob finds the store in the environment by itself
export const serverBlob: BlobClient = { get, put };
