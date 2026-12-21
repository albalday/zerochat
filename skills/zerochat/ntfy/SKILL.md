---
name: ntfy
description: Sends push notifications to the user through ZeroChat's configured ntfy endpoint.
---

# ntfy

ZeroChat installs and updates this official skill automatically through its interactive server. Unattended runs use the local copy already installed by that server.

Send a notification with `run_command`:

```sh
zerochat --notify "Short message" --notify-title "Short title"
```

Optional arguments:

- `--notify-priority min|low|default|high|urgent`
- `--notify-click "https://example.com"`
- `--notify -` reads the message from stdin.

Use `high` or `urgent` only for real incidents. Do not inspect or expose the ntfy URL or token.

Periodic agents with `notify: attention` or `notify: always` send their final notification automatically. Use this skill for explicit mid-task updates. A final `NO_REPLY` suppresses notification when a periodic run has nothing new.
