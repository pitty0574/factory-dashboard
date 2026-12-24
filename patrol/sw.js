/**
 * 工廠巡檢 Service Worker（比照 paint-mixing/sw.js）
 *
 * scope：由 patrol.html、patrol-admin.html 以 register('sw.js', {scope: './'}) 註冊，只控制 /factory-dashboard/patrol/，
 *        不影響 paint-mixing/ 或 repo 其他看板。
 * 策略：
 *   - scope 內的 HTML / js / css / manifest / 圖示：network-first（逾時或失敗時回傳快取），平板只要連線就拿到新版
 *   - scope 外（例如站點設定頁列印 QR 用的 ../js/vendor/qrcode.js）不攔截：離線時不能列印 QR
 *   - Apps Script（script.google.com / script.googleusercontent.com）：一律不攔截、不快取
 * 更新：改程式後把 CACHE 版本號 +1，啟用時會刪掉舊的 patrol-* 快取。
 */
var CACHE = 'patrol-v1';
var PRECACHE = ['patrol.html', 'patrol-admin.html', 'patrol-config.js', 'patrol-common.js', 'patrol-common.css',
  'manifest.json', 'icon-192.png', 'icon-512.png'];
var NETWORK_TIMEOUT = 5000;

var SCOPE = self.registration.scope;  // 例如 https://xxx.github.io/factory-dashboard/patrol/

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
        return k.indexOf('patrol-') === 0 && k !== CACHE;  // 只清自己的舊版快取
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;  // 上傳（POST）不攔截、不快取
  var url = new URL(req.url);

  if (/(^|\.)script\.google(usercontent)?\.com$/.test(url.hostname)) return;  // Apps Script：交給瀏覽器，不快取

  if (url.origin === self.location.origin && req.url.indexOf(SCOPE) === 0) {
    e.respondWith(networkFirst(req, url));
  }
  // 其他請求不攔截
});

function timeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
    promise.then(function (v) { clearTimeout(t); resolve(v); }, function (err) { clearTimeout(t); reject(err); });
  });
}

function networkFirst(req, url) {
  var key = url.origin + url.pathname;  // 去掉 query（巡檢頁網址帶 ?s=站點ID），避免同一檔案存多份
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
          return caches.match(new URL('patrol.html', SCOPE).href).then(function (page) {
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
