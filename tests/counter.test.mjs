import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DrinkCounter, classifyGlass } from '../js/counter.js';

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
  counter.startCounting(-10_000); // 카운트는 테스트 시작 10초 전에 시작된 것으로
  const [A, B, C] = counter.seats;
  return { counter, A, B, C };
}

const seatFace = (seat) => ({ x: seat.cx - seat.fw / 2, y: seat.cy - seat.fh / 2, w: seat.fw, h: seat.fh, score: 0.9 });

/**
 * from~to(ms) 동안 FRAME_MS 간격으로 같은 인식 결과(또는 함수가 만든 결과)를 넣고, 발생한 이벤트를 모읍니다.
 * 앱처럼 매 분석마다 얼굴도 확인합니다. faces: 얼굴이 카메라에 보이는 자리들 (기본: 모두)
 */
function run(counter, from, to, dets, { faces, yaw } = {}) {
  // 카운트는 테스트 시작보다 한참 전에 시작된 것으로 (시작 직후의 '처음부터 있던 물체' 판정을 피함)
  if (counter._countingSince == null) counter.startCounting(from - 10_000);
  const events = [];
  for (let t = from; t <= to; t += FRAME_MS) {
    const d = typeof dets === 'function' ? dets(t) : dets;
    const visible = faces ?? counter.seats;
    // yaw: 얼굴 방향 (0 = 카메라를 봄). 숫자 또는 (자리, 시각) => 숫자
    const mk = (seat) => (yaw == null ? seatFace(seat) : { ...seatFace(seat), yaw: typeof yaw === 'function' ? yaw(seat, t) : yaw });
    if (visible.length) counter.updateFaces(visible.map(mk), t);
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
    counter.updateFaces(counter.seats.map(seatFace), t);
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

// ───────── 소주 / 맥주 구분 ─────────

test('classifyGlass: 얼굴 대비 잔 크기로 소주/맥주 구분', () => {
  // 얼굴 박스(약 11~12cm) 대비: 소주잔 ≈ 0.5~0.6, 맥주잔 ≈ 1.0~1.3 (기본 기준 0.85)
  assert.equal(classifyGlass({ heightRatio: 0.5, aspect: 1.1 }).drink, 'soju'); // 소주잔
  assert.equal(classifyGlass({ heightRatio: 0.7, aspect: 1.2 }).drink, 'soju'); // 카메라 쪽으로 내민 소주잔
  assert.equal(classifyGlass({ heightRatio: 1.05, aspect: 1.7 }).drink, 'beer'); // 맥주잔
  assert.equal(classifyGlass({ heightRatio: 1.3, aspect: 1.25 }).drink, 'beer'); // 500cc 손잡이 잔
  // 경계 근처에서는 모양이 결정: 길쭉하면 맥주, 납작하면 소주
  assert.equal(classifyGlass({ heightRatio: 0.78, aspect: 1.8 }).drink, 'beer');
  assert.equal(classifyGlass({ heightRatio: 0.92, aspect: 1.0 }).drink, 'soju');
  // 기준값을 바꾸면 판정도 바뀜
  assert.equal(classifyGlass({ heightRatio: 0.9, aspect: 1.3 }).drink, 'beer');
  assert.equal(classifyGlass({ heightRatio: 0.9, aspect: 1.3 }, 1.0).drink, 'soju');
});

// B 얼굴(fh=0.144) 옆으로 든 소주잔(높이 ≈ 얼굴의 0.38)과 맥주잔(≈ 0.9)
const SOJU_B = cup(1.0, 0.42, 0.05, 0.055);
const BEER_B = cup(1.02, 0.45, 0.07, 0.13);

test('소주잔을 보여주면 소주 +1, 맥주잔을 보여주면 맥주 +1', () => {
  const { counter, B } = setup({ cooldownMs: 3000 });
  const [e1] = run(counter, 0, 1500, [SOJU_B]);
  run(counter, 1666, 4000, [TABLE_B]);
  const [e2] = run(counter, 4166, 6000, [BEER_B]);
  assert.equal(e1.drink, 'soju');
  assert.equal(e2.drink, 'beer');
  assert.deepEqual(B.counts, { soju: 1, beer: 1 });
  assert.equal(B.count, 2);
  assert.deepEqual(counter.totals(), { soju: 1, beer: 1 });
});

test('거리가 달라도 같은 소주잔은 소주: 멀리 앉아 작게 보이는 맥주잔도 맥주', () => {
  let wall = 0;
  const counter = new DrinkCounter({}, { clock: () => wall++ });
  // 가까운 사람(얼굴 0.3)과 먼 사람(얼굴 0.08)
  counter.registerFaces([face(0.4, 0.45, 0.3), face(1.3, 0.3, 0.08)], 0);
  const [near, far] = counter.seats;
  // 가까운 사람의 소주잔은 화면에서 크게(0.14) 보이지만 얼굴 대비로는 작음(0.39)
  run(counter, 0, 1500, [cup(0.65, 0.62, 0.12, 0.14)]);
  // 먼 사람의 맥주잔은 화면에서 작게(0.085) 보이지만 얼굴 대비로는 큼(0.89)
  run(counter, 0, 1500, [cup(1.38, 0.36, 0.045, 0.085)]);
  assert.deepEqual(near.counts, { soju: 1, beer: 0 });
  assert.deepEqual(far.counts, { soju: 0, beer: 1 });
});

test('잔 종류 고정(모두 소주) 설정이면 큰 잔도 소주로 셈', () => {
  const { counter, B } = setup({ drinkMode: 'soju' });
  run(counter, 0, 1500, [BEER_B]);
  assert.deepEqual(B.counts, { soju: 1, beer: 0 });
});

test('인증 중인 잔의 종류 추정이 화면 표시용으로 제공됨', () => {
  const { counter, B } = setup({ holdMs: 2000 });
  counter.updateFaces([seatFace(B)], 0);
  const res = counter.updateCups([BEER_B], 0);
  counter.updateFaces([seatFace(B)], 166);
  counter.updateCups([BEER_B], 166);
  counter.updateFaces([seatFace(B)], 332);
  const view = counter.updateCups([BEER_B], 332).tracks[0];
  assert.equal(res.tracks[0].state, 'holding');
  assert.equal(view.drink, 'beer');
  assert.ok(view.heightRatio > 0.8);
});

test('잘못 판정한 기록의 종류를 바꾸면 잔 수가 옮겨가고, 취소도 바뀐 종류에서 빠짐', () => {
  const { counter, B } = setup();
  const [ev] = run(counter, 0, 1500, [SOJU_B]);
  assert.ok(counter.setEventDrink(ev.id, 'beer'));
  assert.deepEqual(B.counts, { soju: 0, beer: 1 });
  assert.equal(counter.setEventDrink(ev.id, 'beer'), false, '같은 종류로는 변화 없음');
  counter.undoEvent(ev.id);
  assert.deepEqual(B.counts, { soju: 0, beer: 0 });
  assert.equal(B.count, 0);
});

test('수동 조정은 종류별로', () => {
  const { counter, B } = setup();
  counter.adjust(B.id, +1, 'beer');
  counter.adjust(B.id, +1, 'beer');
  counter.adjust(B.id, +1, 'soju');
  assert.equal(counter.adjust(B.id, -1, 'soju')?.delta, -1);
  assert.equal(counter.adjust(B.id, -1, 'soju'), null, '소주는 0 아래로 안 내려감');
  assert.deepEqual(B.counts, { soju: 0, beer: 2 });
  assert.equal(B.count, 2);
});

test('종류 구분 이전 형식으로 저장된 기록은 소주로 불러옴', () => {
  const old = {
    version: 1,
    seats: [{ id: 's1', name: '민수', color: '#fff', cx: 0.5, cy: 0.3, fw: 0.1, fh: 0.12, count: 4 }],
    events: [{ id: 'e1', type: 'auto', seatId: 's1', seatName: '민수', delta: 1, at: 1, cancelled: false }],
  };
  const c = DrinkCounter.fromJSON(old);
  assert.deepEqual(c.seats[0].counts, { soju: 4, beer: 0 });
  assert.equal(c.seats[0].count, 4);
  assert.equal(c.events[0].drink, 'soju');
});

test('화면 방향이 바뀌면 얼굴 수가 같을 때 왼쪽부터 순서대로 자리를 다시 짝지음', () => {
  const { counter, A, B, C } = setup();
  counter.renameSeat(A.id, '지수');
  counter.adjust(C.id, +1, 'beer');
  // 세로 화면: 같은 사람들이 더 좁은 화면에 다른 위치·크기로 보임
  const ok = counter.reassignByOrder([face(0.45, 0.6, 0.09), face(0.15, 0.62, 0.1), face(0.3, 0.55, 0.07)], 100);
  assert.ok(ok);
  assert.ok(Math.abs(A.cx - 0.15) < 1e-9 && Math.abs(B.cx - 0.3) < 1e-9 && Math.abs(C.cx - 0.45) < 1e-9);
  assert.equal(A.name, '지수');
  assert.deepEqual(C.counts, { soju: 0, beer: 1 });
  assert.equal(counter.reassignByOrder([face(0.2, 0.5, 0.1)]), false, '수가 다르면 하지 않음');
});

test('신뢰도가 낮은 인식 결과는 무시', () => {
  const { counter } = setup({ minCupScore: 0.5 });
  const events = run(counter, 0, 2000, [cup(1.0, 0.42, 0.05, 0.08, 0.3)]);
  assert.equal(events.length, 0);
});

// ───────── 등지고 앉은 사람 / 옆모습 / 고정된 물체 ─────────

test('얼굴이 안 보이면(등지고 앉음) 잔을 들어도 세지 않고, 뒤돌아 얼굴이 보이면 셈', () => {
  const { counter, A, B, C } = setup();
  // B는 등지고 앉아 얼굴이 안 보임(등록 때 한 번 뒤돌아봤던 것은 5초 전): A, C 얼굴만 보이는 상태로 잔을 듦
  const e1 = run(counter, 5000, 7000, [RAISED_B], { faces: [A, C] });
  assert.equal(e1.length, 0);
  assert.equal(B.count, 0);
  const view = counter.updateCups([RAISED_B], 7100).tracks[0];
  assert.equal(view.state, 'noface', '얼굴을 기다리는 중으로 표시');
  // 계속 들고 있는 채로 뒤돌아봄 → 카메라를 본 채로 holdMs(0.5초) 지나면 셈
  const e2 = run(counter, 7200, 7900, [RAISED_B]);
  assert.equal(e2.length, 1);
  assert.equal(B.count, 1);
});

test('requireFace=false 면 얼굴이 안 보여도 셈', () => {
  const { counter, A, B, C } = setup({ requireFace: false });
  run(counter, 5000, 6500, [RAISED_B], { faces: [A, C] });
  assert.equal(B.count, 1);
});

test('등지고 앉은 사람의 뒤통수 근처에 보이는 잔은 그 뒤에 앉아 얼굴이 보이는 사람 몫', () => {
  // 카메라 쪽: 가까이 등지고 앉은 N(얼굴이 크고 아래쪽), 맞은편: 멀리 앉은 F
  const counter = new DrinkCounter();
  counter.registerFaces([face(0.8, 0.75, 0.3), face(0.95, 0.3, 0.1)], 0); // 처음에 N도 뒤돌아 등록
  counter.startCounting(-10_000);
  const N = counter.seats.find((s) => s.fw > 0.2);
  const F = counter.seats.find((s) => s.fw < 0.2);
  counter.setTurned(N.id, true);
  // F가 든 잔(F 얼굴 크기에 맞는 잔)이 화면상 N 머리 쪽과 F 사이에 보임
  run(counter, 0, 1500, [cup(1.0, 0.48, 0.06, 0.09)], { faces: [F] });
  assert.equal(F.count, 1);
  assert.equal(N.count, 0);
  // N이 뒤돌아 큰 맥주잔을 들면 N 몫
  run(counter, 10_000, 11_500, [cup(1.1, 0.85, 0.15, 0.36)], { faces: [N, F] });
  assert.equal(N.count, 1);
  assert.equal(N.counts.beer, 1);
});

test('카운트 시작 때부터 있던 잔처럼 보이는 물체(옷깃 등 오인식)는 세지 않음', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  const events = run(counter, 0, 6000, [RAISED_B]);
  assert.equal(events.length, 0);
  assert.equal(B.count, 0);
  // 그 물체가 있어도, 다른 위치에 새로 든 잔은 셈
  run(counter, 6166, 8000, [RAISED_B, cup(1.05, 0.5, 0.05, 0.06)]);
  assert.equal(B.count, 1);
});

test('느린 기기에서 첫 분석이 늦게 끝나도, 첫 분석에 보인 물체는 고정된 물체로 봄', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  // 첫 분석이 카운트 시작 2초 뒤에야 끝남 (1초에 한 번 분석)
  for (let t = 2000; t <= 8000; t += 1000) {
    counter.updateFaces([seatFace(B)], t);
    counter.updateCups([RAISED_B], t);
  }
  assert.equal(B.count, 0);
});

