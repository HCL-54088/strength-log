'use strict';
// 肌力日誌 v4：課表範本、排課、訓練中 ± 記錄、休息計時、雲端同步（Google 試算表＋雲端硬碟）
const APP_VERSION = '4.0.0';

/* ================= 共用小工具 ================= */
const $ = s => document.querySelector(s), el = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2);
const date = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const shift = (day, n) => date(new Date(Date.parse(day + 'T12:00:00+08:00') + n * 86400000));
const fmt = (n, d = 1) => Number(n).toLocaleString('zh-TW', { maximumFractionDigits: d });
const avg = a => a.length ? a.reduce((s, n) => s + n, 0) / a.length : null;
const isNum = n => typeof n === 'number' && Number.isFinite(n);
const pad = n => String(n).padStart(2, '0');
const mmss = n => n >= 3600 ? Math.floor(n / 3600) + ':' + pad(Math.floor(n % 3600 / 60)) + ':' + pad(n % 60) : pad(Math.floor(n / 60)) + ':' + pad(n % 60);
const WD = '日一二三四五六';
const weekday = d => WD[new Date(Date.parse(d + 'T12:00:00+08:00')).getUTCDay()];
const dayLabel = d => (+d.slice(5, 7)) + '/' + (+d.slice(8)) + '（' + weekday(d) + '）';
const numOrBlank = v => { const t = String(v ?? '').trim(); if (t === '') return ''; const n = Number(t); return Number.isFinite(n) ? n : ''; };

const groups = ['胸部', '背部', '肩部', '腿部', '手臂', '核心', '全身', '其他'];
const EX_TYPES = ['器械', '自由重量', '徒手', '其他'];
const INC_DEFAULT = { '器械': 5, '自由重量': 2.5, '徒手': 1, '其他': 2.5 };
const SET_TYPES = { N: '正式組', W: '熱身組', D: '遞減組', F: '力竭組' };
const TYPE_ORDER = ['N', 'W', 'D', 'F'];
const COLS = ['exercises', 'logs', 'body', 'templates', 'plans'];
const defaultProfile = { height: 170, startWeight: 75, startFat: 22, targetWeight: 70, targetFat: 15, paceMin: .2, paceMax: .4, rest: 90 };
const defaultSync = () => ({ url: '', key: '', lastRev: 0, lastSync: 0, dirty: {}, photoMap: {}, error: '', sheetUrl: '', sheetName: '' });
const blank = () => ({ version: 2, exercises: [], logs: [], body: [], templates: [], plans: [], session: null, profile: { ...defaultProfile }, sync: defaultSync() });

let data = blank(), db, tab = 'train', day = date(), planDay = date(), calMonth = date().slice(0, 7), selected = '';
let editExercise = null, editingLog = null, photoDraft = null, bodyDraft = null, draft = null, pickerMode = '', pickChecked = new Set();
let installPrompt, timerEnd = 0, timerId, toastId, syncTimer, persistTimer, syncing = false, audioCtx;

function toast(s) { el('toast').textContent = s; el('toast').style.display = 'block'; clearTimeout(toastId); toastId = setTimeout(() => el('toast').style.display = 'none', 3000); }

