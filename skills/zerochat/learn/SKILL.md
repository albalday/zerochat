---
name: learn
description: Saves, updates, or removes durable user preferences and facts from this conversation in learned-instructions.md.
---

# learn

ZeroChat installs and updates this official skill automatically through its interactive server. Unattended runs use the local copy already installed by that server.

Use this skill only when the user explicitly asks to remember, update, or forget something from the current conversation for future chats.

## What to keep

- Durable personal preferences, communication style, recurring habits, and lasting user context that apply across projects.
- Do **not** save temporary task details, project-specific rules or state (those belong in `AGENTS.md` / `.zerochat/`), or secrets (passwords, tokens, API keys).

## How to update

1. Read the current learned instructions with `run_command`:

```sh
zerochat --learn
```

2. Merge the requested change into the existing list: keep concise bullet points, remove duplicates or contradictions, and stay within the **4096-character** limit.

3. Save the full updated text via stdin:

```sh
zerochat --learn - <<'EOF'
- Updated bullet points...
EOF
```

To clear all learned instructions, run `zerochat --learn ""`.

4. Reply briefly confirming what was added, updated, or removed.

Do not read or modify `global-instructions.md` or `format.md`.
