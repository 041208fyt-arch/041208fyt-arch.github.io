const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto, createHash } = require("node:crypto");
const { TextEncoder } = require("node:util");

const runtimeSource = fs.readFileSync(
  new URL("../musicfree-plugin-runtime.js", `file://${__filename}`),
  "utf8"
);
const workerSource = fs.readFileSync(
  new URL("../musicfree-plugin-worker.js", `file://${__filename}`),
  "utf8"
);
const mockPluginSource = 'module.exports = { platform: "mock", name: "Mock plugin" };';
const mockPluginHash = createHash("sha256").update(mockPluginSource).digest("hex");

function makeHarness(options = {}) {
  const workers = [];
  const hostPrompts = [];
  let fetchCount = 0;
  let initCount = 0;

  class FakeWorker {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.messages = [];
      this.cancelled = [];
      this.terminated = false;
      workers.push(this);
    }

    addEventListener(type, listener) {
      const current = this.listeners.get(type) || [];
      current.push(listener);
      this.listeners.set(type, current);
    }

    emit(type, data) {
      for (const listener of this.listeners.get(type) || []) {
        listener({ data, message: data && data.error });
      }
    }

    postMessage(message) {
      if (this.terminated) throw new Error("Worker is terminated");
      this.messages.push(message);

      if (message.type === "init") {
        initCount += 1;
        setTimeout(() => {
          if (this.terminated) return;
          this.emit("message", {
            type: "ready",
            meta: {
              platform: "mock",
              name: "Mock plugin",
              methods: ["search", "getMediaSource"]
            }
          });
        }, options.initDelayMs ?? 8);
        return;
      }

      if (message.type === "cancel") {
        this.cancelled.push(message.id);
        return;
      }

      if (message.type === "call") {
        if (message.method === "hold") return;
        setTimeout(() => {
          if (this.terminated) return;
          this.emit("message", {
            type: "result",
            id: message.id,
            value: message.args && message.args[0]
          });
        }, 0);
      }
    }

    terminate() {
      this.terminated = true;
    }
  }

  const windowObject = {
    crypto: webcrypto,
    confirm(message) {
      hostPrompts.push(message);
      return options.confirmResult !== false;
    },
    dispatchEvent() {},
  };

  const context = {
    window: windowObject,
    document: {
      currentScript: {
        src: "https://example.test/music/musicfree-plugin-runtime.js"
      }
    },
    Worker: FakeWorker,
    URL,
    fetch: async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        text: async () => mockPluginSource
      };
    },
    AbortController,
    DOMException,
    TextEncoder,
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    setTimeout,
    clearTimeout,
    Map,
    Set,
    Promise,
    Uint8Array,
    Error,
  };

  vm.runInNewContext(runtimeSource, context, {
    filename: "musicfree-plugin-runtime.js"
  });

  windowObject.MusicFreePluginRuntime.register({
    platform: "mock",
    url: "https://plugins.example.test/mock.js",
    hash: mockPluginHash,
    hosts: [],
    name: "Mock plugin"
  });

  return {
    runtime: windowObject.MusicFreePluginRuntime,
    workers,
    hostPrompts,
    get fetchCount() { return fetchCount; },
    get initCount() { return initCount; }
  };
}

test("concurrent cold calls share one source download and one Worker bootstrap", async () => {
  const harness = makeHarness();
  const [first, second] = await Promise.all([
    harness.runtime.call("mock", "search", ["first"]),
    harness.runtime.call("mock", "search", ["second"])
  ]);

  assert.equal(first, "first");
  assert.equal(second, "second");
  assert.equal(harness.fetchCount, 1);
  assert.equal(harness.initCount, 1);
  assert.equal(harness.workers.length, 1);
});

test("aborting one search cancels only that call and keeps the Worker warm", async () => {
  const harness = makeHarness();
  const controller = new AbortController();
  const pending = harness.runtime.call("mock", "hold", ["discard"], {
    signal: controller.signal,
    timeoutMs: 5000
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  const worker = harness.workers[0];
  assert.ok(worker);
  assert.equal(worker.terminated, false);

  controller.abort();
  await assert.rejects(pending, (error) => error && error.name === "AbortError");
  assert.equal(worker.terminated, false);
  assert.equal(worker.cancelled.length, 1);

  const next = await harness.runtime.call("mock", "search", ["still-warm"]);
  assert.equal(next, "still-warm");
  assert.equal(harness.workers.length, 1);
  assert.equal(harness.initCount, 1);
});

test("playback URL authorization rejects insecure/private URLs and remembers consent", () => {
  const harness = makeHarness();
  harness.runtime.register({
    platform: "mock",
    url: "https://plugins.example.test/mock.js",
    hash: "test-hash",
    hosts: ["api.example.com"],
    name: "Mock plugin"
  });

  assert.equal(
    harness.runtime.authorizePlaybackUrl("mock", "https://api.example.com/audio.mp3"),
    true
  );
  assert.equal(
    harness.runtime.authorizePlaybackUrl("mock", "https://cdn.example.net/audio.mp3"),
    true
  );
  assert.equal(harness.hostPrompts.length, 1);
  assert.ok(harness.hostPrompts[0].includes("cdn.example.net"));
  assert.throws(
    () => harness.runtime.authorizePlaybackUrl("mock", "http://cdn.example.net/audio.mp3"),
    /不是 HTTPS/
  );
  assert.throws(
    () => harness.runtime.authorizePlaybackUrl("mock", "https://127.0.0.1/audio.mp3"),
    /本地或内网/
  );
});


test("worker forwards cancellation to the active plugin HTTP request", async () => {
  const outbound = [];
  const listeners = new Map();
  const fetchCalls = [];

  const sandbox = {
    location: { href: "https://example.test/music/" },
    postMessage(message) { outbound.push(message); },
    addEventListener(type, listener) {
      const current = listeners.get(type) || [];
      current.push(listener);
      listeners.set(type, current);
    },
    fetch(url, init = {}) {
      fetchCalls.push({ url, init });
      return new Promise((resolve, reject) => {
        const signal = init.signal;
        if (!signal) {
          reject(new Error("Worker fetch did not receive an AbortSignal"));
          return;
        }
        if (signal.aborted) {
          const error = new Error("Aborted");
          error.name = "AbortError";
          reject(error);
          return;
        }
        signal.addEventListener("abort", () => {
          const error = new Error("Aborted");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      });
    },
    URL,
    URLSearchParams,
    Headers,
    AbortController,
    DOMException,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    console
  };
  sandbox.self = sandbox;

  vm.runInNewContext(workerSource, sandbox, {
    filename: "musicfree-plugin-worker.js"
  });

  const onMessage = listeners.get("message")[0];
  assert.equal(typeof onMessage, "function");

  const pluginSource =
    'module.exports = { platform: "mock", search: function () { return fetch("https://api.example.com/search"); } };';

  await onMessage({
    data: {
      type: "init",
      source: pluginSource,
      allowedHosts: ["api.example.com"]
    }
  });
  assert.equal(outbound[0].type, "ready");

  const callTask = onMessage({
    data: { type: "call", id: 42, method: "search", args: [] }
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCalls.length, 1);
  const requestSignal = fetchCalls[0].init.signal;
  assert.ok(requestSignal);

  await onMessage({ data: { type: "cancel", id: 42 } });
  await callTask;

  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(outbound.map((message) => message.type), ["ready"]);
});