/* ================= 本機儲存（IndexedDB） ================= */
function openDB() { return new Promise((res, rej) => { const q = indexedDB.open('strength-journal', 1); q.onupgradeneeded = () => q.result.createObjectStore('state'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
function read() { return new Promise((res, rej) => { const q = db.transaction('state').objectStore('state').get('main'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
function save() { return new Promise((res, rej) => { const t = db.transaction('state', 'readwrite'); t.objectStore('state').put(data, 'main'); t.oncomplete = res; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); }
function persistSoon() { clearTimeout(persistTimer); persistTimer = setTimeout(() => save().catch(() => toast('儲存失敗，請檢查儲存空間')), 400); }

// 舊版資料（v1）補上新欄位
function normalize(d) {
  const x = { ...blank(), ...(d || {}) };
  x.version = 2;
  for (const c of COLS) x[c] = Array.isArray(x[c]) ? x[c] : [];
  x.profile = { ...defaultProfile, ...(d?.profile || {}) };
  x.sync = { ...defaultSync(), ...(d?.sync || {}) };
  x.exercises = x.exercises.map(e => ({
    seat: '', grip: '', setup: '', photos: [], ...e,
    increment: isNum(e.increment) && e.increment > 0 ? e.increment : (INC_DEFAULT[e.type] ?? 2.5),
    rest: isNum(e.rest) && e.rest > 0 ? e.rest : ''
  }));
  x.logs = x.logs.map(l => ({ setup: '', note: '', ...l, sets: (l.sets || []).map(s => ({ rir: null, ...s, type: SET_TYPES[s.type] ? s.type : 'N' })) }));
  x.body = x.body.map(b => ({ note: '', ...b, photos: Array.isArray(b.photos) ? b.photos.filter(validPhoto) : [] }));
  const normItems = items => (Array.isArray(items) ? items : []).map(it => ({ exerciseId: it.exerciseId, rest: it.rest ?? '', repMin: it.repMin ?? '', repMax: it.repMax ?? '', note: it.note || '', sets: (it.sets || []).map(s => ({ type: SET_TYPES[s.type] ? s.type : 'N', weight: s.weight ?? '', reps: s.reps ?? '' })) }));
  x.templates = x.templates.map(t => ({ note: '', ...t, items: normItems(t.items) }));
  x.plans = x.plans.map(p => ({ note: '', status: 'planned', result: null, ...p, items: normItems(p.items) }));
  return x;
}

/* ================= 寫入＋記錄變更（給同步用） ================= */
const strip = o => { if (!o || typeof o !== 'object') return o; const { updatedAt, ...r } = o; return r; };
const same = (a, b) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));
function track(old, next) {
  const now = Date.now(), dirty = { ...(next.sync?.dirty || {}) };
  for (const c of COLS) {
    const oldMap = new Map(old[c].map(r => [r.id, r])), ids = new Set();
    next[c] = next[c].map(r => {
      ids.add(r.id);
      const o = oldMap.get(r.id);
      if (o === r) return r;
      if (o && same(o, r)) return o.updatedAt === r.updatedAt ? r : { ...r, updatedAt: o.updatedAt };
      dirty[c + '|' + r.id] = now;
      return { ...r, updatedAt: now };
    });
    for (const id of oldMap.keys()) if (!ids.has(id)) dirty[c + '|' + id] = now;
  }
  if (!same(old.profile, next.profile)) { next.profile = { ...next.profile, updatedAt: now }; dirty['profile|main'] = now; }
  next.sync = { ...next.sync, dirty };
  return next;
}
async function commit(next, msg = '已儲存') {
  const old = data;
  next = track(old, { ...next, sync: data.sync });
  data = next;
  try { await save(); if (msg) toast(msg); render(); scheduleSync(); return true; }
  catch (e) { data = old; toast('儲存失敗，請檢查儲存空間'); return false; }
}

/* ================= 資料查詢 ================= */
const sorted = arr => [...arr].sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)));
const exercise = id => data.exercises.find(e => e.id === id);
const name = id => exercise(id)?.name || '已移除的動作';
const logsFor = id => sorted(data.logs.filter(l => l.exerciseId === id));
const validPhoto = p => typeof p === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p);
const thumb = (e, cls = '') => e?.photos?.[0] && validPhoto(e.photos[0]) ? '<img class="thumb ' + cls + '" alt="器械照片" src="' + e.photos[0] + '" data-pk="ex" data-pid="' + esc(e.id) + '" data-index="0">' : '<div class="placeholder ' + cls + '" aria-hidden="true">▧</div>';
const setup = e => [e?.seat ? '座椅 ' + e.seat : '', e?.grip ? '握把 ' + e.grip : '', e?.setup].filter(Boolean).join(' · ');
const typeTag = s => s.type && s.type !== 'N' ? s.type + ' ' : '';
const setText = l => l ? l.sets.map(s => typeTag(s) + fmt(s.weight, 2) + ' kg × ' + s.reps + (s.rir != null ? '（RIR ' + s.rir + '）' : '')).join(' / ') : '尚無訓練紀錄';
const workSets = l => { const w = l.sets.filter(s => s.type !== 'W'); return w.length ? w : l.sets; };
const maxWeight = l => Math.max(...workSets(l).map(s => s.weight));
const volume = l => l.sets.filter(s => s.type !== 'W').reduce((n, s) => n + s.weight * s.reps, 0);
const e1rm = s => s.weight * (1 + s.reps / 30);
const metric = (label, value, sub = '') => '<div class="metric"><small>' + esc(label) + '</small><b>' + esc(value) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</div>';
const heading = (title, sub) => '<h1>' + title + '</h1><p class="muted">' + sub + '</p>';
const countSets = items => items.reduce((n, it) => n + it.sets.filter(s => s.type !== 'W').length, 0);
const summary = items => items.length + ' 個動作 · ' + countSets(items) + ' 組';
const itemNames = items => items.map(it => name(it.exerciseId)).join('、');
const restOf = it => Number(it.rest) || Number(exercise(it.exerciseId)?.rest) || data.profile.rest;
function setLabel(sets, j) { const t = sets[j].type || 'N'; if (t !== 'N') return t; return String(sets.slice(0, j + 1).filter(s => (s.type || 'N') === 'N').length); }

/* ================= 畫面 ================= */
function render() {
  document.querySelectorAll('nav button').forEach(b => { b.classList.toggle('active', b.dataset.tab === tab); b.classList.toggle('live', b.dataset.tab === 'train' && !!data.session); });
  el('app').innerHTML = ({ train: trainPage, plan: planPage, exercises: exercisePage, progress: progressPage, body: bodyPage, settings: settingsPage }[tab])();
  drawCharts(); updateBadge(); tickElapsed();
}
function setTab(t) { tab = t; render(); window.scrollTo({ top: 0 }); }
function showModal(title, body) { el('dialog-content').innerHTML = '<div class="dialog-head"><h2>' + esc(title) + '</h2><button class="close" data-action="close" aria-label="關閉">✕</button></div>' + body; if (!el('modal').open) el('modal').showModal(); }
function showPicker(title, body) { el('picker-content').innerHTML = '<div class="dialog-head"><h2>' + esc(title) + '</h2><button class="close" data-action="close-picker" aria-label="關閉">✕</button></div>' + body; if (!el('picker').open) el('picker').showModal(); }
function closeModal() { if (el('modal').open) el('modal').close(); }

// ± 步進器：級距放在 data-inc，欄位屬性由 attrs 決定
function stepper(value, inc, attrs, label, mode = 'decimal') {
  return '<div class="step" data-inc="' + inc + '"><button type="button" class="sb" data-step="-1" tabindex="-1" aria-label="' + esc(label) + '減少">−</button><input type="text" inputmode="' + mode + '" autocomplete="off" ' + attrs + ' value="' + esc(value) + '" aria-label="' + esc(label) + '"><button type="button" class="sb" data-step="1" tabindex="-1" aria-label="' + esc(label) + '增加">+</button></div>';
}

/* ---------- 訓練頁 ---------- */
function exerciseRow(e, action = 'log') { const last = logsFor(e.id)[0]; return '<div class="exercise">' + thumb(e) + '<div class="grow"><h3>' + esc(e.name) + '</h3><div class="chips"><span class="chip">' + esc(e.group) + '</span><span class="chip">' + esc(e.type) + '</span><span class="chip">級距 ' + fmt(e.increment, 2) + ' kg</span></div><p class="muted">' + (last ? '上次 ' + esc(last.date) + ' · ' + esc(setText(last)) : '尚無訓練紀錄') + '</p>' + (setup(e) ? '<small>' + esc(setup(e)) + '</small>' : '') + '</div><button data-action="' + action + '" data-id="' + esc(e.id) + '">' + (action === 'log' ? '記錄' : action === 'edit-ex' ? '編輯' : '查看') + '</button></div>'; }

function trainPage() {
  if (data.session) return sessionPage();
  const logs = sorted(data.logs.filter(l => l.date === day)), total = logs.reduce((n, l) => n + l.sets.length, 0), plans = data.plans.filter(p => p.date === day);
  return heading('今日訓練', '照課表練，一組一組打勾；也可以直接開空白訓練。') +
    '<div class="section hero"><div class="row between"><h2>' + dayLabel(day) + '</h2><input aria-label="訓練日期" id="train-date" type="date" value="' + day + '" style="max-width:162px"></div>' +
    (plans.length ? plans.map(p => planCard(p)).join('') : '<p class="muted">這天沒有排課表。</p>') +
    '<div class="row wrap">' + (data.templates.length ? '<button data-action="start-from-tpl">從範本開始</button>' : '') + '<button data-action="start-blank">空白訓練</button><button data-tab="plan">去排課表</button></div></div>' +
    '<div class="section"><div class="row between"><h2>當日紀錄</h2><button class="iconbtn" data-action="rest">休息計時</button></div><div class="grid">' + metric('完成動作', new Set(logs.map(l => l.exerciseId)).size + ' 個') + metric('完成組數', total + ' 組') + '</div>' +
    (logs.length ? logs.map(logCard).join('') : '<div class="empty"><div class="glyph">▤</div><h3>尚未登記訓練</h3><p>開始訓練後打勾的組數，按「完成訓練」就會出現在這裡。</p></div>') +
    '<button class="full" data-action="pick">＋ 補登單一動作</button></div>';
}
function logCard(l) { const e = exercise(l.exerciseId), plan = l.planId ? data.plans.find(p => p.id === l.planId) : null; return '<div class="history"><div class="row">' + thumb(e) + '<div class="grow"><h3>' + esc(name(l.exerciseId)) + '</h3><small>' + esc(l.date) + ' · ' + l.sets.length + ' 組' + (plan ? ' · ' + esc(plan.name) : '') + '</small><p>' + esc(setText(l)) + '</p>' + (l.setup ? '<small>' + esc(l.setup) + '</small>' : '') + (l.note ? '<small>' + esc(l.note) + '</small>' : '') + '</div></div><div class="row wrap"><button data-action="edit-log" data-id="' + esc(l.id) + '">編輯</button><button data-action="del-log" data-id="' + esc(l.id) + '" class="danger">刪除</button></div></div>'; }

/* ---------- 訓練中 ---------- */
function sessionPage() {
  const s = data.session;
  return '<div class="section hero session-head"><div class="row between"><div class="grow"><small>進行中 · ' + dayLabel(s.date) + '</small><h2>' + esc(s.name) + '</h2></div><b id="elapsed">00:00</b></div>' +
    '<div class="grid" style="margin-top:12px">' + metric('完成組數', '', '') + metric('訓練量', '') + '</div></div>' +
    (s.items.length ? s.items.map(sessionItem).join('') : '<div class="empty"><div class="glyph">▤</div><h3>還沒有動作</h3><p>按下面「加入動作」。</p></div>') +
    '<button class="full" data-action="s-add-ex">＋ 加入動作</button>' +
    '<div class="row wrap" style="margin-top:14px"><button class="primary grow" data-action="s-finish">完成訓練</button><button class="danger" data-action="s-discard">放棄</button></div>';
}
function sessionItem(it, i) {
  const s = data.session, e = exercise(it.exerciseId), inc = e?.increment || 2.5;
  const prev = logsFor(it.exerciseId).find(l => l.date <= s.date && l.sessionId !== s.id);
  const target = [it.repMin || it.repMax ? '目標 ' + (it.repMin && it.repMax ? it.repMin + '–' + it.repMax : it.repMin || it.repMax) + ' 次' : '', '級距 ' + fmt(inc, 2) + ' kg', '休息 ' + mmss(restOf(it))].filter(Boolean).join(' · ');
  return '<div class="section s-item"><div class="row between"><div class="row grow">' + thumb(e) + '<div class="grow"><h3>' + esc(name(it.exerciseId)) + '</h3><small>' + esc(target) + '</small></div></div><button class="mini" data-action="s-item-menu" data-i="' + i + '" aria-label="動作選項">⋯</button></div>' +
    (it.note ? '<small class="target">' + esc(it.note) + '</small>' : '') +
    '<div class="srow head"><span>組</span><span>公斤</span><span>次數</span><span>完成</span></div>' +
    it.sets.map((st, j) => {
      const p = prev?.sets[j];
      return '<div class="srow' + (st.done ? ' done' : '') + '" data-live data-i="' + i + '" data-j="' + j + '">' +
        '<button type="button" class="stype t-' + st.type + '" data-action="s-type" title="' + SET_TYPES[st.type] + '（點一下切換）">' + setLabel(it.sets, j) + '</button>' +
        stepper(st.weight, inc, 'data-f="weight"', '第 ' + (j + 1) + ' 組重量') +
        stepper(st.reps, 1, 'data-f="reps"', '第 ' + (j + 1) + ' 組次數', 'numeric') +
        '<button type="button" class="check" data-action="s-done" aria-label="完成這組">✓</button>' +
        (p ? '<span></span><button type="button" class="prev" data-action="s-prev">上次 ' + typeTag(p) + fmt(p.weight, 2) + ' kg × ' + p.reps + '　點一下帶入</button>' : '') +
        '</div>';
    }).join('') +
    '<div class="row" style="margin-top:6px"><button class="ghost grow" data-action="s-add-set" data-i="' + i + '">＋ 新增一組</button>' + (it.sets.length ? '<button class="mini" data-action="s-rm-set" data-i="' + i + '">刪最後一組</button>' : '') + '</div></div>';
}
function sessionStats() {
  const sets = data.session.items.flatMap(it => it.sets), done = sets.filter(s => s.done);
  const vol = done.filter(s => s.type !== 'W').reduce((n, s) => n + (Number(s.weight) || 0) * (Number(s.reps) || 0), 0);
  return { total: sets.length, done: done.length, vol };
}
function updateSessionStats() {
  if (!data.session) return;
  const m = document.querySelectorAll('.session-head .metric b'); if (m.length < 2) return;
  const st = sessionStats(); m[0].textContent = st.done + ' / ' + st.total + ' 組'; m[1].textContent = fmt(st.vol, 0) + ' kg';
}
function tickElapsed() { const e = el('elapsed'); if (e && data.session) e.textContent = mmss(Math.max(0, Math.floor((Date.now() - data.session.startedAt) / 1000))); updateSessionStats(); }
setInterval(() => { const e = el('elapsed'); if (e && data.session) e.textContent = mmss(Math.max(0, Math.floor((Date.now() - data.session.startedAt) / 1000))); }, 1000);

function cloneItems(items, live) { return items.map(it => ({ exerciseId: it.exerciseId, rest: it.rest ?? '', repMin: it.repMin ?? '', repMax: it.repMax ?? '', note: live ? '' : (it.note || ''), sets: it.sets.map(s => live ? { type: s.type || 'N', weight: s.weight ?? '', reps: s.reps ?? '', done: false } : { type: s.type || 'N', weight: s.weight ?? '', reps: s.reps ?? '' }) })); }
function newItem(exId, live) {
  const e = exercise(exId), prev = logsFor(exId)[0];
  const sets = prev ? prev.sets.map(s => ({ type: s.type || 'N', weight: s.weight, reps: s.reps })) : [1, 2, 3].map(() => ({ type: 'N', weight: '', reps: '' }));
  return { exerciseId: exId, rest: e?.rest || '', repMin: '', repMax: '', note: '', sets: sets.map(s => live ? { ...s, done: false } : s) };
}
async function startSession({ plan = null, tpl = null } = {}) {
  if (data.session) { toast('已經有進行中的訓練'); setTab('train'); return; }
  if (tpl && !plan) plan = data.plans.find(p => p.templateId === tpl.id && p.date === date() && p.status !== 'done') || null; // 今天有排同一個範本就算那一筆
  const src = plan || tpl;
  data.session = { id: uid(), date: date(), startedAt: Date.now(), name: src?.name || '自由訓練', planId: plan?.id || '', templateId: plan?.templateId || tpl?.id || '', items: cloneItems(src?.items || [], true) };
  day = data.session.date;
  await save();
  closeModal(); setTab('train');
  if (!src) exercisePicker('session');
}
async function finishSession() {
  const s = data.session, st = sessionStats();
  if (!st.done) { if (confirm('沒有打勾的組。要結束這次訓練（不留紀錄）嗎？')) { data.session = null; await save(); render(); } return; }
  if (st.total > st.done && !confirm('還有 ' + (st.total - st.done) + ' 組沒打勾，沒打勾的不會記錄。確定完成？')) return;
  for (const it of s.items) for (const x of it.sets) if (x.done && !(Number(x.reps) >= 1)) { toast(name(it.exerciseId) + '：打勾的組要有次數'); return; }
  const logs = s.items.filter(it => it.sets.some(x => x.done)).map(it => ({
    id: uid(), exerciseId: it.exerciseId, date: s.date,
    sets: it.sets.filter(x => x.done).map(x => ({ weight: Number(x.weight) || 0, reps: Math.round(Number(x.reps)), rir: null, type: x.type || 'N' })),
    setup: setup(exercise(it.exerciseId)), note: it.note || '', planId: s.planId || '', sessionId: s.id
  }));
  let plans = data.plans;
  if (s.planId) plans = plans.map(p => {
    if (p.id !== s.planId) return p;
    const planned = countSets(p.items);
    let completed = 0;
    for (const pi of p.items) {
      const want = pi.sets.filter(x => x.type !== 'W').length;
      const got = s.items.filter(si => si.exerciseId === pi.exerciseId).flatMap(si => si.sets).filter(x => x.done && x.type !== 'W').length;
      completed += Math.min(want, got);
    }
    return { ...p, status: 'done', result: { planned, completed, done: st.done, finishedAt: Date.now(), minutes: Math.round((Date.now() - s.startedAt) / 60000) } };
  });
  const finished = s;
  const ok = await commit({ ...data, logs: [...data.logs, ...logs], plans, session: null }, '訓練完成！共 ' + st.done + ' 組');
  if (!ok) return;
  day = finished.date;
  offerTemplateUpdate(finished);
}
// 訓練完問要不要把這次的重量、次數寫回範本（Strong 的做法），下次排課就帶入新數字
async function offerTemplateUpdate(s) {
  const t = data.templates.find(x => x.id === s.templateId); if (!t) return;
  const items = t.items.map(ti => {
    // 有打勾的組換成這次的數字；沒做的組保留範本原本的（今天少做一組，不代表下次要少排一組）
    const si = s.items.find(x => x.exerciseId === ti.exerciseId); if (!si || !si.sets.some(x => x.done)) return ti;
    const n = Math.max(ti.sets.length, si.sets.length), sets = [];
    for (let k = 0; k < n; k++) {
      const x = si.sets[k];
      if (x?.done) sets.push({ type: x.type || 'N', weight: Number(x.weight) || 0, reps: Math.round(Number(x.reps)) });
      else if (ti.sets[k]) sets.push(ti.sets[k]);
    }
    return { ...ti, sets };
  });
  if (JSON.stringify(items) === JSON.stringify(t.items)) return;
  const future = futurePlans(t.id);
  if (confirm('要把這次的重量、次數更新回範本「' + t.name + '」嗎？' + (future.length ? '\n之後已經排好、還沒練的 ' + future.length + ' 天也會一起更新。' : '\n之後排這個課表就會帶入新的數字。')))
    await commit({ ...data, templates: data.templates.map(x => x.id === t.id ? { ...t, items } : x), plans: applyToFuture(t.id, items) }, '範本已更新');
}
// 之後已排好、還沒練、也沒有單獨改過的課表（從這個範本排出來的）
const futurePlans = tplId => data.plans.filter(p => p.templateId === tplId && p.status !== 'done' && !p.custom && p.date >= date());
const applyToFuture = (tplId, items, tplName) => data.plans.map(p => futurePlans(tplId).includes(p) ? { ...p, items: cloneItems(items, false), name: tplName ?? p.name } : p);
function itemMenu(i) {
  const it = data.session.items[i];
  showModal(name(it.exerciseId), '<div class="stack"><label>休息秒數' + stepper(it.rest || restOf(it), 15, 'data-sf="rest" data-i="' + i + '"', '休息秒數', 'numeric') + '</label><label>這個動作的備註<textarea data-sf="note" data-i="' + i + '" placeholder="例：座椅第 4 格、左肩有點緊">' + esc(it.note) + '</textarea></label><div class="row wrap"><button data-action="s-move" data-i="' + i + '" data-d="-1">上移</button><button data-action="s-move" data-i="' + i + '" data-d="1">下移</button><button class="danger" data-action="s-rm-item" data-i="' + i + '">移除這個動作</button></div><button class="primary" data-action="close">完成</button></div>');
}

/* ---------- 課表頁 ---------- */
function planCard(p) {
  const done = p.status === 'done', r = p.result;
  const pct = done && r?.planned ? Math.round(r.completed / r.planned * 100) + '%' : '';
  return '<div class="plan-card' + (done ? ' is-done' : '') + '"><div class="row between"><div class="grow"><h3>' + esc(p.name) + '</h3><small>' + summary(p.items) + (done && r ? ' · 完成 ' + r.completed + '/' + r.planned + ' 組' + (r.minutes ? ' · ' + r.minutes + ' 分鐘' : '') : '') + '</small></div>' + (done ? '<span class="chip ok">' + (pct || '完成') + '</span>' : '') + '</div>' +
    '<p class="muted names">' + esc(itemNames(p.items) || '（還沒有動作）') + '</p>' +
    '<div class="row wrap">' + (done ? '' : '<button class="primary" data-action="start-plan" data-id="' + esc(p.id) + '">開始訓練</button>') + '<button data-action="edit-plan" data-id="' + esc(p.id) + '">編輯</button><button class="danger" data-action="del-plan" data-id="' + esc(p.id) + '">刪除</button></div></div>';
}
function calendarHtml() {
  const [y, m] = calMonth.split('-').map(Number), off = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7, days = new Date(Date.UTC(y, m, 0)).getUTCDate(), today = date();
  let cells = '';
  for (let i = 0; i < off; i++) cells += '<span></span>';
  for (let d = 1; d <= days; d++) {
    const ds = y + '-' + pad(m) + '-' + pad(d), ps = data.plans.filter(p => p.date === ds);
    const dot = ps.length ? (ps.every(p => p.status === 'done') ? 'done' : 'planned') : data.logs.some(l => l.date === ds) ? 'logged' : '';
    cells += '<button class="cal-d' + (ds === planDay ? ' sel' : '') + (ds === today ? ' today' : '') + '" data-action="cal-day" data-d="' + ds + '"><span>' + d + '</span>' + (dot ? '<i class="dot ' + dot + '"></i>' : '<i class="dot"></i>') + '</button>';
  }
  return '<div class="row between cal-head"><button class="mini" data-action="cal-move" data-d="-1" aria-label="上個月">‹</button><b>' + y + ' 年 ' + m + ' 月</b><button class="mini" data-action="cal-move" data-d="1" aria-label="下個月">›</button></div><div class="cal-grid">' + '一二三四五六日'.split('').map(w => '<span class="cal-w">' + w + '</span>').join('') + cells + '</div><div class="cal-key"><span><i class="dot planned"></i>已排</span><span><i class="dot done"></i>已完成</span><span><i class="dot logged"></i>有紀錄（沒排課）</span></div>';
}
function planPage() {
  const ps = data.plans.filter(p => p.date === planDay);
  const recent = data.plans.filter(p => p.date >= shift(date(), -29) && p.date <= date());
  const planned = recent.reduce((n, p) => n + countSets(p.items), 0), completed = recent.reduce((n, p) => n + (p.result?.completed || 0), 0);
  return heading('課表', '先排好要練什麼，到健身房照著做。') +
    '<div class="section">' + calendarHtml() + '</div>' +
    '<div class="section"><h2>' + dayLabel(planDay) + '</h2>' + (ps.length ? ps.map(planCard).join('') : '<p class="muted">這天還沒排。</p>') +
    '<div class="row wrap">' + (data.templates.length ? '<button class="primary" data-action="sched">排入範本</button>' : '') + '<button data-action="new-plan">自訂這天的課表</button></div></div>' +
    '<div class="section"><div class="row between"><h2>課表範本</h2><button class="iconbtn" data-action="new-tpl">＋ 新增範本</button></div>' +
    (data.templates.length ? data.templates.map(t => '<div class="plan-card"><h3>' + esc(t.name) + '</h3><small>' + summary(t.items) + '</small><p class="muted names">' + esc(itemNames(t.items) || '（還沒有動作）') + '</p><div class="row wrap"><button class="primary" data-action="sched" data-id="' + esc(t.id) + '">排到日期</button><button data-action="start-tpl" data-id="' + esc(t.id) + '">直接開始</button><button data-action="edit-tpl" data-id="' + esc(t.id) + '">編輯</button></div></div>').join('')
      : '<div class="empty"><div class="glyph">☷</div><h3>建立第一個範本</h3><p>例如「推日（胸肩三頭）」：放進動作，設定每組重量和次數，之後一鍵排到日期。</p></div>') + '</div>' +
    '<div class="section"><h2>近 30 天課表完成率</h2><div class="grid">' + metric('完成率', planned ? Math.round(completed / planned * 100) + '%' : '—', completed + ' / ' + planned + ' 組（不含熱身）') + metric('已排課表', recent.length + ' 次', recent.filter(p => p.status === 'done').length + ' 次完成') + '</div></div>';
}
function scheduleModal(tplId) {
  if (!data.templates.length) { toast('先建立範本'); return; }
  showModal('排入課表', '<form id="sched-form" class="stack"><label>範本<select name="tpl">' + data.templates.map(t => '<option value="' + esc(t.id) + '"' + (t.id === tplId ? ' selected' : '') + '>' + esc(t.name) + '（' + summary(t.items) + '）</option>').join('') + '</select></label><label>日期<input type="date" name="date" required value="' + planDay + '"></label><label>重複<select name="repeat"><option value="1">不重複</option><option value="4">每週同一天，共 4 週</option><option value="8">每週同一天，共 8 週</option><option value="12">每週同一天，共 12 週</option></select></label><small>之後改範本時，可以選擇一起更新已排好、還沒練的日子；單獨改過的那天不會被覆蓋。</small><button class="primary" type="submit">排入</button></form>');
}
const planFromTemplate = (t, d) => ({ id: uid(), date: d, name: t.name, templateId: t.id, note: t.note || '', items: cloneItems(t.items, false), status: 'planned', result: null });

/* ---------- 範本／課表編輯器 ---------- */
function openEditor(kind, obj, existing) { draft = { kind, existing, obj: structuredClone(obj) }; showModal(kind === 'plan' ? (existing ? '編輯課表' : '自訂課表') : (existing ? '編輯範本' : '新增範本'), editorHtml()); }
function rerenderEditor() { const dlg = el('modal'), top = dlg.scrollTop; el('dialog-content').querySelector('[data-draft]').outerHTML = editorHtml(); dlg.scrollTop = top; }
function editorHtml() {
  const o = draft.obj, isPlan = draft.kind === 'plan';
  return '<div class="stack" data-draft><label>' + (isPlan ? '課表名稱' : '範本名稱') + '<input data-df="name" maxlength="60" value="' + esc(o.name) + '" placeholder="例：推日（胸肩三頭）"></label>' +
    (isPlan ? '<label>日期<input type="date" data-df="date" value="' + esc(o.date) + '"></label>' : '') +
    '<label>備註<input data-df="note" maxlength="200" value="' + esc(o.note) + '" placeholder="選填"></label>' +
    (o.items.length ? o.items.map(editorItem).join('') : '<div class="empty" style="margin:0">還沒有動作，按「加入動作」。</div>') +
    '<button type="button" data-action="d-add-ex">＋ 加入動作</button><button type="button" class="primary full" data-action="d-save">儲存</button>' +
    (draft.existing ? '<button type="button" class="danger" data-action="d-delete">' + (isPlan ? '刪除這天的課表' : '刪除範本') + '</button>' : '') + '</div>';
}
function editorItem(it, i) {
  const inc = exercise(it.exerciseId)?.increment || 2.5, di = 'data-di="' + i + '"';
  return '<div class="ed-item"><div class="row between"><h3>' + (i + 1) + '. ' + esc(name(it.exerciseId)) + '</h3><div class="row tight"><button type="button" class="mini" data-action="d-move" data-i="' + i + '" data-d="-1" aria-label="上移">↑</button><button type="button" class="mini" data-action="d-move" data-i="' + i + '" data-d="1" aria-label="下移">↓</button><button type="button" class="mini danger" data-action="d-rm" data-i="' + i + '" aria-label="移除">✕</button></div></div>' +
    '<div class="grid three" style="margin:10px 0"><label>目標次數 最少<input ' + di + ' data-df="repMin" inputmode="numeric" value="' + esc(it.repMin) + '" placeholder="8"></label><label>最多<input ' + di + ' data-df="repMax" inputmode="numeric" value="' + esc(it.repMax) + '" placeholder="12"></label><label>休息秒' + stepper(it.rest, 15, di + ' data-df="rest"', '休息秒數', 'numeric') + '</label></div>' +
    '<div class="srow ed head"><span>組</span><span>公斤（級距 ' + fmt(inc, 2) + '）</span><span>次數</span><span></span></div>' +
    it.sets.map((s, j) => '<div class="srow ed"><button type="button" class="stype t-' + s.type + '" data-action="d-type" data-i="' + i + '" data-j="' + j + '" title="' + SET_TYPES[s.type] + '（點一下切換）">' + setLabel(it.sets, j) + '</button>' + stepper(s.weight, inc, di + ' data-dj="' + j + '" data-df="weight"', '第 ' + (j + 1) + ' 組重量') + stepper(s.reps, 1, di + ' data-dj="' + j + '" data-df="reps"', '第 ' + (j + 1) + ' 組次數', 'numeric') + '<button type="button" class="mini danger" data-action="d-rmset" data-i="' + i + '" data-j="' + j + '" aria-label="刪除這組">✕</button></div>').join('') +
    '<button type="button" class="ghost" style="margin-top:6px" data-action="d-addset" data-i="' + i + '">＋ 新增一組</button></div>';
}
async function saveDraft() {
  const o = draft.obj;
  o.name = String(o.name || '').trim();
  if (!o.name) { toast('請輸入名稱'); return; }
  if (draft.kind === 'plan' && !/^\d{4}-\d\d-\d\d$/.test(o.date || '')) { toast('請選日期'); return; }
  o.items = o.items.filter(it => exercise(it.exerciseId));
  const col = draft.kind === 'plan' ? 'plans' : 'templates';
  if (draft.kind === 'plan' && o.templateId) o.custom = true; // 單獨改過這天，之後改範本不覆蓋
  const list = data[col].some(x => x.id === o.id) ? data[col].map(x => x.id === o.id ? o : x) : [...data[col], o];
  const next = { ...data, [col]: list };
  if (draft.kind === 'template' && draft.existing) {
    const future = futurePlans(o.id);
    if (future.length && confirm('之後已經排好、還沒練的「' + o.name + '」有 ' + future.length + ' 天，要一起套用這次的修改嗎？')) next.plans = applyToFuture(o.id, o.items, o.name);
  }
  if (await commit(next, draft.kind === 'plan' ? '課表已儲存' : '範本已儲存')) { if (draft.kind === 'plan') planDay = o.date; draft = null; closeModal(); render(); }
}

/* ---------- 選動作（第二層視窗） ---------- */
function exercisePicker(mode) {
  pickerMode = mode; pickChecked = new Set();
  showPicker('加入動作', '<input id="pick-search" type="search" placeholder="搜尋名稱或部位" aria-label="搜尋動作"><div id="pick-list" class="pick-list">' + pickList('') + '</div>' +
    '<details class="quick"><summary>＋ 建立新動作</summary><form id="quick-ex" class="stack"><input name="name" required maxlength="100" placeholder="動作名稱，例：槓鈴臥推"><div class="grid"><select name="group" aria-label="部位">' + groups.map(g => '<option>' + g + '</option>').join('') + '</select><select name="type" aria-label="類型">' + EX_TYPES.map(g => '<option>' + g + '</option>').join('') + '</select></div><button class="primary" type="submit">建立並勾選</button></form></details>' +
    '<button class="primary full" data-action="pick-confirm">加入勾選的動作</button>');
}
function pickList(q) {
  q = q.trim().toLowerCase();
  const list = data.exercises.filter(x => (x.name + x.group + x.type).toLowerCase().includes(q));
  return list.length ? list.map(x => '<label class="pick"><input type="checkbox" data-pick="' + esc(x.id) + '"' + (pickChecked.has(x.id) ? ' checked' : '') + '>' + esc(x.name) + '<small>' + esc(x.group) + '</small></label>').join('') : '<p class="muted">' + (data.exercises.length ? '找不到符合的動作。' : '動作庫還是空的，用下面「建立新動作」。') + '</p>';
}

/* ---------- 動作庫 ---------- */
function exercisePage() { return heading('動作庫', '自己的器械照片、動作名稱、設定和加重級距。') + '<button class="primary full" data-action="new-ex">＋ 新增器械／動作</button><div class="section"><input id="search-ex" type="search" placeholder="搜尋名稱或部位" aria-label="搜尋動作"><div id="exercise-list">' + (data.exercises.length ? data.exercises.map(e => exerciseRow(e, 'edit-ex')).join('') : '<div class="empty"><div class="glyph">▧</div><h3>建立你的第一個動作</h3><p>可拍照或由相簿匯入多張照片。</p></div>') + '</div></div>'; }
function photoList() { return photoDraft.photos.map((p, i) => '<div class="photo-card"><img src="' + p + '" alt="照片 ' + (i + 1) + '" data-pk="draft" data-index="' + i + '"><div class="row wrap"><button type="button" data-action="replace-photo" data-index="' + i + '">替換</button><button type="button" class="danger" data-action="delete-photo" data-index="' + i + '">刪除</button></div></div>').join(''); }
const photoFields = help => '<fieldset id="photo-fields" class="stack"><div id="draft-photos" class="photo-grid">' + photoList() + '</div><label for="album-file">從相簿上傳<input type="file" id="album-file" accept="image/*" multiple aria-describedby="photo-status"></label><button type="button" data-action="camera">拍照</button><input type="file" id="camera-file" accept="image/*" capture="environment" hidden><input type="file" id="replace-file" accept="image/*" hidden></fieldset><small>' + help + '</small><small id="photo-status" role="status"></small>';
function editEx(id) {
  const e = exercise(id);
  editExercise = e ? structuredClone(e) : { id: uid(), name: '', group: '胸部', type: '器械', seat: '', grip: '', setup: '', photos: [], increment: 5, rest: '' };
  photoDraft = editExercise;
  showModal(e ? '編輯動作' : '新增器械／動作', '<form id="ex-form" class="stack"><label>動作名稱<input name="name" required maxlength="100" value="' + esc(editExercise.name) + '" placeholder="例：坐姿胸推機"></label><div class="grid"><label>訓練部位<select name="group">' + groups.map(g => '<option ' + (editExercise.group === g ? 'selected' : '') + '>' + g + '</option>').join('') + '</select></label><label>類型<select name="type" id="ex-type">' + EX_TYPES.map(g => '<option ' + (editExercise.type === g ? 'selected' : '') + '>' + g + '</option>').join('') + '</select></label></div>' +
    '<div class="grid"><label>加重級距 kg（按 ± 一次加減多少）<input name="increment" id="ex-inc" type="number" min="0.25" max="50" step="any" required value="' + esc(editExercise.increment) + '"></label><label>休息秒數（空白＝用設定頁的預設）<input name="rest" type="number" min="10" max="900" step="1" value="' + esc(editExercise.rest) + '" placeholder="' + data.profile.rest + '"></label></div>' +
    '<div class="chips">' + [1, 1.25, 2, 2.5, 4.5, 5].map(n => '<button type="button" class="mini" data-action="inc-chip" data-v="' + n + '">' + n + ' kg</button>').join('') + '</div><small>槓鈴常用 2.5、啞鈴 2、器械看配重片（多半 5 或 4.5）。</small>' +
    '<h3>器械／動作照片</h3>' + photoFields('照片加入後，請按「儲存動作」。有開雲端同步的話，照片會備份到雲端硬碟。') +
    '<div class="grid"><label>座椅高度<input name="seat" value="' + esc(editExercise.seat) + '" placeholder="例：第 4 格"></label><label>握把位置<input name="grip" value="' + esc(editExercise.grip) + '" placeholder="例：第 2 格"></label></div><label>其他器械設定／備註<textarea name="setup" placeholder="例：靠背角度、動作要點">' + esc(editExercise.setup) + '</textarea></label><button class="primary full" type="submit">儲存動作</button>' + (e ? '<button type="button" class="danger" data-action="del-ex" data-id="' + esc(e.id) + '">刪除動作</button>' : '') + '</form>');
}
function compress(file) { return new Promise((res, rej) => { const url = URL.createObjectURL(file), img = new Image(); img.onload = () => { try { const scale = Math.min(1, 1280 / Math.max(img.width, img.height)), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.width * scale)); c.height = Math.max(1, Math.round(img.height * scale)); const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height); res(c.toDataURL('image/jpeg', .78)); } catch (e) { rej(e); } finally { URL.revokeObjectURL(url); } }; img.onerror = () => { URL.revokeObjectURL(url); rej(Error('照片格式無法讀取')); }; img.src = url; }); }
function pick() { showModal('補登單一動作', '<div class="stack">' + (data.exercises.length ? data.exercises.map(e => exerciseRow(e)).join('') : '<p>先建立器械或動作，即可開始記錄。</p>') + '<button class="primary" data-action="new-ex">＋ 建立新動作</button></div>'); }

