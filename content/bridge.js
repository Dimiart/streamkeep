// Isolated-world script: relays messages between the page (page-hook.js) and the extension,
// and merges captured player tracks into one file and saves it.
const TAG = "media-saver";

const EXT = {
  "video/mp4": "mp4", "audio/mp4": "m4a", "video/webm": "webm", "audio/webm": "weba",
  "video/mp2t": "ts", "audio/mpeg": "mp3", "audio/aac": "aac",
};
const extOf = (mime) => EXT[mime.split(";")[0].trim().toLowerCase()] || "bin";

function saveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  (document.body || document.documentElement).append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

async function saveRecording({ id, name, parts, merge }) {
  const base = name || "video";
  const report = (ok, merged, error) =>
    chrome.runtime.sendMessage({ type: "page-saved", id, ok, merged, error }).catch(() => {});
  if (merge) {
    try {
      const { remux } = await import(chrome.runtime.getURL("lib/remux.js"));
      const out = await remux(parts.map((p) => p.blob));
      saveBlob(out.blob, `${base}.${out.ext}`);
      return report(true, true);
    } catch (error) {
      console.warn("media-saver: merge failed", error);
      // Merging failed: remux each track separately so the files are still seekable.
      const { remux } = await import(chrome.runtime.getURL("lib/remux.js")).catch(() => ({}));
      for (const p of parts) {
        const kind = parts.length > 1 ? (p.mime.startsWith("audio") ? ".audio" : ".video") : "";
        try {
          const out = await remux([p.blob]);
          saveBlob(out.blob, `${base}${kind}.${out.ext}`);
        } catch (e) {
          console.warn("media-saver: remux failed", e);
          saveBlob(p.blob, `${base}${kind}.${extOf(p.mime)}`);
        }
      }
      return report(true, false, String(error?.message || error));
    }
  }
  for (const p of parts) {
    const kind = parts.length > 1 ? (p.mime.startsWith("audio") ? ".audio" : ".video") : "";
    saveBlob(p.blob, `${base}${kind}.${extOf(p.mime)}`);
  }
  report(true, false);
}

const pendingMerge = new Map(); // id -> whether to merge

window.addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== window || !d?.[TAG] || d.command) return;
  if (d.type === "blobs") {
    if (!pendingMerge.has(d.id)) return; // save only when the extension asked for it
    const merge = pendingMerge.get(d.id);
    pendingMerge.delete(d.id);
    saveRecording({ ...d, merge });
    return;
  }
  const { [TAG]: _tag, ...rest } = d;
  chrome.runtime.sendMessage({ ...rest, type: `page-${d.type}`, frameUrl: location.href }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "recording-command") return;
  if (message.command === "save") pendingMerge.set(message.id, message.merge !== false);
  window.postMessage({ [TAG]: true, command: message.command, id: message.id, name: message.name }, "*");
});
