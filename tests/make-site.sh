#!/usr/bin/env bash
# Generates the test site for tests/e2e.mjs (requires ffmpeg). Usage: make-site.sh <new_dir>
set -euo pipefail
out="$1"
mkdir -p "$out/plain" "$out/enc" "$out/fmp4"
cd "$out"

ffmpeg -loglevel error -f lavfi -i testsrc=size=320x240:rate=25 -f lavfi -i sine=frequency=440 -t 12 \
  -c:v libx264 -preset ultrafast -g 50 -keyint_min 50 -c:a aac -shortest -y film.mp4
hls() { ffmpeg -loglevel error -i film.mp4 -c copy -hls_time 2 -hls_list_size 0 "$@"; }

hls -hls_segment_filename 'plain/seg%03d.ts' -y plain/index.m3u8
head -c 16 /dev/urandom > enc/key.bin
printf 'key.bin\nenc/key.bin\n' > keyinfo
hls -hls_key_info_file keyinfo -hls_segment_filename 'enc/seg%03d.ts' -y enc/index.m3u8
hls -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 -hls_segment_filename 'fmp4/seg%03d.m4s' -y fmp4/index.m3u8

cat plain/seg*.ts > expected-plain.ts
cat fmp4/init.mp4 fmp4/seg*.m4s > expected-fmp4.mp4

printf '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x240\nplain/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x480\nenc/index.m3u8\n' > master.m3u8

# Playlist with a disguised name: it can only be found by content.
cp fmp4/index.m3u8 fmp4/list.txt

# Video for a MediaSource player: URL without a media extension, served as application/octet-stream.
ffmpeg -loglevel error -f lavfi -i testsrc=size=320x240:rate=25 -t 6 -c:v libvpx-vp9 -deadline realtime -g 25 -an -dash 1 -f webm -y mse.bin
ffmpeg -loglevel error -f lavfi -i sine=frequency=440 -t 6 -c:a libopus -vn -dash 1 -f webm -y mse-audio.bin

# HLS with a separate audio track (EXT-X-MEDIA): the extension should merge them into one .mp4.
mkdir -p av
ffmpeg -loglevel error -i film.mp4 -map 0:v -c copy -hls_time 2 -hls_list_size 0 -hls_segment_filename 'av/v%03d.ts' -y av/video.m3u8
ffmpeg -loglevel error -i film.mp4 -map 0:a -c copy -hls_time 2 -hls_list_size 0 -hls_segment_filename 'av/a%03d.ts' -y av/audio.m3u8
printf '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="av/audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=320x240,AUDIO="aud"\nav/video.m3u8\n' > master-av.m3u8
# DASH: separate video and audio adaptation sets, SegmentTemplate + SegmentTimeline.
mkdir -p dash
ffmpeg -loglevel error -i film.mp4 -map 0:v -map 0:a -c copy -f dash -seg_duration 2 -use_template 1 -use_timeline 1 \
  -adaptation_sets "id=0,streams=v id=1,streams=a" -y dash/manifest.mpd

# Live HLS: the playlist has no ENDLIST; the e2e test appends segments while recording.
mkdir -p live
cp plain/seg*.ts live/
head -n 10 plain/index.m3u8 | grep -v ENDLIST > live/index.m3u8

# A second quality to test switching quality mid-playback.
ffmpeg -loglevel error -f lavfi -i testsrc2=size=640x480:rate=25 -t 2 -c:v libvpx-vp9 -deadline realtime -g 25 -an -dash 1 -f webm -y mse-hi.bin
cat > mse-switch.html <<'HTML'
<!doctype html><meta charset="utf-8"><title>Test quality switch</title>
<video muted></video>
<script>
  // Simulate a player: full 320p, then a switch to 640p, then back to 320p
  // re-appending the beginning (as after seeking back).
  const ms = new MediaSource();
  document.querySelector("video").src = URL.createObjectURL(ms);
  const load = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
  ms.addEventListener("sourceopen", async () => {
    const sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
    const push = (b) => new Promise((r) => { sb.addEventListener("updateend", r, { once: true }); sb.appendBuffer(b); });
    const low = await load("mse.bin");
    const hi = await load("mse-hi.bin");
    const half = Math.floor(low.length / 2);
    await push(low.subarray(0, half));
    await push(low.subarray(half));
    await push(hi);
    await push(low.subarray(0, half));
    document.title += " ready";
  });
</script>
HTML

cat > mse.html <<'HTML'
<!doctype html><meta charset="utf-8"><title>Test MSE player</title>
<video muted autoplay></video>
<script>
  fetch("fmp4/list.txt");
  const ms = new MediaSource();
  document.querySelector("video").src = URL.createObjectURL(ms);
  ms.addEventListener("sourceopen", async () => {
    const feed = async (mime, url) => {
      const sb = ms.addSourceBuffer(mime);
      const data = new Uint8Array(await (await fetch(url)).arrayBuffer());
      const step = Math.ceil(data.length / 3);
      for (let i = 0; i < data.length; i += step) {
        sb.appendBuffer(data.subarray(i, i + step));
        await new Promise((r) => sb.addEventListener("updateend", r, { once: true }));
      }
    };
    await Promise.all([feed('video/webm; codecs="vp9"', "mse.bin"), feed('audio/webm; codecs="opus"', "mse-audio.bin")]);
    ms.endOfStream();
  });
</script>
HTML

cat > index.html <<'HTML'
<!doctype html><meta charset="utf-8"><title>Test video page</title>
<script>
  fetch("master.m3u8"); fetch("master-av.m3u8"); fetch("dash/manifest.mpd"); fetch("live/index.m3u8"); fetch("enc/index.m3u8"); fetch("fmp4/index.m3u8"); fetch("plain/seg000.ts");
</script>
<video src="film.mp4" muted autoplay></video>
HTML
