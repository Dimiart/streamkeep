// Runs in the page world (world: MAIN) at document_start.
// 1. Captures the bytes the site feeds to the player via MediaSource (SourceBuffer.appendBuffer),
//    so exactly what is playing gets saved, even when segment URLs are obfuscated.
// 2. Finds HLS playlists by content (#EXTM3U), not just by URL.
// 3. Reports URLs set on <video>/<audio> elements (including ones served from cache).
(() => {
  if (window.__mediaSaverHooked) return;
  window.__mediaSaverHooked = true;

  const TAG = "media-saver";
  const MAX_TOTAL = 2 * 1024 ** 3; // keep at most ~2 GB in the tab's memory
  const post = (data) => window.postMessage({ [TAG]: true, ...data }, "*");

  // ---------- MediaSource capture ----------
  // One MediaSource = one player: its tracks (video, audio) are captured together.
  const groups = new Map(); // id → {tracks: [{mime, chunks, bytes}], full}
  let total = 0;
  let seq = 0;
  const pending = new Set();
  let timer = 0;
  const summary = (g) => g.tracks.filter((t) => t.bytes > 0);

  // Players switch quality by appending a new init segment (a WebM header or ftyp/moov
  // in MP4); data after it is incompatible with what came before. So each track's data
  // is split into "runs" keyed by init segment.
  function isInit(b) {
    if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true;
    if (b.length >= 8) {
      const type = String.fromCharCode(b[4], b[5], b[6], b[7]);
      return type === "ftyp" || type === "moov";
    }
    return false;
  }
  const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  function pushChunk(track, bytes) {
    if (isInit(bytes)) {
      let run = track.runs.find((r) => sameBytes(r.init, bytes));
      if (!run) {
        run = { init: bytes, chunks: [bytes], bytes: bytes.byteLength };
        track.runs.push(run);
      }
      track.current = run;
      return bytes.byteLength;
    }
    if (!track.current) {
      track.current = { init: new Uint8Array(0), chunks: [], bytes: 0 };
      track.runs.push(track.current);
    }
    track.current.chunks.push(bytes);
    track.current.bytes += bytes.byteLength;
    return bytes.byteLength;
  }
  // Save the run that covers the most playback: count chunks (~ time), not bytes,
  // since a higher quality weighs more even for a shorter stretch.
  const score = (r) => r.chunks.length * 1e12 + r.bytes;
  const bestRun = (track) => track.runs.reduce((a, b) => (score(b) > score(a) ? b : a), track.runs[0]);
  const flush = () => {
    timer = 0;
    for (const id of pending) {
      const g = groups.get(id);
      if (!g) continue;
      const tracks = summary(g).map((t) => ({ mime: t.mime, bytes: t.bytes }));
      post({ type: "recording", id, tracks, bytes: tracks.reduce((s, t) => s + t.bytes, 0), full: g.full });
    }
    pending.clear();
  };
  const schedule = (id) => {
    pending.add(id);
    if (!timer) timer = setTimeout(flush, 700);
  };

  function hookMse(MS) {
    if (!MS?.prototype?.addSourceBuffer) return;
    const add = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = add.apply(this, arguments);
      try {
        if (!this.__mediaSaverId) {
          this.__mediaSaverId = `rec-${Date.now().toString(36)}-${++seq}`;
          groups.set(this.__mediaSaverId, { tracks: [], full: false });
        }
        const track = { mime: String(mime), runs: [], current: null, bytes: 0 };
        groups.get(this.__mediaSaverId).tracks.push(track);
        sb.__mediaSaver = { id: this.__mediaSaverId, track };
      } catch {}
      return sb;
    };
  }
  hookMse(window.MediaSource);
  hookMse(window.ManagedMediaSource);
  hookMse(window.WebKitMediaSource);

  const SB = window.SourceBuffer;
  if (SB?.prototype?.appendBuffer) {
    const append = SB.prototype.appendBuffer;
    SB.prototype.appendBuffer = function (data) {
      try {
        const ref = this.__mediaSaver;
        const g = ref && groups.get(ref.id);
        if (g && !g.full) {
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
          if (total + bytes.byteLength > MAX_TOTAL) g.full = true;
          else {
            pushChunk(ref.track, bytes);
            ref.track.bytes += bytes.byteLength;
            total += bytes.byteLength;
          }
          schedule(ref.id);
        }
      } catch {}
      return append.apply(this, arguments);
    };
  }

  // Hands the captured tracks to the extension script (content/bridge.js), which merges and saves them.
  function save(id, name) {
    const g = groups.get(id);
    const tracks = g ? summary(g) : [];
    if (!tracks.length) return;
    const parts = tracks.map((t) => ({
      mime: t.mime,
      qualities: t.runs.filter((r) => r.bytes > r.init.byteLength).length,
      blob: new Blob(bestRun(t).chunks, { type: t.mime.split(";")[0] }),
    }));
    post({ type: "blobs", id, name, parts });
  }

  function reset(id) {
    const g = groups.get(id);
    if (!g) return;
    for (const t of g.tracks) {
      total -= t.bytes;
      t.runs = [];
      t.current = null;
      t.bytes = 0;
    }
    g.full = false;
    schedule(id);
  }

  // Fast-forward: replay from the start at high speed so the player loads everything.
  function fastForward() {
    for (const v of document.querySelectorAll("video, audio")) {
      if (!v.duration) continue;
      v.muted = true;
      try { v.currentTime = 0; } catch {}
      v.playbackRate = 16;
      v.play?.().catch(() => {});
    }
  }

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window || !d?.[TAG] || !d.command) return;
    if (d.command === "save") save(d.id, d.name);
    if (d.command === "reset") reset(d.id);
    if (d.command === "fast") fastForward();
  });

  // ---------- Playlists detected by content ----------
  const absolute = (u) => { try { return new URL(u, location.href).href; } catch { return ""; } };
  const reportText = (url, text) => {
    if (typeof text !== "string" || !/^https?:/.test(url)) return;
    const head = text.trimStart().slice(0, 7);
    if (head === "#EXTM3U") post({ type: "found", url, kind: "hls" });
    else if (/<(\w+:)?MPD[\s>]/.test(text.slice(0, 2048))) post({ type: "found", url, kind: "dash" });
  };
  const reportBytes = (url, buf) => {
    try {
      const b = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
      reportText(url, new TextDecoder().decode(b));
    } catch {}
  };
  const looksMedia = (type) => /^(video|audio|image)\//i.test(type) || /mp2t|octet-stream.*segment/i.test(type);

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      p.then((res) => {
        try {
          const type = res.headers.get("content-type") || "";
          const len = Number(res.headers.get("content-length") || 0);
          if (looksMedia(type) || len > 5_000_000) return;
          res.clone().text().then((txt) => reportText(absolute(res.url || input?.url || input), txt)).catch(() => {});
        } catch {}
      }, () => {});
      return p;
    };
  }

  const XHR = window.XMLHttpRequest?.prototype;
  if (XHR) {
    const open = XHR.open;
    XHR.open = function (_m, url) {
      this.__mediaSaverUrl = absolute(url);
      return open.apply(this, arguments);
    };
    const send = XHR.send;
    XHR.send = function () {
      this.addEventListener("load", () => {
        try {
          const url = absolute(this.responseURL || this.__mediaSaverUrl);
          if (this.responseType === "" || this.responseType === "text") reportText(url, this.responseText);
          else if (this.responseType === "arraybuffer" && this.response) reportBytes(url, this.response);
        } catch {}
      });
      return send.apply(this, arguments);
    };
  }

  // ---------- URLs on <video>/<audio> elements ----------
  const seen = new Set();
  const scanElement = (el) => {
    const src = el?.currentSrc || el?.src;
    if (!src || !/^https?:/.test(src) || seen.has(src)) return;
    seen.add(src);
    post({ type: "found", url: src, kind: "element", tag: el.tagName.toLowerCase() });
  };
  for (const ev of ["loadstart", "loadedmetadata", "play"]) {
    document.addEventListener(ev, (e) => scanElement(e.target), true);
  }
  const scanAll = () => document.querySelectorAll("video, audio").forEach(scanElement);
  document.addEventListener("DOMContentLoaded", scanAll);
  setTimeout(scanAll, 3000);
})();
