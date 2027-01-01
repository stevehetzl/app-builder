// Checks that the Blob store keeps a page of the largest size unchanged, saved twice, then deletes it.
// Run by hand, as it uses the real store.
//   npm run check-pages
import { randomBytes } from 'node:crypto';
import { del, get, put } from '@vercel/blob';
import { MAX_PAGE_BYTES, readPage, savePage } from '../lib/pages.ts';

const blob = { get, put };
const start = `<!doctype html><title>Check é 🎈</title>\r\n<!-- ${randomBytes(16).toString('hex')} -->\n`;
const html = start + 'x'.repeat(MAX_PAGE_BYTES - Buffer.byteLength(start));

let page;
try {
    ({ page } = await savePage(blob, 'check-pages', html));
    if ((await readPage(blob, page)) !== html) throw new Error('The page came back changed');
    await savePage(blob, 'check-pages', html);
    console.log(`A page of ${MAX_PAGE_BYTES} bytes came back unchanged, and saving it again was fine`);
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
} finally {
    if (page) await del(page);
}
