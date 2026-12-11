// 화면·카메라·AI·카운트 로직을 연결하는 메인 스크립트.

import { DrinkCounter, DRINKS, SOJU_GLASSES_PER_BOTTLE } from './counter.js';
import { loadDetectors } from './detector.js';
import { CUP_GRIDS, CUP_MODE_SEATS, FACE_GRIDS, DEFAULT_SETTINGS } from './config.js';
import { MotionMeter, toGray } from './motion.js';
import { countPhrase, lensInfo, lensName, orderLenses, pickWidest, savedLens, widestZoom } from './cameras.js';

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
  result: $('#screen-result'),
  resultMeta: $('#result-meta'),
  resultTotal: $('#result-total'),
  resultList: $('#result-list'),
  paused: $('#screen-paused'),
  pausedText: $('#paused-text'),
  panelSetup: $('#panel-setup'),
  panelLog: $('#panel-log'),
  panelSettings: $('#panel-settings'),
  panelSeat: $('#panel-seat'),
  seatTitle: $('#seat-title'),
  seatCounters: $('#seat-counters'),
  seatLog: $('#seat-log'),
  btnFullscreen: $('#btn-fullscreen'),
  fullscreenRow: $('#fullscreen-row'),
  iosTip: $('#ios-tip'),
  seatList: $('#seat-list'),
  logList: $('#log-list'),
  summary: $('#summary'),
  engineInfo: $('#engine-info'),
  btnResume: $('#btn-resume'),
  btnDetect: $('#btn-detect'),
  btnRecalibrate: $('#btn-recalibrate'),
  btnClearSeats: $('#btn-clear-seats'),
  btnSetupDone: $('#btn-setup-done'),
  lensBox: $('#lens-box'),
  lensSelect: $('#lens-select'),
  lensSummary: $('#lens-summary'),
  zoomRow: $('#zoom-row'),
  zoomRange: $('#zoom-range'),
  zoomOut: $('#zoom-out'),
};

const SETTINGS_KEY = 'drinkcam.settings.v1';
const SESSION_KEY = 'drinkcam.session.v1';
const LENS_KEY = 'drinkcam.lens.v1'; // 고른 렌즈 { user: deviceId, environment: deviceId }
const COUNTER_KEYS = [
  'holdMs', 'cooldownMs', 'minCupScore', 'raiseLimit', 'reach', 'ignoreAtMouth', 'drinkMode', 'beerSizeRatio', 'requireFace',
  'maxYaw',
];
// 저장된 설정의 형식 버전. 기본값이 바뀌었을 때, 사용자가 손대지 않은(예전 기본값 그대로인) 값만 새 기본값으로 바꿔요.
const SETTINGS_VERSION = 2;
const DRINK_KEYS = Object.keys(DRINKS); // ['soju', 'beer']

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    if ((saved.version ?? 1) < 2 && saved.holdMs === 800) delete saved.holdMs; // 기본값 0.8초 → 0.5초
    return { ...DEFAULT_SETTINGS, ...saved, version: SETTINGS_VERSION };
  } catch {
    return { ...DEFAULT_SETTINGS, version: SETTINGS_VERSION };
  }
}

function counterOptions(settings) {
  return Object.fromEntries(COUNTER_KEYS.map((k) => [k, settings[k]]));
}

const state = {
  mode: 'intro', // intro | loading | setup | counting | paused(카메라 꺼짐) | result(끝냄) | error
  source: null, // camera | file
  facing: 'user',
  mirrored: false,
  stream: null,
  cameraId: null, // 지금 쓰는 카메라(렌즈)의 deviceId
  cameraLabel: '',
  detectors: null,
  settings: loadSettings(),
  counter: null,
  thumbs: new Map(), // eventId → 인증샷(dataURL). 메모리에만 보관
  liveFaces: [], // 최근 얼굴 인식 결과 (단위 좌표)
  cupDets: [], // 최근 잔 인식 결과 (단위 좌표, 조정용 표시)
  tracks: [], // 최근 잔 추적 상태
  flashUntil: new Map(),
  selectedSeatId: null,
  openPanel: null, // log | settings | seat | null
  panelSeatId: null, // 한 사람 기록 패널에 보여줄 자리
  fit: 'contain', // 영상 맞춤 방식: contain(전체 보이기) | cover(꽉 채우기)
  videoDims: null, // 마지막으로 본 영상 크기 (화면 방향 바뀜 감지용)
  reorient: null, // 화면 방향이 바뀌어 자리를 다시 맞추는 중이면 { since, tries, lastTry }
  reorderNeeded: false, // 방향 전환 후 자동으로 못 맞춘 경우: '위치 맞추기'를 순서 기준으로
  loopRunning: false,
  busy: false,
  lastInferAt: 0,
  nextInferAt: 0, // 다음 분석을 시작해도 되는 시각 (scheduleNext 참고)
  quietUntil: 0, // 화면을 만지거나 입력하는 중이면 이 시각까지 분석을 쉼
  faceJobs: {}, // 여러 프레임에 나눠 진행 중인 얼굴 인식 (stepFaceJob 참고)
  countJob: null, // 여러 프레임에 나눠 진행 중인 카운트용 분석 (startCountJob 참고)
  lastFaceAt: 0,
  inferMs: 0,
  measuredFps: 0,
  wakeLock: null,
  audio: null,
  speechUnlocked: false,
  hintTimer: 0,
  startedAt: null, // 술자리 시작 시각 (Date.now())
  endedAt: null, // 끝내기를 누른 시각
  motion: null, // 카메라 움직임 감지 (sampleMotion 참고)
  motionEpisodes: 0, // 폰이 움직인 횟수 (자동 테스트·조정용)
  camMoving: false, // 폰이 움직이는 중이면 잔을 세지 않음
  motionBase: null, // 움직이기 전 자리 위치
  motionAcc: null, // 움직이는 동안 화면이 밀린 거리 합계 { dx, dy, reliable } (단위 좌표)
  realign: null, // 폰이 움직인 뒤(또는 카메라를 다시 켠 뒤) 자리를 다시 맞추는 중이면 { base, dx, dy, reliable, tries }
  lastFrameAt: 0, // 카메라 영상이 마지막으로 들어온 시각 (멈춤 감지)
  lastVideoTime: -1,
  frameCbPending: false,
  recovering: false, // 꺼진 카메라를 다시 켜는 중
  restartOnVisible: false, // 화면이 꺼진 동안 카메라가 꺼짐 → 다시 보이면 자동으로 켬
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
      JSON.stringify({
        savedAt: Date.now(),
        facing: state.facing,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        counter: state.counter.toJSON(),
      }),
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
  state.faceJobs = {};
  state.countJob = null;
  document.body.dataset.mode = mode;
  els.intro.hidden = mode !== 'intro';
  els.loading.hidden = mode !== 'loading';
  els.error.hidden = mode !== 'error';
  els.result.hidden = mode !== 'result';
  els.paused.hidden = mode !== 'paused';
  state.motion?.meter.reset();
  state.camMoving = false;
  if (mode !== 'counting') state.realign = null;
  if (mode !== 'counting') {
    state.tracks = [];
    state.cupDets = [];
    state.counter.tracks = [];
  }
  state.lastFaceAt = 0;
  if (mode === 'counting') {
    state.counter.startCounting(performance.now());
    state.startedAt ??= Date.now();
    state.endedAt = null;
  }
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
  els.panelSeat.hidden = p !== 'seat';
  els.panelSetup.hidden = !(state.mode === 'setup' && !p);
  const live = state.mode === 'setup' || state.mode === 'counting';
  document.body.classList.toggle('panel-open', live && (!!p || state.mode === 'setup'));
  for (const chip of els.scoreboard.children) chip.classList.toggle('selected', p === 'seat' && chip.dataset.id === state.panelSeatId);
}

function togglePanel(name) {
  state.openPanel = state.openPanel === name ? null : name;
  if (state.openPanel === 'log') renderLog();
  syncPanels();
}

function openSeatPanel(seatId) {
  if (state.openPanel === 'seat' && state.panelSeatId === seatId) {
    state.openPanel = null;
  } else {
    state.openPanel = 'seat';
    state.panelSeatId = seatId;
    renderSeatPanel();
  }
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
    const turned = state.counter.seats.some((st) => st.turned);
    const sec = `${(state.settings.holdMs / 1000).toFixed(1)}초`;
    const look = state.settings.requireFace ? '카메라를 보면서 ' : '';
    showHint(
      turned
        ? `${look}빈 잔을 가슴~어깨 높이로 ${sec}간 · 등진 사람은 뒤돌아서 🍶🍺`
        : `다 마신 빈 잔을 ${look}가슴~어깨 높이로 ${sec}간 들어 주세요 🍶🍺`,
    );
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
  else if (state.mode === 'counting' && state.camMoving) text = '📱 폰 움직임 · 세기 멈춤';
  else if (state.mode === 'counting' && state.realign) text = '자리 다시 맞추는 중';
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
  state.frameCbPending = false;
  state.videoDims = null;
  state.reorient = null;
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
  state.videoDims ??= { W: v.videoWidth, H: v.videoHeight };
}

