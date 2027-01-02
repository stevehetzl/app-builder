// Runs Claude on a message, with the Agent SDK and the Claude Code of the machine it's on, on the owner's plan.
//
// That machine has the owner's real accounts on it. So Claude gets the three tools of lib/draft.ts, one that asks
// our server for a table, and nothing else: no built-in tools, and no settings, hooks, skills, memory or connectors
// of the owner's. The message is only text: a path or a command in it is never looked up. Never loosen this without
// the owner.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { Options, Query, query, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { COLUMN_TYPES } from './app-tables.ts';
import { createDraft } from './draft.ts';
import type { Draft } from './draft.ts';
import { INSTRUCTIONS } from './instructions.ts';
import { MAX_PAGE_BYTES } from './pages.ts';
import type { Outcome, Runner, RunReport, RunRequest } from './runner.ts';

type Env = Record<string, string | undefined>;

export interface Settings {
    model: string;
    maxTurns: number;
    maxMinutes: number;
    // The Claude Code to start
    claude: string;
    // Where it starts: an empty folder. Claude Code finds a session by it, so it has to stay the same.
    folder: string;
}

const SERVER = 'page';
const DOING: Record<string, string> = {
    read_page: 'Reading the page',
    write_page: 'Writing the page',
    edit_page: 'Changing the page',
    make_table: 'Making a table',
};
const ALLOWED = Object.keys(DOING).map((name) => `mcp__${SERVER}__${name}`);

// What Claude Code needs from our environment, to start and to find the owner's sign-in. Everything else stays
// out: the worker's keys, and an ANTHROPIC_API_KEY, which would bill the runs to the API.
const PASSED_ON = ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG'];
const CLAUDE_CODE_SETTINGS = {
    // Two more ways to keep it from looking up files: no CLAUDE.md, and no `@path` in a message
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
    // Keeps the folder, with the owner's user name, out of what Claude is told. Not in Claude Code's docs.
    CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: '1',
};
// Claude Code gives Claude only the start of a longer answer. A page of the largest size has to fit.
const WHOLE_PAGE = { 'anthropic/maxResultSizeChars': MAX_PAGE_BYTES };

const MAX_REASON_CHARACTERS = 300;

function positive(env: Env, name: string, otherwise: number): number {
    const value = env[name]?.trim();
    if (!value) return otherwise;
    if (!/^[1-9]\d{0,3}$/.test(value)) throw new Error(`${name} has to be a whole number from 1 to 9999`);
    return Number(value);
}

export function readSettings(env: Env): Settings {
    return {
        model: env.BUILDER_MODEL?.trim() || 'claude-opus-5-6',
        maxTurns: positive(env, 'BUILD_MAX_TURNS', 30),
        maxMinutes: positive(env, 'BUILD_MAX_MINUTES', 15),
        claude: env.CLAUDE_PATH?.trim() || join(homedir(), '.local/bin/claude'),
        folder: join(homedir(), '.app-builder/empty'),
    };
}

