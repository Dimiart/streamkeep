// MPEG-DASH manifest (.mpd) parsing.
// Turns each Representation into a segment list in the same shape as an HLS media
// playlist, so the existing downloader and remuxer can handle both formats.

/** Minimal XML parser: enough for MPD manifests (elements, attributes, text). */
export function parseXml(text) {
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) {
      const name = localName(m[2]);
      while (stack.length > 1 && stack.pop().name !== name);
    } else if (m[3]) {
      const node = { name: localName(m[3]), attrs: parseAttrs(m[4] || ""), children: [], text: "" };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += decodeEntities(m[6]);
  }
  return root;
}

const localName = (name) => name.slice(name.indexOf(":") + 1);

function parseAttrs(text) {
  const attrs = {};
  const re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) attrs[localName(m[1])] = decodeEntities(m[2] ?? m[3]);
  return attrs;
}

function decodeEntities(s) {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, e) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    return String.fromCodePoint(k[1] === "x" ? parseInt(k.slice(2), 16) : Number(k.slice(1)));
  });
}

const child = (node, name) => node?.children.find((c) => c.name === name) || null;
const childrenOf = (node, name) => node?.children.filter((c) => c.name === name) || [];

export function isMpd(text) {
  return /<(\w+:)?MPD[\s>]/.test(text.slice(0, 4096));
}

/** ISO 8601 duration (PT1H2M3.5S) → seconds. */
export function parseDuration(value) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value || "").trim());
  if (!m) return 0;
  const [, d = 0, h = 0, min = 0, s = 0] = m;
  return Number(d) * 86400 + Number(h) * 3600 + Number(min) * 60 + Number(s);
}

/** Expands $RepresentationID$, $Number%05d$, $Bandwidth$, $Time$ and $$ in a template. */
export function fillTemplate(template, values) {
  return template.replace(/\$(RepresentationID|Number|Bandwidth|Time|)(?:%0(\d+)d)?\$/g, (_, name, width) => {
    if (name === "") return "$";
    const value = String(values[name] ?? "");
    return width ? value.padStart(Number(width), "0") : value;
  });
}

function parseRange(value) {
  const m = /^(\d+)-(\d+)$/.exec(String(value || "").trim());
  return m ? { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 } : undefined;
}

const resolve = (uri, base) => new URL(uri, base).href;

function baseUrlOf(node, parentBase) {
  const b = child(node, "BaseURL");
  return b && b.text.trim() ? resolve(b.text.trim(), parentBase) : parentBase;
}

/** Merges SegmentTemplate/SegmentList/SegmentBase attributes inherited from parent levels. */
function inherited(nodes, name) {
  const found = nodes.map((n) => child(n, name)).filter(Boolean);
  if (!found.length) return null;
  const attrs = Object.assign({}, ...found.map((f) => f.attrs));
  const last = found[found.length - 1];
  const timeline = [...found].reverse().map((f) => child(f, "SegmentTimeline")).find(Boolean) || null;
  const init = [...found].reverse().map((f) => child(f, "Initialization")).find(Boolean) || null;
  return { attrs, node: last, timeline, init };
}

function segmentsFor(rep, levels, base, periodDuration) {
  const values = { RepresentationID: rep.attrs.id, Bandwidth: rep.attrs.bandwidth };

  const template = inherited(levels, "SegmentTemplate");
  if (template) {
    const a = template.attrs;
    const timescale = Number(a.timescale) || 1;
    const startNumber = a.startNumber !== undefined ? Number(a.startNumber) : 1;
    const map = a.initialization ? { url: resolve(fillTemplate(a.initialization, values), base) } : null;
    const segments = [];
    if (template.timeline) {
      let number = startNumber;
      let time = 0;
      const items = childrenOf(template.timeline, "S");
      items.forEach((s, i) => {
        if (s.attrs.t !== undefined) time = Number(s.attrs.t);
        const d = Number(s.attrs.d);
        let repeat = Number(s.attrs.r || 0);
        if (repeat < 0) {
          // r=-1: repeat until the next S element or the end of the period.
          const nextT = items[i + 1]?.attrs.t;
          const end = nextT !== undefined ? Number(nextT) : periodDuration * timescale;
          repeat = Math.max(0, Math.ceil((end - time) / d) - 1);
        }
        for (let k = 0; k <= repeat; k++) {
          const url = resolve(fillTemplate(a.media, { ...values, Number: number, Time: time }), base);
          segments.push({ url, duration: d / timescale, key: null });
          number += 1;
          time += d;
        }
      });
    } else if (a.duration) {
      const d = Number(a.duration) / timescale;
      const count = Math.max(1, Math.ceil(periodDuration / d - 1e-6));
      for (let k = 0; k < count; k++) {
        const number = startNumber + k;
        const url = resolve(fillTemplate(a.media, { ...values, Number: number, Time: Math.round(k * Number(a.duration)) }), base);
        segments.push({ url, duration: Math.min(d, periodDuration - k * d) || d, key: null });
      }
    }
    return { segments, map };
  }

  const list = inherited(levels, "SegmentList");
  if (list) {
    const timescale = Number(list.attrs.timescale) || 1;
    const d = Number(list.attrs.duration || 0) / timescale;
    let map = null;
    if (list.init) {
      map = { url: resolve(list.init.attrs.sourceURL || "", base) };
      const range = parseRange(list.init.attrs.range);
      if (range) map.range = range;
    }
    const segments = childrenOf(list.node, "SegmentURL").map((s) => {
      const seg = { url: resolve(s.attrs.media || "", base), duration: d, key: null };
      const range = parseRange(s.attrs.mediaRange);
      if (range) seg.range = range;
      return seg;
    });
    return { segments, map };
  }

  // SegmentBase or a bare BaseURL: the whole representation is one file.
  return { segments: [{ url: base, duration: periodDuration, key: null }], map: null };
}

