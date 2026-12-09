// Deriv Alert Bot: Telegram price alerts + smart-money (order block / CHoCH) alerts, 24/7.
// No packages needed: runs on Node 22+ (built-in WebSocket and fetch).
const http = require('http');
const { analyzeTF, isConfirm } = require('./engine');

const TOKEN = process.env.TELEGRAM_TOKEN;
const OWNERS = (process.env.CHAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const ONLY_OWNERS = process.env.PRIVATE === '1';
const TZ = process.env.TZ_DISPLAY || 'Europe/London';
if (!TOKEN) { console.error('Set TELEGRAM_TOKEN'); process.exit(1); }

// ---------- symbols ----------
const ALIAS = { GOLD: 'frxXAUUSD', XAUUSD: 'frxXAUUSD', SILVER: 'frxXAGUSD', XAGUSD: 'frxXAGUSD', V10: 'R_10', V25: 'R_25', V50: 'R_50', V75: 'R_75', V100: 'R_100',
  'V75(1S)': '1HZ75V', 'V100(1S)': '1HZ100V', V100S: '1HZ100V', V75S: '1HZ75V', BOOM1000: 'BOOM1000', BOOM500: 'BOOM500', CRASH1000: 'CRASH1000', CRASH500: 'CRASH500',
  STEP: 'stpRNG', STEPINDEX: 'stpRNG' };
// names Deriv itself uses (loaded live from Deriv), so TradingView-style names work too:
// STEP_INDEX_300, JUMP_75_INDEX, VOLATILITY_25_1S, Volatility 75 (1s) Index, V75S ...
const STATIC = { STEPINDEX: 'stpRNG', STEPINDEX200: 'stpRNG2', STEPINDEX300: 'stpRNG3', STEPINDEX400: 'stpRNG4', STEPINDEX500: 'stpRNG5',
  JUMP10INDEX: 'JD10', JUMP25INDEX: 'JD25', JUMP50INDEX: 'JD50', JUMP75INDEX: 'JD75', JUMP100INDEX: 'JD100' };
const NAMES = {}; // normalised name -> code
const DISPLAY = {}; // code -> display name
const norm = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function addName(code, display) {
  DISPLAY[code] = display;
  const n = norm(display);
  const keys = new Set([n, n.replace(/INDEX$/, ''), n.replace('INDEX', ''), norm(code)]);
  let m = n.match(/^VOLATILITY(\d+)(1S)?INDEX$/); if (m) { keys.add('V' + m[1] + (m[2] ? 'S' : '')); keys.add('V' + m[1] + (m[2] || '')); keys.add('VOLATILITY' + m[1] + (m[2] || '')); }
  m = n.match(/^STEPINDEX(\d*)$/); if (m) keys.add('STEP' + m[1]);
  m = n.match(/^JUMP(\d+)INDEX$/); if (m) keys.add('JUMP' + m[1]);
  for (const k of keys) if (k && !NAMES[k]) NAMES[k] = code;
}
for (const [k, v] of Object.entries(STATIC)) NAMES[k] = NAMES[k] || v;
// Step indices are priced on Deriv's feed but missing from its symbol list, so add them by hand
const STEPS = [['stpRNG', 'Step Index'], ['stpRNG2', 'Step Index 200'], ['stpRNG3', 'Step Index 300'], ['stpRNG4', 'Step Index 400'], ['stpRNG5', 'Step Index 500']];
for (const [c, n] of STEPS) DISPLAY[c] = n;
// market groups like MT5's Market Watch
const CATS = {}; // submarket -> [codes]
const CAT_NAMES = { major_pairs: '💱 Forex Majors', minor_pairs: '💱 Forex Minors', metals: '🥇 Metals', americas_OTC: '📈 Indices: Americas', europe_OTC: '📈 Indices: Europe', asia_oceania_OTC: '📈 Indices: Asia', non_stable_coin: '🪙 Crypto', random_index: '🌪 Volatility', crash_index: '💥 Crash / Boom', jump_index: '🦘 Jump', step_index: '🪜 Step', range_index: '📦 Range Break', random_daily: '🐂 Daily Reset', forex_basket: '🧺 Forex Baskets', commodity_basket: '🧺 Gold Basket' };
const CAT_ORDER = Object.keys(CAT_NAMES);
function toSym(s) {
  const u = norm(s);
  if (ALIAS[u]) return ALIAS[u];
  if (NAMES[u]) return NAMES[u];
  if (/^[A-Z]{6}$/.test(u)) return 'frx' + u;
  if (/^FRX[A-Z]{6}$/.test(u)) return 'frx' + u.slice(3);
  // TradingView cuts long names short (VOLATILITY_25_IN, VOLATILITY_100_1): match the start
  if (u.length >= 6) { const hits = [...new Set(Object.keys(NAMES).filter(k => k.startsWith(u)).map(k => NAMES[k]))]; if (hits.length === 1) return hits[0]; }
  if (/^(NAS100|NASDAQ|USTEC|USTECH|USTECH100|US100)$/.test(u)) return NAMES.USTECH100 || 'OTC_NDX';
  if (/^(US30|DOW|DJ30|WALLSTREET30|WALLSTREET)$/.test(u)) return NAMES.WALLSTREET30 || 'OTC_DJI';
  if (/^(SPX500|US500|SP500)$/.test(u)) return NAMES.US500 || 'OTC_SPC';
  let m = u.match(/^V(?:OLATILITY)?(\d+?)(?:1S|S)(?:INDEX)?$/); if (m) return '1HZ' + m[1] + 'V';
  m = u.match(/^V(?:OLATILITY)?(\d+)(?:INDEX|IN|I)?$/); if (m) return 'R_' + m[1];
  return String(s);
}
const nice = s => s.startsWith('frx') ? s.slice(3, 6) + '/' + s.slice(6) : (DISPLAY[s] || (Object.entries(ALIAS).find(([, v]) => v === s) || [s])[0]);
const fmtTime = t => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(t);

// ---------- telegram ----------
async function tg(method, body) {
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return await r.json();
  } catch (e) { console.error('tg', method, e.message); return { ok: false }; }
}
const MENU = { keyboard: [[{ text: '🔔 New alert' }, { text: '📋 Watchlists' }], [{ text: '📂 Markets' }, { text: '🗂 My alerts' }], [{ text: '➕ Add to watchlist' }]], resize_keyboard: true, is_persistent: true };
const say = (chat, text, markup) => tg('sendMessage', { chat_id: chat, text, disable_web_page_preview: true, reply_markup: markup || MENU });
const DEFAULT_LISTS = {
  Deriv: ['VOLATILITY_25_INDEX', 'VOLATILITY_90_1S', 'JUMP_75_INDEX', 'VOLATILITY_50_1S', 'JUMP_100_INDEX', 'VOLATILITY_30_1S', 'VOLATILITY_100_1S', 'VOLATILITY_15_1S', 'STEP_INDEX_300', 'VOLATILITY_75_1S', 'JUMP_10_INDEX', 'STEP_INDEX', 'VOLATILITY_25_1S', 'VOLATILITY_10_INDEX', 'VOLATILITY_10_1S', 'STEP_INDEX_200', 'STEP_INDEX_500', 'STEP_INDEX_400', 'VOLATILITY_50_INDEX', 'VOLATILITY_75_INDEX', 'JUMP_50_INDEX', 'JUMP_25_INDEX'],
  Forex: ['USDJPY', 'EURUSD', 'GBPUSD', 'AUDUSD', 'GBPJPY', 'USDCAD', 'USDCHF', 'NZDUSD', 'EURJPY', 'GBPCAD', 'XAUUSD', 'NAS100']
};
const DEFAULT_PAIRS = ['frxGBPUSD', 'frxEURUSD', 'frxUSDJPY', 'frxXAUUSD', 'R_75', '1HZ75V', 'R_25', '1HZ25V', 'stpRNG', 'JD75', 'BOOM1000', 'CRASH1000'];
const grid = (items, cols) => { const rows = []; for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols)); return rows; };

