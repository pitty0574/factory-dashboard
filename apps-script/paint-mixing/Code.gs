/**
 * 調漆紀錄表 API（Google Apps Script，容器綁定在「調漆紀錄表」這份 Google Sheet）
 *
 * 獨立的試算表與 Web App，不與射出、報廢單共用。前端：paint-mixing/paint-mixing.html（PAINT_WEBAPP_URL）。
 *
 * ── 部署方式 ──────────────────────────────────────────────
 * 1. 開啟「調漆紀錄表」試算表 → 擴充功能 → Apps Script，將本檔內容整份貼到 Code.gs 並儲存。
 * 2. 函式選單選 setupSheets → 執行一次並完成授權（建立「調漆紀錄」「桶號明細」分頁與表頭；已存在則只補缺少的表頭）。
 * 3. 部署 → 新增部署作業 → 類型「網頁應用程式」，執行身分：我，誰可以存取：所有人。
 *    取得的 /exec 網址填入 paint-mixing.html 的 PAINT_WEBAPP_URL。
 * 4. 之後修改程式碼：部署 → 管理部署作業 → 編輯（鉛筆）→ 版本選「新版本」→ 部署，網址不變。
 *
 * ── API ───────────────────────────────────────────────────
 * GET  （任何參數）→ {ok:true, message}，用來確認網址可用
 * POST body（JSON 字串；前端不帶 Content-Type，瀏覽器以 text/plain 送出，避開 CORS preflight）：
 *      {action:'paintMix', record:{id, device_id, created_at, date, time, temp, vendor, lot, part,
 *        drums:[{no, qty}], main, solv, hard, adj, visc, imp, models:[], esd, color, gun1, gun2}}
 *      → {ok:true, id, duplicate:false, receivedAt}  新寫入
 *      → {ok:true, id, duplicate:true}               紀錄ID 已存在，未重複寫入（算已收到）
 * 錯誤一律回傳 {ok:false, id, error:訊息}，前端會維持待上傳。
 *
 * 去重：兩個分頁各自以「紀錄ID」檢查，已存在就不再寫入；所以即使上次只寫完其中一個分頁，
 *       重送時只會補上缺少的那一邊，不會在任一分頁產生重複列。
 * 純文字：日期、調漆時間、批號、件號、桶號、車型、顏色、ID 與時間欄一律以 '@' 格式寫入，避免開頭 0 被吃掉或被轉成日期。
 */

var SHEET_MIX = '調漆紀錄';
var SHEET_DRUM = '桶號明細';

// 調漆紀錄：表頭 ↔ 紀錄 key（順序即建立時的欄位順序；寫入時依表頭名稱找欄，手動調整欄序也不會寫錯）
var MIX_FIELDS = [
  ['日期', 'date', 'text'],
  ['調漆時間', 'time', 'text'],
  ['塗料溫度', 'temp', 'num'],
  ['廠商', 'vendor', 'text'],
  ['塗料批號', 'lot', 'text'],
  ['塗料件號', 'part', 'text'],
  ['桶號', 'drumNos', 'text'],          // 多桶用 / 連接
  ['主劑用量(KG)', 'main', 'num'],
  ['溶劑用量(KG)', 'solv', 'num'],
  ['硬化劑用量(KG)', 'hard', 'num'],
  ['調整劑用量(KG)', 'adj', 'num'],
  ['粘度(秒)', 'visc', 'num'],
  ['阻抗值(MΩ)', 'imp', 'num'],
  ['車型別', 'models', 'text'],
  ['顏色', 'color', 'text'],            // 靜電噴塗時前面加「靜電」，與前端 CSV 相同
  ['噴槍1', 'gun1', 'num'],
  ['噴槍2', 'gun2', 'num'],
  ['紀錄ID', 'id', 'text'],
  ['裝置ID', 'deviceId', 'text'],
  ['建立時間', 'createdAt', 'text'],
  ['伺服器收到時間', 'receivedAt', 'text']
];

// 桶號明細：每一桶一列（單桶時前端不填該桶用量，留白）
var DRUM_FIELDS = [
  ['紀錄ID', 'id', 'text'],
  ['日期', 'date', 'text'],
  ['塗料批號', 'lot', 'text'],
  ['桶號', 'no', 'text'],
  ['該桶用量', 'qty', 'num']
];

