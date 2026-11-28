// Планировщик маршрута: ключевые точки на карте → нитка по тропам или напрямую, ночёвки делят её на дни.
// Перевалы и вершины каталога видны на карте — нажми, и маршрут пройдёт через них. Км, набор и сброс — по рельефу, сразу.
// В поход уходит по «Готово»: куски по дням, ночёвки, перевалы. Черновик живёт в браузере, пока не нажато «Готово».

export function createPlanner(ctx) {
  const { L, getMap, api, toast, esc, confirmBox, sym } = ctx;
  let P = null;
  const RC = new Map();      // отрезок «по тропе» → путь (кэш: точки не двигались — заново не ищем)
  let inflight = 0; const queue = [];
  const KIND = { via: 'точка', camp: 'ночёвка', pass: 'перевал', peak: 'вершина' };
  // темп: множитель времени и сколько часов хода в день — в норме
  const PACE = { calm: { k: 1.3, lim: 5, t: 'спокойно', who: 'дети, новички, тяжёлые рюкзаки' }, norm: { k: 1, lim: 7, t: 'обычно', who: 'схоженная группа с рюкзаками' }, fast: { k: 0.83, lim: 9, t: 'быстро', who: 'спортивная группа' } };
  const ll = q => [q.lat, q.lon];
  const geo = (a, b) => L.latLng(a).distanceTo(L.latLng(b));
  const kmTxt = m => (m / 1000).toFixed(m < 10000 ? 2 : 1).replace('.', ',');
  const pl = (n, a, b, c) => { n = Math.abs(n) % 100; const x = n % 10; return n > 10 && n < 15 ? c : x === 1 ? a : x >= 2 && x <= 4 ? b : c; };
  const touch = () => matchMedia('(pointer: coarse)').matches;
  const draftKey = () => 'nitkaPlan:' + ctx.pid();

  // ---------------------------------------------------------------- открыть / закрыть
  async function open() {
    const pr = ctx.proj(), map = getMap(); if (!map) return;
    RC.clear();
    let pts = [], def = 'trail', fromDraft = false;
    // точность точек: тропа ближе этого — нитка остаётся на ней. Нарисованное раньше — как было (точно), новое — последний выбор
    let tol = pr.plan && pr.plan.pts ? (+pr.plan.tol || 0) : (() => { try { return localStorage.nitkaTol != null ? +localStorage.nitkaTol : 100; } catch (e) { return 100; } })();
    if (pr.plan && pr.plan.pts) {
      pts = pr.plan.pts.map(p => ({ ...p })); def = (pts[0] && pts[0].mode) || 'trail';
      (pr.plan.legs || []).forEach((g, i) => { const a = pts[i], b = pts[i + 1]; if (a && b && g.mode !== 'line' && g.pts && g.pts.length > 1) RC.set(lkey(a, b, g.mode, tol), { pts: g.pts, ok: g.ok !== false, used: g.mode }); });
    }
    // черновик: на сервере (с любого устройства) и в этом браузере — берём свежее
    let local = null; try { local = JSON.parse(localStorage[draftKey()] || 'null'); } catch (e) { local = null; }
    let server = null; try { server = (await api('GET', `/api/projects/${ctx.pid()}/plan-draft`, undefined, false, 'Открываю маршрут…')).draft; } catch (e) { server = null; }
    const draft = [local, server].filter(d => d && Array.isArray(d.pts)).sort((x, y) => (y.t || 0) - (x.t || 0))[0] || null;
    if (draft && JSON.stringify(draft.pts) !== JSON.stringify(pts)) { pts = draft.pts; def = draft.def || def; if (draft.tol != null) tol = +draft.tol; fromDraft = true; (draft.rc || []).forEach(([k, v]) => RC.set(k, v)); }
    P = { pts, def, tol, undo: [], redo: [], sel: null, prof: null, profKey: '', layer: L.layerGroup().addTo(map), catLayer: L.layerGroup().addTo(map), genLayer: L.layerGroup().addTo(map), hover: null, tab: 'draw', gen: null,
      cat: new Map(), catBoxes: [], camps: new Map(), campBoxes: [], init: JSON.stringify(pr.plan ? pr.plan.pts : []), fromDraft,
      hasDraft: fromDraft, savedAt: fromDraft ? draft.t : 0, saveErr: false, sugg: [], dayRows: [], campTool: false,
      auto: { on: !!(fromDraft && draft.auto && draft.auto.on), days: (fromDraft && draft.auto && +draft.auto.days) || null, pace: (() => { try { return PACE[localStorage.nitkaPace] ? localStorage.nitkaPace : 'norm'; } catch (e) { return 'norm'; } })() } };
    map.on('moveend', loadCat); document.addEventListener('keydown', onKey); document.addEventListener('click', onClick, true); document.addEventListener('change', onChange, true); document.addEventListener('submit', onSubmit, true);
    const fit = pts.length ? pts.map(ll) : pr.pieces.filter(p => p.role !== 'skip').flatMap(p => p.pts.map(q => [q[0], q[1]]));
    if (fit.length) map.fitBounds(L.latLngBounds(fit).pad(0.15), { maxZoom: 14 });
    if (fromDraft) toast('Продолжаю черновик маршрута — в поход он попадёт по «Готово»');
    render(); loadCat(); schedProfile();
  }
  function close() {
    if (!P) return; const map = getMap();
    if (draftT) { clearTimeout(draftT); draftT = 0; if (!P.noSave) sendDraft(); }      // не дождались паузы — отправляем сейчас
    const keep = P.hasDraft && !P.noSave;
    map && map.off('moveend', loadCat); document.removeEventListener('keydown', onKey); document.removeEventListener('click', onClick, true); document.removeEventListener('change', onChange, true); document.removeEventListener('submit', onSubmit, true);
    P.layer.remove(); P.catLayer.remove(); P.genLayer.remove(); P.gside && P.gside.remove(); P.hover && P.hover.remove(); P = null; ctx.onClose(keep);
  }
  function cancel() {      // ничего не теряется: черновик остаётся, продолжить — с шага «Треки»
    const kept = P.hasDraft;
    close();
    if (kept) toast('Черновик маршрута сохранён — «Продолжить черновик» на шаге «Треки», с любого устройства');
  }
  async function done() {
    if (P.pts.length < 2) return toast('Поставь хотя бы две точки — старт и финиш', true);
    if (P.auto.on && (!P.prof || P.prof.stale)) return toast('Секунду — пересчитываю дни и ночёвки', true);
    if (P.auto.on && P.sugg.length) { snap(); insertCamps(P.sugg); P.sugg = []; P.prof = { ...P.prof, stale: true }; render(); schedProfile(); }      // предложенные ночёвки — в поход
    const legs = P.pts.slice(0, -1).map((_, i) => legOf(i));
    if (legs.some(g => g.busy)) return toast('Секунду — ещё ищу тропы на некоторых отрезках', true);
    try {
      clearTimeout(draftT); draftT = 0;
      const r = await api('POST', `/api/projects/${ctx.pid()}/plan`, { plan: { pts: P.pts, tol: P.tol, legs: legs.map(g => ({ pts: g.pts, ok: g.ok })) } }, false, 'Переношу маршрут в поход…');
      toast(r.msg, !r.ok); if (!r.ok) return;
      try { delete localStorage[draftKey()]; } catch (e) { /* ок */ }      // черновик стал маршрутом (на сервере он стёрт там же)
      P.noSave = true; P.hasDraft = false;
      const done_ = ctx.onDone; close(); done_(r);
    } catch (e) { toast(e.message, true); }
  }

  // ---------------------------------------------------------------- точки и отрезки
  const lkey = (a, b, mode, tol) => `${mode}|${mode === 'trail' ? tol || 0 : 0}|${(+a.lat).toFixed(5)},${(+a.lon).toFixed(5)}|${(+b.lat).toFixed(5)},${(+b.lon).toFixed(5)}`;
  function legOf(i) {
    const a = P.pts[i], b = P.pts[i + 1], mode = a.mode || P.def, line = [ll(a), ll(b)];
    if (mode === 'line') return { mode, pts: line, ok: true };
    const k = lkey(a, b, mode, P.tol), c = RC.get(k);
    if (c && c !== 'busy') return { mode, pts: withEnds(c.pts, a, b, mode === 'trail' ? P.tol : 0), ok: c.ok, msg: c.msg, used: c.used, deg: c.deg };
    if (!c) fetchLeg(k, a, b, mode);
    return { mode, pts: line, ok: true, busy: true };
  }
  // тропа начинается не точно в точке маршрута: подход от точки к тропе и сход с неё — часть пути
  function withEnds(pts, a, b, tol = 0) {      // точка «примерно» (tol): тропа рядом — к самой точке не сворачиваем
    const out = pts.map(q => [q[0], q[1]]);
    const d0 = geo(out[0], ll(a)), d1 = geo(out[out.length - 1], ll(b));
    if (d0 <= tol) { /* остаёмся на тропе */ } else if (d0 > 5) out.unshift(ll(a)); else out[0] = ll(a);
    if (d1 <= tol) { /* остаёмся на тропе */ } else if (d1 > 5) out.push(ll(b)); else out[out.length - 1] = ll(b);
    return out;
  }
  function fetchLeg(k, a, b, mode) { RC.set(k, 'busy'); queue.push([k, a, b, mode, P.tol || 0]); pump(); }
  async function pump() {
    while (inflight < 3 && queue.length) {
      const [k, a, b, mode, tol] = queue.shift(); inflight++;
      (async () => {
        let v;
        try {
          const r = await api('GET', `/api/projects/${ctx.pid()}/route?a=${a.lat},${a.lon}&b=${b.lat},${b.lon}&${mode === 'terrain' ? 'mode=terrain' : `full=1&tol=${tol}`}`, undefined, false, false);
          v = r.pts && r.pts.length > 1 ? { pts: r.pts, ok: mode === 'terrain' ? true : r.ok, used: r.used, deg: r.maxdeg, retry: !!r.busy, msg: r.ok ? '' : r.busy ? r.msg : (mode === 'terrain' ? 'рельеф не посчитался — прямая' : 'тропы нет — по рельефу') }
            : { pts: [ll(a), ll(b)], ok: false, msg: 'не нашёл пути — прямая' };
          if (v.retry) setTimeout(() => { if (P && RC.get(k) === v) { RC.delete(k); render(); } }, 20000);      // сервис троп был занят — спросим ещё
        } catch (e) { v = { pts: [ll(a), ll(b)], ok: false, msg: /далеко/.test(e.message) ? 'далеко — поставь точку посередине' : 'не нашёл пути — прямая' }; }
        RC.set(k, v); inflight--;
        if (P) { render(); schedProfile(); if (P.hasDraft) keepDraft(); }
        pump();
      })();
    }
  }
  const snap = () => { P.undo.push(JSON.stringify(P.pts)); if (P.undo.length > 150) P.undo.shift(); P.redo = []; };
  function changed() { P.midNote = null; P.prof = P.prof && { ...P.prof, stale: true }; render(); schedProfile(); keepDraft(); }
  let draftT = 0;
  const draftData = () => ({ pts: P.pts, def: P.def, tol: P.tol, auto: { on: P.auto.on, days: P.auto.days }, t: Date.now(), rc: [...RC].filter(([, v]) => v !== 'busy' && !v.retry).slice(-300) });
  function keepDraft() {
    if (!P || P.noSave) return;
    if (!P.hasDraft && JSON.stringify(P.pts) === P.init) return;      // ничего не меняли — черновика нет
    P.hasDraft = true;
    try { localStorage[draftKey()] = JSON.stringify(draftData()); } catch (e) { /* место кончилось — есть сервер */ }
    clearTimeout(draftT); draftT = setTimeout(() => { draftT = 0; sendDraft(); }, 1500);
    draftNote('сохраняю черновик…');
  }
  async function sendDraft() {
    if (!P || P.noSave) return; const pid = ctx.pid(), d = draftData();
    try { await api('PUT', `/api/projects/${pid}/plan-draft`, { draft: d }, false, false); if (P) { P.savedAt = d.t; P.saveErr = false; draftNote(); } }
    catch (e) { if (P) { P.saveErr = true; draftNote(); } }
  }
  function draftText() {
    if (!P.hasDraft) return '';
    if (P.saveErr) return 'черновик есть только в этом браузере — сервер не ответил';
    if (!P.savedAt) return 'сохраняю черновик…';
    const d = new Date(P.savedAt); return `черновик сохранён · ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function draftNote(t) { const el = document.querySelector('#panel .pldraft'); if (el) el.textContent = t || draftText(); }
  function addPoint(q, at) {
    snap(); const p = { lat: +(+q.lat).toFixed(6), lon: +(+(q.lon ?? q.lng)).toFixed(6), kind: q.kind || 'via', name: q.name || '', h: q.h ?? null, grade: q.grade || null, ref: q.ref || null, mode: q.mode || P.def };
    if (at == null) P.pts.push(p); else P.pts.splice(at, 0, p);
    P.sel = at == null ? P.pts.length - 1 : at; changed();
  }
  function addCat(c) {      // перевал или вершина каталога — в самое подходящее место маршрута
    if (P.tab === 'gen') return genCycle(c);
    if (P.pts.some(p => p.ref && p.ref === c.id)) return toast(`${c.title} уже в маршруте`);
    const q = { lat: c.lat, lon: c.lon, kind: c.kind, name: c.title, h: c.h, grade: c.grade, ref: c.id };
    if (P.pts.length < 2) return addPoint(q);
    let best = { cost: geo(ll(P.pts[P.pts.length - 1]), [c.lat, c.lon]), at: null };
    for (let i = 0; i + 1 < P.pts.length; i++) {
      const a = ll(P.pts[i]), b = ll(P.pts[i + 1]), cost = geo(a, [c.lat, c.lon]) + geo([c.lat, c.lon], b) - geo(a, b);
      if (cost < best.cost) best = { cost, at: i + 1 };
    }
    addPoint(q, best.at);
    toast(`${c.title} — в маршруте${best.at != null ? ' (между соседними точками)' : ''}`);
  }
  function addCamp(c) {      // стоянка OSM — ночёвкой, в самое подходящее место маршрута
    const q = { lat: c[0], lon: c[1], kind: 'camp', name: c[2] ? `${c[3]} «${c[2]}»` : c[3] };
    if (P.pts.length < 2) return addPoint(q);
    let best = { cost: Infinity, at: null };
    for (let i = 0; i + 1 < P.pts.length; i++) { const a = ll(P.pts[i]), b = ll(P.pts[i + 1]), cost = geo(a, [c[0], c[1]]) + geo([c[0], c[1]], b) - geo(a, b); if (cost < best.cost) best = { cost, at: i + 1 }; }
    addPoint(q, best.at); toast(`Ночёвка: ${q.name} — маршрут поделился на дни`);
  }
  function delPoint(i) { snap(); P.pts.splice(i, 1); P.sel = null; changed(); }
  function undo() { if (!P.undo.length) return; P.redo.push(JSON.stringify(P.pts)); P.pts = JSON.parse(P.undo.pop()); P.sel = null; changed(); }
  function redo() { if (!P.redo.length) return; P.undo.push(JSON.stringify(P.pts)); P.pts = JSON.parse(P.redo.pop()); P.sel = null; changed(); }

  // ---------------------------------------------------------------- высоты и профиль
  let profT = 0;
  function schedProfile() { clearTimeout(profT); profT = setTimeout(profile, 700); }
  async function profile() {
    if (!P || P.pts.length < 2) { if (P) { P.prof = null; ctx.repaint(); } return; }
    const legs = P.pts.slice(0, -1).map((_, i) => legOf(i));
    const R = [], marks = [0];
    legs.forEach(g => {
      const src = g.pts; const out = [];
      for (let j = 1; j < src.length; j++) {      // прямые и редкие участки дробим до ~100 м — иначе перевал между точками не виден
        const a = src[j - 1], b = src[j], d = geo(a, b), n = Math.min(400, Math.floor(d / 100));
        for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / (n + 1), a[1] + (b[1] - a[1]) * k / (n + 1)]);
        out.push(b);
      }
      if (!R.length) R.push(src[0]);
      R.push(...out); marks.push(R.length - 1);
    });
    const key = R.length + '|' + R[0] + '|' + R[R.length - 1] + '|' + marks.join(',') + '|' + JSON.stringify(P.pts.map(p => [p.lat, p.lon]));
    if (key === P.profKey && P.prof && !P.prof.stale) return;
    let pick = R, idx = R.map((_, i) => i);
    if (R.length > 6000) { const st = R.length / 6000; idx = Array.from({ length: 6000 }, (_, i) => Math.round(i * st)); marks.forEach(m => { if (!idx.includes(m)) idx.push(m); }); idx.sort((a, b) => a - b); pick = idx.map(i => R[i]); }
    try {
      const r = await api('POST', '/api/elev', { pts: pick.map(q => [+q[0].toFixed(6), +q[1].toFixed(6)]) }, false, false);
      if (!P) return;
      const E0 = r.ele, D = [0];
      for (let i = 1; i < pick.length; i++) D.push(D[i - 1] + geo(pick[i - 1], pick[i]));
      const E = E0.map((e, i) => (E0[Math.max(0, i - 1)] + e + E0[Math.min(E0.length - 1, i + 1)]) / 3);      // сглаживание: шум рельефа не копится в набор
      const M = marks.map(m => idx.indexOf(m));
      const seg = (a, b) => { let up = 0, dn = 0; for (let i = a + 1; i <= b; i++) { const d = E[i] - E[i - 1]; if (d > 0) up += d; else dn -= d; } return { km: (D[b] - D[a]) / 1000, up: Math.round(up), dn: Math.round(dn) }; };
      const legS = M.slice(0, -1).map((m, i) => seg(m, M[i + 1]));
      const steep = (a, b) => { let best = 0, j = a; for (let i = a; i <= b; i++) { while (j < b && D[j] - D[i] < 60) j++; if (D[j] - D[i] < 60) break; best = Math.max(best, Math.atan(Math.abs(E[j] - E[i]) / (D[j] - D[i])) * 180 / Math.PI); } return Math.round(best); };
      legS.forEach((s, i) => { s.deg = steep(M[i], M[i + 1]); });
      const cut = [0, ...P.pts.map((p, i) => i).filter(i => i > 0 && i < P.pts.length - 1 && P.pts[i].kind === 'camp'), P.pts.length - 1];
      const days = cut.slice(0, -1).map((a, i) => seg(M[a], M[cut[i + 1]]));
      // часы хода обычным темпом: 4 км/ч по тропе, 3 — без неё; +1 ч на 400 м набора, +1 ч на 800 м сброса
      const offLeg = legs.map(g => !(g.mode === 'trail' && g.ok && g.used !== 'terrain')), T = [0]; let lg = 0;
      for (let i = 1; i < pick.length; i++) { while (lg < M.length - 2 && i > M[lg + 1]) lg++; const d = (D[i] - D[i - 1]) / 1000, de = E[i] - E[i - 1]; T.push(T[i - 1] + d / (offLeg[lg] ? 3 : 4) + (de > 0 ? de / 400 : -de / 800)); }
      P.prof = { D, E, R: pick, M, legS, days, all: seg(0, E.length - 1), stale: false, T, Rfull: R, idx, marksR: marks }; P.profKey = key;
      planDays(); render();
    } catch (e) { if (P) { P.prof = P.prof && { ...P.prof, stale: true, err: e.message }; ctx.repaint(); } }
  }
  function profSvg() {
    const pr = P.prof; if (!pr) return P.pts.length > 1 ? '<div class="hint">Считаю высоты по рельефу…</div>' : '';
    const W = 600, H = 160, l = 38, b = 18, t = 26, D = pr.D, E = pr.E, Dm = D[D.length - 1] || 1;
    let e0 = Math.min(...E), e1 = Math.max(...E); const pad = Math.max(30, (e1 - e0) * 0.08); e0 -= pad; e1 += pad;
    const x = d => l + (W - l - 8) * d / Dm, y = e => t + (H - t - b) * (1 - (e - e0) / (e1 - e0));
    const st = Math.max(1, Math.floor(E.length / 700)); let dl = '';
    for (let i = 0; i < E.length; i += st) dl += (dl ? 'L' : 'M') + x(D[i]).toFixed(1) + ' ' + y(E[i]).toFixed(1);
    dl += 'L' + x(Dm).toFixed(1) + ' ' + y(E[E.length - 1]).toFixed(1);
    const area = dl + `L${x(Dm).toFixed(1)} ${H - b}L${l} ${H - b}Z`;
    const marks = P.pts.map((p, i) => ({ p, i, d: D[pr.M[i]] || 0, e: E[pr.M[i]] || 0 }));
    const camps = marks.filter(m => m.p.kind === 'camp' && m.i > 0 && m.i < P.pts.length - 1);
    const sg = (P.auto.on ? P.sugg : []).map(s => D[s.i]).filter(d => d != null);
    const bounds = [0, ...camps.map(m => m.d), ...sg, Dm].sort((a, b) => a - b);
    const dayLab = bounds.length > 2 ? bounds.slice(0, -1).map((a, i) => `<text x="${x((a + bounds[i + 1]) / 2).toFixed(1)}" y="12" class="pd">день ${i + 1}</text>`).join('') : '';
    const peaks = marks.filter(m => m.p.kind === 'pass' || m.p.kind === 'peak');
    return `<svg class="plprof${pr.stale ? ' stale' : ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" data-pl="prof">
      <path d="${area}" class="pa"/><path d="${dl}" class="pln_"/>
      ${camps.map(m => `<line x1="${x(m.d).toFixed(1)}" x2="${x(m.d).toFixed(1)}" y1="16" y2="${H - b}" class="pc_"/>`).join('')}${sg.map(d => `<line x1="${x(d).toFixed(1)}" x2="${x(d).toFixed(1)}" y1="16" y2="${H - b}" class="pc_ g"/>`).join('')}${dayLab}
      ${peaks.map(m => `<circle cx="${x(m.d).toFixed(1)}" cy="${y(m.e).toFixed(1)}" r="3.6" class="pp"/><text x="${x(m.d).toFixed(1)}" y="${(y(m.e) - 7).toFixed(1)}" class="pt">${esc((m.p.name || '').replace(/^(пер\.|в\.)\s*/, '').slice(0, 16))}</text>`).join('')}
      <text x="${l - 4}" y="${(y(e1 - pad) + 4).toFixed(1)}" class="py">${Math.round(e1 - pad)}</text><text x="${l - 4}" y="${(y(e0 + pad) + 4).toFixed(1)}" class="py">${Math.round(e0 + pad)}</text>
      <text x="${W - 8}" y="${H - 4}" class="px">${kmTxt(Dm)} км</text><text x="${l}" y="${H - 4}" class="px0">0</text>
      <line class="phx" x1="-10" x2="-10" y1="${t - 6}" y2="${H - b}"/><text class="pht" x="-100" y="${t - 10}"></text></svg>`;
  }
  function profHover(ev) {
    const sv = ev.target.closest('svg.plprof'); if (!sv || !P || !P.prof) return;
    const W = 600, l = 38, pr = P.prof, Dm = pr.D[pr.D.length - 1], i = profIndex(ev, sv);
    const xx = l + (W - l - 8) * pr.D[i] / Dm; const ln = sv.querySelector('.phx'), tx = sv.querySelector('.pht');
    ln.setAttribute('x1', xx); ln.setAttribute('x2', xx); tx.setAttribute('x', Math.min(W - 70, Math.max(l + 30, xx))); tx.textContent = `${kmTxt(pr.D[i])} км · ${Math.round(pr.E[i])} м`;
    const map = getMap(), q = pr.R[i];
    if (!P.hover) P.hover = L.circleMarker(q, { radius: 7, color: '#133C6A', weight: 3, fillColor: '#FEBC0E', fillOpacity: 1, interactive: false }).addTo(map); else P.hover.setLatLng(q);
  }

  function profIndex(ev, sv) {      // точка профиля под курсором
    const r = sv.getBoundingClientRect(), W = 600, l = 38, pr = P.prof; if (!pr) return null; const Dm = pr.D[pr.D.length - 1];
    const d = Math.max(0, Math.min(Dm, ((ev.clientX - r.left) / r.width * W - l) / (W - l - 8) * Dm));
    const i = pr.D.findIndex(v => v >= d); return i < 0 ? pr.D.length - 1 : i;
  }

  // ---------------------------------------------------------------- дни и ночёвки
  // День меряем часами хода, а не километрами: 25 км по равнине и 10 км с набором 1200 м — похожие дни.
  // «Предложи» делит маршрут на дни, равные по часам; ночёвки, поставленные руками, стоят на месте.
  // к какому дню относится отрезок i (между точками i и i+1): день меняется на каждой ночёвке внутри маршрута
  const DAYCOL = ['#E2001A', '#7A1AAA'];
  const legDay = i => 1 + P.pts.filter((p, k) => k > 0 && k <= i && k < P.pts.length - 1 && p.kind === 'camp').length;
  const nDays = () => (P.pts.length > 1 ? legDay(P.pts.length - 2) : 0);
  function dayHead(d) {      // «День 2 · 9,3 км · +1031 −12 · ≈ 5 ч» — над первым отрезком дня
    if (nDays() < 2) return '';
    const pr = P.prof, pace = PACE[P.auto.pace] || PACE.norm; let stat = '';
    if (pr && !pr.stale && pr.T) {
      const cut = [0, ...P.pts.map((p, k) => k).filter(k => k > 0 && k < P.pts.length - 1 && P.pts[k].kind === 'camp'), P.pts.length - 1];
      const a = pr.M[cut[d - 1]], b = pr.M[cut[d]];
      if (a != null && b != null && b > a) { const t = segStat(pr, a, b); stat = ` · ${kmTxt(t.km * 1000)} км · +${t.up} −${t.dn} · ≈ ${fmtH((pr.T[b] - pr.T[a]) * pace.k)}`; }
    }
    return `<div class="pld${d % 2 ? '' : ' even'}"><b>День ${d}</b><span>${stat.replace(/^ · /, '')}</span></div>`;
  }
  function segStat(pr, a, b) { let up = 0, dn = 0; for (let i = a + 1; i <= b; i++) { const d = pr.E[i] - pr.E[i - 1]; if (d > 0) up += d; else dn -= d; } return { km: (pr.D[b] - pr.D[a]) / 1000, up: Math.round(up), dn: Math.round(dn) }; }
  // сколько метров считать «рядом на экране»: 90 пикселей при нынешнем масштабе карты, но не меньше 2,2 км
  const reach = () => { const map = getMap(), c = map.getSize().divideBy(2); return Math.max(2200, geo(map.containerPointToLatLng(c), map.containerPointToLatLng(c.add([100, 0]))) * 0.9); };
  function nearestSample(latlng, far = 2200) {      // far — дальше стольких метров не ищем (на мелком масштабе «рядом» — это километры)
    const pr = P.prof; if (!pr || pr.stale) return null; const q = [latlng.lat, latlng.lng ?? latlng.lon]; let best = null;
    const dla = far / 111000, dlo = far / (111000 * Math.max(0.2, Math.cos(q[0] * Math.PI / 180)));
    for (let i = 0; i < pr.R.length; i++) { const r = pr.R[i]; if (Math.abs(r[0] - q[0]) > dla || Math.abs(r[1] - q[1]) > dlo) continue; const d = geo(r, q); if (!best || d < best.d) best = { i, d }; }
    return best;
  }
  function campSites(pr) {      // стоянки OpenStreetMap у самой нитки: [{ i, name }]
    if (pr.sites && pr.sitesN === P.camps.size) return pr.sites;
    const out = [];
    for (const c of P.camps.values()) { const n_ = nearestSample({ lat: c[0], lng: c[1] }); if (n_ && n_.d <= 250) out.push({ i: n_.i, name: c[2] ? `${c[3]} «${c[2]}»` : c[3] }); }
    pr.sites = out; pr.sitesN = P.camps.size; return out;
  }
  function pickCamp(pr, t, win, sites, lo, hi) {      // место ночёвки у расчётного времени t (± win, часы обычным темпом)
    const { T, D, E, M } = pr;
    const passD = P.pts.map((p, x) => (p.kind === 'pass' || p.kind === 'peak' ? D[M[x]] : null)).filter(v => v != null).concat((P.enroute || []).map(x => D[x.i]));
    const nearPass = i => passD.some(d => Math.abs(d - D[i]) < 700);
    const slope = i => { let a = i, b = i; while (a > 0 && D[i] - D[a] < 100) a--; while (b < D.length - 1 && D[b] - D[i] < 100) b++; return b > a ? Math.atan(Math.abs(E[b] - E[a]) / (D[b] - D[a])) * 180 / Math.PI : 0; };
    let best = null;
    for (const s of sites) if (s.i > lo && s.i < hi && Math.abs(T[s.i] - t) <= win && !nearPass(s.i)) { const c = Math.abs(T[s.i] - t); if (!best || c < best.c) best = { c, i: s.i, name: s.name, site: true }; }
    if (!best) {
      const cand = []; let emin = Infinity;
      for (let i = lo + 1; i < hi; i++) if (Math.abs(T[i] - t) <= win) { cand.push(i); emin = Math.min(emin, E[i]); }
      // ровнее, ниже, не у перевала и ближе к расчётному месту
      for (const i of cand) { const c = Math.abs(T[i] - t) / win + slope(i) / 8 + (E[i] - emin) / 300 + (nearPass(i) ? 4 : 0); if (!best || c < best.c) best = { c, i }; }
    }
    if (!best) { let i = lo + 1; for (let k = lo + 1; k < hi; k++) if (Math.abs(T[k] - t) < Math.abs(T[i] - t)) i = k; best = { i: Math.min(Math.max(i, lo + 1), Math.max(lo + 1, hi - 1)) }; }
    const q = pr.R[best.i];
    return { i: best.i, lat: q[0], lon: q[1], h: Math.round(E[best.i]), name: best.name || '', site: !!best.site, km: D[best.i] };
  }
  function planDays() {
    const pr = P.prof; P.sugg = []; P.dayRows = [];
    if (!pr || !pr.T || P.pts.length < 2) return;
    const pace = PACE[P.auto.pace] || PACE.norm, T = pr.T, last = T.length - 1;
    const fixed = P.pts.map((p, i) => i).filter(i => i > 0 && i < P.pts.length - 1 && P.pts[i].kind === 'camp').map(i => pr.M[i]).filter(i => i > 0 && i < last);
    if (P.auto.on && last > 2) {
      const minDays = fixed.length + 1;
      const N = Math.max(minDays, Math.min(60, P.auto.days || Math.ceil(T[last] * pace.k / (pace.lim * 0.85)))); P.auto.shown = N;
      const b = [0, ...fixed, last], k = b.slice(0, -1).map(() => 0);
      for (let e = N - minDays; e > 0; e--) { let j = 0, top = -1; k.forEach((kk, x) => { const v = (T[b[x + 1]] - T[b[x]]) / (kk + 1); if (v > top) { top = v; j = x; } }); k[j]++; }
      const sites = campSites(pr);
      k.forEach((kk, x) => { const day = (T[b[x + 1]] - T[b[x]]) / (kk + 1); for (let m = 1; m <= kk; m++) { const c = pickCamp(pr, T[b[x]] + day * m, day * 0.2, sites, b[x], b[x + 1]); if (!P.sugg.some(s => s.i === c.i)) P.sugg.push(c); } });
    }
    const cuts = [...fixed.map(i => ({ i })), ...P.sugg.map(s => ({ i: s.i, s }))].sort((x, y) => x.i - y.i), B = [0, ...cuts.map(c => c.i), last];
    P.dayRows = B.slice(0, -1).map((a, d) => ({ ...segStat(pr, a, B[d + 1]), h: (T[B[d + 1]] - T[a]) * pace.k, campH: d < cuts.length ? Math.round(pr.E[cuts[d].i]) : null, sugg: d < cuts.length && !!cuts[d].s }));
  }
  // ночёвки в точках профиля: отрезок режется по уже проложенной линии — нитка не меняется, тропу заново не ищем
  function insertCamps(list) {
    const pr = P.prof, byLeg = new Map();
    for (const s of list) {
      let j = 0; while (j < pr.M.length - 2 && s.i >= pr.M[j + 1]) j++;
      if (s.i <= pr.M[j]) { if (j > 0 && P.pts[j].kind === 'via') P.pts[j].kind = 'camp'; continue; }      // попали в саму точку маршрута
      if (!byLeg.has(j)) byLeg.set(j, []); byLeg.get(j).push(s);
    }
    [...byLeg.keys()].sort((x, y) => y - x).forEach(j => {
      const a = P.pts[j], b = P.pts[j + 1], mode = a.mode || P.def, old = RC.get(lkey(a, b, mode, P.tol));
      const cs = byLeg.get(j).sort((x, y) => x.i - y.i).map(s => { const q = pr.R[s.i]; return { s, p: { lat: +q[0].toFixed(6), lon: +q[1].toFixed(6), kind: 'camp', name: s.name || '', h: null, grade: null, ref: null, mode } }; });
      if (mode !== 'line' && old && old !== 'busy') {
        const nodes = [a, ...cs.map(c => c.p), b], cut = [pr.marksR[j], ...cs.map(c => pr.idx[c.s.i]), pr.marksR[j + 1]];
        for (let x = 0; x + 1 < nodes.length; x++) { const seg = pr.Rfull.slice(cut[x], cut[x + 1] + 1); if (seg.length > 1) RC.set(lkey(nodes[x], nodes[x + 1], mode, P.tol), { pts: seg, ok: old.ok, used: old.used, msg: old.msg, deg: old.deg }); }
      }
      P.pts.splice(j + 1, 0, ...cs.map(c => c.p));
    });
  }
  function acceptCamps(list) {
    if (!P.prof || P.prof.stale) return toast('Секунду — пересчитываю маршрут', true);
    if (!list || !list.length) return;
    snap(); insertCamps(list); P.sel = null; changed();
    toast(list.length > 1 ? `Ночёвки поставлены: ${list.length}. Двигай их как обычные точки` : 'Ночёвка поставлена — её можно двигать, как любую точку');
  }
  function campAt(i) { P.campTool = false; const pr = P.prof; if (i <= 0 || i >= pr.R.length - 1) return toast('Ночёвка в самом начале или конце маршрута дни не делит', true); acceptCamps([{ i, name: '' }]); }
  function campHere(latlng) {
    if (!P.prof || P.prof.stale) return toast('Секунду — пересчитываю маршрут', true);
    const n_ = nearestSample(latlng, reach()), map = getMap();
    const px = n_ ? map.latLngToContainerPoint(latlng).distanceTo(map.latLngToContainerPoint(P.prof.R[n_.i])) : 1e9;
    if (px > 40) return toast('Нажми на саму линию маршрута — ночёвка встанет на неё', true);
    campAt(n_.i);
  }
  const fmtH = h => { const m = Math.round(h * 6) * 10; return `${Math.floor(m / 60)} ч${m % 60 ? ' ' + String(m % 60).padStart(2, '0') : ''}`; };
  function daysHtml() {
    const pr = P.prof; if (!pr || !pr.T || P.pts.length < 2) return '';
    const A = P.auto, pace = PACE[A.pace] || PACE.norm, rows = P.dayRows, mine = P.pts.filter((p, i) => p.kind === 'camp' && i > 0 && i < P.pts.length - 1).length;
    const num = v => String(Math.round(v * 10) / 10).replace('.', ','), r10 = v => Math.round(v / 10) * 10;
    const heavy = rows.map((d, i) => ({ d, i })).filter(x => x.d.h > pace.lim), high = rows.map((d, i) => ({ d, i })).filter(x => x.d.campH > 3500);
    const warn = [];
    if (rows.length === 1 && rows[0].h > pace.lim * 1.3) warn.push(`Весь маршрут — ≈ ${fmtH(rows[0].h)} хода, это не один день. Поставь ночёвки или нажми «Предложи».`);
    else heavy.slice(0, 3).forEach(x => warn.push(`День ${x.i + 1} — ≈ ${fmtH(x.d.h)} хода${x.d.up > 900 ? ` (набор ${x.d.up} м)` : ''}: тяжело для темпа «${pace.t}». ${A.on ? 'Добавь день.' : 'Поставь ночёвку раньше или добавь ещё одну.'}`));
    if (heavy.length > 3 && rows.length > 1) warn.push(`…и ещё ${heavy.length - 3} ${pl(heavy.length - 3, 'тяжёлый день', 'тяжёлых дня', 'тяжёлых дней')}.`);
    high.slice(0, 2).forEach(x => warn.push(`Ночёвка после дня ${x.i + 1} — на ${x.d.campH} м: высоко. Посмотри место ниже.`));
    return `<div class="pldn">
      <div class="pldn-h"><b>Дни и ночёвки</b><span class="hint">${rows.length} ${pl(rows.length, 'день', 'дня', 'дней')}${mine ? ` · твоих ночёвок: ${mine}` : ''}${A.on && P.sugg.length ? ` · предложено: ${P.sugg.length}` : ''}</span></div>
      <div class="seg sm even"><button class="${A.on ? '' : 'on'}" data-pl="auto" data-v="0">Ставлю сам</button><button class="${A.on ? 'on' : ''}" data-pl="auto" data-v="1">Предложи</button></div>
      ${A.on ? `<div class="pldn-r"><span>Ходовых дней</span><span class="stepper"><button data-pl="days" data-v="-1" ${A.shown <= mine + 1 ? 'disabled' : ''} aria-label="Меньше дней">−</button><b>${A.shown}</b><button data-pl="days" data-v="1" aria-label="Больше дней">+</button></span>${A.days ? '<a href="#" data-pl="days" data-v="0">подобрать под темп</a>' : '<span class="hint">подобрано под темп</span>'}</div>
        <div class="hint">Делю маршрут на дни, равные по часам хода. ${mine ? 'Твои ночёвки стоят на месте — раскладываю дни между ними. ' : ''}Предложенные ночёвки — белые палатки на карте и пунктир на профиле: нажми на палатку, чтобы принять, потяни — чтобы поставить по-своему.</div>`
      : `<div class="hint">Ночёвка делит маршрут на дни. Поставить её можно тремя способами: <b>кнопкой ниже</b> и кликом по линии маршрута или по профилю; типом «ночёвка» у любой точки в списке; кликом по значку стоянки на карте.</div>
        <button class="btn sm${P.campTool ? ' on' : ''}" data-pl="camptool">${P.campTool ? 'Нажми на линию маршрута или на профиль · Esc — отмена' : 'Ночёвка на маршруте'}</button>`}
      <div class="pldn-r"><span>Темп</span><span class="seg sm">${Object.entries(PACE).map(([k, v]) => `<button class="${A.pace === k ? 'on' : ''}" data-pl="pace" data-v="${k}" title="${v.who}">${v.t}</button>`).join('')}</span></div>
      <div class="hint">Часы хода: ${num(4 / pace.k)} км/ч по тропе, ${num(3 / pace.k)} — без тропы, плюс час на каждые ${r10(400 / pace.k)} м набора и на ${r10(800 / pace.k)} м сброса. День до ${pace.lim} ч хода — в норме. Плоские дни поэтому выходят длиннее, а с большим набором — короче.</div>
      <div class="pldays2">${rows.map((d, i) => `<div class="${d.h > pace.lim ? 'bad' : d.h > pace.lim * 0.85 ? 'warn' : ''}"><b>День ${i + 1}</b><i><u style="width:${Math.min(100, d.h / (pace.lim * 1.15) * 100).toFixed(0)}%"></u></i><span>${kmTxt(d.km * 1000)} км · +${d.up} −${d.dn}</span><em>≈ ${fmtH(d.h)}</em></div>`).join('')}</div>
      ${warn.map(w => `<div class="warnx">${w}</div>`).join('')}
      ${A.on && P.sugg.length ? `<div class="chips"><button class="btn sm go" data-pl="accept">Принять ночёвки</button><span class="hint">или сразу «Готово — в поход»: предложенные уйдут вместе с маршрутом</span></div>` : ''}
    </div>`;
  }

  // ---------------------------------------------------------------- каталог перевалов на карте
  async function loadCat() {
    if (!P) return; const map = getMap(); const z = map.getZoom();
    if (z < 9) { P.catLayer.clearLayers(); return; }
    const b = map.getBounds().pad(0.4);
    const box = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map(v => +v.toFixed(3));
    if (!P.catBoxes.some(c => c[0] <= box[0] && c[1] <= box[1] && c[2] >= box[2] && c[3] >= box[3])) {
      try {
        const r = await api('GET', `/api/catalog?bbox=${box.join(',')}`, undefined, false, false);
        if (!P) return; if (!r.wide) P.catBoxes.push(box); r.items.forEach(c => P.cat.set(c.id, c));
      } catch (e) { /* каталог недоступен — рисуем и без него */ }
    }
    if (z >= 12) {
      const b2 = map.getBounds().pad(0.3), bx = [b2.getSouth(), b2.getWest(), b2.getNorth(), b2.getEast()].map(v => +v.toFixed(2));
      if (!P.campBoxes.some(c => c[0] <= bx[0] && c[1] <= bx[1] && c[2] >= bx[2] && c[3] >= bx[3])) {
        try { const r = await api('GET', `/api/camps?bbox=${bx.join(',')}`, undefined, false, false); if (!P) return; if (!r.wide) { P.campBoxes.push(bx); r.items.forEach(c => P.camps.set(c[0] + ',' + c[1], c)); } } catch (e) { /* без стоянок */ }
      }
    }
    drawCat();
  }
  function drawCat() {
    if (!P) return; const map = getMap(), z = map.getZoom(), vb = map.getBounds().pad(0.1); P.catLayer.clearLayers();
    if (z < 9) return;
    const G = P.tab === 'gen' ? P.gen : null, st = id => G && (G.must.some(x => x.id === id) ? 'must' : G.ban.some(x => x.id === id) ? 'ban' : '');
    const used = new Set(P.pts.map(p => p.ref).filter(Boolean));
    if (z >= 12) for (const c of P.camps.values()) {      // стоянки — мелко и под перевалами, чтобы не забивали карту
      if (!vb.contains([c[0], c[1]])) continue;
      const m = L.marker([c[0], c[1]], { icon: L.divIcon({ className: 'catw', html: `<div class="campm">${sym('camp')}</div>`, iconSize: [14, 14], iconAnchor: [7, 7] }), keyboard: false, zIndexOffset: -200 }).addTo(P.catLayer);
      m.bindTooltip(`<b>${esc(c[2] || c[3])}</b>${c[2] ? ' · ' + esc(c[3]) : ''}<br><small>${G ? 'стоянка по OpenStreetMap — подбор ставит ночёвки на такие' : 'нажми — ночёвка здесь'}</small>`, { className: 'tt', direction: 'top', offset: [0, -8] });
      m.on('click', ev => { L.DomEvent.stop(ev); if (G) return; addCamp(c); });
    }
    let n = 0;
    for (const c of P.cat.values()) {
      if ((!G && used.has(c.id)) || !vb.contains([c.lat, c.lon]) || (c.kind === 'peak' && (z < 12 || G))) continue;
      if (++n > 500) break;
      const col = (ctx.gcol()[c.grade] || '#7d8a99'), lab = z >= 13 ? `<span class="cl">${esc(c.name || c.title)}${c.h ? ' ' + c.h : ''}</span>` : '';
      const dim = G && !st(c.id) && !(G.quota[c.grade] && +G.quota[c.grade][1] > 0) ? ' dim' : '';
      const html = c.kind === 'peak' ? `<div class="catm peak"><i></i>${lab}</div>` : `<div class="catm pass ${st(c.id) || ''}${dim}" style="--g:${col}"><b>${esc(c.grade || '')}</b>${lab}</div>`;
      const m = L.marker([c.lat, c.lon], { icon: L.divIcon({ className: 'catw', html, iconSize: [24, 24], iconAnchor: [12, 12] }), keyboard: false, riseOnHover: true, zIndexOffset: 100 }).addTo(P.catLayer);
      const how = G ? (st(c.id) === 'must' ? 'обязательно через него · нажми — «не через него»' : st(c.id) === 'ban' ? 'не через него · нажми — как все' : 'нажми — обязательно через него')
        : `нажми — провести маршрут через ${c.kind === 'peak' ? 'вершину' : 'перевал'}`;
      m.bindTooltip(`<b>${esc(c.title)}</b>${c.grade ? ' · ' + esc(c.grade) : ''}${c.h ? ' · ' + c.h + ' м' : ''}${c.alt ? `<br><i>${esc(c.alt)}</i>` : ''}${c.note ? `<br>${esc(c.note)}` : ''}<br><small>${how}</small>`, { className: 'tt', direction: 'top', offset: [0, -10] });
      m.on('click', ev => { L.DomEvent.stop(ev); addCat(c); });
    }
  }


  // ---------------------------------------------------------------- подбор маршрута (эксперимент)
  const GRADES = ['н/к', '1А', '1Б', '2А', '2Б', '3А', '3Б'];
  const VCOL = ['#E2001A', '#1F6FD1', '#0B8A3E', '#7A1AAA', '#D96C00', '#00838F'];
  function genInit() {
    if (P.gen) return;
    const f = P.pts[0], l = P.pts[P.pts.length - 1];
    P.gen = { start: f ? ll(f) : null, finish: l && P.pts.length > 1 ? ll(l) : null, loop: false, km: 60, days: '', trail: true,
      quota: { 'н/к': [0, 0], '1А': [1, 2], '1Б': [0, 1], '2А': [0, 0], '2Б': [0, 0], '3А': [0, 0], '3Б': [0, 0] }, must: [], ban: [], more3: false,
      pick: f ? (P.pts.length > 1 ? null : 'finish') : 'start', res: [], sel: 0, job: null, secs: 0, shown: [], msg: '', prog: null, sideOff: null };
  }
  function genFlag(q, kind) {
    const m = L.marker(q, { icon: L.divIcon({ className: 'plkw', html: `<div class="gflag ${kind}">${kind === 'start' ? 'С' : 'Ф'}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] }), draggable: true, zIndexOffset: 800 }).addTo(P.genLayer);
    m.bindTooltip(kind === 'start' ? 'Старт — тяни, чтобы передвинуть' : 'Финиш — тяни, чтобы передвинуть', { className: 'tt', direction: 'top', offset: [0, -14] });
    m.on('dragend', ev => { const c = ev.target.getLatLng(); P.gen[kind] = [+c.lat.toFixed(6), +c.lng.toFixed(6)]; genRender(); ctx.repaint(); });
  }
  function genRender() {
    if (!P || !P.genLayer) return; P.genLayer.clearLayers();
    if (P.tab !== 'gen') return;
    const G = P.gen;
    G.res.forEach((v, i) => { if (i === G.sel) return; L.polyline(v.line, { color: VCOL[i % VCOL.length], weight: 3.5, opacity: .55, dashArray: '6 6' }).on('click', () => { G.sel = i; genRender(); ctx.repaint(); }).addTo(P.genLayer); });
    const v = G.res[G.sel];
    if (v) {
      L.polyline(v.line, { color: '#fff', weight: 10, opacity: .9, interactive: false }).addTo(P.genLayer);
      L.polyline(v.line, { color: VCOL[G.sel % VCOL.length], weight: 5.5, interactive: false }).addTo(P.genLayer);
      v.plan.pts.forEach(p => { if (p.kind !== 'pass' && p.kind !== 'camp') return;
        L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'plkw', html: `<div class="plk ${p.kind}">${sym(p.kind)}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }), interactive: true })
          .bindTooltip(`${esc(p.name || (p.kind === 'camp' ? 'ночёвка' : ''))}${p.grade ? ' · ' + esc(p.grade) : ''}${p.h ? ' · ' + p.h + ' м' : ''}`, { className: 'tt', direction: 'top' }).addTo(P.genLayer); });
    }
    if (G.start) genFlag(G.start, 'start');
    if (G.finish && !G.loop) genFlag(G.finish, 'finish');
    genSide();
  }
  // ---------------------------------------------------------------- обзор выбранного варианта — панель справа на карте
  // Всё о варианте на одном экране: итог, график высот с перевалами и ночёвками, нитка, раскладка по дням, перевалы.
  function genInfo(v, i) {
    const pace = PACE[P.auto.pace] || PACE.norm, c = x => String(x).replace('.', ','), nd = (v.days || []).length;
    const camps = v.plan.pts.filter(p => p.kind === 'camp'); let cn = 0;
    const chain = v.plan.pts.map((p, k, a) => k === 0 ? (p.name || 'старт') : k === a.length - 1 ? (p.name || 'финиш')
      : p.kind === 'camp' ? `Н${++cn}` : p.kind === 'pass' || p.kind === 'peak' ? `${p.name}${p.grade || p.h ? ` (${[p.grade, p.h].filter(Boolean).join(', ')})` : ''}` : null).filter(Boolean);
    const heavy = (v.days || []).filter(d => d.h * pace.k > pace.lim).length;
    return `<header><b style="color:${VCOL[i % VCOL.length]}">Вариант ${i + 1}</b><span>${c(v.km)} км · +${v.up} −${v.dn} м${nd > 1 ? ` · ${nd} ${pl(nd, 'день', 'дня', 'дней')}` : ''}${v.hours ? ` · ≈ ${fmtH(v.hours * pace.k)} хода` : ''}</span>
        <button class="icon-btn" data-pl="gside" title="Свернуть обзор">×</button></header>
      ${genProf(v, i)}
      <h4>Нитка</h4><p class="gchain">${chain.map(esc).join(' → ')}</p>
      ${nd ? `<h4>По дням <small>темп «${pace.t}»${heavy ? ` · тяжёлых дней: ${heavy}` : ''}</small></h4>
        <table class="gdays"><thead><tr><th>День</th><th>км</th><th>набор</th><th>сброс</th><th>ход</th><th>${nd > 1 ? 'ночёвка' : 'финиш'}</th></tr></thead><tbody>
        ${v.days.map((d, k) => `<tr class="${d.h * pace.k > pace.lim ? 'bad' : ''}"><td><b>${k + 1}</b></td><td>${c(d.km)}</td><td>+${d.up}</td><td>−${d.dn}</td><td>${fmtH(d.h * pace.k)}</td><td>${k < nd - 1 ? `Н${k + 1} · ${d.end} м${d.camp ? `<small>${esc(d.camp)}</small>` : ''}` : `${d.end} м`}</td></tr>
          ${d.passes && d.passes.length ? `<tr class="sub"><td></td><td colspan="5">${d.passes.map(esc).join(', ')}</td></tr>` : ''}`).join('')}
        <tr class="tot"><td>Всего</td><td>${c(v.km)}</td><td>+${v.up}</td><td>−${v.dn}</td><td>${v.hours ? fmtH(v.hours * pace.k) : ''}</td><td></td></tr></tbody></table>` : ''}
      ${v.passes.length ? `<h4>Перевалы <small>${v.passes.length}</small></h4><div class="gplist">${v.passes.map(p => `<div><span class="gp" style="--g:${ctx.gcol()[p.grade] || '#7d8a99'}"><b>${esc(p.grade || '?')}</b></span><span><b>${esc(p.name)}</b>${p.h ? `, ${p.h} м` : ''}
          <small>${[p.extra ? 'по пути' : '', p.crossed === false ? 'без перехода в другую долину' : '', p.trail === 'both' ? 'тропа с обеих сторон' : p.trail === 'one' ? 'тропа с одной стороны' : p.trail === 'none' ? 'без тропы' : ''].filter(Boolean).join(' · ')}</small></span></div>`).join('')}</div>` : ''}
      <div class="chips"><button class="btn sm go" data-pl="gtake">Взять в маршрут</button><span class="hint">дальше правится как обычно</span></div>`;
  }
  function genProf(v, i) {
    const pr = v.prof; if (!pr || pr.length < 2) return '';
    const W = 320, H = 118, l = 34, r = 6, t = 20, b = 16, Dm = pr[pr.length - 1][0] || 1; let e0 = Infinity, e1 = -Infinity;
    pr.forEach(q => { e0 = Math.min(e0, q[1]); e1 = Math.max(e1, q[1]); }); const lo = e0, hi = e1, pad = Math.max(30, (e1 - e0) * 0.08); e0 -= pad; e1 += pad;
    const x = d => l + (W - l - r) * d / Dm, y = e => t + (H - t - b) * (1 - (e - e0) / (e1 - e0)), col = VCOL[i % VCOL.length];
    const dl = pr.map((q, k) => (k ? 'L' : 'M') + x(q[0]).toFixed(1) + ' ' + y(q[1]).toFixed(1)).join('');
    const cm = v.cmarks || [], bounds = [0, ...cm, Dm];
    return `<svg class="gprof" viewBox="0 0 ${W} ${H}" role="img" aria-label="График высот варианта">
      <path d="${dl}L${x(Dm).toFixed(1)} ${H - b}L${l} ${H - b}Z" fill="${col}" fill-opacity=".14"/><path d="${dl}" fill="none" stroke="${col}" stroke-width="1.8"/>
      ${cm.map(d => `<line x1="${x(d).toFixed(1)}" x2="${x(d).toFixed(1)}" y1="${t - 6}" y2="${H - b}" class="gc"/>`).join('')}
      ${bounds.length > 2 ? bounds.slice(0, -1).map((a, k) => (x(bounds[k + 1]) - x(a) > 16 ? `<text x="${((x(a) + x(bounds[k + 1])) / 2).toFixed(1)}" y="${t - 9}" class="gd">${k + 1}</text>` : '')).join('') : ''}
      ${(v.pmarks || []).map(m => `<circle cx="${x(m.km).toFixed(1)}" cy="${y(m.h).toFixed(1)}" r="3.2" fill="${ctx.gcol()[m.grade] || '#7d8a99'}" stroke="#fff"><title>${esc(m.name)}${m.grade ? ' · ' + esc(m.grade) : ''} · ${m.h} м</title></circle>`).join('')}
      <text x="${l - 4}" y="${(y(hi) + 3).toFixed(1)}" class="gy">${hi}</text><text x="${l - 4}" y="${(y(lo) + 3).toFixed(1)}" class="gy">${lo}</text>
      <text x="${l}" y="${H - 3}" class="gx0">0</text><text x="${W - r}" y="${H - 3}" class="gx">${String(Math.round(Dm * 10) / 10).replace('.', ',')} км</text></svg>`;
  }
  function genSide() {
    const host = getMap() && getMap().getContainer().parentElement; if (!host) return;
    if (!P.gside) { P.gside = document.createElement('aside'); P.gside.className = 'gside'; host.appendChild(P.gside); }
    const G = P.gen, v = P.tab === 'gen' && G ? G.res[G.sel] : null, el = P.gside;
    if (!v) { el.hidden = true; return; }
    const html = G.sideOff ? `<button class="gside-tab" data-pl="gside">Обзор варианта ${G.sel + 1}</button>` : genInfo(v, G.sel);
    el.classList.toggle('off', !!G.sideOff); el.hidden = false;
    if (el.dataset.h !== html) { el.innerHTML = html; el.dataset.h = html; el.scrollTop = 0; }
  }
  function findHtml() {
    return `<form class="plfind" data-plfind><input type="search" name="q" placeholder="Куда идём? Село, вершина, перевал…" autocomplete="off" value="${esc(P.findQ || '')}"><button class="btn sm">Найти</button></form>
      ${P.found ? `<div class="plfound">${P.found.length ? P.found.map((f, i) => `<button data-pl="goto" data-i="${i}">${esc(f.name)}</button>`).join('') : '<div class="hint">Ничего не нашлось — попробуй иначе или найди на карте.</div>'}</div>` : ''}`;
  }
  function quotaHtml() {
    const G = P.gen, rows = GRADES.filter((g, i) => i < 5 || G.more3 || G.quota[g][1] > 0);
    const lo = GRADES.reduce((a, g) => a + (+G.quota[g][0] || 0), 0), hi = GRADES.reduce((a, g) => a + (+G.quota[g][1] || 0), 0);
    return `<div class="field"><span>Перевалы по категориям</span><div class="gq"><div class="gqh"><span></span><span>от</span><span>до</span></div>
      ${rows.map(g => `<div class="gqr${+G.quota[g][1] > 0 ? '' : ' off'}"><b class="gqb" style="--g:${ctx.gcol()[g] || '#7d8a99'}">${g}</b>
        <input type="number" min="0" max="6" data-gq="${g}" data-k="0" value="${G.quota[g][0]}" aria-label="${g}: от"><input type="number" min="0" max="6" data-gq="${g}" data-k="1" value="${G.quota[g][1]}" aria-label="${g}: до"></div>`).join('')}
      ${G.more3 ? '' : '<button class="linkbtn" data-pl="gmore3">+ 3А и 3Б</button>'}</div>
      <div class="hint">Всего ${lo === hi ? lo : `${lo}–${hi}`} ${pl(hi, 'перевал', 'перевала', 'перевалов')}${hi > 6 ? ' — больше шести «Нитка» пока не подбирает' : ''}. «До» = 0 — такие не брать. На карте перевалы нужных категорий яркие, остальные — бледные.</div></div>`;
  }
  function pickedHtml() {
    const G = P.gen, chip = (x, k) => `<span class="gpick ${k}"><b style="--g:${ctx.gcol()[x.grade] || '#7d8a99'}">${esc(x.grade || '?')}</b>${esc(x.name)}<button data-pl="gunpick" data-id="${esc(x.id)}" title="Убрать">×</button></span>`;
    return `<div class="field"><span>Конкретные перевалы</span>
      ${G.must.length ? `<div class="gpicks"><i>Обязательно через:</i>${G.must.map(x => chip(x, 'must')).join('')}</div>` : ''}
      ${G.ban.length ? `<div class="gpicks"><i>Не через:</i>${G.ban.map(x => chip(x, 'ban')).join('')}</div>` : ''}
      <div class="hint">Нажми на перевал на карте: один раз — обязательно через него, второй — не через него, третий — как все.</div></div>`;
  }
  function progHtml() {
    const G = P.gen, pr = G.prog || {};
    return `<div class="gpb"><i style="width:${pr.pct || 2}%"></i></div><div class="gps_"><b>${esc(pr.stage || 'Начинаю…')}</b><span class="hint">${G.secs} с</span></div>
      <div class="hint">${pr.cands ? `кандидатов: ${pr.cands.length}` : ''}${pr.built ? ` · готово вариантов: ${pr.built.length}` : ''} — на карте видно, что сейчас пробую</div>`;
  }
  function genPanel() {
    const G = P.gen, run = !!G.job;
    const gsel = (f, v) => `<select data-gf="${f}">${GRADES.map(g => `<option${g === v ? ' selected' : ''}>${g}</option>`).join('')}</select>`;
    const where = q => q ? `${q[0].toFixed(4)}, ${q[1].toFixed(4)}` : 'не указан';
    return `<div class="banner gexp"><div><b>Эксперимент.</b> «Нитка» складывает маршрут из перевалов каталога, троп OpenStreetMap и рельефа. Это идея для разговора, а не готовая нитка: каждый перевал проверь по отчётам — с какой стороны заход, есть ли тропа, открыт ли район.</div></div>
      ${findHtml()}
      <div class="gpts">
        <div class="gpt${G.pick === 'start' ? ' pick' : ''}"><span class="gflag start">С</span><div><b>Старт</b><div class="hint">${G.start ? where(G.start) : 'нажми на карте'}</div></div><button class="btn sm" data-pl="gpick" data-v="start">${G.pick === 'start' ? 'Жду клик по карте…' : 'Указать на карте'}</button></div>
        <label class="switch gloop"><input type="checkbox" data-gf="loop" ${G.loop ? 'checked' : ''}><span>Кольцо — финиш там же, где старт</span></label>
        ${G.loop ? '' : `<div class="gpt${G.pick === 'finish' ? ' pick' : ''}"><span class="gflag finish">Ф</span><div><b>Финиш</b><div class="hint">${G.finish ? where(G.finish) : 'нажми на карте'}</div></div><button class="btn sm" data-pl="gpick" data-v="finish">${G.pick === 'finish' ? 'Жду клик по карте…' : 'Указать на карте'}</button></div>`}
      </div>
      <div class="ggrid">
        <label class="field"><span>Длина, км</span><input type="number" min="5" max="400" step="5" data-gf="km" value="${G.km}"></label>
        <label class="field"><span>Дней</span><input type="number" min="1" max="40" data-gf="days" value="${G.days}" placeholder="как выйдет"></label>
      </div>
      ${quotaHtml()}
      ${pickedHtml()}
      <div class="field"><span>Как идти</span><div class="seg sm even"><button class="${G.trail ? 'on' : ''}" data-pl="gtrail" data-v="1">По тропам</button><button class="${G.trail ? '' : 'on'}" data-pl="gtrail" data-v="0">По рельефу, без троп</button></div>
        <div class="hint">${G.trail ? 'Тропы OpenStreetMap; к перевалу, куда тропа не доходит, — подход по рельефу.' : 'Без троп: самый удобный путь по склонам, в обход круч.'}${G.days ? ' Ночёвки встанут у границ дней — на стоянке или приюте из OpenStreetMap, если есть рядом, иначе в самой низкой точке — в долине.' : ''}</div></div>
      <div class="plbar"><button class="btn go" data-pl="grun" ${run || !G.start || (!G.finish && !G.loop) ? 'disabled' : ''}>${run ? 'Подбираю…' : 'Подобрать варианты'}</button></div>
      <div class="gprog"${run ? '' : ' hidden'}>${progHtml()}</div>
      ${G.msg ? `<div class="banner"><div>${esc(G.msg)}</div></div>` : ''}
      ${G.res.length ? `<div class="gvars">${G.res.map((v, i) => `<div class="gvar${i === G.sel ? ' sel' : ''}" data-pl="gsel" data-i="${i}" style="--vc:${VCOL[i % VCOL.length]}">
          <div class="gvh"><b>Вариант ${i + 1}</b><span class="gkm">${String(v.km).replace('.', ',')} км</span><span class="hint">${v.delta > 0 ? '+' : ''}${String(v.delta).replace('.', ',')} к задуманному</span><span>+${v.up} / −${v.dn} м</span></div>
          <div class="gps">${v.passes.map(p => `<span class="gp${p.extra ? ' extra' : ''}${p.crossed === false ? ' bad' : ''}" style="--g:${ctx.gcol()[p.grade] || '#7d8a99'}" title="${esc((p.extra ? 'По пути: нитка сама переваливает через него. ' : '') + (p.crossed === false ? 'Нитка подходит к нему, но не переходит в другую долину. ' : '') + (p.note || ''))}"><b>${esc(p.grade || '?')}</b>${esc(p.name.replace(/^пер\.\s*/, ''))}${p.h ? ` <i>${p.h}</i>` : ''}${p.extra ? ' <u>по пути</u>' : p.trail === 'none' ? ' <u>без тропы</u>' : p.trail === 'one' ? ' <u>тропа с одной стороны</u>' : ''}</span>`).join('')}</div>
          ${(v.over || []).length ? `<div class="warnx">Перевалов больше, чем просил: ${esc(v.over.join('; '))} — с учётом тех, что по пути</div>` : ''}
          ${(v.uturn || []).length ? `<div class="warnx">${esc(v.uturn.join(', '))}: подход без перехода в другую долину</div>` : ''}
          ${v.camps.length ? `<div class="hint">Ночёвки: ${v.camps.map(c => `${String(c.km).replace('.', ',')} км, ${c.h} м${c.name ? ` — <b>${esc(c.name)}</b>` : ''}`).join(' · ')}</div>` : ''}
          ${v.camps.some(c => c.h > 3300) ? `<div class="warnx">Ночёвка на ${Math.max(...v.camps.map(c => c.h))} м — высоко: дни выходят по гребням или ледникам. Поменяй число дней или передвинь ночёвку.</div>` : ''}
          ${v.nolink ? `<div class="warnx">Без тропы ${v.nolink} из ${v.legs} отрезков — там путь по рельефу</div>` : ''}
          ${i === G.sel ? `<div class="chips"><button class="btn sm go" data-pl="gtake">Взять в маршрут</button><span class="hint">дальше правится как обычно</span></div><div class="ginline">${genInfo(v, i)}</div>` : ''}</div>`).join('')}</div>
        <button class="btn sm" data-pl="gmore" ${run ? 'disabled' : ''}>Ещё варианты — с другими перевалами</button>` : ''}`;
  }
  function genCycle(c) {      // перевал на карте в подборе: обязательно → не через него → как все
    const G = P.gen, it = { id: c.id, name: c.title, grade: c.grade };
    if (c.kind === 'peak') return toast('Подбор ведёт маршрут через перевалы — вершины в нём не участвуют');
    if (G.must.some(x => x.id === c.id)) { G.must = G.must.filter(x => x.id !== c.id); G.ban.push(it); toast(`${c.title}: маршрут не пойдёт через него`); }
    else if (G.ban.some(x => x.id === c.id)) { G.ban = G.ban.filter(x => x.id !== c.id); toast(`${c.title}: как все`); }
    else { if (G.must.length >= 6) return toast('Обязательных — не больше шести', true); G.must.push(it); toast(`${c.title}: маршрут обязательно пройдёт через него`); }
    drawCat(); ctx.repaint();
  }
  async function genRun(more) {
    const G = P.gen; if (G.job) return;
    if (!more) { G.res = []; G.shown = []; G.sel = 0; }
    G.msg = ''; G.secs = 0;
    const quota = {}; GRADES.forEach(g => { const a = +G.quota[g][0] || 0, b = +G.quota[g][1] || 0; if (a || b) quota[g] = [a, Math.max(a, b)]; });
    const body = { start: G.start, finish: G.loop ? G.start : G.finish, km: +G.km, days: G.days ? +G.days : null, quota, trail: G.trail,
      must: G.must.map(x => x.id), ban: G.ban.map(x => x.id), exclude: [...G.shown, ...G.ban.map(x => x.id)] };
    G.prog = null; G.dimmed = false;
    try { G.job = (await api('POST', `/api/projects/${ctx.pid()}/route-gen`, body, false, false)).job; } catch (e) { G.msg = e.message; ctx.repaint(); return; }
    ctx.repaint();
    setTimeout(() => { const el = document.querySelector('#panel .gprog'); el && el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 50);
    while (P && P.gen === G && G.job) {
      await new Promise(r => setTimeout(r, 900));
      let r; try { r = await api('GET', `/api/projects/${ctx.pid()}/route-gen?job=${G.job}`, undefined, false, false); } catch (e) { G.job = null; G.msg = e.message; break; }
      G.secs = r.secs; G.prog = r.prog || G.prog;
      if (r.state !== 'done') { progLive(); continue; }
      if (r.state === 'done') {
        G.job = null;
        if (!r.ok) G.msg = r.msg; else if (r.warn) G.msg = r.warn;
        else { const n0 = G.res.length; G.res.push(...r.variants); G.sel = n0; r.variants.forEach(v => v.passes.forEach(p => { if (!G.must.some(x => x.id === p.ref)) G.shown.push(p.ref); }));
          const b = L.latLngBounds(r.variants.flatMap(v => v.line)), wide = getMap().getSize().x >= 760;
          if (P.gen.sideOff == null) P.gen.sideOff = !wide;
          getMap().fitBounds(b.pad(0.1), wide && !P.gen.sideOff ? { paddingBottomRight: [400, 0] } : {}); genSide(); }
      }
      if (P) { G.prog = null; genRender(); drawCat(); ctx.repaint(); }
    }
  }
  // ход подбора: кандидаты, перебираемые цепочки, вариант, который сейчас прокладывается, и готовые
  function progLive() {
    const G = P.gen, pr = G.prog || {}, el = document.querySelector('#panel .gprog');
    if (el) { el.hidden = false; el.innerHTML = progHtml(); }
    if (!G.dimmed) { G.dimmed = true; P.catLayer.eachLayer(m => m.setOpacity && m.setOpacity(.3)); }      // каталог бледнеет — виден перебор
    genRender();
    (pr.cands || []).forEach(c => L.circleMarker([c[0], c[1]], { radius: 6, color: '#fff', weight: 2, fillColor: ctx.gcol()[c[2]] || '#7d8a99', fillOpacity: .95, interactive: false }).addTo(P.genLayer));
    (pr.sketch || []).forEach((l, i) => L.polyline(l, { color: '#133C6A', weight: i ? 1.6 : 2.6, opacity: i ? .3 : .7, dashArray: '5 6', interactive: false }).addTo(P.genLayer));
    if (pr.trying) L.polyline(pr.trying, { color: '#FEBC0E', weight: 4, opacity: .95, dashArray: '2 7', lineCap: 'round', interactive: false }).addTo(P.genLayer);
    (pr.built || []).forEach((l, i) => { L.polyline(l, { color: '#fff', weight: 7, opacity: .8, interactive: false }).addTo(P.genLayer); L.polyline(l, { color: VCOL[(G.res.length + i) % VCOL.length], weight: 4, interactive: false }).addTo(P.genLayer); });
  }
  function genTake() {
    const v = P.gen.res[P.gen.sel]; if (!v) return;
    const go = () => {
      snap();
      P.pts = v.plan.pts.map(p => ({ ...p }));
      v.plan.legs.forEach((g, i) => { const a = P.pts[i], b = P.pts[i + 1]; if (a && b && g.mode !== 'line') RC.set(lkey(a, b, g.mode, P.tol), { pts: g.pts, ok: g.ok !== false, used: g.mode }); });
      P.tab = 'draw'; P.sel = null; genRender(); changed();
      toast('Вариант в маршруте — двигай точки, меняй отрезки и ночёвки, потом «Готово — в поход»');
    };
    if (P.pts.length > 1) return confirmBox('Заменить нарисованный маршрут?', 'Точки, которые сейчас в планировщике, заменятся выбранным вариантом. Передумаешь — Ctrl+Z.', 'Заменить', go);
    go();
  }

  // ---------------------------------------------------------------- карта
  function render() {
    if (!P) return; const map = getMap(); P.layer.clearLayers();
    P.pts.slice(0, -1).forEach((_, i) => {
      const g = legOf(i), line = g.pts.map(q => [q[0], q[1]]);
      L.polyline(line, { color: '#fff', weight: 10, opacity: .9, interactive: false }).addTo(P.layer);
      const off = g.mode === 'terrain' || g.used === 'terrain';
      const day = legDay(i);
      const pl_ = L.polyline(line, { color: g.ok || off ? DAYCOL[(day - 1) % 2] : '#B4561A', weight: 5, dashArray: g.mode === 'line' ? '10 7' : off ? '2 8' : null, lineCap: off ? 'round' : 'butt', opacity: g.busy ? .55 : 1 }).addTo(P.layer);
      pl_.bindTooltip(`${nDays() > 1 ? `День ${day} · ` : ''}отрезок ${i + 1}–${i + 2} · ${g.mode === 'line' ? 'напрямую' : g.mode === 'terrain' ? 'по рельефу, без тропы' : g.ok ? 'по тропе' : (g.msg || 'тропы нет — по рельефу')}<br><small>нажми — вставить точку здесь</small>`, { sticky: true, className: 'tt' });
      pl_.on('click', ev => { L.DomEvent.stop(ev); if (P.campTool) return campHere(ev.latlng); addPoint(ev.latlng, i + 1); });
    });
    const sz = touch() ? 30 : 24;
    P.pts.forEach((p, i) => {
      const end = i === 0 ? ' start' : i === P.pts.length - 1 && i > 0 ? ' finish' : '';
      const inner = p.kind === 'via' ? `<span>${i + 1}</span>` : sym(p.kind);
      const m = L.marker(ll(p), { icon: L.divIcon({ className: 'plkw', html: `<div class="plk ${p.kind}${end}${P.sel === i ? ' sel' : ''}">${inner}</div>`, iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2] }),
        draggable: true, keyboard: false, zIndexOffset: 500 }).addTo(P.layer);
      m.bindTooltip(`${i === 0 ? 'Старт' : i === P.pts.length - 1 ? 'Финиш' : `Точка ${i + 1}`}${p.name ? ' · ' + esc(p.name) : ''}${p.kind !== 'via' ? ' · ' + KIND[p.kind] : ''}<br><small>тяни — передвинуть, двойной клик — убрать</small>`, { className: 'tt', direction: 'top', offset: [0, -12] });
      m.on('dragstart', () => snap());
      m.on('dragend', ev => { const c = ev.target.getLatLng(); const q = P.pts[i];
        // ночёвку двигают вдоль нитки — она встаёт на нитку, маршрут не меняется
        if (q.kind === 'camp' && moveCamp(i, c)) return;
 if (q.ref && geo(ll(q), [c.lat, c.lng]) > 150) { q.ref = null; } q.lat = +c.lat.toFixed(6); q.lon = +c.lng.toFixed(6); P.sel = i; changed(); });
      m.on('dblclick', ev => L.DomEvent.stop(ev));
      m.on('click', ev => { L.DomEvent.stop(ev); const now = Date.now(), dbl = P.lastClick && P.lastClick.i === i && now - P.lastClick.t < 400; P.lastClick = { i, t: now };
        if (dbl) { P.lastClick = null; return delPoint(i); } P.sel = i; render(); const r = document.querySelector(`.plp[data-i="${i}"]`); r && r.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); });
      m.on('contextmenu', ev => { L.DomEvent.stop(ev); delPoint(i); });
    });
    (P.auto.on && P.tab === 'draw' ? P.sugg : []).forEach(s_ => {      // предложенные ночёвки: нажать — принять, потянуть — поставить по-своему
      const m = L.marker([s_.lat, s_.lon], { icon: L.divIcon({ className: 'plkw', html: `<div class="plk camp ghost">${sym('camp')}</div>`, iconSize: [sz, sz], iconAnchor: [sz / 2, sz / 2] }), draggable: true, keyboard: false, zIndexOffset: 400 }).addTo(P.layer);
      m.bindTooltip(`Предложенная ночёвка${s_.name ? ' · ' + esc(s_.name) : ''} · ${kmTxt(s_.km)} км, ${s_.h} м<br><small>нажми — принять, потяни — поставить по-своему</small>`, { className: 'tt', direction: 'top', offset: [0, -12] });
      m.on('click', ev => { L.DomEvent.stop(ev); acceptCamps([s_]); });
      m.on('dragend', ev => { const c = ev.target.getLatLng(), n_ = nearestSample(c, reach()); if (!n_ || getMap().latLngToContainerPoint(c).distanceTo(getMap().latLngToContainerPoint(P.prof.R[n_.i])) > 60) { toast('Ночёвка должна стоять на линии маршрута — потяни ближе к ней', true); return render(); } acceptCamps([{ i: n_.i, name: '' }]); });
    });
    drawCat(); ctx.repaint();
  }
  function click(latlng) {
    if (!P) return;
    if (P.campTool && P.tab === 'draw') return campHere(latlng);
    if (P.tab === 'gen') {
      const G = P.gen, q = [+latlng.lat.toFixed(6), +latlng.lng.toFixed(6)];
      const t = G.pick || (!G.start ? 'start' : !G.finish && !G.loop ? 'finish' : null);
      if (!t) return toast('Старт и финиш стоят. Передвинуть — потяни флажок или нажми «Указать на карте»');
      G[t] = q; G.pick = t === 'start' && !G.finish && !G.loop ? 'finish' : null; genRender(); ctx.repaint(); return;
    }
    // рядом значок перевала — значит, хотели перевал
    const map = getMap(), cp = map.latLngToContainerPoint(latlng); let near = null;
    for (const c of P.cat.values()) { const p = map.latLngToContainerPoint([c.lat, c.lon]); const d = Math.hypot(p.x - cp.x, p.y - cp.y); if (d < 16 && (!near || d < near.d)) near = { c, d }; }
    if (near && map.getZoom() >= 9) return addCat(near.c);
    // маршрут уже нарисован, а нажали рядом с ниткой и далеко от финиша — хотят поправить середину, а не продолжить конец
    const mid = midSpot(latlng);
    if (mid != null) { addPoint(latlng, mid); P.midNote = { ref: P.pts[mid] }; ctx.repaint(); return; }
    addPoint(latlng);
  }
  // Куда вставить точку, если нажали возле уже нарисованной нитки: номер в списке или null (тогда точка идёт в конец).
  // «Возле» — ближе 70 пикселей к линии и при этом заметно дальше от последней точки, чем от линии.
  function midSpot(latlng) {
    const pr = P.prof; if (!pr || pr.stale || P.pts.length < 2) return null;
    const map = getMap(), cp = map.latLngToContainerPoint(latlng);
    const n_ = nearestSample(latlng, reach()); if (!n_) return null;
    const dLine = cp.distanceTo(map.latLngToContainerPoint(pr.R[n_.i])), dEnd = cp.distanceTo(map.latLngToContainerPoint(ll(P.pts[P.pts.length - 1])));
    const Dm = pr.D[pr.D.length - 1];
    if (dLine > 70 || dEnd < 2 * dLine + 40 || Dm - pr.D[n_.i] < Math.min(400, Dm * 0.1)) return null;
    let j = 0; while (j < pr.M.length - 2 && n_.i >= pr.M[j + 1]) j++;
    return j + 1;
  }
  // Ночёвку перетащили. Если её бросили у самой нитки — она встаёт на нитку в этом месте, между теми точками, где нитка там
  // проходит (а не «сначала до следующей точки, потом назад»), и сам маршрут не меняется. Бросили в стороне — обычный перенос точки.
  function moveCamp(i, c) {
    const pr = P.prof; if (!pr || pr.stale || i <= 0 || i >= P.pts.length - 1) return false;
    const a = P.pts[i - 1], q = P.pts[i], b = P.pts[i + 1], mode = a.mode || P.def;
    if ((q.mode || P.def) !== mode) return false;                           // по обе стороны от ночёвки отрезки разного вида — не склеить
    const map = getMap(), cp = map.latLngToContainerPoint(c); let best = nearestSample(c, reach());
    if (best) best = { ...best, i: Math.min(Math.max(best.i, 1), pr.R.length - 2) };
    if (!best || cp.distanceTo(map.latLngToContainerPoint(pr.R[best.i])) > 45) return false;      // бросили в стороне от нитки
    // убираем ночёвку из списка: два её отрезка склеиваются в один по той же линии
    if (mode !== 'line') {
      const seg = pr.Rfull.slice(pr.marksR[i - 1], pr.marksR[i + 1] + 1), o1 = RC.get(lkey(a, q, mode, P.tol)), o2 = RC.get(lkey(q, b, mode, P.tol));
      if (!o1 || o1 === 'busy' || !o2 || o2 === 'busy' || seg.length < 2) return false;
      RC.set(lkey(a, b, mode, P.tol), { pts: seg, ok: o1.ok && o2.ok, used: o1.used === o2.used ? o1.used : o1.used || o2.used, msg: o1.msg || o2.msg, deg: Math.max(o1.deg || 0, o2.deg || 0) || undefined });
    }
    const keep = P.prof, M = pr.M.filter((_, k) => k !== i), marksR = pr.marksR.filter((_, k) => k !== i);
    P.pts.splice(i, 1);
    P.prof = { ...pr, M, marksR };                                           // профиль тот же, только без этой ключевой точки
    const before = P.pts.length;
    insertCamps([{ i: best.i, name: q.name || '' }]);
    P.prof = keep;
    if (P.pts.length === before) {                                           // попали точно в другую точку маршрута — она стала ночёвкой
      const x = P.pts.findIndex(p => p.kind === 'camp' && geo(ll(p), pr.R[best.i]) < 5); if (x >= 0 && q.name && !P.pts[x].name) P.pts[x].name = q.name;
    }
    P.sel = null; changed();
    return true;
  }

  // ---------------------------------------------------------------- панель
  function panel() {
    if (!P) return '';
    const n = P.pts.length, pr = P.prof && !P.prof.stale ? P.prof : P.prof;
    const legs = P.pts.slice(0, -1).map((_, i) => legOf(i));
    const busy = legs.filter(g => g.busy).length, bad = legs.filter(g => !g.ok).length;
    const step = n === 0 ? 'Нажми на карте старт маршрута.'
      : n === 1 ? 'Теперь — следующую точку: поворот, ночёвку или перевал. Перевалы каталога — значки с категорией на карте: нажми на нужный, и маршрут пройдёт через него.'
      : 'Добавляй точки дальше — кликом по карте. Тяни точку, чтобы передвинуть. Чтобы поправить середину готового маршрута, нажми на линию или рядом с ней — точка встанет между соседними, и нитка пройдёт через неё. Как поставить ночёвки — в блоке «Дни и ночёвки» ниже.';
    const other = ctx.proj().pieces.some(p => p.src !== 'plan' && (p.role === 'main' || p.role === 'radial'));
    const st = i => pr && pr.legS && pr.legS[i] ? `${kmTxt(pr.legS[i].km * 1000)} км · +${pr.legS[i].up} −${pr.legS[i].dn}` : `${kmTxt(legs[i].pts.reduce((s, q, j, a) => j ? s + geo(a[j - 1], q) : 0, 0))} км`;
    const hAt = i => pr && pr.M ? Math.round(pr.E[pr.M[i]]) : null;
    const degTxt = i => { const d = pr && pr.legS && pr.legS[i] ? pr.legS[i].deg : null; return d == null ? '' : `<span class="${d >= 30 ? 'warnx' : 'hint'}" title="Самый крутой участок отрезка (по модели рельефа, на 60 м)">круче всего ${d}°${d >= 35 && legs[i].mode === 'line' ? ' — попробуй «рельеф»' : ''}</span>`; };
    return `<div class="hhead"><h2>Маршрут</h2><span class="sp"></span><button class="icon" data-pl="undo" title="Отменить (Ctrl+Z)" ${P.undo.length ? '' : 'disabled'}>↶</button><button class="icon" data-pl="redo" title="Вернуть (Ctrl+Y)" ${P.redo.length ? '' : 'disabled'}>↷</button></div>
      <div class="seg sm even gtabs"><button class="${P.tab === 'draw' ? 'on' : ''}" data-pl="tab" data-v="draw">Рисую сам</button><button class="${P.tab === 'gen' ? 'on' : ''}" data-pl="tab" data-v="gen">Подобрать <sup>β</sup></button></div>
      ${P.tab === 'gen' ? genPanel() : `
      <div class="plbar"><button class="btn sm" data-pl="cancel">Отмена</button><button class="btn go" data-pl="done" ${n < 2 ? 'disabled' : ''}>Готово — в поход</button></div>
      <div class="field"><span>Между точками</span><div class="seg sm even"><button class="${P.def === 'trail' ? 'on' : ''}" data-pl="def" data-v="trail">По тропам</button><button class="${P.def === 'terrain' ? 'on' : ''}" data-pl="def" data-v="terrain">По рельефу</button><button class="${P.def === 'line' ? 'on' : ''}" data-pl="def" data-v="line">Напрямую</button></div>
        <div class="hint">${P.def === 'trail' ? 'По тропам OpenStreetMap; где тропа не доходит до точки (перевал, вершина) — подход по рельефу, в обход скал. Тропы нет вовсе — весь отрезок по рельефу.' : P.def === 'terrain' ? 'Без троп: самый удобный путь по склонам — долинами, в обход круч (круче 35° почти не ходит), на седловину.' : 'Прямыми — как по линейке. Набор на гребнях выйдет завышенным, круче всего — смотри у отрезка.'} Это — для новых точек; у каждого отрезка свой переключатель ниже.</div></div>
      <div class="field"><span>Точки</span><div class="seg sm even">${[[0, 'точно'], [100, '~100 м'], [250, '~250 м'], [500, '~500 м']].map(([v, t]) => `<button class="${(P.tol || 0) === v ? 'on' : ''}" data-pl="tol" data-v="${v}">${t}</button>`).join('')}</div>
        <div class="hint">${P.tol ? `Точка — примерная отметка: если тропа проходит ближе ${P.tol} м от неё, нитка идёт по тропе и к самой точке не сворачивает.` : 'Нитка заходит в каждую точку, даже если тропа проходит рядом.'} Для отрезков «по тропам».</div></div>
      ${findHtml()}
      <div class="edstep plstep"><span>${step}</span></div>
      ${P.midNote && P.pts.includes(P.midNote.ref) ? `<div class="banner blue plmid"><div>Точка ${P.pts.indexOf(P.midNote.ref) + 1} встала <b>в середину маршрута</b>: ты нажал рядом с уже нарисованной ниткой. Теперь нитка пройдёт через неё — потяни точку, если нужно точнее.</div><div class="chips"><button class="btn sm" data-pl="toend">Нет, это продолжение — в конец</button></div></div>` : ''}
      ${P.hasDraft ? `<div class="hint plnote"><span class="pldraft">${draftText()}</span> · в поход попадёт по «Готово» · <a href="#" data-pl="drop">Отбросить черновик</a></div>` : ''}
      ${other ? '<div class="banner"><div>В походе уже есть загруженный трек — нарисованный маршрут добавится к нему как основная нитка. Если это вариант, отметь его в «Днях».</div></div>' : ''}
      ${n > 1 ? `<div class="pltot">${pr ? `<b>${kmTxt(pr.all.km * 1000)} км</b><span>+${pr.all.up} м</span><span>−${pr.all.dn} м</span>` : ''}<span>${P.dayRows.length ? `${P.dayRows.length} ${pl(P.dayRows.length, 'день', 'дня', 'дней')}` : ''}</span>${busy ? `<span class="hint">ищу тропы: ${busy}</span>` : ''}${bad ? `<span class="warnx">без тропы: ${bad}</span>` : ''}</div>${profSvg()}` : ''}
      ${enrouteHtml()}
      ${daysHtml()}
      <div class="plist">${P.pts.map((p, i) => `
        <div class="plp${P.sel === i ? ' sel' : ''}" data-i="${i}"><span class="plk mini ${p.kind}${i === 0 ? ' start' : i === n - 1 && i > 0 ? ' finish' : ''}">${p.kind === 'via' ? i + 1 : sym(p.kind)}</span>
          <input class="pname" data-plf="name" data-i="${i}" value="${esc(p.name || '')}" placeholder="${i === 0 ? 'старт' : i === n - 1 ? 'финиш' : KIND[p.kind]}" maxlength="80">
          <select data-plf="kind" data-i="${i}" aria-label="Что это">${Object.entries(KIND).map(([k, t]) => `<option value="${k}"${p.kind === k ? ' selected' : ''}>${t}</option>`).join('')}</select>
          <span class="hint plh">${p.grade ? esc(p.grade) + ' · ' : ''}${p.h || hAt(i) ? (p.h || hAt(i)) + ' м' : ''}</span>
          <button class="icon-btn" data-pl="del" data-i="${i}" title="Убрать точку">×</button></div>
        ${i < n - 1 && (i === 0 || p.kind === 'camp') ? dayHead(legDay(i)) : ''}
        ${i < n - 1 ? `<div class="pll${legDay(i) % 2 ? '' : ' even'}"><span class="seg sm"><button class="${legs[i].mode === 'trail' ? 'on' : ''}" data-pl="lmode" data-i="${i}" data-v="trail" title="По тропам; к точке вне тропы — подход по рельефу">тропа</button><button class="${legs[i].mode === 'terrain' ? 'on' : ''}" data-pl="lmode" data-i="${i}" data-v="terrain" title="Без тропы — по склонам, в обход круч">рельеф</button><button class="${legs[i].mode === 'line' ? 'on' : ''}" data-pl="lmode" data-i="${i}" data-v="line" title="Прямой линией">прямо</button></span>
          <span>${st(i)}</span>${degTxt(i)}${legs[i].busy ? `<span class="hint">${legs[i].mode === 'terrain' ? 'считаю по рельефу…' : 'ищу тропу…'}</span>` : !legs[i].ok ? `<span class="warnx">${esc(legs[i].msg || 'тропы нет — по рельефу')}</span>` : ''}</div>` : ''}`).join('')}</div>
      ${n ? '<div class="hint">Двойной (или правый) клик по точке на карте — убрать её. Ctrl+Z — отменить.</div>' : ''}`}`;
  }
  // нитка переваливает через седловину: местный максимум высоты, до и после — ниже на 80+ м (как на сервере)
  function crossesAt(E, D, i) {
    const n = E.length; let lo = i, hi = i;
    while (lo > 0 && D[i] - D[lo] < 350) lo--; while (hi < n - 1 && D[hi] - D[i] < 350) hi++;
    let top = -1e9; for (let k = lo; k <= hi; k++) top = Math.max(top, E[k]);
    if (E[i] < top - 60) return false;
    let a = i, b = i; while (a > 0 && D[i] - D[a] < 1200) a--; while (b < n - 1 && D[b] - D[i] < 1200) b++;
    let m1 = E[a], m2 = E[b]; for (let k = lo; k <= i; k++) m1 = Math.min(m1, E[k]); for (let k = i; k <= hi; k++) m2 = Math.min(m2, E[k]);
    return a < i && i < b && m1 < top - 80 && m2 < top - 80;
  }
  function enroute() {
    const pr = P.prof; if (!pr || pr.stale || !pr.R) return [];
    const have = new Set(P.pts.map(p => p.ref).filter(Boolean)), out = [];
    const keyD = P.pts.map((p, i) => pr.D[pr.M[i]]);
    for (const c of P.cat.values()) {
      if (c.kind !== 'pass' || have.has(c.id)) continue;
      let best = null;
      for (let i = 0; i < pr.R.length; i++) { const q = pr.R[i]; if (Math.abs(q[0] - c.lat) > 0.004 || Math.abs(q[1] - c.lon) > 0.006) continue; const d = geo(q, [c.lat, c.lon]); if (!best || d < best.d) best = { d, i }; }
      if (!best || best.d > 220 || !crossesAt(pr.E, pr.D, best.i)) continue;
      if (keyD.some(d => Math.abs(d - pr.D[best.i]) < 600) || out.some(x => Math.abs(pr.D[x.i] - pr.D[best.i]) < 800)) continue;      // эта седловина уже отмечена
      out.push({ c, i: best.i });
    }
    return out.sort((a, b) => a.i - b.i);
  }
  function enrouteHtml() {
    const L_ = enroute(); P.enroute = L_; if (!L_.length) return '';
    return `<div class="enroute"><div><b>По пути нитка переваливает и через:</b></div><div class="gps">${L_.map((x, k) => `<span class="gp" style="--g:${ctx.gcol()[x.c.grade] || '#7d8a99'}"><b>${esc(x.c.grade || '?')}</b>${esc(x.c.title.replace(/^пер\.\s*/, ''))}${x.c.h ? ` <i>${x.c.h}</i>` : ''}<button data-pl="enadd" data-i="${k}" title="Отметить перевалом маршрута">+</button></span>`).join('')}</div>
      <div class="chips"><button class="btn sm" data-pl="enall">Отметить все</button><span class="hint">иначе их не будет ни в точках похода, ни в квотах</span></div></div>`;
  }
  function onClick(e) {
    if (!P) return;
    const b = e.target.closest('[data-pl]'); if (!b || !(b.closest('#panel') || b.closest('.gside'))) return;
    e.preventDefault(); e.stopPropagation();
    const a = b.dataset.pl, i = +b.dataset.i;
    if (a === 'cancel') cancel(); else if (a === 'done') done(); else if (a === 'undo') undo(); else if (a === 'redo') redo();
    else if (a === 'def') { P.def = b.dataset.v; ctx.repaint(); keepDraft(); }
    else if (a === 'tol') { P.tol = +b.dataset.v; try { localStorage.nitkaTol = P.tol; } catch (er) { /* ок */ } changed(); }
    else if (a === 'lmode') { snap(); P.pts[i].mode = b.dataset.v; changed(); }
    else if (a === 'del') delPoint(i);
    else if (a === 'auto') { P.auto.on = b.dataset.v === '1'; P.campTool = false; planDays(); render(); keepDraft(); }
    else if (a === 'days') { const v = +b.dataset.v; P.auto.days = v ? Math.max(1, (P.auto.shown || 1) + v) : null; planDays(); render(); keepDraft(); }
    else if (a === 'pace') { P.auto.pace = b.dataset.v; try { localStorage.nitkaPace = P.auto.pace; } catch (er) { /* ок */ } planDays(); render(); genSide(); }
    else if (a === 'camptool') { P.campTool = !P.campTool; ctx.repaint(); }
    else if (a === 'accept') acceptCamps(P.sugg);
    else if (a === 'toend') { const x = P.midNote ? P.pts.indexOf(P.midNote.ref) : -1; if (x >= 0) { snap(); const [q] = P.pts.splice(x, 1); P.pts.push(q); P.sel = P.pts.length - 1; changed(); } }
    else if (a === 'prof') { if (P.campTool) { const x = profIndex(e, b); if (x != null) campAt(x); } }
    else if (a === 'tab') { P.tab = b.dataset.v; if (P.tab === 'gen') genInit(); P.layer.eachLayer(l => l.setStyle && l.setStyle({ opacity: P.tab === 'gen' ? .25 : 1 })); genRender(); drawCat(); ctx.repaint(); }
    else if (a === 'gpick') { P.gen.pick = b.dataset.v; ctx.repaint(); toast(`Нажми на карте ${b.dataset.v === 'start' ? 'старт' : 'финиш'}`); }
    else if (a === 'gtrail') { P.gen.trail = b.dataset.v === '1'; ctx.repaint(); }
    else if (a === 'grun') genRun(false); else if (a === 'gmore') genRun(true);
    else if (a === 'gsel') { if (e.target.closest('[data-pl="gtake"]')) return; P.gen.sel = i; genRender(); ctx.repaint(); }
    else if (a === 'gtake') genTake();
    else if (a === 'gside') { P.gen.sideOff = !P.gen.sideOff; genSide(); }
    else if (a === 'enadd') { const x = (P.enroute || [])[i]; if (x) addCat(x.c); }
    else if (a === 'enall') { const L_ = (P.enroute || []).slice(); if (!L_.length) return; snap(); const u0 = P.undo.length; L_.forEach(x => addCat(x.c)); P.undo.splice(u0, P.undo.length - u0); toast(`Отмечено перевалов: ${L_.length}`); }
    else if (a === 'gmore3') { P.gen.more3 = true; ctx.repaint(); }
    else if (a === 'gunpick') { const id = b.dataset.id; P.gen.must = P.gen.must.filter(x => x.id !== id); P.gen.ban = P.gen.ban.filter(x => x.id !== id); drawCat(); ctx.repaint(); }
    else if (a === 'goto') { const f = P.found[i], map = getMap(); P.found = null; if (f.bbox) map.fitBounds([[f.bbox[0], f.bbox[2]], [f.bbox[1], f.bbox[3]]], { maxZoom: 13 }); else map.setView([f.lat, f.lon], 12); ctx.repaint(); }
    else if (a === 'drop') confirmBox('Отбросить черновик?', 'Нарисованное после последнего «Готово» пропадёт — и здесь, и на других устройствах.', 'Отбросить', () => {
      try { delete localStorage[draftKey()]; } catch (er) { /* ок */ }
      clearTimeout(draftT); draftT = 0; api('DELETE', `/api/projects/${ctx.pid()}/plan-draft`, undefined, false, false).catch(() => {});
      const pr = ctx.proj(); P.pts = pr.plan ? pr.plan.pts.map(p => ({ ...p })) : []; P.fromDraft = false; P.hasDraft = false; P.undo = []; P.redo = [];
      P.prof = null; render(); schedProfile(); toast('Черновик отброшен');
    });
  }
  async function onSubmit(e) {
    const f = e.target.closest('[data-plfind]'); if (!f || !P) return; e.preventDefault();
    P.findQ = f.q.value.trim(); if (P.findQ.length < 2) return;
    try { P.found = (await api('GET', `/api/geocode?q=${encodeURIComponent(P.findQ)}`, undefined, false, 'Ищу место…')).items; } catch (er) { toast(er.message, true); P.found = null; }
    if (P && P.found && P.found.length === 1) { const x = P.found[0]; P.found = null; getMap().setView([x.lat, x.lon], 12); }
    ctx.repaint();
  }
  function onChange(e) {
    if (!P) return;
    const gf = e.target.closest('[data-gf]');
    const gq = e.target.closest('[data-gq]');
    if (gq && P.gen) { const g = gq.dataset.gq, k = +gq.dataset.k; let v = Math.max(0, Math.min(6, Math.round(+gq.value || 0))); const q = P.gen.quota[g];
      q[k] = v; if (k === 0 && q[1] < v) q[1] = v; if (k === 1 && q[0] > v) q[0] = v; drawCat(); ctx.repaint(); return; }
    if (gf && P.gen) { const f = gf.dataset.gf; P.gen[f] = f === 'loop' ? gf.checked : gf.value; if (f === 'loop') { P.gen.pick = null; genRender(); } ctx.repaint(); return; }
    const el = e.target.closest('[data-plf]'); if (!el) return;
    const i = +el.dataset.i, p = P.pts[i]; if (!p) return;
    snap();
    if (el.dataset.plf === 'name') { p.name = el.value.trim().slice(0, 80); keepDraft(); render(); }
    else if (el.dataset.plf === 'kind') { p.kind = el.value; if (p.kind === 'via' || p.kind === 'camp') { p.grade = null; } changed(); }
  }
  function onKey(e) {
    if (!P || (e.target.closest && e.target.closest('input,textarea,select'))) return;
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (mod && (k === 'z' || k === 'я') && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (mod && (k === 'y' || k === 'н' || ((k === 'z' || k === 'я') && e.shiftKey))) { e.preventDefault(); redo(); }
    else if ((k === 'delete' || k === 'backspace') && P.sel != null) { e.preventDefault(); delPoint(P.sel); }
    else if (k === 'escape' && P.campTool) { P.campTool = false; ctx.repaint(); }
  }
  document.addEventListener('mousemove', e => { if (P && e.target.closest && e.target.closest('svg.plprof')) profHover(e); });
  document.addEventListener('mouseleave', e => { if (P && P.hover && e.target.closest && e.target.closest('svg.plprof')) { P.hover.remove(); P.hover = null; } }, true);

  return { open, close, click, panel, active: () => !!P };
}
