/* 工廠巡檢：網址與共用設定（patrol.html、patrol-admin.html 共用） */

// apps-script/patrol/Code.gs 部署成網頁應用程式的網址
const PATROL_API_URL = 'https://script.google.com/macros/s/AKfycbw9t18PzPepgZwIp54S0eo_QRRVIDKjOfpsunxqdyRdloBmTzfjCtzTEmOZXP23hTTy/exec';

// 巡檢頁正式網址：QR 內容＝PATROL_PAGE_URL + '?s=' + 站點ID（不用 location，本機測試才不會印成 localhost）
const PATROL_PAGE_URL = 'https://pitty0574.github.io/factory-dashboard/patrol/patrol.html';

// 操作人員：補漆房點數統計「員工表」（A 工號 / B 姓名 / C 崗位 / D 狀態），只讀，與調漆紀錄表相同
const EMP_SHEET_ID = '1xQoIxoLlM4LkKjDrYZ_87uIahtebPgPcG6Hitck1T5c';
const EMP_TAB = '員工表';
const SHEETS_API_KEY = 'AIzaSyBMgXHsua64mciOFJwqH4NreGI11gMXR-s';  // 與射出日報、c-inspection、調漆紀錄表共用的唯讀 Key
