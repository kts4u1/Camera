// 실제 페이지를 Chromium으로 열어 처음부터 끝까지 동작을 확인하는 테스트.
//
// 준비:
//   1) npm run vendor                       (AI 엔진·모델을 vendor/ 에 받기)
//   2) python3 tests/e2e/make_scene.py ...  (가짜 술자리 영상 만들기, 파일 안내 참고)
//   3) Playwright 설치 (npm i -D playwright && npx playwright install chromium)
// 실행:
//   npm run test:e2e
//
// 시나리오
//   A. 영상 파일 모드: 영상 1회 재생 동안 오른쪽 사람 1잔, 왼쪽 사람 1잔, 가운데 0잔이어야 함
//   B. 가짜 카메라 모드(전면=좌우반전): 같은 영상을 카메라처럼 넣었을 때 가운데 사람은 0잔,
//      양쪽 사람만 세어져야 함

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const fixtures = join(here, 'fixtures');
const out = join(here, 'out');
mkdirSync(out, { recursive: true });

for (const f of ['scene.webm', 'scene.y4m']) {
  if (!existsSync(join(fixtures, f))) {
    console.error(`테스트 영상이 없어요: ${f}. tests/e2e/make_scene.py 로 먼저 만들어 주세요.`);
    process.exit(1);
  }
}
if (!existsSync(join(root, 'vendor', 'vision_bundle.mjs'))) {
  console.error('vendor/ 가 없어요. npm run vendor 를 먼저 실행해 주세요.');
  process.exit(1);
}

const PORT = 8765;
const BASE = `http://localhost:${PORT}`;
const server = spawn(process.execPath, [join(root, 'scripts', 'serve.mjs'), String(PORT)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 400));

