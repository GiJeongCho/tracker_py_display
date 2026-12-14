// ETA 상황도의 평면 배경지도 (폐쇄망용 — 인터넷 지도 타일 없이 벡터로 그린다).
// 데이터: tools/build_basemap.py 가 OSM 으로 미리 만든 basemap.zip 을 백엔드가 내려준다. 좌표는 [위도, 경도].
//   - 개요 /api/geo/basemap/data : 한반도 전체 해안·큰 호수·숲·주요 도로·국경·경계·지명 (줌 10 이하에서 그림)
//   - 조각 /api/geo/basemap/chunk/{i_j} : 0.25° 칸별 상세 (줌 11 이상, 화면에 보이는 칸만 받아 그림)
//
// 면(육지·숲·물·바다)은 지형 음영 아래, 선(도로·철도·경계)과 지명은 그 위에 둔다
// → 지형 음영·통행 비용을 켜도 길과 지명이 보인다. 줌에 따라 보이는 단계와 선 굵기를 바꾼다.

const LAND = '#f4f2ee';
const GREEN = '#dcebd0';
const WATER = '#aad3df';

// [키, 보이기 시작하는 줌, 테두리색(없으면 null), 색, 굵기(z)] — 아래 단계부터 그린다
const ROADS = [
  ['tertiary', 13, null, '#d3cdc2', (z) => (z >= 15 ? 2.5 : 1.2)],
  ['secondary', 11, null, '#c3baa9', (z) => (z >= 14 ? 3 : z >= 12 ? 1.8 : 1)],
  ['primary', 10, '#c9a25e', '#fbd78f', (z) => (z >= 14 ? 4 : z >= 12 ? 2.6 : 1.6)],
  ['trunk', 7, '#c27c2c', '#f7b765', (z) => (z >= 14 ? 4.5 : z >= 11 ? 3 : 1.8)],
  ['motorway', 6, '#b9601f', '#f39c4f', (z) => (z >= 14 ? 5 : z >= 11 ? 3.4 : 2)],
];
const CASING_MIN_ZOOM = 10;

// 지명 우선순위(작을수록 먼저 자리 잡음)와 글자 크기(px, 겹침 계산용 — styles.css .nit-place-* 와 맞춤)
// (build_basemap.py: city=도시(북한 시 이름), town=읍·면, suburb=신도시, quarter=동, village=리, peak=산)
const LABEL_RANK = { admin4: 0, city: 1, admin6: 2, town: 3, admin7: 4, suburb: 5, quarter: 6, peak: 7, village: 8 };
const LABEL_PX = { admin4: 14, city: 13, admin6: 12, town: 11, admin7: 11, suburb: 10, quarter: 10, peak: 10, village: 10 };
const MAX_LABELS = 300;

const MAX_CACHED_CHUNKS = 64;       // 받아 둔 상세 조각 수 상한(오래 안 본 것부터 버림)
const MAX_VISIBLE_CHUNKS = 80;      // 한 화면에 이보다 많은 칸이 걸리면(아주 큰 화면) 상세를 쓰지 않음

function textWidth(text, px) {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e80 ? 1 : 0.6;   // 한글·한자는 정사각, 영숫자는 좁게
  return units * px;
}

/**
 * @param {typeof window.L} L
 * @param {L.Map} map
 * @param {{onError?: (text: string) => void}} [opts]
 */
