import { applyUiI18n, initUiI18n, t } from './i18n.js';

const $ = (selector, root = document) => root.querySelector(selector);
const uiVersion = new URL(import.meta.url).searchParams.get('v');
const AUTO_KEY = 'clipDirectAutoDownload';
const CLAIMED_KEY = 'clipDirectAutoClaimed';
const TOKEN_KEY = 'clipDirectToken';
const filters = ['all', 'active', 'ready', 'error', 'cancelled'];
const statusIcons = {
  pending: 'clock', running: 'save', ready: 'done',
  error: 'warning', missing: 'warning', cancelled: 'stop',
};

let jobs = [];
let listRevision = 0;
let canDismiss = false;
let loaded = false;
let filter = 'all';
let connection = 'connecting';
let authRequired = false;
let autoPrompted = false;
let removal = null;
const rows = new Map();
const busy = new Set();

function errorMessage(err) {
  if (err.status === 401) return t('tokenRequired');
  return err.status ? t('actionFailed', { code: err.status }) : t('apiError');
}

function showError(message) {
  $('#actionError span').textContent = message;
  $('#actionError').hidden = false;
}

function jobPath(id) {
  return '/api/jobs/' + encodeURIComponent(id);
}

function fileUrl(id, resource = 'file') {
  const url = new URL(jobPath(id) + '/' + resource, location.origin);
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) url.searchParams.set('token', token);
  return url.href;
}

