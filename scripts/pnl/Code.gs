// Configure a private standalone Apps Script copy before deploying the web app.
// The Mac and the viewer use independent credentials. Only SHA-256 digests live here.
const BOOK_ID = "CONFIGURE_SPREADSHEET_ID";
const VIEWER_DIGEST = "CONFIGURE_VIEWER_DIGEST";
const WORKER_DIGEST = "CONFIGURE_WORKER_DIGEST";
const nyFormat = d => Utilities.formatDate(d, "America/New_York", "yyyy-MM-dd HH:mm");
function fingerprint(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(b => (b & 255).toString(16).padStart(2, "0")).join("");
}
const jsonReply = data => ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);

function doPost(e) {
  try {
    const data = JSON.parse(e.postData.contents);
    const p = PropertiesService.getScriptProperties();
    const worker = ["poll","publish","fail"].includes(data.action);
    if (typeof data.key !== "string" || !/^[0-9a-f]{64}$/.test(data.key) || fingerprint(data.key) !== (worker ? WORKER_DIGEST : VIEWER_DIGEST)) return jsonReply({error:"연결 코드가 올바르지 않아요."});
    if (data.action === "poll") {
      const request = Date.now() < Number(p.getProperty("expires")) ? p.getProperty("request") : "";
      if (!request) return jsonReply({request:""});
      const baseline = SpreadsheetApp.openById(BOOK_ID).getSheetByName("PNL Settings").getRange("B3").getDisplayValue();
      return jsonReply({request,baseline});
    }
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try { return jsonReply(processPnl(data,p)); }
    finally { lock.releaseLock(); }
  } catch (_) { return jsonReply({error:"장부를 갱신할 수 없어요. 연결과 원본 기록을 확인해 주세요."}); }
}

// Fills are immutable. Each allocation links an opening fill to a closing
// fill, or an empty ID for the remaining open quantity.
function syncTradeLedger(book, fills, allocations) {
  const raw = book.getSheetByName("체결 원장");
  const lots = book.getSheetByName("거래별 손익");
  const ids = new Map();
  if (!Array.isArray(fills) || !fills.length || !Array.isArray(allocations)) throw Error("ledger");
  for (const r of fills) {
    if (r.length !== 9 || !/^[0-9a-f]{24}$/.test(r[0]) || ids.has(r[0]) ||
        !Number.isFinite(r[1]) || !/^코스피(?:200|위클리[MW]?)$/.test(r[2]) ||
        !/^(?:\d{6}|\d{4}W\d+)$/.test(r[3]) || !["콜","풋"].includes(r[4]) ||
        !Number.isFinite(r[5]) || !["매수","매도"].includes(r[6]) ||
        !Number.isInteger(r[7]) || r[7]<1 || !Number.isFinite(r[8]) || r[8]<0) throw Error("fill");
    ids.set(r[0], r);
  }
  const used = new Map();
  for (const [open, close, qty] of allocations) {
    const a=ids.get(open), b=ids.get(close);
    if (!a || !Number.isInteger(qty) || qty<=0 || (close && (!b || a[1]>b[1] ||
        a[6]===b[6] || JSON.stringify(a.slice(2,6))!==JSON.stringify(b.slice(2,6))))) throw Error("allocation");
    for (const id of [open,close].filter(Boolean)) used.set(id,(used.get(id)||0)+qty);
  }
  for (const [id,r] of ids) if (used.get(id)!==r[7]) throw Error("quantity");
  const existing = raw.getLastRow()-1;
  if (existing>fills.length) throw Error("short history");
  if (existing && raw.getRange(2,1,existing,1).getValues().some(([id],i)=>id!==fills[i][0])) throw Error("changed history");
  for (const [sheet,count] of [[raw,fills.length],[lots,allocations.length]]) {
    if (sheet.getMaxRows() < count+1) {
      const prev=sheet.getMaxRows();
      sheet.insertRowsAfter(prev,count+1-prev);
      sheet.getRange(prev,1,1,sheet.getMaxColumns()).copyFormatToRange(sheet,1,sheet.getMaxColumns(),prev+1,count+1);
    }
  }
  if (fills.length>existing) {
    const fresh=fills.slice(existing);
    raw.getRange(existing+2,4,fresh.length,1).setNumberFormat("@");
    raw.getRange(existing+2,1,fresh.length,9).setValues(fresh);
  }
  const oldCount=lots.getRange("N2:N").getValues().filter(r=>r[0] !== "").length;
  const length=Math.max(oldCount,allocations.length);
  const refs=[], quantities=[];
  for (let i=0;i<length;i++) {
    const [open,close,qty]=allocations[i] || ["","",""];
    refs.push([open,close]); quantities.push([qty]);
  }
  lots.getRange(2,14,length,2).setValues(refs);
  lots.getRange(2,6,length,1).setValues(quantities);
}

