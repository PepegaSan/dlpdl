import {
  apiFetch,
  buildPageJobPayload,
  buildStreamJobPayload,
  clipHasTimes,
  clipsForMerge,
  errorKeyForStatus,
  selectedClips,
} from './lib/jobs-client.js';
import {
  classifyMediaUrl,
  companionAudio,
  guessPlaylistUrlFromSegment,
  isHlsPlaylistUrl,
  isHlsSegmentUrl,
  isDirectMediaStreamUrl,
  isEmbedShellUrl,
  isHlsEmbedPageUrl,
  isProgressiveCdnUrl,
  isSignedMediaUrl,
  isUsableStream,
  mediaKindFromResponse,
  isTokenizedHlsCdnUrl,
  needsSniffedStreamForPage,
  playlistRole,
  preferBestStream,
  requestHeadersMap,
  usableStreams,
} from './lib/media-sniffer.js';
import { parseClockTime } from './lib/format-time.js';
import { downloadHlsWindows, encodeIngestParts, needsIngestParts } from './lib/hls-browser-fetch.js';
import {
  clearAllStreamFetchHeaders,
  clearStreamFetchHeaders,
  setStreamFetchHeaders,
} from './lib/dnr-headers.js';
import { initI18n, t } from './lib/i18n.js';
import { loadClipClipboard, saveClipClipboard } from './lib/clip-clipboard.js';
import { openClipDirectUi } from './lib/open-ui.js';
import { collectStreamCookies, mergeCookieHeader } from './lib/browser-cookies.js';
import { enrichStreamForQueue, httpHeadersForStream } from './lib/stream-headers.js';
import { loadSettings } from './lib/storage.js';
import { pickServer } from './lib/server-select.js';
import { TabSessionStore } from './lib/tab-session.js';

const BADGE_COLOR = '#22c55e';
const session = new TabSessionStore();
let lastMediaTabId = null;

try {
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
} catch {
  /* ignore */
}

function updateBadge(tabId) {
  if (tabId == null || tabId < 0) return;
  const count = streamsForTab(tabId).length;
  try {
    chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' });
  } catch {
    /* ignore */
  }
}

function recordDetectedUrl(tabId, url, meta) {
  // The job UI can play finished files. Never record its token-bearing links.
  if (/\/api\/jobs\/[^/?#]+\/file(?:[?#]|$)/i.test(url)) return;
  const kind = mediaKindFromResponse(url, meta.contentType, meta.type) || classifyMediaUrl(url);
  if (!kind) return;
  if (kind === 'hls-segment') {
    session.rememberHlsSegment(tabId, url);
    return;
  }
  if (!isDirectMediaStreamUrl(url, meta.contentType, meta.type)) return;
  session.addStream(tabId, { url, kind, ...meta });
  lastMediaTabId = tabId;
  updateBadge(tabId);
}

function shouldRememberCookies(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (/turboviplay|turbosplayer|emturbovid|cloudatacdn|dood\.video|doodstream|tnmr\.org/.test(host)) {
      return true;
    }
  } catch {
    return false;
  }
  return Boolean(
    classifyMediaUrl(url)
    || isHlsSegmentUrl(url)
    || isHlsPlaylistUrl(url)
    || isSignedMediaUrl(url)
    || isTokenizedHlsCdnUrl(url)
  );
}

function rememberTabCookies(tabId, url, cookieHeader) {
  if (!cookieHeader || tabId == null || tabId < 0) return;
  if (shouldRememberCookies(url)) {
    session.rememberRequestCookies(tabId, cookieHeader, url);
  }
}

// An opaque URL cannot be identified as media until the response arrives.
// Retain only the request context, never cookies, for this short interval.
const pendingHeaders = new Map();
const responseTypes = ['media', 'xmlhttprequest', 'other'];

function onBeforeSendHeaders(details) {
  const { tabId, url, requestHeaders, type } = details;
  if (tabId == null || tabId < 0) return;
  const headers = requestHeadersMap(requestHeaders);
  rememberTabCookies(tabId, url, headers.cookie || '');
  const context = {
    referer: headers.referer || headers.origin || '',
    origin: headers.origin || '',
    userAgent: headers['user-agent'] || '',
  };
  if (responseTypes.includes(type) && !classifyMediaUrl(url)) {
    if (pendingHeaders.size >= 128) pendingHeaders.delete(pendingHeaders.keys().next().value);
    pendingHeaders.set(details.requestId, context);
  } else {
    pendingHeaders.delete(details.requestId);
  }
  recordDetectedUrl(tabId, url, {
    type: type || '',
    ...context,
    cookie: headers.cookie || '',
    ts: Date.now(),
  });
}

function onMediaResponse(details) {
  const { tabId, url, type, initiator, documentUrl } = details;
  const context = pendingHeaders.get(details.requestId);
  pendingHeaders.delete(details.requestId);
  if (tabId == null || tabId < 0 || details.statusCode >= 300) return;
  const previous = session.streams(tabId).find((s) => s.url === url);
  const contentType = details.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
  const kind = mediaKindFromResponse(url, contentType, type);
  if (previous && !kind) return;
  // initiator is only an origin. Never overwrite the actual request Referer.
  const referer = context?.referer || previous?.referer || documentUrl || initiator || '';
  let origin = '';
  if (referer) {
    try {
      origin = new URL(referer).origin;
    } catch {
      /* ignore */
    }
  }
  recordDetectedUrl(tabId, url, {
    type: type || '',
    contentType,
    referer,
    origin: context?.origin || previous?.origin || origin,
    userAgent: context?.userAgent || '',
    ts: Date.now(),
  });
}

function normalizeStreamForQueue(stream) {
  if (!stream?.url) return stream;
  if (stream.kind === 'hls' || isHlsPlaylistUrl(stream.url)) {
    return { ...stream, kind: 'hls' };
  }
  if (isProgressiveCdnUrl(stream.url) || isSignedMediaUrl(stream.url)) {
    return { ...stream, kind: 'file' };
  }
  if (isHlsSegmentUrl(stream.url)) {
    const guessed = guessPlaylistUrlFromSegment(stream.url);
    if (guessed) {
      return { ...stream, url: guessed, kind: 'hls', inferredPlaylist: true };
    }
  }
  return stream;
}

function streamsForTab(tabId) {
  const usable = usableStreams(session.streams(tabId));
  if (usable.length) return usable;
  const seg = session.lastHlsSegmentUrl(tabId);
  const guessed = seg ? guessPlaylistUrlFromSegment(seg) : null;
  if (!guessed || !isDirectMediaStreamUrl(guessed)) return [];
  return [
    {
      url: guessed,
      kind: 'hls',
      inferredPlaylist: true,
      referer: '',
      origin: '',
      userAgent: '',
      ts: 0,
    },
  ];
}

try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        session.ready.then(() => onBeforeSendHeaders(details)).catch(() => {});
      } catch {
        /* never break the request */
      }
    },
    { urls: ['<all_urls>'] },
    ['requestHeaders', 'extraHeaders'],
  );
} catch (err) {
  console.error('Clip-Direct: sniffer registration failed', err);
}

