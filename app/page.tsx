import Link from 'next/link';
import { listGallery } from '@/lib/gallery.ts';
import { serverDB } from '@/lib/server.ts';
import site from '@/site.json';
import Day from './day';

// What is published changes without a new build
export const dynamic = 'force-dynamic';

export default async function Gallery() {
    const db = serverDB();
    const apps = db ? await listGallery(db) : [];
    return (
        <main>
            <h1>Apps</h1>
            <p className="quiet">{site.description}</p>
            {apps.length === 0 ? (
                <p>Nothing is published yet.</p>
            ) : (
                <ul className="gallery">
                    {apps.map(({ slug, title, line, date }) => (
                        <li key={slug}>
                            <div>
                                <h2><Link href={`/apps/${slug}`}>{title}</Link></h2>
                                <span className="quiet"><Day date={date} /></span>
                            </div>
                            <p>{line}</p>
                        </li>
                    ))}
                </ul>
            )}
        </main>
    );
}
