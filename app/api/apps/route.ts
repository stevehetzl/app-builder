import { startApp } from '@/lib/chat.ts';
import { getOwner } from '@/lib/owner.ts';
import { serverDB } from '@/lib/server.ts';

export async function POST(request: Request): Promise<Response> {
    return startApp(request, { owner: await getOwner(), db: serverDB(), env: process.env });
}