// Read the MIME type as soon as the headers arrive. A large media request
// may still be open when the user chooses the download source.
chrome.webRequest.onHeadersReceived.addListener(
  (details) => { session.ready.then(() => onMediaResponse(details)).catch(() => {}); },
  { urls: ['<all_urls>'], types: responseTypes },
  ['responseHeaders'],
);

chrome.webRequest.onErrorOccurred.addListener(
  ({ requestId }) => { session.ready.then(() => pendingHeaders.delete(requestId)); },
  { urls: ['<all_urls>'], types: responseTypes },
);

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type === 'main_frame' && details.tabId >= 0) {
      session.ready.then(() => {
        session.clearTab(details.tabId);
        updateBadge(details.tabId);
      });
    }
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  session.ready.then(() => session.clearTab(tabId));
});

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id;
}

const LAST_SERVER_KEY = 'cdLastServerUrl';

/** Settings for a new job: the PC instance when enabled and reachable, else the main server. */
async function loadQueueSettings() {
  const settings = await pickServer(await loadSettings());
  try {
    // The popup's Web-UI button opens the server that got the last job.
    await chrome.storage.local.set({ [LAST_SERVER_KEY]: settings.clipDirectBaseUrl });
  } catch {
    /* ignore */
  }
  return settings;
}

async function jobBodyWithTabMeta(body, tabId) {
  const enriched = { ...body };
  const id = tabId ?? (await activeTabId());
  if (id != null) {
    try {
      const tab = await chrome.tabs.get(id);
      if (tab?.title) {
        enriched.page_title = tab.title;
      }
    } catch {
      /* ignore */
    }
  }
  return enriched;
}

function backendError(text, fallback) {
  try {
    const parsed = JSON.parse(text);
    if (parsed?.error) return String(parsed.error);
  } catch {
    /* plain text */
  }
  return text || fallback;
}

