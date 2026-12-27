---
name: project-compact
description: Simplify ZeroChat project memory on explicit request, archiving closed milestones and curating decisions.
---

# Simplify project memory

Perform project memory housekeeping for the repository at the selected project root. Keep .zerochat/plan.md and .zerochat/log.md short, holding only what an agent must read before working (open work and decisions still in force), with the full history preserved verbatim in .zerochat/archive/.
Nothing is written until the user approves the proposal.
NOTE ON MODEL & REASONING: Curating .zerochat/log.md requires architectural judgment to separate active system invariants from superseded or routine entries. Ensure a capable frontier model with a medium or high reasoning level is selected before approving changes.

Follow these strict phases in order:

PHASE 1 - READ-ONLY INSPECTION:
Read and inspect without modifying anything: .zerochat/plan.md, .zerochat/log.md, .zerochat/state.md, and existing files in .zerochat/archive/ (including any existing `log_M<a>-M<b>.md` files). Count the closed milestones and all recorded decisions.

PHASE 2 - QUALITATIVE ANALYSIS & REVERSE-CHRONOLOGICAL SELECTION:
Do not perform a blind chronological cut. Evaluate relevance, current validity, and architectural impact:
1. In .zerochat/plan.md:
   - Keep active/pending milestones and the last 2 to 3 closed milestone headers intact.
   - Condense earlier closed milestones into a single comment line: `<!-- Hitos M1 a M<last_archived> archivados en .zerochat/archive/ -->`.
2. In .zerochat/log.md and .zerochat/archive/:
   - Full historical preservation without gaps: Check the highest milestone already archived in `.zerochat/archive/log_M*.md` (start at `M1` if none exists). Archive all decisions from the next unarchived milestone up to the last closed milestone (`M<first_unarchived>` to `M<last_closed>`) verbatim into `.zerochat/archive/log_M<first_unarchived>-M<last_closed>.md`. Never remove a decision from .zerochat/log.md unless its milestone is verbatim in an archive file under .zerochat/archive/. Decisions from any still-open milestone always stay in .zerochat/log.md.
   - Curate the active .zerochat/log.md reverse-chronologically (from newest milestone to oldest) by domain (providers/context, security/permissions/tokens, server/projects/network, storage/sync, agent loop/tools, runner/run mode):
     * Active architectural pillars (KEEP in .zerochat/log.md): Retain decisions that state current system invariants, security boundaries, cross-layer contracts, accepted risks, or negative decisions ("why not X"). Being implemented in code or covered by tests is NOT a reason to drop an invariant from .zerochat/log.md: code shows what exists today, whereas .zerochat/log.md preserves the invariant contract and why alternatives were rejected so future agents do not break or revert it.
     * Superseded/obsolete decisions (REMOVE from .zerochat/log.md): Newer decisions override older ones on the same mechanism. When a newer decision replaces, refines, or contradicts an older one, keep the newer truth and exclude the older one from .zerochat/log.md.
     * Trivial/routine decisions (REMOVE from .zerochat/log.md): Exclude milestone open/close notes, intermediate task steps superseded by the milestone's final state, test-suite pruning, internal refactors/complexity splits, and rules already stated verbatim in AGENTS.md (they remain preserved in .zerochat/archive/).
3. In .zerochat/state.md:
   - Verify that it strictly reflects the current active milestone and next task, staying well under 30 lines.

PHASE 3 - DETAILED PRESENTATION & MANDATORY USER APPROVAL (CRITICAL):
DO NOT modify, write, or touch any files in this turn! It is strictly prohibited to call write_file, edit tools, or modification commands before user approval.
Present a clear, transparent proposal to the user in this turn:
- A reminder that reviewing and curating .zerochat/log.md requires an appropriate model and medium/high reasoning level.
- The exact condensation comment and list of closed milestone headers to condense in .zerochat/plan.md.
- The archive file path (`.zerochat/archive/log_M<first_unarchived>-M<last_closed>.md`) and total decisions being archived verbatim.
- The itemized classification of decisions for active .zerochat/log.md:
  * Kept decisions grouped by domain (with their ID, text, why they remain active architectural pillars, and which older `Mn-Dm` entries they supersede).
  * Superseded decisions being removed (noting which newer decision replaced each).
  * A concise summary by milestone range of omitted routine/trivial entries (noting that they are safely stored verbatim in the archive).
- The exact proposed final text for .zerochat/log.md.
- Any proposed adjustments for .zerochat/state.md.
Stop and wait for explicit user approval before modifying any files (using the ask_user tool if available, or by ending your turn so the user can review and approve in chat).

PHASE 4 - APPLY CHANGES (ONLY AFTER APPROVAL):
In the next turn, once the user gives explicit confirmation:
1. Write the archive file `.zerochat/archive/log_M<first_unarchived>-M<last_closed>.md`.
   Verify the archive against the originals before removing anything. Never overwrite an existing archive. Skip archival if there are no new closed milestones.
2. Update .zerochat/log.md, .zerochat/plan.md, and .zerochat/state.md with the approved contents.
3. Report final line counts and byte sizes before and after compaction.
