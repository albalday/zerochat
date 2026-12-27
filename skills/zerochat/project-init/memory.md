## Project memory

Rules for agents go in this file; if details live in other docs, link them from here.

Every agent working in this repository keeps the project memory up to date:

- `.zerochat/state.md`: current milestone and next task. Read it before starting work. Keep it under 30 lines.
- `.zerochat/plan.md`: active milestones and their tasks, plus the last 2–3 closed milestone headers. Read the current milestone section before starting its next task.
- `.zerochat/log.md`: active architectural invariants and system truths, one line each. Read it before designing changes or touching a subsystem so you do not break active contracts.
- `.zerochat/archive/` (`M<n>.md` and `log_M<a>-M<b>.md`): plan sections of closed milestones and rotated decision logs. Search them; do not read them in full.

Use `python3 .zerochat/task.py` for daily updates instead of editing these files by hand:
- `python3 .zerochat/task.py status`: print `.zerochat/state.md`.
- `python3 .zerochat/task.py add-task M<n> "Short description"`: append the next numbered task to milestone `M<n>` before starting unscheduled work.
- `python3 .zerochat/task.py done <TASK_ID> [-d "Decision text"] [-n <NEXT_TASK>] [--drop "reason"]`: mark `<TASK_ID>` done (or dropped), optionally append a decision (`YYYY-MM-DD Mn-Dm ...`) to `.zerochat/log.md`, and update `.zerochat/state.md` (auto-detecting the next pending task if `-n` is omitted).
- `python3 .zerochat/task.py next <TASK>`: manually set the next task in `.zerochat/state.md`.

Only edit files by hand if Python is unavailable, and never rewrite .zerochat/plan.md or .zerochat/log.md as a whole (edit or append single lines: `- [ ] M2-T3 Short description` / `- [x] M2-T3 Short description (YYYY-MM-DD)` / `(dropped: reason)`). Never renumber or reuse an ID.

Right after finishing each task, before starting the next one, run `task.py done`. Omit `-d` by default: routine code changes, bugfixes, refactors, test updates, or opening/closing milestones do not go in .zerochat/log.md. Pass `-d` only when the task establishes a system invariant, a cross-layer or security contract, an explicitly accepted risk, or why an alternative was rejected ("why not X"); if it replaces an older decision, start with `Supersedes Mn-Dm: ...` (keep `Mn-Dm` until the next compaction).

Ask the user before closing a milestone or adding a new one. Every milestone has a Goal and a Done when line.
When the user confirms a milestone is closed: move its section from .zerochat/plan.md to `.zerochat/archive/M<n>.md` (move, never delete), leave `## M<n> Title: closed YYYY-MM-DD` in .zerochat/plan.md and update .zerochat/state.md.
Compact .zerochat/log.md and older closed milestone headers in .zerochat/plan.md only when asked by the user: archive closed-milestone decisions verbatim to `.zerochat/archive/log_M<a>-M<b>.md` before removing superseded or routine ones from .zerochat/log.md, and keep open-milestone decisions in .zerochat/log.md.
