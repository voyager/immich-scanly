// The upload window: shows the picked image, the other images of the page as thumbnails, and
// uploads the selected ones when you press Enter. Closing the window stops everything.
import {
  getSettings, listTags, fetchBestMedia, fetchMoving, fetchWebImage, convertToJpg, uploadToImmich, tagAsset, makePreview,
  openScanlyReverseSearch, collectPageItems, inspectPageItem, MIN_SIDE,
} from './lib.js';
import { isSingleItemPage, sitePost } from './sites.js';

const $ = (id) => document.getElementById(id);
const key = `tag:${new URLSearchParams(location.search).get('id')}`;
const settings = await getSettings();
const target = (await chrome.storage.session.get(key))[key]?.target;
const input = $('tagInput'), nameInput = $('nameInput');

const items = [];        // every image in the window, in page order
let main = null;         // the clicked image (or the biggest one on screen, from the toolbar icon)
let cur = null;          // the image shown large
let uploading = false;
let closing = false;
let scan = null;         // { done, total } while the page's images are being checked
let message = null;      // { text, cls } overrides the normal status line
let warnedScan = false;
let allTags = [];
const shared = { text: '', tags: '' }; // the fields for all images without their own name or tags

// Mac: Cmd+arrows control the images, so Option+arrows keep jumping between words. Elsewhere
// Ctrl+arrows jump between words, so Alt+arrows control the images.
const IS_MAC = /mac/i.test(navigator.platform);
const ALT = IS_MAC ? '⌥' : 'Alt+';

