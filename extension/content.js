/* Content script: classic script (no ES imports — Chrome loads this without type: module). */

function formatClockTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const sec = total % 60;
  const min = Math.floor(total / 60) % 60;
  const hr = Math.floor(total / 3600);
  if (hr > 0) {
    return `${hr}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${min}:${String(sec).padStart(2, '0')}`;
}

function parseClockTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 ? value : NaN;
  }
  const s = String(value ?? '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const compact = s.toLowerCase().match(/^(\d+)([hms])?$/);
  if (compact) {
    const n = parseInt(compact[1], 10);
    const unit = compact[2] || 's';
    if (unit === 'h') return n * 3600;
    if (unit === 'm') return n * 60;
    return n;
  }
  const parts = s.split(':').map((p) => parseFloat(p));
  if (parts.some((p) => !Number.isFinite(p))) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

function normalizeClockTime(value) {
  const sec = parseClockTime(value);
  if (!Number.isFinite(sec) || sec < 0) return null;
  return formatClockTime(sec);
}

function cdT(key, params) {
  if (typeof window.clipDirectT === 'function') {
    return window.clipDirectT(key, params);
  }
  return key;
}

function draftKeyForHref(href) {
  try {
    const url = new URL(href);
    const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      if (id) return `youtube:${id}`;
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
      const id = url.searchParams.get('v');
      if (id) return `youtube:${id}`;
    }
    url.hash = '';
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    return href;
  }
}

function submitUrlForHref(href) {
  try {
    const url = new URL(href);
    url.hash = '';
    const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')) {
      url.searchParams.delete('t');
      url.searchParams.delete('start');
    }
    return url.toString();
  } catch {
    return href;
  }
}

const CLIPS_KEY = 'clipDraftByUrl';
const BAR_HIDDEN_KEY = 'clipDirectBarHidden';
const RELOAD_HINT_ID = 'clip-direct-reload-hint';

const IS_TOP_FRAME = (() => {
  try {
    return window.top === window.self;
  } catch {
    return false;
  }
})();

let contextTeardownDone = false;
let navIntervalId = null;
let syncIntervalId = null;
let barTickId = null;

/**
 * Tell the background which clips belong to this tab. Used so the popup can
 * attach cuts to a sniffed stream URL even when the video lives in a
 * cross-origin iframe (StreamSB/Streamtape) that the popup can't reach.
 */
function reportClipsToBackground() {
  if (handleInvalidExtensionContext()) {
    return;
  }
  try {
    const key = storageKey();
    chrome.runtime.sendMessage({
      action: 'reportClips',
      clips: sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [],
      pageUrl: submitUrlForHref(location.href),
      pageKey: key,
      isTop: IS_TOP_FRAME,
    });
  } catch {
    /* ignore — background may be asleep, popup reads storage anyway */
  }
}

/** After extension reload, old tabs must refresh (F5). */
function isExtensionContextValid() {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

function handleInvalidExtensionContext() {
  if (contextTeardownDone) {
    return true;
  }
  if (isExtensionContextValid()) {
    return false;
  }
  contextTeardownDone = true;
  if (navIntervalId != null) {
    clearInterval(navIntervalId);
    navIntervalId = null;
  }
  if (syncIntervalId != null) {
    clearInterval(syncIntervalId);
    syncIntervalId = null;
  }
  removeOverlay();
  if (!document.getElementById(RELOAD_HINT_ID)) {
    const hint = document.createElement('div');
    hint.id = RELOAD_HINT_ID;
    hint.textContent = cdT('bar.reloadHint');
    hint.style.cssText =
      'position:fixed;bottom:12px;right:12px;z-index:2147483647;padding:10px 14px;' +
      'background:#b02a37;color:#fff;border-radius:8px;font:13px system-ui,sans-serif;' +
      'box-shadow:0 4px 12px rgba(0,0,0,.4);max-width:280px;';
    document.documentElement.appendChild(hint);
  }
  return true;
}

function isFiniteNum(x) {
  return typeof x === 'number' && x === x && x !== Infinity && x !== -Infinity;
}

/** chrome.storage.local — always via callback (content scripts). */
function storageLocalGet(keys) {
  if (handleInvalidExtensionContext()) {
    return Promise.resolve({});
  }
  return new Promise((resolve) => {
    if (!chrome?.storage?.local) {
      resolve({});
      return;
    }
    try {
      chrome.storage.local.get(keys, (data) => {
        if (handleInvalidExtensionContext()) {
          resolve({});
          return;
        }
        resolve(chrome.runtime.lastError ? {} : data || {});
      });
    } catch {
      handleInvalidExtensionContext();
      resolve({});
    }
  });
}

function storageLocalSet(items) {
  if (handleInvalidExtensionContext()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (!chrome?.storage?.local) {
      resolve();
      return;
    }
    try {
      chrome.storage.local.set(items, () => {
        resolve();
      });
    } catch {
      handleInvalidExtensionContext();
      resolve();
    }
  });
}

