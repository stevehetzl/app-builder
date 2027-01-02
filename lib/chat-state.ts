// What the chat page shows, as the server sends it, and what the browser's code shares with the server. It imports
// nothing but types, so the browser can have it.
import type { AppStatus } from './store.ts';

export type MessageState =
    | 'waiting'
    | 'running'
    | 'failed'
    | 'cancelled'
    // Saved, but not in line for the worker: that step failed
    | 'unsent';

export interface ChatMessage {
    id: string;
    author: 'owner' | 'claude';
    text: string;
    // The version it made, and what that took
    version: number | null;
    turns: number | null;
    seconds: number | null;
    // Of an owner's message that has no answer (yet)
    state: MessageState | null;
    // What Claude is doing, or why it failed
    note: string | null;
    // When the plan's limit is over, as an ISO time, if the message waits for that
    waitsUntil: string | null;
}

export interface ChatState {
    slug: string;
    title: string;
    messages: ChatMessage[];
    // Newest first, and where each one's page is. No address while APPS_ORIGIN isn't set.
    versions: { number: number; url: string | null }[];
    status: AppStatus;
    publishedVersion: number | null;
    // What the gallery says about the app
    line: string | null;
    // A message is waiting or being worked on, so another can't be sent
    busy: boolean;
    // The worker on the mini checked in a short while ago
    online: boolean;
}

export const MAX_TITLE_CHARACTERS = 100;
export const MAX_PROMPT_CHARACTERS = 10_000;
export const MAX_LINE_CHARACTERS = 160;

// The id of the answer to a message
export const answerId = (id: string) => `${id}-answer`;

// The part of a chat that is public with a version: up to the answer that has it, without messages that got no
// answer, such as a cancelled one. Null if no answer has that version.
export function publishedPart<T extends Pick<ChatMessage, 'id' | 'author' | 'version'>>(
    messages: T[],
    version: number,
): T[] | null {
    const end = messages.findIndex((message) => message.author === 'claude' && message.version === version);
    if (end === -1) return null;
    const part = messages.slice(0, end + 1);
    const ids = new Set(part.map(({ id }) => id));
    return part.filter(({ id, author }) => author === 'claude' || ids.has(answerId(id)));
}

// What an answer made, and what it took
export function factsOf({ version, seconds, turns }: Pick<ChatMessage, 'version' | 'seconds' | 'turns'>): string {
    const facts = [
        version !== null && `Version ${version}`,
        seconds !== null && (seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`),
        turns !== null && `${turns} ${turns === 1 ? 'turn' : 'turns'}`,
    ];
    return facts.filter(Boolean).join(' · ');
}
