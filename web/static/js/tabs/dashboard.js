// 대시보드 탭: 다중 화면(CCTV·UAV·TOD·드론 …) 그리드 + 화면별 소스·모델·성능 + 선택 화면 정찰 보고·추적 표
// + 성능 현황 + 전처리 제어(모든 화면 공통).
//
// 영상은 WebSocket 하나(/ws/frames)로 모든 화면을 받는다(브라우저 동시 연결 6개 제한 회피).
// 소켓이 막힌 환경이면 화면별 MJPEG 로 대신 연결한다.
// 화면 칸(DOM)은 한 번 만들고 폴링 때는 글자만 바꾼다 → 열어 둔 설정 패널 입력이 지워지지 않는다.
import { api } from '../common/api.js';
import { renderSliders, setStatus } from '../common/sliders.js';
import { FrameSocket } from '../common/frame-socket.js';

const FEEDS = [
  ['tracked', '추적'], ['detect', '탐지'], ['stage3', '표적강조'],
  ['stage2', '화질향상'], ['stage1', '노이즈제거'], ['original', '원본'],
];
const LS = { layout: 'nit_mv_layout', sel: 'nit_mv_sel', feeds: 'nit_mv_feeds' };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 저장 불가 환경 */ } };

let _alive = false;
let _channels = [];            // 최신 /api/channels 스냅샷
let _channelRevision = 0;      // PATCH 전에 시작한 폴링 응답은 건너뛴다.
let _kinds = [];
let _max = 16;
let _models = [];              // /api/detector/models
const _tiles = new Map();      // 화면 id → { el, img, before, feedKey }
let _sel = null;               // 선택 화면(오른쪽 표·정찰 보고)
let _focus = null;             // 크게 보기 화면
let _compare = false;          // 크게 보기에서 처리 전/후 나란히
let _feeds = {};               // 화면 id → 보는 피드
let _sock = null;
let _timers = [];
let _busy = { ch: false, perf: false, det: false };
let _onKey = null;

// 전처리 단계 on/off(모든 화면 공통) — 피드 버튼 노출 결정용. loadPreprocess 에서 갱신.
const _stage = { mode: 'auto', fog: true, dark: true, stage2: true, stage3: false };

// ── 공통 표시 도우미 ─────────────────────────────────────────────────
function shortModel(p) {
  if (!p) return '모델 없음';
  return String(p).replace(/^models\//, '');
}
function fmt(v, d = 1) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(d) : '—';
}
function chById(id) { return _channels.find((c) => c.id === id) || null; }

function _isFeedVisible(id, ch) {
  if (id === 'tracked' || id === 'detect' || id === 'original') return true;
  if (ch && ch.preprocess === false) return false;   // 전처리 끈 화면은 단계 피드 = 원본
  if (id === 'stage2') return _stage.stage2;
  if (id === 'stage3') return _stage.stage3;
  if (id === 'stage1') return _stage.mode !== 'none' && (_stage.fog || _stage.dark);
  return false;
}

// ── 화면 칸 ──────────────────────────────────────────────────────────
function tileHtml(id) {
  return `
  <div class="mv-head">
    <span class="mv-dot"></span>
    <span class="mv-id">${esc(id)}</span>
    <span class="mv-kind"></span>
    <span class="mv-name"></span>
    <span class="mv-actions">
      <button class="mv-icon mv-compare-btn" data-act="compare" title="처리 전/후 나란히"><span class="material-icons">compare</span></button>
      <button class="mv-icon" data-act="settings" title="화면 설정(소스·모델·민감도)"><span class="material-icons">tune</span></button>
      <button class="mv-icon" data-act="focus" title="크게 보기 / 돌아가기"><span class="material-icons mv-focus-icon">open_in_full</span></button>
    </span>
  </div>
  <div class="mv-video">
    <div class="mv-frames"><img class="mv-img-before" alt=""><img class="mv-img" alt=""></div>
    <div class="feed-overlay"></div>
    <div class="mv-idle"><span class="mv-idle-text">소스 없음</span><button class="mv-btn blue" data-act="settings">소스 연결</button></div>
    <div class="mv-panel" hidden></div>
  </div>
  <div class="mv-foot"><div class="mv-model"></div><div class="mv-perf"></div></div>`;
}

function ensureTile(ch) {
  let t = _tiles.get(ch.id);
  if (t) return t;
  const el = document.createElement('div');
  el.className = 'mv-tile';
  el.dataset.ch = ch.id;
  el.innerHTML = tileHtml(ch.id);
  t = { el, img: el.querySelector('.mv-img'), before: el.querySelector('.mv-img-before'), feedKey: '', opened: null, trailPending: false };
  _tiles.set(ch.id, t);
  return t;
}

function syncTiles() {
  const grid = $('mv-grid');
  if (!grid) return;
  const ids = new Set(_channels.map((c) => c.id));
  for (const [id, t] of _tiles) {
    if (!ids.has(id)) { clearImg(t.img); clearImg(t.before); t.el.remove(); _tiles.delete(id); }
  }
  _channels.forEach((ch, i) => {
    const t = ensureTile(ch);
    if (grid.children[i] !== t.el) grid.insertBefore(t.el, grid.children[i] || null);
    updateTile(ch, t);
  });
  if (_focus && !ids.has(_focus)) _focus = null;
  applyLayout();
}

