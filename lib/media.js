'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
const ffprobePath = require('@ffprobe-installer/ffprobe').path;

function run(binary, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, ...options });
    const out = [];
    let stderr = '';
    if (child.stdout) {
      child.stdout.on('data', (chunk) => out.push(chunk));
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 30000) stderr = stderr.slice(-15000);
      });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout: Buffer.concat(out), stderr });
      } else {
        reject(new Error(`${path.basename(binary)} завершился с кодом ${code}: ${stderr.slice(-900)}`));
      }
    });
  });
}

async function probeMedia(file) {
  const { stdout } = await run(ffprobePath, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ]);
  const data = JSON.parse(stdout.toString('utf8'));
  const streams = data.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic !== 1)
    || streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const formatDuration = Number(data.format && data.format.duration);
  const streamDuration = Number((video && video.duration) || (audio && audio.duration));
  const duration = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : (streamDuration || 0);
  return {
    duration,
    width: video ? Number(video.width) || 0 : 0,
    height: video ? Number(video.height) || 0 : 0,
    hasVideo: Boolean(video) && Number(video.width) > 0,
    hasAudio: Boolean(audio),
    videoCodec: video ? video.codec_name : null,
    audioCodec: audio ? audio.codec_name : null,
    size: Number(data.format && data.format.size) || fs.statSync(file).size,
  };
}

async function extractPcm(file) {
  const { stdout } = await run(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-i', file,
    '-vn', '-ac', '1', '-ar', '8000',
    '-f', 's16le', 'pipe:1',
  ]);
  return stdout;
}

/**
 * Ищет "реплики" в звуке: окна с заметной громкостью, склеенные в фразы.
 * Работает без распознавания речи и одинаково хорошо подходит для любых видео.
 */
function detectPhrasesFromPcm(pcm, duration) {
  const sampleRate = 8000;
  const windowSize = 800; // 100 мс
  const totalSamples = Math.floor(pcm.length / 2);
  const windows = [];
  for (let offset = 0; offset + windowSize <= totalSamples; offset += windowSize) {
    let sum = 0;
    for (let i = 0; i < windowSize; i += 1) {
      const v = pcm.readInt16LE((offset + i) * 2) / 32768;
      sum += v * v;
    }
    windows.push(Math.sqrt(sum / windowSize));
  }
  if (!windows.length) return [];

  const smoothed = windows.map((v, i) => {
    const a = windows[i - 1] ?? v;
    const b = windows[i + 1] ?? v;
    return (a + v * 2 + b) / 4;
  });
  const peak = Math.max(...smoothed);
  if (peak < 0.012) return [];
  const threshold = Math.max(0.018, peak * 0.3);

  const active = smoothed.map((v) => v >= threshold);
  const segments = [];
  let startIdx = -1;
  for (let i = 0; i <= active.length; i += 1) {
    if (i < active.length && active[i]) {
      if (startIdx === -1) startIdx = i;
    } else if (startIdx !== -1) {
      segments.push({ start: startIdx * 0.1, end: i * 0.1 });
      startIdx = -1;
    }
  }

  // Склеиваем близкие фразы и отбрасываем слишком короткие щелчки.
  const merged = [];
  for (const seg of segments) {
    const last = merged[merged.length - 1];
    if (last && seg.start - last.end <= 0.28) {
      last.end = seg.end;
    } else {
      merged.push({ ...seg });
    }
  }
  const result = merged
    .filter((s) => s.end - s.start >= 0.25)
    .map((s) => ({
      start: Math.max(0.05, s.start),
      end: Math.min(duration || s.end, s.end),
    }))
    .filter((s) => s.end - s.start >= 0.2);

  // Очень длинные фразы режем на удобные куски по 1.5–2.4 секунды.
  const split = [];
  for (const seg of result) {
    const len = seg.end - seg.start;
    if (len <= 2.6) {
      split.push(seg);
    } else {
      const parts = Math.ceil(len / 2.1);
      const partLen = len / parts;
      for (let i = 0; i < parts; i += 1) {
        split.push({
          start: seg.start + i * partLen,
          end: seg.start + (i + 1) * partLen - (i < parts - 1 ? 0.06 : 0),
        });
      }
    }
  }
  return split;
}

