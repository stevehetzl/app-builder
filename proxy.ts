// Runs before every request, files in public/ and _next/ included, so it has no `matcher`
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { guardAppsHost } from '@/lib/apps-site.ts';

export function proxy(request: NextRequest): Response {
    return guardAppsHost(request, process.env) ?? NextResponse.next();
}
