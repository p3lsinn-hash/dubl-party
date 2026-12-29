'use strict';

const fs = require('fs');
const path = require('path');

class Library {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.packsDir = path.join(dataDir, 'packs');
    this.resultsDir = path.join(dataDir, 'results');
    this.uploadsDir = path.join(dataDir, 'uploads');
    this.tmpDir = path.join(dataDir, 'tmp');
    this.libraryFile = path.join(dataDir, 'library.json');
    this.packs = new Map();
    this.init();
  }

  init() {
    for (const dir of [this.dataDir, this.packsDir, this.resultsDir, this.uploadsDir, this.tmpDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.load();
  }

  load() {
    this.packs.clear();
    try {
      if (!fs.existsSync(this.libraryFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.libraryFile, 'utf8'));
      const entries = Array.isArray(raw) ? raw : raw.packs || [];
      for (const entry of entries) {
        const metaPath = path.join(this.packsDir, entry.id, 'meta.json');
        if (!fs.existsSync(metaPath)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (meta && meta.id && Array.isArray(meta.clips) && meta.clips.length) {
            this.packs.set(meta.id, meta);
          }
        } catch (err) {
          // Повреждённый пак просто игнорируем — остальная библиотека продолжает работать.
        }
      }
    } catch (err) {
      this.packs.clear();
    }
  }

  persist() {
    const entries = [...this.packs.values()].map((p) => ({
      id: p.id,
      title: p.title,
      createdAt: p.createdAt,
      clipCount: p.clips.length,
    }));
    const tmp = `${this.libraryFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, packs: entries }, null, 2), 'utf8');
    fs.renameSync(tmp, this.libraryFile);
  }

  packDir(id) {
    return path.join(this.packsDir, id);
  }

  addPack(meta) {
    this.savePack(meta);
    this.persist();
    return meta;
  }

  savePack(meta) {
    this.packs.set(meta.id, meta);
    const dir = this.packDir(meta.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  getPack(id) {
    return this.packs.get(id) || null;
  }

  getAnyPack() {
    // Для демо и тестов: сначала демо-пак, затем самый свежий.
    const all = [...this.packs.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return all.find((p) => p.isDemo) || all[0] || null;
  }

  deletePack(id) {
    const pack = this.packs.get(id);
    if (!pack) return false;
    this.packs.delete(id);
    fs.rmSync(this.packDir(id), { recursive: true, force: true });
    this.persist();
    return true;
  }

  getClipUrl(packId, clip) {
    return `/media/packs/${packId}/${clip.file.split(path.sep).join('/')}`;
  }

  getThumbUrl(packId, clip) {
    return clip.thumb ? `/media/packs/${packId}/${clip.thumb.split(path.sep).join('/')}` : null;
  }

  packSummary(pack) {
    if (!pack) return null;
    const isDub = pack.format === 'dub';
    const iconUrl = pack.icon ? `/media/packs/${pack.id}/${String(pack.icon).split(path.sep).join('/')}` : null;
    const clips = pack.clips.map((clip, i) => ({
      id: clip.id,
      index: i,
      title: clip.title || pack.title,
      part: clip.part || i + 1,
      parts: clip.parts || pack.clips.length,
      duration: clip.duration,
      url: this.getClipUrl(pack.id, clip),
      thumbUrl: this.getThumbUrl(pack.id, clip),
      lineCount: Array.isArray(clip.lines) ? clip.lines.length : 0,
      backingTrack: Boolean(clip.backingTrack),
    }));
    const characters = Array.isArray(pack.characters)
      ? pack.characters.map((c, i) => ({
        id: c.id || `c${i}`,
        index: c.index != null ? c.index : i,
        name: c.name,
        color: c.color || '#FFD166',
        linesCount: Number(c.linesCount) || 0,
      }))
      : [];
    const lineCount = isDub ? clips.reduce((sum, c) => sum + (c.lineCount || 0), 0) : 0;
    const totalDuration = clips.reduce((sum, c) => sum + (Number(c.duration) || 0), 0);
    return {
      id: pack.id,
      title: pack.title,
      source: pack.source,
      sourceUrl: pack.sourceUrl || null,
      isDemo: Boolean(pack.isDemo),
      createdAt: pack.createdAt,
      palette: pack.palette ?? 0,
      clipCount: clips.length,
      totalDuration: Math.round(totalDuration * 10) / 10,
      clipLength: pack.clipLength || null,
      format: pack.format || 'clips',
      iconUrl,
      authors: Array.isArray(pack.authors) ? pack.authors : [],
      readme: pack.readme || '',
      lineCount,
      characterCount: characters.length,
      characters,
      translations: Object.keys(pack.translations || {}),
      coverUrl: iconUrl || clips.find((c) => c.thumbUrl)?.thumbUrl || null,
      scenes: clips,
    };
  }

  listSummaries() {
    return [...this.packs.values()]
      .sort((a, b) => {
        if (Boolean(a.isDemo) !== Boolean(b.isDemo)) return a.isDemo ? -1 : 1;
        return (b.createdAt || 0) - (a.createdAt || 0);
      })
      .map((p) => this.packSummary(p));
  }
}

module.exports = { Library };
