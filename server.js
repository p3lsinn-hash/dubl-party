'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const express = require('express');
const multer = require('multer');
const selfsigned = require('selfsigned');
const { Server } = require('socket.io');

const { Library } = require('./lib/library');
const { Importer, resolveGameBanana, UserError, fixUploadName, isVideoName, MAX_ARCHIVE_BYTES } = require('./lib/importer');
const { RoomManager, RoomError, MAX_PLAYERS } = require('./lib/rooms');
const { translatePack, TranslateError } = require('./lib/translate');
const { LineClipStore } = require('./lib/lineclips');
const { ProfileStore } = require('./lib/profiles');
const { AchievementStore } = require('./lib/achievements');

const ROOT = __dirname;
const APP_NAME = 'ДУБЛЬ!';
const APP_VERSION = '1.1.0-beta';
const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_HTTPS_PORT = Number(process.env.HTTPS_PORT) || 3443;
const DEFAULT_DATA_DIR = process.env.DUBL_DATA_DIR
  ? path.resolve(process.env.DUBL_DATA_DIR)
  : path.join(ROOT, 'data');
const ASSETS_DIR = path.join(ROOT, 'assets');
const IO_OPTIONS = {
  maxHttpBufferSize: 2 * 1024 * 1024,
  pingInterval: 10000,
  pingTimeout: 9000,
};

function isLoopbackHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function clientIpKey(req) {
  const raw = String(req.ip || (req.socket && req.socket.remoteAddress) || '').trim();
  return raw.replace(/^::ffff:/i, '').replace(/^::1$/, '127.0.0.1');
}

