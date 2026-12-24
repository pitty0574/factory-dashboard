/**
 * 調漆紀錄表 API（Google Apps Script，容器綁定在「調漆紀錄表」這份 Google Sheet）
 *
 * 獨立的試算表與 Web App，不與射出、報廢單共用。前端：paint-mixing/paint-mixing.html（PAINT_WEBAPP_URL）。
 *
 * ── 部署方式 ──────────────────────────────────────────────
 * 1. 開啟「調漆紀錄表」試算表 → 擴充功能 → Apps Script，將本檔內容整份貼到 Code.gs 並儲存。
 * 2. 函式選單選 setupSheets → 執行一次並完成授權（建立所有分頁與表頭；已存在則只在最右邊補缺少的表頭，不動資料）。
 * 3. 部署 → 新增部署作業 → 類型「網頁應用程式」，執行身分：我，誰可以存取：所有人。
 *    取得的 /exec 網址填入 paint-mixing.html 的 PAINT_WEBAPP_URL。
 * 4. 之後修改程式碼：部署 → 管理部署作業 → 編輯（鉛筆）→ 版本選「新版本」→ 部署，網址不變。
 *
 * ── 分頁 ──────────────────────────────────────────────────
 * 調漆紀錄、桶號明細：上傳的紀錄（以紀錄ID去重）
 * 塗料主檔、批號主檔、下拉選單：主資料，由你在 Sheet 維護；第一次由前端內嵌 MASTER 匯入（只匯入一次，
 *   分頁已有資料就不匯入）。平板現場新增的件號／批號／車型／顏色／廠商在上傳時補在最後
 *   （來源＝現場新增；下拉選單沒有來源欄，改用黃底＋註解「現場新增 日期」），已存在的不重複新增、不覆蓋你改過的值。
 * 歷史紀錄、歷史疑似錯字件號、歷史匯入說明：手動匯入的舊資料。本程式一律只以分頁名稱存取（不用 getSheets() 掃全部分頁），
 *   上傳、主檔下載、setupSheets、批號庫存都不讀不寫這三個分頁，也不計入庫存；只有查詢頁的唯讀 query 會讀
 *   「歷史紀錄」「歷史疑似錯字件號」（「歷史匯入說明」不讀）。
 *
 * ── API ───────────────────────────────────────────────────
 * GET  ?action=master → {ok, needsSeed, serverTime, parts:[…], lots:[…], options:{vendors, models, colors, solvents},
 *                         lots:[{part, lot, total:數字或 null, unknown:總桶數為「不清楚」, status}],
 *                         stock:[{part, lot, total:數字或 null, totalText, kg, drums:{桶號:累計KG}, drumLast:{桶號:最後使用時間},
 *                                 opened, openedN, openedKg, lastDate}],
 *                         rules:[{part, solvent, item, lo, hi, msg, en, row}], ruleErrors:['第 N 列：…']}
 * GET  （其他）       → {ok:true, message}，用來確認網址可用
 * POST body（JSON 字串；前端不帶 Content-Type，瀏覽器以 text/plain 送出，避開 CORS preflight）：
 *      {action:'paintMix', record:{id, device_id, created_at, date, time, temp, vendor, lot, part,
 *        drums:[{no, qty}], main, solv, hard, adj, visc, imp, models:[], esd, color, gun1, gun2,
 *        operator_id, operator_name, operator_found}}
 *      → {ok:true, id, duplicate:false, receivedAt}  新寫入
 *      → {ok:true, id, duplicate:true}               紀錄ID 已存在，未重複寫入（算已收到）
 *      {action:'addMaster', items:{parts:{件號:{v}}, lots:[{part, lot}], vendors:[], models:[], colors:[]}}
 *      → {ok:true, added:{parts, lots, options}}
 *      {action:'seedMaster', master:<前端內嵌 MASTER>} → {ok:true, seeded:{…}} 或 {ok:true, skipped:true}
 *      {action:'updateStock'} → 重算並覆寫「批號庫存」分頁 → {ok:true, rows}
 *      {action:'query', key, sheet:'mix'|'drum'|'stock'|'hist'|'typo', offset, limit}
 *      → {ok:true, sheet, header:[…], rows:[[顯示值…]], total, offset, next}   查詢頁（paint-query.html）專用，唯讀
 *        每批最多 2000 列，next 為下一批的 offset（沒有了是 null）；不取 ScriptLock，不建立分頁、不寫入任何儲存格。
 *        key 必須等於指令碼屬性 PAINT_QUERY_KEY（未設定時一律拒絕）→ 錯誤回 {ok:false, auth:true, error}
 *        平板的上傳與同步不需要 key，行為不變。
 *
 * 桶號：「調漆紀錄」桶號欄只存第幾桶，多桶用「、」連接（例 3、4），總桶數另存在最右邊的「總桶數」欄；
 *       第一版的舊資料（例 012/013）不改，彙總時以「桶號明細」逐桶計算。單桶且沒填該桶用量時，該桶用量＝主劑用量。
 *       桶子沒有標籤時桶號存文字「無標示」，總桶數不知道時存文字「不清楚」（不存成 0 或空白）；這兩種不列入剩餘量與桶序分析。
 *       塗料廠不照桶號順序出貨、庫房也不照順序領，跳號是正常的，總桶數也不代表廠內庫存，所以不算未開桶數。
 * 剩餘量（以件號查塗料主檔的每桶淨重）：只算已開封的桶，每桶剩餘＝每桶淨重－該桶累計用量（最低 0）；
 *       已開桶剩餘KG＝已開封各桶剩餘的合計。沒有每桶淨重時留白。
 * 總桶數：批號主檔的總桶數空白時由平板補上；原本是「不清楚」、之後平板填了數字時改成該數字；其他已填的值不覆蓋。
 * 種類：「塗料主檔」最右邊的「種類」欄（底漆／面漆／金油／溶劑／硬化劑）。既有件號的空白種類只依規則自動填一次
 *       （Script Property 記錄），規則判斷不了的留白並標黃色由你填；之後不再自動覆蓋。
 *       平板新增的件號帶入當時選的種類，每桶淨重預設 12。
 * 異常規則：啟用＝Y 的列才生效；件號／溶劑種類空白代表全部；指定件號的規則優先於全部適用的規則；
 *       上下限可只填一邊；填錯的列略過，並在 ruleErrors 回報列號。
 * 錯誤一律回傳 {ok:false, id, error:訊息}，前端會維持待上傳。
 *
 * 去重：兩個紀錄分頁各自以「紀錄ID」檢查，已存在就不再寫入；所以即使上次只寫完其中一個分頁，
 *       重送時只會補上缺少的那一邊，不會在任一分頁產生重複列。
 * 純文字：日期、時間、批號、件號、桶號、工號、車型、顏色、ID 欄一律以 '@' 格式寫入，避免開頭 0 被吃掉或被轉成日期。
 * 欄位：寫入時依表頭名稱找欄；新欄位一律補在最右邊，既有欄位順序與資料不動。
 */

