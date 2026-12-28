import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");

function section(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing section start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return source.slice(from, to);
}

function fingerprint(source) {
  // Stable, dependency-free 64-bit FNV-1a over UTF-16 code units.
  let hash = 14695981039346656037n;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    hash ^= BigInt(code & 255);
    hash = BigInt.asUintN(64, hash * 1099511628211n);
    hash ^= BigInt(code >>> 8);
    hash = BigInt.asUintN(64, hash * 1099511628211n);
  }
  return hash.toString(16).padStart(16, "0");
}

const protectedSections = [
  ["MusicFree title/artist scoring and candidate acceptance",
    html, "function normalizeMusicMatchText(", "function registerMusicFreeProvider(",
    "d291a49986ec153b"],
  ["YouTube title/artist scoring and candidate ordering",
    html, "  normalizeText(value){", "  /* Select the best estimated-quality audio-only format",
    "73dd9978a4ec78b6"],
  ["Worker candidate scoring",
    worker, "function scoreCandidate(", "function rankCandidates(",
    "2c689ef61ab7f112"],
  ["Worker candidate ranking",
    worker, "function rankCandidates(", "/* ---------------- format picking",
    "bc751e34d59e45c8"],
  ["Track identity key",
    html, "const trackKey=", ";\nconst sleep=",
    "86564b8c68200479"],
  ["MusicFree primary search, title-only retry and candidate ordering",
    html, "    let rankedChoices=[];", "    if(!choice)throw new Error",
    "e60d7d16744b73da"],
  ["Worker-failure YouTube search fallback",
    html, "      let backup;", "      if(seq!==matchSeq||controller.signal.aborted)return;\n      currentProviderId=\"youtube\";",
    "cecb27883a06b885"]
];

for (const [label, source, start, end, expected] of protectedSections) {
  test(`${label} remains unchanged`, () => {
    assert.equal(fingerprint(section(source, start, end)), expected);
  });
}