test('잔을 드는 중(움직이는 중)인 자리도 미리 얼굴 확인 대상', () => {
  const { counter, A, B, C } = setup();
  // 테이블에서 얼굴 옆으로 크게 움직이는 잔
  run(counter, 0, 166, (t) => [t === 0 ? TABLE_B : RAISED_B], { faces: [A, C] });
  assert.equal(counter.tracks[0]?.state, 'moving');
  assert.deepEqual(counter.seatsNeedingFace().map((s) => s.id), [B.id]);
});

test('잔 인식 결과만으로 잔이 들린 자리를 알려줌 (같은 분석 안에서 얼굴을 바로 확인하려고)', () => {
  const { counter, B } = setup();
  assert.deepEqual(counter.seatsWithRaisedCups([RAISED_B], 0).map((s) => s.id), [B.id]);
  assert.deepEqual(counter.seatsWithRaisedCups([TABLE_B], 0), []);
  assert.deepEqual(counter.seatsWithRaisedCups([{ ...RAISED_B, score: 0.1 }], 0), []);
});

test('점수가 낮아 안 세던 물체가 한 자리에 오래 있다가 점수가 올라가도 세지 않음', () => {
  const { counter, B } = setup();
  run(counter, 0, 5000, [{ ...RAISED_B, score: 0.2 }]); // 기준(0.3) 미만으로 계속 보임
  const events = run(counter, 5166, 8000, [RAISED_B]);
  assert.equal(events.length, 0);
  assert.equal(B.count, 0);
});