function loadLens() {
  try {
    return JSON.parse(localStorage.getItem(LENS_KEY) || '{}') ?? {};
  } catch {
    return {};
  }
}

/** 고른 렌즈를 { id, label }로 기억. 아이폰은 다시 열 때 deviceId가 바뀔 수 있어서 이름으로도 찾음 */
function saveLens(facing, device) {
  try {
    const lens = loadLens();
    if (device?.id) lens[facing] = { id: device.id, label: device.label ?? '' };
    else delete lens[facing];
    localStorage.setItem(LENS_KEY, JSON.stringify(lens));
  } catch {
    /* 저장 못 하면 다음에 기본 렌즈로 */
  }
}

function cameraError(err) {
  if (err?.name === 'NotAllowedError') {
    return new Error('카메라 권한이 거부됐어요. 브라우저 설정에서 이 사이트의 카메라를 허용한 뒤 다시 시도해 주세요.');
  }
  if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') {
    return new Error('사용할 수 있는 카메라를 찾지 못했어요.');
  }
  if (err?.name === 'NotReadableError') {
    return new Error('다른 앱이 카메라를 쓰고 있어요. 그 앱을 닫고 다시 시도해 주세요.');
  }
  return err;
}

/**
 * 카메라를 켬. deviceId를 주면 그 렌즈, 아니면 전에 고른 렌즈(없으면 facing 방향 기본 렌즈).
 * 후면은 작은 소주잔까지 잡도록 1080p로 받습니다(초광각은 같은 잔이 더 작게 찍혀서).
 * @param {'user'|'environment'} facing
 * @param {{ deviceId?: string|null }} [opts]
 */
async function startCamera(facing, { deviceId } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('이 브라우저에서는 카메라를 쓸 수 없어요. https:// 주소로 열었는지 확인해 주세요.');
  }
  setLoading('카메라 켜는 중…');
  // 많은 안드로이드 폰은 카메라 두 개를 동시에 열지 못하므로, 새로 열기 전에 기존 카메라를 먼저 끔
  stopSource();
  const chosen = deviceId ?? savedLens(loadLens()[facing])?.id ?? null;
  const constraints = (id) => {
    const hd = facing === 'environment';
    const video = {
      width: { ideal: hd ? 1920 : 1280 },
      height: { ideal: hd ? 1080 : 720 },
      frameRate: { ideal: 30 },
    };
    if (id) video.deviceId = { exact: id };
    else video.facingMode = { ideal: facing };
    return { audio: false, video };
  };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(constraints(chosen));
  } catch (err) {
    // 전에 고른 렌즈를 못 열면(deviceId가 바뀜 등) 일단 기본 렌즈로 열고, preferLens()가 이름으로 다시 찾음
    if (!chosen || !['OverconstrainedError', 'NotFoundError', 'NotReadableError'].includes(err?.name)) throw cameraError(err);
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints(null));
    } catch (err2) {
      throw cameraError(err2);
    }
  }
  state.stream = stream;
  state.source = 'camera';
  // 화면을 끄거나 다른 앱으로 가는 등으로 카메라가 꺼지면 알아차리고 다시 켜거나 안내
  const track = stream.getVideoTracks()[0];
  track?.addEventListener('ended', () => {
    if (state.stream === stream) onCameraLost();
  });
  state.lastFrameAt = performance.now();
  state.frameCbPending = false;
  const settings = track?.getSettings?.() ?? {};
  state.cameraId = settings.deviceId ?? null;
  state.cameraLabel = track?.label ?? '';
  const actual = settings.facingMode || lensInfo(state.cameraLabel).facing || facing;
  state.facing = actual === 'user' ? 'user' : 'environment';
  state.mirrored = state.facing === 'user';
  // 줌을 1보다 작게(0.5× 등) 할 수 있는 카메라면 가장 넓게
  const zoom = widestZoom(track?.getCapabilities?.(), settings.zoom);
  if (zoom != null) await track.applyConstraints({ advanced: [{ zoom }] }).catch(() => {});
  els.video.srcObject = stream;
  await playVideo();
  renderLensUI();
}

/** 이 기기의 카메라 목록 (권한을 받은 뒤라야 이름이 나옴) */
async function listCameras() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput' && d.deviceId);
  } catch {
    return [];
  }
}

/**
 * 카메라를 켠 뒤 렌즈 맞추기:
 *  - 전에 고른 렌즈가 있으면 그 렌즈로 (deviceId가 바뀌었으면 이름으로 찾아서)
 *  - 처음이면 이름으로 초광각 렌즈를 찾아 그걸로. 전면 초광각(아이폰 17 등)이 있으면 화면이 사람들 쪽을
 *    향한 채 넓게 볼 수 있고, 후면은 초광각이 가장 넓어서 사람들이 가까이 앉아도 폰을 테이블 끝에 둘 수 있음
 */
async function preferLens() {
  if (state.source !== 'camera') return;
  const facing = state.facing;
  const saved = savedLens(loadLens()[facing]);
  if (saved?.id === state.cameraId) return;
  const cams = await listCameras();
  const target = saved
    ? cams.find((d) => d.deviceId === saved.id) ?? (saved.label ? cams.find((d) => d.label === saved.label) : null)
    : pickWidest(cams, facing);
  if (!target || target.deviceId === state.cameraId) return;
  const prevId = state.cameraId;
  try {
    await startCamera(facing, { deviceId: target.deviceId });
    saveLens(state.facing, { id: state.cameraId, label: state.cameraLabel });
  } catch {
    await startCamera(facing, { deviceId: prevId }).catch(() => startCamera(facing));
  }
}

/** 자리 등록 화면의 '카메라 렌즈' 목록과 줌 막대를 지금 카메라에 맞춤 */
async function renderLensUI() {
  if (!els.lensBox) return;
  const cams = state.source === 'camera' ? await listCameras() : [];
  els.lensBox.hidden = state.source !== 'camera';
  if (state.source !== 'camera') return;
  const sel = els.lensSelect;
  sel.replaceChildren(
    ...orderLenses(cams).map((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = lensName(d, i);
      return o;
    }),
  );
  if (!cams.length || !cams.some((d) => d.deviceId === state.cameraId)) {
    const o = document.createElement('option');
    o.value = state.cameraId ?? '';
    o.textContent = lensName({ label: state.cameraLabel }, cams.length);
    sel.prepend(o);
  }
  sel.value = state.cameraId ?? '';
  sel.disabled = cams.length < 2;
  // 초광각으로 보는 중이면 그렇다고 알려 줌
  const ultra = lensInfo(state.cameraLabel).kind === 'ultra';
  const where = state.facing === 'user' ? '전면 초광각' : '후면 초광각(가장 넓게)';
  els.lensSummary.replaceChildren(
    document.createTextNode(ultra ? `🔭 ${where}으로 보는 중 · ` : '🔭 모두 안 들어오나요? '),
    Object.assign(document.createElement('b'), { textContent: ultra ? '렌즈 바꾸기' : '더 넓게 보기' }),
  );
  const track = state.stream?.getVideoTracks()[0];
  const z = track?.getCapabilities?.().zoom;
  const ok = z && typeof z.min === 'number' && typeof z.max === 'number' && z.max > z.min;
  els.zoomRow.hidden = !ok;
  if (ok) {
    els.zoomRange.min = String(z.min);
    els.zoomRange.max = String(Math.min(z.max, Math.max(z.min * 4, 2)));
    els.zoomRange.step = String(z.step || 0.1);
    const cur = track.getSettings?.().zoom ?? z.min;
    els.zoomRange.value = String(cur);
    els.zoomOut.textContent = `${Number(cur).toFixed(1)}×`;
  }
}

/** 렌즈 목록에서 다른 카메라를 고름 */
async function onLensChange() {
  const id = els.lensSelect.value;
  if (!id || id === state.cameraId || state.busy) return;
  const cam = (await listCameras()).find((d) => d.deviceId === id);
  const facing = lensInfo(cam?.label).facing ?? state.facing;
  const prev = { facing: state.facing, id: state.cameraId };
  state.busy = true;
  try {
    await startCamera(facing, { deviceId: id });
    saveLens(state.facing, { id: state.cameraId, label: state.cameraLabel });
    if (state.counter?.seats.length) showHint('렌즈를 바꿨어요. 모두 카메라를 본 뒤 "📐 위치 맞추기"를 눌러 주세요.', 0);
    else showHint('렌즈를 바꿨어요. 모두 화면에 들어오면 "📸 얼굴 인식"을 눌러 주세요.', 5000);
  } catch (err) {
    toast(err?.message ?? '그 카메라를 켜지 못했어요');
    await startCamera(prev.facing, { deviceId: prev.id }).catch((e) => showError(e));
  } finally {
    state.busy = false;
    state.lastFrameAt = performance.now();
    renderLensUI();
  }
}

