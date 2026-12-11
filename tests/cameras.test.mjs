import test from 'node:test';
import assert from 'node:assert/strict';
import { countPhrase, koCount, lensInfo, lensName, orderLenses, pickWidest, savedLens, widestZoom } from '../js/cameras.js';

const IPHONE_EN = [
  { kind: 'videoinput', deviceId: 'f', label: 'Front Camera' },
  { kind: 'videoinput', deviceId: 'b', label: 'Back Camera' },
  { kind: 'videoinput', deviceId: 'tri', label: 'Back Triple Camera' },
  { kind: 'videoinput', deviceId: 'dw', label: 'Back Dual Wide Camera' },
  { kind: 'videoinput', deviceId: 'tele', label: 'Back Telephoto Camera' },
  { kind: 'videoinput', deviceId: 'uw', label: 'Back Ultra Wide Camera' },
];
const IPHONE_KO = [
  { kind: 'videoinput', deviceId: 'f', label: '전면 카메라' },
  { kind: 'videoinput', deviceId: 'b', label: '후면 카메라' },
  { kind: 'videoinput', deviceId: 'uw', label: '후면 울트라 와이드 카메라' },
  { kind: 'videoinput', deviceId: 'tele', label: '후면 망원 카메라' },
];
// 사용자 아이폰(전면 초광각이 있는 기종)에서 실제로 나온 목록, 나온 순서 그대로
const IPHONE_FRONT_UW = [
  { kind: 'videoinput', deviceId: 'fuw', label: '전면 울트라 와이드 카메라' },
  { kind: 'videoinput', deviceId: 'dw', label: '후면 듀얼 와이드 카메라' },
  { kind: 'videoinput', deviceId: 'uw', label: '후면 울트라 와이드 카메라' },
  { kind: 'videoinput', deviceId: 'b', label: '후면 카메라' },
  { kind: 'videoinput', deviceId: 'f', label: '전면 카메라' },
];
const ANDROID = [
  { kind: 'videoinput', deviceId: 'a0', label: 'camera2 0, facing back' },
  { kind: 'videoinput', deviceId: 'a1', label: 'camera2 1, facing front' },
  { kind: 'videoinput', deviceId: 'a2', label: 'camera2 2, facing back' },
];

test('아이폰 카메라 이름으로 렌즈 종류와 방향을 앎 (영어·한국어)', () => {
  assert.deepEqual(lensInfo('Back Ultra Wide Camera'), { facing: 'environment', kind: 'ultra' });
  assert.deepEqual(lensInfo('후면 울트라 와이드 카메라'), { facing: 'environment', kind: 'ultra' });
  assert.deepEqual(lensInfo('Back Telephoto Camera'), { facing: 'environment', kind: 'tele' });
  assert.deepEqual(lensInfo('후면 망원 카메라'), { facing: 'environment', kind: 'tele' });
  assert.deepEqual(lensInfo('Back Dual Wide Camera'), { facing: 'environment', kind: 'virtual' });
  assert.deepEqual(lensInfo('전면 카메라'), { facing: 'user', kind: 'normal' });
  assert.deepEqual(lensInfo('camera2 1, facing front'), { facing: 'user', kind: 'normal' });
  assert.deepEqual(lensInfo('FaceTime HD Camera'), { facing: 'user', kind: 'normal' });
  assert.deepEqual(lensInfo(''), { facing: null, kind: 'normal' });
  // 경로나 다른 낱말 속 글자로 방향을 짐작하면 안 됨
  assert.deepEqual(lensInfo('/home/user/fixtures/scene.y4m'), { facing: null, kind: 'normal' });
  assert.deepEqual(lensInfo('fake_device_0'), { facing: null, kind: 'normal' });
  assert.equal(lensInfo('Backup Cam').facing, null);
});