var SHEET_MIX = '調漆紀錄';
var SHEET_DRUM = '桶號明細';
var SHEET_PARTS = '塗料主檔';
var SHEET_LOTS = '批號主檔';
var SHEET_OPTIONS = '下拉選單';
var SHEET_STOCK = '批號庫存';
var SHEET_RULES = '異常規則';
var SHEET_HIST = '歷史紀錄';
var SHEET_TYPO = '歷史疑似錯字件號';

// 查詢頁可讀的分頁（唯讀）；其他分頁一律拒絕
var QUERY_SHEETS = { mix: SHEET_MIX, drum: SHEET_DRUM, stock: SHEET_STOCK, hist: SHEET_HIST, typo: SHEET_TYPO };
var QUERY_MAX_ROWS = 2000;
var PROP_QUERY_KEY = 'PAINT_QUERY_KEY';

// 調漆紀錄：表頭 ↔ 紀錄 key（前 21 欄為第一版欄位，新欄位一律加在最後）
var MIX_FIELDS = [
  ['日期', 'date', 'text'],
  ['調漆時間', 'time', 'text'],
  ['塗料溫度', 'temp', 'num'],
  ['廠商', 'vendor', 'text'],
  ['塗料批號', 'lot', 'text'],
  ['塗料件號', 'part', 'text'],
  ['桶號', 'drumNos', 'text'],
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
  ['伺服器收到時間', 'receivedAt', 'text'],
  ['操作人員工號', 'operatorId', 'text'],
  ['操作人員姓名', 'operatorName', 'text'],
  ['總桶數', 'total', 'num'],
  ['溶劑種類', 'solventType', 'text'],
  ['高沸添加量(g)', 'hb', 'num'],
  ['低沸添加量(g)', 'lb', 'num'],
  ['調整劑備註', 'adjNote', 'text'],
  ['異常項目', 'anomalyItems', 'text'],
  ['異常原因', 'anomalyReason', 'text'],
  ['種類', 'partType', 'text'],
  ['溶劑件號', 'solvPart', 'text'],
  ['硬化劑件號', 'hardPart', 'text']
];

// 桶號明細：每一桶一列（單桶時該桶用量＝主劑用量）；前 5 欄為第一版欄位
var DRUM_FIELDS = [
  ['紀錄ID', 'id', 'text'],
  ['日期', 'date', 'text'],
  ['塗料批號', 'lot', 'text'],
  ['桶號', 'no', 'text'],
  ['該桶用量', 'qty', 'num'],
  ['塗料件號', 'part', 'text'],
  ['總桶數', 'total', 'num']
];

// 塗料主檔：一個件號一列（每桶淨重只放這裡，剩餘量一律以件號查）
var PART_FIELDS = [
  ['件號', 'part', 'text'],
  ['廠商', 'vendor', 'text'],
  ['標準溶劑比', 'rs', 'num'],
  ['標準硬化劑比', 'rh', 'num'],
  ['粘度下限', 'vmin', 'num'],
  ['粘度上限', 'vmax', 'num'],
  ['每桶淨重KG', 'kg', 'num'],
  ['常用顏色', 'colors', 'text'],        // 多個用「、」分隔
  ['常用車型', 'models', 'text'],        // 多個用「、」分隔
  ['啟用', 'on', 'text'],                // N／否 → 平板不顯示
  ['來源', 'src', 'text'],
  ['新增日期', 'added', 'text'],
  ['種類', 'type', 'text']               // 底漆／面漆／金油／溶劑／硬化劑；空白＝未分類
];

var PART_TYPES = ['底漆', '面漆', '金油', '溶劑', '硬化劑'];
var PROP_TYPES_FILLED = 'PART_TYPES_FILLED';
var TYPE_YELLOW = '#FFF2CC';
var PRIMER_PARTS = ['C11-8PA04H', 'C11-8PA04', 'C11-8PA05H', 'C11-8P599E', 'C11-TP244', 'C11-TP274', 'C11-TP203',
  'C11-TP245', 'C11-8P04H', 'C11-8PA90', 'C11-8PA50H', 'C11-8PA44', 'C11-T1345', 'C11-5PA04H'];
var NEW_PART_KG = 12;   // 平板新增件號的每桶淨重預設值

// 批號主檔：同件號＋批號只有一列
var LOT_FIELDS = [
  ['件號', 'part', 'text'],
  ['批號', 'lot', 'text'],
  ['總桶數', 'total', 'num'],
  ['狀態', 'status', 'text'],            // 停用／用完 → 平板不列入選單
  ['來源', 'src', 'text'],
  ['新增日期', 'added', 'text']
];

