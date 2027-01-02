'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { MAX_TITLE_CHARACTERS } from '@/lib/chat-state.ts';
import { call } from './call';

export default function NewApp() {
    const router = useRouter();
    const [title, setTitle] = useState('');
    const [making, setMaking] = useState(false);
    const [error, setError] = useState('');

    async function make(event: FormEvent) {
        event.preventDefault();
        if (making || !title.trim()) return;
        setMaking(true);
        setError('');
        const answer = await call<{ slug: string }>('/api/apps', { title });
        if ('data' in answer) return router.push(`/build/${answer.data.slug}`);
        setError(answer.error);
        setMaking(false);
    }

    return (
        <form className="new-app" onSubmit={make}>
            <label htmlFor="title">New app</label>
            <div className="row">
                <input
                    id="title"
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    maxLength={MAX_TITLE_CHARACTERS}
                    placeholder="Its name"
                    autoComplete="off"
                />
                <button type="submit" className="main" disabled={making || !title.trim()}>
                    {making ? 'Starting…' : 'Start'}
                </button>
            </div>
            <p className="error" role="alert">{error}</p>
        </form>
    );
}
