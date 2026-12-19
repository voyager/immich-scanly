// Hooks for sites that need special handling. This version has none: every site goes through the
// generic code. A custom build replaces this file with custom/sites.js (see "Custom build" in the README).

// Match patterns of pages where a right-click anywhere on the page offers the upload.
export const pageMenuPatterns = [];

// True if a page shows one thing at a time, so its other images shouldn't be listed.
export function isSingleItemPage(_srcUrl, _pageUrl) { return false; }

// Better addresses for an image, guessed from its URL object. Returns an array of URLs.
export function siteUrlVariants(_url) { return []; }

// Finds the media itself. Returns { still, moving } like fetchBestMedia in lib.js, or null.
export async function siteMedia(_srcUrl, _pageUrl, _tabId, _frameId, _targetElementId) { return null; }

// Lists all images of a post. Returns { imageId, items: [{ key, src, thumb, w, h }] } or null, where
// imageId is the key of the clicked image. inPage(func, args) runs a function in the page.
export async function sitePost(_srcUrl, _pageUrl, _inPage) { return null; }
