// 여러 화면 영상을 WebSocket 연결 하나로 받는다 (백엔드 /ws/frames).
//
// 브라우저는 한 서버에 HTTP 연결을 6개까지만 동시에 연다. 화면마다 MJPEG(<img src=video_feed>)를
// 열면 5개째부터 영상과 API 호출이 멈추므로, 다중 화면은 이 소켓 하나로 받는다.
//   보내기(JSON): {"subs": [["1","tracked"], ["2","detect"]], "max_fps": 15}
//   받기(바이너리): "<화면>\t<피드>\t<프레임번호>\n" + JPEG
// 소켓이 계속 실패하면(프록시가 WebSocket 을 막는 경우 등) mode 가 'mjpeg' 로 바뀐다 →
// 쓰는 쪽이 화면별 MJPEG 주소로 대신 연결한다.
import { api } from './api.js';

const MAX_FAILS_BEFORE_FALLBACK = 3;

export class FrameSocket {
  /**
   * @param {(ch: string, feed: string, blob: Blob) => void} onFrame
   * @param {(mode: 'connecting'|'ws'|'mjpeg') => void} onMode
   */
  constructor(onFrame, onMode) {
    this.onFrame = onFrame;
    this.onMode = onMode || (() => {});
    this.subs = [];
    this.maxFps = 15;
    this.mode = 'connecting';
    this._ws = null;
    this._fails = 0;
    this._everOpened = false;
    this._timer = null;
    this._closed = false;
    this._dec = new TextDecoder();
  }

  start() { this._closed = false; this._connect(); }

  stop() {
    this._closed = true;
    clearTimeout(this._timer);
    if (this._ws) { try { this._ws.close(); } catch (e) { /* ignore */ } }
    this._ws = null;
  }

  /** @param {Array<[string, string]>} subs  @param {number} [maxFps] */
  setSubs(subs, maxFps) {
    this.subs = subs;
    if (maxFps) this.maxFps = maxFps;
    this._send();
  }

  _setMode(m) {
    if (this.mode === m) return;
    this.mode = m;
    this.onMode(m);
  }

  _send() {
    const ws = this._ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ subs: this.subs, max_fps: this.maxFps }));
    }
  }

  _connect() {
    if (this._closed) return;
    let ws;
    try {
      ws = new WebSocket(api.wsUrl('/ws/frames'));
    } catch (e) {
      this._onFail();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this._ws = ws;
    ws.onopen = () => {
      this._fails = 0;
      this._everOpened = true;
      this._setMode('ws');
      this._send();
    };
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const u8 = new Uint8Array(ev.data);
      const nl = u8.indexOf(10);
      if (nl <= 0) return;
      const [ch, feed] = this._dec.decode(u8.subarray(0, nl)).split('\t');
      this.onFrame(ch, feed, new Blob([u8.subarray(nl + 1)], { type: 'image/jpeg' }));
    };
    ws.onclose = () => {
      if (this._ws === ws) this._ws = null;
      if (!this._closed) this._onFail();
    };
    ws.onerror = () => { /* onclose 가 이어서 온다 */ };
  }

  _onFail() {
    this._fails += 1;
    // 한 번도 못 열었고 계속 실패 → MJPEG 로 대체(그래도 뒤에서 가끔 다시 시도한다).
    if (!this._everOpened && this._fails >= MAX_FAILS_BEFORE_FALLBACK) this._setMode('mjpeg');
    else if (this.mode !== 'mjpeg') this._setMode('connecting');
    const delay = Math.min(10000, 1000 * this._fails);
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._connect(), this.mode === 'mjpeg' ? 15000 : delay);
  }
}
