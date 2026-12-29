'use strict';

/* Сквозной тест серверной части: импорт демо-пака, лобби на двоих, сведение, Solo Play. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: ioClient } = require('socket.io-client');

const { createApp } = require('../server');
const { ffmpegPath, run, probeMedia } = require('../lib/media');

const ROOT = path.resolve(__dirname, '..');
const DEMO_ZIP = path.join(ROOT, 'assets', 'demo', 'demo-pack.zip');

function log(step) {
  process.stdout.write(`  • ${step}\n`);
}

function waitEvent(socket, event, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`Не дождались события ${event} за ${timeout} мс`));
    }, timeout);
    const onEvent = (data) => {
      clearTimeout(timer);
      resolve(data);
    };
    socket.once(event, onEvent);
  });
}

function connectSocket(base) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(base, { transports: ['websocket'], forceNew: true, reconnection: false });
    const timer = setTimeout(() => reject(new Error('Socket.IO не подключился')), 8000);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('connect_error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve, reject) => {
    socket.timeout(12000).emit(event, payload, (err, response) => {
      if (err) reject(new Error(`Нет ответа на ${event}: ${err.message || err}`));
      else resolve(response);
    });
  });
}

async function pollJob(base, jobId, timeoutMs = 180000) {
  const started = Date.now();
  let lastStatus = '';
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${base}/api/jobs/${jobId}`);
    const data = await res.json();
    const job = data.job;
    if (job.status !== lastStatus) {
      lastStatus = job.status;
      log(`импорт: ${job.status} — ${job.message} (${job.progress}%)`);
    }
    if (job.status === 'done') return job;
    if (job.status === 'error') throw new Error(`Импорт упал: ${job.error}`);
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Импорт не завершился вовремя');
}

async function uploadTrack(base, code, index, playerId, fileBuffer) {
  const form = new FormData();
  form.append('playerId', playerId);
  form.append('track', new Blob([fileBuffer], { type: 'audio/webm' }), 'track.webm');
  const res = await fetch(`${base}/api/rooms/${code}/scenes/${index}/track`, { method: 'POST', body: form });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function main() {
  assert(fs.existsSync(DEMO_ZIP), 'Нет assets/demo/demo-pack.zip — сначала запустите npm run demo');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dubl-party-test-'));
  const ctx = createApp({ dataDir: tempDir, assetsDir: path.join(ROOT, 'assets'), port: 0 });
  const sockets = [];
  let trackBuffer = null;

  try {
    const info = await ctx.start(0);
    const base = `http://127.0.0.1:${info.port}`;
    log(`сервер запущен на ${base}`);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.strictEqual(health.ok, true);

    // --- Демо-пак -----------------------------------------------------------
    const demoRes = await fetch(`${base}/api/packs/demo`, { method: 'POST' });
    assert.strictEqual(demoRes.status, 202);
    const demoStart = await demoRes.json();
    const demoJob = await pollJob(base, demoStart.jobId);
    assert(demoJob.packId);
    const lib1 = await (await fetch(`${base}/api/library`)).json();
    const demoPack = lib1.packs.find((p) => p.id === demoJob.packId);
    assert(demoPack, 'Демо-пак не появился в библиотеке');
    assert(demoPack.scenes.length >= 3, `Ожидалось несколько сцен, получено ${demoPack.scenes.length}`);
    assert(demoPack.scenes[0].thumbUrl, 'Нет обложки сцены');
    log(`демо-пак: ${demoPack.scenes.length} сцены, ${demoPack.totalDuration} с, первая сцена ${demoPack.scenes[0].duration} с`);

    const clipHead = await fetch(`${base}${demoPack.scenes[0].url}`);
    assert.strictEqual(clipHead.status, 200);
    assert(/video\/mp4/.test(clipHead.headers.get('content-type') || ''));

    // --- Загрузка своего ZIP -------------------------------------------------
    const zipForm = new FormData();
    zipForm.append('file', new Blob([fs.readFileSync(DEMO_ZIP)], { type: 'application/zip' }), 'Мой космический архив.zip');
    zipForm.append('title', 'Мой тестовый пак');
    zipForm.append('clipLength', '8');
    zipForm.append('maxClips', '2');
    const zipRes = await fetch(`${base}/api/packs/import`, { method: 'POST', body: zipForm });
    assert.strictEqual(zipRes.status, 202, `ZIP не принят: ${zipRes.status}`);
    const zipStart = await zipRes.json();
    const zipJob = await pollJob(base, zipStart.jobId);
    const lib2 = await (await fetch(`${base}/api/library`)).json();
    const zipPack = lib2.packs.find((p) => p.id === zipJob.packId);
    assert(zipPack, 'Пак из ZIP не появился');
    assert.strictEqual(zipPack.scenes.length, 2, 'maxClips=2 должен дать 2 сцены');
    assert(zipPack.scenes.every((s) => s.duration <= 8.3), 'Длина сцены превышает clipLength');
    log(`ZIP-импорт: «${zipPack.title}», ${zipPack.scenes.length} сцены`);

    // --- Ошибки импорта ------------------------------------------------------
    const badResolve = await fetch(`${base}/api/gamebanana/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/not-gamebanana.zip' }),
    });
    assert.strictEqual(badResolve.status, 422);
    log('GameBanana: посторонние ссылки отклоняются');

    // Подготовим настоящую webm-запись голоса для проверки сведения.
    const trackPath = path.join(tempDir, 'voice.webm');
    await run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4:sample_rate=48000',
      '-c:a', 'libopus', '-b:a', '64k', trackPath,
    ]);
    trackBuffer = fs.readFileSync(trackPath);

    // --- Мультиплеер: лобби на двоих ----------------------------------------
    const host = await connectSocket(base);
    sockets.push(host);
    const guest = await connectSocket(base);
    sockets.push(guest);

    const hostCreated = await emitAck(host, 'room:create', { name: 'Аня', color: '#FF6B4A' });
    assert.strictEqual(hostCreated.ok, true, hostCreated.error);
    const code = hostCreated.code;
    const hostId = hostCreated.playerId;
    const guestJoined = await emitAck(guest, 'room:join', { code, name: 'Борис', color: '#3EE0C4' });
    assert.strictEqual(guestJoined.ok, true, guestJoined.error);
    const guestId = guestJoined.playerId;
    assert.strictEqual(guestJoined.state.players.length, 2);
    log(`лобби ${code}: ${hostCreated.state.players[0].name} + ${guestJoined.state.players[1].name}`);

    const forbidden = await emitAck(guest, 'room:setPack', { packId: demoPack.id });
    assert.strictEqual(forbidden.ok, false, 'Гость не должен менять пак');

    const setPack = await emitAck(host, 'room:setPack', { packId: demoPack.id });
    assert.strictEqual(setPack.ok, true, setPack.error);
    const sceneId = demoPack.scenes[0].id;
    const cfg = await emitAck(host, 'room:setConfig', { roleCount: 2, keepOriginal: true, sceneIds: [sceneId] });
    assert.strictEqual(cfg.ok, true, cfg.error);

    const started = await emitAck(host, 'room:start', {});
    assert.strictEqual(started.ok, true, started.error);
    assert.strictEqual(started.state.phase, 'roles');
    assert.strictEqual(started.state.roles.length, 2);
    assert.strictEqual(Object.values(started.state.assignments).filter(Boolean).length, 0);

    const claim0 = await emitAck(host, 'room:claimRole', { roleId: 'r0' });
    assert.strictEqual(claim0.ok, true, claim0.error);
    const claimBusy = await emitAck(guest, 'room:claimRole', { roleId: 'r0' });
    assert.strictEqual(claimBusy.ok, false, 'Занятую роль нельзя занять повторно');
    const claim1 = await emitAck(guest, 'room:claimRole', { roleId: 'r1' });
    assert.strictEqual(claim1.ok, true, claim1.error);
    assert.strictEqual(claim1.state.assignments.r0, hostId);
    assert.strictEqual(claim1.state.assignments.r1, guestId);
    log('роли: Аня — Звезда, Борис — Шторм');

    const hostCountdown = waitEvent(host, 'scene:countdown');
    const guestCountdown = waitEvent(guest, 'scene:countdown');
    const hostResult = waitEvent(host, 'scene:result', 45000);
    const guestResult = waitEvent(guest, 'scene:result', 45000);

    const begin = await emitAck(host, 'room:beginScene', {});
    assert.strictEqual(begin.ok, true, begin.error);
    const cH = await hostCountdown;
    const cG = await guestCountdown;
    assert.strictEqual(cH.token, cG.token);
    assert(cH.roles.every((r) => r.lines.length >= 1), 'У каждой роли должна быть хотя бы одна реплика');
    assert(cH.timeline.length >= 2);
    log(`сцена 0: ${cH.roles.map((r) => `${r.name}=${r.lines.length}`).join(', ')}, длительность ${cH.scene.duration} с`);

    // Борис без микрофона, Аня присылает настоящую запись.
    guest.emit('scene:noTrack', { token: cG.token });
    await new Promise((r) => setTimeout(r, 150));
    const up = await uploadTrack(base, code, 0, hostId, trackBuffer);
    assert.strictEqual(up.status, 200, `Загрузка трека: ${up.status} ${JSON.stringify(up.data)}`);

    const rH = await hostResult;
    const rG = await guestResult;
    assert.strictEqual(rH.index, 0);
    assert.strictEqual(rH.tracksCount, 1, `Ожидалась 1 дорожка, получено ${rH.tracksCount}`);
    assert.strictEqual(rG.isLast, true);
    log(`сведение: ${rH.tracksCount} дорожка, ${rH.url}`);

    const resultRes = await fetch(`${base}${rH.url}`);
    assert.strictEqual(resultRes.status, 200);
    const resultBuf = Buffer.from(await resultRes.arrayBuffer());
    assert(resultBuf.length > 5000, 'Итоговый MP4 подозрительно маленький');
    const resultFile = path.join(tempDir, 'check-result.mp4');
    fs.writeFileSync(resultFile, resultBuf);
    const resultProbe = await probeMedia(resultFile);
    assert(resultProbe.hasVideo && resultProbe.hasAudio, 'В итоговом файле нет видео или звука');
    log(`готовый дубль: ${resultProbe.duration.toFixed(2)} с, ${resultProbe.width}x${resultProbe.height}, видео+звук`);

    const wrongNext = await emitAck(guest, 'room:nextScene', {});
    assert.strictEqual(wrongNext.ok, false);
    const next = await emitAck(host, 'room:nextScene', {});
    assert.strictEqual(next.ok, true, next.error);
    assert.strictEqual(next.state.phase, 'finished');
    const backLobby = await emitAck(host, 'room:returnToLobby', {});
    assert.strictEqual(backLobby.ok, true, backLobby.error);
    assert.strictEqual(backLobby.state.phase, 'lobby');

    // --- Solo Play -----------------------------------------------------------
    const soloStart = await emitAck(host, 'solo:start', {
      packId: demoPack.id, roleCount: 3, sceneIds: [sceneId], keepOriginal: true, name: 'Аня',
    });
    assert.strictEqual(soloStart.ok, true, soloStart.error);
    assert.strictEqual(soloStart.state.mode, 'solo');
    assert.strictEqual(soloStart.state.phase, 'roles');
    assert.strictEqual(soloStart.state.roles.length, 3);
    assert(Object.values(soloStart.state.assignments).every((v) => v === soloStart.playerId));

    const soloCountdown = waitEvent(host, 'scene:countdown');
    const soloResult = waitEvent(host, 'scene:result', 45000);
    const soloBegin = await emitAck(host, 'room:beginScene', {});
    assert.strictEqual(soloBegin.ok, true, soloBegin.error);
    const sc = await soloCountdown;
    assert.strictEqual(sc.roles.length, 3);
    assert(sc.roles.every((r) => r.lines.length >= 1));
    host.emit('scene:noTrack', { token: sc.token });
    const sr = await soloResult;
    assert.strictEqual(sr.tracksCount, 0);
    const soloRes = await fetch(`${base}${sr.url}`);
    assert.strictEqual(soloRes.status, 200);
    log(`Solo Play: 3 роли, результат без голоса сохранён (${sr.url})`);

    const soloNext = await emitAck(host, 'room:nextScene', {});
    assert.strictEqual(soloNext.ok, true, soloNext.error);
    assert.strictEqual(soloNext.state.phase, 'finished');
    await emitAck(host, 'room:leave', {});
    await emitAck(guest, 'room:leave', {});

    console.log('\nВСЕ СЕРВЕРНЫЕ ПРОВЕРКИ ПРОЙДЕНЫ');
  } finally {
    for (const s of sockets) {
      try { s.disconnect(); } catch (err) { /* noop */ }
    }
    await ctx.stop();
    // Небольшая пауза, чтобы файлы перестали удерживаться на Windows.
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
  }
}

main().catch((err) => {
  console.error('\nТЕСТ ПРОВАЛЕН:', err);
  process.exit(1);
});
