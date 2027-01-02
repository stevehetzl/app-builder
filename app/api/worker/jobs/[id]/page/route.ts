import { serverBlob, serverDB } from '@/lib/server.ts';
import { giveWorkerPage, takeWorkerPage } from '@/lib/worker-api.ts';

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params): Promise<Response> {
    return giveWorkerPage(request, (await params).id, { db: serverDB(), blob: serverBlob, env: process.env });
}

export async function PUT(request: Request, { params }: Params): Promise<Response> {
    return takeWorkerPage(request, (await params).id, { db: serverDB(), blob: serverBlob, env: process.env });
}