/* ---------- 補登／編輯單筆紀錄 ---------- */
function setRow(s = {}, n = 0, inc = 2.5) { return '<div class="srow ed set-row"><button type="button" class="stype t-' + (s.type || 'N') + '" data-action="log-type" data-type="' + (s.type || 'N') + '">' + ((s.type || 'N') === 'N' ? n + 1 : s.type) + '</button>' + stepper(s.weight ?? '', inc, 'class="weight"', '第 ' + (n + 1) + ' 組重量') + stepper(s.reps ?? '', 1, 'class="reps"', '第 ' + (n + 1) + ' 組次數', 'numeric') + '<input aria-label="第 ' + (n + 1) + ' 組 RIR" class="rir" inputmode="numeric" value="' + esc(s.rir ?? '') + '" placeholder="RIR" style="padding:4px 2px;text-align:center;min-height:46px"></div>'; }
function logModal(id, l = null) {
  const e = exercise(id); if (!e) return;
  editingLog = l;
  const prev = logsFor(id).find(x => x.id !== l?.id && x.date <= (l?.date || day));
  showModal(l ? '編輯訓練' : '補登訓練', '<div class="row">' + thumb(e) + '<div><h3>' + esc(e.name) + '</h3><small>' + esc(setup(e) || e.group) + '</small></div></div><div class="last">上次紀錄：' + (prev ? esc(prev.date) + '<br>' + esc(setText(prev)) : '尚無') + '</div><form id="log-form" class="stack" data-id="' + esc(id) + '"><label>日期<input name="date" type="date" value="' + esc(l?.date || day) + '" required></label><div><div class="srow ed head"><span>組</span><span>公斤</span><span>次數</span><span>RIR</span></div><div id="sets">' + (l ? l.sets : [{}]).map((s, n) => setRow(s, n, e.increment)).join('') + '</div><small>組號點一下可切換熱身（W）、遞減（D）、力竭（F）。RIR＝還能再做幾下（選填）。</small></div><div class="row wrap"><button type="button" data-action="add-set">＋ 新增一組</button><button type="button" data-action="remove-set">刪最後一組</button>' + (prev ? '<button type="button" data-action="copy-sets" data-id="' + esc(prev.id) + '">帶入上次組數</button>' : '') + '</div><label>本次器械設定<input name="setup" value="' + esc(l?.setup ?? setup(e)) + '"></label><label>備註<textarea name="note" placeholder="感受、動作調整、疲勞狀況">' + esc(l?.note || '') + '</textarea></label><button type="submit" class="primary full">儲存訓練</button></form>');
}
function renumber() { const rows = [...document.querySelectorAll('.set-row')]; let n = 0; rows.forEach(r => { const b = r.querySelector('.stype'); if (b.dataset.type === 'N') b.textContent = ++n; else b.textContent = b.dataset.type; }); }

