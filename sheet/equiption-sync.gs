/**
 * Equiption: keeps this Google Sheet and the app in step.
 * Paste into the sheet: Extensions > Apps Script. Then use the Equiption menu in the sheet.
 * The link key is typed into the sheet's menu, never into this file.
 * @OnlyCurrentDoc
 */
const EQ_URL = 'https://lbpbmvxjytiuzzkltpfz.supabase.co/rest/v1/rpc/';
const EQ_PUBLIC = 'sb_publishable_JF76SQvDCZb2RIXFZGFJmw_tqE8Zgzx'; // the app's public address key, not a secret
const EQ_DATA = 'Equiption data', EQ_MATCH = 'Equiption match', EQ_NEW = 'Not in the sheet: add a new row';
const EQ_COND = { mint: 'Mint', good: 'Good', attn: 'Needs attention', repair: 'In repair', retired: 'Retired' };
// Words the sheet uses for the app's categories.
const EQ_WORDS = { prod: { Lense: 'Lens', Batteries: 'Battery', Lights: 'Lighting' }, np: { 'Pocket HDD': 'HDD', 'Pocket SSD': 'SSD' }, panel: {} };

// Which column holds what. add: columns this script adds on the right. auto: filled in by the app only.
const EQ_TABS = [
  { side: 'prod', tab: 'Production', cols: [
    ['category', ['Class', 'Category']], ['name', ['Equipments', 'Equipment', 'Item']], ['qty', ['Quantity', 'Qty']], ['bought', ['Purchase Date']],
    ['owner', ['Ownership', 'Owned by']], ['with', ['Taken by'], 'auto'], ['due', ['Return Date'], 'auto'], ['missing', ['Missing']],
    ['tag', ['Tag'], 'add'], ['serial', ['Serial Number'], 'add'], ['condition', ['Condition'], 'add'], ['location', ['Stored in'], 'add'],
    ['price', ['Price each'], 'add'], ['notes', ['Notes'], 'add'], ['status', ['Status'], 'add auto'], ['id', ['Equiption ID'], 'add auto']] },
  { side: 'np', tab: 'Post_Production', cols: [
    ['category', ['Class', 'Category']], ['name', ['Equipments', 'Equipment', 'Item']], ['serial', ['Serial Number']], ['qty', ['Quantity', 'Qty']],
    ['bought', ['Purchase Date']], ['with', ['Given to'], 'auto'], ['due', ['Return Date'], 'auto'], ['missing', ['Missing']],
    ['tag', ['Label'], 'add'], ['capacity', ['Capacity'], 'add'], ['contents', ["What's on it"], 'add'], ['condition', ['Condition'], 'add'],
    ['location', ['Stored in'], 'add'], ['price', ['Price each'], 'add'], ['notes', ['Notes'], 'add'], ['status', ['Status'], 'add auto'], ['id', ['Equiption ID'], 'add auto']] },
  { side: 'panel', tab: 'Panels', cols: [
    ['name', ['Devices', 'Device']], ['ram', ['Ram']], ['disk', ['Storage']], ['serial', ['Serial Number']], ['mon', ['Monitor']],
    ['input', ['Keyboard/Mouse']], ['audio', ['Speacker/Headphones', 'Speaker/Headphones', 'Speakers/Headphones']], ['assigned', ['User']],
    ['location', ['Room or desk'], 'add'], ['condition', ['Condition'], 'add'], ['notes', ['Notes'], 'add'], ['status', ['Status'], 'add auto'], ['id', ['Equiption ID'], 'add auto']] }
];

/* ---------- menu ---------- */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Equiption')
    .addItem('1. Connect', 'eqConnect').addItem('2. Start syncing', 'eqStart').addSeparator()
    .addItem('Sync now', 'eqNow').addItem('Check the link', 'eqStatus').addItem('Disconnect', 'eqDisconnect').addToUi();
}