// 下拉選單：每一欄是一個清單（第 2 列起往下）
var OPTION_KEYS = [['廠商', 'vendors'], ['車型', 'models'], ['顏色', 'colors'], ['溶劑種類', 'solvents']];
var OPTION_FIELDS = OPTION_KEYS.map(function (o) { return [o[0], o[1], 'text']; });
var DEFAULT_SOLVENTS = ['冬季型', '夏季型'];

// 批號庫存：由程式依「桶號明細」重算後整頁覆寫（請勿手動修改；表頭與這裡不同時整頁改寫成這個表頭）
var STOCK_FIELDS = [
  ['件號', 'part', 'text'],
  ['批號', 'lot', 'text'],
  ['總桶數', 'totalText', 'num'],         // 數字，或文字「不清楚」
  ['已開桶號', 'opened', 'text'],         // 依桶號排序，用「、」連接
  ['已開桶數', 'openedN', 'num'],
  ['已開桶剩餘KG', 'openedKg', 'num'],
  ['最後使用日', 'lastDate', 'text']
];

var UNKNOWN_TOTAL = '不清楚';   // 不知道總桶數（桶號沒有標籤時平板送「無標示」，以文字原樣存入）

// 異常規則：下限／上限以文字讀取，才能分辨「空白」與「填錯」
var RULE_FIELDS = [
  ['啟用', 'on', 'text'],
  ['件號', 'part', 'text'],
  ['溶劑種類', 'solvent', 'text'],
  ['檢查項目', 'item', 'text'],
  ['下限', 'lo', 'text'],
  ['上限', 'hi', 'text'],
  ['提醒訊息', 'msg', 'text'],
  ['英文訊息', 'en', 'text']
];
var RULE_ITEMS = ['溶劑比例', '硬化劑比例', '粘度', '阻抗值', '塗料溫度', '高沸添加量', '低沸添加量'];
var RULE_EXAMPLES = [
  { on: 'N', part: '', solvent: '', item: '粘度', lo: '', hi: '',
    msg: '（範例）全部件號的粘度範圍：填好下限／上限後把啟用改成 Y', en: '(Example) Viscosity range for all parts' },
  { on: 'N', part: 'C24-TP001', solvent: '冬季型', item: '溶劑比例', lo: '', hi: '',
    msg: '（範例）指定件號＋溶劑種類的溶劑比例：填好後把啟用改成 Y', en: '(Example) Solvent ratio for this part in winter' }
];
var PROP_RULE_EXAMPLES = 'RULE_EXAMPLES_ADDED';

var SOURCE_SEED = 'MASTER 匯入';
var SOURCE_FIELD = '現場新增';
var PROP_SEEDED = 'MASTER_SEEDED';
var LIST_SEP = '、';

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
  ensureSheet_(ss, SHEET_PARTS, PART_FIELDS);
  ensureSheet_(ss, SHEET_LOTS, LOT_FIELDS);
  ensureSheet_(ss, SHEET_OPTIONS, OPTION_FIELDS);
  ensureStockSheet_(ss);
  ensureRules_(ss);
  fillPartTypesOnce_(ss);
}

/* ============================================================
 * GET / POST
 * ============================================================ */
function doGet(e) {
  var p = (e && e.parameter) || {};
  try {
    if ((p.action || p.type) === 'master') return json_(getMaster_());
  } catch (err) {
    return json_({ ok: false, error: errMsg_(err) });
  }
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
  // 查詢頁的唯讀讀取：不取 ScriptLock（不會讓平板上傳等待），不寫入任何分頁
  if (action === 'query') {
    try {
      return json_(query_(params));
    } catch (qErr) {
      return json_({ ok: false, error: errMsg_(qErr) });
    }
  }
  var handler;
  switch (action) {
    case 'paintMix': handler = function () { return paintMix_(params.record || params.data || params); }; break;
    case 'addMaster': handler = function () { return addMaster_(params.items || params.master || {}); }; break;
    case 'seedMaster': handler = function () { return seedMaster_(params.master || {}); }; break;
    case 'updateStock': handler = function () { return updateStock_(); }; break;
    default:
      return json_({ ok: false, error: '未知的 action：' + (action || '(空白)') });
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return json_({ ok: false, error: '系統忙碌中，請稍後再試' });
  }
  try {
    return json_(handler());
  } catch (err) {
    var r = params.record || params;
    return json_({ ok: false, id: r && r.id, error: errMsg_(err) });
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================
 * query：查詢頁分批讀取（唯讀，呼叫端不持有 ScriptLock）
 * ============================================================ */
function query_(p) {
  var want = PropertiesService.getScriptProperties().getProperty(PROP_QUERY_KEY);
  if (!want) return { ok: false, auth: true, error: '尚未設定查詢密碼（指令碼屬性 ' + PROP_QUERY_KEY + '）' };
  if (str_(p.key) !== String(want).trim()) return { ok: false, auth: true, error: '查詢密碼錯誤' };
  var name = QUERY_SHEETS[p.sheet];
  if (!name) return { ok: false, error: '不提供這個資料表：' + str_(p.sheet) };

  var sh = SpreadsheetApp.getActive().getSheetByName(name);   // 只讀；分頁不存在就回空的，不建立
  if (!sh) return { ok: true, sheet: p.sheet, header: [], rows: [], total: 0, offset: 0, next: null, serverTime: nowStr_() };
  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  var total = lastCol ? Math.max(0, lastRow - 1) : 0;
  var offset = Math.max(0, Math.floor(Number(p.offset) || 0));
  var limit = Math.min(QUERY_MAX_ROWS, Math.max(1, Math.floor(Number(p.limit) || QUERY_MAX_ROWS)));
  var header = lastCol ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(str_) : [];
  var n = Math.max(0, Math.min(limit, total - offset));
  var rows = n ? sh.getRange(offset + 2, 1, n, lastCol).getDisplayValues() : [];
  return { ok: true, sheet: p.sheet, header: header, rows: rows, total: total, offset: offset,
    next: offset + n < total ? offset + n : null, serverTime: nowStr_() };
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
      return { id: rec.id, date: rec.date, lot: rec.lot, no: d.no, qty: d.qty, part: rec.part, total: rec.total };
    }));
  }
  if (!inMix) {
    appendRows_(mix, MIX_FIELDS, [rec]);
  }
  SpreadsheetApp.flush();

  // 主檔回寫：失敗只記 log，不影響紀錄已寫入的結果（前端下一步 addMaster 也會再補一次）
  if (!inMix) {
    try {
      addMaster_(recordToItems_(rec));
    } catch (wbErr) {
      console.log('主檔回寫失敗：' + errMsg_(wbErr) + '｜' + rec.id);
    }
  }

  return { ok: true, id: rec.id, duplicate: inMix, receivedAt: rec.receivedAt };
}