test('돌아앉은 자리 표시는 저장·불러오기에 유지됨', () => {
  const { counter, B } = setup();
  counter.setTurned(B.id, true);
  const copy = DrinkCounter.fromJSON(JSON.parse(JSON.stringify(counter.toJSON())));
  assert.equal(copy.getSeat(B.id).turned, true);
  assert.equal(copy.seats.filter((s) => s.turned).length, 1);
});

test('잔을 들고 있는 자리는 매번 얼굴(카메라를 보는지) 확인 대상, 내려놓으면 제외', () => {
  const { counter, A, B, C } = setup();
  run(counter, 2500, 2800, [RAISED_B], { faces: [A, C] });
  assert.deepEqual(counter.seatsNeedingFace().map((s) => s.id), [B.id]);
  run(counter, 2966, 5000, []);
  assert.deepEqual(counter.seatsNeedingFace(), []);
});

// 세 사람이 각자 얼굴 옆으로 든 잔 (A, C 는 얼굴이 크고 아래쪽)
const RAISED_A = cup(0.5, 0.47);
const RAISED_C = cup(1.5, 0.47);

test('건배처럼 다 같이 잔을 들어도 서로 마주 보면(카메라를 안 보면) 세지 않고 원도 안 뜸', () => {
  const { counter } = setup();
  const events = run(counter, 0, 3000, [RAISED_A, RAISED_B, RAISED_C], { yaw: (seat) => (seat.cx < 0.9 ? 0.8 : -0.8) });
  assert.equal(events.length, 0);
  const views = counter.updateCups([RAISED_A, RAISED_B, RAISED_C], 3100).tracks;
  assert.equal(views.length, 3);
  for (const v of views) {
    assert.equal(v.state, 'noface');
    assert.equal(v.progress, 0, '인증 원이 차지 않음');
  }
});

