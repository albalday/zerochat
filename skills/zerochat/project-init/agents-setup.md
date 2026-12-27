# Add agent support

Read `agents-readme.md` and `template.md` next to this file before proposing changes.

- AGENTS.md: add a short "## Agents" section after the memory section, with placeholders for the user to define what the agent system does and its output and notification conventions, ending with this line: "The ZeroChat run contract, the credential and browser rules and the conventions of this project's agents are in `agents/README.md`: read it before creating, changing or launching an agent." The run contract never goes in AGENTS.md, which agents load in every session.
- `agents/README.md`: create it with exactly the contents of `agents-readme.md`, without translating or adapting it (ZeroChat replaces it as a whole when it updates the rules).
- `agents/template.md` from `template.md`. Omit conversation_id for a fresh conversation per run. Add `controller: true` only for a controller.
- Milestone: propose one (the first, if the plan has none) for defining and testing the agent system, and invite the user to define the objective and first agent(s) interactively right after setup.