function updateTile(ch, t) {
  const el = t.el;
  const opened = Boolean(ch.source_opened);
  const hasSrc = Boolean(ch.source);
  el.querySelector('.mv-dot').className = 'mv-dot ' + (opened ? 'on' : (hasSrc ? 'wait' : ''));
  const kind = el.querySelector('.mv-kind');
  kind.textContent = ch.kind_label || ch.kind;
  kind.className = 'mv-kind kind-' + (ch.kind || 'other');
  const name = el.querySelector('.mv-name');
  name.textContent = ch.name;
  name.title = `${ch.name} · ${ch.source || '소스 없음'}`;
  el.classList.toggle('selected', ch.id === _sel);

  el.querySelector('.mv-model').innerHTML =
    `<span class="material-icons">memory</span>${esc(shortModel(ch.model))}${ch.task ? ' · ' + esc(ch.task) : ''}`
    + (ch.preprocess ? '' : ' · <span class="mv-warn">전처리 끔</span>');

  const perf = el.querySelector('.mv-perf');
  if (opened) {
    const tm = ch.timings_ms || {};
    const lag = Number(ch.fps) > 0 && Number(ch.track_fps) < Number(ch.fps) * 0.9;
    perf.innerHTML = `<span class="${lag ? 'mv-warn' : ''}" title="실제 처리 / 소스 fps">처리 ${fmt(ch.track_fps)}/${fmt(ch.fps, 0)} fps</span>`
      + `<span title="한 프레임 처리 시간 기준 최대 처리 속도">여유 ${fmt(ch.proc_fps, 0)}</span>`
      + `<span title="전처리~인코딩 한 프레임 전체">지연 ${fmt(tm.total, 0)} ms</span>`
      + `<span title="YOLO 추론">탐지 ${fmt(tm.det, 0)} ms</span>`
      + `<span>추적 ${ch.n_tracks ?? 0}</span>`
      + `<span class="${ch.dropped_frames ? 'mv-warn' : ''}" title="1배속 유지를 위해 건너뛴 프레임 누계">드롭 ${ch.dropped_frames ?? 0}</span>`;
  } else {
    perf.innerHTML = `<span>${hasSrc ? '연결 중…' : '대기'}</span>`;
  }

  const idle = el.querySelector('.mv-idle');
  idle.style.display = opened ? 'none' : 'flex';
  el.querySelector('.mv-idle-text').textContent = hasSrc ? (ch.last_error || '연결 중…') : '소스 없음 — 영상 파일이나 RTSP 주소를 연결하세요';
  if (t.opened && !opened) { clearImg(t.img); clearImg(t.before); }   // 중지·끊김 → 잔상 제거
  t.opened = opened;

  // 피드 버튼(보이는 피드가 바뀔 때만 다시 만든다)
  const feeds = FEEDS.filter(([id]) => _isFeedVisible(id, ch));
  if (!feeds.some(([id]) => id === (_feeds[ch.id] || 'tracked'))) _feeds[ch.id] = 'tracked';
  const cur = _feeds[ch.id] || 'tracked';
  const key = feeds.map((f) => f[0]).join(',') + '|' + cur;
  if (key !== t.feedKey) {
    t.feedKey = key;
    const overlay = el.querySelector('.feed-overlay');
    overlay.innerHTML = feeds.map(([id, label]) =>
      `<button class="feed-btn ${id === cur ? 'active' : ''}" data-feed="${id}">${label}</button>`).join('');
    overlay.querySelector('[data-feed=detect]').insertAdjacentHTML('afterend',
      '<button type="button" class="feed-btn" data-act="toggle-trail">YOLO만</button>');
  }
  updateTrailControls(ch, t);
}

function updateTrailControls(ch, t) {
  const trail = ch.trail !== false;
  const button = t.el.querySelector('[data-act=toggle-trail]');
  if (button) {
    const yoloOnly = _feeds[ch.id] === 'detect' && !trail;
    button.classList.toggle('active', yoloOnly);
    button.setAttribute('aria-pressed', String(yoloOnly));
    button.title = yoloOnly ? '이동 방향과 점 다시 표시' : '이동 방향과 점을 숨긴 탐지 화면 보기';
    button.disabled = t.trailPending;
  }
  const checkbox = t.el.querySelector('[data-f=trail]');
  if (checkbox) {
    checkbox.checked = trail;
    checkbox.disabled = t.trailPending;
  }
}

function applyLayout() {
  const grid = $('mv-grid');
  if (!grid) return;
  const n = _channels.length;
  const set = lsGet(LS.layout, 'auto');
  const auto = n <= 1 ? 1 : (n <= 4 ? 2 : (n <= 9 ? 3 : 4));
  const cols = _focus ? 1 : (set === 'auto' ? auto : Number(set) || auto);
  grid.style.setProperty('--cols', String(cols));
  grid.classList.toggle('focus', Boolean(_focus));
  for (const [id, t] of _tiles) {
    const f = id === _focus;
    t.el.classList.toggle('focused', f);
    t.el.querySelector('.mv-focus-icon').textContent = f ? 'close_fullscreen' : 'open_in_full';
    const cmp = f && _compare;
    t.el.querySelector('.mv-video').classList.toggle('compare', cmp);
    t.el.querySelector('.mv-compare-btn').classList.toggle('active', cmp);
    if (!cmp) clearImg(t.before);
  }
  updateSubs();
}

// ── 영상 수신 ────────────────────────────────────────────────────────
function setBlob(img, blob) {
  const url = URL.createObjectURL(blob);
  const old = img._url;
  img._url = url;
  img.dataset.mjpeg = '';
  img.src = url;
  if (old) URL.revokeObjectURL(old);
}
function clearImg(img) {
  if (!img) return;
  if (img._url) { URL.revokeObjectURL(img._url); img._url = null; }
  img.dataset.mjpeg = '';
  img.removeAttribute('src');
}

function wantedSubs() {
  const subs = [];
  for (const ch of _channels) {
    if (_focus && ch.id !== _focus) continue;
    const feed = _feeds[ch.id] || 'tracked';
    subs.push([ch.id, feed]);
    if (_focus === ch.id && _compare && feed !== 'original') subs.push([ch.id, 'original']);
  }
  return subs;
}

function updateSubs() {
  if (!_sock) return;
  const subs = wantedSubs();
  const n = subs.length;
  _sock.setSubs(subs, n <= 1 ? 30 : (n <= 4 ? 20 : 12));
  if (_sock.mode === 'mjpeg') applyMjpeg(subs);
}

function onFrame(ch, feed, blob) {
  const t = _tiles.get(ch);
  if (!t) return;
  const cur = _feeds[ch] || 'tracked';
  if (feed === cur) setBlob(t.img, blob);
  else if (feed === 'original' && _focus === ch && _compare) setBlob(t.before, blob);
}

// 소켓을 못 쓸 때: 화면별 MJPEG(화면이 많으면 브라우저 연결 제한으로 일부가 멈출 수 있다)
function applyMjpeg(subs) {
  const want = new Map();
  for (const [ch, feed] of subs) {
    const t = _tiles.get(ch);
    if (!t) continue;
    const img = feed === (_feeds[ch] || 'tracked') ? t.img : t.before;
    want.set(img, `${ch}/${feed}`);
  }
  for (const t of _tiles.values()) {
    for (const img of [t.img, t.before]) {
      const key = want.get(img);
      if (!key) { if (img.dataset.mjpeg) clearImg(img); continue; }
      if (img.dataset.mjpeg !== key) {
        const [ch, feed] = key.split('/');
        if (img._url) { URL.revokeObjectURL(img._url); img._url = null; }
        img.src = api.channelMjpeg(ch, feed);
        img.dataset.mjpeg = key;
      }
    }
  }
}

