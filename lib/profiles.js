'use strict';

/* Профиль игрока (ник и цвет) на диске: data/profiles.json.
   Ник переживает смену браузера и адреса (localhost / Radmin IP). */

const fs = require('fs');
const path = require('path');

const DEFAULT_COLOR = '#FF6B4A';

function cleanName(raw) {
  return String(raw || '').replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
}

function cleanColor(raw) {
  const value = String(raw || '').toUpperCase();
  return /^#[0-9A-F]{6}$/.test(value) ? value : DEFAULT_COLOR;
}

class ProfileStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'profiles.json');
    this.data = { last: null, byIp: {} };
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        this.data = {
          last: raw.last && typeof raw.last === 'object' ? raw.last : null,
          byIp: raw.byIp && typeof raw.byIp === 'object' ? raw.byIp : {},
        };
      }
    } catch (err) { /* файла ещё нет или он повреждён — начнём с чистого */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[profiles]', err && err.message);
    }
  }

  get(ipKey) {
    const rec = (ipKey && this.data.byIp[ipKey]) || this.data.last;
    if (!rec || !rec.name) return null;
    return { name: rec.name, color: cleanColor(rec.color) };
  }

  set(ipKey, raw) {
    const profile = {
      name: cleanName(raw && raw.name) || 'Игрок',
      color: cleanColor(raw && raw.color),
      updatedAt: Date.now(),
    };
    this.data.last = profile;
    if (ipKey) this.data.byIp[ipKey] = profile;
    this.save();
    return { name: profile.name, color: profile.color };
  }
}

module.exports = { ProfileStore };
