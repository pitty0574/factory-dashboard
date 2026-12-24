/**
 * 工廠巡檢 API（Google Apps Script，綁定在「工廠巡檢」這份 Google Sheet）
 * 前端：patrol/patrol.html（巡檢）、patrol/patrol-admin.html（站點設定）
 *
 * ── 部署方式 ──────────────────────────────────────────────
 * 1. 新建一份空白 Google Sheet，命名「工廠巡檢」→ 擴充功能 → Apps Script，把本檔整份貼上並儲存。
 * 2. 函式選單選 setupPatrol → 執行一次並完成授權（會多問 Google 雲端硬碟，存照片用）。
 *    會建立 5 個分頁、1 個範例站點，以及雲端硬碟資料夾「工廠巡檢照片」。可重複執行，不清資料。
 * 3. 部署 → 新增部署作業 → 網頁應用程式，執行身分：我，誰可以存取：所有人。
 * 4. 之後修改程式：部署 → 管理部署作業 → 編輯 → 版本選「新版本」→ 部署，網址不變。
 *
 * ── API ───────────────────────────────────────────────────
 * GET  （不帶參數）           → {ok, message, api}，確認網址可用
 * GET  ?action=config[&all=1] → {ok, serverTime, routes, stations, items, issues, today}
 *        不帶 all 只回傳啟用中的；all=1 連停用的也回傳（站點設定頁用）
 *        routes   [{id, name, en, freq, deadline, on}]
 *        stations [{id, key, routeId, seq, area, name, en, desc, descEn, photo, tabletOk, on}]
 *                 photo＝雲端硬碟檔案 ID，沒有照片是 ''；tabletOk=false 代表平板不可帶入該站
 *        items    [{id, key, stationId, no, x, y, name, en, std, stdEn, type, options, normal, lo, hi, unit, on}]
 *                 no＝照片上的號碼（每站從 1 連續編號，停用的是 0）；x、y＝號碼在照片上的位置（0～100 %），沒標是 null
 *                 type＝'OK/NG'、'數值'、'選單'、'拍照'；options、normal 是陣列
 *        issues   [{id, stationId, itemId, itemName, note, status, foundAt, lastAt, count, recheck, recheckAt}] 未結案的異常
 *        today    [{visitId, stationId, finishAt, empId, empName, ng}] 今天已上傳的巡檢
 * GET  ?action=photo&id=檔案ID → {ok, id, mime, data}，data 是 base64；只給「工廠巡檢照片」資料夾內的檔案
 *
 * POST（JSON 字串，前端不帶 Content-Type，避開 CORS preflight）
 *   {action:'login', pw}                                → {ok:true}
 *   {action:'uploadPhoto', id, kind:'record'|'station', date, name, data[, pw]}
 *        → {ok, id, fileId, duplicate}   同一張（同 id、date、name）重送不會重複存檔；kind='station' 需要 pw
 *   {action:'addVisits', visits:[{id, date, routeId, routeName, area, stationId, stationName, empId, empName,
 *        arriveAt, finishAt, arriveBy:'掃碼'|'手動', deviceId,
 *        items:[{itemId, itemName, std, type, lo, hi, unit, result:'OK'|'NG'|'', value, choice, note, photos:[檔案ID]}]}]}
 *        → {ok, saved:[id], skipped:[id], failed:[{id, error}]}   saved 與 skipped 都算已收到
 *   {action:'saveRoute', pw, route:{id, name, en, freq, deadline, on}}          → {ok, route}
 *   {action:'saveStation', pw, station:{…}, items:[…], known:[項目ID…]}          → {ok, station, items}
 *        新站點不帶 id，帶前端產生的 key（UUID），重送時用 key 認出同一站；新項目同理。
 *        items 是該站「全部啟用中」的項目，依陣列順序編號；原本有、這次沒帶的項目會改成停用，不刪除。
 *        known 是開始編輯時看得到的項目ID；之後才直接在 Sheet 加的項目不在 known 裡，不會被停用。
 *        完全不帶 items 代表項目不變（例如只停用站點）；不帶 station.photo 代表照片不變。
 *   {action:'sortStations', pw, ids:[站點ID…]}                                   → {ok}
 * 錯誤一律回傳 {ok:false, error}；密碼錯誤另帶 auth:true。
 *
 * 舊紀錄：巡檢紀錄每一列都存當時的項目名稱、判定標準、上下限，之後改站點設定不會影響舊紀錄。
 * 異常追蹤：NG 自動開一件。同一項目還沒結案又 NG，不開新的，只更新「最近發現時間」和「重複次數」；
 *           複查 OK 只寫「複查結果」，不自動結案，由你把狀態改成「已改善」。
 */

var API_VERSION = 1;
var SHEET_ROUTE = '路線';
var SHEET_STATION = '站點';
var SHEET_ITEM = '點檢項目';
var SHEET_RECORD = '巡檢紀錄';
var SHEET_ISSUE = '異常追蹤';

// 管理密碼與看板相同，這裡只存 SHA-256
var ADMIN_HASH = '1758525ce651a482a458a59c562ec9eb81cfd0fd5a88b246375f7cd237c94a78';

var FOLDER_ROOT = '工廠巡檢照片';
var FOLDER_STATION = '站點照片';
var FOLDER_RECORD = '巡檢照片';
var PHOTO_MAX_B64 = 8 * 1024 * 1024;   // 前端會先壓縮，正常約 0.1～0.7 MB

var FREQS = ['每日', '每班', '每週', '每月'];
var TYPES = ['OK/NG', '數值', '選單', '拍照'];
var ISSUE_OPEN = '待處理';
var ISSUE_CLOSED = '已改善';
var ISSUE_STATUS = [ISSUE_OPEN, '處理中', ISSUE_CLOSED];
var LIST_SEP = '、';
var TODAY_SCAN_ROWS = 2000;            // 找今天的紀錄只看最後 2000 列