function onSockMode(mode) {
  const el = $('mv-conn');
  if (el) {
    el.textContent = mode === 'ws' ? '영상 수신: WebSocket'
      : (mode === 'mjpeg' ? '영상 수신: MJPEG(대체 — 화면이 많으면 일부가 멈출 수 있음)' : '영상 연결 중…');
    el.className = 'text-xs ' + (mode === 'mjpeg' ? 'text-amber-500' : 'text-text-light-secondary dark:text-dark-secondary');
  }
  if (mode === 'mjpeg') applyMjpeg(wantedSubs());
  else for (const t of _tiles.values()) for (const img of [t.img, t.before]) if (img.dataset.mjpeg) clearImg(img);
}

// ── 화면 설정 패널 ───────────────────────────────────────────────────
function modelOptions(current) {
  if (!_models.length) return `<option value="${esc(current || '')}">${esc(shortModel(current))}</option>`;
  let found = false;
  const opts = _models.map((m) => {
    const sel = m.path === current;
    if (sel) found = true;
    const cn = (m.class_names && m.class_names.length) ? ` · ${m.class_names.length}종` : '';
    const gpu = m.loaded ? ` · GPU●${m.refs}` : '';
    return `<option value="${esc(m.path)}" ${sel ? 'selected' : ''}>${esc(m.name)} · ${esc(m.task || '?')}${m.imgsz ? ' · ' + m.imgsz + 'px' : ''}${cn}${gpu}</option>`;
  });
  if (current && !found) opts.unshift(`<option value="${esc(current)}" selected>${esc(shortModel(current))}</option>`);
  return opts.join('');
}

function panelHtml(ch) {
  const kinds = _kinds.map((k) => `<option value="${esc(k.id)}" ${k.id === ch.kind ? 'selected' : ''}>${esc(k.label)}</option>`).join('');
  const conf = Number(ch.conf ?? 0.3);
  return `
  <div class="mv-panel-head"><b>화면 ${esc(ch.id)} 설정</b><button class="mv-icon" data-act="close" title="닫기"><span class="material-icons">close</span></button></div>
  <div class="mv-row"><span class="lbl">이름</span><input type="text" data-f="name" maxlength="40" value="${esc(ch.name)}" class="grow">
    <select data-f="kind" title="영상 종류">${kinds}</select><button class="mv-btn" data-act="save-meta">저장</button></div>
  <div class="mv-sec">입력 소스 <span class="mv-sub">${esc(ch.source || '없음')}</span></div>
  <div class="mv-row"><input type="text" data-f="source" placeholder="rtsp://…  ·  http://…  ·  0(카메라)  ·  서버 경로" class="grow">
    <button class="mv-btn blue" data-act="source">▶ 연결</button></div>
  <div class="mv-row"><input type="file" data-f="video" accept="video/*" hidden>
    <button class="mv-btn primary" data-act="pick-video">📁 영상 파일 올리기</button><button class="mv-btn" data-act="reset">⏹ 중지</button></div>
  <div class="mv-sec">탐지 모델</div>
  <div class="mv-row"><select data-f="model" class="grow">${modelOptions(ch.model)}</select>
    <button class="mv-btn blue" data-act="model">적용</button>
    <button class="mv-icon" data-act="models-reload" title="모델 목록 새로고침(폴더에 넣은 모델 반영)"><span class="material-icons">refresh</span></button></div>
  <div class="mv-row"><input type="file" data-f="mfile" accept=".pt,.engine,.onnx" hidden><input type="file" data-f="mcfg" accept=".yaml,.yml" hidden>
    <button class="mv-btn" data-act="pick-mfile">가중치(.pt/.engine)</button><button class="mv-btn" data-act="pick-mcfg" title="라벨·입력크기 config(선택)">라벨 yaml</button>
    <button class="mv-btn primary" data-act="model-upload">⬆ 올리고 적용</button></div>
  <div class="mv-row mv-sub" data-v="mfiles">선택한 파일 없음</div>
  <div class="mv-sec">탐지·표시</div>
  <div class="mv-row"><span class="lbl" title="탐지 신뢰도 임계. 낮추면 민감(오탐↑), 높이면 확실한 것만">conf</span>
    <input type="range" data-f="conf" min="0.05" max="0.9" step="0.01" value="${conf}" class="grow"><span class="mono" data-v="conf">${conf.toFixed(2)}</span></div>
  <div class="mv-row"><label><input type="checkbox" data-f="preprocess" ${ch.preprocess ? 'checked' : ''}> 전처리 사용</label>
    <label><input type="checkbox" data-f="trail"> 이동 방향·점</label></div>
  ${ch.primary
    ? '<div class="mv-sub">1번은 기본 화면입니다(보고서·녹화·도착시각 추정 탭이 이 화면을 씀). 지울 수 없습니다.</div>'
    : '<div class="mv-row"><button class="mv-btn danger" data-act="delete">🗑 화면 삭제</button></div>'}
  <div class="mv-msg"></div>`;
}

function openPanel(id) {
  const t = _tiles.get(id);
  const ch = chById(id);
  if (!t || !ch) return;
  const p = t.el.querySelector('.mv-panel');
  p.innerHTML = panelHtml(ch);
  p.hidden = false;
  updateTrailControls(ch, t);
  if (!_models.length) loadModels().then(() => { const s = p.querySelector('[data-f=model]'); if (s) s.innerHTML = modelOptions((chById(id) || ch).model); });
}
function closePanel(id) {
  const t = _tiles.get(id);
  if (t) { const p = t.el.querySelector('.mv-panel'); p.hidden = true; p.innerHTML = ''; }
}

function panelMsg(id, text, ok) {
  const t = _tiles.get(id);
  const m = t && t.el.querySelector('.mv-msg');
  if (m) { m.textContent = text; m.className = 'mv-msg ' + (ok ? 'ok' : 'err'); }
  setStatus('mv-status', `화면 ${id}: ${text}`, ok);
}
const errText = (r) => (r.data && (r.data.detail || r.data.error)) || '실패';

async function setTrail(id, enabled) {
  const t = _tiles.get(id);
  const ch = chById(id);
  if (!t || !ch || t.trailPending) return;
  t.trailPending = true;
  updateTrailControls(ch, t);
  const r = await api.patch(`/api/channels/${encodeURIComponent(id)}`, { trail: enabled });
  t.trailPending = false;
  if (_tiles.get(id) !== t) return;

  const current = chById(id);
  if (r.ok) {
    current.trail = r.data.trail;
    _channelRevision += 1;
  } else {
    panelMsg(id, '이동 표시 변경 실패: ' + errText(r), false);
  }
  updateTrailControls(current, t);
}

