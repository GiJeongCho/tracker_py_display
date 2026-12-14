/*
 * tracker_py_display 프런트 정적 서버 (Node.js, 의존성 없음)
 * =========================================================
 * JS+HTML 대시보드(tracker_py_display/web)를 서빙하는 전용 프런트 서버.
 * 백엔드(src/v1 FastAPI, :8886)와는 완전히 별개 프로세스로 동작한다.
 *
 *   - `/`         → index.html (SPA 셸)
 *   - `/static/*` → 정적 자산(css/js/tabs)  ← index.html 이 절대경로 `/static/...` 로 참조
 *   - `/label/*`  → 라벨링 화면 = NIT_train_front 원본 폴더(엣지판으로 변환). 사이드바 1~4 가 iframe 으로 띄운다
 *                   NIT_LABEL_FRONT_DIR(기본: 저장소 옆 NIT_train_front), NIT_LABEL_API(기본: 접속호스트:8888)
 *
 * 프런트는 브라우저에서 window.NIT_BACKEND(static/config.js, 기본 접속호스트:8886)로
 * 백엔드 API/MJPEG 를 호출한다(교차 출처 → 백엔드 CORS 필요, src/v1/app.py 에서 허용).
 *
 * 실행:
 *   cd tracker_py_display/web
 *   node server.js                 // → http://localhost:8887
 *   // 포트 변경: FRONT_PORT=9000 node server.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = parseInt(process.env.FRONT_PORT || '8887', 10);
const HOST = process.env.FRONT_HOST || '0.0.0.0';

// 라벨링(1·영상 2·구간 3·라벨링 4·데이터셋)은 NIT_train 프런트를 그대로 쓴다. 복사본을 두면 학습 서버
// 화면과 엣지 화면이 갈라지므로, 원본 폴더를 /label/ 아래로 서빙하면서 엣지판(1~4 탭)으로 바꿔 내보낸다.
// 기본 위치는 이 저장소 옆의 NIT_train_front (C:\project\NIT_train_front).
const LABEL_DIR = path.resolve(
  process.env.NIT_LABEL_FRONT_DIR || path.join(ROOT, '..', '..', '..', 'NIT_train_front'));
// 라벨링 API(NIT_train, 엣지 모드) 주소. 비우면 NIT_train 프런트 기본값(접속 호스트:8888)을 쓴다.
const LABEL_API = (process.env.NIT_LABEL_API || '').replace(/\/+$/, '');
// 대시보드 안(iframe)에서는 사이드바가 탭 역할을 하므로 NIT_train 프런트의 탭·로고를 숨긴다.
const LABEL_EMBED_CSS = 'html[data-embed] #tabs, html[data-embed] .brand { display: none !important; }';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',   // ESM 모듈은 올바른 MIME 이 필수
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',   // static/vendor/fonts, material-icons (폐쇄망용 로컬 글꼴)
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
};

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(body);
}

// NIT_train 프런트 index.html → 엣지판. 학습 서버 전용 탭(학습·모델·증강·데이터)을 빼고
// data-edition="edge" 를 달아 NIT_train 프런트 라우터도 그 화면들을 등록하지 않게 한다.
function labelIndex(html, embed) {
  const attrs = ' data-edition="edge"' + (embed ? ' data-embed="dashboard"' : '');
  let out = html
    .replace(/<html([^>]*)>/, `<html$1${attrs}>`)
    .replace(/<title>[^<]*<\/title>/, '<title>NIT · 라벨링</title>')
    .replace(/^[ \t]*<a [^\n]*data-tab="(train|models|augment|data)"[^\n]*\r?\n/gm, '');
  if (embed) out = out.replace('</head>', `<style>${LABEL_EMBED_CSS}</style>\n</head>`);
  return out;
}

function serveLabel(rel, query, res) {
  if (rel === '/' || rel === '/index.html') {
    fs.readFile(path.join(LABEL_DIR, 'index.html'), 'utf8', (err, html) => {
      if (err) {
        sendText(res, 404,
          `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px">` +
          `<h3>라벨링 화면(NIT_train_front)을 찾지 못했습니다</h3>` +
          `<p>찾은 위치: <code>${LABEL_DIR.replace(/</g, '&lt;')}</code></p>` +
          `<p>프런트 서버를 <code>NIT_LABEL_FRONT_DIR=&lt;NIT_train_front 폴더&gt;</code> 로 다시 실행하세요.</p></body>`,
          'text/html; charset=utf-8');
        return;
      }
      sendText(res, 200, labelIndex(html, new URLSearchParams(query).has('embed')), 'text/html; charset=utf-8');
    });
    return;
  }
  if (rel === '/assets/js/api-base.js') {
    // 디스크의 api-base.js 는 NIT_train 쪽 server.py --api 가 덮어쓰는 파일이라 여기서는 쓰지 않는다.
    sendText(res, 200, `export const INJECTED_API_BASE = ${JSON.stringify(LABEL_API)};\n`,
      'text/javascript; charset=utf-8');
    return;
  }
  const filePath = path.join(LABEL_DIR, rel);
  if (!filePath.startsWith(LABEL_DIR + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendText(res, 404, 'Not Found: /label' + rel);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    sendText(res, 200, data, MIME[ext] || 'application/octet-stream');
  });
}

const server = http.createServer((req, res) => {
  const [rawPath, query = ''] = (req.url || '/').split('?');
  let urlPath;
  try {
    urlPath = decodeURIComponent(rawPath);
  } catch {
    sendText(res, 400, 'Bad Request');
    return;
  }
  // index.html 이 ./assets/... 상대경로를 쓰므로 /label 은 반드시 /label/ 로 맞춘다.
  if (urlPath === '/label') {
    res.writeHead(301, { Location: '/label/' + (query ? `?${query}` : '') });
    res.end();
    return;
  }
  if (urlPath.startsWith('/label/')) {
    serveLabel(urlPath.slice('/label'.length), query, res);
    return;
  }
  if (urlPath === '/' || urlPath === '') urlPath = '/index.html';

  const filePath = path.join(ROOT, urlPath);
  // 경로 탈출(../) 차단: ROOT 밖 파일 접근 금지
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found: ' + urlPath);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[front] 대시보드 서빙: http://localhost:${PORT}  (백엔드는 static/config.js 의 NIT_BACKEND)`);
  const labelOk = fs.existsSync(path.join(LABEL_DIR, 'index.html'));
  console.log(`[front] 라벨링 화면 /label/ ← ${LABEL_DIR}${labelOk ? '' : '  (없음! NIT_LABEL_FRONT_DIR 로 지정)'}`
    + `  API=${LABEL_API || '접속호스트:8888'}`);
});