test('셋이 잔을 들었는데 카메라를 보는 B만 셈', () => {
  const { counter, A, B, C } = setup();
  run(counter, 0, 2000, [RAISED_A, RAISED_B, RAISED_C], { yaw: (seat) => (seat === B ? 0.1 : 0.8) });
  assert.equal(B.count, 1);
  assert.equal(A.count + C.count, 0);
});

test('카메라를 보다가 고개를 돌리면 인증 시간이 처음부터 다시', () => {
  const { counter, B } = setup();
  // 0.3초 보다가 0.8초 동안 고개를 돌림
  const e1 = run(counter, 0, 1100, [RAISED_B], { yaw: (seat, t) => (t < 300 ? 0 : 0.9) });
  assert.equal(e1.length, 0);
  // 다시 보기 시작해서 holdMs(0.5초)가 안 됨
  const e2 = run(counter, 1166, 1500, [RAISED_B], { yaw: 0 });
  assert.equal(e2.length, 0);
  // 계속 보면 셈
  const e3 = run(counter, 1666, 2000, [RAISED_B], { yaw: 0 });
  assert.equal(e3.length, 1);
});

test('돌아보는 순간 얼굴이 한 번 안 잡혀도, 그동안 잔을 들고 있던 시간은 인정 (느린 기기)', () => {
  const { counter, B } = setup();
  // 1.2초에 한 번 분석. 첫 분석에서는 얼굴이 안 잡히고(돌아보는 중), 다음 분석에서 카메라를 보는 얼굴이 잡힘
  counter.updateFaces([], 0);
  counter.updateCups([RAISED_B], 0);
  assert.equal(B.count, 0, '얼굴이 확인되기 전에는 세지 않음');
  counter.updateFaces([seatFace(B)], 1200);
  counter.updateCups([RAISED_B], 1200);
  assert.equal(B.count, 1);
});

