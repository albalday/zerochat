/** Instalación PWA (solo desde el menú del navegador) y ciclo de actualización del Service Worker. */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./i18n.js'), require('./ui-dialogs.js'));
  } else {
    root.ChatPwaInstall = factory(root.ChatI18n, root.ChatDialogs);
  }
})(typeof self !== 'undefined' ? self : this, function (I18n, Dialogs) {
  'use strict';

  const { t } = I18n;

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

  return { mountServiceWorker };
});
