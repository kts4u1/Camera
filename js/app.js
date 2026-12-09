// 화면·카메라·AI·카운트 로직을 연결하는 메인 스크립트.

import { DrinkCounter } from './counter.js';
import { loadDetectors } from './detector.js';
import { CUP_GRIDS, CUP_MODE_SEATS, FACE_GRIDS, DEFAULT_SETTINGS } from './config.js';

const $ = (sel) => document.querySelector(sel);

const els = {
  video: $('#video'),
  overlay: $('#overlay'),
  hint: $('#hint'),
  toasts: $('#toasts'),
  total: $('#total'),
  status: $('#status'),
  scoreboard: $('#scoreboard'),
  intro: $('#screen-intro'),
  loading: $('#screen-loading'),
  loadingText: $('#loading-text'),
  error: $('#screen-error'),
  errorText: $('#error-text'),
  panelSetup: $('#panel-setup'),
  panelLog: $('#panel-log'),
  panelSettings: $('#panel-settings'),
  seatList: $('#seat-list'),
  logList: $('#log-list'),
  summary: $('#summary'),
  engineInfo: $('#engine-info'),
  btnResume: $('#btn-resume'),
  btnDetect: $('#btn-detect'),
  btnRecalibrate: $('#btn-recalibrate'),
  btnClearSeats: $('#btn-clear-seats'),
  btnSetupDone: $('#btn-setup-done'),
};

const SETTINGS_KEY = 'drinkcam.settings.v1';
const SESSION_KEY = 'drinkcam.session.v1';
const COUNTER_KEYS = ['holdMs', 'cooldownMs', 'minCupScore', 'raiseLimit', 'reach', 'ignoreAtMouth'];

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function counterOptions(settings) {
  return Object.fromEntries(COUNTER_KEYS.map((k) => [k, settings[k]]));
}

const state = {
  mode: 'intro', // intro | loading | setup | counting | error
  source: null, // camera | file
  facing: 'user',
  mirrored: false,
  stream: null,
  detectors: null,
  settings: loadSettings(),
  counter: null,
  thumbs: new Map(), // eventId → 인증샷(dataURL). 메모리에만 보관
  liveFaces: [], // 최근 얼굴 인식 결과 (단위 좌표)
  cupDets: [], // 최근 잔 인식 결과 (단위 좌표, 조정용 표시)
  tracks: [], // 최근 잔 추적 상태
  flashUntil: new Map(),
  selectedSeatId: null,
  openPanel: null, // log | settings | null
  loopRunning: false,
  busy: false,
  lastInferAt: 0,
  lastFaceAt: 0,
  inferMs: 0,
  measuredFps: 0,
  wakeLock: null,
  audio: null,
  hintTimer: 0,
};
state.counter = new DrinkCounter(counterOptions(state.settings));

// ───────────────────────── 저장 ─────────────────────────

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    /* 저장 공간이 없거나 비공개 모드 */
  }
}

function persist() {
  try {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ savedAt: Date.now(), facing: state.facing, counter: state.counter.toJSON() }),
    );
  } catch {
    /* 무시 */
  }
}

function loadSession() {
  try {
    const data = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (!data?.counter?.seats?.length) return null;
    // 하루 넘게 지난 술자리는 이어 하지 않음
    if (Date.now() - data.savedAt > 24 * 60 * 60 * 1000) return null;
    return data;
  } catch {
    return null;
  }
}

function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* 무시 */
  }
}

// ───────────────────────── 화면 전환 ─────────────────────────

function setMode(mode) {
  state.mode = mode;
  document.body.dataset.mode = mode;
  els.intro.hidden = mode !== 'intro';
  els.loading.hidden = mode !== 'loading';
  els.error.hidden = mode !== 'error';
  if (mode !== 'counting') {
    state.tracks = [];
    state.cupDets = [];
    state.counter.tracks = [];
  }
  state.lastFaceAt = 0;
  syncPanels();
  renderSeatList();
  renderScoreboard();
  updateStatus();
  showModeHint();
}

function syncPanels() {
  const p = state.openPanel;
  els.panelLog.hidden = p !== 'log';
  els.panelSettings.hidden = p !== 'settings';
  els.panelSetup.hidden = !(state.mode === 'setup' && !p);
  const live = state.mode === 'setup' || state.mode === 'counting';
  document.body.classList.toggle('panel-open', live && (!!p || state.mode === 'setup'));
}

function togglePanel(name) {
  state.openPanel = state.openPanel === name ? null : name;
  if (state.openPanel === 'log') renderLog();
  syncPanels();
}

function setLoading(text) {
  els.loadingText.textContent = text;
}

function showError(err) {
  console.error(err);
  els.errorText.textContent = err?.message || String(err);
  stopSource();
  setMode('error');
}

