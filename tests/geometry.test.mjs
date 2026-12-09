import { test } from 'node:test';
import assert from 'node:assert/strict';
import { iou, nms, makeTiles, touchesInnerEdge, overlapOfSmaller } from '../js/geometry.js';

test('iou', () => {
  assert.equal(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 }), 1);
  assert.equal(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 0, w: 10, h: 10 }), 0);
  assert.ok(Math.abs(iou({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 0, w: 10, h: 10 }) - 1 / 3) < 1e-9);
});

test('overlapOfSmaller: 안에 들어 있으면 1', () => {
  assert.equal(overlapOfSmaller({ x: 0, y: 0, w: 100, h: 100 }, { x: 10, y: 10, w: 5, h: 5 }), 1);
});

test('nms: 겹치는 박스 중 점수 높은 것만 남김', () => {
  const kept = nms([
    { x: 0, y: 0, w: 10, h: 10, score: 0.5 },
    { x: 1, y: 1, w: 10, h: 10, score: 0.9 },
    { x: 50, y: 50, w: 10, h: 10, score: 0.4 },
  ]);
  assert.equal(kept.length, 2);
  assert.equal(kept[0].score, 0.9);
});

test('nms: 조각 경계에 잘린 박스보다 온전한 박스를 우선', () => {
  const kept = nms([
    { x: 0, y: 0, w: 6, h: 10, score: 0.95, edge: true },
    { x: 0, y: 0, w: 10, h: 10, score: 0.6 },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].w, 10);
});

test('makeTiles: 화면 전체를 겹치게 덮음', () => {
  const W = 1280;
  const H = 720;
  for (const [cols, rows] of [[1, 1], [2, 1], [2, 2], [3, 2]]) {
    const tiles = makeTiles(W, H, cols, rows, 0.15);
    assert.equal(tiles.length, cols * rows);
    assert.equal(Math.min(...tiles.map((t) => t.x)), 0);
    assert.equal(Math.max(...tiles.map((t) => t.x + t.w)), W);
    assert.equal(Math.max(...tiles.map((t) => t.y + t.h)), H);
    for (const t of tiles) {
      assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.w <= W && t.y + t.h <= H);
    }
    if (cols > 1) {
      const [a, b] = tiles;
      assert.ok(a.x + a.w > b.x, '이웃 조각이 겹쳐야 함');
    }
  }
});

test('touchesInnerEdge: 화면 바깥쪽 경계는 잘린 것으로 보지 않음', () => {
  const [left, right] = makeTiles(1280, 720, 2, 1, 0.15);
  assert.equal(touchesInnerEdge({ x: 0, y: 100, w: 50, h: 50 }, left), false); // 화면 왼쪽 끝
  assert.equal(touchesInnerEdge({ x: left.w - 30, y: 100, w: 30, h: 50 }, left), true); // 가운데 경계
  assert.equal(touchesInnerEdge({ x: 0, y: 100, w: 50, h: 50 }, right), true);
});
