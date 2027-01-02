'use client';

export default function BuildError({ retry }: { retry: () => void }) {
    return (
        <main>
            <p role="alert">This can’t be loaded right now.</p>
            <button type="button" onClick={() => retry()}>Try again</button>
        </main>
    );
}
