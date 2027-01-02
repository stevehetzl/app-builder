import { changeGallery } from '@/lib/gallery.ts';
import { getOwner } from '@/lib/owner.ts';
import { serverBlob, serverDB } from '@/lib/server.ts';

// Clearing an app's rows is many calls to InvokeDB, one after the other
export const maxDuration = 90;

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
    const asker = { owner: await getOwner(), db: serverDB(), blob: serverBlob, env: process.env };
    return changeGallery(request, (await params).slug, asker);
}
