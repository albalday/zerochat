# Current state
- Milestone: M108 RAG en backend
- Next task: M108-T26 Unificación de las 4 herramientas knowledge_* y resolución federada: reemplazar builtin RAG tools por knowledge-search|documents|read|image.tool.js (zerochat.html, sw.js, agent-core.js, test_html_sinks.js), omitir registro MCP de metadata.knowledge en js/mcp.js para evitar colisión en ToolRegistry, despacho local/servidor/mezcla (RRF en búsqueda, documentId en read/image) y prompt de sistema único en js/rag-service.js y js/chat-engine.js con pruebas de mezcla y bordes N/N+1 (ver docs/M108-rag-unificado.md)
- Last closed: M107 (2026-12-06)
- Last updated: 2026-12-08