test('후면은 이름으로 확실한 초광각만 자동으로 고름, 모르면 고르지 않음', () => {
  assert.equal(pickWidest(IPHONE_EN, 'environment')?.deviceId, 'uw');
  assert.equal(pickWidest(IPHONE_KO, 'environment')?.deviceId, 'uw');
  assert.equal(pickWidest(ANDROID, 'environment'), null); // 번호만 있어서 모름 → 기본 렌즈 그대로
  assert.equal(pickWidest(IPHONE_EN, 'user'), null); // 전면에는 초광각이 없음
  assert.equal(pickWidest([], 'environment'), null);
  // 전면 초광각이 있는 아이폰: 전면은 전면 초광각, 후면은 후면 초광각
  assert.equal(pickWidest(IPHONE_FRONT_UW, 'user')?.deviceId, 'fuw');
  assert.equal(pickWidest(IPHONE_FRONT_UW, 'environment')?.deviceId, 'uw');
  // 권한 전에는 deviceId·이름이 비어 있음
  assert.equal(pickWidest([{ kind: 'videoinput', deviceId: '', label: '' }], 'environment'), null);
});

test('렌즈 목록 이름: 초광각·망원 표시, 안드로이드 번호는 우리말로', () => {
  assert.equal(lensName(IPHONE_KO[2], 2), '🔭 후면 울트라 와이드 카메라 (가장 넓게)');
  assert.equal(lensName(IPHONE_FRONT_UW[0], 0), '🔭 전면 울트라 와이드 카메라 (추천)');
  assert.equal(lensName(IPHONE_FRONT_UW[1], 1), '후면 듀얼 와이드 카메라');
  assert.equal(lensName(IPHONE_KO[3], 3), '후면 망원 카메라 (좁게)');
  assert.equal(lensName(ANDROID[0], 0), '후면 카메라 0');
  assert.equal(lensName(ANDROID[1], 1), '전면 카메라 1');
  assert.equal(lensName({ label: '' }, 1), '카메라 2');
  assert.equal(lensName({ label: 'FaceTime HD Camera' }, 0), '전면 · FaceTime HD Camera');
});

test('렌즈 목록 순서: 전면 초광각 → 후면 초광각 → 나머지는 원래 순서', () => {
  assert.deepEqual(orderLenses(IPHONE_FRONT_UW).map((d) => d.deviceId), ['fuw', 'uw', 'dw', 'b', 'f']);
  assert.deepEqual(orderLenses(ANDROID).map((d) => d.deviceId), ['a0', 'a1', 'a2']);
  assert.deepEqual(orderLenses(IPHONE_EN).map((d) => d.deviceId), ['uw', 'f', 'b', 'tri', 'dw', 'tele']);
});

test('저장한 렌즈 읽기: { id, label } 과 예전 문자열 형식', () => {
  assert.deepEqual(savedLens({ id: 'uw', label: '후면 울트라 와이드 카메라' }), { id: 'uw', label: '후면 울트라 와이드 카메라' });
  assert.deepEqual(savedLens('abc'), { id: 'abc', label: '' });
  assert.equal(savedLens(null), null);
  assert.equal(savedLens({ label: 'x' }), null);
});

test('가장 넓게: 1보다 작은 줌을 쓸 수 있거나, 묶음 카메라가 당겨진 줌으로 시작했을 때만', () => {
  assert.equal(widestZoom({ zoom: { min: 0.5, max: 10 } }), 0.5);
  assert.equal(widestZoom({ zoom: { min: 0.5, max: 10 } }, 1), 0.5);
  assert.equal(widestZoom({ zoom: { min: 0.5, max: 10 } }, 0.5), null); // 이미 가장 넓음
  assert.equal(widestZoom({ zoom: { min: 1, max: 8 } }), null);
  assert.equal(widestZoom({ zoom: { min: 1, max: 8 } }, 1), null); // 전면 초광각 1.0× (사용자 화면)
  assert.equal(widestZoom({ zoom: { min: 1, max: 6 } }, 2), 1); // 듀얼 와이드가 2×로 시작하면 1×(넓은 렌즈)로
  assert.equal(widestZoom({}), null);
  assert.equal(widestZoom(undefined), null);
  assert.equal(widestZoom({ zoom: { min: 0, max: 2 } }), null);
});

test('잔 수는 우리말로 읽음', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 10, 11, 12, 20, 21, 24, 30, 99].map(koCount), [
    '한', '두', '세', '네', '다섯', '열', '열한', '열두', '스무', '스물한', '스물네', '서른', '아흔아홉',
  ]);
  assert.equal(koCount(100), '100');
  assert.equal(countPhrase('민수', '소주', 3), '민수, 소주 세 잔째');
  assert.equal(countPhrase('지영', '맥주', 1), '지영, 맥주 한 잔째');
});
