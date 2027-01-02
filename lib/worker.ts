// The worker on the Mac mini: takes the owner's messages from InvokeDB one at a time, has the runner build the
// page, and saves what came of it. It only calls out.
//
// What a job or a message says is text for Claude. The one thing of a job that reaches Claude Code in another
// way is the app's session, which has to be a UUID.
import { RefusedError } from './builder-client.ts';
import type { BuilderClient } from './builder-client.ts';
import type { TableRequest } from './app-tables.ts';
import { answerId } from './chat-state.ts';
import type { InvokeDB } from './invokedb.ts';
import type { RunReport, Runner } from './runner.ts';
import * as store from './store.ts';
import type { Job } from './store.ts';

const LOOK_MS = 5000;
// Well under OFFLINE_MS in chat.ts, and under LEASE_MS
const BEAT_MS = 60_000;
// How long a job stays ours after the last beat. After a crash it's taken again when this has passed.
export const LEASE_MS = 3 * 60_000;
export const MAX_TRIES = 3;
// When the plan is used up and it's not known until when
export const LIMIT_WAIT_MS = 30 * 60_000;
const MIN_WAIT_MS = 60_000;
const MAX_ANSWER_CHARACTERS = 10_000;

const SESSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface WorkerOptions {
    db: InvokeDB;
    builder: BuilderClient;
    run: Runner;
    log: (line: string) => void;
    now?: () => number;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Why a run that isn't done failed, for the owner
function reasonOf(report: RunReport): string {
    if (report.outcome === 'failed') return report.reason;
    if (report.outcome === 'out-of-turns') return `Claude used all its turns (${report.turns}) before it was done`;
    return 'Claude ran out of time before it was done';
}

export function createWorker({ db, builder, run, log, now = Date.now }: WorkerOptions) {
    const stopping = new AbortController();
    // Keeps the job under way ours
    let renew: (() => Promise<void>) | null = null;
    // So that a problem that stays is logged once
    let trouble = false;

    async function carryOut(job: Job, claim: string): Promise<void> {
        const mine = { id: job.id, claim };
        // Ends the run when the worker stops, or the job is no longer ours
        const ending = new AbortController();
        const stop = () => ending.abort();
        stopping.signal.addEventListener('abort', stop);
        if (stopping.signal.aborted) stop();

        // One after the other, so that an older write never lands on a newer one
        let last: Promise<unknown> = Promise.resolve();
        const inTurn = <T>(write: () => Promise<T>): Promise<T> => {
            const next = last.then(write);
            last = next.catch(() => {});
            return next;
        };
        const update = (change: Parameters<typeof store.updateJob>[2]) =>
            inTurn(() => store.updateJob(db, mine, change, now()));
        // A write that may fail: the next one, or the one before saving, tells
        const note = async (change: { progress?: string; leaseMs: number }) => {
            try {
                if (!(await update(change))) ending.abort();
            } catch (error) {
                log(`Job ${job.id}: its state couldn’t be saved: ${messageOf(error)}`);
            }
        };
        renew = () => note({ leaseMs: LEASE_MS });

        try {
            const ended = await answer(job, {
                signal: ending.signal,
                onProgress: (progress) => void note({ progress, leaseMs: LEASE_MS }),
                keep: () => update({ leaseMs: LEASE_MS }),
                putBack: (until) => inTurn(() => store.putBackJob(db, mine, until, now())),
            });
            if (ended === 'done') await update({ state: 'done' });
            log(`Job ${job.id}: ${ended}`);
        } catch (error) {
            if (error instanceof Failure || error instanceof RefusedError) {
                await update({ state: 'failed', progress: error.message });
                log(`Job ${job.id}: failed: ${error.message}`);
            } else {
                // Something around the run: the job is taken again when its time has passed. If this can't be
                // written either, the log has it.
                await update({ progress: store.LEFT + messageOf(error) }).catch(() => {});
                throw error;
            }
        } finally {
            renew = null;
            stopping.signal.removeEventListener('abort', stop);
        }
    }

    interface Hold {
        signal: AbortSignal;
        onProgress: (doing: string) => void;
        keep: () => Promise<boolean>;
        putBack: (until: number | null) => Promise<boolean>;
    }

    async function answer(job: Job, { signal, onProgress, keep, putBack }: Hold): Promise<string> {
        const id = answerId(job.id);
        const messages = await store.listMessages(db, job.app);
        if (messages.some((message) => message.id === id)) return 'done';

        // A worker that stopped may have saved the version already
        const saved = await store.getVersion(db, job.id);
        if (saved) {
            const text = 'The page is ready. My words about it were lost, as the worker stopped.';
            await store.saveMessage(db, { id, app: job.app, author: 'claude', text, version: saved.number }, now());
            return 'done';
        }

        const asked = messages.find((message) => message.id === job.id);
        const app = await store.getApp(db, job.app);
        if (!asked || !app) throw new Failure('The message is missing');
        const page = await builder.readPage(job.id);
        const sessionId = app.sessionId && SESSION_ID.test(app.sessionId) ? app.sessionId : null;
        // For this job's app, whatever Claude says. What goes wrong is told to Claude, and never holds a key.
        const makeTable = async (table: TableRequest) => {
            try {
                return await builder.makeTable(job.id, table);
            } catch (error) {
                if (error instanceof RefusedError) throw error;
                log(`Job ${job.id}: a table couldn’t be made: ${messageOf(error)}`);
                throw new Error('The table couldn’t be made just now. Ask for it once more, and if that fails too, say so and stop.');
            }
        };
        const report = await run({ message: asked.text, page, sessionId, makeTable, onProgress, signal });

        // Nothing is saved for a job that was taken over or cancelled meanwhile
        if (!(await keep())) return 'no longer ours';
        if (report.sessionId && report.sessionId !== app.sessionId) {
            await store.updateApp(db, app.slug, { sessionId: report.sessionId }, now());
        }
        if (report.outcome === 'stopped') {
            await putBack(null);
            return 'put back, as the worker stops';
        }
        if (report.outcome === 'plan-limit') {
            const resets = report.resetsAt ? Date.parse(report.resetsAt) : now() + LIMIT_WAIT_MS;
            const until = Math.max(resets, now() + MIN_WAIT_MS);
            await putBack(until);
            return `put back until ${new Date(until).toISOString()}, as the plan’s limit is reached`;
        }
        // The page may be half finished then, so it isn't saved
        if (report.outcome !== 'done') throw new Failure(reasonOf(report));

        const version = report.page === null ? null : await builder.savePage(job.id, report.page);
        const text = report.text.trim().slice(0, MAX_ANSWER_CHARACTERS) || (version ? 'The page is ready.' : 'Nothing changed.');
        const { turns, seconds } = report;
        await store.saveMessage(db, { id, app: job.app, author: 'claude', text, version, turns, seconds }, now());
        return 'done';
    }

    // Logs a problem once, until something works again
    async function attempt<T>(what: string, work: () => Promise<T>): Promise<T | null> {
        try {
            const result = await work();
            trouble = false;
            return result;
        } catch (error) {
            if (!trouble) log(`${what}: ${messageOf(error)}`);
            trouble = true;
            return null;
        }
    }

    // Takes one job and carries it out. False if there was none.
    async function round(): Promise<boolean> {
        const claim = crypto.randomUUID();
        const limits = { claim, leaseMs: LEASE_MS, maxTries: MAX_TRIES };
        const job = await attempt('No job could be taken', () => store.claimJob(db, limits, now()));
        if (!job) return false;
        log(`Job ${job.id}: started, try ${job.tries}`);
        try {
            await carryOut(job, claim);
        } catch (error) {
            log(`Job ${job.id}: left for another try: ${messageOf(error)}`);
        }
        return true;
    }

    async function beat(): Promise<void> {
        await Promise.all([attempt('The check-in failed', () => store.checkIn(db, now())), renew?.()]);
    }

    return {
        round,
        beat,
        // Until stop() is called
        async run() {
            await beat();
            const timer = setInterval(() => void beat(), BEAT_MS);
            try {
                while (!stopping.signal.aborted) {
                    if (!(await round())) await pause(LOOK_MS, stopping.signal);
                }
            } finally {
                clearInterval(timer);
            }
        },
        // Ends the run under way and puts its job back in line
        stop: () => stopping.abort(),
    };
}

// The job can't be done, and the owner is told why
class Failure extends Error {}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done);
        if (signal.aborted) done();
    });
}
