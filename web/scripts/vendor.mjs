// node_modules 의 브라우저 자산을 static/vendor/ 로 복사한다 (폐쇄망용 — 화면이 인터넷을 전혀 쓰지 않게).
//
//   cd tracker_py_display/web && npm install && npm run vendor     (인터넷 되는 PC에서)
//
// 버전은 package.json 에 고정. 결과물 static/vendor/ 는 저장소에 커밋해 폐쇄망 PC에서는 설치 없이 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NM = path.join(ROOT, 'node_modules');
const OUT = path.join(ROOT, 'static', 'vendor');

const from = (...p) => path.join(NM, ...p);

// 패키지별 출력 폴더를 비우고 다시 채운다 (버전이 바뀌어 파일명이 달라져도 옛 파일이 남지 않게)
function freshDir(name) {
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function copy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// woff 대체 경로를 지운다 (지원 브라우저는 모두 woff2 를 읽음 → 파일 수·용량 절반)
function woff2Only(css) {
  const out = css.replace(/,\s*url\((['"]?)[^)'"]+\.woff\1\)\s*format\(['"]woff['"]\)/g, '');
  if (/\.woff["')]/.test(out)) throw new Error('woff 참조가 남았습니다 — 패키지 CSS 형식이 바뀌었는지 확인');
  return out;
}

// 1) Leaflet — 상황도 지도 (BSD-2)
{
  const dir = freshDir('leaflet');
  for (const f of ['leaflet.js', 'leaflet.css']) copy(from('leaflet', 'dist', f), path.join(dir, f));
  for (const f of fs.readdirSync(from('leaflet', 'dist', 'images'))) copy(from('leaflet', 'dist', 'images', f), path.join(dir, 'images', f));
  copy(from('leaflet', 'LICENSE'), path.join(dir, 'LICENSE'));
}

// 2) Chart.js — 분석·시각화 탭 차트 (MIT). dist/chart.umd.js 가 이미 최소화본이다.
{
  const dir = freshDir('chartjs');
  copy(from('chart.js', 'dist', 'chart.umd.js'), path.join(dir, 'chart.umd.js'));
  copy(from('chart.js', 'LICENSE.md'), path.join(dir, 'LICENSE.md'));
}

// 3) Material Icons — 아이콘 글꼴 (Apache-2.0). Google Fonts 의 'Material Icons' 와 같은 글꼴·클래스.
{
  const dir = freshDir('material-icons');
  const css = woff2Only(fs.readFileSync(from('material-icons', 'iconfont', 'filled.css'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'material-icons.css'), css);
  copy(from('material-icons', 'iconfont', 'material-icons.woff2'), path.join(dir, 'material-icons.woff2'));
  copy(from('material-icons', 'LICENSE'), path.join(dir, 'LICENSE'));
}

// 4) 본문 글꼴 (OFL-1.1) — 예전 Google Fonts 요청과 같은 굵기만. 유니코드 범위별로 쪼개져 있어 화면에 쓰인 글자 조각만 받는다.
function fontsource(pkg, name, weights) {
  const dir = freshDir(path.join('fonts', name));
  const css = woff2Only(weights.map((w) => fs.readFileSync(from('@fontsource', pkg, `${w}.css`), 'utf8')).join('\n'));
  const files = [...css.matchAll(/url\((['"]?)\.\/files\/([^)'"]+\.woff2)\1\)/g)].map((m) => m[2]);
  if (!files.length) throw new Error(`${pkg}: CSS 에서 글꼴 파일을 찾지 못했습니다`);
  for (const f of files) copy(from('@fontsource', pkg, 'files', f), path.join(dir, 'files', f));
  fs.writeFileSync(path.join(dir, `${name}.css`), css);
  copy(from('@fontsource', pkg, 'LICENSE'), path.join(dir, 'LICENSE'));
  return files.length;
}
const nNanum = fontsource('nanum-gothic', 'nanum-gothic', [400, 700, 800]);
const nRoboto = fontsource('roboto', 'roboto', [400, 500, 700]);

console.log(`static/vendor 갱신: leaflet, chartjs, material-icons, fonts(나눔고딕 ${nNanum}개 · Roboto ${nRoboto}개 파일)`);
