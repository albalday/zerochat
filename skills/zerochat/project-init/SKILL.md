---
name: project-init
description: Initialize ZeroChat project memory for a software or agent project, including AGENTS.md and .zerochat files.
---

# Initialize ZeroChat project mode

Use the requested software or agent mode. Ask which one if unspecified. Resolve resources relative to this SKILL.md. Read `memory.md` and inspect `task.py` before proposing changes. Copy the script unchanged after approval. If any required resource is unavailable, stop and explain. Preserve existing project data and never display secrets.

Initialize project mode for the directory at the selected project root. AGENTS.md is the single place for this project's shared agent rules. Work in this order:
1. Inspect without modifying anything: AGENTS.md; other agent instruction files (CLAUDE.md, GEMINI.md, .cursorrules, .cursor/rules/, .github/copilot-instructions.md, .windsurfrules); .zerochat/; .git/; README*; CONTRIBUTING*; docs/; names of .env* files only; any existing scripts or agent definitions.
2. Report briefly what already exists in the selected project root, including whether a local Git repository (.git) is present.
3. Propose the changes with their exact text and wait for the user's explicit approval (use the ask_user tool when available):
   - Local Git repository: if .git does not exist, offer to initialize a local Git repository (`git init`) and create or update `.gitignore` (ignoring `.env`, secrets, and local caches).
   - Without AGENTS.md: create it with a title and the memory section from `memory.md`. Do not invent project rules.
   - With AGENTS.md: add the memory section near the top, keeping its heading "## Project memory". Adapt it: if the project already keeps a plan or decision log, point to it and state how a task is marked done there, instead of creating .zerochat/plan.md or .zerochat/log.md. Do not repeat rules the file already states.
   - Other agent files: add one line pointing to AGENTS.md; in CLAUDE.md use the line `@AGENTS.md`, which imports it. Propose moving their own rules to AGENTS.md. Do not modify a file that says it must not be modified. If there are any, end the memory section with: "Other agent instruction files (<their names>) only point here. Add rules to this file, not to them."
   - Without a plan: ask the user for the project's purpose and its first milestone (goal, done-when criteria, first tasks); if the user has no milestone yet, use "M1 Project setup". Add the purpose to README.md, creating it if missing; README.md never holds plans, tasks or status.
   - Agent mode only: read and follow `agents-setup.md`.
   - Project memory (.zerochat/): create .zerochat/plan.md, .zerochat/log.md, and .zerochat/state.md from the templates below (unless the project already keeps them elsewhere), and .zerochat/task.py last (its existence marks project mode as initialized). Leave no <placeholders> in .zerochat/state.md or .zerochat/plan.md.
   Plans and logs grow, so they never go in AGENTS.md or the other agent files, which agents load in every session.
4. After approval, apply the changes with absolute paths under the selected project root: first Git (if approved), then AGENTS.md and any agent/config files, then .zerochat/plan.md, .zerochat/log.md, and .zerochat/state.md, and .zerochat/task.py last.
5. Finish by listing the files created or modified.

Plan template (.zerochat/plan.md)

```markdown
# Plan

## M1 <Milestone title>
Goal: <one line>
Done when: <acceptance criteria>
- [ ] M1-T1 <task>
```

Log template (.zerochat/log.md)

```markdown
# Decision log
```

State template (.zerochat/state.md)

```markdown
# Current state
- Milestone: M1 <title>
- Next task: M1-T1 <task>
- Last updated: YYYY-MM-DD
```
