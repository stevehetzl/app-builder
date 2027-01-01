// The one check of who is asking. Every owner-only page, route and action calls it on the server.
import { cookies } from 'next/headers';
import { readAuthConfig } from './auth.ts';
import { readSession, SESSION_COOKIE } from './session.ts';

// The signed-in owner, or null for everyone else and while sign-in isn't set up
export async function getOwner(): Promise<{ login: string } | null> {
    const session = (await cookies()).get(SESSION_COOKIE)?.value;
    return readSession(session, readAuthConfig(process.env));
}
