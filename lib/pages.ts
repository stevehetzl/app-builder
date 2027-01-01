// The built pages, as files in a private Vercel Blob store: an InvokeDB cell is too small for one.
// Only the server uses this; the worker on the mini has no access to the store.
import { createHash } from 'node:crypto';
import type { get, put } from '@vercel/blob';

export const MAX_PAGE_BYTES = 300_000;

// The two functions of @vercel/blob that are used, so that tests can pass their own
export interface BlobClient {
    get: typeof get;
    put: typeof put;
}

export interface SavedPage {
    page: string;
    bytes: number;
    sha256: string;
}

export class PageTooLargeError extends Error {
    constructor(bytes: number) {
        super(`The page is ${bytes} bytes, and the most is ${MAX_PAGE_BYTES}`);
        this.name = 'PageTooLargeError';
    }
}

// Saves a page under a path made from its content, so a path's page never changes and saving the same
// page again is harmless.
export async function savePage(blob: BlobClient, app: string, html: string): Promise<SavedPage> {
    const content = Buffer.from(html);
    if (content.length > MAX_PAGE_BYTES) throw new PageTooLargeError(content.length);
    if (!html.trim()) throw new Error('The page is empty');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const page = `pages/${app}/${sha256}.html`;
    try {
        await blob.put(page, content, {
            access: 'private',
            allowOverwrite: false,
            contentType: 'text/html; charset=utf-8',
        });
    } catch (error) {
        // Blob refuses a path that exists, which here means that the page is saved already
        if ((await readPage(blob, page).catch(() => null)) !== html) throw error;
    }
    return { page, bytes: content.length, sha256 };
}

// A page's HTML, or null if the store doesn't have it
export async function readPage(blob: BlobClient, page: string): Promise<string | null> {
    const found = await blob.get(page, { access: 'private' });
    return found?.stream ? await new Response(found.stream).text() : null;
}
