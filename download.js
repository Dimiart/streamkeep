// Stream download page: HLS (.m3u8) and DASH (.mpd), on-demand and live.

import { dashExtension, isMpd, parseMpd } from "./lib/dash.js";
import { DownloadError, downloadPlaylist, fetchBytes } from "./lib/downloader.js";
import { isMaster, isPlaylist, outputExtension, parseMaster, parseMedia } from "./lib/hls-playlist.js";
import { localizePage, t } from "./lib/i18n.js";
import { formatSize, joinPath, safeFileName, startDownload } from "./lib/media.js";
import { remux } from "./lib/remux.js";
import { loadSettings } from "./lib/settings.js";

localizePage();

const $ = (id) => document.getElementById(id);
const canWriteToDisk = typeof window.showDirectoryPicker === "function";
let controller = null;
let settings;
let job;
// What the manifest offers: {type: "hls", master, media} or {type: "dash", mpd}.
let source = null;

function message(text, isError = false) {
  $("message").textContent = text;
  $("message").classList.toggle("error", isError);
}

function errorText(error) {
  if (error instanceof DownloadError) {
    if (error.code === "http") return t("errorHttp", error.detail.status);
    if (error.code === "decrypt") return t("errorDecrypt");
    if (error.code === "drm") return t("errorDrm");
    if (error.code === "empty") return t("errorEmpty");
    if (error.code === "not-playlist") return t("errorNotPlaylist");
    if (error.code === "dash-live") return t("errorDashLive");
    return t("errorNetwork");
  }
  return t("errorGeneric", error?.message || String(error));
}

async function fetchText(url, signal) {
  return new TextDecoder().decode(await fetchBytes(url, { signal }));
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });

// Some sites only serve video with the right Referer, so set it to the page URL
// for requests from this tab (and only this tab).
async function setReferer(pageUrl) {
  if (!/^https?:/.test(pageUrl)) return;
  const current = await chrome.tabs.getCurrent();
  if (!current) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [current.id],
    addRules: [{
      id: current.id,
      priority: 1,
      condition: { tabIds: [current.id], resourceTypes: ["xmlhttprequest"] },
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "referer", operation: "set", value: pageUrl }],
      },
    }],
  });
  addEventListener("pagehide", () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [current.id] }));
}

const mbps = (bandwidth) => t("bitrate", (bandwidth / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 }));

function variantLabel(v) {
  const parts = [];
  if (v.height) parts.push(`${v.height}p`);
  if (v.bandwidth) parts.push(mbps(v.bandwidth));
  return parts.join(" · ") || t("dlVariantUnknown");
}

function audioLabel(a, i) {
  const name = a.label || a.name || a.language;
  const parts = [name || t("dlTrack", i + 1)];
  if (a.bandwidth) parts.push(`${Math.round(a.bandwidth / 1000)} kbps`);
  return parts.join(" · ");
}

function fillAudio() {
  let tracks = [];
  if (source?.type === "hls" && source.master) {
    const variant = source.master.variants[Number($("variant").value)];
    tracks = source.master.audio.filter((a) => variant?.audioGroup && a.groupId === variant.audioGroup);
    $("audio").replaceChildren(...tracks.map((a, i) => new Option(audioLabel(a, i), a.url, false, a.isDefault)));
  } else if (source?.type === "dash") {
    tracks = source.mpd.audio;
    $("audio").replaceChildren(...tracks.map((a, i) => new Option(audioLabel(a, i), String(i))));
  }
  $("audio-field").hidden = tracks.length === 0;
}

async function loadMedia(url, signal) {
  const text = await fetchText(url, signal);
  if (!isPlaylist(text)) throw new DownloadError("not-playlist");
  const playlist = parseMedia(text, url);
  if (playlist.unsupported) throw new DownloadError("drm");
  if (!playlist.segments.length && playlist.endList) throw new DownloadError("empty");
  return playlist;
}

const clock = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

function describe(playlist) {
  if (!playlist.endList) return t("dlLive");
  return t("dlInfo", playlist.segments.length, clock(playlist.duration));
}

