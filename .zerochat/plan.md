# Plan

<!-- Hitos M1 a M90 archivados en .zerochat/archive/ -->

## M91 Adjuntos en el MCP de correo: closed 2026-11-25

## M92 Acciones durante un turno en marcha: closed 2026-11-25

## M93 Correcciones del navegador de agentes: closed 2026-11-25

## M94 Consolidación de la memoria privada de los agentes tras la compactación del 2026-11-25: closed 2026-11-26

## M95 Auditoría 10.48.1: closed 2026-11-26

## M96 Esquema único de agentes (.md), controlador y subagentes: closed 2026-11-26

## M97 Arreglos pequeños agentes: closed 2026-11-29

## M98 Auditoría 10.51.0: closed 2026-11-28

## M99 Validación 10.50.0..HEAD: closed 2026-11-28

## M100 Ajustes de 11.0.0: closed 2026-12-01

## M101 Mejoras en agentes: closed 2026-12-01

## M102 Panel de proyecto y subagentes con agentes externos: closed 2026-12-01

## M103 Perfiles de agentes CLI (agy-cli): agentes externos como perfiles: closed 2026-12-05

## M104 Simplificación de uso y código: closed 2026-12-05

## M105 Simplificación del panel RAG: closed 2026-12-06

## M106 Simplificación estructural (auditoría 11.21): closed 2026-12-06

## M107 Edición y borrado en el navegador de ficheros: closed 2026-12-06

## M108 RAG en backend
Goal: RAG propio en el backend (una base SQLite con FTS5 por rama) para el chat, el runner y los agentes CLI, manteniendo el RAG local del navegador cuando no hay backend; el usuario elige en el panel qué base usa.
Done when: con backend y «Servidor» elegido, el panel gestiona ramas en ~/zerochat/rag/ (subidas desde el navegador) y las herramientas Python buscan con FTS5 también en runner y agentes CLI; con «Navegador» o sin backend todo funciona como antes con su selección por proyecto solo en el navegador; documentación y ayuda ES/EN al día y pasan todos los niveles de AGENTS.md §4 y el lint.
- [x] M108-T1 RAG 100% local: sacar activeRagBranchIds del entorno de proyecto del servidor (db.py, validador, tope, py/README) y guardar la selección de ramas por proyecto solo en el navegador; descartar ids sin rama en IndexedDB y quitar la rama borrada de todos los proyectos (retoma M105-T3) (2026-12-06)
- [x] M108-T2 Extraer la interfaz de almacenamiento común del panel RAG (local IndexedDB) sin cambiar el comportamiento (2026-12-06)
- [x] M108-T3 RAG de servidor: una base SQLite por rama en ~/zerochat/rag/<branchId>.db (meta, documentos, fragmentos FTS5, imágenes), RPC de gestión y subida por partes de lo ya extraído (2026-12-06)
- [x] M108-T4 Herramientas RAG en Python (búsqueda FTS5, listar documentos, leer fragmento con vecinos, leer imagen) y selección de ramas por proyecto en el servidor (2026-12-06)
- [x] M108-T5 Adaptador del panel al backend: selector Navegador/Servidor y reparto de herramientas JS o Python según la base elegida (2026-12-06)
- [x] M108-T6 Documentación (architecture, py/README, js/README) y ayuda ES/EN del RAG de servidor (2026-12-06)

