/**
 * Módulo UI Shell para ZeroChat: altura de viewport adaptativa (teclado virtual, orientación y
 * redimensionamiento), hueco de la barra de desplazamiento del chat y cierre de diálogos al pulsar
 * fuera en navegadores sin `closedby`.
 */
(function (root, factory) {
  if (typeof exports === 'object' && typeof module !== 'undefined') {
    module.exports = factory(require('./utils.js'));
  } else {
    root.ChatUIShell = factory(root.ChatUtils);
  }
}(typeof self !== 'undefined' ? self : this, function (Utils) {
  'use strict';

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

  function mount({ elements, onDismissProfiles }) {
    listeners.dispose();
    setupViewportListeners(elements);
    setupLightDismissDialogs(onDismissProfiles);
    setupPasswordVisibilityToggle();
  }

  return { mount };
}));