/* ---------- 進步 ---------- */
function progressPage() {
  if (!data.exercises.some(e => e.id === selected)) selected = data.exercises[0]?.id || '';
  const logs = logsFor(selected), e = exercise(selected), sets = logs.flatMap(workSets);
  const daily = [...new Set(logs.map(l => l.date))].sort().map(d => { const same = logs.filter(l => l.date === d); return { date: d, weight: Math.max(...same.map(maxWeight)), volume: same.reduce((s, l) => s + volume(l), 0), reps: Math.max(...same.flatMap(workSets).map(s => s.reps)), e1rm: Math.max(...same.flatMap(workSets).map(e1rm)) }; });
  return heading('肌力進步', '同一動作的重量、次數與訓練量（熱身組不計）。') + '<div class="section"><label>選擇動作<select id="progress-select">' + (data.exercises.length ? data.exercises.map(e => '<option value="' + esc(e.id) + '" ' + (e.id === selected ? 'selected' : '') + '>' + esc(e.name) + '</option>').join('') : '<option>尚無動作</option>') + '</select></label>' + (e ? '<div class="row" style="margin-top:15px">' + thumb(e) + '<div><h3>' + esc(e.name) + '</h3><small>' + esc(setup(e)) + '</small></div></div>' : '') +
    '<div class="grid" style="margin-top:14px">' + metric('個人最高重量', sets.length ? fmt(Math.max(...sets.map(s => s.weight)), 2) + ' kg' : '—') + metric('估算 1RM', sets.length ? fmt(Math.max(...sets.map(e1rm)), 1) + ' kg' : '—', 'Epley 公式') + metric('最高單組次數', sets.length ? Math.max(...sets.map(s => s.reps)) + ' 次' : '—') + metric('訓練次數', logs.length + ' 筆') + '</div></div>' +
    '<div class="section"><h2>最高重量曲線</h2>' + chart('weight-chart', daily, 'weight', 'kg') + '</div><div class="section"><h2>估算 1RM 曲線</h2>' + chart('e1rm-chart', daily, 'e1rm', 'kg') + '</div><div class="section"><h2>單日訓練量曲線</h2>' + chart('volume-chart', daily, 'volume', 'kg·次') + '</div><div class="section"><h2>單組最高次數曲線</h2>' + chart('reps-chart', daily, 'reps', '次') + '</div><div class="section"><h2>歷史訓練</h2>' + (logs.length ? logs.map(logCard).join('') : '<p class="muted">完成第一筆訓練後會顯示紀錄。</p>') + '</div>';
}
let chartQueue = [];
function chart(id, points, key, unit) { const p = points.filter(x => x[key] != null && Number.isFinite(x[key])); if (!p.length) return '<div class="empty">尚無實測數據</div>'; chartQueue.push({ id, p, key, unit }); return '<canvas class="chart" id="' + id + '" aria-label="趨勢圖"></canvas><div class="chart-key"><span>' + esc(p[0].date) + '</span><span>' + esc(p[p.length - 1].date) + '</span></div>'; }
function drawCharts() { for (const c of chartQueue) { const canvas = el(c.id); if (!canvas) continue; const w = canvas.clientWidth || 320, h = 205, ratio = devicePixelRatio || 1; canvas.width = w * ratio; canvas.height = h * ratio; const ctx = canvas.getContext('2d'); ctx.scale(ratio, ratio); const vals = c.p.map(x => x[c.key]); let lo = Math.min(...vals), hi = Math.max(...vals); const range = hi - lo || Math.max(1, Math.abs(hi) * .05); lo -= range * .15; hi += range * .15; const x = i => 55 + (w - 75) * (c.p.length === 1 ? .5 : i / (c.p.length - 1)), y = v => 12 + 170 * (hi - v) / (hi - lo); ctx.font = '12px system-ui'; ctx.textAlign = 'right'; for (let i = 0; i < 5; i++) { const v = lo + (hi - lo) * i / 4, Y = y(v); ctx.strokeStyle = '#34434d'; ctx.beginPath(); ctx.moveTo(55, Y); ctx.lineTo(w - 10, Y); ctx.stroke(); ctx.fillStyle = '#a3b3c0'; ctx.fillText(fmt(v, 1), 48, Y + 4); } ctx.strokeStyle = '#b9ed73'; ctx.lineWidth = 3; ctx.beginPath(); vals.forEach((v, i) => i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))); ctx.stroke(); vals.forEach((v, i) => { ctx.fillStyle = '#b9ed73'; ctx.beginPath(); ctx.arc(x(i), y(v), 4, 0, Math.PI * 2); ctx.fill(); }); ctx.textAlign = 'left'; ctx.fillStyle = '#c9d8e0'; ctx.fillText('最新 ' + fmt(vals.at(-1), 2) + ' ' + c.unit, 56, 201); } chartQueue = []; }

