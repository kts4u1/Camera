// 잔 카운트 판정 로직 (화면·AI와 무관한 순수 로직이라 단위 테스트가 가능합니다).
//
// 좌표 단위: 모든 좌표는 "픽셀 / 영상 세로 길이"로 나눈 값입니다.
//   가로·세로가 같은 비율로 줄어들어 거리 계산이 왜곡되지 않고, 해상도가 바뀌어도 저장된 자리가 유지됩니다.
//
// 동작 방식
//   1. 자리(seat) 등록: 시작할 때 인식된 얼굴 위치가 곧 그 사람의 자리가 됩니다.
//      이후에는 얼굴을 다시 알아보는 게 아니라 "그 위치 = 그 사람"으로 판단합니다.
//      그래서 화장실에 다녀와 잠시 자리가 비어도 자리와 잔 수는 그대로 유지됩니다.
//   2. 잔 추적: 프레임마다 인식된 잔을 이전 프레임의 잔과 이어 붙여 추적합니다.
//   3. 인증 판정: 잔이 어떤 자리의 손이 닿는 범위 안에서, 테이블보다 높이(얼굴 근처까지) 들린 채로
//      holdMs 동안 거의 움직이지 않으면 "빈 잔을 보여줬다"고 보고 그 자리 사람에게 +1 합니다.
//   4. 중복 방지: 한 번 센 잔은 내려놓았다가(rearmMs) 다시 들어야 또 셀 수 있고,
//      같은 사람은 cooldownMs 안에 두 번 세지 않습니다.
//   5. 카메라 보기 확인(requireFace): 잔을 든 사람의 얼굴이 카메라 쪽을 보고 있는 동안에만 인증 시간이 흐릅니다.
//      건배할 때처럼 잔을 들고 서로 마주 보는 사람은 세지 않고(원도 안 뜸), 카메라를 보며 잔을 든 사람만 셉니다.
//      카메라를 등지고 앉은 사람·옆모습만 보이는 사람도 뒤돌아(고개를 돌려) 얼굴과 잔을 함께 보여주면 셀 수 있고,
//      얼굴이 안 보이는 자리 근처에서 다른 사람이 든 잔이 잘못 세지는 것도 막습니다.
//   6. 고정된 물체 무시: 처음부터 있었거나 한 자리에 오래 있는 '잔처럼 보이는 것'(옷깃·벽 장식 등 오인식)은 세지 않습니다.

import { center, iou } from './geometry.js';

export const DEFAULT_OPTIONS = Object.freeze({
  /** 잔을 들고(카메라를 보면서) 있어야 인증되는 시간(ms) */
  holdMs: 500,
  /** 같은 사람이 다시 카운트될 수 있을 때까지의 최소 간격(ms) */
  cooldownMs: 8000,
  /** 이 점수보다 낮은 잔 인식 결과는 무시 */
  minCupScore: 0.3,
  /** 자리 범위: 얼굴 중심에서 얼굴 너비의 몇 배 거리까지를 그 사람의 손이 닿는 범위로 볼지 */
  reach: 4,
  /**
   * 잔 중심이 얼굴 중심보다 (얼굴 높이 × 이 값) 이상 아래에 있으면 '테이블 위에 놓인 잔'으로 봄.
   * 얼굴 박스(눈썹~턱) 기준으로 어깨 ≈ 1.1~1.4, 가슴 ≈ 1.5~2.0, 테이블 위 잔 ≈ 2.3 이상.
   */
  raiseLimit: 1.8,
  /** 한 번의 분석 사이에 잔이 (얼굴 너비 × 이 값) 이상 움직이면 '흔드는 중'으로 보고 인증 시간을 초기화 */
  maxMove: 0.6,
  /** 잔 인식이 이 시간(ms) 이내로 끊겼다가 다시 잡히면 같은 잔으로 이어서 추적 */
  gapMs: 500,
  /** 센 잔을 이 시간(ms) 이상 내려놓아야 다시 셀 수 있음 */
  rearmMs: 1500,
  /** 잔이 입 앞에 있으면(마시는 중) 인증으로 보지 않음 */
  ignoreAtMouth: true,
  /** 얼굴이 보일 때 자리 위치를 따라가는 정도(0~1). 폰이 살짝 밀리거나 자세가 바뀌어도 자리를 유지 */
  driftAlpha: 0.15,
  /** 자리 위치 보정은 자리에서 (얼굴 너비 × 이 값) 이내의 얼굴로만 */
  driftMaxDist: 1.2,
  /** 이 시간(ms) 이상 얼굴이 안 보이면 '자리 비움'으로 표시 (카운트는 계속 가능) */
  absentMs: 8000,
  /** 잔을 들었을 때 그 자리의 얼굴이 카메라에 보여야 셈 (등지거나 옆으로 앉은 사람은 돌아봐야 셈) */
  requireFace: true,
  /** '얼굴이 보인다'로 인정하는 최근 시간(ms). 분석이 느린 기기에서는 자동으로 늘어남 */
  faceRecentMs: 1500,
  /** 카메라를 보는 얼굴이 이 시간(ms) 안에 잡혔으면 '카메라를 보는 중'으로 봄 (분석이 느리면 그만큼 늘림) */
  lookMs: 700,
  /**
   * 얼굴이 이만큼까지 돌아가 있어도 '카메라를 본다'고 봄. 코끝이 두 눈 가운데에서 벗어난 정도(눈 사이 거리 기준)로,
   * 정면 ≈ 0, 고개를 30° 돌리면 ≈ 0.3, 45° ≈ 0.5 정도.
   */
  maxYaw: 0.45,
  /**
   * 같은 자리에서 이 시간(ms) 넘게 보인 물체는 '고정된 물체(오인식)'로 보고 세지 않음.
   * 카메라를 안 보는 사람 자리의 물체는 시간을 재지 않음 (잔을 든 채 이야기하다가 카메라를 봐도 세지도록)
   */
  staticMs: 4000,
  /**
   * 낮은 점수로 깜빡이던 고정된 물체(오인식)는 인식이 한동안(이 시간까지) 끊겼다가 거의 같은 위치
   * (겹침 fixtureIou 이상)에 다시 나타나도 계속 고정된 물체로 봄. 점수가 또렷했던 물체(카운트 시작 때
   * 들고 있던 진짜 잔 등)는 끊겼다 다시 나타나면 새로 든 잔으로 봄.
   */
  fixtureMemoryMs: 120_000,
  fixtureIou: 0.7,
  /** 카운트 시작 후 이 시간(ms) 안에 이미 있던 물체도 고정된 물체로 봄 (카운트 시작 전부터 있던 것) */
  warmupMs: 1500,
  /**
   * 느린 기기에서는 첫 분석이 warmupMs 안에 끝나지 않을 수 있어서, 카운트 시작 후 첫 분석(이만큼)은
   * (warmupMaxMs 안이면) 시간과 상관없이 '처음부터 있던 물체'를 기록하는 데 씀
   */
  warmupAnalyses: 1,
  warmupMaxMs: 6000,
  /** 잔 종류: 'auto' 크기로 자동 구분 / 'soju' 모두 소주 / 'beer' 모두 맥주 */
  drinkMode: 'auto',
  /**
   * 잔 높이가 얼굴 높이의 이 비율 이상이면 맥주잔으로 봄.
   * AI 얼굴 박스는 눈썹~입 아래 정도(실제 약 11~12cm)를 잡습니다. 이 박스 대비
   * 소주잔(약 6cm) ≈ 0.5~0.6, 맥주잔(11~15cm) ≈ 1.0~1.3. 잔을 카메라 쪽으로 내밀면 둘 다 조금 커 보이므로
   * 그 사이인 0.85를 기본값으로 씀.
   */
  beerSizeRatio: 0.85,
});

