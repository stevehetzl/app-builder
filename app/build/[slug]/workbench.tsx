'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { MAX_PROMPT_CHARACTERS } from '@/lib/chat-state.ts';
import type { ChatMessage, ChatState } from '@/lib/chat-state.ts';
import { call } from '../call';

// How often to ask how it's going: while Claude has a message, and otherwise, for the mini's state
const BUSY_MS = 3000;
const IDLE_MS = 30_000;

// What a screen reader is told when the chat went from `before` to `after`
function newsOf(before: ChatState, after: ChatState): string {
    if (after.version && after.version.number !== before.version?.number) {
        return `Version ${after.version.number} is ready`;
    }
    const last = after.messages.at(-1);
    if (!last || !before.busy || after.busy) return '';
    return last.author === 'claude' ? 'Claude answered' : last.state === 'failed' ? 'Claude couldn’t finish' : '';
}

export default function Workbench({ first }: { first: ChatState }) {
    const [state, setState] = useState(first);
    const [news, setNews] = useState('');
    // Of what the owner did last, and of the last look at the chat, which clears only its own
    const [error, setError] = useState('');
    const [lookError, setLookError] = useState('');
    const [text, setText] = useState('');
    const [working, setWorking] = useState(false);
    const shown = useRef(first);
    // Counts what the owner did, so that an older look at the chat never replaces a newer one
    const actions = useRef(0);
    // The id goes with the text: trying the same message again doesn't send it twice
    const draft = useRef({ id: '', text: '' });
    const log = useRef<HTMLDivElement>(null);

    const show = useCallback((next: ChatState) => {
        const said = newsOf(shown.current, next);
        if (said) setNews(said);
        shown.current = next;
        setState(next);
    }, []);

    const path = `/api/apps/${encodeURIComponent(first.slug)}`;

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout>;
        let over = false;
        async function look() {
            clearTimeout(timer);
            if (document.hidden) return;
            const action = actions.current;
            const answer = await call<ChatState>(path);
            if (over) return;
            if (action === actions.current) {
                if ('data' in answer) show(answer.data);
                setLookError('error' in answer ? answer.error : '');
            }
            plan();
        }
        function plan() {
            clearTimeout(timer);
            timer = setTimeout(look, shown.current.busy ? BUSY_MS : IDLE_MS);
        }
        plan();
        document.addEventListener('visibilitychange', look);
        return () => {
            over = true;
            clearTimeout(timer);
            document.removeEventListener('visibilitychange', look);
        };
        // A new message or an answer changes how often to look
    }, [path, show, state.busy]);

    const last = state.messages.at(-1);
    useEffect(() => {
        log.current?.scrollTo({ top: log.current.scrollHeight });
    }, [last?.id, last?.state]);

    async function act(where: string, body: object): Promise<boolean> {
        actions.current++;
        setWorking(true);
        setError('');
        setNews('');
        const answer = await call<ChatState>(path + where, body);
        actions.current++;
        setWorking(false);
        if ('data' in answer) show(answer.data);
        else setError(answer.error);
        return 'data' in answer;
    }

    const canSend = !working && !state.busy && text.trim() !== '';

    async function send(event?: FormEvent) {
        event?.preventDefault();
        if (!canSend) return;
        if (draft.current.text !== text) draft.current = { id: crypto.randomUUID(), text };
        const sent = draft.current;
        if (await act('/messages', sent)) {
            // Unless the owner typed on meanwhile
            setText((now) => (now === sent.text ? '' : now));
            draft.current = { id: '', text: '' };
        }
    }

    function onKeyDown(event: KeyboardEvent) {
        // On a phone, Enter is a new line
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
        if (!matchMedia('(pointer: fine)').matches) return;
        event.preventDefault();
        void send();
    }

    const { version } = state;
    return (
        <main className="workbench">
            <section className="chat" aria-label="Chat">
                <div className="bar">
                    <Link href="/build" aria-label="All your apps">←</Link>
                    <h1>{state.title}</h1>
                </div>
                <div className="log" ref={log} tabIndex={0} role="group" aria-label="Messages">
                    {state.messages.length === 0 && <p className="quiet">Say what the app should do.</p>}
                    {state.messages.map((message) => (
                        <Entry
                            key={message.id}
                            message={message}
                            online={state.online}
                            working={working}
                            // Only the last message can be taken back or sent again
                            act={message === last ? (action) => void act('/job', { id: message.id, action }) : null}
                        />
                    ))}
                </div>
                <form className="composer" onSubmit={send}>
                    {!state.online && (
                        <p className="offline">The mini is offline. What you send waits until it’s back.</p>
                    )}
                    <p className="error" role="alert">{error || lookError}</p>
                    <label htmlFor="message" className="unseen">Message</label>
                    <textarea
                        id="message"
                        rows={3}
                        value={text}
                        onChange={(event) => setText(event.target.value)}
                        onKeyDown={onKeyDown}
                        maxLength={MAX_PROMPT_CHARACTERS}
                        placeholder={state.messages.length === 0 ? 'A poll about…' : 'What to change'}
                    />
                    <button type="submit" className="main" disabled={!canSend}>Send</button>
                </form>
                <p className="unseen" role="status">{news}</p>
            </section>
            <section className="preview" aria-label="Preview">
                <div className="bar">
                    <h2>{version ? `Version ${version.number}` : 'Preview'}</h2>
                    {version?.url && (
                        <a href={version.url} target="_blank" rel="noreferrer">
                            Open<span className="unseen"> in a new tab</span>
                        </a>
                    )}
                </div>
                {version?.url ? (
                    // Another site, so the app can't reach this page. Here it also can't navigate away.
                    <iframe
                        key={version.url}
                        src={version.url}
                        title={`${state.title}, version ${version.number}`}
                        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox"
                    />
                ) : (
                    <p className="quiet empty">
                        {version ? 'APPS_ORIGIN isn’t set, so there is no preview.' : 'The app shows here once it’s built.'}
                    </p>
                )}
            </section>
        </main>
    );
}

