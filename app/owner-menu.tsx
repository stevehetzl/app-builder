import Link from 'next/link';
import { readAuthConfig } from '@/lib/auth.ts';
import { getOwner } from '@/lib/owner.ts';

// Sign-in for the owner, or who is signed in and a way out. Nothing while sign-in isn't set up.
export default async function OwnerMenu() {
    const owner = await getOwner();
    if (!readAuthConfig(process.env)) return null;
    // A plain link, as the route answers with a redirect to GitHub and must not be prefetched
    if (!owner) return <a href="/auth/github">Owner sign-in</a>;
    return (
        <form method="post" action="/auth/signout">
            <Link href="/build">Build</Link>
            <span className="quiet">{owner.login}</span>
            <button type="submit">Sign out</button>
        </form>
    );
}
