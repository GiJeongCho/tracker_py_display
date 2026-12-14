// 지상 위치·속도·도착시각 (여러 화면):
// ① 화면별 카메라 자세 → ② 여러 화면의 트랙을 합친 표적(백엔드 /api/geo/objects — 시야가 겹쳐 같은 물체로 본
// 트랙은 표적 하나) → ③ 여러 표적의 직선 ETA · ④ 코스트맵 A* 경로 (/api/eta/estimate_many).
// 상황도(eta-map.js)에 지형·화면별 시야·표적·경로를 함께 그린다.
import { api } from '../common/api.js';
import { formatDuration } from '../common/format.js';
import { cameraColor, createEtaMap } from './eta-map.js';

const $ = (id) => document.getElementById(id);
const POLL_MS = 1000;

let locations = [];
let active = false;
let mapView = null;
let pollTimer = null;
let polling = false;
let cameras = [];            // 최근 /api/geo/objects 의 화면(카메라) 목록
let objects = [];            // 최근 표적 목록
let poseChannel = null;      // 자세 칸이 보여 주는 화면 id
let poseDirty = false;       // 자세 칸을 고치는 중이면 폴링 값으로 덮지 않는다
let filledPoseKey = null;    // 자세 칸에 마지막으로 채운 값(바뀌었을 때만 다시 채움)
const selected = new Set();  // ETA 를 구할 표적 id
const objectRows = new Map();  // 표적 id → 체크박스 줄

const POSE_FIELDS = {
  lat: 'pose-lat', lon: 'pose-lon', alt_agl_m: 'pose-alt', camera_azimuth_deg: 'pose-azimuth',
  gimbal_depression_deg: 'pose-depression', hfov_deg: 'pose-hfov', vfov_deg: 'pose-vfov',
};

// FastAPI 422 는 detail 이 배열({loc, msg})이라 그대로 찍으면 [object Object] 가 된다.
function errText(data) {
  const d = data && (data.detail ?? data.error);
  if (Array.isArray(d)) return d.map((e) => `${(e.loc || []).slice(-1)[0] || ''} ${e.msg || ''}`.trim()).join(', ');
  return d || '입력값을 확인하세요.';
}

const fmt = (v, digits) => (v == null || Number.isNaN(Number(v)) ? '—' : Number(v).toFixed(digits));
const duration = (sec) => (sec == null ? '계산 불가 (속도 0)' : formatDuration(sec));
const clock = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR') : '—');
// 표 안: 오늘 도착이면 시각만, 다른 날이면 날짜까지
function clockShort(iso) {
  if (!iso) return '—';
  const t = new Date(iso);
  return t.toDateString() === new Date().toDateString() ? t.toLocaleTimeString('ko-KR') : t.toLocaleString('ko-KR');
}
const camName = (cam) => `${cam.id} ${cam.name}`;
const objName = (o) => `표적 ${o.object_id}`;
const kindText = (o) => (o.labels && o.labels.length > 1 ? `${o.label} (${o.labels.filter((x) => x !== o.label).join(', ')})` : (o.label || '물체'));
const membersText = (o) => o.members.map((m) => `${m.channel_name} #${m.track_id}`).join(' · ');

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function dot(color) {
  const span = el('span', 'inline-block w-2.5 h-2.5 rounded-full flex-shrink-0');
  span.style.background = color;
  return span;
}

function cell(text, nowrap = false) {
  const td = el('td', nowrap ? 'px-2 py-1 whitespace-nowrap' : 'px-2 py-1');
  if (text instanceof Node) td.append(text);
  else td.textContent = text;
  return td;
}

// ── ① 화면별 카메라 자세 ──────────────────────────────────────────────
const currentCamera = () => cameras.find((c) => c.id === poseChannel) || null;

function showPoseStatus(cam) {
  const status = $('pose-status');
  if (!cam) { status.textContent = ''; return; }
  const p = cam.pose;
  if (!p) { status.textContent = `${camName(cam)}: 자세 미입력 — 이 화면은 지상 좌표 추적 꺼짐`; return; }
  status.textContent = `${camName(cam)} 적용 중: (${fmt(p.lat, 6)}, ${fmt(p.lon, 6)}) · AGL ${p.alt_agl_m} m · 방위 ${p.camera_azimuth_deg}° · 하향 ${p.gimbal_depression_deg}° · FOV ${p.hfov_deg}°`;
}