async function postJob(settings, body, tabId) {
  const payload = await jobBodyWithTabMeta(body, tabId);
  let res;
  try {
    res = await apiFetch(settings, 'api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    return { ok: false, errorKey: 'error.backendUnreachable', error: err.message };
  }
  const text = await res.text();
  if (!res.ok) {
    const errorKey = errorKeyForStatus(res.status);
    return {
      ok: false,
      ...(errorKey ? { errorKey } : {}),
      error: backendError(text, res.statusText),
    };
  }
  const serverRole = settings.serverRole || 'main';
  try {
    return { ok: true, data: JSON.parse(text), serverRole };
  } catch {
    return { ok: true, data: { raw: text }, serverRole };
  }
}

async function maybeOpenUi(settings, opts = {}) {
  if (!settings.openUiAfterQueue) return;
  try {
    await openClipDirectUi(settings.clipDirectBaseUrl, opts);
  } catch {
    /* ignore */
  }
}

function isClipDirectUiUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.port === '8090') return true;
    return /localhost|127\.0\.0\.1/i.test(u.hostname) && /clip-direct|8090/.test(url);
  } catch {
    return false;
  }
}

async function tabIdForQueue(hintId, streamUrl) {
  if (hintId != null && hintId >= 0) {
    return hintId;
  }
  const active = await activeTabId();
  if (active != null) {
    const owned = session.streams(active);
    if (streamUrl && owned.some((s) => s.url === streamUrl)) {
      return active;
    }
    try {
      const tab = await chrome.tabs.get(active);
      if (!isClipDirectUiUrl(tab.url || '')) {
        return active;
      }
    } catch {
      return active;
    }
  }
  if (lastMediaTabId != null && session.streams(lastMediaTabId).length) {
    return lastMediaTabId;
  }
  if (streamUrl) {
    for (const [id, list] of Object.entries(session.streamsByTab || {})) {
      if ((list || []).some((s) => s.url === streamUrl)) {
        return Number(id);
      }
    }
  }
  return active;
}

function shouldBrowserFetch(url) {
  if (!url) return false;
  if (isTokenizedHlsCdnUrl(url)) return true;
  try {
    return new URL(url).hostname.toLowerCase().endsWith('tnmr.org');
  } catch {
    return false;
  }
}

function clipWindows(clips, mergeClips) {
  const valid = mergeClips ? clipsForMerge(clips) : selectedClips(clips);
  return valid.map((c) => ({
    start: parseClockTime(c.start),
    end: parseClockTime(c.end),
  })).filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start);
}

/** @returns {Promise<boolean>} false when the backend says the job is gone/cancelled */
async function postJobProgress(settings, jobId, msg, progress) {
  try {
    const res = await apiFetch(settings, `api/jobs/${jobId}/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg, progress }),
    });
    return !(res.status === 404 || res.status === 409);
  } catch {
    return true;
  }
}

async function failBrowserJob(settings, jobId, error) {
  try {
    await apiFetch(settings, `api/jobs/${jobId}/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error }),
    });
  } catch {
    /* ignore */
  }
}

async function ingestBrowserJob(settings, jobId, blob, timelineStart, parts) {
  const params = new URLSearchParams();
  if (Number.isFinite(timelineStart)) {
    params.set('timeline_start', String(timelineStart));
  }
  if (needsIngestParts(parts)) {
    params.set('parts', encodeIngestParts(parts));
  }
  const query = params.toString();
  const res = await apiFetch(settings, `api/jobs/${jobId}/ingest${query ? `?${query}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, error: backendError(text, res.statusText) };
  }
  return { ok: true };
}

/*
 * Browser-fetch jobs run one at a time in the service worker, after the
 * popup/bar already got its answer. MV3 may kill an idle worker, so we keep it
 * alive while working and remember active jobs in storage.session: a fresh
 * worker fails whatever the previous one left behind.
 */
const ACTIVE_JOB_PREFIX = 'cdBrowserJob:';
const KEEPALIVE_MS = 20_000;
const PROGRESS_THROTTLE_MS = 700;
let browserFetchChain = Promise.resolve();
let browserFetchActive = 0;
let keepAliveTimer = null;

function holdServiceWorker(on) {
  browserFetchActive += on ? 1 : -1;
  if (browserFetchActive > 0 && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, KEEPALIVE_MS);
  } else if (browserFetchActive <= 0 && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
    browserFetchActive = 0;
  }
}

async function trackBrowserJob(jobId, active, baseUrl = '') {
  const key = `${ACTIVE_JOB_PREFIX}${jobId}`;
  try {
    if (active) {
      await chrome.storage.session.set({ [key]: { at: Date.now(), baseUrl } });
    } else {
      await chrome.storage.session.remove(key);
    }
  } catch {
    /* storage.session unavailable */
  }
}