test('고개를 돌린 얼굴이 보이는 동안 든 시간은 인정하지 않음 (느린 기기)', () => {
  const { counter, B } = setup();
  counter.updateFaces([{ ...seatFace(B), yaw: 0.9 }], 0);
  counter.updateCups([RAISED_B], 0);
  counter.updateFaces([{ ...seatFace(B), yaw: 0 }], 1200);
  counter.updateCups([RAISED_B], 1200);
  assert.equal(B.count, 0, '카메라를 본 지 얼마 안 됨');
  counter.updateFaces([{ ...seatFace(B), yaw: 0 }], 2400);
  counter.updateCups([RAISED_B], 2400);
  assert.equal(B.count, 1);
});

test('등진 채 잔을 들고 있다가 뒤돌아 카메라를 보면 바로 셈', () => {
  const { counter, B } = setup();
  counter.setTurned(B.id, true);
  run(counter, 0, 3000, [RAISED_B], { faces: [] }); // 얼굴이 안 보임 (등짐)
  assert.equal(B.count, 0);
  run(counter, 3166, 3500, [RAISED_B]); // 뒤돌아 봄
  assert.equal(B.count, 1);
});

test('얼굴 인식이 한 번씩 얼굴을 놓쳐도 카메라를 보는 중으로 봐 줌', () => {
  const { counter, B } = setup();
  let n = 0;
  for (let t = 0; t <= 1500; t += FRAME_MS) {
    if (n++ % 2 === 0) counter.updateFaces([seatFace(B)], t); // 두 번에 한 번만 얼굴이 잡힘
    counter.updateCups([RAISED_B], t);
  }
  assert.equal(B.count, 1);
});

