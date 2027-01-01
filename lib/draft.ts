// One app's page while Claude works on it, in memory. Claude's tools are these three functions: they take no
// path, and there is nothing else they can reach. A refusal throws, and its message goes to Claude.
import { MAX_PAGE_BYTES, PageTooLargeError } from './pages.ts';

export interface Draft {
    read(): string;
    write(html: string): void;
    edit(find: string, replace: string): void;
    // From now on, refuses a page with this text in it, unless the saved page has it already
    keepOut(text: string): void;
    // The page if it's another one than at the start, or null
    changed(): string | null;
}

export function createDraft(saved: string | null): Draft {
    let page = saved;
    let unwanted: string | null = null;

    function write(html: string) {
        if (!html.trim()) throw new Error('The page can’t be empty');
        const bytes = Buffer.byteLength(html);
        if (bytes > MAX_PAGE_BYTES) throw new PageTooLargeError(bytes);
        if (unwanted && html.toLowerCase().includes(unwanted)) {
            throw new Error('The page has the owner’s email address in it. It’s private, so leave it out.');
        }
        page = html;
    }

    function read(): string {
        if (page === null) throw new Error('There is no page yet. Make it with write_page.');
        return page;
    }

    return {
        read,
        write,
        edit(find, replace) {
            const before = read();
            if (!find) throw new Error('The text to replace can’t be empty');
            const at = before.indexOf(find);
            if (at === -1) throw new Error('The page doesn’t have that exact text. Read it again with read_page.');
            if (before.indexOf(find, at + 1) !== -1) {
                throw new Error('The page has that text more than once. Give more of the text around it.');
            }
            write(before.slice(0, at) + replace + before.slice(at + find.length));
        },
        keepOut(text) {
            const lower = text.toLowerCase();
            if (!saved?.toLowerCase().includes(lower)) unwanted = lower;
        },
        changed: () => (page === saved ? null : page),
    };
}
