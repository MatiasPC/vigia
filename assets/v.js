// Vigia browser errors: <script src="https://<hub>/v.js" data-key="vgb_..." data-release data-env defer></script>
(function () {
  var PAUSE = "vigia-pause";
  try {
    var s = document.currentScript, key = s && s.dataset.key;
    if (!s || !s.src || !key) return;
    var url = new URL(s.src).origin + "/api/v1/browser-events";
    var sent = 0, seen = {};
    // Chrome "at fn (url:l:c)", Firefox/Safari "fn@url:l:c"
    var FRAME = /^\s*(?:at\s+(?:(.+?)\s+\()?|([^@\s]*)@)(https?:\/\/[^\s()]+?):(\d+):(\d+)\)?\s*$/;
    var EXT = /(chrome|moz|safari)-extension:/;

    var paused = function () {
      try { return Number(localStorage[PAUSE]) > Date.now(); } catch (e) { return false; }
    };
    var pause = function (sec) {
      try {
        sec = Number(sec);
        localStorage[PAUSE] = Date.now() + (sec > 0 ? sec : 3600) * 1000;
      } catch (e) {}
    };
    var frames = function (stack) {
      var out = [];
      String(stack || "").split("\n").forEach(function (line) {
        var m = out.length < 10 && FRAME.exec(line);
        try {
          if (m && new URL(m[3]).origin === location.origin) {
            out.push({ fn: (m[1] || m[2] || "").replace(/[^\w$.<> \[\]]/g, "").slice(0, 80), file: m[3], line: +m[4], col: +m[5] });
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
        if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([json], { type: "text/plain" }))) return;
        fetch(url, { method: "POST", body: json, keepalive: true, mode: "cors", credentials: "omit" }).then(function (r) {
          var h = r.headers.get("x-vigia-pause");
          if (r.status === 403 || r.status === 429 || h) pause(h);
        }, function () {
          pause(); // a 403 has no CORS header, so the page sees a rejected fetch: treat it as a pause too
        });
      } catch (e) {}
    };

    window.addEventListener("error", function (e) {
      try { report("error", e.message || (e.error && e.error.message), e.error && e.error.stack, e.filename); } catch (x) {}
    });
    window.addEventListener("unhandledrejection", function (e) {
      try {
        var r = e.reason;
        report("unhandledrejection", r && r.message ? r.message : r, r && r.stack);
      } catch (x) {}
    });
  } catch (e) {}
})();