function eqConnect() {
  const ui = SpreadsheetApp.getUi(), up = PropertiesService.getUserProperties(), dp = PropertiesService.getDocumentProperties();
  if (dp.getProperty('eq_on')) return ui.alert('This sheet is already linked to Equiption. To link it again, choose Disconnect first.');
  const r = ui.prompt('Connect to Equiption', 'Paste the link key from Supabase (it starts with eqs_):', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  eqShow(() => {
    const key = r.getResponseText().trim(), app = eqCall('sheet_pull', { p_key: key, p_since: null });
    up.setProperty('eq_key', key);
    const n = eqMakeMatch(app);
    return n.items ? n.found + ' of the ' + n.items + ' items in the app look like something already in this sheet.\n\nCheck the "' + EQ_MATCH +
      '" tab and correct anything that is wrong. Then choose Equiption > 2. Start syncing. Nothing has been changed yet.'
      : 'Connected. Now choose Equiption > 2. Start syncing. Nothing has been changed yet.';
  });
}

function eqStart() {
  eqShow(() => {
    const up = PropertiesService.getUserProperties(), dp = PropertiesService.getDocumentProperties();
    if (dp.getProperty('eq_on')) return 'Syncing is already on.';
    if (!up.getProperty('eq_key')) throw new Error('Choose Equiption > 1. Connect first.');
    const ss = SpreadsheetApp.getActive(), match = eqReadMatch(ss), r = eqLocked(() => { eqAddColumns(ss); return eqSync(match); });
    eqClearTriggers();
    ScriptApp.newTrigger('eqTick').timeBased().everyMinutes(1).create();
    ScriptApp.newTrigger('eqChanged').forSpreadsheet(ss).onChange().create();
    dp.setProperty('eq_on', '1');
    const m = ss.getSheetByName(EQ_MATCH); if (m) ss.deleteSheet(m);
    return 'Syncing is on.\n\nLinked: ' + r.linked + '\nAdded to the app: ' + r.added + '\nAdded to the sheet: ' + r.rows + '\n\nChanges on either side now show up on the other within a minute or two.';
  });
}

function eqNow() { eqShow(() => { eqMustBeOn(); const r = eqRun(true); return 'Up to date.' + (r && (r.added || r.changed || r.rows || r.cells) ? '\n\nSent to the app: ' + (r.added + r.changed) + '\nUpdated in the sheet: ' + (r.rows + r.cells) : ''); }); }

function eqStatus() {
  eqShow(() => {
    eqMustBeOn(); const up = PropertiesService.getUserProperties(), at = +up.getProperty('eq_ok'), bad = up.getProperty('eq_error');
    return (bad ? 'Syncing is paused: ' + bad : 'Syncing is on and working.') + (at ? '\n\nLast synced: ' + new Date(at).toLocaleString() : '');
  });
}

function eqDisconnect() {
  const ui = SpreadsheetApp.getUi();
  if (ui.alert('Stop syncing?', 'The sheet and the app both keep everything they have now. They just stop updating each other.', ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) return;
  eqClearTriggers(); PropertiesService.getUserProperties().deleteAllProperties(); PropertiesService.getDocumentProperties().deleteProperty('eq_on');
  ui.alert('Disconnected.');
}

function eqShow(fn) { const ui = SpreadsheetApp.getUi(); try { ui.alert(fn()); } catch (e) { ui.alert(e.message); } }
function eqMustBeOn() {
  if (!PropertiesService.getDocumentProperties().getProperty('eq_on')) throw new Error('Syncing is off. Choose Equiption > 1. Connect.');
  if (!PropertiesService.getUserProperties().getProperty('eq_key')) throw new Error('Someone else linked this sheet, so it syncs by itself. Only they can use this.');
}
function eqClearTriggers() { ScriptApp.getProjectTriggers().filter(t => /^eq(Tick|Changed)$/.test(t.getHandlerFunction())).forEach(t => ScriptApp.deleteTrigger(t)); }

/* ---------- when to sync ---------- */
function eqChanged() { PropertiesService.getUserProperties().setProperty('eq_dirty', String(Date.now())); }

function eqTick() {
  const now = new Date(), p = PropertiesService.getUserProperties();
  // Overnight, only look every ten minutes. This stays inside Google's free daily limit.
  if (now.getHours() < 7 && now.getMinutes() % 10 && !p.getProperty('eq_dirty')) return;
  try { eqRun(false); } catch (e) { console.log(e.message); }
}

function eqRun(force) {
  const p = PropertiesService.getUserProperties(), dirty = p.getProperty('eq_dirty'), bad = p.getProperty('eq_error');
  if (!p.getProperty('eq_key')) return null;
  if (bad && !force && !(+dirty > +p.getProperty('eq_bad_at')) && Date.now() - +p.getProperty('eq_bad_at') < 6e5) return null;
  try {
    const r = eqLocked(() => eqSync(null, !force && !dirty && !bad ? p.getProperty('eq_version') : null, +dirty || 0));
    if (p.getProperty('eq_dirty') === dirty) p.deleteProperty('eq_dirty');
    if (bad) { p.deleteProperty('eq_error'); p.deleteProperty('eq_bad_at'); eqBanner(''); }
    p.setProperty('eq_ok', String(Date.now()));
    return r;
  } catch (e) {
    p.setProperty('eq_error', e.message); p.setProperty('eq_bad_at', String(Date.now()));
    if (!e.quiet) eqBanner('Sync paused: ' + e.message);
    throw e;
  }
}
function eqLocked(fn) {
  const l = LockService.getDocumentLock();
  if (!l.tryLock(20000)) throw eqQuiet('A sync is already running. Try again in a minute.');
  try { return fn(); } finally { l.releaseLock(); }
}
const eqQuiet = m => { const e = new Error(m); e.quiet = true; return e; };

function eqCall(fn, body) {
  let r;
  try {
    r = UrlFetchApp.fetch(EQ_URL + fn, { method: 'post', contentType: 'application/json', headers: { apikey: EQ_PUBLIC }, payload: JSON.stringify(body), muteHttpExceptions: true });
  } catch (e) { throw eqQuiet("Can't reach the app's database right now. It will try again by itself."); }
  const code = r.getResponseCode(), text = r.getContentText();
  if (code < 300) return JSON.parse(text);
  if (/wrong link key/.test(text)) throw new Error('The link key is not right. Copy it again from Supabase, or run sheet-link.sql again for a new one.');
  if (/PGRST202/.test(text)) throw new Error('Supabase is not ready yet. Run sheet-link.sql in the SQL Editor first.');
  throw eqQuiet('The database answered with an error (' + code + '). It will try again by itself.');
}

/* ---------- values: what a cell means ---------- */
const eqNorm = s => String(s == null ? '' : s).toLowerCase().replace(/&/g, 'n').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const eqHead = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
function eqWord(side, v, toSheet) {
  const m = EQ_WORDS[side] || {};
  for (const k in m) if (eqNorm(toSheet ? m[k] : k) === eqNorm(v)) return toSheet ? k : m[k];
  return v;
}
// From a cell to the app's value. undefined = can't be understood, so it's left alone.
function eqFromCell(side, f, raw, shown) {
  const t = String(shown == null ? '' : shown).trim();
  if (f === 'qty') { if (t === '') return 1; const n = typeof raw === 'number' ? Math.floor(raw) : parseInt(t, 10); return n >= 1 && n < 1e5 ? n : undefined; }
  if (f === 'price') { if (t === '') return null; const n = typeof raw === 'number' ? raw : /^[^\d-]*\d[\d,]*(\.\d+)?[^\d]*$/.test(t) ? +t.replace(/[^\d.,]/g, '').replace(/,/g, '').replace(/^\.+|\.+$/g, '') : NaN; return n >= 0 && n <= 1e12 ? n : undefined; }
  if (f === 'bought') {
    if (t === '') return '';
    if (raw instanceof Date || Object.prototype.toString.call(raw) === '[object Date]') return Utilities.formatDate(raw, eqZone(), 'yyyy-MM-dd');
    return /^\d{4}-\d\d-\d\d$/.test(t) ? t : undefined;
  }
  if (f === 'condition') { if (t === '' || eqNorm(t) === 'working') return 'good'; return Object.keys(EQ_COND).find(k => eqNorm(EQ_COND[k]) === eqNorm(t)); }
  if (f === 'category') return eqWord(side, t);
  return t.slice(0, 1000).trim();
}
const eqFromApp = (f, v) => f === 'qty' ? +v || 1 : f === 'price' ? (v == null || v === '' ? null : +v) : f === 'condition' ? v || 'good' : String(v == null ? '' : v).trim();
function eqToCell(side, f, v) {
  if (v == null || v === '') return '';
  if (f === 'qty' || f === 'price') return v;
  if (f === 'bought') return Utilities.parseDate(v, eqZone(), 'yyyy-MM-dd');
  if (f === 'due') return new Date(v);
  if (f === 'condition') return EQ_COND[v] || v;
  if (f === 'category') v = eqWord(side, v, true);
  return /^[=+']/.test(v) ? "'" + v : v; // so a name can never turn into a formula
}
const eqEmpty = v => v === '' || v == null;
const eqZone = () => SpreadsheetApp.getActive().getSpreadsheetTimeZone();

/* ---------- reading the tabs ---------- */
function eqOpenTab(ss, T) {
  const sh = ss.getSheets().find(s => eqNorm(s.getName()) === eqNorm(T.tab));
  if (!sh) throw new Error('The "' + T.tab + '" tab is missing or renamed. Name it ' + T.tab + ' again.');
  const rows = sh.getLastRow(), n = sh.getLastColumn();
  const vals = rows ? sh.getRange(1, 1, rows, n).getValues() : [], disp = rows ? sh.getRange(1, 1, rows, n).getDisplayValues() : [];
  const nameHeads = T.cols.find(c => c[0] === 'name')[1].map(eqHead), hr = disp.slice(0, 10).findIndex(r => r.some(c => nameHeads.includes(eqHead(c))));
  if (hr < 0) throw new Error('The ' + T.tab + ' tab has no "' + T.cols.find(c => c[0] === 'name')[1][0] + '" column heading.');
  const col = {};
  for (const [f, heads] of T.cols) { const i = disp[hr].findIndex(c => heads.map(eqHead).includes(eqHead(c))); if (i >= 0) col[f] = i + 1; }
  const o = { T, sh, side: T.side, head: hr + 1, col, rows: [], width: n };
  for (let r = hr + 1; r < rows; r++) {
    const row = { r: r + 1, id: col.id ? disp[r][col.id - 1].trim() : '', v: {}, blank: {}, shown: {} };
    for (const f in col) { if (f === 'id') continue; const c = col[f] - 1; row.shown[f] = disp[r][c]; row.blank[f] = disp[r][c].trim() === ''; row.v[f] = eqFromCell(o.side, f, vals[r][c], disp[r][c]); }
    if (row.id || row.v.name) o.rows.push(row);
  }
  return o;
}

function eqAddColumns(ss) {
  for (const T of EQ_TABS) {
    const o = eqOpenTab(ss, T), sh = o.sh; let at = sh.getLastColumn();
    for (const [f, heads, kind] of T.cols) {
      if (!o.col[f] && /add/.test(kind || '')) {
        at++; if (at > sh.getMaxColumns()) sh.insertColumnAfter(at - 1);
        sh.getRange(o.head, o.col.name).copyTo(sh.getRange(o.head, at), { formatOnly: true });
        sh.getRange(o.head, at).setValue(heads[0]); o.col[f] = at;
      }
    }
    const below = f => sh.getRange(o.head + 1, o.col[f], Math.max(1, sh.getMaxRows() - o.head), 1);
    if (o.col.condition) below('condition').setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(Object.values(EQ_COND), true).setAllowInvalid(false).build());
    for (const [f, , kind] of T.cols) if (/auto/.test(kind || '') && o.col[f]) {
      if (f !== 'id') sh.getRange(o.head, o.col[f]).setNote('Filled in by Equiption. Check gear out and back in the app.');
      if (!sh.getProtections(SpreadsheetApp.ProtectionType.RANGE).some(p => p.getDescription() === 'Equiption ' + f)) below(f).protect().setDescription('Equiption ' + f).setWarningOnly(true);
    }
    sh.hideColumns(o.col.id);
  }
  SpreadsheetApp.flush();
}

/* ---------- finding the same thing on both sides ---------- */
const EQ_DULL = ['f', 'the', 'with', 'body', 'battery', 'batteries', 'camera', 'lens', 'light']; // say what it is, not which one
const eqBits = s => { const all = eqNorm(s).match(/\p{L}+|\d+/gu) || [], own = all.filter(x => !EQ_DULL.includes(x)); return own.length ? own : all; };
// 0 = different, 1 = same name.
function eqLike(a, ac, b, bc) {
  if (eqNorm(a) === eqNorm(b)) return ac && bc && eqNorm(ac) !== eqNorm(bc) ? 0.8 : 1;
  const A = [...new Set(eqBits(a))], B = [...new Set(eqBits(b))], da = A.filter(x => /\d/.test(x)), dbb = B.filter(x => /\d/.test(x)), same = A.filter(x => B.includes(x));
  if (da.length && dbb.length && !da.some(x => dbb.includes(x))) return 0; // different model numbers
  if (!same.some(x => /\p{L}{2,}/u.test(x))) return 0;
  const sameClass = ac && bc && eqNorm(ac) === eqNorm(bc), k = same.length / Math.min(A.length, B.length), j = same.length / Math.max(A.length, B.length);
  return Math.min(0.99, k * 0.6 + j * 0.2 + (sameClass ? 0.2 : 0));
}
function eqPairs(items, rows) { // best matches first, each used once
  const all = [], out = {}, used = {};
  for (const i of items) for (const r of rows) { const n = eqLike(i.d.name, i.d.category, r.v.name, r.v.category); if (n >= 0.7) all.push([n, i, r]); }
  all.sort((a, b) => b[0] - a[0] || a[2].r - b[2].r);
  for (const [n, i, r] of all) if (!out[i.id] && !used[r.r]) { out[i.id] = { row: r, n }; used[r.r] = 1; }
  return out;
}

function eqMakeMatch(app) {
  const ss = SpreadsheetApp.getActive(), old = ss.getSheetByName(EQ_MATCH), lines = []; let found = 0;
  const label = r => 'Row ' + r.r + ': ' + r.v.name.replace(/\s+/g, ' ') + (r.v.category ? ' (' + r.shown.category.trim() + ')' : '');
  for (const T of EQ_TABS) {
    const o = eqOpenTab(ss, T), have = new Set(o.rows.map(r => r.id).filter(Boolean)), items = app.items.filter(i => i.side === T.side && !have.has(i.id));
    const free = o.rows.filter(r => !r.id && r.v.name), hit = eqPairs(items, free), list = [EQ_NEW, ...free.map(label)];
    for (const i of items) {
      const h = hit[i.id]; if (h) found++;
      lines.push({ cells: [T.tab, i.d.name, i.d.tag || i.d.serial || '', T.side === 'panel' ? '' : i.d.qty || 1, h ? label(h.row) : EQ_NEW, h && T.side !== 'panel' ? h.row.v.qty || '' : '', 'App', i.id], list });
    }
  }
  if (old) ss.deleteSheet(old);
  if (!lines.length) return { items: 0, found: 0 };
  const sh = ss.insertSheet(EQ_MATCH), N = lines.length;
  sh.getRange(1, 1).setValue('Each app item and the row it will be joined to. Change column E if a pair is wrong. If the details differ, column G says whose to keep. Then choose Equiption > 2. Start syncing.');
  sh.getRange(3, 1, 1, 8).setValues([['Tab', 'In the app', 'Tag or serial', 'App quantity', 'Same as this row in the sheet', 'Sheet quantity', 'Keep details from', 'ID']]).setFontWeight('bold');
  sh.getRange(4, 1, N, 8).setNumberFormat('@').setValues(lines.map(l => l.cells.map(c => typeof c === 'string' && /^[=+']/.test(c) ? "'" + c : c)));
  const rules = new Map();
  sh.getRange(4, 5, N, 1).setDataValidations(lines.map(l => { if (!rules.has(l.list)) rules.set(l.list, eqListRule(l.list)); return [rules.get(l.list)]; }));
  sh.getRange(4, 7, N, 1).setDataValidation(eqListRule(['App', 'Sheet']));
  [120, 240, 170, 100, 380, 110, 130].forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.hideColumns(8); sh.setFrozenRows(3); ss.setActiveSheet(sh);
  return { items: N, found };
}
const eqListRule = l => SpreadsheetApp.newDataValidation().requireValueInList(l.slice(0, 500), true).setAllowInvalid(false).build();

function eqReadMatch(ss) {
  const sh = ss.getSheetByName(EQ_MATCH), out = {}; if (!sh || sh.getLastRow() < 4) return out;
  const seen = {};
  for (const c of sh.getRange(4, 1, sh.getLastRow() - 3, 8).getDisplayValues()) {
    const m = /^Row (\d+): (.*)$/.exec(c[4]); if (!c[7]) continue; if (!m) { out[c[7]] = null; continue; }
    const k = c[0] + m[1]; if (seen[k]) throw new Error('"' + seen[k] + '" and "' + c[1] + '" are both joined to ' + c[0] + ' row ' + m[1] + '. Change one of them in the "' + EQ_MATCH + '" tab.');
    seen[k] = c[1]; out[c[7]] = { r: +m[1], text: m[2], keep: c[6] };
  }
  return out;
}

/* ---------- the sync ---------- */
// match: only the first time, the pairs chosen in the match tab.
function eqSync(match, since, dirtyAt) {
  const p = PropertiesService.getUserProperties(), key = p.getProperty('eq_key'), app = eqCall('sheet_pull', { p_key: key, p_since: since || null });
  if (!app.items) return null; // nothing new
  const ss = SpreadsheetApp.getActive(), snaps = eqReadSnaps(ss), held = {}, sum = { linked: 0, added: 0, changed: 0, rows: 0, cells: 0 };
  for (const h of app.held) held[h.id] = h;
  const plans = EQ_TABS.map(T => eqPlan(eqOpenTab(ss, T), app.items.filter(i => i.side === T.side), snaps, held, match, dirtyAt || 0));

  for (const o of plans) { // mark new and joined rows first, so a sync that stops halfway never makes copies
    eqStill(o); eqWrite(o, o.ids); for (const w of o.ids) o.rows.find(r => r.r === w.r).id = w.v;
  }
  SpreadsheetApp.flush();
  const changes = [].concat(...plans.map(o => o.push));
  if (changes.length || match) { const r = eqCall('sheet_push', { p_key: key, p_changes: changes, p_first: !!match }); sum.added = r.added; sum.changed = r.changed; }

  const next = {};
  for (const o of plans) {
    eqStill(o); eqWrite(o, o.cells); sum.cells += o.cells.filter(w => !w.auto).length; sum.linked += o.linked;
    SpreadsheetApp.flush();
    if (o.cells.length) { // remember what the cells really hold now
      const now = {}; eqOpenTab(ss, o.T).rows.forEach(r => now[r.id] = r);
      for (const w of o.cells) if (!w.auto && now[w.id] && o.snap[w.id]) o.snap[w.id].s[w.f] = now[w.id].v[w.f];
    }
    if (o.fresh.length) { eqInsert(o); sum.rows += o.fresh.length; }
    Object.assign(next, o.snap);
  }
  SpreadsheetApp.flush(); if (JSON.stringify(next) !== JSON.stringify(snaps)) eqSaveSnaps(ss, next);
  p.setProperty('eq_version', app.version);
  return sum;
}

function eqPlan(o, items, snaps, held, match, dirtyAt) {
  const side = o.side, fields = o.T.cols.filter(c => !/auto/.test(c[2] || '') && o.col[c[0]]).map(c => c[0]), byId = {}, seen = {}, keep = {};
  Object.assign(o, { ids: [], push: [], cells: [], fresh: [], snap: {}, linked: 0 });
  if (!o.col.id) throw new Error('The hidden "Equiption ID" column is missing from the ' + o.T.tab + ' tab. Undo the last change (Ctrl+Z), or use File > Version history.');
  items.forEach(i => byId[i.id] = i);
  const setId = (row, id) => { row.id = id; o.ids.push({ r: row.r, f: 'id', v: id, id }); seen[id] = 1; };

  // A copied row brings its ID along. The first one keeps it; the copy is a new item.
  for (const row of o.rows) { if (row.id && seen[row.id]) row.id = ''; if (row.id) seen[row.id] = 1; }

  // If only some columns were sorted, names no longer sit beside their own IDs. Stop before that reaches the app.
  const was = {}, moved = o.rows.filter(r => snaps[r.id] && r.v.name && snaps[r.id].s.name !== r.v.name);
  moved.forEach(r => was[snaps[r.id].s.name] = r.id);
  if (moved.filter(r => was[r.v.name] && was[r.v.name] !== r.id).length >= 3)
    throw new Error('The rows in ' + o.T.tab + ' look sorted without all their columns. Undo that sort (Ctrl+Z), then use Data > Sort sheet.');

  if (match) for (const id in match) {
    const m = match[id]; if (!m || !byId[id] || seen[id]) continue;
    const row = o.rows.find(r => r.r === m.r);
    if (!row || row.id || m.text.indexOf(row.v.name.replace(/\s+/g, ' ')) !== 0) throw new Error('Rows have moved since the match list was made (' + o.T.tab + ', ' + m.text + '). Choose Equiption > 1. Connect again.');
    setId(row, id); keep[id] = m.keep;
  }
  // Later on, the same name on both sides is joined too, not added twice.
  for (const row of o.rows) if (!row.id && row.v.name) {
    const twin = items.find(i => !seen[i.id] && !(match && i.id in match) && eqLike(i.d.name, i.d.category, row.v.name, row.v.category) === 1 &&
      (eqEmpty(i.d.serial) || eqEmpty(row.v.serial) || eqNorm(i.d.serial) === eqNorm(row.v.serial)));
    if (twin) setId(row, twin.id);
  }

  for (const row of o.rows) {
    if (!row.id) { if (!row.v.name) continue; setId(row, eqNewId()); }
    const id = row.id, it = byId[id], sn = snaps[id];
    if (!it && !sn) { // new in the sheet
      const set = {}; fields.forEach(f => { if (row.v[f] !== undefined && !(f === 'category' && !row.v[f])) set[f] = row.v[f]; });
      if (!row.v.name) continue;
      o.push.push({ id, side, 'new': true, set });
      const a = {}; fields.forEach(f => a[f] = f in set ? set[f] : f === 'category' ? 'Other' : eqFromApp(f)); // what the app fills in
      o.snap[id] = { s: Object.assign({}, row.v), a };
      if (o.col.condition && row.blank.condition) o.cells.push({ r: row.r, f: 'condition', v: 'good', id });
      eqAuto(o, row, set, held[id]); continue;
    }
    if (!it) { o.snap[id] = sn; if (row.shown.status !== 'Deleted in the app') o.cells.push({ r: row.r, f: 'status', v: 'Deleted in the app', auto: 1, id }); continue; }

    if (!sn) o.linked++;
    const set = {}, S = {}, A = {};
    for (const f of fields) {
      const s = row.v[f], a = eqFromApp(f, it.d[f]), known = sn && f in sn.a; let to = '';
      if (!row.v.name) to = 'sheet'; // an emptied row is filled in again, never copied to the app
      else if (!known) to = s === undefined || row.blank[f] ? (eqEmpty(a) && !row.blank[f] ? '' : 'sheet') : (eqEmpty(a) || keep[id] === 'Sheet') ? 'app' : 'sheet';
      else { const sc = s !== undefined && s !== sn.s[f], ac = a !== sn.a[f]; to = sc && ac ? (dirtyAt > it.u ? 'app' : 'sheet') : sc ? 'app' : ac ? 'sheet' : ''; }
      if (to === 'app' && f === 'name' && !s || to === 'app' && f === 'category' && !s) to = 'sheet';
      S[f] = s; A[f] = a;
      if (to === 'app' && s !== a) { set[f] = s; A[f] = s; }
      if (to === 'sheet' && s !== a) { o.cells.push({ r: row.r, f, v: a, id }); S[f] = a; }
      else if (to === 'sheet' && row.blank[f] && f === 'condition') { o.cells.push({ r: row.r, f, v: a, id }); }
    }
    if (Object.keys(set).length) o.push.push({ id, set });
    o.snap[id] = { s: S, a: A }; eqAuto(o, row, Object.assign({}, it.d, set), held[id]);
  }
  o.fresh = items.filter(i => !seen[i.id]);
  o.held = held;
  return o;
}

// Who has it, when it's due and its status always come from the app.
function eqAutoVals(o, d, h) {
  const who = h && h.person || '', c = d.condition;
  return { 'with': who, due: h && +h.due ? new Date(+h.due) : '', status: h ? (h.kind === 'sent' ? 'Sent to ' : h.kind === 'panel' ? 'In use by ' : 'Out with ') + who : c === 'repair' || c === 'retired' ? EQ_COND[c] : o.side === 'panel' ? 'Free' : 'Available' };
}
function eqAuto(o, row, d, h) {
  const v = eqAutoVals(o, d, h);
  for (const f in v) if (o.col[f]) {
    const want = v[f] instanceof Date ? Utilities.formatDate(v[f], eqZone(), 'd MMM yyyy, HH:mm') : v[f];
    if (row.shown[f].trim() !== want.trim()) o.cells.push({ r: row.r, f, v: v[f], auto: 1, id: row.id });
  }
}

/* ---------- writing ---------- */
// Someone may be moving rows right now. Check they're where they were a moment ago.
function eqStill(o) {
  if (!o.rows.length) return;
  const last = o.rows[o.rows.length - 1].r, ids = o.sh.getRange(1, o.col.id, last, 1).getDisplayValues(), names = o.sh.getRange(1, o.col.name, last, 1).getDisplayValues();
  const marked = {}; o.ids.forEach(w => marked[w.r] = 1);
  if (o.sh.getRange(o.head, o.col.id).getDisplayValue() !== 'Equiption ID' || o.rows.some(r => !marked[r.r] && ids[r.r - 1][0].trim() !== r.id || names[r.r - 1][0] !== r.shown.name))
    throw eqQuiet('The sheet was being edited. It will try again in a moment.');
}
function eqWrite(o, list) {
  const by = {}; list.forEach(w => (by[w.f] = by[w.f] || []).push(w));
  for (const f in by) {
    const ws = by[f].sort((a, b) => a.r - b.r);
    for (let i = 0; i < ws.length;) { // neighbouring rows go in one step
      let j = i + 1; while (j < ws.length && ws[j].r === ws[j - 1].r + 1) j++;
      const run = ws.slice(i, j), g = o.sh.getRange(run[0].r, o.col[f], run.length, 1), vals = run.map(w => [eqToCell(o.side, f, w.v)]);
      g.getDataValidations().forEach((v, k) => { // a drop-down that doesn't know this word would refuse it
        const t = vals[k][0]; if (!v[0] || t === '') return;
        const list = v[0].getCriteriaType() === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST ? v[0].getCriteriaValues()[0].map(String) : [];
        if (!list.includes(String(t))) o.sh.getRange(run[k].r, o.col[f]).clearDataValidations();
      });
      g.setNumberFormat(f === 'due' ? 'd mmm yyyy, hh:mm' : f === 'bought' ? 'd mmm yyyy' : f === 'qty' ? '0' : f === 'price' ? '#,##0.##' : '@').setValues(vals);
      i = j;
    }
  }
}
// New app items go under the last row of their own class, or in a new group at the end.
function eqInsert(o) {
  const groups = new Map(), end = o.rows.length ? o.rows[o.rows.length - 1].r : o.head;
  for (const i of o.fresh) { const k = eqNorm(i.d.category); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); }
  const spots = [...groups].map(([k, items]) => { const same = o.rows.filter(r => o.side === 'panel' || r.v.category && eqNorm(r.v.category) === k); return { items, after: same.length ? same[same.length - 1].r : 0 }; });
  const put = (items, first) => {
    const w = [];
    items.forEach((i, n) => {
      const r = first + n, a = {}; for (const f in o.col) if (f !== 'id' && !['with', 'due', 'status'].includes(f)) { a[f] = eqFromApp(f, i.d[f]); w.push({ r, f, v: a[f] }); }
      const v = eqAutoVals(o, i.d, o.held[i.id]); for (const f in v) if (o.col[f]) w.push({ r, f, v: v[f] });
      w.push({ r, f: 'id', v: i.id }); o.snap[i.id] = { s: Object.assign({}, a), a };
    });
    eqWrite(o, w);
  };
  let at = end;
  for (const s of spots.filter(s => !s.after)) { // the end first, so rows above keep their numbers
    const first = at === o.head ? at + 1 : at + 2; o.sh.insertRowsAfter(at, first - at - 1 + s.items.length); put(s.items, first); at = first + s.items.length - 1;
  }
  for (const s of spots.filter(s => s.after).sort((a, b) => b.after - a.after)) { o.sh.insertRowsAfter(s.after, s.items.length); put(s.items, s.after + 1); }
}
function eqBanner(text) {
  try {
    const ss = SpreadsheetApp.getActive();
    for (const T of EQ_TABS) { const sh = ss.getSheetByName(T.tab); if (!sh) continue; const h = sh.getRange(1, 1, 5, sh.getLastColumn()).getDisplayValues(), r = h.findIndex(x => x.some(c => eqHead(c) === 'status')); if (r > 0) sh.getRange(r, h[r].findIndex(c => eqHead(c) === 'status') + 1).setValue(text); }
  } catch (e) { console.log(e.message); }
}

/* ---------- what both sides looked like last time ---------- */
function eqReadSnaps(ss) {
  const sh = ss.getSheetByName(EQ_DATA), out = {}; if (!sh || !sh.getLastRow()) return out;
  for (const [id, j] of sh.getRange(1, 1, sh.getLastRow(), 2).getValues()) { try { if (id) out[id] = JSON.parse(j); } catch (e) { /* treated as not linked yet */ } }
  return out;
}
function eqSaveSnaps(ss, next) {
  let sh = ss.getSheetByName(EQ_DATA); const rows = Object.keys(next).map(id => [id, JSON.stringify(next[id])]);
  if (!sh) { const back = ss.getActiveSheet(); sh = ss.insertSheet(EQ_DATA, ss.getSheets().length); sh.hideSheet(); ss.setActiveSheet(back); sh.protect().setDescription('Equiption data').setWarningOnly(true); }
  const old = sh.getLastRow(); if (rows.length > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), rows.length - sh.getMaxRows());
  if (rows.length) sh.getRange(1, 1, rows.length, 2).setNumberFormat('@').setValues(rows);
  if (old > rows.length) sh.getRange(rows.length + 1, 1, old - rows.length, 2).clearContent();
}
function eqNewId() { let s = ''; while (s.length < 20) s += Math.floor(Math.random() * 36).toString(36); return s; }
