/* 工廠巡檢：共用程式（patrol.html 巡檢、patrol-admin.html 站點設定）
 * 需先載入 patrol-config.js。寫法比照 paint-mixing/paint-mixing.html。
 * 時間一律用裝置本機時間：日期 yyyy-MM-dd、時間 yyyy-MM-dd HH:mm:ss
 */

const $ = id => document.getElementById(id);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const pad = n => String(n).padStart(2, '0');
const dateStr = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const today = () => dateStr(new Date());
const nowStr = () => { const d = new Date(); return dateStr(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
const fmtTime = ms => { const d = new Date(ms); return dateStr(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const isOnline = () => navigator.onLine !== false;

function toast(msg){
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; t.setAttribute('role','status');
  document.body.appendChild(t); setTimeout(() => t.remove(), 2200);
}

/* ---------- 選單面板 ---------- */
function pick({title, options, selected = [], multi = false, allowNew = false, newLabel = '使用', placeholder = '輸入文字搜尋 Search', empty = ''}){
  return new Promise(resolve => {
    const ov = document.createElement('div'); ov.className = 'ov';
    const sel = new Set(selected);
    ov.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(title.replace(/<[^>]+>/g, ''))}">
      <header><h3>${title}</h3><button class="btn small" data-x>${multi ? '取消 <span class="en">Cancel</span>' : '關閉 <span class="en">Close</span>'}</button></header>
      <input class="fld search" placeholder="${esc(placeholder)}" autocomplete="off">
      <div class="list"></div>
      ${multi ? '<footer><button class="btn primary" data-ok>完成 <span class="en">Done</span></button></footer>' : ''}</div>`;
    document.body.appendChild(ov);
    const list = ov.querySelector('.list'), search = ov.querySelector('.search');
    const close = v => { ov.remove(); resolve(v); };
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = options.filter(o => !q || (o.value + ' ' + (o.sub || '') + ' ' + (o.find || '')).toLowerCase().includes(q)).slice(0, 150);
      list.innerHTML = '';
      if(allowNew && q && !options.some(o => o.value.toLowerCase() === q)){
        const b = document.createElement('button'); b.className = 'opt new'; b.textContent = `${newLabel}「${search.value.trim()}」`;
        b.onclick = () => multi ? (sel.add(search.value.trim()), options.unshift({value:search.value.trim()}), search.value = '', draw()) : close([search.value.trim()]);
        list.appendChild(b);
      }
      shown.forEach(o => {
        const b = document.createElement('button'); b.className = 'opt'; b.setAttribute('aria-pressed', sel.has(o.value));
        b.innerHTML = `<span>${o.html || esc(o.value)}</span><small>${o.subHtml || esc(o.sub || '')}</small>`;
        b.onclick = () => { if(multi){ sel.has(o.value) ? sel.delete(o.value) : sel.add(o.value); b.setAttribute('aria-pressed', sel.has(o.value)); } else close([o.value]); };
        list.appendChild(b);
      });
      if(!list.children.length) list.innerHTML = `<div class="empty-note">${esc(empty || '沒有符合的項目 No match')}</div>`;
    };
    search.oninput = draw; draw();
    ov.querySelector('[data-x]').onclick = () => close(null);
    ov.onclick = e => { if(e.target === ov) close(null); };
    const ok = ov.querySelector('[data-ok]'); if(ok) ok.onclick = () => close([...sel]);
    setTimeout(() => search.focus(), 50);
  });
}

/* ---------- 儲存層：IndexedDB，失敗時退回記憶體 ----------
 * kv（無 keyPath）、drafts（key）、visits（id）、photos（id）、stationPhotos（fileId）
 */
const Store = (() => {
  const STORES = { kv: null, drafts: 'key', visits: 'id', photos: 'id', stationPhotos: 'fileId' };
  let db = null, ok = false;
  const mem = {}; Object.keys(STORES).forEach(k => mem[k] = new Map());
  const open = () => new Promise(res => {
    try{
      const rq = indexedDB.open('patrol-app', 1);
      rq.onupgradeneeded = () => {
        const d = rq.result;
        Object.entries(STORES).forEach(([name, keyPath]) => {
          if(!d.objectStoreNames.contains(name)) d.createObjectStore(name, keyPath ? { keyPath } : undefined);
        });
      };
      rq.onsuccess = () => { db = rq.result; ok = true; res(true); };
      rq.onerror = rq.onblocked = () => res(false);
    }catch(e){ res(false); }
  });
  const tx = (store, mode, fn) => new Promise((res, rej) => {
    const t = db.transaction(store, mode); const r = fn(t.objectStore(store));
    t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
  const keyOf = (store, obj) => obj[STORES[store]];
  return {
    async init(){ await open(); return ok; },
    // kv
    async get(k){ if(!ok) return mem.kv.get(k); return tx('kv','readonly', s => s.get(k)); },
    async set(k, v){ if(!ok){ mem.kv.set(k, v); return; } await tx('kv','readwrite', s => s.put(v, k)); },
    // 其他 store（物件需帶 keyPath 欄位）
    async all(store){ if(!ok) return [...mem[store].values()]; return tx(store,'readonly', s => s.getAll()); },
    async one(store, key){ if(!ok) return mem[store].get(key); return tx(store,'readonly', s => s.get(key)); },
    async put(store, obj){ if(!ok){ mem[store].set(keyOf(store, obj), obj); return; } await tx(store,'readwrite', s => s.put(obj)); },
    async del(store, key){ if(!ok){ mem[store].delete(key); return; } await tx(store,'readwrite', s => s.delete(key)); },
    persistent(){ return ok; }
  };
})();

/* ---------- 呼叫 Apps Script ----------
 * POST：不帶 headers（瀏覽器以 text/plain 送出，屬 simple request，不觸發 CORS preflight）
 * 網路錯誤、逾時、非 JSON 回應、ok 不是 true 一律丟錯（err.network＝連線問題；err.auth＝管理密碼錯誤）
 * 逾時：uploadPhoto 與 action=photo 60 秒，其他 25 秒（Apps Script 冷啟動可能要好幾秒）
 */
const API_TIMEOUT = 25000, PHOTO_TIMEOUT = 60000;
async function postJSON(body){
  return callApi(PATROL_API_URL, { method: 'POST', body: JSON.stringify(body), cache: 'no-store', redirect: 'follow' },
    body.action === 'uploadPhoto' ? PHOTO_TIMEOUT : API_TIMEOUT);
}
async function apiGet(params){
  return callApi(PATROL_API_URL + '?' + new URLSearchParams(params), { cache: 'no-store', redirect: 'follow' },
    params.action === 'photo' ? PHOTO_TIMEOUT : API_TIMEOUT);
}
async function callApi(url, opts, ms = API_TIMEOUT){
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
  let res;
  try{
    res = await fetch(url, { ...opts, signal: ctrl ? ctrl.signal : undefined });
  }catch(e){
    const err = new Error(e && e.name === 'AbortError' ? '逾時 Timeout' : '連線失敗 Connection failed'); err.network = true; throw err;
  }finally{ if(timer) clearTimeout(timer); }
  if(!res.ok){ const err = new Error('HTTP ' + res.status); err.network = res.status >= 500; throw err; }
  let j;
  try{ j = await res.json(); }catch(e){ throw new Error('伺服器回應不是 JSON（Web App 網址或權限設定有誤？）Bad server response'); }
  if(!j || j.ok !== true){
    const err = new Error((j && j.error) || '伺服器未確認 Not confirmed by server'); err.auth = !!(j && j.auth); throw err;
  }
  return j;
}

/* ---------- 照片 ---------- */
// 依 EXIF 轉正（createImageBitmap 的 imageOrientation:'from-image'；不支援時用 <img>，現行瀏覽器畫到 canvas 時會自動轉正），
// 長邊縮到 maxSide，輸出 JPEG Blob；有 stampText 就在左下角壓半透明黑底白字
async function shrinkPhoto(file, maxSide = 1600, quality = 0.8, stampText = ''){
  let src, w, h, done = () => {};
  try{
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
    w = src.width; h = src.height; done = () => src.close && src.close();
  }catch(e){
    const url = URL.createObjectURL(file);
    src = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('無法讀取照片 Cannot read photo')); im.src = url; });
    w = src.naturalWidth; h = src.naturalHeight; done = () => URL.revokeObjectURL(url);
  }
  const k = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * k)), ch = Math.max(1, Math.round(h * k));
  const c = document.createElement('canvas'); c.width = cw; c.height = ch;
  const g = c.getContext('2d');
  g.drawImage(src, 0, 0, cw, ch);
  done();
  if(stampText){
    const fs = Math.max(14, Math.round(Math.max(cw, ch) * 0.024)), padPx = Math.round(fs * 0.45);
    g.font = `600 ${fs}px "Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif`;
    const lines = String(stampText).split('\n');
    const tw = Math.min(cw, Math.max(...lines.map(t => g.measureText(t).width)) + padPx * 2);
    const th = lines.length * fs * 1.25 + padPx * 2;
    g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(0, ch - th, tw, th);
    g.fillStyle = '#fff'; g.textBaseline = 'top';
    lines.forEach((t, i) => g.fillText(t, padPx, ch - th + padPx + i * fs * 1.25, cw - padPx * 2));
  }
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('照片壓縮失敗 Compress failed')), 'image/jpeg', quality));
}
function blobToBase64(blob){
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}
function base64ToBlob(b64, mime = 'image/jpeg'){
  const bin = atob(b64), a = new Uint8Array(bin.length);
  for(let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return new Blob([a], { type: mime });
}
// 站點照片：先查本機 stationPhotos，沒有才用 action=photo 下載並存起來；離線或失敗回傳 null
async function getStationPhoto(fileId){
  if(!fileId) return null;
  const hit = await Store.one('stationPhotos', fileId);
  if(hit && hit.blob) return hit.blob;
  if(!isOnline()) return null;
  try{
    const j = await apiGet({ action: 'photo', id: fileId });
    const blob = base64ToBlob(j.data, j.mime || 'image/jpeg');
    await Store.put('stationPhotos', { fileId, blob, at: Date.now() });
    return blob;
  }catch(e){ console.warn('站點照片下載失敗', fileId, e); return null; }
}

/* ---------- 操作人員：員工表只讀，比照調漆紀錄表（頁面自己定義 drawOp() 時會呼叫） ---------- */
let roster = null;      // { at, list:[{id, name}] }，存在 kv 'roster' 供離線使用
let op = null;          // { id, name }
let recentOps = [];
const normPid = x => String(x ?? '').trim().padStart(4, '0');  // Sheet 可能把 0574 存成 574，一律補到 4 碼文字
const opName = id => { const hit = roster && roster.list.find(e => e.id === id); return hit ? hit.name : ''; };

async function fetchRoster(){
  const range = `'${EMP_TAB.replace(/'/g, "''")}'!A2:D`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${EMP_SHEET_ID}/values/${encodeURIComponent(range)}`
    + `?valueRenderOption=FORMATTED_VALUE&key=${SHEETS_API_KEY}`;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), API_TIMEOUT) : null;
  let res;
  try{ res = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined }); }
  finally{ if(timer) clearTimeout(timer); }
  if(!res.ok) throw new Error('HTTP ' + res.status);
  const seen = new Set(), list = [];
  ((await res.json()).values || []).forEach(r => {
    const id = String(r[0] ?? '').trim();
    if(!/^\d+$/.test(id) || String(r[3] ?? '').trim() === '離職') return;
    const pid = normPid(id); if(seen.has(pid)) return; seen.add(pid);
    list.push({ id: pid, name: String(r[1] ?? '').trim() });
  });
  if(!list.length) throw new Error('員工表是空的 Empty roster');  // 空的不覆蓋舊名單
  return { at: Date.now(), list };
}
async function chooseOp(){
  const list = roster ? roster.list : [];
  const rank = id => { const i = recentOps.indexOf(id); return i < 0 ? 1e9 : i; };
  const opts = list.map(e => ({ value: e.id, sub: e.name }))
    .sort((a, b) => rank(a.value) - rank(b.value) || a.value.localeCompare(b.value));
  const r = await pick({ title: '巡檢人員 <span class="en">Inspector</span>', options: opts, selected: op ? [op.id] : [],
    allowNew: true, newLabel: '使用工號 Use ID', placeholder: '輸入工號或姓名 Search ID / name',
    empty: roster ? '' : '尚未下載員工名單，請直接輸入工號 Roster not downloaded — type your ID' });
  if(!r) return false;
  const raw = r[0].trim();
  if(!/^\d{1,8}$/.test(raw)){ toast('工號只能是數字 ID must be digits'); return chooseOp(); }
  const id = normPid(raw);
  op = { id, name: opName(id) };
  recentOps = [id, ...recentOps.filter(x => x !== id)].slice(0, 30);
  await Store.set('operator', op); await Store.set('recentOps', recentOps);
  if(typeof drawOp === 'function') drawOp();
  if(!op.name) toast(`查無工號 ${id}，仍可使用 ID ${id} not in roster — can still be used`);
  return true;
}