function fillPoseForm(cam) {
  const pose = cam && cam.pose;
  Object.entries(POSE_FIELDS).forEach(([key, id]) => { $(id).value = pose ? (pose[key] ?? '') : ''; });
  filledPoseKey = JSON.stringify(pose || null);
  poseDirty = false;
  showPoseStatus(cam);
}

function renderCameraChips() {
  const box = $('pose-cameras');
  if (!cameras.length) { box.replaceChildren(el('span', 'text-text-light-secondary dark:text-dark-secondary', '화면 정보를 불러오는 중…')); return; }
  box.replaceChildren(...cameras.map((cam) => {
    const chip = el('button', 'flex items-center gap-2 px-2 py-1 rounded border border-border-light dark:border-border-dark');
    chip.type = 'button';
    if (cam.id === poseChannel) chip.classList.add('font-bold');
    const state = cam.pose ? `자세 ✓ · 지상 트랙 ${cam.n_geo}` : '자세 없음';
    chip.append(dot(cameraColor(cam.id)), `${camName(cam)} · ${state}${cam.source_opened ? '' : ' · 영상 없음'}`);
    chip.title = '이 화면의 자세 보기·입력';
    chip.addEventListener('click', () => selectPoseChannel(cam.id, true));
    return chip;
  }));
}

function syncChannelSelect() {
  const select = $('pose-channel');
  const sig = cameras.map((c) => `${c.id}:${c.name}:${c.pose ? 1 : 0}`).join('|');
  if (select.dataset.sig !== sig) {
    select.dataset.sig = sig;
    select.replaceChildren(...cameras.map((c) => new Option(`${camName(c)}${c.pose ? ' ✓' : ''}`, c.id)));
  }
  if (poseChannel != null) select.value = poseChannel;
}

function selectPoseChannel(id, focus) {
  poseChannel = id;
  syncChannelSelect();
  renderCameraChips();
  fillPoseForm(currentCamera());
  mapView?.setCameras(cameras, poseChannel);
  if (focus) mapView?.focusCamera(poseChannel);
}

function applyCameras(list) {
  cameras = list || [];
  if (poseChannel == null || !cameras.some((c) => c.id === poseChannel)) {
    // 처음: 자세가 있는 첫 화면, 없으면 첫 화면
    poseChannel = (cameras.find((c) => c.pose) || cameras[0] || {}).id ?? null;
    filledPoseKey = null;
  }
  syncChannelSelect();
  renderCameraChips();
  const cam = currentCamera();
  if (!poseDirty && JSON.stringify((cam && cam.pose) || null) !== filledPoseKey) fillPoseForm(cam);
  else showPoseStatus(cam);
  mapView?.setCameras(cameras, poseChannel);
}

async function submitPose(event) {
  event.preventDefault();
  const cam = currentCamera();
  if (!cam) return;
  const body = {};
  Object.entries(POSE_FIELDS).forEach(([key, id]) => {
    const raw = $(id).value.trim();
    if (raw !== '') body[key] = Number(raw);
  });
  const response = await api.post(`/api/channels/${encodeURIComponent(cam.id)}/geo/pose`, body);
  if (!active) return;
  if (!response.ok) { $('pose-status').textContent = `${camName(cam)} 적용 실패: ${errText(response.data)}`; return; }
  Object.assign(cam, { pose: response.data.pose, footprint: response.data.footprint });
  fillPoseForm(cam);
  applyCameras(cameras);
  mapView?.focusCamera(cam.id);
}

async function clearPose() {
  const cam = currentCamera();
  if (!cam) return;
  const response = await api.del(`/api/channels/${encodeURIComponent(cam.id)}/geo/pose`);
  if (!active) return;
  if (!response.ok) { $('pose-status').textContent = `${camName(cam)} 해제 실패: ${errText(response.data)}`; return; }
  Object.assign(cam, { pose: null, footprint: null });
  fillPoseForm(cam);
  applyCameras(cameras);
}

const onPoseInput = () => { poseDirty = true; };
const onPoseChannel = () => selectPoseChannel($('pose-channel').value, true);

