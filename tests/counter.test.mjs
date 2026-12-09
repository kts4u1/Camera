import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DrinkCounter } from '../js/counter.js';

// 단위: 픽셀 / 영상 세로. 1280×720 화면이면 가로는 0 ~ 1.78.
const face = (cx, cy, w) => ({ x: cx - w / 2, y: cy - w * 0.6, w, h: w * 1.2, score: 0.9 });
const cup = (cx, cy, w = 0.05, h = 0.08, score = 0.6) => ({
  x: cx - w / 2, y: cy - h / 2, w, h, score, label: 'cup',
});

const FRAME_MS = 166; // 약 6fps

function setup(options = {}) {
  let wall = 1_000_000;
  const counter = new DrinkCounter(options, { clock: () => wall++ });
  counter.registerFaces([
    face(1.4, 0.35, 0.15), // 일부러 순서를 섞어 넣음 → 왼쪽부터 정렬돼야 함
    face(0.4, 0.35, 0.15),
    face(0.9, 0.3, 0.12),
  ], 0);
  const [A, B, C] = counter.seats;
  return { counter, A, B, C };
}

/** from~to(ms) 동안 FRAME_MS 간격으로 같은 인식 결과(또는 함수가 만든 결과)를 넣고, 발생한 이벤트를 모읍니다. */
function run(counter, from, to, dets) {
  const events = [];
  for (let t = from; t <= to; t += FRAME_MS) {
    const d = typeof dets === 'function' ? dets(t) : dets;
    events.push(...counter.updateCups(d, t).events);
  }
  return events;
}

// B의 얼굴 옆, 가슴~어깨 높이로 들어 올린 잔
const RAISED_B = cup(1.0, 0.42);
// B 앞 테이블에 놓인 잔
const TABLE_B = cup(0.9, 0.62);

test('얼굴 등록: 왼쪽부터 번호가 붙고 색이 서로 다름', () => {
  const { counter, A, B, C } = setup();
  assert.deepEqual(counter.seats.map((s) => s.name), ['동료 1', '동료 2', '동료 3']);
  assert.ok(A.cx < B.cx && B.cx < C.cx);
  assert.equal(new Set(counter.seats.map((s) => s.color)).size, 3);
});

test('잔을 들고 holdMs 이상 멈춰 있으면 그 자리 사람에게 +1', () => {
  const { counter, A, B, C } = setup();
  const events = run(counter, 0, 1500, [RAISED_B]);
  assert.equal(events.length, 1);
  assert.equal(events[0].seatId, B.id);
  assert.equal(B.count, 1);
  assert.equal(A.count + C.count, 0);
});

test('holdMs보다 짧게 들면 세지 않음', () => {
  const { counter, B } = setup({ holdMs: 800 });
  run(counter, 0, 500, [RAISED_B]);
  run(counter, 600, 2000, []);
  assert.equal(B.count, 0);
});

test('테이블 위에 놓인 잔은 아무리 오래 있어도 세지 않음', () => {
  const { counter } = setup();
  const events = run(counter, 0, 20_000, [TABLE_B]);
  assert.equal(events.length, 0);
  assert.equal(counter.total(), 0);
});

test('계속 들고 있어도 한 번만 셈', () => {
  const { counter, B } = setup();
  run(counter, 0, 30_000, [RAISED_B]);
  assert.equal(B.count, 1);
});

test('내려놓았다가 쿨다운 후 다시 들면 또 셈', () => {
  const { counter, B } = setup({ cooldownMs: 8000, rearmMs: 1500 });
  run(counter, 0, 1500, [RAISED_B]); // 1잔
  run(counter, 1666, 9000, [TABLE_B]); // 내려놓고 마시는 중
  run(counter, 9166, 11_000, [RAISED_B]); // 2잔
  assert.equal(B.count, 2);
});

test('쿨다운 안에 다시 들면 세지 않음 (흔들림/재인식에 의한 중복 방지)', () => {
  const { counter, B } = setup({ cooldownMs: 8000, rearmMs: 500 });
  run(counter, 0, 1500, [RAISED_B]);
  run(counter, 1666, 3000, [TABLE_B]);
  run(counter, 3166, 5000, [RAISED_B]);
  assert.equal(B.count, 1);
});

test('잔 인식이 잠깐 끊겨도 인증 시간이 이어짐', () => {
  const { counter, B } = setup({ holdMs: 800, gapMs: 500 });
  // 3프레임마다 1프레임씩 인식 실패
  run(counter, 0, 1500, (t) => (Math.round(t / FRAME_MS) % 3 === 2 ? [] : [RAISED_B]));
  assert.equal(B.count, 1);
});