/* ---------- 體態 ---------- */
function bodyPage() {
  const b = sorted(data.body), now = date(), recent = b.filter(x => x.date >= shift(now, -6) && x.date <= now), prior = b.filter(x => x.date >= shift(now, -13) && x.date < shift(now, -6)), a = recent.filter(x => x.weight != null), p = prior.filter(x => x.weight != null), aw = avg(a.map(x => x.weight)), pw = avg(p.map(x => x.weight)), last = k => b.find(x => x[k] != null)?.[k], change = aw != null && pw != null ? pw - aw : null, profile = data.profile;
  let review = '資料不足：需累積兩個完整七日區間的體重紀錄，才能可靠比較。也請觀察腰圍、重訓表現、精神與恢復。';
  if (a.length === 7 && p.length === 7) review = '兩週平均體重差：' + fmt(change, 2) + ' kg。' + (change > profile.paceMax ? '下降較快，留意恢復、飲食是否充分，必要時諮詢專業人員。' : change >= profile.paceMin ? '符合你設定的參考速度；同時檢視腰圍、肌力及恢復，再決定是否維持現行策略。' : '下降較慢或體重持平，不必僅因體重而調整；先看腰圍、肌力及生活狀況。') + ' 體重變化不等於脂肪或肌肉變化。';
  const ordered = [...b].reverse(), stat = (k, u) => last(k) == null ? '—' : fmt(last(k), 2) + ' ' + u;
  return heading('體態追蹤', '實測趨勢，比單日波動更有意義。') + '<div class="section hero"><h2>最近紀錄</h2><div class="grid">' + metric('體重', stat('weight', 'kg')) + metric('腰圍', stat('waist', 'cm')) + metric('體脂率', stat('fat', '%')) + metric('七日體重平均', aw == null ? '—' : fmt(aw, 2) + ' kg', a.length + '/7 天實測') + '</div><button class="primary full" style="margin-top:14px" data-action="new-body">＋ 登記身體數據</button></div><div class="section"><h2>參考目標</h2><div class="grid">' + metric('起始體重', profile.startWeight + ' kg') + metric('目標體重', profile.targetWeight + ' kg') + metric('起始體脂', profile.startFat + '%') + metric('目標體脂', profile.targetFat + '%') + '</div><p class="muted">身高 ' + profile.height + ' cm · 每週參考變化 ' + profile.paceMin + '–' + profile.paceMax + ' kg。起始值僅為參考，不當作實測資料。</p></div><div class="section"><h2>近 14 天策略檢視</h2><div class="grid">' + metric('前七日平均', pw == null ? '—' : fmt(pw, 2) + ' kg', p.length + '/7 天') + metric('最近七日平均', aw == null ? '—' : fmt(aw, 2) + ' kg', a.length + '/7 天') + '</div><p class="notice">' + esc(review) + '</p><small>規則式提醒，並非醫療診斷，也不從單日體脂推斷肌肉流失。</small></div><div class="section"><h2>體重趨勢</h2>' + chart('body-weight', ordered, 'weight', 'kg') + '</div><div class="section"><h2>七日滾動平均體重</h2>' + chart('body-avg', ordered.map(r => ({ ...r, average: avg(b.filter(x => x.date <= r.date && x.date >= shift(r.date, -6) && x.weight != null).map(x => x.weight)) })), 'average', 'kg') + '<small>以各日期前七日的實際測量值計算，缺測不補估。</small></div><div class="section"><h2>腰圍趨勢</h2>' + chart('body-waist', ordered, 'waist', 'cm') + '</div><div class="section"><h2>體脂趨勢</h2>' + chart('body-fat', ordered, 'fat', '%') + '</div><div class="section"><h2>歷史紀錄</h2>' +
    (b.length ? b.map(x => '<div class="history"><div class="row between"><b>' + esc(x.date) + '</b><button data-action="edit-body" data-id="' + esc(x.id) + '">編輯</button></div><p>' + [['weight', 'kg'], ['waist', 'cm'], ['fat', '%']].filter(([k]) => x[k] != null).map(([k, u]) => fmt(x[k], 2) + ' ' + u).join(' · ') + '</p>' + (x.note ? '<small>' + esc(x.note) + '</small>' : '') + (x.photos?.length ? '<div class="body-photos">' + x.photos.map((p, i) => '<img src="' + p + '" alt="體態照片" data-pk="body" data-pid="' + esc(x.id) + '" data-index="' + i + '">').join('') + '</div>' : '') + '<button class="danger" data-action="del-body" data-id="' + esc(x.id) + '">刪除</button></div>').join('') : '<p class="muted">尚無匯入或新增的測量紀錄。</p>') + '</div>';
}
function bodyModal(id) {
  const b = data.body.find(x => x.id === id) || {};
  bodyDraft = { photos: [...(b.photos || [])] }; photoDraft = bodyDraft;
  showModal(id ? '編輯身體數據' : '登記身體數據', '<form id="body-form" class="stack" data-id="' + esc(id || '') + '"><label>日期<input name="date" type="date" required value="' + esc(b.date || date()) + '"></label>' + [['weight', '體重 kg', 20, 400], ['waist', '腰圍 cm', 20, 300], ['fat', '體脂率 %', 1, 80]].map(([k, l, min, max]) => '<label>' + l + '（選填）<input name="' + k + '" type="number" step="any" min="' + min + '" max="' + max + '" value="' + esc(b[k] ?? '') + '"></label>').join('') + '<label>備註（睡眠、飢餓感、精神、運動恢復）<textarea name="note">' + esc(b.note || '') + '</textarea></label><h3>體態照片（選填）</h3>' + photoFields('有開雲端同步的話，照片會存到你自己的雲端硬碟，不會公開分享。') + '<button class="primary" type="submit">儲存數據</button></form>');
}

