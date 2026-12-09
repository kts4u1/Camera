// 실제 페이지를 Chromium으로 열어 처음부터 끝까지 동작을 확인하는 테스트.
//
// 준비:
//   1) npm run vendor                       (AI 엔진·모델을 vendor/ 에 받기)
//   2) python3 tests/e2e/make_scene.py ...  (가짜 술자리 영상 만들기, 파일 안내 참고)
//   3) Playwright 설치 (npm i -D playwright && npx playwright install chromium)
// 실행:
//   npm run test:e2e
//   ONLY=CD npm run test:e2e   (일부 시나리오만)
//
// 시나리오
//   A. 영상 파일 모드: 영상 1회 재생 동안 오른쪽 사람 맥주 1잔, 왼쪽 사람 소주 1잔, 가운데 0잔이어야 함
//      (잔 크기로 소주/맥주 구분, 기록에서 종류 바꾸기·취소)
//   B. 가짜 카메라 모드(전면=좌우반전): 같은 영상을 카메라처럼 넣었을 때 가운데 사람은 0잔,
//      양쪽 사람만 세어져야 함
//   C. 카메라를 등지고 앉은 사람: 등록 때 한 번 뒤돌아보고(🔄 등짐 표시), 뒤돌아 얼굴과 잔을 함께 보여주면 +1,
//      등진 채 잔만 들면 세지 않아야 함
//   D. 도중에 폰이 밀림: 움직이는 동안은 세지 않고, 멈춘 뒤 자리를 다시 맞춰 그 뒤에 든 잔을 제대로 셈.
//      🏁 끝내기 → 결과 화면 → 계속 마시기, 카메라가 꺼졌을 때 다시 켜기
//   (A~C 의 영상은 폰이 가만히 있는 장면이라 '폰 움직임'으로 잘못 보면 안 됨)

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