async function failOrphanBrowserJobs() {
  let all = {};
  try {
    all = await chrome.storage.session.get(null);
  } catch {
    return;
  }
  const keys = Object.keys(all).filter((k) => k.startsWith(ACTIVE_JOB_PREFIX));
  if (!keys.length) return;
  await chrome.storage.session.remove(keys);
  const settings = await loadSettings();
  await initI18n(settings.uiLocale).catch(() => {});
  for (const key of keys) {
    // The job may live on the PC instance; fail it where it was created.
    const baseUrl = all[key]?.baseUrl;
    const target = baseUrl ? { ...settings, clipDirectBaseUrl: baseUrl } : settings;
    await failBrowserJob(target, key.slice(ACTIVE_JOB_PREFIX.length), t('progress.workerRestarted'));
  }
}

void clearAllStreamFetchHeaders();
void failOrphanBrowserJobs();

function remuxStepLabel(settings) {
  if (settings.clipEncodeMode === 'exact') return t('progress.exactCut');
  return settings.postRender ? t('progress.rerender') : t('progress.remux');
}

async function runBrowserFetch(job) {
  const { settings, jobId, stream, headers, windows } = job;
  await initI18n(settings.uiLocale).catch(() => {});
  const abort = new AbortController();
  let lastSent = 0;
  let ruleId = null;
  const onProgress = (frac, msg, info) => {
    const now = Date.now();
    if (now - lastSent < PROGRESS_THROTTLE_MS && frac < 0.96) return;
    lastSent = now;
    const label = info?.key ? t(info.key, info.params) : msg;
    void postJobProgress(settings, jobId, label, frac).then((alive) => {
      if (!alive) abort.abort();
    });
  };
  try {
    ruleId = await setStreamFetchHeaders(stream.url, headers);
    const downloaded = await downloadHlsWindows(stream.url, windows, onProgress, abort.signal, {
      audioOnly: settings.downloadType === 'audio',
      companionAudioUrl: job.companionAudioUrl,
    });
    if (!(await postJobProgress(settings, jobId, remuxStepLabel(settings), 0.91))) {
      return;
    }
    const ingested = await ingestBrowserJob(
      settings,
      jobId,
      downloaded.blob,
      downloaded.timelineStart,
      downloaded.parts,
    );
    if (!ingested.ok) {
      await failBrowserJob(settings, jobId, ingested.error || 'ingest failed');
    }
  } catch (err) {
    if (abort.signal.aborted) return;
    // Stop the segment workers that are still running for this job.
    abort.abort();
    const detail = err?.message || String(err);
    await failBrowserJob(settings, jobId, t('progress.browserFailed', { error: detail }));
  } finally {
    await clearStreamFetchHeaders(ruleId);
  }
}

function enqueueBrowserFetch(job) {
  holdServiceWorker(true);
  // The backend fails browser jobs that stay silent too long; keep queued ones alive.
  const waitPing = setInterval(() => {
    void postJobProgress(job.settings, job.jobId, t('progress.waitingBrowser'), 0);
  }, 60_000);
  const run = browserFetchChain.then(async () => {
    clearInterval(waitPing);
    try {
      await runBrowserFetch(job);
    } finally {
      await trackBrowserJob(job.jobId, false);
      holdServiceWorker(false);
    }
  });
  browserFetchChain = run.catch(() => {});
}

async function queueStreamBrowser(stream, pageUrl, tabUrl, clips, mergeClips, tabId, mergedCookies, settings, companionAudioUrl) {
  const headers = httpHeadersForStream(stream, pageUrl, tabUrl, mergedCookies);
  const body = buildStreamJobPayload(
    settings,
    stream,
    pageUrl,
    Array.isArray(clips) ? clips : [],
    !!mergeClips,
    tabUrl,
    mergedCookies,
    true,
  );
  const created = await postJob(settings, body, tabId);
  if (!created.ok) return created;
  const jobId = created.data?.id || created.data?.ids?.[0];
  if (!jobId) {
    return { ok: false, error: 'no job id' };
  }
  await trackBrowserJob(jobId, true, settings.clipDirectBaseUrl);
  const windows = clipWindows(clips, mergeClips);
  enqueueBrowserFetch({
    settings,
    jobId,
    stream,
    companionAudioUrl,
    headers,
    windows: mergeClips || windows.length <= 1 ? windows : windows.slice(0, 1),
  });
  await maybeOpenUi(settings, { background: true });
  return { ...created, browserFetch: true };
}