let _confTimer = null;
async function onPanelAction(id, act, panel) {
  const val = (f) => { const e = panel.querySelector(`[data-f=${f}]`); return e ? e.value : ''; };
  const enc = encodeURIComponent(id);
  if (act === 'close') { closePanel(id); return; }
  if (act === 'save-meta') {
    const r = await api.patch(`/api/channels/${enc}`, { name: val('name').trim(), kind: val('kind') });
    panelMsg(id, r.ok ? '이름·종류 저장' : '저장 실패: ' + errText(r), r.ok);
  } else if (act === 'source') {
    const src = val('source').trim();
    if (!src) { panelMsg(id, '소스 주소를 입력하세요', false); return; }
    const r = await api.post(`/api/channels/${enc}/source`, { source: src });
    panelMsg(id, r.ok ? '소스 연결: ' + (r.data.source || src) : '연결 실패: ' + errText(r), r.ok);
    if (r.ok) closePanel(id);
  } else if (act === 'pick-video') {
    panel.querySelector('[data-f=video]').click();
  } else if (act === 'reset') {
    const r = await api.post(`/api/channels/${enc}/reset`, {});
    panelMsg(id, r.ok ? '처리 중지 — 소스 해제' : '중지 실패', r.ok);
  } else if (act === 'model') {
    const path = val('model');
    if (!path) return;
    panelMsg(id, '모델 올리는 중… (처음 쓰는 모델은 수 초 걸림)', true);
    const r = await api.post(`/api/channels/${enc}/model`, { path });
    panelMsg(id, r.ok ? '모델 적용: ' + shortModel(r.data.current || path) : '모델 적용 실패: ' + errText(r), r.ok);
    loadModels();
  } else if (act === 'models-reload') {
    await loadModels();
    const s = panel.querySelector('[data-f=model]');
    if (s) s.innerHTML = modelOptions((chById(id) || {}).model);
    panelMsg(id, '모델 목록 새로고침', true);
  } else if (act === 'pick-mfile') {
    panel.querySelector('[data-f=mfile]').click();
  } else if (act === 'pick-mcfg') {
    panel.querySelector('[data-f=mcfg]').click();
  } else if (act === 'model-upload') {
    const mf = panel.querySelector('[data-f=mfile]').files[0];
    const cf = panel.querySelector('[data-f=mcfg]').files[0];
    if (!mf) { panelMsg(id, '가중치 파일(.pt/.engine/.onnx)을 먼저 고르세요', false); return; }
    const fd = new FormData();
    fd.append('file', mf);
    if (cf) fd.append('config', cf);
    fd.append('use_now', 'true');
    fd.append('channel', id);
    panelMsg(id, `업로드 중… ${mf.name}`, true);
    const r = await api.postForm('/api/detector/upload', fd);
    const sw = r.data && r.data.switched;
    if (r.ok && r.data.ok && sw && sw.ok) panelMsg(id, `저장·적용: ${r.data.path}`, true);
    else if (r.ok && r.data.ok) panelMsg(id, `저장됨: ${r.data.path} · 적용 실패: ${(sw && sw.error) || ''}`, false);
    else panelMsg(id, '업로드 실패: ' + errText(r), false);
    await loadModels();
    const s = panel.querySelector('[data-f=model]');
    if (s) s.innerHTML = modelOptions((chById(id) || {}).model);
  } else if (act === 'delete') {
    const ch = chById(id);
    if (!confirm(`화면 ${id}(${ch ? ch.name : ''})을 삭제할까요? 처리 중인 영상은 멈춥니다.`)) return;
    const r = await api.del(`/api/channels/${enc}`);
    setStatus('mv-status', r.ok ? `화면 ${id} 삭제` : '삭제 실패: ' + errText(r), r.ok);
  }
  pollChannels();
}

async function onPanelChange(id, e, panel) {
  const f = e.target.dataset.f;
  const enc = encodeURIComponent(id);
  if (f === 'video') {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    panelMsg(id, '업로드 중: ' + file.name, true);
    const r = await api.upload(`/api/channels/${enc}/upload`, file);
    panelMsg(id, r.ok ? '업로드 완료 — 처리 시작: ' + file.name : '업로드 실패: ' + errText(r), r.ok);
    if (r.ok) closePanel(id);
    pollChannels();
  } else if (f === 'mfile' || f === 'mcfg') {
    const mf = panel.querySelector('[data-f=mfile]').files[0];
    const cf = panel.querySelector('[data-f=mcfg]').files[0];
    const out = panel.querySelector('[data-v=mfiles]');
    if (out) out.textContent = [mf ? '가중치: ' + mf.name : '', cf ? '라벨: ' + cf.name : ''].filter(Boolean).join(' · ') || '선택한 파일 없음';
  } else if (f === 'trail') {
    await setTrail(id, e.target.checked);
  } else if (f === 'preprocess') {
    const r = await api.patch(`/api/channels/${enc}`, { preprocess: e.target.checked });
    panelMsg(id, r.ok ? `전처리 ${e.target.checked ? '켬' : '끔'}` : '변경 실패: ' + errText(r), r.ok);
    pollChannels();
  }
}

function onPanelInput(id, e, panel) {
  if (e.target.dataset.f !== 'conf') return;
  const v = Number(e.target.value);
  const out = panel.querySelector('[data-v=conf]');
  if (out) out.textContent = v.toFixed(2);
  clearTimeout(_confTimer);
  _confTimer = setTimeout(async () => {
    const r = await api.patch(`/api/channels/${encodeURIComponent(id)}`, { conf: v });
    panelMsg(id, r.ok ? `conf = ${v.toFixed(2)} 적용` : 'conf 적용 실패', r.ok);
  }, 200);
}

// ── 그리드 이벤트(위임) ──────────────────────────────────────────────
function select(id) {
  if (!id || _sel === id) return;
  _sel = id;
  lsSet(LS.sel, id);
  for (const [cid, t] of _tiles) t.el.classList.toggle('selected', cid === id);
  renderSelName();
  pollDet();
}

function selectFeed(id, feed) {
  if (_feeds[id] === feed) return;
  _feeds[id] = feed;
  lsSet(LS.feeds, _feeds);
  const ch = chById(id);
  if (ch) updateTile(ch, _tiles.get(id));
  updateSubs();
}