async function detectPhrases(file, duration) {
  try {
    const pcm = await extractPcm(file);
    return detectPhrasesFromPcm(pcm, duration);
  } catch (err) {
    return [];
  }
}

function partitionRange(start, end, count) {
  const total = Math.max(0.1, end - start);
  const cell = total / count;
  const gap = Math.min(0.1, cell * 0.18);
  const parts = [];
  for (let i = 0; i < count; i += 1) {
    const s = start + i * cell + gap * 0.5;
    const e = start + (i + 1) * cell - gap * 0.5;
    if (e > s + 0.05) parts.push({ start: s, end: e });
  }
  return parts;
}

/**
 * Превращает найденные фразы в расписание реплик для N ролей.
 * Каждая роль получает минимум одну реплику (если хватает длительности).
 */
function buildTimeline(phrases, duration, roleCount) {
  const safeDuration = Math.max(0.6, Number(duration) || 0);
  const roleN = Math.max(1, Math.min(6, Math.round(Number(roleCount) || 1)));
  const minT = Math.min(0.2, safeDuration * 0.04);
  const maxT = Math.max(minT + 0.2, safeDuration - 0.15);

  let segments = [];
  for (const p of phrases || []) {
    const s = Math.max(minT, Number(p.start) || 0);
    const e = Math.min(maxT, Number(p.end) || 0);
    if (e - s >= 0.22) segments.push({ start: s, end: e });
  }
  segments.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const seg of segments) {
    const last = merged[merged.length - 1];
    if (last && seg.start <= last.end + 0.08) last.end = Math.max(last.end, seg.end);
    else merged.push({ ...seg });
  }
  segments = merged;

  const desired = Math.round(safeDuration / 1.35);
  const target = Math.max(roleN, Math.min(Math.min(12, roleN * 3), desired));

  if (!segments.length) {
    segments = partitionRange(minT, maxT, target);
  }

  // Уменьшаем количество реплик до target.
  let guard = 0;
  while (segments.length > target && guard < 100) {
    guard += 1;
    let bestIdx = -1;
    let bestScore = Infinity;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const a = segments[i];
      const b = segments[i + 1];
      const gap = Math.max(0, b.start - a.end);
      const score = gap + 0.22 * ((a.end - a.start) + (b.end - b.start));
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    const gapAtBest = bestIdx >= 0 ? Math.max(0, segments[bestIdx + 1].start - segments[bestIdx].end) : Infinity;
    const canDrop = segments.length > roleN;
    if (bestIdx >= 0 && (gapAtBest <= 1.0 || !canDrop)) {
      segments[bestIdx] = { start: segments[bestIdx].start, end: segments[bestIdx + 1].end };
      segments.splice(bestIdx + 1, 1);
    } else {
      // Фразы далеко друг от друга — убираем самую короткую, сохраняя естественные паузы.
      let shortest = 0;
      for (let i = 1; i < segments.length; i += 1) {
        if (segments[i].end - segments[i].start < segments[shortest].end - segments[shortest].start) shortest = i;
      }
      segments.splice(shortest, 1);
    }
  }

  // Добираем количество реплик, деля самые длинные фразы.
  guard = 0;
  while (segments.length < target && guard < 100) {
    guard += 1;
    let bestIdx = -1;
    let bestLen = 0.86;
    for (let i = 0; i < segments.length; i += 1) {
      const len = segments[i].end - segments[i].start;
      if (len > bestLen) {
        bestLen = len;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    const seg = segments[bestIdx];
    const mid = (seg.start + seg.end) / 2;
    segments.splice(bestIdx, 1,
      { start: seg.start, end: mid - 0.03 },
      { start: mid + 0.03, end: seg.end });
  }

  if (segments.length < roleN) {
    segments = partitionRange(minT, maxT, roleN);
  }

  segments.sort((a, b) => a.start - b.start);
  return segments.map((seg, index) => ({
    index,
    roleIndex: index % roleN,
    roleId: `r${index % roleN}`,
    start: Math.round(Math.max(0, seg.start) * 100) / 100,
    end: Math.round(Math.min(safeDuration, seg.end) * 100) / 100,
  }));
}

async function sliceVideo({ input, start, duration, output, hasAudio }) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(Math.max(0, start)),
    '-i', input,
  ];
  if (!hasAudio) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  }
  args.push('-t', String(duration), '-map', '0:v:0');
  if (hasAudio) args.push('-map', '0:a:0');
  else args.push('-map', '1:a:0');
  args.push(
    '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x0b0a14,fps=30,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart',
    output,
  );
  await run(ffmpegPath, args);
}

