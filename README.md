<p align="center"><img src="icons/icon.svg" width="112" height="112" alt="Immich Saver + Scanly icon"></p>

<h1 align="center">Immich Saver + Scanly</h1>

A browser extension for Chrome and Firefox that:

- **saves images and videos from the web to your [Immich](https://immich.app) server**, with a name and tags
- **finds where an image appears online** by sending it to [Scanly](https://scanly.co)'s reverse image search

Plain JavaScript, no dependencies. Unofficial: not affiliated with Immich or Scanly.

![The upload window in front of a web page, with the page's images as thumbnails](screenshots/overview.jpeg)

## Features

**Uploading to Immich**
- Right-click an image or video → **Upload to Immich**, or click the toolbar icon (works on pages that block right-clicking).
- Looks for the full-size version behind a thumbnail, and prefers an animated GIF over its still.
- If there's both a still image and a video, you choose which one to upload.
- Shows the page's other images as thumbnails, so you can upload several at once. Images under 900 px on the longer
  side are left out, except one you right-clicked yourself.
- In a gallery or lightbox everything starts selected; elsewhere only the main image.
- One name and set of tags for all images, or different ones per image. Suggests your existing Immich tags.
- Drag thumbnails to set the upload order. Images are dated one second apart, so they stay in that order in Immich.
  Photos with a capture date (EXIF) keep that date.
- Shows a link to the original file and the name it will get in Immich.
- Optional: convert PNG and BMP to JPG, add uploads to an album, save the source page in the description.

**Finding an image with Scanly**
- In the upload window: **Find on the web (Scanly)** searches for the image before you save it.
- On your Immich server: right-click a photo, or open it and click the toolbar icon.
- The image is sent to scanly.co only when you use one of these.

## Screenshots

| Different tags per image, with suggestions | Portrait images |
|---|---|
| ![Tag suggestions in the upload window](screenshots/tags-per-image.jpeg) | ![The upload window with a portrait image](screenshots/portrait.jpeg) |

<details><summary>Settings</summary>

![The settings page](screenshots/settings.png)

</details>

## Install

**Chrome 121+** (also Edge and Brave)
1. Download this repository. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the folder.

**Firefox 128+**
- To try it: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `manifest.json`. It's removed
  when Firefox restarts.
- To keep it: run `./build.sh` and install the `.xpi` from `dist/`. It isn't signed, so this needs a Firefox version that
  allows unsigned add-ons (Developer Edition, Nightly, or LibreWolf) with `xpinstall.signatures.required` set to `false`
  in `about:config`.

**Set up**
1. In the extension's settings, enter your Immich address and an API key (Immich → Account Settings → API Keys). The
   settings page lists the permissions the key needs.
   To open the settings later, click **Settings** in the upload window, or right-click the toolbar icon.
2. Click **Test connection**, then **Save**, and allow access to websites if the browser asks.

The extension needs access to all websites because the images you save can be on any of them. The address and key are kept
in the browser's extension storage, which your browser may sync between your devices.

## Keys in the upload window

| Mac | Windows / Linux | |
|---|---|---|
| Enter | Enter | Upload, or retry what failed |
| Esc | Esc | Cancel |
| ⌘ ↑ / ↓ | Alt ↑ / ↓ | Previous / next image |
| ⇧⌘ ↑ / ↓ | Shift+Alt ↑ / ↓ | Move the image in the upload order |
| ⌘ ← or → (also ⌥X) | Alt ← or → (also Alt+X) | Include or skip the image |
| ⌥1 / ⌥2 | Alt+1 / Alt+2 | Still image / video |

## Custom build

`sites.js` has hooks for sites that need special handling, and is empty here. To add your own, put your version in
`custom/sites.js` (ignored by Git) and run `./build.sh`: it also builds a `-custom` package that uses your file.

## License

[MIT](LICENSE)
