// 라벨링 탭(사이드바 1·영상 2·구간 3·라벨링 4·데이터셋).
//
// 화면은 NIT_train 프런트를 그대로 쓴다: 프런트 서버가 /label/ 에서 엣지판(1~4 탭)으로 서빙하고
// 여기서는 그것을 iframe 으로 띄운다. iframe 으로 분리하는 이유는 NIT_train 프런트의 전역 CSS·
// 키보드 단축키(라벨링 S/Enter/숫자키 등)·해시 라우팅이 이 대시보드와 섞이지 않게 하려는 것이다.
//
// iframe 은 한 번 만든 뒤 다른 탭으로 가도 지우지 않는다. 라벨을 고치다 대시보드를 잠깐 봐도
// 작업 중인 화면·선택한 영상이 그대로 남아야 하기 때문이다.

const SRC = '/label/?embed=1';
const ROUTES = ['videos', 'segments', 'label', 'datasets'];

let frame = null;
let onRoute = null;

function routeOf(hash) {
  const name = String(hash || '').replace(/^#\/?/, '').split('/')[0];
  return ROUTES.includes(name) ? name : 'videos';
}

// 같은 출처(/label/)라 iframe 안에서 링크로 화면을 옮겨도(예: "이 영상으로 작업" → 구간)
// 해시 변화를 바로 볼 수 있다. 그것으로 사이드바 강조를 맞춘다.
function watchFrame() {
  try {
    const w = frame.contentWindow;
    const notify = () => { if (onRoute) onRoute(routeOf(w.location.hash)); };
    w.addEventListener('hashchange', notify);
    notify();
  } catch {
    /* 다른 출처로 바뀐 경우 강조 동기화만 포기한다 */
  }
}

function ensureView() {
  const container = document.getElementById('main-content');
  container.querySelectorAll('[id^="view-"]').forEach((v) => { v.style.display = 'none'; });
  let view = document.getElementById('view-labeling');
  if (!view) {
    view = document.createElement('div');
    view.id = 'view-labeling';
    view.className = 'w-full h-full';
    frame = document.createElement('iframe');
    frame.title = '라벨링 (NIT_train)';
    frame.className = 'label-frame';
    frame.addEventListener('load', watchFrame);
    view.appendChild(frame);
    container.appendChild(view);
  }
  view.style.display = 'block';
}

/** route 화면을 보여 준다. routeCallback(route) 은 iframe 안에서 화면이 바뀔 때마다 불린다. */
export function show(route, routeCallback) {
  onRoute = routeCallback;
  ensureView();
  const want = ROUTES.includes(route) ? route : 'videos';
  if (!frame.getAttribute('src')) {
    frame.setAttribute('src', `${SRC}#/${want}`);
  } else {
    try {
      const w = frame.contentWindow;
      // 이미 그 화면이면(예: 라벨링 중 3·라벨링을 다시 누름) 해시를 건드리지 않는다 → 작업 위치 유지.
      if (routeOf(w.location.hash) !== want) w.location.hash = `#/${want}`;
    } catch {
      frame.setAttribute('src', `${SRC}#/${want}`);
    }
  }
  // 라벨링 단축키는 iframe 문서에 걸려 있으므로 포커스를 넘겨 둔다.
  try { frame.contentWindow.focus(); } catch { /* ignore */ }
}
