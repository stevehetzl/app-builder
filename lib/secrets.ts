// The check before anything is published: does a text hold something shaped like a key? An InvokeDB key is 32 random
// letters and digits with nothing to tell it by, so any long random-looking word counts. Better to refuse a page that is
// fine than to publish a key.

// Keys that say what they are, also shorter ones
const KNOWN = [
    /-----BEGIN [A-Z ]*PRIVATE KEY/,
    /\bsk-[A-Za-z0-9_-]{16,}/,
    /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/,
    /\bgh[a-z]_[A-Za-z0-9]{20,}/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/,
    /\bxox[a-z]-[A-Za-z0-9-]{10,}/,
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
    /\bAIza[A-Za-z0-9_-]{30,}/,
    /\bvercel_blob_rw_[A-Za-z0-9_]{10,}/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
// Runs of what keys are made of: base64 in both spellings
const WORD = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const HEX = /^(?:[0-9a-f]{32,}|[0-9A-F]{32,})$/;
// A picture, font or sound inside the page is one long run of base64
const MEDIA = /data:(?:image|font|audio|video)\/[\w.+-]+(?:;[\w=.-]+)*;base64,[A-Za-z0-9+/=]+/g;
// What a page that makes random names picks from
const ALPHABETS = /ABCDEFGHIJKLMNOPQRSTUVWXYZ|abcdefghijklmnopqrstuvwxyz|0123456789/g;

// A link's path is one run too, but of short pieces and plain words. A saved message can't be changed, so a link that
// was taken for a key would keep its app from ever being published.
const isLongPiece = (piece: string) => piece.length >= 16 && !/^[A-Z]?[a-z]+$/.test(piece);

const looksRandom = (word: string) =>
    HEX.test(word) ||
    (/[a-z]/.test(word) &&
        /[A-Z]/.test(word) &&
        /[0-9]/.test(word) &&
        (/[+=]/.test(word) || word.split(/[/_-]/).some(isLongPiece)));

// The first thing in the text that looks like a key, cut short so that it can be shown, or null. `allowed` are the
// app's own keys, which are public. `ours` are the server's secrets, found whatever they look like.
export function findSecret(text: string, allowed: string[] = [], ours: string[] = []): string | null {
    const short = (found: string) => `${found.slice(0, 6)}…`;
    for (const secret of ours) if (text.includes(secret)) return short(secret);
    // Only as a whole word: one that merely starts with an allowed key is another key
    const rest = text.replace(/[A-Za-z0-9_-]+/g, (word) => (allowed.includes(word) ? ' ' : word));
    for (const shape of KNOWN) {
        const found = rest.match(shape);
        if (found) return short(found[0]);
    }
    const words = rest.replace(MEDIA, ' ').replace(ALPHABETS, ' ').match(WORD) ?? [];
    const found = words.find(looksRandom);
    return found ? short(found) : null;
}

// The values of the server's own secrets
export function ownSecrets(env: Record<string, string | undefined>): string[] {
    return ['INVOKEDB_API_KEY', 'SESSION_SECRET', 'WORKER_SECRET', 'GITHUB_CLIENT_SECRET', 'BLOB_READ_WRITE_TOKEN']
        .map((name) => env[name]?.trim() ?? '')
        .filter((value) => value.length >= 8);
}
