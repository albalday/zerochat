# Current state
- Milestone: M123 Refactorizaciones de calidad
- Next task: M123-T18 Optimizar SQLite del latido y open_storage: filtrar en SQL las ejecuciones no completadas y consultar completa solo focus_conversation_id en py/run_mode/launcher.py y py/storage/db.py, cachear server_id en memoria, evitar BEGIN IMMEDIATE sin huérfanos en delete_orphan_run_states y omitir chmod/PRAGMA journal_mode=WAL repetidos con la base ya inicializada
- Last closed: M121 (2026-12-24), M124 (2026-12-25), M122 (2026-12-26)
- Last updated: 2026-12-26
