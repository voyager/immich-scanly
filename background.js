import {
  getSettings, immichAssetIdFromUrl, fetchWebImage, fetchBestMedia, fetchMoving, convertToJpg,
  uploadToImmich, hasHostAccess, fetchImmichForSearch, openScanlyReverseSearch,
} from './lib.js';
import { pageMenuPatterns } from './sites.js';

// ---------- Context menu ----------
// Browsers fold an extension's items into a submenu when more than one is visible, so only one
// item is ever shown: "Find on the web" on the Immich server, "Upload to Immich" everywhere else.

const menusApi = globalThis.browser?.menus; // Firefox only

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'upload', title: 'Upload to Immich', contexts: ['image', 'video'] });
    if (pageMenuPatterns.length) {
      chrome.contextMenus.create({ id: 'upload-page', title: 'Upload to Immich', contexts: ['page'], documentUrlPatterns: pageMenuPatterns });
    }
    chrome.contextMenus.create({ id: 'ris', title: 'Find this photo on the web (Scanly)', contexts: ['image', 'page'], visible: false });
    // Chrome already lists "Options" when you right-click the toolbar icon; Firefox doesn't.
    if (menusApi?.onShown) chrome.contextMenus.create({ id: 'settings', title: 'Settings', contexts: ['action'] });
    refreshMenusForActiveTab();
  });
}

async function isImmichUrl(url) {
  const { serverUrl } = await getSettings();
  if (!url || !serverUrl) return false;
  try { return new URL(url).origin === new URL(serverUrl).origin; } catch { return false; }
}

let lastImmichState = null;
async function setMenusFor(url) {
  const onImmich = await isImmichUrl(url);
  if (onImmich === lastImmichState) return false;
  lastImmichState = onImmich;
  await chrome.contextMenus.update('upload', { visible: !onImmich }).catch(() => {});
  if (pageMenuPatterns.length) await chrome.contextMenus.update('upload-page', { visible: !onImmich }).catch(() => {});
  await chrome.contextMenus.update('ris', { visible: onImmich }).catch(() => {});
  return true;
}

async function refreshMenusForActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) setMenusFor(tab.url);
}

chrome.runtime.onInstalled.addListener(() => {
  createMenus();
  chrome.storage.sync.get('serverUrl').then(s => { if (!s.serverUrl) chrome.runtime.openOptionsPage(); });
});
chrome.runtime.onStartup.addListener(createMenus);

// Firefox/LibreWolf: adjust the menu at the moment it opens.
if (menusApi?.onShown) {
  menusApi.onShown.addListener(async (info) => {
    if (await setMenusFor(info.pageUrl)) menusApi.refresh();
  });
}
// Chrome (and a fallback for Firefox): follow the active tab.
chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then(t => setMenusFor(t.url)).catch(() => {}));
chrome.tabs.onUpdated.addListener((_id, change, tab) => { if (change.url && tab.active) setMenusFor(change.url); });
chrome.windows.onFocusChanged.addListener(() => refreshMenusForActiveTab());
chrome.storage.onChanged.addListener((changes) => { if (changes.serverUrl) { lastImmichState = null; refreshMenusForActiveTab(); } });

// ---------- Actions ----------

function notify(title, message) {
  chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: String(message).slice(0, 400) });
}

function setBadge(text, color = '#4250af') {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
}

// Shows a badge (and tooltip) on the toolbar icon for a few seconds, then clears it.
let flashTimer;
function flashBadge(text, color, title, ms = 4000) {
  clearTimeout(flashTimer);
  setBadge(text, color);
  chrome.action.setTitle({ title });
  flashTimer = setTimeout(() => {
    setBadge('');
    chrome.action.setTitle({ title: chrome.runtime.getManifest().action.default_title });
  }, ms);
}

// Errors go to a tab, because notifications are often disabled (e.g. in LibreWolf).
async function showError(message) {
  const id = crypto.randomUUID();
  await chrome.storage.session.set({ [`msg:${id}`]: { message, at: Date.now() } });
  await chrome.tabs.create({ url: chrome.runtime.getURL(`results.html?id=${id}`) });
}

async function runReverseSearch(target) {
  setBadge('…');
  try {
    const settings = await getSettings();
    const assetId = immichAssetIdFromUrl(target.srcUrl, settings.serverUrl)
      || immichAssetIdFromUrl(target.pageUrl, settings.serverUrl);
    let img;
    if (assetId) img = await fetchImmichForSearch(settings, assetId);
    else if (target.srcUrl) img = await fetchWebImage(target.srcUrl, target.tabId, target.frameId);
    else throw new Error('No photo here. Open a photo in Immich, or right-click a photo thumbnail.');
    await openScanlyReverseSearch(img.blob, img.filename, target.tabId);
    setBadge('');
  } catch (e) {
    setBadge('!', '#c0392b');
    await showError(`Reverse image search failed: ${e.message}`);
  }
}

// ---------- Upload ----------
// The upload window (tags.js) finds, downloads, names and uploads images by itself. The background
// only opens it, hands out timestamps and shows the result on the toolbar icon.