// 欄位名稱容錯（a || b），統一成字串；數值欄在寫入時才轉。舊版前端沒有的欄位（例如操作人員）留白
function normalize_(r) {
  var drumsRaw = Array.isArray(r.drums) ? r.drums : [];
  var drums = drumsRaw.map(function (d) {
    if (d == null) return null;
    if (typeof d !== 'object') return { no: str_(d), qty: '' };
    return { no: str_(d.no || d.drum || d.drumNo), qty: str_(d.qty != null ? d.qty : d.amount) };
  }).filter(function (d) { return d && d.no; });
  // 單桶且沒填該桶用量（含第一版留白的舊紀錄）→ 該桶用量＝主劑用量
  if (drums.length === 1 && drums[0].qty === '') drums[0].qty = str_(r.main);

  var models = Array.isArray(r.models) ? r.models.map(str_).filter(Boolean) : splitList_(r.models || r.model);
  var esd = r.esd === true || r.esd === 'true' || r.esd === 'Y';
  var colorRaw = str_(r.color);
  var color = str_(r.colorFull) || ((esd ? '靜電' : '') + colorRaw);

  var operatorId = str_(r.operator_id || r.operatorId || r.operator);
  if (/^\d{1,3}$/.test(operatorId)) operatorId = ('0000' + operatorId).slice(-4);  // 0574 不可變成 574
  var operatorName = str_(r.operator_name || r.operatorName);
  if (operatorId && !operatorName && r.operator_found === false) operatorName = '查無工號';

  return {
    id: str_(r.id || r.recordId),
    deviceId: str_(r.device_id || r.deviceId),
    createdAt: fmtDateTime_(r.created_at || r.createdAt),
    date: str_(r.date),
    time: str_(r.time),
    temp: str_(r.temp),
    vendor: str_(r.vendor),
    lot: str_(r.lot || r.batch),
    part: str_(r.part || r.partNo),
    drums: drums,
    drumNos: drums.map(function (d) { return d.no; }).join(LIST_SEP),
    main: str_(r.main),
    solv: str_(r.solv || r.solvent),
    hard: str_(r.hard || r.hardener),
    adj: str_(r.adj),
    visc: str_(r.visc || r.viscosity),
    imp: str_(r.imp),
    modelList: models,
    models: models.join(LIST_SEP),
    colorRaw: colorRaw,
    color: color,
    gun1: str_(r.gun1),
    gun2: str_(r.gun2),
    operatorId: operatorId,
    operatorName: operatorName,
    total: str_(r.total_drums != null ? r.total_drums : r.totalDrums),
    solventType: str_(r.solvent_type || r.solventType),
    hb: str_(r.hb != null ? r.hb : r.highBoil),
    lb: str_(r.lb != null ? r.lb : r.lowBoil),
    adjNote: str_(r.adj_note || r.adjNote),
    anomalyItems: str_(r.anomaly_items || r.anomalyItems),
    anomalyReason: str_(r.anomaly_reason || r.anomalyReason),
    partType: validType_(r.part_type || r.partType),
    solvPart: str_(r.solv_part || r.solvPart),
    hardPart: str_(r.hard_part || r.hardPart)
  };
}

// 一筆紀錄中可能是新的主資料
function recordToItems_(rec) {
  var parts = {};
  if (rec.part) parts[rec.part] = { v: rec.vendor, colors: rec.colorRaw ? [rec.colorRaw] : [], models: rec.modelList,
    type: rec.partType, kg: NEW_PART_KG };
  if (rec.solvPart && !parts[rec.solvPart]) parts[rec.solvPart] = { v: '', type: '溶劑' };
  if (rec.hardPart && !parts[rec.hardPart]) parts[rec.hardPart] = { v: '', type: '硬化劑' };
  return {
    parts: parts,
    lots: rec.part && rec.lot ? [{ part: rec.part, lot: rec.lot, total: rec.total }] : [],
    vendors: rec.vendor ? [rec.vendor] : [],
    models: rec.modelList,
    colors: rec.colorRaw ? [rec.colorRaw] : []
  };
}

/* ============================================================
 * 主資料
 * ============================================================ */