function onZoomInput() {
  const track = state.stream?.getVideoTracks()[0];
  const zoom = Number(els.zoomRange.value);
  els.zoomOut.textContent = `${zoom.toFixed(1)}×`;
  track?.applyConstraints({ advanced: [{ zoom }] }).catch(() => {});
}

async function startFile(url) {
  setLoading('영상 불러오는 중…');
  stopSource();
  state.source = 'file';
  state.mirrored = false;
  els.video.loop = true;
  els.video.src = url;
  await playVideo();
  renderLensUI();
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
  return { x: b.x / H, y: b.y / H, w: b.w / H, h: b.h / H, score: b.score, label: b.label, yaw: b.yaw };
}

/** 자리별 '잔 보여주는 구역'을 픽셀 좌표로 */
function seatZonesPx(H) {
  const fine = state.settings.cupPrecision === CUP_MODE_SEATS;
  return state.counter.seats.flatMap((seat) =>
    state.counter.showZones(seat, { fine }).map((z) => ({ x: z.x * H, y: z.y * H, w: z.w * H, h: z.h * H })),
  );
}

// ───────────────────────── 시작 ─────────────────────────

function unlockAudio() {
  try {
    state.audio ??= new (window.AudioContext || window.webkitAudioContext)();
    state.audio.resume?.();
  } catch {
    state.audio = null;
  }
  // 아이폰은 버튼을 누른 순간에 한 번 말해 둬야 나중에 음성 안내가 나와요
  try {
    if (window.speechSynthesis && !state.speechUnlocked) {
      speechSynthesis.speak(new SpeechSynthesisUtterance(''));
      state.speechUnlocked = true;
    }
  } catch {
    /* 음성 안내를 지원하지 않는 브라우저 */
  }
}

/** 음성 안내를 쓸지: 자동이면 화면이 사람들 쪽을 향하지 않을 때(후면 카메라)만 */
function voiceOn() {
  const v = state.settings.voice;
  if (v === 'on') return true;
  if (v !== 'auto') return false;
  return state.source === 'camera' && state.facing === 'environment';
}

/** "민수, 소주 세 잔째" 처럼 소리 내어 알려 줌 (후면 카메라면 화면이 안 보이니까) */
function announce(text) {
  if (!voiceOn() || !window.speechSynthesis) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    u.rate = 1.05;
    const ko = speechSynthesis.getVoices?.().find((v) => /^ko/i.test(v.lang));
    if (ko) u.voice = ko;
    speechSynthesis.speak(u);
  } catch {
    /* 음성 안내 실패는 무시 */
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
      state.startedAt = opts.resume.startedAt ?? null;
    } else {
      state.counter = new DrinkCounter(counterOptions(state.settings));
      state.thumbs.clear();
      state.startedAt = null;
      clearSession();
    }
    state.endedAt = null;
    if (kind === 'camera') {
      await startCamera(opts.facing ?? 'user');
      await preferLens();
    } else await startFile(opts.url);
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

// 느린 폰에서는 인식 한 번이 다음 인식 시각보다 오래 걸려서 인식이 쉬지 않고 이어지고,
// 그사이 터치·글자 입력이 처리되지 못해 화면이 멈춘 것처럼 보였어요. 그래서
//  1) 인식이 끝나면 걸린 시간에 비례해 쉬고 (scheduleNext)
//  2) 얼굴·잔 인식을 조각 단위로 여러 프레임에 나눠 돌리고 (stepFaceJob, stepCountJob)
//  3) 화면을 만지거나 입력하는 동안은 잠깐 인식을 멈춰요 (bindUI 의 markActive)
const IDLE_RATIO = { setup: 1, counting: 0.6 }; // 인식에 걸린 시간 × 이 값만큼은 꼭 쉼
const MIN_IDLE_MS = 40;
const FRAME_BUDGET_MS = 12; // 나눠 돌릴 때 한 프레임에 쓰는 시간
const QUIET_MS = 450;
const SETUP_PREVIEW_MS = 600;

/** 다음 분석 시각: 정해진 간격을 지키되, 분석에 걸린 시간에 비례하는 쉬는 시간을 보장 */
function scheduleNext(start, interval, work = performance.now() - start) {
  const end = performance.now();
  const rest = Math.max(MIN_IDLE_MS, work * (IDLE_RATIO[state.mode] ?? 1));
  state.nextInferAt = Math.max(start + interval, end + rest);
}

/**
 * 얼굴 인식을 조각 단위로 나눠 여러 프레임에 걸쳐 실행해요.
 * 다 끝나면 { faces(단위 좌표), work, started } 를, 아직이면 null 을 돌려줘요.
 */
/** zones(픽셀 좌표 구역)를 주면 화면 전체 대신 그 구역들만 봄 (빠름) */
function stepFaceJob(key, grids, minScore, zones = null) {
  const v = els.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  let job = state.faceJobs[key];
  if (!job || job.W !== W || job.H !== H) {
    const tiles = zones ? state.detectors.zoneTiles(zones, W, H) : state.detectors.gridTiles(W, H, grids);
    job = { tiles, zoned: !!zones, i: 0, raw: [], W, H, work: 0, started: performance.now() };
    state.faceJobs[key] = job;
  }
  if (!job.tiles.length) {
    state.faceJobs[key] = null;
    return { faces: [], work: 0, started: job.started };
  }
  const t0 = performance.now();
  do {
    job.raw.push(...state.detectors.facesOnTile(v, job.tiles[job.i++]));
  } while (job.i < job.tiles.length && performance.now() - t0 < FRAME_BUDGET_MS);
  job.work += performance.now() - t0;
  if (job.i < job.tiles.length) return null;
  state.faceJobs[key] = null;
  const found = job.zoned ? state.detectors.finishZoneFaces(job.raw, minScore) : state.detectors.finishFaces(job.raw, W, minScore);
  return { faces: found.map((b) => toUnits(b, H)), work: job.work, started: job.started };
}

function startLoop() {
  if (state.loopRunning) return;
  state.loopRunning = true;
  requestAnimationFrame(tick);
}

function tick(now) {
  requestAnimationFrame(tick);
  const v = els.video;
  watchCamera(now);
  if (v.readyState >= 2 && v.videoWidth && state.detectors && !state.busy) {
    try {
      sampleMotion(now);
      process(now);
    } catch (err) {
      console.error(err);
    }
  }
  draw(now);
}

// ───────────────────────── 카메라 움직임 ─────────────────────────
//
// 폰을 손에 들고 돌리면 자리 구역에 온갖 물건이 지나가며 잔으로 잘못 잡히고, 자리 위치도 사람과 어긋나요.
// 그래서 움직이는 동안은 잔을 세지 않고, 멈추면 자리를 다시 맞춘 뒤 다시 세요.

const MOTION_SAMPLE_MS = 100;

function sampleMotion(now) {
  if (state.mode !== 'counting') return;
  const v = els.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  let m = state.motion;
  if (!m || m.W !== W || m.H !== H) {
    // 화면 비율 그대로 약 3600픽셀짜리 흑백 영상으로 줄여서 비교
    const w = Math.max(16, Math.round(Math.sqrt((3600 * W) / H)));
    const h = Math.max(16, Math.round(3600 / w));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    m = state.motion = {
      W, H, w, h, canvas,
      ctx: canvas.getContext('2d', { willReadFrequently: true }),
      meter: new MotionMeter({ w, h }),
      lastAt: 0,
    };
  }
  if (now - m.lastAt < MOTION_SAMPLE_MS) return;
  m.lastAt = now;
  m.ctx.drawImage(v, 0, 0, m.w, m.h);
  const r = m.meter.push(toGray(m.ctx.getImageData(0, 0, m.w, m.h).data, m.w, m.h), now);
  if (r.started) onCameraMoveStart();
  if (r.settled) onCameraSettled(r.settled, now);
}

function onCameraMoveStart() {
  state.camMoving = true;
  state.motionEpisodes++;
  state.realign = null;
  state.motionBase ??= state.counter.seatGeometry();
  state.motionAcc ??= { dx: 0, dy: 0, reliable: true };
  state.countJob = null;
  state.counter.tracks = [];
  state.tracks = [];
  state.cupDets = [];
  showHint('📱 폰이 움직이고 있어요 · 테이블에 세워 두면 자리를 다시 맞추고 다시 셀게요', 0);
  updateStatus();
}