function toggleFocus(id) {
  _focus = _focus === id ? null : id;
  if (!_focus) _compare = false;
  select(id);
  applyLayout();
}

function wireGrid() {
  const grid = $('mv-grid');
  grid.addEventListener('click', (e) => {
    const tile = e.target.closest('.mv-tile');
    if (!tile) return;
    const id = tile.dataset.ch;
    const fb = e.target.closest('[data-feed]');
    const actEl = e.target.closest('[data-act]');
    const panel = e.target.closest('.mv-panel');
    select(id);
    if (fb) {
      selectFeed(id, fb.dataset.feed);
      return;
    }
    if (!actEl) return;
    const act = actEl.dataset.act;
    if (panel) { onPanelAction(id, act, panel); return; }
    if (act === 'toggle-trail') {
      const ch = chById(id);
      if (!ch) return;
      const showTrail = _feeds[id] === 'detect' && ch.trail === false;
      if (ch.trail !== showTrail) setTrail(id, showTrail);
      selectFeed(id, 'detect');
    } else if (act === 'settings') {
      const p = tile.querySelector('.mv-panel');
      if (p.hidden) openPanel(id); else closePanel(id);
    } else if (act === 'focus') {
      toggleFocus(id);
    } else if (act === 'compare') {
      if (_focus !== id) { _focus = id; }
      _compare = !_compare;
      applyLayout();
    }
  });
  grid.addEventListener('dblclick', (e) => {
    const tile = e.target.closest('.mv-tile');
    if (!tile || e.target.closest('.mv-panel') || e.target.closest('button')) return;
    toggleFocus(tile.dataset.ch);
  });
  grid.addEventListener('change', (e) => {
    const panel = e.target.closest('.mv-panel');
    const tile = e.target.closest('.mv-tile');
    if (panel && tile) onPanelChange(tile.dataset.ch, e, panel);
  });
  grid.addEventListener('input', (e) => {
    const panel = e.target.closest('.mv-panel');
    const tile = e.target.closest('.mv-tile');
    if (panel && tile) onPanelInput(tile.dataset.ch, e, panel);
  });
}

