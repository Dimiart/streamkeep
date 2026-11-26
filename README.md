# StreamKeep — HLS, DASH & Video Downloader for Chrome

**Download the video that is playing in your browser — HLS (`.m3u8`) and DASH (`.mpd`) streams, live streams, MP4/WebM files, and even players that hide their video behind `blob:` URLs. Video and audio are merged into one playable file. Everything runs locally: no accounts, no limits, no servers, no ads.**

<p align="center">
  <img src="docs/popup.png" alt="StreamKeep popup listing detected streams and files" width="420">
</p>

## What it does

Most sites don't serve a single video file anymore. They stream hundreds of small segments through an HLS or DASH manifest or feed them to the player through Media Source Extensions (MSE), so "Save video as…" doesn't exist and ordinary downloaders see nothing. StreamKeep finds the actual media and saves it as one normal file you can play anywhere.

- **HLS / m3u8 downloader** — picks quality and audio track, downloads segments in parallel with retries, decrypts AES-128, supports MPEG-TS, fMP4 (CMAF) and byte-range playlists.
- **DASH / mpd downloader** — `SegmentTemplate` (`$Number$`, `$Time$`, `SegmentTimeline`), `SegmentList`, byte ranges and single-file representations; separate video and audio are merged automatically.
- **Live stream recorder** — records a live HLS stream as it goes, picking up new segments until you click **Stop and save**.
- **Captures what the player is playing** — hooks `MediaSource` / `SourceBuffer.appendBuffer`, so it works even when segment URLs are obfuscated (`.jpg`, `.bin`, signed tokens) or the page only shows a `blob:` URL.
- **Merges video and audio into one file** without re-encoding: H.264/H.265/AAC → `.mp4`, VP9/Opus → `.webm`. Converts `.ts` streams to `.mp4`. Output is seekable. Player captures show a small progress panel on the page.
- **Handles adaptive streaming** — when the player switches quality mid-playback or you seek back, the capture keeps one consistent quality and drops duplicate data.
- **Finds playlists by content** (`#EXTM3U`), not just by URL, plus cached responses and direct `<video>`/`<audio>` sources.
- **Direct-to-disk mode** for long videos: writes to a file as it downloads instead of holding the whole video in memory.
- **Sends the page as `Referer`** so sites that check it still serve the video.
- **Private by design** — no network requests of its own, no analytics, no external services.

<p align="center">
  <img src="docs/download.png" alt="Stream download page with quality selection" width="560">
</p>

## Install

StreamKeep is plain JavaScript (Manifest V3) with no build step.

1. Download this repository (**Code → Download ZIP**, then unzip) or clone it:
   ```bash
   git clone https://github.com/Dimiart/streamkeep.git
   ```
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Pin the icon: puzzle-piece menu → pin **StreamKeep**.

Works in Chrome, Edge, Brave, Opera, Vivaldi and other Chromium browsers (version 116+).

To update: pull or re-download, then click ↻ on the extension card and reload the video page.

## How to use

1. Open the page and **start playing the video**. StreamKeep only sees what the page has started loading.
2. The badge on the icon shows how many items were found. Click the icon.
3. Pick an item:
   - **File** (MP4, WebM, MP3…) — saved right away through Chrome's downloads.
   - **Stream (HLS / DASH)** — opens a download tab: choose quality, audio track and file name, then **Start download**. Keep the tab open until it finishes. For a live stream, recording continues until you click **Stop and save**.
   - **Video from player** — the data the player has received. To get the whole video, set a fixed quality in the player (not "Auto"), click **Restart**, then **Fast-forward** (plays from the start at 16× muted) and click **Download** when it ends.

## Limitations

- **DRM-protected video** (Widevine, PlayReady, FairPlay, `SAMPLE-AES` — e.g. Netflix, Disney+) can't be downloaded. StreamKeep says so instead of producing a broken file.
- **YouTube** is not a target; use a dedicated tool.
- **Player capture** contains only what the player loaded; parts you skipped are missing. Memory limit is about 2 GB per tab.
- **Live DASH** isn't recorded directly (live HLS is); player capture works for it. Multi-period DASH manifests (e.g. with ad breaks) keep only the longest period.
- `.webm` files may need the free "VP9 Video Extensions" in the Windows default player; VLC and browsers play them as is.

Only download content you have the right to save: your own material, open archives, or content whose author allows it.

## Settings

Minimum file size, ignored domains, subfolder in Downloads, naming files after the page title, parallel connections (1–10), badge counter, and merging video and audio into one file.

## Project structure

| Path | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest (MV3) |
| `background.js` | Watches tab network responses, keeps the per-tab list, badge |
| `content/page-hook.js` | Page-world script: MediaSource capture, `#EXTM3U` detection in fetch/XHR, `<video>` sources |
| `content/bridge.js` | Relays messages between the page and the extension; merges and saves captures |
| `popup.html/js` | Popup with the list of found media |
| `download.html/js` | Stream download page (HLS, DASH, live): quality, progress, saving |
| `options.html/js` | Settings |
| `capture.html/js` | On-page panel that merges and saves a player capture with progress |
| `lib/hls-playlist.js` | HLS playlist parser (RFC 8216) |
| `lib/dash.js` | DASH manifest parser (ISO/IEC 23009-1) |
| `lib/downloader.js` | Parallel segment download with retries and in-order writing |
| `lib/aes.js` | AES-128 decryption (WebCrypto) |
| `lib/remux.js` | Merging video and audio, `.ts` → `.mp4` |
| `lib/media.js` | Media detection, file names |
| `lib/vendor/mediabunny.min.mjs` | [Mediabunny](https://mediabunny.dev) 1.66.4 (MPL-2.0, license alongside) |
| `_locales/en/messages.json` | UI strings |

## Development

Unit tests (Node.js 22+):

```bash
node --test tests/*.test.mjs
```

End-to-end tests run the extension in Chromium with Playwright against a generated local site: plain MP4, HLS, AES-128 HLS, fMP4 HLS, HLS with separate audio, DASH, a live HLS stream, and MSE players with obfuscated URLs and quality switching. Requires `ffmpeg` and `ffprobe`.

```bash
tests/make-site.sh /tmp/streamkeep-site
node tests/e2e.mjs /tmp/streamkeep-site
```

Contributions are welcome — open an issue or a pull request.

## License

[MIT](LICENSE). Bundled Mediabunny is licensed under MPL-2.0.