function onCameraSettled(ep, now) {
  state.camMoving = false;
  const m = state.motion;
  const acc = state.motionAcc ?? { dx: 0, dy: 0, reliable: true };
  // 작은 영상 픽셀 → 단위 좌표 (영상 세로 = 1)
  acc.dx += (ep.dx * (m.W / m.w)) / m.H;
  acc.dy += ep.dy / m.h;
  acc.reliable &&= ep.reliable;
  // 살짝 밀린 정도면 그만큼 자리를 옮기고 바로 다시 셈
  if (acc.reliable && Math.hypot(acc.dx, acc.dy) < 0.3 * medianFaceWidth()) {
    state.counter.shiftSeats(acc.dx, acc.dy);
    state.motionBase = null;
    state.motionAcc = null;
    state.counter.startCounting(now); // 지금 보이는 '잔처럼 보이는 물건'은 처음부터 있던 것으로 기록
    showModeHint();
    updateStatus();
    return;
  }
  state.realign = { base: state.motionBase, dx: acc.dx, dy: acc.dy, reliable: acc.reliable, tries: 0 };
  showHint('자리를 다시 맞추는 중… 모두 카메라를 봐 주세요', 0);
  updateStatus();
}

/** 폰이 움직인 뒤(또는 카메라를 다시 켠 뒤) 얼굴을 찾아 자리를 다시 맞춤. 못 맞추면 자리 등록 화면으로 */
function handleRealign(now) {
  const r = state.realign;
  if (now < state.nextInferAt) return;
  // 화면이 얼마나 밀렸는지 알면 처음에는 옮겨 간 자리 주변만 빠르게 확인, 안 되면 화면 전체
  const guess =
    r.reliable && r.tries === 0 && r.base
      ? faceZonesPx(r.base.map((g) => ({ ...g, cx: g.cx + r.dx, cy: g.cy + r.dy })), els.video.videoHeight)
      : null;
  const res = stepFaceJob('realign', FACE_GRIDS.register, 0.45, guess);
  if (!res) return;
  scheduleNext(res.started, 700, res.work);
  r.tries++;
  const faces = res.faces;
  state.liveFaces = faces;
  const c = state.counter;
  const ok =
    (r.reliable && c.realign(faces, { base: r.base, dx: r.dx, dy: r.dy }, now)) ||
    c.realign(faces, { base: r.base }, now) || // 폰을 원래 자리에 다시 둔 경우
    c.reassignByOrder(faces, now);
  if (ok) {
    state.realign = null;
    state.motionBase = null;
    state.motionAcc = null;
    c.startCounting(now);
    state.nextInferAt = now; // 바로 다시 셈
    persist();
    toast('자리를 다시 맞췄어요');
    showModeHint();
    updateStatus();
    return;
  }
  if (r.tries >= 4) {
    state.motionBase = null;
    state.motionAcc = null;
    state.openPanel = null;
    setMode('setup');
    showHint(
      `자리가 사람과 맞지 않아요 (지금 ${faces.length}/${c.seats.length}명 보임). 폰을 세워 두고 모두 카메라를 본 뒤 "📐 위치 맞추기"를 눌러 주세요.`,
      0,
    );
  }
}

function process(now) {
  const v = els.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  const s = state.settings;

  if (now < state.quietUntil) return;

  if (state.reorient) {
    handleReorient(now);
    return;
  }

  if (state.mode === 'counting') {
    if (state.camMoving) return;
    if (state.realign) {
      handleRealign(now);
      return;
    }
    const interval = 1000 / s.fps;
    if (!state.countJob) {
      if (now < state.nextInferAt) {
        // 잔 인식을 쉬는 사이사이에 얼굴 위치 갱신을 조각 단위로 조금씩
        if (now - state.lastFaceAt >= s.faceIntervalMs) stepPeriodicFaces(now);
        return;
      }
      state.countJob = startCountJob(now, W, H);
    }
    const job = state.countJob;
    if (job.W !== W || job.H !== H) {
      state.countJob = null; // 도중에 영상 크기가 바뀜
      return;
    }
    if (!stepJob(job)) return;
    // 잔이 새로 들린 자리는 같은 분석 안에서 얼굴(카메라를 보는지)도 바로 확인
    if (!job.extraFacesAdded) {
      job.extraFacesAdded = true;
      const cups = state.detectors.finishCups(job.cupRaw).map((b) => toUnits(b, H));
      const extra = state.counter.seatsWithRaisedCups(cups, now).filter((seat) => !job.faceSeatIds.has(seat.id));
      if (extra.length) {
        for (const tile of state.detectors.zoneTiles(faceZonesPx(extra, H), W, H)) job.steps.push({ kind: 'face', tile });
        return;
      }
    }
    state.countJob = null;
    finishCountJob(job, now, interval);
  } else if (state.mode === 'setup') {
    // 얼굴 미리보기 (등록 전에 누가 잡히는지 보여주기). 조각 단위로 나눠 돌려서 화면이 멈추지 않게 함
    if (now < state.nextInferAt) return;
    const res = stepFaceJob('preview', FACE_GRIDS.periodic, 0.5);
    if (!res) return;
    state.liveFaces = res.faces;
    scheduleNext(res.started, SETUP_PREVIEW_MS, res.work);
  }
}

/**
 * 카운트용 분석 한 번을 조각 목록으로 준비:
 *  - 잔을 든 자리는 그 주변 얼굴을 매번 확인 → 카메라를 보는지 계속 확인하고, 뒤돌아보는 순간을 바로 잡음
 *  - 자리별 '잔 보여주는 구역'(또는 화면 격자)의 잔 인식
 */
function startCountJob(now, W, H) {
  const s = state.settings;
  const d = state.detectors;
  const dt = now - state.lastInferAt;
  state.lastInferAt = now;
  const steps = [];
  const needFace = state.counter.seatsNeedingFace(now);
  for (const tile of d.zoneTiles(faceZonesPx(needFace, H), W, H)) steps.push({ kind: 'face', tile });
  const cupTiles =
    s.cupPrecision === CUP_MODE_SEATS || !CUP_GRIDS[s.cupPrecision]
      ? d.zoneTiles(seatZonesPx(H), W, H)
      : d.gridTiles(W, H, CUP_GRIDS[s.cupPrecision]);
  for (const tile of cupTiles) steps.push({ kind: 'cup', tile });
  const faceSeatIds = new Set(needFace.map((seat) => seat.id));
  return { steps, i: 0, faceRaw: [], cupRaw: [], faceSeatIds, W, H, dt, work: 0, started: performance.now() };
}

/** 자리 주변 얼굴 확인 구역(픽셀 좌표): 고개를 돌리거나 뒤돌아봐도 얼굴이 들어오게 넉넉히 */
function faceZonesPx(seats, H) {
  return seats.map((seat) => ({
    x: (seat.cx - 1.6 * seat.fw) * H,
    y: (seat.cy - 1.3 * seat.fh) * H,
    w: 3.2 * seat.fw * H,
    h: 2.9 * seat.fh * H,
  }));
}

/** 조각을 한 프레임 분량(FRAME_BUDGET_MS)만 처리. 다 끝났으면 true */
function stepJob(job) {
  const v = els.video;
  const d = state.detectors;
  const t0 = performance.now();
  while (job.i < job.steps.length) {
    const step = job.steps[job.i++];
    if (step.kind === 'face') job.faceRaw.push(...d.facesOnTile(v, step.tile));
    else job.cupRaw.push(...d.cupsOnTile(v, step.tile));
    if (performance.now() - t0 >= FRAME_BUDGET_MS) break;
  }
  job.work += performance.now() - t0;
  return job.i >= job.steps.length;
}

function finishCountJob(job, now, interval) {
  const d = state.detectors;
  const H = job.H;
  if (job.faceRaw.length) {
    const faces = d.finishZoneFaces(job.faceRaw, 0.45).map((b) => toUnits(b, H));
    if (faces.length) state.counter.updateFaces(faces, now);
  }
  const cups = d.finishCups(job.cupRaw).map((b) => toUnits(b, H));
  state.cupDets = cups;
  const res = state.counter.updateCups(cups, now);
  state.tracks = res.tracks;
  for (const ev of res.events) onAutoCount(ev);

  state.inferMs = job.work;
  scheduleNext(job.started, interval, job.work);
  if (job.dt < 5000) state.measuredFps = state.measuredFps * 0.8 + (1000 / job.dt) * 0.2;
  updateStatus();
}

/** 카운트 중 얼굴 위치 갱신 (자리 비움 표시, 얼굴이 카메라를 보는지 확인용) */
function stepPeriodicFaces(now) {
  const res = stepFaceJob('periodic', FACE_GRIDS.periodic, 0.5);
  if (!res) return;
  state.lastFaceAt = now;
  state.liveFaces = res.faces;
  state.counter.updateFaces(res.faces, now);
  // '자리 비움' 상태가 바뀐 경우에만 점수판을 다시 그림 (+/− 누르는 중에 버튼이 바뀌지 않게)
  const sig = state.counter.seats.map((st) => (seatVisible(st, now) ? 1 : 0)).join('');
  if (sig !== state.presenceSig) {
    state.presenceSig = sig;
    renderScoreboard(now);
  }
}

