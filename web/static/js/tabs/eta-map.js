// ETA 탭 상황도 (Leaflet, 폐쇄망용 — 인터넷 지도 타일을 쓰지 않는다).
// 화면(카메라)별 위치·시야, 여러 화면을 합친 표적(겹친 화면의 관측 위치를 가는 선으로 연결), 여러 표적의 경로.
// 배경: 평면 지도(OSM 으로 미리 만든 벡터, eta-basemap.js). 선택 레이어로 지형 음영·통행 비용 —
// 한반도 지형 타일(/api/geo/costmap/{terrain,cost}/{z}/{x}/{y}) 또는 예전 단일 코스트맵 이미지 한 장(/api/geo/costmap/{layer}).
// Leaflet 은 index.html 에서 /static/vendor/leaflet/leaflet.js 로 전역(window.L) 적재.
import { api } from '../common/api.js';
import { formatDuration } from '../common/format.js';
import { createBasemap } from './eta-basemap.js';

const DEFAULT_CENTER = [37.5665, 126.978];   // 서울시청 — 자세가 없을 때 첫 화면
const DEFAULT_ZOOM = 11;
const STATION_MIN_ZOOM = 12;                  // 이보다 멀리서는 역 점을 숨긴다(수백 개가 뭉쳐 지도를 가림)
const TERRAIN_OPACITY = 0.75;                 // 지형 음영을 켜도 아래 평면 지도의 강·숲이 비치게
const LOOKAHEAD_S = 60;   // 진행방향 선 길이 = 현재 속도로 60초 뒤 위치
const TRAIL_MAX = 150;    // 이동 궤적 점 수(상태 폴링 0.8초 → 약 2분)
const EARTH_R = 6371000;
// 화면(카메라)별 색 — 시야·위치·겹친 관측 위치 표시에 같이 쓴다(1번 = 예전 드론 시야 색).
const CAMERA_COLORS = ['#06b6d4', '#a855f7', '#22c55e', '#eab308', '#ec4899', '#3b82f6', '#14b8a6', '#f43f5e'];

export function cameraColor(id) {
  const n = Number.parseInt(id, 10);
  const i = Number.isFinite(n) && n > 0 ? n - 1 : 0;
  return CAMERA_COLORS[i % CAMERA_COLORS.length];
}

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const km = (m) => `${(m / 1000).toFixed(2)} km`;

