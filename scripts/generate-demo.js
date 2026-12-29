'use strict';

/**
 * Генератор оригинального демо-ролика «Космический рейс» (24 секунды, 1280×720).
 * Рисует кадры через Canvas и отправляет их потоком в ffmpeg.
 * Запуск: node scripts/generate-demo.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createCanvas, registerFont, GlobalFonts } = require('@napi-rs/canvas');
const ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'assets', 'demo');
const OUT_FILE = path.join(OUT_DIR, 'space-race.mp4');
const W = 1280;
const H = 720;
const FPS = 30;
const DURATION = 24;
const TOTAL_FRAMES = Math.round(FPS * DURATION);

fs.mkdirSync(OUT_DIR, { recursive: true });

let TITLE_FONT = 'Segoe UI';
let BODY_FONT = 'Segoe UI';
for (const [file, family, weight] of [
  ['unbounded-cyrillic-900-normal.woff2', 'Unbounded', '900'],
  ['unbounded-cyrillic-700-normal.woff2', 'Unbounded', '700'],
]) {
  try {
    const p = path.join(ROOT, 'public', 'fonts', file);
    registerFont(p, { family, weight });
  } catch (err) { /* запасной системный шрифт */ }
}
try {
  if (GlobalFonts.has('Unbounded')) {
    TITLE_FONT = 'Unbounded';
    BODY_FONT = 'Unbounded';
  }
} catch (err) { /* noop */ }
for (const [file, family, weight] of [
  ['manrope-cyrillic-700-normal.woff2', 'Manrope', '700'],
  ['manrope-cyrillic-600-normal.woff2', 'Manrope', '600'],
  ['manrope-cyrillic-800-normal.woff2', 'Manrope', '800'],
]) {
  try { registerFont(path.join(ROOT, 'public', 'fonts', file), { family, weight }); } catch (err) { /* noop */ }
}
try {
  if (GlobalFonts.has('Manrope')) BODY_FONT = 'Manrope';
} catch (err) { /* noop */ }

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const ease = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const TAU = Math.PI * 2;

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fillRound(ctx, x, y, w, h, r, color) {
  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = color;
  ctx.fill();
}

const PALETTES = [
  { sky: ['#090A1F', '#1A1044', '#321A5C'], glow: '#FF6B4A', accent: '#3EE0C4', planet: ['#FF6B4A', '#FF9A5A'], m1: '#231447', m2: '#130B2E' },
  { sky: ['#07121F', '#102B46', '#1B2E62'], glow: '#3EE0C4', accent: '#FFD166', planet: ['#3EE0C4', '#63B3FF'], m1: '#10284A', m2: '#09162D' },
  { sky: ['#1B0B26', '#381239', '#4C1840'], glow: '#FFD166', accent: '#FF8FB1', planet: ['#FFD166', '#FF8A4A'], m1: '#36133B', m2: '#1D0A24' },
  { sky: ['#0B0D25', '#1B1750', '#2D1F68'], glow: '#FF8FB1', accent: '#B7EE5C', planet: ['#9C7BFF', '#FF8FB1'], m1: '#1F1752', m2: '#0E0B2A' },
];

const STARS = Array.from({ length: 95 }, (_, i) => ({
  x: (Math.sin(i * 12.9898) * 43758.5453 % 1 + 1) % 1,
  y: (Math.sin(i * 78.233) * 12543.123 % 1 + 1) % 1,
  size: 0.7 + ((i * 7) % 5) * 0.45,
  speed: 0.15 + ((i * 13) % 7) * 0.06,
  phase: i * 1.7,
}));

