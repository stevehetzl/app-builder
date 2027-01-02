import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getOwner } from '@/lib/owner.ts';
import { serverDB } from '@/lib/server.ts';
import { listApps } from '@/lib/store.ts';
import NewApp from './new-app';

export const metadata: Metadata = { title: 'Build' };

const STATUS = { draft: 'Draft', published: 'Published', off: 'Switched off' };

export default async function Build() {
    if (!(await getOwner())) notFound();
    const db = serverDB();
    if (!db) return <main><p>InvokeDB isn’t set up.</p></main>;
    const apps = await listApps(db);
    return (
        <main>
            <h1>Your apps</h1>
            <NewApp />
            {apps.length === 0 ? (
                <p className="quiet">None yet. Name one to start.</p>
            ) : (
                <ul className="apps">
                    {apps.map((app) => (
                        <li key={app.slug}>
                            <Link href={`/build/${app.slug}`}>{app.title}</Link>
                            <span className="quiet">{STATUS[app.status]}</span>
                        </li>
                    ))}
                </ul>
            )}
        </main>
    );
}