// 짧은 거리용 평면 근사: (lat, lon)에서 방위 bearing 으로 dist 만큼 간 지점.
function offset(lat, lon, bearingDeg, distM) {
  const b = rad(bearingDeg);
  return [lat + deg((distM * Math.cos(b)) / EARTH_R),
    lon + deg((distM * Math.sin(b)) / (EARTH_R * Math.cos(rad(lat))))];
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function control(L, map, position, build) {
  const ctl = L.control({ position });
  ctl.onAdd = () => {
    const box = build();
    L.DomEvent.disableClickPropagation(box);
    L.DomEvent.disableScrollPropagation(box);
    return box;
  };
  ctl.addTo(map);
  return ctl;
}

/**
 * @param {HTMLElement} container
 * @param {{onPickCamera?, onPickPlace?, onPickTarget?, onPickCameraMarker?, cameraName?, onMessage?}} handlers
 */
export function createEtaMap(container, handlers = {}) {
  const L = window.L;
  if (!L) {
    container.textContent = '지도 라이브러리(Leaflet)를 불러오지 못했습니다. /static/vendor/leaflet 을 확인하세요.';
    return null;
  }
  container.classList.add('nit-map');
  const map = L.map(container, {
    preferCanvas: true, attributionControl: false, zoomSnap: 0.5, minZoom: 5, maxZoom: 18,
  }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);
  map.createPane('nit-terrain').style.zIndex = 250;
  map.createPane('nit-cost').style.zIndex = 300;
  L.control.scale({ imperial: false }).addTo(map);
  const attribution = L.control.attribution({ prefix: false, position: 'bottomleft' }).addTo(map);

  const basemap = createBasemap(L, map, { onError: (text) => handlers.onMessage?.(text) });
  basemap.layer.addTo(map);
  const terrain = L.layerGroup();          // 코스트맵 범위만 덮는다 → 평면 지도가 있으면 기본 끔
  const cost = L.layerGroup();
  const places = L.layerGroup().addTo(map);
  const stations = L.layerGroup();         // 줌에 따라 places 에 넣고 뺀다
  const customPlaces = L.layerGroup().addTo(places);
  const drone = L.layerGroup().addTo(map);
  const tracks = L.layerGroup().addTo(map);
  const links = L.layerGroup().addTo(tracks);   // 합친 표적 → 화면별 관측 위치
  const route = L.layerGroup().addTo(map);
  const target = L.layerGroup().addTo(route);
  const paths = L.layerGroup().addTo(route);
  L.control.layers(null, {
    '평면 지도': basemap.layer, '지형 음영': terrain, '통행 비용': cost, '역·장소': places,
    '카메라 위치·시야': drone, '표적': tracks, '경로·목적지': route,
  }, { position: 'topright' }).addTo(map);

  const costLegend = [];
  control(L, map, 'bottomright', () => {
    const box = el('div', 'nit-map-legend');
    [['#facc15', '경사 비용 낮음', true], ['#ea580c', '경사 비용 높음', true], ['#dc2626', '통행 불가', true],
      [CAMERA_COLORS[0], '카메라 시야 (화면마다 색)'], ['dash', '직선 경로 (표적 색)'], ['solid', '지형 경로 A* (표적 색)'],
      ['dot', '겹친 화면이 본 위치']].forEach(([color, text, isCost]) => {
      const row = el('div');
      const swatch = el('span', 'nit-swatch');
      if (color === 'dash' || color === 'solid' || color === 'dot') {
        swatch.style.background = 'none';
        swatch.style.height = '0';
        swatch.style.borderTop = color === 'solid' ? '3px solid #6b7280' : color === 'dash' ? '2px dashed #6b7280' : '1px dotted #6b7280';
      } else swatch.style.background = color;
      row.append(swatch, text);
      if (isCost) costLegend.push(row);
      box.append(row);
    });
    return box;
  });
  // 통행 비용 색 설명은 그 레이어를 켰을 때만
  const syncLegend = () => costLegend.forEach((row) => { row.style.display = map.hasLayer(cost) ? '' : 'none'; });
  map.on('overlayadd overlayremove', syncLegend);
  syncLegend();

  function syncStations() {
    const z = map.getZoom();
    if (z >= STATION_MIN_ZOOM) places.addLayer(stations);
    else places.removeLayer(stations);
    stations.eachLayer((m) => m.setRadius(z >= 13 ? 3.5 : 2.5));
  }
  map.on('zoomend', syncStations);
  let coordBox = null;
  control(L, map, 'bottomleft', () => {
    coordBox = el('div', 'nit-map-coord', '지도를 클릭하면 좌표를 입력칸에 넣을 수 있습니다');
    return coordBox;
  });
  map.on('mousemove', (e) => {
    if (coordBox) coordBox.textContent = `${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)}`;
  });
  map.on('click', (e) => {
    const { lat, lng } = e.latlng;
    const box = el('div', 'nit-map-popup');
    box.append(el('div', 'font-mono', `${lat.toFixed(6)}, ${lng.toFixed(6)}`));
    const action = (label, fn) => {
      if (!fn) return;
      const button = el('button', 'nit-map-btn', label);
      button.type = 'button';
      button.addEventListener('click', () => { fn(lat, lng); map.closePopup(); });
      box.append(button);
    };
    action(`${handlers.cameraName?.() || '선택한 화면'} 카메라 위치로 입력`, handlers.onPickCamera);
    action('장소 추가 칸에 입력', handlers.onPickPlace);
    L.popup().setLatLng(e.latlng).setContent(box).openOn(map);
  });

  const observer = new ResizeObserver(() => map.invalidateSize());
  observer.observe(container);

  let costBounds = null;
  let basemapBounds = null;
  let camList = [];        // 자세가 있는 화면
  let camSig = '';
  const trackState = new Map();

  /** info: /api/geo/basemap 응답(없으면 null), data: /api/geo/basemap/data (아직 안 받았으면 null) */
  function setBasemap(info, data) {
    const prev = basemap.attribution();
    if (prev) attribution.removeAttribution(prev);
    basemapBounds = null;
    if (!info || !info.loaded) {
      basemap.clear();
      map.addLayer(terrain);              // 평면 지도가 없으면 예전처럼 지형 음영을 배경으로
      return;
    }
    const b = info.bounds;
    basemapBounds = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    if (data) {
      // 줌 11 이상에서 보이는 칸의 상세 조각을 받는 주소(버전을 붙여 파일이 안 바뀌면 브라우저 캐시 사용)
      const v = encodeURIComponent(info.version || '');
      basemap.setData(data, (key) => api.url(`/api/geo/basemap/chunk/${key}?v=${v}`));
      attribution.addAttribution(basemap.attribution());
    }
  }

  function setCostmap(info) {
    terrain.clearLayers();
    cost.clearLayers();
    costBounds = null;
    if (!info || !info.loaded) return;
    const b = info.bounds;
    costBounds = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    const v = encodeURIComponent(info.version || '');
    if (info.kind === 'tiles') {
      // 한반도 지형 타일(terrain.zip): 보이는 곳만 서버가 그려 주는 XYZ 타일. 바다·자료 없는 곳은 투명.
      let warned = false;
      const tiles = (layer, pane, opacity) => L.tileLayer(api.url(`/api/geo/costmap/${layer}/{z}/{x}/{y}?v=${v}`), {
        pane, opacity, bounds: costBounds, maxNativeZoom: info.max_native_zoom || 13, maxZoom: map.getMaxZoom(),
      }).on('tileerror', () => {
        if (!warned) { warned = true; handlers.onMessage?.('지형 타일을 불러오지 못했습니다'); }
      });
      terrain.addLayer(tiles('terrain', 'nit-terrain', TERRAIN_OPACITY));
      cost.addLayer(tiles('cost', 'nit-cost', 0.5));
      return;
    }
    const terrainImg = L.imageOverlay(api.url(`/api/geo/costmap/terrain?v=${v}`), costBounds, { pane: 'nit-terrain', opacity: TERRAIN_OPACITY });
    const costImg = L.imageOverlay(api.url(`/api/geo/costmap/cost?v=${v}`), costBounds, { pane: 'nit-cost', opacity: 0.5 });
    [terrainImg, costImg].forEach((img) => img.on('error', () => handlers.onMessage?.('지도 이미지를 불러오지 못했습니다')));
    terrain.addLayer(terrainImg);
    terrain.addLayer(L.rectangle(costBounds, { color: '#94a3b8', weight: 1, fill: false, dashArray: '4 4', interactive: false }));
    cost.addLayer(costImg);
  }

  function setLocations(list) {
    stations.clearLayers();
    customPlaces.clearLayers();
    list.forEach((item) => {
      const custom = item.kind === 'custom';
      const marker = L.circleMarker([item.lat, item.lon], {
        radius: custom ? 5 : 3, color: custom ? '#111827' : '#374151', weight: 1, fillColor: custom ? '#fde047' : '#ffffff',
        fillOpacity: 0.95, bubblingMouseEvents: false,
      });
      marker.bindTooltip(item.label, { direction: 'top', offset: [0, -4] });
      marker.on('click', () => handlers.onPickTarget?.(item.id));
      (custom ? customPlaces : stations).addLayer(marker);
    });
    syncStations();
  }

  function setTarget(item) {
    target.clearLayers();
    if (!item) return;
    L.circleMarker([item.lat, item.lon], { radius: 9, color: '#f97316', weight: 3, fill: false, interactive: false })
      .bindTooltip(`목적지: ${item.name || item.label}`, { permanent: true, direction: 'right', offset: [10, 0], className: 'nit-map-label' })
      .addTo(target);
  }

  /** 화면(카메라)별 위치·시야. list: /api/geo/objects 의 cameras, selectedId: 자세 칸이 보여 주는 화면(굵게). */
  function setCameras(list, selectedId) {
    camList = (list || []).filter((c) => c.pose);
    const sig = JSON.stringify([selectedId, camList.map((c) => [c.id, c.name, c.pose, c.footprint])]);
    if (sig === camSig) return;   // 1초마다 불려도 바뀐 게 없으면 다시 그리지 않는다
    camSig = sig;
    drone.clearLayers();
    camList.forEach((cam) => {
      const { pose } = cam;
      const fp = cam.footprint || {};
      const color = cameraColor(cam.id);
      const sel = cam.id === selectedId;
      const here = [pose.lat, pose.lon];
      if (fp.polygon && fp.polygon.length >= 3) {
        L.polygon(fp.polygon, {
          color, weight: sel ? 2.5 : 1.2, fillColor: color, fillOpacity: sel ? 0.16 : 0.08,
          dashArray: fp.clipped ? '6 4' : null, interactive: false,
        }).addTo(drone);
      }
      const aim = fp.aim || offset(pose.lat, pose.lon, pose.camera_azimuth_deg, 300);
      L.polyline([here, aim], { color, weight: 2, interactive: false }).addTo(drone);
      if (fp.aim) L.circleMarker(fp.aim, { radius: 3, color, weight: 2, fillOpacity: 1, interactive: false }).addTo(drone);
      const note = fp.clipped ? ` · 시야는 ${fp.max_range_m / 1000} km에서 자름` : '';
      L.circleMarker(here, {
        radius: sel ? 8 : 6, color: '#0f172a', weight: 2, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false,
      }).bindTooltip(`${cam.id} ${cam.name}`, { permanent: true, direction: 'left', offset: [-8, 0], className: 'nit-map-label' })
        .on('click', () => handlers.onPickCameraMarker?.(cam.id))
        .addTo(drone);
      if (sel) {   // 자세 칸이 보여 주는 화면: 고리 + 자세 요약(마우스를 올리면)
        L.circleMarker(here, { radius: 12, color, weight: 1.5, fill: false, interactive: false })
          .bindTooltip(`AGL ${pose.alt_agl_m} m · 방위 ${pose.camera_azimuth_deg}° · 하향 ${pose.gimbal_depression_deg}°${note}`, { direction: 'top', offset: [0, -10] })
          .addTo(drone);
      }
    });
  }

  function cameraPoints(cam) {
    return [[cam.pose.lat, cam.pose.lon], ...((cam.footprint && cam.footprint.polygon) || [])];
  }

  function focusCamera(id) {
    const cam = camList.find((c) => c.id === id);
    if (!cam) return;
    map.fitBounds(L.latLngBounds(cameraPoints(cam)).pad(0.3), { maxZoom: 17 });
  }

  function fitInitial() {
    if (camList.length) map.fitBounds(L.latLngBounds(camList.flatMap(cameraPoints)).pad(0.2), { maxZoom: 17 });
    else if (basemapBounds) map.setView(basemapBounds.contains(DEFAULT_CENTER) ? DEFAULT_CENTER : basemapBounds.getCenter(), DEFAULT_ZOOM);
    else if (costBounds) map.fitBounds(costBounds);
  }

  function removeTrack(id) {
    const s = trackState.get(id);
    [s.trail, s.heading, s.marker].forEach((layer) => tracks.removeLayer(layer));
    trackState.delete(id);
  }

  /** 표적(여러 화면 합침, /api/geo/objects 의 objects) — 위치·궤적·진행방향 + 겹친 화면별 관측 위치. */
  function setObjects(list) {
    const seen = new Set();
    links.clearLayers();
    list.forEach((g) => {
      const id = g.object_id;
      const pos = [g.lat, g.lon];
      const color = g.color || '#f97316';
      seen.add(id);
      let s = trackState.get(id);
      if (!s) {
        s = {
          points: [],
          trail: L.polyline([], { color, weight: 2, opacity: 0.7, interactive: false }).addTo(tracks),
          heading: L.polyline([], { color, weight: 3, interactive: false }).addTo(tracks),
          marker: L.circleMarker(pos, { radius: 6, color: '#ffffff', weight: 2, fillColor: color, fillOpacity: 1, bubblingMouseEvents: false })
            .bindTooltip('', { permanent: true, direction: 'right', offset: [8, 0], className: 'nit-map-label' })
            .addTo(tracks),
        };
        trackState.set(id, s);
      }
      const last = s.points[s.points.length - 1];
      if (!last || last[0] !== pos[0] || last[1] !== pos[1]) {
        s.points.push(pos);
        if (s.points.length > TRAIL_MAX) s.points.shift();
        s.trail.setLatLngs(s.points);
      }
      s.trail.setStyle({ color });
      s.marker.setLatLng(pos).setStyle({
        fillColor: color, opacity: g.is_predicted ? 0.5 : 1, fillOpacity: g.is_predicted ? 0.4 : 1,
      });
      const speed = g.speed_ready ? `${Number(g.speed_kmh).toFixed(1)} km/h` : '관측 중';
      const cams = g.fused ? ` · 화면 ${g.n_cameras}개` : '';
      s.marker.setTooltipContent(`표적 ${id} ${g.label || ''} · ${speed}${cams}${g.is_predicted ? ' (가림)' : ''}`);
      if (g.fused) {
        // 겹친 화면마다 잡은 위치(합치기 전)를 화면 색으로 잇는다 — 같은 전차로 본 근거
        g.members.forEach((m) => {
          const mc = cameraColor(m.channel);
          const at = [m.lat, m.lon];
          L.polyline([pos, at], { color: mc, weight: 1, dashArray: '2 3', interactive: false }).addTo(links);
          L.circleMarker(at, { radius: 3, color: mc, weight: 1.5, fill: false, bubblingMouseEvents: false })
            .bindTooltip(`${m.channel_name} #${m.track_id} · 합친 위치에서 ${m.offset_m} m`, { direction: 'top' })
            .addTo(links);
        });
      }
      if (g.speed_ready && g.course_deg != null) {
        s.heading.setLatLngs([pos, offset(g.lat, g.lon, g.course_deg, g.speed_mps * LOOKAHEAD_S)]);
        s.heading.setStyle({ color });
      } else {
        s.heading.setLatLngs([]);
      }
    });
    [...trackState.keys()].filter((id) => !seen.has(id)).forEach(removeTrack);
  }

  /** 여러 표적의 ETA(/api/eta/estimate_many): 표적 색으로 직선(점선)·지형 경로(실선). */
  function showEtas(d) {
    paths.clearLayers();
    const goal = [d.target.lat, d.target.lon];
    const points = [goal];
    (d.results || []).forEach((r) => {
      const color = (r.object && r.object.color) || '#f97316';
      const origin = [r.origin.lat, r.origin.lon];
      const name = `표적 ${r.object_id}`;
      points.push(origin);
      const took = (sec) => (sec == null ? '' : ` · ${formatDuration(sec)}`);
      L.polyline([origin, goal], { color, weight: 2.5, dashArray: '8 6', bubblingMouseEvents: false })
        .bindTooltip(`${name} 직선 ${km(r.distance_m)}${took(r.duration_seconds)}`, { sticky: true }).addTo(paths);
      if (r.route && r.route.path) {
        const rt = r.route;
        L.polyline(rt.path, { color, weight: 4, opacity: 0.85, bubblingMouseEvents: false })
          .bindTooltip(`${name} 지형 경로 ${km(rt.length_m)}${took(rt.duration_seconds)}`, { sticky: true }).addTo(paths);
        points.push(...rt.path);
      }
    });
    setTarget(d.target);
    map.fitBounds(L.latLngBounds(points).pad(0.15), { maxZoom: 16 });
  }

  function destroy() {
    observer.disconnect();
    basemap.destroy();
    map.remove();
  }

  return { setBasemap, setCostmap, setLocations, setTarget, setCameras, focusCamera, fitInitial, setObjects, showEtas, destroy };
}