// ---------- state (kept in a pinned message in each chat, so restarts lose nothing) ----------
const chats = {}; // chatId -> { alerts:[{id,sym,level,dir,note}], watch:[sym], storeMsg }
const HEAD = '📌 Alert storage — please keep this message pinned.\n';
const loading = {};
function loadChat(id) { return loading[id] = loading[id] || loadChat2(id); }
async function loadChat2(id) {
  const c = { id, alerts: [], watch: [], list: [], lists: null, storeMsg: null };
  const r = await tg('getChat', { chat_id: id });
  const pm = r.ok && r.result.pinned_message;
  if (pm && pm.text && pm.text.startsWith(HEAD)) {
    try { const d = JSON.parse(pm.text.slice(HEAD.length)); c.alerts = d.a || []; c.watch = d.w || []; c.list = d.l || []; c.lists = d.L || null; c.storeMsg = pm.message_id; } catch (e) {}
  }
  chats[id] = c; resubscribe();
  return c;
}
const saving = {};
async function save(id) {
  if (saving[id]) { saving[id].again = true; return; }
  saving[id] = {};
  const c = chats[id];
  const text = HEAD + JSON.stringify({ a: c.alerts, w: c.watch, L: c.lists || undefined });
  let ok = false;
  if (c.storeMsg) { const r = await tg('editMessageText', { chat_id: id, message_id: c.storeMsg, text }); ok = r.ok || /not modified/.test(r.description || ''); }
  if (!ok) {
    const r = await tg('sendMessage', { chat_id: id, text, disable_notification: true });
    if (r.ok) { c.storeMsg = r.result.message_id; await tg('pinChatMessage', { chat_id: id, message_id: c.storeMsg, disable_notification: true }); }
  }
  const again = saving[id].again; delete saving[id];
  if (again) save(id);
}

