// Background worker: watches tab network responses and remembers media files.

import { classify, hostMatches, sizeFromHeaders } from "./lib/media.js";
import { loadSettings } from "./lib/settings.js";

const MAX_ITEMS = 300;
const tabKey = (tabId) => `tab:${tabId}`;

let settingsPromise = loadSettings();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) {
    settingsPromise = loadSettings();
    settingsPromise.then(refreshAllBadges);
  }
});

// Updates for a tab run sequentially so no event is lost.
const queues = new Map();
function updateTab(tabId, mutate) {
  const run = (queues.get(tabId) || Promise.resolve()).then(async () => {
    const key = tabKey(tabId);
    const { [key]: stored } = await chrome.storage.session.get(key);
    const state = stored || { items: [] };
    if (mutate(state) === false) return;
    await chrome.storage.session.set({ [key]: state });
    await setBadge(tabId, state.items.length);
  });
  const safe = run.catch((error) => console.warn("media-saver: tab update failed", error));
  queues.set(tabId, safe);
  safe.then(() => {
    if (queues.get(tabId) === safe) queues.delete(tabId);
  });
  return safe;
}

async function setBadge(tabId, count) {
  const { showBadge } = await settingsPromise;
  const text = showBadge && count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}

async function refreshAllBadges() {
  const all = await chrome.storage.session.get(null);
  for (const [key, state] of Object.entries(all)) {
    if (key.startsWith("tab:")) await setBadge(Number(key.slice(4)), state.items.length);
  }
}

chrome.action.setBadgeBackgroundColor({ color: "#2563eb" }).catch(() => {});

// onResponseStarted also fires for cached responses (fromCache), unlike onHeadersReceived.
chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode >= 400) return;
    if (details.initiator?.startsWith("chrome-extension://")) return;
    const headers = details.responseHeaders || [];
    const contentType = headers.find((h) => h.name.toLowerCase() === "content-type")?.value || "";
    const media = classify(details.url, contentType);
    if (!media) return;
    const size = sizeFromHeaders(headers);
    handleMedia(details.tabId, details.url, media, size);
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "object", "other"] },
  ["responseHeaders"],
);

async function handleMedia(tabId, url, media, size) {
  const settings = await settingsPromise;
  if (hostMatches(url, settings.ignoredDomains)) return;
  if (media.kind === "file" && size != null && size < settings.minSizeKb * 1024) return;

  await updateTab(tabId, (state) => {
    const existing = state.items.find((i) => i.url === url);
    if (existing) {
      if (size == null || size <= (existing.size || 0)) return false;
      existing.size = size;
      return true;
    }
    state.items.push({ id: crypto.randomUUID(), url, size, time: Date.now(), ...media });
    if (state.items.length > MAX_ITEMS) state.items.splice(0, state.items.length - MAX_ITEMS);
    return true;
  });
}

// New document in the tab: start the list over.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  updateTab(tabId, (state) => {
    if (!state.items.length) return false;
    state.items = [];
    return true;
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(tabKey(tabId));
});

const trackMimes = (message) =>
  (Array.isArray(message.tracks) ? message.tracks : []).map((t) => String(t.mime || "").split(";")[0]).join(" + ");

// Messages from the page script (content/page-hook.js via content/bridge.js).
function handlePageMessage(message, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || tabId < 0) return;
  if (message.type === "page-found" && typeof message.url === "string") {
    let media = classify(message.url, "");
    if (message.kind === "hls") media = { kind: "hls", ext: "m3u8", mime: "" };
    if (message.kind === "dash") media = { kind: "dash", ext: "mpd", mime: "" };
    if (!media && message.kind === "element") {
      media = { kind: "file", ext: message.tag === "audio" ? "mp3" : "mp4", mime: "" };
    }
    if (media) handleMedia(tabId, message.url, media, null);
    return;
  }
  if (message.type === "page-recording" && typeof message.id === "string") {
    updateTab(tabId, (state) => {
      const existing = state.items.find((i) => i.id === message.id);
      if (existing) {
        if (existing.size === message.bytes && existing.full === message.full) return false;
        existing.size = message.bytes;
        existing.mime = trackMimes(message);
        existing.full = Boolean(message.full);
        return true;
      }
      if (!message.bytes) return false;
      state.items.push({
        id: message.id,
        url: message.frameUrl || "",
        kind: "recording",
        ext: "",
        mime: trackMimes(message),
        size: message.bytes,
        full: Boolean(message.full),
        time: Date.now(),
      });
      return true;
    });
  }
}

// One-time tokens that let the capture panel (capture.html) accept data only from
// our own content script, never from the web page itself.
const CAPTURE_TOKENS = "captureTokens";
async function captureToken(message, sender) {
  const { [CAPTURE_TOKENS]: tokens = {} } = await chrome.storage.session.get(CAPTURE_TOKENS);
  const now = Date.now();
  for (const [k, time] of Object.entries(tokens)) if (now - time > 60_000) delete tokens[k];
  if (message.type === "capture-token-new") {
    const token = crypto.randomUUID();
    tokens[token] = now;
    await chrome.storage.session.set({ [CAPTURE_TOKENS]: tokens });
    return token;
  }
  const valid = typeof message.token === "string" && message.token in tokens
    && sender.url?.startsWith(chrome.runtime.getURL("capture.html"));
  if (message.token in tokens) delete tokens[message.token];
  await chrome.storage.session.set({ [CAPTURE_TOKENS]: tokens });
  return valid;
}

// "Clear list" button in the popup.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "capture-token-new" && sender.tab) {
    captureToken(message, sender).then(sendResponse);
    return true;
  }
  if (message?.type === "capture-token-check") {
    captureToken(message, sender).then(sendResponse);
    return true;
  }
  if (sender.tab && typeof message?.type === "string" && message.type.startsWith("page-")) {
    handlePageMessage(message, sender);
    return false;
  }
  if (message?.type === "clear-tab" && Number.isInteger(message.tabId)) {
    updateTab(message.tabId, (state) => {
      state.items = [];
      return true;
    }).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
