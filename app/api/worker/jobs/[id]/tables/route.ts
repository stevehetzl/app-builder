import { serverDB } from '@/lib/server.ts';
import { giveWorkerTable } from '@/lib/worker-api.ts';

// Several calls to InvokeDB, one after the other
export const maxDuration = 90;

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params): Promise<Response> {
    return giveWorkerTable(request, (await params).id, { db: serverDB(), env: process.env });
}
