'use strict';

// Preload for the WhatsApp renderer.
//
// SECURITY: this runs in an ISOLATED world (contextIsolation:true). It canNOT
// reassign page globals like window.Notification — that is done from the main
// process via executeJavaScript (see main.js injectNotificationShim). Here we
// only expose a NARROW, single-purpose contextBridge surface. We never expose
// raw ipcRenderer / ipcRenderer.on / ipcRenderer.send, which would let any
// page content (or an XSS in web.whatsapp.com) fire arbitrary IPC.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appBridge', {
  // Notification relay channel used by the main-world shim.
  notify: (payload) => ipcRenderer.invoke('notify', payload),

  // Dark mode.
  getDarkMode: () => ipcRenderer.invoke('dark-mode:get'),
  onDarkModeChanged: (cb) =>
    ipcRenderer.on('dark-mode-changed', (_e, v) => cb(v)),

  // Spell-checker "add to dictionary".
  addWord: (w) => ipcRenderer.invoke('add-dictionary-word', w),
});

// Favicon-badge fallback: WhatsApp swaps to a "notification" favicon when
// there are unread chats. The authoritative signal is document.title ("(N)"),
// handled in main.js; this observer sends a boolean so we still show *some*
// unread indicator if the title format ever changes. Runs in the isolated
// world (has DOM access, no page globals needed).
(function watchFavicon() {
  try {
    const poll = () => {
      const links = document.querySelectorAll("link[rel*='icon']");
      links.forEach((link) => {
        if (link.__waWatch) return;
        link.__waWatch = true;
        const observer = new MutationObserver(() => {
          const href = link.getAttribute('href') || '';
          // WhatsApp's unread favicon typically contains 'unRead'/'badge' or
          // a notification glyph; the presence of a change is the signal.
          ipcRenderer.send('unread-favicon', !!href);
        });
        observer.observe(link, { attributes: true, attributeFilter: ['href'] });
      });
    };
    const start = () => {
      poll();
      // Re-scan when the SPA re-renders the <head>.
      new MutationObserver(poll).observe(document.head, {
        childList: true,
        subtree: true,
      });
    };
    if (document.head) start();
    else document.addEventListener('DOMContentLoaded', start);
  } catch {
    /* non-fatal: title parsing in main.js is authoritative */
  }
})();