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

## M108 RAG en backend: closed 2026-12-09

## M109 Simplificación del control de permisos y reglas por expresiones: closed 2026-12-09

## M110 Tests y arreglos de pruebas completas
Goal: Pasar todos los niveles de pruebas de AGENTS.md §4 y el lint de punta a punta y arreglar los fallos que aparezcan, en el código o en las propias pruebas.
Done when: npm run test:unit, test:infrastructure, test:architecture, test:integration, test:browser y npm run lint pasan en verde en dev, sin pruebas desactivadas ni saltadas para lograrlo.
- [x] M110-T1 Add RWX on the system temp folder to the default directory rules of every project (2026-12-09)
- [x] M110-T2 Do not treat an absolute path whose top-level folder does not exist as a command path (sed/awk/grep scripts such as '/re/p') (2026-12-09)