function showHint(text, ms = 10_000) {
  clearTimeout(state.hintTimer);
  els.hint.textContent = text;
  els.hint.hidden = false;
  els.hint.classList.remove('fade');
  if (ms > 0) state.hintTimer = setTimeout(() => els.hint.classList.add('fade'), ms);
}

function showModeHint() {
  if (state.mode === 'setup') {
    const portrait = els.video.videoHeight > els.video.videoWidth;
    showHint(
      portrait
        ? '모두 카메라를 봐 주세요 · 폰을 가로로 놓으면 더 많은 사람이 화면에 들어와요'
        : '모두 카메라를 봐 주세요 · 얼굴 인식을 누르면 자리가 등록돼요',
      0,
    );
  } else if (state.mode === 'counting') {
    showHint('다 마신 빈 잔을 가슴~어깨 높이로 들어 카메라에 1초간 보여주세요 🍶');
  } else {
    els.hint.hidden = true;
  }
}

function toast(text, color) {
  const div = document.createElement('div');
  div.className = 'toast';
  div.textContent = text;
  if (color) div.style.borderColor = color;
  els.toasts.appendChild(div);
  while (els.toasts.children.length > 3) els.toasts.firstChild.remove();
  setTimeout(() => div.remove(), 1900);
}

function updateStatus() {
  let text = '';
  if (state.mode === 'setup') text = '자리 등록 중';
  else if (state.mode === 'counting') {
    text = `분석 ${state.measuredFps.toFixed(0)}회/초 · ${Math.round(state.inferMs)}ms`;
    if (state.detectors) text += ` · ${state.detectors.delegate}`;
  }
  els.status.textContent = text;
}

// ───────────────────────── 카메라 / 영상 ─────────────────────────

function stopSource() {
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  els.video.srcObject = null;
  els.video.removeAttribute('src');
  els.video.load();
}

async function playVideo() {
  const v = els.video;
  v.muted = true;
  v.playsInline = true;
  await v.play();
  if (!v.videoWidth) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('영상이 시작되지 않았어요.')), 10_000);
      v.addEventListener(
        'loadeddata',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  els.video.classList.toggle('mirrored', state.mirrored);
}

async function startCamera(facing) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('이 브라우저에서는 카메라를 쓸 수 없어요. https:// 주소로 열었는지 확인해 주세요.');
  }
  setLoading('카메라 켜는 중…');
  // 많은 안드로이드 폰은 카메라 두 개를 동시에 열지 못하므로, 새로 열기 전에 기존 카메라를 먼저 끔
  stopSource();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: facing },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
    });
  } catch (err) {
    if (err?.name === 'NotAllowedError') {
      throw new Error('카메라 권한이 거부됐어요. 브라우저 설정에서 이 사이트의 카메라를 허용한 뒤 다시 시도해 주세요.');
    }
    if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') {
      throw new Error('사용할 수 있는 카메라를 찾지 못했어요.');
    }
    if (err?.name === 'NotReadableError') {
      throw new Error('다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 시도해 주세요.');
    }
    throw err;
  }
  state.stream = stream;
  state.source = 'camera';
  state.facing = facing;
  const reported = stream.getVideoTracks()[0]?.getSettings?.().facingMode;
  state.mirrored = (reported || facing) === 'user';
  els.video.srcObject = stream;
  await playVideo();
}

async function startFile(url) {
  setLoading('영상 불러오는 중…');
  stopSource();
  state.source = 'file';
  state.mirrored = false;
  els.video.loop = true;
  els.video.src = url;
  await playVideo();
}

// ───────────────────────── AI 모델 ─────────────────────────

async function ensureDetectors() {
  if (state.detectors && state.detectors.objectModel === state.settings.objectModel) return;
  const next = await loadDetectors({
    objectModel: state.settings.objectModel,
    onStatus: setLoading,
    log: (m) => console.info('[잔 카운터]', m),
  });
  state.detectors?.close();
  state.detectors = next;
  const d = state.detectors;
  els.engineInfo.textContent = `AI 실행: ${d.delegate} · 얼굴 모델: ${d.faceModel === 'full' ? '원거리' : '근거리'} · 잔 모델: ${d.objectModel}`;
}

async function reloadDetectors() {
  if (!state.detectors) return;
  state.busy = true;
  toast('잔 인식 모델 바꾸는 중…');
  try {
    await ensureDetectors();
    toast('모델을 바꿨어요');
  } catch (err) {
    console.error(err);
    toast('모델을 불러오지 못했어요');
    state.settings.objectModel = state.detectors.objectModel;
    saveSettings();
    syncSettingInputs();
  } finally {
    state.busy = false;
  }
}

function toUnits(b, H) {
  return { x: b.x / H, y: b.y / H, w: b.w / H, h: b.h / H, score: b.score, label: b.label };
}

/** 자리별 '잔 보여주는 구역'을 픽셀 좌표로 */
function seatZonesPx(H) {
  return state.counter.seats.map((seat) => {
    const z = state.counter.showZone(seat);
    return { x: z.x * H, y: z.y * H, w: z.w * H, h: z.h * H };
  });
}