function pageTools(draft: Draft, makeTable: RunRequest['makeTable']) {
    // One table at a time: two at once could each make a key without the other's table
    let last: Promise<unknown> = Promise.resolve();
    // A refusal goes back to Claude, which can then do it another way
    const answer = async (work: () => string | Promise<string>) => {
        try {
            return { content: [{ type: 'text' as const, text: await work() }] };
        } catch (error) {
            return { content: [{ type: 'text' as const, text: messageOf(error) }], isError: true };
        }
    };
    return createSdkMcpServer({
        name: SERVER,
        alwaysLoad: true,
        tools: [
            {
                ...tool('read_page', 'Gives the whole HTML of this app’s page.', {}, () => answer(() => draft.read())),
                _meta: WHOLE_PAGE,
            },
            tool(
                'write_page',
                'Replaces this app’s whole page.',
                { html: z.string().describe('The complete HTML document') },
                ({ html }) =>
                    answer(() => {
                        draft.write(html);
                        return 'The page is written';
                    }),
            ),
            tool(
                'edit_page',
                'Replaces one piece of this app’s page. The piece has to be in the page exactly once.',
                {
                    find: z.string().describe('The exact text to replace, with its spaces and line breaks'),
                    replace: z.string().describe('The text to put there'),
                },
                ({ find, replace }) =>
                    answer(() => {
                        draft.edit(find, replace);
                        return 'The page is changed';
                    }),
            ),
            tool(
                'make_table',
                'Gives this app a table in InvokeDB to keep rows in, and tells how the page uses it. Asking again for a table gives the same one.',
                {
                    name: z.string().describe('Lowercase letters, digits and _, such as "votes"'),
                    columns: z
                        .array(z.object({ name: z.string(), type: z.enum(COLUMN_TYPES) }))
                        .describe('All the columns it needs: they can’t be changed later. Names are letters, digits and _'),
                    read: z.boolean().describe('Whether the page may read its rows, and so anyone can'),
                    add: z.boolean().describe('Whether the page may add rows, and so anyone can'),
                },
                (asked) =>
                    answer(() => {
                        if (!makeTable) throw new Error('This app can’t have tables here. Make the page without, and say so.');
                        const made = last.then(() => makeTable(asked));
                        last = made.catch(() => {});
                        return made;
                    }),
            ),
        ],
    });
}

function lockedDown(
    settings: Settings,
    env: Env,
    draft: Draft,
    resume: string | null,
    makeTable: RunRequest['makeTable'],
): Options {
    const passedOn = PASSED_ON.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]);
    return {
        pathToClaudeCodeExecutable: settings.claude,
        cwd: settings.folder,
        // This is the whole environment: nothing is added to it
        env: { ...Object.fromEntries(passedOn), ...CLAUDE_CODE_SETTINGS },
        model: settings.model,
        maxTurns: settings.maxTurns,
        systemPrompt: INSTRUCTIONS,
        ...(resume ? { resume } : {}),

        tools: [],
        mcpServers: { [SERVER]: pageTools(draft, makeTable) },
        strictMcpConfig: true,
        allowedTools: ALLOWED,
        // Refuses what isn't in allowedTools, without asking
        permissionMode: 'dontAsk',
        settingSources: [],
        skills: [],
        settings: {
            disableAllHooks: true,
            disableClaudeAiConnectors: true,
            disableBundledSkills: true,
            autoMemoryEnabled: false,
        },
        settingsDelivery: 'initialize',
        // Without this, Claude Code puts the file of an `@path` in the message, and runs a `/command`
        verbatimPrompts: true,
    };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Claude Code tells Claude the email address of the owner's account, and has no setting against it. What Claude
// writes is published, so the address is taken out of it, unless the owner wrote it in the message.
const withoutEmail = (text: string, email: string | null) =>
    email ? text.replace(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '(email address)') : text;

// What one start of Claude Code came to
interface Attempt {
    result: SDKResultMessage | null;
    error: string | null;
    sessionId: string | null;
    turns: number;
    limited: boolean;
    resetsAt: number | null;
    // The address to keep out of what is published
    email: string | null;
}

const NOTHING: Attempt = {
    result: null,
    error: null,
    sessionId: null,
    turns: 0,
    limited: false,
    resetsAt: null,
    email: null,
};

type Run = AsyncIterable<SDKMessage> & Pick<Query, 'accountInfo'>;

