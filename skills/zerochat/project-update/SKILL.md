---
name: project-update
description: Update ZeroChat project rules, the task helper and optional agent run-files while preserving project customizations.
---

# Update ZeroChat project rules

Use the official resources in `../project-init/` relative to this SKILL.md. Read `memory.md` and compare `task.py` with the project copy. For agent projects also read `agents-setup.md`, `agents-readme.md` and `template.md` there. Stop if a required resource cannot be read. Copy the script and agent reference unchanged when approved.

Update the ZeroChat project rules of the repository at the selected project root to the current versions, keeping everything that is specific to this project. Nothing is written until the user approves the proposal.

Follow these phases in order:

PHASE 1 - READ-ONLY INSPECTION:
Read without modifying anything: AGENTS.md, .zerochat/task.py, and whether an `agents/` directory exists. If it exists, also read `agents/README.md`, `agents/template.md`, every other `agents/*.md` and any older `agents/*.json` run-file.

PHASE 2 - PROPOSAL (show the exact changes and wait for the user's explicit approval; use the ask_user tool when available):
1. .zerochat/task.py: replace it with the current helper script if it differs. It is generic: it holds nothing specific to the project.
2. AGENTS.md: replace only the standard "## Project memory" section with the section in `memory.md` (add it if it is missing). Keep every other section, rule and wording of the project exactly as it is, and never move plans or logs into AGENTS.md.
3. Only if `agents/` exists (an agent project):
   - `agents/README.md`: replace it with the contents of `agents-readme.md` (create it if it is missing). It is generic: project-specific agent rules go in AGENTS.md or in each run-file.
   - AGENTS.md: if it still carries the ZeroChat run contract (the `--run-file` format and header keys, the controller tools, exit codes, the credential and browser rules or the agent conventions now in `agents/README.md`), remove that copy and leave in its "## Agents" section (add it after the memory section if missing) the project's own agent rules and the reference line from `agents-setup.md`.
   - Bring `agents/template.md` to the current `template.md` (an older `agents/template.json` becomes `agents/template.md`), keeping the project's own values (set and role names, profile, prompts and limits).
   - The other `agents/*.md` and any older `agents/*.json`: update only what describes the ZeroChat run contract (the Markdown run-file with its header keys and its `<!-- system -->` and `<!-- prompt -->` sections, which replace a JSON run-file and its `watchAgents`; the controller tools and how results are read; exit codes and CLI output) to match `agents/README.md`. Keep each agent's role, steps, outputs, file conventions and any other project-specific instruction untouched.
4. Only if `agents/` does not exist: ask the user whether this project should also run ZeroChat agents. Only if they say yes, add the agent system by following `../project-init/agents-setup.md` without creating any agent yet.
If a file needs no change, say so instead of rewriting it. Do not create agents, plans or milestones beyond the agent system milestone of step 4.

PHASE 3 - APPLY (only after approval):
Apply the approved changes with absolute paths under the selected project root, .zerochat/task.py last, and finish by listing the files modified.