async function ensureCertificate(dataDir, addresses) {
  const ips = [...new Set(['127.0.0.1', ...addresses.filter(Boolean)])].sort();
  const ipsKey = ips.join(',');
  const certDir = path.join(dataDir, 'certs');
  const certFile = path.join(certDir, 'local-game.json');
  try {
    if (fs.existsSync(certFile)) {
      const saved = JSON.parse(fs.readFileSync(certFile, 'utf8'));
      if (saved && saved.ipsKey === ipsKey && saved.cert && saved.key) return saved;
    }
  } catch (err) { /* перегенерируем */ }

  const altNames = [{ type: 2, value: 'localhost' }, ...ips.map((ip) => ({ type: 7, ip }))];
  const notBeforeDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfterDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'dubl-local-game' }],
    {
      keyType: 'rsa',
      keySize: 2048,
      algorithm: 'sha256',
      notBeforeDate,
      notAfterDate,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'subjectAltName', altNames },
      ],
    },
  );
  const record = { ipsKey, cert: pems.cert, key: pems.private, createdAt: Date.now() };
  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(certFile, JSON.stringify(record, null, 2), 'utf8');
  return record;
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const address = server.address();
      resolve(address && typeof address === 'object' ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

function openBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'cmd';
      args = ['/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch (err) { /* браузер можно открыть вручную */ }
}

function createApp(options = {}) {
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : DEFAULT_DATA_DIR;
  const assetsDir = options.assetsDir ? path.resolve(options.assetsDir) : ASSETS_DIR;
  const demoZip = path.join(assetsDir, 'demo', 'demo-pack.zip');

  const library = new Library(dataDir);
  const lineClips = new LineClipStore(library);
  const profiles = new ProfileStore(dataDir);
  const achievements = new AchievementStore(dataDir);
  let ioRef = null;
  let roomsRef = null;

  const importer = new Importer({
    library,
    assetsDir,
    onPackReady: (summary) => {
      if (ioRef) ioRef.emit('library:updated', { pack: summary, time: Date.now() });
    },
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const server = http.createServer(app);
  let httpsServer = null;
  let httpsPort = null;
  const io = new Server(server, IO_OPTIONS);
  ioRef = io;

  // Гости, открывшие HTTP-адрес по сети, автоматически попадают на HTTPS:
  // браузеры разрешают запись микрофона только в защищённом контексте.
  app.use((req, res, next) => {
    if (!httpsPort || req.secure) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/socket.io')) return next();
    const rawHost = String(req.headers.host || '');
    const host = rawHost.startsWith('[') ? rawHost.slice(1, rawHost.indexOf(']')) : rawHost.split(':')[0];
    if (!host || isLoopbackHost(host)) return next();
    const target = `https://${host.includes(':') ? `[${host}]` : host}:${httpsPort}${req.originalUrl}`;
    return res.redirect(302, target);
  });

  const rooms = new RoomManager({ io, library, achievements });
  roomsRef = rooms;
  io.on('connection', (socket) => rooms.register(socket));

  // ----------------------------------------------------------------- uploads
  const packUpload = multer({
    dest: library.tmpDir,
    limits: { fileSize: MAX_ARCHIVE_BYTES, files: 1 },
    fileFilter: (req, file, cb) => {
      const name = fixUploadName(file.originalname).toLowerCase();
      if (/\.(zip|mp4|webm|mov|mkv|avi|m4v|ogv|mpg|mpeg|wmv)$/.test(name)) cb(null, true);
      else cb(new UserError('Поддерживаются ZIP-архивы и видеофайлы MP4, WebM, MOV, MKV, AVI, M4V.', 'UNSUPPORTED_FILE'));
    },
  });
  const trackUpload = multer({
    dest: library.tmpDir,
    limits: { fileSize: 40 * 1024 * 1024, files: 1 },
  });

  // ------------------------------------------------------------- static files
  app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'], maxAge: 0 }));
  app.use('/media/packs', express.static(library.packsDir, { maxAge: '1h', fallthrough: true }));
  app.use('/media/results', express.static(library.resultsDir, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
  }));

  // Вырезки из фильма для реплик пака: режутся один раз и лежат в data/tmp/lineclips.
  app.get('/media/lineclips/:packId/:file', async (req, res) => {
    try {
      const packId = String(req.params.packId || '');
      const lineId = String(req.params.file || '').replace(/\.mp4$/i, '');
      const file = await lineClips.ensure(packId, lineId);
      if (!file) return res.status(404).json({ error: 'Вырезка не найдена.' });
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.sendFile(file);
    } catch (err) {
      console.error('[lineclip]', err && err.message);
      return res.status(500).json({ error: 'Не удалось подготовить вырезку.' });
    }
  });

  // ------------------------------------------------------------------ helpers
  function getAddresses() {
    const result = [];
    const nets = os.networkInterfaces();
    for (const [name, entries] of Object.entries(nets)) {
      for (const entry of entries || []) {
        const isV4 = entry.family === 'IPv4' || entry.family === 4;
        if (!isV4 || entry.internal) continue;
        const lower = name.toLowerCase();
        const radmin = lower.includes('radmin') || entry.address.startsWith('26.');
        result.push({ name, address: entry.address, radmin });
      }
    }
    result.sort((a, b) => Number(b.radmin) - Number(a.radmin));
    return result;
  }

  function buildInfo() {
    const actualPort = server.address() && typeof server.address() === 'object' ? server.address().port : (options.port ?? DEFAULT_PORT);
    const addresses = getAddresses();
    const radmin = addresses.find((a) => a.radmin) || null;
    const primary = radmin || addresses[0] || { name: 'localhost', address: '127.0.0.1', radmin: false };
    const secPort = httpsPort || null;
    const networkUrl = (host) => (secPort ? `https://${host}:${secPort}` : `http://${host}:${actualPort}`);
    return {
      name: APP_NAME,
      version: APP_VERSION,
      port: actualPort,
      httpsPort: secPort,
      secure: Boolean(secPort),
      localUrl: `http://localhost:${actualPort}`,
      addresses,
      primaryAddress: primary.address,
      primaryUrl: networkUrl(primary.address),
      radminUrl: radmin ? networkUrl(radmin.address) : null,
      demoAvailable: fs.existsSync(demoZip),
      maxPlayers: MAX_PLAYERS,
      hasFfmpeg: true,
      node: process.version,
    };
  }

  function packInUse(packId) {
    for (const room of rooms.rooms.values()) {
      if (room.packId === packId) return true;
    }
    return false;
  }

  const api = express.Router();
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  api.get('/health', (req, res) => res.json({ ok: true, name: APP_NAME, version: APP_VERSION }));

  api.get('/info', (req, res) => res.json(buildInfo()));

  // Профиль игрока (ник и цвет) хранится на диске в data/profiles.json.
  api.get('/profile', (req, res) => {
    res.json({ profile: profiles.get(clientIpKey(req)) });
  });

  api.post('/profile', (req, res) => {
    const profile = profiles.set(clientIpKey(req), req.body || {});
    return res.json({ ok: true, profile });
  });

  // Достижения игрока (по нику из профиля).
  api.get('/achievements', (req, res) => {
    const name = String((req.query && req.query.name) || '').trim();
    return res.json({ achievements: achievements.list(name) });
  });

  api.get('/library', (req, res) => res.json({ packs: library.listSummaries() }));

  api.get('/packs/:id', (req, res) => {
    const pack = library.getPack(req.params.id);
    if (!pack) return res.status(404).json({ error: 'Пак не найден.' });
    return res.json({ pack: library.packSummary(pack) });
  });

  api.post('/packs/:id/translate', async (req, res) => {
    const pack = library.getPack(req.params.id);
    if (!pack) return res.status(404).json({ error: 'Пак не найден.' });
    if (pack.format !== 'dub') return res.status(400).json({ error: 'В этом паке нет текста реплик для перевода.' });
    const lang = String((req.body && req.body.lang) || '').toLowerCase();
    try {
      const result = await translatePack(pack, lang, library);
      const summary = library.packSummary(pack);
      if (!result.cached) io.emit('library:updated', { pack: summary, time: Date.now() });
      return res.json({ ok: true, lang, ...result, pack: summary });
    } catch (err) {
      if (err instanceof TranslateError) {
        return res.status(422).json({ error: err.message, code: err.code });
      }
      console.error('[translate]', err);
      return res.status(502).json({ error: 'Сервис перевода недоступен. Попробуйте ещё раз чуть позже.' });
    }
  });

  api.delete('/packs/:id/translate/:lang', (req, res) => {
    const pack = library.getPack(req.params.id);
    if (!pack) return res.status(404).json({ error: 'Пак не найден.' });
    const lang = String(req.params.lang || '').toLowerCase();
    if (pack.translations && pack.translations[lang]) {
      delete pack.translations[lang];
      if (pack.translationsUpdatedAt) delete pack.translationsUpdatedAt[lang];
      library.savePack(pack);
      io.emit('library:updated', { pack: library.packSummary(pack), time: Date.now() });
    }
    for (const room of rooms.rooms.values()) {
      if (room.packId === pack.id && room.config && room.config.subtitleLang === lang) {
        room.config.subtitleLang = 'original';
        rooms.emitState(room);
      }
    }
    return res.json({ ok: true, lang, pack: library.packSummary(pack) });
  });

  api.delete('/packs/:id', (req, res) => {
    const pack = library.getPack(req.params.id);
    if (!pack) return res.status(404).json({ error: 'Пак не найден.' });
    if (packInUse(pack.id)) {
      return res.status(409).json({ error: 'Этот пак сейчас используется в лобби или игре. Сначала завершите игру.' });
    }
    library.deletePack(pack.id);
    io.emit('library:updated', { pack: null, removedId: pack.id, time: Date.now() });
    return res.json({ ok: true });
  });

  api.post('/packs/demo', (req, res) => {
    const existing = library.getAnyPack();
    const demoExisting = existing && existing.isDemo ? existing : [...library.packs.values()].find((p) => p.isDemo);
    if (demoExisting) {
      return res.json({ jobId: null, done: true, packId: demoExisting.id, pack: library.packSummary(demoExisting) });
    }
    if (!fs.existsSync(demoZip)) {
      return res.status(503).json({ error: 'Демо-пак не найден в комплекте игры. Загрузите свой ZIP или видео.' });
    }
    const job = importer.startZipUpload({
      filePath: demoZip,
      originalName: 'demo-pack.zip',
      title: 'Космический рейс',
      clipLength: 6,
      maxClips: 8,
      isDemo: true,
      source: 'demo',
      sourceUrl: null,
    });
    return res.status(202).json({ jobId: job.id, job: importer.publicJob(job) });
  });

  api.post('/packs/import', (req, res, next) => {
    packUpload.single('file')(req, res, (err) => {
      if (err) return next(err);
      if (!req.file) return res.status(400).json({ error: 'Файл не передан. Выберите ZIP-архив или видео.' });
      try {
        const originalName = fixUploadName(req.file.originalname);
        const title = fixUploadName(req.body && req.body.title ? String(req.body.title) : '').trim();
        const lower = originalName.toLowerCase();
        if (!lower.endsWith('.zip') && !isVideoName(originalName)) {
          fs.rmSync(req.file.path, { force: true });
          return res.status(415).json({ error: 'Поддерживаются ZIP-архивы и видеофайлы MP4, WebM, MOV, MKV, AVI.' });
        }
        const job = importer.startZipUpload({
          filePath: req.file.path,
          originalName,
          title,
          clipLength: req.body.clipLength,
          maxClips: req.body.maxClips,
          source: lower.endsWith('.zip') ? 'zip' : 'video',
        });
        return res.status(202).json({ jobId: job.id, job: importer.publicJob(job) });
      } catch (startErr) {
        try { fs.rmSync(req.file.path, { force: true }); } catch (e) { /* noop */ }
        return next(startErr);
      }
    });
  });

  api.post('/gamebanana/resolve', async (req, res) => {
    try {
      const info = await resolveGameBanana(req.body && req.body.url);
      return res.json({ info, files: info.files });
    } catch (err) {
      if (err instanceof UserError) return res.status(422).json({ error: err.message, code: err.code });
      return res.status(500).json({ error: 'Не удалось проверить ссылку GameBanana.' });
    }
  });

  api.post('/gamebanana/import', async (req, res) => {
    try {
      const body = req.body || {};
      const info = await resolveGameBanana(body.url);
      if (!info.files.length) {
        const exts = info.otherExtensions.length ? ` (найдены только: ${info.otherExtensions.join(', ')})` : '';
        return res.status(422).json({
          error: `У этого мода нет ZIP-файлов${exts}. Игра умеет распаковывать только ZIP — скачайте ZIP вручную или выберите другой мод.`,
          code: 'NO_ZIP',
          info,
        });
      }
      let file = null;
      if (body.fileId) {
        file = info.files.find((f) => f.id === String(body.fileId));
        if (!file) return res.status(400).json({ error: 'Выбранный файл не найден у этого мода. Обновите список файлов.', code: 'BAD_FILE', info });
      } else if (info.files.length === 1) {
        file = info.files[0];
      } else {
        return res.status(409).json({
          error: 'У мода несколько ZIP-файлов — выберите нужный.',
          code: 'CHOOSE_FILE',
          info,
        });
      }
      const title = String(body.title || '').trim();
      const job = importer.startGameBananaJob({
        resolved: info,
        file,
        title,
        clipLength: body.clipLength,
        maxClips: body.maxClips,
      });
      return res.status(202).json({ jobId: job.id, job: importer.publicJob(job), info, file });
    } catch (err) {
      if (err instanceof UserError) return res.status(422).json({ error: err.message, code: err.code });
      console.error('[gamebanana/import]', err);
      return res.status(500).json({ error: 'Не удалось импортировать мод с GameBanana.' });
    }
  });

  api.get('/jobs/:id', (req, res) => {
    const job = importer.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Задача импорта не найдена.' });
    return res.json({ job });
  });

  api.post('/rooms/:code/dub/lines/:lineId/take', (req, res) => {
    trackUpload.single('track')(req, res, (err) => {
      if (err) {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? 'Запись слишком большая (лимит 40 МБ).'
          : 'Не удалось принять файл записи.';
        return res.status(413).json({ ok: false, error: message });
      }
      const file = req.file;
      if (!file) return res.status(400).json({ ok: false, error: 'Файл записи не передан.' });
      try {
        const code = String(req.params.code || '').toUpperCase();
        const lineId = String(req.params.lineId || '');
        const playerId = String((req.body && req.body.playerId) || '');
        const shiftMs = req.body && req.body.shiftMs;
        const matchScore = req.body && req.body.matchScore;
        const effect = req.body && req.body.effect;
        rooms.handleDubTakeUpload(code, lineId, playerId, file.path, file.size, shiftMs, matchScore, effect);
        return res.json({ ok: true });
      } catch (uploadErr) {
        try { fs.rmSync(file.path, { force: true }); } catch (e) { /* noop */ }
        if (uploadErr instanceof RoomError) {
          return res.status(409).json({ ok: false, error: uploadErr.message });
        }
        console.error('[dub take upload]', uploadErr);
        return res.status(500).json({ ok: false, error: 'Не удалось сохранить запись. Попробуйте ещё раз.' });
      }
    });
  });

  // Вертикальный экспорт сцены 9:16 (Shorts/Reels/TikTok).
  api.post('/rooms/:code/scenes/:index/vertical', async (req, res) => {
    try {
      const out = await rooms.buildVertical(req.params.code, req.params.index);
      return res.json({ ok: true, ...out });
    } catch (err) {
      if (err instanceof RoomError) return res.status(409).json({ ok: false, error: err.message });
      console.error('[vertical]', err);
      return res.status(500).json({ ok: false, error: 'Не удалось сделать вертикальное видео.' });
    }
  });

  // Склейка всех готовых сцен в один фильм.
  api.post('/rooms/:code/film', async (req, res) => {
    try {
      const out = await rooms.buildFilm(req.params.code);
      return res.json({ ok: true, ...out });
    } catch (err) {
      if (err instanceof RoomError) return res.status(409).json({ ok: false, error: err.message });
      console.error('[film]', err);
      return res.status(500).json({ ok: false, error: 'Не удалось склеить фильм.' });
    }
  });

  api.post('/rooms/:code/scenes/:index/track', (req, res) => {
    trackUpload.single('track')(req, res, (err) => {
      if (err) {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? 'Запись слишком большая (лимит 40 МБ).'
          : 'Не удалось принять файл записи.';
        return res.status(413).json({ ok: false, error: message });
      }
      const file = req.file;
      if (!file) return res.status(400).json({ ok: false, error: 'Файл записи не передан.' });
      try {
        const code = String(req.params.code || '').toUpperCase();
        const index = Number(req.params.index);
        const playerId = String((req.body && req.body.playerId) || '');
        rooms.handleTrackUpload(code, index, playerId, file.path, file.size);
        return res.json({ ok: true });
      } catch (uploadErr) {
        try { fs.rmSync(file.path, { force: true }); } catch (e) { /* noop */ }
        if (uploadErr instanceof RoomError) {
          return res.status(409).json({ ok: false, error: uploadErr.message });
        }
        console.error('[track upload]', uploadErr);
        return res.status(500).json({ ok: false, error: 'Не удалось сохранить запись. Попробуйте ещё раз.' });
      }
    });
  });

  app.use('/api', api);

  // SPA fallback для клиентских маршрутов (не для API и файлов).
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/media') || req.path.startsWith('/socket.io')) return next();
    if (path.extname(req.path)) return next();
    return res.sendFile(path.join(ROOT, 'public', 'index.html'));
  });

  // Обработчик ошибок Express (multer, JSON и т.п.).
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof UserError) {
      return res.status(415).json({ error: err.message, code: err.code });
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'Файл слишком большой. Максимальный размер — 800 МБ.', code: 'TOO_BIG' });
      }
      return res.status(400).json({ error: 'Ошибка загрузки файла. Попробуйте ещё раз.', code: err.code });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Слишком большой запрос.' });
    }
    if (err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Некорректный формат запроса.' });
    }
    console.error('[server error]', err);
    return res.status(500).json({ error: 'Внутренняя ошибка сервера. Подробности — в окне запуска.' });
  });

  async function start(port = options.port ?? DEFAULT_PORT) {
    if (options.https !== false) {
      try {
        const addresses = getAddresses().map((a) => a.address);
        const cert = await ensureCertificate(dataDir, addresses);
        httpsServer = https.createServer({ key: cert.key, cert: cert.cert }, app);
        io.attach(httpsServer, IO_OPTIONS);
      } catch (err) {
        console.warn('[https] Не удалось подготовить HTTPS-сервер:', err.message);
        httpsServer = null;
        httpsPort = null;
      }
    }

    const actualPort = await listenOnce(server, port);

    if (httpsServer) {
      const wanted = options.httpsPort != null ? options.httpsPort : (port === 0 ? 0 : DEFAULT_HTTPS_PORT);
      const candidates = wanted === 0 ? [0] : [wanted, wanted + 1, wanted + 2, wanted + 3, wanted + 4, 0];
      for (const candidate of candidates) {
        try {
          httpsPort = await listenOnce(httpsServer, candidate);
          break;
        } catch (err) {
          if (!err || err.code !== 'EADDRINUSE') {
            console.warn('[https] Не удалось запустить HTTPS-сервер:', err && err.message);
            httpsServer = null;
            httpsPort = null;
            break;
          }
        }
      }
      if (httpsServer && !httpsPort) {
        httpsServer = null;
      }
    }
    return buildInfo();
  }

  async function stop() {
    for (const room of [...rooms.rooms.values()]) rooms.destroyRoom(room, 'shutdown');
    try { io.disconnectSockets(true); } catch (err) { /* noop */ }
    const servers = [server, httpsServer].filter(Boolean);
    await new Promise((resolve) => {
      let settled = false;
      let pending = 1;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safety);
        resolve();
      };
      const oneDone = () => {
        pending -= 1;
        if (pending <= 0) finish();
      };
      const safety = setTimeout(finish, 900);
      try { io.close(() => oneDone()); } catch (err) { oneDone(); }
      for (const srv of servers) {
        if (srv.listening) {
          pending += 1;
          try {
            srv.close(() => oneDone());
            if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
          } catch (err) { oneDone(); }
        }
      }
    });
  }

  return { app, server, io, library, importer, rooms, start, stop, buildInfo, demoZip };
}

