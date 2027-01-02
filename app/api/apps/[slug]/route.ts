import { getChat } from '@/lib/chat.ts';
import { getOwner } from '@/lib/owner.ts';
import { serverDB } from '@/lib/server.ts';

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
    return getChat(request, (await params).slug, { owner: await getOwner(), db: serverDB(), env: process.env });
}
