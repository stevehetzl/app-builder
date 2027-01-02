// Asks our server, and gives its answer or what to tell the owner
export async function call<T>(path: string, body?: object): Promise<{ data: T } | { error: string }> {
    try {
        const response = await fetch(path, {
            method: body ? 'POST' : 'GET',
            headers: body ? { 'content-type': 'application/json' } : undefined,
            body: body && JSON.stringify(body),
            cache: 'no-store',
        });
        if (response.status === 401) return { error: 'You’re signed out. Sign in again, in another tab.' };
        const data = await response.json();
        return response.ok ? { data } : { error: String(data.error) };
    } catch {
        return { error: 'The server can’t be reached' };
    }
}
