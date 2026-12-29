'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');

const {
  probeMedia,
  detectPhrases,
  sliceVideo,
  makeThumbnail,
} = require('./media');

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v', '.ogv', '.mpg', '.mpeg', '.wmv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.aac', '.flac', '.opus']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const DUB_EXTRACT_EXTS = new Set([...VIDEO_EXTS, ...AUDIO_EXTS, ...IMAGE_EXTS, '.txt', '.ini']);
const DUB_CHARACTER_COLORS = ['#FF6B4A', '#3EE0C4', '#FFD166', '#9C7BFF', '#B7EE5C', '#FF8FB1', '#63B3FF', '#F59E0B', '#F472B6', '#38BDF8', '#A3E635', '#FB923C'];
const MAX_SOURCES = 8;
const MAX_ENTRY_BYTES = 650 * 1024 * 1024;
const MAX_TOTAL_EXTRACT_BYTES = 1500 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 800 * 1024 * 1024;
const USER_AGENT = 'DublParty/1.0 (local LAN dubbing game)';

class UserError extends Error {
  constructor(message, code = 'IMPORT_ERROR') {
    super(message);
    this.name = 'UserError';
    this.code = code;
  }
}

function fixUploadName(name) {
  const raw = String(name || '');
  if (!raw) return raw;
  try {
    const buf = Buffer.from(raw, 'latin1');
    const utf = buf.toString('utf8');
    if (!utf.includes('\uFFFD') && /[^\u0000-\u00ff]/.test(utf)) return utf;
  } catch (err) {
    // оставляем как есть
  }
  return raw;
}

function prettifyName(name) {
  let s = String(name || '')
    .replace(/\.(zip|mp4|webm|mov|mkv|avi|m4v|ogv|mpg|mpeg|wmv)$/i, '')
    .replace(/[_\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—\s]+|[-–—\s]+$/g, '')
    .trim();
  if (!s) s = 'Новый пак';
  if (s.length > 56) s = `${s.slice(0, 55).trim()}…`;
  return s;
}

function isVideoName(name) {
  return VIDEO_EXTS.has(path.extname(String(name || '')).toLowerCase());
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function paletteFor(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash % 6;
}

function extractZipVideos(zipPath, outDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(outDir, { recursive: true });
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openErr, zip) => {
      if (openErr || !zip) {
        reject(new UserError('Не удалось открыть ZIP-архив. Проверьте, что файл не повреждён и это действительно ZIP.', 'BAD_ZIP'));
        return;
      }
      const videos = [];
      let totalExtracted = 0;
      let encrypted = 0;
      let skippedOversize = 0;
      let settled = false;

      const fail = (message) => {
        if (settled) return;
        settled = true;
        try { zip.close(); } catch (err) { /* noop */ }
        reject(new UserError(message, 'BAD_ZIP'));
      };

      zip.on('error', () => fail('Ошибка чтения ZIP-архива. Возможно, он повреждён.'));
      zip.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ videos, encrypted, skippedOversize, entries: true });
      });
      zip.on('entry', (entry) => {
        const rawName = String(entry.fileName || '').replace(/\\/g, '/');
        const parts = rawName.split('/');
        const base = parts[parts.length - 1] || '';
        const hidden = parts.some((p) => p === '__MACOSX' || p.startsWith('._'));
        const ext = path.extname(base).toLowerCase();
        const isDir = rawName.endsWith('/');
        const isEncrypted = (entry.generalPurposeBitFlag & 0x1) !== 0;
        const tooBig = entry.uncompressedSize > MAX_ENTRY_BYTES;
        const listFull = videos.length >= MAX_SOURCES;
        const budgetLeft = MAX_TOTAL_EXTRACT_BYTES - totalExtracted;

        if (isEncrypted) encrypted += 1;

        if (isDir || hidden || !VIDEO_EXTS.has(ext) || isEncrypted || tooBig || listFull || entry.uncompressedSize > budgetLeft) {
          if (VIDEO_EXTS.has(ext) && !hidden && !isDir && !listFull && (tooBig || entry.uncompressedSize > budgetLeft)) {
            skippedOversize += 1;
          }
          zip.readEntry();
          return;
        }

        zip.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) {
            zip.readEntry();
            return;
          }
          const index = String(videos.length + 1).padStart(2, '0');
          const outPath = path.join(outDir, `source-${index}${ext}`);
          const writeStream = fs.createWriteStream(outPath);
          let bytes = 0;
          let failed = false;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            if (failed || bytes < 512) {
              try { fs.unlinkSync(outPath); } catch (err) { /* noop */ }
            } else {
              totalExtracted += bytes;
              videos.push({ path: outPath, name: base, size: bytes });
            }
            zip.readEntry();
          };
          readStream.on('data', (chunk) => {
            bytes += chunk.length;
            if (totalExtracted + bytes > MAX_TOTAL_EXTRACT_BYTES) {
              failed = true;
              readStream.destroy();
              writeStream.destroy();
            }
          });
          readStream.on('error', () => {
            failed = true;
            writeStream.destroy();
            finish();
          });
          writeStream.on('error', () => {
            failed = true;
            readStream.destroy();
            finish();
          });
          writeStream.on('close', finish);
          readStream.pipe(writeStream);
        });
      });
      zip.readEntry();
    });
  });
}

