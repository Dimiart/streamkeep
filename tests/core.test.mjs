import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { test } from "node:test";

import { downloadPlaylist } from "../lib/downloader.js";
import { isMaster, outputExtension, parseMaster, parseMedia } from "../lib/hls-playlist.js";
import { classify, hostMatches, safeFileName, sizeFromHeaders } from "../lib/media.js";

test("classify: HLS, files and segments", () => {
  assert.equal(classify("https://a.test/v/index.m3u8?t=1")?.kind, "hls");
  assert.equal(classify("https://a.test/x", "application/vnd.apple.mpegurl")?.kind, "hls");
  assert.deepEqual(classify("https://a.test/film.MP4"), { kind: "file", ext: "mp4", mime: "" });
  assert.equal(classify("https://a.test/stream", "audio/mpeg; charset=x")?.ext, "mp3");
  assert.equal(classify("https://a.test/seg1.ts", "video/mp2t"), null);
  assert.equal(classify("https://a.test/chunk.m4s"), null);
  assert.equal(classify("https://a.test/page.html", "text/html"), null);
  assert.equal(classify("blob:https://a.test/123", "video/mp4"), null);
});

test("sizeFromHeaders: full size from Content-Range", () => {
  assert.equal(sizeFromHeaders([{ name: "Content-Range", value: "bytes 0-1/52428800" }]), 52428800);
  assert.equal(sizeFromHeaders([{ name: "content-length", value: "1024" }]), 1024);
  assert.equal(sizeFromHeaders([]), null);
});

test("hostMatches and safeFileName", () => {
  assert.ok(hostMatches("https://cdn.ads.test/a.mp4", ["ads.test"]));
  assert.ok(!hostMatches("https://badads.test/a.mp4", ["ads.test"]));
  assert.equal(safeFileName('Відео: "Село" / 1950?'), "Відео Село 1950");
  assert.equal(safeFileName("..."), "video");
});

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Ukrainian",LANGUAGE="uk",DEFAULT=YES,URI="audio/uk.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
hd/index.m3u8
`;

test("parseMaster: variants best-first, audio tracks", () => {
  assert.ok(isMaster(MASTER));
  const { variants, audio } = parseMaster(MASTER, "https://a.test/v/master.m3u8");
  assert.equal(variants[0].url, "https://a.test/v/hd/index.m3u8");
  assert.equal(variants[0].height, 720);
  assert.equal(variants[1].audioGroup, "aud");
  assert.equal(audio[0].url, "https://a.test/v/audio/uk.m3u8");
  assert.ok(audio[0].isDefault);
});

test("parseMedia: keys, IV from sequence number, byte ranges, DRM", () => {
  const text = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:7
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:4.0,
s7.ts
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x000102030405060708090a0b0c0d0e0f
#EXTINF:4.5,
s8.ts
#EXT-X-KEY:METHOD=NONE
#EXT-X-BYTERANGE:100@0
#EXTINF:2,
all.ts
#EXT-X-BYTERANGE:50
#EXTINF:2,
all.ts
#EXT-X-ENDLIST`;
  const p = parseMedia(text, "https://a.test/v/index.m3u8");
  assert.equal(p.segments.length, 4);
  assert.equal(p.duration, 12.5);
  assert.ok(p.endList);
  assert.equal(p.unsupported, null);
  assert.equal(p.segments[0].key.uri, "https://a.test/v/key.bin");
  assert.equal(p.segments[0].key.iv[15], 7);
  assert.equal(p.segments[1].key.iv[1], 1);
  assert.equal(p.segments[2].key, null);
  assert.deepEqual(p.segments[3].range, { offset: 100, length: 50 });
  assert.equal(outputExtension(p), "ts");

  const drm = parseMedia(`#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts`, "https://a.test/");
  assert.equal(drm.unsupported, "SAMPLE-AES");

  const fmp4 = parseMedia(`#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\na.m4s`, "https://a.test/");
  assert.equal(fmp4.map.url, "https://a.test/init.mp4");
  assert.equal(outputExtension(fmp4), "mp4");
});