async function makeThumbnail(video, output, atSeconds = 0.8) {
  try {
    const at = Math.max(0, atSeconds);
    await run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(at), '-i', video,
      '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4',
      output,
    ]);
    return fs.existsSync(output);
  } catch (err) {
    return false;
  }
}

/** Декодирует запись игрока (webm/ogg/mp4) в WAV для надёжного сведения.
 * audioFilter — необязательная цепочка ffmpeg-фильтров (голосовые эффекты). */
async function normalizeTrack(input, outputWav, duration, audioFilter = '') {
  try {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', input,
      '-vn', '-t', String(duration),
    ];
    if (audioFilter) args.push('-af', audioFilter);
    args.push('-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', outputWav);
    await run(ffmpegPath, args);
    const stat = fs.statSync(outputWav);
    return stat.size > 1000;
  } catch (err) {
    return false;
  }
}

/** Вертикальная версия ролика 1080x1920 (9:16) для Shorts/Reels/TikTok: кадр по центру, размытый фон. */
async function makeVerticalVideo({ input, output, duration = null }) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const filter = [
    '[0:v]split=2[bg][fg]',
    '[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:2[bgv]',
    '[fg]scale=1080:1920:force_original_aspect_ratio=decrease[fgv]',
    '[bgv][fgv]overlay=(W-w)/2:(H-h)/2,setsar=1[vout]',
  ].join(';');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-filter_complex', filter,
    '-map', '[vout]', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
  ];
  if (duration) args.push('-t', String(Math.max(0.5, Number(duration) || 1)));
  args.push('-movflags', '+faststart', output);
  await run(ffmpegPath, args);
  return output;
}

/** Склеивает готовые сцены (MP4) по порядку в один фильм. */
async function concatVideos({ inputs, outputPath }) {
  const list = (inputs || []).filter((p) => p && fs.existsSync(p));
  if (!list.length) throw new Error('Нет готовых сцен для склейки');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (list.length === 1) {
    fs.copyFileSync(list[0], outputPath);
    return outputPath;
  }
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const p of list) args.push('-i', p);
  const pads = list.map((_, i) => `[${i}:v:0][${i}:a:0]`).join('');
  const filter = `${pads}concat=n=${list.length}:v=1:a=1[v][a]`;
  args.push(
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', outputPath,
  );
  await run(ffmpegPath, args);
  return outputPath;
}

/**
 * Сводит видеоклип с голосами игроков.
 * В старом ffmpeg (2018) amix всегда делит на число входов, поэтому после него
 * возвращаем громкость умножением на количество входов.
 */
