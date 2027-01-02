import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { factsOf } from '@/lib/chat-state.ts';
import { readPublished } from '@/lib/gallery.ts';
import { serverDB } from '@/lib/server.ts';
import AppFrame from '../../app-frame';
import Day from '../../day';

type Props = { params: Promise<{ slug: string }> };

// Once for each request, for the page and its title
const read = cache(async (slug: string) => {
    const db = serverDB();
    return db && readPublished(db, slug, process.env);
});

export async function generateMetadata({ params }: Props): Promise<Metadata> {
    const app = await read((await params).slug);
    return app ? { title: app.title, description: app.line } : {};
}

export default async function PublishedApp({ params }: Props) {
    const app = await read((await params).slug);
    if (!app) notFound();
    return (
        <main className="workbench shown">
            <section className="preview" aria-label="App">
                <div className="bar">
                    <h1>{app.title}</h1>
                    {app.url && (
                        <a href={app.url} target="_blank" rel="noreferrer">
                            Open<span className="unseen"> {app.title} in a new tab</span>
                        </a>
                    )}
                </div>
                {app.url ? (
                    <AppFrame url={app.url} title={app.title} />
                ) : (
                    <p className="quiet empty">The app can’t be shown right now.</p>
                )}
            </section>
            <section className="chat" aria-label="Chat">
                <div className="bar">
                    <h2>How it was built</h2>
                </div>
                <div className="log" tabIndex={0} role="group" aria-label="Messages">
                    <p className="about">{app.line} <span className="quiet"><Day date={app.date} /></span></p>
                    {/* No ids here: a message's id is the address of an unpublished version's page */}
                    {app.messages.map((message, index) => (
                        <article key={index} className={message.author}>
                            <h3 className="unseen">{message.author === 'owner' ? 'Owner' : 'Claude'}</h3>
                            <p className="text">{message.text}</p>
                            {message.author === 'claude' && <p className="quiet facts">{factsOf(message)}</p>}
                        </article>
                    ))}
                </div>
            </section>
        </main>
    );
}