var ID_RE = /^[A-Za-z0-9-]{8,64}$/;
var FILE_RE = /^[A-Za-z0-9_-]{20,}$/;
var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// 欄位：[表頭, key, 型別]。寫入依表頭名稱找欄，你在 Sheet 調整欄位順序或自己加欄都不影響；新欄位一律補在最右邊
var ROUTE_FIELDS = [
  ['路線ID', 'id', 'text'], ['路線名稱', 'name', 'text'], ['英文名稱', 'en', 'text'], ['頻率', 'freq', 'text'],
  ['截止時間', 'deadline', 'text'], ['啟用', 'on', 'text'], ['更新時間', 'updatedAt', 'text']
];
var STATION_FIELDS = [
  ['站點ID', 'id', 'text'], ['路線ID', 'routeId', 'text'], ['順序', 'seq', 'num'], ['區域', 'area', 'text'],
  ['站點名稱', 'name', 'text'], ['英文名稱', 'en', 'text'], ['說明', 'desc', 'text'], ['英文說明', 'descEn', 'text'],
  ['平板可帶入', 'tabletOk', 'text'], ['啟用', 'on', 'text'], ['照片檔案ID', 'photo', 'text'],
  ['更新時間', 'updatedAt', 'text'], ['建立碼', 'key', 'text']
];
var ITEM_FIELDS = [
  ['項目ID', 'id', 'text'], ['站點ID', 'stationId', 'text'], ['號碼', 'no', 'num'], ['項目名稱', 'name', 'text'],
  ['英文名稱', 'en', 'text'], ['判定標準', 'std', 'text'], ['英文標準', 'stdEn', 'text'], ['類型', 'type', 'text'],
  ['選項', 'options', 'text'], ['正常選項', 'normal', 'text'], ['下限', 'lo', 'num'], ['上限', 'hi', 'num'],
  ['單位', 'unit', 'text'], ['啟用', 'on', 'text'], ['標記X', 'x', 'num'], ['標記Y', 'y', 'num'],
  ['更新時間', 'updatedAt', 'text'], ['建立碼', 'key', 'text']
];
var RECORD_FIELDS = [
  ['日期', 'date', 'text'], ['路線', 'routeName', 'text'], ['區域', 'area', 'text'], ['站點ID', 'stationId', 'text'],
  ['站點名稱', 'stationName', 'text'], ['項目名稱', 'itemName', 'text'], ['判定標準', 'std', 'text'],
  ['結果', 'result', 'text'], ['數值', 'value', 'num'], ['單位', 'unit', 'text'], ['下限', 'lo', 'num'], ['上限', 'hi', 'num'],
  ['選項', 'choice', 'text'], ['異常說明', 'note', 'text'], ['照片', 'photos', 'text'],
  ['巡檢人工號', 'empId', 'text'], ['巡檢人姓名', 'empName', 'text'], ['到站時間', 'arriveAt', 'text'],
  ['完成時間', 'finishAt', 'text'], ['到站方式', 'arriveBy', 'text'], ['類型', 'type', 'text'], ['項目ID', 'itemId', 'text'],
  ['照片檔案ID', 'photoIds', 'text'], ['紀錄ID', 'id', 'text'], ['巡檢單ID', 'visitId', 'text'],
  ['裝置ID', 'deviceId', 'text'], ['上傳時間', 'uploadedAt', 'text']
];
var ISSUE_FIELDS = [
  ['異常ID', 'id', 'text'], ['狀態', 'status', 'text'], ['發現時間', 'foundAt', 'text'], ['區域', 'area', 'text'],
  ['站點名稱', 'stationName', 'text'], ['項目名稱', 'itemName', 'text'], ['異常說明', 'note', 'text'], ['照片', 'photos', 'text'],
  ['發現人', 'finder', 'text'], ['負責人', 'owner', 'text'], ['期限', 'due', 'text'], ['改善說明', 'action', 'text'],
  ['改善照片', 'actionPhotos', 'text'], ['結案時間', 'closedAt', 'text'], ['最近發現時間', 'lastAt', 'text'],
  ['重複次數', 'count', 'num'], ['複查結果', 'recheck', 'text'], ['複查時間', 'recheckAt', 'text'], ['複查人', 'recheckBy', 'text'],
  ['站點ID', 'stationId', 'text'], ['項目ID', 'itemId', 'text'], ['照片檔案ID', 'photoIds', 'text'],
  ['紀錄ID', 'recordId', 'text'], ['最近紀錄ID', 'lastRecordId', 'text']
];

/* ============================================================
 * 初始化（部署前手動執行一次；可重複執行，不清資料）
 * ============================================================ */
function setupPatrol() {
  var ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetTimeZone('Asia/Taipei');

  var route = ensureSheet_(ss, SHEET_ROUTE, ROUTE_FIELDS);
  var station = ensureSheet_(ss, SHEET_STATION, STATION_FIELDS);
  var item = ensureSheet_(ss, SHEET_ITEM, ITEM_FIELDS);
  ensureSheet_(ss, SHEET_RECORD, RECORD_FIELDS);
  var issue = ensureSheet_(ss, SHEET_ISSUE, ISSUE_FIELDS);

  addDropdown_(route, '頻率', FREQS);
  addDropdown_(item, '類型', TYPES);
  addDropdown_(issue, '狀態', ISSUE_STATUS);
  [[route, '啟用'], [station, '啟用'], [station, '平板可帶入'], [item, '啟用']].forEach(function (t) {
    addDropdown_(t[0], t[1], ['Y', 'N']);
  });

  if (route.sheet.getLastRow() < 2 && station.sheet.getLastRow() < 2 && item.sheet.getLastRow() < 2) {
    addSample_(route, station, item);
  }
  photoFolders_();   // 建立雲端硬碟資料夾，同時完成雲端硬碟授權
  SpreadsheetApp.flush();
  console.log('設定完成。下一步：部署 → 新增部署作業 → 網頁應用程式（執行身分：我，存取：所有人）');
}