async function uniqueFile(dir, fileName) {
  const dot = fileName.lastIndexOf(".");
  const stem = fileName.slice(0, dot);
  const ext = fileName.slice(dot);
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? fileName : `${stem} (${n})${ext}`;
    try {
      await dir.getFileHandle(candidate);
    } catch {
      return dir.getFileHandle(candidate, { create: true });
    }
  }
  return dir.getFileHandle(`${stem} ${Date.now()}${ext}`, { create: true });
}

const MIME_BY_EXT = {
  ts: "video/mp2t", mp4: "video/mp4", webm: "video/webm", m4a: "audio/mp4", weba: "audio/webm",
  aac: "audio/aac", mp3: "audio/mpeg",
};

async function saveViaDownloads(parts, fileName) {
  const type = MIME_BY_EXT[fileName.split(".").pop()] || "application/octet-stream";
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const id = await startDownload({
    url,
    filename: joinPath(settings.folder, fileName),
    conflictAction: "uniquify",
  });
  const done = (delta) => {
    if (delta.id === id && delta.state && delta.state.current !== "in_progress") {
      URL.revokeObjectURL(url);
      chrome.downloads.onChanged.removeListener(done);
    }
  };
  chrome.downloads.onChanged.addListener(done);
}

/** Destination for one track: a file in the chosen folder, or memory (saved later). */
async function openWriter(dir, fileName) {
  if (dir) {
    const handle = await uniqueFile(dir, fileName);
    const writable = await handle.createWritable();
    return {
      write: (chunk) => writable.write(chunk),
      finish: async () => {
        await writable.close();
        return { name: handle.name, handle };
      },
      fail: async () => {
        await writable.abort().catch(() => {});
        await dir.removeEntry(handle.name).catch(() => {});
      },
    };
  }
  const parts = [];
  return {
    write: async (chunk) => parts.push(new Blob([chunk])),
    finish: async () => ({ name: fileName, blob: new Blob(parts) }),
    fail: async () => {},
  };
}

/** On-demand stream: download every segment once. */
async function downloadTrack({ playlist, fileName, label, dir, signal }) {
  $("phase").textContent = label;
  $("progress").value = 0;
  $("progress").hidden = false;
  const started = performance.now();
  const onProgress = ({ done, total, bytes }) => {
    $("progress").value = done / total;
    const seconds = (performance.now() - started) / 1000;
    const speed = seconds > 0 ? formatSize(bytes / seconds) : "";
    $("progress-text").textContent = t("dlProgress", done, total, formatSize(bytes), speed);
  };
  const writer = await openWriter(dir, fileName);
  try {
    await downloadPlaylist({ playlist, signal, concurrency: settings.concurrency, onProgress, write: writer.write });
    return await writer.finish();
  } catch (error) {
    await writer.fail();
    throw error;
  }
}

/**
 * Live HLS stream: keep reloading the playlist and appending new segments until the
 * user clicks "Stop and save" (or the stream ends). Stopping keeps what was recorded.
 */
async function recordLiveTrack({ url, playlist, fileName, dir, signal, stats }) {
  const writer = await openWriter(dir, fileName);
  let last = -1;
  let mapWritten = false;
  let current = playlist;
  try {
    for (;;) {
      const fresh = current.segments.filter((s) => s.sequence > last);
      if (fresh.length) {
        let done = 0;
        await downloadPlaylist({
          playlist: { segments: fresh, map: mapWritten ? null : current.map },
          signal,
          concurrency: settings.concurrency,
          write: async (chunk) => {
            await writer.write(chunk);
            stats.bytes += chunk.byteLength;
          },
          onProgress: ({ done: d }) => {
            stats.segments += d - done;
            stats.seconds += fresh.slice(done, d).reduce((sum, s) => sum + s.duration, 0);
            done = d;
            last = fresh[d - 1].sequence;
          },
        });
        mapWritten = true;
      }
      if (current.endList) break;
      await sleep(Math.max(1, (current.targetDuration || 4) / 2) * 1000, signal);
      current = await loadMedia(url, signal);
      // A new window that starts after what we have means segments were missed.
      if (current.segments.length && current.segments[0].sequence > last + 1 && last >= 0) stats.gaps += 1;
    }
  } catch (error) {
    // "Stop and save" aborts the signal: keep what was recorded, if anything.
    if (!signal.aborted || stats.segments === 0) {
      await writer.fail();
      if (signal.aborted) return null;
      throw error;
    }
  }
  return writer.finish();
}