async function mixClip({ clipPath, trackPaths, duration, outputPath, keepOriginal = true }) {
  const safeDuration = Math.max(0.5, Number(duration) || 1);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  if (!trackPaths.length) {
    await run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', clipPath,
      '-map', '0:v:0', '-map', '0:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
      '-af', 'volume=0.9',
      '-t', String(safeDuration),
      '-movflags', '+faststart',
      outputPath,
    ]);
    return { output: outputPath, mixedTracks: 0 };
  }

  const inputs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', clipPath];
  for (const track of trackPaths) inputs.push('-i', track);

  const totalInputs = trackPaths.length + 1;
  const filters = [];
  const origVolume = keepOriginal ? 0.10 : 0.0;
  filters.push(`[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${origVolume},apad[orig]`);
  const labels = ['[orig]'];
  trackPaths.forEach((_, i) => {
    filters.push(`[${i + 1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=1.5,apad[tr${i}]`);
    labels.push(`[tr${i}]`);
  });
  filters.push(`${labels.join('')}amix=inputs=${totalInputs}:duration=first:dropout_transition=0,volume=${totalInputs},alimiter=limit=0.92[aout]`);

  const outputArgs = [
    '-filter_complex', filters.join(';'),
    '-map', '0:v:0', '-map', '[aout]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-t', String(safeDuration),
    '-movflags', '+faststart',
    outputPath,
  ];

  try {
    await run(ffmpegPath, [...inputs, ...outputArgs]);
  } catch (firstError) {
    // На случай несовместимости фильтров: пробуем без лимитера.
    filters[filters.length - 1] = filters[filters.length - 1].replace(',alimiter=limit=0.92', '');
    const outputArgs2 = [
      '-filter_complex', filters.join(';'),
      '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-t', String(safeDuration),
      '-movflags', '+faststart',
      outputPath,
    ];
    try {
      await run(ffmpegPath, [...inputs, ...outputArgs2]);
    } catch (secondError) {
      throw firstError;
    }
  }
  return { output: outputPath, mixedTracks: trackPaths.length };
}

/**
 * Сведение пака озвучки (Choicer Voicer):
 * визуал из MP4-версии видео + фоновая дорожка + записанные голоса игроков +
 * исходные реплики для ролей, которые никто не озвучил.
 * tracks: [{ path, start }] — дорожки, поставленные на своё время start (секунды от начала фильма);
 * для совместимости trackPaths: [path] — дорожки с начала (start = 0).
 * originalLines: [{ path, start }] — исходные реплики пака для неозвученных фрагментов.
 */
async function mixDubClip({ clipPath, backingPath = null, tracks = [], trackPaths = [], originalLines = [], duration, outputPath }) {
  const safeDuration = Math.max(0.5, Number(duration) || 1);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const workDir = path.join(path.dirname(outputPath), `.mix-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const inputs = [];
    const filters = [];
    const labels = [];
    let idx = 0;

    if (backingPath && fs.existsSync(backingPath)) {
      inputs.push('-i', backingPath);
      filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=1.0,apad[base]`);
    } else {
      inputs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
      filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad[base]`);
    }
    labels.push('[base]');
    idx += 1;

    const positioned = [];
    for (const track of tracks) {
      if (!track) continue;
      if (typeof track === 'string') positioned.push({ path: track, start: 0 });
      else positioned.push({ path: track.path, start: Number(track.start) || 0 });
    }
    for (const p of trackPaths) positioned.push({ path: p, start: 0 });

    positioned.forEach((track, i) => {
      inputs.push('-i', track.path);
      const ms = Math.max(0, Math.round(track.start * 1000));
      filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=1.5,adelay=${ms}|${ms},apad[tr${i}]`);
      labels.push(`[tr${i}]`);
      idx += 1;
    });

    originalLines.forEach((line, i) => {
      inputs.push('-i', line.path);
      const ms = Math.max(0, Math.round((Number(line.start) || 0) * 1000));
      filters.push(`[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=1.0,adelay=${ms}|${ms},apad[ol${i}]`);
      labels.push(`[ol${i}]`);
      idx += 1;
    });

    const total = labels.length;
    filters.push(`${labels.join('')}amix=inputs=${total}:duration=first:dropout_transition=0,volume=${total},alimiter=limit=0.92,atrim=0:${safeDuration}[aout]`);
    const audioPath = path.join(workDir, 'mix.wav');
    await run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      ...inputs,
      '-filter_complex', filters.join(';'),
      '-map', '[aout]',
      '-t', String(safeDuration),
      '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le',
      audioPath,
    ]);

    await run(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', clipPath,
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-t', String(safeDuration),
      '-movflags', '+faststart',
      outputPath,
    ]);
    return { output: outputPath, mixedTracks: positioned.length };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
  }
}

module.exports = {
  ffmpegPath,
  ffprobePath,
  run,
  probeMedia,
  detectPhrases,
  detectPhrasesFromPcm,
  buildTimeline,
  sliceVideo,
  makeThumbnail,
  normalizeTrack,
  makeVerticalVideo,
  concatVideos,
  mixClip,
  mixDubClip,
};