test("downloadPlaylist: decrypts, keeps order, retries failed requests", async () => {
  const key = randomBytes(16);
  const plain = Array.from({ length: 9 }, (_, i) => Buffer.alloc(1000 + i * 37, i + 1));
  const files = new Map([["https://a.test/key", key]]);
  const lines = ["#EXTM3U", "#EXT-X-MEDIA-SEQUENCE:3", '#EXT-X-KEY:METHOD=AES-128,URI="key"'];
  plain.forEach((buf, i) => {
    const iv = Buffer.alloc(16);
    iv.writeUInt32BE(3 + i, 12);
    const c = createCipheriv("aes-128-cbc", key, iv);
    files.set(`https://a.test/s${i}.ts`, Buffer.concat([c.update(buf), c.final()]));
    lines.push("#EXTINF:1,", `s${i}.ts`);
  });
  const playlist = parseMedia(lines.join("\n"), "https://a.test/index.m3u8");

  const failedOnce = new Set();
  const fetchImpl = async (url) => {
    await new Promise((r) => setTimeout(r, Math.random() * 15));
    if (url.endsWith("s4.ts") && !failedOnce.has(url)) {
      failedOnce.add(url);
      return new Response("busy", { status: 503 });
    }
    const body = files.get(url);
    return body ? new Response(body) : new Response("no", { status: 404 });
  };

  const chunks = [];
  const progress = [];
  const result = await downloadPlaylist({
    playlist,
    fetchImpl,
    concurrency: 4,
    write: async (c) => chunks.push(Buffer.from(c)),
    onProgress: (p) => progress.push(p.done),
  });
  assert.equal(result.segments, 9);
  assert.ok(Buffer.concat(chunks).equals(Buffer.concat(plain)));
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("downloadPlaylist: 404 stops the download without endless retries", async () => {
  const playlist = parseMedia("#EXTM3U\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts", "https://a.test/");
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    return url.endsWith("b.ts") ? new Response("no", { status: 404 }) : new Response(new Uint8Array(4));
  };
  await assert.rejects(downloadPlaylist({ playlist, fetchImpl, write: async () => {} }), (e) => e.code === "http");
  assert.equal(calls, 2);
});

test("downloadPlaylist: user abort", async () => {
  const playlist = parseMedia("#EXTM3U\n#EXTINF:1,\na.ts", "https://a.test/");
  const controller = new AbortController();
  const fetchImpl = (url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const run = downloadPlaylist({ playlist, fetchImpl, signal: controller.signal, write: async () => {} });
  controller.abort(new Error("stopped"));
  await assert.rejects(run, /stopped/);
});

test("asciiFileName: ASCII fallback for non-Latin names", async () => {
  const { asciiFileName } = await import("../lib/media.js");
  assert.equal(asciiFileName("ТЕСТ Щука Їжак.ts"), "TEST Shchuka Izhak.ts");
  assert.equal(asciiFileName("Відео/сюжет 1950.mp4"), "Video/siuzhet 1950.mp4");
});

test("labelOf: generic names get the parent folder", async () => {
  const { labelOf } = await import("../lib/media.js");
  assert.equal(labelOf("https://a.test/v/720p/index.m3u8?x=1"), "720p/index");
  assert.equal(labelOf("https://a.test/films/Kozak.mp4"), "Kozak");
});

import { fillTemplate, isMpd, parseDuration, parseMpd } from "../lib/dash.js";

const MPD = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S">
  <BaseURL>media/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4"
        media="$RepresentationID$/seg-$Number%03d$.m4s" startNumber="1" duration="4000"/>
      <Representation id="v1" bandwidth="500000" width="640" height="360" codecs="avc1.4d401e"/>
      <Representation id="v2" bandwidth="1500000" width="1280" height="720"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Representation id="a" bandwidth="128000">
        <SegmentTemplate timescale="48000" initialization="a/init.mp4" media="a/$Time$.m4s">
          <SegmentTimeline><S t="0" d="192000" r="1"/><S d="96000"/></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="drm" bandwidth="9000000" height="2160"/>
    </AdaptationSet>
  </Period>
</MPD>`;

test("dash: helpers", () => {
  assert.ok(isMpd(MPD));
  assert.ok(!isMpd("#EXTM3U"));
  assert.equal(parseDuration("PT1H2M3.5S"), 3723.5);
  assert.equal(parseDuration("P1DT1S"), 86401);
  assert.equal(fillTemplate("$RepresentationID$/$Number%05d$-$Time$$$.m4s", { RepresentationID: "v", Number: 7, Time: 90 }), "v/00007-90$.m4s");
});

test("dash: SegmentTemplate with $Number$ and SegmentTimeline, DRM sets skipped", () => {
  const mpd = parseMpd(MPD, "https://a.test/v/manifest.mpd");
  assert.equal(mpd.live, false);
  assert.equal(mpd.drm, true);
  assert.equal(mpd.duration, 12);
  assert.deepEqual(mpd.video.map((v) => v.height), [720, 360]);
  const hd = mpd.video[0].playlist;
  assert.equal(hd.map.url, "https://a.test/v/media/v2/init.mp4");
  assert.deepEqual(hd.segments.map((s) => s.url), [1, 2, 3].map((n) => `https://a.test/v/media/v2/seg-00${n}.m4s`));
  const audio = mpd.audio[0].playlist.segments;
  assert.deepEqual(audio.map((s) => s.url.split("/").pop()), ["0.m4s", "192000.m4s", "384000.m4s"]);
  assert.deepEqual(audio.map((s) => s.duration), [4, 4, 2]);
  assert.equal(mpd.audio[0].language, "en");
});

test("dash: SegmentList with byte ranges and a single-file representation", () => {
  const mpd = parseMpd(`<MPD type="static" mediaPresentationDuration="PT10S"><Period>
    <AdaptationSet mimeType="video/webm">
      <Representation id="1" bandwidth="1" height="480"><BaseURL>https://cdn.test/v.webm</BaseURL>
        <SegmentList duration="5"><Initialization sourceURL="v.webm" range="0-99"/>
          <SegmentURL media="v.webm" mediaRange="100-199"/><SegmentURL media="v.webm" mediaRange="200-299"/>
        </SegmentList></Representation>
      <Representation id="2" bandwidth="2" height="240"><BaseURL>low.webm</BaseURL></Representation>
    </AdaptationSet></Period></MPD>`, "https://a.test/m.mpd");
  const list = mpd.video[0].playlist;
  assert.deepEqual(list.map, { url: "https://cdn.test/v.webm", range: { offset: 0, length: 100 } });
  assert.deepEqual(list.segments.map((s) => s.range), [{ offset: 100, length: 100 }, { offset: 200, length: 100 }]);
  assert.deepEqual(mpd.video[1].playlist.segments.map((s) => s.url), ["https://a.test/low.webm"]);
});

test("parseMedia: sequence numbers and target duration for live streams", () => {
  const live = parseMedia("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:40\n#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts\n", "https://a.test/live.m3u8");
  assert.equal(live.endList, false);
  assert.equal(live.targetDuration, 6);
  assert.deepEqual(live.segments.map((s) => s.sequence), [40, 41]);
});
