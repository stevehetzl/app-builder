// A built app in a page of ours. It's on another site, so it can't reach this page, and here it also can't
// navigate away.
export default function AppFrame({ url, title }: { url: string; title: string }) {
    return (
        <iframe
            key={url}
            src={url}
            title={title}
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox"
        />
    );
}
