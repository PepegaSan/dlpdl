import { applyI18n, initI18n, t } from './lib/i18n.js';
import { clipsForMerge, selectedClips } from './lib/jobs-client.js';
import { companionAudio, playlistRole } from './lib/media-sniffer.js';
import { openClipDirectUi } from './lib/open-ui.js';
import { formatClockTime, normalizeClockTime, parseClockTime } from './lib/format-time.js';
import { serverReachable } from './lib/server-select.js';
import { loadSettings, saveClipDraft, saveSettings } from './lib/storage.js';
const statusEl = document.getElementById('status');
const pageUrlEl = document.getElementById('pageUrl');
const nowTimeEl = document.getElementById('nowTime');
const durationEl = document.getElementById('videoDuration');
const timeline = document.getElementById('timeline');
const clipRanges = document.getElementById('clipRanges');
const pendingRange = document.getElementById('pendingRange');
const playhead = document.getElementById('playhead');
const pendingRowEl = document.getElementById('pendingRow');
const pendingEl = document.getElementById('pending');
const hintTopEl = document.getElementById('hintTop');
const clipListEl = document.getElementById('clipList');
const clipCountEl = document.getElementById('clipCount');
const clipEmptyEl = document.getElementById('clipEmpty');
const clipSummaryEl = document.getElementById('clipSummary');
const clipTransferEl = document.querySelector('.clip-transfer');
const actionsEl = document.getElementById('actions');
const btnStart = document.getElementById('btnStart');
const btnEnd = document.getElementById('btnEnd');
const btnQueueEach = document.getElementById('btnQueueEach');
const btnQueueMerge = document.getElementById('btnQueueMerge');
const btnCancelPending = document.getElementById('btnCancelPending');
const btnShowBar = document.getElementById('btnShowBar');
const btnToggleAll = document.getElementById('btnToggleAll');
const optionsLink = document.getElementById('optionsLink');
const streamSection = document.getElementById('streamSection');
const downloadSource = document.getElementById('downloadSource');
const btnRescan = document.getElementById('btnRescan');
const btnSourceFull = document.getElementById('btnSourceFull');
const sourceCount = document.getElementById('sourceCount');
const emptySources = document.getElementById('emptySources');
const streamCountEl = document.getElementById('streamCount');
const streamListEl = document.getElementById('streamList');
const btnClearStreams = document.getElementById('btnClearStreams');
const btnOpenUi = document.getElementById('btnOpenUi');
const btnFastServer = document.getElementById('btnFastServer');
const btnCopyClips = document.getElementById('btnCopyClips');
const btnPasteClips = document.getElementById('btnPasteClips');
const clipClipboardHint = document.getElementById('clipClipboardHint');
const streamPasteHint = document.getElementById('streamPasteHint');

const NO_TIME = '--:--';
const OK_STATUS = new Set(['sent', 'mergeQueued', 'cutQueued', 'streamQueued', 'clipsCopied', 'clipsPasted', 'webUiOpened', 'barShown']);
const BUSY_STATUS = new Set(['connecting', 'sending', 'sendingMerge', 'sendingCut', 'sendingStream']);
const WARN_STATUS = new Set(['noVideo', 'reloadExtension', 'noClips', 'mergeNeedTwo', 'clipboardEmpty']);

let pageUrl = null;
let pageKey = null;
let clips = [];
let pendingStart = null;
let nowSeconds = null;
let duration = 0;
let sending = false;
let editing = 0;
let editQueue = Promise.resolve();
let activeTabId = null;
let streams = [];
let audioMode = false;
let sourceRevision = 0;
let scanning = false;
let pollTimer = null;
let polling = false;
let statusKey = '';
let statusTimer = null;
let clipboardCount = 0;
let tabClips = [];
let tabPageKey = null;

document.getElementById('addonVersion').textContent = chrome.runtime.getManifest().version;
optionsLink.href = chrome.runtime.getURL('options.html');
optionsLink.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

btnOpenUi?.addEventListener('click', async () => {
  try {
    const settings = await loadSettings();
    let base = settings.clipDirectBaseUrl;
    if (settings.fastServerEnabled) {
      // Jobs may have gone to the PC instance: open the UI of the server that got the last one.
      const { cdLastServerUrl } = await chrome.storage.local.get('cdLastServerUrl');
      if (cdLastServerUrl) base = cdLastServerUrl;
    }
    await openClipDirectUi(base);
    setStatus('popup.status.webUiOpened');
  } catch (err) {
    setStatus('popup.status.webUiFailed', { error: err?.message || err });
  }
});

function sendBg(action, extra = {}) {
  return chrome.runtime.sendMessage({ action, ...extra });
}

let fastTimer = null;
let fastProbeBusy = false;

/** PC pill: shows whether the PC instance is preferred and answering; a click toggles it. */
async function refreshFastServer() {
  if (!btnFastServer || fastProbeBusy) return;
  fastProbeBusy = true;
  try {
    const settings = await loadSettings();
    const url = String(settings.fastServerUrl || '').trim();
    btnFastServer.hidden = !url;
    if (!url) return;
    let state = 'off';
    if (settings.fastServerEnabled) {
      state = (await serverReachable(url, settings.apiToken)) ? 'on' : 'down';
    }
    btnFastServer.classList.toggle('is-on', state === 'on');
    btnFastServer.classList.toggle('is-down', state === 'down');
    btnFastServer.setAttribute('aria-pressed', String(settings.fastServerEnabled));
    btnFastServer.title = t(`popup.pc.${state}`, { url });
  } finally {
    fastProbeBusy = false;
  }
}

