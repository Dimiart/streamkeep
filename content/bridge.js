// Isolated-world script: relays messages between the page (page-hook.js) and the
// extension. Captured player data is handed to the capture panel (capture.html),
// an extension iframe that merges it with progress and saves it.
const TAG = "media-saver";
const EXT_ORIGIN = new URL(chrome.runtime.getURL("")).origin;

const requested = new Set(); // capture ids the extension asked to save

// Fallback when the panel can't load (e.g. a very strict page): save the raw tracks directly.
function saveDirectly(job) {
  for (const p of job.parts) {
    const ext = { "video/webm": "webm", "audio/webm": "weba", "audio/mp4": "m4a" }[p.mime.split(";")[0]] || "mp4";
    const kind = job.parts.length > 1 ? (p.mime.startsWith("audio") ? ".audio" : ".video") : "";
    const url = URL.createObjectURL(p.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${job.name || "video"}${kind}.${ext}`;
    (document.body || document.documentElement).append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  }
}

function openPanel(job) {
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("capture.html");
  frame.setAttribute("allow", "");
  Object.assign(frame.style, {
    position: "fixed", right: "16px", bottom: "16px", width: "340px", height: "116px",
    border: "0", borderRadius: "10px", zIndex: "2147483647", colorScheme: "normal",
    boxShadow: "0 6px 24px rgba(0,0,0,.25)", background: "transparent",
  });
  const fallback = setTimeout(() => {
    removeEventListener("message", onMessage);
    frame.remove();
    saveDirectly(job);
  }, 8000);
  const onMessage = (e) => {
    if (e.origin !== EXT_ORIGIN || e.source !== frame.contentWindow) return;
    if (e.data?.streamkeep === "capture-ready") {
      clearTimeout(fallback);
      frame.contentWindow.postMessage(job, EXT_ORIGIN);
    }
    if (e.data?.streamkeep === "capture-close") {
      removeEventListener("message", onMessage);
      frame.remove();
    }
  };
  addEventListener("message", onMessage);
  (document.body || document.documentElement).append(frame);
}

window.addEventListener("message", async (e) => {
  const d = e.data;
  if (e.source !== window || !d?.[TAG] || d.command) return;
  if (d.type === "blobs") {
    if (!requested.has(d.id)) return; // save only when the extension asked for it
    requested.delete(d.id);
    const token = await chrome.runtime.sendMessage({ type: "capture-token-new" }).catch(() => null);
    if (token) openPanel({ streamkeep: "capture", token, name: d.name, parts: d.parts });
    return;
  }
  const { [TAG]: _tag, ...rest } = d;
  chrome.runtime.sendMessage({ ...rest, type: `page-${d.type}`, frameUrl: location.href }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "recording-command") return;
  if (message.command === "save") requested.add(message.id);
  window.postMessage({ [TAG]: true, command: message.command, id: message.id, name: message.name }, "*");
});