// ---------- Deriv feed ----------
const ENDPOINTS = ['wss://api.derivws.com/trading/v1/options/ws/public', 'wss://ws.derivws.com/websockets/v3?app_id=1089'];
let ep = 0, ws = null, good = false, reqId = 1;
const onceHandlers = {};
const reqs = {}, price = {}, pip = {}, bars = {}; // bars[sym][gran]
const subscribed = new Set();
function connect() {
  ws = new WebSocket(ENDPOINTS[ep]);
  const openT = setTimeout(() => { if (ws.readyState !== 1) { try { ws.close(); } catch (e) {} } }, 10000);
  ws.onopen = () => { clearTimeout(openT); console.log('Deriv connected', ENDPOINTS[ep]); subscribed.clear(); resubscribe(); loadSymbols(); };
  ws.onmessage = e => { try { onMsg(JSON.parse(e.data)); } catch (x) { console.error(x); } };
  ws.onclose = () => { clearTimeout(openT); if (!good) ep = (ep + 1) % ENDPOINTS.length; setTimeout(connect, 3000); };
  ws.onerror = () => {};
}
const send = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
setInterval(() => send({ ping: 1 }), 30000);
function need() {
  const s = new Set();
  for (const c of Object.values(chats)) { for (const a of c.alerts) s.add('t:' + a.sym); for (const w of c.watch) { s.add('c:' + w + ':3600'); s.add('c:' + w + ':300'); } }
  return s;
}
function resubscribe() {
  for (const k of need()) {
    if (subscribed.has(k)) continue;
    subscribed.add(k);
    const [kind, sym, g] = k.split(':');
    const id = reqId++; reqs[id] = { k, sym, g: +g };
    if (kind === 't') send({ ticks: sym, subscribe: 1, req_id: id });
    else send({ ticks_history: sym, style: 'candles', granularity: +g, count: 1500, end: 'latest', subscribe: 1, req_id: id });
  }
}
setInterval(resubscribe, 10 * 60 * 1000); // retry closed markets
function loadSymbols() {
  const id = reqId++;
  onceHandlers[id] = m => {
    const list = m.active_symbols || [];
    if (list.length) for (const k of Object.keys(CATS)) delete CATS[k];
    for (const x of list) { const code = x.symbol || x.underlying_symbol; const name = x.display_name || x.underlying_symbol_name || x.name; if (code && name) { addName(code, name); const sub = x.submarket || 'other'; (CATS[sub] = CATS[sub] || []).push(code); } }
    for (const [c, n] of STEPS) { addName(c, n); }
    CATS.step_index = STEPS.map(x => x[0]);
    for (const k of Object.keys(CATS)) CATS[k].sort((a, b) => nice(a).localeCompare(nice(b), 'en', { numeric: true }));
    console.log('Loaded', list.length, 'Deriv symbols');
  };
  send({ active_symbols: 'brief', req_id: id });
}
function onMsg(m) {
  if (onceHandlers[m.req_id]) { const h = onceHandlers[m.req_id]; delete onceHandlers[m.req_id]; h(m); return; }
  if (m.error) {
    const r = reqs[m.req_id];
    if (r) { subscribed.delete(r.k); if (!/MarketIsClosed|AlreadySubscribed/.test(m.error.code)) console.log('Deriv error', r.sym, m.error.code, m.error.message); if (r.k.startsWith('t:') && !good && /Unrecognised|InputValidation/.test(m.error.code)) ws.close(); }
    return;
  }
  if (m.msg_type === 'tick') { good = true; const t = m.tick; if (t.pip_size != null) pip[t.symbol] = +t.pip_size; onPrice(t.symbol, +t.quote); }
  else if (m.msg_type === 'candles') {
    good = true; const r = reqs[m.req_id]; if (!r) return;
    (bars[r.sym] = bars[r.sym] || {})[r.g] = m.candles.map(c => ({ time: +c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
    if (m.pip_size != null) pip[r.sym] = +m.pip_size;
    smcBoot(r.sym);
  } else if (m.msg_type === 'ohlc') {
    const o = m.ohlc, b = bars[o.symbol] && bars[o.symbol][+o.granularity]; if (!b || !b.length) return;
    const bar = { time: +o.open_time, open: +o.open, high: +o.high, low: +o.low, close: +o.close };
    const last = b[b.length - 1];
    if (bar.time > last.time) { b.push(bar); if (b.length > 2000) b.shift(); smcClose(o.symbol, +o.granularity); }
    else if (bar.time === last.time) b[b.length - 1] = bar;
    onPrice(o.symbol, bar.close);
  }
}
const fp = (sym, p) => Number(p).toFixed(pip[sym] != null ? Math.min(6, pip[sym]) : 5);

// ---------- price alerts ----------
function onPrice(sym, p) {
  const prev = price[sym]; price[sym] = p;
  for (const [id, c] of Object.entries(chats)) {
    let hit = false;
    for (const a of [...c.alerts]) {
      if (a.sym !== sym) continue;
      if ((a.dir > 0 && p >= a.level) || (a.dir < 0 && p <= a.level)) {
        say(id, `🔔 ${nice(sym)} ${a.dir > 0 ? 'rose to' : 'fell to'} ${fp(sym, a.level)}\nPrice now ${fp(sym, p)} · ${fmtTime(new Date())}${a.note ? '\n📝 ' + a.note : ''}`);
        c.alerts = c.alerts.filter(x => x.id !== a.id); hit = true;
      }
    }
    if (hit) save(id);
    smcLive(id, c, sym, p, prev);
  }
}

// ---------- smart-money alerts (H1 order block → M5 CHoCH → retest + confirmation) ----------
const smc = {}; // sym -> { an:{3600,300}, zones:{}, seen:Set, boot }
function smcState(sym) { return smc[sym] = smc[sym] || { an: {}, zones: {}, seen: new Set(), boot: true }; }
function analyze(sym, g) { const b = bars[sym][g]; if (b && b.length > 60) smcState(sym).an[g] = analyzeTF(b.slice(0, -1), g === 3600 ? 'H1' : 'M5', 5, 20); }
function smcBoot(sym) { const b = bars[sym]; if (!b[3600] || !b[300]) return; analyze(sym, 3600); analyze(sym, 300); const s = smcState(sym); smcCheck(sym, true); s.boot = false; }
function smcClose(sym, g) { analyze(sym, g); if (!smcState(sym).boot) smcCheck(sym, false); }
function validOBs(sym) { const a = smcState(sym).an[3600]; const since = Date.now() / 1000 - 14 * 86400; return a ? a.obs.filter(o => !o.broken && o.time >= since) : []; }
function watchers(sym) { return Object.entries(chats).filter(([, c]) => c.watch.includes(sym)).map(([id]) => id); }
function tell(sym, key, text, silent) { const s = smcState(sym); if (s.seen.has(key)) return; s.seen.add(key); if (s.seen.size > 3000) s.seen = new Set([...s.seen].slice(-1500)); if (!silent) for (const id of watchers(sym)) say(id, text); }
function smcLive(id, c, sym, p) {
  if (!c.watch.includes(sym)) return;
  const s = smcState(sym);
  for (const o of validOBs(sym)) {
    if (p <= o.top && p >= o.bottom && !s.zones[o.id]) {
      s.zones[o.id] = { ob: o, since: Date.now() / 1000 - (s.boot ? 3 * 3600 : 300) };
      tell(sym, 'tap:' + o.id, `📍 ${nice(sym)}: price is in a ${o.dir > 0 ? 'bullish' : 'bearish'} H1 order block\nZone ${fp(sym, o.bottom)} – ${fp(sym, o.top)}${o.fvg ? ' (with FVG)' : ''}\nDrop to M5 and wait for a CHoCH ${o.dir > 0 ? 'up' : 'down'}.`, false);
    }
  }
}
function smcCheck(sym, silent) {
  const s = smcState(sym), h1 = s.an[3600], m5 = s.an[300]; if (!h1 || !m5) return;
  const valid = new Set(validOBs(sym).map(o => o.id));
  for (const st of h1.structs.slice(-4)) tell(sym, 'h1:' + st.toTime + st.dir + st.type, `📈 ${nice(sym)}: H1 ${st.type} ${st.dir > 0 ? 'up' : 'down'}${st.internal ? ' (internal)' : ''}, broke ${fp(sym, st.level)}`, silent);
  const b = m5.bars;
  for (const [id, z] of Object.entries(s.zones)) {
    if (!valid.has(id) || Date.now() / 1000 - z.since > 12 * 3600) { delete s.zones[id]; continue; }
    const o = z.ob, dir = o.dir;
    const ch = m5.structs.filter(x => x.type === 'CHoCH' && x.dir === dir && x.toTime >= z.since);
    if (!ch.length) continue;
    const x = ch[ch.length - 1];
    tell(sym, 'ch:' + id + x.toTime, `⚡ ${nice(sym)}: M5 CHoCH ${dir > 0 ? 'up' : 'down'} inside the H1 block\nCHoCH level ${fp(sym, x.level)}. Wait for the retest and a confirmation candle.`, false);
    let rt = -1; const mob = x.obf;
    for (let i = x.to + 1; i < b.length && i <= x.to + 24; i++) {
      const k = b[i];
      if (rt < 0 && (dir > 0 ? (k.low <= x.level || (mob && k.low <= mob.top)) : (k.high >= x.level || (mob && k.high >= mob.bottom)))) rt = i;
      const cf = rt >= 0 && isConfirm(b, i, dir);
      if (cf) {
        const buf = (o.top - o.bottom) * 0.1, entry = k.close, sl = dir > 0 ? o.bottom - buf : o.top + buf, r = Math.abs(entry - sl);
        const alt = x.ob ? x.ob.sweep - dir * buf : null;
        tell(sym, 'en:' + id + x.toTime, `✅ ${dir > 0 ? 'BUY' : 'SELL'} setup ${nice(sym)} (${cf})\nEntry ≈ ${fp(sym, entry)}\nSL beyond H1 block: ${fp(sym, sl)}${alt != null ? '\nTighter SL beyond M5 sweep: ' + fp(sym, alt) : ''}\n1:1 (move to break-even): ${fp(sym, entry + dir * r)}\n1:3 target: ${fp(sym, entry + dir * 3 * r)}`, silent || i < b.length - 2);
        break;
      }
    }
  }
}

// ---------- commands ----------
const HELP = `Deriv Alert Bot 🤖
Use the menu buttons below, or type commands:

/alert GBPUSD 1.2650 — alert when price reaches 1.2650 (add a note after it if you like)
/alerts — list your alerts
/del 2 — delete alert number 2
/clear — delete all alerts
/price GOLD — current price
/watch GBPUSD — smart-money alerts: H1 order block tap → M5 CHoCH → entry with SL/TP
/unwatch GBPUSD — stop them
/symbols — symbol names you can use

Markets & watchlists:
📂 Markets — every Deriv symbol, grouped like MT5
/wl Forex — prices of a list (you have Deriv and Forex)
/add Forex GBPAUD EURCAD — add symbols to a list

Alerts work 24/7, even when your phone is off. Prices come from Deriv; Exness and other brokers can differ by a few pips.`;
const SYMS0 = `Forex: GBPUSD, EURUSD, USDJPY, GBPJPY, AUDUSD… (any 6-letter pair)
Metals: GOLD (XAUUSD), SILVER
Synthetics: type the name as TradingView or Deriv shows it, e.g. STEP_INDEX, STEP_INDEX_300, JUMP_75_INDEX, VOLATILITY_25_1S, VOLATILITY_75_INDEX — or short: V75, V25S, STEP300, JUMP75`;
const symsText = () => { const syn = Object.entries(DISPLAY).filter(([c]) => !c.startsWith('frx') && !c.startsWith('cry') && !c.startsWith('OTC')).map(([, n]) => n).sort(); return SYMS0 + (syn.length ? '\n\nAll Deriv synthetics right now:\n' + syn.join('\n') : ''); };
function firstPrice(sym, ms = 8000) {
  return new Promise(res => {
    if (price[sym] != null) return res(price[sym]);
    const id = reqId++; reqs[id] = { k: 'once', sym };
    send({ ticks_history: sym, end: 'latest', count: 1, style: 'ticks', req_id: id });
    const t0 = Date.now();
    const iv = setInterval(() => { if (price[sym] != null || Date.now() - t0 > ms) { clearInterval(iv); res(price[sym] ?? null); } }, 200);
    onceHandlers[id] = h => { if (h.history && h.history.prices && h.history.prices.length) price[sym] = price[sym] ?? +h.history.prices.at(-1); if (h.pip_size != null) pip[sym] = +h.pip_size; };
  });
}

// one fresh quote: last price + change since today's open
function quote(sym, ms = 8000) {
  return new Promise(res => {
    const id = reqId++; let done = false;
    const fin = v => { if (!done) { done = true; delete onceHandlers[id]; res(v); } };
    onceHandlers[id] = m => {
      if (m.error) return fin(null);
      const k = m.candles && m.candles[m.candles.length - 1];
      if (m.pip_size != null) pip[sym] = +m.pip_size;
      if (!k) return fin(null);
      const p = +k.close, o = +k.open; price[sym] = price[sym] ?? p;
      fin({ p, chg: o ? (p - o) / o * 100 : 0 });
    };
    send({ ticks_history: sym, style: 'candles', granularity: 86400, count: 1, end: 'latest', req_id: id });
    setTimeout(() => fin(null), ms);
  });
}
const fmtNum = (sym, p) => Number(p).toLocaleString('en-US', { minimumFractionDigits: Math.min(6, pip[sym] ?? 2), maximumFractionDigits: Math.min(6, pip[sym] ?? 2) });
// ---------- watchlists (several named lists per chat) ----------
function getLists(c) {
  if (!c.lists) {
    c.lists = {};
    for (const [n, arr] of Object.entries(DEFAULT_LISTS)) c.lists[n] = [...new Set(arr.map(toSym))];
    if (c.list && c.list.length) c.lists['My list'] = c.list;
    c.list = [];
  }
  if (Object.keys(DISPLAY).length > 50 && !c.cleaned) {
    c.cleaned = true; let dropped = 0;
    for (const n of Object.keys(c.lists)) { const before = c.lists[n].length; c.lists[n] = c.lists[n].filter(s => s.startsWith('frx') || DISPLAY[s]); dropped += before - c.lists[n].length; }
    if (dropped) setTimeout(() => save(c.id), 0);
  }
  return c.lists;
}
const short = s => { const n = nice(s); return n.startsWith('Step') ? n : n.replace(' Index', '').replace('Volatility', 'Vol'); };
function listPicker(id, c, act, title) {
  const L = getLists(c);
  const kb = grid(Object.keys(L).map(n => ({ text: `${n} (${L[n].length})`, callback_data: act + ':' + n })), 2);
  if (act === 'wl') kb.push([{ text: '🆕 New list', callback_data: 'nl' }]);
  return say(id, title, { inline_keyboard: kb });
}
async function showList(id, c, name) {
  const L = getLists(c);
  if (!name || !L[name]) return listPicker(id, c, 'wl', '📋 Choose a watchlist:');
  c.cur = name;
  const syms = L[name];
  const kb = { inline_keyboard: [[{ text: '🔔 Set an alert', callback_data: 'pl:' + name }, { text: '🔄 Refresh', callback_data: 'wl:' + name }], [{ text: '➕ Add', callback_data: 'ad:' + name }, { text: '➖ Remove', callback_data: 'rm:' + name }], [{ text: '📋 Other lists', callback_data: 'lists' }]] };
  if (!syms.length) return say(id, `📋 ${name} is empty. Tap ➕ Add.`, kb);
  const qs = await Promise.all(syms.map(s => quote(s)));
  const lines = syms.map((s, i) => { const q = qs[i]; return q ? `${q.chg >= 0 ? '🟢' : '🔴'} ${short(s)}: ${fmtNum(s, q.p)} (${q.chg >= 0 ? '+' : ''}${q.chg.toFixed(2)}%)` : `⚪ ${short(s)}: closed / no price`; });
  return say(id, `📋 ${name} · ${fmtTime(new Date())}\n\n` + lines.join('\n'), kb);
}
async function addToList(id, c, name, words) {
  const L = getLists(c); if (!L[name]) L[name] = [];
  const syms = [...new Set(words.map(toSym))].filter(s => !L[name].includes(s));
  const qs = await Promise.all(syms.map(s => quote(s)));
  const ok = [], bad = [];
  syms.forEach((s, i) => { if (qs[i] || s.startsWith('frx')) ok.push(s); else bad.push(s); });
  L[name].push(...ok.slice(0, Math.max(0, 40 - L[name].length))); c.cur = name; await save(id);
  return say(id, (ok.length ? `✅ Added to ${name}: ${ok.map(short).join(', ')}` : 'Nothing new added.') + (bad.length ? `\n❓ Not found: ${bad.join(', ')} (see /symbols)` : '') + `\n${name} now has ${L[name].length} symbols.`, { inline_keyboard: [[{ text: `📋 Open ${name}`, callback_data: 'wl:' + name }]] });
}

// ---------- MT5-style market browser ----------
function marketsMenu(id) {
  const keys = [...CAT_ORDER.filter(k => CATS[k] && CATS[k].length), ...Object.keys(CATS).filter(k => !CAT_NAMES[k] && CATS[k].length)];
  if (!keys.length) return say(id, 'Still loading Deriv symbols, try again in a few seconds.');
  return say(id, '📂 Markets — choose a group:', { inline_keyboard: grid(keys.map(k => ({ text: `${CAT_NAMES[k] || k.replace(/_/g, ' ')} (${CATS[k].length})`, callback_data: 'mk:' + k })), 2) });
}
async function showCategory(id, c, k) {
  const syms = CATS[k] || [];
  const qs = await Promise.all(syms.map(s => quote(s)));
  const lines = syms.map((s, i) => { const q = qs[i]; return q ? `${q.chg >= 0 ? '🟢' : '🔴'} ${short(s)}: ${fmtNum(s, q.p)} (${q.chg >= 0 ? '+' : ''}${q.chg.toFixed(2)}%)` : `⚪ ${short(s)}: closed`; });
  const kb = grid(syms.map(s => ({ text: short(s), callback_data: 'sy:' + s })), 3);
  kb.push([{ text: '➕ Add whole group to a list', callback_data: 'aa:' + k }], [{ text: '📂 All markets', callback_data: 'mkt' }]);
  return say(id, `${CAT_NAMES[k] || k} · ${fmtTime(new Date())}\n\n${lines.join('\n')}\n\nTap a symbol to set an alert or add it to a list.`, { inline_keyboard: kb });
}
async function showSymbol(id, c, sym) {
  const q = await quote(sym); const L = getLists(c);
  const kb = [[{ text: '🔔 Set an alert', callback_data: 'al:' + sym }]];
  kb.push(...grid(Object.keys(L).map(n => ({ text: (L[n].includes(sym) ? '✅ In ' : '➕ Add to ') + n, callback_data: 'as:' + n + '|' + sym })), 2));
  return say(id, `${nice(sym)}\n${q ? `${fmtNum(sym, q.p)} (${q.chg >= 0 ? '+' : ''}${q.chg.toFixed(2)}% today)` : 'Market closed / no price right now'}`, { inline_keyboard: kb });
}

async function createAlert(id, c, sym, level, note) {
  if (c.alerts.length >= 50) return say(id, 'You have 50 alerts. Delete some first (🗂 My alerts).');
  const q = await quote(sym); const p = q ? q.p : await firstPrice(sym);
  if (p == null) return say(id, `Couldn't get a price for ${nice(sym)}. Check the name with /symbols. Forex is closed at weekends; try again when it opens.`);
  const a = { id: Date.now(), sym, level, dir: level >= p ? 1 : -1, note: String(note || '').slice(0, 120) };
  c.alerts.push(a); await save(id); resubscribe();
  return say(id, `✅ Alert set: ${nice(sym)} ${a.dir > 0 ? 'rises to' : 'falls to'} ${fp(sym, level)} (now ${fp(sym, p)})${a.note ? '\n📝 ' + a.note : ''}`);
}
function pairMenu(id, c, name) {
  const L = getLists(c);
  if (!name || !L[name]) return listPicker(id, c, 'pl', '🔔 New alert — which list?');
  const kb = grid(L[name].map(s => ({ text: short(s), callback_data: 'al:' + s })), 2);
  kb.push([{ text: '✏️ Another symbol', callback_data: 'other' }]);
  return say(id, `Choose the pair (${name}):`, { inline_keyboard: kb });
}
function alertsMenu(id, c) {
  if (!c.alerts.length) return say(id, 'You have no alerts. Tap 🔔 New alert to set one.');
  const text = '🗂 Your alerts:\n\n' + c.alerts.map((a, i) => `${i + 1}. ${nice(a.sym)} ${a.dir > 0 ? '↑' : '↓'} ${fp(a.sym, a.level)}${a.note ? ' — ' + a.note : ''}`).join('\n') + '\n\nTap a button to delete an alert.';
  const kb = grid(c.alerts.map((a, i) => ({ text: `❌ ${i + 1}. ${nice(a.sym).replace(' Index', '')} ${fp(a.sym, a.level)}`, callback_data: 'dl:' + a.id })), 1);
  return say(id, text, { inline_keyboard: kb });
}
async function onCallback(q) {
  const id = String(q.message.chat.id), d = q.data || '';
  tg('answerCallbackQuery', { callback_query_id: q.id });
  if (ONLY_OWNERS && !OWNERS.includes(id)) return;
  const c = await loadChat(id);
  if (d.startsWith('al:')) {
    const sym = d.slice(3); const qt = await quote(sym);
    c.pending = { kind: 'price', sym };
    return say(id, `${nice(sym)} is now ${qt ? fmtNum(sym, qt.p) : 'unavailable (market may be closed)'}.\n\nType your alert price (you can add a note after it, e.g. 1.2650 H1 order block):`, { force_reply: true, input_field_placeholder: qt ? String(qt.p) : 'price' });
  }
  if (d === 'other') { c.pending = { kind: 'symbol' }; return say(id, 'Type the symbol, e.g. GBPJPY, STEP_INDEX_300, VOLATILITY_25_1S:', { force_reply: true }); }
  const arg = d.slice(d.indexOf(':') + 1);
  if (d === 'mkt') return marketsMenu(id);
  if (d.startsWith('mk:')) return showCategory(id, c, arg);
  if (d.startsWith('sy:')) return showSymbol(id, c, arg);
  if (d.startsWith('as:')) { const [n, s] = arg.split('|'); const L = getLists(c); if (!L[n]) L[n] = []; if (!L[n].includes(s)) { L[n].push(s); await save(id); } return say(id, `✅ ${nice(s)} is in ${n}.`, { inline_keyboard: [[{ text: `📋 Open ${n}`, callback_data: 'wl:' + n }, { text: '📂 Markets', callback_data: 'mkt' }]] }); }
  if (d.startsWith('aa:')) { const L = getLists(c); return say(id, `Add all of ${CAT_NAMES[arg] || arg} to which list?`, { inline_keyboard: grid(Object.keys(L).map(n => ({ text: n, callback_data: 'ab:' + arg + '|' + n })), 2) }); }
  if (d.startsWith('ab:')) { const [k, n] = arg.split('|'); const L = getLists(c); if (!L[n]) L[n] = []; let added = 0; for (const s of CATS[k] || []) if (!L[n].includes(s) && L[n].length < 60) { L[n].push(s); added++; } await save(id); return say(id, `✅ Added ${added} symbols to ${n}.`, { inline_keyboard: [[{ text: `📋 Open ${n}`, callback_data: 'wl:' + n }]] }); }
  if (d === 'lists') return listPicker(id, c, 'wl', '📋 Choose a watchlist:');
  if (d.startsWith('wl:')) return showList(id, c, arg);
  if (d.startsWith('pl:')) return pairMenu(id, c, arg);
  if (d.startsWith('ad:')) { c.pending = { kind: 'add', list: arg }; return say(id, `Type the symbols to add to ${arg}, separated by spaces, e.g.\nGBPAUD STEP_INDEX VOLATILITY_25_1S`, { force_reply: true }); }
  if (d.startsWith('rm:')) { const L = getLists(c); return say(id, `Tap a symbol to remove it from ${arg}:`, { inline_keyboard: grid((L[arg] || []).map(s => ({ text: '❌ ' + short(s), callback_data: 'rs:' + arg + '|' + s })), 2).concat([[{ text: '🗑 Delete this whole list', callback_data: 'dx:' + arg }]]) }); }
  if (d.startsWith('rs:')) { const [n, s] = arg.split('|'); const L = getLists(c); if (L[n]) { L[n] = L[n].filter(x => x !== s); await save(id); } return showList(id, c, n); }
  if (d.startsWith('dx:')) { const L = getLists(c); delete L[arg]; await save(id); return listPicker(id, c, 'wl', `Deleted ${arg}. Your watchlists:`); }
  if (d === 'nl') { c.pending = { kind: 'newlist' }; return say(id, 'Type a name for the new list (e.g. Crypto):', { force_reply: true }); }
  if (d.startsWith('dl:')) {
    const n = c.alerts.length; c.alerts = c.alerts.filter(a => String(a.id) !== d.slice(3));
    if (c.alerts.length !== n) { await save(id); await say(id, 'Alert deleted.'); }
    return alertsMenu(id, c);
  }
}

async function onCommand(id, text) {
  const c = await loadChat(id);
  const t0 = text.trim();
  if (t0 === '🔔 New alert') { c.pending = null; return pairMenu(id, c); }
  if (t0 === '📋 Watchlists' || t0 === '📋 Watchlist') { c.pending = null; return showList(id, c); }
  if (t0 === '📂 Markets') { c.pending = null; return marketsMenu(id); }
  if (t0 === '🗂 My alerts') { c.pending = null; return alertsMenu(id, c); }
  if (t0 === '➕ Add to watchlist') { c.pending = null; return listPicker(id, c, 'ad', 'Add to which list?'); }
  if (c.pending && !t0.startsWith('/')) {
    const p = c.pending; c.pending = null;
    if (p.kind === 'price') {
      const [num, ...note] = t0.split(/\s+/); const level = parseFloat(num.replace(/,/g, '').replace(/(\d)\s/g, '$1'));
      if (!isFinite(level)) { c.pending = p; return say(id, 'Please type just the price as a number, e.g. 1.2650', { force_reply: true }); }
      return createAlert(id, c, p.sym, level, note.join(' '));
    }
    if (p.kind === 'symbol') { const sym = toSym(t0.split(/\s+/)[0]); return onCallback({ id: '0', data: 'al:' + sym, message: { chat: { id } } }); }
    if (p.kind === 'add') return addToList(id, c, p.list || c.cur || Object.keys(getLists(c))[0], t0.split(/[\s,]+/).filter(Boolean));
    if (p.kind === 'newlist') { const n = t0.replace(/[|:]/g, '').slice(0, 20) || 'List'; getLists(c)[n] = getLists(c)[n] || []; await save(id); c.pending = { kind: 'add', list: n }; return say(id, `Created ${n}. Now type the symbols to add:`, { force_reply: true }); }
  }
  const [cmd0, ...args] = text.trim().split(/\s+/);
  const cmd = cmd0.toLowerCase().replace(/@.*$/, '');
  if (cmd === '/start' || cmd === '/help') return say(id, HELP + `\n\nYour chat id: ${id}`);
  if (cmd === '/symbols') return say(id, symsText().slice(0, 4000));
  if (cmd === '/price') {
    if (!args[0]) return say(id, 'Example: /price GBPUSD');
    const sym = toSym(args[0]); const p = await firstPrice(sym);
    return say(id, p == null ? `Couldn't get a price for ${args[0]}. Check the name with /symbols (forex is closed at weekends).` : `${nice(sym)}: ${fp(sym, p)}`);
  }
  if (cmd === '/alert') {
    const level = parseFloat(String(args[1] || '').replace(',', '.'));
    if (!args[0] || !isFinite(level)) return say(id, 'Example: /alert GBPUSD 1.2650 retest of H1 block');
    if (c.alerts.length >= 50) return say(id, 'You have 50 alerts. Delete some with /del first.');
    return createAlert(id, c, toSym(args[0]), level, args.slice(2).join(' '));
  }
  if (cmd === '/alerts' || cmd === '/list') {
    if (!c.alerts.length) return say(id, 'No alerts. Set one: /alert GBPUSD 1.2650');
    return say(id, c.alerts.map((a, i) => `${i + 1}. ${nice(a.sym)} ${a.dir > 0 ? '↑' : '↓'} ${fp(a.sym, a.level)}${price[a.sym] != null ? ' (now ' + fp(a.sym, price[a.sym]) + ')' : ''}${a.note ? ' — ' + a.note : ''}`).join('\n') + (c.watch.length ? '\n\nWatching: ' + c.watch.map(nice).join(', ') : ''));
  }
  if (cmd === '/del') {
    const n = parseInt(args[0], 10);
    if (!(n >= 1 && n <= c.alerts.length)) return say(id, 'Example: /del 2 (see numbers with /alerts)');
    const [a] = c.alerts.splice(n - 1, 1); await save(id);
    return say(id, `Deleted: ${nice(a.sym)} ${fp(a.sym, a.level)}`);
  }
  if (cmd === '/wl' || cmd === '/watchlist') { const L = getLists(c); const n = Object.keys(L).find(k => k.toLowerCase() === (args[0] || '').toLowerCase()); return showList(id, c, n); }
  if (cmd === '/add') {
    if (!args.length) return say(id, 'Example: /add Forex GBPAUD EURCAD   (list name first is optional)');
    const L = getLists(c); const n = Object.keys(L).find(k => k.toLowerCase() === args[0].toLowerCase());
    return addToList(id, c, n || c.cur || Object.keys(L)[0], n ? args.slice(1) : args);
  }
  if (cmd === '/clear') { c.alerts = []; await save(id); return say(id, 'All alerts deleted.'); }
  if (cmd === '/watch') {
    if (!args[0]) return say(id, 'Example: /watch GBPUSD');
    const sym = toSym(args[0]);
    if (!c.watch.includes(sym)) { if (c.watch.length >= 8) return say(id, 'You can watch up to 8 symbols.'); c.watch.push(sym); await save(id); resubscribe(); }
    return say(id, `👀 Watching ${nice(sym)} for H1 order block → M5 CHoCH → entry setups.`);
  }
  if (cmd === '/unwatch') { const sym = toSym(args[0]); c.watch = c.watch.filter(w => w !== sym); await save(id); return say(id, `Stopped watching ${nice(sym)}.`); }
  return say(id, 'I didn’t understand that. Send /help.');
}

let offset = 0;
async function poll() {
  while (true) {
    const r = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
    if (r.ok) for (const u of r.result) {
      offset = u.update_id + 1;
      if (u.callback_query) { try { await onCallback(u.callback_query); } catch (e) { console.error(e); } continue; }
      const m = u.message; if (!m || !m.text) continue;
      const id = String(m.chat.id);
      if (ONLY_OWNERS && !OWNERS.includes(id)) { say(id, 'This bot is private.'); continue; }
      try { await onCommand(id, m.text); } catch (e) { console.error(e); }
    } else await new Promise(s => setTimeout(s, 3000));
  }
}

// ---------- keep-alive web page (for free hosts + uptime pinger) ----------
http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(`Deriv Alert Bot running. Deriv: ${ws && ws.readyState === 1 ? 'connected' : 'reconnecting'}. Chats: ${Object.keys(chats).length}\n`); })
  .listen(process.env.PORT || 3000);

(async () => {
  connect();
  for (const id of OWNERS) await loadChat(id);
  console.log('Bot started');
  poll();
})();

// keep the free Render instance awake: visit our own public address every 10 minutes
if (process.env.RENDER_EXTERNAL_URL) setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL).catch(() => {}), 10 * 60 * 1000);