export const DRINKS = Object.freeze({
  soju: { label: '소주', icon: '🍶' },
  beer: { label: '맥주', icon: '🍺' },
});

/** 소주 한 병(360ml)을 소주잔(약 50ml)으로 따른 잔 수 */
export const SOJU_GLASSES_PER_BOTTLE = 7;

function median(values) {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/**
 * 잔 크기로 소주/맥주를 구분합니다.
 * 화면 속 잔 크기는 거리에 따라 달라지므로, 그 사람 얼굴 높이에 대한 잔 높이 비율(heightRatio)을 씁니다.
 * 잔 모양(세로/가로 비율)도 조금 참고합니다: 맥주잔은 길쭉하고, 소주잔은 높이와 폭이 비슷합니다.
 * @param {{ heightRatio: number, aspect: number }} glass
 * @returns {{ drink: 'soju'|'beer', score: number }} score ≥ 1 이면 맥주
 */
export function classifyGlass({ heightRatio, aspect }, beerSizeRatio = DEFAULT_OPTIONS.beerSizeRatio) {
  let score = heightRatio / beerSizeRatio;
  if (aspect >= 1.4) score *= 1.15;
  else if (aspect <= 1.15) score *= 0.87;
  return { drink: score >= 1 ? 'beer' : 'soju', score };
}

export const SEAT_COLORS = [
  '#ff6b6b', '#4dabf7', '#ffd43b', '#69db7c', '#da77f2', '#ff922b',
  '#38d9a9', '#f783ac', '#a9e34b', '#748ffc', '#ffa8a8', '#66d9e8',
];

let idSeq = 0;
function newId(prefix) {
  idSeq += 1;
  return `${prefix}${Date.now().toString(36)}${idSeq.toString(36)}`;
}

function faceToGeometry(face) {
  const c = center(face);
  return { cx: c.x, cy: c.y, fw: face.w, fh: face.h };
}

/** 얼굴 박스와 자리를 1:1로 짝지음 (가까운 순서대로 욕심쟁이 방식). */
function matchFaces(seats, faces, maxDist, sizeRange) {
  const pairs = [];
  seats.forEach((seat, si) => {
    faces.forEach((face, fi) => {
      const c = center(face);
      const d = Math.hypot(c.x - seat.cx, c.y - seat.cy) / seat.fw;
      const ratio = face.w / seat.fw;
      if (d <= maxDist && ratio >= sizeRange[0] && ratio <= sizeRange[1]) {
        pairs.push({ si, fi, d });
      }
    });
  });
  pairs.sort((a, b) => a.d - b.d);
  const usedS = new Set();
  const usedF = new Set();
  const out = [];
  for (const p of pairs) {
    if (usedS.has(p.si) || usedF.has(p.fi)) continue;
    usedS.add(p.si);
    usedF.add(p.fi);
    out.push(p);
  }
  return out;
}

export class DrinkCounter {
  constructor(options = {}, { clock = () => Date.now() } = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.clock = clock;
    this.seats = [];
    this.tracks = [];
    this.events = [];
  }

  setOptions(options) {
    Object.assign(this.options, options);
  }

  // ───────────────────────── 자리 ─────────────────────────

  _nextColor() {
    const used = new Set(this.seats.map((s) => s.color));
    return SEAT_COLORS.find((c) => !used.has(c)) ?? SEAT_COLORS[this.seats.length % SEAT_COLORS.length];
  }

  _makeSeat(geom, name) {
    return {
      id: newId('s'),
      name,
      color: this._nextColor(),
      ...geom,
      count: 0, // 전체 잔 수 (= counts.soju + counts.beer)
      counts: { soju: 0, beer: 0 },
      turned: false, // 카메라를 등지거나 옆으로 앉아 평소 얼굴이 안 보이는 자리
      lastSeenAt: null,
      lastLookAt: null,
      lastTurnedAt: null,
      lastYaw: null,
      lastCountAt: -Infinity,
    };
  }

  /** 인식된 얼굴들로 자리를 새로 만듭니다(기존 자리·기록은 지움). 왼쪽부터 번호를 붙입니다. */
  registerFaces(faces, now = null) {
    this.seats = [];
    this.tracks = [];
    this.events = [];
    const sorted = [...faces].sort((a, b) => center(a).x - center(b).x);
    for (const face of sorted) {
      const seat = this._makeSeat(faceToGeometry(face), `동료 ${this.seats.length + 1}`);
      seat.lastSeenAt = now;
      this.seats.push(seat);
    }
    return this.seats;
  }

  /** 얼굴이 안 잡힌 사람을 위해 직접 자리를 추가합니다. */
  addSeat(geom, name) {
    const seat = this._makeSeat(
      { cx: geom.cx, cy: geom.cy, fw: geom.fw, fh: geom.fh ?? geom.fw * 1.2 },
      name ?? `동료 ${this.seats.length + 1}`,
    );
    this.seats.push(seat);
    return seat;
  }

  removeSeat(id) {
    this.seats = this.seats.filter((s) => s.id !== id);
    for (const t of this.tracks) if (t.seatId === id) t.seatId = null;
  }

  renameSeat(id, name) {
    const seat = this.getSeat(id);
    if (seat) seat.name = name;
  }

  /** 평소 얼굴이 안 보이는 자리(카메라를 등지거나 옆으로 앉음)로 표시. 화면 표시에만 쓰이고 판정은 같음 */
  setTurned(id, turned) {
    const seat = this.getSeat(id);
    if (seat) seat.turned = !!turned;
  }

  getSeat(id) {
    return this.seats.find((s) => s.id === id) ?? null;
  }

  /**
   * 폰이 움직였을 때 등 자리를 다시 맞춥니다. 이름과 잔 수는 유지하고 위치만 새 얼굴로 옮깁니다.
   * @returns {{ moved: number, unmatchedFaces: object[] }}
   */
  recalibrate(faces, now = null, maxDist = 3) {
    const matches = matchFaces(this.seats, faces, maxDist, [0.33, 3]);
    for (const { si, fi } of matches) {
      Object.assign(this.seats[si], faceToGeometry(faces[fi]));
      this.seats[si].lastSeenAt = now;
    }
    const matchedF = new Set(matches.map((m) => m.fi));
    return { moved: matches.length, unmatchedFaces: faces.filter((_, i) => !matchedF.has(i)) };
  }

  /** 자리 위치 기록 (폰이 움직이기 전 위치를 기억해 두었다가 realign 에 넘김) */
  seatGeometry() {
    return this.seats.map((s) => ({ id: s.id, cx: s.cx, cy: s.cy, fw: s.fw, fh: s.fh }));
  }

  /** 모든 자리를 (dx, dy)만큼 옮김 (폰이 살짝 밀렸을 때) */
  shiftSeats(dx, dy) {
    for (const s of this.seats) {
      s.cx += dx;
      s.cy += dy;
    }
  }

  /**
   * 폰이 움직인 뒤 자리를 다시 맞춥니다. base(움직이기 전 자리 위치, 없으면 지금 위치)를 (dx, dy)만큼 옮긴
   * 곳에서 얼굴과 짝지어, 평소 얼굴이 보이는 자리(🔄 등짐이 아닌 자리)가 거의 다 짝지어지면 적용합니다.
   * (세 자리 이상이면 한 명은 자리를 비웠을 수 있으니 하나까지 빠져도 됨)
   * @returns {boolean} 맞췄는지
   */
  realign(faces, { base = null, dx = 0, dy = 0, maxDist = 1.2 } = {}, now = null) {
    const src = new Map((base ?? this.seatGeometry()).map((g) => [g.id, g]));
    const moved = this.seats.map((seat) => {
      const g = src.get(seat.id) ?? seat;
      return { cx: g.cx + dx, cy: g.cy + dy, fw: g.fw, fh: g.fh };
    });
    const front = this.seats.map((seat, i) => (seat.turned ? -1 : i)).filter((i) => i >= 0);
    if (!front.length) return false;
    const matches = matchFaces(moved, faces, maxDist, [0.6, 1.7]);
    const matched = new Set(matches.map((m) => m.si));
    const hit = front.filter((i) => matched.has(i)).length;
    const need = front.length <= 2 ? front.length : front.length - 1;
    if (hit < need) return false;
    this.seats.forEach((seat, i) => Object.assign(seat, moved[i]));
    for (const { si, fi } of matches) {
      Object.assign(this.seats[si], faceToGeometry(faces[fi]));
      this.seats[si].lastSeenAt = now;
    }
    return true;
  }

  /**
   * 폰을 돌려 화면 방향(가로↔세로)이 바뀐 경우처럼 위치가 크게 달라졌을 때,
   * 찾은 얼굴 수가 자리 수와 같으면 왼쪽부터 순서대로 다시 짝지어 이름과 잔 수를 유지합니다.
   * (폰을 돌려도 사람들의 좌우 순서는 그대로이기 때문)
   * @returns {boolean} 다시 짝지었는지
   */
  reassignByOrder(faces, now = null) {
    if (!faces.length || faces.length !== this.seats.length) return false;
    const seats = [...this.seats].sort((a, b) => a.cx - b.cx);
    const sorted = [...faces].sort((a, b) => center(a).x - center(b).x);
    seats.forEach((seat, i) => {
      Object.assign(seat, faceToGeometry(sorted[i]));
      seat.lastSeenAt = now;
    });
    this.tracks = [];
    return true;
  }

  /**
   * 얼굴을 다시 인식했을 때: 기존 자리는 가까운 얼굴로 위치만 갱신하고, 새로 찾은 얼굴은 자리로 추가합니다.
   * (처음에 놓친 사람을 나중에 추가할 때. 이름과 잔 수는 유지)
   * @returns {{ moved: number, added: object[] }}
   */
  mergeFaces(faces, now = null) {
    const { moved, unmatchedFaces } = this.recalibrate(faces, now, 1.5);
    const added = [];
    const fresh = unmatchedFaces
      .filter((f) => {
        const c = center(f);
        return !this.seats.some((s) => Math.hypot(c.x - s.cx, c.y - s.cy) < Math.max(s.fw, f.w) * 0.8);
      })
      .sort((a, b) => center(a).x - center(b).x);
    for (const f of fresh) {
      const seat = this._makeSeat(faceToGeometry(f), `동료 ${this.seats.length + 1}`);
      seat.lastSeenAt = now;
      this.seats.push(seat);
      added.push(seat);
    }
    return { moved, added };
  }

  /** 평소에 주기적으로 인식한 얼굴로 자리 위치를 조금씩 보정하고, 자리에 사람이 있는지 기록합니다. */
  updateFaces(faces, now) {
    const o = this.options;
    const matches = matchFaces(this.seats, faces, o.driftMaxDist, [0.6, 1.7]);
    for (const { si, fi } of matches) {
      const seat = this.seats[si];
      const g = faceToGeometry(faces[fi]);
      const a = o.driftAlpha;
      seat.cx += (g.cx - seat.cx) * a;
      seat.cy += (g.cy - seat.cy) * a;
      seat.fw += (g.fw - seat.fw) * a;
      seat.fh += (g.fh - seat.fh) * a;
      seat.lastSeenAt = now;
      // 고개를 돌린 얼굴이 잡히면 바로 '안 보는 중'. 얼굴을 잠깐 못 찾은 것은 lookMs 동안 봐 줌 (isLooking)
      const face = faces[fi];
      seat.lastYaw = face.yaw ?? null;
      const looks = this.faceLooks(face);
      seat.lastLookAt = looks ? now : null;
      seat.lastTurnedAt = looks ? null : now;
    }
    return matches.length;
  }

  /** 얼굴이 카메라 쪽을 보는지 (방향 정보가 없는 얼굴은 본다고 봄) */
  faceLooks(face) {
    return face.yaw == null || Math.abs(face.yaw) <= this.options.maxYaw;
  }

  /** 방금 잡힌 얼굴이 카메라를 보고 있었는지. 얼굴 인식이 잠깐 놓친 건 분석 속도에 맞춰 봐 줌 */
  isLooking(seat, now) {
    const limit = Math.max(this.options.lookMs, (this._interval ?? 0) * 1.5);
    return seat.lastLookAt != null && now - seat.lastLookAt <= limit;
  }

  /** 방금 잡힌 얼굴이 고개를 돌리고 있었는지 (얼굴이 아예 안 잡힌 것과 구분) */
  isTurnedAway(seat, now) {
    const limit = Math.max(this.options.lookMs, (this._interval ?? 0) * 1.5);
    return seat.lastTurnedAt != null && now - seat.lastTurnedAt <= limit;
  }

  isPresent(seat, now) {
    return seat.lastSeenAt != null && now - seat.lastSeenAt <= this.options.absentMs;
  }

  /** 방금 얼굴이 보였는지 (잔을 셀 때 확인). 분석이 느리면 그만큼 여유를 줌 */
  faceRecent(seat, now) {
    const limit = Math.max(this.options.faceRecentMs, (this._interval ?? 0) * 2.5);
    return seat.lastSeenAt != null && now - seat.lastSeenAt <= limit;
  }

  /**
   * 얼굴 확인이 필요한 자리: 잔을 들고 있거나 드는 중(움직이는 중·입에서 떼는 중)인 자리.
   * 앱은 이 자리들 주변만 매번 얼굴 인식을 돌려서, 카메라를 보는지 계속 확인하고 돌아보는 순간을 바로 잡습니다.
   * 드는 중일 때부터 확인해 두면 잔을 멈추자마자 인증 시간이 흐르기 시작합니다.
   */
  seatsNeedingFace() {
    if (!this.options.requireFace) return [];
    const watch = new Set(['holding', 'noface', 'moving', 'mouth']);
    const ids = new Set(this.tracks.filter((t) => t.seatId && watch.has(t.state)).map((t) => t.seatId));
    return this.seats.filter((s) => ids.has(s.id));
  }

  /**
   * 이번 잔 인식 결과에서 잔이 '들려 있는' 자리들 (판정 전, 인식 결과만 보고).
   * 앱은 잔이 새로 들린 자리의 얼굴을 같은 분석 안에서 바로 확인해서, 다음 분석까지 기다리지 않게 합니다.
   * (분석이 1초에 한 번뿐인 느린 기기에서는 한 번 기다리는 것만으로 1초가 늦어짐)
   */
  seatsWithRaisedCups(detections, now) {
    const o = this.options;
    if (!o.requireFace) return [];
    const out = new Set();
    for (const d of detections) {
      if ((d.score ?? 1) < o.minCupScore || this._isStatic(d)) continue;
      const seat = this.assignSeat(d, now)?.seat;
      if (!seat) continue;
      if ((center(d).y - seat.cy) / seat.fh > o.raiseLimit) continue; // 테이블 위
      out.add(seat);
    }
    return [...out];
  }

  /** 카운트를 시작할 때 호출: 잔 추적과 고정 물체 기록을 새로 시작 */
  startCounting(now) {
    this.tracks = [];
    this.spots = [];
    this._countingSince = now;
    this._analysesSinceStart = 0;
  }

  /**
   * 자리별 '잔 보여주는 구역'(단위 좌표 박스). 얼굴 조금 위부터 가슴 아래까지, 좌우로 어깨 너머까지.
   * 이 구역만 잘라 확대해서 잔을 찾으면, 화면 전체를 볼 때보다 작은 잔(특히 먼 자리의 소주잔)을 훨씬 잘 잡습니다.
   */
  showZone(seat) {
    const halfW = 2.3 * seat.fw;
    const top = seat.cy - 1.0 * seat.fh;
    const bottom = seat.cy + Math.max(2.6, this.options.raiseLimit + 0.8) * seat.fh;
    return { x: seat.cx - halfW, y: top, w: halfW * 2, h: bottom - top };
  }

  /**
   * 잔을 찾을 구역들. [자리 전체 구역, 왼쪽 절반, 오른쪽 절반]
   * 인식 AI는 구역을 일정한 크기로 줄여서 보기 때문에, 전체 구역만 보면 작은 소주잔(얼굴의 절반 크기)은
   * 너무 작아져서 놓칩니다. 그래서 얼굴~가슴 높이를 좌우 절반씩 더 확대해서 한 번 더 봅니다.
   * 전체 구역은 큰 맥주잔이 절반 구역 경계에 잘리지 않게 온전히 잡는 역할입니다.
   * @param {{ fine?: boolean }} opts fine=false면 전체 구역만 (빠르지만 작은 잔을 놓칠 수 있음)
   */
  showZones(seat, { fine = true } = {}) {
    const zone = this.showZone(seat);
    if (!fine) return [zone];
    const top = seat.cy - 0.7 * seat.fh;
    const bottom = seat.cy + Math.max(2.4, this.options.raiseLimit + 0.6) * seat.fh;
    const w = 2.6 * seat.fw; // 가운데에서 0.6 얼굴너비만큼 겹침
    return [
      zone,
      { x: seat.cx - 2.3 * seat.fw, y: top, w, h: bottom - top },
      { x: seat.cx - 0.3 * seat.fw, y: top, w, h: bottom - top },
    ];
  }

  /**
   * 잔 박스가 누구 자리의 것인지 판단합니다.
   * 거리(얼굴 너비 기준)로 후보를 고르고, 잔 크기가 그 사람 얼굴 크기에 어울리는지도 함께 봅니다.
   * (멀리 앉은 사람의 작은 잔이 가까이 앉은 사람의 큰 얼굴 근처에 겹쳐 보이는 경우를 구분하기 위함)
   */
  assignSeat(box, now = null) {
    const c = center(box);
    const preferFace = this.options.requireFace && now != null;
    let best = null;
    for (const seat of this.seats) {
      const d = Math.hypot(c.x - seat.cx, c.y - seat.cy) / seat.fw;
      if (d > this.options.reach) continue;
      const sizeRatio = box.h / seat.fh;
      let cost = d + Math.abs(Math.log(Math.max(sizeRatio, 1e-3) / 0.8));
      // 얼굴이 보이는 자리를 우선: 등지고 앉은 사람의 뒤통수 근처에 보이는 잔은
      // 그 뒤에 앉아 얼굴이 보이는 사람의 잔일 가능성이 큼
      if (preferFace && !this.faceRecent(seat, now)) cost += 1.5;
      if (!best || cost < best.cost) best = { seat, d, cost };
    }
    return best;
  }

  // ───────────────────────── 잔 추적·판정 ─────────────────────────

  /**
   * 한 프레임의 잔 인식 결과를 반영합니다.
   * @param {Array<{x:number,y:number,w:number,h:number,score?:number,label?:string}>} detections
   * @param {number} now 단조 증가하는 시각(ms), 예: performance.now()
   * @returns {{ events: object[], tracks: object[] }}
   */
  updateCups(detections, now) {
    const o = this.options;
    this._updateSpots(detections, now);
    const dets = detections.filter((d) => (d.score ?? 1) >= o.minCupScore);

    // 분석 간격을 재서, 느린 기기에서는 끊김 허용 시간을 그만큼 늘림
    // (분석이 1초에 한 번뿐인데 0.5초 끊김만 허용하면 잔을 계속 놓침)
    if (this._lastUpdate != null) {
      const dt = now - this._lastUpdate;
      if (dt > 0 && dt < 5000) this._interval = this._interval == null ? dt : this._interval * 0.8 + dt * 0.2;
    }
    this._lastUpdate = now;
    const gapMs = Math.max(o.gapMs, (this._interval ?? 0) * 2.5);

    // 1) 기존 잔 추적과 이번 인식 결과 짝짓기
    const pairs = [];
    this.tracks.forEach((t, ti) => {
      const tc = center(t.box);
      dets.forEach((d, di) => {
        const ov = iou(t.box, d);
        const dc = center(d);
        const dist = Math.hypot(tc.x - dc.x, tc.y - dc.y) / Math.max(t.box.w, t.box.h, 1e-6);
        if (ov >= 0.1 || dist <= 1) pairs.push({ ti, di, s: ov - dist * 0.1 });
      });
    });
    pairs.sort((a, b) => b.s - a.s);
    const usedT = new Set();
    const usedD = new Set();
    const seenNow = new Set();
    const apply = (ti, di) => {
      usedT.add(ti);
      usedD.add(di);
      const t = this.tracks[ti];
      const d = dets[di];
      const prev = center(t.box);
      t.box = { x: d.x, y: d.y, w: d.w, h: d.h };
      const cur = center(t.box);
      t.moved = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      t.score = d.score ?? 1;
      t.label = d.label ?? t.label;
      t.lastSeen = now;
      seenNow.add(t);
    };
    for (const p of pairs) {
      if (usedT.has(p.ti) || usedD.has(p.di)) continue;
      apply(p.ti, p.di);
    }
    // 1-2) 크게 움직인 잔: 남은 추적과 남은 인식 결과를 더 넓은 범위에서 이어 붙임.
    //      새 잔으로 취급하면, 흔드는 잔이 예전 위치를 지나칠 때 옛 추적이 되살아나 멈춘 것으로 오인할 수 있음.
    //      이어 붙이면 이동 거리가 크게 잡혀 '흔드는 중'으로 판정되고 인증 시간이 초기화됨.
    //      같은 잔이니 크기가 비슷해야 하고(높이 2배 이내), 거리는 둘 중 작은 상자 기준으로 잼.
    //      큰 상자 기준이면, 크게 잡힌 오인식(옷깃 등) 추적이 화면 반대편 사람의 작은 소주잔에 붙어 버림.
    const far = [];
    this.tracks.forEach((t, ti) => {
      if (usedT.has(ti)) return;
      const tc = center(t.box);
      dets.forEach((d, di) => {
        if (usedD.has(di)) return;
        const ratio = Math.max(t.box.h, d.h) / Math.max(Math.min(t.box.h, d.h), 1e-6);
        if (ratio > 2) return;
        const dc = center(d);
        const size = Math.min(Math.max(t.box.w, t.box.h), Math.max(d.w, d.h));
        const dist = Math.hypot(tc.x - dc.x, tc.y - dc.y) / Math.max(size, 1e-6);
        if (dist <= 4) far.push({ ti, di, dist });
      });
    });
    far.sort((a, b) => a.dist - b.dist);
    for (const p of far) {
      if (usedT.has(p.ti) || usedD.has(p.di)) continue;
      apply(p.ti, p.di);
    }
    dets.forEach((d, di) => {
      if (usedD.has(di)) return;
      const t = {
        id: newId('c'),
        box: { x: d.x, y: d.y, w: d.w, h: d.h },
        score: d.score ?? 1,
        label: d.label ?? 'cup',
        firstSeen: now,
        lastSeen: now,
        moved: 0,
        seatId: null,
        holdStart: null,
        holdSightings: 0,
        counted: false,
        lowSince: null,
        state: 'idle',
      };
      this.tracks.push(t);
      seenNow.add(t);
    });

    // 2) 오래 안 보인 잔은 추적 종료
    this.tracks = this.tracks.filter((t) => now - t.lastSeen <= gapMs);

    // 3) 이번 프레임에 보인 잔마다 인증 판정
    const events = [];
    for (const t of this.tracks) {
      if (!seenNow.has(t)) continue; // 잠깐 끊긴 잔은 상태를 그대로 유지
      const ev = this._evaluate(t, now);
      if (ev) events.push(ev);
    }
    return { events, tracks: this.tracks.map((t) => this.trackView(t, now)) };
  }

  /**
   * 고정된 물체 기록. 점수와 상관없이 모든 인식 결과를 위치별로 모아서, 얼마나 오래 보였는지 잽니다.
   * 진짜 잔은 들어 올린 뒤 1~2초 안에 세어지므로, 한 자리에서 몇 초 넘게 보이는 것은 오인식으로 봅니다.
   * 기록 위치는 처음 본 곳에 고정하고 아주 조금 움직일 때만 따라감: 손에 든 잔이 입에서 가슴으로
   * 천천히 내려와도 그 시간이 한 자리에 머문 시간으로 쌓이지 않게.
   */
  _updateSpots(detections, now) {
    this.spots ??= [];
    if (this._countingSince == null) this._countingSince = now;
    const last = this._lastSpotAt ?? now;
    const dt = Math.min(Math.max(now - last, 0), 1000);
    this._lastSpotAt = now;
    const o = this.options;
    const elapsed = now - this._countingSince;
    const n = this._analysesSinceStart ?? 0;
    this._analysesSinceStart = n + 1;
    const warm = elapsed <= o.warmupMs || (n < o.warmupAnalyses && elapsed <= o.warmupMaxMs);
    const resetGap = Math.max(6000, (this._interval ?? 0) * 4);
    for (const d of detections) {
      let best = null;
      for (const sp of this.spots) {
        const ov = iou(sp.box, d);
        if (ov >= 0.4 && (!best || ov > best.ov)) best = { sp, ov };
      }
      const box = { x: d.x, y: d.y, w: d.w, h: d.h };
      const score = d.score ?? 1;
      if (!best) {
        this.spots.push({
          box, firstSeen: now, lastSeen: now, seenMs: 0, preexisting: warm, real: false,
          hits: 1, scoreSum: score, scoreNow: score,
        });
        continue;
      }
      const sp = best.sp;
      if (sp.lastSeen !== now) {
        const gap = now - sp.lastSeen;
        // 한동안 안 보였다가 다시 나타나면(잔을 내려놨다가 같은 자리에 다시 든 경우) 새 물체로 봄.
        // 단, 낮은 점수로 깜빡이던 고정된 물체가 거의 같은 위치에 다시 나타난 것은 인식이 끊겼던 것으로 봄
        const faint = sp.scoreSum / sp.hits < o.minCupScore;
        const sameFixture = faint && this._isFixture(sp) && best.ov >= o.fixtureIou && gap <= o.fixtureMemoryMs;
        if (gap > resetGap && !sameFixture) {
          sp.seenMs = 0;
          sp.preexisting = warm;
          sp.real = false;
          sp.box = box;
          sp.hits = 0;
          sp.scoreSum = 0;
        } else if (!this._spotPaused(d, now)) {
          sp.seenMs += dt;
        }
        // 분석 한 번에 한 번만 셈 (겹친 인식 결과가 여럿이면 가장 높은 점수)
        sp.hits += 1;
        sp.scoreSum += score;
        sp.scoreNow = score;
      } else if (score > sp.scoreNow) {
        sp.scoreSum += score - sp.scoreNow;
        sp.scoreNow = score;
      }
      sp.lastSeen = now;
      if (best.ov >= o.fixtureIou) sp.box = box;
      if (warm) sp.preexisting = true;
    }
    // 오래 안 보인 기록은 지움 (고정된 물체는 더 오래 기억)
    this.spots = this.spots
      .filter((sp) => now - sp.lastSeen <= (this._isFixture(sp) ? Math.max(o.fixtureMemoryMs, 30_000) : 30_000))
      .slice(-200);
  }

  /** 고정된 물체(오인식)로 판정된 기록인지. 실제로 세어진 잔이 있던 자리는 제외 */
  _isFixture(sp) {
    return !sp.real && (sp.preexisting || sp.seenMs >= this.options.staticMs);
  }

  /** 카메라를 안 보는 사람 자리의 물체는 머문 시간을 재지 않음 */
  _spotPaused(box, now) {
    if (!this.options.requireFace) return false;
    const seat = this.assignSeat(box, now)?.seat;
    return !!seat && !this.isLooking(seat, now);
  }

  /** 세어진 잔이 있던 자리는 고정된 물체로 기억하지 않음 (같은 자리에 다시 들어도 세지도록) */
  _markRealSpot(box) {
    for (const sp of this.spots ?? []) if (iou(sp.box, box) >= 0.4) sp.real = true;
  }

  _isStatic(box) {
    for (const sp of this.spots ?? []) {
      if (iou(sp.box, box) >= 0.4 && this._isFixture(sp)) return true;
    }
    return false;
  }

  _evaluate(t, now) {
    const o = this.options;
    const match = this.assignSeat(t.box, now);
    const seat = match?.seat ?? null;

    // 다른 사람 자리로 넘어간 추적(잔 인식이 끊겼다가 엉뚱한 잔과 이어진 경우)은
    // 앞 사람의 '이미 센 잔' 상태를 넘겨받지 않음
    if (seat && t.seatId && t.seatId !== seat.id) {
      t.counted = false;
      t.lowSince = null;
      t.holdStart = null;
    }

    let state = 'idle';
    let showing = false;
    let pending = false;
    if (seat) {
      const c = center(t.box);
      const below = (c.y - seat.cy) / seat.fh;
      const atMouth =
        o.ignoreAtMouth &&
        Math.abs(c.x - seat.cx) <= seat.fw * 0.5 &&
        c.y >= seat.cy - seat.fh * 0.15 &&
        c.y <= seat.cy + seat.fh * 0.65;
      if (below > o.raiseLimit) state = 'low';
      else if (atMouth) state = 'mouth';
      else if (t.moved / seat.fw > o.maxMove) state = 'moving';
      else if (this._isStatic(t.box)) state = 'static';
      // 카메라를 보는 얼굴이 확인돼야 셈.
      // 고개를 돌린 얼굴이 보이면(건배하며 서로 보는 중) 인증 시간이 처음부터 다시.
      // 얼굴이 아예 안 잡힌 것(돌아보는 중, 인식 누락)이면 잔을 든 시간은 계속 재고, 카메라를 보는 얼굴이 잡힐 때 셈
      else if (o.requireFace && !this.isLooking(seat, now)) {
        state = 'noface';
        pending = !this.isTurnedAway(seat, now);
      } else {
        showing = true;
        state = 'holding';
      }
    }

    if (!showing && !pending) {
      t.holdStart = null;
      if (t.counted) {
        if (t.lowSince == null) t.lowSince = now;
        if (now - t.lowSince >= o.rearmMs) {
          t.counted = false;
          t.lowSince = null;
        }
      }
      t.seatId = seat?.id ?? null;
      t.state = t.counted ? 'counted' : state;
      return null;
    }

    t.lowSince = null;
    if (t.counted) {
      t.seatId = seat.id;
      t.state = 'counted';
      return null;
    }
    if (t.holdStart == null || t.seatId !== seat.id) {
      t.holdStart = now;
      t.holdSightings = 0;
      t.samples = [];
    }
    t.holdSightings += 1;
    // 잔 종류 판정용 표본: 얼굴 높이 대비 잔 높이, 잔의 세로/가로 비율
    t.samples.push({ h: t.box.h / seat.fh, a: t.box.h / Math.max(t.box.w, 1e-6) });
    if (t.samples.length > 12) t.samples.shift();
    t.seatId = seat.id;
    t.state = showing ? 'holding' : 'noface';
    if (!showing) return null;
    // 시간도 채우고, 최소 두 번은 들고 있는 모습이 잡혀야 인증 (한 프레임 오인식 방지)
    if (now - t.holdStart < o.holdMs || t.holdSightings < 2) return null;

    t.counted = true;
    if (now - seat.lastCountAt < o.cooldownMs) {
      t.state = 'cooldown';
      return null;
    }
    const guess = this.guessDrink(t);
    this._markRealSpot(t.box);
    seat.count += 1;
    seat.counts[guess.drink] += 1;
    seat.lastCountAt = now;
    t.state = 'counted';
    t.drink = guess.drink;
    const ev = {
      id: newId('e'),
      type: 'auto',
      seatId: seat.id,
      seatName: seat.name,
      drink: guess.drink,
      delta: 1,
      at: this.clock(),
      box: { ...t.box },
      label: t.label,
      score: t.score,
      heightRatio: guess.heightRatio,
      aspect: guess.aspect,
    };
    this.events.push(ev);
    return ev;
  }

  trackView(t, now) {
    const progress =
      t.state === 'holding' && t.holdStart != null
        ? Math.min(1, (now - t.holdStart) / this.options.holdMs)
        : t.state === 'counted'
          ? 1
          : 0;
    const seat = t.seatId ? this.getSeat(t.seatId) : null;
    const active = t.state === 'holding' || t.state === 'noface' || t.state === 'counted' || t.state === 'cooldown';
    return {
      id: t.id,
      box: t.box,
      score: t.score,
      label: t.label,
      seatId: t.seatId,
      state: t.state,
      progress,
      stale: now - t.lastSeen > 0,
      heightRatio: seat ? t.box.h / seat.fh : null,
      drink: t.state === 'counted' && t.drink ? t.drink : active ? this.guessDrink(t).drink : null,
    };
  }

  /** 인증 중인 잔의 종류 추정 (들고 있는 동안 모은 크기 표본의 중앙값 사용) */
  guessDrink(t) {
    const samples = t.samples?.length ? t.samples : [];
    const heightRatio = median(samples.map((x) => x.h));
    const aspect = median(samples.map((x) => x.a));
    if (this.options.drinkMode === 'soju' || this.options.drinkMode === 'beer') {
      return { drink: this.options.drinkMode, heightRatio, aspect, score: null };
    }
    const { drink, score } = classifyGlass({ heightRatio, aspect }, this.options.beerSizeRatio);
    return { drink, heightRatio, aspect, score };
  }

  // ───────────────────────── 기록 ─────────────────────────

  /** 직접 +1 / -1 (술 종류별). 실제로 바뀐 경우에만 기록을 남깁니다. */
  adjust(seatId, delta, drink = 'soju') {
    const seat = this.getSeat(seatId);
    if (!seat || !DRINKS[drink]) return null;
    const next = Math.max(0, seat.counts[drink] + delta);
    const actual = next - seat.counts[drink];
    if (actual === 0) return null;
    seat.counts[drink] = next;
    seat.count += actual;
    const ev = {
      id: newId('e'),
      type: 'manual',
      seatId,
      seatName: seat.name,
      drink,
      delta: actual,
      at: this.clock(),
    };
    this.events.push(ev);
    return ev;
  }

  /** 잘못 센 기록을 취소합니다. */
  undoEvent(eventId) {
    const ev = this.events.find((e) => e.id === eventId);
    if (!ev || ev.cancelled) return false;
    const seat = this.getSeat(ev.seatId);
    if (seat) {
      const drink = DRINKS[ev.drink] ? ev.drink : 'soju';
      const before = seat.counts[drink];
      seat.counts[drink] = Math.max(0, before - ev.delta);
      seat.count = Math.max(0, seat.count - (before - seat.counts[drink]));
    }
    ev.cancelled = true;
    return true;
  }

  /** 소주↔맥주를 잘못 판정한 기록의 종류를 바꿉니다. */
  setEventDrink(eventId, drink) {
    const ev = this.events.find((e) => e.id === eventId);
    if (!ev || ev.cancelled || !DRINKS[drink] || ev.drink === drink) return false;
    const seat = this.getSeat(ev.seatId);
    const from = DRINKS[ev.drink] ? ev.drink : 'soju';
    if (seat) {
      const moved = Math.min(ev.delta, seat.counts[from]);
      seat.counts[from] -= moved;
      seat.counts[drink] += moved;
    }
    ev.drink = drink;
    return true;
  }

  total() {
    return this.seats.reduce((sum, s) => sum + s.count, 0);
  }

  /** 술 종류별 합계 */
  totals() {
    return this.seats.reduce(
      (acc, s) => ({ soju: acc.soju + s.counts.soju, beer: acc.beer + s.counts.beer }),
      { soju: 0, beer: 0 },
    );
  }

  toJSON() {
    return {
      version: 1,
      seats: this.seats.map(({ id, name, color, cx, cy, fw, fh, count, counts, turned }) => ({
        id, name, color, cx, cy, fw, fh, count, counts: { ...counts }, turned: !!turned,
      })),
      events: this.events.map(({ id, type, seatId, seatName, drink, delta, at, cancelled }) => ({
        id, type, seatId, seatName, drink, delta, at, cancelled: !!cancelled,
      })),
    };
  }

  static fromJSON(data, options = {}, deps = {}) {
    const counter = new DrinkCounter(options, deps);
    if (!data || data.version !== 1) return counter;
    counter.seats = (data.seats ?? []).map((s) => {
      // 종류 구분 이전에 저장된 기록은 모두 소주로 취급
      const counts = s.counts ? { soju: s.counts.soju ?? 0, beer: s.counts.beer ?? 0 } : { soju: s.count ?? 0, beer: 0 };
      return { ...s, counts, count: counts.soju + counts.beer, turned: !!s.turned, lastSeenAt: null, lastLookAt: null, lastTurnedAt: null, lastYaw: null, lastCountAt: -Infinity };
    });
    counter.events = (data.events ?? []).map((e) => ({ ...e, drink: DRINKS[e.drink] ? e.drink : 'soju' }));
    return counter;
  }
}
