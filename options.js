import { getSettings, normalizeServerUrl, testConnection, listAlbums, HOST_ORIGINS, hasHostAccess } from './lib.js';

const $ = (id) => document.getElementById(id);

function formSettings() {
  return {
    serverUrl: normalizeServerUrl($('serverUrl').value),
    apiKey: $('apiKey').value.trim(),
    albumId: $('albumId').value,
    saveSourceUrl: $('saveSourceUrl').checked,
    askTags: $('askTags').checked,
    pngToJpg: $('pngToJpg').checked,
  };
}

async function loadAlbums(settings, selected) {
  const sel = $('albumId');
  try {
    const albums = await listAlbums(settings);
    sel.innerHTML = '<option value="">— none —</option>';
    for (const a of albums) sel.add(new Option(a.name, a.id, false, a.id === selected));
  } catch {}
}

async function init() {
  const s = await getSettings();
  $('serverUrl').value = s.serverUrl;
  $('apiKey').value = s.apiKey;
  $('saveSourceUrl').checked = s.saveSourceUrl;
  $('askTags').checked = s.askTags;
  $('pngToJpg').checked = s.pngToJpg;
  if (s.albumId) $('albumId').add(new Option('(saved album)', s.albumId, true, true));
  if (s.serverUrl && s.apiKey) loadAlbums(s, s.albumId);
}

$('test').onclick = async () => {
  const s = formSettings();
  if (!(await hasHostAccess()) && !(await requestHostAccess())) {
    $('status').textContent = '✗ Site access is needed to reach your Immich server.';
    $('status').className = 'err';
    return;
  }
  $('status').textContent = 'Testing…';
  $('status').className = '';
  try {
    const r = await testConnection(s);
    $('status').textContent = `✓ Connected as ${r.user} (Immich ${r.version})`;
    $('status').className = 'ok';
    loadAlbums(s, $('albumId').value);
  } catch (e) {
    $('status').textContent = `✗ ${e.message}`;
    $('status').className = 'err';
  }
};

// Must be called synchronously from a click (Firefox requires a user gesture).
function requestHostAccess() {
  return chrome.permissions.request({ origins: HOST_ORIGINS }).catch(() => false);
}

$('save').onclick = async () => {
  const granted = await requestHostAccess();
  await chrome.storage.sync.set(formSettings());
  if (!granted) {
    $('saved').textContent = 'Saved, but site access was not granted: uploads and scans will fail until you allow it.';
    $('saved').className = 'err';
    return;
  }
  $('saved').className = 'ok';
  $('saved').textContent = 'Saved.';
  setTimeout(() => ($('saved').textContent = ''), 2000);
};

init();
