#!/bin/sh
# AI 엔진과 모델을 ./vendor/ 에 내려받습니다.
# 그 뒤 주소에 ?local=1 을 붙여 열면 CDN 대신 이 파일들을 사용합니다(오프라인 시연·자동 테스트용).
set -eu

cd "$(dirname "$0")/.."
VERSION=$(sed -n "s/^export const MEDIAPIPE_VERSION = '\(.*\)';/\1/p" js/config.js)
CDN="https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}"
MODELS="https://storage.googleapis.com/mediapipe-models"

mkdir -p vendor/wasm vendor/models

fetch() {
  echo "  $2"
  curl -fsSL --retry 3 -o "$2" "$1"
}

echo "MediaPipe tasks-vision ${VERSION} 내려받는 중"
fetch "$CDN/vision_bundle.mjs" vendor/vision_bundle.mjs
for f in vision_wasm_internal.js vision_wasm_internal.wasm vision_wasm_module_internal.js vision_wasm_module_internal.wasm; do
  fetch "$CDN/wasm/$f" "vendor/wasm/$f"
done

echo "모델 내려받는 중"
fetch "$MODELS/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite" vendor/models/blaze_face_full_range.tflite
fetch "$MODELS/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite" vendor/models/blaze_face_short_range.tflite
fetch "$MODELS/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite" vendor/models/efficientdet_lite0.tflite
fetch "$MODELS/object_detector/efficientdet_lite2/int8/1/efficientdet_lite2.tflite" vendor/models/efficientdet_lite2.tflite

echo "완료: vendor/"
