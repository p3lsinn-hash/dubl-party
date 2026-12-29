'use strict';

/*
 * Сквозной браузерный тест ручной записи (Edge/Chrome + фейковый микрофон).
 * Проверяет: нет автоотсчёта; запись по удержанию кнопки; остановку отпусканием;
 * «Заново»; запись по короткому клику и «Стоп»; перезапись и остановку клавишей R / Р;
 * прослушивание, отправку и сведение MP4 с голосовой дорожкой.
 *
 * Запуск: node tests/ui-recording.e2e.js (или npm run test:ui).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright-core');

const { createApp } = require('../server');
const { probeMedia } = require('../lib/media');

const ROOT = path.resolve(__dirname, '..');
const BROWSER_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function log(step) {
  process.stdout.write(`  • ${step}\n`);
}

async function pollJob(base, jobId, timeoutMs = 180000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${base}/api/jobs/${jobId}`);
    const data = await res.json();
    if (data.job.status === 'done') return data.job;
    if (data.job.status === 'error') throw new Error(`Импорт демо-пака упал: ${data.job.error}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Импорт демо-пака не завершился вовремя');
}

async function main() {
  const executablePath = BROWSER_CANDIDATES.find((p) => fs.existsSync(p));
  if (!executablePath) {
    console.log('Браузер Edge/Chrome не найден — UI-тест пропущен.');
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dubl-ui-e2e-'));
  const shotDir = path.join(os.tmpdir(), 'gigatool');
  fs.mkdirSync(shotDir, { recursive: true });
  const ctx = createApp({ dataDir: tempDir, assetsDir: path.join(ROOT, 'assets'), port: 0 });
  let browser = null;

  try {
    const info = await ctx.start(0);
    const base = `http://localhost:${info.port}`;
    log(`сервер: ${base}`);

    const demoStart = await (await fetch(`${base}/api/packs/demo`, { method: 'POST' })).json();
    const job = demoStart.done ? null : await pollJob(base, demoStart.jobId);
    const packId = demoStart.packId || (job && job.packId);
    assert(packId, 'Не удалось получить демо-пак');
    log('демо-пак импортирован');

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--no-sandbox',
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'ru-RU',
      permissions: ['microphone'],
    });
    await context.grantPermissions(['microphone'], { origin: base });
    await context.addInitScript(({ pid }) => {
      localStorage.setItem('dubl.profile.v1', JSON.stringify({ name: 'Тестер', color: '#3EE0C4' }));
      localStorage.setItem('dubl.solo.v1', JSON.stringify({ packId: pid, roleCount: 3, keepOriginal: true }));
    }, { pid: packId });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
    });

    const stateInfo = () => page.evaluate(() => {
      const take = (typeof state !== 'undefined') ? state.take : null;
      const video = document.querySelector('#studio-video');
      return {
        screen: document.body.dataset.screen,
        phase: take ? take.phase : null,
        attempt: take ? take.attempt : 0,
        overlayKind: take ? take.overlayKind : null,
        holdOrigin: take ? take.recordingHoldOrigin : null,
        blobSize: take && take.recordedBlob ? take.recordedBlob.size : 0,
        recordedDuration: take ? take.recordedDuration : 0,
        videoTime: video ? video.currentTime : null,
        videoPaused: video ? video.paused : null,
      };
    });
    const waitPhase = (phase, timeout = 6000) => page.waitForFunction((p) => {
      try { return state.take && state.take.phase === p; } catch (err) { return false; }
    }, phase, { timeout });

    await page.goto(`${base}/?e2e=${Date.now()}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btn-solo', { timeout: 10000 });

    // Solo Play, оставляем одну сцену
    await page.click('#btn-solo');
    await page.waitForSelector('#screen-solo.active');
    await page.waitForSelector('#solo-scenes .scene-card');
    for (const id of ['clip-002', 'clip-003', 'clip-004']) {
      await page.click(`#solo-scenes .scene-card[data-scene-id="${id}"]`);
      await page.waitForTimeout(300);
    }
    assert.strictEqual(await page.locator('#solo-scenes .scene-card.selected').count(), 1, 'Должна остаться одна сцена');
    await page.click('#solo-start-btn');
    await page.waitForSelector('#screen-roles.active');
    await page.waitForFunction(() => {
      const title = document.querySelector('#roles-mic-title');
      return title && /готов/i.test(title.textContent);
    }, null, { timeout: 10000 });
    log('микрофон (fake media device) готов');

    await page.click('#roles-begin-btn');
    await page.waitForSelector('#screen-studio.active');
    await page.waitForSelector('#studio-record-btn', { timeout: 6000 });
    const readyHtml = await page.locator('#studio-overlay').innerText();
    assert(/ЗАПИСАТЬ/i.test(readyHtml), 'Нет кнопки «Записать»');
    assert.strictEqual(await page.locator('#countdown-num').count(), 0, 'Отсчёт 3–2–1 не должен показываться');
    await page.waitForTimeout(1300);
    let s = await stateInfo();
    assert.strictEqual(s.phase, 'ready', 'Без нажатия запись не должна начинаться сама');
    assert.strictEqual(s.videoPaused, true, 'Видео не должно запускаться без нажатия');
    await page.screenshot({ path: path.join(shotDir, 'e2e-ready.png') });
    log('готовность: отсчёта нет, запись сама не стартует');

    // 1. Удержание кнопки: запись идёт, пока держим; отпускание останавливает
    let box = await page.locator('#studio-record-btn').boundingBox();
    assert(box && box.width > 50, 'Кнопка записи не найдена');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await waitPhase('recording');
    await page.waitForTimeout(750);
    s = await stateInfo();
    assert.strictEqual(s.phase, 'recording', 'Запись должна идти при удержании');
    assert.strictEqual(s.holdOrigin, 'pointer', 'Удержание должно отслеживаться');
    assert(s.videoTime > 0.3, 'Видео должно играть во время записи');
    await page.mouse.up();
    await waitPhase('review');
    s = await stateInfo();
    assert.strictEqual(s.attempt, 1);
    assert(s.blobSize > 600, `Слишком маленькая запись: ${s.blobSize}`);
    let review = await page.evaluate(() => ({
      header: document.querySelector('.review-card h3') && document.querySelector('.review-card h3').textContent,
      hasAudio: Boolean(document.querySelector('#studio-review-audio')),
      buttons: Array.from(document.querySelectorAll('.review-actions button')).map((b) => b.textContent.trim()),
    }));
    assert(review.hasAudio, 'В обзоре дубля нет аудиоплеера');
    assert(review.buttons.some((b) => /Отправить дубль/.test(b)), 'Нет кнопки «Отправить дубль»');
    assert(review.buttons.some((b) => /Перезаписать/.test(b)), 'Нет кнопки «Перезаписать»');
    await page.screenshot({ path: path.join(shotDir, 'e2e-review.png') });
    log(`удержание кнопки: запись ${s.recordedDuration.toFixed(2)} с, blob ${s.blobSize} байт, есть прослушивание и перезапись`);

    // 2. «Перезаписать» сразу запускает новую запись; «Заново» сбрасывает её в готовность
    const attemptBeforeRerecord = s.attempt;
    await page.click('[data-studio-action="rerecord"]');
    await waitPhase('recording');
    s = await stateInfo();
    assert(s.attempt > attemptBeforeRerecord, 'Перезапись должна начать новую попытку записи');
    await page.waitForTimeout(350);
    await page.click('#studio-redo-btn');
    await waitPhase('ready');
    await page.waitForSelector('#studio-record-btn');
    s = await stateInfo();
    assert.strictEqual(s.videoPaused, true, 'После «Заново» видео должно стоять на паузе');
    log('«Перезаписать» запускает запись сразу, «Заново» возвращает в готовность');

    // 3. Короткий клик: запись продолжается после отпускания, останавливаем кнопкой «Стоп»
    box = await page.locator('#studio-record-btn').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(50);
    await page.mouse.up();
    await waitPhase('recording');
    await page.waitForTimeout(500);
    s = await stateInfo();
    assert.strictEqual(s.phase, 'recording', 'После короткого клика запись должна продолжаться');
    await page.click('#studio-stop-btn');
    await waitPhase('review');
    s = await stateInfo();
    assert(s.blobSize > 600);
    log('короткий клик + кнопка «Стоп»: дубль остановлен и готов к прослушиванию');

    // 4. Клавиша R: удержание в обзоре запускает перезапись, отпускание останавливает
    await page.keyboard.down('r');
    await waitPhase('recording');
    await page.waitForTimeout(800);
    s = await stateInfo();
    assert.strictEqual(s.phase, 'recording');
    assert.strictEqual(s.holdOrigin, 'key', 'Удержание R должно отслеживаться');
    await page.keyboard.up('r');
    await waitPhase('review');
    log('R / Р удержанием: перезапись стартует и останавливается при отпускании');

    // 5. Короткое нажатие R запускает запись, повторное R — останавливает
    await page.keyboard.down('r');
    await waitPhase('recording');
    await page.waitForTimeout(80);
    await page.keyboard.up('r');
    await page.waitForTimeout(700);
    s = await stateInfo();
    assert.strictEqual(s.phase, 'recording', 'Короткое нажатие R должно оставлять запись активной');
    await page.keyboard.press('r');
    await waitPhase('review');
    s = await stateInfo();
    assert(s.blobSize > 600);
    log('короткое R: старт записи, повторное R — стоп');

    // 6. Отправка дубля и сведение
    const resultPromise = page.waitForSelector('#screen-result.active', { timeout: 30000 });
    await page.click('[data-studio-action="send"]');
    await resultPromise;
    await page.waitForTimeout(600);
    const resInfo = await page.evaluate(() => {
      const room = state.room;
      const r = (room.results || []).find((x) => x && x.index === room.sceneIndex) || null;
      const v = document.querySelector('#result-video');
      return {
        tracksCount: r && r.tracksCount,
        totalPlayers: r && r.totalPlayers,
        mixedBy: r && r.mixedBy,
        url: r && r.url,
        meta: document.querySelector('#result-meta') && document.querySelector('#result-meta').textContent,
        cast: document.querySelector('#result-cast') && document.querySelector('#result-cast').innerText.replace(/\s+/g, ' '),
        videoW: v && v.videoWidth,
        videoH: v && v.videoHeight,
        videoDur: v && v.duration,
      };
    });
    assert.strictEqual(resInfo.tracksCount, 1, 'В дубле должна быть одна голосовая дорожка');
    assert(Array.isArray(resInfo.mixedBy) && resInfo.mixedBy.includes('Тестер'), 'В титрах должен быть игрок');
    assert(resInfo.videoW === 1280 && resInfo.videoH === 720, 'Итоговое видео должно быть 1280x720');
    const resultRes = await fetch(`${base}${resInfo.url}`);
    assert.strictEqual(resultRes.status, 200);
    const resultFile = path.join(tempDir, 'e2e-result.mp4');
    fs.writeFileSync(resultFile, Buffer.from(await resultRes.arrayBuffer()));
    const probe = await probeMedia(resultFile);
    assert(probe.hasVideo && probe.hasAudio, 'В итоговом MP4 нет видео или звука');
    await page.screenshot({ path: path.join(shotDir, 'e2e-result.png') });
    log(`сведение: дорожек ${resInfo.tracksCount}, «${resInfo.meta}», MP4 ${probe.width}x${probe.height}, ${probe.duration.toFixed(2)} с`);

    assert.deepStrictEqual(errors, [], `Ошибки на странице: ${errors.join(' | ')}`);
    console.log('\nUI-ТЕСТ РУЧНОЙ ЗАПИСИ ПРОЙДЕН');
    console.log(`Скриншоты: ${shotDir}\\e2e-ready.png, e2e-review.png, e2e-result.png`);
  } finally {
    if (browser) {
      try { await browser.close(); } catch (err) { /* noop */ }
    }
    await ctx.stop();
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
  }
}

main().catch((err) => {
  console.error('\nUI-ТЕСТ ПРОВАЛЕН:', err);
  process.exit(1);
});