async function queueStream(stream, pageUrl, clips, mergeClips, tabHint = null) {
  if (!stream?.url) {
    return { ok: false, error: 'no_stream' };
  }
  const tabId = await tabIdForQueue(tabHint, stream.url);
  await session.ready;
  const settings = await loadQueueSettings();
  const wantsVideo = settings.downloadType !== 'audio';
  if (wantsVideo && playlistRole(stream) === 'audio') {
    return { ok: false, errorKey: 'error.audioOnlySource' };
  }
  const companion = wantsVideo ? companionAudio(stream, session.streams(tabId)) : null;
  let tabUrl = pageUrl || '';
  if (tabId != null) {
    try {
      const tab = await chrome.tabs.get(tabId);
      tabUrl = tab.url || tabUrl;
    } catch {
      /* ignore */
    }
  }
  if (isClipDirectUiUrl(tabUrl)) {
    tabUrl = pageUrl || tabUrl;
  }
  const tabCookies = tabId != null ? session.cookieHeader(tabId, stream.url) : '';
  let mergedCookies = mergeCookieHeader(stream.cookie, tabCookies);
  try {
    const apiCookies = await collectStreamCookies(stream.url, pageUrl, tabUrl);
    mergedCookies = mergeCookieHeader(stream.cookie, tabCookies, apiCookies);
  } catch (err) {
    console.warn('Clip-Direct: cookie collection failed, sending without API cookies', err);
  }
  if (mergedCookies && tabId != null) {
    session.rememberRequestCookies(tabId, mergedCookies, stream.url);
  }
  const enriched = normalizeStreamForQueue(
    enrichStreamForQueue(
      { ...stream, cookie: mergedCookies },
      pageUrl,
      tabUrl,
    ),
  );
  if (!isUsableStream(enriched)) {
    return {
      ok: false,
      errorKey: isEmbedShellUrl(enriched.url) ? 'error.embedShellNotStream' : 'error.hlsSegmentOnly',
    };
  }
  if (isTokenizedHlsCdnUrl(enriched.url)) {
    let refererHost = '';
    let streamHost = '';
    try {
      refererHost = new URL(enriched.referer || pageUrl || tabUrl || '').hostname.toLowerCase();
      streamHost = new URL(enriched.url).hostname.toLowerCase();
    } catch {
      refererHost = '';
    }
    const related = refererHost
      && streamHost
      && (refererHost === streamHost
        || refererHost.endsWith(`.${streamHost}`)
        || streamHost.endsWith(`.${refererHost}`));
    if (!refererHost || related) {
      return { ok: false, errorKey: 'error.needOriginalPage' };
    }
  }
  const list = Array.isArray(clips) ? clips : [];
  if (shouldBrowserFetch(enriched.url) || companion) {
    const valid = mergeClips ? clipsForMerge(list) : selectedClips(list);
    if (!mergeClips && valid.length > 1) {
      let last = { ok: true };
      for (const clip of valid) {
        last = await queueStreamBrowser(
          enriched, pageUrl, tabUrl, [clip], false, tabId, mergedCookies, settings, companion?.url,
        );
        if (!last.ok) return last;
      }
      return last;
    }
    return queueStreamBrowser(
      enriched, pageUrl, tabUrl, valid, !!mergeClips, tabId, mergedCookies, settings, companion?.url,
    );
  }
  const body = buildStreamJobPayload(
    settings,
    enriched,
    pageUrl,
    list,
    !!mergeClips,
    tabUrl,
    mergedCookies,
  );
  const result = await postJob(settings, body, tabId);
  if (result.ok) await maybeOpenUi(settings);
  return result;
}