async function main() {
  const ctx = createApp({ dataDir: DEFAULT_DATA_DIR, port: DEFAULT_PORT });
  try {
    const info = await ctx.start(DEFAULT_PORT);
    const line = '─'.repeat(64);
    console.log(`\n${line}`);
    console.log(`  ${APP_NAME} — вечеринка озвучки  ·  v${APP_VERSION}`);
    console.log(line);
    console.log(`  На этом компьютере:      ${info.localUrl}`);
    console.log(`  Для друзей (Radmin VPN): ${info.radminUrl || info.primaryUrl}`);
    if (info.httpsPort) {
      console.log(`  HTTPS-порт для микрофона: ${info.httpsPort} (сертификат самоподписанный)`);
    } else {
      console.log('  ВНИМАНИЕ: HTTPS не запустился — микрофон у друзей по сети может быть недоступен.');
    }
    if (info.addresses.length) {
      console.log('  Адреса этого компьютера:');
      for (const a of info.addresses) {
        console.log(`    ${a.radmin ? '[Radmin VPN]' : '[сеть]      '} ${a.address}  (${a.name})`);
      }
    }
    if (info.httpsPort) {
      console.log('  Друзья открывают ссылку с Radmin-адресом. При первом входе браузер покажет');
      console.log('  предупреждение о сертификате: нажмите «Дополнительно» → «Перейти на сайт».');
      console.log('  После этого браузер разрешит микрофон. Не закрывайте это окно во время игры.');
    }
    console.log('  Остановить игру: Ctrl + C в этом окне.');
    console.log(`${line}\n`);
    if (process.argv.includes('--open') && !process.env.DUBL_NO_OPEN) openBrowser(info.localUrl);
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`\nПорт ${DEFAULT_PORT} уже занят. Возможно, игра уже запущена или порт использует другая программа.`);
      console.error(`Закройте ту программу или запустите игру с другим портом, например: set PORT=3001 && node server.js\n`);
    } else {
      console.error('\nНе удалось запустить сервер:', err);
    }
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { createApp };
