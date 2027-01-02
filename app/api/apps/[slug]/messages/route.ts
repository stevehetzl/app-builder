import { sendMessage } from '@/lib/chat.ts';
import { getOwner } from '@/lib/owner.ts';
import { serverDB } from '@/lib/server.ts';

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
    return sendMessage(request, (await params).slug, { owner: await getOwner(), db: serverDB(), env: process.env });
}
