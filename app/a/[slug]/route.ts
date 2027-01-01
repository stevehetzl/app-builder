import { serveApp } from '@/lib/apps-site.ts';
import { serverBlob, serverDB } from '@/lib/server.ts';

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
    return serveApp(request, (await params).slug, { db: serverDB(), blob: serverBlob, env: process.env });
}
