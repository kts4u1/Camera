// MediaPipe(구글의 온디바이스 AI) 얼굴·사물 인식 래퍼.
// 영상은 서버로 보내지 않고 브라우저 안(WebAssembly/WebGL)에서만 분석합니다.
//
// 작은 대상을 잘 잡기 위한 조각 분석(tiling):
//   AI 모델은 입력을 작게 줄여서 보기 때문에(얼굴 192px, 사물 320px) 테이블 끝자리의 얼굴이나 소주잔은
//   전체 화면에서 너무 작아져 놓치기 쉽습니다. 그래서 화면을 겹치는 조각으로 나눠 각각 분석한 뒤 합칩니다.

import { RESOURCES, CUP_LABELS } from './config.js';
import { makeTiles, nms, touchesInnerEdge } from './geometry.js';

// 이 시간(ms) 안에 사물 인식 1회가 끝나면 충분히 빠르다고 보고 다른 실행 방식은 시험하지 않음
const FAST_ENOUGH_MS = 60;

/**
 * 얼굴이 옆으로 돌아간 정도. 얼굴 인식이 함께 알려주는 눈·코 위치로 계산합니다.
 * 코끝이 두 눈 가운데에서 (눈 사이 거리의) 몇 배만큼 옆으로 벗어났는지: 정면 ≈ 0, 30° ≈ 0.3, 45° ≈ 0.5.
 * 눈·코 위치가 없으면(잔 인식 등) undefined.
 */
export function faceYaw(keypoints) {
  if (!keypoints || keypoints.length < 3) return undefined;
  const [eyeA, eyeB, nose] = keypoints;
  const eyeDist = Math.abs(eyeB.x - eyeA.x);
  if (eyeDist < 1e-6) return 9; // 두 눈이 겹쳐 보임 = 완전히 옆모습
  return (nose.x - (eyeA.x + eyeB.x) / 2) / eyeDist;
}

/** 잠깐 쉬어서 밀린 터치·입력을 먼저 처리하게 함 */
export const yieldToUI = () =>
  globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));

async function createPair(mp, fileset, delegate, objectModel, log) {
  let face;
  let faceModel = 'full';
  const faceOpts = (path) => ({
    baseOptions: { modelAssetPath: path, delegate },
    runningMode: 'IMAGE',
    minDetectionConfidence: 0.5,
  });
  try {
    face = await mp.FaceDetector.createFromOptions(fileset, faceOpts(RESOURCES.faceModels.full));
  } catch (err) {
    log?.(`원거리 얼굴 모델을 불러오지 못해 근거리 모델을 씁니다 (${err?.message ?? err})`);
    faceModel = 'short';
    face = await mp.FaceDetector.createFromOptions(fileset, faceOpts(RESOURCES.faceModels.short));
  }
  let obj;
  try {
    obj = await mp.ObjectDetector.createFromOptions(fileset, {
      baseOptions: {
        modelAssetPath: RESOURCES.objectModels[objectModel] ?? RESOURCES.objectModels.lite0,
        delegate,
      },
      runningMode: 'IMAGE',
      scoreThreshold: 0.15,
      maxResults: 20,
      categoryAllowlist: CUP_LABELS,
    });
  } catch (err) {
    face.close();
    throw err;
  }
  return { face, obj, delegate, faceModel };
}

/** 구역(픽셀 좌표)을 화면 안으로 자르고, 화면 가장자리가 아닌 면을 '잘렸을 수 있는 면'으로 표시 */
function zonesToTiles(zones, W, H) {
  const tiles = [];
  for (const z of zones) {
    const x = Math.max(0, Math.floor(z.x));
    const y = Math.max(0, Math.floor(z.y));
    const w = Math.min(W, Math.ceil(z.x + z.w)) - x;
    const h = Math.min(H, Math.ceil(z.y + z.h)) - y;
    if (w < 24 || h < 24) continue;
    tiles.push({ x, y, w, h, inner: { left: x > 0, top: y > 0, right: x + w < W, bottom: y + h < H } });
  }
  return tiles;
}

function benchmark(task, canvas, runs = 3) {
  task.detect(canvas); // 첫 실행은 준비 시간이 섞여 있어 제외
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) task.detect(canvas);
  return (performance.now() - t0) / runs;
}