// 下載主檔：分頁不存在時當作空的（GET 不建立分頁）
function getMaster_() {
  var ss = SpreadsheetApp.getActive();
  var parts = readTable_(ss, SHEET_PARTS, PART_FIELDS).filter(function (p) { return p.part; }).map(function (p) {
    return {
      part: p.part, vendor: p.vendor, rs: p.rs, rh: p.rh, vmin: p.vmin, vmax: p.vmax, kg: p.kg,
      colors: splitList_(p.colors), models: splitList_(p.models), on: !isNo_(p.on), type: validType_(p.type)
    };
  });
  // total 維持數字或 null（舊版平板照常使用），「不清楚」另用 unknown 標示
  var lots = readTable_(ss, SHEET_LOTS, asText_(LOT_FIELDS, 'total')).filter(function (l) { return l.part && l.lot; }).map(function (l) {
    var t = totalVal_(l.total);
    return { part: l.part, lot: l.lot, total: typeof t === 'number' ? t : null, unknown: t === UNKNOWN_TOTAL, status: l.status };
  });
  var options = readOptions_(ss);
  var rules = readRules_(ss);
  return {
    ok: true,
    needsSeed: !PropertiesService.getScriptProperties().getProperty(PROP_SEEDED),
    serverTime: nowStr_(),
    parts: parts,
    lots: lots,
    options: options,
    stock: computeStock_(ss),
    rules: rules.rules,
    ruleErrors: rules.errors
  };
}

// 第一次匯入內嵌 MASTER：只做一次（Script Property 記錄）；分頁已有資料的不匯入、不覆蓋
function seedMaster_(master) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty(PROP_SEEDED)) return { ok: true, skipped: true };
  if (!master || typeof master.parts !== 'object') return { ok: false, error: 'master 格式不正確' };

  var ss = SpreadsheetApp.getActive();
  var today = todayStr_();
  var seeded = { parts: 0, lots: 0, options: 0 };

  var ps = ensureSheet_(ss, SHEET_PARTS, PART_FIELDS);
  if (ps.sheet.getLastRow() < 2) {
    var partRows = Object.keys(master.parts).map(function (code) {
      var p = master.parts[code] || {};
      var vr = Array.isArray(p.vr) ? p.vr : [];
      return {
        part: str_(code), vendor: str_(p.v), rs: p.rs == null ? '' : p.rs, rh: p.rh == null ? '' : p.rh,
        vmin: vr[0] == null ? '' : vr[0], vmax: vr[1] == null ? '' : vr[1], kg: '',
        colors: (Array.isArray(p.col) ? p.col : []).map(str_).filter(Boolean).join(LIST_SEP),
        models: '', on: 'Y', src: SOURCE_SEED, added: today
      };
    }).filter(function (p) { return p.part; });
    if (partRows.length) appendRows_(ps, PART_FIELDS, partRows);
    seeded.parts = partRows.length;
  }

  var ls = ensureSheet_(ss, SHEET_LOTS, LOT_FIELDS);
  if (ls.sheet.getLastRow() < 2) {
    var seen = {}, lotRows = [];
    Object.keys(master.parts).forEach(function (code) {
      var p = master.parts[code] || {};
      (Array.isArray(p.lots) ? p.lots : []).forEach(function (lot) {
        var key = lotKey_(code, lot);
        if (!str_(lot) || seen[key]) return;
        seen[key] = true;
        lotRows.push({ part: str_(code), lot: str_(lot), total: '', status: '使用中', src: SOURCE_SEED, added: today });
      });
    });
    if (lotRows.length) appendRows_(ls, LOT_FIELDS, lotRows);
    seeded.lots = lotRows.length;
  }

  var os = ensureSheet_(ss, SHEET_OPTIONS, OPTION_FIELDS);
  if (os.sheet.getLastRow() < 2) {
    var lists = {
      vendors: master.vendors || [], models: master.models || [], colors: master.colors || [], solvents: DEFAULT_SOLVENTS
    };
    OPTION_KEYS.forEach(function (o) {
      var vals = uniq_((lists[o[1]] || []).map(str_).filter(Boolean));
      if (!vals.length) return;
      ensureRows_(os.sheet, vals.length + 1);
      os.sheet.getRange(2, os.map[o[0]], vals.length, 1).setNumberFormat('@')
        .setValues(vals.map(function (v) { return [v]; }));
      seeded.options += vals.length;
    });
  }

  props.setProperty(PROP_SEEDED, nowStr_());
  fillPartTypesOnce_(ss);
  return { ok: true, seeded: seeded };
}