function storageLocalRemove(keys) {
  if (handleInvalidExtensionContext()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (!chrome?.storage?.local) {
      resolve();
      return;
    }
    try {
      chrome.storage.local.remove(keys, () => {
        resolve();
      });
    } catch {
      handleInvalidExtensionContext();
      resolve();
    }
  });
}

function barHiddenFromStorage(data) {
  return !!(data?.[BAR_HIDDEN_KEY] ?? data?.metubeBarHidden);
}

function safeVideoTime(video) {
  if (!video || !video.isConnected) {
    return 0;
  }
  if (typeof HTMLVideoElement !== 'undefined' && !(video instanceof HTMLVideoElement)) {
    return 0;
  }
  try {
    if (video.readyState < 1) {
      return 0;
    }
    const t = video.currentTime;
    return isFiniteNum(t) && t >= 0 ? t : 0;
  } catch {
    return 0;
  }
}

function videoArea(v) {
  try {
    if (!v?.isConnected) return 0;
    return v.clientWidth * v.clientHeight;
  } catch {
    return 0;
  }
}

function mediaUrlLooksLikeStream(url) {
  if (window.ClipDirectStreamUrl?.mediaUrlLooksLikeStream) {
    return window.ClipDirectStreamUrl.mediaUrlLooksLikeStream(url);
  }
  if (!url || typeof url !== 'string') {
    return false;
  }
  const u = url.toLowerCase();
  if (u.startsWith('blob:') || u.startsWith('data:')) {
    return false;
  }
  if (!/^https?:\/\//i.test(u)) {
    return false;
  }
  if (/\.(ts|m4s)(\?|$)/.test(u) && !u.includes('.m3u8')) {
    return false;
  }
  return /\.m3u8|m3u8%2f|format=m3u8|\.mp4|\.webm|\.mkv|cloudatacdn\.com/i.test(u);
}

function getVideoMediaUrlFromPage() {
  const video = getActiveVideo();
  if (video) {
    const urls = collectVideoSourceUrls(video);
    const fromVideo = urls.find(mediaUrlLooksLikeStream);
    if (fromVideo) {
      return Promise.resolve({ ok: true, url: fromVideo });
    }
  }
  const pageM3u8 = findM3u8UrlsInPage();
  if (pageM3u8.length) {
    return Promise.resolve({ ok: true, url: pageM3u8[0] });
  }
  if (!video) {
    return Promise.resolve({ ok: false, error: 'no_video' });
  }
  const urls = collectVideoSourceUrls(video);
  const url = urls.find(mediaUrlLooksLikeStream);
  if (!url) {
    return Promise.resolve({ ok: false, error: 'no_media_url' });
  }
  return Promise.resolve({ ok: true, url });
}

function findM3u8UrlsInPage() {
  const found = new Set();
  const re = /https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi;
  const scan = (text) => {
    if (!text) return;
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      found.add(match[0].replace(/\\/g, ''));
    }
  };
  try {
    scan(document.documentElement?.innerHTML || '');
    for (const script of document.querySelectorAll('script')) {
      scan(script.textContent || script.innerHTML || '');
    }
  } catch {
    /* ignore */
  }
  return [...found].filter(mediaUrlLooksLikeStream);
}

function collectVideoSourceUrls(video) {
  const urls = [];
  const push = (u) => {
    if (u && typeof u === 'string') {
      urls.push(u);
    }
  };
  push(video.currentSrc);
  push(video.src);
  for (const source of video.querySelectorAll('source')) {
    push(source.src);
  }
  push(video.getAttribute('data-src'));
  push(video.getAttribute('data-url'));
  return urls.filter((u) => !u.startsWith('blob:') && !u.startsWith('data:'));
}

