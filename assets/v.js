// Vigia: <script src="https://<hub>/v.js" data-key="vgb_..." defer></script>
(function () {
  try {
    var PAUSE = "vigia-pause";
    var s = document.currentScript, key = s && s.dataset.key;
    if (!s || !s.src || !key) return;
    var url = new URL(s.src).origin + "/api/v1/browser-events";
    var sent = 0, seen = {};
    // Chrome "at fn (url:l:c)", Firefox/Safari "fn@url:l:c"
    var FRAME = /^\s*(?:at\s+(?:(.+?)\s+\()?|([^@]*)@)(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?\s*$/;
    var EXT = /(chrome|moz|safari)-extension:/;
    var paused = function () {
      try { return localStorage[PAUSE] > Date.now(); } catch (e) {}
    };
    var pause = function (sec) {
      try { localStorage[PAUSE] = Date.now() + (sec > 0 ? +sec : 3600) * 1000; } catch (e) {}
    };
    var frames = function (stack) {
      var out = [];
      String(stack || "").split("\n").forEach(function (line) {
        try {
          var m = out.length < 10 && FRAME.exec(line), u = m && new URL(m[3]);
          if (u && u.origin === location.origin) {
            out.push({ fn: (m[1] || m[2] || "").replace(/[^\w$.<> \[\]]/g, "").trim().slice(0, 80), file: u.origin + u.pathname, line: +m[4], col: +m[5] });
          }
        } catch (e) {}
      });
      return out;
    };
    var report = function (kind, message, stack, file) {
      try {
        message = String(message).slice(0, 300);
        var path = location.pathname, dup = message + " " + path;
        if (!message || message === "Script error." || /^ResizeObserver loop/.test(message)) return;
        if (EXT.test(file || "") || EXT.test(stack || "")) return;
        if (file && new URL(file).origin !== location.origin) return;
        if (seen[dup] || sent >= 5 || paused()) return;
        seen[dup] = 1;
        sent++;
        var json = JSON.stringify({ key: key, message: message, frames: frames(stack), path: path, release: s.dataset.release, environment: s.dataset.env, kind: kind });
        // fetch first (readable answer, so it can pause); sendBeacon only without fetch
        if (typeof fetch !== "function") return void (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([json], { type: "text/plain" })));
        fetch(url, { method: "POST", body: json, keepalive: true, mode: "cors", credentials: "omit", headers: { "content-type": "text/plain" } }).then(function (r) {
          var h = r.headers.get("x-vigia-pause");
          if (r.status === 403 || r.status === 429 || h) pause(h);
        }, function () {
          pause(); // a 403 has no CORS header: fetch rejects
        }).catch(function () {});
      } catch (e) {}
    };
    window.addEventListener("error", function (e) {
      try { report("error", e.message || (e.error && e.error.message), e.error && e.error.stack, e.filename); } catch (x) {}
    });
    window.addEventListener("unhandledrejection", function (e) {
      try {
        var r = e.reason;
        report("unhandledrejection", r == null ? "unhandled rejection" : r.message || r, r && r.stack);
      } catch (x) {}
    });
  } catch (e) {}
})();
