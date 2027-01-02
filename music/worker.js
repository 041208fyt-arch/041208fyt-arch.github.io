/**
 * My Music resolver Worker.
 *
 * Moves the slow first-play chain (Invidious instance race -> candidate
 * scoring -> adaptiveFormats selection) server-side, close to the network,
 * so Theo's phone only makes one request and then streams audio directly
 * from googlevideo. The static site keeps its full client-side chain as
 * fallback when this Worker is unreachable.
 *
 * Endpoints (all JSON):
 *   GET /health
 *   GET /resolve?title=&artist=&duration=   duration = seconds (optional)
 *   GET /formats?videoId=                  exact video ID format refresh
 *   GET /search?q=
 *   GET /playlist?id=&type=playlist|album|track
 *
 * Auth: header `X-Music-Key` must match env secret MUSIC_KEY.
 * This is obfuscation, not real security: the key ships in the public
 * site's JS. It only stops casual scraping / random abuse. CORS is
 * restricted to the GitHub Pages and Cloudflare Pages origins (+ localhost for testing) and a
 * best-effort per-IP rate limit runs in memory (per isolate).
 */

const ALLOWED_ORIGINS = new Set([
  "https://041208fyt-arch.github.io",
  "https://my-music-2kl.pages.dev",
]);
const FALLBACK_INSTANCES = ["https://yt.chocolatemoo53.com"];
const INSTANCE_LIST_URL = "https://api.invidious.io/instances.json";
const INSTANCE_TTL_MS = 5 * 60 * 1000;
const INSTANCE_TIMEOUT_MS = 4000; // per instance, per spec
const RESOLVE_DEADLINE_MS = 12000;
const SEARCH_DEADLINE_MS = 9000;
const FORMATS_DEADLINE_MS = 8500;
const PLAYLIST_DEADLINE_MS = 9000;
const STREAM_CONNECT_TIMEOUT_MS = 12000;
const STREAM_MAX_REDIRECTS = 3;

function isAllowedStreamUrl(url) {
  return !!url &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    /(^|\.)googlevideo\.com$/i.test(url.hostname);
}

function normalizeSingleByteRange(value) {
  if (!value) return "";
  const range = String(value).trim();
  if (!range || range.length > 128) return null;
  const match = range.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (!match[1] && !match[2])) return null;
  try {
    if (match[1] && match[2] && BigInt(match[1]) > BigInt(match[2])) return null;
  } catch {
    return null;
  }
  return range;
}

