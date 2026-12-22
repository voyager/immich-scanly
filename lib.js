// Shared helpers: settings, Immich API, image fetching, Scanly.
import { siteMedia, siteUrlVariants } from './sites.js';

export async function getSettings() {
  const s = await chrome.storage.sync.get({ serverUrl: '', apiKey: '', albumId: '', saveSourceUrl: true, askTags: true, pngToJpg: true });
  s.serverUrl = normalizeServerUrl(s.serverUrl);
  return s;
}

// Firefox treats MV3 host permissions as optional, so they may need to be granted at runtime.
export const HOST_ORIGINS = ['http://*/*', 'https://*/*'];
export function hasHostAccess() {
  return chrome.permissions.contains({ origins: HOST_ORIGINS });
}

export function normalizeServerUrl(url) {
  if (!url) return '';
  let u = url.trim().replace(/\/+$/, '');
  u = u.replace(/\/api$/, '');
  return u;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

// Returns an Immich asset id if the URL is an Immich asset/photo URL on the configured server.
export function immichAssetIdFromUrl(url, serverUrl) {
  if (!url || !serverUrl) return null;
  let u, s;
  try { u = new URL(url); s = new URL(serverUrl); } catch { return null; }
  if (u.origin !== s.origin) return null;
  const m = u.pathname.match(new RegExp(`/api/assets/(${UUID})(/|$)`, 'i'))
        || u.pathname.match(new RegExp(`/photos/(${UUID})(/|$)`, 'i'));
  return m ? m[1] : null;
}

// ---------- Immich ----------

async function immich(settings, path, init = {}) {
  if (!settings.serverUrl || !settings.apiKey) throw new Error('Set the Immich server URL and API key in the extension options first.');
  let res;
  try {
    res = await fetch(`${settings.serverUrl}/api${path}`, {
      ...init,
      credentials: 'omit',
      headers: { 'x-api-key': settings.apiKey, Accept: 'application/json', ...(init.headers || {}) },
    });
  } catch (e) {
    throw new Error(await diagnoseNetworkError(settings.serverUrl, e));
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`Immich ${init.method || 'GET'} ${path} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    err.status = res.status; err.body = text;
    throw err;
  }
  return res;
}

// A fetch that throws never reached an HTTP response. Work out the most likely reason.
async function diagnoseNetworkError(serverUrl, err) {
  const lines = [`Could not reach ${serverUrl} (${err.message}).`];
  const granted = await chrome.permissions.contains({ origins: [`${new URL(serverUrl).origin}/*`] }).catch(() => true);
  if (!granted) {
    lines.push('Cause: the extension has no site access. Firefox: about:addons → this extension → Permissions → turn on "Access your data for all websites" (or click Save in settings and allow).');
    return lines.join('\n');
  }
  lines.push(`Is the server running and reachable from this computer? Opening ${serverUrl} in a tab should show Immich.`);
  return lines.join('\n');
}

export async function immichJson(settings, path, init) {
  return (await immich(settings, path, init)).json();
}

export async function testConnection(settings) {
  const me = await immichJson(settings, '/users/me');
  const version = await immichJson(settings, '/server/version').catch(() => null);
  return { user: me.email || me.name, version: version ? `${version.major}.${version.minor}.${version.patch}` : 'unknown' };
}

export async function listAlbums(settings) {
  const albums = await immichJson(settings, '/albums');
  return albums.map(a => ({ id: a.id, name: a.albumName })).sort((a, b) => a.name.localeCompare(b.name));
}

async function sha1Hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', buf));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}

// When the browser is also logged in to Immich's web page, its login cookie would go along with our
// requests, and Immich 4 checks that login before the API key and rejects it as cross-origin (HTTP 403
// "Cross-origin request blocked"). fetch() leaves cookies out with credentials: 'omit', but Chrome's
// XMLHttpRequest in extension pages always sends them, so a session rule strips the Cookie header
// from this extension's own requests to the server. Other tabs and the Immich web page are untouched.
async function dropImmichCookies(serverUrl) {
  const dnr = globalThis.chrome?.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return;
  try {
    const { host } = new URL(serverUrl);
    await dnr.updateSessionRules({
      removeRuleIds: [1],
      addRules: [{
        id: 1,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'cookie', operation: 'remove' }] },
        condition: { requestDomains: [host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')], initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest'] },
      }],
    });
  } catch (e) { console.warn('Could not set the cookie rule:', e); }
}

// POST /api/assets with upload progress. XMLHttpRequest reports progress but only exists in pages
// (Firefox's background page, extension windows); Chrome's service worker falls back to fetch.
async function postAsset(settings, body, checksum, onProgress) {
  await dropImmichCookies(settings.serverUrl);
  if (!onProgress || typeof XMLHttpRequest === 'undefined') {
    return immichJson(settings, '/assets', { method: 'POST', body, headers: { 'x-immich-checksum': checksum } });
  }
  return new Promise((resolve, reject) => {
    // mozAnon: Firefox sends no cookies (see dropImmichCookies). Chrome ignores it.
    const xhr = new XMLHttpRequest({ mozAnon: true });
    xhr.open('POST', `${settings.serverUrl}/api/assets`);
    xhr.setRequestHeader('x-api-key', settings.apiKey);
    xhr.setRequestHeader('x-immich-checksum', checksum);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
      } else {
        const err = new Error(`Immich POST /assets failed: HTTP ${xhr.status} ${xhr.responseText.slice(0, 300)}`);
        err.status = xhr.status; err.body = xhr.responseText;
        reject(err);
      }
    };
    xhr.onerror = async () => reject(new Error(await diagnoseNetworkError(settings.serverUrl, new Error('network error'))));
    xhr.send(body);
  });
}

// `date` is the photo's time in Immich unless the file carries its own capture date (EXIF).
export async function uploadToImmich(settings, blob, filename, sourceUrl, onProgress, date = new Date()) {
  const buf = await blob.arrayBuffer();
  const checksum = await sha1Hex(buf);
  const now = date.toISOString();

  const makeBody = (withDeviceFields) => {
    const fd = new FormData();
    fd.set('assetData', new File([buf], filename, { type: blob.type || 'application/octet-stream' }));
    fd.set('fileCreatedAt', now);
    fd.set('fileModifiedAt', now);
    if (withDeviceFields) {
      // Required by older Immich servers (v1.x); newer servers don't need them.
      fd.set('deviceAssetId', `web-${checksum}`);
      fd.set('deviceId', 'immich-scanly-extension');
    }
    return fd;
  };

  let result;
  try {
    result = await postAsset(settings, makeBody(false), checksum, onProgress);
  } catch (e) {
    if (e.status === 400 && /device/i.test(e.body || '')) {
      result = await postAsset(settings, makeBody(true), checksum, onProgress);
    } else throw e;
  }

  const warnings = [];
  if (settings.albumId) {
    try {
      await immich(settings, `/albums/${encodeURIComponent(settings.albumId)}/assets`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [result.id] }),
      });
    } catch (e) { warnings.push(`Not added to album: ${e.message}`); }
  }
  if (settings.saveSourceUrl && sourceUrl && result.status === 'created') {
    try {
      await immich(settings, `/assets/${result.id}`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: sourceUrl }),
      });
    } catch (e) { warnings.push(`Source URL not saved: ${e.message}`); }
  }
  return { id: result.id, status: result.status, warnings };
}

// Downloads the original file of an Immich asset.
export async function fetchImmichOriginal(settings, assetId) {
  const info = await immichJson(settings, `/assets/${assetId}`);
  if (info.type && info.type !== 'IMAGE') throw new Error(`Asset is a ${info.type.toLowerCase()}; Scanly's reverse search only takes images.`);
  const res = await immich(settings, `/assets/${assetId}/original`);
  const blob = await res.blob();
  return { blob, filename: info.originalFileName || `${assetId}.jpg` };
}

// ---------- Tags ----------

export async function listTags(settings) {
  const tags = await immichJson(settings, '/tags');
  return tags.map(t => ({ id: t.id, value: t.value || t.name })).sort((a, b) => a.value.localeCompare(b.value));
}

// Creates any missing tags (nested names like "Travel/Japan" are allowed), then attaches them.
export async function tagAsset(settings, assetId, names) {
  const tags = await immichJson(settings, '/tags', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tags: names }),
  });
  await immich(settings, '/tags/assets', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tagIds: tags.map(t => t.id), assetIds: [assetId] }),
  });
  return tags.map(t => t.value || t.name);
}

// ---------- Web images ----------

export function filenameFromUrl(url, mime) {
  let name = 'image';
  try { name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || 'image'); } catch {}
  // Forum attachment URLs: ".../attachments/photo-jpeg.5503379/" -> "photo.jpeg"
  name = name.replace(/-(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?)\.\d+$/i, '.$1');
  name = name.replace(/[^\w.\-]+/g, '_').slice(0, 100) || 'image';
  if (!/\.\w{2,5}$/.test(name)) {
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[mime] || 'jpg';
    name += '.' + ext;
  }
  return name;
}

// Try from the extension first (no cookies); if the site blocks that, fetch from inside the page.
// `accept` decides whether the response is the kind of file we want (an image by default).
export async function fetchWebImage(srcUrl, tabId, frameId, accept = looksLikeImage) {
  if (srcUrl.startsWith('blob:')) throw new Error('This media is streamed in pieces by the page and cannot be downloaded.');
  if (srcUrl.startsWith('data:')) {
    const blob = await (await fetch(srcUrl)).blob();
    return { blob, filename: await realFilename('image', blob) };
  }
  try {
    const res = await fetch(srcUrl, { credentials: 'omit' });
    if (res.ok) {
      const blob = await res.blob();
      if (accept(blob, srcUrl)) return { blob, filename: await realFilename(srcUrl, blob), url: srcUrl };
    }
  } catch {}
  if (tabId == null) throw new Error(`Could not download ${srcUrl}`);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId || 0] },
    args: [srcUrl],
    func: async (url) => {
      try {
        const r = await fetch(url, { credentials: 'include' });
        if (!r.ok) return { error: `HTTP ${r.status}` };
        const b = await r.blob();
        const data = await new Promise(res => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });
        return { data };
      } catch (e) { return { error: String(e) }; }
    },
  });
  if (!result || result.error) throw new Error(`Could not download: ${result?.error || 'unknown error'}`);
  const blob = await (await fetch(result.data)).blob();
  if (!accept(blob, srcUrl)) throw new Error(`Unexpected file type (${blob.type || 'unknown'}): ${srcUrl}`);
  return { blob, filename: await realFilename(srcUrl, blob), url: srcUrl };
}

export function looksLikeVideo(blob, url = '') {
  return blob.size > 0 && (blob.type.startsWith('video/')
    || ((blob.type === 'application/octet-stream' || blob.type === '') && /\.(mp4|webm|m4v|mov)(?:[?#]|$)/i.test(url)));
}

function looksLikeImage(blob) {
  return blob.size > 0 && (blob.type.startsWith('image/') || blob.type === 'application/octet-stream' || blob.type === '');
}

// ---------- Full-size image detection ----------
// A right-clicked gallery thumbnail usually points at a bigger version somewhere nearby.
// Collect candidates from the page, download them, and keep the largest real image.


// Runs in the page. Returns [{ url, kind }] for the clicked image or video, best guesses first.
// kind "video" = a video version; "poster" = a video's still frame; everything else = image candidates.
function collectCandidatesInPage(src, targetElementId, pageIndex) {
  const IMG_EXT = /\.(jpe?g|png|webp|gif|avif|heic|heif|tiff?|bmp)(?:[?#]|$)|-(jpe?g|png|webp|gif|avif|heic)\.\d+\/?(?:[?#]|$)/i;
  const VID_EXT = /\.(mp4|webm|m4v|mov)(?:[?#]|$)/i;
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch { return null; } };
  const out = [];
  const add = (u, kind) => {
    const a = u && abs(u.trim());
    if (a && a !== src && !a.startsWith('data:') && !a.startsWith('blob:')) out.push({ url: a, kind });
  };
  const videoSources = (v) => [v.currentSrc, v.src, ...[...v.querySelectorAll('source')].map(s => s.src)].filter(Boolean);
  const addVideo = (v) => {
    for (const u of videoSources(v)) if (!u.startsWith('blob:')) { add(u, 'video'); break; }
    if (v.poster) add(v.poster, 'poster');
  };

  let el = null;
  try { el = targetElementId != null && globalThis.browser?.menus?.getTargetElement(targetElementId); } catch {}

  // Found by collectPageItems() instead of a right-click.
  if (!el && pageIndex != null) el = globalThis.__immichItems?.[pageIndex] || null;

  // Right-clicked a <video>: offer the video and its poster frame.
  const video = (el?.tagName === 'VIDEO' && el)
    || [...document.querySelectorAll('video')].find(v => videoSources(v).includes(src));
  if (video) {
    if (video.poster) add(video.poster, 'poster');
    const link = video.closest('a[href]');
    if (link && IMG_EXT.test(link.href)) add(link.href, 'link-image');
    return out;
  }

  let img = el;
  if (img && img.tagName !== 'IMG') img = img.querySelector?.('img') || null;
  if (!img) img = [...document.images].find(i => i.currentSrc === src || i.src === src) || null;
  if (!img) return [];

  const largestFromSrcset = (srcset) => {
    if (!srcset) return null;
    let best = null, bestW = -1;
    for (const part of srcset.split(/,\s+(?=\S)/)) {
      const [u, d = '1x'] = part.trim().split(/\s+/);
      const w = parseFloat(d) * (d.endsWith('x') ? 1000 : 1);
      if (w > bestW) { bestW = w; best = u; }
    }
    return best;
  };

  const link = img.closest('a[href]');
  const box = img.closest('figure, li, article, [class*="gallery"], [class*="thumb"], [class*="media"]');
  // 1. Gallery/lightbox attributes on the image, its link, or its container (data-full, data-large-file, data-mp4…)
  for (const e of [img, link, box].filter(Boolean)) {
    for (const { name, value } of e.attributes) {
      if (!name.startsWith('data-') || /thumb|small|tiny|icon|avatar/i.test(name)) continue;
      if (VID_EXT.test(value)) add(value, 'video');
      else if (IMG_EXT.test(value)) add(name.includes('srcset') ? largestFromSrcset(value) : value, e === box && !/^(FIGURE|LI)$/.test(e.tagName) ? 'data-box' : 'data');
    }
  }
  // 2. The link around the thumbnail
  if (link) {
    if (VID_EXT.test(link.href)) add(link.href, 'video');
    else add(link.href, IMG_EXT.test(link.href) ? 'link-image' : 'link-page');
  }
  // 3. Biggest srcset entry (the image's own and its <picture> sources)
  add(largestFromSrcset(img.getAttribute('srcset') || img.dataset.srcset), 'srcset');
  for (const source of img.closest('picture')?.querySelectorAll('source') || []) add(largestFromSrcset(source.srcset), 'srcset');
  // 4. A <video> next to the image (players often overlay a still on top of the video)
  for (const v of (box || link || img.parentElement)?.querySelectorAll('video') || []) addVideo(v);
  // 5. GIF hints ("gif" in a class, alt text, title or attribute): try .gif versions of the thumbnail and link.
  const around = [img, link, img.parentElement].filter(Boolean);
  const hint = around.some(e => /gif/i.test([e.className, e.getAttribute('alt'), e.getAttribute('title'),
    ...[...e.attributes].map(a => a.name + '=' + a.value)].join(' ')));
  if (hint) {
    for (const u of [src, link?.href]) {
      const g = u && u.replace(/\.(jpe?g|png|webp|avif)(?=[?#]|$)/i, '.gif');
      if (g && g !== u) add(g, 'gif-guess');
    }
    if (link && !IMG_EXT.test(link.href) && !VID_EXT.test(link.href)) out.push({ url: link.href, kind: 'link-page-gif' });
  }
  return out;
}

// Guesses from the URL alone: a size suffix like "-300x200.jpg", and size query parameters (?w=300).
function urlVariants(src) {
  const out = [];
  try {
    const u = new URL(src);
    out.push(...siteUrlVariants(u));
    const stripped = u.pathname.replace(/-\d{2,4}x\d{2,4}(?=\.\w+$)/, '');
    if (stripped !== u.pathname) { const v = new URL(u); v.pathname = stripped; out.push(v.href); }
    // Image CDNs resize and convert on the fly (?width=300, ?w=300&fm=jpg, ?format=jpg&auto=compress…).
    const resizeParams = ['w', 'h', 'width', 'height', 'resize', 'fit', 'size', 'quality', 'q', 'format', 'fm',
      'auto', 'dpr', 'crop', 'scale', 'sz', 'output', 'compress', 'strip', 'max-w', 'max-h', 'maxwidth', 'maxheight'];
    if (resizeParams.some(p => u.searchParams.has(p))) {
      const v = new URL(u); resizeParams.forEach(p => v.searchParams.delete(p)); out.push(v.href);
    }
    // A file URL with any query: also try it bare.
    if (u.search && /\.\w{2,5}$/.test(u.pathname)) { const v = new URL(u); v.search = ''; out.push(v.href); }
  } catch {}
  return [...new Set(out)].filter(x => x !== src).map(url => ({ url, kind: 'url-variant' }));
}

// The real file type from its first bytes (servers often send a JPG from a ".gif?width=300" URL).
export async function sniffExt(blob) {
  const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const s = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpg';
  if (s(0, 4) === '\x89PNG') return 'png';
  if (s(0, 3) === 'GIF') return 'gif';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'webp';
  if (s(4, 8) === 'ftyp') {
    const brand = s(8, 12);
    if (/avif|avis/.test(brand)) return 'avif';
    if (/heic|heix|mif1|msf1/.test(brand)) return 'heic';
    if (/qt {2}/.test(brand)) return 'mov';
    return 'mp4';
  }
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return 'webm';
  if (s(0, 2) === 'BM') return 'bmp';
  if (s(0, 4) === 'II*\x00' || s(0, 4) === 'MM\x00*') return 'tiff';
  return null;
}

// File name from the URL, with the extension corrected to match the actual content.
async function realFilename(url, blob) {
  const name = filenameFromUrl(url, blob.type);
  const ext = await sniffExt(blob);
  if (!ext) return name;
  const cur = name.match(/\.(\w{2,5})$/)?.[1]?.toLowerCase();
  const same = cur === ext || (cur === 'jpeg' && ext === 'jpg') || (cur === 'm4v' && ext === 'mp4');
  return same ? name : name.replace(/\.\w{2,5}$/, '') + '.' + ext;
}

// For a link to a photo page (not an image file): the page's advertised image (a GIF if there is
// one) and video, from its og:/twitter: meta tags.
async function mediaFromPhotoPage(pageUrl) {
  try {
    const res = await fetch(pageUrl, { credentials: 'omit' });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('html')) return {};
    const html = (await res.text()).slice(0, 500000);
    const abs = (u) => new URL(u.replace(/&amp;/g, '&'), pageUrl).href;
    const meta = (names) => {
      const n = names.join('|');
      const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["'](?:${n})["'][^>]+content=["']([^"']+)["']`, 'i'))
             || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:${n})["']`, 'i'));
      return m ? abs(m[1]) : null;
    };
    const gif = [...html.matchAll(/<meta[^>]+content=["']([^"']+\.gif(?:\?[^"']*)?)["']/gi)][0];
    const image = gif ? abs(gif[1])
      : meta(['og:image', 'og:image:secure_url', 'twitter:image', 'twitter:image:src'])
        || (html.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i)?.[1] && abs(html.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i)[1]));
    const video = meta(['og:video:secure_url', 'og:video:url', 'og:video', 'twitter:player:stream']);
    return { image, video: video && /\.(mp4|webm|m4v|mov)(?:[?#]|$)/i.test(video) ? video : null };
  } catch { return {}; }
}

// Finds what to upload for a right-clicked image or video.
// Returns { still, moving }:
//   still  = { blob, filename, animated } the best image (an animated GIF wins, else the biggest file)
//   moving = { url, filename?, blob?, label } a video version, or an animated WebP; downloaded later if needed
// Either may be null. When both exist, the tag window asks which one to upload.
export async function fetchBestMedia(srcUrl, tabId, frameId, targetElementId, mediaType, pageUrl, pageIndex) {
  try {
    const media = await siteMedia(srcUrl, pageUrl, tabId, frameId, targetElementId);
    if (media) return media;
  } catch (e) {
    if (!srcUrl) throw e;
    console.warn('The site-specific lookup failed, trying the generic way:', e);
  }
  if (!srcUrl) throw new Error('Nothing to upload here. Right-click an image or a video.');
  const isVideo = mediaType === 'video';
  let candidates = [];
  if (tabId != null) {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId || 0] },
        args: [srcUrl, targetElementId ?? null, pageIndex ?? null],
        func: collectCandidatesInPage,
      });
      candidates = result || [];
    } catch (e) { console.warn('Could not inspect the page for a full-size image:', e); }
  }
  // URL guesses first: cheap, and often the real file (e.g. dropping ?width=300 from a GIF).
  if (!isVideo) candidates.unshift(...urlVariants(srcUrl));

  // Video candidates: the clicked video itself, or ones found near the image.
  const videoUrls = [...new Set([...(isVideo ? [srcUrl] : []), ...candidates.filter(c => c.kind === 'video').map(c => c.url)])];

  // Photo-page links only matter if nothing points straight at an image, or if the page hints at a GIF.
  const pageLinks = candidates.filter(c => c.kind === 'link-page');
  const gifPages = candidates.filter(c => c.kind === 'link-page-gif');
  candidates = candidates.filter(c => !c.kind.startsWith('link-page') && c.kind !== 'video');
  for (const pg of gifPages.slice(0, 1)) {
    const m = await mediaFromPhotoPage(pg.url);
    if (m.image) candidates.unshift({ url: m.image, kind: 'og:image' });
    if (m.video) videoUrls.push(m.video);
  }
  // A link without a file extension may still serve the image itself (e.g. /attachments/123/).
  for (const pg of pageLinks.slice(0, 1)) candidates.unshift({ url: pg.url, kind: 'link-maybe-image' });
  if (candidates.every(c => c.kind === 'link-maybe-image') && pageLinks.length) {
    const m = await mediaFromPhotoPage(pageLinks[0].url);
    if (m.image) candidates.push({ url: m.image, kind: 'og:image' });
    if (m.video) videoUrls.push(m.video);
  }

  // Download the images and sort them into animated GIFs, animated WebPs and still images.
  const images = [];
  const tryImage = async (url, kind) => {
    try {
      const img = await fetchWebImage(url, tabId, frameId);
      img.animated = await isAnimatedGif(img.blob);
      img.animatedWebp = !img.animated && await isAnimatedWebp(img.blob);
      img.from = kind;
      images.push(img);
    } catch {}
  };
  if (!isVideo) await tryImage(srcUrl, 'clicked');
  const seen = new Set([srcUrl]);
  for (const c of candidates) {
    if (seen.has(c.url) || seen.size > 10) continue;
    seen.add(c.url);
    await tryImage(c.url, c.kind);
  }
  const biggest = (list) => list.reduce((a, b) => (!a || b.blob.size > a.blob.size ? b : a), null);
  const gifs = images.filter(i => i.animated), webps = images.filter(i => i.animatedWebp);
  const stills = images.filter(i => !i.animated && !i.animatedWebp);
  const still = biggest(gifs) || biggest(stills) || null;

  // The moving version: a real video if one checks out, otherwise an animated WebP.
  let moving = null;
  for (const url of videoUrls.filter(u => !u.startsWith('blob:')).slice(0, 3)) {
    const probe = await probeVideo(url);
    if (probe) {
      const { type, size } = probe;
      moving = { url, size, label: type.includes('webm') ? 'WebM video' : 'MP4 video', filename: filenameFromUrl(url, type) };
      break;
    }
  }
  if (!moving && webps.length) moving = { ...biggest(webps), label: 'Animated WebP' };

  if (!still && !moving) {
    if (isVideo && srcUrl.startsWith('blob:')) throw new Error('This video is streamed in pieces by the page and cannot be downloaded.');
    throw new Error('Could not download this image.');
  }
  return { still, moving };
}

// Checks that a URL serves a video, without downloading it. Returns the content type or null.
async function probeVideo(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', credentials: 'omit' });
    const type = res.headers.get('content-type') || '';
    const size = Number(res.headers.get('content-length')) || await remoteSize(url, true);
    if (res.ok && type.startsWith('video/')) return { type, size };
    if (res.ok && /\.(mp4|webm|m4v|mov)(?:[?#]|$)/i.test(url) && /octet-stream|^$/.test(type)) return { type: /webm/i.test(url) ? 'video/webm' : 'video/mp4', size };
  } catch {}
  // Some servers refuse HEAD; trust a clear file extension.
  const type = /\.(mp4|m4v|mov)(?:[?#]|$)/i.test(url) ? 'video/mp4' : /\.webm(?:[?#]|$)/i.test(url) ? 'video/webm' : null;
  return type ? { type, size: await remoteSize(url, true) } : null;
}

// File size without downloading the file: HEAD's Content-Length, or the total in the
// Content-Range of a one-byte request (for servers that don't answer HEAD properly).
export async function remoteSize(url, skipHead = false) {
  if (!skipHead) {
    try {
      const res = await fetch(url, { method: 'HEAD', credentials: 'omit' });
      const n = Number(res.headers.get('content-length'));
      if (res.ok && n > 0) return n;
    } catch {}
  }
  try {
    const ctrl = new AbortController();
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'omit', signal: ctrl.signal });
    const total = Number((res.headers.get('content-range') || '').split('/')[1]);
    ctrl.abort(); // don't download the body if the server ignored the range
    if (total > 0) return total;
  } catch {}
  return null;
}

// Downloads the moving version if it hasn't been yet.
export async function fetchMoving(moving, tabId, frameId) {
  if (moving.blob) return moving;
  const v = await fetchWebImage(moving.url, tabId, frameId, looksLikeVideo);
  return { ...moving, blob: v.blob, filename: moving.filename || v.filename };
}

// True for GIFs with more than one frame (counts Graphic Control Extension blocks).
export async function isAnimatedGif(blob) {
  const head = new Uint8Array(await blob.slice(0, 6).arrayBuffer());
  if (String.fromCharCode(...head) !== 'GIF89a' && String.fromCharCode(...head) !== 'GIF87a') return false;
  const b = new Uint8Array(await blob.arrayBuffer());
  let frames = 0;
  for (let i = 0; i < b.length - 2; i++) {
    if (b[i] === 0x21 && b[i + 1] === 0xF9 && b[i + 2] === 0x04 && ++frames > 1) return true;
  }
  return false;
}

// True for WebP files with the animation flag set (VP8X header).
export async function isAnimatedWebp(blob) {
  const b = new Uint8Array(await blob.slice(0, 21).arrayBuffer());
  const s = (from, to) => String.fromCharCode(...b.slice(from, to));
  return b.length >= 21 && s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP' && s(12, 16) === 'VP8X' && (b[20] & 0x02) !== 0;
}

// ---------- All images on a page ----------

export const MIN_SIDE = 900; // images whose longer side is shorter than this are left out of the list

// Runs in the page. Lists its images and videos in page order, with what's needed to filter, group
// and rank them. The elements are kept in __immichItems so later calls can look at them again.
export function collectPageItems() {
  const IMG_EXT = /\.(jpe?g|png|webp|gif|avif|heic|heif|bmp)(?:[?#]|$)|-(jpe?g|png|webp|gif|avif|heic)\.\d+\/?(?:[?#]|$)/i;
  const GALLERY = /galler|lightbox|carousel|slider|slideshow|swiper|fancybox|photoswipe|pswp|album|attachmentList/i;
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch { return null; } };
  const els = [], out = [], bySrc = new Map(), boxes = new Map();

  const all = [];
  const walk = (root) => {
    for (const e of root.querySelectorAll('*')) {
      if (all.length >= 30000) return;
      all.push(e);
      if (e.shadowRoot) walk(e.shadowRoot);
    }
  };
  walk(document);

  const parentOf = (e) => e.parentElement || e.getRootNode()?.host || null;
  const groupsOf = (el) => {
    const groups = [];
    const link = el.closest('a');
    for (const e of [el, link].filter(Boolean)) {
      for (const a of ['data-fancybox', 'data-fancybox-group', 'data-lightbox', 'data-gallery', 'rel']) {
        const v = e.getAttribute(a);
        if (v && (a !== 'rel' || /^(lightbox|gallery|prettyphoto|fancybox)/i.test(v))) groups.push(`${a}=${v}`);
      }
    }
    for (let e = parentOf(el); e && e !== document.body && e !== document.documentElement; e = parentOf(e)) {
      if (e.tagName === 'MAIN') break;
      if (GALLERY.test(`${typeof e.className === 'string' ? e.className : ''} ${e.id} ${e.tagName}`)) {
        if (!boxes.has(e)) boxes.set(e, `box${boxes.size}`);
        groups.push(boxes.get(e)); // keep going: single slides often have gallery-like names too
      }
    }
    return groups; // nearest first
  };
  const isFixed = (el) => {
    for (let e = el; e && e !== document.body; e = parentOf(e)) if (getComputedStyle(e).position === 'fixed' || e.tagName === 'DIALOG') return true;
    return false;
  };

  const add = (el, src, kind, w = 0, h = 0) => {
    src = src && abs(src);
    if (!src || /^(data|blob):/.test(src) || /\.svg(?:[?#]|$)/i.test(src)) return;
    const r = el.getBoundingClientRect();
    const shown = getComputedStyle(el).visibility !== 'hidden';
    const area = shown ? Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) : 0;
    const side = Math.max(r.width, r.height);
    const groups = groupsOf(el);
    const prev = bySrc.get(src);
    if (prev) { // the same picture twice (e.g. open in a lightbox and in the page behind it)
      prev.groups.push(groups);
      if (area > prev.area) { prev.area = area; prev.fixed = area > 0 && isFixed(el); }
      prev.side = Math.max(prev.side, side);
      return;
    }
    const item = { index: els.length, src, kind, w, h, side, area, groups: [groups], fixed: area > 0 && isFixed(el) };
    bySrc.set(src, item);
    els.push(el); out.push(item);
  };

  for (const el of all) {
    if (el.tagName === 'IMG') {
      let src = el.currentSrc || el.src;
      let w = el.naturalWidth, h = el.naturalHeight;
      if (!src || src.startsWith('data:') || Math.max(w, h) <= 2) { // lazy-loading placeholder
        const lazy = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy'].map(a => el.getAttribute(a)).find(Boolean);
        if (lazy) { src = lazy; w = h = 0; }
      }
      add(el, src, 'image', w, h);
    } else if (el.tagName === 'VIDEO') {
      const src = el.currentSrc || el.src || el.querySelector('source')?.src;
      if (el.getBoundingClientRect().width >= 200) add(el, src, 'video', el.videoWidth, el.videoHeight);
    } else if (el.tagName === 'A' && IMG_EXT.test(el.href) && !el.querySelector('img')) {
      add(el, el.href, 'image');
    } else if (el.tagName !== 'HTML' && el.tagName !== 'BODY' && el.clientWidth >= 150 && el.clientHeight >= 150) {
      const m = getComputedStyle(el).backgroundImage.match(/^url\("?(.+?)"?\)/);
      if (m) add(el, m[1], 'image');
    }
  }
  globalThis.__immichItems = els;
  return out;
}

// Width and height from the first bytes of an image file. Returns null if there's not enough data.
export function imageSizeFromBytes(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const s = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (b.length < 30) return null;
  if (s(1, 4) === 'PNG') return { w: dv.getUint32(16), h: dv.getUint32(20) };
  if (s(0, 3) === 'GIF') return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
  if (s(0, 2) === 'BM') return { w: Math.abs(dv.getInt32(18, true)), h: Math.abs(dv.getInt32(22, true)) };
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') {
    const type = s(12, 16);
    if (type === 'VP8X') return { w: 1 + b[24] + (b[25] << 8) + (b[26] << 16), h: 1 + b[27] + (b[28] << 8) + (b[29] << 16) };
    if (type === 'VP8L') { const n = dv.getUint32(21, true); return { w: (n & 0x3FFF) + 1, h: ((n >>> 14) & 0x3FFF) + 1 }; }
    if (type === 'VP8 ') return { w: dv.getUint16(26, true) & 0x3FFF, h: dv.getUint16(28, true) & 0x3FFF };
    return null;
  }
  if (b[0] === 0xFF && b[1] === 0xD8) { // JPG: walk the segments to the frame header
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xFF) return null;
      const m = b[i + 1];
      if (m === 0xFF) { i++; continue; }
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { w: dv.getUint16(i + 7), h: dv.getUint16(i + 5) };
      i += 2 + dv.getUint16(i + 2);
    }
    return null;
  }
  if (s(4, 8) === 'ftyp') { // AVIF / HEIC: the biggest "ispe" box
    let best = null;
    for (let i = 8; i + 16 <= b.length; i++) {
      if (b[i] === 0x69 && b[i + 1] === 0x73 && b[i + 2] === 0x70 && b[i + 3] === 0x65) {
        const w = dv.getUint32(i + 8), h = dv.getUint32(i + 12);
        if (!best || w * h > best.w * best.h) best = { w, h };
      }
    }
    return best;
  }
  return null;
}

// The size of an image on the web, downloading only its beginning. `viaPage` also tries from inside
// the page, with its cookies, for sites that refuse the extension.
async function probeImageSize(url, tabId, frameId, viaPage) {
  const LIMIT = 512 * 1024;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
    const type = res.headers.get('content-type') || '';
    if (res.ok && /^(image\/(?!svg)|application\/octet-stream|$)/.test(type)) {
      const reader = res.body.getReader();
      let buf = new Uint8Array(0);
      for (;;) {
        const { done, value } = await reader.read();
        if (value) { const n = new Uint8Array(buf.length + value.length); n.set(buf); n.set(value, buf.length); buf = n; }
        const size = imageSizeFromBytes(buf);
        if (size) return size;
        if (done || buf.length > LIMIT) return null;
      }
    }
    if (res.ok) return null; // a web page or something else, not an image
  } catch {} finally { clearTimeout(timer); ctrl.abort(); }
  if (!viaPage || tabId == null) return null;
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId || 0] }, args: [url],
      func: (u) => new Promise((resolve) => {
        const i = new Image();
        i.onload = () => resolve({ w: i.naturalWidth, h: i.naturalHeight });
        i.onerror = () => resolve(null);
        setTimeout(() => resolve(null), 15000);
        i.src = u;
      }),
    });
    return result;
  } catch { return null; }
}

const bigEnough = (s) => !!s && Math.max(s.w, s.h) >= MIN_SIDE;
const bareHost = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Is there a version of this page image that's big enough? Returns { ok, w, h, keys }; two items
// that share a key are the same picture (e.g. a thumbnail and its full-size link).
// `budget.pages` limits how many linked photo pages are opened to look for one.
export async function inspectPageItem(p, tabId, frameId, pageUrl, budget) {
  const keys = new Set([p.src]);
  if (p.kind === 'video') return { ok: true, w: p.w, h: p.h, keys };
  let cands = [];
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId || 0] }, args: [p.src, null, p.index], func: collectCandidatesInPage,
    });
    cands = result || [];
  } catch {}
  const isPicture = (u) => { try { return /\.(jpe?g|png|webp|gif|avif|heic|bmp)$/i.test(new URL(u).pathname); } catch { return false; } };
  const variants = urlVariants(p.src);
  const direct = cands.filter(c => ['data', 'link-image', 'srcset'].includes(c.kind));
  for (const c of [...variants.filter(v => isPicture(v.url)), ...direct]) keys.add(c.url);
  for (const c of direct) for (const v of urlVariants(c.url)) if (isPicture(v.url)) keys.add(v.url);

  const own = { w: p.w, h: p.h };
  if (bigEnough(own)) return { ok: true, ...own, keys };
  // Icons and avatars that don't lead anywhere bigger aren't worth a request.
  if (p.w && p.side < 60 && !direct.length) return { ok: false, ...own, keys };

  let best = own;
  const urls = [...new Set([...direct.map(c => c.url), ...variants.map(v => v.url), ...(p.w ? [] : [p.src])])].slice(0, 6);
  for (const url of urls) {
    const size = await probeImageSize(url, tabId, frameId, true);
    if (size && Math.max(size.w, size.h) > Math.max(best.w, best.h)) best = size;
    if (bigEnough(best)) return { ok: true, ...best, keys };
  }
  // A thumbnail that links to a photo page on the same site.
  const page = cands.find(c => c.kind === 'link-page');
  if (page && !direct.length && p.side >= 100 && bareHost(page.url) === bareHost(pageUrl) && budget.pages > 0
      && page.url.split('#')[0] !== pageUrl.split('#')[0]) {
    budget.pages--;
    let url = page.url;
    let size = await probeImageSize(url, tabId, frameId, false);
    if (!size) {
      url = (await mediaFromPhotoPage(page.url)).image;
      size = url && await probeImageSize(url, tabId, frameId, true);
    }
    if (bigEnough(size)) { keys.add(url); return { ok: true, ...size, keys }; }
  }
  return { ok: false, ...best, keys };
}

// ---------- Scanly ----------

const SCANLY = 'https://scanly.co';

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });
}

// PNG / BMP -> JPG at the given quality. Transparent areas become white (JPG has no transparency).
const CONVERT_TO_JPG = { png: 'PNG', bmp: 'BMP' };
export async function convertToJpg(item, quality = 0.9) {
  const ext = await sniffExt(item.blob);
  if (!CONVERT_TO_JPG[ext]) return item;
  try {
    const bmp = await createImageBitmap(item.blob);
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, bmp.width, bmp.height);
    ctx.drawImage(bmp, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return { ...item, blob, filename: item.filename.replace(/\.\w{2,5}$/, '') + '.jpg', convertedFrom: CONVERT_TO_JPG[ext] };
  } catch (e) {
    console.warn(`${CONVERT_TO_JPG[ext]} to JPG conversion failed, keeping the original:`, e);
    return item;
  }
}

// A screen-sized JPEG copy of the image for the tag window (keeps session storage small).
export async function makePreview(blob, maxSide = 1600) {
  if (blob.size < 6 * 1024 * 1024 && (await isAnimatedGif(blob) || await isAnimatedWebp(blob))) {
    try {
      const bmp = await createImageBitmap(blob);
      return { preview: await arrayBufferToDataUrl(blob), width: bmp.width, height: bmp.height };
    } catch {}
  }
  try {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    return { preview: await arrayBufferToDataUrl(jpeg), width: bmp.width, height: bmp.height };
  } catch (e) {
    console.warn('Could not build a preview (format not supported by the browser?):', e);
    return null;
  }
}

async function arrayBufferToDataUrl(blob) {
  // FileReader isn't available in service workers in all browsers; do it manually.
  if (typeof FileReader !== 'undefined') return blobToDataUrl(blob);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(bin)}`;
}

function waitForTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(l); reject(new Error('Timed out loading scanly.co')); }, 30000);
    const l = (id, info) => {
      if (id === tabId && info.status === 'complete') { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(l); resolve(); }
    };
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.get(tabId).then(t => { if (t.status === 'complete') { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(l); resolve(); } });
  });
}

// ---------- Scanly reverse image search ----------
// scanly.co/reverse-image-search hosts the image temporarily and offers Google Lens, TinEye,
// Yandex, Bing and "Find copies". We open that page and hand it the image through its own file input.

// Immich's "preview" rendition (~1440px JPEG) is ideal for reverse search; fall back to the original.
export async function fetchImmichForSearch(settings, assetId) {
  try {
    const info = await immichJson(settings, `/assets/${assetId}`);
    const res = await immich(settings, `/assets/${assetId}/thumbnail?size=preview`);
    const blob = await res.blob();
    const base = (info.originalFileName || assetId).replace(/\.\w+$/, '');
    return { blob, filename: `${base}.jpg` };
  } catch (e) {
    console.warn('Immich preview failed, using original:', e);
    return fetchImmichOriginal(settings, assetId);
  }
}

export async function openScanlyReverseSearch(blob, filename, openerTabId, windowId) {
  if (blob.size > 10 * 1024 * 1024) throw new Error('Scanly reverse search takes images up to 10 MB.');
  const dataUrl = await arrayBufferToDataUrl(blob);
  const tab = await chrome.tabs.create({ url: `${SCANLY}/reverse-image-search`, active: true, openerTabId, windowId });
  if (windowId != null) chrome.windows.update(windowId, { focused: true }).catch(() => {});
  await waitForTabComplete(tab.id);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    args: [dataUrl, filename],
    func: async (dataUrl, filename) => {
      const [head, b64] = dataUrl.split(',');
      const type = head.slice(5).split(';')[0] || 'image/jpeg';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], filename, { type });
      // Wait for the page's upload handler to be ready.
      for (let i = 0; i < 50 && !window.UploadHandler?._instances?.ris; i++) await new Promise(r => setTimeout(r, 100));
      const input = document.querySelector('.js-ris-file-input, #ris-file-input');
      if (!input) return { error: 'Could not find the upload field on scanly.co (page layout may have changed).' };
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    },
  });
  if (!result?.ok) throw new Error(result?.error || 'Could not hand the image to scanly.co');
}
