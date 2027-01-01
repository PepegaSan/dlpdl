import { openClipDirectUi } from './lib/open-ui.js';
import { applyI18n, initI18n, t } from './lib/i18n.js';
import { apiFetch } from './lib/jobs-client.js';
import { resetServerProbe } from './lib/server-select.js';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from './lib/storage.js';

const byId = (id) => document.getElementById(id);
const form = byId('settings');
const fields = [...form.querySelectorAll('input:not(#audioFormat), select')];
const mainServer = byId('clipDirectBaseUrl');
const pcServer = byId('fastServerUrl');
const token = byId('apiToken');
const status = byId('saved');
let savedSettings;
let statusTimer;

function showStatus(message, failed = false) {
  clearTimeout(statusTimer);
  status.hidden = false;
  status.textContent = message;
  status.dataset.state = failed ? 'error' : 'ok';
  statusTimer = setTimeout(() => { status.hidden = true; }, failed ? 6500 : 2400);
}

function setBusy(busy) {
  for (const id of ['controls', 'save', 'uiLocale', 'openUi']) byId(id).disabled = busy;
}

function readSettings() {
  const values = {};
  for (const field of fields) {
    values[field.id] = field.type === 'checkbox' ? field.checked : field.value.trim();
  }
  return values;
}

function fillSettings(settings) {
  for (const field of fields) {
    const value = settings[field.id] ?? DEFAULT_SETTINGS[field.id];
    if (field.type === 'checkbox') field.checked = value === true || value === 'true';
    else field.value = value;
    if (field.tagName === 'SELECT' && !field.value) field.value = DEFAULT_SETTINGS[field.id];
  }
  savedSettings = readSettings();
  updateFields();
}

function updateFields() {
  byId('folderField').hidden = byId('saveTarget').value !== 'nas';
  pcServer.required = byId('fastServerEnabled').checked;
  byId('encodeNote').textContent = t(byId('clipEncodeMode').value === 'exact'
    ? 'options.exactNote' : 'options.preserveNote');
  const audio = byId('downloadType').value === 'audio';
  byId('format').hidden = audio;
  byId('audioFormat').hidden = !audio;
  const values = readSettings();
  const dirty = Object.keys(values).some((key) => values[key] !== savedSettings[key]);
  byId('save').classList.toggle('changed', dirty);
  byId('save').title = t(dirty ? 'options.unsaved' : 'options.save');
}

function fieldMessage(field, key = '', state = '') {
  const result = byId(field.getAttribute('aria-describedby'));
  result.textContent = key ? t(key) : '';
  result.dataset.state = state;
  if (state === 'invalid') {
    field.setAttribute('aria-invalid', 'true');
    field.focus();
    return false;
  }
  field.removeAttribute('aria-invalid');
  return true;
}

