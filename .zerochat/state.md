# Current state
- Milestone: M125 Sincronización centralizada sin long-polls
- Next task: M125-T18 Reforzar integridad de blobs, rendimiento en runner y paridad de contratos en js/storage.js: verificar SHA-256 y coherencia bytes/dataUrl en saveBlob (marcando syncedBlobIds tras persistir), calcular messageFingerprint sin serializar dataUrl ni consultar blobs/has desde el runner, extraer MIME de dataUrl en externalizeInlineImages, preservar campos extra y valores falsy en mensajes, limpiar remoteConversationList en clearAllStorage y comprobar en test_backend_hygiene.js la paridad de MAX_BLOB_SIZE, MAX_BLOB_IDS_PER_CHECK y BLOB_ID_PATTERN con py/storage/db.py
- Last closed: M121 (2026-12-24), M124 (2026-12-25), M122 (2026-12-26), M123 (2026-12-26)
- Last updated: 2026-12-26