async function addChannel() {
  if (_channels.length >= _max) { setStatus('mv-status', `화면은 최대 ${_max}개까지입니다`, false); return; }
  const r = await api.post('/api/channels', { kind: 'other' });
  if (!r.ok) { setStatus('mv-status', '화면 추가 실패: ' + errText(r), false); return; }
  setStatus('mv-status', `화면 ${r.data.id} 추가 — 소스와 모델을 연결하세요`, true);
  await pollChannels();
  select(r.data.id);
  openPanel(r.data.id);
  const t = _tiles.get(r.data.id);
  if (t) t.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ── 폴링 ─────────────────────────────────────────────────────────────
async function pollChannels() {
  if (!_alive || _busy.ch) return;
  _busy.ch = true;
  const revision = _channelRevision;
  try {
    const d = await api.get('/api/channels');
    if (!_alive || revision !== _channelRevision) return;
    _channels = d.channels || [];
    _kinds = d.kinds || _kinds;
    _max = d.max || _max;
    if (!_sel || !chById(_sel)) _sel = _channels.length ? _channels[0].id : null;
    syncTiles();
    renderSelName();
    renderPerfTable();
    const c = $('mv-count');
    if (c) c.textContent = `${_channels.length} / ${_max} 화면`;
    const add = $('mv-add');
    if (add) add.disabled = _channels.length >= _max;
  } catch (e) {
    const c = $('mv-count');
    if (c) c.textContent = '백엔드 연결 안됨';
  } finally { _busy.ch = false; }
}

async function pollPerf() {
  if (!_alive || _busy.perf) return;
  _busy.perf = true;
  try {
    const p = await api.get('/api/system/perf');
    if (_alive) { renderSys(p); renderModelTable(p.models || []); }
  } catch (e) { /* 백엔드 재시작 중 */ } finally { _busy.perf = false; }
}

async function pollDet() {
  if (!_alive || _busy.det || !_sel) return;
  _busy.det = true;
  const id = _sel;
  try {
    const det = await api.get(`/api/channels/${encodeURIComponent(id)}/detections`);
    if (_alive && id === _sel) { renderRight(det); renderReport(det, chById(id)); }
  } catch (e) { /* 화면 삭제 직후 등 */ } finally { _busy.det = false; }
}

async function loadModels() {
  try { const m = await api.get('/api/detector/models'); _models = m.models || []; } catch (e) { /* idle */ }
}

// ── 성능 표시 ────────────────────────────────────────────────────────
function chip(text, title, cls = '') {
  return `<span class="sys-chip ${cls}" title="${esc(title || '')}">${text}</span>`;
}

function renderSys(p) {
  const box = $('mv-sys');
  if (!box) return;
  const out = [];
  const g = p.gpu;
  if (g) {
    if (g.util_pct != null) out.push(chip(`GPU <b>${fmt(g.util_pct, 0)}%</b>`, g.name, g.util_pct >= 90 ? 'hot' : ''));
    if (g.mem_used_mib != null && g.mem_total_mib) {
      const ratio = g.mem_used_mib / g.mem_total_mib;
      out.push(chip(`GPU 메모리 <b>${fmt(g.mem_used_mib / 1024)}</b>/${fmt(g.mem_total_mib / 1024, 0)} GiB`,
        '장치 전체(다른 프로그램 포함)', ratio >= 0.9 ? 'hot' : ''));
    }
    if (g.power_w != null) out.push(chip(`전력 ${fmt(g.power_w, 0)} W`, 'GPU 전력'));
    if (g.temp_c != null) out.push(chip(`${fmt(g.temp_c, 0)}℃`, 'GPU 온도', g.temp_c >= 85 ? 'hot' : ''));
  } else {
    out.push(chip('GPU 정보 없음', 'nvidia-smi·CUDA 를 찾지 못함'));
  }
  const pr = p.process;
  if (pr) {
    out.push(chip(`CPU <b>${fmt(pr.cpu_pct_total)}%</b>`, `이 서버 프로세스 · 코어 1개 기준 ${fmt(pr.cpu_pct)}% · ${pr.cpu_cores}코어`));
    out.push(chip(`RAM <b>${fmt(pr.rss_mib / 1024)}</b> GiB`, `이 서버 프로세스 · 시스템 메모리 사용 ${fmt(pr.sys_mem_used_pct, 0)}%`));
  }
  const tt = p.totals || {};
  out.push(chip(`처리 합계 <b>${fmt(tt.fps_sum)}</b> fps · ${tt.active ?? 0}/${tt.channels ?? 0} 화면`, '처리 중인 화면의 실제 처리 fps 합'));
  out.push(chip(`모델 ${(p.models || []).length}개`, 'GPU 에 올라간 모델 수(같은 모델은 화면끼리 공유)'));
  box.innerHTML = out.join('');
}

function kindBadge(ch) {
  return `<span class="mv-kind kind-${esc(ch.kind || 'other')}">${esc(ch.kind_label || ch.kind)}</span>`;
}

function renderPerfTable() {
  const tb = $('perf-tbody');
  if (!tb) return;
  tb.innerHTML = _channels.map((ch) => {
    const tm = ch.timings_ms || {};
    const on = ch.source_opened;
    const lag = on && Number(ch.fps) > 0 && Number(ch.track_fps) < Number(ch.fps) * 0.9;
    const dash = '<td class="px-2 py-1.5 text-text-light-secondary dark:text-dark-secondary">—</td>';
    return `<tr class="${ch.id === _sel ? 'bg-primary/5' : ''}">
      <td class="px-2 py-1.5 text-left"><b>${esc(ch.id)}.</b> ${esc(ch.name)} ${kindBadge(ch)}</td>
      <td class="px-2 py-1.5 text-left font-mono text-xs">${esc(shortModel(ch.model))}</td>
      ${on ? `<td class="px-2 py-1.5 font-mono ${lag ? 'text-amber-500 font-bold' : ''}">${fmt(ch.track_fps)} / ${fmt(ch.fps, 0)}</td>
      <td class="px-2 py-1.5 font-mono">${fmt(ch.proc_fps, 0)}</td>
      <td class="px-2 py-1.5 font-mono">${fmt(tm.total, 1)}</td>
      <td class="px-2 py-1.5 font-mono">${fmt(tm.det, 1)}</td>
      <td class="px-2 py-1.5 font-mono">${ch.n_tracks ?? 0}</td>
      <td class="px-2 py-1.5 font-mono ${ch.dropped_frames ? 'text-amber-500' : ''}">${ch.dropped_frames ?? 0}</td>`
    : `<td class="px-2 py-1.5 text-text-light-secondary dark:text-dark-secondary">${ch.source ? '연결 중' : '대기'}</td>${dash.repeat(5)}`}
    </tr>`;
  }).join('') || '<tr><td colspan="8" class="py-4 text-text-light-secondary dark:text-dark-secondary">화면 없음</td></tr>';
}

function renderModelTable(models) {
  const tb = $('model-tbody');
  if (!tb) return;
  tb.innerHTML = models.map((m) => `<tr>
      <td class="px-2 py-1.5 text-left font-mono text-xs">${esc(m.name)} <span class="text-text-light-secondary dark:text-dark-secondary">· ${esc(m.task)}</span></td>
      <td class="px-2 py-1.5 font-mono">${m.channels && m.channels.length ? esc(m.channels.join(', ')) : '—'}</td>
      <td class="px-2 py-1.5 font-mono">${m.gpu_mib != null ? fmt(m.gpu_mib, 0) + ' MiB' : '—'}</td>
      <td class="px-2 py-1.5 font-mono">${m.load_sec != null ? fmt(m.load_sec) + ' s' : '—'}</td>
    </tr>`).join('') || '<tr><td colspan="4" class="py-4 text-text-light-secondary dark:text-dark-secondary">올라간 모델 없음</td></tr>';
}

function renderSelName() {
  const el = $('sel-name');
  const ch = chById(_sel);
  if (el) el.textContent = ch ? `${ch.id}. ${ch.name} · ${ch.kind_label || ch.kind}` : '—';
}

// ── 전처리 제어(모든 화면 공통) ──────────────────────────────────────
function fillSelect(sel, options, current) {
  if (!sel) return;
  sel.innerHTML = (options || []).map((o) =>
    `<option value="${esc(o.id)}" ${o.id === current ? 'selected' : ''}>${esc(o.label || o.id)}</option>`).join('');
}

function refreshFeedButtons() {
  for (const ch of _channels) { const t = _tiles.get(ch.id); if (t) { t.feedKey = ''; updateTile(ch, t); } }
  updateSubs();
}

async function loadPreprocess() {
  try {
    const s1 = await api.get('/api/preprocess/stage1');
    if ($('pp-fog')) $('pp-fog').checked = s1.fog_enabled !== false;
    if ($('pp-dark')) $('pp-dark').checked = s1.dark_enabled !== false;
    if ($('pp-stage2')) $('pp-stage2').checked = Boolean(s1.stage2_enabled);
    if ($('pp-stage3')) $('pp-stage3').checked = Boolean(s1.stage3_enabled);
    if ($('pp-mode') && s1.mode) $('pp-mode').value = s1.mode;
    const gain = $('ctl-dark_gain'); if (gain) gain.value = s1.dark_gain != null ? s1.dark_gain : 1.0;
    const gd = $('val-dark_gain'); if (gd && gain) gd.textContent = gain.value;
    _stage.mode = s1.mode || 'auto';
    _stage.fog = s1.fog_enabled !== false;
    _stage.dark = s1.dark_enabled !== false;
    _stage.stage2 = Boolean(s1.stage2_enabled);
    _stage.stage3 = Boolean(s1.stage3_enabled);
    refreshFeedButtons();
  } catch (e) { /* idle */ }
  try {
    const algos = await api.get('/api/preprocess/algorithms');
    fillSelect($('pp-falgo'), algos.fog && algos.fog.options, algos.fog && algos.fog.current);
    fillSelect($('pp-qalgo'), algos.quality && algos.quality.options, algos.quality && algos.quality.current);
    fillSelect($('pp-ealgo'), algos.emphasis && algos.emphasis.options, algos.emphasis && algos.emphasis.current);
  } catch (e) { /* idle */ }
}

async function applyPreprocess() {
  const gain = $('ctl-dark_gain');
  const r1 = await api.post('/api/preprocess/stage1', {
    mode: $('pp-mode').value,
    fog_enabled: $('pp-fog').checked, dark_enabled: $('pp-dark').checked,
    dark_gain: gain ? parseFloat(gain.value) : 1.0,
    stage2_enabled: $('pp-stage2').checked, stage3_enabled: $('pp-stage3').checked,
  });
  const r2 = await api.post('/api/preprocess/algorithms', {
    fog_id: $('pp-falgo').value || undefined,
    quality_id: $('pp-qalgo').value || undefined,
    emphasis_id: $('pp-ealgo').value || undefined,
  });
  _stage.mode = $('pp-mode').value;
  _stage.fog = $('pp-fog').checked;
  _stage.dark = $('pp-dark').checked;
  _stage.stage2 = $('pp-stage2').checked;
  _stage.stage3 = $('pp-stage3').checked;
  refreshFeedButtons();

  // 알고리즘 적용 실패(예: 필수 패키지 없음) 사유를 구체적으로 표시.
  const errs = (r2.data && r2.data.errors) || {};
  const ok = r1.ok && r2.ok && Object.keys(errs).length === 0;
  let msg = ok ? '전처리 적용 완료' : '일부 적용 실패';
  const parts = Object.entries(errs).map(([k, v]) => `${k}: ${v}`);
  if (parts.length) msg += ' — ' + parts.join(' / ');
  setStatus('pp-status', msg, ok);
}

// ── 선택 화면: 정찰 보고 + 추적 결과 표 ──────────────────────────────
function nowString() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const FRAME_W = 640, FRAME_H = 480;  // pipeline.fit_input 기준 해상도
// 이동/정차 판정 임계(px/s). px/frame 은 fps 에 따라 값이 요동쳐(저fps 스트림에서
// 정지도 이동으로 오판) 부적절 → 물리량인 px/s 로 판정한다. 이 값 미만은 정차.
const MOVE_THRESH_PXS = 8;

// 속도벡터(px/frame)의 방향을 화면 기준 상/하/좌/우(+대각)로. (화면 y는 아래로 증가 → +y=하)
function _dirLRUD(vx, vy) {
  const ax = Math.abs(vx), ay = Math.abs(vy);
  if (ax < 1e-9 && ay < 1e-9) return '';
  const ew = ax >= ay * 0.4 ? (vx > 0 ? '우측' : '좌측') : '';
  const ns = ay >= ax * 0.4 ? (vy > 0 ? '하단' : '상단') : '';
  return [ew, ns].filter(Boolean).join(' ')
    || (ax > ay ? (vx > 0 ? '우측' : '좌측') : (vy > 0 ? '하단' : '상단'));
}

function _echelon(n) {
  if (n <= 0) return '미식별';
  if (n <= 2) return '소규모(단독~2대)';
  if (n <= 5) return '소대급';
  if (n <= 10) return '중대(-)급';
  return '중대급 이상';
}
function _region(cx, cy) {
  const col = cx < FRAME_W / 3 ? '좌측' : (cx < 2 * FRAME_W / 3 ? '중앙' : '우측');
  const row = cy < FRAME_H / 3 ? '상단' : (cy < 2 * FRAME_H / 3 ? '중앙' : '하단');
  return row === '중앙' && col === '중앙' ? '중앙' : `${col} ${row}`;
}

// 정찰 보고(자연어). 헤드라인(총계·규모) + 종류별 서술.
function renderReport(det, status) {
  const box = $('dash-report');
  if (!box) return;
  const tEl = $('report-time');
  if (tEl) tEl.textContent = nowString().slice(11);
  const tracks = (det && det.tracks) || [];
  if (!tracks.length) {
    box.innerHTML = '<p class="text-text-light-secondary dark:text-dark-secondary">표적 미식별 — 접촉 없음</p>';
    return;
  }
  const fps = (status && Number(status.fps)) || 25;
  const g = new Map();
  const kindCount = new Map();
  let movingTotal = 0;
  tracks.forEach((tk) => {
    const label = tk.label ?? '?';
    kindCount.set(label, (kindCount.get(label) || 0) + 1);
    const bb = tk.bbox || [0, 0, 0, 0];
    const cx = (Number(bb[0]) + Number(bb[2])) / 2, cy = (Number(bb[1]) + Number(bb[3])) / 2;
    const vx = Number(tk.vx) || 0, vy = Number(tk.vy) || 0;
    const spdPs = Math.hypot(vx, vy) * fps;   // px/s (물리량, fps 무관 판정)
    const o = g.get(label) || { n: 0, cx: 0, cy: 0, vx: 0, vy: 0, sp: 0, mv: 0, st: 0 };
    o.n += 1; o.cx += cx; o.cy += cy;
    if (spdPs > MOVE_THRESH_PXS) { o.vx += vx; o.vy += vy; o.sp += spdPs; o.mv += 1; movingTotal += 1; }
    else { o.st += 1; }
    g.set(label, o);
  });
  const total = tracks.length;
  const mixed = kindCount.size > 1 ? ' 혼성' : '';
  let enemyN = 0, friendlyN = 0;
  tracks.forEach((tk) => { if (tk.faction === 'enemy') enemyN += 1; else if (tk.faction === 'friendly') friendlyN += 1; });
  const iff = (enemyN || friendlyN)
    ? `<p class="text-sm mt-0.5"><span class="text-red-500 font-bold">● 적 ${enemyN}대</span> · <span class="text-blue-500 font-bold">● 아군 ${friendlyN}대</span>${total - enemyN - friendlyN ? ` · 미상 ${total - enemyN - friendlyN}대` : ''}</p>`
    : '';
  const head = `<p class="font-bold text-primary">■ 총 ${total}대 식별 (이동 ${movingTotal}·정차 ${total - movingTotal}) · 추정 규모 ${_echelon(total)}${mixed}</p>${iff}`;

  // 이동분 방향 텍스트: 평균 벡터가 상쇄돼 크기가 작으면 '여러 방향'으로.
  const dirText = (o) => {
    const avx = o.vx / o.mv, avy = o.vy / o.mv;
    const meanSpdPf = (o.sp / o.mv) / fps;
    const avgMag = Math.hypot(avx, avy);
    if (o.mv > 1 && avgMag < 0.35 * meanSpdPf) return '여러 방향으로';
    const d = _dirLRUD(avx, avy);
    return d ? `${d}으로` : '여러 방향으로';
  };

  const lines = [...g.entries()].sort((a, b) => b[1].n - a[1].n).map(([label, o]) => {
    const cx = Math.round(o.cx / o.n), cy = Math.round(o.cy / o.n);
    const reg = _region(cx, cy);
    const lb = esc(label);
    if (o.mv && o.st) {
      const sp = Math.round(o.sp / o.mv);
      return `<p>· 화면 <b>${reg}</b> 일대(${cx}, ${cy})에 <b>${lb} ${o.n}대</b> — 이동 ${o.mv}대(평균 <b>${sp} px/s</b>, ${dirText(o)})·정차 ${o.st}대입니다.</p>`;
    }
    if (o.mv) {
      const sp = Math.round(o.sp / o.mv);
      return `<p>· 화면 <b>${reg}</b> 일대(${cx}, ${cy})에 <b>${lb} ${o.n}대</b>, 평균 <b>${sp} px/s</b>로 ${dirText(o)} <b>이동 중</b>입니다.</p>`;
    }
    return `<p>· 화면 <b>${reg}</b> 일대(${cx}, ${cy})에 <b>${lb} ${o.n}대</b> <b>정차 중</b>입니다.</p>`;
  });
  box.innerHTML = head + lines.join('');
}

function _dot(c) {
  return c ? `<span class="color-dot" style="background:${esc(c)}"></span>` : '';
}

const _STATUS_META = {
  tentative: { txt: '신규', cls: 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200' },
  stable: { txt: '추적중', cls: 'bg-green-200 text-green-800 dark:bg-green-800 dark:text-green-100' },
  locked: { txt: '확정', cls: 'bg-blue-200 text-blue-800 dark:bg-blue-800 dark:text-blue-100' },
  ghost: { txt: '예측·가림', cls: 'bg-amber-200 text-amber-800 dark:bg-amber-800 dark:text-amber-100' },
  revived: { txt: '재식별', cls: 'bg-purple-200 text-purple-800 dark:bg-purple-800 dark:text-purple-100' },
};
function _statusBadge(st) {
  const m = _STATUS_META[st] || { txt: st || '-', cls: 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200' };
  return `<span class="px-1.5 py-0.5 rounded text-xs font-bold ${m.cls}">${esc(m.txt)}</span>`;
}

function renderRight(det) {
  const now = $('dash-now'); if (now) now.textContent = nowString();
  const tracks = (det && det.tracks) || [];

  // 요약: 전차 종류별 개수 + 평균 크기(가로×세로 px)
  const sb = $('dash-summary');
  if (sb) {
    const groups = new Map();
    tracks.forEach((tk) => {
      const label = tk.label ?? '?';
      const bb = tk.bbox || [0, 0, 0, 0];
      const w = Math.abs(Number(bb[2]) - Number(bb[0])), h = Math.abs(Number(bb[3]) - Number(bb[1]));
      const g = groups.get(label) || { count: 0, w: 0, h: 0 };
      g.count += 1; g.w += w; g.h += h; groups.set(label, g);
    });
    sb.innerHTML = groups.size ? [...groups.entries()].map(([label, g]) => {
      const aw = Math.round(g.w / g.count), ah = Math.round(g.h / g.count);
      return `<tr><td class="px-2 py-1.5 font-mono text-xs">${aw}×${ah}</td><td class="px-2 py-1.5 font-bold">${esc(label)}</td><td class="px-2 py-1.5 font-mono">${g.count}</td></tr>`;
    }).join('') : '<tr><td colspan="3" class="py-4 text-text-light-secondary dark:text-dark-secondary">추적된 객체 없음</td></tr>';
  }

  // 상세표: 피아별 3개 표 — 적(위) → 미식별(중간) → 아군(아래). ID / 종류 / 상태 / 좌표 / 속도(px/f)
  const _rowHtml = (tk) => {
    const bb = tk.bbox || [0, 0, 0, 0];
    const cx = Math.round((Number(bb[0]) + Number(bb[2])) / 2), cy = Math.round((Number(bb[1]) + Number(bb[3])) / 2);
    const spd = Math.hypot(Number(tk.vx) || 0, Number(tk.vy) || 0);
    return `<tr><td class="px-2 py-1.5 font-mono font-bold">#${esc(tk.track_id)}</td><td class="px-2 py-1.5 font-bold">${_dot(tk.color)}${esc(tk.label ?? '?')}</td>
      <td class="px-2 py-1.5">${_statusBadge(tk.status)}</td>
      <td class="px-2 py-1.5 font-mono text-xs">(${cx}, ${cy})</td><td class="px-2 py-1.5 font-mono">${spd.toFixed(1)}</td></tr>`;
  };
  const _fillFaction = (fac, emptyTxt) => {
    const tb = $('dash-tbody-' + fac);
    const cnt = $('dash-count-' + fac);
    const rows = tracks
      .filter((tk) => (tk.faction || 'unknown') === fac)
      .sort((a, b) => Number(a.track_id) - Number(b.track_id));
    if (cnt) cnt.textContent = String(rows.length);
    if (tb) {
      tb.innerHTML = rows.length ? rows.map(_rowHtml).join('')
        : `<tr><td colspan="5" class="py-3 text-text-light-secondary dark:text-dark-secondary">${emptyTxt}</td></tr>`;
    }
  };
  _fillFaction('enemy', '접촉 없음');
  _fillFaction('unknown', '없음');
  _fillFaction('friendly', '없음');
}

// ── 탭 수명 ──────────────────────────────────────────────────────────
export function init() {
  _alive = true;
  _tiles.clear();
  _feeds = lsGet(LS.feeds, {}) || {};
  _sel = lsGet(LS.sel, null);
  _focus = null;
  _compare = false;
  renderSliders(document.getElementById('view-dashboard'));

  const lay = $('mv-layout');
  if (lay) {
    lay.value = String(lsGet(LS.layout, 'auto'));
    lay.addEventListener('change', () => { lsSet(LS.layout, lay.value); applyLayout(); });
  }
  $('mv-add').addEventListener('click', addChannel);
  wireGrid();
  $('pp-apply').addEventListener('click', applyPreprocess);
  $('pp-reload').addEventListener('click', () => { loadPreprocess(); setStatus('pp-status', '현재값 불러옴', true); });
  _onKey = (e) => { if (e.key === 'Escape' && _focus) { _focus = null; _compare = false; applyLayout(); } };
  window.addEventListener('keydown', _onKey);

  _sock = new FrameSocket(onFrame, onSockMode);
  _sock.start();
  onSockMode(_sock.mode);

  loadModels();
  loadPreprocess();
  pollChannels();
  pollPerf();
  _timers = [
    setInterval(pollChannels, 1000),
    setInterval(pollPerf, 2000),
    setInterval(pollDet, 800),
  ];
}

export function destroy() {
  _alive = false;
  _timers.forEach(clearInterval);
  _timers = [];
  if (_sock) { _sock.stop(); _sock = null; }
  if (_onKey) { window.removeEventListener('keydown', _onKey); _onKey = null; }
  for (const t of _tiles.values()) { clearImg(t.img); clearImg(t.before); }
  _tiles.clear();
}