const errors = [];
function watch(page, tag) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`[${tag}] ${msg.text()}`);
    if (process.env.VERBOSE) console.log(`[${tag}:${msg.type()}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`[${tag}] ${err.message}`));
}

const seatSummary = (page) =>
  page.evaluate(() => drinkcam.counter.seats.map((s) => ({ name: s.name, count: s.count, cx: s.cx })));

async function registerSeats(page, tag) {
  await page.waitForFunction(() => drinkcam.state.mode === 'setup', null, { timeout: 120_000 });
  await page.waitForFunction(() => drinkcam.state.liveFaces.length >= 3, null, { timeout: 30_000 });
  await page.click('#btn-detect');
  await page.waitForFunction(() => drinkcam.counter.seats.length >= 3, null, { timeout: 15_000 });
  const n = await page.evaluate(() => drinkcam.counter.seats.length);
  assert.equal(n, 3, `[${tag}] 자리 3개가 등록되어야 함 (실제 ${n})`);
  const inputs = page.locator('#seat-list input');
  // 화면에 보이는 왼쪽→오른쪽 순서와 자리 번호가 같아야 함(전면 카메라 좌우반전 포함)
  const names = ['왼쪽', '가운데', '오른쪽'];
  const order = await page.evaluate(() => {
    const st = drinkcam.state;
    const W = document.querySelector('#video').videoWidth;
    const H = document.querySelector('#video').videoHeight;
    return drinkcam.counter.seats
      .map((s, i) => ({ i, screenX: st.mirrored ? W - s.cx * H : s.cx * H }))
      .sort((a, b) => a.screenX - b.screenX)
      .map((x) => x.i);
  });
  for (let k = 0; k < 3; k++) await inputs.nth(order[k]).fill(names[k]);
  await page.screenshot({ path: join(out, `${tag}-1-setup.png`) });
  await page.click('#btn-setup-done');
  await page.waitForFunction(() => drinkcam.state.mode === 'counting');
}

const byName = (seats) => Object.fromEntries(seats.map((s) => [s.name, s.count]));

const browser = await chromium.launch({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${join(fixtures, 'scene.y4m')}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});

let failed = false;
try {
  // ── A. 영상 파일 모드 ──
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'file');
    await page.goto(`${BASE}/?local=1&video=/tests/e2e/fixtures/scene.webm`);
    await registerSeats(page, 'file');
    // 처음부터 다시 재생하며 1회분을 셈
    await page.evaluate(() => {
      const v = document.querySelector('#video');
      v.loop = false;
      v.currentTime = 0;
      return v.play();
    });
    await page.waitForFunction(() => document.querySelector('#video').currentTime > 5.2, null, { timeout: 30_000 });
    await page.screenshot({ path: join(out, 'file-2-counting.png') });
    await page.waitForFunction(() => document.querySelector('#video').ended, null, { timeout: 30_000 });
    await page.waitForTimeout(500);
    const seats = await seatSummary(page);
    const info = await page.evaluate(() => document.querySelector('#engine-info').textContent);
    console.log('A. 영상 파일 모드 결과:', byName(seats), '|', info);
    await page.click('#btn-log');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out, 'file-3-log.png') });
    assert.deepEqual(byName(seats), { 왼쪽: 1, 가운데: 0, 오른쪽: 1 });
    const thumbs = await page.locator('#log-list img').count();
    assert.equal(thumbs, 2, '인증샷 2장이 기록에 있어야 함');

    // 기록 취소 → 수 감소
    await page.locator('#log-list button', { hasText: '취소' }).first().click();
    const afterUndo = await page.evaluate(() => drinkcam.counter.total());
    assert.equal(afterUndo, 1, '취소하면 총 1잔');

    // 새로고침 후 이어 하기 정보가 남아 있어야 함
    await page.goto(`${BASE}/?local=1`);
    await page.waitForSelector('#btn-resume:not([hidden])');
    console.log('   이어서 하기 버튼:', (await page.textContent('#btn-resume')).trim());
    await ctx.close();
  }

  // ── B. 가짜 카메라 모드 (전면 카메라, 좌우반전) ──
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'camera');
    await page.goto(`${BASE}/?local=1`);
    await page.click('#btn-start-front');
    await registerSeats(page, 'camera');
    const mirrored = await page.evaluate(() => drinkcam.state.mirrored);
    assert.equal(mirrored, true, '전면 카메라는 좌우반전되어야 함');
    // 영상(12초)이 두 바퀴쯤 돌 때까지 기다림
    await page.waitForTimeout(26_000);
    await page.screenshot({ path: join(out, 'camera-2-counting.png') });
    const seats = byName(await seatSummary(page));
    console.log('B. 가짜 카메라 모드 결과:', seats);
    assert.equal(seats['가운데'], 0, '가운데 사람은 잔을 든 적이 없음');
    assert.ok(seats['왼쪽'] >= 1 && seats['왼쪽'] <= 3, `왼쪽 1~3잔 (실제 ${seats['왼쪽']})`);
    assert.ok(seats['오른쪽'] >= 1 && seats['오른쪽'] <= 3, `오른쪽 1~3잔 (실제 ${seats['오른쪽']})`);
    assert.ok(Math.abs(seats['왼쪽'] - seats['오른쪽']) <= 1, '두 사람이 비슷한 횟수로 세어져야 함');

    // 카메라 전환: 기존 카메라를 끄고 다시 열어도 자리·기록은 유지되고 자리 확인 화면으로 돌아와야 함
    await page.click('#btn-settings');
    await page.click('#btn-switch-camera');
    await page.waitForFunction(() => drinkcam.state.mode === 'setup' && document.querySelector('#video').videoWidth > 0);
    const after = byName(await seatSummary(page));
    assert.deepEqual(after, seats, '카메라를 바꿔도 기록 유지');
    console.log('   카메라 전환 후:', after, '| 좌우반전:', await page.evaluate(() => drinkcam.state.mirrored));
    await ctx.close();
  }
} catch (err) {
  failed = true;
  console.error('실패:', err.message);
} finally {
  await browser.close();
  server.kill();
}

// MediaPipe는 정보성 로그(INFO:/W0000 등)도 console.error로 찍으므로 제외.
// MediaPipe 기본 사용 통계 전송(odml.pa.googleapis.com)이 보안 정책에 막히는 것은 의도된 동작이라 제외.
// 그 밖의 보안 정책 위반은 오류로 취급(필요한 리소스가 막혔다는 뜻).
const realErrors = errors.filter(
  (e) => !/favicon|\] INFO:|\] [WI]\d{4} /.test(e) && !/odml\.pa\.googleapis\.com/.test(e),
);
if (realErrors.length) {
  console.error('콘솔 오류:\n' + realErrors.join('\n'));
  failed = true;
}
console.log(failed ? '❌ E2E 실패' : '✅ E2E 통과', `(스크린샷: ${out})`);
process.exit(failed ? 1 : 0);