function getActiveVideo() {
  let candidates = [];
  try {
    candidates = Array.from(document.querySelectorAll('video')).filter((v) => {
      try {
        return v.isConnected && !v.hasAttribute('data-clip-direct-preview') && v.readyState >= 1;
      } catch {
        return false;
      }
    });
  } catch {
    return null;
  }
  if (!candidates.length) {
    return null;
  }
  return candidates.reduce((best, v) => (videoArea(v) > videoArea(best) ? v : best));
}

function shouldShowBar() {
  const v = getActiveVideo();
  if (!v) return false;
  try {
    if (window.top === window.self) return true;
  } catch {
    return true;
  }
  return v.clientWidth >= 240 && v.clientHeight >= 135;
}

let pendingStart = null;
let overlayRoot = null;
let sessionBarHidden = false;
let barCollapsed = window.innerHeight < 200 || window.innerWidth < 300;
let sending = false;
let savingClip = false;
/** @type {Record<string, { start: string, end: string }[]>} */
const sessionClipsByKey = {};

function storageKey() {
  return draftKeyForHref(location.href);
}

function pendingStorageItemKey() {
  return `pending:${storageKey()}`;
}

function loadPendingFromStorage() {
  const key = pendingStorageItemKey();
  return storageLocalGet(key).then((data) => {
    const value = data[key];
    return typeof value === 'string' && value ? value : null;
  });
}

function savePendingToStorage(value) {
  const key = pendingStorageItemKey();
  if (value) {
    return storageLocalSet({ [key]: value });
  }
  return storageLocalRemove(key);
}

function ensurePendingLoaded() {
  if (pendingStart) {
    return Promise.resolve(pendingStart);
  }
  return loadPendingFromStorage().then((stored) => {
    pendingStart = stored;
    return pendingStart;
  });
}

async function persistClipsForKey(key, list) {
  sessionClipsByKey[key] = list;
  const data = await storageLocalGet(CLIPS_KEY);
  const all = data[CLIPS_KEY] || {};
  if (list.length) {
    all[key] = list;
  } else {
    delete all[key];
  }
  await storageLocalSet({ [CLIPS_KEY]: all });
}

async function loadClipsForPage() {
  const key = storageKey();
  if (sessionClipsByKey[key]?.length) {
    return [...sessionClipsByKey[key]];
  }
  const data = await storageLocalGet(CLIPS_KEY);
  const all = data[CLIPS_KEY] || {};
  const list = all[key] ? [...all[key]] : [];
  sessionClipsByKey[key] = list;
  return list;
}

async function reportStoredClipsOnce() {
  const key = storageKey();
  await loadClipsForPage();
  if (sessionClipsByKey[key]?.length) {
    reportClipsToBackground();
  }
}

async function appendClip(clip) {
  const key = storageKey();
  const list = sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [];
  list.push(clip);
  await persistClipsForKey(key, list);
  reportClipsToBackground();
  return list;
}

async function updateClipTimesAt(index, startRaw, endRaw) {
  const key = storageKey();
  if (!sessionClipsByKey[key]?.length) {
    await loadClipsForPage();
  }
  const current = sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [];
  if (!Number.isInteger(index) || index < 0 || index >= current.length) {
    return { ok: false, error: 'bad_index', clips: current, pageKey: key };
  }
  const start = normalizeClockTime(startRaw);
  const end = normalizeClockTime(endRaw);
  if (!start || !end) {
    return { ok: false, error: 'invalid_time', clips: current, pageKey: key };
  }
  const startSec = parseClockTime(start);
  const endSec = parseClockTime(end);
  if (endSec <= startSec) {
    return { ok: false, error: 'end_before_start', clips: current, pageKey: key };
  }
  current[index] = { ...current[index], start, end };
  await persistClipsForKey(key, current);
  reportClipsToBackground();
  updateOverlayUiNow();
  return { ok: true, clips: current, pageKey: key };
}

async function setClipMergeIncludedAt(index, includeInMerge) {
  const key = storageKey();
  const list = sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [];
  if (!list.length) {
    await loadClipsForPage();
  }
  const current = sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [];
  if (!Number.isInteger(index) || index < 0 || index >= current.length) {
    return { ok: false, error: 'bad_index', clips: current, pageKey: key };
  }
  current[index] = { ...current[index], includeInMerge: !!includeInMerge };
  await persistClipsForKey(key, current);
  reportClipsToBackground();
  updateOverlayUiNow();
  return { ok: true, clips: current, pageKey: key };
}