btnFastServer?.addEventListener('click', async () => {
  const settings = await loadSettings();
  await saveSettings({ fastServerEnabled: !settings.fastServerEnabled });
  await refreshFastServer();
});

function activeClipSource() {
  if (clips.length) return clips;
  if (tabClips.length) return tabClips;
  return [];
}

function hostLabelFromUrl(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function setPageUrl(url) {
  if (!url) return;
  pageUrl = url;
  pageUrlEl.hidden = false;
  pageUrlEl.textContent = hostLabelFromUrl(url) || url;
  pageUrlEl.title = url;
}

function updateClipboardUi(clipboard) {
  const count = clipboard?.clips?.length || 0;
  clipboardCount = count;
  if (btnPasteClips) {
    btnPasteClips.disabled = count === 0;
  }
  if (clipClipboardHint) {
    if (count > 0) {
      clipClipboardHint.hidden = false;
      clipClipboardHint.textContent = t('popup.clip.clipboardReady', {
        count,
        host: clipboard.fromHost || t('popup.clip.clipboardUnknownHost'),
      });
    } else {
      clipClipboardHint.hidden = true;
      clipClipboardHint.textContent = '';
    }
  }
  updateStreamPasteHint(clipboard);
  updateButtons();
}

function updateStreamPasteHint(clipboard) {
  if (!streamPasteHint) return;
  const cbCount = clipboard?.clips?.length || 0;
  const hasStreams = streams.length > 0;
  const hasLocalClips = activeClipSource().length > 0;
  if (hasStreams && !hasLocalClips && cbCount > 0) {
    streamPasteHint.hidden = false;
    streamPasteHint.textContent = t('popup.clip.pasteForStream', { count: cbCount });
  } else {
    streamPasteHint.hidden = true;
    streamPasteHint.textContent = '';
  }
}

async function refreshClipboardUi() {
  const res = await sendBg('getClipClipboard');
  updateClipboardUi(res?.clipboard || null);
}

async function copyClipsToClipboard() {
  const source = await clipsReadyToSend();
  if (!source.length) {
    setStatus('popup.status.noClips');
    return;
  }
  const host = hostLabelFromUrl(pageUrl) || hostLabelFromUrl(tabPageKey);
  const res = await sendBg('copyClipsToClipboard', {
    clips: source,
    meta: { fromHost: host, fromPage: pageUrl || '' },
  });
  if (res?.ok) {
    updateClipboardUi(res.clipboard);
    setStatus('popup.status.clipsCopied', { count: source.length });
  } else {
    setStatus('popup.status.error', { error: res?.error || '?' });
  }
}

async function pasteClipsFromClipboard() {
  await editQueue;
  const cbRes = await sendBg('getClipClipboard');
  const clipboard = cbRes?.clipboard;
  if (!clipboard?.clips?.length) {
    setStatus('popup.status.clipboardEmpty');
    return;
  }
  const tabId = await getActiveTabId();
  const res = await sendBg('importTabClips', {
    tabId,
    clips: clipboard.clips,
  });
  if (res?.ok) {
    syncClipsFromResult(res);
    renderClips();
    renderStreams();
    updateButtons();
    setStatus('popup.status.clipsPasted', { count: res.clips.length });
  } else {
    setStatus('popup.status.error', { error: res?.error || 'paste_failed' });
  }
}

function showError(error) {
  setStatus('popup.status.error', { error: error?.message || String(error) });
}

btnCopyClips.addEventListener('click', () => copyClipsToClipboard().catch(showError));
btnPasteClips.addEventListener('click', () => pasteClipsFromClipboard().catch(showError));

function syncClipsFromResult(res) {
  if (!res?.ok || !Array.isArray(res.clips)) return;
  clips = [...res.clips];
  tabClips = [...res.clips];
  const pk = res.pageKey || tabPageKey || pageKey;
  if (pk) {
    if (res.pageKey) tabPageKey = res.pageKey;
    saveClipDraft(pk, clips);
  }
}

function clipTimeErrorMessage(error) {
  if (error === 'invalid_time') return t('popup.clip.invalidTime');
  if (error === 'end_before_start') return t('popup.clip.endBeforeStart');
  return error || '?';
}

function isSelected(clip) {
  return clip.includeInMerge !== false;
}

/** Start/end in seconds, or null when the clip has no usable range. */
function clipRange(clip) {
  if (!clip) return null;
  const start = parseClockTime(clip.start);
  const end = parseClockTime(clip.end);
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

/** Index of another selected clip whose range overlaps clip `index`, or -1. */
function overlappingClip(list, ranges, index) {
  const range = ranges[index];
  if (!range || !isSelected(list[index])) return -1;
  return list.findIndex((other, j) => (
    j !== index
    && isSelected(other)
    && ranges[j]
    && ranges[j].start < range.end
    && range.start < ranges[j].end
  ));
}

/** Clip edits replace a whole session list. Order writes and wait for them before queueing. */
function queueEdit(action) {
  editing++;
  editQueue = editQueue.then(action).catch(showError).finally(() => { editing--; });
}

function buildClipRow(clip, index) {
  const li = document.createElement('li');

  const pick = document.createElement('label');
  pick.className = 'clip-pick';
  pick.title = t('popup.clip.selectTitle');
  const selectCb = document.createElement('input');
  selectCb.type = 'checkbox';
  selectCb.checked = isSelected(clip);
  selectCb.setAttribute('aria-label', `#${index + 1} · ${pick.title}`);
  selectCb.addEventListener('change', () => {
    const checked = selectCb.checked;
    queueEdit(() => setClipMergeIncluded(index, checked));
  });
  const num = document.createElement('span');
  num.className = 'clip-index';
  num.textContent = `#${index + 1}`;
  pick.appendChild(selectCb);
  pick.appendChild(num);

  const times = document.createElement('div');
  times.className = 'clip-times';

  const startInput = document.createElement('input');
  startInput.type = 'text';
  startInput.className = 'clip-time-input';
  startInput.value = clip.start || '';
  startInput.title = t('popup.clip.startTitle');
  startInput.setAttribute('aria-label', `#${index + 1} · ${startInput.title}`);
  startInput.spellcheck = false;

  const sep = document.createElement('span');
  sep.className = 'clip-time-sep';
  sep.textContent = '→';

  const endInput = document.createElement('input');
  endInput.type = 'text';
  endInput.className = 'clip-time-input';
  endInput.value = clip.end || '';
  endInput.title = t('popup.clip.endTitle');
  endInput.setAttribute('aria-label', `#${index + 1} · ${endInput.title}`);
  endInput.spellcheck = false;

  function bindTimeInput(input) {
    input.addEventListener('input', updateButtons);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const time = parseClockTime(input.value);
        if (!Number.isFinite(time)) return;
        const delta = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1);
        input.value = formatClockTime(Math.max(0, time + delta));
        updateButtons();
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        const saved = activeClipSource()[index] || clip;
        startInput.value = saved.start;
        endInput.value = saved.end;
        updateButtons();
        input.blur();
      }
    });
    input.addEventListener('blur', () => {
      const { start, end } = readTimes(li);
      if (!clipRange({ start, end })) return;
      startInput.value = start;
      endInput.value = end;
      // Saving must not replace the input or the button receiving the next click.
      queueEdit(async () => {
        const saved = activeClipSource()[index];
        if (!li.isConnected || !saved || (start === saved.start && end === saved.end)) return;
        await updateTabClipTimes(index, start, end);
      });
    });
  }

  bindTimeInput(startInput);
  bindTimeInput(endInput);

  times.appendChild(startInput);
  times.appendChild(sep);
  times.appendChild(endInput);

  const dur = document.createElement('span');
  dur.className = 'clip-dur';

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'clip-del icon-link';
  del.append(document.getElementById('deleteIcon').content.cloneNode(true));
  del.title = t('popup.clip.removeTitle');
  del.setAttribute('aria-label', `${del.title} #${index + 1}`);
  del.addEventListener('click', () => removeTabClip(index).catch(showError));

  li.appendChild(pick);
  li.appendChild(times);
  li.appendChild(dur);
  li.appendChild(del);
  return li;
}