/* ============================================================ паки озвучки
   Формат Choicer Voicer: папка с _pack_info.ini, dub_video.*, _backing_track.*,
   icon.* и репликами <имя>.txt + <имя>.mp3 + <имя>.png. В txt лежат
   caption, dub_timestamps (время начала реплики в видео) и dub_characters.
   ========================================================================== */

function decodeTextBuffer(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  for (const enc of ['utf-8', 'windows-1251']) {
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(bytes);
      return text.replace(/^\uFEFF/, '');
    } catch (err) { /* пробуем следующую кодировку */ }
  }
  return bytes.toString('utf8').replace(/^\uFEFF/, '');
}

function unquoteLoose(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('"')) s = s.slice(1);
  if (s.endsWith('"')) s = s.slice(0, -1);
  return s.replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
}

function parseIniValue(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('[')) {
    try {
      const arr = JSON.parse(value);
      if (Array.isArray(arr)) return arr.map((v) => (typeof v === 'string' ? v : String(v)));
    } catch (err) {
      try {
        const arr = JSON.parse(value.replace(/'/g, '"'));
        if (Array.isArray(arr)) return arr.map((v) => (typeof v === 'string' ? v : String(v)));
      } catch (err2) { /* разберём вручную */ }
    }
    return value.replace(/^\[/, '').replace(/\]$/, '').split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch (err) { /* бывают неэкранированные кавычки внутри подписи */ }
    return unquoteLoose(value);
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function parseIni(text) {
  const result = {};
  let section = 'data';
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      section = sec[1].trim();
      if (!result[section]) result[section] = {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const valRaw = line.slice(eq + 1).trim();
    if (!result[section]) result[section] = {};
    result[section][key] = parseIniValue(valRaw);
  }
  return result;
}

function parseDubCaption(caption) {
  const raw = String(caption || '').trim();
  const m = raw.match(/^\[([^\]]+)\]\s*[“"«']([\s\S]*)[”"»']\s*$/u);
  if (m) return { roleLabel: m[1].trim(), text: m[2].trim() };
  return { roleLabel: null, text: raw };
}

function readZipEntryText(zip, entry, maxBytes = 160 * 1024) {
  return new Promise((resolve) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) { resolve(null); return; }
      const chunks = [];
      let total = 0;
      let done = false;
      const finish = (value) => { if (done) return; done = true; resolve(value); };
      stream.on('data', (chunk) => {
        total += chunk.length;
        if (total <= maxBytes) chunks.push(chunk);
      });
      stream.on('error', () => finish(null));
      stream.on('end', () => finish(decodeTextBuffer(Buffer.concat(chunks))));
    });
  });
}

function scanZipForDubPack(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openErr, zip) => {
      if (openErr || !zip) {
        reject(new UserError('Не удалось открыть ZIP-архив. Проверьте, что файл не повреждён и это действительно ZIP.', 'BAD_ZIP'));
        return;
      }
      let foundLine = false;
      let hasPackInfo = false;
      let hasVideo = false;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve({ dub: foundLine || (hasPackInfo && hasVideo), hasPackInfo, hasVideo });
      };
      zip.on('error', finish);
      zip.on('end', finish);
      zip.on('entry', (entry) => {
        const rawName = String(entry.fileName || '').replace(/\\/g, '/');
        const parts = rawName.split('/');
        const base = parts[parts.length - 1] || '';
        const hidden = parts.some((p) => p === '__MACOSX' || p.startsWith('._'));
        const ext = path.extname(base).toLowerCase();
        const isDir = rawName.endsWith('/');
        const encrypted = (entry.generalPurposeBitFlag & 0x1) !== 0;
        if (isDir || hidden) { zip.readEntry(); return; }
        if (/^_pack_info\.(ini|txt)$/i.test(base)) hasPackInfo = true;
        if (/^dub_video\.[^.]+$/i.test(base) && VIDEO_EXTS.has(ext)) hasVideo = true;
        if (!foundLine && (ext === '.txt' || ext === '.ini') && !encrypted) {
          readZipEntryText(zip, entry).then((text) => {
            if (text && /dub_timestamps\s*=/i.test(text) && /caption\s*=/i.test(text)) foundLine = true;
            zip.readEntry();
          });
          return;
        }
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

function extractZipEntries(zipPath, outDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(outDir, { recursive: true });
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openErr, zip) => {
      if (openErr || !zip) {
        reject(new UserError('Не удалось открыть ZIP-архив. Проверьте, что файл не повреждён и это действительно ZIP.', 'BAD_ZIP'));
        return;
      }
      const files = [];
      let totalExtracted = 0;
      let encrypted = 0;
      let skipped = 0;
      let settled = false;
      const rootAbs = path.resolve(outDir);
      const fail = (message) => {
        if (settled) return;
        settled = true;
        try { zip.close(); } catch (err) { /* noop */ }
        reject(new UserError(message, 'BAD_ZIP'));
      };
      zip.on('error', () => fail('Ошибка чтения ZIP-архива. Возможно, он повреждён.'));
      zip.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ files, encrypted, skipped });
      });
      zip.on('entry', (entry) => {
        const rawName = String(entry.fileName || '').replace(/\\/g, '/');
        const parts = rawName.split('/');
        const base = parts[parts.length - 1] || '';
        const hidden = parts.some((p) => p === '__MACOSX' || p.startsWith('._'));
        const ext = path.extname(base).toLowerCase();
        const isDir = rawName.endsWith('/');
        const encryptedFlag = (entry.generalPurposeBitFlag & 0x1) !== 0;
        if (encryptedFlag) encrypted += 1;
        const rel = path.posix.normalize(rawName).replace(/^\/+/, '');
        const unsafe = !rel || rel.startsWith('..') || rel.includes('../') || /^[a-zA-Z]:/.test(rel);
        const tooBig = entry.uncompressedSize > MAX_ENTRY_BYTES || totalExtracted + entry.uncompressedSize > MAX_TOTAL_EXTRACT_BYTES;
        if (isDir || hidden || encryptedFlag || !DUB_EXTRACT_EXTS.has(ext) || unsafe || tooBig) {
          if (!isDir && !hidden && !encryptedFlag && DUB_EXTRACT_EXTS.has(ext) && !unsafe && tooBig) skipped += 1;
          zip.readEntry();
          return;
        }
        const outPath = path.resolve(rootAbs, ...rel.split('/'));
        if (outPath !== rootAbs && !outPath.startsWith(rootAbs + path.sep)) { skipped += 1; zip.readEntry(); return; }
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        zip.openReadStream(entry, (streamErr, readStream) => {
          if (streamErr || !readStream) { zip.readEntry(); return; }
          const writeStream = fs.createWriteStream(outPath);
          let bytes = 0;
          let failed = false;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            if (failed || bytes < 1) {
              try { fs.unlinkSync(outPath); } catch (err) { /* noop */ }
            } else {
              totalExtracted += bytes;
              files.push({ path: outPath, rel, base, ext, size: bytes });
            }
            zip.readEntry();
          };
          readStream.on('data', (chunk) => {
            bytes += chunk.length;
            if (totalExtracted + bytes > MAX_TOTAL_EXTRACT_BYTES) {
              failed = true;
              readStream.destroy();
              writeStream.destroy();
            }
          });
          readStream.on('error', () => { failed = true; writeStream.destroy(); finish(); });
          writeStream.on('error', () => { failed = true; readStream.destroy(); finish(); });
          writeStream.on('close', finish);
          readStream.pipe(writeStream);
        });
      });
      zip.readEntry();
    });
  });
}