/**
 * Remove one saved clip (by index) from this frame's draft + persistent
 * storage, then re-report. Used by the popup to drop a marked section before
 * it is sent to Clip-Direct — also works for cross-origin hoster iframes, since the
 * removal message is broadcast to all frames and only the owning one acts.
 */
async function removeClipAt(index) {
  const key = storageKey();
  await loadClipsForPage();
  const list = sessionClipsByKey[key] ? [...sessionClipsByKey[key]] : [];
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return { ok: false, error: 'bad_index', clips: list, pageKey: key };
  }
  list.splice(index, 1);
  await persistClipsForKey(key, list);
  reportClipsToBackground();
  updateOverlayUiNow();
  return { ok: true, clips: list, pageKey: key };
}

async function replaceClipsForPage(clips) {
  const key = storageKey();
  const list = Array.isArray(clips) ? clips.map((c) => ({ ...c })) : [];
  await persistClipsForKey(key, list);
  reportClipsToBackground();
  updateOverlayUiNow();
  return { ok: true, clips: list, pageKey: key };
}

/** Same rule as selectedClips() in the extension: checked and end after start. */
function clipIsSendable(clip) {
  return !!clip && clip.includeInMerge !== false
    && parseClockTime(clip.end) > parseClockTime(clip.start);
}

/** Markers, pending row and send label from the pending start + this frame's clips. */
function renderBar(clips) {
  if (!overlayRoot) return;
  const btnStart = overlayRoot.querySelector('[data-action="start"]');
  const btnEnd = overlayRoot.querySelector('[data-action="end"]');
  const btnSend = overlayRoot.querySelector('[data-action="send"]');
  const pendingRow = overlayRoot.querySelector('[data-role="pending"]');
  if (!btnStart || !btnEnd || !btnSend || !pendingRow) return;
  btnStart.disabled = savingClip;
  btnEnd.disabled = !pendingStart || savingClip;
  // Highlight whichever marker comes next, like the popup.
  btnStart.classList.toggle('clip-direct-next', !pendingStart);
  btnEnd.classList.toggle('clip-direct-next', !!pendingStart);
  pendingRow.hidden = !pendingStart;
  overlayRoot.classList.toggle('marking', !!pendingStart);
  const sendable = clips.filter(clipIsSendable).length;
  // No clips sends the whole video; clips that are all unchecked/invalid send nothing.
  btnSend.querySelector('span').textContent = clips.length
    ? cdT(sendable === 1 ? 'bar.sendClip' : 'bar.sendClips', { count: sendable })
    : cdT('bar.sendFull');
  const noneSelected = clips.length > 0 && sendable === 0;
  btnSend.disabled = sending || savingClip || noneSelected;
  btnSend.title = noneSelected ? cdT('bar.sendNoneTitle') : '';
  btnSend.classList.toggle('clip-direct-primary', sendable > 0);
  tickBar();
}

/** Live clock + time since the pending start; runs only while the bar is shown. */
function tickBar() {
  if (!overlayRoot) return;
  const nowEl = overlayRoot.querySelector('[data-role="now"]');
  const pendingEl = overlayRoot.querySelector('[data-role="pending-text"]');
  const video = getActiveVideo();
  const now = video ? safeVideoTime(video) : null;
  if (nowEl) nowEl.textContent = now != null ? formatClockTime(now) : '--:--';
  if (pendingEl && pendingStart) {
    const elapsed = now != null ? now - parseClockTime(pendingStart) : NaN;
    pendingEl.textContent = elapsed >= 1
      ? cdT('bar.pendingRunning', { start: pendingStart, elapsed: formatClockTime(elapsed) })
      : cdT('bar.pending', { start: pendingStart });
  }
}

let barStatusTimer = null;

/** Keep errors visible until the next action. */
function setBarStatus(text, tone = '') {
  const el = overlayRoot?.querySelector('[data-role="status"]');
  if (!el) return;
  clearTimeout(barStatusTimer);
  el.textContent = text;
  el.hidden = !text;
  el.dataset.tone = tone;
  if (tone === 'ok' || tone === 'warn') {
    barStatusTimer = setTimeout(() => setBarStatus(''), 5000);
  }
}

function updateOverlayUiNow() {
  renderBar(sessionClipsByKey[storageKey()] || []);
}

