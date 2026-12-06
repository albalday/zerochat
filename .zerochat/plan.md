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

## M105 Simplificación del panel RAG
Goal: Simplificar el diálogo de Conocimiento (RAG) en dos vistas internas (lista de ramas con activación/acciones y vista de detalle/documentos de una rama), retirando los textos de ayuda redundantes en favor del manual.
Done when: El diálogo RAG funciona en dos vistas limpias sin duplicar ramas ni mostrar prosa redundante, la ayuda bilingüe refleja la nueva interfaz y pasan todas las pruebas aplicables.
- [x] M105-T1 Rediseñar el diálogo RAG en dos vistas (lista de ramas y detalle/documentos), limpiar estilos, claves i18n e iconos huérfanos y actualizar pruebas (2026-12-06)
- [x] M105-T2 Actualizar la ayuda bilingüe de RAG (help/rag.html y help/en/rag.html) con el nuevo panel y el matiz del modelo (2026-12-06)
- [ ] M105-T3 RAG 100% local: sacar activeRagBranchIds del entorno de proyecto del servidor (db.py, validador, tope, py/README) y guardar la selección de ramas por proyecto solo en el navegador; descartar ids sin rama en IndexedDB y quitar la rama borrada de todos los proyectos
- [x] M105-T4 Botón de proyecto de la cabecera deshabilitado (no clicable) sin conexión con el servidor local (2026-12-06)