function showSaved(name) {
  const li = document.createElement("li");
  li.textContent = name;
  $("saved").append(li);
}

/** Merges downloaded tracks (or a single .ts) into one file. Returns the file name. */
async function mergeTracks(results, name, dir) {
  $("phase").textContent = t("dlPhaseMerge");
  $("progress").hidden = false;
  $("progress").value = 0;
  $("progress-text").textContent = "";
  $("stop").hidden = true;
  const onProgress = (f) => {
    $("progress").value = f;
    $("progress-text").textContent = `${Math.round(f * 100)}%`;
  };
  const blobs = await Promise.all(results.map((r) => r.blob || r.handle.getFile()));
  if (!dir) {
    const out = await remux(blobs, { onProgress });
    const fileName = `${name}.${out.ext}`;
    await saveViaDownloads([out.blob], fileName);
    return fileName;
  }
  // Temporary name; the final extension is known only after parsing.
  const handle = await uniqueFile(dir, `${name}.merging`);
  const writable = await handle.createWritable();
  try {
    const out = await remux(blobs, { writable, onProgress });
    let final = handle.name;
    const wanted = await uniqueFile(dir, `${name}.${out.ext}`);
    if (handle.move) {
      await dir.removeEntry(wanted.name);
      await handle.move(wanted.name);
      final = wanted.name;
    } else {
      await dir.removeEntry(wanted.name).catch(() => {});
    }
    for (const r of results) await dir.removeEntry(r.handle.name).catch(() => {});
    return final;
  } catch (error) {
    await writable.abort().catch(() => {});
    await dir.removeEntry(handle.name).catch(() => {});
    throw error;
  }
}

/** The tracks to download for the current selection. */
async function selectedTracks(signal) {
  if (source.type === "dash") {
    const video = source.mpd.video[Number($("variant").value)] || null;
    const audio = $("audio-field").hidden ? null : source.mpd.audio[Number($("audio").value)];
    const tracks = [];
    if (video) tracks.push({ playlist: video.playlist, ext: dashExtension(video, false), kind: "video" });
    if (audio) tracks.push({ playlist: audio.playlist, ext: dashExtension(audio, true), kind: "audio" });
    return tracks;
  }
  const { master } = source;
  const videoUrl = master ? master.variants[Number($("variant").value)].url : job.url;
  const audioUrl = master && !$("audio-field").hidden ? $("audio").value : null;
  const video = master ? await loadMedia(videoUrl, signal) : source.media;
  const tracks = [{ url: videoUrl, playlist: video, ext: outputExtension(video), kind: "video" }];
  if (audioUrl) {
    const audio = await loadMedia(audioUrl, signal);
    tracks.push({ url: audioUrl, playlist: audio, ext: outputExtension(audio, true), kind: "audio" });
  }
  return tracks;
}

