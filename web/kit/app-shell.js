/* offline-pwa-kit — app shell helpers (KIT file).
 *
 * - registers the service worker
 * - online/offline indicator (updates #net-status + body class)
 * - install prompt (shows #install-btn when the browser offers install)
 * - update-available toast (#update-toast with a Reload button)
 *
 * The page provides the three elements above; this file wires behaviour.
 * Everything degrades quietly on browsers without service worker support.
 */
(function (global) {
  'use strict';

  function setNetStatus() {
    var el = document.getElementById('net-status');
    var online = navigator.onLine;
    document.body.classList.toggle('is-offline', !online);
    if (el) {
      el.textContent = online ? 'Online' : 'Offline — changes will sync later';
      el.classList.toggle('offline', !online);
    }
  }

  function showUpdateToast(registration) {
    var toast = document.getElementById('update-toast');
    if (!toast) return;
    toast.hidden = false;
    var btn = toast.querySelector('[data-action="reload"]');
    if (btn) {
      btn.onclick = function () {
        if (registration.waiting) {
          registration.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
      };
    }
  }

  function initAppShell() {
    setNetStatus();
    window.addEventListener('online', setNetStatus);
    window.addEventListener('offline', setNetStatus);

    // Install prompt -------------------------------------------------------
    var deferredPrompt = null;
    var installBtn = document.getElementById('install-btn');
    window.addEventListener('beforeinstallprompt', function (event) {
      event.preventDefault();
      deferredPrompt = event;
      if (installBtn) installBtn.hidden = false;
    });
    if (installBtn) {
      installBtn.addEventListener('click', function () {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then(function () {
          deferredPrompt = null;
          installBtn.hidden = true;
        });
      });
    }
    window.addEventListener('appinstalled', function () {
      if (installBtn) installBtn.hidden = true;
    });

    // Service worker -------------------------------------------------------
    if (!('serviceWorker' in navigator)) return;
    var refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('/sw.js').then(function (registration) {
      if (registration.waiting && navigator.serviceWorker.controller) {
        showUpdateToast(registration);
      }
      registration.addEventListener('updatefound', function () {
        var worker = registration.installing;
        if (!worker) return;
        worker.addEventListener('statechange', function () {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateToast(registration);
          }
        });
      });
    }).catch(function (err) {
      // Offline features unavailable (e.g. non-secure context). The app
      // still works online; log and carry on.
      if (window.console) console.warn('service worker registration failed:', err);
    });
  }

  global.OfflineKit = global.OfflineKit || {};
  global.OfflineKit.appShell = { init: initAppShell };
})(typeof window !== 'undefined' ? window : globalThis);