function detectFacesUnits(grids, minScore = 0.5) {
  const v = els.video;
  const H = v.videoHeight;
  return state.detectors.detectFaces(v, v.videoWidth, H, grids, minScore).map((b) => toUnits(b, H));
}

// ───────────────────────── 시작 ─────────────────────────

function unlockAudio() {
  try {
    state.audio ??= new (window.AudioContext || window.webkitAudioContext)();
    state.audio.resume?.();
  } catch {
    state.audio = null;
  }
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener?.('release', () => {
        state.wakeLock = null;
      });
    }
  } catch {
    /* 화면 꺼짐 방지를 지원하지 않는 브라우저 */
  }
}

/**
 * @param {'camera'|'file'} kind
 * @param {{ facing?: string, url?: string, resume?: object }} opts
 */
async function start(kind, opts = {}) {
  unlockAudio();
  setMode('loading');
  try {
    if (opts.resume) {
      state.counter = DrinkCounter.fromJSON(opts.resume.counter, counterOptions(state.settings));
    } else {
      state.counter = new DrinkCounter(counterOptions(state.settings));
      state.thumbs.clear();
      clearSession();
    }
    if (kind === 'camera') await startCamera(opts.facing ?? 'user');
    else await startFile(opts.url);
    await ensureDetectors();
    requestWakeLock();
    startLoop();
    setMode('setup');
    if (opts.resume) showHint('저장된 자리를 불러왔어요. 위치가 다르면 "위치 맞추기"를 눌러 주세요.', 0);
  } catch (err) {
    showError(err);
  }
}

// ───────────────────────── 분석 루프 ─────────────────────────

function startLoop() {
  if (state.loopRunning) return;
  state.loopRunning = true;
  requestAnimationFrame(tick);
}

function tick(now) {
  requestAnimationFrame(tick);
  const v = els.video;
  if (v.readyState >= 2 && v.videoWidth && state.detectors && !state.busy) {
    try {
      process(now);
    } catch (err) {
      console.error(err);
    }
  }
  draw(now);
}

function process(now) {
  const v = els.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  const s = state.settings;

  if (state.mode === 'counting') {
    const interval = 1000 / s.fps;
    if (now - state.lastInferAt < interval) return;
    const dt = now - state.lastInferAt;
    state.lastInferAt = now;
    const t0 = performance.now();

    const rawCups =
      s.cupPrecision === CUP_MODE_SEATS || !CUP_GRIDS[s.cupPrecision]
        ? state.detectors.detectCupsInZones(v, W, H, seatZonesPx(H))
        : state.detectors.detectCups(v, W, H, CUP_GRIDS[s.cupPrecision]);
    const cups = rawCups.map((b) => toUnits(b, H));
    state.cupDets = cups;
    const res = state.counter.updateCups(cups, now);
    state.tracks = res.tracks;
    for (const ev of res.events) onAutoCount(ev);

    if (now - state.lastFaceAt >= s.faceIntervalMs) {
      state.lastFaceAt = now;
      state.liveFaces = detectFacesUnits(FACE_GRIDS.periodic);
      state.counter.updateFaces(state.liveFaces, now);
      // '자리 비움' 상태가 바뀐 경우에만 점수판을 다시 그림 (+/− 누르는 중에 버튼이 바뀌지 않게)
      const sig = state.counter.seats.map((st) => (state.counter.isPresent(st, now) ? 1 : 0)).join('');
      if (sig !== state.presenceSig) {
        state.presenceSig = sig;
        renderScoreboard(now);
      }
    }

    state.inferMs = performance.now() - t0;
    if (dt < 5000) state.measuredFps = state.measuredFps * 0.8 + (1000 / dt) * 0.2;
    updateStatus();
  } else if (state.mode === 'setup') {
    // 얼굴 미리보기 (등록 전에 누가 잡히는지 보여주기)
    if (now - state.lastFaceAt < 600) return;
    state.lastFaceAt = now;
    state.liveFaces = detectFacesUnits(FACE_GRIDS.periodic);
  }
}

// ───────────────────────── 카운트 처리 ─────────────────────────

function onAutoCount(ev) {
  const seat = state.counter.getSeat(ev.seatId);
  if (!seat) return;
  state.flashUntil.set(seat.id, performance.now() + 1200);
  const thumb = captureThumb(ev.box, seat);
  if (thumb) state.thumbs.set(ev.id, thumb);
  toast(`${seat.name} +1잔 🍶 (${seat.count}잔째)`, seat.color);
  feedback();
  afterCountChange();
  setTimeout(() => renderScoreboard(), 1300);
}

function adjustSeat(seatId, delta) {
  const ev = state.counter.adjust(seatId, delta);
  if (!ev) return;
  if (delta > 0) state.flashUntil.set(seatId, performance.now() + 600);
  afterCountChange();
  setTimeout(() => renderScoreboard(), 700);
}