// ── ② 표적 목록 ──────────────────────────────────────────────────────
function objectState(o) {
  if (o.is_predicted) return `가림·예측 (${fmt(o.stale_s, 1)}s 전 값)`;
  return o.speed_ready ? '준비' : `관측 중 ${fmt(o.observed_s, 1)}s`;
}

function renderObjectTable(message) {
  const body = $('geo-tracks');
  if (message || !objects.length) {
    const row = el('tr');
    const anyPose = cameras.some((c) => c.pose);
    const td = cell(message || (anyPose ? '지상 좌표가 있는 표적 없음 (추적 중인 물체가 없거나 수평선 위)' : '화면별 카메라 자세를 입력하면 표시됩니다'));
    td.colSpan = 9;
    td.className = 'py-6 text-text-light-secondary dark:text-dark-secondary';
    row.append(td);
    body.replaceChildren(row);
    return;
  }
  body.replaceChildren(...objects.map((o) => {
    const row = el('tr', 'border-t border-border-light dark:border-border-dark');
    const name = el('span', 'inline-flex items-center gap-1 font-bold whitespace-nowrap');
    name.append(dot(o.color), objName(o));
    const seen = el('span', '', membersText(o));
    if (o.fused) seen.append(el('span', 'block text-xs text-text-light-secondary dark:text-dark-secondary', `겹침 ${o.n_cameras}대 · 화면 간 차이 ${fmt(o.spread_m, 0)} m`));
    row.append(
      cell(name), cell(kindText(o)), cell(seen), cell(fmt(o.lat, 6)), cell(fmt(o.lon, 6)),
      cell(`${fmt(o.speed_kmh, 1)} ±${fmt(o.speed_sigma_kmh, 1)}`), cell(fmt(o.course_deg, 0)),
      cell(`±${fmt(o.pos_sigma_m, 1)}`), cell(objectState(o)),
    );
    return row;
  }));
}

function updateObjectChoices() {
  const box = $('eta-objects');
  const ids = new Set(objects.map((o) => o.object_id));
  for (const [id, row] of objectRows) {
    if (!ids.has(id)) { row.remove(); objectRows.delete(id); selected.delete(id); }
  }
  objects.forEach((o) => {
    let row = objectRows.get(o.object_id);
    if (!row) {
      row = el('label', 'flex items-center gap-2 cursor-pointer');
      const box2 = el('input');
      box2.type = 'checkbox';
      box2.addEventListener('change', () => {
        if (box2.checked) selected.add(o.object_id); else selected.delete(o.object_id);
        updateCount();
      });
      row.append(box2, dot(o.color), el('span'));
      objectRows.set(o.object_id, row);
      box.append(row);
    }
    const [check, swatch, text] = row.children;
    check.checked = selected.has(o.object_id);
    swatch.style.background = o.color;
    const speed = o.speed_ready ? `${fmt(o.speed_kmh, 1)} km/h` : '속도 관측 중';
    text.textContent = `${objName(o)} · ${o.label || '물체'} · ${speed} · ${membersText(o)}`;
  });
  let empty = box.querySelector('[data-empty]');
  if (!objects.length && !empty) {
    empty = el('p', 'text-xs text-text-light-secondary dark:text-dark-secondary', '지금 보이는 표적이 없습니다');
    empty.dataset.empty = '1';
    box.append(empty);
  } else if (objects.length && empty) empty.remove();
  updateCount();
}

function updateCount() {
  $('eta-object-count').textContent = `(${objects.length}개 보임 · ${selected.size ? `${selected.size}개 선택` : '선택 없음 = 전체'})`;
}

function selectAll() { objects.forEach((o) => selected.add(o.object_id)); updateObjectChoices(); }
function selectNone() { selected.clear(); updateObjectChoices(); }

async function poll() {
  if (polling || !active) return;
  polling = true;
  try {
    const data = await api.get('/api/geo/objects');
    if (!active) return;
    applyCameras(data.cameras);
    objects = data.objects || [];
    renderObjectTable();
    updateObjectChoices();
    mapView?.setObjects(objects);
  } catch (error) {
    if (active) renderObjectTable(`백엔드에서 표적 목록을 받지 못했습니다: ${error}`);
  } finally {
    polling = false;
  }
}

