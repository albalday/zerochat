# Plan

<!-- Hitos M1 a M121 archivados en .zerochat/archive/ -->

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad: closed 2026-12-26

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

## M125 Sincronización centralizada sin long-polls: closed 2026-12-27

## M126 Arranque de procesos con bytecode

Goal: Reducir el pico de RAM y el tiempo de arranque de los procesos hijos de ZeroChat.

Done when: Conversaciones, run-file y MCP reutilizan la caché de CPython y arrancan desde el fuente cuando no es usable.
- [x] M126-T1 Reuse cached backend bytecode for conversation, run-file and MCP subprocesses (2026-12-28)
- [x] M126-T2 Harden child bytecode bootstrap fallback and extensionless paths (2026-12-28)
