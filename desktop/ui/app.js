const { t, error, apply } = window.tiedenwerkI18n;
apply();
const form = document.querySelector('#connect-form');
const input = document.querySelector('#server-address');
const button = document.querySelector('#connect-button');
const status = document.querySelector('#status');
const offlinePanel = document.querySelector('#offline-panel');
const offlineTitle = document.querySelector('#offline-title');
const changeServer = document.querySelector('#change-server');
const identityPanel = document.querySelector('#identity-panel');
const identityTitle = document.querySelector('#identity-title');
const trustNew = document.querySelector('#trust-new');
const identityChangeServer = document.querySelector('#identity-change-server');
const invoke = window.__TAURI__?.core?.invoke;
const found = document.querySelector('#found');
const crashPanel = document.querySelector('#crash-panel');
const foundList = document.querySelector('#found-list');
let retryTimer = null;
let searchTimer = null;
let connecting = false;

function message(text, isError = false) {
  status.textContent = text;
  status.classList.toggle('error', isError);
}

function showWaiting(address) {
  clearTimeout(searchTimer);
  found.hidden = true;
  document.body.classList.add('offline');
  form.hidden = true;
  offlinePanel.hidden = false;
  offlineTitle.textContent = t('reconnecting', { address });
}

/** Another key than the kept one (RFC-025 §4): only someone here decides. */
function showIdentityProblem() {
  clearTimeout(searchTimer);
  found.hidden = true;
  clearTimeout(retryTimer);
  document.body.classList.add('offline');
  form.hidden = true;
  offlinePanel.hidden = true;
  identityPanel.hidden = false;
  identityTitle.textContent = t('identityTitle', { address: input.value });
  message('');
  identityChangeServer.focus();
}

const IDENTITY_PROBLEMS = ['identity-changed', 'identity-invalid'];
/** Worth trying again by itself: the server is away or starting. */
const RETRY = ['unreachable', 'not-ready'];

/**
 * `auto`: the saved server at start — a calm "reconnecting" screen that keeps
 * trying. `trustNew`: from "Trust the new key" only.
 */
async function connect(auto = false, trustNew = false) {
  if (connecting || !invoke) return;
  connecting = true;
  button.disabled = true;
  clearTimeout(retryTimer);
  if (!auto) message(t('checking'));
  try {
    await invoke('connect_server', { address: input.value, trustNew });
    message(t('connected'));
  } catch (raw) {
    const key = String(raw).split(':')[0];
    if (IDENTITY_PROBLEMS.includes(key)) {
      showIdentityProblem();
    } else if (auto && RETRY.includes(key)) {
      showWaiting(input.value);
      retryTimer = setTimeout(async () => {
        // The saved server may answer at a new address (a new IP from the
        // router). The app decides, with the key pinned here proven by a
        // signed challenge; an announcement alone never changes the address.
        const moved = await invoke('follow_server', { address: input.value }).catch(() => null);
        if (moved) input.value = moved;
        connect(true);
      }, 10_000);
    } else {
      window.tiedenwerkShowConnect();
      message(error(raw), true);
    }
  } finally {
    connecting = false;
    button.disabled = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  connect(false);
});
changeServer.addEventListener('click', async () => {
  clearTimeout(retryTimer);
  try { await invoke('forget_server'); } catch {}
  window.tiedenwerkShowConnect();
});

trustNew.addEventListener('click', () => connect(false, true));
document.querySelector('#restart-app').addEventListener('click', () => invoke('restart_app').catch(() => {}));
identityChangeServer.addEventListener('click', async () => {
  try { await invoke('forget_server'); } catch {}
  window.tiedenwerkShowConnect();
});

/** The servers announcing themselves on the home network. */
async function search() {
  try {
    return await invoke('discover_servers');
  } catch {
    return [];
  }
}

/** While the address form shows: what's on the network, every ten seconds. */
async function listFound() {
  clearTimeout(searchTimer);
  if (form.hidden) return;
  const servers = await search();
  foundList.replaceChildren(...servers.map((server) => {
    const item = document.createElement('li');
    const choose = document.createElement('button');
    choose.type = 'button';
    choose.className = 'secondary';
    const name = document.createElement('span');
    name.textContent = server.name;
    const where = document.createElement('small');
    where.textContent = server.url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    choose.append(name, where);
    choose.addEventListener('click', () => {
      input.value = server.url;
      connect(false);
    });
    item.append(choose);
    return item;
  }));
  found.hidden = form.hidden || servers.length === 0;
  searchTimer = setTimeout(listFound, 10_000);
}

/** From the app, when this window already existed: the server's key changed. */
window.tiedenwerkIdentityProblem = () => start();

window.tiedenwerkShowConnect = () => {
  clearTimeout(retryTimer);
  document.body.classList.remove('offline');
  offlinePanel.hidden = true;
  identityPanel.hidden = true;
  form.hidden = false;
  message('');
  input.focus();
  listFound();
};

/** The saved server: reconnect by itself, unless its key just changed (then ask). */
function start() {
  invoke('connect_state').then(({ saved, identityProblem, crashed }) => {
    if (crashed) {
      // Three crashes in five minutes (watchdog.rs): no connecting by itself.
      form.hidden = true;
      for (const el of document.querySelectorAll('.intro, .help')) el.hidden = true;
      crashPanel.hidden = false;
      document.querySelector('#restart-app').focus();
      return;
    }
    if (saved) input.value = saved;
    if (saved && identityProblem) showIdentityProblem();
    else if (saved) connect(true);
    else {
      input.focus();
      listFound();
    }
  }).catch(() => input.focus());
}

if (!invoke) {
  message(t('err.internal'), true);
  button.disabled = true;
} else {
  start();
}
