// What the rest of the code knows about building a page: a runner is given a message and the app's page, and
// reports how it went. Claude Code runs it today (lib/claude-runner.ts); another runner can take its place.

import type { TableRequest } from './app-tables.ts';

export interface RunRequest {
    message: string;
    // The app's saved page, or null if it has none yet
    page: string | null;
    // The app's session, from its last report. If it can't be resumed, a new one starts from the page.
    sessionId: string | null;
    // Gives the app a table, and says how the page uses it. An error's message goes to Claude. Without this the
    // app can't have any.
    makeTable?: (asked: TableRequest) => Promise<string>;
    // Told what Claude is doing, in a few words of ours
    onProgress?: (doing: string) => void;
    // Ends the run early
    signal?: AbortSignal;
}

export type Outcome =
    | { outcome: 'done' }
    | { outcome: 'failed'; reason: string }
    // The run used all the turns, or all the time, that a message gets
    | { outcome: 'out-of-turns' }
    | { outcome: 'out-of-time' }
    // By the request's `signal`
    | { outcome: 'stopped' }
    // The owner's Claude plan is used up. `resetsAt` is an ISO time, or null if it's not known.
    | { outcome: 'plan-limit'; resetsAt: string | null };

export type RunReport = Outcome & {
    // The page as the run left it, or null if it didn't change. After any outcome but `done` it may be half finished.
    page: string | null;
    // For the next message, or null if no session started
    sessionId: string | null;
    // Claude's closing words, which are only data. Empty unless it's done.
    text: string;
    turns: number;
    seconds: number;
};

// Never throws: what goes wrong is in the report
export type Runner = (request: RunRequest) => Promise<RunReport>;
