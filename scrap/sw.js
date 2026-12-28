/**
 * 部件報廢申請單 Service Worker（離線優先）
 *
 * scope：由 scrap-form.html 以 register('sw.js', {scope: './'}) 註冊，只控制 /factory-dashboard/scrap/ 底下的頁面，
 *        不影響 repo 其他看板。
 * 策略：
 *   - scope 內的 HTML / JS 等：network-first（逾時或失敗時回傳快取）
 *   - Apps Script（script.google.com / script.googleusercontent.com）：一律不攔截、不快取
 *   - Google Fonts：cache-first，連不上時回空的 CSS / 字型，頁面改用系統字型，不會卡住
 * 更新：改程式後把 CACHE 版本號 +1，啟用時會刪掉舊的 scrap-* 快取。
 */
var CACHE = 'scrap-v2';
var PRECACHE = ['scrap-form.html', 'scrap-config.js', 'manifest.json', '../icons/scrap-form-192.png', '../icons/scrap-form-512.png'];
var NETWORK_TIMEOUT = 5000;
var FONT_TIMEOUT = 3000;

var SCOPE = self.registration.scope;  // 例如 https://xxx.github.io/factory-dashboard/scrap/

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // 逐檔快取，單檔失敗不讓整個安裝失敗
      return Promise.all(PRECACHE.map(function (path) {
        var url = new URL(path, SCOPE).href;
        return fetch(url, { cache: 'reload' })
          .then(function (res) { if (res.ok) return cache.put(url, res); })
          .catch(function () { /* ignore */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k.indexOf('scrap-') === 0 && k !== CACHE;  // 只清自己的舊版快取
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  if (/(^|\.)script\.google(usercontent)?\.com$/.test(url.hostname)) return;  // Apps Script：交給瀏覽器，不快取

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(fontRequest(req, url));
    return;
  }

  // ../icons/ 在 scope 外，列在 PRECACHE 的也走 network-first，離線時才拿得到圖示
  if (url.origin === self.location.origin && (req.url.indexOf(SCOPE) === 0 || isPrecached(url))) {
    e.respondWith(networkFirst(req, url));
  }
  // 其他請求不攔截
});

function isPrecached(url) {
  var key = url.origin + url.pathname;
  return PRECACHE.some(function (path) { return new URL(path, SCOPE).href === key; });
}

function timeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
    promise.then(function (v) { clearTimeout(t); resolve(v); }, function (err) { clearTimeout(t); reject(err); });
  });
}

function networkFirst(req, url) {
  var key = url.origin + url.pathname;  // 去掉 query，避免同一檔案存多份
  return timeout(fetch(req), NETWORK_TIMEOUT)
    .then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { return c.put(key, copy); });
      }
      return res;
    })
    .catch(function () {
      return caches.match(key, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        if (req.mode === 'navigate') {
          return caches.match(new URL('scrap-form.html', SCOPE).href).then(function (page) {
            return page || offlineResponse();
          });
        }
        return offlineResponse();
      });
    });
}

function fontRequest(req, url) {
  return caches.match(req).then(function (hit) {
    if (hit) return hit;
    return timeout(fetch(req), FONT_TIMEOUT)
      .then(function (res) {
        if (res && (res.ok || res.type === 'opaque')) {
          var copy = res.clone();
          caches.open(CACHE).then(function (c) { return c.put(req, copy); });
        }
        return res;
      })
      .catch(function () {
        // 字型拿不到：CSS 回空白樣式表、字型檔回 404，頁面直接用 Microsoft JhengHei / Noto Sans TC
        return url.hostname === 'fonts.googleapis.com'
          ? new Response('/* fonts offline */', { headers: { 'Content-Type': 'text/css' } })
          : new Response('', { status: 404, statusText: 'font offline' });
      });
  });
}

function offlineResponse() {
  return new Response('離線中，且沒有快取', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