// 現場新增的主資料：不存在才補在最後，已存在的完全不動（呼叫端已持有 ScriptLock）
function addMaster_(items) {
  items = items || {};
  var added = { parts: 0, lots: 0, options: 0 };
  // 尚未匯入 MASTER 前不寫主檔：否則分頁先有了現場新增的列，第一次匯入會被判定「已有資料」而跳過。
  // 前端在上傳紀錄前會先觸發匯入；這裡沒寫的項目仍留在平板的現場新增清單，下次上傳再補
  if (!PropertiesService.getScriptProperties().getProperty(PROP_SEEDED)) {
    return { ok: true, added: added, deferred: true };
  }
  var ss = SpreadsheetApp.getActive();
  var today = todayStr_();

  var partItems = items.parts && typeof items.parts === 'object' ? items.parts : {};
  var partCodes = Object.keys(partItems).map(str_).filter(Boolean);
  if (partCodes.length) {
    var ps = ensureSheet_(ss, SHEET_PARTS, PART_FIELDS);
    var have = {};
    readTable_(ss, SHEET_PARTS, PART_FIELDS).forEach(function (p) { if (p.part) have[p.part.toUpperCase()] = true; });
    var newParts = [];
    Object.keys(partItems).forEach(function (code) {
      var c = str_(code);
      if (!c || have[c.toUpperCase()]) return;
      have[c.toUpperCase()] = true;
      var it = partItems[code] || {};
      var kg = Number(it.kg);
      newParts.push({
        part: c, vendor: str_(it.v || it.vendor), rs: '', rh: '', vmin: '', vmax: '', kg: isFinite(kg) && kg > 0 ? kg : '',
        colors: listOf_(it.colors).join(LIST_SEP), models: listOf_(it.models).join(LIST_SEP),
        on: 'Y', src: SOURCE_FIELD, added: today, type: validType_(it.type)
      });
    });
    if (newParts.length) appendRows_(ps, PART_FIELDS, newParts);
    added.parts = newParts.length;
  }

  // lots：新批號；totals：既有批號在平板上輸入的總桶數（數字或「不清楚」）。
  // Sheet 上該格空白才填；原本是「不清楚」、這次是數字時改成數字；其他已填的值不動
  var lotItems = (Array.isArray(items.lots) ? items.lots : []).concat(Array.isArray(items.totals) ? items.totals : []);
  added.totals = 0;
  if (lotItems.length) {
    var ls = ensureSheet_(ss, SHEET_LOTS, LOT_FIELDS);
    var rowOf = {}, totalOf = {};
    readTable_(ss, SHEET_LOTS, asText_(LOT_FIELDS, 'total')).forEach(function (l, i) {
      var k = lotKey_(l.part, l.lot);
      if (l.part && l.lot && !(k in rowOf)) { rowOf[k] = i + 2; totalOf[k] = l.total; }
    });
    var newLots = [], fresh = {};
    lotItems.forEach(function (it) {
      var part = str_(it && it.part), lot = str_(it && it.lot), total = totalVal_(it && it.total);
      if (!part || !lot) return;
      var k = lotKey_(part, lot);
      if (fresh[k]) { if (total != null && canSetTotal_(fresh[k].total, total)) fresh[k].total = total; return; }
      if (k in rowOf) {
        if (total != null && canSetTotal_(totalOf[k], total)) {
          var cell = ls.sheet.getRange(rowOf[k], ls.map['總桶數']);
          if (canSetTotal_(cell.getDisplayValue(), total)) { cell.setValue(total); totalOf[k] = String(total); added.totals++; }
        }
        return;
      }
      fresh[k] = { part: part, lot: lot, total: total == null ? '' : total, status: '使用中', src: SOURCE_FIELD, added: today };
      newLots.push(fresh[k]);
    });
    if (newLots.length) appendRows_(ls, LOT_FIELDS, newLots);
    added.lots = newLots.length;
  }

  var optLists = { vendors: listOf_(items.vendors), models: listOf_(items.models), colors: listOf_(items.colors) };
  if (optLists.vendors.length || optLists.models.length || optLists.colors.length) {
    var os = ensureSheet_(ss, SHEET_OPTIONS, OPTION_FIELDS);
    OPTION_KEYS.forEach(function (o) {
      (optLists[o[1]] || []).forEach(function (v) {
        if (appendOptionIfMissing_(os, o[0], v, today)) added.options++;
      });
    });
  }

  return { ok: true, added: added };
}

function readOptions_(ss) {
  var out = { vendors: [], models: [], colors: [], solvents: [] };
  var sh = ss.getSheetByName(SHEET_OPTIONS);
  if (!sh) return out;
  var lastRow = sh.getLastRow(), map = headerMap_(sh);
  if (lastRow < 2) return out;
  OPTION_KEYS.forEach(function (o) {
    var col = map[o[0]];
    if (!col) return;
    out[o[1]] = uniq_(sh.getRange(2, col, lastRow - 1, 1).getDisplayValues()
      .map(function (r) { return str_(r[0]); }).filter(Boolean));
  });
  return out;
}

// 下拉選單第 header 欄沒有相同的值（不分大小寫）時，寫到該欄最後一個非空白格的下一格（黃底＋註解）
function appendOptionIfMissing_(target, header, value, today) {
  value = str_(value);
  if (!value) return false;
  var sh = target.sheet, col = target.map[header];
  if (!col) return false;
  var lastRow = sh.getLastRow(), lastFilled = 1;
  if (lastRow > 1) {
    var vals = sh.getRange(2, col, lastRow - 1, 1).getDisplayValues();
    for (var i = 0; i < vals.length; i++) {
      var v = str_(vals[i][0]);
      if (v && v.toUpperCase() === value.toUpperCase()) return false;
      if (v) lastFilled = i + 2;
    }
  }
  var row = lastFilled + 1;
  ensureRows_(sh, row);
  sh.getRange(row, col).setNumberFormat('@').setValue(value).setBackground('#FFF2CC').setNote(SOURCE_FIELD + ' ' + today);
  return true;
}

/* ============================================================
 * 種類
 * ============================================================ */

function validType_(v) {
  v = str_(v);
  return PART_TYPES.indexOf(v) >= 0 ? v : '';
}

// 既有件號的預設種類；判斷不了回傳 ''
function partTypeRule_(code) {
  var c = str_(code).toUpperCase();
  if (/^C2[34]/.test(c) || c === 'C11-TP017') return '金油';
  if (/^C12/.test(c)) return '面漆';
  if (PRIMER_PARTS.indexOf(c) >= 0) return '底漆';
  return '';
}

// 只做一次：種類空白的列依規則填入；規則判斷不了的標黃色。已有種類的列完全不動（呼叫端已持有 ScriptLock 或為手動執行）
function fillPartTypesOnce_(ss) {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty(PROP_TYPES_FILLED) || !props.getProperty(PROP_SEEDED)) return { filled: 0, yellow: 0, skipped: true };
  var t = ensureSheet_(ss, SHEET_PARTS, PART_FIELDS);
  var sh = t.sheet, cPart = t.map['件號'], cType = t.map['種類'];
  var n = sh.getLastRow() - 1, filled = 0, yellow = 0;
  if (n > 0) {
    var codes = sh.getRange(2, cPart, n, 1).getDisplayValues();
    var range = sh.getRange(2, cType, n, 1);
    var types = range.getDisplayValues();
    var bgs = range.getBackgrounds();
    for (var i = 0; i < n; i++) {
      var code = str_(codes[i][0]);
      if (!code || str_(types[i][0]) !== '') continue;
      var tp = partTypeRule_(code);
      if (tp) { types[i][0] = tp; filled++; } else { bgs[i][0] = TYPE_YELLOW; yellow++; }
    }
    range.setNumberFormat('@').setValues(types);
    range.setBackgrounds(bgs);
  }
  props.setProperty(PROP_TYPES_FILLED, nowStr_());
  return { filled: filled, yellow: yellow };
}

