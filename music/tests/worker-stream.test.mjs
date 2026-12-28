import test from "node:test";
import assert from "node:assert/strict";
import {
  isAllowedStreamUrl,
  normalizeSingleByteRange,
  fetchStreamUpstream,
  getRateLimitKey,
  rateLimited,
  isRequestRateLimited
} from "../worker.js";

test("stream proxy accepts only HTTPS googlevideo hosts", () => {
  assert.equal(isAllowedStreamUrl(new URL("https://googlevideo.com/audio")), true);
  assert.equal(isAllowedStreamUrl(new URL("https://rr1.googlevideo.com/audio")), true);
  assert.equal(isAllowedStreamUrl(new URL("http://rr1.googlevideo.com/audio")), false);
  assert.equal(isAllowedStreamUrl(new URL("https://googlevideo.com.evil.example/audio")), false);
  assert.equal(isAllowedStreamUrl(new URL("https://user:pass@googlevideo.com/audio")), false);
  assert.equal(isAllowedStreamUrl(new URL("https://googlevideo.com:8443/audio")), false);
});

test("Range parser accepts one byte range and rejects malformed or multi-range values", () => {
  assert.equal(normalizeSingleByteRange("bytes=0-99"), "bytes=0-99");
  assert.equal(normalizeSingleByteRange("bytes=500-"), "bytes=500-");
  assert.equal(normalizeSingleByteRange("bytes=-500"), "bytes=-500");
  assert.equal(normalizeSingleByteRange("bytes=10-2"), null);
  assert.equal(normalizeSingleByteRange("bytes=0-10,20-30"), null);
  assert.equal(normalizeSingleByteRange("items=0-10"), null);
  assert.equal(normalizeSingleByteRange("bytes=" + "1".repeat(140) + "-"), null);
});

test("upstream redirects are manual and each destination is revalidated", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://r2.googlevideo.com/audio" }
      });
    }
    return new Response("audio bytes", { status: 200 });
  };
  try {
    const response = await fetchStreamUpstream(
      new URL("https://rr1.googlevideo.com/audio"), {}, new AbortController().signal
    );
    assert.equal(await response.text(), "audio bytes");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(calls[1].url, "https://r2.googlevideo.com/audio");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("upstream proxy stops on a redirect outside googlevideo", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(null, {
      status: 302,
      headers: { Location: "https://attacker.example/file" }
    });
  };
  try {
    await assert.rejects(
      fetchStreamUpstream(new URL("https://rr1.googlevideo.com/audio"), {}, null),
      /不允许的地址|重定向/
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("new browsers use independent rate-limit keys, with IP fallback for older pages", async () => {
  const firstBrowser = "0123456789abcdef0123456789abcdef";
  const secondBrowser = "fedcba9876543210fedcba9876543210";
  assert.equal(getRateLimitKey(firstBrowser, "203.0.113.7"), "browser:" + firstBrowser);
  assert.equal(getRateLimitKey(secondBrowser, "203.0.113.7"), "browser:" + secondBrowser);
  assert.equal(getRateLimitKey("invalid", "203.0.113.7"), "legacy-ip:203.0.113.7");

  let observedKey = "";
  const env = {
    MM_API_RATE_LIMIT: {
      limit: async ({ key }) => {
        observedKey = key;
        return { success: false };
      }
    }
  };
  const key = getRateLimitKey(firstBrowser, "203.0.113.7");
  assert.equal(await isRequestRateLimited(env, key, false), true);
  assert.equal(observedKey, "browser:" + firstBrowser);
});

test("the local fallback tracks different rate-limit scopes independently", () => {
  const ip = "test-" + Math.random();
  assert.equal(rateLimited(ip, 2, "unit-api"), false);
  assert.equal(rateLimited(ip, 2, "unit-api"), false);
  assert.equal(rateLimited(ip, 2, "unit-api"), true);
  assert.equal(rateLimited(ip, 2, "unit-stream"), false);
});
