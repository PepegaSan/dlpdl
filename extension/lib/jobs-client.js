/**
 * Clip-Direct REST job payloads (clean-room).
 */

import { parseClockTime } from './format-time.js';
import { isHlsPlaylistUrl } from './media-sniffer.js';
import { httpHeadersForStream } from './stream-headers.js';

export function jobsEndpoint(baseUrl, path = 'api/jobs') {
  const base = baseUrl.replace(/\/+$/, '') + '/';
  return new URL(path.replace(/^\/+/, ''), base).toString();
}

export const TOKEN_HEADER = 'X-Clip-Direct-Token';

/**
 * fetch() against the Clip-Direct backend with the optional API token.
 * Network failures become `err.code === 'backend_unreachable'`.
 * @param {import('./storage.js').ExtensionSettings} settings
 */
export async function apiFetch(settings, path, init = {}) {
  const headers = new Headers(init.headers || {});
  const token = String(settings.apiToken || '').trim();
  if (token) headers.set(TOKEN_HEADER, token);
  try {
    return await fetch(jobsEndpoint(settings.clipDirectBaseUrl, path), { ...init, headers });
  } catch (err) {
    const wrapped = new Error(`Clip-Direct backend unreachable (${err?.message || err})`);
    wrapped.code = 'backend_unreachable';
    throw wrapped;
  }
}

/** Map a failed backend response to an i18n error key where we have one. */
export function errorKeyForStatus(status) {
  if (status === 401) return 'error.tokenRequired';
  if (status === 403) return 'error.originBlocked';
  return '';
}

export function clipHasTimes(c) {
  if (!c || typeof c !== 'object') return false;
  const { start, end } = c;
  if (start === null || start === undefined || start === '') return false;
  if (end === null || end === undefined || end === '') return false;
  return true;
}

/** End after start — the backend rejects the whole job otherwise. */
export function clipHasRange(c) {
  return clipHasTimes(c) && parseClockTime(c.end) > parseClockTime(c.start);
}

/** Clips the user kept selected (checkbox on) and that have a valid range. */
export function selectedClips(clips) {
  return (clips || []).filter((c) => clipHasRange(c) && c.includeInMerge !== false);
}

/** Clips checked for merge (exclude includeInMerge === false). */
export function clipsForMerge(clips) {
  return selectedClips(clips);
}

function baseFields(settings) {
  const mode = settings.clipEncodeMode === 'exact' ? 'exact' : 'preserve';
  return {
    download_type: settings.downloadType,
    format: settings.format === 'any' ? 'bestvideo*+bestaudio/best' : settings.format,
    custom_name_prefix: settings.customNamePrefix,
    save_target: settings.saveTarget || 'browser',
    folder: settings.saveTarget === 'nas' ? settings.folder : '',
    clip_encode_mode: mode,
    post_render: settings.postRender === true || settings.postRender === 'true',
  };
}

function clipFields(clips, mergeClips) {
  const mapped = clips.map((c) => ({ start: c.start, end: c.end }));
  const clip_count = clips.length;
  if (clips.length === 1 && !mergeClips) {
    return {
      clip_start: clips[0].start,
      clip_end: clips[0].end,
      clip_index: 1,
      clip_count,
      clips: mapped,
    };
  }
  return {
    clip_start: null,
    clip_end: null,
    merge_clips: mergeClips,
    clip_count,
    clips: mapped,
  };
}

/** @param {import('./storage.js').ExtensionSettings} settings */
export function buildPageJobPayload(settings, pageUrl, clips, mergeClips) {
  const valid = mergeClips ? clipsForMerge(clips) : selectedClips(clips);
  return {
    url: pageUrl,
    page_url: htmlPageUrl(pageUrl),
    ytdl_options_overrides: '',
    ...baseFields(settings),
    ...clipFields(valid, mergeClips),
  };
}

function htmlPageUrl(url) {
  if (!url || isHlsPlaylistUrl(url)) return '';
  try {
    const path = new URL(url).pathname.toLowerCase();
    if (path.endsWith('.m3u8') || path.includes('/hls2') || path.includes('/hls/')) {
      return '';
    }
  } catch {
    return '';
  }
  return url;
}

function streamOverrides(stream, pageUrl, tabUrl, tabCookies = '') {
  const headers = httpHeadersForStream(stream, pageUrl, tabUrl, tabCookies);
  const overrides = { http_headers: headers };
  const hls = stream.kind === 'hls' || isHlsPlaylistUrl(stream.url || '');
  if (hls) {
    overrides.hls_use_mpegts = true;
    overrides.external_downloader = { m3u8: 'ffmpeg' };
  }
  return overrides;
}

/** @param {import('./storage.js').ExtensionSettings} settings */
export function buildStreamJobPayload(
  settings,
  stream,
  pageUrl,
  clips = [],
  mergeClips = false,
  tabUrl = '',
  tabCookies = '',
  browserFetch = false,
) {
  const valid = mergeClips ? clipsForMerge(clips) : selectedClips(clips);
  const overrides = streamOverrides(stream, pageUrl, tabUrl, tabCookies);
  const body = {
    url: stream.url,
    page_url: htmlPageUrl(pageUrl) || htmlPageUrl(tabUrl),
    ytdl_options_overrides: Object.keys(overrides).length
      ? JSON.stringify(overrides)
      : '',
    browser_fetch: !!browserFetch,
    ...baseFields(settings),
  };
  if (!valid.length) {
    return body;
  }
  return { ...body, ...clipFields(valid, mergeClips) };
}