function pluralRu(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

async function resolveGameBanana(inputUrl) {
  let url;
  try {
    url = new URL(String(inputUrl || '').trim());
  } catch (err) {
    throw new UserError('Некорректная ссылка. Вставьте ссылку на мод с gamebanana.com, например https://gamebanana.com/mods/12345', 'BAD_URL');
  }
  if (!/^(www\.)?gamebanana\.com$/i.test(url.hostname)) {
    throw new UserError('Поддерживаются только ссылки с сайта gamebanana.com.', 'BAD_URL');
  }
  const match = url.pathname.match(/^\/mods\/(\d+)/i);
  if (!match) {
    throw new UserError('Нужна ссылка на страницу мода GameBanana вида https://gamebanana.com/mods/12345', 'BAD_URL');
  }
  const modId = match[1];
  const fields = 'name,Files().aFiles(),Owner().name,Category().name';
  const apiUrl = `https://api.gamebanana.com/Core/Item/Data?itemtype=Mod&itemid=${encodeURIComponent(modId)}&fields=${encodeURIComponent(fields)}&format=json`;

  let res;
  try {
    res = await fetch(apiUrl, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    throw new UserError('Не удалось связаться с GameBanana. Проверьте интернет-соединение и попробуйте снова.', 'NETWORK');
  }
  if (!res.ok) {
    throw new UserError(`GameBanana ответил ошибкой ${res.status}. Попробуйте позже или скачайте ZIP вручную.`, 'NETWORK');
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw new UserError('GameBanana вернул неожиданный ответ. Попробуйте позже.', 'NETWORK');
  }
  if (!Array.isArray(data) || typeof data[0] !== 'string') {
    throw new UserError('Мод не найден на GameBanana. Проверьте ссылку.', 'NOT_FOUND');
  }
  const name = data[0];
  const filesObj = data[1] && typeof data[1] === 'object' ? data[1] : {};
  const owner = typeof data[2] === 'string' ? data[2] : null;
  const category = typeof data[3] === 'string' ? data[3] : null;
  const allFiles = Object.values(filesObj)
    .filter((f) => f && f._idRow)
    .map((f) => {
      const fileName = String(f._sFile || `file-${f._idRow}`);
      return {
        id: String(f._idRow),
        name: fileName,
        size: Number(f._nFilesize) || 0,
        downloadUrl: `https://gamebanana.com/dl/${f._idRow}`,
        version: f._sVersion ? String(f._sVersion) : '',
        archived: Boolean(f._bIsArchived),
        avResult: f._sAvResult ? String(f._sAvResult) : '',
        isZip: /\.zip$/i.test(fileName),
      };
    });
  const files = allFiles
    .filter((f) => f.isZip)
    .sort((a, b) => Number(a.archived) - Number(b.archived) || b.size - a.size);
  const exts = [...new Set(allFiles.map((f) => path.extname(f.name).toLowerCase() || 'без расширения'))];

  return {
    modId,
    url: `https://gamebanana.com/mods/${modId}`,
    name,
    owner,
    category,
    files,
    totalFiles: allFiles.length,
    otherExtensions: exts.filter((e) => e !== '.zip'),
  };
}

async function downloadGameBananaFile(file, destPath) {
  const downloadUrl = String(file.downloadUrl || '');
  if (!/^https:\/\/(www\.)?gamebanana\.com\/dl\/\d+$/i.test(downloadUrl)) {
    throw new UserError('Некорректная ссылка на скачивание файла GameBanana.', 'BAD_URL');
  }
  let res;
  try {
    res = await fetch(downloadUrl, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
  } catch (err) {
    throw new UserError('Не удалось скачать архив с GameBanana. Проверьте интернет и попробуйте снова.', 'NETWORK');
  }
  if (!res.ok || !res.body) {
    throw new UserError(`GameBanana не отдал файл (код ${res.status}). Попробуйте выбрать другой ZIP или скачайте вручную.`, 'DOWNLOAD_FAILED');
  }
  let finalHost = '';
  try { finalHost = new URL(res.url).hostname.toLowerCase(); } catch (err) { /* noop */ }
  if (!finalHost.endsWith('gamebanana.com')) {
    throw new UserError('Сервер скачивания перенаправил на посторонний адрес. Загрузка отменена.', 'BAD_REDIRECT');
  }
  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_ARCHIVE_BYTES) {
    throw new UserError('ZIP-архив больше 800 МБ — такой файл слишком велик для игры. Выберите файл поменьше.', 'TOO_BIG');
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
  const stat = fs.statSync(destPath);
  if (stat.size > MAX_ARCHIVE_BYTES) {
    try { fs.unlinkSync(destPath); } catch (err) { /* noop */ }
    throw new UserError('ZIP-архив больше 800 МБ — такой файл слишком велик для игры. Выберите файл поменьше.', 'TOO_BIG');
  }
  if (stat.size < 100) {
    throw new UserError('GameBanana вернул пустой файл. Попробуйте ещё раз.', 'DOWNLOAD_FAILED');
  }
  return stat.size;
}

function planQuotas(sources, clipLength, maxClips) {
  const totalDuration = sources.reduce((s, x) => s + x.duration, 0) || 1;
  const natural = sources.map((s) => Math.max(1, Math.ceil(s.duration / clipLength)));
  const totalNatural = natural.reduce((a, b) => a + b, 0);
  const budget = Math.min(maxClips, totalNatural);
  const quotas = sources.map((s) => Math.min(natural[sources.indexOf(s)], Math.max(1, Math.floor((budget * s.duration) / totalDuration))));
  let sum = quotas.reduce((a, b) => a + b, 0);
  let guard = 0;
  while (sum > budget && guard < 500) {
    guard += 1;
    let best = -1;
    let bestRatio = -Infinity;
    for (let i = 0; i < quotas.length; i += 1) {
      if (quotas[i] > 1) {
        const ratio = quotas[i] - (budget * sources[i].duration) / totalDuration;
        if (ratio > bestRatio) { bestRatio = ratio; best = i; }
      }
    }
    if (best === -1) break;
    quotas[best] -= 1;
    sum -= 1;
  }
  guard = 0;
  while (sum < budget && guard < 500) {
    guard += 1;
    let best = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < quotas.length; i += 1) {
      if (quotas[i] < natural[i]) {
        const score = sources[i].duration / quotas[i];
        if (score > bestScore) { bestScore = score; best = i; }
      }
    }
    if (best === -1) break;
    quotas[best] += 1;
    sum += 1;
  }
  return quotas;
}

function segmentSource(duration, quota, clipLength) {
  const segments = [];
  if (quota <= 0) return segments;
  if (duration <= quota * clipLength + 0.05) {
    let start = 0;
    for (let i = 0; i < quota; i += 1) {
      const remaining = duration - start;
      const partsLeft = quota - i;
      const len = Math.min(clipLength, remaining);
      if (i === quota - 1 && partsLeft === 1) {
        if (len < 2.0 && segments.length) {
          segments[segments.length - 1].duration += len;
        } else if (len >= 0.7) {
          segments.push({ start, duration: len });
        }
      } else if (len >= 0.7) {
        segments.push({ start, duration: len });
      }
      start += len;
    }
  } else {
    // Клипов меньше, чем кусков по clipLength: берём равномерно распределённые окна.
    const len = clipLength;
    for (let i = 0; i < quota; i += 1) {
      const start = quota === 1 ? 0 : ((duration - len) * i) / (quota - 1);
      segments.push({ start, duration: len });
    }
  }
  return segments;
}

class Importer {
  constructor({ library, assetsDir, onPackReady }) {
    this.library = library;
    this.assetsDir = assetsDir;
    this.onPackReady = onPackReady || (() => {});
    this.jobs = new Map();
    this.tmpJobsDir = path.join(library.tmpDir, 'jobs');
    fs.mkdirSync(this.tmpJobsDir, { recursive: true });
  }

  createJob(type, title) {
    const job = {
      id: crypto.randomUUID(),
      type,
      title: title || 'Импорт',
      status: 'queued',
      progress: 0,
      message: 'Готовим импорт…',
      error: null,
      errorCode: null,
      packId: null,
      scenesDone: 0,
      scenesTotal: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.jobs.set(job.id, job);
    const timer = setTimeout(() => this.jobs.delete(job.id), 30 * 60 * 1000);
    if (timer.unref) timer.unref();
    return job;
  }

  updateJob(job, patch) {
    Object.assign(job, patch, { updatedAt: Date.now() });
  }

  publicJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      type: job.type,
      title: job.title,
      status: job.status,
      progress: job.progress,
      message: job.message,
      error: job.error,
      errorCode: job.errorCode,
      packId: job.packId,
      scenesDone: job.scenesDone,
      scenesTotal: job.scenesTotal,
      done: job.status === 'done',
      failed: job.status === 'error',
    };
  }

  getJob(id) {
    return this.publicJob(this.jobs.get(id));
  }

  startZipUpload({ filePath, originalName, title, clipLength, maxClips, isDemo = false, source = 'zip', sourceUrl = null }) {
    const cleanName = fixUploadName(originalName);
    const opts = {
      clipLength: clampInt(clipLength, 4, 20, 8),
      maxClips: clampInt(maxClips, 2, 20, 12),
      title: String(title || '').trim() || prettifyName(cleanName),
      originalName: cleanName,
      isDemo,
    };
    const job = this.createJob(source, opts.title);
    job._work = { kind: isDemo ? 'demo' : 'upload', filePath, opts, source, sourceUrl };
    this.runJob(job).catch((err) => this.failJob(job, err));
    return job;
  }

  startGameBananaJob({ resolved, file, title, clipLength, maxClips }) {
    const opts = {
      clipLength: clampInt(clipLength, 4, 20, 8),
      maxClips: clampInt(maxClips, 2, 20, 12),
      title: String(title || '').trim() || resolved.name,
      originalName: file.name,
      isDemo: false,
    };
    const job = this.createJob('gamebanana', opts.title);
    job._work = { kind: 'gamebanana', file, resolved, opts, source: 'gamebanana', sourceUrl: resolved.url };
    this.runJob(job).catch((err) => this.failJob(job, err));
    return job;
  }

  async importDubPack(job, archivePath, work) {
    const opts = work.opts;
    const workDir = path.join(this.tmpJobsDir, job.id);
    const extractDir = path.join(workDir, 'dub');
    this.updateJob(job, { status: 'extracting', progress: 10, message: 'Распаковываем пак озвучки…' });
    const extracted = await extractZipEntries(archivePath, extractDir);
    if (extracted.encrypted > 0 && !extracted.files.length) {
      throw new UserError('Архив защищён паролем — такие ZIP-файлы не поддерживаются. Загрузите архив без пароля.', 'ENCRYPTED');
    }

    const files = extracted.files;
    const infoFile = files.find((f) => /^_pack_info\.(ini|txt)$/i.test(f.base)) || null;
    const rootRel = infoFile ? path.posix.dirname(infoFile.rel) : '';
    const filesByRel = new Map(files.map((f) => [f.rel.toLowerCase(), f]));
    const dirFiles = new Map();
    for (const f of files) {
      const dir = path.posix.dirname(f.rel);
      if (!dirFiles.has(dir)) dirFiles.set(dir, []);
      dirFiles.get(dir).push(f);
    }

    const lineFiles = [];
    for (const f of files) {
      if (f.ext !== '.txt' || /^_pack_info\./i.test(f.base)) continue;
      const text = decodeTextBuffer(fs.readFileSync(f.path));
      if (!/dub_timestamps\s*=/i.test(text) || !/caption\s*=/i.test(text)) continue;
      const ini = parseIni(text);
      const data = ini.data || {};
      if (data.caption == null || data.dub_timestamps == null) continue;
      const rawTs = Array.isArray(data.dub_timestamps) ? data.dub_timestamps : [data.dub_timestamps];
      const start = Number(rawTs[0]);
      if (!Number.isFinite(start) || start < 0) continue;
      const dir = path.posix.dirname(f.rel);
      const baseNoExt = f.base.replace(/\.txt$/i, '');
      const siblings = dirFiles.get(dir) || [];
      const audio = siblings.find((x) => AUDIO_EXTS.has(x.ext) && x.base.replace(/\.[^.]+$/, '') === baseNoExt);
      if (!audio) continue;
      let imageFile = null;
      if (typeof data.image === 'string' && data.image.trim()) {
        const prefix = dir && dir !== '.' ? `${dir}/` : '';
        const imgRel = path.posix.normalize(`${prefix}${data.image.trim().replace(/\\/g, '/')}`).toLowerCase();
        imageFile = filesByRel.get(imgRel) || null;
      }
      if (!imageFile) {
        imageFile = siblings.find((x) => IMAGE_EXTS.has(x.ext) && x.base.replace(/\.[^.]+$/, '') === baseNoExt) || null;
      }
      const caption = typeof data.caption === 'string' ? data.caption : String(data.caption || '');
      const parsedCaption = parseDubCaption(caption);
      const charsRaw = Array.isArray(data.dub_characters) ? data.dub_characters : [data.dub_characters];
      const characters = charsRaw.map((c) => String(c || '').trim()).filter(Boolean);
      const primaryCharacter = characters[0] || parsedCaption.roleLabel || 'Голос';
      const charColor = /^#[0-9a-f]{6}$/i.test(String(data.dub_character_color || ''))
        ? String(data.dub_character_color).toUpperCase()
        : null;
      lineFiles.push({
        baseName: baseNoExt,
        start,
        caption,
        text: parsedCaption.text || caption,
        character: primaryCharacter,
        charColor,
        audioPath: audio.path,
        audioExt: audio.ext,
        imagePath: imageFile ? imageFile.path : null,
        imageExt: imageFile ? imageFile.ext : null,
      });
    }
    if (!lineFiles.length) {
      throw new UserError('В архиве не найдено реплик в формате пака озвучки (txt с dub_timestamps и mp3 рядом с ним).', 'NO_LINES');
    }
    lineFiles.sort((a, b) => a.start - b.start || a.baseName.localeCompare(b.baseName));

    const characters = [];
    const charByName = new Map();
    for (const lf of lineFiles) {
      if (!charByName.has(lf.character)) {
        const ch = {
          name: lf.character,
          color: lf.charColor || DUB_CHARACTER_COLORS[characters.length % DUB_CHARACTER_COLORS.length],
          linesCount: 0,
        };
        charByName.set(lf.character, ch);
        characters.push(ch);
      }
      charByName.get(lf.character).linesCount += 1;
    }
    characters.forEach((c, i) => { c.index = i; c.id = `c${i}`; });

    const videoFile = files.find((f) => /^dub_video\.[^.]+$/i.test(f.base) && VIDEO_EXTS.has(f.ext))
      || files.find((f) => VIDEO_EXTS.has(f.ext) && f.ext !== '.ogv')
      || files.find((f) => VIDEO_EXTS.has(f.ext));
    if (!videoFile) {
      throw new UserError('В паке нет видео dub_video.* — без него пак озвучки нельзя собрать.', 'NO_VIDEO');
    }
    const backingFile = files.find((f) => /^_backing_track\.[^.]+$/i.test(f.base) && AUDIO_EXTS.has(f.ext)) || null;

    this.updateJob(job, { status: 'analyzing', progress: 16, message: 'Читаем длительности видео и реплик…' });
    let videoInfo;
    try {
      videoInfo = await probeMedia(videoFile.path);
    } catch (err) {
      throw new UserError('Не удалось прочитать видео пака. Проверьте, что файл dub_video не повреждён.', 'BAD_VIDEO');
    }
    if (!videoInfo.hasVideo || videoInfo.duration < 1) {
      throw new UserError('Видео пака повреждено или не содержит изображения.', 'BAD_VIDEO');
    }
    for (const lf of lineFiles) {
      try {
        const audioInfo = await probeMedia(lf.audioPath);
        lf.audioDuration = Math.max(0.2, Number(audioInfo.duration) || 1.5);
      } catch (err) {
        lf.audioDuration = 1.5;
      }
    }
    const duration = Math.round(videoInfo.duration * 100) / 100;

    let info = {};
    let iconFile = null;
    if (infoFile) {
      const parsedInfo = parseIni(decodeTextBuffer(fs.readFileSync(infoFile.path)));
      info = parsedInfo.data || {};
      if (typeof info.icon === 'string' && info.icon.trim()) {
        const prefix = rootRel && rootRel !== '.' ? `${rootRel}/` : '';
        const iconRel = path.posix.normalize(`${prefix}${info.icon.trim().replace(/\\/g, '/')}`).toLowerCase();
        iconFile = filesByRel.get(iconRel) || null;
      }
    }
    if (!iconFile) iconFile = files.find((f) => /(^|\/)icon\.[^.]+$/i.test(f.rel) && IMAGE_EXTS.has(f.ext)) || null;
    const title = (typeof info.title === 'string' && info.title.trim())
      ? info.title.trim()
      : (opts.title || prettifyName(opts.originalName));
    const authors = Array.isArray(info.authors)
      ? info.authors.map((a) => String(a))
      : (info.authors ? [String(info.authors)] : []);
    const readme = typeof info.readme === 'string' ? info.readme : '';

    const packId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    const packDir = this.library.packDir(packId);
    const clipsDir = path.join(packDir, 'clips');
    const linesDir = path.join(packDir, 'lines');
    const audioDir = path.join(packDir, 'audio');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.mkdirSync(linesDir, { recursive: true });
    if (backingFile) fs.mkdirSync(audioDir, { recursive: true });

    this.updateJob(job, { status: 'slicing', progress: 24, scenesDone: 0, scenesTotal: 1, message: 'Конвертируем видео пака в MP4…' });
    const clipAbs = path.join(clipsDir, 'clip-001.mp4');
    await sliceVideo({
      input: videoFile.path,
      start: 0,
      duration,
      output: clipAbs,
      hasAudio: videoInfo.hasAudio,
    });
    let actualDuration = duration;
    try {
      const clipInfo = await probeMedia(clipAbs);
      if (clipInfo.duration > 0.4) actualDuration = Math.round(clipInfo.duration * 100) / 100;
    } catch (err) { /* оставляем длительность исходника */ }
    const thumbAbs = path.join(clipsDir, 'clip-001.jpg');
    const hasThumb = await makeThumbnail(clipAbs, thumbAbs, Math.min(1.0, actualDuration * 0.05) || 0.8);

    this.updateJob(job, { status: 'slicing', progress: 80, scenesDone: 0, scenesTotal: 1, message: 'Копируем реплики, картинки и фоновую дорожку…' });
    let backingRel = null;
    if (backingFile) {
      const backingName = `backing${backingFile.ext}`;
      fs.copyFileSync(backingFile.path, path.join(audioDir, backingName));
      backingRel = `audio/${backingName}`;
    }
    let iconRel = null;
    if (iconFile) {
      const iconName = `icon${iconFile.ext}`;
      fs.copyFileSync(iconFile.path, path.join(packDir, iconName));
      iconRel = iconName;
    }

    const lines = [];
    lineFiles.forEach((lf, i) => {
      const num = String(i + 1).padStart(3, '0');
      const id = `line-${num}`;
      const audioName = `${id}${lf.audioExt}`;
      fs.copyFileSync(lf.audioPath, path.join(linesDir, audioName));
      let imageRel = null;
      if (lf.imagePath) {
        const imageName = `${id}${lf.imageExt}`;
        fs.copyFileSync(lf.imagePath, path.join(linesDir, imageName));
        imageRel = `lines/${imageName}`;
      }
      const start = Math.round(Math.max(0, Math.min(lf.start, Math.max(0, actualDuration - 0.2))) * 1000) / 1000;
      const end = Math.round(Math.min(actualDuration, Math.max(start + 0.2, start + lf.audioDuration)) * 1000) / 1000;
      const ch = charByName.get(lf.character);
      lines.push({
        id,
        index: i,
        start,
        end,
        duration: Math.round((end - start) * 100) / 100,
        roleIndex: ch.index,
        roleId: ch.id,
        character: ch.name,
        text: lf.text,
        caption: lf.caption,
        audio: `lines/${audioName}`,
        image: imageRel,
        originalDuration: Math.round(lf.audioDuration * 100) / 100,
      });
    });

    const clip = {
      id: 'clip-001',
      file: 'clips/clip-001.mp4',
      thumb: hasThumb ? 'clips/clip-001.jpg' : null,
      title,
      part: 1,
      parts: 1,
      duration: actualDuration,
      backingTrack: backingRel,
      lines,
    };
    const pack = {
      id: packId,
      title,
      source: work.source,
      sourceUrl: work.sourceUrl || null,
      isDemo: Boolean(opts.isDemo),
      createdAt: Date.now(),
      palette: paletteFor(title),
      clipLength: null,
      originalName: opts.originalName || null,
      format: 'dub',
      authors,
      readme,
      icon: iconRel,
      characters: characters.map((c) => ({ id: c.id, index: c.index, name: c.name, color: c.color, linesCount: c.linesCount })),
      clips: [clip],
    };
    this.updateJob(job, { status: 'finalizing', progress: 94, message: 'Сохраняем пак в библиотеку…' });
    this.library.addPack(pack);
    const summary = this.library.packSummary(pack);
    this.updateJob(job, {
      status: 'done',
      progress: 100,
      message: `Готово! Пак озвучки «${title}»: ${lines.length} ${pluralRu(lines.length, 'реплика', 'реплики', 'реплик')}, ${characters.length} ${pluralRu(characters.length, 'роль', 'роли', 'ролей')}.`,
      packId,
      scenesDone: 1,
      scenesTotal: 1,
    });
    this.onPackReady(summary);
  }

  failJob(job, err) {
    const message = err && err.name === 'UserError' ? err.message : 'Не удалось импортировать пак. Попробуйте другой файл.';
    this.updateJob(job, {
      status: 'error',
      error: message,
      errorCode: (err && err.code) || 'IMPORT_ERROR',
      message,
    });
    if (!(err instanceof UserError)) {
      console.error('[import]', job.id, err);
    }
  }

  async runJob(job) {
    const work = job._work;
    const { opts } = work;
    const workDir = path.join(this.tmpJobsDir, job.id);
    const sourcesDir = path.join(workDir, 'sources');
    let cleanupUpload = null;

    try {
      fs.mkdirSync(sourcesDir, { recursive: true });
      let archivePath = work.filePath;
      let sourceFiles = [];

      if (work.kind === 'gamebanana') {
        this.updateJob(job, { status: 'downloading', progress: 4, message: 'Скачиваем ZIP с GameBanana…' });
        archivePath = path.join(workDir, 'download.zip');
        await downloadGameBananaFile(work.file, archivePath);
      } else if (work.kind === 'upload' && !work.opts.isDemo) {
        cleanupUpload = work.filePath;
      }

      if (work.kind === 'gamebanana' || isVideoName(opts.originalName) === false) {
        const dubScan = await scanZipForDubPack(archivePath);
        if (dubScan && dubScan.dub) {
          await this.importDubPack(job, archivePath, work);
          return;
        }
        this.updateJob(job, { status: 'extracting', progress: 10, message: 'Распаковываем архив и ищем видео…' });
        const extracted = await extractZipVideos(archivePath, sourcesDir);
        if (!extracted.videos.length) {
          if (extracted.encrypted > 0) {
            throw new UserError('Архив защищён паролем — такие ZIP-файлы не поддерживаются. Загрузите архив без пароля.', 'ENCRYPTED');
          }
          throw new UserError('В архиве нет видеофайлов. Положите внутрь ZIP файлы MP4, WebM, MOV, MKV или AVI — игра сама нарежет их на сцены.', 'NO_VIDEO');
        }
        sourceFiles = extracted.videos;
      } else {
        // Одиночный видеофайл.
        fs.mkdirSync(sourcesDir, { recursive: true });
        const ext = path.extname(opts.originalName).toLowerCase() || '.mp4';
        const dest = path.join(sourcesDir, `source-01${ext}`);
        fs.copyFileSync(archivePath, dest);
        sourceFiles = [{ path: dest, name: opts.originalName, size: fs.statSync(dest).size }];
      }

      this.updateJob(job, { status: 'analyzing', progress: 16, message: 'Анализируем длительность и звук…' });
      const probedSources = [];
      for (const src of sourceFiles) {
        try {
          const info = await probeMedia(src.path);
          if (info.hasVideo && info.duration >= 1.2 && info.width >= 120 && info.height >= 90) {
            probedSources.push({ ...src, ...info });
          }
        } catch (err) {
          // Битый файл пропускаем.
        }
        if (probedSources.length >= MAX_SOURCES) break;
      }
      if (!probedSources.length) {
        throw new UserError('Видеофайлы найдены, но ни один не удалось прочитать. Проверьте, что это обычные MP4/WebM/MOV/MKV.', 'BAD_VIDEO');
      }

      const quotas = planQuotas(probedSources, opts.clipLength, opts.maxClips);
      const plans = [];
      probedSources.forEach((src, i) => {
        const segments = segmentSource(src.duration, quotas[i], opts.clipLength);
        const singleSource = probedSources.length === 1;
        const cleanBase = prettifyName(src.name);
        const sourceTitle = singleSource ? opts.title : `${opts.title} · ${cleanBase}`;
        segments.forEach((seg, k) => {
          plans.push({
            src,
            start: seg.start,
            duration: seg.duration,
            title: sourceTitle,
            part: k + 1,
            parts: segments.length,
          });
        });
      });
      const totalScenes = plans.length;
      if (!totalScenes) throw new UserError('Не удалось подготовить сцены из этого видео.', 'NO_SCENES');

      const packId = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      const packDir = this.library.packDir(packId);
      const clipsDir = path.join(packDir, 'clips');
      fs.mkdirSync(clipsDir, { recursive: true });

      const clips = [];
      for (let i = 0; i < plans.length; i += 1) {
        const plan = plans[i];
        const number = String(i + 1).padStart(3, '0');
        const clipFileName = `clip-${number}.mp4`;
        const clipAbs = path.join(clipsDir, clipFileName);
        const progress = 22 + Math.round((i / totalScenes) * 66);
        this.updateJob(job, {
          status: 'slicing',
          progress,
          scenesDone: i,
          scenesTotal: totalScenes,
          message: `Нарезаем сцены: ${i + 1} из ${totalScenes}…`,
        });
        await sliceVideo({
          input: plan.src.path,
          start: plan.start,
          duration: plan.duration,
          output: clipAbs,
          hasAudio: plan.src.hasAudio,
        });
        let actualDuration = plan.duration;
        try {
          const clipInfo = await probeMedia(clipAbs);
          if (clipInfo.duration > 0.4) actualDuration = clipInfo.duration;
        } catch (err) {
          // оставляем плановую длительность
        }
        actualDuration = Math.round(actualDuration * 100) / 100;
        const phrases = await detectPhrases(clipAbs, actualDuration);
        const thumbName = `clip-${number}.jpg`;
        const thumbAbs = path.join(clipsDir, thumbName);
        const hasThumb = await makeThumbnail(clipAbs, thumbAbs, Math.min(0.8, actualDuration * 0.3));

        clips.push({
          id: `clip-${number}`,
          file: `clips/${clipFileName}`,
          thumb: hasThumb ? `clips/${thumbName}` : null,
          title: plan.title,
          part: plan.part,
          parts: plan.parts,
          duration: actualDuration,
          phrases,
        });
        this.updateJob(job, { scenesDone: i + 1, progress: 22 + Math.round(((i + 1) / totalScenes) * 66) });
      }

      this.updateJob(job, { status: 'finalizing', progress: 93, message: 'Собираем пак и сохраняем в библиотеку…' });
      const pack = {
        id: packId,
        title: opts.title,
        source: work.source,
        sourceUrl: work.sourceUrl || null,
        isDemo: Boolean(opts.isDemo),
        createdAt: Date.now(),
        palette: paletteFor(opts.title),
        clipLength: opts.clipLength,
        originalName: opts.originalName || null,
        clips,
      };
      this.library.addPack(pack);
      const summary = this.library.packSummary(pack);
      this.updateJob(job, {
        status: 'done',
        progress: 100,
        message: `Готово! ${totalScenes} ${pluralScenes(totalScenes)} в паке «${opts.title}».`,
        packId,
        scenesDone: totalScenes,
        scenesTotal: totalScenes,
      });
      this.onPackReady(summary);
    } catch (err) {
      this.failJob(job, err);
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
      if (cleanupUpload) {
        try { fs.rmSync(cleanupUpload, { force: true }); } catch (err) { /* noop */ }
      }
      delete job._work;
    }
  }
}

function pluralScenes(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'сцена';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'сцены';
  return 'сцен';
}

module.exports = {
  Importer,
  UserError,
  resolveGameBanana,
  extractZipVideos,
  fixUploadName,
  prettifyName,
  isVideoName,
  pluralScenes,
  VIDEO_EXTS,
  MAX_ARCHIVE_BYTES,
};