/**
 * 모델을 불러오고, 이 기기에서 더 빠른 실행 방식(GPU / CPU)을 직접 재서 고릅니다.
 * 대부분의 휴대폰은 GPU가 빠르지만, 그래픽 가속이 없는 환경에서는 CPU(WebAssembly)가 몇 배 빠르기도 합니다.
 * 주소에 ?delegate=CPU 또는 ?delegate=GPU 를 붙이면 강제로 지정할 수 있습니다.
 * @param {{ objectModel?: 'lite0'|'lite2', onStatus?: (msg:string)=>void, log?: (msg:string)=>void }} opts
 */
export async function loadDetectors({ objectModel = 'lite0', onStatus, log } = {}) {
  onStatus?.('AI 엔진 불러오는 중…');
  const mp = await import(RESOURCES.bundle);
  const fileset = await mp.FilesetResolver.forVisionTasks(RESOURCES.wasmBase);

  const forced = new URLSearchParams(location.search).get('delegate')?.toUpperCase();
  const order = forced === 'CPU' ? ['CPU'] : forced === 'GPU' ? ['GPU'] : ['GPU', 'CPU'];

  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  const g = canvas.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 640, 360);
  grad.addColorStop(0, '#444');
  grad.addColorStop(1, '#bbb');
  g.fillStyle = grad;
  g.fillRect(0, 0, 640, 360);

  let best = null;
  for (const delegate of order) {
    onStatus?.(best ? '이 기기에 더 빠른 방식이 있는지 확인하는 중…' : '얼굴·잔 인식 모델 불러오는 중…');
    try {
      const pair = await createPair(mp, fileset, delegate, objectModel, log);
      pair.ms = benchmark(pair.obj, canvas);
      log?.(`${delegate}: 잔 인식 1회 ${pair.ms.toFixed(0)}ms`);
      if (!best || pair.ms < best.ms) {
        if (best) {
          best.face.close();
          best.obj.close();
        }
        best = pair;
      } else {
        pair.face.close();
        pair.obj.close();
      }
      if (best.ms <= FAST_ENOUGH_MS) break;
    } catch (err) {
      log?.(`${delegate} 실행 방식을 쓸 수 없어요 (${err?.message ?? err})`);
    }
  }
  if (!best) throw new Error('AI 모델을 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.');

  return new Detectors({
    face: best.face,
    obj: best.obj,
    delegate: best.delegate,
    faceModel: best.faceModel,
    objectModel,
    benchMs: best.ms,
  });
}

export class Detectors {
  constructor({ face, obj, delegate, faceModel, objectModel, benchMs = 0 }) {
    this.face = face;
    this.obj = obj;
    this.delegate = delegate;
    this.faceModel = faceModel;
    this.objectModel = objectModel;
    this.benchMs = benchMs;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.lastMs = { face: 0, cups: 0 };
  }

