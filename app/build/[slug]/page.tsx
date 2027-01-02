import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { readChat } from '@/lib/chat.ts';
import { getOwner } from '@/lib/owner.ts';
import { serverDB } from '@/lib/server.ts';
import Workbench from './workbench';

export const metadata: Metadata = { title: 'Build' };

export default async function BuildApp({ params }: { params: Promise<{ slug: string }> }) {
    if (!(await getOwner())) notFound();
    const db = serverDB();
    const state = db && (await readChat(db, (await params).slug, process.env));
    if (!state) notFound();
    return <Workbench key={state.slug} first={state} />;
}
