// ===== SMC ENGINE (pure functions) =====
function findOB(b, lo, j, dir) {
  let k = lo;
  for (let i = lo; i <= j; i++) if (dir > 0 ? b[i].low < b[k].low : b[i].high > b[k].high) k = i;
  let s = 0, c = 0;
  for (let i = Math.max(0, j - 20); i <= j; i++) { s += Math.abs(b[i].close - b[i].open); c++; }
  const avg = s / c || 1e-9;
  let d = -1, fvg = false;
  for (let i = Math.max(k, 1); i <= j; i++) {
    const bull = b[i].close > b[i].open;
    if (dir > 0 ? !bull : bull) continue;
    if (i + 1 < b.length && (dir > 0 ? b[i + 1].low > b[i - 1].high : b[i + 1].high < b[i - 1].low)) { d = i; fvg = true; break; }
  }
  if (d < 0) for (let i = Math.max(k, 1); i <= j; i++) { if (dir * (b[i].close - b[i].open) >= 1.5 * avg) { d = i; break; } }
  if (d < 0) d = Math.min(k + 1, j);
  const o = d > k ? d - 1 : k;
  return { idx: o, top: b[o].high, bottom: b[o].low, fvg, dir, sweep: dir > 0 ? b[k].low : b[k].high };
}

function structure(b, L, internal) {
  const n = b.length, list = [];
  let top = null, btm = null, trend = 0;
  for (let j = 2 * L; j < n; j++) {
    const p = j - L;
    let isH = true, isL = true;
    for (let k = p - L; k <= p + L; k++) {
      if (k === p) continue;
      if (k < p) { if (b[k].high >= b[p].high) isH = false; if (b[k].low <= b[p].low) isL = false; }
      else { if (b[k].high > b[p].high) isH = false; if (b[k].low < b[p].low) isL = false; }
      if (!isH && !isL) break;
    }
    if (isH) top = { price: b[p].high, idx: p, crossed: false };
    if (isL) btm = { price: b[p].low, idx: p, crossed: false };
    const c = b[j].close;
    if (top && !top.crossed && c > top.price) {
      const type = trend < 0 ? 'CHoCH' : 'BOS'; trend = 1; top.crossed = true;
      list.push({ dir: 1, type, level: top.price, from: top.idx, to: j, fromTime: b[top.idx].time, toTime: b[j].time, internal, ob: findOB(b, top.idx, j, 1) });
    }
    if (btm && !btm.crossed && c < btm.price) {
      const type = trend > 0 ? 'CHoCH' : 'BOS'; trend = -1; btm.crossed = true;
      list.push({ dir: -1, type, level: btm.price, from: btm.idx, to: j, fromTime: b[btm.idx].time, toTime: b[j].time, internal, ob: findOB(b, btm.idx, j, -1) });
    }
  }
  return { list, trend };
}

function finalizeOB(b, s, tf) {
  const o = s.ob;
  const ob = { id: tf + ':' + b[o.idx].time + ':' + o.dir, dir: o.dir, top: o.top, bottom: o.bottom, time: b[o.idx].time,
    tf, fvg: o.fvg, kind: s.type, internal: s.internal, breakTime: s.toTime, broken: false, tapTime: null, sweep: o.sweep };
  for (let i = s.to + 1; i < b.length; i++) {
    const x = b[i];
    if (o.dir > 0) {
      if (Math.max(x.open, x.close) < ob.bottom) { ob.broken = true; ob.brokenTime = x.time; break; }
      if (!ob.tapTime && x.low <= ob.top) ob.tapTime = x.time;
    } else {
      if (Math.min(x.open, x.close) > ob.top) { ob.broken = true; ob.brokenTime = x.time; break; }
      if (!ob.tapTime && x.high >= ob.bottom) ob.tapTime = x.time;
    }
  }
  s.obf = ob;
  return ob;
}

function findFVGs(b) {
  const out = [];
  let rs = 0; const N = Math.min(50, b.length);
  for (let i = b.length - N; i < b.length; i++) rs += b[i].high - b[i].low;
  const minGap = (rs / N) * 0.15;
  for (let i = 1; i < b.length - 1; i++) {
    if (b[i + 1].low - b[i - 1].high > minGap) out.push({ dir: 1, top: b[i + 1].low, bottom: b[i - 1].high, time: b[i - 1].time, i });
    else if (b[i - 1].low - b[i + 1].high > minGap) out.push({ dir: -1, top: b[i - 1].low, bottom: b[i + 1].high, time: b[i - 1].time, i });
  }
  return out.filter(g => {
    for (let k = g.i + 2; k < b.length; k++) if (g.dir > 0 ? b[k].low <= g.bottom : b[k].high >= g.top) return false;
    return true;
  });
}

function analyzeTF(b, tf, intLen, swLen) {
  const si = structure(b, intLen, true), ss = structure(b, swLen, false);
  const structs = [...si.list, ...ss.list].sort((x, y) => x.to - y.to);
  const map = new Map();
  for (const s of structs) {
    const o = finalizeOB(b, s, tf);
    const prev = map.get(o.id);
    if (!prev || !s.internal) map.set(o.id, o);
  }
  return { structs, obs: [...map.values()], fvgs: findFVGs(b), bars: b, trend: ss.trend || si.trend };
}

function isConfirm(b, i, dir) {
  if (i < 1) return null;
  const x = b[i], p = b[i - 1];
  const body = Math.abs(x.close - x.open), rng = (x.high - x.low) || 1e-9;
  const up = x.high - Math.max(x.open, x.close), dn = Math.min(x.open, x.close) - x.low;
  if (dir > 0) {
    if (x.close > x.open && p.close < p.open && x.close >= p.open && x.open <= p.close) return 'bullish engulfing';
    if (dn >= 2 * body && dn >= 0.55 * rng && up <= 0.3 * rng) return 'hammer / pin bar';
  } else {
    if (x.close < x.open && p.close > p.open && x.close <= p.open && x.open >= p.close) return 'bearish engulfing';
    if (up >= 2 * body && up >= 0.55 * rng && dn <= 0.3 * rng) return 'shooting star / pin bar';
  }
  return null;
}
module.exports = { analyzeTF, isConfirm };