function addSample_(route, station, item) {
  var now = nowStr_();
  appendRows_(route, ROUTE_FIELDS, [
    { id: 'R01', name: '每日巡檢', en: 'Daily patrol', freq: '每日', deadline: '10:00', on: 'Y', updatedAt: now }
  ]);
  appendRows_(station, STATION_FIELDS, [
    { id: 'S01', routeId: 'R01', seq: 1, area: 'A 棟', name: '空壓機房（範例）', en: 'Compressor room (sample)',
      desc: '範例站點，熟悉操作後可在站點設定停用。', descEn: 'Sample station. Disable it when no longer needed.',
      tabletOk: 'Y', on: 'Y', updatedAt: now }
  ]);
  appendRows_(item, ITEM_FIELDS, [
    { id: 'S01-01', no: 1, name: '壓力錶在範圍內', en: 'Pressure gauge in range', std: '0.6～0.8 MPa', stdEn: '0.6–0.8 MPa',
      type: '數值', lo: 0.6, hi: 0.8, unit: 'MPa' },
    { id: 'S01-02', no: 2, name: '機體無漏油', en: 'No oil leak', std: '機體與地面無油漬', stdEn: 'No oil on the machine or floor', type: 'OK/NG' },
    { id: 'S01-03', no: 3, name: '排水閥狀態', en: 'Drain valve', std: '關閉且無漏水', stdEn: 'Closed, no leak',
      type: '選單', options: '正常、漏水、堵塞', normal: '正常' },
    { id: 'S01-04', no: 4, name: '機台周圍淨空', en: 'Area around the machine is clear', std: '1 公尺內無雜物', stdEn: 'Nothing within 1 m', type: '拍照' }
  ].map(function (x) { x.stationId = 'S01'; x.on = 'Y'; x.updatedAt = now; return x; }));
}

/* ============================================================
 * GET / POST
 * ============================================================ */
function doGet(e) {
  var p = (e && e.parameter) || {};
  try {
    if (p.action === 'config') return json_(config_(p.all === '1'));
    if (p.action === 'photo') return json_(getPhoto_(p.id));
    if (p.action) return json_(fail_('未知的 action：' + p.action));
  } catch (err) {
    return json_(fail_(errMsg_(err)));
  }
  return json_({ ok: true, message: '工廠巡檢 API 已就緒', api: API_VERSION });
}