export function createBasemap(L, map, opts = {}) {
  map.createPane('nit-base').style.zIndex = 200;          // 면: 지형 음영(250)·통행 비용(300) 아래
  map.createPane('nit-base-lines').style.zIndex = 350;    // 선: 그 위, 역·트랙(overlayPane 400) 아래
  const labelPane = map.createPane('nit-base-labels');
  labelPane.style.zIndex = 360;
  labelPane.style.pointerEvents = 'none';

  const layer = L.layerGroup();             // 레이어 단추의 '평면 지도' 한 칸
  const coverage = L.layerGroup().addTo(layer);   // 육지 바탕(자료 있는 영역) — 맨 먼저 그린다
  const overviewGroup = L.layerGroup().addTo(layer);
  const detailGroup = L.layerGroup().addTo(layer);
  const labelLayer = L.layerGroup().addTo(layer);

  const lineOpts = { pane: 'nit-base-lines', interactive: false, lineCap: 'round', lineJoin: 'round' };
  const fillOpts = { pane: 'nit-base', interactive: false, stroke: false, fillOpacity: 1 };

  let overview = null;                      // {defs, labels, appliedZoom}
  let chunkIndex = new Set();
  let cellDeg = 0.25;
  let detailMinZoom = 11;
  let chunkUrl = null;
  let generation = 0;                       // setData 마다 증가 → 이전 데이터의 늦은 응답은 버린다
  const chunks = new Map();                 // 칸 → {defs, labels, group, appliedZoom, used}
  const pending = new Set();
  const failed = new Set();
  let visibleKeys = [];
  const labelMarkers = new Map();
  let attributionText = '';

  // 데이터 한 덩어리(개요 또는 조각)의 layers → 그리는 순서대로 [{layer, minZoom, weight(z)}]
  function buildDefs(g) {
    const defs = [];
    const fill = (polys, color) => { if (polys?.length) defs.push({ layer: L.polygon(polys, { ...fillOpts, fillColor: color }), minZoom: 0 }); };
    const line = (parts, minZoom, style, weight) => {
      if (parts?.length) defs.push({ layer: L.polyline(parts, { ...lineOpts, ...style }), minZoom, weight });
    };
    fill(g.green, GREEN);
    fill(g.sea, WATER);
    fill(g.water, WATER);
    line(g.coast, 0, { color: '#7fb3d0', weight: 1.2 });
    line(g.river, 9, { color: WATER }, (z) => (z >= 13 ? 2.5 : 1.2));
    const b = g.boundaries || {};
    line(b['7'], 12, { color: '#c4b9d3', dashArray: '2 4' }, () => 0.8);
    line(b['6'], 9, { color: '#a597bb', dashArray: '4 4' }, (z) => (z >= 12 ? 1.4 : 1));
    line(b['4'], 0, { color: '#7c6a96', dashArray: '8 4' }, (z) => (z >= 10 ? 2 : 1.4));
    // 국경(휴전선·북중·북러): 옅은 띠 + 일점쇄선 — 시도 경계보다 굵고 진하게
    line(b['2'], 0, { color: '#c9a9d6', opacity: 0.6 }, (z) => (z >= 10 ? 7 : 5));
    line(b['2'], 0, { color: '#7a3e8e', dashArray: '10 3 2 3' }, (z) => (z >= 10 ? 2.2 : 1.6));
    const roads = g.roads || {};
    ROADS.filter(([, , casing]) => !casing).forEach(([key, minZoom, , color, w]) => line(roads[key], minZoom, { color }, w));
    ROADS.filter(([, , casing]) => casing).forEach(([key, minZoom, casing, , w]) =>
      line(roads[key], Math.max(minZoom, CASING_MIN_ZOOM), { color: casing }, (z) => w(z) + 1.6));
    ROADS.filter(([, , casing]) => casing).forEach(([key, minZoom, , color, w]) => line(roads[key], minZoom, { color }, w));
    line(g.rail_tunnel, 12, { color: '#9ca3af', dashArray: '4 4' }, () => 1);
    line(g.rail, 10, { color: '#6b7280' }, (z) => (z >= 13 ? 1.8 : 1.1));
    return defs;
  }

  // 줌에 맞게 보일 것만 그룹에 다시 넣는다(다시 넣어야 아래 단계 → 위 단계 순서가 지켜짐)
  function applyDefs(group, set, z) {
    if (set.appliedZoom === z) return;
    group.clearLayers();
    set.defs.forEach((d) => {
      if (z < d.minZoom) return;
      if (d.weight) d.layer.setStyle({ weight: d.weight(z) });
      group.addLayer(d.layer);
    });
    set.appliedZoom = z;
  }

  const useDetail = (z) => chunkUrl && chunkIndex.size > 0 && z >= detailMinZoom;

  function wantedKeys() {
    const b = map.getBounds().pad(0.25);
    const i0 = Math.floor(b.getSouth() / cellDeg);
    const i1 = Math.floor(b.getNorth() / cellDeg);
    const j0 = Math.floor(b.getWest() / cellDeg);
    const j1 = Math.floor(b.getEast() / cellDeg);
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > MAX_VISIBLE_CHUNKS) return null;
    const keys = [];
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) if (chunkIndex.has(`${i}_${j}`)) keys.push(`${i}_${j}`);
    return keys;
  }

  function request(key) {
    if (pending.has(key) || chunks.has(key) || failed.has(key)) return;
    const gen = generation;
    pending.add(key);
    fetch(chunkUrl(key))
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((data) => {
        if (gen !== generation) return;
        chunks.set(key, { defs: buildDefs(data.layers || {}), labels: data.labels || [], group: L.layerGroup(), appliedZoom: null, used: 0 });
        refresh();
      })
      .catch((error) => {
        if (gen !== generation) return;
        failed.add(key);
        opts.onError?.(`지도 조각 ${key}를 불러오지 못했습니다: ${error.message || error}`);
      })
      .finally(() => pending.delete(key));
  }

  function evict(keep) {
    if (chunks.size <= MAX_CACHED_CHUNKS) return;
    const old = [...chunks.entries()].filter(([k]) => !keep.has(k)).sort((a, b) => a[1].used - b[1].used);
    for (const [k, c] of old.slice(0, chunks.size - MAX_CACHED_CHUNKS)) {
      detailGroup.removeLayer(c.group);
      chunks.delete(k);
    }
  }

  function refresh() {
    if (!overview || !map.hasLayer(layer)) return;   // 평면 지도를 끄면 조각도 받지 않는다(다시 켜면 layer 'add' 에서 갱신)
    const z = map.getZoom();
    const detail = useDetail(z);
    const keys = detail ? wantedKeys() : [];
    const showDetail = detail && keys !== null;
    if (showDetail) {
      layer.removeLayer(overviewGroup);
    } else {
      applyDefs(overviewGroup, overview, z);
      layer.addLayer(overviewGroup);
    }
    const keep = new Set(showDetail ? keys : []);
    const now = Date.now();
    for (const [k, c] of chunks) {
      if (keep.has(k)) {
        c.used = now;
        applyDefs(c.group, c, z);
        if (!detailGroup.hasLayer(c.group)) detailGroup.addLayer(c.group);
      } else if (detailGroup.hasLayer(c.group)) {
        detailGroup.removeLayer(c.group);
      }
    }
    if (showDetail) keys.forEach(request);
    visibleKeys = showDetail ? keys : [];
    evict(keep);
    updateLabels();
  }

  function updateLabels() {
    if (!map.hasLayer(layer) || !overview) return;
    const z = map.getZoom();
    const view = map.getBounds().pad(0.15);
    const size = map.getSize();
    const placed = [];
    const keep = new Set();
    const pool = [overview.labels, ...visibleKeys.map((k) => chunks.get(k)?.labels || [])].flat();
    const candidates = pool.filter((l) => l.minzoom <= z && view.contains([l.lat, l.lon]));
    candidates.sort((a, b) => (LABEL_RANK[a.kind] ?? 9) - (LABEL_RANK[b.kind] ?? 9));
    for (const l of candidates) {
      const p = map.latLngToContainerPoint([l.lat, l.lon]);
      if (p.x < -200 || p.y < -50 || p.x > size.x + 200 || p.y > size.y + 50) continue;
      const px = LABEL_PX[l.kind] || 11;
      const w = textWidth(l.name, px) / 2 + 4;
      const h = px / 2 + 3;
      const box = [p.x - w, p.y - h, p.x + w, p.y + h];
      if (placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      placed.push(box);
      keep.add(l);
      if (placed.length >= MAX_LABELS) break;
    }
    for (const [l, marker] of labelMarkers) {
      if (!keep.has(l)) { labelLayer.removeLayer(marker); labelMarkers.delete(l); }
    }
    for (const l of keep) {
      if (labelMarkers.has(l)) continue;
      const span = document.createElement('span');
      span.className = `nit-place nit-place-${l.kind}`;
      span.textContent = l.name;
      const marker = L.marker([l.lat, l.lon], {
        icon: L.divIcon({ className: 'nit-place-icon', html: span, iconSize: [0, 0] }),
        pane: 'nit-base-labels', interactive: false, keyboard: false,
      });
      labelLayer.addLayer(marker);
      labelMarkers.set(l, marker);
    }
  }

  map.on('moveend', refresh);               // 줌이 바뀔 때도 moveend 가 온다
  layer.on('add', refresh);

  function clear() {
    generation += 1;
    [coverage, overviewGroup, detailGroup, labelLayer].forEach((g) => g.clearLayers());
    chunks.clear();
    pending.clear();
    failed.clear();
    labelMarkers.clear();
    visibleKeys = [];
    overview = null;
    chunkIndex = new Set();
    chunkUrl = null;
    attributionText = '';
  }

  /**
   * @param data 개요(/api/geo/basemap/data)
   * @param {(key: string) => string} [urlForChunk] 조각 URL. 없으면 개요만 쓴다.
   */
  function setData(data, urlForChunk) {
    clear();
    if (!data || !data.layers) return;
    if (data.coverage?.length) coverage.addLayer(L.polygon(data.coverage, { ...fillOpts, fillColor: LAND }));
    overview = { defs: buildDefs(data.layers), labels: data.labels || [], appliedZoom: null };
    chunkIndex = new Set(data.chunks || []);
    cellDeg = data.cell_deg || cellDeg;
    detailMinZoom = data.detail_minzoom || detailMinZoom;
    chunkUrl = urlForChunk || null;
    const date = data.source?.osm_date ? ` · ${data.source.osm_date}` : '';
    attributionText = `지도 ${data.attribution || '© OpenStreetMap contributors'}${date}`;
    refresh();
  }

  function destroy() {
    map.off('moveend', refresh);
    clear();
  }

  return { layer, setData, clear, destroy, attribution: () => attributionText };
}