var ID_HEADER = '紀錄ID';
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
var ID_RE = /^[A-Za-z0-9-]{8,64}$/;

/* ============================================================
 * 初始化（部署前手動執行一次，順便完成授權；可重複執行，不清資料）
 * ============================================================ */
function setupSheets() {
  var ss = SpreadsheetApp.getActive();
  ensureSheet_(ss, SHEET_MIX, MIX_FIELDS);
  ensureSheet_(ss, SHEET_DRUM, DRUM_FIELDS);
}

/* ============================================================
 * GET / POST
 * ============================================================ */
function doGet() {
  return json_({ ok: true, message: '調漆紀錄表 API 已就緒，請用 POST 送資料' });
}

function doPost(e) {
  var params;
  try {
    params = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (parseErr) {
    return json_({ ok: false, error: 'body 不是有效的 JSON' });
  }
  var action = params.action || params.type || '';
  if (action !== 'paintMix') {
    return json_({ ok: false, error: '未知的 action：' + (action || '(空白)') });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return json_({ ok: false, error: '系統忙碌中，請稍後再試' });
  }
  try {
    return json_(paintMix_(params.record || params.data || params));
  } catch (err) {
    var r = params.record || params;
    return json_({ ok: false, id: r && r.id, error: errMsg_(err) });
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * paintMix：寫入一筆調漆紀錄＋其桶號明細（呼叫端已持有 ScriptLock）
 * ============================================================ */
function paintMix_(raw) {
  var rec = normalize_(raw || {});
  if (!ID_RE.test(rec.id)) return { ok: false, id: rec.id, error: '紀錄ID 格式不正確' };
  if (!DATE_RE.test(rec.date)) return { ok: false, id: rec.id, error: '日期格式需為 yyyy-MM-dd' };

  var ss = SpreadsheetApp.getActive();
  var mix = ensureSheet_(ss, SHEET_MIX, MIX_FIELDS);
  var drum = ensureSheet_(ss, SHEET_DRUM, DRUM_FIELDS);

  var inMix = hasId_(mix.sheet, mix.map, rec.id);
  var inDrum = hasId_(drum.sheet, drum.map, rec.id);
  if (inMix && (inDrum || !rec.drums.length)) {
    return { ok: true, id: rec.id, duplicate: true };
  }

  rec.receivedAt = nowStr_();

  // 先補桶號明細、再寫主表：兩邊各自去重，任一步失敗重送都只補缺的那邊
  if (!inDrum && rec.drums.length) {
    appendRows_(drum, DRUM_FIELDS, rec.drums.map(function (d) {
      return { id: rec.id, date: rec.date, lot: rec.lot, no: d.no, qty: d.qty };
    }));
  }
  if (!inMix) {
    appendRows_(mix, MIX_FIELDS, [rec]);
  }
  SpreadsheetApp.flush();

  return { ok: true, id: rec.id, duplicate: inMix, receivedAt: rec.receivedAt };
}

// 欄位名稱容錯（a || b），統一成字串；數值欄在寫入時才轉
function normalize_(r) {
  var s = function (v) { return v == null ? '' : String(v).trim(); };
  var drumsRaw = Array.isArray(r.drums) ? r.drums : [];
  var drums = drumsRaw.map(function (d) {
    if (d == null) return null;
    if (typeof d !== 'object') return { no: s(d), qty: '' };
    return { no: s(d.no || d.drum || d.drumNo), qty: s(d.qty != null ? d.qty : d.amount) };
  }).filter(function (d) { return d && d.no; });

  var models = Array.isArray(r.models) ? r.models.map(s).filter(Boolean).join('、') : s(r.models || r.model);
  var esd = r.esd === true || r.esd === 'true' || r.esd === 'Y';
  var color = s(r.colorFull) || ((esd ? '靜電' : '') + s(r.color));

  return {
    id: s(r.id || r.recordId),
    deviceId: s(r.device_id || r.deviceId),
    createdAt: fmtDateTime_(r.created_at || r.createdAt),
    date: s(r.date),
    time: s(r.time),
    temp: s(r.temp),
    vendor: s(r.vendor),
    lot: s(r.lot || r.batch),
    part: s(r.part || r.partNo),
    drums: drums,
    drumNos: drums.map(function (d) { return d.no; }).join('/'),
    main: s(r.main),
    solv: s(r.solv || r.solvent),
    hard: s(r.hard || r.hardener),
    adj: s(r.adj),
    visc: s(r.visc || r.viscosity),
    imp: s(r.imp),
    models: models,
    color: color,
    gun1: s(r.gun1),
    gun2: s(r.gun2)
  };
}

/* ============================================================
 * 共用工具
 * ============================================================ */

// 分頁不存在就建立；表頭缺少的欄位依序補在最後（不動既有欄位與資料）。回傳 {sheet, map: 表頭→1-based 欄號}
function ensureSheet_(ss, name, fields) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  var lastCol = sh.getLastColumn();
  var existing = lastCol ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(function (h) { return String(h).trim(); }) : [];
  var missing = fields.map(function (f) { return f[0]; }).filter(function (h) { return existing.indexOf(h) < 0; });
  if (missing.length) {
    var need = lastCol + missing.length;
    if (sh.getMaxColumns() < need) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
    sh.getRange(1, lastCol + 1, 1, missing.length).setNumberFormat('@').setValues([missing]).setFontWeight('bold');
    sh.setFrozenRows(1);
    existing = existing.concat(missing);
  }
  var map = {};
  existing.forEach(function (h, i) { if (h && !(h in map)) map[h] = i + 1; });
  return { sheet: sh, map: map };
}

function hasId_(sh, map, id) {
  var col = map[ID_HEADER];
  var lastRow = sh.getLastRow();
  if (!col || lastRow < 2) return false;
  var vals = sh.getRange(2, col, lastRow - 1, 1).getDisplayValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]).trim() === id) return true;
  }
  return false;
}