test('흔들고 있는 잔은 세지 않음', () => {
  const { counter } = setup();
  const events = run(counter, 0, 3000, (t) => [
    cup(1.0 + 0.1 * Math.sin((t / 1000) * 2 * Math.PI), 0.42),
  ]);
  assert.equal(events.length, 0);
});

test('천천히라도 계속 움직이는 잔은 세지 않음 (멈춰야 인증)', () => {
  const { counter } = setup();
  const events = run(counter, 0, 2000, (t) => [cup(0.5 + 0.08 * Math.round(t / FRAME_MS), 0.42)]);
  assert.equal(events.length, 0);
});

test('입 앞에 댄 잔(마시는 중)은 세지 않음', () => {
  const { counter, B } = setup();
  const AT_MOUTH = cup(B.cx, B.cy + B.fh * 0.35);
  const events = run(counter, 0, 3000, [AT_MOUTH]);
  assert.equal(events.length, 0);
});

test('ignoreAtMouth=false 면 입 앞의 잔도 셈', () => {
  const { counter, B } = setup({ ignoreAtMouth: false });
  run(counter, 0, 3000, [cup(B.cx, B.cy + B.fh * 0.35)]);
  assert.equal(B.count, 1);
});

test('누구의 자리 범위에도 없는 잔은 세지 않음', () => {
  const { counter } = setup();
  const events = run(counter, 0, 3000, [cup(0.9, -0.5)]);
  assert.equal(events.length, 0);
});

test('두 사람이 동시에 잔을 보여주면 각자 +1', () => {
  const { counter, A, B, C } = setup();
  run(counter, 0, 1500, [cup(0.5, 0.47), cup(1.3, 0.47)]);
  assert.equal(A.count, 1);
  assert.equal(B.count, 0);
  assert.equal(C.count, 1);
});

test('원근 구분: 멀리 앉은 사람의 작은 잔은 가까운 사람의 큰 얼굴 근처여도 먼 사람 몫', () => {
  let wall = 0;
  const counter = new DrinkCounter({}, { clock: () => wall++ });
  // 가까운 사람(큰 얼굴)과 그 뒤쪽에 앉은 먼 사람(작은 얼굴)
  counter.registerFaces([face(0.5, 0.45, 0.3), face(0.75, 0.25, 0.07)], 0);
  const [near, far] = counter.seats;
  // 먼 사람이 자기 얼굴 아래로 들어 올린 작은 잔 (가까운 사람 얼굴과도 화면상 가까움)
  run(counter, 0, 1500, [cup(0.78, 0.33, 0.02, 0.03)]);
  assert.equal(far.count, 1);
  assert.equal(near.count, 0);
});

test('화장실 등으로 얼굴이 안 보여도 자리는 유지되고, 돌아와서 보여준 잔은 같은 사람 몫', () => {
  const { counter, B } = setup({ absentMs: 8000 });
  counter.updateFaces([face(0.4, 0.35, 0.15), face(1.4, 0.35, 0.15)], 10_000); // B 없음
  assert.equal(counter.isPresent(B, 20_000), false);
  assert.equal(counter.seats.length, 3);
  counter.updateFaces([face(0.91, 0.31, 0.12)], 60_000); // B 복귀(살짝 다른 위치)
  assert.equal(counter.isPresent(B, 60_000), true);
  run(counter, 60_000, 61_500, [RAISED_B]);
  assert.equal(B.count, 1);
});

test('주기적 얼굴 인식으로 자리 위치를 천천히 보정하되, 먼 얼굴로는 옮기지 않음', () => {
  const { counter, B } = setup({ driftAlpha: 0.5 });
  const before = B.cx;
  counter.updateFaces([face(0.95, 0.3, 0.12)], 1000);
  assert.ok(B.cx > before && B.cx < 0.95, `cx=${B.cx}`);
  const moved = B.cx;
  counter.updateFaces([face(1.6, 0.3, 0.12)], 2000); // 너무 먼 얼굴 → 무시
  assert.equal(B.cx, moved);
});

test('자리 다시 맞추기: 이름·잔 수는 그대로, 위치만 이동', () => {
  const { counter, A, B, C } = setup();
  counter.renameSeat(B.id, '민수');
  run(counter, 0, 1500, [RAISED_B]);
  const shift = 0.2; // 폰이 밀려서 모두 오른쪽으로 이동
  const res = counter.recalibrate(
    [face(0.4 + shift, 0.35, 0.15), face(0.9 + shift, 0.3, 0.12), face(1.4 + shift, 0.35, 0.15)],
    5000,
  );
  assert.equal(res.moved, 3);
  assert.equal(B.name, '민수');
  assert.equal(B.count, 1);
  assert.ok(Math.abs(B.cx - 1.1) < 1e-9);
  assert.ok(Math.abs(A.cx - 0.6) < 1e-9 && Math.abs(C.cx - 1.6) < 1e-9);
});

