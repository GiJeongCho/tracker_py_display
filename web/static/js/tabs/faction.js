// 적·아군(피아) 식별 탭: 탱크 종류(라벨)별 소속을 사람이 등록/수정.
import { api } from '../common/api.js';
import { setStatus } from '../common/sliders.js';

const $ = (id) => document.getElementById(id);

// 소속 표시 메타(백엔드 /api/faction meta 로 갱신). 기본값은 폴백.
let _meta = {
  enemy: { label: '적', color: '#ef4444' },
  friendly: { label: '아군', color: '#3b82f6' },
  unknown: { label: '미상', color: null },
};

function _badge(fac) {
  const m = _meta[fac] || _meta.unknown;
  const bg = fac === 'enemy' ? 'bg-red-500' : (fac === 'friendly' ? 'bg-blue-500' : 'bg-gray-400');
  return `<span class="px-2 py-0.5 rounded text-xs font-bold text-white ${bg}">${m.label}</span>`;
}

function _select(label, current) {
  const opt = (v, t) => `<option value="${v}" ${v === current ? 'selected' : ''}>${t}</option>`;
  return `<select data-label="${encodeURIComponent(label)}" class="fac-row-sel px-2 py-1 text-sm rounded border border-border-light dark:border-border-dark bg-background-light dark:bg-background-dark">
    ${opt('enemy', '적')}${opt('friendly', '아군')}${opt('unknown', '미상(삭제)')}</select>`;
}

async function load() {
  let data;
  try {
    data = await api.get('/api/faction');
  } catch (e) {
    $('fac-tbody').innerHTML = '<tr><td colspan="3" class="py-6 text-red-500">백엔드 연결 안됨 — 잠시 후 새로고침</td></tr>';
    return;
  }
  if (data.meta) _meta = { ..._meta, ...data.meta };

  // 후보 라벨(datalist): 아직 매핑 안 된 것 우선.
  const dl = $('fac-label-list');
  if (dl) {
    const mapped = new Set(Object.keys(data.map || {}));
    const labels = (data.labels || []).slice().sort((a, b) => (mapped.has(a) - mapped.has(b)));
    dl.innerHTML = labels.map((l) => `<option value="${l}">`).join('');
  }

  // 등록된 매핑 표
  const rows = Object.entries(data.map || {}).sort((a, b) => a[0].localeCompare(b[0]));
  const tb = $('fac-tbody');
  tb.innerHTML = rows.length ? rows.map(([label, fac]) => `
    <tr>
      <td class="px-3 py-2 text-left font-bold">${label}</td>
      <td class="px-3 py-2">${_badge(fac)} ${_select(label, fac)}</td>
      <td class="px-3 py-2"><button data-del="${encodeURIComponent(label)}" class="fac-del px-2 py-1 rounded bg-gray-200 dark:bg-gray-700 text-xs">삭제</button></td>
    </tr>`).join('')
    : '<tr><td colspan="3" class="py-6 text-text-light-secondary dark:text-dark-secondary">등록된 종류가 없습니다. 위에서 추가하세요.</td></tr>';

  // 행 이벤트 바인딩
  tb.querySelectorAll('.fac-row-sel').forEach((sel) => sel.addEventListener('change', async () => {
    const label = decodeURIComponent(sel.dataset.label);
    await api.post('/api/faction', { label, faction: sel.value });
    load();
  }));
  tb.querySelectorAll('.fac-del').forEach((b) => b.addEventListener('click', async () => {
    const label = decodeURIComponent(b.dataset.del);
    await api.post('/api/faction', { remove: [label] });
    load();
  }));
}

async function add() {
  const label = ($('fac-label').value || '').trim();
  const faction = $('fac-value').value;
  if (!label) { setStatus('fac-status', '라벨을 입력하세요', false); return; }
  const r = await api.post('/api/faction', { label, faction });
  if (r.ok) {
    setStatus('fac-status', `추가됨: ${label} → ${_meta[faction] ? _meta[faction].label : faction}`, true);
    $('fac-label').value = '';
    load();
  } else {
    setStatus('fac-status', '추가 실패', false);
  }
}

export function init() {
  load();
  $('fac-add').addEventListener('click', add);
  $('fac-label').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  $('fac-reload').addEventListener('click', load);
}

export function destroy() { /* 폴러 구독 없음 */ }