async function updateTabClipTimes(index, start, end) {
  const tabId = await getActiveTabId();
  const res = await chrome.runtime.sendMessage({
    action: 'updateTabClipTimes',
    tabId,
    pageKey: tabPageKey || pageKey,
    index,
    start,
    end,
  });
  if (res?.ok) {
    const wasInvalid = !clipRange(activeClipSource()[index]);
    syncClipsFromResult(res);
    if (wasInvalid) renderStreams();
    updateButtons();
  } else {
    throw new Error(clipTimeErrorMessage(res?.error));
  }
  return res;
}

async function setClipMergeIncluded(index, includeInMerge) {
  const tabId = await getActiveTabId();
  const res = await chrome.runtime.sendMessage({
    action: 'setClipMergeIncluded',
    tabId,
    pageKey: tabPageKey || pageKey,
    index,
    includeInMerge,
  });
  if (res?.ok) {
    syncClipsFromResult(res);
    const checked = clipListEl.children[index]?.querySelector('input[type="checkbox"]');
    if (checked) checked.checked = includeInMerge;
    renderStreams();
    updateButtons();
  } else {
    renderClips();
    updateButtons();
    setStatus('popup.status.error', { error: res?.error || '?' });
  }
}

async function removeTabClip(index) {
  await editQueue;
  const tabId = await getActiveTabId();
  const res = await chrome.runtime.sendMessage({
    action: 'removeTabClip',
    tabId,
    pageKey: tabPageKey || pageKey,
    index,
  });
  if (res?.ok) {
    syncClipsFromResult(res);
    renderClips();
    renderStreams();
    updateButtons();
  } else {
    setStatus('popup.status.error', { error: res?.error || '?' });
  }
}

