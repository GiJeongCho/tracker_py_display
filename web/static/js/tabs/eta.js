// 간이 도착시각 추정: 관측 트랙 + 이름으로 고른 장소.
import { api } from '../common/api.js';

const $ = (id) => document.getElementById(id);
let locations = [];
let onStatus = null;
let active = false;

function updateTracks(det) {
  const select = $('eta-track');
  if (!select) return;
  const selected = select.value;
  const tracks = ((det && det.tracks) || []).filter((track) => !track.is_predicted);
  select.replaceChildren(new Option('트랙 선택', ''));
  tracks.forEach((track) => select.add(new Option(`#${track.track_id} · ${track.label || '물체'}`, String(track.track_id))));
  if (tracks.some((track) => String(track.track_id) === selected)) select.value = selected;
}

function filterLocations(preferredId = '') {
  const query = $('eta-target-search').value.trim().toLocaleLowerCase();
  const select = $('eta-target');
  const selected = preferredId || select.value;
  const matches = locations.filter((item) => item.label.toLocaleLowerCase().includes(query)).slice(0, 40);
  select.replaceChildren(new Option('목적지 선택', ''));
  matches.forEach((item) => select.add(new Option(item.label, item.id)));
  if (matches.some((item) => item.id === selected)) select.value = selected;
}

const onTargetSearch = () => filterLocations();

async function loadLocations() {
  try {
    const data = await api.get('/api/eta/locations');
    if (!active) return;
    locations = data.locations || [];
    filterLocations();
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
  if (!response.ok) {
    result.textContent = `저장 실패: ${response.data.detail || response.data.error || '입력값을 확인하세요.'}`;
    return;
  }
  const item = response.data;
  locations.unshift(item);
  $('eta-target-search').value = item.name;
  filterLocations(item.id);
  $('eta-location-form').reset();
  result.textContent = `${item.label} 저장 완료. 목적지로 선택했습니다.`;
}

async function submitEta(event) {
  event.preventDefault();
  const result = $('eta-result');
  const trackId = $('eta-track').value;
  if (!trackId || !$('eta-target').value || !$('eta-camera-lat').value || !$('eta-camera-lon').value) {
    result.textContent = '관측 중인 트랙, 카메라 위경도, 목적지를 입력하세요.';
    return;
  }
  const body = {
    camera_lat: Number($('eta-camera-lat').value), camera_lon: Number($('eta-camera-lon').value),
    target_id: $('eta-target').value,
    altitude_agl_m: Number($('eta-altitude').value), track_id: Number(trackId),
  };
  result.textContent = '계산 중…';
  const response = await api.post('/api/eta/estimate', body);
  if (!active) return;
  if (!response.ok) {
    result.textContent = `추정 실패: ${response.data.detail || response.data.error || '입력값을 확인하세요.'}`;
    return;
  }
  const data = response.data;
  const eta = data.eta ? new Date(data.eta).toLocaleString('ko-KR') : '계산 불가 (속도 0)';
  const duration = data.duration_seconds == null ? '—' : `${(data.duration_seconds / 60).toFixed(1)}분`;
  result.textContent = `${data.origin.label} → ${data.target.label} · 예상 도착 ${eta} · 소요 ${duration} · 직선거리 ${(data.straight_line_distance_m / 1000).toFixed(2)} km · 화면 추정 속도 ${data.speed_kmh.toFixed(1)} km/h · 가정 GSD ${data.gsd_m_per_px.toFixed(3)} m/px`;
}

export function init() {
  active = true;
  $('eta-form').addEventListener('submit', submitEta);
  $('eta-location-form').addEventListener('submit', addLocation);
  $('eta-target-search').addEventListener('input', onTargetSearch);
  loadLocations();
  onStatus = (event) => {
    if (event.detail?.online) updateTracks(event.detail.det);
  };
  window.addEventListener('nit-status', onStatus);
}

export function destroy() {
  active = false;
  if (onStatus) window.removeEventListener('nit-status', onStatus);
  onStatus = null;
  $('eta-form')?.removeEventListener('submit', submitEta);
  $('eta-location-form')?.removeEventListener('submit', addLocation);
  $('eta-target-search')?.removeEventListener('input', onTargetSearch);
}
