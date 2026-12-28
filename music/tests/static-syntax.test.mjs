import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../index.html");
const worker = read("../worker.js");
const sw = read("../sw.js");
const runtime = read("../musicfree-plugin-runtime.js");
const pluginWorker = read("../musicfree-plugin-worker.js");

test("all inline application scripts parse", () => {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1])
    .filter(source => source.trim());
  assert.equal(scripts.length, 4);
  for (const [index, source] of scripts.entries()) {
    assert.doesNotThrow(() => new Function(source), `inline script ${index + 1}`);
  }
});

test("classic browser workers and service worker parse", () => {
  assert.doesNotThrow(() => new Function(sw));
  assert.doesNotThrow(() => new Function(runtime));
  assert.doesNotThrow(() => new Function(pluginWorker));
});

test("the public page does not ship a Worker API key", () => {
  assert.equal(html.includes("WORKER_KEY"), false);
  assert.equal(html.includes("X-Music-Key"), false);
  assert.equal(worker.includes("MUSIC_KEY"), false);
  assert.equal(worker.includes('request.headers.get("X-Music-Key")'), false);
});

test("rate limits and response headers are configured", () => {
  const wrangler = read("../wrangler.toml");
  assert.match(wrangler, /name = "MM_API_RATE_LIMIT"/);
  assert.match(wrangler, /name = "MM_STREAM_RATE_LIMIT"/);
  assert.match(worker, /Access-Control-Expose-Headers/);
  assert.match(worker, /await isRequestRateLimited/);
  assert.match(worker, /getRateLimitKey\(url\.searchParams\.get\("cid"\), ip\)/);
  assert.match(html, /WORKER_CLIENT_ID/);
  assert.match(html, /workerRequestUrl\(path\)/);
});

test("zoom and reduced-motion accessibility safeguards are present", () => {
  assert.match(html, /user-scalable=yes/);
  assert.match(html, /:focus-visible/);
  assert.match(html, /prefers-reduced-motion:reduce/);
});

test("service-worker cleanup is limited to My Music caches", () => {
  assert.match(sw, /key\.startsWith\(CACHE_PREFIX\)/);
  assert.match(sw, /fetch\(request, \{ cache: "no-cache" \}\)/);
});

test("plugin calls keep async context isolated without timing out while queued", () => {
  assert.match(pluginWorker, /let invocationQueue = Promise\.resolve\(\)/);
  assert.match(pluginWorker, /type: "call-start"/);
  assert.match(runtime, /message\.type === "call-start"/);
  assert.match(runtime, /pending\.timer = setTimeout\(pending\.onTimeout, pending\.timeoutMs\)/);
  assert.match(runtime, /pending\.queueTimer = setTimeout\(onQueueTimeout, queueTimeoutMs\)/);
});

test("manual version picker only shows the current track's accepted ranked candidates", () => {
  const start = html.indexOf("async function changeVersion(){");
  assert.notEqual(start, -1);
  const end = html.indexOf("\n/* Album art priority", start);
  assert.notEqual(end, -1);
  const picker = html.slice(start, end);
  assert.match(picker, /rankMusicFreeCandidates\(requestedTrack,items\.slice\(0,60\),rec\)/);
  assert.match(picker, /ranked\.filter\(entry=>entry\.match\.accepted\)\.map\(entry=>entry\.item\)/);
  assert.match(picker, /seq===versionSearchSeq&&currentTrack===requestedTrack/);
});
