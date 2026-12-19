(() => {
  const E = window.StrategyEngine;
  const CFG = window.APP_CONFIG || {};
  const SETTINGS_KEY = 'v7_overheat';
  const SQL_ADD_LOW = 'alter table public.market_daily_prices add column if not exists low double precision;';
  const sb =
    window.supabase && CFG.supabaseUrl && CFG.supabaseAnonKey
      ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey)
      : null;

  const $ = (id) => document.getElementById(id);
  const LABEL = {
    CASH: '100% 現金',
    MSTR: '100% MSTR（1 倍）',
    MSTU: '100% MSTU（2 倍）',
  };
  const WINDOWS = {
    hybrid2022: {
      title: '2022 週期含合成 MSTU（2022-10-10 起）',
      desc: '2024-09-18 前的 MSTU 為年化 40% 算術拖累合成序列，用來觀察完整多空循環與過熱降槓桿保護。',
      start: '2022-10-10',
      mode: 'hybrid',
      init: 'MSTR',
    },
    real2024: {
      title: '2024 真實 MSTU（2024-09-18 起）',
      desc: '自 MSTU 上市首日起全段使用真實行情；前段均線尚未滿期時自然先持 1 倍 MSTR。',
      start: '2024-09-18',
      mode: 'realOnly',
      init: 'MSTR',
    },
    track2026: {
      title: '2026 持續追蹤（2026-01-02 起）',
      desc: '用來觀察今年以來的即時追蹤表現與回撤控制，不拿來反推或過擬合參數。',
      start: '2026-01-02',
      mode: 'realOnly',
      init: 'MODEL',
    },
  };

  let seedData = null;
  let cloudData = null;
  let user = null;
  let params = E.checkParams(E.DEFAULTS);
  let activeWin = 'hybrid2022';
  let decision = null;
  let rows = [];
  let cloudSchemaMissingLow = false;

  const fmt$ = (v) =>
    '$' + Math.round(v).toLocaleString('en-US');
  const fmtPct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
  const fmtBias = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` : '—');
  const fmtPrice = (v) => (Number.isFinite(v) ? v.toFixed(2) : '—');

  const validData = (d) =>
    Boolean(d && Array.isArray(d.MSTR) && Array.isArray(d.MSTU) && d.MSTR.length >= 250 && d.MSTU.length >= 30);

  const activeData = () => (validData(cloudData) ? cloudData : seedData);

  const allowedParams = (p) => ({
    mstr: p.mstr,
    mstu: p.mstu,
    long: p.long,
    slope: p.slope,
    useOverheat: p.useOverheat,
    overheatPct: p.overheatPct,
    coolPct: p.coolPct,
  });

  function nextWeekday(dateStr) {
    const d = new Date(dateStr + 'T12:00:00Z');
    do {
      d.setUTCDate(d.getUTCDate() + 1);
    } while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
    return d.toISOString().slice(0, 10);
  }

  function setStatus(msg) {
    $('cloudStatus').textContent = msg;
  }

  function syncOverheatInputs() {
    const on = $('pUseOverheat').checked;
    $('pOverheatPct').disabled = !on;
    $('pCoolPct').disabled = !on;
  }

  function fillParams() {
    $('pMstr').value = params.mstr;
    $('pMstu').value = params.mstu;
    $('pLong').value = params.long;
    $('pSlope').value = params.slope;
    $('pUseOverheat').checked = params.useOverheat;
    $('pOverheatPct').value = params.overheatPct;
    $('pCoolPct').value = params.coolPct;
    syncOverheatInputs();
  }

  function inspectLowCoverage(data) {
    const mstrRows = data?.MSTR || [];
    const seedLowMap = new Map(
      (seedData?.MSTR || [])
        .filter((r) => r.length >= 4 && r[3] != null && Number.isFinite(Number(r[3])))
        .map((r) => [r[0], Number(r[3])])
    );
    const missingAll = [];
    const fixableFromSeed = [];
    const manualMissing = [];
    for (const r of mstrRows) {
      const hasLow = r.length >= 4 && r[3] != null && Number.isFinite(Number(r[3]));
      if (!hasLow) {
        missingAll.push(r[0]);
        if (seedLowMap.has(r[0])) fixableFromSeed.push(r[0]);
        else manualMissing.push(r[0]);
      }
    }
    return { missingAll, fixableFromSeed, manualMissing, seedLowMap };
  }

  function syncCloudUI() {
    $('loginForm').classList.toggle('hidden', Boolean(user));
    $('signedBox').classList.toggle('hidden', !user);
    if (user) {
      $('userEmail').textContent = user.email;
      $('seedBtn').classList.toggle('hidden', validData(cloudData));
      const cov = validData(cloudData) ? inspectLowCoverage(cloudData) : { fixableFromSeed: [] };
      const showBackfill = !cloudSchemaMissingLow && cov.fixableFromSeed.length > 0;
      $('backfillLowBtn').classList.toggle('hidden', !showBackfill);
      if (showBackfill) {
        $('backfillLowBtn').textContent = `補齊雲端 MSTR 歷史最低價（${cov.fixableFromSeed.length} 筆）`;
      }
    }
  }

  async function fetchAll(sym, withLow) {
    const out = [];
    const cols = withLow ? 'trade_date,open,close,low' : 'trade_date,open,close';
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb
        .from('market_daily_prices')
        .select(cols)
        .eq('user_id', user.id)
        .eq('symbol', sym)
        .order('trade_date', { ascending: true })
        .range(from, from + 999);
      if (error) throw error;
      if (!data.length) break;
      if (sym === 'MSTR') {
        data.forEach((r) =>
          out.push([
            r.trade_date,
            Number(r.open),
            Number(r.close),
            withLow && r.low != null ? Number(r.low) : null,
          ])
        );
      } else {
        data.forEach((r) => out.push([r.trade_date, Number(r.open), Number(r.close)]));
      }
      if (data.length < 1000) break;
    }
    return out;
  }

  async function readCloud() {
    if (!sb || !user) return;
    setStatus('正在讀取雲端行情與策略設定...');
    cloudSchemaMissingLow = false;
    try {
      let MSTR;
      let MSTU;
      try {
        [MSTR, MSTU] = await Promise.all([fetchAll('MSTR', true), fetchAll('MSTU', false)]);
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (err?.code === '42703' || msg.toLowerCase().includes('low')) {
          cloudSchemaMissingLow = true;
          [MSTR, MSTU] = await Promise.all([fetchAll('MSTR', false), fetchAll('MSTU', false)]);
        } else {
          throw err;
        }
      }

      cloudData = { MSTR, MSTU };

      const { data: set } = await sb
        .from('strategy_settings')
        .select('value')
        .eq('user_id', user.id)
        .eq('key', SETTINGS_KEY)
        .maybeSingle();
      params = E.checkParams(set?.value || E.DEFAULTS);
      fillParams();

      if (cloudSchemaMissingLow) {
        setStatus('雲端資料表尚未新增 low 欄位，請先至 Supabase SQL Editor 新增欄位');
      } else if (validData(cloudData)) {
        const cov = inspectLowCoverage(cloudData);
        if (cov.missingAll.length > 0) {
          setStatus(
            `已同步雲端資料（最新 ${MSTR.at(-1)[0]}），尚有 ${cov.missingAll.length} 筆 MSTR 缺最低價`
          );
        } else {
          setStatus(`已同步雲端資料（最新 ${MSTR.at(-1)[0]}）`);
        }
      } else {
        setStatus('已登入；雲端尚未初始化，點下方按鈕寫入初始歷史資料');
      }
    } catch (err) {
      setStatus(`讀取雲端失敗：${err.message || err}`);
    }
    syncCloudUI();
    renderAll();
  }

  async function initCloud() {
    if (!sb || !user) return;
    if (cloudSchemaMissingLow) {
      setStatus(`請先在 Supabase SQL Editor 執行：${SQL_ADD_LOW}`);
      return;
    }
    $('seedBtn').disabled = true;
    setStatus('正在比對並補齊雲端初始資料（只補缺漏，不覆蓋已存紀錄）...');
    try {
      const existing = new Set([
        ...(cloudData?.MSTR || []).map((r) => `MSTR|${r[0]}`),
        ...(cloudData?.MSTU || []).map((r) => `MSTU|${r[0]}`),
      ]);
      const payload = [
        ...seedData.MSTR.filter((r) => !existing.has(`MSTR|${r[0]}`)).map((r) => ({
          user_id: user.id,
          symbol: 'MSTR',
          trade_date: r[0],
          open: r[1],
          close: r[2],
          low: r[3] ?? null,
        })),
        ...seedData.MSTU.filter((r) => !existing.has(`MSTU|${r[0]}`)).map((r) => ({
          user_id: user.id,
          symbol: 'MSTU',
          trade_date: r[0],
          open: r[1],
          close: r[2],
        })),
      ];
      for (let i = 0; i < payload.length; i += 400) {
        const { error } = await sb
          .from('market_daily_prices')
          .upsert(payload.slice(i, i + 400), {
            onConflict: 'user_id,symbol,trade_date',
            ignoreDuplicates: true,
          });
        if (error) throw error;
      }
      const { error: setErr } = await sb
        .from('strategy_settings')
        .upsert(
          { user_id: user.id, key: SETTINGS_KEY, value: allowedParams(params) },
          { onConflict: 'user_id,key' }
        );
      if (setErr) throw setErr;
      await readCloud();
    } catch (err) {
      setStatus(`初始化失敗：${err.message || err}`);
    } finally {
      $('seedBtn').disabled = false;
    }
  }

  async function backfillCloudLow() {
    if (!sb || !user || !validData(cloudData)) return;
    if (cloudSchemaMissingLow) {
      setStatus(`請先在 Supabase SQL Editor 執行：${SQL_ADD_LOW}`);
      return;
    }
    const cov = inspectLowCoverage(cloudData);
    if (!cov.fixableFromSeed.length) return;
    $('backfillLowBtn').disabled = true;
    setStatus(`正在補齊 ${cov.fixableFromSeed.length} 筆歷史 MSTR 最低價（保留既有開收盤價）...`);
    try {
      const fixSet = new Set(cov.fixableFromSeed);
      const payload = cloudData.MSTR.filter((r) => fixSet.has(r[0])).map((r) => ({
        user_id: user.id,
        symbol: 'MSTR',
        trade_date: r[0],
        open: r[1],
        close: r[2],
        low: cov.seedLowMap.get(r[0]),
      }));
      for (let i = 0; i < payload.length; i += 400) {
        const { error } = await sb
          .from('market_daily_prices')
          .upsert(payload.slice(i, i + 400), { onConflict: 'user_id,symbol,trade_date' });
        if (error) throw error;
      }
      await readCloud();
    } catch (err) {
      setStatus(`補齊歷史最低價失敗：${err.message || err}`);
    } finally {
      $('backfillLowBtn').disabled = false;
    }
  }

  function prefillDatePrices(dateStr) {
    if (!validData(cloudData)) return;
    const m = cloudData.MSTR.find((r) => r[0] === dateStr);
    const u = cloudData.MSTU.find((r) => r[0] === dateStr);
    if (m && u) {
      $('mOpen').value = m[1];
      $('mLow').value = m[3] != null ? m[3] : '';
      $('mClose').value = m[2];
      $('uOpen').value = u[1];
      $('uClose').value = u[2];
      $('priceStatus').textContent = `已帶入 ${dateStr} 雲端既有資料，補填或修正後按「儲存並更新」即可。`;
    }
  }

  async function savePrice(ev) {
    ev.preventDefault();
    if (!sb || !user) {
      $('priceStatus').textContent = '請先展開右上角「雲端設定」登入後再寫入。';
      return;
    }
    if (cloudSchemaMissingLow) {
      $('priceStatus').textContent = `請先在 Supabase SQL Editor 執行：${SQL_ADD_LOW}`;
      return;
    }

    const date = $('pDate').value;
    const vals = ['mOpen', 'mLow', 'mClose', 'uOpen', 'uClose'].map((id) => Number($(id).value));
    if (!date || vals.some((v) => !Number.isFinite(v) || v <= 0)) {
      $('priceStatus').textContent = '請填入有效日期與 5 個正數價格（含 MSTR 最低價）。';
      return;
    }
    const [mOpen, mLow, mClose, uOpen, uClose] = vals;
    if (mLow > Math.min(mOpen, mClose) + 1e-6) {
      $('priceStatus').textContent = 'MSTR 最低價不可高於開盤價或收盤價，請檢查是否填反。';
      return;
    }

    const last = cloudData?.MSTR?.at(-1)?.[0];
    const existsInCloud = Boolean(cloudData?.MSTR?.some((r) => r[0] === date));
    if (last && date < last && !existsInCloud) {
      $('priceStatus').textContent = `日期 ${date} 不在既有紀錄中且早於最新日期 ${last}；僅允許新增最新交易日或更新既有日期。`;
      return;
    }

    $('priceStatus').textContent = '正在儲存到雲端...';
    try {
      const { error } = await sb.from('market_daily_prices').upsert(
        [
          { user_id: user.id, symbol: 'MSTR', trade_date: date, open: mOpen, close: mClose, low: mLow },
          { user_id: user.id, symbol: 'MSTU', trade_date: date, open: uOpen, close: uClose },
        ],
        { onConflict: 'user_id,symbol,trade_date' }
      );
      if (error) throw error;
      ['mOpen', 'mLow', 'mClose', 'uOpen', 'uClose'].forEach((id) => ($(id).value = ''));
      $('priceStatus').textContent = `已儲存 ${date}（含 MSTR 最低價）並同步重新計算。`;
      await readCloud();
    } catch (err) {
      $('priceStatus').textContent = `儲存失敗：${err.message || err}`;
    }
  }

  async function saveParams(ev) {
    ev.preventDefault();
    params = E.checkParams({
      mstr: $('pMstr').value,
      mstu: $('pMstu').value,
      long: $('pLong').value,
      slope: $('pSlope').value,
      useOverheat: $('pUseOverheat').checked,
      overheatPct: $('pOverheatPct').value,
      coolPct: $('pCoolPct').value,
    });
    fillParams();
    renderAll();

    if (sb && user) {
      const { error } = await sb
        .from('strategy_settings')
        .upsert(
          { user_id: user.id, key: SETTINGS_KEY, value: allowedParams(params) },
          { onConflict: 'user_id,key' }
        );
      $('paramStatus').textContent = error
        ? `已在目前頁面套用，但雲端儲存失敗：${error.message}`
        : '已套用並儲存到雲端（v7 專屬設定）。';
    } else {
      $('paramStatus').textContent = '已在目前頁面套用（登入雲端即可永久同步）。';
    }
  }

  function renderLowWarning() {
    const box = $('lowWarnBanner');
    const chips = $('missingLowChips');
    const data = activeData();
    const cov = inspectLowCoverage(data);

    if (cloudSchemaMissingLow) {
      box.classList.remove('hidden');
      box.innerHTML = `<strong>Supabase 尚未新增 low 欄位：</strong>請先至 Supabase SQL Editor 執行 <code>${SQL_ADD_LOW}</code> 後重新整理，才能儲存與計算 MSTR 最低價回踩冷卻。`;
      chips.classList.add('hidden');
      chips.innerHTML = '';
      return;
    }

    if (cov.missingAll.length > 0) {
      box.classList.remove('hidden');
      const parts = [];
      if (cov.fixableFromSeed.length > 0) {
        parts.push(`有 ${cov.fixableFromSeed.length} 筆歷史資料可展開右上角「雲端設定」一鍵補齊`);
      }
      if (cov.manualMissing.length > 0) {
        parts.push(`有 ${cov.manualMissing.length} 筆近期自填日期缺 MSTR 最低價（可在下方表單點擊日期快速補填）`);
      }
      box.innerHTML = `<strong>提醒（過熱冷卻解鎖需使用 MSTR 每日最低價）：</strong>${parts.join('；')}。未補齊前不會誤判解鎖，但可能延後解鎖時點。`;
    } else {
      box.classList.add('hidden');
      box.textContent = '';
    }

    if (validData(cloudData) && cov.manualMissing.length > 0) {
      chips.classList.remove('hidden');
      chips.innerHTML =
        `<span class="muted">點擊快速補填 MSTR 最低價：</span>` +
        cov.manualMissing
          .slice(-15)
          .map((d) => `<button type="button" class="chip-btn" data-fill-date="${d}">${d}</button>`)
          .join('');
    } else {
      chips.classList.add('hidden');
      chips.innerHTML = '';
    }
  }

  function renderOverheatBanner(d) {
    const pill = $('overheatStatusPill');
    const meta = $('overheatMeta');
    pill.className = 'oh-pill';

    if (d.overheatState === 'disabled') {
      pill.classList.add('oh-off');
      pill.textContent = '過熱控管：已關閉';
      meta.textContent = '目前採純原版 2x 規則，不依乖離率降槓桿。';
    } else if (d.overheatState === 'trigger_open') {
      pill.classList.add('oh-warn');
      pill.textContent = `過熱警戒觸發（昨收乖離 ${fmtBias(d.bias)} ≥ +${params.overheatPct}%）`;
      meta.textContent = '只要今日開盤維持多頭（非轉現金），將自動鎖定 2x 槓桿並降回 100% MSTR (1x)。';
    } else if (d.overheatState === 'locked_ready') {
      pill.classList.add('oh-ready');
      pill.textContent = `已回踩冷卻線（昨低乖離 ${fmtBias(d.lowBias)} ≤ +${d.effCool}%）`;
      meta.textContent = `昨日盤中已回踩至 ${fmtPrice(d.coolPrice)} 內；今日 MSTR 開盤高於 ${fmtPrice(d.mth)} 即解鎖 2x（仍須同時符合 200MA 與 MSTU ${params.mstu}MA）。`;
    } else if (d.overheatState === 'locked_missing_low') {
      pill.classList.add('oh-warn');
      pill.textContent = '過熱鎖定中（缺少昨日 MSTR 最低價）';
      meta.textContent = '無法確認昨日是否已回踩冷卻線，請先補填昨日 MSTR 最低價。';
    } else if (d.overheatState === 'locked') {
      pill.classList.add('oh-warn');
      pill.textContent = '過熱降槓桿鎖定中（限制最高 1x MSTR）';
      meta.textContent = `須等昨日 MSTR 盤中最低價回落至 ${fmtPrice(d.coolPrice)}（乖離 ≤ +${d.effCool}%）且隔日開盤站上 ${fmtPrice(d.mth)}，或先轉現金才解鎖。`;
    } else {
      pill.classList.add('oh-ok');
      pill.textContent = `過熱狀態：正常（昨收乖離 ${fmtBias(d.bias)}）`;
      meta.textContent = `收盤觸及 +${params.overheatPct}%（約 ${fmtPrice(d.overheatPrice)}）以上才會啟動隔日開盤自動降槓桿。`;
    }
  }

  function renderDaily() {
    decision = E.nextDecision(rows, params);
    const d = decision;

    $('sourcePill').textContent = validData(cloudData)
      ? `雲端資料 · 最新收盤 ${d.date}`
      : `內建歷史 · 最新收盤 ${d.date}`;

    renderLowWarning();

    $('currentPos').textContent = LABEL[d.current];
    $('currentPos').className = `big-pos pos-${d.current.toLowerCase()}`;
    $('currentMeta').textContent =
      `參數：MSTR ${params.mstr}MA / MSTU ${params.mstu}MA / 長期 ${params.long}MA（${params.slope}日斜率）｜` +
      `過熱控管：${params.useOverheat ? `開啟（+${params.overheatPct}% 觸發 / +${d.effCool}% 回踩解鎖）` : '關閉'}｜` +
      `大趨勢：${d.bull ? '符合牛市（允許 2x）' : '未達牛市（上限 1x）'}`;

    renderOverheatBanner(d);

    $('mstrTh').textContent = fmtPrice(d.mth);
    $('mstrClose').textContent = `昨日收盤 ${fmtPrice(d.lastMstr)}｜昨日最低 ${fmtPrice(d.lastMstrLow)}`;
    $('mstuTh').textContent = fmtPrice(d.uth);
    $('mstuClose').textContent = `昨日收盤 ${fmtPrice(d.lastMstu)}`;

    if (params.useOverheat) {
      $('biasInfo').textContent = d.overheated
        ? `冷卻 ≤ ${fmtPrice(d.coolPrice)}`
        : `警戒 ≥ ${fmtPrice(d.overheatPrice)}`;
      $('biasDetail').textContent = `昨收乖離 ${fmtBias(d.bias)}｜昨低乖離 ${fmtBias(d.lowBias)}`;
    } else {
      $('biasInfo').textContent = '已關閉';
      $('biasDetail').textContent = `昨收乖離 ${fmtBias(d.bias)}（僅供參考）`;
    }

    $('caseGrid').innerHTML = d.combinations
      .map((c) => {
        let actText;
        let extraClass = '';
        if (c.isOverheatSwitch) {
          actText = `過熱降槓桿（2x → 1x）：開盤賣出 MSTU，換回 ${LABEL[c.target]}`;
          extraClass = ' overheat';
        } else if (c.changed) {
          actText = `需要換倉：改成 ${LABEL[c.target]}`;
        } else {
          actText = `維持不動：繼續持有 ${LABEL[c.target]}`;
        }
        return `<div class="case-card ${c.changed ? 'change' : 'hold'}${extraClass}">
          <div class="case-cond">若 MSTR ${c.mHigh ? `開盤高於 ${fmtPrice(d.mth)}` : `開盤不高於 ${fmtPrice(d.mth)}`}，且 MSTU ${c.uRule}</div>
          <div class="case-act">${actText}</div>
        </div>`;
      })
      .join('');

    $('priceHint').textContent = validData(cloudData)
      ? `目前雲端最新日期為 ${d.date}；新增下一交易日或點選上方缺漏日期即可補填 MSTR 最低價。`
      : '目前顯示內建歷史資料；登入右上角雲端設定後即可每天寫入最新開收盤與最低價。';
    if (!$('pDate').value) $('pDate').value = nextWeekday(d.date);
    $('quickOut').textContent = '';
  }

  function quick(ev) {
    ev.preventDefault();
    const mo = Number($('qMstr').value);
    const uo = Number($('qMstu').value);
    if (!Number.isFinite(mo) || mo <= 0 || !Number.isFinite(uo) || uo <= 0) {
      $('quickOut').textContent = '請輸入大於 0 的 MSTR 與 MSTU 今日開盤價。';
      return;
    }
    const out = decision.evaluate(mo, uo);
    if (out.isOverheatSwitch) {
      $('quickOut').textContent =
        `過熱降槓桿觸發（昨收乖離 ${fmtBias(out.bias)}）：請於開盤賣出 MSTU，換回 ${LABEL[out.target]}。`;
    } else if (out.changed) {
      $('quickOut').textContent = `需要換倉：請於開盤將部位由 ${LABEL[decision.current]} 調整為 ${LABEL[out.target]}。`;
    } else {
      const lockNote =
        params.useOverheat && out.overheated ? '（目前仍處於過熱降槓桿鎖定狀態）' : '';
      $('quickOut').textContent = `維持不動：繼續持有 ${LABEL[out.target]}${lockNote}。`;
    }
  }

  function svgLineChart(el, dates, series, opts) {
    const W = 760;
    const H = 250;
    const P = { l: 64, r: 16, t: 16, b: 30 };
    const iw = W - P.l - P.r;
    const ih = H - P.t - P.b;
    const all = series.flatMap((s) => s.values);
    const min = opts.min ?? Math.min(...all);
    const max = opts.max ?? Math.max(...all);
    const toY = (v) =>
      opts.log
        ? P.t + ih * (1 - (Math.log10(Math.max(v, 1)) - Math.log10(Math.max(min, 1))) / Math.max(Math.log10(max) - Math.log10(min), 0.01))
        : P.t + ih * (1 - (v - min) / Math.max(max - min, 0.0001));
    const toX = (i) => P.l + (iw * i) / Math.max(dates.length - 1, 1);

    const ticks = 4;
    const grid = [];
    for (let t = 0; t <= ticks; t++) {
      const frac = t / ticks;
      const val = opts.log
        ? Math.pow(10, Math.log10(min) + frac * (Math.log10(max) - Math.log10(min)))
        : min + frac * (max - min);
      const y = toY(val);
      grid.push(
        `<line x1="${P.l}" y1="${y}" x2="${W - P.r}" y2="${y}" stroke="#e2e8f0"/><text x="${P.l - 8}" y="${y + 4}" text-anchor="end" fill="#64748b" font-size="11">${opts.fmt(val)}</text>`
      );
    }

    const xMarks = [0, Math.floor(dates.length / 2), dates.length - 1]
      .map(
        (i) =>
          `<text x="${toX(i)}" y="${H - 8}" text-anchor="middle" fill="#64748b" font-size="11">${dates[i]}</text>`
      )
      .join('');

    const paths = series
      .map(
        (s) =>
          `<path fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" d="${s.values
            .map((v, i) => `${i ? 'L' : 'M'}${toX(i).toFixed(1)},${toY(v).toFixed(1)}`)
            .join('')}"/>`
      )
      .join('');

    const legend = series
      .map((s) => `<span><i style="background:${s.color}"></i>${s.name}</span>`)
      .join('');

    el.innerHTML = `<div class="legend">${legend}</div><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid.join('')}${paths}${xMarks}</svg>`;
  }

  function renderStudy() {
    const w = WINDOWS[activeWin];
    $('winTitle').textContent = w.title;
    $('winDesc').textContent = w.desc;

    const sig = E.signals(rows, params, w.mode);
    const strat = E.simulate(rows, sig, w.start, w.init, params.cost);
    const mstr = E.holdSeries(rows, w.start, 'mc');
    const mstu = E.holdSeries(rows, w.start, 'uc');

    $('studyMetrics').innerHTML = `<table><thead><tr><th>項目</th><th>目前策略</th><th>持有 MSTR</th><th>持有 MSTU</th></tr></thead><tbody>
      <tr><td>期末淨值（$10,000 起）</td><td><strong>${fmt$(strat.end)}</strong></td><td>${fmt$(mstr.end)}</td><td>${fmt$(mstu.end)}</td></tr>
      <tr><td>累積報酬</td><td>${fmtPct(strat.ret)}</td><td>${fmtPct(mstr.ret)}</td><td>${fmtPct(mstu.ret)}</td></tr>
      <tr><td>年化報酬（CAGR）</td><td>${fmtPct(strat.cagr)}</td><td>${fmtPct(mstr.cagr)}</td><td>${fmtPct(mstu.cagr)}</td></tr>
      <tr><td>最大回撤（MDD）</td><td>${fmtPct(strat.mdd)}</td><td>${fmtPct(mstr.mdd)}</td><td>${fmtPct(mstu.mdd)}</td></tr>
      <tr><td>策略換倉次數</td><td colspan="3">${strat.trades} 次（含過熱自動降槓桿 ${strat.overheatSwitches} 次，每次完整換倉已扣 0.35% 摩擦成本）</td></tr>
    </tbody></table>`;

    svgLineChart(
      $('curveChart'),
      strat.dates,
      [
        { name: '目前策略', color: '#0f766e', width: 2.5, values: strat.equity },
        { name: '持有 MSTR', color: '#2563eb', values: mstr.equity },
        { name: '持有 MSTU', color: '#94a3b8', values: mstu.equity },
      ],
      { log: true, fmt: fmt$ }
    );

    svgLineChart(
      $('mddChart'),
      strat.dates,
      [
        { name: '目前策略', color: '#0f766e', width: 2.5, values: strat.dd },
        { name: '持有 MSTR', color: '#2563eb', values: mstr.dd },
        { name: '持有 MSTU', color: '#94a3b8', values: mstu.dd },
      ],
      { min: -1, max: 0, fmt: (v) => `${Math.round(v * 100)}%` }
    );

    const grid = E.gridScan(rows, params);
    const ms = [...new Set(grid.map((g) => g.mstr))];
    const us = [...new Set(grid.map((g) => g.mstu))];
    const cell = (m, u) => grid.find((g) => g.mstr === m && g.mstu === u);
    $('gridTable').innerHTML = `<table><thead><tr><th>MSTR \\ MSTU</th>${us
      .map((u) => `<th>${u}</th>`)
      .join('')}</tr></thead><tbody>${ms
      .map(
        (m) =>
          `<tr><th>${m}</th>${us
            .map((u) => {
              const c = cell(m, u);
              return `<td class="${c.current ? 'cur' : ''}"><div>${fmt$(c.hEnd)}</div><small>真實 ${fmt$(c.rEnd)} / MDD ${fmtPct(c.rMdd)}</small></td>`;
            })
            .join('')}</tr>`
      )
      .join('')}</tbody></table>`;
  }

  function renderAll() {
    rows = E.makeRows(activeData(), params.drag);
    renderDaily();
    renderStudy();
  }

  function wire() {
    document.querySelectorAll('.tab').forEach((btn) =>
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
        $('dailyPage').classList.toggle('hidden', btn.dataset.page !== 'daily');
        $('studyPage').classList.toggle('hidden', btn.dataset.page !== 'study');
      })
    );

    $('cloudToggle').addEventListener('click', () => $('cloudPanel').classList.toggle('hidden'));
    $('quickForm').addEventListener('submit', quick);
    $('priceForm').addEventListener('submit', savePrice);
    $('paramForm').addEventListener('submit', saveParams);
    $('pUseOverheat').addEventListener('change', syncOverheatInputs);

    $('pDate').addEventListener('change', (ev) => prefillDatePrices(ev.target.value));
    $('missingLowChips').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-fill-date]');
      if (!btn) return;
      const d = btn.dataset.fillDate;
      $('pDate').value = d;
      prefillDatePrices(d);
      $('mLow').focus();
    });

    $('resetBtn').addEventListener('click', () => {
      params = E.checkParams(E.DEFAULTS);
      fillParams();
      renderAll();
      $('paramStatus').textContent = '已恢復預設參數（20 / 17 / 200 / 20，過熱 +50% / 冷卻 0%）；按「套用並儲存」可寫入雲端。';
    });

    $('windowTabs').addEventListener('click', (ev) => {
      const b = ev.target.closest('.seg');
      if (!b) return;
      activeWin = b.dataset.win;
      document.querySelectorAll('.seg').forEach((x) => x.classList.toggle('active', x === b));
      renderStudy();
    });

    $('loginForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!sb) {
        setStatus('未設定 Supabase 連線資訊。');
        return;
      }
      setStatus('登入中...');
      const { error } = await sb.auth.signInWithPassword({
        email: $('email').value.trim(),
        password: $('password').value,
      });
      if (error) setStatus(`登入失敗：${error.message}`);
    });

    $('logoutBtn').addEventListener('click', async () => {
      if (sb) await sb.auth.signOut();
      cloudData = null;
      cloudSchemaMissingLow = false;
      user = null;
      params = E.checkParams(E.DEFAULTS);
      fillParams();
      syncCloudUI();
      setStatus('已登出，改回顯示內建歷史資料。');
      renderAll();
    });

    $('seedBtn').addEventListener('click', initCloud);
    $('backfillLowBtn').addEventListener('click', backfillCloudLow);
  }

  async function boot() {
    wire();
    fillParams();
    seedData = await fetch('./seed_prices.json', { cache: 'no-store' }).then((r) => r.json());
    renderAll();

    if (!sb) {
      setStatus('目前使用內建歷史資料（未設定雲端）。');
      return;
    }

    const { data } = await sb.auth.getSession();
    user = data?.session?.user || null;
    syncCloudUI();
    if (user) await readCloud();
    else setStatus('尚未登入雲端，目前顯示內建歷史資料。');

    sb.auth.onAuthStateChange(async (_ev, sess) => {
      user = sess?.user || null;
      syncCloudUI();
      if (user) await readCloud();
    });
  }

  boot().catch((err) => {
    $('currentPos').textContent = '載入失敗';
    $('currentMeta').textContent = String(err.message || err);
  });
})();