// ── 지도 배경·코스트맵·장소 ───────────────────────────────────────────
// 평면 배경지도: 상태(범위·버전)만 먼저 받아 첫 화면을 정하고, 데이터(수 MB)는 뒤이어 받는다.
// ?v=<version> 을 붙여 파일이 안 바뀌면 브라우저 캐시를 쓴다.
async function loadBasemap() {
  let info = null;
  try {
    info = await api.get('/api/geo/basemap');
  } catch (error) {
    mapHandlers.onMessage(`배경지도 상태 확인 실패: ${error}`);
  }
  if (!active) return;
  mapView?.setBasemap(info, null);
  if (!info?.loaded) return;
  fetch(api.url(`/api/geo/basemap/data?v=${encodeURIComponent(info.version)}`))
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((data) => { if (active) mapView?.setBasemap(info, data); })
    .catch((error) => { if (active) mapHandlers.onMessage(`배경지도를 불러오지 못했습니다: ${error}`); });
}

async function loadCostmap() {
  const status = $('costmap-status');
  const box = $('eta-use-costmap');
  try {
    const info = await api.get('/api/geo/costmap');
    if (!active) return;
    box.disabled = !info.loaded;
    if (!info.loaded) box.checked = false;
    if (!info.loaded) status.textContent = `(사용 불가: ${info.error})`;
    else if (info.kind === 'tiles') status.textContent = `(지형 타일 ${info.tiles}개, 칸 약 ${Math.round(info.cell_m.x)}×${Math.round(info.cell_m.y)} m — 먼 거리는 칸을 묶어 계산)`;
    else status.textContent = `(${info.rows}×${info.cols} 격자, 셀 ${info.cell_m.x}×${info.cell_m.y} m${info.has_dem ? '' : ', 표고 없음 → 지도는 회색 음영'})`;
    mapView?.setCostmap(info);
  } catch (error) {
    if (active) { box.disabled = true; status.textContent = `(상태 확인 실패: ${error})`; mapView?.setCostmap(null); }
  }
}

function filterLocations(preferredId = '') {
  const query = $('eta-target-search').value.trim().toLocaleLowerCase();
  const select = $('eta-target');
  const current = preferredId || select.value;
  const matches = locations.filter((item) => item.label.toLocaleLowerCase().includes(query)).slice(0, 40);
  select.replaceChildren(new Option('목적지 선택', ''));
  matches.forEach((item) => select.add(new Option(item.label, item.id)));
  if (matches.some((item) => item.id === current)) select.value = current;
}

const onTargetSearch = () => filterLocations();
const onTargetChange = () => mapView?.setTarget(locations.find((item) => item.id === $('eta-target').value) || null);

// 지도에서 역·장소 점을 누르면 목적지로 선택한다.
function pickTarget(id) {
  const item = locations.find((x) => x.id === id);
  if (!item) return;
  $('eta-target-search').value = item.name || item.label;
  filterLocations(id);
  mapView?.setTarget(item);
}

const mapHandlers = {
  onPickCamera(lat, lon) {
    const cam = currentCamera();
    $('pose-lat').value = lat.toFixed(6);
    $('pose-lon').value = lon.toFixed(6);
    poseDirty = true;
    $('pose-status').textContent = `지도에서 ${cam ? camName(cam) : ''} 카메라 위치를 넣었습니다. 나머지 값을 확인하고 "자세 적용"을 누르세요.`;
  },
  onPickPlace(lat, lon) {
    $('eta-location-lat').value = lat.toFixed(6);
    $('eta-location-lon').value = lon.toFixed(6);
    $('eta-location-result').textContent = '지도에서 위경도를 넣었습니다. 장소 이름을 입력하고 저장하세요.';
    $('eta-location-name').focus();
  },
  onPickTarget: pickTarget,
  onPickCameraMarker(id) { selectPoseChannel(id, false); },
  cameraName() { const cam = currentCamera(); return cam ? camName(cam) : ''; },
  onMessage(text) { $('costmap-status').textContent = `(${text})`; },
};