async function api(path, method = 'GET', body = null) {
  const headers = new Headers();
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) headers.set('X-Clip-Direct-Token', token);
  if (body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, {
    method, headers, cache: 'no-store', body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw Object.assign(new Error(res.statusText), { status: res.status });
  return res.json();
}

function autoEnabled() {
  return localStorage.getItem(AUTO_KEY) !== 'false';
}

function claimedJobs() {
  try {
    return new Set(JSON.parse(localStorage.getItem(CLAIMED_KEY) || '[]'));
  } catch {
    return new Set();
  }
}

function setClaim(id, on) {
  const ids = claimedJobs();
  if (on) ids.add(id);
  else ids.delete(id);
  localStorage.setItem(CLAIMED_KEY, JSON.stringify([...ids]));
}

function filename(job) {
  const name = (job.filename || '').split(/[\\/]/).pop();
  return name.startsWith(job.id + '_') ? name.slice(job.id.length + 1) : name;
}

function host(job) {
  try {
    return new URL(job.url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function title(job) {
  if (filename(job)) return filename(job);
  if (job.page_title && job.page_title !== 'clip') return job.page_title;
  return host(job) || t('untitled');
}

function downloadable(job) {
  return job.status === 'ready' && job.downloadable === true;
}

// The destination on the server (including a NAS subfolder) is independent
// of saving to the PC. Never buffer a potentially large file in JS.
function download(job) {
  const link = document.createElement('a');
  link.href = fileUrl(job.id) + (localStorage.getItem(TOKEN_KEY) ? '&' : '?') + 't=' + Date.now();
  link.download = filename(job) || 'clip.mp4';
  link.rel = 'noopener';
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}

let autoTimer;
async function saveReady() {
  clearTimeout(autoTimer);
  if (!autoEnabled() || document.hidden || connection !== 'online') return;
  const run = () => {
    if (!autoEnabled() || document.hidden) return;
    const ids = claimedJobs();
    const pending = jobs.filter(j => downloadable(j) && !busy.has(j.id) && !ids.has(j.id));
    if (!pending.length) return;
    const job = pending[0];
    setClaim(job.id, true);
    try {
      download(job);
    } catch {
      setClaim(job.id, false);
      showError(t('downloadFailed'));
      return;
    }
    // Avoid firing multiple browser downloads in the same event.
    if (pending.length > 1) autoTimer = setTimeout(saveReady, 1200);
  };
  if (navigator.locks?.request) {
    await navigator.locks.request('clip-direct-autodownload', run);
  } else {
    run();
  }
}

function clock(s) {
  if (s == null) return t('untilEnd');
  const ms = Math.round(s * 1000);
  const sec = Math.floor(ms / 1000);
  const hh = Math.floor(sec / 3600);
  const mm = String(Math.floor(sec / 60) % 60).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  const fraction = ms % 1000 ? '.' + String(ms % 1000).padStart(3, '0').replace(/0+$/, '') : '';
  return (hh ? hh + ':' : '') + mm + ':' + ss + fraction;
}

function span(start, end) {
  return t('range', { start: clock(start || 0), end: clock(end) });
}

function clipLabel(job) {
  if (job.clip_ranges?.length) return t('parts', { n: job.clip_ranges.length });
  if (job.clip_start != null || job.clip_end != null) return span(job.clip_start, job.clip_end);
  return t('full');
}

function size(bytes) {
  if (!(bytes > 0)) return '';
  const n = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (bytes / (1024 ** n)).toLocaleString(document.documentElement.lang, {
    maximumFractionDigits: 1,
  }) + ' ' + ['B', 'KB', 'MB', 'GB'][n];
}

function timestamp(created) {
  if (!created) return '';
  const date = new Date(created * 1000);
  const locale = document.documentElement.lang;
  const today = date.toDateString() === new Date().toDateString();
  const day = today ? t('today') : date.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  return day + ' ' + date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
}

function jobGroup(job) {
  if (job.status === 'pending' || job.status === 'running') return 'active';
  if (job.status === 'ready' && !downloadable(job)) return 'error';
  return job.status;
}

function details(job) {
  if (job.status === 'ready' && !downloadable(job)) return t('fileMissing');
  if (job.status === 'error') {
    const values = [job.error, job.msg].map(s => s?.trim()).filter(s => s && !/^error$/i.test(s));
    return [...new Set(values)].join('\n') || t('unknown');
  }
  return job.status === 'cancelled' ? '' : job.msg || '';
}

function setExpanded(row, open) {
  $('.detail', row).hidden = !open;
  row.querySelectorAll('[data-action="toggle"]').forEach(btn => btn.setAttribute('aria-expanded', open));
}

function createRow(job) {
  const row = $('#row').content.firstElementChild.cloneNode(true);
  row.dataset.id = job.id;
  $('.detail', row).id = 'detail-' + job.id;
  row.querySelectorAll('[data-action="toggle"]').forEach(btn => {
    btn.setAttribute('aria-controls', $('.detail', row).id);
  });
  row.addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const current = jobs.find(j => j.id === row.dataset.id);
    if (!current) return;
    switch (button.dataset.action) {
      case 'toggle':
        setExpanded(row, $('.detail', row).hidden);
        break;
      case 'download':
        try {
          download(current);
          setClaim(current.id, true);
          button.disabled = true;
          setTimeout(() => { button.disabled = false; }, 1200);
        } catch {
          showError(t('downloadFailed'));
        }
        break;
      case 'preview':
        preview(current);
        break;
      case 'cancel':
        void changeJobs([current], () => 'cancel');
        break;
      case 'remove':
        confirmRemoval(current);
        break;
    }
  });
  rows.set(job.id, row);
  return row;
}

function updateRow(row, job) {
  const state = job.status === 'ready' && !downloadable(job) ? 'missing' : job.status;
  const previous = row.dataset.state;
  row.dataset.state = state;
  if (state !== previous && (state === 'error' || state === 'missing')) setExpanded(row, true);
  const action = name => $('[data-action="' + name + '"]', row);
  const tile = action('preview');
  const kind = job.merge_clips ? 'layers' : (job.clip_start != null || job.clip_end != null ? 'scissors' : 'movie');
  tile.dataset.kind = kind;
  tile.disabled = !downloadable(job);
  tile.title = tile.disabled ? clipLabel(job) : t('preview') + ' · ' + title(job);
  tile.setAttribute('aria-label', tile.title);
  $('use', tile).setAttribute('href', downloadable(job) ? '#play' : '#' + kind);

  const name = title(job);
  const meta = [host(job) !== name && host(job), clipLabel(job), size(job.size), job.save_target === 'nas' && 'NAS'];
  $('.name', row).textContent = name;
  $('.info', row).title = name + ' · ' + t('details');
  $('.meta', row).textContent = meta.filter(Boolean).join('  ·  ');
  $('time', row).textContent = timestamp(job.created_at);
  $('.label use', row).setAttribute('href', '#' + (statusIcons[state] || 'clock'));
  $('.label span', row).textContent = t(state);
  const fraction = Math.max(0, Math.min(1, Number(job.progress) || 0));
  const progress = $('progress', row);
  progress.hidden = state !== 'running';
  progress.setAttribute('aria-label', name);
  progress.value = fraction;
  $('.label strong', row).textContent = state === 'running' ? Math.min(99, Math.round(fraction * 100)) + '%' : '';

  action('download').hidden = !downloadable(job);
  action('download').title = t('savePC');
  const active = jobGroup(job) === 'active';
  action('cancel').hidden = !active;
  action('remove').hidden = active;
  action('remove').disabled = action('cancel').disabled = busy.has(job.id);
  const report = action('diagnose');
  report.hidden = !(state === 'error' && job.has_diagnose);
  if (!report.hidden) {
    report.href = fileUrl(job.id, 'diagnose');
    report.download = 'clip-direct-diagnose-' + job.id.slice(0, 12) + '.json';
    report.title = t('reportHint');
  }
  const ranges = job.clip_ranges?.map(([start, end]) => span(start, end)).join('  /  ');
  $('.facts', row).textContent = [
    ranges,
    job.clip_encode_mode && t(job.clip_encode_mode), job.post_render && t('render'), job.browser_fetch && t('browser'),
  ].filter(Boolean).join('  ·  ');
  const p = $('.detail p', row);
  const message = details(job).replace(/https?:\/\/[^\s"'<>]+/gi, url => host({ url }) || '…');
  if (p.textContent !== message) p.textContent = message;
}

function buildFilters() {
  const bar = $('#filters');
  bar.replaceChildren();
  for (const key of filters) {
    const button = document.createElement('button');
    button.dataset.key = key;
    button.textContent = t(key);
    const count = document.createElement('span');
    count.className = 'count';
    button.append(count);
    button.addEventListener('click', () => {
      filter = key;
      render();
    });
    bar.append(button);
  }
}

// Reuse the same DOM nodes across polls, including focused controls and open details.
function render() {
  const query = $('#query').value.trim().toLowerCase();
  const list = $('#jobs');
  const filtered = jobs.filter(j => !query ||
    [title(j), j.page_title, host(j), clipLabel(j)].join(' ').toLowerCase().includes(query));
  for (const button of $('#filters').children) {
    const key = button.dataset.key;
    const count = key === 'all' ? filtered.length : filtered.filter(j => jobGroup(j) === key).length;
    $('.count', button).textContent = count;
    button.setAttribute('aria-pressed', filter === key);
    button.hidden = key === 'cancelled' && !count && filter !== key;
  }
  const visible = filtered.filter(j => filter === 'all' || jobGroup(j) === filter);
  $('#clearList').disabled = connection !== 'online' || busy.size > 0 || !jobs.some(removable);
  const ids = new Set(visible.map(job => job.id));
  for (const [id, row] of rows) {
    if (ids.has(id)) continue;
    row.remove();
    rows.delete(id);
  }
  let next = list.firstElementChild;
  for (const job of visible) {
    const row = rows.get(job.id) || createRow(job);
    if (row !== next) list.insertBefore(row, next);
    else next = next.nextElementSibling;
    updateRow(row, job);
  }
  $('#loading').hidden = loaded || connection === 'offline';
  $('#columns').hidden = !visible.length;
  $('#empty').hidden = !loaded || !!jobs.length || !!query || filter !== 'all';
  $('#noMatch').hidden = !loaded || !!visible.length || !$('#empty').hidden;
  $('.panel').hidden = !loaded && connection === 'offline';
}

function resetFilters() {
  filter = 'all';
  $('#query').value = '';
  render();
}

function preview(job) {
  $('#previewTitle').textContent = title(job);
  $('#videoError').hidden = true;
  const video = $('#video');
  // Each preview starts silently, even after unmuting the previous clip.
  video.muted = true;
  video.src = fileUrl(job.id);
  $('#previewDialog').showModal();
  video.play().catch(() => { /* Native controls allow manual playback. */ });
}

function removable(job) {
  return ['ready', 'error', 'cancelled'].includes(job.status) && !busy.has(job.id);
}

// Use the existing per-job APIs. Limit concurrent requests on the NAS and
// refresh once at the end, even if an individual file was locked.
async function changeJobs(targets, actionFor) {
  const pending = targets.filter(job => !busy.has(job.id));
  if (!pending.length) return;
  for (const job of pending) busy.add(job.id);
  $('#actionError').hidden = true;
  render();
  const removed = new Set();
  const failures = [];
  const queue = pending.values();
  async function worker() {
    for (const job of queue) {
      const path = jobPath(job.id);
      const action = actionFor(job);
      try {
        if (action === 'delete') await api(path, 'DELETE');
        else await api(path + '/' + action, 'POST', {});
        if (action !== 'cancel') removed.add(job.id);
      } catch (err) {
        failures.push(action === 'delete' && err.status === 409 ? t('deleteFailed') : errorMessage(err));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(pending.length, 4) }, worker));
  for (const job of pending) busy.delete(job.id);
  if (removed.size) {
    listRevision++;
    jobs = jobs.filter(j => !removed.has(j.id));
    const claims = claimedJobs();
    for (const id of removed) claims.delete(id);
    localStorage.setItem(CLAIMED_KEY, JSON.stringify([...claims]));
  }
  if (failures.length) {
    showError(pending.length === 1 ? failures[0] : t('clearFailed', {
      failed: failures.length, total: pending.length, reason: failures[0],
    }));
  }
  render();
  void refresh();
}

function updateRemoveDialog() {
  const { bulk, fileCount } = removal;
  const removeFile = $('#deleteFile').checked;
  const btn = $('#confirmRemove');
  btn.className = removeFile ? 'danger' : 'primary';
  const keepLabel = bulk ? 'clearList' : 'dismiss';
  const deleteLabel = bulk ? (fileCount === 1 ? 'clearDeleteOne' : 'clearDelete') : 'delete';
  btn.textContent = t(removeFile ? deleteLabel : keepLabel);
  let hint = bulk ? 'clearNoFiles' : 'removeHint';
  if (fileCount) {
    if (removeFile) hint = fileCount === 1 ? 'deleteHint' : 'deleteFilesHint';
    else hint = bulk ? 'keepFilesHint' : 'keepHint';
  }
  $('#removeHint').textContent = t(hint);
}

function confirmRemoval(job = null) {
  // Snapshot all finished jobs before confirmation. Filters only affect the
  // view. New arrivals and jobs finishing while the dialog is open are excluded.
  const bulk = !job;
  const targets = (bulk ? jobs : [job]).filter(removable);
  if (!targets.length || connection !== 'online') return;
  const fileCount = targets.filter(j => canDismiss ? downloadable(j) : j.filename).length;
  removal = { targets, bulk, fileCount, canDismiss };
  $('#removeTitle').textContent = t(bulk ? 'clearTitle' : 'removeTitle');
  const scope = $('#removeScope');
  scope.hidden = !bulk;
  scope.textContent = '';
  if (bulk) {
    const n = targets.length;
    const entries = t(n === 1 ? 'entryOne' : 'entryMany', { n });
    const files = t(fileCount === 1 ? 'fileOne' : 'fileMany', { n: fileCount });
    $('#removeName').textContent = entries + ' · ' + files;
    const hidden = targets.some(j => !rows.has(j.id));
    scope.textContent = (hidden ? t('clearFiltered') + ' ' : '') + t('clearScope');
  } else {
    $('#removeName').textContent = title(job);
  }
  // Legacy backends only support DELETE. Never offer to keep the files there.
  $('#deleteChoice').hidden = !fileCount || !canDismiss;
  $('#deleteChoice span').textContent = t(fileCount > 1 ? 'deleteFiles' : 'deleteFile');
  $('#deleteFile').checked = fileCount > 0;
  updateRemoveDialog();
  $('#removeDialog').showModal();
}

function parseTime(value) {
  const text = value.trim().replace(',', '.');
  if (!text) return null;
  if (!/^\d+(?::[0-5]?\d){0,2}(?:\.\d{1,3})?$/.test(text)) return NaN;
  return text.split(':').reduce((n, part) => n * 60 + Number(part), 0);
}

async function submitLink(event) {
  event.preventDefault();
  const submit = $('#addForm .primary');
  if (submit.disabled) return;
  const error = $('#addError');
  error.hidden = true;
  const invalid = (message, field) => {
    error.textContent = t(message);
    error.hidden = false;
    $(field).focus();
  };
  let url;
  try {
    url = new URL($('#url').value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return invalid('invalidUrl', '#url');
  } catch {
    return invalid('invalidUrl', '#url');
  }
  const start = parseTime($('#start').value);
  const end = parseTime($('#end').value);
  if (start != null && !Number.isFinite(start)) return invalid('invalidTime', '#start');
  if (end != null && (!Number.isFinite(end) || end <= (start || 0))) return invalid('invalidTime', '#end');
  const body = {
    url: url.href,
    page_title: $('#name').value.trim() || url.hostname + ' Clip',
    clip_start: start, clip_end: end,
    clip_encode_mode: $('#modeRow').hidden ? 'preserve' : $('#mode').value,
  };
  submit.disabled = true;
  try {
    await api('/api/jobs', 'POST', body);
    $('#addDialog').close();
    $('#addForm').reset();
    $('#modeRow').hidden = true;
    resetFilters();
    void refresh();
  } catch (err) {
    error.textContent = err.status === 400 ? t('rejected') : errorMessage(err);
    error.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function showConnection() {
  $('#server').dataset.state = connection;
  $('#server').textContent = t(connection);
  $('#server').title = location.host + ' · ' + t(connection);
  $('#apiError').hidden = connection !== 'offline';
  $('#apiError span').textContent = t(authRequired ? 'tokenRequired' : 'apiError');
  $('#reconnect').textContent = t(authRequired ? 'connect' : 'retry');
  $('#newJob').disabled = connection !== 'online';
}

let pollTimer;
let loading = false;
let needsRefresh = false;
async function refresh() {
  if (loading) {
    needsRefresh = true;
    return;
  }
  clearTimeout(pollTimer);
  loading = true;
  try {
    const revision = listRevision;
    const data = await api('/api/jobs');
    // A poll started before a removal must not bring those jobs back or
    // trigger another automatic browser download for a removed entry.
    if (revision !== listRevision) return;
    if (!Array.isArray(data.jobs)) throw new Error('Invalid job list');
    jobs = data.jobs.sort((a, b) => b.created_at - a.created_at);
    canDismiss = data.can_dismiss === true;
    loaded = true;
    connection = 'online';
    authRequired = false;
    autoPrompted = false;
    if ($('#tokenDialog').open) $('#tokenDialog').close();
  } catch (err) {
    connection = 'offline';
    authRequired = err.status === 401;
    if (authRequired && !autoPrompted && !$('dialog[open]')) {
      autoPrompted = true;
      $('#tokenDialog').showModal();
    }
  } finally {
    loading = false;
    const active = jobs.some(j => jobGroup(j) === 'active');
    pollTimer = setTimeout(refresh, needsRefresh ? 0 : (active && connection === 'online' ? 2000 : 5000));
    needsRefresh = false;
  }
  showConnection();
  render();
  if (connection === 'online') void saveReady();
}

function watchTabs() {
  if (!('BroadcastChannel' in window)) return;
  const channel = new BroadcastChannel('clip-direct-ui');
  const tabId = crypto.randomUUID?.() || String(Math.random());
  const peers = new Map();
  const send = type => channel.postMessage({ type, tabId });
  const update = () => {
    for (const [id, seen] of peers) {
      if (Date.now() - seen > 90000) peers.delete(id);
    }
    $('#tabWarn').hidden = !peers.size || !autoEnabled();
  };
  channel.onmessage = ({ data }) => {
    if (!data?.tabId || data.tabId === tabId) return;
    if (data.type === 'bye') peers.delete(data.tabId);
    else peers.set(data.tabId, Date.now());
    // An acknowledgement must not cause another reply.
    if (data.type === 'hello') send('present');
    update();
  };
  setInterval(() => { send('present'); update(); }, 30000);
  window.addEventListener('pagehide', () => send('bye'));
  window.addEventListener('pageshow', () => send('hello'));
  window.addEventListener('storage', update);
  $('#autoSave').addEventListener('change', update);
  send('hello');
}

async function translate(locale) {
  $('#uiLocaleSelect').value = await initUiI18n(locale);
  applyUiI18n();
  applyUiI18n($('#row').content);
  buildFilters();
  showConnection();
  render();
}

// An existing tab may outlive a deployment. Check its own server when the
// user returns or requests a refresh, never during the regular jobs poll.
function idleForUpdate() {
  return !document.hidden && !busy.size && !$('dialog[open]') &&
    filter === 'all' && !$('#query').value && !$('#mode').selectedIndex &&
    ![...document.querySelectorAll('#addForm input')].some(input => input.value);
}

let checkingVersion = false;
async function checkUiVersion() {
  if (!uiVersion || checkingVersion || !idleForUpdate()) return;
  checkingVersion = true;
  try {
    const res = await fetch('/index.html', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return;
    const latest = (await res.text()).match(/src="\/app\.js\?v=(\d+\.\d+\.\d+)"/)?.[1];
    if (latest && latest !== uiVersion && idleForUpdate()) location.reload();
  } catch {
    // The jobs request handles connection errors. Keep the current UI usable.
  } finally {
    checkingVersion = false;
  }
}

async function boot() {
  $('#uiVersion').textContent = uiVersion;
  await translate();
  $('#uiLocaleSelect').onchange = e => translate(e.target.value);
  $('#refresh').onclick = () => {
    $('#refresh').classList.add('busy');
    setTimeout(() => $('#refresh').classList.remove('busy'), 600);
    void checkUiVersion();
    void refresh();
  };
  $('#autoSave').checked = autoEnabled();
  $('#autoSave').onchange = event => {
    localStorage.setItem(AUTO_KEY, String(event.target.checked));
    if (event.target.checked) void refresh();
  };
  window.addEventListener('storage', event => {
    if (event.key === AUTO_KEY) $('#autoSave').checked = autoEnabled();
    if (event.key === TOKEN_KEY || event.key === AUTO_KEY) void refresh();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    void checkUiVersion();
    void refresh();
  });
  window.addEventListener('online', refresh);
  $('#query').oninput = render;
  $('#reset').onclick = resetFilters;
  $('#actionError button').onclick = () => { $('#actionError').hidden = true; };
  $('#reconnect').onclick = () => authRequired ? $('#tokenDialog').showModal() : refresh();
  $('#tokenForm').onsubmit = event => {
    event.preventDefault();
    const token = $('#token').value.trim();
    if (!token) return;
    localStorage.setItem(TOKEN_KEY, token);
    $('#tokenDialog').close();
    void refresh();
  };
  $('#tokenDialog').onclose = () => $('#tokenForm').reset();
  $('#newJob').onclick = () => {
    $('#addError').hidden = true;
    $('#addDialog').showModal();
  };
  $('#addForm').oninput = () => {
    $('#addError').hidden = true;
    $('#modeRow').hidden = !($('#start').value.trim() || $('#end').value.trim());
  };
  $('#addForm').onsubmit = submitLink;
  $('#clearList').onclick = () => confirmRemoval();
  $('#deleteFile').onchange = updateRemoveDialog;
  $('#removeForm').onsubmit = event => {
    event.preventDefault();
    $('#removeDialog').close();
    // Keep the action shown to the user even if a different server version
    // responds to a poll while the confirmation is open.
    const { targets, canDismiss: canKeep, bulk } = removal;
    const deleteFiles = $('#deleteFile').checked;
    removal = null;
    if (bulk) resetFilters();
    void changeJobs(targets, job => {
      if (canKeep && (!deleteFiles || !downloadable(job))) return 'dismiss';
      return 'delete';
    });
  };
  document.querySelectorAll('[data-close]').forEach(button => {
    button.onclick = () => button.closest('dialog').close();
  });
  $('#video').onerror = () => { $('#videoError').hidden = false; };
  $('#previewDialog').onclose = () => {
    $('#video').muted = true;
    $('#video').pause();
    $('#video').removeAttribute('src');
    $('#video').load();
  };
  watchTabs();
  void refresh();
}

boot().catch(err => {
  console.error('Clip-Direct setup failed', err);
  $('#loading').textContent = 'Clip-Direct · ' + err.message;
});