  /**
   * 지정한 영역(tile)마다 잘라서 task를 돌리고 결과를 원본 픽셀 좌표로 모읍니다.
   * @param source video / canvas / image
   * @param {Array<{x,y,w,h,inner}>} tiles
   */
  _runOnTiles(task, source, tiles, maxSide) {
    const out = [];
    for (const tile of tiles) {
      const s = Math.min(1, maxSide / Math.max(tile.w, tile.h));
      const cw = Math.max(1, Math.round(tile.w * s));
      const ch = Math.max(1, Math.round(tile.h * s));
      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }
      this.ctx.drawImage(source, tile.x, tile.y, tile.w, tile.h, 0, 0, cw, ch);
      const result = task.detect(this.canvas);
      for (const det of result.detections) {
        const bb = det.boundingBox;
        if (!bb) continue;
        const local = { x: bb.originX / s, y: bb.originY / s, w: bb.width / s, h: bb.height / s };
        const cat = det.categories?.[0];
        out.push({
          x: tile.x + local.x,
          y: tile.y + local.y,
          w: local.w,
          h: local.h,
          score: cat?.score ?? 0,
          label: cat?.categoryName || 'face',
          edge: touchesInnerEdge(local, tile),
          yaw: faceYaw(det.keypoints),
        });
      }
    }
    return out;
  }

  /** @param {number[][]} grids 예: [[1,1],[2,1]] */
  _runTiled(task, source, W, H, grids, maxSide) {
    const tiles = grids.flatMap(([cols, rows]) => makeTiles(W, H, cols, rows, 0.15));
    return this._runOnTiles(task, source, tiles, maxSide);
  }

  /** 얼굴 인식 (원본 픽셀 좌표). */
  detectFaces(source, W, H, grids, minScore = 0.5) {
    const t0 = performance.now();
    const raw = this._runTiled(this.face, source, W, H, grids, 640);
    const faces = this.finishFaces(raw, W, minScore);
    this.lastMs.face = performance.now() - t0;
    return faces;
  }

  // ── 조각을 하나씩 나눠 돌릴 때 쓰는 함수들 (여러 프레임에 걸쳐 조금씩 분석해서 화면이 멈추지 않게) ──

  /** 화면 전체를 격자로 나눈 조각 목록 */
  gridTiles(W, H, grids) {
    return grids.flatMap(([cols, rows]) => makeTiles(W, H, cols, rows, 0.15));
  }

  /** 지정한 구역(픽셀 좌표)들의 조각 목록 */
  zoneTiles(zones, W, H) {
    return zonesToTiles(zones, W, H);
  }

  /** 조각 하나만 얼굴 인식 (걸러내기 전 결과). */
  facesOnTile(source, tile) {
    return this._runOnTiles(this.face, source, [tile], 640);
  }

  /** 조각 하나만 잔 인식 (합치기 전 결과). */
  cupsOnTile(source, tile) {
    return this._runOnTiles(this.obj, source, [tile], 640);
  }

  /** 조각별 잔 인식 결과를 합침 */
  finishCups(raw) {
    return nms(raw, { iouThreshold: 0.45, containThreshold: 0.75 });
  }

  /** 구역별 얼굴 인식 결과를 합침 (아주 작은 얼굴도 남김) */
  finishZoneFaces(raw, minScore = 0.5) {
    return nms(raw.filter((d) => d.score >= minScore), { iouThreshold: 0.3, containThreshold: 0.6 });
  }

  /** 조각별 결과를 합쳐 최종 얼굴 목록으로. */
  finishFaces(raw, W, minScore = 0.5) {
    return nms(raw.filter((d) => d.score >= minScore), { iouThreshold: 0.3, containThreshold: 0.6 })
      // 아주 작은 얼굴(오인식 가능성 높음) 제외
      .filter((f) => f.w >= W * 0.012);
  }

  /**
   * detectFaces 와 같지만 조각 하나를 볼 때마다 잠깐 쉬어서, 오래 걸려도 그사이 터치·입력이 처리되게 합니다.
   * (버튼으로 직접 실행하는 자리 등록·위치 맞추기용)
   */
  async detectFacesYielding(source, W, H, grids, minScore = 0.5, onProgress) {
    const tiles = this.gridTiles(W, H, grids);
    const raw = [];
    for (let i = 0; i < tiles.length; i++) {
      // 도중에 화면 방향이 바뀌어 영상 크기가 달라졌으면 그만둠
      if (source.videoWidth && (source.videoWidth !== W || source.videoHeight !== H)) return [];
      raw.push(...this.facesOnTile(source, tiles[i]));
      onProgress?.(i + 1, tiles.length);
      await yieldToUI();
    }
    return this.finishFaces(raw, W, minScore);
  }

  /** 잔 인식: 화면 전체를 격자로 (원본 픽셀 좌표). */
  detectCups(source, W, H, grids) {
    const t0 = performance.now();
    const cups = this.finishCups(this._runTiled(this.obj, source, W, H, grids, 640));
    this.lastMs.cups = performance.now() - t0;
    return cups;
  }

  /**
   * 잔 인식: 지정한 구역들만 잘라 확대해서 (원본 픽셀 좌표).
   * @param {Array<{x,y,w,h}>} zones 픽셀 좌표 구역 (자리별 '잔 보여주는 구역')
   */
  detectCupsInZones(source, W, H, zones) {
    const t0 = performance.now();
    const cups = this.finishCups(this._runOnTiles(this.obj, source, zonesToTiles(zones, W, H), 640));
    this.lastMs.cups = performance.now() - t0;
    return cups;
  }

  /**
   * 얼굴 인식: 지정한 구역들만 잘라 확대해서 (원본 픽셀 좌표).
   * 잔을 든 자리의 얼굴이 카메라 쪽을 보는지 빠르게 확인할 때 씁니다.
   */
  detectFacesInZones(source, W, H, zones, minScore = 0.5) {
    return this.finishZoneFaces(this._runOnTiles(this.face, source, zonesToTiles(zones, W, H), 640), minScore);
  }

  close() {
    this.face?.close();
    this.obj?.close();
  }
}