async function fetchStreamUpstream(initialUrl, headers, clientSignal) {
  let current = new URL(initialUrl);
  for (let redirectCount = 0; redirectCount <= STREAM_MAX_REDIRECTS; redirectCount++) {
    if (!isAllowedStreamUrl(current))
      throw new Error("音频上游地址不是允许的 HTTPS googlevideo 地址");

    const controller = new AbortController();
    const abortFromClient = () => controller.abort();
    if (clientSignal) {
      if (clientSignal.aborted) controller.abort();
      else clientSignal.addEventListener("abort", abortFromClient, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), STREAM_CONNECT_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(current.toString(), {
        headers,
        redirect: "manual",
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
      if (clientSignal) clientSignal.removeEventListener("abort", abortFromClient);
    }

    if (response.url) {
      let finalUrl;
      try { finalUrl = new URL(response.url); }
      catch { throw new Error("音频上游返回了无效地址"); }
      if (!isAllowedStreamUrl(finalUrl))
        throw new Error("音频上游跳转到了非 googlevideo 地址");
    }

    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("Location");
    if (!location) throw new Error("音频上游重定向缺少 Location");
    if (redirectCount === STREAM_MAX_REDIRECTS)
      throw new Error("音频上游重定向次数过多");

    let nextUrl;
    try { nextUrl = new URL(location, current); }
    catch { throw new Error("音频上游重定向地址无效"); }
    if (!isAllowedStreamUrl(nextUrl))
      throw new Error("音频上游重定向到了不允许的地址");
    if (response.body) {
      try { await response.body.cancel(); } catch {}
    }
    current = nextUrl;
  }
  throw new Error("音频上游重定向次数过多");
}

const RATE_LIMIT_PER_MIN = 90;
const RESOLVE_CACHE_TTL_SECONDS = 120;
const SEARCH_CACHE_TTL_SECONDS = 300;
const FORMATS_CACHE_TTL_SECONDS = 120;
const PLAYLIST_CACHE_TTL_SECONDS = 900;
const CACHE_KEY_VERSION = "v2";

/* ---------------- in-memory state (per isolate, best effort) ------------ */
let instanceCache = { list: null, at: 0, promise: null };
const instanceLatency = new Map(); // base -> {lat, ok, fail, at}
const rateBuckets = new Map(); // ip -> {count, resetAt}
const inFlightCache = new Map(); // canonical key -> shared result while a cache fill is running

/* ---------------- small helpers ----------------------------------------- */
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (origin === "https://my-music-2kl.pages.dev") return true;
  try {
    const u = new URL(origin);
    return (
      (u.hostname === "localhost" || u.hostname === "127.0.0.1") &&
      (u.protocol === "http:" || u.protocol === "https:")
    );
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  const h = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Music-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (isAllowedOrigin(origin)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function jsonResponse(origin, status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

function errorResponse(origin, status, code, message) {
  return jsonResponse(origin, status, { ok: false, error: { code, message } });
}

function rateLimited(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60_000 };
    rateBuckets.set(ip, bucket);
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (now >= v.resetAt) rateBuckets.delete(k);
    }
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_PER_MIN;
}

async function fetchWithTimeout(url, ms, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function remaining(deadline) {
  return Math.max(0, deadline - Date.now());
}

/* ---------------- Invidious instances ----------------------------------- */
function sortByLatency(list) {
  return list.slice().sort((a, b) => {
    const la = instanceLatency.get(a)?.lat ?? 3000;
    const lb = instanceLatency.get(b)?.lat ?? 3000;
    return la - lb;
  });
}

function recordInstance(base, ok, ms) {
  const prev = instanceLatency.get(base) || { lat: null, ok: 0, fail: 0 };
  prev.lat = prev.lat == null ? ms : Math.round(prev.lat * 0.6 + ms * 0.4);
  if (ok) prev.ok += 1;
  else {
    prev.fail += 1;
    prev.lat = Math.max(prev.lat, 4000); // push dead instances to the back
  }
  prev.at = Date.now();
  instanceLatency.set(base, prev);
}

async function getInstances(deadline) {
  const now = Date.now();
  if (instanceCache.list && now - instanceCache.at < INSTANCE_TTL_MS) {
    return sortByLatency(instanceCache.list);
  }
  if (!instanceCache.promise) {
    instanceCache.promise = (async () => {
      try {
        const res = await fetchWithTimeout(
          INSTANCE_LIST_URL,
          Math.min(3000, remaining(deadline) || 3000),
          { headers: { Accept: "application/json" } }
        );
        if (!res.ok) throw new Error("instance list " + res.status);
        const data = await res.json();
        const list = Array.isArray(data)
          ? data
              .filter(([, info]) => info && info.type === "https" && info.api && info.cors)
              .map(([, info]) => String(info.uri || "").replace(/\/$/, ""))
              .filter(Boolean)
          : [];
        instanceCache.list = [...new Set([...FALLBACK_INSTANCES, ...list])].slice(0, 8);
      } catch {
        if (!instanceCache.list) instanceCache.list = FALLBACK_INSTANCES.slice();
      }
      instanceCache.at = Date.now();
      return instanceCache.list;
    })().finally(() => {
      instanceCache.promise = null;
    });
  }
  // Never block a media lookup on discovery. The current request races the
  // known node immediately and can join newly discovered nodes mid-flight.
  const known = instanceCache.list || FALLBACK_INSTANCES;
  return sortByLatency(known);
}

/**
 * Race a path across the fastest instances. First success wins, losers are
 * aborted. `transform` may throw to reject an instance's payload.
 */
async function raceInstances(path, transform, deadline) {
  const bases = (await getInstances(deadline)).slice(0, 4);
  if (!bases.length) throw Object.assign(new Error("没有可用的音源实例"), { code: "no_instances" });
  const controllers = [];
  let settled = false;
  const attempt = async (base) => {
    const budget = Math.min(INSTANCE_TIMEOUT_MS, remaining(deadline));
    if (budget <= 0) throw new Error("deadline");
    const controller = new AbortController();
    controllers.push(controller);
    const timer = setTimeout(() => controller.abort(), budget);
    const t0 = Date.now();
    try {
      const res = await fetch(base + path, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!res.ok) throw new Error("instance " + res.status);
      const value = transform(await res.json());
      if (value == null) throw new Error("实例没有返回可用数据");
      recordInstance(base, true, Date.now() - t0);
      return value;
    } catch (e) {
      if (!settled) recordInstance(base, false, Date.now() - t0);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
  let backupTimer = null;
  let backupStarted = false;
  const requests = [];
  try {
    const primary = attempt(bases[0]);
    requests.push(primary);

    const launchKnownBackups = () => {
      if (settled) throw new DOMException("Aborted", "AbortError");
      const rest = bases.slice(1);
      if (!rest.length) throw new Error("没有其他已知音源实例");
      return Promise.any(rest.map(attempt));
    };

    if (bases.length > 1) {
      // Hedge the already-known alternatives after 280 ms; launch immediately
      // when the primary fails.
      const backup = new Promise((resolve, reject) => {
        const run = () => {
          if (backupStarted) return;
          backupStarted = true;
          if (backupTimer) clearTimeout(backupTimer);
          launchKnownBackups().then(resolve, reject);
        };
        backupTimer = setTimeout(run, 280);
        primary.catch(run);
      });
      requests.push(backup);
    }

    // If discovery completed while getInstances() was yielding, use its new
    // list immediately; otherwise join the same in-flight discovery promise.
    const launchDiscovered = (refreshed) => {
      if (settled) throw new DOMException("Aborted", "AbortError");
      const known = new Set(bases);
      const extra = (refreshed || []).filter((base) => !known.has(base)).slice(0, 4);
      if (!extra.length) throw new Error("没有发现其他音源实例");
      return Promise.any(extra.map(attempt));
    };
    const alreadyDiscovered = (instanceCache.list || []).filter((base) => !bases.includes(base));
    if (alreadyDiscovered.length) requests.push(launchDiscovered(alreadyDiscovered));
    const discovery = instanceCache.promise;
    if (discovery) requests.push(discovery.then(launchDiscovered));

    return await Promise.any(requests);
  } catch (e) {
    const first = e && e.errors && e.errors.length ? e.errors[0] : e;
    throw Object.assign(new Error("音源实例全部失败：" + (first?.message || first)), {
      code: "instances_failed",
    });
  } finally {
    if (backupTimer) clearTimeout(backupTimer);
    settled = true;
    controllers.forEach((c) => c.abort());
  }
}

/* ---------------- scoring (mirrors index.html YouTubeSource.score) ------ */
function normalizeText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreCandidate(track, cand) {
  const clean = (s) =>
    normalizeText(s)
      .replace(/\b(official audio|official video|official music video|audio|lyrics?|visualizer|hd|4k|mv)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const title = clean(cand.title);
  const target = clean(track.title);
  const channel = normalizeText(cand.channel);
  const artist = normalizeText(String(track.artist || "").split(",")[0].trim());
  const stop = new Set([
    "the", "a", "an", "and", "of", "to", "in", "on", "for", "with", "from",
    "official", "audio", "video", "lyrics", "lyric", "topic", "vevo",
  ]);
  const titleTokens = target.split(" ").filter((t) => t && !stop.has(t));
  const candidateTokens = new Set(title.split(" ").filter((t) => t && !stop.has(t)));
  const artistTokens = artist.split(" ").filter((t) => t && !stop.has(t));
  let score = 0;
  if (target && title === target) score += 55;
  else if (target && title.includes(target)) score += 43;
  else if (titleTokens.length) {
    const overlap = titleTokens.filter((t) => candidateTokens.has(t)).length / titleTokens.length;
    score += Math.round(overlap * 42);
  }
  if (artist) {
    if (channel && (channel === artist || channel.includes(artist) || artist.includes(channel))) {
      score += 34;
    } else if (artistTokens.length) {
      const channelTokens = new Set(channel.split(" ").filter((t) => t && !stop.has(t)));
      const channelOverlap =
        artistTokens.filter((t) => channelTokens.has(t)).length / artistTokens.length;
      score += Math.round(channelOverlap * 28);
    }
    if (title.includes(artist)) score += 18;
    else if (artistTokens.length) {
      const hits = artistTokens.filter((t) => candidateTokens.has(t)).length;
      if (hits) score += Math.round((hits / artistTokens.length) * 12);
    }
  }
  if (/-\s*topic$/i.test(cand.channel || "")) score += 18;
  if (/vevo/i.test(cand.channel || "")) score += 12;
  if (/\bofficial audio\b/i.test(cand.title || "")) score += 8;
  const badVersion = /\b(live|cover|karaoke|reaction|tribute|nightcore|mashup|sped up|slowed|8d)\b/i;
  if (badVersion.test(cand.title || "") && !badVersion.test(track.title || "")) score -= 32;
  if (/\b(remix|edit|rework)\b/i.test(cand.title || "") && !/\b(remix|edit|rework)\b/i.test(track.title || ""))
    score -= 28;
  if (/\binstrumental\b/i.test(cand.title || "") && !/\binstrumental\b/i.test(track.title || ""))
    score -= 32;
  const durationSec = Number(track.duration) || 0;
  if (durationSec && cand.seconds) {
    const diff = Math.abs(cand.seconds - durationSec);
    if (diff <= 4) score += 24;
    else if (diff <= 8) score += 18;
    else if (diff <= 15) score += 10;
    else if (diff > 45) score -= 35;
    else if (diff > 30) score -= 16;
  }
  return score;
}

function rankCandidates(track, cands) {
  const durationSec = Number(track.duration) || 0;
  const distance = (c) =>
    durationSec && Number.isFinite(Number(c.seconds))
      ? Math.abs(Number(c.seconds) - durationSec)
      : Number.MAX_SAFE_INTEGER;
  return cands
    .map((c) => ({ ...c, score: scoreCandidate(track, c) }))
    .sort((a, b) => b.score - a.score || distance(a) - distance(b));
}

/* ---------------- format picking ---------------------------------------- */
/**
 * Return audio-only formats sorted by estimated quality. Unlike the site
 * (which filters by the browser's canPlayType), the Worker returns the best
 * of each codec family so the client picks what its device can play.
 * AAC and Opus are both guaranteed present when the source offers them.
 */
function pickFormats(data) {
  const all = (data?.adaptiveFormats || [])
    .map((f) => {
      if (!f || !f.url) return null;
      const rawType = String(f.type || "").toLowerCase();
      const container = String(f.container || "").toLowerCase();
      const encoding = String(f.encoding || "").toLowerCase();
      const codecMatch = rawType.match(/codecs=["']?([^;"']+)/i);
      const codecText = (codecMatch ? codecMatch[1] : encoding).toLowerCase();
      const family = /opus/.test(codecText)
        ? "opus"
        : /vorbis/.test(codecText)
          ? "vorbis"
          : /mp4a|aac/.test(codecText + " " + rawType)
            ? "aac"
            : /mp3/.test(codecText + " " + rawType)
              ? "mp3"
              : "";
      if (!family || rawType.startsWith("video/")) return null;
      const inferredContainer =
        container ||
        (rawType.includes("webm")
          ? "webm"
          : rawType.includes("ogg")
            ? "ogg"
            : rawType.includes("mp4")
              ? "mp4"
              : "");
      const mime =
        rawType ||
        (inferredContainer === "webm"
          ? 'audio/webm; codecs="opus"'
          : inferredContainer === "ogg"
            ? 'audio/ogg; codecs="' + (family === "vorbis" ? "vorbis" : "opus") + '"'
            : family === "aac"
              ? 'audio/mp4; codecs="mp4a.40.2"'
              : "");
      if (!mime || !mime.startsWith("audio/")) return null;
      const audioOnly = rawType.startsWith("audio/") || (!f.resolution && !rawType.startsWith("video/"));
      if (!audioOnly) return null;
      const bitrate = Number(f.bitrate || f.averageBitrate) || 0;
      const efficiency = family === "opus" ? 1.32 : family === "vorbis" ? 1.16 : family === "aac" ? 1 : 0.86;
      const kbps = Math.round(bitrate / 1000);
      let expiresAt = 0;
      try {
        const expirySeconds = Number(new URL(f.url).searchParams.get("expire")) || 0;
        if (expirySeconds > 0) expiresAt = expirySeconds * 1000;
      } catch {
        // Some providers use opaque URLs without an explicit expiry field.
      }
      return {
        url: f.url,
        itag: String(f.itag || ""),
        codec: family.toUpperCase(),
        container: inferredContainer,
        mimeType: mime,
        bitrate,
        label: family.toUpperCase() + (kbps ? " " + kbps + "kbps" : ""),
        qualityScore: bitrate * efficiency,
        sampleRate: Number(f.audioSampleRate) || 0,
        expiresAt,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.qualityScore - a.qualityScore || b.bitrate - a.bitrate || b.sampleRate - a.sampleRate);
  if (!all.length) return [];
  // Top overall + best of each codec family (so AAC and Opus both appear),
  // capped at 6, preserving quality order.
  const picked = [];
  const seenItag = new Set();
  const add = (f) => {
    if (f && !seenItag.has(f.itag + "|" + f.url)) {
      seenItag.add(f.itag + "|" + f.url);
      picked.push(f);
    }
  };
  add(all[0]);
  for (const family of ["OPUS", "AAC", "VORBIS", "MP3"]) add(all.find((f) => f.codec === family));
  for (const f of all) {
    if (picked.length >= 6) break;
    add(f);
  }
  return picked
    .sort((a, b) => b.qualityScore - a.qualityScore)
    .map(({ qualityScore, sampleRate, ...rest }) => rest);
}

/* ---------------- Invidious calls --------------------------------------- */
function normalizeSearchResults(data) {
  if (!Array.isArray(data)) throw new Error("搜索结果格式异常");
  const videos = data
    .filter((v) => v && v.type === "video" && v.videoId)
    .map((v) => ({
      videoId: v.videoId,
      title: v.title || "",
      channel: v.author || "",
      seconds: v.lengthSeconds || 0,
      duration: v.lengthSeconds || 0,
      thumbnail:
        (v.videoThumbnails || []).find((t) => t.quality === "medium")?.url ||
        "https://i.ytimg.com/vi/" + encodeURIComponent(v.videoId) + "/hqdefault.jpg",
    }));
  if (!videos.length) throw new Error("当前实例没有搜索结果");
  return videos.slice(0, 20);
}

async function invidiousSearch(query, deadline) {
  const path = "/api/v1/search?q=" + encodeURIComponent(query) + "&type=video";
  return raceInstances(path, normalizeSearchResults, deadline);
}

async function invidiousFormats(videoId, deadline) {
  const path = "/api/v1/videos/" + encodeURIComponent(videoId);
  return raceInstances(
    path,
    (data) => {
      const formats = pickFormats(data);
      if (!formats.length) throw new Error("没有独立音频流");
      return formats;
    },
    deadline
  );
}

/* ---------------- Spotify embed ----------------------------------------- */
function parseSpotifyEmbed(html, type, id) {
  const m = String(html).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw Object.assign(new Error("解析失败，歌单可能是私密的"), { code: "spotify_parse" });
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    throw Object.assign(new Error("Spotify 数据解析失败"), { code: "spotify_parse" });
  }
  const e = data?.props?.pageProps?.state?.data?.entity;
  if (!e) throw Object.assign(new Error("解析失败，歌单可能是私密的"), { code: "spotify_parse" });
  const cover =
    (e.coverArt?.sources || []).slice().sort((a, b) => (b.width || 0) - (a.width || 0))[0]?.url || "";
  let tracks = (e.trackList || []).map((t) => ({
    uri: t.uri || "",
    title: t.title || "未知歌曲",
    artist: String(t.subtitle || "").replace(/ /g, " "),
    durationMs: t.duration || 0,
    duration: Math.round((t.duration || 0) / 1000),
    cover,
  }));
  if (type === "track" && !tracks.length) {
    tracks = [
      {
        uri: "spotify:track:" + id,
        title: e.title || e.name || "未知歌曲",
        artist: String(e.subtitle || "").replace(/ /g, " "),
        durationMs: e.duration || 0,
        duration: Math.round((e.duration || 0) / 1000),
        cover,
      },
    ];
  }
  if (!tracks.length)
    throw Object.assign(new Error("这个链接里没有读到歌曲（私密歌单请先改公开）"), {
      code: "spotify_empty",
    });
  return {
    name: e.name || e.title || "未命名歌单",
    cover,
    spotifyId: id,
    spotifyType: type,
    // Spotify's public embed page only ever exposes the first ~100 tracks.
    // The cap is Spotify's, the Worker cannot lift it; full playlists come
    // from the connected-account sync (my-playlists.json) instead.
    cappedAt100: tracks.length >= 100,
    tracks,
  };
}

/* ---------------- cache -------------------------------------------------- */
function normalizedCacheText(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function cacheKeyFor(request) {
  const source = new URL(request.url);
  const params = new URLSearchParams();

  // Canonicalize equivalent requests so case/spacing/query order do not
  // fragment the edge cache. Spotify IDs remain case-sensitive.
  if (source.pathname === "/resolve") {
    params.set("title", normalizedCacheText(source.searchParams.get("title")));
    params.set("artist", normalizedCacheText(source.searchParams.get("artist")));
    const duration = Math.round(Number(source.searchParams.get("duration")) || 0);
    if (duration > 0) params.set("duration", String(duration));
  } else if (source.pathname === "/search") {
    params.set("q", normalizedCacheText(source.searchParams.get("q")));
  } else if (source.pathname === "/formats") {
    params.set("videoId", String(source.searchParams.get("videoId") || "").trim());
  } else if (source.pathname === "/playlist") {
    params.set("id", String(source.searchParams.get("id") || "").trim());
    params.set("type", String(source.searchParams.get("type") || "playlist").trim().toLowerCase());
  } else {
    for (const [key, value] of source.searchParams) params.append(key, value);
  }
  params.sort();
  return new Request(
    source.origin + "/__music_cache/" + CACHE_KEY_VERSION + source.pathname + "?" + params.toString(),
    { method: "GET" }
  );
}

function cachedJsonResponse(origin, record, cacheState) {
  return jsonResponse(origin, record.status, record.body, {
    // The Cache API stores a CORS-neutral JSON body. Build CORS headers afresh
    // for the requesting origin to avoid replaying another origin's headers.
    "Cache-Control": "no-store",
    "X-Resolver-Cache": cacheState,
  });
}

function cacheTtlForPayload(body, requestedTtl) {
  const formats = Array.isArray(body && body.formats) ? body.formats : [];
  const expiries = formats.map((f) => Number(f && f.expiresAt) || 0).filter((value) => value > 0);
  if (!expiries.length) return requestedTtl;
  const secondsUntilExpiry = Math.floor((Math.min(...expiries) - Date.now() - 15000) / 1000);
  return Math.max(0, Math.min(requestedTtl, secondsUntilExpiry));
}

async function withCache(ctx, origin, request, ttlSeconds, producer) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = cacheKeyFor(request);
  const keyId = key.url;

  let shared = inFlightCache.get(keyId);
  let coalesced = !!shared;
  if (!shared) {
    shared = (async () => {
      const kv = globalThis.__env && globalThis.__env.CACHE;
      if (kv) {
        try { const rec = await kv.get(keyId, "json");
          if (rec && rec.body) return { status: rec.status || 200, body: rec.body, cacheHit: true, storeTask: null };
        } catch {}
      }
      if (cache) {
        try {
          const hit = await cache.match(key);
          if (hit) {
            return { status: hit.status, body: await hit.json(), cacheHit: true, storeTask: null };
          }
        } catch {
          // A malformed/old cache entry is treated as a miss.
        }
      }

      const response = await producer();
      let body;
      try {
        body = await response.clone().json();
      } catch {
        body = { ok: false, error: { code: "invalid_json", message: "上游返回了无效 JSON" } };
      }

      let storeTask = null;
      const safeTtl = cacheTtlForPayload(body, ttlSeconds);
      if (cache && response.ok && safeTtl > 0) {
        // Store only the JSON payload, never Access-Control-Allow-Origin.
        // Signed stream URLs are never cached beyond their own URL expiry.
        const stored = new Response(JSON.stringify(body), {
          status: response.status,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=" + safeTtl,
          },
        });
        storeTask = cache.put(key, stored).catch(() => {});
        const kv2 = globalThis.__env && globalThis.__env.CACHE;
        if (kv2) { const kt = kv2.put(keyId, JSON.stringify({status: response.status, body}), {expirationTtl: Math.max(60, safeTtl)}).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(kt); }
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(storeTask);
        else await storeTask;
      }
      return { status: response.status, body, cacheHit: false, storeTask };
    })();
    inFlightCache.set(keyId, shared);
  }

  try {
    const record = await shared;
    if (record.storeTask) {
      // Keep the in-flight entry available until the cache write completes,
      // so concurrent misses in the same isolate do not start a second crawl.
      record.storeTask.finally(() => {
        if (inFlightCache.get(keyId) === shared) inFlightCache.delete(keyId);
      });
    } else if (inFlightCache.get(keyId) === shared) {
      inFlightCache.delete(keyId);
    }
    const state = record.cacheHit ? "HIT" : coalesced ? "COALESCED" : "MISS";
    return cachedJsonResponse(origin, record, state);
  } catch (error) {
    if (inFlightCache.get(keyId) === shared) inFlightCache.delete(keyId);
    throw error;
  }
}

/* ---------------- handlers ----------------------------------------------- */
async function handleResolve(origin, url) {
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const duration = Number(url.searchParams.get("duration")) || 0;
  if (!title) return errorResponse(origin, 400, "bad_request", "缺少 title 参数");
  const deadline = Date.now() + RESOLVE_DEADLINE_MS;
  const firstArtist = artist.split(",")[0].trim();
  const query = (firstArtist ? firstArtist + " - " : "") + title + " official audio";
  const cands = await invidiousSearch(query, deadline);
  const ranked = rankCandidates({ title, artist, duration }, cands);
  if (!ranked.length) return errorResponse(origin, 404, "no_match", "没找到可播放的版本");
  // Try the best candidate; if its formats fail, fall to the next ones
  // (换版本 candidates) while the deadline allows.
  let lastError = null;
  for (const cand of ranked.slice(0, 3)) {
    if (remaining(deadline) <= 500) break;
    try {
      const formats = await invidiousFormats(cand.videoId, deadline);
      return jsonResponse(origin, 200, {
        ok: true,
        videoId: cand.videoId,
        title: cand.title,
        channel: cand.channel,
        seconds: cand.seconds,
        formats,
        candidates: ranked.slice(0, 5).map((c) => ({
          videoId: c.videoId,
          title: c.title,
          channel: c.channel,
          seconds: c.seconds,
          score: c.score,
        })),
      });
    } catch (e) {
      lastError = e;
    }
  }
  return errorResponse(
    origin,
    502,
    lastError?.code || "resolve_failed",
    "音源解析失败：" + (lastError?.message || "未知错误")
  );
}

async function handleFormats(origin, url) {
  const videoId = (url.searchParams.get("videoId") || "").trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId))
    return errorResponse(origin, 400, "bad_request", "videoId 格式不正确");
  const deadline = Date.now() + FORMATS_DEADLINE_MS;
  const formats = await invidiousFormats(videoId, deadline);
  return jsonResponse(origin, 200, { ok: true, videoId, formats });
}

async function handleSearch(origin, url) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return errorResponse(origin, 400, "bad_request", "缺少 q 参数");
  const deadline = Date.now() + SEARCH_DEADLINE_MS;
  const results = await invidiousSearch(q, deadline);
  return jsonResponse(origin, 200, { ok: true, results });
}

async function handlePlaylist(origin, url) {
  const id = (url.searchParams.get("id") || "").trim();
  const type = (url.searchParams.get("type") || "playlist").trim();
  if (!/^[A-Za-z0-9]{10,}$/.test(id))
    return errorResponse(origin, 400, "bad_request", "id 格式不正确");
  if (!["playlist", "album", "track"].includes(type))
    return errorResponse(origin, 400, "bad_request", "type 只能是 playlist/album/track");
  const deadline = Date.now() + PLAYLIST_DEADLINE_MS;
  let res;
  try {
    res = await fetchWithTimeout(
      "https://open.spotify.com/embed/" + type + "/" + id,
      remaining(deadline),
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          Accept: "text/html",
        },
      }
    );
  } catch (e) {
    return errorResponse(origin, 502, "spotify_fetch", "Spotify 页面抓取失败：" + e.message);
  }
  if (!res.ok) return errorResponse(origin, 502, "spotify_fetch", "Spotify 返回 " + res.status);
  const parsed = parseSpotifyEmbed(await res.text(), type, id);
  return jsonResponse(origin, 200, { ok: true, ...parsed });
}


async function handleNeteasePlaylist(origin, url) {
  let id = url.searchParams.get("id") || "";
  const link = url.searchParams.get("url") || "";
  if (!/^\d+$/.test(id) && link) {
    const m = link.match(/id=(\d+)/) || link.match(/playlist\/(\d+)/);
    if (m) id = m[1];
    else {
      const short = link.match(/https?:\/\/163cn\.tv\/[A-Za-z0-9]+/);
      if (short) {
        const rr = await fetch(short[0], { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(6000) }).catch(() => null);
        const loc = rr ? (rr.headers.get("Location") || "") : "";
        const mm = loc.match(/id=(\d+)/);
        if (mm) id = mm[1];
      }
    }
  }
  if (!/^\d+$/.test(id)) return errorResponse(origin, 400, "bad_id", "歌单 ID 不对");
  const r = await fetch("https://music.163.com/api/v6/playlist/detail?id=" + id, {
    headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.163.com/" }
  });
  const d = await r.json().catch(() => null);
  const pl = d && d.playlist;
  if (!pl) return errorResponse(origin, 404, "not_found", "歌单不存在或不公开");
  let raw = pl.tracks || [];
  const ids = (pl.trackIds || []).map(x => x.id).filter(Boolean);
  if (ids.length > raw.length) {
    raw = [];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const sr = await fetch("https://music.163.com/api/song/detail?ids=" + encodeURIComponent(JSON.stringify(batch)), {
        headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.163.com/" }
      }).catch(() => null);
      const sd = sr ? await sr.json().catch(() => null) : null;
      const songs = (sd && sd.songs) || [];
      const byId = {}; songs.forEach(x => { byId[x.id] = x; });
      batch.forEach(x => { if (byId[x]) raw.push(byId[x]); });
    }
  }
  const tracks = raw.map(t => ({
    title: t.name || "",
    artist: (t.ar || t.artists || []).map(a => a.name).join(", "),
    durationMs: t.dt || t.duration || 0,
    cover: (t.al && t.al.picUrl) || (t.album && t.album.picUrl) || ""
  })).filter(t => t.title);
  return jsonResponse(origin, 200, { name: pl.name || "网易云歌单", cover: pl.coverImgUrl || "", tracks });
}

async function handleProxy(origin, url, request) {
  const target = url.searchParams.get("u") || "";
  let parsed;
  try { parsed = new URL(target); } catch { return errorResponse(origin, 400, "bad_url", "代理地址无效"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password)
    return errorResponse(origin, 400, "bad_url", "只允许 HTTPS 地址");
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith(".local"))
    return errorResponse(origin, 400, "bad_host", "不允许的地址");
  const init = {
    method: request.method,
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
               "Referer": "https://" + host + "/", "Accept": "application/json, text/plain, */*" },
    redirect: "follow"
  };
  if (request.method === "POST") {
    init.body = await request.arrayBuffer();
    const ct = request.headers.get("Content-Type");
    if (ct) init.headers["Content-Type"] = ct;
  }
  const r = await fetch(parsed.toString(), init);
  const body = await r.arrayBuffer();
  const headers = corsHeaders(origin);
  headers["Content-Type"] = r.headers.get("Content-Type") || "application/json";
  return new Response(body, { status: r.status, headers });
}

async function handleNeteaseUrl(origin, url) {
  const id = url.searchParams.get("id") || "";
  if (!/^\d+$/.test(id)) return errorResponse(origin, 400, "bad_id", "歌曲 ID 不对");
  // Keep the four upstreams racing in parallel; report which one returned first.
  const engines = [
    {
      source: "netease-outer",
      run: async () => {
        const r = await fetch("https://music.163.com/song/media/outer/url?id=" + id + ".mp3",
          { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.163.com/" }, redirect: "manual", signal: AbortSignal.timeout(4000) });
        const loc = r.headers.get("Location") || "";
        return loc.includes(".mp3") && !loc.includes("404") ? loc : null;
      }
    },
    {
      source: "gdstudio",
      run: async () => {
        const r = await fetch("https://music-api.gdstudio.xyz/api.php?types=url&id=" + id + "&source=netease&br=320",
          { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(14000) });
        const d = await r.json().catch(() => null);
        return d && d.url ? d.url : null;
      }
    },
    {
      source: "injahow",
      run: async () => {
        const r = await fetch("https://api.injahow.cn/meting/?server=netease&type=url&id=" + id,
          { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "manual", signal: AbortSignal.timeout(6000) });
        const loc = r.headers.get("Location") || "";
        return loc.includes(".mp3") ? loc : null;
      }
    },
    {
      source: "liveling",
      run: async () => {
        const r = await fetch("https://meting.liveling.top/api?server=netease&type=url&id=" + id + "&quality=exhigh",
          { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "manual", signal: AbortSignal.timeout(10000) });
        const loc = r.headers.get("Location") || "";
        return loc.includes(".mp3") ? loc : null;
      }
    }
  ];
  const winner = await new Promise(resolve => {
    let pending = engines.length;
    const done = () => { if (--pending === 0) resolve(null); };
    engines.forEach(engine => engine.run().then(async value => {
      if (!value) return done();
      if (engine.source === "liveling" || engine.source === "gdstudio") {
        resolve({ url: value, source: engine.source }); return;
      }
      try {
        const h = await fetch(value, { method: "HEAD", signal: AbortSignal.timeout(4000) });
        const size = Number(h.headers.get("Content-Length")) || 0;
        if (size && size < 1200000) return done();
        if (!size && engine.source === "injahow") return done();
      } catch (e) {
        if (engine.source === "injahow") return done();
      }
      resolve({ url: value, source: engine.source });
    }, done));
  });
  if (winner) return jsonResponse(origin, 200, { ok: true, url: winner.url, source: winner.source });
  return errorResponse(origin, 404, "no_url", "所有引擎都拿不到播放链接");
}
async function handleUnblock(origin, url) {
  const title = url.searchParams.get("title") || "";
  const artist = url.searchParams.get("artist") || "";
  const duration = Number(url.searchParams.get("duration")) || 0;
  if (!title) return errorResponse(origin, 400, "bad_title", "缺少歌名");
  const q = encodeURIComponent((title + " " + artist).trim());
  const searchUrl = "https://search.kuwo.cn/r.s?all=" + q + "&ft=music&itemset=ft&client=kt&pn=0&rn=10&rformat=json&encoding=utf8";
  const sr = await fetch(searchUrl, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(6000) });
  const text = await sr.text();
  let data; try { data = JSON.parse(text.replace(/'/g, '"')); } catch { data = null; }
  const list = (data && data.abslist) || [];
  const norm = v => String(v || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
  const wantTitle = norm(title), wantArtist = norm(artist.split(",")[0]);
  let best = null;
  for (const item of list) {
    if (norm(item.SONGNAME) !== wantTitle) continue;
    if (wantArtist && !norm(item.ARTIST).includes(wantArtist) && !wantArtist.includes(norm(item.ARTIST))) continue;
    const dur = Number(item.DURATION) || 0;
    if (duration && Math.abs(dur - duration) > 8) continue;
    best = item; break;
  }
  if (!best) return errorResponse(origin, 404, "no_match", "酷我没有匹配版本");
  const rid = String(best.MUSICRID || "").replace("MUSIC_", "") || best.DC_TARGETID;
  const anti = "https://antiserver.kuwo.cn/anti.s?format=mp3&rid=MUSIC_" + rid + "&type=convert_url&response=res";
  const ar = await fetch(anti, { headers: { "User-Agent": "Mozilla/5.0" }, redirect: "manual", signal: AbortSignal.timeout(6000) });
  const loc = ar.headers.get("Location") || "";
  if (!loc.includes(".mp3")) return errorResponse(origin, 404, "no_url", "酷我取链失败");
  return jsonResponse(origin, 200, { ok: true, url: loc, source: "kuwo", title: best.SONGNAME, artist: best.ARTIST });
}

async function handleNeteaseSearch(origin, url) {
  const q = url.searchParams.get("q") || "";
  if (!q) return errorResponse(origin, 400, "bad_q", "缺少搜索词");
  const r = await fetch("https://music.163.com/api/v1/search/get?s=" + encodeURIComponent(q) + "&type=1&offset=0&limit=20",
    { headers: { "User-Agent": "Mozilla/5.0", "Referer": "https://music.163.com/" }, signal: AbortSignal.timeout(6000) });
  const d = await r.json().catch(() => null);
  const songs = (d && d.result && d.result.songs) || [];
  return jsonResponse(origin, 200, { ok: true, songs: songs.map(s => ({
    id: String(s.id), title: s.name || "",
    artist: (s.artists || []).map(a => a.name).join(" / "),
    duration: Math.round((s.duration || 0) / 1000),
    album: (s.album && s.album.name) || "",
    cover: (s.album && s.album.picUrl) || ""
  })) });
}

export default {
  async fetch(request, env, ctx) { globalThis.__env = env;
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(origin))
        return errorResponse(origin, 403, "origin_forbidden", "Origin 不在允许列表");
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== "GET" && !(request.method === "POST" && url.pathname === "/proxy"))
      return errorResponse(origin, 405, "method_not_allowed", "只支持 GET");
    if (url.pathname === "/health") {
      return jsonResponse(origin, 200, { ok: true, service: "my-music-resolver" });
    }
    if (!isAllowedOrigin(origin))
      return errorResponse(origin, 403, "origin_forbidden", "Origin 不在允许列表");
    if (!env || !env.MUSIC_KEY)
      return errorResponse(origin, 503, "not_configured", "Worker 未设置 MUSIC_KEY secret");
    if (request.headers.get("X-Music-Key") !== env.MUSIC_KEY && url.searchParams.get("k") !== env.MUSIC_KEY)
      return errorResponse(origin, 401, "unauthorized", "X-Music-Key 不正确");
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (url.pathname !== "/stream" && url.pathname !== "/proxy" && rateLimited(ip))
      return errorResponse(origin, 429, "rate_limited", "请求太频繁，稍后再试");

    try {
      if (url.pathname === "/netease-search") {
        return await withCache(ctx, origin, request, 300, () => handleNeteaseSearch(origin, url));
      }
      if (url.pathname === "/unblock") {
        return await handleUnblock(origin, url);
      }
      if (url.pathname === "/netease-url") {
        return await withCache(ctx, origin, request, 3600, () => handleNeteaseUrl(origin, url));
      }
      if (url.pathname === "/proxy") {
        return await handleProxy(origin, url, request);
      }
      if (url.pathname === "/resolve") {
        return await withCache(ctx, origin, request, RESOLVE_CACHE_TTL_SECONDS, () => handleResolve(origin, url));
      }
      if (url.pathname === "/formats") {
        return await withCache(ctx, origin, request, FORMATS_CACHE_TTL_SECONDS, () => handleFormats(origin, url));
      }
      if (url.pathname === "/search") {
        return await withCache(ctx, origin, request, SEARCH_CACHE_TTL_SECONDS, () => handleSearch(origin, url));
      }
      if (url.pathname === "/stream") {
        const target = url.searchParams.get("u") || "";
        let tu;
        try { tu = new URL(target); }
        catch { return errorResponse(origin, 400, "bad_url", "u 无效"); }
        if (!isAllowedStreamUrl(tu))
          return errorResponse(origin, 403, "host_forbidden", "只允许 HTTPS googlevideo 地址");

        const headers = {};
        const range = normalizeSingleByteRange(request.headers.get("Range"));
        if (range === null)
          return errorResponse(origin, 416, "bad_range", "只支持单段有效的 bytes Range");
        if (range) headers["Range"] = range;

        const up = await fetchStreamUpstream(tu, headers, request.signal);
        const out = new Headers(corsHeaders(origin));
        for (const h of ["Content-Type","Content-Length","Content-Range","Accept-Ranges"])
          if (up.headers.get(h)) out.set(h, up.headers.get(h));
        out.set("Cache-Control", "private, max-age=300");
        out.set("X-Content-Type-Options", "nosniff");
        return new Response(up.body, { status: up.status, headers: out });
      }
      if (url.pathname === "/netease-playlist") {
        return await handleNeteasePlaylist(origin, url);
      }
      if (url.pathname === "/playlist") {
        return await withCache(ctx, origin, request, PLAYLIST_CACHE_TTL_SECONDS, () => handlePlaylist(origin, url));
      }
      return errorResponse(origin, 404, "not_found", "未知路径 " + url.pathname);
    } catch (e) {
      return errorResponse(origin, 502, e?.code || "upstream_failed", e?.message || "上游失败");
    }
  },
};

// Exported for node unit tests (ignored by the Workers runtime).
export { scoreCandidate, rankCandidates, pickFormats, parseSpotifyEmbed, normalizeSearchResults };