function kindOf(set, rep) {
  const mime = rep.attrs.mimeType || set.attrs.mimeType || "";
  const type = set.attrs.contentType || mime.split("/")[0];
  if (type === "video" || type === "audio" || type === "text") return type;
  const codecs = rep.attrs.codecs || set.attrs.codecs || "";
  if (/^(avc|hvc|hev|vp0?[89]|av01)/i.test(codecs)) return "video";
  if (/^(mp4a|opus|vorbis|ac-3|ec-3|flac)/i.test(codecs)) return "audio";
  return "other";
}

/**
 * @returns {{live: boolean, drm: boolean, duration: number,
 *   video: Array<Rep>, audio: Array<Rep>}} where Rep = {id, bandwidth, width, height, codecs,
 *   mimeType, language, label, playlist: {segments, map, endList, duration}}
 */
export function parseMpd(text, manifestUrl) {
  const mpd = child(parseXml(text), "MPD");
  if (!mpd) throw new Error("not an MPD manifest");
  const live = mpd.attrs.type === "dynamic";
  const total = parseDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = baseUrlOf(mpd, manifestUrl);

  // Multi-period manifests (ad breaks, chapters) are reduced to the longest period.
  const periods = childrenOf(mpd, "Period");
  const durations = periods.map((p, i) => {
    const own = parseDuration(p.attrs.duration);
    if (own) return own;
    const start = parseDuration(p.attrs.start);
    const nextStart = periods[i + 1] ? parseDuration(periods[i + 1].attrs.start) : total;
    return Math.max(0, (nextStart || total) - start) || total;
  });
  const index = durations.indexOf(Math.max(...durations, 0));
  const period = periods[Math.max(0, index)];
  const periodDuration = durations[Math.max(0, index)] || total;
  if (!period) throw new Error("MPD has no periods");
  const periodBase = baseUrlOf(period, mpdBase);

  const video = [];
  const audio = [];
  let drm = false;
  for (const set of childrenOf(period, "AdaptationSet")) {
    const setBase = baseUrlOf(set, periodBase);
    const setProtected = childrenOf(set, "ContentProtection").length > 0;
    for (const rep of childrenOf(set, "Representation")) {
      const kind = kindOf(set, rep);
      if (kind !== "video" && kind !== "audio") continue;
      if (setProtected || childrenOf(rep, "ContentProtection").length > 0) {
        drm = true;
        continue;
      }
      const base = baseUrlOf(rep, setBase);
      const { segments, map } = segmentsFor(rep, [period, set, rep], base, periodDuration);
      const item = {
        id: rep.attrs.id || "",
        bandwidth: Number(rep.attrs.bandwidth) || 0,
        width: Number(rep.attrs.width || set.attrs.width) || 0,
        height: Number(rep.attrs.height || set.attrs.height) || 0,
        codecs: rep.attrs.codecs || set.attrs.codecs || "",
        mimeType: rep.attrs.mimeType || set.attrs.mimeType || "",
        language: set.attrs.lang || "",
        label: child(set, "Label")?.text.trim() || "",
        playlist: {
          segments,
          map,
          endList: !live,
          unsupported: null,
          duration: segments.reduce((s, x) => s + x.duration, 0),
        },
      };
      (kind === "video" ? video : audio).push(item);
    }
  }
  video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  audio.sort((a, b) => b.bandwidth - a.bandwidth);
  return { live, drm, duration: periodDuration, video, audio };
}

/** File extension for a downloaded representation. */
export function dashExtension(rep, isAudio) {
  if (/webm/i.test(rep.mimeType)) return isAudio ? "weba" : "webm";
  return isAudio ? "m4a" : "mp4";
}
