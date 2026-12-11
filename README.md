<img src="assets/icon.svg" width="64" height="64" alt="">

# HTML5 Direct Media Downloader

Manifest V3 Chrome/Edge extension with zero external npm dependencies for detecting and downloading direct HTML5 video/audio files and unencrypted HLS (`.m3u8`) streams from the active tab.

## Features
- **Hybrid detection:** Captures direct media (`mp4`, `webm`, `mov`, `m4v`, `mp3`, `m4a`, `ogg`, `wav`, `flac`) and `.m3u8` HLS playlists via `webRequest` plus `<video>`, `<audio>`, `<source>`, and open Shadow DOM scanning.
- **HLS downloading & muxing:** Fetches TS/fMP4 segments in an offscreen worker (up to 2 concurrent jobs), remuxes video + selected audio track into `.mp4` (or audio-only `.m4a`/`.aac`), shows live byte progress + ETA, and supports cancelling active or queued jobs.
- **Popup controls:** Inline video/audio previews, quality and audio-track selectors, search & type filtering, and batch **Download All**.

## Load Unpacked
1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this repository root (`manifest.json`).

## Tests
```powershell
node --test tests/*.test.mjs
```