for (const f of ['scene.webm', 'scene.y4m', 'scene_back.webm', 'scene_pan.webm']) {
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
  page.evaluate(() =>
    drinkcam.counter.seats.map((s) => ({ name: s.name, count: s.count, counts: { ...s.counts }, cx: s.cx })),
  );

async function registerSeats(page, tag, { beforeDetect, beforeStart } = {}) {
  await page.waitForFunction(() => drinkcam.state.mode === 'setup', null, { timeout: 120_000 });
  if (beforeDetect) await beforeDetect();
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
  if (beforeStart) await beforeStart();
  await page.click('#btn-setup-done');
  await page.waitForFunction(() => drinkcam.state.mode === 'counting');
}

const byName = (seats) => Object.fromEntries(seats.map((s) => [s.name, s.count]));
const byDrink = (seats) => Object.fromEntries(seats.map((s) => [s.name, `소주${s.counts.soju}·맥주${s.counts.beer}`]));
const autoEvents = (page) =>
  page.evaluate(() =>
    drinkcam.counter.events
      .filter((e) => e.type === 'auto')
      .map((e) => `${e.seatName}:${e.drink}(×${e.heightRatio?.toFixed(2)}, h/w ${e.aspect?.toFixed(2)})`),
  );

const browser = await chromium.launch({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${join(fixtures, 'scene.y4m')}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});

let failed = false;
const run = (k) => !process.env.ONLY || process.env.ONLY.toUpperCase().includes(k);
try {
  // ── A. 영상 파일 모드 ──
  if (run('A')) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'file');
    await page.goto(`${BASE}/?local=1&video=/tests/e2e/fixtures/scene.webm`);
    // 카운트 시작 전에 영상을 멈추고 처음으로 돌려 둠 → 카운트 시작 후 처음부터 1회분만 셈
    await registerSeats(page, 'file', {
      beforeStart: () =>
        page.evaluate(async () => {
          const v = document.querySelector('#video');
          v.pause();
          v.loop = false;
          v.currentTime = 0;
          await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
        }),
    });
    await page.evaluate(() => document.querySelector('#video').play());
    await page.waitForFunction(() => document.querySelector('#video').currentTime > 5.2, null, { timeout: 30_000 });
    await page.screenshot({ path: join(out, 'file-2-counting.png') });
    await page.waitForFunction(() => document.querySelector('#video').ended, null, { timeout: 30_000 });
    await page.waitForTimeout(500);
    const seats = await seatSummary(page);
    const info = await page.evaluate(() => document.querySelector('#engine-info').textContent);
    console.log('A. 영상 파일 모드 결과:', byDrink(seats), '|', info);
    console.log('   자동 판정:', (await autoEvents(page)).join(', '));
    assert.equal(await page.evaluate(() => drinkcam.state.motionEpisodes), 0, '[A] 가만히 있는 영상을 폰 움직임으로 보면 안 됨');
    await page.click('#btn-log');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out, 'file-3-log.png') });
    assert.deepEqual(byDrink(seats), { 왼쪽: '소주1·맥주0', 가운데: '소주0·맥주0', 오른쪽: '소주0·맥주1' });
    const thumbs = await page.locator('#log-list img').count();
    assert.equal(thumbs, 2, '인증샷 2장이 기록에 있어야 함');
    const total = await page.textContent('#total');
    assert.equal(total, '🍶 1 · 🍺 1', `상단 합계 표시 (실제 ${total})`);

    // 기록에서 종류 바꾸기: 가장 최근 기록(왼쪽 소주)을 맥주로 → 다시 소주로
    await page.locator('#log-list button', { hasText: '🍺로 변경' }).first().click();
    let left = (await seatSummary(page)).find((s) => s.name === '왼쪽');
    assert.deepEqual(left.counts, { soju: 0, beer: 1 }, '소주→맥주로 바꾸기');
    await page.locator('#log-list button', { hasText: '🍶로 변경' }).first().click();
    left = (await seatSummary(page)).find((s) => s.name === '왼쪽');
    assert.deepEqual(left.counts, { soju: 1, beer: 0 }, '다시 소주로');

    // 기록 취소 → 수 감소
    await page.locator('#log-list button', { hasText: '취소' }).first().click();
    const afterUndo = await page.evaluate(() => drinkcam.counter.total());
    assert.equal(afterUndo, 1, '취소하면 총 1잔');

    // 점수판에서 이름을 누르면 그 사람 패널: 맥주 +1 → 2잔
    await page.click('[data-close]:visible');
    await page.locator('#scoreboard .chip', { hasText: '오른쪽' }).click();
    await page.waitForSelector('#panel-seat:not([hidden])');
    await page.locator('#seat-counters .drink-row', { hasText: '맥주' }).locator('button', { hasText: '+' }).click();
    const right = (await seatSummary(page)).find((s) => s.name === '오른쪽');
    assert.deepEqual(right.counts, { soju: 0, beer: 2 }, '직접 맥주 +1');
    await page.screenshot({ path: join(out, 'file-4-seat.png') });

    // 새로고침 후 이어 하기 정보가 남아 있어야 함
    await page.goto(`${BASE}/?local=1`);
    await page.waitForSelector('#btn-resume:not([hidden])');
    console.log('   이어서 하기 버튼:', (await page.textContent('#btn-resume')).trim());
    await ctx.close();
  }

  // ── B. 가짜 카메라 모드 (전면 카메라, 좌우반전) ──
  if (run('B')) {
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
    const raw = await seatSummary(page);
    const seats = byName(raw);
    if (process.env.VERBOSE_EVENTS) console.log('before switch', Date.now() % 100000);
    console.log('B. 가짜 카메라 모드 결과:', byDrink(raw));
    console.log('   자동 판정:', (await autoEvents(page)).join(', '));
    assert.equal(await page.evaluate(() => drinkcam.state.motionEpisodes), 0, '[B] 가만히 있는 카메라를 폰 움직임으로 보면 안 됨');
    // 전면 카메라는 좌우반전이라 화면 왼쪽 = 영상 속 오른쪽 사람(맥주잔), 화면 오른쪽 = 소주잔 든 사람
    const beerP = raw.find((s) => s.name === '왼쪽');
    const sojuP = raw.find((s) => s.name === '오른쪽');
    assert.equal(beerP.counts.soju, 0, '맥주잔 든 사람이 소주로 세지면 안 됨');
    assert.equal(sojuP.counts.beer, 0, '소주잔 든 사람이 맥주로 세지면 안 됨');
    assert.equal(seats['가운데'], 0, '가운데 사람은 잔을 든 적이 없음');
    assert.ok(seats['왼쪽'] >= 1 && seats['왼쪽'] <= 3, `왼쪽 1~3잔 (실제 ${seats['왼쪽']})`);
    assert.ok(seats['오른쪽'] >= 1 && seats['오른쪽'] <= 3, `오른쪽 1~3잔 (실제 ${seats['오른쪽']})`);
    assert.ok(Math.abs(seats['왼쪽'] - seats['오른쪽']) <= 1, '두 사람이 비슷한 횟수로 세어져야 함');

    // 카메라 전환: 기존 카메라를 끄고 다시 열어도 자리·기록은 유지되고 자리 확인 화면으로 돌아와야 함
    await page.click('#btn-settings');
    await page.click('#btn-switch-camera');
    await page.waitForFunction(() => drinkcam.state.mode === 'setup' && document.querySelector('#video').videoWidth > 0);
    const after = byName(await seatSummary(page));
    if (process.env.VERBOSE_EVENTS) {
      console.log(await page.evaluate(() => JSON.stringify(drinkcam.counter.events.map((e) => [e.seatName, e.type, e.drink, e.delta, e.at % 100000]))));
    }
    // 설정을 여는 동안에도 카운트는 계속되므로, 줄어들지 않았는지(기록 유지)와 자리 이름이 그대로인지 확인
    assert.deepEqual(Object.keys(after).sort(), Object.keys(seats).sort(), '카메라를 바꿔도 자리 유지');
    for (const k of Object.keys(seats)) {
      assert.ok(after[k] >= seats[k], `카메라를 바꿔도 기록 유지 (${k}: ${seats[k]} → ${after[k]})`);
    }
    const consistent = await page.evaluate(() =>
      drinkcam.counter.seats.every(
        (s) => s.count === drinkcam.counter.events.filter((e) => e.seatId === s.id && !e.cancelled).reduce((n, e) => n + e.delta, 0),
      ),
    );
    assert.ok(consistent, '자리별 잔 수와 기록이 일치');
    console.log('   카메라 전환 후:', after, '| 좌우반전:', await page.evaluate(() => drinkcam.state.mirrored));
    await ctx.close();
  }

  // ── C. 카메라를 등지고 앉은 사람 ──
  if (run('C')) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'back');
    await page.goto(`${BASE}/?local=1&video=/tests/e2e/fixtures/scene_back.webm`);
    await registerSeats(page, 'back', {
      // 앞사람이 뒤돌아 카메라를 보는 0~2초 사이, 세 얼굴이 다 보일 때 멈추고 등록
      beforeDetect: () =>
        page.waitForFunction(
          () => {
            const v = document.querySelector('#video');
            if (v.currentTime > 0.2 && v.currentTime < 1.8 && drinkcam.state.liveFaces.length >= 3) {
              v.pause();
              return true;
            }
            return false;
          },
          null,
          { timeout: 60_000, polling: 50 },
        ),
      beforeStart: async () => {
        // 앞사람(화면 오른쪽, 가장 큰 얼굴) 자리를 '🔄 등짐'으로
        const idx = await page.evaluate(() => drinkcam.counter.seats.findIndex((s) => s.name === '오른쪽'));
        await page.locator('#seat-list li').nth(idx).locator('button.turn').click();
        const turned = await page.evaluate(() => drinkcam.counter.seats.filter((s) => s.turned).map((s) => s.name));
        assert.deepEqual(turned, ['오른쪽'], '등짐 표시');
        await page.evaluate(async () => {
          const v = document.querySelector('#video');
          v.loop = false;
          v.currentTime = 0;
          await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
        });
      },
    });
    await page.evaluate(() => document.querySelector('#video').play());
    // 등진 채 잔을 든 동안: 잔은 인식되지만 '얼굴 확인' 상태로 기다리고 세지 않아야 함
    await page.waitForFunction(
      () => drinkcam.state.tracks.some((t) => t.state === 'noface'),
      null,
      { timeout: 30_000, polling: 100 },
    );
    await page.screenshot({ path: join(out, 'back-2-no-face.png') });
    const chip = await page.locator('#scoreboard .chip', { hasText: '오른쪽' }).textContent();
    await page.waitForFunction(() => document.querySelector('#video').ended, null, { timeout: 30_000 });
    await page.waitForTimeout(500);
    const raw = await seatSummary(page);
    console.log('C. 등지고 앉은 사람 결과:', byDrink(raw), '| 점수판:', chip.replace(/\s+/g, ' ').trim());
    console.log('   자동 판정:', (await autoEvents(page)).join(', '));
    if (process.env.VERBOSE_EVENTS) {
      console.log(await page.evaluate(() => JSON.stringify(drinkcam.counter.events.map((e) => [e.seatName, e.label, e.score, e.box]))));
    }
    assert.deepEqual(byDrink(raw), { 왼쪽: '소주0·맥주0', 가운데: '소주0·맥주0', 오른쪽: '소주0·맥주1' });
    assert.ok(chip.includes('🔄'), '등진 자리는 점수판에 🔄 표시');
    assert.equal(await page.evaluate(() => drinkcam.state.motionEpisodes), 0, '[C] 사람이 뒤도는 것을 폰 움직임으로 보면 안 됨');
    await ctx.close();
  }

  // ── D. 도중에 폰이 밀림 + 끝내기 ──
  if (run('D')) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'pan');
    await page.goto(`${BASE}/?local=1&video=/tests/e2e/fixtures/scene_pan.webm`);
    await registerSeats(page, 'pan', {
      beforeDetect: () =>
        page.waitForFunction(
          () => {
            const v = document.querySelector('#video');
            if (v.currentTime > 0.05 && v.currentTime < 0.35 && drinkcam.state.liveFaces.length >= 3) {
              v.pause();
              return true;
            }
            return false;
          },
          null,
          { timeout: 60_000, polling: 50 },
        ),
      beforeStart: () =>
        page.evaluate(async () => {
          const v = document.querySelector('#video');
          v.loop = false;
          v.currentTime = 0;
          await new Promise((r) => (v.seeking ? v.addEventListener('seeked', r, { once: true }) : r()));
        }),
    });
    const before = await page.evaluate(() => drinkcam.counter.seats.map((s) => s.cx));
    await page.evaluate(() => document.querySelector('#video').play());
    await page.waitForFunction(() => drinkcam.state.motionEpisodes >= 1, null, { timeout: 20_000, polling: 50 });
    await page.screenshot({ path: join(out, 'pan-1-moving.png') });
    await page.waitForFunction(() => document.querySelector('#video').ended, null, { timeout: 40_000 });
    await page.waitForTimeout(500);
    const raw = await seatSummary(page);
    const after = await page.evaluate(() => drinkcam.counter.seats.map((s) => s.cx));
    const shift = after.map((x, i) => +(x - before[i]).toFixed(3));
    console.log('D. 폰이 밀린 장면 결과:', byDrink(raw), '| 폰 움직임', await page.evaluate(() => drinkcam.state.motionEpisodes), '회 | 자리 이동', shift);
    console.log('   자동 판정:', (await autoEvents(page)).join(', '));
    assert.deepEqual(byDrink(raw), { 왼쪽: '소주1·맥주0', 가운데: '소주0·맥주0', 오른쪽: '소주0·맥주1' });
    // 화면이 왼쪽으로 70px(= 영상 세로의 0.097) 밀렸으니 자리도 그만큼 따라가야 함
    for (const d of shift) assert.ok(Math.abs(d + 0.097) < 0.04, `자리가 화면과 함께 옮겨져야 함 (${shift})`);

    // 🏁 끝내기 → 결과 화면
    await page.click('#btn-finish');
    await page.waitForSelector('#screen-result:not([hidden])');
    const rows = await page.locator('#result-list .result-row').allTextContents();
    console.log('   결과 화면:', (await page.textContent('#result-total')).replace(/\s+/g, ' ').trim(), '|', rows.map((r) => r.replace(/\s+/g, ' ').trim()).join(' / '));
    assert.equal(rows.length, 3, '결과 화면에 세 사람');
    assert.ok(await page.evaluate(() => document.querySelector('#video').paused), '끝내면 영상(카메라)이 멈춤');
    await page.screenshot({ path: join(out, 'pan-2-result.png') });
    // 계속 마시기 → 기록 그대로 다시 셈
    await page.click('#btn-result-continue');
    await page.waitForFunction(() => drinkcam.state.mode === 'counting', null, { timeout: 30_000 });
    assert.equal(await page.evaluate(() => drinkcam.counter.total()), 2, '계속 마시면 기록 유지');
    await ctx.close();
  }

  // ── E. 카메라가 꺼졌을 때 ──
  if (run('E')) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await ctx.newPage();
    watch(page, 'camoff');
    await page.goto(`${BASE}/?local=1`);
    await page.click('#btn-start-front');
    await registerSeats(page, 'camoff');
    await page.evaluate(() => drinkcam.counter.adjust?.(drinkcam.counter.seats[0].id, 1, 'soju'));
    const kill = () =>
      page.evaluate(() => {
        const track = drinkcam.state.stream.getVideoTracks()[0];
        track.stop();
        track.dispatchEvent(new Event('ended')); // 다른 앱이 카메라를 가져가거나 화면이 꺼진 것처럼
      });
    // 1) 화면이 보이는 중이면 자동으로 다시 켜고 카운트로 돌아옴
    await kill();
    await page.waitForFunction(
      () => drinkcam.state.mode === 'counting' && drinkcam.state.stream?.getVideoTracks()[0]?.readyState === 'live',
      null,
      { timeout: 30_000 },
    );
    console.log('E. 카메라가 꺼지면 자동으로 다시 켬: 모드', await page.evaluate(() => drinkcam.state.mode));
    // 2) 다시 켜지 못하면 '카메라가 꺼졌어요' 화면 → 버튼으로 다시 켜기
    await page.evaluate(() => {
      window.__gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('busy', 'NotReadableError'));
    });
    await kill();
    await page.waitForSelector('#screen-paused:not([hidden])', { timeout: 30_000 });
    await page.screenshot({ path: join(out, 'camoff-1-paused.png') });
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = window.__gum;
    });
    await page.click('#btn-paused-resume');
    await page.waitForFunction(() => drinkcam.state.mode === 'counting', null, { timeout: 30_000 });
    await page.waitForFunction(() => !drinkcam.state.realign, null, { timeout: 30_000 });
    console.log('   꺼짐 화면 → 다시 켜기 후 모드:', await page.evaluate(() => drinkcam.state.mode), '| 자리', await page.evaluate(() => drinkcam.counter.seats.length));
    assert.equal(await page.evaluate(() => drinkcam.counter.seats.length), 3, '다시 켜도 자리 유지');
    assert.ok((await page.evaluate(() => drinkcam.counter.total())) >= 1, '다시 켜도 기록 유지');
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