/* ---------- 設定 ---------- */
function ago(t) { if (!t) return '—'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? '剛剛' : s < 3600 ? Math.round(s / 60) + ' 分鐘前' : s < 86400 ? Math.round(s / 3600) + ' 小時前' : new Date(t).toLocaleDateString('zh-TW'); }
function syncSection() {
  const s = data.sync, pending = Object.keys(s.dirty).length;
  return '<div class="section" id="sync-section"><h2>雲端同步</h2><p class="muted">資料同步到自己的 Google 試算表（拿來做報表），照片存到自己的雲端硬碟。網址和金鑰在試算表選單「肌力日誌 → 初始化」取得。</p>' +
    '<form id="sync-form" class="stack"><label>同步網址（Apps Script 網頁應用程式網址）<input name="url" value="' + esc(s.url) + '" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec"></label><label>同步金鑰<input name="key" value="' + esc(s.key) + '" autocomplete="off" spellcheck="false"></label><button class="primary" type="submit">儲存並測試連線</button></form>' +
    (syncOn() ? '<div class="grid" style="margin-top:14px">' + metric('狀態', syncing ? '同步中…' : s.error ? '同步失敗' : s.offline ? '離線' : pending ? '待上傳' : '已同步') + metric('待上傳', pending + ' 筆') + metric('上次同步', ago(s.lastSync)) + metric('照片', Object.keys(s.photoMap).length + ' 張已備份') + '</div>' + (s.sheetName ? '<p class="muted">試算表：' + esc(s.sheetName) + '</p>' : '') +
      (s.error ? '<p class="notice danger-text">' + esc(s.error) + '</p>' : '') +
      '<div class="row wrap" style="margin-top:12px"><button data-action="sync-now">立即同步</button>' + (s.sheetUrl && /^https:\/\//.test(s.sheetUrl) ? '<a class="btn" href="' + esc(s.sheetUrl) + '" target="_blank" rel="noopener">開啟試算表</a>' : '') + '<button data-action="sync-pullall">從雲端重新下載全部</button><button data-action="sync-pushall">全部重新上傳</button><button class="danger" data-action="sync-off">停止同步</button></div>'
      : '<p class="muted" style="margin-top:12px">尚未設定：資料只存在這支手機。</p>') + '</div>';
}
function settingsPage() {
  const p = data.profile;
  return heading('設定與備份', syncOn() ? '已開啟雲端同步；手機裡也會留一份，沒網路照樣能記。' : '資料目前只存在這個瀏覽器，建議開啟雲端同步或定期備份。') + syncSection() +
    '<div class="section"><h2>個人參考值</h2><form id="profile-form" class="stack"><div class="grid">' + [['height', '身高 cm', 100, 230], ['startWeight', '起始體重 kg', 20, 400], ['startFat', '起始體脂 %', 1, 80], ['targetWeight', '目標體重 kg', 20, 400], ['targetFat', '目標體脂 %', 1, 80], ['paceMin', '每週參考最低變化 kg', 0, 2], ['paceMax', '每週參考最高變化 kg', 0, 2], ['rest', '預設休息秒數', 10, 600]].map(([k, l, min, max]) => '<label>' + l + '<input type="number" name="' + k + '" value="' + p[k] + '" min="' + min + '" max="' + max + '" step="' + (k === 'rest' ? '1' : 'any') + '" required></label>').join('') + '</div><button class="primary">儲存設定</button></form></div>' +
    '<div class="section stack"><h2>匯出與還原</h2><button data-action="csv-training">匯出重訓 CSV</button><button data-action="csv-body">匯出體態 CSV</button><button class="primary" data-action="backup">完整備份（含照片）</button><button data-action="restore">從 JSON 備份還原</button><input type="file" accept=".json,application/json" id="restore-file" hidden><p class="muted">還原會取代目前資料（舊版肌力日誌的備份檔也能還原）。有開雲端同步的話，還原後會自動上傳。</p></div>' +
    '<div class="section"><h2>安裝與離線</h2><p>Android Chrome 開啟本頁後，點選「安裝」或瀏覽器選單「新增至主畫面」。首次完整載入後可離線使用。</p><button data-action="persist" class="full">請求保留本機儲存</button><p class="muted" style="margin-top:12px">版本 ' + APP_VERSION + '</p></div>';
}
function download(fname, content, mime) { const url = URL.createObjectURL(new Blob([content], { type: mime })), a = document.createElement('a'); a.href = url; a.download = fname; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000); }
const csvCell = x => '"' + String(x ?? '').replace(/^[=+@-]/, m => "'" + m).replace(/"/g, '""') + '"';
function exportCSV(kind) { const rows = kind === 'training' ? [['日期', '動作', '部位', '組', '類型', '重量kg', '次數', 'RIR', '器械設定', '備註'], ...sorted(data.logs).flatMap(l => l.sets.map((s, i) => [l.date, name(l.exerciseId), exercise(l.exerciseId)?.group, i + 1, SET_TYPES[s.type || 'N'], s.weight, s.reps, s.rir, l.setup, l.note]))] : [['日期', '體重kg', '腰圍cm', '體脂率%', '備註'], ...sorted(data.body).map(b => [b.date, b.weight, b.waist, b.fat, b.note])]; download('肌力日誌-' + kind + '-' + date() + '.csv', '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8'); }

/* ---------- 備份檢查 ---------- */
const dayValid = d => typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(Date.parse(d));
const numIn = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const str = v => typeof v === 'string';
const unique = arr => new Set(arr.map(o => o.id)).size === arr.length;
function validateBackup(x) {
  const s = x?.data;
  if (![1, 2].includes(x?.version) || !s || !Array.isArray(s.exercises) || !Array.isArray(s.logs) || !Array.isArray(s.body) || !s.profile) return false;
  const okSet = t => numIn(t.weight, 0, 2000) && numIn(t.reps, 1, 1000) && Number.isInteger(t.reps) && (t.rir == null || numIn(t.rir, 0, 20)) && (t.type == null || !!SET_TYPES[t.type]);
  const okItems = items => Array.isArray(items) && items.every(it => str(it.exerciseId) && Array.isArray(it.sets));
  return s.exercises.every(e => str(e.id) && str(e.name) && str(e.group) && str(e.type) && Array.isArray(e.photos ?? []) && (e.photos ?? []).every(validPhoto)) &&
    s.logs.every(l => str(l.id) && dayValid(l.date) && str(l.exerciseId) && Array.isArray(l.sets) && l.sets.length && l.sets.every(okSet)) &&
    s.body.every(b => str(b.id) && dayValid(b.date) && ['weight', 'waist', 'fat'].every(k => b[k] == null || numIn(b[k], k === 'fat' ? 1 : 20, k === 'fat' ? 80 : k === 'waist' ? 300 : 400)) && (b.photos ?? []).every(validPhoto)) &&
    (s.templates ?? []).every(t => str(t.id) && str(t.name) && okItems(t.items)) &&
    (s.plans ?? []).every(p => str(p.id) && dayValid(p.date) && okItems(p.items)) &&
    [s.exercises, s.logs, s.body, s.templates ?? [], s.plans ?? []].every(unique) &&
    [['height', 100, 230], ['startWeight', 20, 400], ['startFat', 1, 80], ['targetWeight', 20, 400], ['targetFat', 1, 80], ['paceMin', 0, 2], ['paceMax', 0, 2], ['rest', 10, 600]].every(([k, a, b]) => numIn(s.profile[k], a, b));
}

/* ================= 休息計時 ================= */
function beep() { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.frequency.value = 880; g.gain.value = .15; o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + .35); } catch { } }
function startTimer(sec) { sec = Math.max(5, Math.round(Number(sec) || data.profile.rest)); timerEnd = Date.now() + sec * 1000; el('timer').hidden = false; el('timer').classList.remove('finished'); clearInterval(timerId); timerId = setInterval(tickTimer, 250); tickTimer(); }
function tickTimer() {
  const n = Math.max(0, Math.ceil((timerEnd - Date.now()) / 1000));
  el('timer-value').textContent = mmss(n);
  if (!n) { clearInterval(timerId); el('timer-value').textContent = '時間到'; el('timer').classList.add('finished'); navigator.vibrate?.([200, 100, 200]); beep(); toast('休息結束，下一組！'); setTimeout(() => { if (el('timer').classList.contains('finished')) stopTimer(); }, 6000); }
}
function stopTimer() { clearInterval(timerId); el('timer').hidden = true; el('timer').classList.remove('finished'); }
function openPhoto(p) { if (!validPhoto(p)) return; el('large-photo').src = p; el('photo-modal').showModal(); }
el('close-photo').onclick = () => el('photo-modal').close();
el('timer-stop').onclick = stopTimer;
document.querySelectorAll('[data-tadj]').forEach(b => b.onclick = () => { const finished = el('timer').classList.contains('finished'); timerEnd = Math.max(Date.now() + 1000, (finished ? Date.now() : timerEnd) + Number(b.dataset.tadj) * 1000); if (finished) { el('timer').classList.remove('finished'); clearInterval(timerId); timerId = setInterval(tickTimer, 250); } tickTimer(); });

/* ================= ± 按鈕（按住連續加減） ================= */
let holdT, holdI;
function doStep(btn) {
  const box = btn.closest('.step'), inp = box.querySelector('input'), inc = Number(box.dataset.inc) || 1, dir = Number(btn.dataset.step);
  let cur = parseFloat(inp.value); if (!Number.isFinite(cur)) cur = 0;
  const v = Math.max(0, Math.round((cur + dir * inc) * 1000) / 1000);
  inp.value = String(v);
  inp.dispatchEvent(new Event('input', { bubbles: true }));
}
function stopHold() { clearTimeout(holdT); clearInterval(holdI); }
document.addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-step]'); if (!b) return;
  e.preventDefault(); doStep(b); navigator.vibrate?.(8);
  stopHold(); holdT = setTimeout(() => { holdI = setInterval(() => doStep(b), 90); }, 450);
});
['pointerup', 'pointercancel', 'pointerleave'].forEach(t => document.addEventListener(t, stopHold, true));
window.addEventListener('blur', stopHold);
document.addEventListener('contextmenu', e => { if (e.target.closest('[data-step]')) e.preventDefault(); });