async function loadLocations() {
  try {
    const data = await api.get('/api/eta/locations');
    if (!active) return;
    locations = data.locations || [];
    filterLocations();
    mapView?.setLocations(locations);
  } catch (error) {
    if (active) $('eta-result').textContent = `장소 목록을 불러오지 못했습니다: ${error}`;
  }
}

async function addLocation(event) {
  event.preventDefault();
  const result = $('eta-location-result');
  const response = await api.post('/api/eta/locations', {
    name: $('eta-location-name').value.trim(),
    lat: Number($('eta-location-lat').value),
    lon: Number($('eta-location-lon').value),
  });
  if (!active) return;
  if (!response.ok) { result.textContent = `저장 실패: ${errText(response.data)}`; return; }
  const item = response.data;
  locations.unshift(item);
  $('eta-target-search').value = item.name;
  filterLocations(item.id);
  mapView?.setLocations(locations);
  mapView?.setTarget(item);
  $('eta-location-form').reset();
  result.textContent = `${item.label} 저장 완료. 목적지로 선택했습니다.`;
}

// ── ③ 도착시각 (여러 표적) ────────────────────────────────────────────
function line(text, strong = false) {
  return el('p', strong ? 'font-bold' : '', text);
}

// 지형 경로를 구했으면 그 값(더 현실적), 아니면 직선 값
const bestEta = (r) => (r.route ? { eta: r.route.eta, sec: r.route.duration_seconds, how: '지형 경로' } : { eta: r.eta, sec: r.duration_seconds, how: '직선' });

function resultTable(results, useCostmap) {
  const head = ['순위', '표적', '종류', '관측 화면', '직선 예상 도착', '직선 소요', '직선 거리', '속도 / 목적지 방향'];
  if (useCostmap) head.push('지형 경로 예상 도착', '지형 소요', '경로 길이');
  head.push('비고');
  const table = el('table', 'w-full text-sm text-center');
  const thead = el('thead', 'bg-gray-100 dark:bg-gray-800 text-xs font-bold');
  const hr = el('tr');
  head.forEach((h) => hr.append(el('th', 'px-2 py-2 whitespace-nowrap', h)));
  thead.append(hr);
  const tbody = el('tbody');
  results.forEach((r, i) => {
    const o = r.object;
    const row = el('tr', 'border-t border-border-light dark:border-border-dark');
    if (i === 0 && bestEta(r).sec != null) row.classList.add('font-bold');
    const name = el('span', 'inline-flex items-center gap-1');
    name.append(dot(o.color), objName(o));
    const notes = [];
    if (r.closing_speed_kmh != null && r.closing_speed_kmh <= 0) notes.push('목적지에서 멀어지는 중 (방향 전환 가정)');
    if (o.fused) notes.push(`${o.n_cameras}개 화면 합침`);
    row.append(
      cell(String(i + 1)), cell(name, true), cell(kindText(o), true), cell(membersText(o)),
      cell(clockShort(r.eta), true), cell(duration(r.duration_seconds), true), cell(`${(r.distance_m / 1000).toFixed(2)} km`, true),
      cell(`${fmt(r.speed_kmh, 1)} ±${fmt(o.speed_sigma_kmh, 1)} / ${fmt(r.closing_speed_kmh, 1)} km/h`),
    );
    if (useCostmap) {
      if (r.route) {
        const rt = r.route;
        // 지형 타일에서 먼 거리는 칸을 묶어 계산한다 → 그때만 칸 크기를 알린다
        if (rt.grid && rt.grid.downsample > 1) notes.push(`칸 약 ${Math.round(rt.grid.cell_m.x)}×${Math.round(rt.grid.cell_m.y)} m로 계산`);
        row.append(cell(clockShort(rt.eta), true), cell(duration(rt.duration_seconds), true), cell(`${(rt.length_m / 1000).toFixed(2)} km`, true));
      } else {
        const failed = cell('실패');
        failed.colSpan = 3;
        row.append(failed);
        notes.push(`지형 경로 실패: ${r.route_error}`);
      }
    }
    row.append(cell(notes.join(' · ') || '—'));
    tbody.append(row);
  });
  table.append(thead, tbody);
  const wrap = el('div', 'overflow-x-auto');
  wrap.append(table);
  return wrap;
}