function afterCountChange() {
  persist();
  renderScoreboard();
  renderSeatList();
  if (state.openPanel === 'log') renderLog();
}

function feedback() {
  if (state.settings.vibrate) navigator.vibrate?.(120);
  if (!state.settings.sound || !state.audio) return;
  try {
    const ctx = state.audio;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.exponentialRampToValueAtTime(1320, t + 0.12);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.3);
  } catch {
    /* 소리 재생 실패는 무시 */
  }
}

function seatFaceBox(seat) {
  return { x: seat.cx - seat.fw / 2, y: seat.cy - seat.fh / 2, w: seat.fw, h: seat.fh };
}

/** 카운트된 순간의 잔과 얼굴 주변을 작은 인증샷으로 남깁니다(메모리에만, 서버 전송 없음). */
function captureThumb(box, seat) {
  try {
    const v = els.video;
    const W = v.videoWidth;
    const H = v.videoHeight;
    const f = seatFaceBox(seat);
    let x1 = Math.min(box.x, f.x) * H;
    let y1 = Math.min(box.y, f.y) * H;
    let x2 = Math.max(box.x + box.w, f.x + f.w) * H;
    let y2 = Math.max(box.y + box.h, f.y + f.h) * H;
    const pad = Math.max(x2 - x1, y2 - y1) * 0.15;
    x1 -= pad; y1 -= pad; x2 += pad; y2 += pad;
    const side = Math.min(Math.max(x2 - x1, y2 - y1), W, H);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const sx = Math.min(Math.max(0, cx - side / 2), W - side);
    const sy = Math.min(Math.max(0, cy - side / 2), H - side);
    const size = 160;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d');
    if (state.mirrored) {
      ctx.translate(size, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, sx, sy, side, side, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.75);
  } catch {
    return null;
  }
}

// ───────────────────────── 그리기 ─────────────────────────

function view() {
  const W = els.video.videoWidth || 1280;
  const H = els.video.videoHeight || 720;
  const cw = els.overlay.clientWidth;
  const ch = els.overlay.clientHeight;
  const s = Math.min(cw / W, ch / H);
  return { W, H, s, ox: (cw - W * s) / 2, oy: (ch - H * s) / 2, cw, ch };
}

function boxToScreen(b, v) {
  let x = b.x * v.H;
  const y = b.y * v.H;
  const w = b.w * v.H;
  const h = b.h * v.H;
  if (state.mirrored) x = v.W - x - w;
  return { x: v.ox + x * v.s, y: v.oy + y * v.s, w: w * v.s, h: h * v.s };
}

function pointToScreen(ux, uy, v) {
  let x = ux * v.H;
  if (state.mirrored) x = v.W - x;
  return { x: v.ox + x * v.s, y: v.oy + uy * v.H * v.s };
}

function screenToUnits(sx, sy, v) {
  let px = (sx - v.ox) / v.s;
  const py = (sy - v.oy) / v.s;
  if (state.mirrored) px = v.W - px;
  return { x: px / v.H, y: py / v.H };
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function hexToRgba(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function drawLabel(ctx, text, x, y, color, { fg = '#111', size = 14 } = {}) {
  ctx.font = `800 ${size}px -apple-system, 'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif`;
  const w = ctx.measureText(text).width + 14;
  const h = size + 10;
  const lx = Math.max(2, Math.min(x - w / 2, ctx.canvas.clientWidth - w - 2));
  const ly = Math.max(2, y - h);
  ctx.fillStyle = color;
  roundRect(ctx, lx, ly, w, h, h / 2);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, lx + 7, ly + h / 2 + 1);
}

function draw(now) {
  const canvas = els.overlay;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = canvas.clientWidth;
  const ch = canvas.clientHeight;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  if (!els.video.videoWidth || (state.mode !== 'setup' && state.mode !== 'counting')) return;

  const v = view();
  const debug = state.settings.debug;

  // 인식된 얼굴(자리 등록 중이거나 조정용 표시일 때)
  if (state.mode === 'setup' || debug) {
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.setLineDash([5, 4]);
    for (const f of state.liveFaces) {
      const r = boxToScreen(f, v);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
    ctx.setLineDash([]);
  }

  // 자리
  state.counter.seats.forEach((seat, i) => {
    const r = boxToScreen(seatFaceBox(seat), v);
    const present = state.mode === 'setup' || state.counter.isPresent(seat, now);
    const flashing = (state.flashUntil.get(seat.id) ?? 0) > now;
    const selected = state.mode === 'setup' && seat.id === state.selectedSeatId;
    ctx.lineWidth = flashing || selected ? 5 : 3;
    ctx.strokeStyle = seat.color;
    ctx.setLineDash(present ? [] : [7, 6]);
    roundRect(ctx, r.x, r.y, r.w, r.h, 10);
    ctx.stroke();
    ctx.setLineDash([]);
    if (flashing) {
      ctx.fillStyle = hexToRgba(seat.color, 0.3);
      ctx.fill();
    }
    const label =
      state.mode === 'setup'
        ? `${i + 1}. ${seat.name}`
        : `${seat.name} ${seat.count}잔${present ? '' : ' · 자리 비움'}`;
    drawLabel(ctx, label, r.x + r.w / 2, r.y - 4, seat.color);

    if (debug && state.mode === 'counting') {
      // 들어 올림 판정선(이 선보다 위로 들면 인증 대상)과 자리 범위
      const o = state.counter.options;
      const lineY = pointToScreen(seat.cx, seat.cy + seat.fh * o.raiseLimit, v).y;
      const reachPx = seat.fw * o.reach * v.H * v.s;
      const c = pointToScreen(seat.cx, seat.cy, v);
      ctx.strokeStyle = hexToRgba(seat.color, 0.7);
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(c.x - reachPx * 0.6, lineY);
      ctx.lineTo(c.x + reachPx * 0.6, lineY);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(c.x, c.y, reachPx, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  });

  if (state.mode !== 'counting') return;

  // 조정용: 잔을 찾는 구역과 잔 인식 원본 결과
  if (debug) {
    if (state.settings.cupPrecision === CUP_MODE_SEATS) {
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 6]);
      for (const seat of state.counter.seats) {
        const r = boxToScreen(state.counter.showZone(seat), v);
        ctx.strokeStyle = hexToRgba(seat.color, 0.6);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      }
      ctx.setLineDash([]);
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#ffd43b';
    ctx.fillStyle = '#ffd43b';
    ctx.font = '11px sans-serif';
    for (const d of state.cupDets) {
      const r = boxToScreen(d, v);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.fillText(`${d.label} ${(d.score * 100).toFixed(0)}%`, r.x, r.y + r.h + 11);
    }
  }

  // 잔 추적 상태
  const STATE_KO = { idle: '범위 밖', low: '테이블', mouth: '마시는 중', moving: '움직임', holding: '인증 중', counted: '완료', cooldown: '대기' };
  for (const t of state.tracks) {
    const r = boxToScreen(t.box, v);
    const seat = t.seatId ? state.counter.getSeat(t.seatId) : null;
    const active = t.state === 'holding' || t.state === 'counted' || t.state === 'cooldown';
    if (!active) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      roundRect(ctx, r.x, r.y, r.w, r.h, 6);
      ctx.stroke();
      if (debug) {
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.font = '11px sans-serif';
        ctx.fillText(STATE_KO[t.state] ?? t.state, r.x, r.y - 3);
      }
      continue;
    }
    const color = seat?.color ?? '#ffffff';
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    // 최근 분석에서 안 보인 잔(잠깐 끊김)은 흐리게
    ctx.globalAlpha = t.stale ? 0.35 : 1;
    if (seat) {
      const p = pointToScreen(seat.cx, seat.cy + seat.fh / 2, v);
      ctx.strokeStyle = hexToRgba(color, 0.8);
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    const rad = Math.max(r.w, r.h) / 2 + 10;
    ctx.lineWidth = 7;
    ctx.strokeStyle = 'rgba(0,0,0,0.45)';
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = t.state === 'counted' ? '#69db7c' : t.state === 'cooldown' ? '#adb5bd' : color;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * t.progress);
    ctx.stroke();
    if (t.state === 'counted') drawLabel(ctx, '✓ +1', cx, cy - rad - 4, '#69db7c');
    else if (t.state === 'cooldown') drawLabel(ctx, '이미 셌어요', cx, cy - rad - 4, '#adb5bd');
    ctx.globalAlpha = 1;
  }
}

// ───────────────────────── 점수판 / 목록 ─────────────────────────

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderScoreboard(now = performance.now()) {
  const sb = els.scoreboard;
  sb.replaceChildren();
  for (const seat of state.counter.seats) {
    const chip = el('div', 'chip');
    chip.style.setProperty('--seat', seat.color);
    const present = state.counter.isPresent(seat, now);
    if (!present) chip.classList.add('away');
    if ((state.flashUntil.get(seat.id) ?? 0) > now) chip.classList.add('flash');
    const nameWrap = el('div');
    nameWrap.appendChild(el('div', 'name', seat.name));
    if (!present) nameWrap.appendChild(el('div', 'away-tag', '자리 비움'));
    const minus = el('button', '', '−');
    minus.title = `${seat.name} 1잔 빼기`;
    minus.addEventListener('click', () => adjustSeat(seat.id, -1));
    const plus = el('button', '', '+');
    plus.title = `${seat.name} 1잔 더하기`;
    plus.addEventListener('click', () => adjustSeat(seat.id, +1));
    chip.append(nameWrap, el('span', 'count', String(seat.count)), minus, plus);
    sb.appendChild(chip);
  }
  els.total.textContent = `총 ${state.counter.total()}잔`;
}

function selectSeat(id, focus = false) {
  state.selectedSeatId = id;
  for (const li of els.seatList.children) li.classList.toggle('selected', li.dataset.id === id);
  if (focus) {
    const input = els.seatList.querySelector(`li[data-id="${id}"] input`);
    input?.focus();
    input?.select();
  }
}

function renderSeatList() {
  const seats = state.counter.seats;
  els.seatList.replaceChildren();
  seats.forEach((seat, i) => {
    const li = el('li', 'seat-item');
    li.dataset.id = seat.id;
    li.style.setProperty('--seat', seat.color);
    if (seat.id === state.selectedSeatId) li.classList.add('selected');
    const input = el('input');
    input.type = 'text';
    input.maxLength = 12;
    input.enterKeyHint = 'done';
    input.value = seat.name;
    input.setAttribute('aria-label', `${i + 1}번 자리 이름`);
    input.addEventListener('input', () => {
      state.counter.renameSeat(seat.id, input.value.trim() || `동료 ${i + 1}`);
      persist();
      renderScoreboard();
    });
    input.addEventListener('focus', () => selectSeat(seat.id));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
    });
    const del = el('button', 'ghost', '✕');
    del.title = '자리 삭제';
    del.addEventListener('click', () => {
      if (seat.count > 0 && !confirm(`${seat.name} 자리를 지울까요? (${seat.count}잔 기록도 함께 사라져요)`)) return;
      state.counter.removeSeat(seat.id);
      persist();
      renderSeatList();
      renderScoreboard();
    });
    li.append(el('span', 'dot', String(i + 1)), input, el('span', 'meta', `${seat.count}잔`), del);
    els.seatList.appendChild(li);
  });
  const has = seats.length > 0;
  els.btnSetupDone.disabled = !has;
  els.btnRecalibrate.hidden = !has;
  els.btnClearSeats.hidden = !has;
  els.btnDetect.textContent = has ? '📸 얼굴 다시 인식 (추가)' : '📸 얼굴 인식';
}

function seatName(ev) {
  return state.counter.getSeat(ev.seatId)?.name ?? ev.seatName;
}

function timeText(ms) {
  return new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

function renderLog() {
  els.summary.replaceChildren();
  for (const seat of state.counter.seats) {
    const name = el('span', '', seat.name);
    name.style.color = seat.color;
    els.summary.append(name, el('span', 'n', `${seat.count}잔`));
  }
  els.summary.append(el('span', 'total-row', '합계'), el('span', 'n total-row', `${state.counter.total()}잔`));

  els.logList.replaceChildren();
  const events = [...state.counter.events].reverse();
  if (!events.length) els.logList.appendChild(el('li', 'small muted', '아직 기록이 없어요.'));
  for (const ev of events) {
    const li = el('li', 'log-item');
    if (ev.cancelled) li.classList.add('cancelled');
    const thumb = state.thumbs.get(ev.id);
    if (thumb) {
      const img = el('img');
      img.src = thumb;
      img.alt = `${seatName(ev)} 인증샷`;
      li.appendChild(img);
    } else {
      li.appendChild(el('div', 'noimg', ev.type === 'manual' ? '✋' : '🍶'));
    }
    const info = el('div', 'info');
    const sign = ev.delta > 0 ? '+' : '';
    info.append(
      el('div', 'what', `${seatName(ev)} ${sign}${ev.delta}잔${ev.type === 'manual' ? ' (직접)' : ''}`),
      el('div', 'when', timeText(ev.at) + (ev.cancelled ? ' · 취소됨' : '')),
    );
    li.appendChild(info);
    if (!ev.cancelled) {
      const undo = el('button', '', '취소');
      undo.addEventListener('click', () => {
        if (state.counter.undoEvent(ev.id)) afterCountChange();
      });
      li.appendChild(undo);
    }
    els.logList.appendChild(li);
  }
}

function summaryText() {
  const date = new Date().toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
  const lines = [`🍶 잔 카운터 기록 (${date})`];
  for (const seat of state.counter.seats) lines.push(`${seat.name}: ${seat.count}잔`);
  lines.push(`합계: ${state.counter.total()}잔`);
  return lines.join('\n');
}

async function shareSummary() {
  const text = summaryText();
  if (navigator.share) {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('기록을 복사했어요');
  } catch {
    window.prompt('아래 내용을 복사해서 공유하세요', text);
  }
}

// ───────────────────────── 자리 등록 ─────────────────────────

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

async function withButtonBusy(btn, text, fn) {
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = text;
  state.busy = true;
  await nextFrame();
  try {
    await fn();
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function onDetectFaces() {
  if (!state.detectors || !els.video.videoWidth) return;
  await withButtonBusy(els.btnDetect, '인식 중…', () => {
    const faces = detectFacesUnits(FACE_GRIDS.register, 0.45);
    state.liveFaces = faces;
    if (!faces.length) {
      toast('얼굴을 못 찾았어요 😥');
      showHint('밝은 곳에서 모두 카메라를 봐 주세요. 그래도 안 되면 화면에서 얼굴을 탭해 직접 추가할 수 있어요.', 0);
      return;
    }
    const now = performance.now();
    if (!state.counter.seats.length) {
      state.counter.registerFaces(faces, now);
      toast(`${faces.length}명을 찾았어요!`);
      showHint('목록에서 이름을 적어 주세요. 놓친 사람은 화면에서 얼굴을 탭하면 추가돼요.', 0);
    } else {
      const { moved, added } = state.counter.mergeFaces(faces, now);
      toast(added.length ? `${added.length}명 추가했어요` : '새로 찾은 사람이 없어요');
      if (moved) showHint(`${moved}명의 자리 위치를 갱신했어요.`, 4000);
    }
  });
  persist();
  renderSeatList();
  renderScoreboard();
}

async function onRecalibrate() {
  if (!state.detectors || !els.video.videoWidth) return;
  await withButtonBusy(els.btnRecalibrate, '맞추는 중…', () => {
    const faces = detectFacesUnits(FACE_GRIDS.register, 0.45);
    state.liveFaces = faces;
    const { moved } = state.counter.recalibrate(faces, performance.now());
    const missing = state.counter.seats.length - moved;
    toast(`${moved}명 위치를 맞췄어요`);
    if (missing > 0) showHint(`${missing}명은 얼굴이 안 보여서 이전 위치를 그대로 써요.`, 5000);
  });
  persist();
  renderSeatList();
}

function medianFaceWidth() {
  const ws = (state.counter.seats.length ? state.counter.seats.map((s) => s.fw) : state.liveFaces.map((f) => f.w))
    .slice()
    .sort((a, b) => a - b);
  return ws.length ? ws[Math.floor(ws.length / 2)] : 0.12;
}

function onOverlayTap(e) {
  if (state.mode !== 'setup' || !els.video.videoWidth) return;
  const rect = els.overlay.getBoundingClientRect();
  const v = view();
  const p = screenToUnits(e.clientX - rect.left, e.clientY - rect.top, v);
  if (p.x < 0 || p.y < 0 || p.x > v.W / v.H || p.y > 1) return;

  const hit = state.counter.seats.find(
    (s) => Math.abs(p.x - s.cx) <= s.fw * 0.7 && Math.abs(p.y - s.cy) <= s.fh * 0.7,
  );
  if (hit) {
    selectSeat(hit.id, true);
    return;
  }
  const face = state.liveFaces.find((f) => p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h);
  let geom;
  if (face) {
    geom = { cx: face.x + face.w / 2, cy: face.y + face.h / 2, fw: face.w, fh: face.h };
  } else {
    const fw = medianFaceWidth();
    geom = { cx: p.x, cy: p.y, fw, fh: fw * 1.2 };
  }
  const seat = state.counter.addSeat(geom);
  seat.lastSeenAt = performance.now();
  persist();
  renderSeatList();
  renderScoreboard();
  selectSeat(seat.id, true);
}

// ───────────────────────── 설정 ─────────────────────────

function formatSetting(key, val) {
  switch (key) {
    case 'holdMs': return `${(val / 1000).toFixed(1)}초`;
    case 'cooldownMs': return `${Math.round(val / 1000)}초`;
    case 'minCupScore': return `${Math.round(val * 100)}%`;
    case 'raiseLimit': return `×${Number(val).toFixed(1)}`;
    case 'reach': return `×${Number(val).toFixed(1)}`;
    case 'fps': return `${val}회`;
    default: return String(val);
  }
}

function syncSettingInputs() {
  for (const input of document.querySelectorAll('[data-setting]')) {
    const val = state.settings[input.dataset.setting];
    if (input.type === 'checkbox') input.checked = !!val;
    else input.value = String(val);
  }
  for (const out of document.querySelectorAll('output[data-for]')) {
    out.textContent = formatSetting(out.dataset.for, state.settings[out.dataset.for]);
  }
}

function bindSettings() {
  for (const input of document.querySelectorAll('[data-setting]')) {
    const key = input.dataset.setting;
    const evName = input.type === 'range' ? 'input' : 'change';
    input.addEventListener(evName, () => {
      const val =
        input.type === 'checkbox' ? input.checked : input.type === 'range' ? Number(input.value) : input.value;
      state.settings[key] = val;
      saveSettings();
      syncSettingInputs();
      if (COUNTER_KEYS.includes(key)) state.counter.setOptions({ [key]: val });
      if (key === 'objectModel') reloadDetectors();
    });
  }
  syncSettingInputs();
}

async function switchCamera() {
  if (state.source !== 'camera') {
    toast('영상 파일 모드에서는 카메라를 바꿀 수 없어요');
    return;
  }
  state.busy = true;
  const prev = state.facing;
  try {
    await startCamera(prev === 'user' ? 'environment' : 'user');
    state.openPanel = null;
    setMode('setup');
    showHint('카메라를 바꿨어요. "위치 맞추기"로 자리를 다시 잡아 주세요.', 0);
  } catch (err) {
    toast(err?.message ?? '카메라를 바꾸지 못했어요');
    // 원래 카메라로 되돌림
    try {
      await startCamera(prev);
    } catch (err2) {
      showError(err2);
    }
  } finally {
    state.busy = false;
  }
}

function newSession() {
  if (!confirm('지금까지의 자리와 기록을 모두 지우고 새로 시작할까요?')) return;
  state.counter = new DrinkCounter(counterOptions(state.settings));
  state.thumbs.clear();
  state.selectedSeatId = null;
  clearSession();
  state.openPanel = null;
  if (state.mode === 'counting' || state.mode === 'setup') setMode('setup');
  else syncPanels();
}

// ───────────────────────── 이벤트 연결 ─────────────────────────

function bindUI() {
  $('#btn-start-front').addEventListener('click', () => confirmFresh() && start('camera', { facing: 'user' }));
  $('#btn-start-back').addEventListener('click', () => confirmFresh() && start('camera', { facing: 'environment' }));
  $('#file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file && confirmFresh()) start('file', { url: URL.createObjectURL(file) });
    e.target.value = '';
  });
  els.btnResume.addEventListener('click', () => {
    const saved = loadSession();
    if (saved) start('camera', { facing: saved.facing ?? 'user', resume: saved });
  });
  $('#btn-error-back').addEventListener('click', () => {
    setMode('intro');
    refreshResumeButton();
  });

  $('#btn-seats').addEventListener('click', () => {
    state.openPanel = null;
    if (state.mode === 'counting') setMode('setup');
    else syncPanels();
  });
  $('#btn-log').addEventListener('click', () => togglePanel('log'));
  $('#btn-settings').addEventListener('click', () => togglePanel('settings'));
  for (const btn of document.querySelectorAll('[data-close]')) {
    btn.addEventListener('click', () => {
      state.openPanel = null;
      syncPanels();
    });
  }

  els.btnDetect.addEventListener('click', onDetectFaces);
  els.btnRecalibrate.addEventListener('click', onRecalibrate);
  els.btnClearSeats.addEventListener('click', () => {
    if (!confirm('등록한 자리와 기록을 모두 지울까요?')) return;
    state.counter = new DrinkCounter(counterOptions(state.settings));
    state.thumbs.clear();
    persist();
    renderSeatList();
    renderScoreboard();
  });
  els.btnSetupDone.addEventListener('click', () => {
    document.activeElement?.blur?.();
    persist();
    setMode('counting');
  });
  els.overlay.addEventListener('click', onOverlayTap);

  $('#btn-share').addEventListener('click', shareSummary);
  $('#btn-switch-camera').addEventListener('click', switchCamera);
  $('#btn-reset-settings').addEventListener('click', () => {
    const model = state.settings.objectModel;
    state.settings = { ...DEFAULT_SETTINGS };
    saveSettings();
    syncSettingInputs();
    state.counter.setOptions(counterOptions(state.settings));
    if (model !== state.settings.objectModel) reloadDetectors();
    toast('설정을 초기화했어요');
  });
  $('#btn-new-session').addEventListener('click', newSession);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (state.mode === 'setup' || state.mode === 'counting')) {
      requestWakeLock();
    }
  });
}