interface EntryProps {
    message: ChatMessage;
    online: boolean;
    working: boolean;
    act: ((action: 'cancel' | 'retry') => void) | null;
}

function Entry({ message, online, working, act }: EntryProps) {
    const { author, text, state, version, seconds, turns } = message;
    const facts = [
        version !== null && `Version ${version}`,
        seconds !== null && `${seconds} s`,
        turns !== null && `${turns} ${turns === 1 ? 'turn' : 'turns'}`,
    ].filter(Boolean);
    return (
        <article className={author}>
            <h3 className="unseen">{author === 'owner' ? 'You' : 'Claude'}</h3>
            <p className="text">{text}</p>
            {author === 'claude' && facts.length > 0 && <p className="quiet facts">{facts.join(' · ')}</p>}
            {state && (
                <div className={`state ${state}`}>
                    <span>
                        <Doing message={message} online={online} />
                    </span>
                    {act && state === 'waiting' && (
                        <button type="button" disabled={working} onClick={() => act('cancel')}>Cancel</button>
                    )}
                    {act && state !== 'waiting' && state !== 'running' && (
                        <button type="button" disabled={working} onClick={() => act('retry')}>Try again</button>
                    )}
                </div>
            )}
        </article>
    );
}

function Doing({ message: { state, note, waitsUntil }, online }: { message: ChatMessage; online: boolean }) {
    if (state === 'running') return online ? `${note ?? 'Claude is thinking'}…` : 'The mini stopped. It goes on when it’s back.';
    if (state === 'failed') return `Failed: ${note ?? 'it’s not known why'}`;
    if (state === 'cancelled') return 'Cancelled';
    if (state === 'unsent') return 'This didn’t reach the mini';
    if (!waitsUntil) return online ? 'Waiting for its turn…' : 'Waiting for the mini';
    const time = new Date(waitsUntil).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    // The server's time zone is another one than the browser's
    return (
        <>
            Your Claude plan’s limit is reached. This goes on by itself at{' '}
            <time dateTime={waitsUntil} suppressHydrationWarning>{time}</time>.
        </>
    );
}