test('카운트 시작 때 들고 있던 잔도, 내려놨다가 다시 들면 셈', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  run(counter, 0, 3000, [RAISED_B]); // 시작할 때부터 들고 있음 → 무시
  assert.equal(B.count, 0);
  run(counter, 3166, 12_000, [TABLE_B]); // 내려놓고 한동안(6초 넘게) 그 자리에서 사라짐
  run(counter, 12_166, 14_000, [cup(1.01, 0.43)]); // 비슷한 자리에 다시 듦 (손으로 들면 정확히 같은 위치는 아님)
  assert.equal(B.count, 1);
});

test('카운트 시작 때 또렷하게 보이던 잔은 정확히 같은 위치에 다시 들어도 셈', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  run(counter, 0, 3000, [RAISED_B]);
  run(counter, 3166, 12_000, []);
  run(counter, 12_166, 14_000, [RAISED_B]);
  assert.equal(B.count, 1);
});

test('오래(6초 넘게) 끊겼다가 거의 같은 위치에 다시 나타나는 고정 물체도 계속 무시', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  run(counter, 0, 3000, [{ ...RAISED_B, score: 0.2 }]); // 시작 때부터 있던 오인식 (점수 낮음)
  run(counter, 3166, 12_000, []); // 9초 동안 인식이 끊김
  // 같은 자리에 점수가 높게 다시 잡힘
  const events = run(counter, 12_166, 15_000, [{ ...RAISED_B, x: RAISED_B.x + 0.002, score: 0.48 }]);
  assert.equal(events.length, 0);
  assert.equal(B.count, 0);
});

test('입에 대고 오래 마신 뒤 천천히 내려 가슴 앞에서 보여줘도 셈 (분석이 빠른 기기)', () => {
  const { counter, B } = setup();
  const MOUTH_B = cup(0.9, 0.36);
  run(counter, 0, 4500, [MOUTH_B]); // 4.5초 동안 마심
  const t0 = 4666;
  const glide = FRAME_MS * 10; // 1.7초에 걸쳐 입에서 가슴 앞으로 천천히
  run(counter, t0, t0 + glide, (t) => {
    const k = Math.min(1, (t - t0) / glide);
    return [cup(0.9 + 0.1 * k, 0.36 + 0.06 * k)];
  });
  run(counter, t0 + glide + FRAME_MS, t0 + glide + 1500, [RAISED_B]);
  assert.equal(B.count, 1);
});

test('카메라를 안 보고 잔을 오래 들고 있다가 카메라를 보면 셈', () => {
  const { counter, B } = setup();
  run(counter, 0, 6000, [RAISED_B], { yaw: 0.8 }); // 6초 동안 잔을 든 채 옆 사람과 이야기
  assert.equal(B.count, 0);
  run(counter, 6166, 7500, [RAISED_B], { yaw: 0 });
  assert.equal(B.count, 1);
});

test('세어진 잔은 오래 들고 있었어도, 내려놨다가 같은 자리에 다시 들면 또 셈', () => {
  const { counter, B } = setup();
  run(counter, 0, 6000, [RAISED_B]); // 세어진 뒤에도 6초 동안 들고 있음
  assert.equal(B.count, 1);
  run(counter, 6166, 14_000, []);
  run(counter, 14_166, 16_000, [RAISED_B]);
  assert.equal(B.count, 2);
});