/** One message per clip that differs; sequential so the session updates don't race. */
async function setAllSelected(checked) {
  const source = activeClipSource().map((c) => ({ ...c }));
  for (let i = 0; i < source.length; i += 1) {
    if (isSelected(source[i]) !== checked) {
      await setClipMergeIncluded(i, checked);
    }
  }
}

btnToggleAll?.addEventListener('click', () => {
  const source = activeClipSource();
  queueEdit(() => setAllSelected(!source.every(isSelected)));
});

async function getActiveTabId() {
  if (activeTabId != null) return activeTabId;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  return activeTabId;
}

function streamParts(url) {
  try {
    const u = new URL(url);
    const file = u.pathname.split('/').filter(Boolean).pop() || u.pathname;
    return { host: u.hostname, file };
  } catch {
    return { host: '', file: url };
  }
}

function refererLabel(stream) {
  const ref = stream.referer || stream.origin || '';
  if (!ref) return t('popup.referer.none');
  try {
    return t('popup.referer.label', { origin: new URL(ref).origin });
  } catch {
    return t('popup.referer.label', { origin: ref });
  }
}

/** Queue buttons share a lock. A poll must not re-enable them in flight. */
async function submit(send) {
  if (sending) return;
  sending = true;
  updateButtons();
  try {
    await editQueue;
    await send();
  } catch (err) {
    showError(err);
  } finally {
    sending = false;
    updateButtons();
  }
}

async function sendStream(stream, withClips, mergeClips = false) {
  if (mergeClips) setStatus('popup.status.sendingMerge');
  else if (withClips) setStatus('popup.status.sendingCut');
  else setStatus('popup.status.sendingStream');

  let clipPayload = [];
  if (withClips) {
    const source = await clipsReadyToSend();
    clipPayload = mergeClips ? clipsForMerge(source) : selectedClips(source);
    if (mergeClips && clipPayload.length < 2) {
      setStatus('popup.status.mergeNeedTwo');
      return;
    }
    if (!clipPayload.length) {
      setStatus('popup.status.noClips');
      return;
    }
  }

  const result = await sendBg('queueStream', {
    stream, pageUrl, clips: clipPayload, mergeClips, tabId: await getActiveTabId(),
  });
  if (result?.ok) {
    const tag = serverTag(result);
    if (mergeClips) setStatus('popup.status.mergeQueued', undefined, tag);
    else if (withClips) setStatus('popup.status.cutQueued', undefined, tag);
    else setStatus('popup.status.streamQueued', undefined, tag);
  } else {
    showError(result?.errorKey ? t(result.errorKey) : result?.error || '?');
  }
}

function streamButton(className, label, title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `btn ${className}`;
  btn.textContent = label;
  if (title) btn.title = title;
  btn.addEventListener('click', () => submit(onClick));
  return btn;
}

