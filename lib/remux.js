// Merges video and audio into one file without re-encoding (packet remuxing).
// Also converts MPEG-TS to MP4. Uses the Mediabunny library (MPL-2.0).

import {
  ALL_FORMATS, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink,
  EncodedVideoPacketSource, Input, Mp4OutputFormat, Output, StreamTarget, WebMOutputFormat,
} from "./vendor/mediabunny.min.mjs";

async function openTracks(blob) {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  const [video, audio] = await Promise.all([
    input.getPrimaryVideoTrack().catch(() => null),
    input.getPrimaryAudioTrack().catch(() => null),
  ]);
  return { input, video, audio };
}

// "WebM family" codecs. MP4 can technically hold them, but players (notably the Windows
// default player, error 0xC00D3707) often refuse VP9/Opus in MP4, so use WebM for them.
const WEBM_CODECS = new Set(["vp8", "vp9", "opus", "vorbis"]);

/** H.264/H.265/AAC -> MP4; VP8/VP9/Opus/Vorbis -> WebM; otherwise whichever fits all codecs. */
function pickFormat(codecs) {
  const order = codecs.some((c) => WEBM_CODECS.has(c)) ? [WebMOutputFormat, Mp4OutputFormat] : [Mp4OutputFormat, WebMOutputFormat];
  for (const Format of order) {
    const probe = new Format();
    if (codecs.every((c) => probe.getSupportedCodecs().includes(c))) return Format;
  }
  return null;
}

/**
 * @param {Blob[]} blobs  sources: separate video/audio files or a single .ts file
 * @param {{writable?: FileSystemWritableFileStream, onProgress?: (fraction: number) => void}} options
 * @returns {Promise<{ext: string, mime: string, blob?: Blob}>}
 */
export async function remux(blobs, { writable, onProgress } = {}) {
  const opened = await Promise.all(blobs.map(openTracks));
  try {
    const video = opened.find((o) => o.video)?.video || null;
    const audio = opened.find((o) => o.audio && o.audio !== video)?.audio || null;
    if (!video && !audio) throw new Error("no tracks");
    const tracks = [video, audio].filter(Boolean);
    if (tracks.some((t) => !t.codec)) throw new Error("unknown codec");
    const Format = pickFormat(tracks.map((t) => t.codec));
    if (!Format) throw new Error(`unsupported codecs: ${tracks.map((t) => t.codec).join(", ")}`);

    const format = new Format(Format === Mp4OutputFormat ? { fastStart: writable ? false : "in-memory" } : {});
    const target = writable ? new StreamTarget(writable, { chunked: true }) : new BufferTarget();
    const output = new Output({ format, target });

    const lanes = [];
    if (video) {
      const source = new EncodedVideoPacketSource(video.codec);
      output.addVideoTrack(source, { rotation: video.rotation });
      lanes.push({ track: video, source });
    }
    if (audio) {
      const source = new EncodedAudioPacketSource(audio.codec);
      output.addAudioTrack(source);
      lanes.push({ track: audio, source });
    }

    // Common time origin for both tracks so audio stays in sync with video.
    const starts = await Promise.all(lanes.map((l) => l.track.getFirstTimestamp()));
    const zero = Math.min(...starts);
    const duration = Math.max(...(await Promise.all(lanes.map((l) => l.track.computeDuration()))), 0.001);

    await output.start();
    for (const lane of lanes) {
      lane.config = await lane.track.getDecoderConfig();
      lane.iter = new EncodedPacketSink(lane.track).packets();
      lane.next = (await lane.iter.next()).value;
      lane.first = true;
    }
    // Interleave packets by time so a whole track is never held in memory.
    let reported = 0;
    for (;;) {
      const live = lanes.filter((l) => l.next);
      if (!live.length) break;
      const lane = live.reduce((a, b) => (b.next.timestamp < a.next.timestamp ? b : a));
      const current = lane.next;
      lane.next = (await lane.iter.next()).value;
      // After seeking back the player receives the same data again: skip duplicates.
      // For video, decide on keyframes so decoding order is not broken.
      if (lane.last != null && current.timestamp <= lane.last && (lane.skipping || current.type === "key" || lane.track.type === "audio")) {
        lane.skipping = lane.track.type !== "audio";
        continue;
      }
      lane.skipping = false;
      lane.last = Math.max(lane.last ?? -Infinity, current.timestamp);
      const packet = current.clone({ timestamp: Math.max(0, current.timestamp - zero) });
      await lane.source.add(packet, lane.first ? { decoderConfig: lane.config } : undefined);
      lane.first = false;
      const fraction = Math.min(1, packet.timestamp / duration);
      if (onProgress && fraction - reported > 0.01) onProgress((reported = fraction));
    }
    for (const lane of lanes) lane.source.close();
    await output.finalize();

    const ext = format.fileExtension.replace(/^\./, "");
    const mime = format.mimeType;
    return writable ? { ext, mime } : { ext, mime, blob: new Blob([target.buffer], { type: mime }) };
  } finally {
    for (const o of opened) o.input.dispose?.();
  }
}