/* ================= 點擊 ================= */
document.addEventListener('click', async e => {
  const photo = e.target.closest('[data-pk]');
  if (photo) { const i = +photo.dataset.index, k = photo.dataset.pk; openPhoto(k === 'draft' ? photoDraft?.photos[i] : k === 'body' ? data.body.find(x => x.id === photo.dataset.pid)?.photos?.[i] : exercise(photo.dataset.pid)?.photos?.[i]); return; }
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.step) return; // ± 在 pointerdown 已處理
  if (b.id === 'sync-badge') { setTab('settings'); return; }
  if (b.dataset.tab) { closeModal(); setTab(b.dataset.tab); return; }
  const a = b.dataset.action, id = b.dataset.id; if (!a) return;
  e.preventDefault();
  const s = data.session, row = b.closest('[data-live]'), i = row ? +row.dataset.i : +b.dataset.i, j = row ? +row.dataset.j : +b.dataset.j;
  switch (a) {
    case 'close': closeModal(); break;
    case 'close-picker': el('picker').close(); break;
    case 'new-ex': editEx(); break;
    case 'edit-ex': editEx(id); break;
    case 'inc-chip': el('ex-inc').value = b.dataset.v; break;
    case 'pick': pick(); break;
    case 'log': logModal(id); break;
    case 'edit-log': { const l = data.logs.find(x => x.id === id); logModal(l.exerciseId, l); break; }
    case 'del-log': if (confirm('確定刪除這筆訓練？')) await commit({ ...data, logs: data.logs.filter(l => l.id !== id) }, '已刪除'); break;
    case 'del-ex':
      if (logsFor(id).length) { toast('此動作有訓練紀錄，請先刪除相關訓練'); break; }
      if ([...data.templates, ...data.plans].some(t => t.items.some(it => it.exerciseId === id))) { toast('有課表用到這個動作，請先從課表移除'); break; }
      if (confirm('確定刪除動作及照片？') && await commit({ ...data, exercises: data.exercises.filter(x => x.id !== id) }, '已刪除')) closeModal();
      break;
    case 'camera': el('camera-file').click(); break;
    case 'replace-photo': el('replace-file').dataset.index = b.dataset.index; el('replace-file').click(); break;
    case 'delete-photo': photoDraft.photos.splice(+b.dataset.index, 1); el('draft-photos').innerHTML = photoList(); break;
    // 補登表單
    case 'add-set': { const rows = document.querySelectorAll('.set-row'), last = rows[rows.length - 1], f = el('log-form'), inc = exercise(f.dataset.id)?.increment || 2.5; el('sets').insertAdjacentHTML('beforeend', setRow(last ? { type: 'N', weight: last.querySelector('.weight').value, reps: last.querySelector('.reps').value } : {}, rows.length, inc)); renumber(); break; }
    case 'remove-set': { const rows = document.querySelectorAll('.set-row'); if (rows.length > 1) { rows[rows.length - 1].remove(); renumber(); } else toast('至少保留一組'); break; }
    case 'log-type': { const t = TYPE_ORDER[(TYPE_ORDER.indexOf(b.dataset.type) + 1) % TYPE_ORDER.length]; b.dataset.type = t; b.className = 'stype t-' + t; renumber(); break; }
    case 'copy-sets': if (confirm('以之前的組數、重量及次數替換目前輸入？請確認實際完成的數據。')) { const inc = exercise(el('log-form').dataset.id)?.increment || 2.5; el('sets').innerHTML = data.logs.find(x => x.id === id).sets.map((st, n) => setRow(st, n, inc)).join(''); } break;
    case 'rest': startTimer(data.profile.rest); break;
    // 體態
    case 'new-body': bodyModal(); break;
    case 'edit-body': bodyModal(id); break;
    case 'del-body': if (confirm('確定刪除這筆身體數據？')) await commit({ ...data, body: data.body.filter(x => x.id !== id) }, '已刪除'); break;
    // 設定、備份
    case 'csv-training': exportCSV('training'); break;
    case 'csv-body': exportCSV('body'); break;
    case 'backup': { const { sync, session, ...rest } = data; download('肌力日誌完整備份-' + date() + '.json', JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), data: rest }), 'application/json'); break; }
    case 'restore': el('restore-file').click(); break;
    case 'persist': try { toast(await navigator.storage.persist() ? '已允許保留儲存' : '瀏覽器未允許，請定期備份'); } catch { toast('瀏覽器不支援此功能'); } break;
    case 'sync-now': syncNow({ quiet: false }); break;
    case 'sync-pullall': if (confirm('從試算表重新下載全部資料？（手機上還沒上傳的修改會保留）')) { data.sync.lastRev = 0; await save(); syncNow({ quiet: false }); } break;
    case 'sync-pushall': if (confirm('把這支手機上的全部資料重新上傳一次？')) { markAllDirty(); await save(); syncNow({ quiet: false }); } break;
    case 'sync-off': if (confirm('停止同步？手機上的資料會留著，試算表也不會被刪。')) { data.sync = { ...defaultSync() }; await save(); render(); toast('已停止同步'); } break;
    // 課表
    case 'cal-day': planDay = b.dataset.d; render(); break;
    case 'cal-move': { const [y, m] = calMonth.split('-').map(Number), d = new Date(Date.UTC(y, m - 1 + Number(b.dataset.d), 1)); calMonth = d.toISOString().slice(0, 7); render(); break; }
    case 'sched': scheduleModal(id); break;
    case 'new-plan': openEditor('plan', { id: uid(), date: planDay, name: '自訂課表', templateId: '', note: '', items: [], status: 'planned', result: null }, false); break;
    case 'edit-plan': openEditor('plan', data.plans.find(p => p.id === id), true); break;
    case 'del-plan': if (confirm('刪除這天的課表？（已經記錄的訓練不會被刪）')) await commit({ ...data, plans: data.plans.filter(p => p.id !== id) }, '已刪除'); break;
    case 'new-tpl': openEditor('template', { id: uid(), name: '', note: '', items: [] }, false); break;
    case 'edit-tpl': openEditor('template', data.templates.find(t => t.id === id), true); break;
    case 'start-plan': { const p = data.plans.find(x => x.id === id); if (p.date !== date() && !confirm('這是 ' + dayLabel(p.date) + ' 的課表，要用今天的日期開始嗎？')) break; startSession({ plan: p }); break; }
    case 'start-tpl': startSession({ tpl: data.templates.find(t => t.id === id) }); break;
    case 'start-from-tpl': showModal('從範本開始', '<div class="stack">' + data.templates.map(t => '<div class="plan-card"><h3>' + esc(t.name) + '</h3><small>' + summary(t.items) + '</small><p class="muted names">' + esc(itemNames(t.items)) + '</p><button class="primary" data-action="start-tpl" data-id="' + esc(t.id) + '">開始</button></div>').join('') + '</div>'); break;
    case 'start-blank': startSession(); break;
    // 編輯器
    case 'd-add-ex': exercisePicker('draft'); break;
    case 'd-move': { const it = draft.obj.items, k = i + Number(b.dataset.d); if (k >= 0 && k < it.length) { [it[i], it[k]] = [it[k], it[i]]; rerenderEditor(); } break; }
    case 'd-rm': if (confirm('從課表移除「' + name(draft.obj.items[i].exerciseId) + '」？')) { draft.obj.items.splice(i, 1); rerenderEditor(); } break;
    case 'd-addset': { const sets = draft.obj.items[i].sets, last = sets[sets.length - 1]; sets.push(last ? { type: last.type === 'W' ? 'N' : last.type, weight: last.weight, reps: last.reps } : { type: 'N', weight: '', reps: '' }); rerenderEditor(); break; }
    case 'd-rmset': draft.obj.items[i].sets.splice(j, 1); rerenderEditor(); break;
    case 'd-type': { const st = draft.obj.items[i].sets[j]; st.type = TYPE_ORDER[(TYPE_ORDER.indexOf(st.type) + 1) % TYPE_ORDER.length]; rerenderEditor(); break; }
    case 'd-save': await saveDraft(); break;
    case 'd-delete': { const col = draft.kind === 'plan' ? 'plans' : 'templates'; if (confirm(draft.kind === 'plan' ? '刪除這天的課表？' : '刪除範本？（已經排好的日子不受影響）')) { const oid = draft.obj.id; draft = null; closeModal(); await commit({ ...data, [col]: data[col].filter(x => x.id !== oid) }, '已刪除'); } break; }
    // 選動作
    case 'pick-confirm': {
      const ids = [...pickChecked]; if (!ids.length) { toast('先勾選動作'); break; }
      el('picker').close();
      if (pickerMode === 'session' && s) { s.items.push(...ids.map(x => newItem(x, true))); await save(); render(); }
      if (pickerMode === 'draft' && draft) { draft.obj.items.push(...ids.map(x => newItem(x, false))); rerenderEditor(); }
      break;
    }
    // 訓練中
    case 's-add-ex': exercisePicker('session'); break;
    case 's-type': { const st = s.items[i].sets[j]; st.type = TYPE_ORDER[(TYPE_ORDER.indexOf(st.type) + 1) % TYPE_ORDER.length]; await save(); render(); break; }
    case 's-prev': { const prev = logsFor(s.items[i].exerciseId).find(l => l.date <= s.date && l.sessionId !== s.id)?.sets[j]; if (prev) { Object.assign(s.items[i].sets[j], { weight: prev.weight, reps: prev.reps, type: prev.type || 'N' }); await save(); render(); } break; }
    case 's-done': {
      const st = s.items[i].sets[j];
      if (!st.done && !(Number(st.reps) >= 1)) { toast('先填次數'); break; }
      st.done = !st.done;
      if (st.weight === '') st.weight = 0;
      try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume?.(); } catch { }
      await save(); render();
      if (st.done) startTimer(restOf(s.items[i]));
      break;
    }
    case 's-add-set': { const sets = s.items[i].sets, last = sets[sets.length - 1]; sets.push(last ? { type: last.type === 'W' ? 'N' : last.type, weight: last.weight, reps: last.reps, done: false } : { type: 'N', weight: '', reps: '', done: false }); await save(); render(); break; }
    case 's-rm-set': { const sets = s.items[i].sets; if (sets.length && (!sets[sets.length - 1].done || confirm('最後一組已打勾，確定刪除？'))) { sets.pop(); await save(); render(); } break; }
    case 's-item-menu': itemMenu(i); break;
    case 's-move': { const it = s.items, k = i + Number(b.dataset.d); if (k >= 0 && k < it.length) { [it[i], it[k]] = [it[k], it[i]]; await save(); closeModal(); render(); } break; }
    case 's-rm-item': if (confirm('移除「' + name(s.items[i].exerciseId) + '」？這個動作打勾的組也會一起移除。')) { s.items.splice(i, 1); await save(); closeModal(); render(); } break;
    case 's-finish': await finishSession(); break;
    case 's-discard': if (confirm('放棄這次訓練？打勾的組也不會保存。')) { data.session = null; await save(); render(); toast('已放棄'); } break;
  }
});

/* ================= 輸入 ================= */
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'search-ex') { const q = t.value.trim().toLowerCase(), found = data.exercises.filter(x => (x.name + x.group + x.type).toLowerCase().includes(q)); el('exercise-list').innerHTML = found.length ? found.map(x => exerciseRow(x, 'edit-ex')).join('') : '<p class="muted">找不到符合的動作。</p>'; return; }
  if (t.id === 'pick-search') { el('pick-list').innerHTML = pickList(t.value); return; }
  // 訓練中的重量、次數
  const live = t.closest('[data-live]');
  if (live && data.session && t.dataset.f) { data.session.items[+live.dataset.i].sets[+live.dataset.j][t.dataset.f] = numOrBlank(t.value); persistSoon(); updateSessionStats(); return; }
  // 訓練中的動作設定（休息、備註）
  if (t.dataset.sf && data.session) { const it = data.session.items[+t.dataset.i]; it[t.dataset.sf] = t.dataset.sf === 'note' ? t.value : numOrBlank(t.value); persistSoon(); return; }
  // 範本／課表編輯器
  if (t.dataset.df && draft) {
    const di = t.dataset.di, dj = t.dataset.dj, f = t.dataset.df;
    const target = dj != null ? draft.obj.items[+di].sets[+dj] : di != null ? draft.obj.items[+di] : draft.obj;
    target[f] = ['name', 'note', 'date'].includes(f) ? t.value : numOrBlank(t.value);
  }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.dataset.pick) { t.checked ? pickChecked.add(t.dataset.pick) : pickChecked.delete(t.dataset.pick); return; }
  if (t.id === 'ex-type') { const inc = el('ex-inc'); if (inc && Object.values(INC_DEFAULT).includes(Number(inc.value))) inc.value = INC_DEFAULT[t.value] ?? 2.5; return; }
  if (t.id === 'train-date') { day = t.value || date(); render(); }
  if (t.id === 'progress-select') { selected = t.value; render(); }
  if (['camera-file', 'album-file', 'replace-file'].includes(t.id)) await addPhotos(t);
  if (t.id === 'restore-file' && t.files[0]) {
    try {
      const x = JSON.parse(await t.files[0].text());
      if (!validateBackup(x)) throw Error();
      if (confirm('還原將取代目前所有資料' + (syncOn() ? '，並上傳到試算表' : '') + '，確定繼續？')) await commit({ ...normalize(x.data), session: null }, '備份還原完成');
    } catch { toast('備份格式不正確或已損毀'); }
    t.value = '';
  }
});
async function addPhotos(input) {
  const files = Array.from(input.files); if (!files.length) return;
  const form = input.form || input.closest('form'), target = photoDraft, fields = form.querySelector('#photo-fields'), status = form.querySelector('#photo-status'), saveButton = form.querySelector('[type=submit]');
  const replaceIndex = input.id === 'replace-file' ? Number(input.dataset.index) : null;
  input.value = ''; fields.disabled = true; saveButton.disabled = true; status.textContent = '正在處理照片…';
  const photos = [];
  try {
    for (const file of files) { try { photos.push(await compress(file)); } catch { } }
    if (target !== photoDraft || !form.isConnected || !el('modal').open) return;
    if (photos.length) { if (replaceIndex === null) target.photos.push(...photos); else target.photos[replaceIndex] = photos[0]; form.querySelector('#draft-photos').innerHTML = photoList(); }
    const failed = files.length - photos.length;
    status.textContent = (photos.length ? '已' + (replaceIndex === null ? '加入' : '替換') + ' ' + photos.length + ' 張照片，記得按儲存。' : '') + (failed ? failed + ' 張照片無法讀取，請改用 JPG 或 PNG。' : '');
  } finally { fields.disabled = false; saveButton.disabled = false; }
}

