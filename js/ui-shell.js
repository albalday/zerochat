/**
 * Módulo UI Shell para ZeroChat: altura de viewport adaptativa (teclado virtual, orientación y
 * redimensionamiento), hueco de la barra de desplazamiento del chat, cierre de diálogos al pulsar
 * fuera en navegadores sin `closedby`, e instalación PWA / ciclo de actualización del Service Worker.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'), require('./i18n.js'), require('./ui-dialogs.js'));
  } else {
    root.ChatUIShell = factory(root.ChatUtils, root.ChatI18n, root.ChatDialogs);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils, I18n, Dialogs) {
  'use strict';

  const { t } = I18n;
  const listeners = Utils.createListenerGroup();
  const { listen, onDispose } = listeners;

  function updateViewportHeight() {
    const height = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-height', `${height}px`);
  }

  // El hueco de la barra (fijo por scrollbar-gutter, 0 si la barra flota) se descuenta del margen derecho
  // del chat para que los mensajes acaben en el mismo borde que el compositor; con el zoom puede cambiar.
  function updateScrollbarWidth(messagesList) {
    messagesList.style.setProperty('--scrollbar-width', `${messagesList.offsetWidth - messagesList.clientWidth}px`);
  }

  function setupViewportListeners(elements) {
    const triggerChange = () => {
      updateViewportHeight();
      updateScrollbarWidth(elements.messagesList);
    };
    updateViewportHeight();
    updateScrollbarWidth(elements.messagesList);

    if (window.visualViewport) {
      listen(window.visualViewport, 'resize', triggerChange);
      listen(window.visualViewport, 'scroll', triggerChange);
    }
    listen(window, 'resize', triggerChange);
    // Un solo par de temporizadores de orientación y uno de foco vivos: cada evento sustituye a los anteriores.
    let orientationTimers = [];
    listen(window, 'orientationchange', () => {
      orientationTimers.forEach(clearTimeout);
      orientationTimers = [setTimeout(triggerChange, 100), setTimeout(triggerChange, 300)];
    });
    onDispose(() => orientationTimers.forEach(clearTimeout));

    let focusTimeout = null;
    listen(elements.userInput, 'focus', () => {
      clearTimeout(focusTimeout);
      focusTimeout = setTimeout(() => {
        triggerChange();
        elements.userInput.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }, 150);
    });
    onDispose(() => clearTimeout(focusTimeout));
  }

  function setupLightDismissDialogs(onDismissProfiles) {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    document.querySelectorAll('dialog[closedby="any"]:not(#notice-dialog)').forEach(dialog => {
      listen(dialog, 'click', event => {
        if (event.target !== dialog) return;
        if (dialog.id === 'profiles-dialog') onDismissProfiles();
        else dialog.close();
      });
    });
  }

  function setupPasswordVisibilityToggle() {
    listen(document, 'click', event => {
      const button = event.target.closest('.btn-toggle-visibility');
      const input = button?.closest('.input-password-wrapper')?.querySelector('input');
      if (!input) return;
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      button.setAttribute('aria-pressed', String(reveal));
    });
  }

  // --- Instalación PWA (solo desde el menú del navegador) y ciclo de actualización del Service Worker ---

  function handleBeforeInstallPrompt(event) {
    // Suprime la sugerencia automática, también al abrir desde Ayuda.
    // El manifiesto permite seguir instalando desde el menú del navegador.
    event.preventDefault();
  }

  window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

  let serviceWorkerUpdatePrompt = null;
  let promptedWaitingWorker = null;

  /** Activa el Service Worker en espera y recarga cuando toma el control de la página. */
  function activateWaitingWorker(registration) {
    const waiting = registration.waiting;
    if (!waiting) {
      location.reload();
      return;
    }
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    waiting.postMessage({ type: 'zerochat-skip-waiting' });
  }

  /** Con «Más tarde» la versión nueva sigue en espera y la pestaña conserva entera la que tiene. */
  function promptServiceWorkerUpdate(registration) {
    const waiting = registration.waiting || null;
    if (serviceWorkerUpdatePrompt && waiting === promptedWaitingWorker) {
      return serviceWorkerUpdatePrompt;
    }
    promptedWaitingWorker = waiting;
    serviceWorkerUpdatePrompt = (async () => {
      const accepted = await Dialogs.confirm(t('pwa_update_available'), {
        type: 'info', title: t('pwa_update_title'), acceptText: t('pwa_update_reload'), cancelText: t('pwa_update_later')
      });
      if (accepted) activateWaitingWorker(registration);
      return accepted;
    })();
    return serviceWorkerUpdatePrompt;
  }

  /** Registra el Service Worker; devuelve true si el usuario eligió recargar para actualizar. */
  async function mountServiceWorker() {
    if (!('serviceWorker' in navigator) || !['http:', 'https:'].includes(location.protocol)) return false;
    if (document.readyState !== 'complete') {
      await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
    }
    const isSettled = w => ['installed', 'activated', 'redundant'].includes(w.state);
    try {
      const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) promptServiceWorkerUpdate(registration);
        });
      });
      if (registration.waiting) return await promptServiceWorkerUpdate(registration);
      await registration.update().catch(() => { /* sin red se sigue con la versión instalada */ });
      const worker = registration.installing;
      if (worker && !isSettled(worker)) {
        await new Promise(resolve => worker.addEventListener('statechange', () => { if (isSettled(worker)) resolve(); }));
      }
      if (registration.waiting || (worker?.state === 'installed' && navigator.serviceWorker.controller)) {
        return await promptServiceWorkerUpdate(registration);
      }
      return await (serviceWorkerUpdatePrompt || false);
    } catch (_) {
      return false;
    }
  }

  const BACK_GUARD_STATE = Object.freeze({ zerochatBackGuard: true });

  function isStandalonePwa() {
    return Boolean(
      (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches)
      || window.navigator?.standalone === true
    );
  }

  function hasBackGuard() {
    return Boolean(window.history.state && window.history.state.zerochatBackGuard === true);
  }

  /**
   * En PWA instalada o en móvil, evita que una pulsación accidental de «Atrás» cierre la app:
   * arma una entrada de historial al primer gesto del usuario (requisito de Chrome Android),
   * deshace primero diálogos, barra lateral móvil y conversación anterior, y por último pide
   * confirmación antes de salir (pulsar «Quedarse» re-arma la guarda con gesto real).
   */
  function setupBackNavigation({ isMobile, onDismissProfiles, onDismissSettings, onDismissSidebar, onNavigatePreviousSession }) {
    let exitPromptPending = false;
    const shouldHandleBack = () => isStandalonePwa() || isMobile();

    const armBackGuard = () => {
      if (!shouldHandleBack() || exitPromptPending || hasBackGuard()) return;
      window.history.pushState(BACK_GUARD_STATE, '');
    };

    if (navigator.userActivation?.hasBeenActive) armBackGuard();
    listen(document, 'pointerdown', armBackGuard, { capture: true, passive: true });
    listen(document, 'keydown', armBackGuard, { capture: true, passive: true });

    listen(window, 'popstate', async () => {
      if (!shouldHandleBack() || hasBackGuard() || exitPromptPending) return;

      const openDialogs = document.querySelectorAll('dialog[open]');
      if (openDialogs.length > 0) {
        const topDialog = openDialogs[openDialogs.length - 1];
        if (topDialog.id === 'profiles-dialog') onDismissProfiles();
        else if (topDialog.id === 'settings-dialog') onDismissSettings();
        else topDialog.close();
        armBackGuard();
        return;
      }

      if (onDismissSidebar()) {
        armBackGuard();
        return;
      }

      if (await onNavigatePreviousSession()) {
        armBackGuard();
        return;
      }

      exitPromptPending = true;
      const shouldLeave = await Dialogs.confirm(t('pwa_exit_confirm'), {
        type: 'info',
        title: t('pwa_exit_title'),
        acceptText: t('pwa_exit_leave'),
        cancelText: t('pwa_exit_stay')
      });
      exitPromptPending = false;
      if (shouldLeave) {
        window.history.back();
      } else {
        armBackGuard();
      }
    });
  }

  function mount({ elements, isMobile, onDismissProfiles, onDismissSettings, onDismissSidebar, onNavigatePreviousSession }) {
    listeners.dispose();
    setupViewportListeners(elements);
    setupLightDismissDialogs(onDismissProfiles);
    setupPasswordVisibilityToggle();
    setupBackNavigation({ isMobile, onDismissProfiles, onDismissSettings, onDismissSidebar, onNavigatePreviousSession });
  }

  return { mount, mountServiceWorker };
}));
