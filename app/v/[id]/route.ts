import { serveVersion } from '@/lib/apps-site.ts';
import { serverBlob, serverDB } from '@/lib/server.ts';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
    return serveVersion(request, (await params).id, { db: serverDB(), blob: serverBlob, env: process.env });
}
