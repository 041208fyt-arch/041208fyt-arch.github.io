(function () {
  "use strict";
  let pluginDefinition = null;
  let allowedHosts = [];
  const activeCalls = new Map();
  let activeInvocationId = null;
  // Plugin methods share one worker-global fetch wrapper; serialize calls so the
  // invocation id stays bound through every await in the active async method.
  let invocationQueue = Promise.resolve();
  const nativeFetch = self.fetch.bind(self);
  const sendToHost = self.postMessage.bind(self);
  Object.defineProperty(self, "postMessage", {
    value: function () { throw new Error("插件不能直接向宿主发送内部消息"); },
    writable: false,
    configurable: false
  });

  function isPrivateHost(host) {
    host = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("::ffff:")) return true;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      const p = host.split(".").map(Number);
      return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
        (p[0] === 169 && p[1] === 254) ||
        (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
        (p[0] === 192 && p[1] === 168) ||
        (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
    }
    return false;
  }

  function asUrl(input) {
    let raw = typeof input === "string" ? input : input && input.url;
    if (!raw) throw new Error("插件网络请求缺少 URL");
    if (String(raw).startsWith("//")) raw = "https:" + raw;
    return new URL(raw, self.location.href);
  }

  let nextPermissionId = 1;
  const pendingPermissions = new Map();

  async function assertAllowed(input, signal) {
    const url = asUrl(input);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:") throw new Error("插件网络请求仅允许 HTTPS");
    if (isPrivateHost(host)) throw new Error("插件不能访问本地或内网地址");
    const allowed = allowedHosts.some(function (base) { return host === base; });
    if (!allowed) {
      const permissionId = nextPermissionId++;
      const granted = await new Promise(function (resolve) {
        let settled = false;
        let timer = null;
        const finish = function (value) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          pendingPermissions.delete(permissionId);
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(!!value);
        };
        const onAbort = function () { finish(false); };
        timer = setTimeout(function () { finish(false); }, 25000);
        pendingPermissions.set(permissionId, finish);
        if (signal) {
          if (signal.aborted) finish(false);
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        if (!settled) sendToHost({ type: "permission-request", id: permissionId, host: host });
      });
      if (!granted) throw new Error("未获准访问插件域名：" + host);
      allowedHosts.push(host);
    }
    if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
    return url;
  }

  async function restrictedFetch(input, init) {
    const invocationId = activeInvocationId;
    const callController = invocationId == null ? null : activeCalls.get(invocationId);
    const signal = callController ? callController.signal : null;
    const url = await assertAllowed(input, signal);
    const options = Object.assign({}, init || {}, { credentials: "omit", redirect: "error" });
    let linkedController = null, detachSignals = null;
    if (signal) {
      const externalSignal = options.signal || null;
      if (!externalSignal) options.signal = signal;
      else if (externalSignal !== signal) {
        linkedController = new AbortController();
        const abortBoth = function () { linkedController.abort(); };
        if (externalSignal.aborted || signal.aborted) linkedController.abort();
        else {
          externalSignal.addEventListener("abort", abortBoth, { once: true });
          signal.addEventListener("abort", abortBoth, { once: true });
        }
        detachSignals = function () {
          externalSignal.removeEventListener("abort", abortBoth);
          signal.removeEventListener("abort", abortBoth);
        };
        options.signal = linkedController.signal;
      }
    }
    try {
      const proxyUrl = "https://my-music-resolver.theo-music-66fef5.workers.dev/proxy?k=NOzC8J4ak70c4jly2Dh1B9iAP3cMlO0d&u=" + encodeURIComponent(url.href);
      const response = await nativeFetch(proxyUrl, options);

      return response;
    } finally { if (detachSignals) detachSignals(); }
  }

  try {
    Object.defineProperty(self, "fetch", {
      value: restrictedFetch, writable: false, configurable: false
    });
  } catch (e) {
    self.fetch = restrictedFetch;
  }

  ["XMLHttpRequest", "WebSocket", "EventSource", "WebTransport",
   "RTCPeerConnection", "Worker", "SharedWorker", "BroadcastChannel",
   "MessageChannel", "indexedDB", "caches", "localStorage", "sessionStorage"].forEach(function (key) {
    try { Object.defineProperty(self, key, { value: undefined, writable: false, configurable: false }); }
    catch (e) { try { self[key] = undefined; } catch (_) {} }
  });

  try {
    Object.defineProperty(self, "importScripts", {
      value: function () { throw new Error("插件不能加载额外脚本"); },
      writable: false, configurable: false
    });
  } catch (e) {}

  function appendParams(url, params) {
    if (!params || typeof params !== "object") return url;
    const target = new URL(url, self.location.href);
    Object.keys(params).forEach(function (key) {
      const value = params[key];
      if (value === undefined || value === null) return;
      if (Array.isArray(value)) value.forEach(function (v) { target.searchParams.append(key, String(v)); });
      else target.searchParams.set(key, String(value));
    });
    return target.href;
  }

  function makeAxios(defaults) {
    defaults = defaults || {};
    async function request(config, extra) {
      if (typeof config === "string") config = Object.assign({}, extra || {}, { url: config });
      config = Object.assign({}, defaults, config || {});
      let url = config.url || "";
      if (config.baseURL && !/^https:\/\//i.test(url) && !String(url).startsWith("//")) {
        url = String(config.baseURL).replace(/\/+$/, "") + "/" + String(url).replace(/^\/+/, "");
      }
      url = appendParams(url, config.params);
      const controller = new AbortController();
      const timeout = Number(config.timeout || defaults.timeout || 10000);
      const timer = timeout > 0 ? setTimeout(function () { controller.abort(); }, Math.min(timeout, 20000)) : null;
      if (config.signal) {
        if (config.signal.aborted) controller.abort();
        else config.signal.addEventListener("abort", function () { controller.abort(); }, { once: true });
      }
      const safeHeaders = {};
      const blockedHeaders = new Set(["host", "content-length", "connection", "transfer-encoding",
        "user-agent", "origin", "referer", "cookie", "set-cookie", "accept-encoding"]);
      Object.keys(config.headers || {}).forEach(function (key) {
        if (!blockedHeaders.has(String(key).toLowerCase())) safeHeaders[key] = config.headers[key];
      });
      const headers = new Headers(safeHeaders);
      let body = config.data;
      if (body && typeof body === "object" &&
          !(body instanceof ArrayBuffer) && !(body instanceof Blob) &&
          !(body instanceof FormData) && !(body instanceof URLSearchParams)) {
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
        body = JSON.stringify(body);
      }
      try {
        const response = await self.fetch(url, {
          method: config.method || "GET",
          headers: headers,
          body: body,
          signal: controller.signal,
          credentials: "omit"
        });
        let data;
        const type = String(config.responseType || "").toLowerCase();
        if (type === "arraybuffer") data = await response.arrayBuffer();
        else if (type === "blob") data = await response.blob();
        else if (type === "text") data = await response.text();
        else {
          const text = await response.text();
          const contentType = response.headers.get("content-type") || "";
          if (type === "json" || /json/i.test(contentType)) {
            try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
          } else data = text;
        }
        const headersObject = {};
        response.headers.forEach(function (v, k) { headersObject[k] = v; });
        const result = {
          data: data, status: response.status, statusText: response.statusText,
          headers: headersObject, config: config
        };
        if (!response.ok) {
          const error = new Error("HTTP " + response.status);
          error.response = result;
          error.config = config;
          throw error;
        }
        return result;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    request.get = function (url, config) { return request(Object.assign({}, config || {}, { method: "GET", url: url })); };
    request.delete = function (url, config) { return request(Object.assign({}, config || {}, { method: "DELETE", url: url })); };
    request.head = function (url, config) { return request(Object.assign({}, config || {}, { method: "HEAD", url: url })); };
    request.options = function (url, config) { return request(Object.assign({}, config || {}, { method: "OPTIONS", url: url })); };
    request.post = function (url, data, config) { return request(Object.assign({}, config || {}, { method: "POST", url: url, data: data })); };
    request.put = function (url, data, config) { return request(Object.assign({}, config || {}, { method: "PUT", url: url, data: data })); };
    request.patch = function (url, data, config) { return request(Object.assign({}, config || {}, { method: "PATCH", url: url, data: data })); };
    request.create = function (config) { return makeAxios(Object.assign({}, defaults, config || {})); };
    request.request = request;
    request.default = request;
    request.all = Promise.all.bind(Promise);
    request.spread = function (fn) { return function (items) { return fn.apply(null, items); }; };
    request.isAxiosError = function (error) { return !!(error && error.response); };
    request.defaults = defaults;
    request.default = request;
    request.CancelToken = {
      source: function () {
        const controller = new AbortController();
        return {
          token: { promise: new Promise(function (resolve) {
            controller.signal.addEventListener("abort", function () { resolve({ __CANCEL__: true }); }, { once: true });
          }), signal: controller.signal },
          cancel: function () { controller.abort(); }
        };
      }
    };
    request.isCancel = function (error) { return !!(error && error.__CANCEL__); };
    request.interceptors = {
      request: { use: function () { return 0; }, eject: function () {} },
      response: { use: function () { return 0; }, eject: function () {} }
    };
    return request;
  }

  function qsStringify(value) {
    const out = [];
    Object.keys(value || {}).forEach(function (key) {
      const item = value[key];
      if (item === undefined || item === null) return;
      if (Array.isArray(item)) item.forEach(function (v) {
        out.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(v)));
      });
      else if (typeof item === "object") {
        Object.keys(item).forEach(function (k) {
          out.push(encodeURIComponent(key + "[" + k + "]") + "=" + encodeURIComponent(String(item[k])));
        });
      } else out.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(item)));
    });
    return out.join("&");
  }

  function qsParse(value) {
    const out = {};
    new URLSearchParams(String(value || "").replace(/^\?/, "")).forEach(function (v, k) {
      if (Object.prototype.hasOwnProperty.call(out, k)) {
        if (!Array.isArray(out[k])) out[k] = [out[k]];
        out[k].push(v);
      } else out[k] = v;
    });
    return out;
  }

  function requireModule(name) {
    if (name === "axios") return makeAxios();
    if (name === "url") return {
      URL: URL, URLSearchParams: URLSearchParams,
      parse: function (value) {
        const u = new URL(value, self.location.href);
        return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname,
          port: u.port, pathname: u.pathname, search: u.search, query: u.search.replace(/^\?/, ""),
          hash: u.hash, path: u.pathname + u.search };
      },
      format: function (value) { return value instanceof URL ? value.href : new URL(value.href || value).href; },
      resolve: function (base, relative) { return new URL(relative, base).href; }
    };
    if (name === "qs" || name === "querystring") return { stringify: qsStringify, parse: qsParse };
    if (name === "lodash" || name === "_") return {
      get: function (obj, path, fallback) {
        const parts = Array.isArray(path) ? path : String(path).split(".");
        let cur = obj;
        for (const part of parts) { if (cur == null) return fallback; cur = cur[part]; }
        return cur == null ? fallback : cur;
      },
      uniq: function (arr) { return Array.from(new Set(arr || [])); },
      uniqBy: function (arr, key) {
        const seen = new Set(); return (arr || []).filter(function (item) {
          const value = typeof key === "function" ? key(item) : item && item[key];
          if (seen.has(value)) return false; seen.add(value); return true;
        });
      },
      chunk: function (arr, size) {
        const out = []; for (let i = 0; i < (arr || []).length; i += size) out.push(arr.slice(i, i + size)); return out;
      },
      flatten: function (arr) { return (arr || []).reduce(function (a, v) { return a.concat(v); }, []); },
      isNil: function (v) { return v == null; }
    };
    throw new Error("暂不兼容插件依赖：" + name);
  }

  function plainMeta(definition) {
    const platform = String(definition.platform || "").trim();
    if (!platform) throw new Error("插件缺少 platform 字段");
    const methods = ["search", "getMediaSource", "getMusicInfo", "getLyric",
      "getAlbumInfo", "getArtistWorks", "getPlaylistInfo", "getTopLists",
      "getTopListDetail", "getRecommendPlaylistTags", "getRecommendPlaylistsByTag",
      "getMusicComments", "importMusicItem", "importPlaylist"].filter(function (key) {
        return typeof definition[key] === "function";
      });
    if (methods.indexOf("search") < 0) throw new Error("插件未实现 search(query, page, type)");
    return {
      platform: platform,
      name: String(definition.name || definition.title || platform),
      version: String(definition.version || ""),
      author: String(definition.author || ""),
      description: String(definition.description || ""),
      srcUrl: String(definition.srcUrl || ""),
      methods: methods
    };
  }

  self.addEventListener("message", async function (event) {
    const message = event.data || {};
    if (message.type === "permission-response") {
      const resolvePermission = pendingPermissions.get(message.id);
      if (resolvePermission) resolvePermission(message.allow === true);
      return;
    }
    if (message.type === "allow-host") {
      const host = String(message.host || "").toLowerCase();
      if (host && !isPrivateHost(host) && allowedHosts.indexOf(host) < 0) allowedHosts.push(host);
      return;
    }
    if (message.type === "cancel") {
      const controller = activeCalls.get(message.id);
      if (controller) controller.abort();
      return;
    }
    if (message.type === "init") {
      try {
        allowedHosts = Array.isArray(message.allowedHosts)
          ? message.allowedHosts.map(function (h) { return String(h).toLowerCase(); }) : [];
        const source = String(message.source || "").replace(/^#!.*\n/, "");
        if (/\bimport\s*\(/.test(source)) throw new Error("暂不支持使用动态 import 的插件");
        const module = { exports: {} };
        const factory = new Function("module", "exports", "require", "__filename", "__dirname", source);
        factory(module, module.exports, requireModule, "musicfree-plugin.js", "/plugins");
        pluginDefinition = module.exports && (module.exports.default || module.exports);
        if (!pluginDefinition || typeof pluginDefinition !== "object") {
          throw new Error("插件没有导出有效的 MusicFree 定义对象");
        }
        const meta = plainMeta(pluginDefinition);
        sendToHost({ type: "ready", meta: meta });
      } catch (error) {
        sendToHost({ type: "init-error", error: String(error && error.message || error) });
      }
      return;
    }
    if (message.type === "call") {
      const id = message.id;
      const controller = new AbortController();
      activeCalls.set(id, controller);

      const executeCall = async function () {
        try {
          // A call may have been cancelled while waiting behind another plugin call.
          if (controller.signal.aborted) return;
          if (!pluginDefinition) throw new Error("插件运行环境尚未初始化");
          const fn = pluginDefinition[message.method];
          if (typeof fn !== "function") throw new Error("插件不支持 " + message.method);

          const previousInvocation = activeInvocationId;
          let result;
          activeInvocationId = id;
          try {
            // Keep the invocation id active until the async plugin method settles.
            result = await fn.apply(pluginDefinition, Array.isArray(message.args) ? message.args : []);
          } finally {
            activeInvocationId = previousInvocation;
          }

          if (!controller.signal.aborted) sendToHost({ type: "result", id: id, value: result });
        } catch (error) {
          if (!controller.signal.aborted)
            sendToHost({ type: "call-error", id: id, error: String(error && error.message || error) });
        } finally {
          activeCalls.delete(id);
        }
      };

      // This worker has one global fetch wrapper/context slot. Running plugin
      // methods concurrently would cross-wire invocation IDs and abort signals.
      invocationQueue = invocationQueue.then(executeCall, executeCall);
    }
  });
})();