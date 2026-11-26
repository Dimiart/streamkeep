// Panel shown inside the video page while a player capture is merged and saved.
// It runs as an extension page (iframe), so it can use the download folder setting
// and report progress. Data arrives from content/bridge.js via postMessage.

import { localizePage, t } from "./lib/i18n.js";
import { joinPath, safeFileName, startDownload } from "./lib/media.js";
import { remux } from "./lib/remux.js";
import { loadSettings } from "./lib/settings.js";

localizePage();

const $ = (id) => document.getElementById(id);
const EXT = {
  "video/mp4": "mp4", "audio/mp4": "m4a", "video/webm": "webm", "audio/webm": "weba",
  "video/mp2t": "ts", "audio/mpeg": "mp3", "audio/aac": "aac",
};
const extOf = (mime) => EXT[mime.split(";")[0].trim().toLowerCase()] || "bin";
const kindSuffix = (parts, p) => (parts.length > 1 ? (p.mime.startsWith("audio") ? ".audio" : ".video") : "");

let parentWindow = null;
const close = () => parentWindow?.postMessage({ streamkeep: "capture-close" }, "*");
$("close").addEventListener("click", close);

function progress(phase, fraction, detail = "") {
  $("phase").textContent = phase;
  $("progress").hidden = fraction == null;
  if (fraction != null) $("progress").value = fraction;
  $("detail").textContent = detail;
}

async function save(blob, fileName, folder) {
  const url = URL.createObjectURL(blob);
  const id = await startDownload({ url, filename: joinPath(folder, fileName), conflictAction: "uniquify" });
  const done = (delta) => {
    if (delta.id === id && delta.state && delta.state.current !== "in_progress") {
      URL.revokeObjectURL(url);
      chrome.downloads.onChanged.removeListener(done);
    }
  };
  chrome.downloads.onChanged.addListener(done);
}

async function handle({ parts, name }) {
  const settings = await loadSettings();
  const base = safeFileName(name, "video");
  const saved = [];
  let note = "";
  if (settings.merge) {
    try {
      progress(t(parts.length > 1 ? "captureMerging" : "captureRemuxing"), 0);
      const out = await remux(parts.map((p) => p.blob), {
        onProgress: (f) => progress(t(parts.length > 1 ? "captureMerging" : "captureRemuxing"), f, `${Math.round(f * 100)}%`),
      });
      await save(out.blob, `${base}.${out.ext}`, settings.folder);
      saved.push(`${base}.${out.ext}`);
    } catch (error) {
      console.warn("streamkeep: merge failed", error);
      note = t("captureMergeFailed");
      // Remux each track on its own so the files are still seekable.
      for (const [i, p] of parts.entries()) {
        progress(t("captureSavingTrack", i + 1, parts.length), 0);
        try {
          const out = await remux([p.blob], { onProgress: (f) => ($("progress").value = f) });
          saved.push(`${base}${kindSuffix(parts, p)}.${out.ext}`);
          await save(out.blob, saved.at(-1), settings.folder);
        } catch {
          saved.push(`${base}${kindSuffix(parts, p)}.${extOf(p.mime)}`);
          await save(p.blob, saved.at(-1), settings.folder);
        }
      }
    }
  } else {
    for (const p of parts) {
      saved.push(`${base}${kindSuffix(parts, p)}.${extOf(p.mime)}`);
      await save(p.blob, saved.at(-1), settings.folder);
    }
  }
  progress(t("captureSaved"), null, [saved.join(", "), note].filter(Boolean).join(" — "));
  setTimeout(close, note ? 12000 : 5000);
}

// Accept exactly one job, and only with a one-time token issued by the background
// worker to our own content script, so a web page can't push files to Downloads.
let accepted = false;
addEventListener("message", async (event) => {
  const data = event.data;
  if (accepted || data?.streamkeep !== "capture" || typeof data.token !== "string") return;
  accepted = true;
  parentWindow = event.source;
  const ok = await chrome.runtime.sendMessage({ type: "capture-token-check", token: data.token }).catch(() => false);
  if (!ok || !Array.isArray(data.parts) || !data.parts.every((p) => p?.blob instanceof Blob)) {
    close();
    return;
  }
  try {
    await handle(data);
  } catch (error) {
    progress(t("errorGeneric", error?.message || String(error)), null);
  }
});
parent.postMessage({ streamkeep: "capture-ready" }, "*");