function drawBackground(ctx, t, pal, scene) {
  const bg = ctx.createLinearGradient(0, 0, W * 0.25, H);
  bg.addColorStop(0, pal.sky[0]);
  bg.addColorStop(0.55, pal.sky[1]);
  bg.addColorStop(1, pal.sky[2]);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Мягкое цветное свечение
  const glowColor = pal.glow;
  const glow = ctx.createRadialGradient(1050, 160, 10, 1050, 160, 520);
  glow.addColorStop(0, `${glowColor}55`);
  glow.addColorStop(1, `${glowColor}00`);
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Звёзды с параллаксом
  for (const s of STARS) {
    const x = ((s.x * W + t * 9 * s.speed) % W + W) % W;
    const y = s.y * H * 0.82;
    const tw = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * 1.8 + s.phase));
    ctx.globalAlpha = tw;
    ctx.fillStyle = s.size > 1.6 ? '#FFE8A8' : '#FFFFFF';
    ctx.beginPath();
    ctx.arc(x, y, s.size, 0, TAU);
    ctx.fill();
    if (s.size > 1.85) {
      ctx.globalAlpha = tw * 0.45;
      ctx.fillRect(x - s.size * 3.5, y - 0.6, s.size * 7, 1.2);
      ctx.fillRect(x - 0.6, y - s.size * 3.5, 1.2, s.size * 7);
    }
  }
  ctx.globalAlpha = 1;

  // Планета
  const px = 1010;
  const py = 150 + Math.sin(t * 0.35 + scene) * 8;
  const pr = 88;
  const pg = ctx.createLinearGradient(px - pr, py - pr, px + pr, py + pr);
  pg.addColorStop(0, pal.planet[0]);
  pg.addColorStop(1, pal.planet[1]);
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(-0.32);
  ctx.strokeStyle = `${pal.accent}CC`;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.ellipse(0, 0, pr * 1.66, pr * 0.38, 0, 0.15, Math.PI - 0.1);
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = pg;
  ctx.beginPath();
  ctx.arc(px, py, pr, 0, TAU);
  ctx.fill();
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(-0.32);
  ctx.strokeStyle = `${pal.accent}CC`;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.ellipse(0, 0, pr * 1.66, pr * 0.38, 0, Math.PI + 0.15, TAU - 0.1);
  ctx.stroke();
  ctx.restore();
  // Блики на планете
  ctx.globalAlpha = 0.22;
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(px - 28, py - 30, 28, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 0.14;
  ctx.beginPath();
  ctx.arc(px + 20, py + 26, 16, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 1;

  // Дальние горы
  drawMountains(ctx, t, pal.m1, 0.55, 0.52, 54, 4.2);
  // Ближние горы
  drawMountains(ctx, t, pal.m2, 1, 0.67, 78, 2.7);

  // Полоса горизонта
  const horizon = ctx.createLinearGradient(0, H * 0.6, 0, H);
  horizon.addColorStop(0, 'rgba(0,0,0,0)');
  horizon.addColorStop(1, 'rgba(0,0,0,0.42)');
  ctx.fillStyle = horizon;
  ctx.fillRect(0, H * 0.58, W, H * 0.42);
}

function drawMountains(ctx, t, color, parallax, base, amp, freq) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(0, H);
  const shift = t * 12 * parallax;
  for (let x = -40; x <= W + 40; x += 20) {
    const u = (x + shift) / W;
    const y = H * base
      - Math.abs(Math.sin(u * Math.PI * freq + parallax * 4)) * amp
      - Math.sin(u * Math.PI * freq * 2.3 + 1.4) * amp * 0.28;
    ctx.lineTo(x, y);
  }
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fill();
}

