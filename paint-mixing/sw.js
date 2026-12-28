/**
 * 調漆紀錄表 Service Worker（比照 scrap/sw.js）
 *
 * scope：由 paint-mixing.html 以 register('sw.js', {scope: './'}) 註冊，只控制 /factory-dashboard/paint-mixing/ 底下的頁面，
 *        不影響 scrap/ 或 repo 其他看板。
 * 策略：
 *   - scope 內的 HTML / manifest / 圖示：network-first（逾時或失敗時回傳快取），平板只要連線就拿到新版
 *   - Apps Script（script.google.com / script.googleusercontent.com）：一律不攔截、不快取；上傳是 POST，本來就不經過快取
 * 更新：改程式後把 CACHE 版本號 +1，啟用時會刪掉舊的 paint-mixing-* 快取。
 */
var CACHE = 'paint-mixing-v9';
var PRECACHE = ['paint-mixing.html', 'manifest.json', '../icons/paint-mixing-192.png', '../icons/paint-mixing-512.png'];
var NETWORK_TIMEOUT = 5000;

var SCOPE = self.registration.scope;  // 例如 https://xxx.github.io/factory-dashboard/paint-mixing/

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
        return k.indexOf('paint-mixing-') === 0 && k !== CACHE;  // 只清自己的舊版快取
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;  // 上傳（POST）不攔截、不快取
  var url = new URL(req.url);

  if (/(^|\.)script\.google(usercontent)?\.com$/.test(url.hostname)) return;  // Apps Script：交給瀏覽器，不快取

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
          return caches.match(new URL('paint-mixing.html', SCOPE).href).then(function (page) {
            return page || offlineResponse();
          });
        }
        return offlineResponse();
      });
    });
}

function offlineResponse() {
  return new Response('離線中，且沒有快取', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}