/* ================= 送出表單 ================= */
document.addEventListener('submit', async e => {
  const f = e.target;
  if (!['ex-form', 'log-form', 'body-form', 'profile-form', 'sched-form', 'quick-ex', 'sync-form'].includes(f.id)) return;
  e.preventDefault();
  const v = Object.fromEntries(new FormData(f));
  if (f.id === 'ex-form') {
    if (!v.name.trim()) { toast('請輸入動作名稱'); return; }
    const x = { ...editExercise, ...v, name: v.name.trim(), increment: Number(v.increment) > 0 ? Number(v.increment) : (INC_DEFAULT[v.type] ?? 2.5), rest: numOrBlank(v.rest), photos: editExercise.photos };
    const existing = data.exercises.some(e => e.id === x.id);
    if (await commit({ ...data, exercises: existing ? data.exercises.map(e => e.id === x.id ? x : e) : [...data.exercises, x] })) closeModal();
  }
  if (f.id === 'quick-ex') {
    if (!v.name.trim()) return;
    const x = { id: uid(), name: v.name.trim(), group: v.group, type: v.type, seat: '', grip: '', setup: '', photos: [], increment: INC_DEFAULT[v.type] ?? 2.5, rest: '' };
    if (await commit({ ...data, exercises: [...data.exercises, x] }, '已建立「' + x.name + '」')) { pickChecked.add(x.id); el('pick-list').innerHTML = pickList(el('pick-search').value); f.reset(); f.closest('details').open = false; }
  }
  if (f.id === 'log-form') {
    const sets = [...document.querySelectorAll('.set-row')].map(r => ({ weight: Number(r.querySelector('.weight').value), reps: Number(r.querySelector('.reps').value), rir: r.querySelector('.rir').value.trim() === '' ? null : Number(r.querySelector('.rir').value), type: r.querySelector('.stype').dataset.type || 'N' }));
    if (sets.some(s => !numIn(s.weight, 0, 2000) || !numIn(s.reps, 1, 1000) || !Number.isInteger(s.reps) || (s.rir != null && !numIn(s.rir, 0, 20)))) { toast('每組要有重量（徒手填 0）和次數'); return; }
    const l = { ...(editingLog || {}), id: editingLog?.id || uid(), exerciseId: f.dataset.id, date: v.date, sets, setup: v.setup, note: v.note };
    day = v.date;
    if (await commit({ ...data, logs: [...data.logs.filter(x => x.id !== l.id), l] })) closeModal();
  }
  if (f.id === 'body-form') {
    const b = { id: f.dataset.id || uid(), date: v.date, weight: v.weight === '' ? null : Number(v.weight), waist: v.waist === '' ? null : Number(v.waist), fat: v.fat === '' ? null : Number(v.fat), note: v.note, photos: bodyDraft?.photos || [] };
    if ([b.weight, b.waist, b.fat].every(x => x === null) && !b.photos.length) { toast('請至少輸入一項測量數據或照片'); return; }
    const old = data.body.find(x => x.date === b.date && x.id !== b.id);
    if (old && !confirm('此日期已有紀錄，確定以此資料取代？')) return;
    if (await commit({ ...data, body: [...data.body.filter(x => x.id !== b.id && x.date !== b.date), b] })) closeModal();
  }
  if (f.id === 'profile-form') { const p = Object.fromEntries(Object.entries(v).map(([k, n]) => [k, Number(n)])); if (p.paceMin > p.paceMax) { toast('最低參考值不得大於最高值'); return; } await commit({ ...data, profile: { ...data.profile, ...p } }); }
  if (f.id === 'sched-form') {
    const t = data.templates.find(x => x.id === v.tpl), n = Number(v.repeat) || 1;
    if (!t || !dayValid(v.date)) { toast('請選範本和日期'); return; }
    const add = Array.from({ length: n }, (_, k) => planFromTemplate(t, shift(v.date, k * 7)));
    planDay = v.date; calMonth = v.date.slice(0, 7);
    if (await commit({ ...data, plans: [...data.plans, ...add] }, '已排入 ' + n + ' 天')) closeModal();
  }
  if (f.id === 'sync-form') await saveSyncSettings(v.url.trim(), v.key.trim());
});

/* ================= 雲端同步 ================= */
// 流程：先下載雲端的新資料（pull）→ 上傳手機的修改（push）。每筆資料有 id＋修改時間，新的蓋舊的。
const syncOn = () => !!(data.sync.url && data.sync.key);
const photoHashCache = new Map();
async function photoHash(p) {
  if (photoHashCache.has(p)) return photoHashCache.get(p);
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(p));
  const h = [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  photoHashCache.set(p, h); return h;
}
async function api(action, payload = {}) {
  let r;
  try { r = await fetch(data.sync.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ key: data.sync.key, action, ...payload }) }); }
  catch { throw Object.assign(Error(!navigator.onLine ? '目前沒有網路' : data.sync.lastSync ? '網路不穩，連不到試算表' : '連不到同步網址（網址錯誤，或 Apps Script 存取權不是「所有人」）'), { net: true }); }
  if (!r.ok) throw Error('連線失敗（HTTP ' + r.status + '）');
  let j; try { j = await r.json(); } catch { throw Error('回應格式不對：請確認貼的是 Apps Script「網頁應用程式」網址，存取權設為「所有人」'); }
  if (!j.ok) throw Error(j.error || '同步失敗');
  return j;
}
function markAllDirty() { const now = Date.now(), dirty = { ...data.sync.dirty }; for (const c of COLS) for (const r of data[c]) dirty[c + '|' + r.id] = r.updatedAt || now; dirty['profile|main'] = data.profile.updatedAt || now; data.sync.dirty = dirty; }
function scheduleSync() { if (!syncOn()) return; updateBadge(); clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(), 3000); }
function updateBadge() {
  const b = el('sync-badge'); if (!b) return;
  if (!syncOn()) { b.hidden = true; return; }
  const n = Object.keys(data.sync.dirty).length;
  b.hidden = false; b.className = 'iconbtn' + (data.sync.error ? ' err' : n ? ' warn' : '');
  b.textContent = syncing ? '☁ 同步中' : data.sync.error ? '⚠ 同步失敗' : data.sync.offline ? '☁ 離線' + (n ? '，待上傳 ' + n : '') : n ? '☁ 待上傳 ' + n : '☁ 已同步';
}
async function toWire(rec) {
  const d = rec.data;
  if (!d || !('photos' in d)) return rec;
  const keys = [];
  for (const p of d.photos || []) {
    if (!validPhoto(p)) continue;
    const h = await photoHash(p);
    if (!data.sync.photoMap[h]) {
      const mime = p.slice(5, p.indexOf(';'));
      const j = await api('uploadPhoto', { hash: h, mime, base64: p.slice(p.indexOf(',') + 1), label: rec.col === 'body' ? '體態 ' + d.date : '動作 ' + d.name });
      data.sync.photoMap[h] = j.fileId; await save();
    }
    keys.push(h);
  }
  const { photos, ...rest } = d;
  return { ...rec, data: { ...rest, photoKeys: keys } };
}
async function push() {
  const entries = Object.entries(data.sync.dirty); if (!entries.length) return 0;
  const recs = [];
  for (const [k, stamp] of entries) {
    const [col, id] = k.split('|');
    let rec;
    if (col === 'profile') rec = { col, id: 'main', updatedAt: data.profile.updatedAt || stamp, deleted: false, data: data.profile };
    else if (COLS.includes(col)) { const r = data[col].find(x => x.id === id); rec = r ? { col, id, updatedAt: r.updatedAt || stamp, deleted: false, data: r } : { col, id, updatedAt: stamp, deleted: true, data: null }; }
    else { delete data.sync.dirty[k]; continue; }
    recs.push({ k, stamp, rec });
  }
  for (const x of recs) x.rec = await toWire(x.rec);
  for (let i = 0; i < recs.length; i += 100) {
    const part = recs.slice(i, i + 100);
    await api('push', { records: part.map(x => x.rec) });
    for (const x of part) if (data.sync.dirty[x.k] === x.stamp) delete data.sync.dirty[x.k];
    await save(); updateBadge();
  }
  return recs.length;
}
async function resolvePhotos(keys, local) {
  const have = new Map();
  for (const p of local?.photos || []) have.set(await photoHash(p), p);
  const out = [];
  for (const h of keys) {
    if (have.has(h)) { out.push(have.get(h)); continue; }
    const j = await api('getPhoto', { hash: h });
    const p = 'data:' + j.mime + ';base64,' + j.base64;
    if (!validPhoto(p)) continue;
    photoHashCache.set(p, h); data.sync.photoMap[h] = j.fileId; out.push(p);
  }
  return out;
}
async function pull() {
  const j = await api('pull', { since: data.sync.lastRev || 0 });
  let applied = 0;
  for (const rec of j.records || []) {
    const k = rec.col + '|' + rec.id, dirtyAt = data.sync.dirty[k];
    if (rec.col === 'profile') {
      if (dirtyAt && (data.profile.updatedAt || 0) > rec.updatedAt) continue;
      if ((data.profile.updatedAt || 0) === rec.updatedAt) continue;
      if (rec.data) { data.profile = { ...defaultProfile, ...rec.data, updatedAt: rec.updatedAt }; applied++; }
      delete data.sync.dirty[k]; continue;
    }
    if (!COLS.includes(rec.col)) continue;
    const local = data[rec.col].find(x => x.id === rec.id);
    if (dirtyAt && (local ? (local.updatedAt || 0) : dirtyAt) >= rec.updatedAt) continue; // 手機上的比較新，等一下會上傳
    if (local && local.updatedAt === rec.updatedAt && !rec.deleted) continue;          // 一樣，不用動
    if (rec.deleted) { if (local) { data[rec.col] = data[rec.col].filter(x => x.id !== rec.id); applied++; } }
    else {
      const d = { ...rec.data };
      if (Array.isArray(d.photoKeys)) { d.photos = await resolvePhotos(d.photoKeys, local); delete d.photoKeys; }
      d.id = rec.id; d.updatedAt = rec.updatedAt;
      data[rec.col] = local ? data[rec.col].map(x => x.id === rec.id ? d : x) : [...data[rec.col], d];
      applied++;
    }
    delete data.sync.dirty[k];
  }
  if (applied) { const sync = data.sync, session = data.session; data = { ...normalize(data), sync, session }; }
  data.sync.lastRev = j.rev;
  await save();
  return applied;
}
async function syncNow({ quiet = true } = {}) {
  if (!syncOn() || syncing) return;
  if (!navigator.onLine) { data.sync.error = ''; data.sync.offline = true; updateBadge(); if (!quiet) toast('目前沒有網路，有網路時會自動同步'); return; }
  syncing = true; updateBadge();
  let applied = 0;
  try {
    applied += await pull();
    if (await push()) applied += await pull();
    data.sync.lastSync = Date.now(); data.sync.error = ''; data.sync.offline = false;
    await save();
    if (!quiet) toast('同步完成');
  } catch (e) {
    if (e.net && data.sync.lastSync) { data.sync.error = ''; data.sync.offline = true; clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(), 60000); } // 網路不穩：資料留在手機，一分鐘後再試
    else data.sync.error = e.message;
    await save().catch(() => { });
    if (!quiet) toast('同步失敗：' + e.message);
  } finally {
    syncing = false; updateBadge();
    const busy = el('modal').open || el('picker').open || (tab === 'train' && data.session);
    if (tab === 'settings' && !busy) render();
    else if (applied && !busy) render();
  }
}
async function saveSyncSettings(url, key) {
  if (!url && !key) { toast('請貼上同步網址和金鑰'); return; }
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { toast('網址格式不對：要是 https://script.google.com/macros/s/…/exec'); return; }
  if (!key) { toast('請貼上同步金鑰'); return; }
  const changed = url !== data.sync.url;
  const prev = data.sync;
  data.sync = changed ? { ...defaultSync(), url, key } : { ...data.sync, url, key };
  try {
    const j = await api('ping');
    data.sync.sheetUrl = j.url || ''; data.sync.sheetName = j.name || '';
    data.sync.error = '';
    if (changed) {
      const hasLocal = COLS.some(c => data[c].length);
      if (hasLocal && confirm('連線成功：「' + (j.name || '試算表') + '」\n\n要把這支手機上的全部資料上傳到這個試算表嗎？\n（選「取消」就只下載試算表裡的資料）')) markAllDirty();
    }
    await save(); toast('連線成功：' + (j.name || '試算表'));
    render(); syncNow({ quiet: false });
  } catch (e) {
    data.sync = prev; await save();
    toast('連線失敗：' + e.message); render();
  }
}
window.addEventListener('online', () => syncNow());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && syncOn() && Date.now() - (data.sync.lastSync || 0) > 60000) syncNow(); });

/* ================= 安裝、啟動 ================= */
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; });
el('install').onclick = async () => { if (installPrompt) { await installPrompt.prompt(); installPrompt = null; } else showModal('安裝肌力日誌', '<p>請用 Android Chrome 開啟本頁，點右上角選單，選擇「新增至主畫面」或「安裝應用程式」。若你已經透過主畫面開啟，可直接使用。</p>'); };
el('modal').addEventListener('close', () => { draft = null; if (data.session && tab === 'train') render(); });
(async () => {
  try {
    db = await openDB();
    const stored = await read();
    data = normalize(stored);
    if (data.session) tab = 'train';
    render();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => { });
    if (syncOn()) syncNow();
  } catch (e) {
    el('app').innerHTML = '<div class="section"><h2>本機儲存無法開啟</h2><p>請允許瀏覽器儲存網站資料，並避免無痕模式，再重新載入。</p></div>';
  }
})();
