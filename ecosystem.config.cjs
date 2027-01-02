// pm2's entry for the worker on the Mac mini (docs/setup.md)
module.exports = {
    apps: [
        {
            name: 'app-builder-worker',
            script: 'scripts/worker.mjs',
            cwd: __dirname,
            node_args: '--env-file-if-exists=.env.worker',
            autorestart: true,
            // A stop ends Claude's run and puts the message back in line. If that takes longer, it's cut off,
            // and the message is taken again about 3 minutes later.
            kill_timeout: 30_000,
            restart_delay: 5000,
        },
    ],
};