function sourceKind(stream) {
  const role = playlistRole(stream);
  if (role === 'audio') return t('popup.track.audio');
  if (stream.kind === 'hls') {
    const format = /\.m3u(?:[?#]|$)/i.test(stream.url) ? 'M3U' : 'M3U8';
    if (role === 'master') return 'Master · ' + format;
    if (role === 'combined' || companionAudio(stream, streams)) return t('popup.track.both') + ' · ' + format;
    if (role === 'video') return t('popup.track.video') + ' · ' + format;
    return format;
  }
  return (stream.kind === 'file' && new URL(stream.url).pathname.match(/\.(mp4|webm|mov|mkv)$/i)?.[1]
    || stream.kind || 'media').toUpperCase();
}

function showSourceChoice() {
  const manual = !!downloadSource.value;
  btnSourceFull.hidden = !manual;
  downloadSource.classList.toggle('manual', manual);
  downloadSource.title = downloadSource.selectedOptions[0]?.textContent || '';
}

function renderSourceChoices() {
  const available = streams.filter((s) => audioMode || playlistRole(s) !== 'audio');
  sourceCount.textContent = String(available.length);
  emptySources.hidden = available.length > 0;
  emptySources.textContent = t(streams.length ? 'error.audioOnlySource' : 'popup.emptySources');
  const options = [new Option(t('popup.autoSource'), '')];
  const labels = new Map();
  for (const stream of streams) {
    const url = new URL(stream.url);
    const path = url.pathname.split('/').filter(Boolean).slice(-2)
      .map((part) => part.length > 32 ? part.slice(0, 10) + '…' + part.slice(-14) : part).join('/');
    const quality = url.searchParams.get('quality') || url.searchParams.get('resolution') || '';
    const resolution = /^\d{3,4}p?$/i.test(quality) ? quality.replace(/p?$/i, 'p') : '';
    const hint = stream.inferredPlaylist ? ' (' + t('popup.inferred') + ')' : '';
    const label = [sourceKind(stream) + hint, resolution, path, url.host].filter(Boolean).join(' · ');
    const count = (labels.get(label) || 0) + 1;
    labels.set(label, count);
    const option = new Option(count > 1 ? label + ' (' + count + ')' : label, stream.url);
    option.disabled = !audioMode && playlistRole(stream) === 'audio';
    options.push(option);
  }
  downloadSource.replaceChildren(...options);
  downloadSource.value = available.find((s) => s.selected)?.url || '';
  showSourceChoice();
}

downloadSource.addEventListener('change', async () => {
  const url = downloadSource.value;
  const revision = ++sourceRevision;
  showSourceChoice();
  try {
    const result = await sendBg('selectStream', { tabId: await getActiveTabId(), url });
    if (revision !== sourceRevision) return;
    if (!result?.ok) throw new Error(t('error.sourceUnavailable'));
    for (const s of streams) s.selected = s.url === url;
  } catch (error) {
    showError(error);
    renderSourceChoices();
  }
});

btnSourceFull.addEventListener('click', () => submit(() => {
  const stream = streams.find((s) => s.url === downloadSource.value);
  if (!stream) throw new Error(t('error.sourceUnavailable'));
  return sendStream(stream, false);
}));

btnRescan.addEventListener('click', async () => {
  scanning = true;
  btnRescan.disabled = true;
  try {
    await refreshStreams(true);
    updateButtons();
  } catch (error) {
    showError(error);
  } finally {
    scanning = false;
    btnRescan.disabled = sending;
  }
});

function renderStreams() {
  streamListEl.innerHTML = '';
  streamSection.hidden = !streams.length;
  streamCountEl.textContent = String(streams.length);
  const source = activeClipSource();
  const selectedCount = selectedClips(source).length;
  const mergeCount = clipsForMerge(source).length;
  streams.forEach((stream) => {
    const li = document.createElement('li');
    const { host, file } = streamParts(stream.url);

    const head = document.createElement('div');
    head.className = 'stream-head';
    const kind = document.createElement('span');
    const audio = playlistRole(stream) === 'audio';
    kind.className = `stream-kind ${audio ? 'audio' : stream.kind || ''}`;
    kind.textContent = sourceKind(stream);
    const fileSpan = document.createElement('span');
    fileSpan.className = 'stream-file';
    fileSpan.textContent = file;
    fileSpan.title = stream.url;
    head.appendChild(kind);
    head.appendChild(fileSpan);

    const meta = document.createElement('div');
    meta.className = 'stream-meta';
    meta.textContent = host ? `${host} · ${refererLabel(stream)}` : refererLabel(stream);
    meta.title = meta.textContent;

    if (audio && !audioMode) {
      meta.textContent = t('popup.track.disabled');
      li.append(head, meta);
      streamListEl.appendChild(li);
      return;
    }

    const btnGroup = document.createElement('div');
    btnGroup.className = 'stream-btns';
    if (source.length) {
      if (selectedCount > 0) {
        btnGroup.appendChild(streamButton(
          'btn-primary with-clips',
          t('popup.stream.cutOne', { count: selectedCount }),
          t('popup.stream.cutOneTitle'),
          () => sendStream(stream, true),
        ));
      }
      if (mergeCount >= 2) {
        btnGroup.appendChild(streamButton(
          'btn-merge with-clips',
          t('popup.stream.merge', { count: mergeCount }),
          t('popup.stream.mergeTitle'),
          () => sendStream(stream, true, true),
        ));
      }
      btnGroup.appendChild(streamButton(
        '',
        t('popup.stream.full'),
        t('popup.stream.fullTitle'),
        () => sendStream(stream, false),
      ));
    } else {
      btnGroup.appendChild(streamButton(
        'btn-primary',
        t('popup.stream.send'),
        t('popup.stream.fullTitle'),
        () => sendStream(stream, false),
      ));
    }

    li.appendChild(head);
    li.appendChild(meta);
    li.appendChild(btnGroup);
    streamListEl.appendChild(li);
  });
}

function isEditingClipTime() {
  return document.activeElement?.classList?.contains('clip-time-input');
}

async function refreshStreams(scan = false) {
  const revision = ++sourceRevision;
  const tabId = await getActiveTabId();
  const [streamRes, clipsRes] = await Promise.all([
    chrome.runtime.sendMessage({ action: 'getDetectedStreams', tabId, scan }),
    chrome.runtime.sendMessage({ action: 'getTabClips', tabId }),
  ]);
  if (streamRes?.ok === false) throw new Error(streamRes.error || t('error.sourceUnavailable'));
  const nextStreams = Array.isArray(streamRes?.streams) ? streamRes.streams : [];
  const rank = (s) => {
    const role = playlistRole(s);
    if (role === 'audio') return audioMode ? 0 : 4;
    if (role === 'master') return 1;
    return s.kind === 'hls' ? 2 : 3;
  };
  nextStreams.sort((a, b) => rank(a) - rank(b));
  const nextClips = Array.isArray(clipsRes?.tabClips?.clips) ? clipsRes.tabClips.clips : [];
  const cbRes = await sendBg('getClipClipboard');
  if (revision !== sourceRevision) return;
  const clipboard = cbRes?.clipboard || null;
  // Rebuilding the lists every poll would steal hover/focus from their buttons.
  const canSyncClips = !editing && !isEditingClipTime() && !sending && !clipListEl.querySelector('.clip-bad');
  const clipsChanged = canSyncClips && JSON.stringify(nextClips) !== JSON.stringify(tabClips);
  const streamsChanged = streams.length !== nextStreams.length || nextStreams.some((s, i) => (
    s.url !== streams[i].url || s.kind !== streams[i].kind || !!s.selected !== !!streams[i].selected
    || s.referer !== streams[i].referer || s.inferredPlaylist !== streams[i].inferredPlaylist
  ));
  streams = nextStreams;
  if (streamsChanged || scan) renderSourceChoices();
  if (canSyncClips) tabPageKey = clipsRes?.tabClips?.pageKey || null;
  if (clipsChanged) {
    tabClips = nextClips;
    if (clipsRes?.tabClips) clips = [...tabClips];
    renderClips();
  }
  if (clipsChanged || streamsChanged) renderStreams();
  updateClipboardUi(clipboard);
  if (statusKey === 'popup.status.noVideo' && (streams.length || activeClipSource().length)) {
    // Embed pages: the player lives in an iframe, so the top frame has no video of its own.
    clearStatus();
  }
}

/** Keeps the "now" clock and a start set via shortcut in sync while the popup is open. */
async function refreshLive() {
  const state = await sendBg('getVideoState');
  if (!state || state.error === 'context_invalidated' || state.hint === 'reload_tab') return;
  setPageUrl(state.pageUrl);
  if ('pendingStart' in state) pendingStart = state.pendingStart || null;
  nowSeconds = state.ok && Number.isFinite(state.currentTime) ? state.currentTime : null;
  duration = Number.isFinite(state.duration) ? state.duration : 0;
  if (state.ok) {
    btnStart.disabled = false;
    if (statusKey === 'popup.status.noVideo' || statusKey === 'popup.status.connecting') {
      clearStatus();
    }
  }
  updateButtons();
}

async function poll() {
  if (polling || scanning) return;
  polling = true;
  try {
    await Promise.all([refreshLive(), refreshStreams()]);
  } catch (error) {
    showError(error);
  } finally {
    polling = false;
  }
}

btnClearStreams?.addEventListener('click', async () => {
  ++sourceRevision;
  const tabId = await getActiveTabId();
  await chrome.runtime.sendMessage({ action: 'clearDetectedStreams', tabId });
  streams = [];
  renderSourceChoices();
  renderStreams();
});

function statusTone(key) {
  const name = key.replace(/^popup\.status\./, '');
  if (OK_STATUS.has(name)) return 'ok';
  if (BUSY_STATUS.has(name)) return 'busy';
  if (WARN_STATUS.has(name)) return 'warn';
  return 'error';
}

/** " → PC" when the job went to the fast server, so the user knows which Web-UI to look at. */
function serverTag(result) {
  return result?.serverRole === 'fast' ? ` ${t('popup.server.fastTag')}` : '';
}

function setStatus(keyOrText, params, suffix = '') {
  clearTimeout(statusTimer);
  statusKey = keyOrText;
  if (keyOrText.includes('.')) {
    statusEl.textContent = t(keyOrText, params) + suffix;
  } else {
    statusEl.textContent = keyOrText + suffix;
  }
  const tone = statusTone(keyOrText);
  statusEl.className = `status tone-${tone}`;
  statusEl.hidden = false;
  if (tone === 'ok') {
    statusTimer = setTimeout(clearStatus, 5000);
  }
}

function clearStatus() {
  clearTimeout(statusTimer);
  statusKey = '';
  statusEl.hidden = true;
  statusEl.textContent = '';
}

function renderClips() {
  clipListEl.innerHTML = '';
  activeClipSource().forEach((clip, index) => clipListEl.append(buildClipRow(clip, index)));
}

function timeError(clip) {
  return t(!clip.start || !clip.end ? 'popup.clip.invalidTime' : 'popup.clip.endBeforeStart');
}

function updateClipRows(source, ranges) {
  Array.from(clipListEl.children).forEach((li, index) => {
    const clip = source[index];
    if (!clip) return;
    const range = ranges[index];
    const overlap = overlappingClip(source, ranges, index);
    li.classList.toggle('clip-off', !isSelected(clip));
    li.classList.toggle('clip-bad', !range);
    li.classList.toggle('clip-overlap', overlap >= 0);
    li.querySelectorAll('.clip-time-input').forEach((input) => {
      input.setAttribute('aria-invalid', String(!range));
    });
    const durationLabel = li.querySelector('.clip-dur');
    durationLabel.textContent = range ? formatClockTime(range.end - range.start) : '!';
    if (!range) durationLabel.title = timeError(clip);
    else durationLabel.title = overlap >= 0
      ? t('popup.clip.overlap', { other: overlap + 1 })
      : t('popup.clip.durationTitle');
  });
}

function updateTimeline(source, ranges) {
  const visible = duration > 0 && nowSeconds != null;
  timeline.hidden = !visible;
  durationEl.textContent = visible ? `/ ${formatClockTime(duration)}` : '';
  if (!visible) return;
  const percent = (seconds) => Math.min(100, Math.max(0, seconds / duration * 100));
  const position = (element, start, end) => {
    element.style.left = `${percent(start)}%`;
    element.style.width = `${Math.max(0, percent(end) - percent(start))}%`;
  };
  playhead.style.left = `${percent(nowSeconds)}%`;
  const pending = parseClockTime(pendingStart);
  pendingRange.hidden = !Number.isFinite(pending);
  if (!pendingRange.hidden) position(pendingRange, pending, nowSeconds);
  clipRanges.replaceChildren();
  ranges.forEach((range, i) => {
    if (!range || range.start >= duration) return;
    const span = document.createElement('span');
    position(span, range.start, range.end);
    span.classList.toggle('off', !isSelected(source[i]));
    span.title = `#${i + 1} · ${source[i].start} – ${source[i].end}`;
    clipRanges.append(span);
  });
}

function updateClipSummary(source, ranges) {
  // Same list the send buttons use, so the numbers match what actually goes out.
  const sendable = selectedClips(source);
  const invalid = ranges.filter((range) => !range).length;
  const total = sendable.reduce((sum, clip) => {
    const range = clipRange(clip);
    return range ? sum + (range.end - range.start) : sum;
  }, 0);
  clipCountEl.hidden = !source.length;
  clipCountEl.textContent = String(source.length);
  clipEmptyEl.hidden = source.length > 0;
  clipSummaryEl.hidden = !source.length;
  let summary = t('popup.clip.summary', {
    selected: sendable.length,
    total: source.length,
    duration: formatClockTime(total),
  });
  clipSummaryEl.classList.toggle('has-error', invalid > 0);
  if (invalid) {
    const index = ranges.indexOf(null);
    summary = `#${index + 1} · ${timeError(source[index])}`;
  }
  clipSummaryEl.textContent = summary;
  btnToggleAll.hidden = source.length < 2;
  btnToggleAll.textContent = source.every(isSelected)
    ? t('popup.selectNone')
    : t('popup.selectAll');
}

function updatePending() {
  pendingRowEl.hidden = !pendingStart;
  if (!pendingStart) return;
  const elapsed = nowSeconds != null ? nowSeconds - parseClockTime(pendingStart) : NaN;
  pendingEl.textContent = elapsed >= 1
    ? t('popup.pendingRunning', { start: pendingStart, elapsed: formatClockTime(elapsed) })
    : t('popup.pendingLabel', { start: pendingStart });
}

function updateButtons() {
  const source = applyVisibleTimes(activeClipSource());
  const ranges = source.map(clipRange);
  const invalid = source.some((clip, i) => isSelected(clip) && !ranges[i]);
  const selectedCount = selectedClips(source).length;
  const mergeCount = clipsForMerge(source).length;
  btnQueueEach.disabled = sending || invalid || !pageUrl || selectedCount < 1;
  btnQueueMerge.disabled = sending || invalid || !pageUrl || mergeCount < 2;
  btnQueueEach.querySelector('span').textContent = t('popup.queueEach', { count: selectedCount });
  btnQueueMerge.querySelector('span').textContent = t('popup.queueMerge', { count: mergeCount });
  streamListEl.querySelectorAll('button').forEach((button) => {
    button.disabled = sending || (invalid && button.classList.contains('with-clips'));
  });
  actionsEl.hidden = !source.length;
  if (btnCopyClips) {
    btnCopyClips.disabled = !source.length || ranges.includes(null);
  }
  clipTransferEl.hidden = !source.length && !clipboardCount;
  // Embed pages: no video in the top frame, so the page URL rarely works — favour the stream buttons.
  actionsEl.classList.toggle('is-muted', !downloadSource.value && nowSeconds == null && streams.length > 0);
  downloadSource.disabled = sending;
  btnSourceFull.disabled = sending;
  btnClearStreams.disabled = sending;
  btnRescan.disabled = sending || scanning;
  if (btnEnd) btnEnd.disabled = !pendingStart;
  // Highlight whichever marker the user needs next.
  btnStart.classList.toggle('is-next', !pendingStart && !btnStart.disabled && nowSeconds != null);
  btnEnd.classList.toggle('is-next', !!pendingStart);
  nowTimeEl.textContent = nowSeconds != null ? formatClockTime(nowSeconds) : NO_TIME;
  hintTopEl.hidden = source.length > 0 || !!pendingStart;
  updatePending();
  updateClipRows(source, ranges);
  updateTimeline(source, ranges);
  updateClipSummary(source, ranges);
}

function applyFromState(state) {
  setPageUrl(state?.pageUrl);
  if (state?.pageKey) pageKey = state.pageKey;
  if (state?.pendingStart) pendingStart = state.pendingStart;
  else if (state && 'pendingStart' in state) pendingStart = null;
  if (Array.isArray(state?.clips)) clips = [...state.clips];
}

async function refresh() {
  const state = await sendBg('getVideoState');

  if (state?.error === 'context_invalidated' || state?.hint === 'reload_tab') {
    setStatus('popup.status.reloadExtension');
    btnStart.disabled = true;
    btnEnd.disabled = true;
    return;
  }

  applyFromState(state);
  nowSeconds = state?.ok && Number.isFinite(state.currentTime) ? state.currentTime : null;
  duration = Number.isFinite(state?.duration) ? state.duration : 0;

  if (state?.ok || pendingStart || clips.length) {
    btnStart.disabled = false;
  } else {
    setStatus(state?.error === 'no_video' ? 'popup.status.noVideo' : 'popup.status.connecting');
    btnStart.disabled = !state?.pageUrl;
  }

  renderClips();
  updateButtons();
}

async function showShortcuts() {
  try {
    const commands = await chrome.commands.getAll();
    const byName = Object.fromEntries(commands.map((c) => [c.name, c.shortcut]));
    for (const [id, name] of [['kbdStart', 'mark-start'], ['kbdEnd', 'mark-end']]) {
      const el = document.getElementById(id);
      el.textContent = byName[name] || '';
      el.hidden = !byName[name];
    }
  } catch {
    /* shortcuts are only a hint */
  }
}

btnStart.addEventListener('click', () => {
  sendBg('markStart').then((res) => {
    if (res?.ok) {
      clearStatus();
      applyFromState(res);
    } else setStatus('popup.status.startFailed');
    updateButtons();
  }).catch(showError);
});

btnEnd.addEventListener('click', () => {
  sendBg('markEnd').then((res) => {
    if (res?.ok) {
      clearStatus();
      if (res.clip) clips.push(res.clip);
      pendingStart = null;
      applyFromState(res);
      if (pageKey) saveClipDraft(pageKey, clips);
      renderClips();
      clipListEl.scrollTop = clipListEl.scrollHeight;
      renderStreams();
    } else {
      showError(clipTimeErrorMessage(res?.error));
    }
    updateButtons();
  }).catch(showError);
});

btnCancelPending.addEventListener('click', () => {
  sendBg('clearPending').then((result) => {
    if (!result?.ok) return showError(result?.error || '?');
    clearStatus();
    pendingStart = null;
    updateButtons();
  }).catch(showError);
});

btnShowBar.addEventListener('click', () => {
  sendBg('showBar').then((res) => {
    setStatus(res?.ok ? 'popup.status.barShown' : 'popup.status.reloadExtension');
  }).catch(showError);
});

btnQueueEach.addEventListener('click', () => submit(() => sendQueue(false)));
btnQueueMerge.addEventListener('click', () => submit(() => sendQueue(true)));

function readTimes(li) {
  // parseClockTime also accepts partial numeric components, e.g. "1:23abc".
  // Do not silently submit the previous value or truncate a malformed edit.
  const read = ({ value }) => {
    const text = value.trim();
    if (!/^(?:\d+[hms]?|\d+(?::\d+){1,2}(?:\.\d+)?)$/i.test(text)) return null;
    return normalizeClockTime(text);
  };
  const [start, end] = li.querySelectorAll('.clip-time-input');
  return { start: read(start), end: read(end) };
}

function applyVisibleTimes(source) {
  return source.map((clip, index) => {
    const li = clipListEl.children[index];
    return li ? { ...clip, ...readTimes(li) } : clip;
  });
}

/** What the inputs show right now — not a stale copy from before the last blur. */
async function clipsReadyToSend() {
  await editQueue;
  const previous = activeClipSource().map((c) => ({ ...c }));
  const updated = applyVisibleTimes(previous);
  for (const [index, clip] of updated.entries()) {
    if (!clipRange(clip)) {
      if (isSelected(clip)) throw new Error(timeError(clip));
      continue;
    }
    if (clip.start !== previous[index].start || clip.end !== previous[index].end) {
      await updateTabClipTimes(index, clip.start, clip.end);
    }
  }
  return updated;
}

async function sendQueue(mergeClips) {
  const sourceUrl = downloadSource.value;
  const tabId = await getActiveTabId();
  const [clipsRes, state] = await Promise.all([
    chrome.runtime.sendMessage({ action: 'getTabClips', tabId }),
    sendBg('getVideoState'),
  ]);
  if (clipsRes?.tabClips?.clips?.length) {
    tabClips = [...clipsRes.tabClips.clips];
    clips = [...tabClips];
  } else if (Array.isArray(state?.clips) && state.clips.length) {
    clips = [...state.clips];
  }
  setPageUrl(state?.pageUrl);
  const source = await clipsReadyToSend();
  const payload = mergeClips ? clipsForMerge(source) : selectedClips(source);
  if (!pageUrl || !payload.length) {
    setStatus('popup.status.noClips');
    return;
  }
  if (mergeClips && payload.length < 2) {
    setStatus('popup.status.mergeNeedTwo');
    return;
  }
  setStatus('popup.status.sending');
  const result = await chrome.runtime.sendMessage({
    action: 'queueClips',
    tabId,
    sourceUrl,
    pageUrl,
    clips: payload,
    mergeClips,
  });
  if (result?.ok) {
    setStatus('popup.status.sent', undefined, serverTag(result));
  } else if (result?.errorKey) {
    setStatus('popup.status.error', { error: t(result.errorKey) });
  } else {
    setStatus('popup.status.error', { error: result?.error || '?' });
  }
}

async function boot() {
  await initI18n();
  audioMode = (await loadSettings()).downloadType === 'audio';
  applyI18n();
  void showShortcuts();
  await refreshClipboardUi();
  await refresh();
  await refreshStreams(true);
  pollTimer = setInterval(poll, 1000);
  void refreshFastServer();
  fastTimer = setInterval(refreshFastServer, 5000);
}

boot().catch(showError);

window.addEventListener('unload', () => {
  if (pollTimer) clearInterval(pollTimer);
  if (fastTimer) clearInterval(fastTimer);
});