function processPnl(data,p) {
  const book = SpreadsheetApp.openById(BOOK_ID);
  const settings = book.getSheetByName("PNL Settings");
  const earliestDay = settings.getRange("B3").getDisplayValue().slice(0,10);
  const period = book.getSheetByName("기간 손익");
  const checks = book.getSheetByName("PNL Checks");
  const matches = book.getSheetByName("PNL Matches");
  const now = nyFormat(new Date());

  let request = p.getProperty("request") || "";
  if (request && Date.now() >= Number(p.getProperty("expires"))) {
    p.deleteProperty("request"); request="";
    p.setProperty("failure","맥 응답이 없어 마지막 저장값을 표시합니다.");
  }
  if (data.action === "start") {
    const toSerial = value => {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Error("date");
      const utc = new Date(value+"T00:00:00Z");
      if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0,10) !== value || value < earliestDay) throw Error("date");
      return utc.getTime()/86400000 + 25569;
    };
    const start = toSerial(data.start);
    const end = data.end ? toSerial(data.end) : "";
    if (end !== "" && end < start) throw Error("date order");
    period.getRange("B1").setValue(start);
    period.getRange("E1").setValue(end);
    SpreadsheetApp.flush();
  } else if (data.action === "refresh") {
    if (!request) {
      request = Utilities.getUuid(); p.setProperties({request, expires:String(Date.now()+120000)}); p.deleteProperty("failure");
    }
  } else if (data.action === "publish" || data.action === "fail") {
    if (!request || data.request !== request) return {obsolete:true};
    if (data.action === "fail") {
      p.setProperty("failure","맥에서 체결 기록을 확인하지 못했어요. 마지막 저장값을 표시합니다.");
      p.deleteProperty("request"); return {ok:true};
    }
    const rows = data.rows;
    if (!Array.isArray(rows) || !rows.length || rows.length > 50000) throw Error("rows");
    // A new full scan must include every previously published match.
    const count = matches.getRange("A2:A").getValues().filter(r=>r[0] !== "").length;
    if (rows.length < count) throw Error("history shortened");
    const stamp = new Date(data.asOf);
    if (!Number.isFinite(stamp.getTime()) || stamp > new Date(Date.now()+60000)) throw Error("stamp");
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 7 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(row[0]) ||
          row[1] !== row[0].slice(0,10) || !/^[가-힣A-Z0-9. -]{1,80}$/.test(row[2]) ||
          !Number.isInteger(row[3]) || row[3] < 1 || !row.slice(4,6).every(v=>Number.isFinite(v)&&v>=0) ||
          !["LONG","SHORT"].includes(row[6])) throw Error("bad match");
    }
    if (count) {
      const old = matches.getRange(2,1,count,6).getValues();
      const sides = matches.getRange(2,8,count,1).getValues();
      if (old.some((r,i)=>JSON.stringify(r.concat(sides[i])) !== JSON.stringify(rows[i]))) throw Error("history changed");
    }
    syncTradeLedger(book,data.fills,data.allocations);
    if (rows.length+1 > matches.getMaxRows()) matches.insertRowsAfter(matches.getMaxRows(),rows.length+1-matches.getMaxRows());
    if (rows.length > count) {
      const fresh = rows.slice(count), first = count+2;
      matches.getRange(first,1,fresh.length,2).setNumberFormat("@");
      matches.getRange(first,1,fresh.length,6).setValues(fresh.map(r=>r.slice(0,6)));
      matches.getRange(first,8,fresh.length,1).setValues(fresh.map(r=>[r[6]]));
    }
    SpreadsheetApp.flush();

  } else if (!["view","status"].includes(data.action)) throw Error("action");

  const history = checks.getDataRange().getDisplayValues().slice(1);
  const previous = history.slice().reverse().find(r=>["맥 메시지 확인","맥 조회"].includes(r[5]));
  const at = data.action === "publish" ? nyFormat(new Date(data.asOf)) : (previous ? previous[4] : "");
  const summary = period.getRange("A2:J2").getValues()[0];
  const [total,invested,recovered] = [summary[1],summary[4],summary[7]];
  if (![total,invested,recovered].every(Number.isFinite)) throw Error("period summary");
  const dates = period.getRange("A1:E1").getDisplayValues()[0];
  const start = dates[1].slice(0,10), end = dates[4].slice(0,10);
  const days = new Map();
  const timeZone = book.getSpreadsheetTimeZone();
  if (period.getLastRow() >= 5) {
    const rows = period.getRange(5,8,period.getLastRow()-4,5).getValues();
    for (const [closed,,,,points] of rows) {
      if (closed === "") continue;
      if (!(closed instanceof Date) || !Number.isFinite(points)) throw Error("period rows");
      const date = Utilities.formatDate(closed,timeZone,"yyyy-MM-dd");
      days.set(date,(days.get(date)||0)+points);
    }
  }
  if (Math.abs(Array.from(days.values()).reduce((a,b)=>a+b,0)-total)>0.0001) throw Error("period reconciliation");
  const audit = data.action === "publish" ? request : data.id;
  if (["view","publish","refresh","start"].includes(data.action) && typeof audit === "string" &&
      /^[\w-]{1,100}$/.test(audit) && !history.some(r=>r[6]===audit)) {
    const target = checks.getRange(checks.getLastRow()+1,1,1,7);
    target.setNumberFormats([["@","@","+0.00;-0.00;0.00","+0.00;-0.00;0.00","@","@","@"]]);
    target.setValues([[now,start,total,days.get(at.slice(0,10))||0,at,data.action==="publish"?"맥 조회":"저장값 조회",audit]]);
  }
  if (data.action === "publish") { p.deleteProperty("request"); p.deleteProperty("failure"); request=""; }
  return {start,end,earliest:earliestDay,asOf:at,total,invested,recovered,roi:invested?total/invested:null,
    days:Array.from(days,([date,points])=>({date,points})).sort((a,b)=>a.date.localeCompare(b.date)),
    pending:Boolean(request),failure:p.getProperty("failure")||""};
}