const openWindows = new Set(); // ids of open upload windows (for cascading new ones)

async function openUploadWindow(target) {
  const id = crypto.randomUUID();
  await chrome.storage.session.set({ [`tag:${id}`]: { target, at: Date.now() } });
  // Several windows can be open at once: each new one is shifted so it doesn't hide the others.
  const n = openWindows.size;
  const anchor = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const pos = anchor?.width ? {
    left: Math.round(anchor.left + Math.max(0, (anchor.width - 960) / 2) + (n % 8) * 40),
    top: Math.round(anchor.top + Math.max(0, (anchor.height - 760) / 2) + (n % 8) * 40),
  } : {};
  const options = { url: chrome.runtime.getURL(`tags.html?id=${id}`), type: 'popup', width: 960, height: 760, focused: true };
  // Chrome refuses positions that are partly off-screen; then let the browser choose one.
  const win = await chrome.windows.create({ ...options, ...pos }).catch(() => chrome.windows.create(options));
  openWindows.add(win.id);
}
chrome.windows.onRemoved.addListener((id) => openWindows.delete(id));

// Unix time in seconds, always later than the previous one, even within the same second or when
// several upload windows ask at once.
let stampQueue = Promise.resolve();
function nextStamp() {
  const next = stampQueue.then(async () => {
    const { lastStamp = 0 } = await chrome.storage.local.get('lastStamp');
    const t = Math.max(Math.floor(Date.now() / 1000) * 1000, lastStamp + 1000);
    await chrome.storage.local.set({ lastStamp: t });
    return String(t / 1000);
  });
  stampQueue = next.catch(() => {});
  return next;
}

function finished({ saved = [], duplicates = [], warnings = [] }) {
  // Green ✓ for new photos, grey ✓ if they were already there; hover the icon for details.
  const names = [...saved, ...duplicates];
  const title = names.length === 1
    ? (saved.length ? 'Saved to Immich' : 'Already in Immich (duplicate)')
    : [saved.length && `${saved.length} saved to Immich`, duplicates.length && `${duplicates.length} already there`].filter(Boolean).join(', ');
  const details = [...names.slice(0, 5), names.length > 5 && `… and ${names.length - 5} more`, ...warnings].filter(Boolean).join('\n');
  flashBadge('✓', saved.length ? '#2e7d32' : '#7f8c8d', `${title}: ${details}`);
  notify(title, details);
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'next-stamp') {
    nextStamp().then((stamp) => sendResponse({ stamp }), (e) => sendResponse({ error: e.message }));
    return true; // async response
  }
  if (msg?.type === 'upload-finished') { finished(msg); sendResponse({ ok: true }); }
});

async function runUpload(target) {
  const settings = await getSettings();
  if (settings.askTags || target.wholePage) return openUploadWindow(target);
  // Naming and tagging are off: upload straight away, unless there's a still and a video to pick from.
  setBadge('↑');
  try {
    const media = await fetchBestMedia(target.srcUrl, target.tabId, target.frameId, target.targetElementId, target.mediaType, target.pageUrl);
    if (media.still && media.moving) { setBadge(''); return openUploadWindow(target); }
    let item = media.still || await fetchMoving(media.moving, target.tabId, target.frameId);
    if (settings.pngToJpg && media.still) item = await convertToJpg(item, 0.9);
    const r = await uploadToImmich(settings, item.blob, item.filename, target.pageUrl);
    finished({ [r.status === 'duplicate' ? 'duplicates' : 'saved']: [item.filename], warnings: r.warnings });
  } catch (e) {
    setBadge('!', '#c0392b');
    await showError(`Upload to Immich failed: ${e.message}`);
  }
}

async function siteAccessOk() {
  if (await hasHostAccess()) return true;
  await showError('Site access needed. Open the extension settings and click Save to allow access to your Immich server and the images you pick.');
  chrome.runtime.openOptionsPage();
  return false;
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'settings') { chrome.runtime.openOptionsPage(); return; }
  if (!(await siteAccessOk())) return;
  const target = {
    srcUrl: info.srcUrl, pageUrl: info.frameUrl || info.pageUrl || tab?.url,
    tabId: tab?.id, frameId: info.frameId, mediaType: info.mediaType,
    targetElementId: info.targetElementId, // Firefox only
  };
  if (info.menuItemId === 'upload' || info.menuItemId === 'upload-page') runUpload(target);
  if (info.menuItemId === 'ris') runReverseSearch(target);
});

// Toolbar icon: the same as a right-click on the page, for sites that block right-clicking.
// On Immich it searches for the open photo; elsewhere it lists the page's images for upload.
chrome.action.onClicked.addListener(async (tab) => {
  const { serverUrl, apiKey } = await getSettings();
  if (!serverUrl || !apiKey) { chrome.runtime.openOptionsPage(); return; }
  if (!(await siteAccessOk())) return;
  if (await isImmichUrl(tab.url)) runReverseSearch({ pageUrl: tab.url, tabId: tab.id });
  else runUpload({ wholePage: true, pageUrl: tab.url, tabId: tab.id, frameId: 0 });
});