// ───────────────────────── 화면 방향 전환 ─────────────────────────
//
// 폰을 세로↔가로로 돌리면 카메라 영상도 같이 돌아가서(가로 영상 ↔ 세로 영상) 저장된 자리 위치가 맞지 않게 됩니다.
// 사람들이 앉은 왼쪽→오른쪽 순서는 그대로이므로, 얼굴 수가 자리 수와 같으면 순서대로 다시 짝지어 줍니다.

function onVideoResize() {
  const v = els.video;
  const W = v.videoWidth;
  const H = v.videoHeight;
  if (!W || !H) return;
  const prev = state.videoDims;
  state.videoDims = { W, H };
  if (!prev || state.source !== 'camera') return;
  if (prev.W > prev.H === W > H) return; // 방향은 그대로(해상도만 바뀜)
  if (state.mode !== 'setup' && state.mode !== 'counting') return;
  state.liveFaces = [];
  state.tracks = [];
  state.cupDets = [];
  state.counter.tracks = [];
  if (!state.counter.seats.length) {
    showModeHint();
    return;
  }
  state.reorient = { since: performance.now(), tries: 0, lastTry: 0 };
  showHint('화면 방향이 바뀌었어요. 자리를 다시 맞추는 중… 모두 카메라를 봐 주세요', 0);
}

function handleReorient(now) {
  const r = state.reorient;
  // 폰을 돌리는 동안은 기다렸다가, 놓인 뒤 몇 번 시도 (조각 단위로 나눠서)
  if (now - r.since < 1200 || now < state.nextInferAt) return;
  const res = stepFaceJob('reorient', FACE_GRIDS.register, 0.45);
  if (!res) return;
  scheduleNext(res.started, 700, res.work);
  r.lastTry = now;
  r.tries++;
  const faces = res.faces;
  state.liveFaces = faces;
  const total = state.counter.seats.length;
  if (state.counter.reassignByOrder(faces, now)) {
    state.reorient = null;
    if (state.mode === 'counting') state.counter.startCounting(now);
    state.reorderNeeded = false;
    persist();
    toast('화면 방향에 맞춰 자리를 다시 잡았어요');
    showHint('자리 표시가 각자 얼굴에 맞는지 확인해 주세요. 틀리면 👥 자리에서 고칠 수 있어요.', 6000);
    return;
  }
  if (r.tries >= 6) {
    state.reorient = null;
    state.reorderNeeded = true;
    state.openPanel = null;
    setMode('setup');
    showHint(`화면 방향이 바뀌었어요. 지금 ${faces.length}/${total}명이 보여요. 모두 화면에 들어오게 한 뒤 "위치 맞추기"를 눌러 주세요.`, 0);
  }
}

// ───────────────────────── 카운트 처리 ─────────────────────────

function onAutoCount(ev) {
  const seat = state.counter.getSeat(ev.seatId);
  if (!seat) return;
  state.flashUntil.set(seat.id, performance.now() + 1200);
  const thumb = captureThumb(ev.box, seat);
  if (thumb) state.thumbs.set(ev.id, thumb);
  const d = DRINKS[ev.drink] ?? DRINKS.soju;
  const n = seat.counts[ev.drink] ?? seat.count;
  toast(`${seat.name} ${d.icon} ${d.label} +1 (${n}잔째)`, seat.color);
  feedback();
  announce(countPhrase(seat.name, d.label, n));
  afterCountChange();
  setTimeout(() => renderScoreboard(), 1300);
}

