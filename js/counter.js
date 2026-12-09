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

import { center, iou } from './geometry.js';

export const DEFAULT_OPTIONS = Object.freeze({
  /** 잔을 들고 있어야 인증되는 시간(ms) */
  holdMs: 800,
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
});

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
      count: 0,
      lastSeenAt: null,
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
    }
    return matches.length;
  }

  isPresent(seat, now) {
    return seat.lastSeenAt != null && now - seat.lastSeenAt <= this.options.absentMs;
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
   * 잔 박스가 누구 자리의 것인지 판단합니다.
   * 거리(얼굴 너비 기준)로 후보를 고르고, 잔 크기가 그 사람 얼굴 크기에 어울리는지도 함께 봅니다.
   * (멀리 앉은 사람의 작은 잔이 가까이 앉은 사람의 큰 얼굴 근처에 겹쳐 보이는 경우를 구분하기 위함)
   */
  assignSeat(box) {
    const c = center(box);
    let best = null;
    for (const seat of this.seats) {
      const d = Math.hypot(c.x - seat.cx, c.y - seat.cy) / seat.fw;
      if (d > this.options.reach) continue;
      const sizeRatio = box.h / seat.fh;
      const cost = d + Math.abs(Math.log(Math.max(sizeRatio, 1e-3) / 0.6));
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
    const far = [];
    this.tracks.forEach((t, ti) => {
      if (usedT.has(ti)) return;
      const tc = center(t.box);
      dets.forEach((d, di) => {
        if (usedD.has(di)) return;
        const dc = center(d);
        const dist = Math.hypot(tc.x - dc.x, tc.y - dc.y) / Math.max(t.box.w, t.box.h, 1e-6);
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

  _evaluate(t, now) {
    const o = this.options;
    const match = this.assignSeat(t.box);
    const seat = match?.seat ?? null;

    let state = 'idle';
    let showing = false;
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
      else {
        showing = true;
        state = 'holding';
      }
    }

    if (!showing) {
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
    }
    t.holdSightings += 1;
    t.seatId = seat.id;
    t.state = 'holding';
    // 시간도 채우고, 최소 두 번은 들고 있는 모습이 잡혀야 인증 (한 프레임 오인식 방지)
    if (now - t.holdStart < o.holdMs || t.holdSightings < 2) return null;

    t.counted = true;
    if (now - seat.lastCountAt < o.cooldownMs) {
      t.state = 'cooldown';
      return null;
    }
    seat.count += 1;
    seat.lastCountAt = now;
    t.state = 'counted';
    const ev = {
      id: newId('e'),
      type: 'auto',
      seatId: seat.id,
      seatName: seat.name,
      delta: 1,
      at: this.clock(),
      box: { ...t.box },
      label: t.label,
      score: t.score,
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
    return {
      id: t.id,
      box: t.box,
      score: t.score,
      label: t.label,
      seatId: t.seatId,
      state: t.state,
      progress,
      stale: now - t.lastSeen > 0,
    };
  }

  // ───────────────────────── 기록 ─────────────────────────

  /** 직접 +1 / -1. 실제로 바뀐 경우에만 기록을 남깁니다. */
  adjust(seatId, delta) {
    const seat = this.getSeat(seatId);
    if (!seat) return null;
    const next = Math.max(0, seat.count + delta);
    const actual = next - seat.count;
    if (actual === 0) return null;
    seat.count = next;
    const ev = {
      id: newId('e'),
      type: 'manual',
      seatId,
      seatName: seat.name,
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
    if (seat) seat.count = Math.max(0, seat.count - ev.delta);
    ev.cancelled = true;
    return true;
  }

  total() {
    return this.seats.reduce((sum, s) => sum + s.count, 0);
  }

  toJSON() {
    return {
      version: 1,
      seats: this.seats.map(({ id, name, color, cx, cy, fw, fh, count }) => ({
        id, name, color, cx, cy, fw, fh, count,
      })),
      events: this.events.map(({ id, type, seatId, seatName, delta, at, cancelled }) => ({
        id, type, seatId, seatName, delta, at, cancelled: !!cancelled,
      })),
    };
  }

  static fromJSON(data, options = {}, deps = {}) {
    const counter = new DrinkCounter(options, deps);
    if (!data || data.version !== 1) return counter;
    counter.seats = (data.seats ?? []).map((s) => ({
      ...s,
      lastSeenAt: null,
      lastCountAt: -Infinity,
    }));
    counter.events = (data.events ?? []).map((e) => ({ ...e }));
    return counter;
  }
}