function doPost(e) {
  var p;
  try {
    p = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {};
  } catch (parseErr) {
    return json_(fail_('body 不是有效的 JSON'));
  }
  var handler;
  switch (p.action) {
    case 'login': handler = login_; break;
    case 'uploadPhoto': handler = uploadPhoto_; break;
    case 'addVisits': handler = addVisits_; break;
    case 'saveRoute': handler = saveRoute_; break;
    case 'saveStation': handler = saveStation_; break;
    case 'sortStations': handler = sortStations_; break;
    default: return json_(fail_('未知的 action：' + (p.action || '(空白)')));
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return json_(fail_('系統忙碌中，請稍後再試'));
  try {
    return json_(handler(p));
  } catch (err) {
    return json_(fail_(errMsg_(err)));
  } finally {
    lock.releaseLock();
  }
}

function login_(p) {
  return isAdmin_(p.pw) ? { ok: true } : authFail_();
}

/* ============================================================
 * 讀取設定
 * ============================================================ */
function config_(all) {
  var ss = SpreadsheetApp.getActive();
  var t = readSetup_(ss);
  if (fillMissingIds_(ss, t)) t = readSetup_(ss);

  var routes = t.routes.filter(function (r) { return r.id; }).map(routeOut_);
  var firstRoute = routes.length ? routes[0].id : '';
  var routeOn = {};
  routes.forEach(function (r) { routeOn[r.id] = r.on; });

  var stations = t.stations.filter(function (s) { return s.id; })
    .map(function (s) { return stationOut_(s, firstRoute); }).sort(bySeq_);
  var stationOn = {};
  stations.forEach(function (s) { stationOn[s.id] = s.on && routeOn[s.routeId] !== false; });

  var items = itemsOut_(t.items);

  if (!all) {
    routes = routes.filter(function (r) { return r.on; });
    stations = stations.filter(function (s) { return stationOn[s.id]; });
    items = items.filter(function (i) { return i.on && stationOn[i.stationId]; });
  }
  return {
    ok: true, api: API_VERSION, serverTime: nowStr_(),
    routes: routes, stations: stations, items: items,
    issues: openIssues_(ss), today: todayVisits_(ss)
  };
}

function routeOut_(r) {
  return { id: r.id, name: r.name, en: r.en, freq: r.freq || FREQS[0], deadline: r.deadline, on: !isNo_(r.on) };
}

function stationOut_(s, firstRoute) {
  return {
    id: s.id, key: s.key, routeId: s.routeId || firstRoute || '', seq: s.seq, area: s.area, name: s.name, en: s.en,
    desc: s.desc, descEn: s.descEn, photo: s.photo, tabletOk: !isNo_(s.tabletOk), on: !isNo_(s.on)
  };
}

// 每站啟用中的項目依「號碼」排序後重新從 1 編號（Sheet 上漏號、重號、空白都不影響），停用的 no=0
function itemsOut_(rows) {
  var out = rows.map(function (x, i) { return { x: x, i: i }; })
    .filter(function (r) { return r.x.id && r.x.stationId; })
    .sort(function (a, b) {
      return cmp_(a.x.stationId, b.x.stationId) || cmp_(numOr_(a.x.no, 9999), numOr_(b.x.no, 9999)) || a.i - b.i;
    });
  var n = {};
  return out.map(function (r) {
    var x = r.x, on = !isNo_(x.on);
    if (on) n[x.stationId] = (n[x.stationId] || 0) + 1;
    return {
      id: x.id, key: x.key, stationId: x.stationId, no: on ? n[x.stationId] : 0, x: x.x, y: x.y,
      name: x.name, en: x.en, std: x.std, stdEn: x.stdEn, type: type_(x.type),
      options: splitList_(x.options), normal: splitList_(x.normal), lo: x.lo, hi: x.hi, unit: x.unit, on: on
    };
  });
}

function openIssues_(ss) {
  return readTable_(ss, SHEET_ISSUE, ISSUE_FIELDS).filter(function (x) {
    return x.id && x.status !== ISSUE_CLOSED;
  }).map(function (x) {
    return { id: x.id, stationId: x.stationId, itemId: x.itemId, itemName: x.itemName, note: x.note, status: x.status || ISSUE_OPEN,
      foundAt: x.foundAt, lastAt: x.lastAt, count: x.count || 1, recheck: x.recheck, recheckAt: x.recheckAt };
  });
}

function todayVisits_(ss) {
  var today = todayStr_(), seen = {}, out = [];
  readTable_(ss, SHEET_RECORD, RECORD_FIELDS, TODAY_SCAN_ROWS).forEach(function (r) {
    if (r.date !== today || !r.visitId) return;
    var v = seen[r.visitId];
    if (!v) {
      v = seen[r.visitId] = { visitId: r.visitId, stationId: r.stationId, finishAt: r.finishAt, empId: r.empId, empName: r.empName, ng: 0 };
      out.push(v);
    }
    if (r.result === 'NG') v.ng++;
  });
  return out;
}

function readSetup_(ss) {
  return {
    routes: readTable_(ss, SHEET_ROUTE, ROUTE_FIELDS),
    stations: readTable_(ss, SHEET_STATION, STATION_FIELDS),
    items: readTable_(ss, SHEET_ITEM, ITEM_FIELDS)
  };
}

// 直接在 Sheet 新增的列沒有 ID 時自動補上；有補才回傳 true
function fillMissingIds_(ss, t) {
  var noRoute = function (r) { return !r.id && r.name; };
  var noItem = function (r) { return !r.id && r.name && r.stationId; };
  if (!t.routes.some(noRoute) && !t.stations.some(noRoute) && !t.items.some(noItem)) return false;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return false;   // 這次補不到，下次再補；沒有 ID 的列先不回傳
  try {
    t = readSetup_(ss);
    var fill = function (name, fields, rows, lack, next) {
      var target = ensureSheet_(ss, name, fields);
      rows.forEach(function (r, i) {
        if (!lack(r)) return;
        r.id = next(rows, r);
        writeCells_(target, fields, i + 2, { id: r.id });
      });
    };
    fill(SHEET_ROUTE, ROUTE_FIELDS, t.routes, noRoute, function (rows) { return nextId_('R', rows); });
    fill(SHEET_STATION, STATION_FIELDS, t.stations, noRoute, function (rows) { return nextId_('S', rows); });
    fill(SHEET_ITEM, ITEM_FIELDS, t.items, noItem, function (rows, r) { return nextItemId_(rows, r.stationId); });
    SpreadsheetApp.flush();
    return true;
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * 照片（存在雲端硬碟，不公開；平板透過 action=photo 讀回來存在本機）
 * ============================================================ */
function photoFolders_() {
  var props = PropertiesService.getScriptProperties();
  var keep = function (key, create) {
    var id = props.getProperty(key);
    if (id) {
      try {
        var old = DriveApp.getFolderById(id);
        if (!old.isTrashed()) return old;
      } catch (err) { /* 資料夾被刪除，重建 */ }
    }
    var made = create();
    props.setProperty(key, made.getId());
    return made;
  };
  var root = keep('FOLDER_ROOT_ID', function () { return DriveApp.createFolder(FOLDER_ROOT); });
  return {
    station: keep('FOLDER_STATION_ID', function () { return root.createFolder(FOLDER_STATION); }),
    record: keep('FOLDER_RECORD_ID', function () { return root.createFolder(FOLDER_RECORD); })
  };
}

function uploadPhoto_(p) {
  var id = str_(p.id);
  if (!ID_RE.test(id)) return fail_('照片 id 格式不正確');
  if (p.kind !== 'station' && p.kind !== 'record') return fail_('kind 需為 station 或 record');
  if (p.kind === 'station' && !isAdmin_(p.pw)) return authFail_();
  var data = String(p.data || '').replace(/^data:[^,]*,/, '');
  if (!data) return fail_('沒有照片內容');
  if (data.length > PHOTO_MAX_B64) return fail_('照片太大，請先壓縮');

  var date = DATE_RE.test(str_(p.date)) ? str_(p.date) : todayStr_();
  var folders = photoFolders_();
  var folder = p.kind === 'station' ? folders.station : childFolder_(folders.record, date.slice(0, 7));
  var label = str_(p.name).replace(/[\\\/:*?"<>|\s]+/g, '_').slice(0, 40);
  var name = [date, label, id.slice(0, 8)].filter(Boolean).join('_') + '.jpg';

  var same = folder.getFilesByName(name);   // 回應遺失後重送：用檔名認出同一張
  if (same.hasNext()) return { ok: true, id: id, fileId: same.next().getId(), duplicate: true };
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(data), 'image/jpeg', name));
  return { ok: true, id: id, fileId: file.getId(), duplicate: false };
}

function childFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function getPhoto_(fileId) {
  fileId = str_(fileId);
  if (!FILE_RE.test(fileId)) return fail_('照片 ID 格式不正確');
  var file = DriveApp.getFileById(fileId);
  if (!inPhotoFolders_(file)) return fail_('不是巡檢系統的照片');
  var blob = file.getBlob();
  return { ok: true, id: fileId, mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

// 只提供「站點照片」與「巡檢照片（含各月份子資料夾）」裡的檔案，避免用這個網址讀到雲端硬碟其他檔案
function inPhotoFolders_(file) {
  var props = PropertiesService.getScriptProperties();
  var stationId = props.getProperty('FOLDER_STATION_ID'), recordId = props.getProperty('FOLDER_RECORD_ID');
  var parents = file.getParents();
  while (parents.hasNext()) {
    var f = parents.next();
    if (f.getId() === stationId || f.getId() === recordId) return true;
    var grand = f.getParents();
    while (grand.hasNext()) if (grand.next().getId() === recordId) return true;
  }
  return false;
}

/* ============================================================
 * 巡檢紀錄（呼叫端已持有 ScriptLock）
 * ============================================================ */
function addVisits_(p) {
  if (!Array.isArray(p.visits)) return fail_('visits 需為陣列');
  var ss = SpreadsheetApp.getActive();
  var rec = ensureSheet_(ss, SHEET_RECORD, RECORD_FIELDS);
  var have = valueSet_(rec, '巡檢單ID');
  var saved = [], skipped = [], failed = [];
  p.visits.forEach(function (v) {
    var id = str_(v && v.id);
    try {
      var bad = checkVisit_(v);
      if (bad) { failed.push({ id: id, error: bad }); return; }
      if (have[id]) { skipped.push(id); return; }
      writeVisit_(ss, rec, v, id);
      have[id] = true;
      saved.push(id);
    } catch (err) {
      failed.push({ id: id, error: errMsg_(err) });
    }
  });
  return { ok: true, saved: saved, skipped: skipped, failed: failed };
}

function checkVisit_(v) {
  if (!v || !ID_RE.test(str_(v.id))) return '巡檢單 id 格式不正確';
  if (!DATE_RE.test(str_(v.date))) return '日期格式需為 yyyy-MM-dd';
  if (!str_(v.stationId)) return '缺少站點ID';
  if (!str_(v.empId)) return '缺少巡檢人工號';
  if (!Array.isArray(v.items) || !v.items.length) return '沒有點檢項目';
  for (var i = 0; i < v.items.length; i++) {
    var x = v.items[i] || {};
    if (!str_(x.itemName)) return '第 ' + (i + 1) + ' 項缺少項目名稱';
    if (['OK', 'NG', ''].indexOf(str_(x.result)) < 0) return '第 ' + (i + 1) + ' 項的結果只能是 OK、NG 或空白';
  }
  return '';
}

function writeVisit_(ss, rec, v, visitId) {
  var now = nowStr_(), empId = empId_(v.empId);
  var rows = v.items.map(function (x, i) {
    var files = (Array.isArray(x.photos) ? x.photos : []).map(str_).filter(function (f) { return FILE_RE.test(f); });
    return {
      date: str_(v.date), routeName: v.routeName, area: v.area, stationId: str_(v.stationId), stationName: v.stationName,
      itemId: str_(x.itemId), itemName: x.itemName, std: x.std, type: type_(x.type), lo: x.lo, hi: x.hi, unit: x.unit,
      result: str_(x.result), value: x.value, choice: x.choice, note: x.note,
      photos: '', photoIds: files.join(LIST_SEP), files: files,
      empId: empId, empName: v.empName, arriveAt: v.arriveAt, finishAt: v.finishAt, arriveBy: v.arriveBy,
      id: visitId + '-' + pad2_(i + 1), visitId: visitId, deviceId: v.deviceId, uploadedAt: now
    };
  });
  // 先更新異常追蹤（用紀錄ID 認重送），再一次寫入整張巡檢單；中途失敗重送時兩邊都不會重複
  updateIssues_(ss, v, rows);
  var start = appendRows_(rec, RECORD_FIELDS, rows);
  rows.forEach(function (r, i) { linkPhotos_(rec, start + i, r.files); });
  SpreadsheetApp.flush();
}

function updateIssues_(ss, v, rows) {
  if (!rows.some(function (r) { return r.itemId && r.result; })) return;
  var t = ensureSheet_(ss, SHEET_ISSUE, ISSUE_FIELDS);
  var all = readTable_(ss, SHEET_ISSUE, ISSUE_FIELDS);
  var open = {}, known = {};
  all.forEach(function (x, i) {
    if (x.recordId) known[x.recordId] = true;
    if (x.itemId && x.status !== ISSUE_CLOSED) open[x.itemId] = i;
  });
  var who = [empId_(v.empId), str_(v.empName)].filter(Boolean).join(' ');
  var when = str_(v.finishAt) || nowStr_();
  var fresh = [];
  rows.forEach(function (r) {
    if (!r.itemId || known[r.id]) return;
    var i = open[r.itemId], x = i == null ? null : all[i];
    if (r.result === 'NG' && !x) {
      fresh.push({
        status: ISSUE_OPEN, foundAt: when, lastAt: when, count: 1, area: r.area, stationId: r.stationId, stationName: r.stationName,
        itemId: r.itemId, itemName: r.itemName, note: r.note, finder: who, photos: '', photoIds: r.photoIds, files: r.files,
        recordId: r.id, lastRecordId: r.id
      });
    } else if (x && x.lastRecordId !== r.id && (r.result === 'NG' || r.result === 'OK')) {
      var up = { recheck: r.result, recheckAt: when, recheckBy: who, lastRecordId: r.id };
      if (r.result === 'NG') { up.lastAt = when; up.count = (x.count || 1) + 1; }
      writeCells_(t, ISSUE_FIELDS, i + 2, up);
    }
  });
  if (!fresh.length) return;
  var prefix = 'NG' + str_(v.date).replace(/-/g, '').slice(2) + '-';
  var n = maxSuffix_(all, prefix);
  fresh.forEach(function (f) { f.id = prefix + pad2_(++n); });
  var start = appendRows_(t, ISSUE_FIELDS, fresh);
  fresh.forEach(function (f, i) { linkPhotos_(t, start + i, f.files); });
}

// 「照片」欄寫成可點的連結（照片1、照片2…）。失敗只記 log，檔案 ID 已經存在「照片檔案ID」欄
function linkPhotos_(target, row, files) {
  if (!files || !files.length) return;
  try {
    var labels = files.map(function (f, i) { return '照片' + (i + 1); });
    var rich = SpreadsheetApp.newRichTextValue().setText(labels.join('  ')), pos = 0;
    labels.forEach(function (text, i) {
      rich.setLinkUrl(pos, pos + text.length, 'https://drive.google.com/file/d/' + files[i] + '/view');
      pos += text.length + 2;
    });
    target.sheet.getRange(row, target.map['照片']).setRichTextValue(rich.build());
  } catch (err) {
    console.log('照片連結寫入失敗：' + errMsg_(err));
  }
}

/* ============================================================
 * 站點設定（需要管理密碼；呼叫端已持有 ScriptLock）
 * ============================================================ */
function saveRoute_(p) {
  if (!isAdmin_(p.pw)) return authFail_();
  var r = p.route || {};
  if (!str_(r.name)) return fail_('請填路線名稱');
  var ss = SpreadsheetApp.getActive();
  var t = ensureSheet_(ss, SHEET_ROUTE, ROUTE_FIELDS);
  var rows = readTable_(ss, SHEET_ROUTE, ROUTE_FIELDS);
  var i = findRow_(rows, str_(r.id), '');
  if (str_(r.id) && i < 0) return fail_('找不到路線 ' + str_(r.id));
  var obj = {
    id: i < 0 ? nextId_('R', rows) : rows[i].id, name: r.name, en: r.en,
    freq: FREQS.indexOf(str_(r.freq)) >= 0 ? str_(r.freq) : FREQS[0], deadline: r.deadline,
    on: r.on === false ? 'N' : 'Y', updatedAt: nowStr_()
  };
  if (i < 0) appendRows_(t, ROUTE_FIELDS, [obj]); else writeCells_(t, ROUTE_FIELDS, i + 2, obj);
  SpreadsheetApp.flush();
  return { ok: true, route: readTable_(ss, SHEET_ROUTE, ROUTE_FIELDS).map(routeOut_).filter(function (x) { return x.id === obj.id; })[0] };
}

function saveStation_(p) {
  if (!isAdmin_(p.pw)) return authFail_();
  var s = p.station || {}, items = Array.isArray(p.items) ? p.items : null;   // 沒帶 items＝不動點檢項目
  var bad = checkStation_(s, items || []);
  if (bad) return fail_(bad);

  var ss = SpreadsheetApp.getActive(), now = nowStr_();
  var ts = ensureSheet_(ss, SHEET_STATION, STATION_FIELDS), ti = ensureSheet_(ss, SHEET_ITEM, ITEM_FIELDS);
  var stations = readTable_(ss, SHEET_STATION, STATION_FIELDS);
  var routes = readTable_(ss, SHEET_ROUTE, ROUTE_FIELDS).filter(function (r) { return r.id; });
  var i = findRow_(stations, str_(s.id), str_(s.key));
  if (str_(s.id) && i < 0) return fail_('找不到站點 ' + str_(s.id));

  // 站點
  var routeId = str_(s.routeId) || (i >= 0 ? stations[i].routeId : '') || (routes[0] ? routes[0].id : '');
  var obj = {
    routeId: routeId, area: s.area, name: s.name, en: s.en, desc: s.desc, descEn: s.descEn,
    tabletOk: s.tabletOk === false ? 'N' : 'Y', on: s.on === false ? 'N' : 'Y', updatedAt: now
  };
  if (s.photo !== undefined) obj.photo = str_(s.photo);
  if (i < 0) {
    var last = 0;
    stations.forEach(function (x) { if (x.routeId === routeId) last = Math.max(last, x.seq || 0); });
    obj.id = nextId_('S', stations);
    obj.key = str_(s.key);
    obj.seq = last + 1;
    appendRows_(ts, STATION_FIELDS, [obj]);
  } else {
    obj.id = stations[i].id;
    writeCells_(ts, STATION_FIELDS, i + 2, obj);
  }

  if (items) saveItems_(ss, ti, obj.id, items, Array.isArray(p.known) ? p.known.map(str_) : null, now);
  SpreadsheetApp.flush();

  return {
    ok: true,
    station: readTable_(ss, SHEET_STATION, STATION_FIELDS).filter(function (x) { return x.id === obj.id; })
      .map(function (x) { return stationOut_(x, routes[0] && routes[0].id); })[0],
    items: itemsOut_(readTable_(ss, SHEET_ITEM, ITEM_FIELDS)).filter(function (x) { return x.stationId === obj.id; })
  };
}

// 有帶的更新或新增，沒帶的停用（known 有給時，只停用 known 裡的）
function saveItems_(ss, ti, stationId, items, known, now) {
  var rows = readTable_(ss, SHEET_ITEM, ITEM_FIELDS), used = {}, fresh = [];
  items.forEach(function (x, n) {
    var type = type_(x.type), isNum = type === '數值', isSel = type === '選單';
    var o = {
      stationId: stationId, no: n + 1, name: str_(x.name), en: str_(x.en), std: str_(x.std), stdEn: str_(x.stdEn), type: type,
      options: isSel ? listText_(x.options) : '', normal: isSel ? listText_(x.normal) : '',
      lo: isNum ? str_(x.lo) : '', hi: isNum ? str_(x.hi) : '', unit: isNum ? str_(x.unit) : '',
      x: pct_(x.x), y: pct_(x.y), on: 'Y', updatedAt: now
    };
    var k = findRow_(rows, str_(x.id), str_(x.key));
    if (k >= 0 && rows[k].stationId === stationId && !used[k]) {
      used[k] = true;
      writeCells_(ti, ITEM_FIELDS, k + 2, o);
    } else {
      o.id = nextItemId_(rows.concat(fresh), stationId);
      o.key = str_(x.key);
      fresh.push(o);
    }
  });
  rows.forEach(function (r, k) {
    if (r.stationId !== stationId || used[k] || isNo_(r.on)) return;
    if (known && known.indexOf(r.id) < 0) return;
    writeCells_(ti, ITEM_FIELDS, k + 2, { on: 'N', updatedAt: now });
  });
  if (fresh.length) appendRows_(ti, ITEM_FIELDS, fresh);
}

function checkStation_(s, items) {
  if (!str_(s.name)) return '請填站點名稱';
  if (!str_(s.id) && !ID_RE.test(str_(s.key))) return '新站點缺少 key';
  for (var i = 0; i < items.length; i++) {
    var x = items[i] || {}, at = '第 ' + (i + 1) + ' 項';
    if (!str_(x.name)) return at + '請填項目名稱';
    var type = type_(x.type), lo = numOrNull_(x.lo), hi = numOrNull_(x.hi);
    if (type === '數值' && lo != null && hi != null && lo > hi) return at + '下限大於上限';
    if (type === '選單') {
      var opts = listOf_(x.options);
      if (opts.length < 2) return at + '選單至少要 2 個選項';
      if (listOf_(x.normal).some(function (n) { return opts.indexOf(n) < 0; })) return at + '的正常選項不在選項裡';
    }
  }
  return '';
}

function sortStations_(p) {
  if (!isAdmin_(p.pw)) return authFail_();
  if (!Array.isArray(p.ids)) return fail_('ids 需為陣列');
  var ss = SpreadsheetApp.getActive();
  var t = ensureSheet_(ss, SHEET_STATION, STATION_FIELDS);
  var rows = readTable_(ss, SHEET_STATION, STATION_FIELDS);
  p.ids.forEach(function (id, n) {
    var i = findRow_(rows, str_(id), '');
    if (i >= 0 && rows[i].seq !== n + 1) writeCells_(t, STATION_FIELDS, i + 2, { seq: n + 1 });
  });
  SpreadsheetApp.flush();
  return { ok: true };
}

/* ============================================================
 * 共用工具：分頁讀寫
 * ============================================================ */

// 分頁不存在就建立；缺少的表頭依序補在最右邊（不動既有欄位與資料）。回傳 {sheet, map: 表頭→欄號}
function ensureSheet_(ss, name, fields) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  var lastCol = sh.getLastColumn();
  var existing = lastCol ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(str_) : [];
  var missing = fields.map(function (f) { return f[0]; }).filter(function (h) { return existing.indexOf(h) < 0; });
  if (missing.length) {
    var need = lastCol + missing.length;
    if (sh.getMaxColumns() < need) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
    sh.getRange(1, lastCol + 1, 1, missing.length).setNumberFormat('@').setValues([missing]).setFontWeight('bold');
    sh.setFrozenRows(1);
    existing = existing.concat(missing);
    // 文字欄整欄先設純文字，之後直接在 Sheet 輸入 0574、10:00 也不會被轉型
    fields.forEach(function (f) {
      if (f[2] === 'text' && missing.indexOf(f[0]) >= 0 && sh.getMaxRows() > 1) {
        sh.getRange(2, existing.indexOf(f[0]) + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@');
      }
    });
  }
  return { sheet: sh, map: mapOf_(existing) };
}

function mapOf_(headers) {
  var map = {};
  headers.forEach(function (h, i) { h = str_(h); if (h && !(h in map)) map[h] = i + 1; });
  return map;
}

// 依表頭讀成物件陣列，第 i 筆＝第 i+2 列（空白列也保留，列號才對得起來）；tail 有給就只讀最後幾列
function readTable_(ss, name, fields, tail) {
  var sh = ss.getSheetByName(name);
  if (!sh) return [];
  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2 || !lastCol) return [];
  var map = mapOf_(sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0]);
  var start = tail ? Math.max(2, lastRow - tail + 1) : 2;
  var range = sh.getRange(start, 1, lastRow - start + 1, lastCol);
  var disp = range.getDisplayValues(), vals = range.getValues();
  return disp.map(function (row, i) {
    var o = {};
    fields.forEach(function (f) {
      var c = map[f[0]];
      if (f[2] === 'num') o[f[1]] = c ? numOrNull_(vals[i][c - 1]) : null;
      else o[f[1]] = c ? str_(row[c - 1]) : '';
    });
    return o;
  });
}

// 在最後新增多列，回傳起始列號
function appendRows_(target, fields, objs) {
  var sh = target.sheet, map = target.map, width = 0, c;
  fields.forEach(function (f) { width = Math.max(width, map[f[0]]); });
  var start = sh.getLastRow() + 1, end = start + objs.length - 1;
  if (end > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), end - sh.getMaxRows());

  var fmt = [];
  for (c = 0; c < width; c++) fmt.push('General');
  fields.forEach(function (f) { if (f[2] === 'text') fmt[map[f[0]] - 1] = '@'; });
  var values = objs.map(function (o) {
    var row = [];
    for (var k = 0; k < width; k++) row.push('');
    fields.forEach(function (f) { row[map[f[0]] - 1] = cellValue_(f, o[f[1]]); });
    return row;
  });
  var range = sh.getRange(start, 1, objs.length, width);
  range.setNumberFormats(objs.map(function () { return fmt; }));
  range.setValues(values);
  return start;
}

// 只改 obj 有帶的欄位；相鄰的欄合併成一次寫入，其他欄（包含你自己加的）不動
function writeCells_(target, fields, row, obj) {
  var cells = fields.filter(function (f) { return obj[f[1]] !== undefined; }).map(function (f) {
    return { c: target.map[f[0]], v: cellValue_(f, obj[f[1]]), fmt: f[2] === 'text' ? '@' : 'General' };
  }).sort(function (a, b) { return a.c - b.c; });
  var i = 0;
  while (i < cells.length) {
    var j = i;
    while (j + 1 < cells.length && cells[j + 1].c === cells[j].c + 1) j++;
    var part = cells.slice(i, j + 1);
    target.sheet.getRange(row, cells[i].c, 1, part.length)
      .setNumberFormats([part.map(function (x) { return x.fmt; })])
      .setValues([part.map(function (x) { return x.v; })]);
    i = j + 1;
  }
}

function cellValue_(field, v) {
  if (field[2] === 'num') { var n = numOrNull_(v); return n == null ? '' : n; }
  var s = str_(v);
  return s.charAt(0) === '=' ? ' ' + s : s;   // 「=」開頭會被當成公式，前面補空白（讀取時會去掉）
}

function valueSet_(target, header) {
  var sh = target.sheet, last = sh.getLastRow(), set = {};
  if (last < 2) return set;
  sh.getRange(2, target.map[header], last - 1, 1).getDisplayValues().forEach(function (r) { var v = str_(r[0]); if (v) set[v] = true; });
  return set;
}

function addDropdown_(target, header, list) {
  var rule = SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(true).build();
  target.sheet.getRange(2, target.map[header], target.sheet.getMaxRows() - 1, 1).setDataValidation(rule);
}

/* ============================================================
 * 共用工具：編號與轉換
 * ============================================================ */

// 找出 id 或建立碼相同的列（0 起算），找不到回傳 -1
function findRow_(rows, id, key) {
  for (var i = 0; i < rows.length; i++) {
    if (id ? rows[i].id === id : (key && rows[i].key === key)) return i;
  }
  return -1;
}

// 停用的列也保留編號，所以編號（與已貼出去的 QR）不會重複使用
function maxSuffix_(rows, prefix) {
  var n = 0;
  rows.forEach(function (r) {
    if (String(r.id).indexOf(prefix) !== 0) return;
    var t = String(r.id).slice(prefix.length);
    if (/^\d+$/.test(t)) n = Math.max(n, Number(t));
  });
  return n;
}

function nextId_(prefix, rows) { return prefix + pad2_(maxSuffix_(rows, prefix) + 1); }
function nextItemId_(rows, stationId) { return stationId + '-' + pad2_(maxSuffix_(rows, stationId + '-') + 1); }

function type_(v) {
  v = str_(v).toUpperCase();
  if (v === '數值' || v === '數字') return '數值';
  if (v === '選單' || v === '拍照') return v;
  return 'OK/NG';
}

function empId_(v) { v = str_(v); return /^\d{1,3}$/.test(v) ? ('0000' + v).slice(-4) : v; }   // 0574 不可變成 574
function pct_(v) { var n = numOrNull_(v); return n == null ? '' : Math.round(Math.min(100, Math.max(0, n)) * 10) / 10; }
function pad2_(n) { return n < 10 ? '0' + n : String(n); }
function numOr_(v, d) { return v == null ? d : v; }
function cmp_(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function bySeq_(a, b) { return cmp_(numOr_(a.seq, 9999), numOr_(b.seq, 9999)) || cmp_(a.id, b.id); }
function str_(v) { return v == null ? '' : String(v).trim(); }
function splitList_(v) { return str_(v).split(/[、,，\n]/).map(str_).filter(Boolean); }
function listOf_(v) { return Array.isArray(v) ? v.map(str_).filter(Boolean) : splitList_(v); }
function listText_(v) { return listOf_(v).join(LIST_SEP); }
function isNo_(v) { return /^(N|NO|否|FALSE|停用|0)$/i.test(str_(v)); }

function numOrNull_(v) {
  if (v === '' || v == null) return null;
  var n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  return isFinite(n) && String(v).trim() !== '' ? n : null;
}

function tz_() { return SpreadsheetApp.getActive().getSpreadsheetTimeZone() || 'Asia/Taipei'; }
function nowStr_() { return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss'); }
function todayStr_() { return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd'); }

function isAdmin_(pw) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str_(pw).toLowerCase(), Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('') === ADMIN_HASH;
}

function authFail_() { return { ok: false, auth: true, error: '管理密碼錯誤' }; }
function fail_(msg) { return { ok: false, error: msg }; }
function errMsg_(err) { return (err && err.message) ? err.message : String(err); }

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
