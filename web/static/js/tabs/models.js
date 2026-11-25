// 모델 관리 탭: 가중치(.pt/.engine/.onnx) 업로드 → 로컬(models/) 저장 → 추론 모델로 사용.
import { api } from '../common/api.js';
import { setStatus } from '../common/sliders.js';

const $ = (id) => document.getElementById(id);

function _taskBadge(task) {
  const t = String(task || '?');
  const cls = t === 'obb'
    ? 'bg-purple-200 text-purple-800 dark:bg-purple-800 dark:text-purple-100'
    : (t === 'detect' ? 'bg-green-200 text-green-800 dark:bg-green-800 dark:text-green-100'
                      : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-200');
  return `<span class="px-1.5 py-0.5 rounded text-xs font-bold ${cls}">${t}</span>`;
}

function _labels(cn) {
  if (!cn || !cn.length) return '<span class="text-text-light-secondary dark:text-dark-secondary">none</span>';
  const head = cn.slice(0, 6).join(', ');
  const more = cn.length > 6 ? ` (+${cn.length - 6})` : '';
  return `<span class="font-mono text-xs">${head}${more}</span>`;
}

async function load() {
  let data;
  try {
    data = await api.get('/api/detector/models');
  } catch (e) {
    $('mdl-tbody').innerHTML = '<tr><td colspan="6" class="py-6 text-red-500">백엔드 연결 안됨 — 잠시 후 새로고침</td></tr>';
    return;
  }
  const models = data.models || [];
  const tb = $('mdl-tbody');
  tb.innerHTML = models.length ? models.map((m) => {
    const cur = m.current;
    const useBtn = cur
      ? '<span class="px-2 py-1 rounded bg-primary text-white text-xs font-bold">사용 중</span>'
      : `<button data-path="${encodeURIComponent(m.path)}" class="mdl-use px-3 py-1 rounded bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold">사용</button>`;
    return `<tr class="${cur ? 'bg-primary/5' : ''}">
      <td class="px-3 py-2 text-left font-bold">${m.name}</td>
      <td class="px-2 py-2">${_taskBadge(m.task)}</td>
      <td class="px-2 py-2 font-mono text-xs">${m.imgsz ? m.imgsz + 'px' : '—'}</td>
      <td class="px-3 py-2 text-left">${_labels(m.class_names)}</td>
      <td class="px-2 py-2 font-mono text-xs">${m.size_mb != null ? m.size_mb + 'MB' : '?'}</td>
      <td class="px-2 py-2">${useBtn}</td>
    </tr>`;
  }).join('')
    : '<tr><td colspan="6" class="py-6 text-text-light-secondary dark:text-dark-secondary">저장된 모델이 없습니다. 위에서 업로드하세요.</td></tr>';

  tb.querySelectorAll('.mdl-use').forEach((b) => b.addEventListener('click', () => useModel(decodeURIComponent(b.dataset.path))));
}

async function useModel(path) {
  setStatus('mdl-status', '모델 교체 중… ' + path, true);
  const r = await api.post('/api/detector/model', { path });
  if (r.ok) { setStatus('mdl-status', '추론 모델 교체됨: ' + path, true); load(); }
  else setStatus('mdl-status', '교체 실패: ' + (r.data.detail || r.data.error || ''), false);
}

async function upload() {
  const fEl = $('mdl-file');
  const file = fEl && fEl.files && fEl.files[0];
  if (!file) { setStatus('mdl-status', '모델 파일을 선택하세요', false); return; }

  const fd = new FormData();
  fd.append('file', file);
  const cEl = $('mdl-config');
  if (cEl && cEl.files && cEl.files[0]) fd.append('config', cEl.files[0]);
  const name = ($('mdl-name').value || '').trim();
  if (name) fd.append('name', name);
  fd.append('use_now', $('mdl-usenow').checked ? 'true' : 'false');

  setStatus('mdl-status', `업로드 중… ${file.name}`, true);
  const r = await api.postForm('/api/detector/upload', fd);
  if (r.ok && r.data.ok) {
    const sw = r.data.switched;
    const msg = sw && sw.ok ? ` · 즉시 사용 적용됨` : (sw && sw.error ? ` · 교체 실패: ${sw.error}` : '');
    setStatus('mdl-status', `저장됨: ${r.data.path}${msg}`, true);
    $('mdl-file').value = '';
    if (cEl) cEl.value = '';
    $('mdl-name').value = '';
    load();
  } else {
    setStatus('mdl-status', '업로드 실패: ' + (r.data.detail || r.data.error || ''), false);
  }
}

export function init() {
  load();
  $('mdl-upload').addEventListener('click', upload);
  $('mdl-reload').addEventListener('click', () => { load(); setStatus('mdl-status', '목록 새로고침', true); });
}

export function destroy() { /* 폴러 구독 없음 */ }
