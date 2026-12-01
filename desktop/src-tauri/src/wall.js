// What a wall screen doesn't do (RFC-025 §5.1, §6.2), in every frame of the
// dashboard and the link sheet:
// - no file chooser: it opens the system's file window, a way out to the
//   desktop (WebKitGTK also refuses it natively: wall.rs);
// - no context menu, no pinch or Ctrl+wheel zoom of the page, no text
//   selection outside fields;
// - the mouse cursor hides after 3 s without moving, back on any move.
// The top frame follows the live mode (the app calls __tiedenwerkWall);
// frames of the same site ask it; a frame from another site can't, and
// follows the mode the dashboard opened in.
(() => {
  const opened = __TIEDENWERK_WALL_JSON__;
  if (window.top === window) {
    let live = null;
    Object.defineProperty(window, '__tiedenwerkWall', { value: (on) => { live = !!on; sync(); } });
    Object.defineProperty(window, '__tiedenwerkIsWall', { value: () => live ?? opened });
  }
  const wall = () => {
    try {
      const ask = window.top.__tiedenwerkIsWall;
      if (typeof ask === 'function') return ask();
    } catch {
      // Another site's frame: the top frame is out of reach.
    }
    return opened;
  };

  const CSS = `
:root[data-tw-wall] { -webkit-user-select: none; user-select: none; touch-action: pan-x pan-y; -webkit-touch-callout: none; }
:root[data-tw-wall] :is(input, textarea, select, [contenteditable]:not([contenteditable="false"]), [contenteditable]:not([contenteditable="false"]) *) { -webkit-user-select: text; user-select: text; }
:root[data-tw-wall][data-tw-still], :root[data-tw-wall][data-tw-still] * { cursor: none !important; }`;
  let still = false;
  let timer = 0;
  function sync() {
    const root = document.documentElement;
    if (!root) return;
    if (!document.getElementById('tw-wall-style') && (document.head || root)) {
      const style = document.createElement('style');
      style.id = 'tw-wall-style';
      style.textContent = CSS;
      (document.head || root).appendChild(style);
    }
    const on = wall();
    root.toggleAttribute('data-tw-wall', on);
    root.toggleAttribute('data-tw-still', on && still);
  }
  const moved = () => {
    still = false;
    sync();
    clearTimeout(timer);
    timer = setTimeout(() => { still = true; sync(); }, 3000);
  };
  document.addEventListener('DOMContentLoaded', sync);
  window.addEventListener('mousemove', moved, { capture: true, passive: true });
  setInterval(sync, 1000);
  sync();
  moved();

  const stop = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  window.addEventListener('contextmenu', (event) => { if (wall()) stop(event); }, true);
  // Ctrl+wheel and Ctrl +/-/0 zoom the whole page; a trackpad pinch is a
  // Ctrl+wheel too.
  window.addEventListener('wheel', (event) => { if (event.ctrlKey && wall()) event.preventDefault(); }, { capture: true, passive: false });
  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && ['+', '-', '=', '0'].includes(event.key) && wall()) stop(event);
  }, true);
  for (const type of ['gesturestart', 'gesturechange']) {
    window.addEventListener(type, (event) => { if (wall()) event.preventDefault(); }, { capture: true, passive: false });
  }

  const isFile = (el) => el instanceof HTMLInputElement && el.type === 'file';
  // A tap, a label, the keyboard: each reaches the input as a click.
  window.addEventListener('click', (event) => {
    const target = event.composedPath ? event.composedPath()[0] : event.target;
    if (isFile(target) && wall()) stop(event);
  }, true);
  // `input.click()` on an input outside the document never passes the window.
  // Wrapped where it is defined (HTMLElement for click), so calling the
  // original through the prototype chain reaches the check too.
  for (const [proto, name] of [[HTMLElement.prototype, 'click'], [HTMLInputElement.prototype, 'showPicker']]) {
    const original = proto[name];
    if (typeof original !== 'function') continue;
    Object.defineProperty(proto, name, {
      value: function (...args) {
        if (isFile(this) && wall()) return undefined;
        return original.apply(this, args);
      },
      writable: true,
      configurable: true,
    });
  }
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    const original = window[name];
    if (typeof original !== 'function') continue;
    window[name] = function (...args) {
      return wall()
        ? Promise.reject(new DOMException('No files on a wall screen', 'AbortError'))
        : original.apply(this, args);
    };
  }
})();
