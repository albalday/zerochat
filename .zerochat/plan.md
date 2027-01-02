# Plan

<!-- Hitos M1 a M121 archivados en .zerochat/archive/ -->

## M122 Navegación atrás en PWA móvil: closed 2026-12-26

## M123 Refactorizaciones de calidad: closed 2026-12-26

## M124 Auditoría de simplificación de ZeroChat: closed 2026-12-25

## M125 Sincronización centralizada sin long-polls: closed 2026-12-27

## M126 Arranque de procesos con bytecode: closed 2026-12-28

## M127 Soporte completo en Termux de Google Play: closed 2026-12-29

## M128 Simplificación de estados y flujos en JavaScript: closed 2026-12-30

## M129 Enlaces relativos del chat al visor de ficheros: closed 2026-12-31

## M130 Estado de normas por proyecto sin recomprobaciones: closed 2026-12-31

## M131 Un mensaje en espera en el compositor: closed 2026-12-31

## M132 Enlaces absolutos y file:// del proyecto al visor

Goal: Abrir ficheros del proyecto desde enlaces Markdown con ruta absoluta o `file:///` dentro de la carpeta de la conversación, además de las rutas relativas.
Done when: Las rutas absolutas y `file:///` bajo el proyecto de la conversación abren el visor, las rutas fuera del proyecto o con host remoto no se interceptan y los enlaces web conservan su navegación habitual.
- [x] M132-T1 Resolver rutas absolutas y `file:///` del proyecto en enlaces del chat y añadir pruebas unitarias y de navegador (2026-12-31)
- [x] M132-T2 Simplify message queue UI to Enter during generation (2027-01-01)
- [x] M132-T3 Restore queued message preview and cancellation with keyboard-only queueing (2027-01-01)
- [x] M132-T4 Enable cancellable timer waits in server and CLI turns and report exhausted command waits accurately (2027-01-01)
- [x] M132-T5 Fix I18n ReferenceError in run-node command wait limit error path (2027-01-01)
- [x] M132-T6 Propagar el idioma de la interfaz a los turnos del servidor (2027-01-01)
- [x] M132-T7 Preparar la versión 12.15.0 para dev, master y PyPI (2027-01-01)
- [x] M132-T8 Corregir regresiones de calidad posteriores a 12.13.0 (2027-01-02)
- [x] M132-T9 Preparar la versión 12.16.0 para dev, master y PyPI (2027-01-02)
- [x] M132-T10 Analizar flujos de información entre módulos y simplificar redundancias verificables (2027-01-02)
- [x] M132-T11 Configurar razonamiento por perfil y permitir temperatura del modelo (2027-01-02)
- [x] M132-T12 Preparar 12.17.0 y promover dev a master (2027-01-02)
- [x] M132-T13 Preservar reasoningEffort del chat en continuaciones CLI, cambios de sesión y revalidación de perfil (2027-01-02)
- [x] M132-T14 Retirar reasoning_explicit en run_mode, etiquetar avisos CLI y sincronizar agents-readme.md (2027-01-02)
- [x] M132-T15 Preparar 12.18.0 para dev, master y PyPI (2027-01-02)

