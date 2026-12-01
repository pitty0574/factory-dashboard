// ============================================================================
// rt-calc.js — 即時看板（person_part_analysis.html）的時段達成率計算，抽成純函式共用
//
// 來源：person_part_analysis.html（本檔建立時的版本）原樣搬出，計算邏輯一個字都不改。
// 為了變成純函式，只做了下列「介面」調整（都有標 ★）：
//   ★ tfDiscountEnabled：原本是頁面全域變數 → 由 computeRealtimeAchievement 的 tfDiscount 參數設定
//   ★ getPfCoefficient：原本讀 localStorage 'pf_coefficient'（看板載入時由系統設定 pf_coef 寫入）→ 由 pfCoef 參數設定
//   ★ fetchSystemSettings：只回傳 { settings, ok }，不呼叫 showSystemSettingsWarning（警示 DOM 留在各頁）
//   ★ fetchFromSheets：只保留讀取＋解析成 allRecords 格式的部分 → fetchRepairRecords / parseRepairRecords
//   ★ isActiveWorker / filterActiveRecords：原本讀頁面全域 WORKER_MAP → 改成參數傳入
//   ★ nowMin / currentSegIdx：原本讀系統時鐘 → computeRealtimeAchievement 以 now 參數計算（同一時刻結果相同）
// 新增：computeRealtimeAchievement（= buildRealtimeBoard + renderRtTableMerged 的運算部分，不含任何 DOM）
//
// ⚠ 即時看板改公式時，這個檔要同步改（目前 person_part_analysis.html 尚未改為引用本檔）
// 用法：<script src="rt-calc.js"></script> → window.RtCalc
// ============================================================================
window.RtCalc = (function () {
  'use strict';

  // ── 遲到／早退容錯（分鐘）：日目標依實際在場時間打折時使用，可自行調整 ──────────────
  // 首筆 ≤ 08:00 + LATE_BUFFER_MIN → 視為準時；末筆 ≥ 班別下班時間 − EARLY_LEAVE_BUFFER_MIN → 視為做到最後
  const LATE_BUFFER_MIN = 90;
  const EARLY_LEAVE_BUFFER_MIN = 90;

  // 看板的 DEFAULT_CONFIG.sheetName（SYSTEM_SETTINGS_DEFAULTS.sheet_name 用）
  const DEFAULT_SHEET_NAME = '整修日報';

  // ── 系統設定（Google Sheet「系統設定」分頁，A2:B6 key-value，全員共用）──────────────
  const SYSTEM_SETTINGS_RANGE = '系統設定!A2:B6';
  const SYSTEM_SETTINGS_DEFAULTS = {
    sheet_name:   DEFAULT_SHEET_NAME,
    bx_target:    51,
    mz_target:    39,
    min_interval: 30,
    pf_coef:      0.7
  };
  function buildSystemSettings(raw) {
    const d  = SYSTEM_SETTINGS_DEFAULTS;
    const bx = parseInt(raw.bx_target, 10);
    const mz = parseInt(raw.mz_target, 10);
    const mi = parseInt(raw.min_interval, 10);
    const pf = parseFloat(raw.pf_coef);
    return {
      sheet_name:   (raw.sheet_name || '').trim() || d.sheet_name,
      bx_target:    Number.isFinite(bx) ? bx : d.bx_target,
      mz_target:    Number.isFinite(mz) ? mz : d.mz_target,
      min_interval: Number.isFinite(mi) ? mi : d.min_interval,
      pf_coef:      Number.isFinite(pf) ? pf : d.pf_coef,
    };
  }
  // 讀取 Google Sheet「系統設定」分頁；失敗時回退：上次成功快取 → 程式內建預設值
  // ★ 純資料版：不呼叫 show/hideSystemSettingsWarning；err 給呼叫端自行決定要不要顯示警示
  async function fetchSystemSettings(id, key) {
    try {
      const range = encodeURIComponent(SYSTEM_SETTINGS_RANGE);
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}?key=${key}`;
      const res = await fetch(url);
      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        const msg = (errJson && errJson.error && errJson.error.message) || '';
        throw new Error(/unable to parse range|not found/i.test(msg) ? 'SHEET_MISSING' : `HTTP ${res.status}`);
      }
      const json = await res.json();
      const raw = {};
      (json.values || []).forEach(row => {
        const k = (row[0] || '').trim();
        if (k) raw[k] = row[1];
      });
      const settings = buildSystemSettings(raw);
      localStorage.setItem('sysSettingsCache', JSON.stringify(settings));
      return { settings, ok: true };
    } catch (e) {
      let cached = null;
      try { cached = JSON.parse(localStorage.getItem('sysSettingsCache') || 'null'); } catch(_) {}
      const settings = cached || SYSTEM_SETTINGS_DEFAULTS;
      return { settings, ok: false, err: e.message, usedCache: !!cached };
    }
  }

  const MZ_CODES = new Set(['51','A4D','41W','46V','PZ','TAS']);

  // ── 小件車型折算（可未來擴充）─────────────────────────────────────────────────
  // ★ 原本是頁面全域：tfDiscountEnabled（localStorage，預設 true）、pf_coefficient（localStorage，預設 0.70）
  let tfDiscountEnabled = true;
  let pfCoefficient = 0.70;
  function getPfCoefficient() {
    return pfCoefficient;
  }
  function getEquivalentQty(model) {
    const m = (model || '').trim();
    if (m === 'TF') return 0.3;
    if (m === 'PF') return getPfCoefficient();
    return 1;
  }
  // 依目前「小件車型折算」開關狀態，回傳單筆記錄的等效隻數（品質情報分頁不使用此函式，恆以筆數計算）
  function recEqQty(r) {
    return tfDiscountEnabled ? getEquivalentQty(r[4]) : 1;
  }
  function fmtQty(n) {
    const r = Math.round((n + Number.EPSILON) * 10) / 10;
    return Number.isInteger(r) ? String(r) : r.toFixed(1);
  }

  // ── 員工表過濾（★ WORKER_MAP 改為參數）────────────────────────────────────────
  function isActiveWorker(id, workerMap) {
    const info = (workerMap || {})[String(id ?? '').trim()];
    // 查無員工 → 預設顯示（避免新員工還沒登錄時被隱藏）
    if (!info) return true;
    return info.active;
  }
  function filterActiveRecords(records, workerMap) {
    return records.filter(r => isActiveWorker(r[1], workerMap)); // r[1] = 工號
  }

  // ── 「整修日報」讀取與解析（fetchFromSheets 的資料部分）──────────────────────────
  // 回傳 records：[date, pid, type, tsMin, carModel, partType, code, points, tsMs]（= 看板的 rawRecords）
  function parseRepairRecords(values) {
    // 固定欄位對應（依實際工作表結構）
    // A=col0 時間戳記, B=col1 記錄日期, C=col2 工號,
    // D=col3 車型,     E=col4 種類,     F=col5 顏色代號, G=col6 補漆總點數
    let dateCol = 1, pidCol = 2, codeCol = 5, ptsCol = 6;

    // 自動偵測：若 header 存在則修正（防止工作表欄位調整）
    const header = values[0].map(h => (h || '').trim());
    const isHeader = isNaN(Number(header[1])) && header[1].length > 0 && !/^\d{4}/.test(header[1]);
    if (isHeader) {
      header.forEach((h, i) => {
        if (/記錄日期|date/i.test(h))                        dateCol = i;
        else if (/工號|員工|人員/i.test(h))                   pidCol  = i;
        else if (/顏色代號|顏色|色碼|color/i.test(h))         codeCol = i;
        else if (/補漆總點數|點數|points/i.test(h))           ptsCol  = i;
      });
    }

    const records = [];
    values.slice(1).forEach(row => {
      const rawDate = (row[dateCol] || '').trim();
      const pid     = (row[pidCol]  || '').trim();
      const code    = (row[codeCol] || '').trim().toUpperCase();
      if (!rawDate) return; // 無日期無法歸類，直接略過；工號/顏色為空則留給「異常資料過濾」(Rule A) 判定並記錄剔除原因
      const date = normalizeDate(rawDate);
      if (!/^\d{4}\/\d{2}\/\d{2}$/.test(date)) {
        return;
      }
      const type = MZ_CODES.has(code) ? 'mz' : 'bx';
      const tsMin    = parseTimestampMinutes((row[0] || '').trim()); // col0 = 時間戳記
      const carModel = (row[3] || '').trim();                        // col3 = 車型
      const partType = (row[4] || '').trim();                        // col4 = 種類
      const rawPts   = row[ptsCol] !== undefined ? parseFloat(row[ptsCol]) : NaN;
      const points   = isNaN(rawPts) ? null : rawPts;
      const tsMs     = parseTimestampMs((row[0] || '').trim());        // col0 完整時間（含秒），直行率合併同件用
      records.push([date, pid, type, tsMin, carModel, partType, code, points, tsMs]);
    });
    return records;
  }
  async function fetchRepairRecords(id, key, sheet) {
    // 抓到 G 欄（col6 = 補漆總點數）
    const range = encodeURIComponent(sheet + '!A:G');
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}?key=${key}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const values = json.values || [];
    if (!values.length) throw new Error('無資料');
    return parseRepairRecords(values);
  }

  function normalizeDate(s) {
    // Strip time part and locale AM/PM markers before any parsing
    s = s.trim().replace(/\s*(上午|下午|AM|PM)[\s\d:：]*$/i, '').trim();
    s = s.split('T')[0].trim(); // ISO datetime
    s = s.replace(/-/g, '/');

    // YYYY/MM/DD — already canonical
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(s)) return s;

    // YYYY/M/D — zero-pad month and day
    const m1 = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (m1) return `${m1[1]}/${m1[2].padStart(2,'0')}/${m1[3].padStart(2,'0')}`;

    // M/D/YYYY (US locale from Sheets)
    const m2 = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m2) return `${m2[3]}/${m2[1].padStart(2,'0')}/${m2[2].padStart(2,'0')}`;

    // MM/DD — assume current year
    if (/^\d{2}\/\d{2}$/.test(s)) return `${new Date().getFullYear()}/${s}`;

    return ''; // unparseable — caller should skip
  }
  function dateToISO(s) { return s.replace(/\//g,'-'); } // YYYY/MM/DD → YYYY-MM-DD

  // ── Realtime Board ───────────────────────────────────────────────────────────
  const SEGMENTS = [
    { name:'第一段', label:'08:00～10:00', start: 8*60,      end: 10*60,    min: 120 },
    { name:'第二段', label:'10:10～12:00', start: 10*60+10,  end: 12*60,    min: 110 },
    { name:'第三段', label:'12:30～14:30', start: 12*60+30,  end: 14*60+30, min: 120 },
    { name:'第四段', label:'14:40～16:30', start: 14*60+40,  end: 16*60+30, min: 110 },
    { name:'第五段', label:'16:40～18:30', start: 16*60+40,  end: 18*60+30, min: 110 },
    { name:'第六段', label:'19:00～21:00', start: 19*60,     end: 21*60,    min: 120 },
  ];
  const FULL_WORK_MIN = SEGMENTS.reduce((s, g) => s + g.min, 0); // 690

  const SHIFT_TYPES = {
    'normal': { label: '正常班',    shortLabel: '正常班',   segCount: 4, badgeBg: '#eee',    badgeColor: '#777' },
    'ot2':    { label: '加班2小時', shortLabel: '加班2h',   segCount: 5, badgeBg: '#fde3cc', badgeColor: '#c8641a' },
    'ot4':    { label: '加班4小時', shortLabel: '加班4h',   segCount: 6, badgeBg: '#e67e22', badgeColor: '#fff' },
  };

  // 依「當天最後一筆實績時間戳記」判定該作業員的個人班別
  // ≤16:30 → 正常班；16:30~18:30 → 加班2小時；>18:30 → 加班4小時；無時間戳一律視為正常班
  function determineShiftKey(lastTsMin) {
    if (lastTsMin == null)        return 'normal';
    if (lastTsMin <= 16*60+30)    return 'normal';
    if (lastTsMin <= 18*60+30)    return 'ot2';
    return 'ot4';
  }

  // 將某一天的原始記錄依工號彙整，計算每人當天的個人班別與已依班別工時比例縮放後的個人目標
  // （完整說明見 person_part_analysis.html 同名函式上方註解）
  function getPersonsDailyBreakdown(dayRecs, bxTarget, mzTarget, nowMins = null) {
    const map = {};
    dayRecs.forEach(r => {
      const pid = r[1], type = r[2], tsMin = r[3];
      if (!pid || /^\d{4}[-\/]/.test(pid)) return;
      if (!map[pid]) map[pid] = { pid, bxQty: 0, mzQty: 0, firstTs: null, lastTs: null, minSeg: null };
      const p = map[pid];
      const eq = recEqQty(r);
      if (type === 'bx') p.bxQty += eq; else p.mzQty += eq;
      if (tsMin != null && (p.lastTs == null || tsMin > p.lastTs)) p.lastTs = tsMin;
      if (tsMin != null && (p.firstTs == null || tsMin < p.firstTs)) p.firstTs = tsMin;
      if (tsMin != null) {
        const segIdx = getSegmentIdx(tsMin);
        if (segIdx >= 0 && (p.minSeg == null || segIdx < p.minSeg)) p.minSeg = segIdx;
      }
    });
    Object.values(map).forEach(p => {
      p.totalQty = p.bxQty + p.mzQty;
      if (p.totalQty === 0)      p.blendedDayTarget = 0;
      else if (p.mzQty === 0)    p.blendedDayTarget = bxTarget;
      else if (p.bxQty === 0)    p.blendedDayTarget = mzTarget;
      else                       p.blendedDayTarget = bxTarget * (p.bxQty / p.totalQty) + mzTarget * (p.mzQty / p.totalQty);

      p.shiftKey = determineShiftKey(p.lastTs);
      p.segCount = SHIFT_TYPES[p.shiftKey].segCount;
      p.workMin  = SEGMENTS.slice(0, p.segCount).reduce((s, g) => s + g.min, 0);
      p.dayTarget = p.blendedDayTarget * p.workMin / FULL_WORK_MIN;

      p.bxDayTarget = (p.totalQty > 0 && p.bxQty > 0) ? bxTarget * (p.bxQty / p.totalQty) * p.workMin / FULL_WORK_MIN : 0;
      p.mzDayTarget = (p.totalQty > 0 && p.mzQty > 0) ? mzTarget * (p.mzQty / p.totalQty) * p.workMin / FULL_WORK_MIN : 0;

      p.arrivalSeg = p.minSeg != null ? p.minSeg : 0;

      // 實際在場區間與日目標打折（見函式上方說明）
      const expStart = SEGMENTS[0].start;
      const expEnd   = SEGMENTS[p.segCount - 1].end;
      p.isLate     = p.firstTs != null && p.firstTs > expStart + LATE_BUFFER_MIN;
      p.inProgress = nowMins != null && nowMins < expEnd - EARLY_LEAVE_BUFFER_MIN;
      p.isEarly    = !p.inProgress && p.lastTs != null && p.lastTs < expEnd - EARLY_LEAVE_BUFFER_MIN;
      p.actStartMin = p.isLate  ? p.firstTs : expStart;
      p.actEndMin   = p.isEarly ? p.lastTs  : expEnd;
      p.actWorkMin  = workMinBetween(p.actStartMin, p.actEndMin);
      if (p.actWorkMin <= 0) {
        // 首末筆都落在同一段休息時間內（休息時間補打）→ 視為在其歸屬時段在場
        const seg = SEGMENTS[Math.max(0, getSegmentIdx(p.firstTs))];
        p.actStartMin = seg.start; p.actEndMin = seg.end; p.actWorkMin = seg.min;
      }
      p.attendRatio = (p.isLate || p.isEarly) ? Math.min(1, p.actWorkMin / p.workMin) : 1;
      p.dayTarget   *= p.attendRatio;
      p.bxDayTarget *= p.attendRatio;
      p.mzDayTarget *= p.attendRatio;
    });
    return map;
  }

  // [fromMin, toMin) 區間內的實際工作分鐘數（只計各時段內的分鐘，休息時間自動排除）
  function workMinBetween(fromMin, toMin) {
    return SEGMENTS.reduce((s, g) => s + Math.max(0, Math.min(toMin, g.end) - Math.max(fromMin, g.start)), 0);
  }

  // 該人第 segIdx 段的在場工作分鐘數（實際在場區間與該時段的重疊）
  function personSegWorkMin(p, segIdx) {
    const g = SEGMENTS[segIdx];
    return Math.max(0, Math.min(p.actEndMin, g.end) - Math.max(p.actStartMin, g.start));
  }

  // 截至 nowMins，該人已提交的計畫比例（0..1）：實際在場區間內已流逝的工作分鐘 / 實際工時
  function getCommittedPlanRatioForPerson(nowMins, p) {
    if (!p.actWorkMin) return 0;
    return Math.min(1, workMinBetween(p.actStartMin, Math.min(nowMins, p.actEndMin)) / p.actWorkMin);
  }

  const BREAKS = [
    { label:'10:00～10:10', start: 10*60,    end: 10*60+10 },
    { label:'12:00～12:30', start: 12*60,    end: 12*60+30 },
    { label:'14:30～14:40', start: 14*60+30, end: 14*60+40 },
    { label:'16:30～16:40', start: 16*60+30, end: 16*60+40 },
    { label:'18:30～19:00', start: 18*60+30, end: 19*60    },
  ];
  const SHIFT_START = 8*60, SHIFT_END = 21*60;

  function nowMin() {
    const d = new Date();
    return d.getHours()*60 + d.getMinutes();
  }

  // 時間戳記 → 毫秒（含日期與秒；「2026/11/04 下午1:22:16」「2026-11-04 13:22:16」），無法解析回傳 null
  function parseTimestampMs(raw) {
    const m = String(raw || '').match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})[\sT]*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (!m) return null;
    let h = parseInt(m[5], 10);
    const ap = (m[4] || m[8] || '').toUpperCase();
    if ((ap === '下午' || ap === 'PM') && h < 12) h += 12;
    if ((ap === '上午' || ap === 'AM') && h === 12) h = 0;
    return new Date(+m[1], +m[2] - 1, +m[3], h, +m[6], +(m[7] || 0)).getTime();
  }

  function parseTimestampMinutes(rawTs) {
    if (!rawTs) return null;
    // 上午/下午 (Chinese AM/PM)
    const ampm = rawTs.match(/(上午|下午)\s*(\d{1,2}):(\d{2})/);
    if (ampm) {
      let h = parseInt(ampm[2]), m = parseInt(ampm[3]);
      if (ampm[1]==='下午' && h<12) h += 12;
      if (ampm[1]==='上午' && h===12) h = 0;
      return h*60 + m;
    }
    // 24h HH:MM or H:MM
    const t24 = rawTs.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\b/);
    if (t24) return parseInt(t24[1])*60 + parseInt(t24[2]);
    return null;
  }

  // 該時段結束後、至下一時段開始前的休息時間，視為該時段的收尾補打，歸屬於該（已結束的）時段
  // 例：10:00～10:10 的休息時間輸入，歸屬第一段（而非第二段）
  function getSegmentIdx(mins) {
    if (mins == null) return -1;
    if (mins < SEGMENTS[0].start) return -1; // 班前
    for (let i = 0; i < SEGMENTS.length; i++) {
      const segEnd = (i + 1 < SEGMENTS.length) ? SEGMENTS[i + 1].start : SEGMENTS[i].end;
      if (mins >= SEGMENTS[i].start && mins < segEnd) return i;
    }
    return -1; // 下班後
  }

  function currentSegIdx() { return getSegmentIdx(nowMin()); }

  // ★ 原 minutesToNextEvent 以系統時鐘計算；這裡改傳入 now（分鐘），文字邏輯相同
  function minutesToNextEvent(now) {
    if (now < SHIFT_START) return { text: `班前（${SHIFT_START-now} 分鐘後開班）` };
    if (now >= SHIFT_END)  return { text: '已下班' };
    for (const brk of BREAKS) {
      if (now >= brk.start && now < brk.end) return { text: `休息中（${brk.end-now} 分鐘後復工）` };
      if (now < brk.start)  return { text: `${brk.start-now} 分鐘後` };
    }
    return { text: `${SHIFT_END-now} 分鐘後下班` };
  }

  // ★ 原本回傳 CSS 變數（var(--rt-ok) 等），加上 key 讓各頁自行對應顏色
  function rtStatus(rate) {
    if (rate === null) return { key: 'off',  emoji: '',   text: '',         color: 'var(--rt-off)' };
    if (rate >= 100)  return { key: 'ok',   emoji: '😊', text: '已達標',   color: 'var(--rt-ok)' };
    if (rate >= 85)   return { key: 'warn', emoji: '💪', text: '加油衝刺', color: 'var(--rt-warn)' };
    return                   { key: 'crit', emoji: '😢', text: '需要加速', color: 'var(--rt-crit)' };
  }

  // ── 彙總：buildRealtimeBoard + renderRtTableMerged 的運算部分（不碰 DOM）──────────
  // records：filterActiveRecords 之後的 allRecords；now：Date（預設現在）
  // tfDiscount：小件車型折算開關（看板預設 true）；pfCoef：PF 係數（看板以系統設定 pf_coef 寫入，預設 0.7）
  function computeRealtimeAchievement({ records, bxTarget, mzTarget, now = new Date(), tfDiscount = true, pfCoef = SYSTEM_SETTINGS_DEFAULTS.pf_coef }) {
    tfDiscountEnabled = tfDiscount !== false;
    pfCoefficient = Number.isFinite(+pfCoef) ? +pfCoef : 0.70;
    // 看板：parseInt(input.value) || 40 / || 25
    bxTarget = parseInt(bxTarget) || 40;
    mzTarget = parseInt(mzTarget) || 25;

    // 看板檢視今天：now = nowMin()、curSeg = currentSegIdx()；這裡以傳入的 now 計算（同一時刻結果相同）
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const curSeg  = getSegmentIdx(nowMins);
    // 看板的 today() 取 UTC 日期；08:00～21:00 班表時段內與本機日期相同
    const boardISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    // 該日記錄（即時看板使用原始資料 allRecords，異常資料過濾僅套用於品質情報分頁）
    const dayRecs   = records.filter(r => dateToISO(r[0]) === boardISO);
    const hasTsData = dayRecs.some(r => r[3] != null);

    const breakdown = getPersonsDailyBreakdown(dayRecs, bxTarget, mzTarget, nowMins);
    const activeBreakdowns = Object.values(breakdown).filter(p => p.totalQty > 0);

    const dayTarget      = activeBreakdowns.reduce((s, p) => s + p.dayTarget, 0);
    const shiftTarget    = Math.round(dayTarget);
    const bxShiftTarget  = Math.round(activeBreakdowns.reduce((s, p) => s + p.bxDayTarget, 0));
    const mzShiftTarget  = Math.round(activeBreakdowns.reduce((s, p) => s + p.mzDayTarget, 0));

    // 時段實績（合計，6個時段，與個人班別無關，純粹依實際打卡時間分桶；以等效隻數計算）
    const segTotal = SEGMENTS.map(()=>0);
    let noTs = 0;
    dayRecs.forEach(r => {
      const tsMin = r[3];
      const idx = getSegmentIdx(tsMin);
      if (idx >= 0) segTotal[idx] += recEqQty(r);
      else          noTs++;
    });

    // ── renderRtTableMerged 的運算 ──
    const segPlans = SEGMENTS.map(() => 0);
    activeBreakdowns.forEach(p => {
      if (!p.actWorkMin) return;
      SEGMENTS.forEach((g, i) => { segPlans[i] += p.dayTarget * personSegWorkMin(p, i) / p.actWorkMin; });
    });
    const committedPlan = activeBreakdowns.reduce(
      (s, p) => s + p.dayTarget * getCommittedPlanRatioForPerson(nowMins, p), 0);
    const endCumPlan = [];
    let acc = 0;
    SEGMENTS.forEach((s, i) => { acc += segPlans[i]; endCumPlan.push(acc); });

    let cumActual = 0;
    let lastRate = null;
    let lastIdx = -1;
    const segments = SEGMENTS.map((seg, i) => {
      const isPast    = nowMins >= seg.end;
      const isCurrent = i === curSeg;
      const isFuture  = !isPast && !isCurrent;

      const actual = (!isFuture && hasTsData) ? segTotal[i] : 0;
      if (!isFuture) cumActual += actual;

      const cumPlanDisplay = isCurrent ? committedPlan : endCumPlan[i];
      const planForRate = isPast ? endCumPlan[i] : isCurrent ? committedPlan : null;

      const cumRate = (planForRate != null && planForRate > 0 && hasTsData)
        ? Math.round(cumActual / planForRate * 100) : null;
      if (cumRate !== null) { lastRate = cumRate; lastIdx = i; }

      const segRate = (!isFuture && hasTsData && segPlans[i] > 0)
        ? Math.round(actual / segPlans[i] * 100) : null;

      return {
        name: seg.name, label: seg.label, min: seg.min,
        plan: segPlans[i], actual, segRate,
        cumPlan: cumPlanDisplay, cumActual: isFuture ? null : cumActual, cumRate,
        isPast, isCurrent, isFuture,
        // 看板表格的顯示值
        planDisp:      segPlans[i] > 0 ? Math.round(segPlans[i]) : '—',
        cumPlanDisp:   cumPlanDisplay > 0 ? Math.round(cumPlanDisplay) : '—',
        actualDisp:    isFuture ? '—' : hasTsData ? fmtQty(actual) : '?',
        cumActualDisp: isFuture ? '—' : hasTsData ? fmtQty(cumActual) : '?',
      };
    });

    const bxActualTotal = dayRecs.filter(r=>r[2]==='bx').reduce((s,r)=>s+recEqQty(r),0);
    const mzActualTotal = dayRecs.filter(r=>r[2]==='mz').reduce((s,r)=>s+recEqQty(r),0);
    const totalActual = bxActualTotal + mzActualTotal;
    // renderRtOverall 的「累計達成率」卡片（總實績 ÷ 全隊全天目標），與時段表的累積達成率不同
    const overallRate = shiftTarget > 0 ? Math.round(totalActual / shiftTarget * 100) : null;

    // 看板頂部「目前時段」文字（rtCurSeg）
    const curSegText = curSeg >= 0
      ? `${SEGMENTS[curSeg].name}（${SEGMENTS[curSeg].label}）`
      : (nowMins < SHIFT_START ? '班前' : nowMins >= SHIFT_END ? '已下班' : '休息中');

    return {
      date: boardISO, nowMins, curSegIdx: curSeg, curSegText,
      nextEventText: minutesToNextEvent(nowMins).text,
      segments,
      cumRate: lastRate,                 // = 看板圓環「整體達成率」= 時段表最後一個有值的累積達成率
      cumRateSegIdx: lastIdx,
      status: rtStatus(lastRate),
      committedPlan, totalActual, shiftTarget, bxShiftTarget, mzShiftTarget,
      bxActualTotal, mzActualTotal, overallRate,
      hasTsData, noTsCount: noTs, headcount: activeBreakdowns.length,
      params: { bxTarget, mzTarget, tfDiscount: tfDiscountEnabled, pfCoef: pfCoefficient },
    };
  }

  return {
    LATE_BUFFER_MIN, EARLY_LEAVE_BUFFER_MIN, SEGMENTS, FULL_WORK_MIN, SHIFT_TYPES, SHIFT_START, SHIFT_END, BREAKS,
    SYSTEM_SETTINGS_RANGE, SYSTEM_SETTINGS_DEFAULTS, MZ_CODES,
    buildSystemSettings, fetchSystemSettings,
    parseRepairRecords, fetchRepairRecords, normalizeDate, dateToISO,
    isActiveWorker, filterActiveRecords,
    determineShiftKey, getPersonsDailyBreakdown, workMinBetween, personSegWorkMin, getCommittedPlanRatioForPerson,
    nowMin, parseTimestampMs, parseTimestampMinutes, getSegmentIdx, currentSegIdx, minutesToNextEvent,
    getEquivalentQty, recEqQty, fmtQty, rtStatus,
    computeRealtimeAchievement,
  };
})();
