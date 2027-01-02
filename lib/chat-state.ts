// What the chat page shows, as the server sends it. Only types, so the browser's code can import it.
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
    // The newest version, and where its page is. No address while APPS_ORIGIN isn't set.
    version: { number: number; url: string | null } | null;
    // A message is waiting or being worked on, so another can't be sent
    busy: boolean;
    // The worker on the mini checked in a short while ago
    online: boolean;
}

export const MAX_TITLE_CHARACTERS = 100;
export const MAX_PROMPT_CHARACTERS = 10_000;