function drawRocket(ctx, cx, cy, angle, t) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);

  // Пламя
  const flick = 0.8 + 0.2 * Math.sin(t * 24) + 0.08 * Math.sin(t * 53);
  const flameLen = 96 * flick;
  const fg = ctx.createLinearGradient(-62, 0, -62 - flameLen, 0);
  fg.addColorStop(0, '#FFF3B0');
  fg.addColorStop(0.35, '#FFB347');
  fg.addColorStop(0.75, '#FF5E5B');
  fg.addColorStop(1, 'rgba(255,94,91,0)');
  ctx.fillStyle = fg;
  ctx.beginPath();
  ctx.moveTo(-58, -22);
  ctx.quadraticCurveTo(-95, -30 * flick, -62 - flameLen, 0);
  ctx.quadraticCurveTo(-95, 30 * flick, -58, 22);
  ctx.closePath();
  ctx.fill();

  // Дымный след
  ctx.globalAlpha = 0.35;
  ctx.fillStyle = '#9C7BFF';
  for (let i = 0; i < 4; i += 1) {
    const dx = -120 - i * 44 - ((t * 55) % 44);
    const r = 20 + i * 6;
    ctx.beginPath();
    ctx.arc(dx, Math.sin(t * 3 + i) * 10, r, 0, TAU);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  // Крылья
  ctx.fillStyle = '#FFD166';
  ctx.beginPath();
  ctx.moveTo(-34, -34);
  ctx.quadraticCurveTo(-62, -66, -68, -44);
  ctx.quadraticCurveTo(-52, -34, -46, -24);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(-34, 34);
  ctx.quadraticCurveTo(-62, 66, -68, 44);
  ctx.quadraticCurveTo(-52, 34, -46, 24);
  ctx.closePath();
  ctx.fill();

  // Корпус
  const body = ctx.createLinearGradient(0, -44, 0, 44);
  body.addColorStop(0, '#FFF7E8');
  body.addColorStop(1, '#E7D9C8');
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.moveTo(82, 0);
  ctx.quadraticCurveTo(42, -42, -24, -40);
  ctx.quadraticCurveTo(-62, -34, -62, 0);
  ctx.quadraticCurveTo(-62, 34, -24, 40);
  ctx.quadraticCurveTo(42, 42, 82, 0);
  ctx.closePath();
  ctx.fill();

  // Нос
  ctx.fillStyle = '#FF6B4A';
  ctx.beginPath();
  ctx.moveTo(82, 0);
  ctx.quadraticCurveTo(58, -29, 26, -37);
  ctx.quadraticCurveTo(47, -16, 46, 0);
  ctx.quadraticCurveTo(47, 16, 26, 37);
  ctx.quadraticCurveTo(58, 29, 82, 0);
  ctx.closePath();
  ctx.fill();

  // Полоса
  ctx.fillStyle = '#3EE0C4';
  ctx.beginPath();
  ctx.moveTo(-44, -37);
  ctx.quadraticCurveTo(-36, 0, -44, 37);
  ctx.lineTo(-30, 39);
  ctx.quadraticCurveTo(-22, 0, -30, -39);
  ctx.closePath();
  ctx.fill();

  // Иллюминатор
  ctx.fillStyle = '#15204A';
  ctx.beginPath();
  ctx.arc(6, -2, 21, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = '#FFD166';
  ctx.lineWidth = 6;
  ctx.stroke();
  ctx.fillStyle = '#3EE0C4';
  ctx.beginPath();
  ctx.arc(13, -9, 6, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#FFFFFF';
  ctx.globalAlpha = 0.7;
  ctx.beginPath();
  ctx.arc(1, -11, 4, 0, TAU);
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.restore();
}

function drawRobot(ctx, x, y, t, color = '#3EE0C4') {
  const bob = Math.sin(t * 2.6) * 7;
  ctx.save();
  ctx.translate(x, y + bob);
  ctx.rotate(Math.sin(t * 1.7) * 0.06);
  // Антенна
  ctx.strokeStyle = '#FFF7E8';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(0, -52);
  ctx.lineTo(0, -76);
  ctx.stroke();
  ctx.fillStyle = '#FF6B4A';
  ctx.beginPath();
  ctx.arc(0, -84, 10 + Math.sin(t * 6) * 2, 0, TAU);
  ctx.fill();
  // Корпус
  ctx.fillStyle = color;
  fillRound(ctx, -48, -52, 96, 86, 24, color);
  ctx.fillStyle = '#0E1535';
  fillRound(ctx, -34, -36, 68, 38, 14, '#0E1535');
  // Глаза
  const blink = Math.sin(t * 1.1) > 0.94 ? 0.2 : 1;
  ctx.fillStyle = '#FFD166';
  ctx.beginPath();
  ctx.ellipse(-15, -18, 8, 11 * blink, 0, 0, TAU);
  ctx.ellipse(15, -18, 8, 11 * blink, 0, 0, TAU);
  ctx.fill();
  // Улыбка
  ctx.strokeStyle = '#FFF7E8';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(0, 10, 16, 0.15 * Math.PI, 0.85 * Math.PI);
  ctx.stroke();
  // Ноги-антенны
  ctx.strokeStyle = '#FFF7E8';
  ctx.beginPath();
  ctx.moveTo(-22, 34);
  ctx.lineTo(-28, 58);
  ctx.moveTo(22, 34);
  ctx.lineTo(28, 58);
  ctx.stroke();
  ctx.restore();
}

function drawStarBuddy(ctx, x, y, t, color = '#FFD166') {
  const bob = Math.sin(t * 2.2 + 1.3) * 10;
  ctx.save();
  ctx.translate(x, y + bob);
  ctx.rotate(Math.sin(t * 1.4 + 0.5) * 0.16);
  ctx.fillStyle = color;
  ctx.beginPath();
  const spikes = 5;
  const outer = 46;
  const inner = 23;
  for (let i = 0; i < spikes * 2; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (i * Math.PI) / spikes - Math.PI / 2;
    const px = Math.cos(a) * r;
    const py = Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  // Глазки и улыбка
  ctx.fillStyle = '#1A1044';
  ctx.beginPath();
  ctx.arc(-10, -3, 4.2, 0, TAU);
  ctx.arc(10, -3, 4.2, 0, TAU);
  ctx.fill();
  ctx.strokeStyle = '#1A1044';
  ctx.lineWidth = 3.5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(0, 5, 9, 0.12 * Math.PI, 0.88 * Math.PI);
  ctx.stroke();
  ctx.restore();
}

function drawUfo(ctx, x, y, t) {
  ctx.save();
  ctx.translate(x, y + Math.sin(t * 1.8) * 12);
  ctx.rotate(Math.sin(t * 0.9) * 0.08);
  // луч
  const beam = ctx.createLinearGradient(0, 14, 0, 150);
  beam.addColorStop(0, 'rgba(183,238,92,0.35)');
  beam.addColorStop(1, 'rgba(183,238,92,0)');
  ctx.fillStyle = beam;
  ctx.beginPath();
  ctx.moveTo(-38, 10);
  ctx.lineTo(38, 10);
  ctx.lineTo(92, 150);
  ctx.lineTo(-92, 150);
  ctx.closePath();
  ctx.fill();
  // Купол
  ctx.fillStyle = '#9C7BFF';
  ctx.beginPath();
  ctx.ellipse(0, -6, 42, 36, 0, Math.PI, 0);
  ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.35)';
  ctx.beginPath();
  ctx.ellipse(-12, -22, 12, 7, -0.4, 0, TAU);
  ctx.fill();
  // Тарелка
  ctx.fillStyle = '#FF8FB1';
  ctx.beginPath();
  ctx.ellipse(0, 8, 80, 23, 0, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#FFF7E8';
  for (let i = -2; i <= 2; i += 1) {
    ctx.beginPath();
    ctx.arc(i * 24, 8, 5, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

function drawComet(ctx, x, y, t) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.35 + Math.sin(t * 1.2) * 0.1);
  const trail = ctx.createLinearGradient(-150, 0, 20, 0);
  trail.addColorStop(0, 'rgba(62,224,196,0)');
  trail.addColorStop(1, 'rgba(62,224,196,0.85)');
  ctx.fillStyle = trail;
  ctx.beginPath();
  ctx.moveTo(-170, 4);
  ctx.quadraticCurveTo(-60, -20, 14, -12);
  ctx.quadraticCurveTo(-46, 0, 16, 12);
  ctx.quadraticCurveTo(-52, 26, -170, 4);
  ctx.fill();
  ctx.fillStyle = '#FFF3B0';
  ctx.beginPath();
  ctx.arc(22, 0, 16, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#FFD166';
  ctx.beginPath();
  ctx.arc(28, -5, 6, 0, TAU);
  ctx.fill();
  ctx.restore();
}

function drawFilmStrip(ctx) {
  // Тонкие перфорации киноплёнки сверху и снизу
  ctx.fillStyle = 'rgba(8,6,18,0.35)';
  ctx.fillRect(0, 0, W, 26);
  ctx.fillRect(0, H - 26, W, 26);
  ctx.fillStyle = 'rgba(255,255,255,0.16)';
  for (let x = 18; x < W; x += 42) {
    fillRound(ctx, x, 7, 18, 12, 4, 'rgba(255,255,255,0.18)');
    fillRound(ctx, x, H - 19, 18, 12, 4, 'rgba(255,255,255,0.18)');
  }
}

function drawFrame(ctx, t) {
  const scene = Math.min(3, Math.floor(t / 6));
  const sceneT = t - scene * 6;
  const pal = PALETTES[scene];
  drawBackground(ctx, t, pal, scene);

  // Переход между сценами: мягкая вспышка
  if (sceneT < 0.35) {
    const k = 1 - sceneT / 0.35;
    ctx.fillStyle = `rgba(255,255,255,${0.30 * k})`;
    ctx.fillRect(0, 0, W, H);
  }

  // УФО и комета
  drawUfo(ctx, 640 + Math.sin(t * 0.45) * 45, 250 + scene * 6, t);
  drawComet(ctx, 760 + ((t * 95) % 600), 392 - ((t * 95) % 600) * 0.34, t);

  // Ракета летит слева направо
  const prog = clamp(t / DURATION, 0, 1);
  const rocketX = lerp(-110, W + 160, prog);
  const rocketY = 338 + Math.sin(t * 1.15) * 38 + scene * 6;
  drawRocket(ctx, rocketX, rocketY, -0.1 + Math.cos(t * 1.15) * 0.09, t);

  // Герои на переднем плане (в правом нижнем углу и слева)
  drawRobot(ctx, 1105, 595, t, scene % 2 === 0 ? '#3EE0C4' : '#FF8FB1');
  drawStarBuddy(ctx, 160, 588, t, scene % 2 === 0 ? '#FFD166' : '#B7EE5C');

  // Заголовок
  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const titleGlow = ctx.createLinearGradient(48, 0, 640, 0);
  titleGlow.addColorStop(0, '#FFF7E8');
  titleGlow.addColorStop(1, '#FFD166');
  ctx.fillStyle = titleGlow;
  ctx.font = `900 52px "${TITLE_FONT}", "Segoe UI", sans-serif`;
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 6;
  ctx.fillText('КОСМИЧЕСКИЙ', 54, 124);
  ctx.fillStyle = '#FFF7E8';
  ctx.fillText('РЕЙС', 54, 182);
  ctx.restore();

  // Подпись
  ctx.save();
  ctx.fillStyle = 'rgba(255,247,232,0.82)';
  ctx.font = `700 19px "${BODY_FONT}", "Segoe UI", sans-serif`;
  ctx.fillText('ДЕМО-ПАК  ·  ОЗВУЧЬ ГЕРОЕВ ПО-СВОЕМУ', 58, 218);
  ctx.restore();

  // Плашка сцены
  ctx.save();
  fillRound(ctx, W - 232, 52, 178, 46, 23, 'rgba(9,8,24,0.62)');
  ctx.strokeStyle = `${pal.accent}BB`;
  ctx.lineWidth = 2;
  roundRect(ctx, W - 232, 52, 178, 46, 23);
  ctx.stroke();
  ctx.fillStyle = pal.accent;
  ctx.beginPath();
  ctx.arc(W - 204, 75, 7, 0, TAU);
  ctx.fill();
  ctx.fillStyle = '#FFF7E8';
  ctx.font = `700 19px "${BODY_FONT}", "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(`СЦЕНА ${scene + 1} / 4`, W - 186, 76);
  ctx.restore();

  // Маленькие "субтитры-волны" внизу — намёк, что пора говорить
  ctx.save();
  const barsX = 560;
  const barsY = 664;
  ctx.fillStyle = `${pal.accent}CC`;
  for (let i = 0; i < 13; i += 1) {
    const amp = 8 + 16 * Math.abs(Math.sin(t * 3.2 + i * 0.8));
    fillRound(ctx, barsX + i * 13, barsY - amp / 2, 6, amp, 3, `${pal.accent}CC`);
  }
  ctx.restore();

  drawFilmStrip(ctx);

  // Виньетка
  const vg = ctx.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, H * 0.9);
  vg.addColorStop(0, 'rgba(0,0,0,0)');
  vg.addColorStop(1, 'rgba(0,0,0,0.45)');
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, W, H);
}

async function main() {
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;

  // Пробный кадр для визуальной проверки
  drawFrame(ctx, 7.5);
  fs.writeFileSync(path.join(OUT_DIR, 'preview-frame.png'), canvas.toBuffer('image/png'));

  // Внимание: в аудиовыражении нельзя использовать запятые (они разделяют аргументы фильтра).
  const audioExpr = '0.2*sin(2*PI*250*t)*(0.08+0.42*(1+sin(2*PI*0.4*t)))+0.07*sin(2*PI*110*t)';
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', String(FPS), '-i', 'pipe:0',
    '-f', 'lavfi', '-i', `aevalsrc=${audioExpr}:d=${DURATION}:s=48000:c=stereo`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
    '-t', String(DURATION), '-movflags', '+faststart',
    OUT_FILE,
  ];
  const ffmpeg = spawn(ffmpegPath, args, { stdio: ['pipe', 'inherit', 'pipe'] });
  let stderr = '';
  let ffmpegFailed = '';
  let drainResolve = null;
  ffmpeg.stderr.on('data', (d) => { stderr += d.toString(); });
  ffmpeg.stdin.on('error', (err) => {
    ffmpegFailed = err.message;
    if (drainResolve) { const r = drainResolve; drainResolve = null; r(); }
  });
  const done = new Promise((resolve, reject) => {
    ffmpeg.on('error', reject);
    ffmpeg.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr || ffmpegFailed}`))));
  });

  for (let i = 0; i < TOTAL_FRAMES; i += 1) {
    if (ffmpegFailed) break;
    drawFrame(ctx, i / FPS);
    let buf;
    if (typeof canvas.data === 'function') {
      buf = canvas.data();
    } else {
      const img = ctx.getImageData(0, 0, W, H);
      buf = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    }
    if (!ffmpeg.stdin.write(buf)) {
      await new Promise((resolve) => {
        drainResolve = resolve;
        ffmpeg.stdin.once('drain', () => { drainResolve = null; resolve(); });
      });
    }
    if (i % 90 === 0) process.stdout.write(`\rКадр ${i + 1}/${TOTAL_FRAMES}`);
  }
  if (!ffmpegFailed) ffmpeg.stdin.end();
  await done;
  process.stdout.write(`\rГотово: ${OUT_FILE}                    \n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
