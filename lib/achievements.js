'use strict';

/* Достижения игроков: хранятся на диске в data/achievements.json.
   Ключ — ник игрока, чтобы бейджи жили между играми. */

const fs = require('fs');
const path = require('path');

const ACHIEVEMENTS = [
  { id: 'first_take', icon: 'mic', title: 'Первый дубль', hint: 'Записать первую реплику' },
  { id: 'first_scene', icon: 'check', title: 'Дебют', hint: 'Довести сцену до премьеры' },
  { id: 'sniper', icon: 'zap', title: 'Снайпер', hint: 'Оценка совпадения 90% и выше' },
  { id: 'perfect', icon: 'star', title: 'В точку', hint: 'Оценка совпадения 100%' },
  { id: 'ten_lines', icon: 'mic', title: 'Десятка', hint: 'Записать 10 реплик' },
  { id: 'fifty_lines', icon: 'sparkle', title: 'Полсотни', hint: 'Записать 50 реплик' },
  { id: 'tuner', icon: 'refresh', title: 'Тюнинг', hint: 'Отправить запись со сдвигом' },
  { id: 'duet', icon: 'users', title: 'В команде', hint: 'Озвучить сцену в мультиплеере' },
  { id: 'solo_star', icon: 'play', title: 'Одиночка', hint: 'Завершить Solo-дубль' },
  { id: 'judge', icon: 'check', title: 'Судья', hint: 'Проголосовать на премьере' },
  { id: 'beloved', icon: 'crown', title: 'Любимец публики', hint: 'Набрать 3 голоса на премьере' },
];

const BY_ID = new Map(ACHIEVEMENTS.map((a) => [a.id, a]));

function keyFor(name) {
  return String(name || '').trim().toLowerCase().slice(0, 40) || 'игрок';
}

class AchievementStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'achievements.json');
    this.data = { players: {} };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.players && typeof raw.players === 'object') this.data = { players: raw.players };
    } catch (err) { /* файла ещё нет — начнём с чистого */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[achievements]', err && err.message);
    }
  }

  record(name, displayName) {
    const key = keyFor(name);
    if (!this.data.players[key]) {
      this.data.players[key] = {
        name: String(displayName || name || '').trim().slice(0, 18) || 'Игрок',
        stats: {},
        earned: {},
      };
    }
    const rec = this.data.players[key];
    if (displayName && String(displayName).trim()) rec.name = String(displayName).trim().slice(0, 18) || rec.name;
    if (!rec.stats || typeof rec.stats !== 'object') rec.stats = {};
    if (!rec.earned || typeof rec.earned !== 'object') rec.earned = {};
    return rec;
  }

  bump(name, stat, delta = 1) {
    const rec = this.record(name, name);
    rec.stats[stat] = Math.max(0, Math.round((Number(rec.stats[stat]) || 0) + delta));
    this.save();
    return rec.stats[stat];
  }

  getStat(name, stat) {
    const rec = this.data.players[keyFor(name)];
    return rec && rec.stats ? Number(rec.stats[stat]) || 0 : 0;
  }

  /** Выдаёт достижение. Возвращает его описание, если оно новое, иначе null. */
  award(name, id) {
    const def = BY_ID.get(id);
    if (!def || !String(name || '').trim()) return null;
    const rec = this.record(name, name);
    if (rec.earned[id]) return null;
    rec.earned[id] = Date.now();
    this.save();
    return { ...def };
  }

  list(name) {
    const rec = this.data.players[keyFor(name)] || null;
    const earned = (rec && rec.earned) || {};
    const stats = (rec && rec.stats) || {};
    return {
      name: (rec && rec.name) || String(name || '').trim() || '',
      stats: { lines: Number(stats.lines) || 0, scenes: Number(stats.scenes) || 0 },
      items: ACHIEVEMENTS.map((a) => ({ ...a, unlocked: Boolean(earned[a.id]), earnedAt: earned[a.id] || null })),
    };
  }
}

module.exports = { AchievementStore, ACHIEVEMENTS };