test('직접 추가한 자리에서도 셈', () => {
  const { counter } = setup();
  const D = counter.addSeat({ cx: 1.7, cy: 0.5, fw: 0.1 }, '지각생');
  run(counter, 0, 1500, [cup(1.66, 0.6, 0.04, 0.06)]);
  assert.equal(D.count, 1);
});

test('수동 조정과 취소', () => {
  const { counter, B } = setup();
  const [ev] = run(counter, 0, 1500, [RAISED_B]);
  assert.equal(B.count, 1);
  assert.ok(counter.undoEvent(ev.id));
  assert.equal(B.count, 0);
  assert.equal(counter.undoEvent(ev.id), false, '두 번 취소되지 않음');
  assert.equal(counter.adjust(B.id, -1), null, '0 아래로 내려가지 않음');
  counter.adjust(B.id, +1);
  counter.adjust(B.id, +1);
  assert.equal(B.count, 2);
  assert.equal(counter.total(), 2);
});

test('저장 후 불러오기', () => {
  const { counter, B } = setup();
  counter.renameSeat(B.id, '민수');
  run(counter, 0, 1500, [RAISED_B]);
  const json = JSON.parse(JSON.stringify(counter));
  const restored = DrinkCounter.fromJSON(json);
  assert.equal(restored.seats.length, 3);
  const rb = restored.getSeat(B.id);
  assert.equal(rb.name, '민수');
  assert.equal(rb.count, 1);
  assert.equal(restored.events.length, 1);
  // 불러온 뒤에도 정상적으로 셈 (쿨다운 시각이 초기화됨)
  run(restored, 0, 1500, [RAISED_B]);
  assert.equal(rb.count, 2);
});

test('느린 기기(1초에 1번 분석)에서도 잔을 놓치지 않고 셈', () => {
  const { counter, B } = setup({ gapMs: 500 });
  const events = [];
  for (let t = 0; t <= 6000; t += 1000) {
    const raised = t >= 3000 && t <= 5000;
    events.push(...counter.updateCups([raised ? RAISED_B : TABLE_B], t).events);
  }
  assert.equal(events.length, 1);
  assert.equal(B.count, 1);
});

test('한 프레임만 잡힌 잔은 holdMs가 지나도 세지 않음 (최소 2번 확인)', () => {
  const { counter, B } = setup({ holdMs: 300, gapMs: 2000 });
  counter.updateCups([RAISED_B], 0);
  counter.updateCups([], 1000);
  assert.equal(B.count, 0);
});

test('얼굴 다시 인식: 놓쳤던 사람은 새 자리로 추가, 기존 자리는 이름·잔 수 유지', () => {
  const { counter, A, B } = setup();
  counter.renameSeat(A.id, '지수');
  run(counter, 0, 1500, [RAISED_B]);
  const { moved, added } = counter.mergeFaces(
    [face(0.41, 0.35, 0.15), face(0.9, 0.3, 0.12), face(1.4, 0.35, 0.15), face(1.7, 0.4, 0.1)],
    5000,
  );
  assert.equal(moved, 3);
  assert.equal(added.length, 1);
  assert.equal(added[0].name, '동료 4');
  assert.equal(counter.seats.length, 4);
  assert.equal(A.name, '지수');
  assert.equal(B.count, 1);
});

test('잔 보여주는 구역: 들어 올린 잔은 안에, 테이블 위 잔 중심은 판정선 아래', () => {
  const { counter, B } = setup();
  const z = counter.showZone(B);
  const inside = (b) => {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    return cx >= z.x && cx <= z.x + z.w && cy >= z.y && cy <= z.y + z.h;
  };
  assert.ok(inside(RAISED_B), '들어 올린 잔이 구역 안에 있어야 함');
  assert.ok(z.y < B.cy - B.fh / 2, '구역은 얼굴 위쪽까지 포함');
  // 판정선을 낮추면(raiseLimit↑) 구역도 아래로 늘어남
  const before = z.y + z.h;
  counter.setOptions({ raiseLimit: 2.5 });
  const z2 = counter.showZone(B);
  assert.ok(z2.y + z2.h > before);
});

test('신뢰도가 낮은 인식 결과는 무시', () => {
  const { counter } = setup({ minCupScore: 0.5 });
  const events = run(counter, 0, 2000, [cup(1.0, 0.42, 0.05, 0.08, 0.3)]);
  assert.equal(events.length, 0);
});
