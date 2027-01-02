# Setup

The variables are in `.env.example`, each with a comment. The server's go in Vercel (Production), and in `.env.local` to run
it by hand.

## The worker on the mini

Claude runs on the owner's Mac mini, on their Claude plan. The worker there looks for messages in InvokeDB every 5 seconds,
builds one page at a time and sends it to the server. It only calls out. It needs:

- **Claude Code,** signed in on the owner's plan (`~/.local/bin/claude`, or `CLAUDE_PATH`).
- **`.env.worker`** in the repo's folder, with `INVOKEDB_BASE` and `INVOKEDB_API_KEY` (a read-write key for the tables
  `apps`, `versions`, `messages`, `jobs` and `worker` only, not the server's key), `BUILDER_URL` (the builder's address) and `WORKER_SECRET` (the same as the server's).
  `BUILDER_MODEL`, `BUILD_MAX_TURNS` and `BUILD_MAX_MINUTES` are optional.

Then, in the repo's folder on `main`:

```sh
npm ci
pm2 start ecosystem.config.cjs && pm2 save   # start it, also after a reboot
pm2 logs app-builder-worker                  # read it
pm2 restart app-builder-worker               # after a new version, or a change to .env.worker
pm2 stop app-builder-worker
```

A new version is `git pull`, `npm ci` and a restart. `npm run worker` runs it by hand; stop pm2's first, as there should be one.

Its log has a line when a message is started and one for how it ended, and never the message or the page.

- **A stop or restart** ends Claude's run and puts the message back in line.
- **After a crash** the message is taken again when its 3 minutes have passed. After 3 tries it fails, and the chat has a button
  to try again.
- **The mini is offline** in the chat when the worker hasn't checked in for 2 minutes. Messages wait, and can be cancelled.
- **At the plan's limit** the message waits until the limit resets, or half an hour if that time isn't known.

## The apps' tables

Claude asks for a table, the worker passes that on, and the server makes it with its own key (`lib/app-tables.ts`): `<slug>-<name>`
in the folder `app-<slug>`, at most 3 an app. The page's key can only read or add rows there, from `APPS_ORIGIN`, 5 requests a
second. It's public. The table `keys` has each app's keys; the last one is in use. Another set of tables, or other access, gets a
new key, and the old one works until you revoke it in InvokeDB (Account, API keys).

## Publishing

Under `/build/<slug>`, **Publish…** puts the chosen version in the gallery, with the chat up to it. Messages that got no answer are
left out. An older version can be published the same way; Claude still goes on from the newest one.

- **It's refused** when the page, the name, the line or that chat holds something shaped like a key (32 or more random-looking
  characters, or a known kind), other than the app's own keys. Ask Claude to take it out, or publish a version from before it.
- **Switched off,** the app leaves the gallery at once. Its own address can still show it for a minute, as Vercel keeps it that long.
- **Clear rows…** deletes every row in the app's tables, for good. It stops after a minute and says so if there are more.

The table `apps` needs the columns `line` and `published_at`: `npm run setup-tables` adds them.

## Limits

`MESSAGES_PER_DAY` on the server (30 in any 24 hours, all apps together; cancelled ones don't count), and `BUILD_MAX_TURNS`
(30) and `BUILD_MAX_MINUTES` (15) per message on the worker.