function fmtBytes(n) { return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`; }

// ---------- Images ----------

let nextId = 0;
function makeItem(data) {
  return {
    id: nextId++, src: null, thumb: null, type: 'image', index: null, order: 0, w: 0, h: 0,
    keys: new Set(), groups: [], selected: false, touched: false, pick: 'moving', moved: false, stamp: null, own: { text: null, tags: null }, // null: use the shared value
    status: 'idle', error: null, media: null, asset: null, savedName: null, duplicate: false, loaded: 0, total: 0, ...data,
  };
}

function addItem(it) {
  items.push(it);
  items.sort((a, b) => a.order - b.order);
  autoSelect();
  if (!cur) show(it); else render();
}

// The gallery the main image belongs to: for each place it was found, the nearest container (or
// lightbox group) that holds at least two pictures.
function galleryGroups() {
  const out = new Set();
  for (const list of main?.groups || []) {
    const g = list.find(g => items.filter(i => i.groups.some(l => l.includes(g))).length > 1);
    if (g) out.add(g);
  }
  return out;
}

// In a gallery everything starts selected, elsewhere only the main image. Manual choices stay.
function autoSelect() {
  const gallery = galleryGroups();
  for (const i of items) if (!i.touched) i.selected = i === main || i.groups.some(l => l.some(g => gallery.has(g)));
}

// Downloads the full-size version once; a failed download can be tried again.
function load(it) {
  it.loading ||= (async () => {
    const media = await fetchBestMedia(it.src, target.tabId, target.frameId, it === main ? target.targetElementId : null, it.type, target.pageUrl, it.index);
    if (settings.pngToJpg && media.still) media.still = await convertToJpg(media.still, 0.9);
    for (const m of [media.still, media.moving]) if (m?.blob) m.objectUrl = URL.createObjectURL(m.blob);
    it.media = media;
    return media;
  })().catch((e) => { it.loading = null; throw e; });
  return it.loading;
}

function release(it) {
  for (const m of [it.media?.still, it.media?.moving]) if (m?.objectUrl) URL.revokeObjectURL(m.objectUrl);
  it.media = it.loading = null;
}

const hasChoice = (it) => !!(it.media?.still && it.media?.moving);
function picked(it) {
  if (!it.media) return null;
  return hasChoice(it) ? it.media[it.pick] : it.media.still || it.media.moving;
}

async function show(it) {
  keepFields();
  cur = it;
  if (!uploading) message = null;
  loadFields();
  $('risStatus').textContent = '';
  render();
  if (it.media || it.status === 'done') return;
  try { await load(it); if (!it.asset && it.status === 'error' && !uploading) { it.status = 'idle'; it.error = null; } }
  catch (e) { if (!uploading && it.status !== 'done') { it.status = 'error'; it.error = `Could not download: ${e.message}`; } }
  render();
  // Keep memory in check: drop full-size copies of images that were only looked at.
  for (const o of items) if (o !== cur && !o.selected && o.media && !uploading) release(o);
}

// ---------- Finding the page's other images ----------

async function inPage(func, args = []) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: target.tabId, frameIds: [target.frameId || 0] }, func, args });
  return result;
}

// Sites with special support can list a whole post, including images that aren't loaded yet.
async function scanPost() {
  const post = await sitePost(target.srcUrl, target.pageUrl, inPage).catch(() => null);
  if (!post) return false;
  const { imageId } = post;
  const list = post.items.map((p, i) => makeItem({ ...p, key: undefined, imageId: p.key, order: i, keys: new Set([p.src]), groups: [['post']] }));
  // Sizes the site didn't give need checking.
  const ok = await pool(list, async (it) => {
    if (main && it.imageId === imageId) return true;
    if (!it.w) Object.assign(it, pickSize(await inspectPageItem({ ...it, kind: 'image', side: 999, index: null }, target.tabId, target.frameId, target.pageUrl, { pages: 0 })));
    return Math.max(it.w, it.h) >= MIN_SIDE;
  });
  const kept = list.filter((_, i) => ok[i]);
  if (!kept.length) return false;
  for (const it of kept) {
    if (main && it.imageId === imageId) {
      Object.assign(main, { order: main.moved ? main.order : it.order, groups: it.groups, w: it.w, h: it.h });
      continue;
    }
    items.push(it);
  }
  items.sort((a, b) => a.order - b.order);
  if (!main) main = items[0];
  autoSelect();
  if (!cur) show(main); else render();
  return true;
}

const pickSize = ({ w, h }) => ({ w, h });

async function pool(list, work, size = 4) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < list.length && !closing) { const i = next++; out[i] = await work(list[i], i).catch(() => null); }
  }));
  return out;
}

async function scanPage() {
  let found;
  try { found = (await inPage(collectPageItems)) || []; } catch (e) {
    if (main) return;
    throw new Error('The browser does not let extensions read this page.');
  }
  if (main) {
    const self = found.find(p => p.src === main.src);
    if (self) {
      found = found.filter(p => p !== self);
      Object.assign(main, { order: self.index, groups: self.groups, keys: (await inspectPageItem(self, target.tabId, target.frameId, target.pageUrl, { pages: 0 })).keys });
    } else main.order = -1;
  }
  // What's open in front of the page first, then whatever takes up the most of the screen.
  found.sort((a, b) => (b.fixed - a.fixed) || (b.area - a.area) || (a.index - b.index));
  found = found.slice(0, 300);
  scan = { done: 0, total: found.length };
  const budget = { pages: 40 };
  const check = async (p) => {
    const r = await inspectPageItem(p, target.tabId, target.frameId, target.pageUrl, budget).catch(() => null);
    scan.done++;
    if (!r?.ok) { render(); return false; }
    const twin = items.find(i => [...r.keys].some(k => i.keys.has(k)));
    if (twin) { // the same picture again, e.g. a thumbnail of the one open in a lightbox
      r.keys.forEach(k => twin.keys.add(k));
      twin.groups.push(...p.groups);
      // Take the thumbnail's place in the page rather than the lightbox's.
      if (p.groups.flat().length && !p.fixed && !twin.moved) twin.order = p.index;
      items.sort((a, b) => a.order - b.order);
      autoSelect(); render();
      return true;
    }
    const it = makeItem({ src: p.src, thumb: p.kind === 'video' ? null : p.src, type: p.kind, index: p.index, order: p.index, w: r.w, h: r.h, keys: r.keys, groups: p.groups });
    if (!main) main = it;
    addItem(it);
    return true;
  };
  // From the toolbar icon: the best-placed image that's big enough becomes the main one.
  while (!main && found.length && !closing) await check(found.shift());
  await pool(found, check);
  if (!main) throw new Error(`No image on this page is ${MIN_SIDE} px or larger. You can still right-click a smaller one to upload it.`);
}

async function start() {
  if (!target) throw new Error('This window has expired. Close it and try again.');
  const single = isSingleItemPage(target.srcUrl, target.pageUrl);
  if (target.srcUrl || single) {
    main = makeItem({ src: target.srcUrl || null, thumb: target.mediaType === 'video' ? null : target.srcUrl, type: target.mediaType || 'image', keys: new Set([target.srcUrl]), selected: true });
    addItem(main);
  }
  if (single || target.tabId == null) return;
  scan = { done: 0, total: 0 };
  render();
  try {
    if (!await scanPost()) await scanPage();
  } finally { scan = null; warnedScan = false; render(); }
}

// ---------- Drawing ----------

function describe(it) {
  const m = picked(it);
  if (!m) return it.w ? `${it.w} × ${it.h}` : '';
  const ext = (m.filename?.match(/\.(\w+)$/)?.[1] || '').toUpperCase().replace('JPEG', 'JPG');
  const format = m.animated ? 'Animated GIF' : m.animatedWebp ? 'Animated WebP' : m.convertedFrom ? `${ext} (from ${m.convertedFrom})`
    : m === it.media.moving ? `${ext || 'MP4'} video` : ext;
  const size = m.blob?.size || m.size;
  return [format, m.w && `${m.w} × ${m.h}`, size && fmtBytes(size)].filter(Boolean).join(' · ');
}

function setSrc(el, url) {
  if (!url) el.removeAttribute('src'); else if (el.getAttribute('src') !== url) el.src = url;
}

function renderPreview() {
  const img = $('preview'), vid = $('videoPreview');
  const m = cur && picked(cur);
  const isVideo = !!m && m === cur.media.moving && !m.animatedWebp;
  img.hidden = isVideo; vid.hidden = !isVideo;
  if (isVideo) setSrc(vid, m.url || m.objectUrl);
  else {
    vid.pause?.(); setSrc(vid, null);
    setSrc(img, m?.objectUrl || cur?.thumb);
  }
  $('fileinfo').textContent = cur ? describe(cur) : '';
  const many = items.length > 1;
  $('includeBtn').hidden = !many || !cur || cur.status === 'done';
  if (cur) {
    $('includeBtn').textContent = cur.selected ? '✓ Will be uploaded' : '✕ Skipped: click to include';
    $('includeBtn').className = cur.selected ? 'on' : '';
    $('includeBtn').disabled = uploading;
  }
}

function renderChoice() {
  const on = !!cur && hasChoice(cur) && !cur.asset;
  $('choice').hidden = !on;
  if (!on) return;
  const { still, moving } = cur.media;
  const size = (m) => { const n = m.blob?.size || m.size; return n ? ` (${fmtBytes(n)})` : ''; };
  $('pickStill').textContent = `1 · ${still.animated ? 'GIF' : 'Still image'}${size(still)}`;
  $('pickMoving').textContent = `2 · ${moving.label}${size(moving)}`;
  $('pickStill').classList.toggle('picked', cur.pick === 'still');
  $('pickMoving').classList.toggle('picked', cur.pick === 'moving');
  $('pickStill').disabled = $('pickMoving').disabled = uploading;
}

// Thumbnails are kept and updated in place, so loading and scrolling aren't disturbed.
const cells = new Map();
function cellFor(it) {
  let c = cells.get(it);
  if (c) return c;
  const box = document.createElement('div');
  const img = document.createElement('img');
  const mark = document.createElement('button');
  const bar = document.createElement('div');
  const num = document.createElement('span');
  num.className = 'num';
  img.alt = ''; img.draggable = false;
  mark.type = 'button';
  mark.tabIndex = -1;
  bar.className = 'bar';
  box.append(img, mark, num, bar);
  box.addEventListener('mousedown', (e) => e.preventDefault()); // keep the cursor in the text field
  box.addEventListener('click', () => { if (!dragged) show(it); });
  box.addEventListener('pointerdown', (e) => { if (e.button === 0 && !mark.contains(e.target)) startDrag(it, e); });
  mark.addEventListener('click', (e) => { e.stopPropagation(); toggle(it); });
  img.addEventListener('error', async () => { // the site refuses the extension: fetch it through the page
    if (c.retried || !it.thumb) return;
    c.retried = true;
    try { img.src = URL.createObjectURL((await fetchWebImage(it.thumb, target.tabId, target.frameId)).blob); } catch {}
  });
  if (it.thumb) img.src = it.thumb;
  c = { box, img, mark, num, bar };
  cells.set(it, c);
  return c;
}

function renderStrip() {
  const many = items.length > 1;
  $('stripBar').hidden = !many;
  if (!many) return;
  fitWindow();
  const strip = $('strip');
  const chosen = items.filter(i => i.selected);
  items.forEach((it, i) => {
    const c = cellFor(it);
    if (strip.children[i] !== c.box) strip.insertBefore(c.box, strip.children[i] || null);
    c.box.className = ['cell', it === cur && 'cur', it === dragging && 'drag', !it.selected && it.status !== 'done' && 'off', it.type === 'video' && 'video', it.status].filter(Boolean).join(' ');
    c.box.title = it.error || it.savedName || (it.w ? `${it.w} × ${it.h}` : '');
    c.mark.textContent = it.status === 'error' ? '!' : it.selected || it.status === 'done' ? '✓' : '✕';
    c.mark.title = it.status === 'done' ? (it.duplicate ? 'Already in Immich' : 'Uploaded') : it.selected ? 'Selected: click to skip' : 'Skipped: click to include';
    c.num.textContent = it.selected && chosen.length > 1 ? chosen.indexOf(it) + 1 : ''; // upload order
    c.mark.disabled = uploading || it.status === 'done';
    c.bar.style.width = it.status === 'busy' ? `${it.total ? Math.round(it.loaded / it.total * 100) : 5}%` : '0';
  });
  $('stripCount').textContent = `${items.filter(i => i.selected).length} of ${items.length} selected`;
  $('scanStatus').textContent = scan ? `Looking for more images…${scan.total ? ` ${scan.done} of ${scan.total} checked` : ''}` : '';
  $('selAll').disabled = $('selNone').disabled = uploading;
}

// ---------- Reordering: images are uploaded in the order of the thumbnails ----------

// Moves an image to position `to`. Its sort key goes between its new neighbours', so images that
// are still being found keep landing in their own places.
function reorder(it, to) {
  const from = items.indexOf(it);
  to = Math.max(0, Math.min(items.length - 1, to));
  if (uploading || from < 0 || to === from) return;
  items.splice(from, 1);
  items.splice(to, 0, it);
  const before = items[to - 1]?.order, after = items[to + 1]?.order;
  it.order = before == null ? after - 1 : after == null ? before + 1 : (before + after) / 2;
  it.moved = true;
  render();
}

const stripIsColumn = () => getComputedStyle($('strip')).flexDirection === 'column';

let dragging = null; // the image being dragged
let dragged = false; // the last press was a drag, so it shouldn't count as a click
function startDrag(it, down) {
  dragged = false;
  if (uploading) return;
  const strip = $('strip');
  const column = stripIsColumn();
  const along = (e) => (column ? e.clientY : e.clientX);
  let at = along(down), frame = 0;
  const place = () => {
    const first = strip.firstElementChild, second = first?.nextElementSibling;
    if (!second) return;
    const r = strip.getBoundingClientRect();
    reorder(it, Math.floor(column
      ? (at - r.top + strip.scrollTop) / (second.offsetTop - first.offsetTop)
      : (at - r.left + strip.scrollLeft) / (second.offsetLeft - first.offsetLeft)));
  };
  const tick = () => { // scroll while the image is held near either end
    const r = strip.getBoundingClientRect();
    const d = at < (column ? r.top : r.left) + 40 ? -12 : at > (column ? r.bottom : r.right) - 40 ? 12 : 0;
    if (d) { strip[column ? 'scrollTop' : 'scrollLeft'] += d; place(); }
    frame = requestAnimationFrame(tick);
  };
  const onMove = (e) => {
    at = along(e);
    if (!dragging) {
      if (Math.abs(at - along(down)) < 6) return;
      dragging = it; dragged = true;
      frame = requestAnimationFrame(tick);
      render();
    }
    place();
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const [type, fn] of [['pointermove', onMove], ['pointerup', stop], ['pointercancel', stop], ['blur', stop]]) window.removeEventListener(type, fn);
    if (dragging) { dragging = null; render(); }
  };
  for (const [type, fn] of [['pointermove', onMove], ['pointerup', stop], ['pointercancel', stop], ['blur', stop]]) window.addEventListener(type, fn);
}

const todo = () => items.filter(i => i.selected && i.status !== 'done');

function renderStatus() {
  const st = $('status'), bar = $('progress'), fill = $('progressFill');
  const set = (text, cls = 'pending') => { st.textContent = text; st.className = cls; };
  const busy = items.find(i => i.status === 'busy');
  bar.hidden = !(busy && busy.step === 'uploading');
  if (busy) {
    const batch = items.filter(i => i.batch);
    const pre = batch.length > 1 ? `${batch.indexOf(busy) + 1} of ${batch.length}: ` : '';
    if (busy.step === 'uploading') {
      const pct = busy.total ? Math.min(100, Math.round(busy.loaded / busy.total * 100)) : 0;
      bar.classList.toggle('indeterminate', !busy.total);
      fill.style.width = busy.total ? `${pct}%` : '';
      set(pre + (pct >= 100 ? 'uploaded, waiting for Immich…' : busy.total ? `uploading… ${pct}% (${fmtBytes(busy.loaded)} of ${fmtBytes(busy.total)})` : 'uploading…'));
    } else set(pre + busy.step);
  } else if (message) set(message.text, message.cls);
  else if (cur?.status === 'error') set(`✗ ${cur.error}`, 'err');
  else if (!cur) set(scan ? `Looking for images of at least ${MIN_SIDE} px…` : '');
  else if (cur.status === 'done') set(cur.duplicate ? 'Already in Immich (kept its old name)' : `✓ Saved as ${cur.savedName}`, 'ok');
  else if (!cur.media) set('Finding the full-size image…');
  else {
    const n = todo().length;
    set(n > 1 ? `Ready: Enter uploads ${n} images` : n ? 'Ready: name it, tag it, press Enter' : 'Nothing selected');
  }
}

function renderFields() {
  const n = todo().length;
  const own = cur?.own || {};
  const several = items.length > 1 && n > 1;
  $('ownNameRow').hidden = !cur || !!cur.asset || !(several || own.text != null);
  $('ownTagsRow').hidden = !cur || cur.status === 'done' || !(several || own.tags != null);
  $('ownName').checked = own.text != null;
  $('ownTags').checked = own.tags != null;
  $('ownName').disabled = $('ownTags').disabled = uploading;
  nameInput.placeholder = own.text != null ? 'Name for this image only (optional)' : several ? `Name for all ${n} images (optional)` : 'Name (optional)';
  input.placeholder = own.tags != null ? 'Tags for this image only, separated by spaces'
    : several ? `Tags for all ${n} images, separated by spaces` : 'Tags, separated by spaces (e.g. aaa bbb ccc)';
  input.disabled = uploading;
  nameInput.disabled = uploading || !!cur?.asset; // Immich can't rename after the upload
  const retry = items.some(i => i.status === 'error' && i.selected);
  $('hint').innerHTML = uploading ? '<b>Esc</b> stop (images already uploaded stay in Immich)'
    : `<b>Enter</b> ${retry ? 'try again' : n > 1 ? `upload ${n} images` : 'upload'} · <b>Tab</b> next field / complete tag`
      + (hasChoice(cur || {}) ? ` · <b>${ALT}1</b>/<b>${ALT}2</b> still/video` : '')
      + (items.length > 1 ? ` · <b>${IS_MAC ? '⌘' : 'Alt+'}↑/↓</b> other image · <b>${IS_MAC ? '⌘' : 'Alt+'}←/→</b> include/skip · <b>${IS_MAC ? '⇧⌘' : 'Shift+Alt+'}↑/↓</b> or drag to reorder` : '')
      + ' · <b>Esc</b> cancel (nothing is uploaded)';
  updateNamePreview();
}

function render() {
  const m = cur && picked(cur);
  document.title = m?.filename ? `Upload: ${m.filename}` : 'Upload to Immich';
  renderPreview(); renderChoice(); renderStrip(); renderStatus(); renderFields();
  $('risBtn').disabled = !m || risBusy;
}

function toggle(it, on = !it.selected) {
  if (uploading || it.status === 'done') return;
  it.selected = on; it.touched = true; message = null;
  render();
}

// ---------- Layout: thumbnails on the left, picture in the middle, name and tags on the right ----------
// (Narrow windows stack them instead; see the media query in style.css.)

$('preview').addEventListener('load', (e) => sized(e.target.naturalWidth, e.target.naturalHeight));
$('videoPreview').addEventListener('loadedmetadata', (e) => sized(e.target.videoWidth, e.target.videoHeight));
function sized(w, h) {
  const m = cur && picked(cur);
  if (m && (m.objectUrl || m.url) && w) { m.w = w; m.h = h; $('fileinfo').textContent = describe(cur); }
  if (w >= 300) fitWindow(w, h); // wait for the real image rather than its thumbnail
}

// Sizes the window at most twice: to fit the first image, and to full size once there are several,
// so nothing moves while going through pictures of different shapes.
let fitted = null; // null -> 'single' -> 'full'
async function fitWindow(natW, natH) {
  const want = items.length > 1 ? 'full' : 'single';
  if (fitted === want || fitted === 'full' || (want === 'single' && !natW)) return;
  fitted = want;
  const PANEL = 360, TITLE = 50; // side panel and window title bar, with padding
  const maxW = Math.round(Math.min(screen.availWidth * 0.9, 1800)), maxH = Math.round(Math.min(screen.availHeight * 0.9, 1200));
  let width = maxW, height = maxH;
  if (want === 'single') {
    const pic = Math.min((maxH - TITLE) * natW / natH, maxW - PANEL);
    width = Math.round(Math.max(Math.min(800, maxW), pic + PANEL));
    height = Math.round(Math.min(maxH, Math.max(620, pic * natH / natW + TITLE)));
  }
  let win;
  try {
    win = await chrome.windows.getCurrent();
    // Grow around the window's own centre (keeps the cascade of several windows), within the screen.
    const sx = screen.availLeft || 0, sy = screen.availTop || 0;
    const cx = win.left + win.width / 2, cy = win.top + win.height / 2;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    await chrome.windows.update(win.id, {
      width, height,
      left: Math.round(clamp(cx - width / 2, sx, sx + screen.availWidth - width)),
      top: Math.round(clamp(cy - height / 2, sy, sy + screen.availHeight - height)),
    });
  } catch { // Chrome refuses positions that are partly off-screen; then only change the size
    if (win) await chrome.windows.update(win.id, { width, height }).catch((e) => console.warn('Could not resize the upload window:', e));
  }
}

// ---------- Name + tags ----------

// Tags are single words, separated by spaces (commas also work).
const SEP = /[\s,]+/;
const splitTags = (s) => [...new Set(s.split(SEP).map(t => t.replace(/^\/+|\/+$/g, '')).filter(Boolean))];

// Each field edits either the value for all images or, if its box is ticked, the shown image's own.
const valueOf = (it, field) => it?.own[field] ?? shared[field];
function keepFields() {
  if (!cur || uploading) return;
  (cur.own.text != null ? cur.own : shared).text = nameInput.value;
  (cur.own.tags != null ? cur.own : shared).tags = input.value;
}
function loadFields() {
  nameInput.value = valueOf(cur, 'text'); input.value = valueOf(cur, 'tags');
}

// "<text> <stamp> <tag> <tag>.<ext>"; nested tags become Parent-Child; unsafe characters removed.
function buildName(text, tags, originalName, stamp) {
  const ext = originalName.match(/\.\w{2,5}$/)?.[0] || '.jpg';
  const parts = [text, stamp, ...tags.map(t => t.replace(/\//g, '-'))].filter(Boolean);
  return parts.join(' ').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 200) + ext;
}

// Where the file comes from, and the name it will get in Immich.
function updateNamePreview() {
  const text = nameInput.value.trim(), tags = splitTags(input.value);
  const m = cur && picked(cur);
  const link = $('fileUrl'), out = $('namePreview');
  const url = /^https?:/i.test(m?.url || '') ? m.url : null; // images embedded in the page have no address
  link.hidden = !url;
  if (url && link.getAttribute('href') !== url) { link.href = url; link.textContent = url; }
  if (!url) link.removeAttribute('href');
  if (!cur || cur.status === 'done') out.textContent = ''; // the saved name is in the status line
  else if (!m?.filename) out.textContent = 'File address and name appear once the image has downloaded';
  else {
    out.textContent = text || tags.length
      ? buildName(text, tags, m.filename, cur.stamp || String(Math.floor(Date.now() / 1000)))
      : `${m.filename} (original name)`;
  }
  $('routeArrow').hidden = !url || !out.textContent;
}

// Opens the file in the browser window the image came from; this window stays open. Cmd/Ctrl+click
// and middle-click open it in the background, and right-click works as on any link.
async function openFile(e) {
  const url = $('fileUrl').href;
  if (!url || e.button === 2) return;
  e.preventDefault();
  const active = !(e.metaKey || e.ctrlKey || e.button === 1);
  const windowId = target.tabId != null ? (await chrome.tabs.get(target.tabId).catch(() => null))?.windowId : undefined;
  await chrome.tabs.create({ url, active, windowId });
  if (active && windowId != null) chrome.windows.update(windowId, { focused: true }).catch(() => {});
}
$('fileUrl').addEventListener('click', openFile);
$('fileUrl').addEventListener('auxclick', openFile);

function renderSuggestions() {
  // Only suggest while a word is being typed (not after a trailing space) and the field has focus.
  const q = document.activeElement === input ? input.value.split(SEP).pop().toLowerCase() : '';
  const already = new Set(splitTags(input.value).map(t => t.toLowerCase()));
  const matches = q ? allTags.filter(t => t.value.toLowerCase().includes(q) && !already.has(t.value.toLowerCase())).slice(0, 6) : [];
  $('suggest').replaceChildren(...matches.map((t, i) => {
    const li = document.createElement('li');
    li.textContent = t.value;
    if (i === 0) li.className = 'top';
    li.onmousedown = (e) => { e.preventDefault(); complete(t.value); };
    return li;
  }));
}

function complete(value) {
  input.value = input.value.replace(/[^\s,]*$/, value) + ' ';
  renderSuggestions();
  updateNamePreview();
  input.focus();
}

// ---------- Uploading ----------

async function uploadOne(it, warnings) {
  const text = valueOf(it, 'text').trim(), tags = splitTags(valueOf(it, 'tags'));
  const step = (s) => { it.step = s; render(); };
  if (!it.asset) {
    step('finding the full-size image…');
    await load(it);
    if (picked(it) === it.media.moving && !it.media.moving.blob) {
      step('downloading the video…');
      it.media.moving = { ...it.media.moving, ...await fetchMoving(it.media.moving, target.tabId, target.frameId) }; // kept for retries
    }
    const file = picked(it);
    let name = file.filename;
    if (text || tags.length) {
      name = buildName(text, tags, file.filename, it.stamp);
    }
    it.loaded = it.total = 0;
    step('uploading');
    let lastDrawn = 0;
    const r = await uploadToImmich(settings, file.blob, name, target.pageUrl, (loaded, total) => {
      it.loaded = loaded; it.total = total;
      if (Date.now() - lastDrawn > 100 || loaded >= total) { lastDrawn = Date.now(); render(); }
    }, new Date(it.stamp * 1000));
    it.asset = r.id; it.savedName = name; it.duplicate = r.status === 'duplicate';
    warnings.push(...r.warnings);
  }
  if (tags.length) { step('adding tags…'); await tagAsset(settings, it.asset, tags); }
}

// Gives each image its time up front, one second apart in thumbnail order. A retried image keeps
// its time, so it doesn't end up after the ones that went through the first time.
async function assignStamps(list) {
  for (const it of list) {
    if (it.stamp) continue;
    const r = await chrome.runtime.sendMessage({ type: 'next-stamp' });
    if (!r?.stamp) throw new Error(r?.error || 'No timestamp from the extension');
    it.stamp = r.stamp;
  }
  const open = list.filter(i => !i.asset); // rearranged since the last try? hand the times out again
  const stamps = open.map(i => i.stamp).sort((a, b) => a - b);
  open.forEach((it, i) => { it.stamp = stamps[i]; });
}

async function uploadAll() {
  if (uploading || closing) return;
  keepFields();
  const list = todo();
  if (!list.length) { message = { text: 'Select at least one image first', cls: 'err' }; render(); return; }
  if (scan && !warnedScan && galleryGroups().size) {
    warnedScan = true;
    message = { text: `Still looking for more images. Press Enter again to upload just the ${list.length} found so far.`, cls: 'err' };
    render(); return;
  }
  uploading = true; message = null;
  $('suggest').replaceChildren();
  for (const i of items) i.batch = list.includes(i);
  try { await assignStamps(list); } catch (e) {
    uploading = false; message = { text: `✗ ${e.message}`, cls: 'err' }; render(); return;
  }
  const result = { saved: [], duplicates: [], warnings: [] };
  let failed = 0;
  for (const it of list) {
    it.status = 'busy'; it.error = null;
    try {
      await uploadOne(it, result.warnings);
      it.status = 'done';
      result[it.duplicate ? 'duplicates' : 'saved'].push(it.savedName);
      if (it !== cur) release(it);
    } catch (e) {
      failed++;
      it.status = 'error';
      it.error = it.asset ? `Uploaded as ${it.savedName}, but adding tags failed: ${e.message}` : `Upload failed: ${e.message}`;
    }
    render();
  }
  uploading = false;
  const ok = result.saved.length + result.duplicates.length;
  if (ok) chrome.runtime.sendMessage({ type: 'upload-finished', ...result }).catch(() => {});
  if (!failed) {
    closing = true;
    if (list.length > 1) message = { text: `✓ ${[result.saved.length && `${result.saved.length} saved`, result.duplicates.length && `${result.duplicates.length} already in Immich`].filter(Boolean).join(', ')}`, cls: 'ok' };
    render();
    setTimeout(() => window.close(), list.length > 1 ? 2000 : 1200);
    return;
  }
  // Show the first failure; Enter tries only the failed ones again.
  const first = list.find(i => i.status === 'error');
  if (list.length > 1) {
    message = { text: `${ok} uploaded, ${failed} failed. ${first.error}`, cls: 'err' };
    if (cur !== first) { const m = message; show(first); message = m; }
  }
  render();
  (nameInput.disabled ? input : nameInput).focus();
}

// ---------- Find on the web ----------

// Reverse-searches the shown image on Scanly, in the browser window it came from.
let risBusy = false;
async function searchWeb() {
  const it = cur && picked(cur);
  const file = cur?.media?.still || (it?.animatedWebp ? it : null);
  if (!file) throw new Error('There is only a video here; Scanly searches images.');
  let { blob, filename } = file;
  if (blob.size > 9 * 1024 * 1024 || /heic|heif|tiff/i.test(blob.type)) {
    const p = await makePreview(blob, 2000); // screen-sized JPEG copy; fine for a reverse search
    if (!p) throw new Error('This image is too large or in a format Scanly does not take.');
    blob = await (await fetch(p.preview)).blob();
    filename = filename.replace(/\.\w+$/, '') + '.jpg';
  }
  const windowId = target.tabId != null ? (await chrome.tabs.get(target.tabId).catch(() => null))?.windowId : undefined;
  await openScanlyReverseSearch(blob, filename, windowId != null ? target.tabId : undefined, windowId);
}

$('risBtn').addEventListener('click', async () => {
  const out = $('risStatus');
  risBusy = true; $('risBtn').disabled = true;
  out.textContent = 'Opening Scanly…'; out.className = 'pending';
  try { await searchWeb(); out.textContent = 'Opened in your browser window'; out.className = 'ok'; }
  catch (e) { out.textContent = `✗ ${e.message}`; out.className = 'err'; }
  risBusy = false; render();
});

$('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener(async (_changes, area) => { // use new settings without reopening the window
  if (area === 'sync') Object.assign(settings, await getSettings());
});

// ---------- Input ----------

const refocus = () => (nameInput.disabled ? input : nameInput).focus();
function setPick(p) {
  if (!cur || !hasChoice(cur) || uploading || cur.asset) return;
  cur.pick = p; render(); refocus();
}
function setAll(on) {
  for (const i of items) if (i.status !== 'done') { i.selected = on; i.touched = true; }
  message = null; render(); refocus();
}
function move(d) {
  const i = items.indexOf(cur) + d;
  if (!items[i]) return;
  show(items[i]);
  cells.get(items[i])?.box.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}
function cancel() { closing = true; window.close(); }

$('pickStill').addEventListener('click', () => setPick('still'));
$('pickMoving').addEventListener('click', () => setPick('moving'));
$('includeBtn').addEventListener('click', () => { if (cur) toggle(cur); refocus(); });
$('selAll').addEventListener('click', () => setAll(true));
$('selNone').addEventListener('click', () => setAll(false));
for (const [box, field, el] of [['ownName', 'text', nameInput], ['ownTags', 'tags', input]]) {
  $(box).addEventListener('change', (e) => {
    if (!cur) return;
    keepFields();
    cur.own[field] = e.target.checked ? shared[field] : null;
    loadFields(); render();
    el.focus();
    // Starts from the shared value, selected: type to replace it, or press the right arrow to add to it.
    if (e.target.checked) el.select();
  });
}
$('strip').addEventListener('wheel', (e) => { // a normal mouse wheel scrolls a horizontal strip sideways
  if (!stripIsColumn() && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { $('strip').scrollLeft += e.deltaY; e.preventDefault(); }
}, { passive: false });

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); cancel(); return; }
  if (/^Arrow/.test(e.key)) {
    const wanted = IS_MAC ? e.metaKey && !e.altKey : e.altKey && !e.metaKey;
    if (!wanted || e.ctrlKey || items.length < 2) return;
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step) { // left/right: include or skip; with Shift they keep selecting text
      if (e.shiftKey) return;
      e.preventDefault();
      if (cur && !e.repeat) toggle(cur);
      return;
    }
    e.preventDefault();
    if (!e.shiftKey) move(step);
    else if (cur) {
      reorder(cur, items.indexOf(cur) + step);
      cells.get(cur)?.box.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
    return;
  }
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  const act = { Digit1: () => setPick('still'), Digit2: () => setPick('moving'), KeyX: () => cur && items.length > 1 && toggle(cur) }[e.code];
  if (act && (items.length > 1 || e.code.startsWith('Digit'))) { e.preventDefault(); act(); }
});

nameInput.addEventListener('input', () => { keepFields(); updateNamePreview(); });
input.addEventListener('input', () => { keepFields(); renderSuggestions(); updateNamePreview(); });
input.addEventListener('blur', () => $('suggest').replaceChildren());
input.addEventListener('focus', renderSuggestions);
for (const el of [nameInput, input]) {
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); uploadAll(); } });
}
input.addEventListener('keydown', (e) => {
  if (e.key === 'Tab' && !e.shiftKey) {
    const top = $('suggest').querySelector('li');
    if (top) { e.preventDefault(); complete(top.textContent); }
  }
});

window.addEventListener('pagehide', () => { closing = true; chrome.storage.session.remove(key); });

render();
nameInput.focus();
listTags(settings).then(t => { allTags = t; renderSuggestions(); })
  .catch(e => console.warn('Could not load tags (needs tag.read):', e));
start().catch((e) => { message = { text: `✗ ${e.message}`, cls: 'err' }; render(); });
