// 외부 리소스 위치와 기본 설정값.
// 모델과 AI 엔진은 CDN에서 받아오고, 브라우저 캐시에 저장되어 두 번째부터는 빠르게 열립니다.
// `?local=1` 로 열면 scripts/vendor.sh 로 받아 둔 ./vendor/ 폴더의 파일을 사용합니다(오프라인/테스트용).

export const MEDIAPIPE_VERSION = '1.3.0';

const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`;
const MODELS = 'https://storage.googleapis.com/mediapipe-models';

const remote = {
  bundle: `${CDN}/vision_bundle.mjs`,
  wasmBase: `${CDN}/wasm`,
  faceModels: {
    // 멀리 있는 얼굴(최대 약 5m)까지 잡는 모델. 테이블 끝자리 사람용.
    full: `${MODELS}/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite`,
    // 가까운 얼굴(약 2m 이내)용 가벼운 모델. full 모델을 못 불러오면 대신 사용.
    short: `${MODELS}/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite`,
  },
  objectModels: {
    // COCO 80종 사물 인식 모델. 그중 'cup', 'wine glass' 만 사용.
    lite0: `${MODELS}/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite`,
    lite2: `${MODELS}/object_detector/efficientdet_lite2/int8/1/efficientdet_lite2.tflite`,
  },
};

const local = {
  bundle: new URL('../vendor/vision_bundle.mjs', import.meta.url).href,
  wasmBase: new URL('../vendor/wasm', import.meta.url).href,
  faceModels: {
    full: new URL('../vendor/models/blaze_face_full_range.tflite', import.meta.url).href,
    short: new URL('../vendor/models/blaze_face_short_range.tflite', import.meta.url).href,
  },
  objectModels: {
    lite0: new URL('../vendor/models/efficientdet_lite0.tflite', import.meta.url).href,
    lite2: new URL('../vendor/models/efficientdet_lite2.tflite', import.meta.url).href,
  },
};

const useLocal =
  typeof location !== 'undefined' && new URLSearchParams(location.search).has('local');

export const RESOURCES = useLocal ? local : remote;

// 사물 인식 모델에서 '잔'으로 취급할 COCO 분류 이름.
export const CUP_LABELS = ['cup', 'wine glass'];

// 잔 인식 방식.
//   seats: 등록된 자리마다 '잔 보여주는 구역'을 잘라 확대해서 인식 (기본·추천. 자리마다 전체+좌우 절반 3번)
//   seats-fast: 자리마다 전체 구역 1번만 (빠르지만 작은 소주잔을 놓칠 수 있음)
//   나머지: 화면을 몇 조각으로 나눠 통째로 인식. 조각이 많을수록 작은 잔도 잡지만 느려집니다.
export const CUP_GRIDS = {
  fast: [[1, 1]],
  normal: [[1, 1], [2, 1]],
  precise: [[1, 1], [2, 2]],
};
export const CUP_MODE_SEATS = 'seats';

// 얼굴 인식 격자. 등록할 때는 꼼꼼하게, 평소 자리 확인은 가볍게.
export const FACE_GRIDS = {
  register: [[1, 1], [2, 2], [3, 2]],
  periodic: [[1, 1], [3, 2]],
};

export const DEFAULT_SETTINGS = Object.freeze({
  // DrinkCounter 판정 옵션 (counter.js 참고)
  holdMs: 500,
  cooldownMs: 8000,
  minCupScore: 0.3,
  raiseLimit: 1.8,
  reach: 4,
  ignoreAtMouth: true,
  drinkMode: 'auto', // auto: 잔 크기로 소주/맥주 구분 · soju · beer: 모두 그 술로 셈
  beerSizeRatio: 0.85, // 잔 높이 ÷ 얼굴 높이가 이 값 이상이면 맥주잔
  requireFace: true, // 카메라를 보면서 잔을 든 사람만 셈 (건배하며 서로 보는 중이면 안 셈, 등진 사람은 돌아봐야 셈)
  maxYaw: 0.45, // 얼굴이 이만큼 돌아가 있어도 카메라를 본다고 봄 (counter.js 참고)
  // 앱 옵션
  fill: true, // 가로 화면에서 영상을 화면에 꽉 채우기(위아래 조금 잘림)
  cupPrecision: 'seats',
  objectModel: 'lite0',
  fps: 6,
  faceIntervalMs: 1500,
  sound: true,
  vibrate: true,
  voice: 'auto', // 카운트를 소리 내어 읽기: auto(후면 카메라일 때만) · on · off
  debug: false,
});
