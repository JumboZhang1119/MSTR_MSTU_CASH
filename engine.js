window.StrategyEngine = (() => {
  const EPS = 1e-9;
  const DEFAULTS = Object.freeze({
    mstr: 20,
    mstu: 17,
    long: 200,
    slope: 20,
    useOverheat: true,
    overheatPct: 50,
    coolPct: 0,
    cost: 0.0035,
    drag: 0.40,
  });

  const clampInt = (v, min, max, fallback) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

  const clampNum = (v, min, max, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

  const approxGt = (a, b) => Number.isFinite(a) && Number.isFinite(b) && (a - b > EPS);

  function checkParams(raw = {}) {
    return {
      mstr: clampInt(raw.mstr, 2, 80, DEFAULTS.mstr),
      mstu: clampInt(raw.mstu, 2, 80, DEFAULTS.mstu),
      long: clampInt(raw.long, 40, 400, DEFAULTS.long),
      slope: clampInt(raw.slope, 1, 80, DEFAULTS.slope),
      useOverheat: raw.useOverheat === undefined ? DEFAULTS.useOverheat : Boolean(raw.useOverheat),
      overheatPct: clampNum(raw.overheatPct, 10, 150, DEFAULTS.overheatPct),
      coolPct: clampNum(raw.coolPct, 0, 100, DEFAULTS.coolPct),
      cost: DEFAULTS.cost,
      drag: DEFAULTS.drag,
    };
  }

  function sma(vals, n) {
    const out = Array(vals.length).fill(null);
    let sum = 0;
    let bad = 0;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v == null || !Number.isFinite(v)) bad++;
      else sum += v;
      if (i >= n) {
        const old = vals[i - n];
        if (old == null || !Number.isFinite(old)) bad--;
        else sum -= old;
      }
      if (i >= n - 1 && bad === 0) out[i] = sum / n;
    }
    return out;
  }

  function makeRows(raw, drag = DEFAULTS.drag) {
    const mm = new Map(
      (raw.MSTR || []).map((r) => [
        r[0],
        [
          r[0],
          Number(r[1]),
          Number(r[2]),
          r.length >= 4 && r[3] != null && Number.isFinite(Number(r[3])) ? Number(r[3]) : null,
        ],
      ])
    );
    const uu = new Map((raw.MSTU || []).map((r) => [r[0], [r[0], Number(r[1]), Number(r[2])]]));
    const dates = [...mm.keys()].sort();
    const uDates = [...uu.keys()].sort();
    const launch = uDates[0];
    const j = dates.indexOf(launch);
    if (!dates.length || j <= 0) throw new Error('行情資料不完整，缺少 MSTR 或 MSTU 起始資料');

    const synthetic = new Map();
    const factor = (i) => 1 + 2 * (mm.get(dates[i])[2] / mm.get(dates[i - 1])[2] - 1) - drag / 252;
    synthetic.set(dates[j - 1], uu.get(launch)[2] / factor(j));
    for (let i = j - 2; i >= 0; i--) {
      synthetic.set(dates[i], synthetic.get(dates[i + 1]) / factor(i + 1));
    }

    return dates.map((d, i) => {
      const m = mm.get(d);
      const syn = d < launch;
      let u;
      if (syn) {
        const c = synthetic.get(d);
        const o = i === 0 ? c : synthetic.get(dates[i - 1]) * (1 + 2 * (m[1] / mm.get(dates[i - 1])[2] - 1));
        u = [d, o, c];
      } else {
        u = uu.get(d);
      }
      if (!u) throw new Error(`缺少 ${d} 的 MSTU 行情資料`);
      return { date: d, mo: m[1], mc: m[2], ml: m[3], uo: u[1], uc: u[2], synthetic: syn };
    });
  }

  // 嚴格對齊 wrun-ts onBar() 單日狀態轉移邏輯（歷史回測與明日盤前試算共用同一套公式）
  function stepDecision(state, prev, todayOpen, p) {
    let risk = state.risk;
    let gate = state.gate;
    let overheated = state.overheated;

    const { closePrev, lowPrev, uClosePrev, smaMPrev, smaUPrev, smaLPrev, smaLSlopePrev } = prev;
    const { mo, uo } = todayOpen;

    if (Number.isFinite(smaMPrev) && Number.isFinite(closePrev) && Number.isFinite(mo)) {
      const mCloseUp = approxGt(closePrev, smaMPrev);
      const mOpenUp = approxGt(mo, smaMPrev);
      if (mCloseUp === mOpenUp) risk = mCloseUp;
    }

    if (Number.isFinite(smaUPrev) && Number.isFinite(uo) && Number.isFinite(uClosePrev)) {
      const uCloseUp = approxGt(uClosePrev, smaUPrev);
      const uOpenUp = approxGt(uo, smaUPrev);
      if (uCloseUp === uOpenUp) gate = uCloseUp;
    } else if (!Number.isFinite(smaUPrev)) {
      gate = false;
    }

    const bias =
      Number.isFinite(closePrev) && Number.isFinite(smaMPrev) && smaMPrev > 0
        ? (closePrev / smaMPrev - 1) * 100
        : NaN;
    const lowBias =
      Number.isFinite(lowPrev) && Number.isFinite(smaMPrev) && smaMPrev > 0
        ? (lowPrev / smaMPrev - 1) * 100
        : NaN;

    if (!p.useOverheat || !risk) {
      overheated = false;
    } else if (Number.isFinite(bias)) {
      const effCool = Math.min(p.coolPct, p.overheatPct);
      if (!overheated && bias >= p.overheatPct) {
        overheated = true;
      } else if (
        overheated &&
        Number.isFinite(lowBias) &&
        lowBias <= effCool &&
        Number.isFinite(mo) &&
        Number.isFinite(smaMPrev) &&
        approxGt(mo, smaMPrev)
      ) {
        overheated = false;
      }
    }

    const bull =
      Number.isFinite(smaLPrev) &&
      Number.isFinite(smaLSlopePrev) &&
      approxGt(closePrev, smaLPrev) &&
      approxGt(smaLPrev, smaLSlopePrev);

    const leverAllowed = !p.useOverheat || !overheated;
    const target = !risk ? 'CASH' : (bull && gate && leverAllowed ? 'MSTU' : 'MSTR');

    return { risk, gate, overheated, bull, leverAllowed, target, bias, lowBias };
  }

  function signals(rows, p, mode = 'hybrid') {
    const m = sma(rows.map((x) => x.mc), p.mstr);
    const l = sma(rows.map((x) => x.mc), p.long);
    const u = sma(rows.map((x) => (mode === 'realOnly' && x.synthetic ? null : x.uc)), p.mstu);

    let state = { risk: true, gate: false, overheated: false };
    let holding = null;
    const daily = [];

    for (let i = 0; i < rows.length; i++) {
      const prev =
        i > 0
          ? {
              closePrev: rows[i - 1].mc,
              lowPrev: rows[i - 1].ml == null ? NaN : rows[i - 1].ml,
              uClosePrev: rows[i - 1].uc,
              smaMPrev: m[i - 1] == null ? NaN : m[i - 1],
              smaUPrev: u[i - 1] == null ? NaN : u[i - 1],
              smaLPrev: l[i - 1] == null ? NaN : l[i - 1],
              smaLSlopePrev: i > p.slope && l[i - 1 - p.slope] != null ? l[i - 1 - p.slope] : NaN,
            }
          : {
              closePrev: NaN,
              lowPrev: NaN,
              uClosePrev: NaN,
              smaMPrev: NaN,
              smaUPrev: NaN,
              smaLPrev: NaN,
              smaLSlopePrev: NaN,
            };

      const out = stepDecision(state, prev, { mo: rows[i].mo, uo: rows[i].uo }, p);
      state = { risk: out.risk, gate: out.gate, overheated: out.overheated };

      let isOverheatSwitch = false;
      if (i > 0 && m[i - 1] != null) {
        if (holding == null) {
          holding = out.target;
        } else if (out.target !== holding) {
          if (
            holding === 'MSTU' &&
            out.target === 'MSTR' &&
            p.useOverheat &&
            out.overheated &&
            out.risk &&
            out.bull &&
            out.gate
          ) {
            isOverheatSwitch = true;
          }
          holding = out.target;
        }
      }

      daily.push({
        date: rows[i].date,
        risk: out.risk,
        gate: out.gate,
        overheated: out.overheated,
        bull: out.bull,
        leverAllowed: out.leverAllowed,
        target: out.target,
        bias: out.bias,
        lowBias: out.lowBias,
        isOverheatSwitch,
      });
    }

    return { ma: m, ua: u, la: l, daily };
  }

  function nextDecision(rows, p) {
    const sig = signals(rows, p, 'realOnly');
    const i = rows.length - 1;
    const last = rows[i];
    const cur = sig.daily[i];
    const mth = sig.ma[i];
    const uth = sig.ua[i];
    const lth = sig.la[i];
    const lslope = i >= p.slope ? sig.la[i - p.slope] : null;

    const bull =
      Number.isFinite(lth) &&
      Number.isFinite(lslope) &&
      approxGt(last.mc, lth) &&
      approxGt(lth, lslope);

    const bias = Number.isFinite(mth) && mth > 0 ? (last.mc / mth - 1) * 100 : NaN;
    const lowBias =
      Number.isFinite(mth) && mth > 0 && last.ml != null && Number.isFinite(last.ml)
        ? (last.ml / mth - 1) * 100
        : NaN;
    const effCool = Math.min(p.coolPct, p.overheatPct);
    const overheatPrice = Number.isFinite(mth) ? mth * (1 + p.overheatPct / 100) : NaN;
    const coolPrice = Number.isFinite(mth) ? mth * (1 + effCool / 100) : NaN;

    const baseState = { risk: cur.risk, gate: cur.gate, overheated: cur.overheated };
    const prev = {
      closePrev: last.mc,
      lowPrev: last.ml == null ? NaN : last.ml,
      uClosePrev: last.uc,
      smaMPrev: mth == null ? NaN : mth,
      smaUPrev: uth == null ? NaN : uth,
      smaLPrev: lth == null ? NaN : lth,
      smaLSlopePrev: lslope == null ? NaN : lslope,
    };

    const evaluate = (mo, uo) => {
      const out = stepDecision(baseState, prev, { mo, uo }, p);
      const isOverheatSwitch =
        cur.target === 'MSTU' &&
        out.target === 'MSTR' &&
        p.useOverheat &&
        out.overheated &&
        out.risk &&
        out.bull &&
        out.gate;
      return {
        ...out,
        changed: out.target !== cur.target,
        isOverheatSwitch,
      };
    };

    const combinations = [];
    for (const mHigh of [true, false]) {
      for (const uHigh of [true, false]) {
        const out = evaluate(
          Number.isFinite(mth) ? (mHigh ? mth * 1.01 : mth * 0.99) : NaN,
          Number.isFinite(uth) ? (uHigh ? uth * 1.01 : uth * 0.99) : NaN
        );
        const same = combinations.find((c) => c.target === out.target && c.mHigh === mHigh);
        if (same) {
          same.uRule = '任何開盤價';
          same.isOverheatSwitch = same.isOverheatSwitch || out.isOverheatSwitch;
        } else {
          combinations.push({
            mHigh,
            uRule: Number.isFinite(uth)
              ? (uHigh ? `開盤高於 ${uth.toFixed(2)}` : `開盤不高於 ${uth.toFixed(2)}`)
              : '資料不足',
            ...out,
          });
        }
      }
    }

    let overheatState = 'normal';
    if (!p.useOverheat) overheatState = 'disabled';
    else if (cur.overheated && Number.isFinite(lowBias) && lowBias <= effCool) overheatState = 'locked_ready';
    else if (cur.overheated && (last.ml == null || !Number.isFinite(last.ml))) overheatState = 'locked_missing_low';
    else if (cur.overheated) overheatState = 'locked';
    else if (Number.isFinite(bias) && bias >= p.overheatPct) overheatState = 'trigger_open';

    return {
      date: last.date,
      current: cur.target,
      risk: cur.risk,
      gate: cur.gate,
      overheated: cur.overheated,
      bull,
      mth,
      uth,
      lastMstr: last.mc,
      lastMstrLow: last.ml,
      lastMstu: last.uc,
      bias,
      lowBias,
      overheatPrice,
      coolPrice,
      effCool,
      overheatState,
      combinations,
      evaluate,
    };
  }

  function simulate(rows, sig, start, initMode, cost) {
    const k = rows.findIndex((r) => r.date >= start);
    if (k < 0) throw new Error(`找不到 ${start} 之後的行情資料`);
    let val = 10000;
    let high = val;
    let mdd = 0;
    let hold = initMode === 'MODEL' ? sig.daily[k].target : initMode;
    let trades = 0;
    let overheatSwitches = 0;
    const dates = [rows[k].date];
    const equity = [val];
    const dd = [0];

    for (let i = k + 1; i < rows.length; i++) {
      const r = rows[i];
      const prev = rows[i - 1];
      const d = sig.daily[i];
      const nxt = d.target;

      if (hold === 'MSTR') val *= r.mo / prev.mc;
      else if (hold === 'MSTU') val *= r.uo / prev.uc;

      if (nxt !== hold) {
        if (hold === 'MSTU' && nxt === 'MSTR' && d.overheated && d.risk && d.bull && d.gate && !d.leverAllowed) {
          overheatSwitches++;
        }
        val *= 1 - cost;
        hold = nxt;
        trades++;
      }

      if (hold === 'MSTR') val *= r.mc / r.mo;
      else if (hold === 'MSTU') val *= r.uc / r.uo;

      high = Math.max(high, val);
      const curDd = val / high - 1;
      mdd = Math.min(mdd, curDd);
      dates.push(r.date);
      equity.push(val);
      dd.push(curDd);
    }

    const yrs = Math.max((new Date(dates.at(-1)) - new Date(dates[0])) / 31557600000, 1 / 252);
    return {
      dates,
      equity,
      dd,
      end: val,
      ret: val / 10000 - 1,
      cagr: Math.pow(val / 10000, 1 / yrs) - 1,
      mdd,
      trades,
      overheatSwitches,
    };
  }

  function holdSeries(rows, start, field) {
    const k = rows.findIndex((r) => r.date >= start);
    let val = 10000;
    let high = val;
    let mdd = 0;
    const dates = [rows[k].date];
    const equity = [val];
    const dd = [0];

    for (let i = k + 1; i < rows.length; i++) {
      val *= rows[i][field] / rows[i - 1][field];
      high = Math.max(high, val);
      const curDd = val / high - 1;
      mdd = Math.min(mdd, curDd);
      dates.push(rows[i].date);
      equity.push(val);
      dd.push(curDd);
    }

    const yrs = Math.max((new Date(dates.at(-1)) - new Date(dates[0])) / 31557600000, 1 / 252);
    return {
      dates,
      equity,
      dd,
      end: val,
      ret: val / 10000 - 1,
      cagr: Math.pow(val / 10000, 1 / yrs) - 1,
      mdd,
    };
  }

  function gridScan(rows, p) {
    const out = [];
    for (let m = 16; m <= 28; m += 2) {
      for (let u = 11; u <= 19; u += 2) {
        const q = checkParams({ ...p, mstr: m, mstu: u });
        const h = simulate(rows, signals(rows, q, 'hybrid'), '2022-10-10', 'MSTR', q.cost);
        const r = simulate(rows, signals(rows, q, 'realOnly'), '2024-09-18', 'MSTR', q.cost);
        out.push({
          mstr: m,
          mstu: u,
          hEnd: h.end,
          hMdd: h.mdd,
          rEnd: r.end,
          rMdd: r.mdd,
          current: m === p.mstr && u === p.mstu,
        });
      }
    }
    return out;
  }

  return { DEFAULTS, checkParams, makeRows, stepDecision, signals, nextDecision, simulate, holdSeries, gridScan };
})();