/* ============================================================
 * 批號庫存
 * ============================================================ */

// 依「桶號明細」逐桶彙總各件號＋批號的用量（已上傳的紀錄都在這裡，同一筆不會算兩次）
// 只看已開封的桶：每桶累計用量、最後使用時間；「無標示」與非數字的舊桶號不列入剩餘量
function computeStock_(ss) {
  var recs = {};
  readTable_(ss, SHEET_MIX, [['紀錄ID', 'id', 'text'], ['塗料件號', 'part', 'text'], ['塗料批號', 'lot', 'text'],
    ['主劑用量(KG)', 'main', 'num'], ['總桶數', 'total', 'text'], ['日期', 'date', 'text'], ['調漆時間', 'time', 'text'],
    ['建立時間', 'createdAt', 'text']]).forEach(function (r) { if (r.id) recs[r.id] = r; });
  var drumRows = readTable_(ss, SHEET_DRUM, asText_(DRUM_FIELDS, 'total')).filter(function (d) { return d.id; });
  var drumCount = {};
  drumRows.forEach(function (d) { drumCount[d.id] = (drumCount[d.id] || 0) + 1; });

  var kgOf = {};
  readTable_(ss, SHEET_PARTS, PART_FIELDS).forEach(function (p) { if (p.part && !(p.part.toUpperCase() in kgOf)) kgOf[p.part.toUpperCase()] = p.kg; });
  var lotTotal = {};
  readTable_(ss, SHEET_LOTS, asText_(LOT_FIELDS, 'total')).forEach(function (l) {
    var k = lotKey_(l.part, l.lot);
    if (l.part && l.lot && !(k in lotTotal)) lotTotal[k] = { part: l.part, lot: l.lot, total: totalVal_(l.total) };
  });

  var map = {};
  var entry = function (part, lot) {
    var k = lotKey_(part, lot);
    return map[k] || (map[k] = { part: part, lot: lot, drums: {}, last: {}, recTotal: null, recAt: '', lastDate: '' });
  };
  drumRows.forEach(function (d) {
    var rec = recs[d.id] || {};
    var part = d.part || rec.part, lot = d.lot || rec.lot;
    if (!part || !lot) return;
    var date = d.date || rec.date || '';
    var at = rec.createdAt || (date + ' ' + (rec.time || '')).trim();   // 最後使用時間：建立時間，沒有就用日期＋調漆時間
    var e = entry(part, lot);
    if (date > e.lastDate) e.lastDate = date;
    var t = totalVal_(d.total !== '' ? d.total : rec.total);
    if (t != null && at >= e.recAt) { e.recTotal = t; e.recAt = at; }
    var no = str_(d.no);
    if (!/^\d+$/.test(no)) return;   // 無標示、非數字的舊桶號
    var n = String(Number(no));
    var qty = d.qty != null ? d.qty : (drumCount[d.id] === 1 && rec.main != null ? rec.main : 0);
    e.drums[n] = round3_((e.drums[n] || 0) + qty);
    if (!e.last[n] || at > e.last[n]) e.last[n] = at;
  });
  Object.keys(lotTotal).forEach(function (k) { if (lotTotal[k].total != null) entry(lotTotal[k].part, lotTotal[k].lot); });

  return Object.keys(map).map(function (k) {
    var e = map[k];
    var total = lotTotal[k] && lotTotal[k].total != null ? lotTotal[k].total : e.recTotal;
    var kg = kgOf[e.part.toUpperCase()];
    var opened = Object.keys(e.drums).map(Number).sort(function (a, b) { return a - b; });
    var openedKg = kg == null ? null : round3_(opened.reduce(function (s, n) { return s + Math.max(0, kg - e.drums[String(n)]); }, 0));
    return { part: e.part, lot: e.lot, total: typeof total === 'number' ? total : null, totalText: total == null ? '' : String(total),
      kg: kg == null ? null : kg, drums: e.drums, drumLast: e.last,
      opened: opened.join(LIST_SEP), openedN: opened.length, openedKg: openedKg, lastDate: e.lastDate };
  }).sort(function (a, b) { return a.lastDate < b.lastDate ? 1 : a.lastDate > b.lastDate ? -1 : 0; });
}

// 「批號庫存」表頭與 STOCK_FIELDS 不同（舊版的使用中桶號／未開桶數…）→ 整頁清掉改寫表頭；此分頁只由程式產生
function ensureStockSheet_(ss) {
  var sh = ss.getSheetByName(SHEET_STOCK);
  if (sh) {
    var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
    var head = lastCol ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].map(str_) : [];
    var want = STOCK_FIELDS.map(function (f) { return f[0]; });
    if (lastCol && head.join('|') !== want.join('|')) sh.getRange(1, 1, lastRow, lastCol).clearContent();
  }
  return ensureSheet_(ss, SHEET_STOCK, STOCK_FIELDS);
}

// 重算並整頁覆寫「批號庫存」（呼叫端已持有 ScriptLock）
function updateStock_() {
  var ss = SpreadsheetApp.getActive();
  ensureRules_(ss);   // 沒重新執行 setupSheets 時，第一次上傳也會建立「異常規則」分頁並補齊紀錄分頁的新表頭
  ensureSheet_(ss, SHEET_MIX, MIX_FIELDS);
  ensureSheet_(ss, SHEET_DRUM, DRUM_FIELDS);
  fillPartTypesOnce_(ss);
  var st = ensureStockSheet_(ss);
  var rows = computeStock_(ss);
  var lastRow = st.sheet.getLastRow(), lastCol = st.sheet.getLastColumn();
  if (lastRow > 1 && lastCol) st.sheet.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  if (rows.length) appendRows_(st, STOCK_FIELDS, rows);
  return { ok: true, rows: rows.length };
}