async function start() {
  message("");
  const name = safeFileName($("name").value, "video");
  let dir = null;
  if (canWriteToDisk && $("to-disk").checked) {
    try {
      dir = await window.showDirectoryPicker({ id: "streamkeep", mode: "readwrite", startIn: "downloads" });
    } catch {
      return; // The user closed the folder picker.
    }
  }

  controller = new AbortController();
  const { signal } = controller;
  $("choose").hidden = true;
  $("progress-box").hidden = false;
  $("stop").hidden = false;
  $("saved").replaceChildren();
  let live = false;

  try {
    $("phase").textContent = t("dlPreparing");
    const tracks = await selectedTracks(signal);
    const separate = tracks.length > 1;
    const audioOnly = tracks.length === 1 && tracks[0].kind === "audio";
    for (const track of tracks) {
      track.fileName = separate ? `${name}.${track.kind}.${track.ext}` : `${name}.${track.ext}`;
    }
    live = tracks.some((tr) => !tr.playlist.endList);

    let results;
    if (live) {
      // Live: record all tracks in parallel until the user stops.
      $("stop").textContent = t("dlStopSave");
      $("phase").textContent = t("dlPhaseLive");
      $("progress").hidden = true;
      const stats = tracks.map(() => ({ bytes: 0, segments: 0, seconds: 0, gaps: 0 }));
      const started = performance.now();
      const timer = setInterval(() => {
        const bytes = stats.reduce((s, x) => s + x.bytes, 0);
        const elapsed = (performance.now() - started) / 1000;
        $("progress-text").textContent = t("dlLiveProgress", clock(stats[0].seconds), formatSize(bytes), clock(elapsed));
      }, 500);
      try {
        results = await Promise.all(tracks.map((track, i) =>
          recordLiveTrack({ ...track, dir, signal, stats: stats[i] })));
      } finally {
        clearInterval(timer);
      }
      results = results.filter(Boolean);
      if (!results.length) throw signal.reason;
      if (stats.some((s) => s.gaps)) message(t("dlLiveGaps"));
    } else {
      results = [];
      for (const [i, track] of tracks.entries()) {
        const label = separate ? t(track.kind === "audio" ? "dlPhaseAudio" : "dlPhaseVideo", i + 1, tracks.length) : t("dlPhaseAll");
        results.push(await downloadTrack({ ...track, label, dir, signal }));
      }
    }

    // Video + audio -> one file; a lone .ts -> .mp4. On failure keep the parts.
    const wantMerge = settings.merge && !audioOnly && (results.length > 1 || tracks[0].ext === "ts");
    let merged = null;
    let mergeError = null;
    if (wantMerge) {
      try {
        merged = await mergeTracks(results, name, dir);
      } catch (error) {
        mergeError = error;
        console.warn("streamkeep: merge failed", error);
      }
    }
    if (merged) {
      showSaved(merged);
    } else {
      for (const r of results) {
        if (r.blob) await saveViaDownloads([r.blob], r.name);
        showSaved(r.name);
      }
    }
    const done = mergeError ? t("dlMergeFailed", mergeError.message) : !merged && results.length > 1 ? t("dlDoneSeparate") : t("dlDone");
    message([done, $("message").textContent].filter(Boolean).join(" "), Boolean(mergeError));
  } catch (error) {
    message(signal.aborted ? t("dlStopped") : errorText(error), !signal.aborted);
    $("choose").hidden = false;
  } finally {
    $("progress-box").hidden = true;
    $("stop").textContent = t("dlStop");
    controller = null;
  }
}

$("stop").addEventListener("click", () => controller?.abort(new Error("stopped")));
$("start").addEventListener("click", start);
$("variant").addEventListener("change", fillAudio);
addEventListener("beforeunload", (e) => {
  if (controller) e.preventDefault();
});

function showVariants(variants) {
  $("variant").replaceChildren(...variants.map((v, i) => new Option(variantLabel(v), String(i))));
  $("variant").closest(".field").hidden = variants.length === 0;
}

async function main() {
  settings = await loadSettings();
  const id = new URLSearchParams(location.search).get("job");
  const key = `job:${id}`;
  ({ [key]: job } = await chrome.storage.session.get(key));
  if (!job) {
    message(t("errorNoJob"), true);
    return;
  }
  $("source").textContent = job.url;
  $("name").value = job.name;
  $("disk-field").hidden = !canWriteToDisk;
  $("disk-hint").hidden = !canWriteToDisk;
  await setReferer(job.pageUrl);

  message(t("dlLoading"));
  const text = await fetchText(job.url);

  if (isMpd(text)) {
    const mpd = parseMpd(text, job.url);
    if (mpd.live) throw new DownloadError("dash-live");
    if (!mpd.video.length && !mpd.audio.length) throw new DownloadError(mpd.drm ? "drm" : "empty");
    source = { type: "dash", mpd };
    showVariants(mpd.video);
    fillAudio();
    $("info").textContent = t("dlInfoDuration", clock(mpd.duration));
  } else if (isPlaylist(text)) {
    if (isMaster(text)) {
      const master = parseMaster(text, job.url);
      if (!master.variants.length) throw new DownloadError("empty");
      source = { type: "hls", master };
      showVariants(master.variants);
      fillAudio();
      $("info").textContent = "";
    } else {
      const media = parseMedia(text, job.url);
      if (media.unsupported) throw new DownloadError("drm");
      if (!media.segments.length && media.endList) throw new DownloadError("empty");
      source = { type: "hls", media };
      showVariants([]);
      fillAudio();
      $("info").textContent = describe(media);
    }
  } else {
    throw new DownloadError("not-playlist");
  }
  message("");
  $("choose").hidden = false;
}

main().catch((error) => message(errorText(error), true));