async function submitEta(event) {
  event.preventDefault();
  const result = $('eta-result');
  if (!$('eta-target').value) { result.replaceChildren(line('목적지를 선택하세요.')); return; }
  const ids = [...selected];
  if (!ids.length && !objects.length) { result.replaceChildren(line('지금 보이는 표적이 없습니다. 화면별 카메라 자세와 추적 상태를 확인하세요.')); return; }
  const useCostmap = $('eta-use-costmap').checked;
  const n = ids.length || objects.length;
  result.replaceChildren(line(useCostmap ? `표적 ${n}개 계산 중… (지형 경로 탐색은 표적마다 수 초)` : `표적 ${n}개 계산 중…`));
  const button = $('eta-submit');
  button.disabled = true;
  const body = { target_id: $('eta-target').value, use_costmap: useCostmap };
  if (ids.length) body.object_ids = ids;
  const response = await api.post('/api/eta/estimate_many', body);
  button.disabled = false;
  if (!active) return;
  if (!response.ok) { result.replaceChildren(line(`추정 실패: ${errText(response.data)}`)); return; }
  const d = response.data;
  const parts = [line(`목적지: ${d.target.label} · 기준 ${clock(d.as_of)}`, true)];
  const first = d.results.find((r) => r.object_id === d.first);
  if (first) {
    const b = bestEta(first);
    parts.push(line(`가장 먼저 도착: ${objName(first.object)} (${first.object.label || '물체'}) — ${b.how} 기준 ${clock(b.eta)} · 소요 ${duration(b.sec)}`, true));
  }
  if (d.results.length) parts.push(resultTable(d.results, useCostmap));
  else parts.push(line('추정할 수 있는 표적이 없습니다.'));
  if (d.errors.length) {
    const list = el('ul', 'text-xs text-text-light-secondary dark:text-dark-secondary');
    d.errors.forEach((e) => list.append(el('li', '', `표적 ${e.object_id}${e.label ? ` (${e.label})` : ''}: ${e.error}`)));
    parts.push(list);
  }
  result.replaceChildren(...parts);
  mapView?.showEtas(d);
}

export function init() {
  active = true;
  mapView = createEtaMap($('eta-map'), mapHandlers);
  $('eta-pose-form').addEventListener('submit', submitPose);
  $('eta-pose-form').addEventListener('input', onPoseInput);
  $('pose-channel').addEventListener('change', onPoseChannel);
  $('pose-clear').addEventListener('click', clearPose);
  $('eta-form').addEventListener('submit', submitEta);
  $('eta-select-all').addEventListener('click', selectAll);
  $('eta-select-none').addEventListener('click', selectNone);
  $('eta-location-form').addEventListener('submit', addLocation);
  $('eta-target-search').addEventListener('input', onTargetSearch);
  $('eta-target').addEventListener('change', onTargetChange);
  renderCameraChips();
  updateCount();
  // 첫 화면: 자세가 있는 화면들의 시야, 없으면 평면 지도의 서울 중심(평면 지도도 없으면 코스트맵 전체).
  Promise.allSettled([poll(), loadCostmap(), loadBasemap()]).then(() => { if (active) mapView?.fitInitial(); });
  loadLocations();
  pollTimer = setInterval(poll, POLL_MS);
}

export function destroy() {
  active = false;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  mapView?.destroy();
  mapView = null;
  cameras = [];
  objects = [];
  poseChannel = null;
  filledPoseKey = null;
  poseDirty = false;
  selected.clear();
  objectRows.clear();
  $('eta-target')?.removeEventListener('change', onTargetChange);
  $('eta-pose-form')?.removeEventListener('submit', submitPose);
  $('eta-pose-form')?.removeEventListener('input', onPoseInput);
  $('pose-channel')?.removeEventListener('change', onPoseChannel);
  $('pose-clear')?.removeEventListener('click', clearPose);
  $('eta-form')?.removeEventListener('submit', submitEta);
  $('eta-select-all')?.removeEventListener('click', selectAll);
  $('eta-select-none')?.removeEventListener('click', selectNone);
  $('eta-location-form')?.removeEventListener('submit', addLocation);
  $('eta-target-search')?.removeEventListener('input', onTargetSearch);
}