// 依表頭名稱組列，一次寫入；文字欄先設 '@' 再寫值
function appendRows_(target, fields, objs) {
  var sh = target.sheet, map = target.map;
  var width = 0;
  fields.forEach(function (f) { width = Math.max(width, map[f[0]]); });
  var start = sh.getLastRow() + 1;
  var end = start + objs.length - 1;
  if (end > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), end - sh.getMaxRows());

  var fmtRow = [], i;
  for (i = 0; i < width; i++) fmtRow.push('General');
  fields.forEach(function (f) { if (f[2] === 'text') fmtRow[map[f[0]] - 1] = '@'; });

  var values = objs.map(function (o) {
    var row = [];
    for (var c = 0; c < width; c++) row.push('');
    fields.forEach(function (f) {
      var v = o[f[1]] == null ? '' : String(o[f[1]]);
      row[map[f[0]] - 1] = f[2] === 'num' ? toNum_(v) : v;
    });
    return row;
  });

  // 只寫本程式管的欄；其他欄（使用者自己加的）保持空白
  var range = sh.getRange(start, 1, objs.length, width);
  range.setNumberFormats(objs.map(function () { return fmtRow; }));
  range.setValues(values);
}

// 可轉成數字就寫數字（方便 Sheet 計算），空白留空，轉不了就原樣保留文字
function toNum_(v) {
  v = String(v).trim();
  if (v === '') return '';
  var n = Number(v.replace(',', '.'));
  return isFinite(n) ? n : v;
}

function tz_() {
  return SpreadsheetApp.getActive().getSpreadsheetTimeZone() || 'Asia/Taipei';
}

function nowStr_() {
  return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss');
}

// 前端 created_at 為 ISO（UTC），轉成試算表時區的 yyyy-MM-dd HH:mm:ss；解析不了就原樣保留
function fmtDateTime_(v) {
  var s = v == null ? '' : String(v).trim();
  if (!s) return '';
  var d = new Date(s);
  return isNaN(d.getTime()) ? s : Utilities.formatDate(d, tz_(), 'yyyy-MM-dd HH:mm:ss');
}

function errMsg_(err) {
  return (err && err.message) ? err.message : String(err);
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
