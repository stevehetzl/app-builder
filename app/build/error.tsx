'use client';

export default function BuildError({ reset }: { reset: () => void }) {
    return (
        <main>
            <p role="alert">This can’t be loaded right now.</p>
            <button type="button" onClick={reset}>Try again</button>
        </main>
    );
}
