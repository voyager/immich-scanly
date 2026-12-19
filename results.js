const id = new URLSearchParams(location.search).get('id');
const key = `msg:${id}`;
const data = (await chrome.storage.session.get(key))[key];
document.getElementById('message').textContent = data
  ? `✗ ${data.message}`
  : 'This message has expired.';
