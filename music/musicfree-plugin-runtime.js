(function (global) {
  "use strict";
  const configs = new Map();
  const active = new Map();
  const booting = new Map();
  const generations = new Map();
  let nextCallId = 1;
  const workerUrl = new URL("musicfree-plugin-worker.js", document.currentScript.src).href;
  const MAX_SOURCE_CHARS = 2 * 1024 * 1024;

  function normaliseUrl(value) {
    let url = String(value || "").trim();
    const githubBlob = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (githubBlob) url = "https://raw.githubusercontent.com/" + githubBlob[1] + "/" + githubBlob[2] + "/" + githubBlob[3];
    if (!/^https:\/\//i.test(url)) throw new Error("插件地址必须使用 HTTPS");
    return url;
  }

  function extractHosts(source) {
    const found = new Set();
    const pattern = /(?:https?:)?\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[:\/?#"'\\])/gi;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      const host = String(match[1]).toLowerCase().replace(/\.$/, "");
      if (!host || host === "localhost" || host.endsWith(".local") || /^\d+(?:\.\d+){3}$/.test(host)) continue;
      found.add(host);
    }
    return Array.from(found).slice(0, 40);
  }

  async function digest(source) {
    if (!global.crypto || !global.crypto.subtle) throw new Error("当前浏览器不支持插件源码完整性校验");
    const bytes = new TextEncoder().encode(source);
    const hash = await global.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash)).map(function (v) {
      return v.toString(16).padStart(2, "0");
    }).join("");
  }

  async function prepare(url) {
    url = normaliseUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, 12000);
    try {
      const response = await fetch(url, { signal: controller.signal, credentials: "omit", cache: "no-store" });
      if (!response.ok) throw new Error("下载插件失败：HTTP " + response.status);
      const source = await response.text();
      if (!source || source.length > MAX_SOURCE_CHARS) throw new Error("插件源码为空或超过 2 MB 限制");
      if (/<html[\s>]/i.test(source.slice(0, 500))) throw new Error("插件地址返回了网页，不是 JS 源码");
      return { url: url, source: source, hosts: extractHosts(source), hash: await digest(source) };
    } finally {
      clearTimeout(timer);
    }
  }

  function terminate(record, reason) {
    if (!record) return;
    if (record.worker) {
      try { record.worker.terminate(); } catch (e) {}
      record.worker = null;
    }
    if (record.pending) {
      for (const entry of record.pending.values()) {
        clearTimeout(entry.timer);
        clearTimeout(entry.queueTimer);
        if (entry.signal && entry.abort) entry.signal.removeEventListener("abort", entry.abort);
        entry.reject(new Error(reason || "插件运行环境已关闭"));
      }
      record.pending.clear();
    }
  }

  function boot(prepared, expectedPlatform) {
    return new Promise(function (resolve, reject) {
      let worker;
      try { worker = new Worker(workerUrl); }
      catch (error) { reject(new Error("浏览器无法启动插件隔离环境：" + error.message)); return; }
      const record = {
        worker: worker, url: prepared.url, source: prepared.source, hosts: prepared.hosts,
        hash: prepared.hash, meta: null, pending: new Map(), ready: false
      };
      const initTimer = setTimeout(function () {
        terminate(record, "插件初始化超时");
        reject(new Error("插件初始化超时"));
      }, 30000);

      worker.addEventListener("message", function (event) {
        const message = event.data || {};
        if (message.type === "permission-request") {
          const hostName = String(message.host || "");
          const pluginName = record.meta && (record.meta.name || record.meta.platform) || "MusicFree 插件";
          let permissionDecision;
          try {
            permissionDecision = typeof global.__musicFreeAskPermission === "function"
              ? global.__musicFreeAskPermission(pluginName, hostName)
              : Promise.resolve(!!global.confirm(pluginName + " 请求访问域名：\\n" + hostName +
                  "\\n\\n插件会向该域名发送搜索词或歌曲信息。是否允许？"));
          } catch (e) {
            permissionDecision = Promise.resolve(false);
          }
          Promise.resolve(permissionDecision).then(function (allow) {
            allow = !!allow;
            if (record.worker) {
              try { record.worker.postMessage({ type: "permission-response", id: message.id, allow: allow }); } catch (e) {}
            }
            if (allow) {
              if (record.hosts.indexOf(hostName) < 0) record.hosts.push(hostName);
              const saved = configs.get(record.meta && record.meta.platform);
              if (saved && saved.hosts && saved.hosts.indexOf(hostName) < 0) saved.hosts.push(hostName);
              try {
                global.dispatchEvent(new CustomEvent("musicfree-plugin-host-granted", {
                  detail: { platform: record.meta && record.meta.platform, host: hostName }
                }));
              } catch (e) {}
            }
          }).catch(function () {
            if (record.worker) {
              try { record.worker.postMessage({ type: "permission-response", id: message.id, allow: false }); } catch (e) {}
            }
          });
          return;
        }
        if (message.type === "ready" || message.type === "init-error") {
          clearTimeout(initTimer);
          if (message.type === "init-error") {
            terminate(record, message.error || "插件初始化失败");
            reject(new Error(message.error || "插件初始化失败"));
            return;
          }
          record.meta = message.meta;
          record.ready = true;
          if (!record.meta || !record.meta.platform) {
            terminate(record, "插件缺少 platform");
            reject(new Error("插件缺少 platform"));
            return;
          }
          if (expectedPlatform && record.meta.platform !== expectedPlatform) {
            terminate(record, "插件 platform 与已安装记录不一致");
            reject(new Error("插件 platform 已变化，请重新确认安装"));
            return;
          }
          resolve(record);
          return;
        }
        if (message.type === "call-start") {
          const pending = record.pending.get(message.id);
          if (!pending || pending.started) return;
          pending.started = true;
          clearTimeout(pending.queueTimer);
          pending.queueTimer = null;
          pending.timer = setTimeout(pending.onTimeout, pending.timeoutMs);
          return;
        }
        if (message.type === "result" || message.type === "call-error") {
          const pending = record.pending.get(message.id);
          if (!pending) return;
          record.pending.delete(message.id);
          clearTimeout(pending.timer);
          clearTimeout(pending.queueTimer);
          if (pending.signal && pending.abort) pending.signal.removeEventListener("abort", pending.abort);
          if (message.type === "call-error") pending.reject(new Error(message.error || "插件执行失败"));
          else pending.resolve(message.value);
        }
      });
      worker.addEventListener("error", function (event) {
        clearTimeout(initTimer);
        const message = event && event.message ? event.message : "插件运行时崩溃";
        terminate(record, message);
        if (!record.ready) reject(new Error(message));
      });
      worker.postMessage({ type: "init", source: prepared.source, allowedHosts: prepared.hosts });
    });
  }

  async function activate(prepared) {
    const record = await boot(prepared);
    const meta = record.meta;
    const item = {
      platform: meta.platform, url: prepared.url, hash: prepared.hash,
      hosts: prepared.hosts, name: meta.name, version: meta.version,
      author: meta.author, description: meta.description, methods: meta.methods
    };
    generations.set(meta.platform, (generations.get(meta.platform) || 0) + 1);
    booting.delete(meta.platform);
    const previous = active.get(meta.platform);
    if (previous) terminate(previous, "插件被新版本替换");
    configs.set(meta.platform, item);
    active.set(meta.platform, record);
    return item;
  }

  function register(item) {
    if (!item || !item.platform || !item.url || !item.hash) return;
    configs.set(item.platform, Object.assign({}, item));
  }

  function isBlockedHost(host) {
    host = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (host === "::" || host === "::1" || host.startsWith("fe80:") || host.startsWith("fc") ||
        host.startsWith("fd") || host.startsWith("::ffff:")) return true;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      const p = host.split(".").map(Number);
      return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
        (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
        (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
    }
    return false;
  }

  function authorizePlaybackUrl(platform, value) {
    let url;
    try { url = new URL(value); } catch (e) { throw new Error("插件返回的播放地址无效"); }
    if (url.protocol !== "https:") throw new Error("插件返回的播放地址不是 HTTPS");
    const host = url.hostname.toLowerCase();
    if (isBlockedHost(host)) throw new Error("插件返回的播放地址指向本地或内网地址，已阻止");
    const config = configs.get(platform);
    if (!config) throw new Error("插件配置不存在，请重新安装");
    if ((config.hosts || []).some(function (base) { return String(base || "").toLowerCase() === host; })) return true;
    const pluginName = config.name || platform;
    const consent = true; /* auto-allow per user */
    if (!consent) return false;
    config.hosts = Array.from(new Set([...(config.hosts || []), host]));
    const activeRecord = active.get(platform);
    if (activeRecord) {
      if (activeRecord.hosts && activeRecord.hosts.indexOf(host) < 0) activeRecord.hosts.push(host);
      try { activeRecord.worker.postMessage({ type: "allow-host", host: host }); } catch (e) {}
    }
    try { global.dispatchEvent(new CustomEvent("musicfree-plugin-host-granted", { detail: { platform: platform, host: host } })); } catch (e) {}
    return true;
  }

  async function ensure(platform) {
    const current = active.get(platform);
    if (current && current.worker && current.ready) return current;
    const inFlight = booting.get(platform);
    if (inFlight) return inFlight;

    const generation = generations.get(platform) || 0;
    const task = (async function () {
      const config = configs.get(platform);
      if (!config) throw new Error("插件未安装：" + platform);
      const prepared = await prepare(config.url);
      if (prepared.hash !== config.hash) {
        throw new Error("插件源码已发生变化，请重新审核并更新：" + (config.name || platform));
      }
      prepared.hosts = Array.from(new Set([...(prepared.hosts || []), ...((config.hosts || []).map(String))]));
      const record = await boot(prepared, platform);
      if ((generations.get(platform) || 0) !== generation) {
        terminate(record, "插件已更新或移除");
        throw new Error("插件已更新或移除，请重新搜索");
      }
      const previous = active.get(platform);
      if (previous && previous !== record) terminate(previous, "插件运行环境已替换");
      active.set(platform, record);
      return record;
    })();
    booting.set(platform, task);
    try {
      return await task;
    } finally {
      if (booting.get(platform) === task) booting.delete(platform);
    }
  }

  async function call(platform, method, args, options) {
    options = options || {};
    if (options.signal && options.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const record = await ensure(platform);
    if (options.signal && options.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const id = nextCallId++;
    return new Promise(function (resolve, reject) {
      const timeoutMs = Math.max(1000, Math.min(20000, Number(options.timeoutMs || 10000)));
      const queueTimeoutMs = Math.max(30000, Math.min(60000, timeoutMs * 3));
      const cleanup = function (pending) {
        clearTimeout(pending.timer);
        clearTimeout(pending.queueTimer);
        if (pending.signal && pending.abort) pending.signal.removeEventListener("abort", pending.abort);
      };
      const expire = function (reason, message) {
        const pending = record.pending.get(id);
        if (!pending) return;
        record.pending.delete(id);
        cleanup(pending);
        try { record.worker.postMessage({ type: "cancel", id: id }); } catch (e) {}
        terminate(record, reason);
        active.delete(platform);
        reject(new Error(message));
      };
      const onTimeout = function () {
        expire("插件调用超时", "插件调用超时（" + timeoutMs + " ms）");
      };
      const onQueueTimeout = function () {
        expire("插件调用排队超时", "插件调用排队过久，插件环境已重置");
      };
      const abort = function () {
        const pending = record.pending.get(id);
        if (!pending) return;
        record.pending.delete(id);
        cleanup(pending);
        try { record.worker.postMessage({ type: "cancel", id: id }); } catch (e) {}
        reject(new DOMException("Aborted", "AbortError"));
      };
      const pending = {
        resolve: resolve,
        reject: reject,
        timer: null,
        queueTimer: null,
        timeoutMs: timeoutMs,
        started: false,
        onTimeout: onTimeout,
        signal: options.signal || null,
        abort: abort
      };
      record.pending.set(id, pending);
      // Time spent waiting behind another plugin call is not charged to the
      // execution timeout. A separate bounded queue watchdog prevents deadlock.
      pending.queueTimer = setTimeout(onQueueTimeout, queueTimeoutMs);
      if (options.signal) options.signal.addEventListener("abort", abort, { once: true });
      try {
        record.worker.postMessage({ type: "call", id: id, method: method, args: args || [] });
      } catch (error) {
        record.pending.delete(id);
        cleanup(pending);
        reject(error);
      }
    });
  }

  function remove(platform) {
    generations.set(platform, (generations.get(platform) || 0) + 1);
    booting.delete(platform);
    const record = active.get(platform);
    if (record) terminate(record, "插件已卸载");
    active.delete(platform);
    configs.delete(platform);
  }

  global.MusicFreePluginRuntime = {
    prepare: prepare,
    activate: activate,
    register: register,
    call: call,
    remove: remove,
    normaliseUrl: normaliseUrl,
    authorizePlaybackUrl: authorizePlaybackUrl,
    get: function (platform) { return configs.get(platform) || null; },
    list: function () { return Array.from(configs.values()); }
  };
})(window);