// Runs in the isolated world of each frame. Query existing resources only,
// including playlists that loaded before the extension or worker was reloaded.
function readFrameSources() {
  const sources = new Set();
  const videos = Array.from(document.querySelectorAll('video'))
    .sort((a, b) => Number(a.paused) - Number(b.paused)
      || b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  for (const video of videos) {
    sources.add(video.currentSrc);
    sources.add(video.src);
    for (const child of video.querySelectorAll('source')) sources.add(child.src);
  }
  const resources = performance.getEntriesByType('resource')
    .filter((e) => /^(?:fetch|xmlhttprequest|video|audio|other)$/.test(e.initiatorType)
      && /(?:\.m3u8?|m3u8%2f|(?:format|type)=m3u8|\.mpd|\.mp4|\.webm|\.mkv|\.mov|\.m4a|\.mp3)/i.test(e.name))
    .map((e) => e.name);
  return {
    referer: location.href,
    active: videos[0]?.currentSrc || '',
    sources: [...sources].filter((s) => /^https?:\/\//i.test(s)).slice(0, 30),
    resources: [...new Set(resources)].slice(0, 250),
  };
}

async function scanTabSources(tabId) {
  if (tabId == null || tabId < 0) return null;
  let frames;
  try {
    frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: readFrameSources });
  } catch {
    return null; // e.g. browser settings pages
  }
  const known = new Set(session.streams(tabId).map((s) => s.url));
  const active = [];
  for (const { result } of frames) {
    if (!result || !/^https?:\/\//i.test(result.referer)) continue;
    const frame = new URL(result.referer);
    frame.hash = '';
    if (result.active) active.push(result.active);
    for (const url of [...result.resources, ...result.sources]) {
      if (known.has(url) || !isDirectMediaStreamUrl(url)) continue;
      known.add(url);
      const referer = new URL(url).origin === frame.origin ? frame.href : frame.origin + '/';
      recordDetectedUrl(tabId, url, { referer, ts: Date.now() });
    }
  }
  const available = streamsForTab(tabId);
  return available.find((s) => active.includes(s.url)) || null;
}

async function pickStreamForShellPage(tabId, pageUrl) {
  const active = await scanTabSources(tabId);
  const available = usableStreams(session.streams(tabId));
  if (active && !['audio', 'video'].includes(playlistRole(active))) return active;
  const observed = preferBestStream(available);
  if (observed) return observed;
  // Some pages only expose the manifest in inline player configuration.
  const res = await forwardToTab(tabId, { action: 'getVideoMediaUrl' });
  if (res?.ok && isDirectMediaStreamUrl(res.url)) {
    return { url: res.url, kind: classifyMediaUrl(res.url), referer: pageUrl };
  }
  // Let queueStream report a specific missing-video error or handle a
  // deliberate audio download if the player only exposes an audio track.
  return available.find((s) => playlistRole(s) === 'audio') || preferBestStream(streamsForTab(tabId));
}

async function queuePageOrStream(tabId, pageUrl, clips, mergeClips, sourceUrl) {
  await session.ready;
  const available = streamsForTab(tabId);
  const preferred = sourceUrl ?? available.find((s) => s.selected)?.url;
  if (preferred) {
    const picked = available.find((s) => s.url === preferred);
    if (!picked) return { ok: false, errorKey: 'error.sourceUnavailable' };
    return queueStream(picked, pageUrl, clips, mergeClips, tabId);
  }
  if (needsSniffedStreamForPage(pageUrl)) {
    const stream = await pickStreamForShellPage(tabId, pageUrl);
    if (!isUsableStream(stream)) {
      return {
        ok: false,
        errorKey: isHlsEmbedPageUrl(pageUrl) ? 'error.hlsEmbedNoStream' : 'error.shellPagePhp',
      };
    }
    return queueStream(stream, pageUrl, clips, mergeClips, tabId);
  }
  // Keep the site's extractor for ordinary pages such as YouTube and Vimeo.
  const settings = await loadQueueSettings();
  if (settings.downloadType !== 'audio' && playlistRole({ url: pageUrl }) === 'audio') {
    return { ok: false, errorKey: 'error.audioOnlySource' };
  }
  const body = buildPageJobPayload(settings, pageUrl, clips, !!mergeClips);
  const result = await postJob(settings, body, tabId);
  if (result.ok) await maybeOpenUi(settings);
  return result;
}

async function queueClips(pageUrl, clips, mergeClips, tabHint = null, sourceUrl) {
  if (!clips?.length) return { ok: false, error: 'no_clips' };
  return queuePageOrStream(await tabIdForQueue(tabHint), pageUrl, clips, mergeClips, sourceUrl);
}

async function queueFromPage(pageUrl, tabHint) {
  const tabId = await tabIdForQueue(tabHint);
  let resolvedPage = pageUrl || '';
  if (!resolvedPage && tabId != null) {
    try {
      resolvedPage = (await chrome.tabs.get(tabId)).url || '';
    } catch {
      /* ignore */
    }
  }
  await session.ready;
  const clips = session.clipEntry(tabId)?.clips || [];
  const valid = selectedClips(clips);
  // Checked clips that are all invalid must not fall through to a full download.
  if (!valid.length && clips.some((c) => clipHasTimes(c) && c.includeInMerge !== false)) {
    return { ok: false, errorKey: 'error.invalidClipRange' };
  }
  return queuePageOrStream(tabId, resolvedPage, valid, false);
}

async function sendToAllFrames(tabId, payload) {
  let frameIds = [0];
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => true,
    });
    const ids = (injected || []).map((row) => row.frameId).filter((id) => id != null);
    if (ids.length) frameIds = ids;
  } catch {
    /* chrome:// or no scripting — fall back to top frame */
  }
  const results = await Promise.all(frameIds.map(async (frameId) => {
    try {
      return await chrome.tabs.sendMessage(tabId, payload, { frameId });
    } catch {
      return null;
    }
  }));
  return results.find((r) => r?.ok) || null;
}

function keepIncludeFlags(incoming, existing) {
  if (!Array.isArray(incoming) || !existing?.length) return incoming;
  return incoming.map((clip, index) => {
    const prev = existing.find((p) => p.start === clip.start && p.end === clip.end)
      || existing[index];
    if (!prev || prev.start !== clip.start || prev.end !== clip.end) {
      return clip;
    }
    return { ...clip, includeInMerge: prev.includeInMerge !== false };
  });
}