function validateAddress(field, optional = false) {
  const raw = field.value.trim();
  if (!raw && optional) return true;
  try {
    const url = new URL(raw);
    if (/^https?:\/\/[^/]/i.test(raw) && !url.username && !url.password && !/[?#\\\s]/.test(raw)) {
      return true;
    }
  } catch {
    // All malformed addresses get the same localized hint.
  }
  return fieldMessage(field, 'options.invalidAddress', 'invalid');
}

function validateFolder() {
  if (byId('folderField').hidden) return true;
  const folder = byId('folder');
  const raw = folder.value.trim();
  const parts = raw.split(/[\\/]+/).filter(Boolean);
  if (/^[\\/]|[:*?"<>|]/.test(raw) || parts.length > 8 ||
      parts.some((s) => s === '..' || s === '.' || Array.from(s).length > 80)) {
    return fieldMessage(folder, 'options.invalidFolder', 'invalid');
  }
  return true;
}

function withSlash(url) {
  return url && !url.endsWith('/') ? url + '/' : url;
}

async function probeServer(url, apiToken) {
  const settings = { clipDirectBaseUrl: withSlash(url.trim()), apiToken };
  try {
    const response = await apiFetch(settings, 'api/jobs', {
      cache: 'no-store', signal: AbortSignal.timeout(1500), redirect: 'error',
    });
    if (response.status === 401) return 'options.tokenRejected';
    if (response.status === 403) return 'error.originBlocked';
    if (!response.ok) return 'options.serverFail';
    // A login page or another service on the same port may also return HTTP 200.
    const payload = await response.json().catch(() => null);
    return Array.isArray(payload?.jobs) ? 'options.serverOk' : 'options.wrongServer';
  } catch {
    return 'options.serverFail';
  }
}

function bindProbe(button, field) {
  button.addEventListener('click', async () => {
    if (!validateAddress(field)) return;
    button.disabled = true;
    const url = field.value;
    const apiToken = token.value;
    fieldMessage(field, 'options.testing');
    try {
      const message = await probeServer(url, apiToken);
      if (field.value.trim() === url.trim() && token.value.trim() === apiToken.trim()) {
        fieldMessage(field, message, message === 'options.serverOk' ? 'ok' : 'error');
      }
    } finally {
      button.disabled = false;
    }
  });
}

form.addEventListener('input', ({ target }) => {
  status.hidden = true;
  if (target === mainServer || target === token) fieldMessage(mainServer);
  if (target === pcServer || target === token || target.id === 'fastServerEnabled') fieldMessage(pcServer);
  if (target.id === 'folder' || target.id === 'saveTarget') fieldMessage(byId('folder'));
  updateFields();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (byId('save').disabled || !validateAddress(mainServer) ||
      !validateAddress(pcServer, !pcServer.required) || !validateFolder()) return;
  setBusy(true);
  try {
    const next = readSettings();
    next.clipDirectBaseUrl = withSlash(next.clipDirectBaseUrl);
    next.fastServerUrl = withSlash(next.fastServerUrl);
    next.format ||= DEFAULT_SETTINGS.format;
    // Do not undo a change in the popup while the settings tab was open.
    const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) => value !== savedSettings[key]));
    await saveSettings(patch);
    resetServerProbe();
    fillSettings(next);
    showStatus(t('options.saved'));
  } catch {
    showStatus(t('options.saveFailed'), true);
  } finally {
    setBusy(false);
  }
});

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    form.requestSubmit();
  }
});

byId('uiLocale').addEventListener('change', async (event) => {
  const previous = document.documentElement.lang;
  setBusy(true);
  try {
    await initI18n(event.target.value);
    applyI18n();
    for (const field of [mainServer, pcServer, byId('folder')]) fieldMessage(field);
  } catch {
    event.target.value = previous;
    showStatus(t('options.loadFailed'), true);
  } finally {
    updateFields();
    setBusy(false);
  }
});

byId('openUi').addEventListener('click', async () => {
  if (!validateAddress(mainServer)) return;
  try {
    await openClipDirectUi(mainServer.value.trim());
  } catch {
    showStatus(t('options.openFailed'), true);
  }
});

const shortcutUrl = 'chrome://extensions/shortcuts';
byId('shortcutSettings').addEventListener('click', async () => {
  try {
    await chrome.tabs.create({ url: shortcutUrl });
  } catch {
    showStatus(shortcutUrl, true);
  }
});

async function showShortcuts() {
  let commands = [];
  try {
    commands = await chrome.commands.getAll();
  } catch {
    // Some Chromium forks do not expose commands.
  }
  byId('startKey').textContent = commands.find((c) => c.name === 'mark-start')?.shortcut || '—';
  byId('endKey').textContent = commands.find((c) => c.name === 'mark-end')?.shortcut || '—';
}

async function init() {
  const settings = await loadSettings();
  await initI18n(settings.uiLocale);
  applyI18n();
  fillSettings(settings);
  bindProbe(byId('testServer'), mainServer);
  bindProbe(byId('testFastServer'), pcServer);
  window.addEventListener('focus', showShortcuts);
  void showShortcuts();
  setBusy(false);
}

init().catch(() => {
  status.hidden = false;
  status.dataset.state = 'error';
  status.textContent = 'Could not load Clip-Direct settings. Please reload this tab.';
});