function confirmFresh() {
  const saved = loadSession();
  const total = saved?.counter?.seats?.reduce((n, s) => n + (s.count || 0), 0) ?? 0;
  if (total > 0) return confirm(`저장된 기록(총 ${total}잔)이 있어요. 지우고 새로 시작할까요?\n이어서 하려면 "이어서 하기"를 눌러 주세요.`);
  return true;
}

function refreshResumeButton() {
  const saved = loadSession();
  if (!saved) {
    els.btnResume.hidden = true;
    return;
  }
  const seats = saved.counter.seats;
  const total = seats.reduce((n, s) => n + (s.count || 0), 0);
  els.btnResume.hidden = false;
  els.btnResume.innerHTML = '';
  els.btnResume.append(
    document.createTextNode('이어서 하기'),
    el('small', '', `${seats.length}명 · 총 ${total}잔 · ${timeText(saved.savedAt)} 저장`),
  );
}

// ───────────────────────── 초기화 ─────────────────────────

bindUI();
bindSettings();
refreshResumeButton();
setMode('intro');

// 주소에 ?video=영상주소 를 붙이면 바로 그 영상으로 시험해 볼 수 있어요.
const params = new URLSearchParams(location.search);
if (params.get('video')) start('file', { url: params.get('video') });

// 자동 테스트·디버깅용
window.drinkcam = {
  get state() {
    return state;
  },
  get counter() {
    return state.counter;
  },
};