function adjustSeat(seatId, delta, drink = 'soju') {
  const ev = state.counter.adjust(seatId, delta, drink);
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
  if (state.openPanel === 'seat') renderSeatPanel();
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

/**
 * 화면 표시용 '얼굴이 보이는 자리'.
 * 보통 자리는 잠깐 안 보여도(고개 숙임 등) 자리에 있는 것으로 보고 absentMs 뒤에야 '자리 비움'으로,
 * 등진 자리(🔄)는 지금 카메라 쪽을 보고 있는지(최근 3초 안에 얼굴이 보였는지)를 보여줌.
 */
function seatVisible(seat, now) {
  if (seat.turned) return seat.lastSeenAt != null && now - seat.lastSeenAt <= 3000;
  return state.counter.isPresent(seat, now);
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

/**
 * 영상을 화면에 어떻게 맞출지.
 * 폰을 가로로 두면 화면(약 19.5:9)이 영상(16:9)보다 옆으로 길어서 양옆에 검은 여백이 생기므로,
 * 위아래를 조금 잘라 화면을 꽉 채웁니다. 끝자리 사람이 잘리지 않도록 양옆을 자르는 경우는 아주 조금만 허용.
 * 자리 등록 중이거나 패널이 열려 있을 때는 모두의 얼굴이 보여야 하므로 전체 보이기.
 */
function fitMode(W, H, cw, ch) {
  if (!state.settings.fill || state.mode !== 'counting' || document.body.classList.contains('panel-open')) return 'contain';
  if (!cw || !ch) return 'contain';
  const screenAR = cw / ch;
  const videoAR = W / H;
  if (screenAR >= videoAR) return screenAR / videoAR <= 1.5 ? 'cover' : 'contain';
  return videoAR / screenAR <= 1.12 ? 'cover' : 'contain';
}

function view() {
  const W = els.video.videoWidth || 1280;
  const H = els.video.videoHeight || 720;
  const cw = els.overlay.clientWidth;
  const ch = els.overlay.clientHeight;
  const fit = fitMode(W, H, cw, ch);
  const s = fit === 'cover' ? Math.max(cw / W, ch / H) : Math.min(cw / W, ch / H);
  return { W, H, s, ox: (cw - W * s) / 2, oy: (ch - H * s) / 2, cw, ch, fit };
}

function syncFit(fit) {
  if (fit === state.fit) return;
  state.fit = fit;
  els.video.classList.toggle('cover', fit === 'cover');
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
  if (!els.video.videoWidth || (state.mode !== 'setup' && state.mode !== 'counting')) {
    syncFit('contain');
    return;
  }

  const v = view();
  syncFit(v.fit);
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
    if (debug) {
      // 얼굴 방향: 0 에 가까울수록 정면. 초록 = 카메라를 보는 중으로 판정
      ctx.font = '700 12px sans-serif';
      for (const f of state.liveFaces) {
        if (f.yaw == null) continue;
        const r = boxToScreen(f, v);
        ctx.fillStyle = Math.abs(f.yaw) <= state.settings.maxYaw ? '#69db7c' : '#ffa94d';
        ctx.fillText(`방향 ${f.yaw >= 0 ? '+' : ''}${f.yaw.toFixed(2)}`, r.x, r.y + r.h + 14);
      }
    }
  }

  // 자리
  state.counter.seats.forEach((seat, i) => {
    const r = boxToScreen(seatFaceBox(seat), v);
    const present = state.mode === 'setup' || seatVisible(seat, now);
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
        ? `${i + 1}. ${seat.name}${seat.turned ? ' 🔄' : ''}`
        : `${seat.name} ${drinkShort(seat)}${present ? '' : seat.turned ? ' · 🔄' : ' · 자리 비움'}`;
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
    if (!CUP_GRIDS[state.settings.cupPrecision]) {
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 6]);
      const fine = state.settings.cupPrecision === CUP_MODE_SEATS;
      for (const seat of state.counter.seats) {
        ctx.strokeStyle = hexToRgba(seat.color, 0.6);
        for (const z of state.counter.showZones(seat, { fine })) {
          const r = boxToScreen(z, v);
          ctx.strokeRect(r.x, r.y, r.w, r.h);
        }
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
  const STATE_KO = {
    idle: '범위 밖', low: '테이블', mouth: '마시는 중', moving: '움직임', static: '고정 물체',
    holding: '인증 중', noface: '카메라 안 봄', counted: '완료', cooldown: '대기',
  };
  // 한 사람에게 잔이 둘 이상 잡히면(오인식 포함) 가장 앞선 하나만 원과 문구를 띄움 → 문구가 겹치지 않게
  const RANK = { counted: 3, holding: 2, cooldown: 1 };
  const bestBySeat = new Map();
  for (const t of state.tracks) {
    if (!t.seatId || !RANK[t.state]) continue;
    const cur = bestBySeat.get(t.seatId);
    const better =
      !cur || RANK[t.state] > RANK[cur.state] || (RANK[t.state] === RANK[cur.state] && t.progress > cur.progress);
    if (better) bestBySeat.set(t.seatId, t);
  }
  for (const t of state.tracks) {
    const r = boxToScreen(t.box, v);
    const seat = t.seatId ? state.counter.getSeat(t.seatId) : null;
    // 카메라를 안 보고 잔을 든 사람(건배 중 등)은 원도 문구도 띄우지 않음 → 카메라를 보며 잔을 든 사람만 안내
    const active = !!RANK[t.state] && (!t.seatId || bestBySeat.get(t.seatId) === t);
    // 세지 않는 물체(테이블 위 잔, 잔처럼 보이는 물건 등)는 표시하지 않음 (조정용 표시를 켰을 때만 흐리게)
    if (!active) {
      if (debug) {
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        roundRect(ctx, r.x, r.y, r.w, r.h, 6);
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.8)';
        ctx.font = '11px sans-serif';
        const ratio = t.heightRatio != null ? ` ×${t.heightRatio.toFixed(2)}` : '';
        ctx.fillText((STATE_KO[t.state] ?? t.state) + ratio, r.x, r.y - 3);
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
    const d = DRINKS[t.drink];
    if (t.state === 'counted') drawLabel(ctx, `✓ ${d ? `${d.icon} ${d.label} ` : ''}+1`, cx, cy - rad - 4, '#69db7c');
    else if (t.state === 'cooldown') drawLabel(ctx, '이미 셌어요', cx, cy - rad - 4, '#adb5bd');
    else drawLabel(ctx, `그대로 들고 계세요${d ? ` · ${d.icon} ${d.label}` : ''}`, cx, cy - rad - 4, color);
    if (debug && t.heightRatio != null) {
      ctx.fillStyle = '#fff';
      ctx.font = '700 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`×${t.heightRatio.toFixed(2)}`, cx, cy + rad + 14);
      ctx.textAlign = 'left';
    }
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

/** '🍶3 🍺1' 처럼 마신 종류만 짧게. 아직 없으면 '0잔' */
function drinkShort(seat) {
  const parts = DRINK_KEYS.filter((k) => seat.counts[k] > 0).map((k) => `${DRINKS[k].icon}${seat.counts[k]}`);
  return parts.length ? parts.join(' ') : '0잔';
}

/** '소주 3잔 · 맥주 1잔' */
function drinkLong(counts) {
  const parts = DRINK_KEYS.filter((k) => counts[k] > 0).map((k) => `${DRINKS[k].label} ${counts[k]}잔`);
  return parts.length ? parts.join(' · ') : '0잔';
}

function bottleText(sojuGlasses) {
  if (!sojuGlasses) return '';
  const bottles = sojuGlasses / SOJU_GLASSES_PER_BOTTLE;
  return `소주 약 ${bottles < 10 ? bottles.toFixed(1) : Math.round(bottles)}병`;
}

/** 점수판 칩 하나의 뼈대. 내용은 updateChip 에서 채움 */
function makeChip(seat) {
  const chip = el('button', 'chip');
  chip.type = 'button';
  chip.dataset.id = seat.id;
  const who = el('div');
  who.append(el('div', 'name'), el('div', 'away-tag'));
  chip.appendChild(who);
  for (const k of DRINK_KEYS) {
    const cnt = el('span', `cnt ${k}`, DRINKS[k].icon);
    cnt.appendChild(el('b'));
    chip.appendChild(cnt);
  }
  chip.addEventListener('click', () => openSeatPanel(chip.dataset.id));
  return chip;
}

function updateChip(chip, seat, now) {
  chip.title = `${seat.name} 기록 보기·고치기`;
  chip.style.setProperty('--seat', seat.color);
  const present = seatVisible(seat, now);
  chip.classList.toggle('away', !present && !seat.turned);
  chip.classList.toggle('flash', (state.flashUntil.get(seat.id) ?? 0) > now);
  chip.classList.toggle('selected', state.openPanel === 'seat' && state.panelSeatId === seat.id);
  chip.querySelector('.name').textContent = seat.name;
  const tag = chip.querySelector('.away-tag');
  tag.textContent = seat.turned ? (present ? '🔄 보는 중' : '🔄 돌아봐야 셈') : present ? '' : '자리 비움';
  tag.hidden = !tag.textContent;
  for (const k of DRINK_KEYS) {
    const cnt = chip.querySelector(`.cnt.${k}`);
    cnt.classList.toggle('zero', !seat.counts[k]);
    cnt.querySelector('b').textContent = String(seat.counts[k]);
  }
}

/**
 * 점수판. 칩을 매번 새로 만들면 누르는 도중에 칩이 바뀌어 탭이 씹히므로,
 * 자리 구성이 바뀔 때만 새로 만들고 평소에는 내용만 고칩니다.
 */
function renderScoreboard(now = performance.now()) {
  const sb = els.scoreboard;
  const seats = state.counter.seats;
  const ids = seats.map((st) => st.id).join(',');
  if (sb.dataset.ids !== ids) {
    sb.replaceChildren(...seats.map(makeChip));
    sb.dataset.ids = ids;
  }
  seats.forEach((seat, i) => updateChip(sb.children[i], seat, now));
  const t = state.counter.totals();
  els.total.textContent = `${DRINKS.soju.icon} ${t.soju} · ${DRINKS.beer.icon} ${t.beer}`;
  els.total.title = `소주 ${t.soju}잔, 맥주 ${t.beer}잔`;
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
    const turn = el('button', `ghost turn${seat.turned ? ' on' : ''}`, seat.turned ? '🔄 등짐' : '정면');
    turn.title = '카메라를 등지거나 옆으로 앉아 평소 얼굴이 안 보이는 자리면 눌러 주세요';
    turn.setAttribute('aria-pressed', String(!!seat.turned));
    turn.addEventListener('click', () => {
      state.counter.setTurned(seat.id, !seat.turned);
      persist();
      renderSeatList();
      renderScoreboard();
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
    li.append(el('span', 'dot', String(i + 1)), input, el('span', 'meta', drinkShort(seat)), turn, del);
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

/** 기록 한 줄: 인증샷, 누가 무엇을, 시각, [소주↔맥주 바꾸기] [취소] */
function logItem(ev) {
  const li = el('li', 'log-item');
  if (ev.cancelled) li.classList.add('cancelled');
  const d = DRINKS[ev.drink] ?? DRINKS.soju;
  const thumb = state.thumbs.get(ev.id);
  if (thumb) {
    const img = el('img');
    img.src = thumb;
    img.alt = `${seatName(ev)} 인증샷`;
    li.appendChild(img);
  } else {
    li.appendChild(el('div', 'noimg', ev.type === 'manual' ? '✋' : d.icon));
  }
  const info = el('div', 'info');
  const sign = ev.delta > 0 ? '+' : '';
  let when = timeText(ev.at);
  if (ev.type === 'manual') when += ' · 직접';
  else if (ev.heightRatio != null && state.settings.debug) when += ` · 잔 크기 ×${ev.heightRatio.toFixed(2)}`;
  if (ev.cancelled) when += ' · 취소됨';
  info.append(el('div', 'what', `${seatName(ev)} ${d.icon} ${d.label} ${sign}${ev.delta}`), el('div', 'when', when));
  li.appendChild(info);
  if (!ev.cancelled) {
    const btns = el('div', 'btns');
    if (ev.delta > 0) {
      const other = ev.drink === 'beer' ? 'soju' : 'beer';
      const swap = el('button', '', `${DRINKS[other].icon}로 변경`);
      swap.title = `${DRINKS[other].label}(으)로 바꾸기`;
      swap.addEventListener('click', () => {
        if (state.counter.setEventDrink(ev.id, other)) {
          toast(`${seatName(ev)} ${DRINKS[other].icon} ${DRINKS[other].label}(으)로 바꿨어요`);
          afterCountChange();
        }
      });
      btns.appendChild(swap);
    }
    const undo = el('button', '', '취소');
    undo.addEventListener('click', () => {
      if (state.counter.undoEvent(ev.id)) afterCountChange();
    });
    btns.appendChild(undo);
    li.appendChild(btns);
  }
  return li;
}

function renderLog() {
  els.summary.replaceChildren();
  els.summary.append(el('span', 'head', ''), el('span', 'head', `${DRINKS.soju.icon} 소주`), el('span', 'head', `${DRINKS.beer.icon} 맥주`));
  for (const seat of state.counter.seats) {
    const name = el('span', '', seat.name);
    name.style.color = seat.color;
    els.summary.append(name, el('span', 'n', `${seat.counts.soju}잔`), el('span', 'n', `${seat.counts.beer}잔`));
  }
  const t = state.counter.totals();
  els.summary.append(
    el('span', 'total-row', '합계'),
    el('span', 'n total-row', `${t.soju}잔`),
    el('span', 'n total-row', `${t.beer}잔`),
  );
  if (t.soju) els.summary.append(el('span', 'bottles', `${bottleText(t.soju)} (1병 = ${SOJU_GLASSES_PER_BOTTLE}잔 기준)`));

  els.logList.replaceChildren();
  const events = [...state.counter.events].reverse();
  if (!events.length) els.logList.appendChild(el('li', 'small muted', '아직 기록이 없어요.'));
  for (const ev of events) els.logList.appendChild(logItem(ev));
}

/** 한 사람 기록 패널: 종류별 −/+ 와 그 사람의 기록 */
function renderSeatPanel() {
  const seat = state.counter.getSeat(state.panelSeatId);
  if (!seat) {
    state.openPanel = null;
    syncPanels();
    return;
  }
  els.panelSeat.style.setProperty('--seat', seat.color);
  els.seatTitle.textContent = '';
  const dot = el('span', '', '● ');
  dot.style.color = seat.color;
  els.seatTitle.append(dot, document.createTextNode(seat.name));

  els.seatCounters.replaceChildren();
  for (const k of DRINK_KEYS) {
    const row = el('div', 'drink-row');
    const minus = el('button', '', '−');
    minus.title = `${seat.name} ${DRINKS[k].label} 1잔 빼기`;
    minus.disabled = seat.counts[k] <= 0;
    minus.addEventListener('click', () => adjustSeat(seat.id, -1, k));
    const plus = el('button', 'primary', '+');
    plus.title = `${seat.name} ${DRINKS[k].label} 1잔 더하기`;
    plus.addEventListener('click', () => adjustSeat(seat.id, +1, k));
    row.append(el('span', 'label', `${DRINKS[k].icon} ${DRINKS[k].label}`), minus, el('span', 'n', String(seat.counts[k])), plus);
    els.seatCounters.appendChild(row);
  }

  els.seatLog.replaceChildren();
  const events = state.counter.events.filter((e) => e.seatId === seat.id).reverse();
  if (!events.length) els.seatLog.appendChild(el('li', 'small muted', '아직 기록이 없어요.'));
  for (const ev of events) els.seatLog.appendChild(logItem(ev));
}

function summaryText() {
  const date = new Date().toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
  const lines = [`🍶 잔 카운터 기록 (${date})`];
  if (state.startedAt && state.endedAt) lines.push(`함께한 시간: ${durationText(state.endedAt - state.startedAt)}`);
  for (const seat of state.counter.seats) lines.push(`${seat.name}: ${drinkLong(seat.counts)}`);
  const t = state.counter.totals();
  lines.push(`합계: 소주 ${t.soju}잔${t.soju ? ` (${bottleText(t.soju)})` : ''} · 맥주 ${t.beer}잔`);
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

/**
 * 버튼을 '인식 중… 40%' 로 바꾸고 다른 등록 버튼은 잠근 채 fn 을 실행.
 * fn 에는 진행률을 알리는 progress(done, total) 를 넘겨요.
 */
async function withButtonBusy(btn, text, fn) {
  const prev = btn.textContent;
  const others = [els.btnDetect, els.btnRecalibrate, els.btnSetupDone, els.btnClearSeats].filter((b) => b !== btn);
  const othersDisabled = others.map((b) => b.disabled);
  btn.disabled = true;
  btn.textContent = text;
  for (const b of others) b.disabled = true;
  state.busy = true;
  state.faceJobs = {};
  state.countJob = null;
  await nextFrame();
  try {
    await fn((done, total) => {
      btn.textContent = `${text} ${Math.round((100 * done) / total)}%`;
    });
  } catch (err) {
    console.error(err);
    toast('얼굴 인식 중 문제가 생겼어요. 다시 눌러 주세요');
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.textContent = prev;
    others.forEach((b, i) => {
      b.disabled = othersDisabled[i];
    });
  }
}

/** 버튼으로 직접 실행하는 얼굴 인식: 조각마다 잠깐씩 쉬어서 오래 걸려도 화면이 멈추지 않음 */
async function detectFacesUnitsYielding(grids, minScore, onProgress) {
  const v = els.video;
  const H = v.videoHeight;
  const faces = await state.detectors.detectFacesYielding(v, v.videoWidth, H, grids, minScore, onProgress);
  return faces.map((b) => toUnits(b, H));
}

async function onDetectFaces() {
  if (!state.detectors || !els.video.videoWidth || state.busy) return;
  await withButtonBusy(els.btnDetect, '인식 중…', async (progress) => {
    const faces = await detectFacesUnitsYielding(FACE_GRIDS.register, 0.45, progress);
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
  if (!state.detectors || !els.video.videoWidth || state.busy) return;
  await withButtonBusy(els.btnRecalibrate, '맞추는 중…', async (progress) => {
    const faces = await detectFacesUnitsYielding(FACE_GRIDS.register, 0.45, progress);
    state.liveFaces = faces;
    if (state.reorderNeeded) {
      // 화면 방향이 바뀐 뒤라 예전 위치와 비교할 수 없음 → 왼쪽부터 순서대로 짝지음
      const total = state.counter.seats.length;
      if (state.counter.reassignByOrder(faces, performance.now())) {
        state.reorderNeeded = false;
        toast(`${total}명 위치를 맞췄어요`);
        showHint('자리 표시가 각자 얼굴에 맞는지 확인해 주세요.', 5000);
      } else {
        toast(`${faces.length}/${total}명만 보여요`);
        showHint(`모두(${total}명) 화면에 보이게 하고 다시 눌러 주세요. 사람 수가 바뀌었다면 "자리 모두 지우기" 후 다시 인식해 주세요.`, 0);
      }
      return;
    }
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
    case 'maxYaw': return `약 ${Math.round((Math.atan(val / 0.55) * 180) / Math.PI)}°`; // 코 높이 ≈ 눈 사이 거리의 0.55배로 어림
    case 'cooldownMs': return `${Math.round(val / 1000)}초`;
    case 'minCupScore': return `${Math.round(val * 100)}%`;
    case 'raiseLimit': return `×${Number(val).toFixed(1)}`;
    case 'reach': return `×${Number(val).toFixed(1)}`;
    case 'beerSizeRatio': return `×${Number(val).toFixed(2)}`;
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
    await preferLens();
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

// ───────────────────────── 카메라 꺼짐 / 끝내기 ─────────────────────────
//
// 화면을 끄거나 다른 앱으로 갔다 오면 카메라가 꺼질 수 있어요. 그대로 두면 화면이 멈춘 채 아무것도 안 되므로,
// 꺼진 걸 알아차리면 다시 켜 보고, 안 되면 '카메라 다시 켜기 / 끝내고 결과 보기'를 보여줘요.

const STALL_MS = 4000;

/** 카메라 영상이 계속 들어오는지 확인. 화면이 보이는 동안 몇 초간 새 장면이 없으면 꺼진 것으로 봄 */
function watchCamera(now) {
  const v = els.video;
  if (state.source !== 'camera' || !state.stream) return;
  if (v.requestVideoFrameCallback) {
    if (!state.frameCbPending) {
      state.frameCbPending = true;
      v.requestVideoFrameCallback(() => {
        state.frameCbPending = false;
        state.lastFrameAt = performance.now();
      });
    }
  } else if (v.currentTime !== state.lastVideoTime) {
    state.lastVideoTime = v.currentTime;
    state.lastFrameAt = now;
  }
  if (
    (state.mode === 'setup' || state.mode === 'counting') &&
    !state.busy &&
    !state.recovering &&
    document.visibilityState === 'visible' &&
    now - state.lastFrameAt > STALL_MS
  ) {
    onCameraLost();
  }
}

function onCameraLost() {
  if (state.recovering || state.source !== 'camera') return;
  if (state.mode !== 'setup' && state.mode !== 'counting') return;
  persist();
  if (document.visibilityState !== 'visible') {
    state.restartOnVisible = true; // 화면이 다시 보이면 자동으로 켬
    return;
  }
  restartCamera();
}

/** 카메라를 다시 켜고 하던 일(자리 등록/카운트)로 돌아감. 안 되면 '카메라가 꺼졌어요' 화면 */
async function restartCamera({ fromUser = false } = {}) {
  if (state.recovering) return;
  if (fromUser) unlockAudio();
  state.recovering = true;
  const live = state.mode === 'setup' || state.mode === 'counting';
  const back = live ? state.mode : state.counter.seats.length ? 'counting' : 'setup';
  setMode('loading');
  setLoading('카메라 다시 켜는 중…');
  try {
    if (state.source === 'file') await playVideo();
    else {
      await startCamera(state.facing);
      await preferLens();
    }
    await ensureDetectors();
    requestWakeLock();
    startLoop();
    state.endedAt = null;
    if (back === 'counting' && state.counter.seats.length) {
      setMode('counting');
      // 폰이 그사이 움직였을 수 있으니 자리부터 확인
      state.realign = { base: null, dx: 0, dy: 0, reliable: false, tries: 0 };
      showHint('카메라를 다시 켰어요 · 자리를 확인하는 중… 모두 카메라를 봐 주세요', 0);
      updateStatus();
    } else {
      setMode('setup');
    }
  } catch (err) {
    if (state.source === 'camera') stopSource();
    els.pausedText.textContent = fromUser && err?.message ? err.message : '지금까지 센 잔은 그대로 저장돼 있어요.';
    setMode('paused');
  } finally {
    state.recovering = false;
    state.lastFrameAt = performance.now();
  }
}

/** 🏁 끝내기: 카메라를 끄고 오늘의 결과를 보여줌. 기록은 저장돼 있어 '계속 마시기'로 이어 갈 수 있음 */
function finishSession() {
  state.endedAt = Date.now();
  state.startedAt ??= state.endedAt;
  persist();
  if (state.source === 'camera') stopSource();
  else els.video.pause();
  state.wakeLock?.release?.().catch?.(() => {});
  state.wakeLock = null;
  state.openPanel = null;
  document.activeElement?.blur?.();
  renderResult();
  setMode('result');
}

function durationText(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}시간${m ? ` ${m}분` : ''}` : `${m}분`;
}

function resultStat(icon, n, label) {
  const d = el('div', 'result-stat');
  d.append(el('span', 'icon', icon), el('b', '', String(n)), el('span', 'label', `${label} 잔`));
  return d;
}

function renderResult() {
  const c = state.counter;
  const t = c.totals();
  const date = new Date(state.endedAt ?? Date.now()).toLocaleDateString('ko-KR', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  });
  const meta = [date, `${c.seats.length}명`];
  if (state.startedAt && state.endedAt) meta.push(durationText(state.endedAt - state.startedAt));
  els.resultMeta.textContent = meta.join(' · ');
  els.resultTotal.replaceChildren(
    resultStat(DRINKS.soju.icon, t.soju, DRINKS.soju.label),
    resultStat(DRINKS.beer.icon, t.beer, DRINKS.beer.label),
  );
  if (t.soju) els.resultTotal.append(el('p', 'result-bottles', `${bottleText(t.soju)} (1병 = ${SOJU_GLASSES_PER_BOTTLE}잔 기준)`));
  els.resultList.replaceChildren();
  for (const seat of c.seats) {
    const li = el('li', 'result-row');
    li.style.setProperty('--seat', seat.color);
    li.append(
      el('span', 'dot'),
      el('span', 'name', seat.name),
      el('span', 'n', `${DRINKS.soju.icon} ${seat.counts.soju}`),
      el('span', 'n', `${DRINKS.beer.icon} ${seat.counts.beer}`),
    );
    els.resultList.append(li);
  }
  if (!c.seats.length) els.resultList.append(el('li', 'small muted', '등록된 자리가 없어요.'));
}

function continueSession() {
  restartCamera({ fromUser: true });
}

function newSessionFromResult() {
  if (state.counter.total() > 0 && !confirm('오늘 기록을 지우고 새 술자리를 시작할까요?\n먼저 "결과 공유 / 복사"로 남겨 두셔도 돼요.')) return;
  start('camera', { facing: state.facing ?? 'user' });
}

function goHome() {
  setMode('intro');
  refreshResumeButton();
}

// ───────────────────────── 전체 화면 ─────────────────────────
//
// 폰을 가로로 돌렸을 때 주소창 없이 화면 전체를 쓰도록. 아이폰 Safari는 웹페이지 전체 화면을 지원하지 않아서
// '홈 화면에 추가'로 설치해 열도록 안내합니다(설치하면 주소창 없이 열림).

const fullscreenSupported = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
const isTouchDevice = matchMedia('(pointer: coarse)').matches;
const isInstalled =
  matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches || navigator.standalone === true;

function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

function enterFullscreen() {
  const root = document.documentElement;
  try {
    const p = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen?.();
    p?.catch?.(() => {});
  } catch {
    /* 지원하지 않거나 거부됨 */
  }
}

function exitFullscreen() {
  try {
    const p = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen?.();
    p?.catch?.(() => {});
  } catch {
    /* 무시 */
  }
}

function toggleFullscreen() {
  if (isFullscreen()) exitFullscreen();
  else enterFullscreen();
}

/** 휴대폰에서 시작 버튼을 누르면 바로 전체 화면으로 (버튼을 누른 순간에만 허용되므로 클릭 처리 안에서 호출) */
function autoFullscreen() {
  if (fullscreenSupported && isTouchDevice && !isInstalled && !isFullscreen()) enterFullscreen();
}

function syncFullscreenButton() {
  const on = isFullscreen();
  els.btnFullscreen.title = on ? '전체 화면 끄기' : '전체 화면';
  els.btnFullscreen.classList.toggle('on', on);
}

// ───────────────────────── 이벤트 연결 ─────────────────────────

function bindUI() {
  // 화면을 만지거나 글자를 입력하는 동안은 인식을 잠깐 쉬어서 반응이 밀리지 않게 함
  const markActive = () => {
    state.quietUntil = performance.now() + QUIET_MS;
  };
  for (const type of ['pointerdown', 'keydown', 'input', 'focusin']) {
    document.addEventListener(type, markActive, { capture: true, passive: true });
  }
  $('#btn-start-front').addEventListener('click', () => {
    if (!confirmFresh()) return;
    autoFullscreen();
    start('camera', { facing: 'user' });
  });
  $('#btn-start-back').addEventListener('click', () => {
    if (!confirmFresh()) return;
    autoFullscreen();
    start('camera', { facing: 'environment' });
  });
  $('#file-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file && confirmFresh()) start('file', { url: URL.createObjectURL(file) });
    e.target.value = '';
  });
  els.btnResume.addEventListener('click', () => {
    const saved = loadSession();
    if (!saved) return;
    autoFullscreen();
    start('camera', { facing: saved.facing ?? 'user', resume: saved });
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
  els.video.addEventListener('resize', onVideoResize);

  els.btnFullscreen.hidden = !fullscreenSupported;
  els.fullscreenRow.hidden = !fullscreenSupported;
  els.btnFullscreen.addEventListener('click', toggleFullscreen);
  $('#btn-fullscreen-2').addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', syncFullscreenButton);
  document.addEventListener('webkitfullscreenchange', syncFullscreenButton);
  els.iosTip.hidden = fullscreenSupported || !isTouchDevice || isInstalled;

  $('#btn-share').addEventListener('click', shareSummary);
  $('#btn-switch-camera').addEventListener('click', switchCamera);
  els.lensSelect.addEventListener('change', onLensChange);
  els.zoomRange.addEventListener('input', onZoomInput);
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

  $('#btn-finish').addEventListener('click', finishSession);
  $('#btn-result-share').addEventListener('click', shareSummary);
  $('#btn-result-continue').addEventListener('click', continueSession);
  $('#btn-result-new').addEventListener('click', newSessionFromResult);
  $('#btn-result-home').addEventListener('click', goHome);
  $('#btn-paused-resume').addEventListener('click', () => restartCamera({ fromUser: true }));
  $('#btn-paused-finish').addEventListener('click', finishSession);

  document.addEventListener('visibilitychange', () => {
    const live = state.mode === 'setup' || state.mode === 'counting';
    if (document.visibilityState === 'visible') {
      state.lastFrameAt = performance.now();
      if (!live) return;
      requestWakeLock();
      const track = state.stream?.getVideoTracks()[0];
      if (state.source === 'camera' && (state.restartOnVisible || !track || track.readyState === 'ended')) {
        state.restartOnVisible = false;
        restartCamera();
      } else {
        els.video.play().catch(() => {});
      }
    } else if (live) {
      persist();
    }
  });
  window.addEventListener('pagehide', () => {
    if (state.mode === 'setup' || state.mode === 'counting') persist();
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
  const text = el('span', 'cta-text', '이어서 하기');
  text.append(el('small', '', `${seats.length}명 · 총 ${total}잔 · ${timeText(saved.savedAt)} 저장`));
  const icon = el('span', 'cta-icon', '⏯️');
  const arrow = el('span', 'cta-arrow', '›');
  icon.setAttribute('aria-hidden', 'true');
  arrow.setAttribute('aria-hidden', 'true');
  els.btnResume.replaceChildren(icon, text, arrow);
}

// iOS 홈 화면 앱(standalone)에서는 화면 높이가 상태바 높이만큼 짧게 잡혀 아래에 빈 띠가 생기는 경우가 있어요.
// 실제 화면 높이와 비교해서 모자란 만큼(= 상태바 높이일 때만) 전체 화면 요소들을 아래로 늘려 줘요.
const viewportProbe = el('div', 'viewport-probe');
document.body.append(viewportProbe);
function fixStandaloneGap() {
  let gap = 0;
  if (navigator.standalone) {
    const portrait = matchMedia('(orientation: portrait)').matches;
    const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    const missing = full - viewportProbe.offsetHeight;
    const safeTop = parseFloat(getComputedStyle(viewportProbe).paddingTop) || 0;
    if (safeTop > 0 && Math.abs(missing - safeTop) <= 4) gap = Math.round(missing);
  }
  document.documentElement.style.setProperty('--ios-gap', `${gap}px`);
}
fixStandaloneGap();
window.addEventListener('resize', fixStandaloneGap);
window.addEventListener('orientationchange', () => setTimeout(fixStandaloneGap, 300));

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
