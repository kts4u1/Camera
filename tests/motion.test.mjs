import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOTION_W as W, MOTION_H as H, compareFrames, classifyMotion, MotionMeter } from '../js/motion.js';

// 술집 장면 대신 쓰는 무늬 있는 장면 (결정적 난수 + 부드럽게)
function scene(seed = 1, w = W + 40, h = H + 40) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const raw = Array.from({ length: w * h }, () => rnd() * 255);
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let t = 0;
      for (let k = -1; k <= 1; k++) for (let l = -1; l <= 1; l++) t += raw[(y + k) * w + x + l];
      out[y * w + x] = Math.min(255, Math.max(0, (t / 9 - 127.5) * 3 + 127.5)); // 대비를 실제 장면처럼
    }
  }
  return { w, h, px: out };
}

/** 큰 장면에서 (ox, oy) 위치를 W×H 크기로 잘라낸 화면 (카메라가 가리키는 곳) */
function view(sc, ox, oy) {
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) out[y * W + x] = sc.px[(y + oy) * sc.w + x + ox];
  return out;
}

const SC = scene(7);

test('같은 장면이면 움직임 아님', () => {
  const a = view(SC, 20, 20);
  assert.equal(classifyMotion(compareFrames(a, a)), null);
});

test('화면 전체가 2칸 밀리면(폰을 돌림) 움직임, 방향도 앎', () => {
  const a = view(SC, 20, 20);
  const b = view(SC, 18, 21); // 카메라가 왼쪽·아래로 → 장면은 오른쪽·위로 밀림
  const r = compareFrames(a, b);
  assert.equal(classifyMotion(r), 'shift');
  assert.deepEqual([r.dx, r.dy], [2, -1]);
});

test('화면 일부만 바뀌면(사람이 잔을 듦) 움직임 아님', () => {
  const a = view(SC, 20, 20);
  const b = a.slice();
  for (let y = 15; y < 30; y++) for (let x = 50; x < 62; x++) b[y * W + x] = 250; // 잔이 나타남
  assert.equal(classifyMotion(compareFrames(a, b)), null);
});

test('가까운 사람이 크게 움직여도(화면 1/4) 움직임 아님', () => {
  const a = view(SC, 20, 20);
  const other = view(scene(99), 20, 20);
  const b = a.slice();
  for (let y = 10; y < 45; y++) for (let x = 55; x < 80; x++) b[y * W + x] = other[y * W + x];
  assert.equal(classifyMotion(compareFrames(a, b)), null);
});

test('화면 대부분이 한꺼번에 바뀌면(빠르게 돌려 흐려짐) 움직임', () => {
  const a = view(SC, 20, 20);
  const b = view(scene(42), 20, 20);
  assert.equal(classifyMotion(compareFrames(a, b)), 'blur');
});

test('움직이는 동안 밀린 거리를 모으고, 잠깐 멈춰야 멈춘 것으로 봄', () => {
  const m = new MotionMeter({ settleMs: 900 });
  let t = 0;
  m.push(view(SC, 20, 20), t);
  let r = m.push(view(SC, 18, 20), (t += 100));
  assert.equal(r.started, true);
  assert.equal(r.moving, true);
  m.push(view(SC, 16, 20), (t += 100));
  r = m.push(view(SC, 16, 20), (t += 100)); // 멈춤
  assert.equal(r.moving, true, '바로 멈춘 것으로 보지 않음');
  let settled = null;
  for (let i = 0; i < 9; i++) {
    r = m.push(view(SC, 16, 20), (t += 100));
    settled ??= r.settled;
  }
  assert.equal(r.moving, false);
  assert.ok(settled);
  assert.deepEqual([settled.dx, settled.dy, settled.reliable], [4, 0, true]);
});

test('흐려질 만큼 빨리 돌렸으면 밀린 거리는 믿을 수 없다고 알려줌', () => {
  const m = new MotionMeter({ settleMs: 300 });
  m.push(view(SC, 20, 20), 0);
  m.push(view(scene(5), 20, 20), 100);
  let settled = null;
  for (let t = 200; t <= 600; t += 100) settled ??= m.push(view(scene(5), 20, 20), t).settled;
  assert.ok(settled);
  assert.equal(settled.reliable, false);
});

test('천천히 밀려도(한 번에 1칸 미만) 기준 장면과 비교해 알아챔', () => {
  const big = scene(11, W * 4 + 40, H + 40);
  // 4배 크기 장면을 줄여서 1/4칸씩 밀리는 것처럼: 4칸 밀린 큰 장면 = 작은 화면 1칸
  const small = (ox) => {
    const out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let t = 0;
        for (let k = 0; k < 4; k++) t += big.px[(y + 20) * big.w + x * 4 + k + ox];
        out[y * W + x] = t / 4;
      }
    }
    return out;
  };
  const m = new MotionMeter({ refreshMs: 5000 });
  let started = false;
  for (let i = 0; i <= 12; i++) started ||= m.push(small(20 - i), i * 100).started; // 100ms마다 1/4칸
  assert.equal(started, true);
});

test('사람이 움직이는 정도로는 기준 장면이 바뀌어도 움직임으로 보지 않음', () => {
  const m = new MotionMeter({ refreshMs: 300 });
  const a = view(SC, 20, 20);
  let moving = false;
  for (let i = 0; i < 20; i++) {
    const b = a.slice();
    const x0 = 10 + i; // 잔을 든 손이 조금씩 움직임
    for (let y = 15; y < 30; y++) for (let x = x0; x < x0 + 10; x++) b[y * W + x] = 250;
    moving ||= m.push(b, i * 100).moving;
  }
  assert.equal(moving, false);
});

test('움직였다가 원래 자리로 돌아오면 밀린 거리 0', () => {
  const m = new MotionMeter({ settleMs: 300 });
  m.push(view(SC, 20, 20), 0);
  m.push(view(SC, 17, 20), 100);
  m.push(view(SC, 14, 20), 200);
  m.push(view(SC, 17, 20), 300);
  m.push(view(SC, 20, 20), 400);
  let settled = null;
  for (let t = 500; t <= 900; t += 100) settled ??= m.push(view(SC, 20, 20), t).settled;
  assert.ok(settled);
  assert.deepEqual([settled.dx, settled.dy, settled.reliable], [0, 0, true]);
});