function sendFromBar() {
  sending = true;
  updateOverlayUiNow();
  setBarStatus(cdT('bar.status.sending'), 'busy');
  return chrome.runtime.sendMessage({
    action: 'queueFromPage',
    pageUrl: submitUrlForHref(location.href),
  }).then((res) => {
    if (res?.ok) {
      setBarStatus(cdT(res.serverRole === 'fast' ? 'bar.status.sentFast' : 'bar.status.sent'), 'ok');
      return res;
    }
    const err = res?.errorKey ? cdT(res.errorKey) : (res?.error || 'error');
    setBarStatus(cdT('bar.status.sendFailed', { error: err }), 'error');
    return res;
  }).catch((err) => {
    setBarStatus(cdT('bar.status.sendFailed', { error: err?.message || String(err) }), 'error');
    return { ok: false, error: String(err?.message || err) };
  }).finally(() => {
    sending = false;
    updateOverlayUiNow();
  });
}

function setBarCollapsed(collapsed) {
  barCollapsed = collapsed;
  if (!overlayRoot) return;
  overlayRoot.classList.toggle('collapsed', collapsed);
  const toggle = overlayRoot.querySelector('[data-action="toggle"]');
  toggle.title = cdT(collapsed ? 'bar.expandTitle' : 'bar.collapseTitle');
  toggle.setAttribute('aria-label', toggle.title);
  toggle.setAttribute('aria-expanded', String(!collapsed));
}

function doMarkStart() {
  const video = getActiveVideo();
  if (!video) {
    return Promise.resolve({ ok: false, error: 'no_video' });
  }
  if (!sending) setBarStatus('');
  pendingStart = formatClockTime(safeVideoTime(video));
  updateOverlayUiNow();
  return savePendingToStorage(pendingStart).then(() => {
    updateOverlayUiNow();
    syncOverlayState();
    return {
      ok: true,
      pendingStart,
      pageUrl: submitUrlForHref(location.href),
      pageKey: storageKey(),
    };
  });
}

function doMarkEnd() {
  return ensurePendingLoaded().then((start) => {
    const video = getActiveVideo();
    if (!video) {
      return { ok: false, error: 'no_video' };
    }
    if (!start) {
      return { ok: false, error: 'no_pending_start' };
    }
    const end = formatClockTime(safeVideoTime(video));
    const clip = { start, end, includeInMerge: true };
    if (!clipIsSendable(clip)) {
      setBarStatus(cdT('popup.clip.endBeforeStart'), 'warn');
      return { ok: false, error: 'end_before_start', pendingStart: start };
    }
    if (!sending) setBarStatus('');
    savingClip = true;
    pendingStart = null;
    updateOverlayUiNow();
    return savePendingToStorage(null)
      .then(() => appendClip(clip))
      .then((clips) => ({
        ok: true,
        clip,
        clips,
        pageUrl: submitUrlForHref(location.href),
        pageKey: storageKey(),
      }))
      .finally(() => {
        savingClip = false;
        updateOverlayUiNow();
      });
  });
}

function doClearPending() {
  if (!sending) setBarStatus('');
  pendingStart = null;
  updateOverlayUiNow();
  return savePendingToStorage(null).then(() => {
    updateOverlayUiNow();
    return { ok: true };
  });
}

function getVideoStateResponse() {
  const pageUrl = submitUrlForHref(location.href);
  const pageKey = storageKey();
  return ensurePendingLoaded().then(async (pending) => {
    const clips = await loadClipsForPage();
    const video = getActiveVideo();
    if (!video) {
      return {
        ok: false,
        error: 'no_video',
        pageUrl,
        pageKey,
        pendingStart: pending,
        clips,
      };
    }
    return {
      ok: true,
      currentTime: safeVideoTime(video),
      duration: isFiniteNum(video.duration) ? video.duration : 0,
      formatted: formatClockTime(safeVideoTime(video)),
      pageUrl,
      pageKey,
      pendingStart: pending,
      clips,
    };
  });
}

