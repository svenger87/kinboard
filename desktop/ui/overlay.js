const { t, apply } = window.tiedenwerkI18n;
apply();
const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);
const sections = ['reconnect', 'menu', 'notice', 'sheet', 'confirm', 'lock'];
let view = null;
let confirming = false;

function show(id) {
  for (const name of sections) $(name).hidden = name !== id;
}

function render(next) {
  if (next) view = next;
  if (!view) return;
  const { overlay } = view;
  if (overlay.kind !== 'menu' && overlay.kind !== 'reconnect') confirming = false;
  if (confirming) { show('confirm'); return; }
  switch (overlay.kind) {
    case 'reconnect':
      $('reconnect-title').textContent = t('reconnecting', { address: view.server ?? '' });
      show('reconnect');
      break;
    case 'menu':
      $('menu-server').textContent = view.server ?? '—';
      $('menu-version').textContent = view.version;
      $('autostart').checked = view.autostart;
      $('strict').checked = view.strictLinks;
      $('strict-row').hidden = !view.kiosk;
      $('match-layout').checked = view.matchLayout;
      $('match-row').hidden = !view.kiosk;
      for (const row of document.querySelectorAll('.screen-row')) row.hidden = !(view.kiosk && view.monitors.count > 1);
      $('menu-screen').textContent = view.monitors.current ?? '—';
      $('updates-button').hidden = !view.updates;
      const mode = $('mode-button');
      mode.dataset.action = view.kiosk ? 'leave-fullscreen' : 'fullscreen';
      mode.textContent = t(view.kiosk ? 'leaveFullscreen' : view.fullscreen ? 'exitFullscreen' : 'fullscreen');
      show('menu');
      $('menu').querySelector('[data-action="close"]').focus();
      $('copy-log').textContent = t('copyLog');
      invoke('overlay_action', { action: 'log', value: null }).then((r) => { logText = r.log; }).catch(() => {});
      break;
    case 'notice': {
      $('notice-text').textContent = t(`notice.${overlay.key}`, { detail: overlay.detail });
      const yes = { 'update-available': 'install', 'wall-screen': 'wall-screen-yes' }[overlay.key] ?? 'ok';
      $('notice-yes').textContent = t(overlay.confirm ? yes : 'ok');
      $('notice-no').textContent = t(overlay.key === 'wall-screen' ? 'cancel' : 'later');
      $('notice-no').hidden = !overlay.confirm;
      show('notice');
      $('notice-yes').focus();
      break;
    }
    case 'lock': {
      const pin = !overlay.confirm;
      $('lock-text').textContent = pin ? t(`lock.${overlay.then}`) : t('lockNoPin');
      $('lock-pin').hidden = !pin;
      $('lock-confirm').hidden = pin;
      $('lock-error').textContent = overlay.checking ? t('lockChecking') : overlay.error ? t(`lockErr.${overlay.error}`) : '';
      $('lock-error').classList.toggle('calm', overlay.checking);
      for (const button of $('lock').querySelectorAll('button')) button.disabled = overlay.checking && button.id !== 'lock-cancel';
      if (!overlay.checking && overlay.error) $('lock-input').value = '';
      drawDots();
      show('lock');
      if (pin) $('lock-input').focus(); else $('lock-continue').focus();
      break;
    }
    case 'sheet':
      $('sheet-host').textContent = overlay.host;
      $('sheet-browser').hidden = view.kiosk;
      show('sheet');
      break;
    default:
      show(null);
  }
}

function drawDots() {
  const n = $('lock-input').value.length;
  $('lock').querySelectorAll('.dots span').forEach((dot, i) => dot.classList.toggle('on', i < n));
}

/** Four digits are sent as soon as they are in; the app checks them. */
function typed() {
  const input = $('lock-input');
  input.value = input.value.replace(/\D/g, '').slice(0, 4);
  drawDots();
  if (input.value.length === 4) {
    const value = input.value;
    input.value = '';
    act('pin', value);
  }
}

$('lock').querySelectorAll('[data-digit]').forEach((button) => {
  button.addEventListener('click', () => { $('lock-input').value += button.dataset.digit; typed(); $('lock-input').focus(); });
});
$('lock-back').addEventListener('click', () => { const input = $('lock-input'); input.value = input.value.slice(0, -1); drawDots(); input.focus(); });
$('lock-input').addEventListener('input', typed);

let logText = '';
/** Inside the tap: the clipboard API wants a user's gesture. */
function copyLog() {
  const done = () => { $('copy-log').textContent = t('copied'); };
  const fallback = () => {
    const area = document.createElement('textarea');
    area.value = logText;
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (ok) done();
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(logText).then(done, fallback);
  else fallback();
}
$('copy-log').addEventListener('click', copyLog);

async function act(action, value) {
  try {
    render(await invoke('overlay_action', { action, value: value ?? null }));
  } catch (error) {
    console.error(action, error);
  }
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  event.preventDefault();
  if (target.dataset.confirm) {
    confirming = true;
    render();
    $('confirm-no').focus();
    return;
  }
  act(target.dataset.action);
});
$('confirm-no').addEventListener('click', () => { confirming = false; render(); });
$('confirm-yes').addEventListener('click', () => { confirming = false; act('change-server'); });

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (confirming) { confirming = false; render(); return; }
    const kind = view?.overlay.kind;
    if (kind === 'menu') act('close');
    else if (kind === 'notice') act('notice-no');
    else if (kind === 'sheet') act('close-sheet');
    else if (kind === 'lock') act('pin-cancel');
  } else if (event.key === 'Enter' && view?.overlay.kind === 'notice' && !(event.target instanceof HTMLButtonElement)) {
    // A question's default is its yes button (focused when it opens); after a
    // tap elsewhere on the card, Enter still means that, not nothing.
    event.preventDefault();
    act('notice-yes');
  } else if ((event.ctrlKey || event.metaKey) && event.key === ',' && view?.overlay.kind === 'menu') {
    event.preventDefault();
    act('close');
  }
});

window.tiedenwerkOverlay = (next) => render(next);
act('state');
