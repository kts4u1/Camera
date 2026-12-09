// 카메라(폰)가 움직이는지 판단합니다.
//
// 폰을 손에 들고 주변을 돌리면 자리 구역에 온갖 물건이 지나가면서 잔으로 잘못 잡히고,
// 등록해 둔 자리 위치도 사람과 어긋납니다. 그래서 폰이 움직이는 동안은 잔을 세지 않고,
// 멈춘 뒤 자리를 다시 맞춥니다.
//
// 방법: 화면을 아주 작은 흑백 영상(80×45)으로 줄여 직전 장면과 비교합니다.
//  - 화면 전체가 한 방향으로 밀렸으면(폰을 돌리거나 흔듦) → 움직임
//  - 일부만 바뀌었으면(사람이 잔을 들거나 고개를 돌림) → 움직임 아님
//  - 화면 대부분이 한꺼번에 바뀌었으면(너무 빨리 돌려 흐려짐 등) → 움직임
// 브라우저 없이 테스트할 수 있도록 순수 함수로 둡니다.

export const MOTION_W = 80;
export const MOTION_H = 45;

/** RGBA 픽셀 → 흑백 (0~255) */
export function toGray(rgba, w = MOTION_W, h = MOTION_H) {
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return out;
}

/**
 * 두 장면 비교. cur(x, y) ≈ prev(x - dx, y - dy) 가 되는 (dx, dy)를 ±maxShift 안에서 찾습니다.
 * @returns {{ diff0: number, dx: number, dy: number, diff: number, changed: number }}
 *   diff0: 그대로 겹쳤을 때 평균 밝기 차이, diff: 가장 잘 맞는 이동에서의 차이,
 *   changed: 그대로 겹쳤을 때 눈에 띄게 바뀐 픽셀 비율
 */
export function compareFrames(prev, cur, w = MOTION_W, h = MOTION_H, maxShift = 3) {
  const m = maxShift;
  const n = (w - 2 * m) * (h - 2 * m);
  const sad = (dx, dy) => {
    let s = 0;
    for (let y = m; y < h - m; y++) {
      const rc = y * w;
      const rp = (y - dy) * w - dx;
      for (let x = m; x < w - m; x++) s += Math.abs(cur[rc + x] - prev[rp + x]);
    }
    return s / n;
  };
  let changedCount = 0;
  for (let y = m; y < h - m; y++) {
    for (let x = m; x < w - m; x++) {
      if (Math.abs(cur[y * w + x] - prev[y * w + x]) > 20) changedCount++;
    }
  }
  const diff0 = sad(0, 0);
  let best = { dx: 0, dy: 0, diff: diff0 };
  for (let dy = -m; dy <= m; dy++) {
    for (let dx = -m; dx <= m; dx++) {
      if (!dx && !dy) continue;
      const d = sad(dx, dy);
      if (d < best.diff) best = { dx, dy, diff: d };
    }
  }
  return { diff0, ...best, changed: changedCount / n };
}

/**
 * 비교 결과가 '카메라가 움직임'인지.
 *  - shift: 화면 전체가 밀려서 생긴 변화 (어디로 얼마나 밀렸는지 앎)
 *  - blur: 화면 대부분이 바뀜 (어디로 밀렸는지 모름)
 */
export function classifyMotion(r) {
  const shifted = (r.dx || r.dy) && r.diff0 > 2.5 && r.diff < r.diff0 * 0.7;
  if (shifted) return 'shift';
  if (r.changed > 0.55) return 'blur';
  return null;
}

/**
 * 장면을 계속 넣으면 '움직이는 중'인지와, 한 번 움직이는 동안 화면이 얼마나 밀렸는지를 알려줍니다.
 *  - 가만히 있을 때는 '마지막으로 멈춰 있던 장면'(기준 장면)과 비교 → 천천히 밀려도 결국 알아챔
 *  - 움직이는 동안은 바로 전 장면과 비교해 밀린 거리를 더함
 *  - 움직임이 settleMs 동안 없으면 멈춘 것으로 봄
 */
export class MotionMeter {
  constructor({ w = MOTION_W, h = MOTION_H, settleMs = 700, refreshMs = 2000 } = {}) {
    this.w = w;
    this.h = h;
    this.settleMs = settleMs;
    this.refreshMs = refreshMs;
    this.reset();
  }

  reset() {
    this.ref = null;
    this.refAt = 0;
    this.prev = null;
    this.moving = false;
    this.lastMotionAt = -Infinity;
    this.episode = null;
  }

  /**
   * @param {Uint8Array} gray 흑백 장면 (w×h)
   * @param {number} now ms
   * @returns {{ moving: boolean, started: boolean, settled: object|null, kind: string|null }}
   *   started: 이번에 움직이기 시작함, settled: 이번에 멈춤 → { dx, dy (작은 영상 픽셀), reliable, ms }
   */
  push(gray, now) {
    const cmp = (a, b) => compareFrames(a, b, this.w, this.h);
    let started = false;
    let settled = null;
    let kind = null;
    if (!this.ref) {
      this.ref = gray;
      this.refAt = now;
    } else if (!this.moving) {
      const r = cmp(this.ref, gray);
      kind = classifyMotion(r);
      if (kind) {
        this.moving = true;
        started = true;
        this.lastMotionAt = now;
        const shift = kind === 'shift';
        this.episode = { since: now, dx: shift ? r.dx : 0, dy: shift ? r.dy : 0, reliable: shift, startRef: this.ref };
      } else if (now - this.refAt >= this.refreshMs) {
        // 사람 움직임·조명 변화가 쌓이지 않게 기준 장면을 가끔 새로
        this.ref = gray;
        this.refAt = now;
      }
    } else {
      const ep = this.episode;
      const r = cmp(this.prev, gray);
      kind = classifyMotion(r);
      if (kind) {
        this.lastMotionAt = now;
        if (kind === 'shift') {
          ep.dx += r.dx;
          ep.dy += r.dy;
        } else {
          ep.reliable = false;
        }
      } else if (now - this.lastMotionAt >= this.settleMs) {
        // 조금만 밀렸으면 움직이기 전 장면과 바로 비교한 값이 더 정확. 거의 같으면 제자리로 돌아온 것
        const direct = cmp(ep.startRef, gray);
        if (direct.diff0 < 4 && direct.changed < 0.1) {
          Object.assign(ep, { dx: 0, dy: 0, reliable: true });
        } else if (Math.max(Math.abs(ep.dx), Math.abs(ep.dy)) <= 2 && classifyMotion(direct) === 'shift') {
          Object.assign(ep, { dx: direct.dx, dy: direct.dy, reliable: true });
        }
        this.moving = false;
        settled = { dx: ep.dx, dy: ep.dy, reliable: ep.reliable, ms: this.lastMotionAt - ep.since };
        this.episode = null;
        this.ref = gray;
        this.refAt = now;
      }
    }
    this.prev = gray;
    return { moving: this.moving, started, settled, kind };
  }
}
