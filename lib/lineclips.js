'use strict';

/* Вырезки из фильма для реплик пака озвучки.
   Каждая вырезка нарезается один раз и сохраняется в data/tmp/lineclips/<пак>/<реплика>.mp4,
   чтобы в студии проигрывать готовый файл, а не перематывать весь фильм. */

const fs = require('fs');
const path = require('path');
const { sliceVideo } = require('./media');

class LineClipStore {
  constructor(library) {
    this.library = library;
    this.dir = path.join(library.tmpDir, 'lineclips');
    this.pending = new Map();
  }

  fileFor(packId, lineId) {
    const safePack = String(packId).replace(/[^\w-]/g, '_');
    const safeLine = String(lineId).replace(/[^\w-]/g, '_');
    return path.join(this.dir, safePack, `${safeLine}.mp4`);
  }

  findLine(pack, lineId) {
    for (const clip of (pack && pack.clips) || []) {
      for (const line of clip.lines || []) {
        if (String(line.id) === String(lineId)) return { clip, line };
      }
    }
    return null;
  }

  /** Возвращает путь к готовой вырезке, при необходимости нарезая её из видео пака. */
  async ensure(packId, lineId) {
    const pack = this.library.getPack(String(packId));
    if (!pack) return null;
    const found = this.findLine(pack, lineId);
    if (!found) return null;
    const file = this.fileFor(packId, lineId);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 1000) return file;
    } catch (err) { /* пробуем нарезать заново */ }

    const key = `${packId}\n${lineId}`;
    if (this.pending.has(key)) return this.pending.get(key);

    const job = (async () => {
      const start = Math.max(0, Number(found.line.start) || 0);
      const end = Math.max(start + 0.2, Number(found.line.end) || start + 2);
      const source = path.join(this.library.packDir(pack.id), found.clip.file);
      if (!fs.existsSync(source)) return null;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmpOut = `${file}.part-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp4`;
      try {
        await sliceVideo({
          input: source,
          start,
          duration: end - start,
          output: tmpOut,
          hasAudio: true,
        });
        fs.renameSync(tmpOut, file);
        return file;
      } catch (err) {
        console.error('[lineclip]', err && err.message);
        return null;
      } finally {
        try { if (fs.existsSync(tmpOut)) fs.rmSync(tmpOut, { force: true }); } catch (err) { /* noop */ }
      }
    })().finally(() => this.pending.delete(key));

    this.pending.set(key, job);
    return job;
  }
}

module.exports = { LineClipStore };