async function follow(run: Run, { message: asked, onProgress }: RunRequest, draft: Draft): Promise<Attempt> {
    const attempt = { ...NOTHING };
    const answers = new Set<string>();
    try {
        for await (const message of run) {
            if (message.type === 'system' && message.subtype === 'init') {
                attempt.sessionId = message.session_id;
                const others = message.tools.filter((name) => !ALLOWED.includes(name));
                if (others.length) throw new Error(`Stopped, as Claude was given other tools: ${others.join(', ')}`);
                // Before Claude's first answer. If this fails, so does the run.
                const { email } = await run.accountInfo();
                if (email && !asked.toLowerCase().includes(email.toLowerCase())) {
                    attempt.email = email;
                    draft.keepOut(email);
                }
            } else if (message.type === 'rate_limit_event') {
                const { status, resetsAt } = message.rate_limit_info;
                attempt.limited = status === 'rejected';
                attempt.resetsAt = resetsAt ?? null;
            } else if (message.type === 'assistant') {
                if (message.error === 'rate_limit') attempt.limited = true;
                answers.add(message.message.id);
                attempt.turns = answers.size;
                for (const block of message.message.content) {
                    if (block.type !== 'tool_use') continue;
                    const doing = DOING[block.name.replace(`mcp__${SERVER}__`, '')];
                    if (doing) onProgress?.(doing);
                }
            } else if (message.type === 'result') {
                attempt.result = message;
                attempt.turns = message.num_turns;
            }
        }
    } catch (error) {
        attempt.error = messageOf(error);
    }
    return attempt;
}

const cantResume = ({ result }: Attempt) =>
    result?.subtype === 'error_during_execution' && result.startup_failure_reason === 'resume_target_not_found';

// Why a run was ended from here
const TIME_UP = 'time up';
const STOPPED = 'stopped';

function outcomeOf({ result, error, limited, resetsAt, email }: Attempt, ended: unknown): Outcome {
    const failed = (reason: string): Outcome => ({
        outcome: 'failed',
        reason: withoutEmail(reason, email).slice(0, MAX_REASON_CHARACTERS),
    });
    if (result?.subtype === 'success' && !result.is_error) {
        return result.stop_reason === 'refusal' ? failed('Claude declined this request') : { outcome: 'done' };
    }
    if (result?.subtype === 'error_max_turns') return { outcome: 'out-of-turns' };
    if (ended === STOPPED) return { outcome: 'stopped' };
    if (ended === TIME_UP) return { outcome: 'out-of-time' };
    // Only when the run failed: with extra usage on, a plan that is used up doesn't stop it
    if (limited && result) {
        return { outcome: 'plan-limit', resetsAt: resetsAt ? new Date(resetsAt * 1000).toISOString() : null };
    }
    if (result?.subtype === 'success') return failed(result.result || 'Claude Code failed');
    return failed(result?.errors.join(' ') || error || 'Claude Code stopped without an answer');
}

export interface ClaudeRunner {
    // The Agent SDK's
    query: typeof query;
    settings: Settings;
    env: Env;
}

export function createClaudeRunner({ query, settings, env }: ClaudeRunner): Runner {
    return async (request): Promise<RunReport> => {
        const { message, page, sessionId, makeTable, signal } = request;
        const started = Date.now();
        const draft = createDraft(page);
        const abortController = new AbortController();
        const timer = setTimeout(() => abortController.abort(TIME_UP), settings.maxMinutes * 60_000);
        const stop = () => abortController.abort(STOPPED);
        signal?.addEventListener('abort', stop);
        if (signal?.aborted) stop();
        const start = (resume: string | null) => {
            const options = { ...lockedDown(settings, env, draft, resume, makeTable), abortController };
            return follow(query({ prompt: message, options }), request, draft);
        };
        let attempt: Attempt;
        try {
            mkdirSync(settings.folder, { recursive: true });
            attempt = await start(sessionId);
            if (sessionId && cantResume(attempt)) attempt = await start(null);
            else attempt.sessionId ??= sessionId;
        } catch (error) {
            attempt = { ...NOTHING, error: messageOf(error), sessionId };
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
        }
        const outcome = outcomeOf(attempt, abortController.signal.reason);
        const words = outcome.outcome === 'done' && attempt.result?.subtype === 'success' ? attempt.result.result : '';
        return {
            ...outcome,
            page: draft.changed(),
            sessionId: attempt.sessionId,
            text: withoutEmail(words, attempt.email),
            turns: attempt.turns,
            seconds: Math.round((Date.now() - started) / 1000),
        };
    };
}
