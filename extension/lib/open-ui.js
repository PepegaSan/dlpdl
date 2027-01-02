/**
 * @param {string} [baseUrl] e.g. http://localhost:8090/ or http://localhost:8085/
 * @returns {string}
 */
export function normalizeClipDirectBase(baseUrl) {
  const s = String(baseUrl || '').trim();
  if (!s) return 'http://localhost:8090/';
  return s.endsWith('/') ? s : `${s}/`;
}

/** Full Web-UI URL (jobs list + PC download). */
export function clipDirectUiUrl(baseUrl) {
  return normalizeClipDirectBase(baseUrl);
}

/**
 * Focus an existing tab for this Clip-Direct host or open a new one.
 * @param {string} baseUrl
 */
export async function openClipDirectUi(baseUrl, opts = {}) {
  const uiUrl = clipDirectUiUrl(baseUrl);
  const dashboard = new URL(uiUrl);
  const background = opts.background === true;
  const tabs = await chrome.tabs.query({});
  // A file, API response or different port on the same host is not the queue.
  const existing = tabs.find(tab => {
    if (!tab.url?.startsWith(dashboard.origin + '/')) return false;
    const path = new URL(tab.url).pathname;
    return path === dashboard.pathname || path === dashboard.pathname + 'index.html';
  });
  if (existing?.id != null) {
    if (!background) {
      await chrome.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) {
        await chrome.windows.update(existing.windowId, { focused: true });
      }
    }
    return { reused: true, url: uiUrl };
  }
  await chrome.tabs.create({ url: uiUrl, active: !background });
  return { reused: false, url: uiUrl };
}