test('잠깐(몇 초) 사라졌다 다시 나타나는 고정 물체는 계속 무시', () => {
  const { counter, B } = setup();
  counter.startCounting(0);
  // 시작 때부터 있던 오인식이 3초씩 끊겼다 나타나기를 반복
  run(counter, 0, 20_000, (t) => (Math.floor(t / 3000) % 2 === 0 ? [RAISED_B] : []));
  assert.equal(B.count, 0);
});

test('폰이 밀린 뒤 자리 다시 맞추기: 밀린 만큼 옮긴 곳의 얼굴과 짝지음', () => {
  const { counter, A, B, C } = setup();
  const base = counter.seatGeometry();
  // 폰이 돌아가 화면이 왼쪽으로 0.3 밀림
  const faces = [A, B, C].map((s) => face(s.cx - 0.3, s.cy, s.fw));
  assert.equal(counter.realign(faces, { base, dx: -0.3, dy: 0 }, 0), true);
  assert.ok(Math.abs(A.cx - 0.1) < 1e-9 && Math.abs(C.cx - 1.1) < 1e-9);
  assert.deepEqual(counter.seats.map((s) => s.name), ['동료 1', '동료 2', '동료 3']);
});

test('자리 다시 맞추기: 얼굴이 엉뚱한 곳에 있으면 맞추지 않음', () => {
  const { counter, A } = setup();
  const before = counter.seatGeometry();
  assert.equal(counter.realign([face(0.2, 0.8, 0.15)], {}, 0), false);
  assert.deepEqual(counter.seatGeometry(), before);
  // 한 명만 자리를 비운 건 괜찮음 (세 자리 이상)
  const two = counter.seats.slice(1).map((s) => face(s.cx, s.cy, s.fw));
  assert.equal(counter.realign(two, {}, 0), true);
  assert.equal(A.cx, before[0].cx);
});

test('자리 다시 맞추기: 등진 자리는 얼굴이 없어도 됨', () => {
  const { counter, A, B, C } = setup();
  counter.setTurned(C.id, true);
  assert.equal(counter.realign([A, B].map((s) => face(s.cx, s.cy, s.fw)), {}, 0), true);
});

test('한 사람의 센 잔 추적이 끊겼다가 다른 사람 잔과 이어져도, 그 사람 잔은 따로 셈', () => {
  const { counter, A, C } = setup();
  // C 쪽에 크게 잡힌 잔(손까지 같이 잡힌 넓은 박스)을 셈
  run(counter, 0, 1500, [cup(1.5, 0.47, 0.3, 0.2)]);
  assert.equal(C.count, 1);
  // C 잔은 안 보이고, A가 잔을 듦 → 넓은 박스 추적이 A 잔과 이어질 수 있음
  run(counter, 1666, 4000, [RAISED_A]);
  assert.equal(A.count, 1);
});

test('먼 자리의 큰 오인식 추적이 다른 사람이 든 작은 잔으로 건너가 붙지 않음 (느린 기기)', () => {
  const { counter, A } = setup();
  // 분석이 1.35초에 한 번뿐인 느린 기기: 잔이 두 번 보이면 바로 세어져야 함
  const step = 1350;
  const big = cup(1.31, 0.45, 0.25, 0.3, 0.34); // C 쪽 옷깃·장식 같은, 크고 점수 낮은 오인식
  const soju = cup(0.5, 0.45, 0.045, 0.06); // A가 든 작은 소주잔 (화면 반대편)
  let t = 0;
  const tick = (dets) => {
    counter.updateFaces(counter.seats.map(seatFace), t);
    counter.updateCups(dets, t);
    t += step;
  };
  for (let i = 0; i < 4; i++) tick([big]);
  // 큰 오인식이 안 잡힌 순간 A가 잔을 듦 → 큰 추적에 이어 붙으면 '움직이는 중'이 되어 한 번을 손해 봄
  tick([soju]);
  tick([soju]);
  assert.equal(A.count, 1, 'A 잔은 두 번 보였으니 세어져야 함');
});