function injectOverlayStyles(shadow) {
  // Keep the controls independent of the host player's button and SVG styles.
  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial !important;
      position: fixed !important;
      inset: 12px auto auto 12px !important;
      z-index: 2147483647 !important;
      direction: ltr !important;
      color-scheme: dark !important;
    }
    * { box-sizing: border-box; }
    [hidden], .collapsed > :not([data-action="toggle"]) { display: none !important; }
    .bar {
      display: grid;
      grid-template-columns: auto 1fr 1fr 1.95fr auto;
      grid-template-areas: "clock start end send hide";
      align-items: center;
      gap: 6px;
      width: 478px;
      max-height: calc(100dvh - 24px);
      overflow: auto;
      scrollbar-width: thin;
      padding: 6px;
      background: rgba(13,16,22,.96);
      border: 1px solid #354050;
      border-radius: 13px;
      color: #f2f5fa;
      box-shadow: 0 4px 18px #0005, 0 1px 3px #0004;
      font: 12px/1.35 "Segoe UI", system-ui, sans-serif;
      font-variant-numeric: tabular-nums;
      user-select: none;
    }
    button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 32px;
      padding: 4px 7px;
      cursor: pointer;
      border-radius: 7px;
      border: 1px solid #313b4b;
      background: #1b212c;
      color: inherit;
      font: inherit;
      font-weight: 600;
    }
    svg { flex: none; }
    button:hover:enabled { background: #263040; border-color: #536073; }
    button:disabled { opacity: .48; cursor: not-allowed; }
    button:focus-visible { outline: 2px solid #f2f5fa; outline-offset: 1px; }
    [data-action="start"] { grid-area: start; }
    [data-action="end"] { grid-area: end; }
    [data-action="send"] { grid-area: send; }
    .clip-direct-next {
      background: #17362f;
      border-color: #31735f;
      color: #78f3d0;
    }
    .clip-direct-next:hover:enabled { background: #21483e; border-color: #55e4bd; }
    .marking .clip-direct-next, .clip-direct-primary {
      background: #55e4bd;
      border-color: transparent;
      color: #0d181b;
    }
    .marking .clip-direct-next:hover:enabled, .clip-direct-primary:hover:enabled {
      background: #81efd1;
      border-color: transparent;
    }
    .quiet {
      background: transparent;
      border-color: transparent;
      color: #a2adbe;
      min-height: 26px;
      padding: 4px;
    }
    .quiet:hover:enabled { color: #f2f5fa; border-color: transparent; }
    [data-action="hide"] { grid-area: hide; }
    [data-action="toggle"] { grid-area: clock; min-height: 32px; justify-self: start; }
    [data-role="now"] { min-width: 46px; color: #f2f5fa; font-size: 13px; }
    .marking [data-role="now"] { color: #55e4bd; }
    .bar.collapsed {
      grid-template-areas: "clock";
      grid-template-columns: auto;
      padding: 2px;
      width: max-content;
      border-radius: 10px;
    }
    .collapsed .chevron { transform: rotate(180deg); }
    .pending, .status {
      grid-column: 1 / -1;
      border-radius: 7px;
      padding: 6px 9px;
      overflow-wrap: anywhere;
    }
    .pending {
      display: flex;
      align-items: center;
      gap: 7px;
      padding-block: 1px;
      padding-right: 3px;
      background: #162a28;
      color: #8df1d5;
    }
    .pending::before {
      content: '';
      width: 6px;
      height: 6px;
      flex: none;
      border-radius: 50%;
      background: #55e4bd;
    }
    [data-action="clear"] { margin-left: auto; color: #c3d9d4; }
    .status {
      max-height: 7em;
      overflow-y: auto;
      background: #1f2c44;
      color: #bdceff;
      user-select: text;
    }
    .status[data-tone="ok"] { background: #162a28; color: #8df1d5; }
    .status[data-tone="warn"] { background: #392d1e; color: #f4c783; }
    .status[data-tone="error"] { background: #3a2028; color: #ffabb7; }
    @media (max-width: 509px) {
      :host { inset: 6px auto auto 6px !important; }
      .bar {
        grid-template-areas: "clock hide" "start end" "send send";
        grid-template-columns: 1fr 1fr;
        width: min(226px, calc(100vw - 12px));
        max-height: calc(100dvh - 12px);
        gap: 4px;
      }
      button, [data-action="toggle"] { min-height: 28px; }
      [data-action="hide"] { justify-self: end; }
      [data-action="clear"] span { display: none; }
      .pending { font-size: 11px; }
    }
    @media (max-width: 509px) and (max-height: 160px) {
      .bar { padding: 4px; gap: 3px; }
      button, button.quiet, [data-action="toggle"] { min-height: 24px; padding-block: 1px; }
      .pending { padding-block: 0; }
    }
  `;
  shadow.appendChild(style);
}

function removeOverlay() {
  clearInterval(barTickId);
  barTickId = null;
  clearTimeout(barStatusTimer);
  overlayRoot?.getRootNode().host?.remove();
  overlayRoot = null;
}

function ensureOverlay() {
  if (overlayRoot || sessionBarHidden || !shouldShowBar()) return;
  const host = document.createElement('div');
  host.id = 'clip-direct-clip-bar';
  const shadow = host.attachShadow({ mode: 'open' });
  injectOverlayStyles(shadow);
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Clip-Direct');
  const icon = (path, cls = '') => `<svg width="15" height="15" viewBox="0 0 24 24"
    class="${cls}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  bar.innerHTML = `
    <button type="button" class="quiet" data-action="toggle">
      <svg viewBox="0 0 40 40" width="21" height="21" aria-hidden="true">
        <rect x="1" y="1" width="38" height="38" rx="11" fill="#55e4bd"/>
        <path d="M14 10H9v20h5m12-20h5v20h-5" fill="none" stroke="#0d181b"
          stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M16 14.8q0-1.6 1.4-.8l8.4 5.1q1.4.9 0 1.8L17.4 26q-1.4.8-1.4-.8z" fill="#0d181b"/>
      </svg>
      <span data-role="now">--:--</span>${icon('m6 15 6-6 6 6', 'chevron')}
    </button>
    <button type="button" data-action="start" disabled>
      ${icon('M9 4H5v16h4m3-13 7 5-7 5Z')}<span></span>
    </button>
    <button type="button" data-action="end" disabled>
      ${icon('M15 4h4v16h-4M5 7l7 5-7 5Z')}<span></span>
    </button>
    <button type="button" data-action="send" disabled>
      ${icon('m21 3-7 18-3-8-8-3 18-7Zm0 0L11 13')}<span></span>
    </button>
    <button type="button" class="quiet" data-action="hide">${icon('m6 6 12 12M6 18 18 6')}</button>
    <div class="pending" data-role="pending" hidden>
      <span data-role="pending-text"></span>
      <button type="button" class="quiet" data-action="clear">
        ${icon('M9 4 4 9l5 5M4 9h10a5.5 5.5 0 0 1 0 11h-4')}<span></span>
      </button>
    </div>
    <div class="status" data-role="status" role="status" hidden></div>
  `;
  for (const [action, key] of Object.entries({ start: 'bar.start', end: 'bar.end', clear: 'bar.cancel', hide: 'bar.hideTitle' })) {
    const button = bar.querySelector(`[data-action="${action}"]`);
    const label = button.querySelector('span');
    if (label) label.textContent = cdT(key);
    if (action === 'hide' || action === 'clear') {
      button.title = cdT(key);
      button.setAttribute('aria-label', button.title);
    }
  }
  function bindBarButton(action, handler) {
    const btn = bar.querySelector(`[data-action="${action}"]`);
    let busy = false;
    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (busy) return;
      busy = true;
      try {
        const result = await handler();
        if (result?.error === 'no_video') setBarStatus(cdT('bar.status.videoNotReady'), 'warn');
      } catch {
        if (!handleInvalidExtensionContext()) setBarStatus(cdT('bar.status.videoNotReady'), 'warn');
      } finally {
        busy = false;
      }
    });
  }

  bindBarButton('toggle', () => setBarCollapsed(!barCollapsed));
  bindBarButton('start', doMarkStart);
  bindBarButton('end', doMarkEnd);
  bindBarButton('clear', doClearPending);
  bindBarButton('send', sendFromBar);
  bindBarButton('hide', () => {
    sessionBarHidden = true;
    removeOverlay();
    return storageLocalSet({ [BAR_HIDDEN_KEY]: true });
  });

  shadow.appendChild(bar);
  document.documentElement.appendChild(host);
  overlayRoot = bar;
  setBarCollapsed(barCollapsed);
  barTickId = setInterval(tickBar, 500);
  syncOverlayState();
}

function syncOverlayState() {
  if (!overlayRoot) return;
  try {
    ensurePendingLoaded()
      .then(() => loadClipsForPage())
      .then((clips) => renderBar(clips))
      .catch(() => setBarStatus(cdT('bar.status.videoNotReady'), 'warn'));
  } catch {
    /* ignore — some players break DOM access */
  }
}

function initBar() {
  if (sessionBarHidden) return;
  const start = () => {
    storageLocalGet([BAR_HIDDEN_KEY, 'metubeBarHidden']).then((data) => {
      if (barHiddenFromStorage(data) || sessionBarHidden) return;
      if (shouldShowBar()) {
        ensureOverlay();
        return;
      }
      const obs = new MutationObserver(() => {
        if (shouldShowBar()) {
          obs.disconnect();
          ensureOverlay();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => obs.disconnect(), 60000);
    });
  };
  if (window.clipDirectI18nReady) {
    window.clipDirectI18nReady.then(start);
  } else {
    start();
  }
}

let lastHref = location.href;
navIntervalId = setInterval(() => {
  if (handleInvalidExtensionContext()) {
    return;
  }
  if (location.href !== lastHref) {
    lastHref = location.href;
    pendingStart = null;
    if (overlayRoot) syncOverlayState();
    else initBar();
  }
}, 800);

function failResponse(err) {
  return { ok: false, error: String(err?.message || err) };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Clip removal must reach the frame that actually owns the clips, which may
  // be a cross-origin hoster iframe rather than the top frame. The message is
  // broadcast to every frame; only the one whose pageKey matches acts on it.
  if (msg?.action === 'removeClip') {
    if (handleInvalidExtensionContext()) {
      sendResponse({ ok: false, error: 'context_invalidated', hint: 'reload_tab' });
      return true;
    }
    if (msg.pageKey && msg.pageKey !== storageKey()) {
      return false;
    }
    removeClipAt(Number(msg.index)).then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }

  if (msg?.action === 'replaceClips') {
    if (handleInvalidExtensionContext()) {
      sendResponse({ ok: false, error: 'context_invalidated', hint: 'reload_tab' });
      return true;
    }
    if (msg.pageKey && msg.pageKey !== storageKey() && !msg.force) {
      return false;
    }
    if (msg.force && !getActiveVideo()) {
      return false;
    }
    replaceClipsForPage(msg.clips).then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }

  if (msg?.action === 'setClipMergeIncluded') {
    if (handleInvalidExtensionContext()) {
      sendResponse({ ok: false, error: 'context_invalidated', hint: 'reload_tab' });
      return true;
    }
    if (msg.pageKey && msg.pageKey !== storageKey()) {
      return false;
    }
    setClipMergeIncludedAt(Number(msg.index), msg.includeInMerge).then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }

  if (msg?.action === 'updateClipTimes') {
    if (handleInvalidExtensionContext()) {
      sendResponse({ ok: false, error: 'context_invalidated', hint: 'reload_tab' });
      return true;
    }
    if (msg.pageKey && msg.pageKey !== storageKey()) {
      return false;
    }
    updateClipTimesAt(Number(msg.index), msg.start, msg.end).then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }

  // The popup broadcasts to every frame, including a previously collapsed player.
  if (msg?.action === 'showBar' && !handleInvalidExtensionContext()) {
    sessionBarHidden = false;
    setBarCollapsed(false);
    if (!IS_TOP_FRAME) {
      ensureOverlay();
      return false;
    }
    storageLocalSet({ [BAR_HIDDEN_KEY]: false }).then(() => {
      ensureOverlay();
      sendResponse({ ok: true });
    });
    return true;
  }

  // Popup RPC is answered only by the top frame
  // (which now also run this script via all_frames) never clobber the
  // response on normal sites. Iframes still show their own clip bar and
  // report clips to the background.
  if (!IS_TOP_FRAME) {
    return false;
  }
  if (handleInvalidExtensionContext()) {
    sendResponse({ ok: false, error: 'context_invalidated', hint: 'reload_tab' });
    return true;
  }
  if (msg?.action === 'getVideoMediaUrl') {
    getVideoMediaUrlFromPage().then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }
  if (msg?.action === 'getVideoState') {
    getVideoStateResponse().then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }
  if (msg?.action === 'markStart') {
    doMarkStart().then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }
  if (msg?.action === 'markEnd') {
    doMarkEnd().then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }
  if (msg?.action === 'clearPending') {
    doClearPending().then(sendResponse, (err) => sendResponse(failResponse(err)));
    return true;
  }
  return false;
});

if (!handleInvalidExtensionContext()) {
  initBar();
  void reportStoredClipsOnce();
}
syncIntervalId = setInterval(() => {
  if (handleInvalidExtensionContext()) {
    return;
  }
  if (overlayRoot && !overlayRoot.isConnected) removeOverlay();
  if (!overlayRoot && !sessionBarHidden && shouldShowBar()) {
    storageLocalGet([BAR_HIDDEN_KEY, 'metubeBarHidden']).then((d) => {
      if (!barHiddenFromStorage(d)) ensureOverlay();
    });
  } else if (overlayRoot) {
    syncOverlayState();
  }
}, 2000);
