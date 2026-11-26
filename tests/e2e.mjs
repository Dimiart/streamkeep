// End-to-end test in Chromium: the extension is loaded and a local site serves
// test streams (see README, "Testing").
// Usage: node tests/e2e.mjs <site_dir> [screenshots_dir]

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const extensionDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const siteDir = path.resolve(process.argv[2]);
const shotsDir = process.argv[3] && path.resolve(process.argv[3]);
const PORT = 8765;
const origin = `http://127.0.0.1:${PORT}`;

const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], { cwd: siteDir, stdio: "ignore" });
const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.info(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
};

const context = await chromium.launchPersistentContext(await mkdtemp(path.join(tmpdir(), "ms-profile-")), {
  channel: "chromium",
  acceptDownloads: true,
  args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
});

try {
  await new Promise((r) => setTimeout(r, 800));
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker"));
  const extId = new URL(worker.url()).host;

  // The first checks compare raw bytes, so merging is disabled for now.
  const setMerge = (merge) => worker.evaluate(async (m) => {
    const { settings = {} } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, merge: m } });
  }, merge);
  await setMerge(false);
  // File streams: [{codec_type, codec_name}] and duration in seconds.
  const probe = (file) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name:format=duration", "-of", "json", file]).toString());

  const site = await context.newPage();
  // Playwright renames downloads; restore normal Chrome behavior.
  const downloadsDir = await mkdtemp(path.join(tmpdir(), "ms-downloads-"));
  const cdp = await context.newCDPSession(site);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsDir });
  await site.goto(`${origin}/index.html`);
  await site.waitForTimeout(2500);
  const tabId = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0].id, `${origin}/*`);

  const popup = await context.newPage();
  await popup.setViewportSize({ width: 440, height: 420 });
  await popup.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`);
  await popup.waitForSelector(".item");
  const names = await popup.$$eval(".item .name", (els) => els.map((e) => e.textContent));
  check("finds master, playlists, mp4 and no .ts segments", names.length === 7 && names.includes("enc/index") && names.includes("dash/manifest") && names.includes("live/index") && !names.some((n) => n.includes("seg")), names.join(", "));
  const badge = await worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
  check("badge counter", badge === "7", badge);
  if (shotsDir) await popup.screenshot({ path: path.join(shotsDir, "popup.png") });

  // CDP download mode ignores the file name set by the extension, so we look for
  // the next completed download and compare its contents.
  let lastId = 0;
  const waitDownload = async () => {
    for (let i = 0; i < 100; i++) {
      const done = await worker.evaluate(() => chrome.downloads.search({ state: "complete" }));
      const item = done.filter((d) => d.id > lastId).sort((a, b) => a.id - b.id)[0];
      if (item) {
        lastId = item.id;
        return item;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  };
  const sameBytes = (file, expected) => readFileSync(file).equals(readFileSync(path.join(siteDir, expected)));

  // 1. Plain file.
  const row = (name) => popup.locator(".item", { has: popup.locator(".name").getByText(name, { exact: true }) });
  await row("film").locator(".download").click();
  const film = await waitDownload();
  check("mp4 saved unchanged", Boolean(film) && sameBytes(film.filename, "film.mp4"), film?.filename);

  // 2. Master playlist -> encrypted 640x480 variant.
  const hlsPage = async (name) => {
    const [page] = await Promise.all([context.waitForEvent("page"), row(name).locator(".download").click()]);
    await page.waitForSelector("#choose:not([hidden])");
    return page;
  };
  let page = await hlsPage("master");
  const options = await page.$$eval("#variant option", (els) => els.map((e) => e.textContent));
  check("quality variants best-first", options[0].startsWith("480p") && options.length === 2, options.join(" | "));
  await page.fill("#name", "Test video");
  if (await page.isVisible("#to-disk")) await page.uncheck("#to-disk");
  if (shotsDir) {
    await page.setViewportSize({ width: 720, height: 560 });
    await page.screenshot({ path: path.join(shotsDir, "download.png") });
  }
  await page.click("#start");
  await page.waitForFunction(() => document.getElementById("saved").children.length > 0, null, { timeout: 30000 })
    .catch(async (e) => {
      console.info("message:", await page.textContent("#message"));
      throw e;
    });
  check("name taken from the File name field", /^Test video\.ts$/.test(await page.textContent("#saved li")), await page.textContent("#saved li"));
  const enc = await waitDownload();
  check("AES-128 decrypted, segments in order", Boolean(enc) && sameBytes(enc.filename, "expected-plain.ts"), enc?.filename);
  await page.close();

  // 3. fMP4 (init + .m4s) → .mp4.
  await popup.bringToFront();
  page = await hlsPage("fmp4/index");
  await page.fill("#name", "Test fmp4");
  if (await page.isVisible("#to-disk")) await page.uncheck("#to-disk");
  await page.click("#start");
  await page.waitForFunction(() => document.getElementById("saved").children.length > 0, null, { timeout: 30000 });
  check("fMP4 gets the .mp4 extension", /fmp4\.mp4$/.test(await page.textContent("#saved li")), await page.textContent("#saved li"));
  const fmp4 = await waitDownload();
  check("fMP4 assembled into .mp4", Boolean(fmp4) && sameBytes(fmp4.filename, "expected-fmp4.mp4"), fmp4?.filename);

  // 4. HLS video + separate audio -> one .mp4.
  await setMerge(true);
  await popup.bringToFront();
  page = await hlsPage("master-av");
  await page.fill("#name", "Test merge");
  if (await page.isVisible("#to-disk")) await page.uncheck("#to-disk");
  await page.click("#start");
  await page.waitForFunction(() => document.getElementById("saved").children.length > 0, null, { timeout: 30000 });
  const savedAv = await page.$$eval("#saved li", (els) => els.map((e) => e.textContent));
  const av = await waitDownload();
  const avInfo = av && probe(av.filename);
  const avTypes = avInfo?.streams.map((s) => s.codec_type).sort().join("+");
  check("HLS video + audio merged into one .mp4", savedAv.length === 1 && /merge\.mp4$/.test(savedAv[0]) && avTypes === "audio+video" && Math.abs(Number(avInfo.format.duration) - 12) < 0.5, `${savedAv} ${avTypes} ${avInfo?.format.duration}`);
  await page.close();

  // 4b. DASH: quality list, separate audio, merged into one .mp4.
  await popup.bringToFront();
  page = await hlsPage("dash/manifest");
  const dashOptions = await page.$$eval("#variant option", (els) => els.map((e) => e.textContent));
  const dashAudio = await page.isVisible("#audio-field");
  await page.fill("#name", "Test dash");
  if (await page.isVisible("#to-disk")) await page.uncheck("#to-disk");
  await page.click("#start");
  await page.waitForFunction(() => document.getElementById("saved").children.length > 0, null, { timeout: 30000 });
  const dash = await waitDownload();
  const dashInfo = dash && probe(dash.filename);
  const dashTypes = dashInfo?.streams.map((s) => s.codec_type).sort().join("+");
  check("DASH: quality + audio track, merged into one .mp4", dashOptions.length === 1 && dashAudio && /dash\.mp4$/.test(await page.textContent("#saved li")) && dashTypes === "audio+video" && Math.abs(Number(dashInfo.format.duration) - 12) < 0.5, `${dashOptions} ${dashTypes} ${dashInfo?.format.duration}`);
  await page.close();

  // 4c. Live HLS: keeps polling for new segments; "Stop and save" keeps the recording.
  await popup.bringToFront();
  page = await hlsPage("live/index");
  const liveInfo = await page.textContent("#info");
  await page.fill("#name", "Test live");
  if (await page.isVisible("#to-disk")) await page.uncheck("#to-disk");
  await page.click("#start");
  await page.waitForTimeout(2500);
  appendFileSync(path.join(siteDir, "live/index.m3u8"), "#EXTINF:2.000000,\nseg003.ts\n#EXTINF:2.000000,\nseg004.ts\n");
  await page.waitForFunction(() => /0:10/.test(document.getElementById("progress-text").textContent), null, { timeout: 15000 });
  const stopLabel = await page.textContent("#stop");
  await page.click("#stop");
  await page.waitForFunction(() => document.getElementById("saved").children.length > 0, null, { timeout: 30000 });
  const live = await waitDownload();
  const liveProbe = live && probe(live.filename);
  check("live HLS: records new segments until Stop and save, then .ts -> .mp4", /live stream/i.test(liveInfo) && stopLabel === "Stop and save" && /live\.mp4$/.test(await page.textContent("#saved li")) && Math.abs(Number(liveProbe?.format.duration) - 10) < 0.5, `${stopLabel} ${await page.textContent("#saved li")} ${liveProbe?.format.duration}`);
  await page.close();

  // 5. MediaSource player: capture what the player received, plus a playlist found by content.
  site.on("console", (m) => m.text().includes("media-saver") && console.info("console:", m.text()));
  await site.goto(`${origin}/mse.html`);
  await site.waitForTimeout(2500);
  await popup.reload();
  await popup.waitForSelector(".item");
  const mseNames = await popup.$$eval(".item .name", (els) => els.map((e) => e.textContent));
  check("finds player capture and .txt playlist by content", mseNames.includes("Video from player") && mseNames.includes("list") && mseNames.length === 2, mseNames.join(", "));
  await row("Video from player").locator(".download").click();
  const panel = site.frameLocator(`iframe[src^="chrome-extension://${extId}/capture.html"]`);
  const panelText = await panel.locator("#phase").filter({ hasText: "Saved" }).textContent({ timeout: 15000 }).catch(() => "");
  if (shotsDir) await site.screenshot({ path: path.join(shotsDir, "capture.png") });
  check("capture panel shows progress and result on the page", panelText.includes("Saved"), panelText);
  const rec = await waitDownload();
  const recInfo = rec && probe(rec.filename);
  const recTypes = recInfo?.streams.map((s) => `${s.codec_type}:${s.codec_name}`).sort().join("+");
  check("player capture: video and audio in one file (VP9/Opus -> WebM)", /\.webm$/.test(rec?.filename || "") && recTypes === "audio:opus+video:vp9" && Math.abs(Number(recInfo.format.duration) - 6) < 0.5, `${rec?.filename} ${recTypes} ${recInfo?.format.duration}`);

  // 6. Quality switch and re-append after seeking back: keep the main quality, no duplicates.
  await site.goto(`${origin}/mse-switch.html`);
  await site.waitForFunction(() => document.title.endsWith("ready"), null, { timeout: 15000 });
  await site.waitForTimeout(1200);
  await popup.reload();
  await popup.waitForSelector(".item");
  await row("Video from player").locator(".download").click();
  const sw = await waitDownload();
  const swInfo = sw && probe(sw.filename);
  const swDur = Number(swInfo?.format.duration);
  const width = swInfo && JSON.parse(execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=width", "-of", "json", sw.filename]).toString()).streams[0]?.width;
  check("after quality switch: single quality, no duplicates, has duration", /\.(mp4|webm)$/.test(sw?.filename || "") && !/\.video\./.test(sw.filename) && width === 320 && Math.abs(swDur - 6) < 0.3, `${sw?.filename} ${width}px ${swDur}`);

  // 7. Navigation clears the list.
  await site.goto(`${origin}/plain/index.m3u8`).catch(() => {});
  await site.goto("about:blank");
  await popup.waitForTimeout(500);
  const left = await worker.evaluate((id) => chrome.storage.session.get(`tab:${id}`), tabId);
  check("list is empty after navigation", (left[`tab:${tabId}`]?.items.length || 0) === 0);
} finally {
  await context.close();
  server.kill();
}

const failed = results.filter((r) => !r).length;
console.info(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