/* ============================================================
 * 異常規則
 * ============================================================ */

// 分頁不存在就建立；第一次建立時放 2 列範例（啟用＝N，不訂標準值）
function ensureRules_(ss) {
  var t = ensureSheet_(ss, SHEET_RULES, RULE_FIELDS);
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty(PROP_RULE_EXAMPLES)) {
    if (t.sheet.getLastRow() < 2) appendRows_(t, RULE_FIELDS, RULE_EXAMPLES);
    props.setProperty(PROP_RULE_EXAMPLES, nowStr_());
  }
  return t;
}

function readRules_(ss) {
  var rules = [], errors = [];
  readTable_(ss, SHEET_RULES, RULE_FIELDS).forEach(function (r, i) {
    var row = i + 2;
    if (!/^(Y|YES|是|TRUE|1|啟用)$/i.test(r.on)) return;      // 啟用不是 Y 的列不檢查
    var bad = function (why) { errors.push('第 ' + row + ' 列：' + why); };
    if (RULE_ITEMS.indexOf(r.item) < 0) return bad('檢查項目「' + r.item + '」不是 ' + RULE_ITEMS.join('、') + ' 之一');
    var lo = parseLimit_(r.lo), hi = parseLimit_(r.hi);
    if (lo === undefined) return bad('下限「' + r.lo + '」不是數字');
    if (hi === undefined) return bad('上限「' + r.hi + '」不是數字');
    if (lo == null && hi == null) return bad('下限與上限至少要填一個');
    if (lo != null && hi != null && lo > hi) return bad('下限 ' + lo + ' 大於上限 ' + hi);
    rules.push({ part: r.part, solvent: r.solvent, item: r.item, lo: lo, hi: hi, msg: r.msg, en: r.en, row: row });
  });
  return { rules: rules, errors: errors };
}

// 空白 → null；數字 → number；其他 → undefined（填錯）
function parseLimit_(v) {
  v = str_(v);
  if (v === '') return null;
  var n = Number(v.replace(',', '.'));
  return isFinite(n) ? n : undefined;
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

function headerMap_(sh) {
  var lastCol = sh.getLastColumn(), map = {};
  if (!lastCol) return map;
  sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0].forEach(function (h, i) {
    h = String(h).trim();
    if (h && !(h in map)) map[h] = i + 1;
  });
  return map;
}

// 依表頭名稱讀成物件陣列；文字欄取顯示值（避免被轉型），數值欄轉成數字或 null；分頁不存在回傳 []
function readTable_(ss, name, fields) {
  var sh = ss.getSheetByName(name);
  if (!sh) return [];
  var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  if (lastRow < 2 || !lastCol) return [];
  var map = headerMap_(sh);
  var disp = sh.getRange(2, 1, lastRow - 1, lastCol).getDisplayValues();
  var vals = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  return disp.map(function (row, i) {
    var o = {};
    fields.forEach(function (f) {
      var c = map[f[0]];
      if (!c) { o[f[1]] = f[2] === 'num' ? null : ''; return; }
      o[f[1]] = f[2] === 'num' ? numOrNull_(vals[i][c - 1]) : str_(row[c - 1]);
    });
    return o;
  });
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

function ensureRows_(sh, lastNeeded) {
  if (lastNeeded > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), lastNeeded - sh.getMaxRows());
}

// 依表頭名稱組列，一次寫入；文字欄先設 '@' 再寫值
function appendRows_(target, fields, objs) {
  var sh = target.sheet, map = target.map;
  var width = 0;
  fields.forEach(function (f) { width = Math.max(width, map[f[0]]); });
  var start = sh.getLastRow() + 1;
  ensureRows_(sh, start + objs.length - 1);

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

function str_(v) { return v == null ? '' : String(v).trim(); }

function round3_(x) { return Math.round(x * 1000) / 1000; }

function posInt_(v) {
  var n = Number(str_(v));
  return isFinite(n) && n > 0 && Math.floor(n) === n ? n : null;
}

// 總桶數：正整數 → 數字；「不清楚」→ 文字；其他 → null
function totalVal_(v) {
  if (str_(v) === UNKNOWN_TOTAL) return UNKNOWN_TOTAL;
  return posInt_(v);
}

// Sheet 上的總桶數（顯示值）可以改成 next：空白，或原本「不清楚」而這次是數字
function canSetTotal_(cur, next) {
  cur = str_(cur);
  return cur === '' || (cur === UNKNOWN_TOTAL && typeof next === 'number');
}

// 讀取用：把指定 key 的欄位改成文字讀（才看得到「不清楚」），寫入仍用原本的定義
function asText_(fields, key) {
  return fields.map(function (f) { return f[1] === key ? [f[0], f[1], 'text'] : f; });
}

function splitList_(v) {
  return str_(v).split(/[、,，]/).map(str_).filter(Boolean);  // 不用 /：顏色有「089 C/B」
}

function listOf_(v) {
  return uniq_((Array.isArray(v) ? v : splitList_(v)).map(str_).filter(Boolean));
}

function uniq_(arr) {
  var seen = {}, out = [];
  arr.forEach(function (v) { var k = String(v).toUpperCase(); if (!seen[k]) { seen[k] = true; out.push(v); } });
  return out;
}

function lotKey_(part, lot) { return str_(part).toUpperCase() + '\u0001' + str_(lot).toUpperCase(); }

function isNo_(v) { return /^(N|NO|否|FALSE|停用|0)$/i.test(str_(v)); }

function numOrNull_(v) {
  if (v === '' || v == null) return null;
  var n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  return isFinite(n) ? n : null;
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

function todayStr_() {
  return Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd');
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
