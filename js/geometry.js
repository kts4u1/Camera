// 사각형(박스) 계산 도우미. 박스는 { x, y, w, h } (왼쪽 위 기준) 형태.

export function area(b) {
  return Math.max(0, b.w) * Math.max(0, b.h);
}

export function intersection(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

export function iou(a, b) {
  const i = intersection(a, b);
  const u = area(a) + area(b) - i;
  return u > 0 ? i / u : 0;
}

/** 겹친 넓이 / 둘 중 작은 박스 넓이. 한 박스가 다른 박스 안에 들어 있으면 1. */
export function overlapOfSmaller(a, b) {
  const i = intersection(a, b);
  const m = Math.min(area(a), area(b));
  return m > 0 ? i / m : 0;
}

export function center(b) {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

/**
 * 겹치는 박스 정리(Non-Maximum Suppression).
 * 조각(tile) 경계에 잘린 박스(edge=true)보다 온전한 박스를 우선하고, 그다음 점수 순으로 남깁니다.
 */
export function nms(boxes, { iouThreshold = 0.45, containThreshold = 0.75 } = {}) {
  const sorted = [...boxes].sort((a, b) => {
    const ea = a.edge ? 1 : 0;
    const eb = b.edge ? 1 : 0;
    if (ea !== eb) return ea - eb;
    return (b.score ?? 0) - (a.score ?? 0);
  });
  const kept = [];
  for (const box of sorted) {
    const dup = kept.some(
      (k) => iou(k, box) >= iouThreshold || overlapOfSmaller(k, box) >= containThreshold,
    );
    if (!dup) kept.push(box);
  }
  return kept;
}

/**
 * W×H 화면을 cols×rows 조각으로 나눕니다. 이웃 조각끼리 overlap 비율만큼 겹칩니다.
 * 각 조각에는 화면 안쪽 경계에 닿는 면이 어디인지(inner)도 담깁니다.
 */
export function makeTiles(W, H, cols, rows, overlap = 0.15) {
  const tw = cols === 1 ? W : W / (cols - (cols - 1) * overlap);
  const th = rows === 1 ? H : H / (rows - (rows - 1) * overlap);
  const sx = cols === 1 ? 0 : (W - tw) / (cols - 1);
  const sy = rows === 1 ? 0 : (H - th) / (rows - 1);
  const tiles = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = Math.round(c * sx);
      const y = Math.round(r * sy);
      const w = Math.min(W - x, Math.round(tw));
      const h = Math.min(H - y, Math.round(th));
      tiles.push({
        x,
        y,
        w,
        h,
        inner: { left: c > 0, right: c < cols - 1, top: r > 0, bottom: r < rows - 1 },
      });
    }
  }
  return tiles;
}

/** 조각 좌표계 박스가 그 조각의 안쪽 경계(다른 조각과 맞닿는 면)에 닿아 잘렸을 가능성이 있는지. */
export function touchesInnerEdge(box, tile, margin = 2) {
  const { inner } = tile;
  return (
    (inner.left && box.x <= margin) ||
    (inner.top && box.y <= margin) ||
    (inner.right && box.x + box.w >= tile.w - margin) ||
    (inner.bottom && box.y + box.h >= tile.h - margin)
  );
}
