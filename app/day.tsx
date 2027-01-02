// A day, the same for everyone wherever they are
const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export default function Day({ date }: { date: string }) {
    return <time dateTime={date}>{format.format(new Date(date))}</time>;
}
