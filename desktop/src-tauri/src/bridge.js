(() => {
  if (window.top !== window || window.location.origin !== __TIEDENWERK_ORIGIN_JSON__) return;
  const token = __TIEDENWERK_TOKEN_JSON__;
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  // The page's API (RFC-025 §4).
  Object.defineProperty(window, '__TIEDENWERK_DESKTOP__', {
    value: Object.freeze({
      hello: () => invoke('desktop_hello', { token }),
      setMode: (mode) => invoke('desktop_set_mode', { token, mode }),
      setZoom: (factor) => invoke('desktop_set_zoom', { token, factor }),
      reload: () => invoke('desktop_reload', { token }),
      displayPolicy: (policy) => invoke('desktop_display_policy', { token, policy }),
      matchLayout: (size) => invoke('desktop_match_layout', { token, size: size ?? null }),
      exitApp: () => invoke('desktop_exit_app', { token }),
      leaveFullscreen: () => invoke('desktop_leave_fullscreen', { token }),
      notifications: (options) => invoke('desktop_notifications', {
        token,
        enabled: typeof options?.enabled === 'boolean' ? options.enabled : null,
        texts: options?.texts ?? null,
      }),
    }),
    configurable: false,
    writable: false,
  });
  // The app's own keys (§5.1, §5.4), caught before the page sees them.
  // Real key presses only: a page could dispatch a synthetic Ctrl+Shift+Q and
  // quit without the Settings PIN. (Links need no such check: a page that
  // fakes a click could navigate anyway, and that is caught natively.)
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted) return;
    const key = event.key;
    let name = null;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && key === ',') name = 'menu';
    else if ((event.ctrlKey || event.metaKey) && event.shiftKey && (key === 'Q' || key === 'q')) name = 'quit';
    else if (key === 'F11' && !event.ctrlKey && !event.altKey && !event.metaKey) name = 'fullscreen';
    if (!name) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    invoke('desktop_shortcut', { token, name }).catch(() => {});
  }, true);
  // The watchdog's heartbeat (§7.5): a page that stops beating for thirty
  // seconds is reloaded.
  setInterval(() => invoke('desktop_heartbeat', { token }).catch(() => {}), 10_000);
  invoke('desktop_heartbeat', { token }).catch(() => {});
  // Touches and keys keep a wall screen's display on and wake it (§7.2);
  // at most one report every two seconds.
  let lastActivity = 0;
  const activity = () => {
    const now = Date.now();
    if (now - lastActivity < 2000) return;
    lastActivity = now;
    invoke('desktop_activity', { token }).catch(() => {});
  };
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    window.addEventListener(type, activity, { capture: true, passive: true });
  }
  // Five taps in the top-left corner within three seconds open the app
  // menu (§5.4): the way in on a touch-only screen, PIN first on a wall
  // screen. Also when the keyboard is in another site's frame.
  let taps = [];
  window.addEventListener('pointerdown', (event) => {
    if (!event.isTrusted || event.clientX > 64 || event.clientY > 64) { taps = []; return; }
    const now = Date.now();
    taps = taps.filter((t) => now - t < 3000).concat(now);
    if (taps.length >= 5) {
      taps = [];
      invoke('desktop_shortcut', { token, name: 'menu' }).catch(() => {});
    }
  }, true);
  // A link to another site opens in the app's sheet (§6.2) without the
  // dashboard navigating away first.
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || link.hasAttribute('download')) return;
    let url;
    try { url = new URL(link.href, window.location.href); } catch { return; }
    if (!/^https?:$/.test(url.protocol)) return;
    if (url.origin === window.location.origin) {
      // The server's own page meant for a new tab stays in this window
      // (WebKitGTK does not report such links to the app at all).
      const target = (link.getAttribute('target') || '').toLowerCase();
      if (target && !['_self', '_top', '_parent'].includes(target)) {
        event.preventDefault();
        window.location.assign(url.href);
      }
      return;
    }
    event.preventDefault();
    invoke('desktop_open_link', { token, url: url.href }).catch(() => {});
  }, true);
})();