async function forwardToTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg.includes('Receiving end does not exist')) {
      return { ok: false, error: 'no_content_script', hint: 'reload_tab' };
    }
    return { ok: false, error: msg };
  }
}

const COMMAND_ACTIONS = {
  'mark-start': 'markStart',
  'mark-end': 'markEnd',
  'show-bar': 'showBar',
};

chrome.commands?.onCommand.addListener(async (command, tab) => {
  const action = COMMAND_ACTIONS[command];
  if (!action) return;
  const tabId = tab?.id ?? (await activeTabId());
  if (tabId == null || tabId < 0) return;
  await forwardToTab(tabId, { action });
});

const localeDicts = new Map();

async function localeDict(locale) {
  const key = locale === 'de' ? 'de' : 'en';
  if (!localeDicts.has(key)) {
    const res = await fetch(chrome.runtime.getURL(`lib/locales/${key}.json`));
    if (!res.ok) throw new Error(`locale ${key}: HTTP ${res.status}`);
    localeDicts.set(key, await res.json());
  }
  return localeDicts.get(key);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.action === 'getLocaleDict') {
    localeDict(msg.locale)
      .then((dict) => sendResponse({ ok: true, dict }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.action === 'queueClips') {
    queueClips(msg.pageUrl, msg.clips, msg.mergeClips, sender?.tab?.id ?? msg.tabId, msg.sourceUrl)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.action === 'queueStream') {
    queueStream(msg.stream, msg.pageUrl, msg.clips, msg.mergeClips, sender?.tab?.id ?? msg.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.action === 'queueFromPage') {
    queueFromPage(msg.pageUrl, sender?.tab?.id ?? msg.tabId)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  if (msg?.action === 'reportClips') {
    const tabId = sender?.tab?.id;
    if (tabId != null && tabId >= 0) {
      const clips = Array.isArray(msg.clips) ? msg.clips : [];
      const existing = session.clipEntry(tabId);
      if (!clips.length) {
        if (
          existing?.clips?.length
          && existing.pageKey
          && msg.pageKey
          && msg.pageKey !== existing.pageKey
        ) {
          sendResponse({ ok: true });
          return true;
        }
        if (!existing?.clips?.length) {
          sendResponse({ ok: true });
          return true;
        }
        if (existing.pageKey && msg.pageKey && existing.pageKey !== msg.pageKey) {
          sendResponse({ ok: true });
          return true;
        }
      }
      const merged = keepIncludeFlags(clips, existing?.clips);
      session.setClips(tabId, merged, msg.pageUrl, msg.pageKey);
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.action === 'getTabClips') {
    (async () => {
      await session.ready;
      const tabId = msg.tabId ?? (await activeTabId());
      sendResponse({ ok: true, tabClips: session.clipEntry(tabId) });
    })();
    return true;
  }

  if (msg?.action === 'removeTabClip') {
    (async () => {
      const tabId = msg.tabId ?? (await activeTabId());
      const entry = session.clipEntry(tabId);
      const pageKey = msg.pageKey || entry?.pageKey || '';
      let result = { ok: false, error: 'no_clips', clips: [] };

      if (tabId != null) {
        try {
          result = await chrome.tabs.sendMessage(tabId, {
            action: 'removeClip',
            pageKey: pageKey || undefined,
            index: Number(msg.index),
          });
        } catch {
          result = { ok: false, error: 'no_content_script' };
        }
      }

      if (!result?.ok && tabId != null) {
        const fallback = session.removeClipAt(tabId, Number(msg.index));
        if (fallback.ok) {
          try {
            await chrome.tabs.sendMessage(tabId, {
              action: 'replaceClips',
              pageKey: fallback.pageKey || pageKey || undefined,
              clips: fallback.clips,
            });
          } catch {
            /* storage sync best-effort */
          }
          result = fallback;
        }
      }

      if (result?.ok && tabId != null) {
        session.setClips(
          tabId,
          result.clips,
          entry?.pageUrl || '',
          result.pageKey || pageKey,
        );
      }
      sendResponse(result);
    })();
    return true;
  }

  if (msg?.action === 'setClipMergeIncluded') {
    (async () => {
      const tabId = msg.tabId ?? (await activeTabId());
      if (tabId == null || tabId < 0) {
        sendResponse({ ok: false, error: 'no_tab' });
        return;
      }
      const fromSession = session.setClipMergeIncluded(
        tabId,
        Number(msg.index),
        msg.includeInMerge,
      );
      try {
        await sendToAllFrames(tabId, {
          action: 'setClipMergeIncluded',
          pageKey: msg.pageKey || fromSession.pageKey || undefined,
          index: Number(msg.index),
          includeInMerge: msg.includeInMerge,
        });
      } catch {
        /* session is source of truth */
      }
      const latest = session.clipEntry(tabId);
      sendResponse({
        ok: fromSession.ok || Boolean(latest?.clips?.length),
        clips: latest?.clips || fromSession.clips || [],
        pageKey: latest?.pageKey || fromSession.pageKey || '',
        error: fromSession.ok ? undefined : fromSession.error,
      });
    })();
    return true;
  }

  if (msg?.action === 'updateTabClipTimes') {
    (async () => {
      const tabId = msg.tabId ?? (await activeTabId());
      if (!tabId) {
        sendResponse({ ok: false, error: 'no_tab' });
        return;
      }
      const payload = {
        action: 'updateClipTimes',
        pageKey: msg.pageKey,
        index: Number(msg.index),
        start: msg.start,
        end: msg.end,
      };
      let result = await sendToAllFrames(tabId, payload);
      if (!result?.ok) {
        result = session.setClipTimesAt(tabId, Number(msg.index), msg.start, msg.end);
        if (result?.ok) {
          try {
            await sendToAllFrames(tabId, {
              action: 'replaceClips',
              pageKey: result.pageKey || msg.pageKey || undefined,
              clips: result.clips,
            });
          } catch {
            /* session is source of truth for the next send */
          }
        }
      }
      if (result?.ok && Array.isArray(result.clips)) {
        const entry = session.clipEntry(tabId);
        session.setClips(
          tabId,
          result.clips,
          entry?.pageUrl || '',
          result.pageKey || entry?.pageKey || '',
        );
      }
      sendResponse(result || { ok: false, error: 'no_owner' });
    })();
    return true;
  }

  if (msg?.action === 'getClipClipboard') {
    (async () => {
      const clipboard = await loadClipClipboard();
      sendResponse({ ok: true, clipboard });
    })();
    return true;
  }

  if (msg?.action === 'copyClipsToClipboard') {
    (async () => {
      const clips = Array.isArray(msg.clips) ? msg.clips : [];
      if (!clips.length) {
        sendResponse({ ok: false, error: 'no_clips' });
        return;
      }
      const clipboard = await saveClipClipboard(clips, msg.meta || {});
      sendResponse({ ok: true, clipboard });
    })();
    return true;
  }

  if (msg?.action === 'importTabClips') {
    (async () => {
      const tabId = msg.tabId ?? (await activeTabId());
      const clips = Array.isArray(msg.clips) ? msg.clips : [];
      if (!tabId) {
        sendResponse({ ok: false, error: 'no_tab' });
        return;
      }
      if (!clips.length) {
        sendResponse({ ok: false, error: 'no_clips' });
        return;
      }
      // Only frames with a video answer a forced replace (embed players live in iframes).
      const result = (await sendToAllFrames(tabId, {
        action: 'replaceClips',
        clips,
        force: true,
      })) || { ok: false, error: 'no_video_frame' };
      if (result?.ok && Array.isArray(result.clips)) {
        const entry = session.clipEntry(tabId);
        session.setClips(
          tabId,
          result.clips,
          entry?.pageUrl || '',
          result.pageKey || entry?.pageKey || '',
        );
      }
      sendResponse(result);
    })();
    return true;
  }

  if (msg?.action === 'selectStream') {
    (async () => {
      await session.ready;
      const tabId = sender?.tab?.id ?? msg.tabId ?? (await activeTabId());
      const selected = streamsForTab(tabId).find((s) => s.url === msg.url);
      if (msg.url && !selected) {
        sendResponse({ ok: false, errorKey: 'error.sourceUnavailable' });
        return;
      }
      if (selected?.inferredPlaylist) session.addStream(tabId, selected);
      sendResponse({ ok: session.selectStream(tabId, msg.url) });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg?.action === 'getDetectedStreams') {
    (async () => {
      await session.ready;
      const tabId = msg.tabId ?? (await activeTabId());
      if (msg.scan) await scanTabSources(tabId);
      sendResponse({ ok: true, streams: streamsForTab(tabId) });
    })().catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg?.action === 'clearDetectedStreams') {
    (async () => {
      await session.ready;
      const tabId = msg.tabId ?? (await activeTabId());
      if (tabId != null) {
        session.clearStreams(tabId);
        updateBadge(tabId);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  const tabActions = ['getVideoState', 'markStart', 'markEnd', 'clearPending', 'showBar'];
  if (tabActions.includes(msg?.action)) {
    (async () => {
      const tabId = msg.tabId ?? (await activeTabId());
      if (!tabId) {
        sendResponse({ ok: false, error: 'no_tab' });
        return;
      }
      sendResponse(await forwardToTab(tabId, { action: msg.action }));
    })();
    return true;
  }

  return false;
});
