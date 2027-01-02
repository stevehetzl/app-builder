'use client';

import Link from 'next/link';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { MAX_LINE_CHARACTERS, publishedPart } from '@/lib/chat-state.ts';
import type { ChatState } from '@/lib/chat-state.ts';
import AppFrame from '../../app-frame';

export type Cleared = { cleared?: { rows: number; all: boolean } };
type Answer = { data: ChatState & Cleared } | { error: string };

interface PreviewProps {
    state: ChatState;
    working: boolean;
    // Asks for one of the gallery's actions
    change: (body: object) => Promise<Answer>;
}

// The app's versions, and what the owner does with them
export default function Preview({ state, working, change }: PreviewProps) {
    // Null for the newest, also when a newer one comes
    const [chosen, setChosen] = useState<number | null>(null);
    // The open dialog: to clear the rows, or to publish the version with this number. It keeps that version when a newer
    // one comes, so that only what the owner was asked about is published.
    const [asking, setAsking] = useState<number | 'clear' | null>(null);
    const [line, setLine] = useState('');
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');

    const { versions, status, publishedVersion, title, slug } = state;
    const version = versions.find(({ number }) => number === chosen) ?? versions[0];
    const partOf = (number: number) => publishedPart(state.messages, number);
    const toPublish = typeof asking === 'number' ? partOf(asking) : null;

    // A disabled button loses the focus. So the one that opened a dialog isn't while that is open, when it can't be
    // reached anyway, and the switch only ignores a second click.
    const waiting = working && !asking;

    function ask(what: number | 'clear') {
        setError('');
        setNotice('');
        setLine(state.line ?? '');
        setAsking(what);
    }

    async function act(body: object, done: (data: ChatState & Cleared) => string) {
        setError('');
        setNotice('');
        const answer = await change(body);
        if ('error' in answer) return setError(answer.error);
        setAsking(null);
        setNotice(done(answer.data));
    }

    const publish = (event: FormEvent) => {
        event.preventDefault();
        if (toPublish && line.trim()) void act({ action: 'publish', version: asking, line }, () => 'Published.');
    };
    const clear = (event: FormEvent) => {
        event.preventDefault();
        void act({ action: 'clear' }, ({ cleared }) => {
            const rows = `${cleared?.rows ?? 0} ${cleared?.rows === 1 ? 'row' : 'rows'} deleted.`;
            return cleared?.all === false ? `${rows} There are more: clear again.` : rows;
        });
    };
    const turn = (action: 'off' | 'on') =>
        !working &&
        void act({ action }, () =>
            action === 'off' ? 'Its own address can still show it for a minute.' : 'Its own address can take a minute.',
        );

    return (
        <section className="preview" aria-label="Preview">
            <div className="bar">
                {version ? (
                    <div className="grow">
                        <select
                            aria-label="Version"
                            value={version.number}
                            onChange={({ target }) => {
                                const number = Number(target.value);
                                setChosen(number === versions[0].number ? null : number);
                            }}
                        >
                            {versions.map(({ number }) => (
                                <option key={number} value={number}>
                                    Version {number}{status === 'published' && number === publishedVersion ? ' (public)' : ''}
                                </option>
                            ))}
                        </select>
                    </div>
                ) : (
                    <h2>Preview</h2>
                )}
                {version?.url && (
                    <a href={version.url} target="_blank" rel="noreferrer">
                        Open<span className="unseen"> in a new tab</span>
                    </a>
                )}
                {version && (
                    <button type="button" className="main" disabled={waiting || !partOf(version.number)} onClick={() => ask(version.number)}>
                        Publish…
                    </button>
                )}
            </div>
            {version && (
                <div className="bar public">
                    <p>
                        {status === 'published' ? (
                            <><Link href={`/apps/${slug}`}>Version {publishedVersion} is public</Link>. </>
                        ) : status === 'off' ? (
                            'Switched off. '
                        ) : (
                            'Only you can see this. '
                        )}
                        <span role="status">{notice}</span>
                        {!asking && <span className="error" role="alert">{error}</span>}
                    </p>
                    {publishedVersion !== null && (
                        <button type="button" aria-disabled={working} onClick={() => turn(status === 'off' ? 'on' : 'off')}>
                            Switch {status === 'off' ? 'on' : 'off'}
                        </button>
                    )}
                    <button type="button" disabled={waiting} onClick={() => ask('clear')}>Clear rows…</button>
                </div>
            )}
            {version?.url ? (
                <AppFrame url={version.url} title={`${title}, version ${version.number}`} />
            ) : (
                <p className="quiet empty">
                    {version ? 'APPS_ORIGIN isn’t set, so there is no preview.' : 'The app shows here once it’s built.'}
                </p>
            )}
            {toPublish && (
                <Dialog title={`Publish version ${asking}?`} close={() => setAsking(null)} submit={publish}>
                    <p>
                        Everyone will see this version and the chat up to it: {toPublish.length} messages, yours included. Later
                        messages stay private until you publish again.
                        {status === 'off' && ' This also switches the app on.'}
                    </p>
                    <label htmlFor="line">One line about the app, for the gallery</label>
                    <input
                        id="line"
                        value={line}
                        onChange={(event) => setLine(event.target.value)}
                        maxLength={MAX_LINE_CHARACTERS}
                        autoComplete="off"
                        required
                    />
                    <p className="error" role="alert">{error}</p>
                    <div className="row">
                        <button type="button" onClick={() => setAsking(null)}>Cancel</button>
                        <button type="submit" className="main" disabled={working || !line.trim()}>
                            {working ? 'Publishing…' : 'Publish'}
                        </button>
                    </div>
                </Dialog>
            )}
            {asking === 'clear' && (
                <Dialog title="Delete all rows?" close={() => setAsking(null)} submit={clear}>
                    <p>
                        This deletes every row in the tables of {title}. The public app and every version share them. It can’t
                        be undone.
                    </p>
                    <p className="error" role="alert">{error}</p>
                    <div className="row">
                        <button type="button" onClick={() => setAsking(null)}>Cancel</button>
                        <button type="submit" className="danger" disabled={working}>
                            {working ? 'Deleting…' : 'Delete all rows'}
                        </button>
                    </div>
                </Dialog>
            )}
        </section>
    );
}

interface DialogProps {
    title: string;
    close: () => void;
    submit: (event: FormEvent) => void;
    children: ReactNode;
}

// The browser's own dialog: it holds the focus, closes with Escape and gives the focus back
function Dialog({ title, close, submit, children }: DialogProps) {
    const dialog = useRef<HTMLDialogElement>(null);
    // Closed before it's taken out of the page, or the focus isn't given back
    useLayoutEffect(() => {
        const shown = dialog.current;
        shown?.showModal();
        return () => shown?.close();
    }, []);
    return (
        <dialog ref={dialog} aria-labelledby="dialog-title" onCancel={close}>
            <form onSubmit={submit}>
                <h2 id="dialog-title">{title}</h2>
                {children}
            </form>
        </dialog>
    );
}
