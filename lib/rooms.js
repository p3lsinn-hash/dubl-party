'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { buildTimeline, normalizeTrack, mixClip, mixDubClip, makeVerticalVideo, concatVideos } = require('./media');

const ROLE_TEMPLATES = [
  { index: 0, id: 'r0', name: 'Звезда', tag: 'Главный голос', desc: 'Ты в центре сюжета — говори уверенно и громко.', color: '#FF6B4A' },
  { index: 1, id: 'r1', name: 'Шторм', tag: 'Дерзкий напарник', desc: 'Подхватывай реплики и подливай масла в огонь.', color: '#3EE0C4' },
  { index: 2, id: 'r2', name: 'Комета', tag: 'Хаотичный гений', desc: 'Неожиданные мысли, странные акценты, чистый хаос.', color: '#FFD166' },
  { index: 3, id: 'r3', name: 'Эхо', tag: 'Загадочный рассказчик', desc: 'Комментируй происходящее с максимально серьёзным лицом.', color: '#9C7BFF' },
  { index: 4, id: 'r4', name: 'Искра', tag: 'Мотор сюжета', desc: 'Коротко, ярко и очень энергично.', color: '#B7EE5C' },
  { index: 5, id: 'r5', name: 'Тень', tag: 'Тихий возмутитель', desc: 'Твоя реплика всегда появляется неожиданно.', color: '#FF8FB1' },
];

const PLAYER_COLORS = ['#FF6B4A', '#3EE0C4', '#FFD166', '#9C7BFF', '#B7EE5C', '#FF8FB1', '#63B3FF', '#F59E0B'];
const MAX_PLAYERS = 6;
const RECORDING_TIMEOUT_MS = 20 * 60 * 1000; // запас времени на ручную запись, прослушивание и перезаписи
const DISCONNECT_GRACE_MS = 25000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Голосовые эффекты: цепочки ffmpeg-фильтров (применяются при сведении записи реплики).
const VOICE_EFFECT_FILTERS = {
  radio: 'highpass=f=350,lowpass=f=3200,volume=1.15',
  deep: 'asetrate=48000*0.82,aresample=48000,atempo=1.219512',
  chipmunk: 'asetrate=48000*1.32,aresample=48000,atempo=0.757576',
  robot: 'highpass=f=180,lowpass=f=5200,tremolo=f=32:d=0.7',
  echo: 'aecho=0.8:0.88:140:0.35',
  stadium: 'aecho=0.8:0.9:120|240:0.35|0.2',
};

function effectFilter(effect) {
  return VOICE_EFFECT_FILTERS[String(effect || '').toLowerCase()] || '';
}

class RoomError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RoomError';
  }
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

class RoomManager {
  constructor({ io, library, achievements = null }) {
    this.io = io;
    this.library = library;
    this.achievements = achievements;
    this.rooms = new Map();
    this.playerRooms = new Map(); // socket.id -> { code, playerId }
    this.silentLog = false;
  }

  // ---------------------------------------------------------------- helpers

  channel(room) {
    return `room:${room.code}`;
  }

  emitState(room) {
    if (!this.rooms.has(room.code)) return;
    this.io.to(this.channel(room)).emit('room:state', this.publicState(room));
  }

  rolesFor(count) {
    return ROLE_TEMPLATES.slice(0, Math.max(1, Math.min(ROLE_TEMPLATES.length, count))).map((r) => ({ ...r }));
  }

  isDubPack(pack) {
    return Boolean(pack && pack.format === 'dub' && Array.isArray(pack.characters) && pack.characters.length);
  }

  packRoles(pack) {
    const chars = pack && Array.isArray(pack.characters) ? pack.characters : [];
    return chars.map((c, i) => {
      const linesCount = Number(c.linesCount) || 0;
      return {
        index: i,
        id: c.id || `c${i}`,
        name: c.name || `Роль ${i + 1}`,
        color: c.color || PLAYER_COLORS[i % PLAYER_COLORS.length],
        tag: 'Персонаж пака',
        desc: `${linesCount} ${linesCount % 10 === 1 && linesCount % 100 !== 11 ? 'реплика' : (linesCount % 10 >= 2 && linesCount % 10 <= 4 && (linesCount % 100 < 10 || linesCount % 100 >= 20) ? 'реплики' : 'реплик')} в сцене — озвучь их в своём стиле.`,
        linesCount,
      };
    });
  }

  rolesForRoom(room) {
    const pack = room && room.packId ? this.library.getPack(room.packId) : null;
    if (this.isDubPack(pack)) return this.packRoles(pack);
    const count = room && room.game ? room.game.roleCount : (room ? room.config.roleCount : 3);
    return this.rolesFor(count);
  }

  resolveSubtitleLang(pack, raw) {
    const lang = String(raw || 'original');
    if (lang === 'original') return 'original';
    if (pack && pack.translations && pack.translations[lang]) return lang;
    return 'original';
  }

  buildDubTimeline(pack, scene, lang) {
    const translations = lang && lang !== 'original' && pack.translations && pack.translations[lang]
      ? pack.translations[lang]
      : null;
    const characters = Array.isArray(pack.characters) ? pack.characters : [];
    return (scene.lines || []).map((line, i) => {
      const roleIndex = Number.isInteger(line.roleIndex) ? line.roleIndex : 0;
      const role = characters[roleIndex] || null;
      const translated = translations && typeof translations[line.id] === 'string' ? translations[line.id] : '';
      return {
        index: i,
        id: line.id,
        roleIndex,
        roleId: (role && role.id) || line.roleId || `c${roleIndex}`,
        character: line.character || (role && role.name) || 'Роль',
        start: line.start,
        end: line.end,
        text: translated || line.text || '',
        caption: line.caption || '',
        translated: Boolean(translated && translated !== line.text),
        audioUrl: line.audio ? `/media/packs/${pack.id}/${line.audio}` : null,
        imageUrl: line.image ? `/media/packs/${pack.id}/${line.image}` : null,
        clipUrl: line.id ? `/media/lineclips/${encodeURIComponent(pack.id)}/${encodeURIComponent(line.id)}.mp4` : null,
      };
    });
  }

  sanitizeName(raw) {
    const name = String(raw || '').replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
    return name || 'Игрок';
  }

  sanitizeColor(raw, index = 0) {
    if (typeof raw === 'string' && /^#[0-9a-f]{6}$/i.test(raw)) return raw.toUpperCase();
    return PLAYER_COLORS[index % PLAYER_COLORS.length];
  }

  normalizeProfile(raw = {}, existingId = null) {
    return {
      id: existingId || crypto.randomUUID().replace(/-/g, '').slice(0, 12),
      name: this.sanitizeName(raw.name),
      color: this.sanitizeColor(raw.color, Math.floor(Math.random() * PLAYER_COLORS.length)),
    };
  }

  generateCode(solo = false) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      let code = '';
      for (let i = 0; i < 4; i += 1) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
      if (solo) code = `S-${code}`;
      if (!this.rooms.has(code)) return code;
    }
    return solo ? `S-${Date.now().toString(36).toUpperCase().slice(-4)}` : crypto.randomBytes(2).toString('hex').toUpperCase();
  }

  getContext(socket) {
    const ref = this.playerRooms.get(socket.id);
    if (!ref) throw new RoomError('Вы не находитесь в комнате.');
    const room = this.rooms.get(ref.code);
    if (!room) throw new RoomError('Комната уже закрыта.');
    const player = room.players.find((p) => p.id === ref.playerId);
    if (!player) throw new RoomError('Вы больше не в этой комнате.');
    return { room, player };
  }

  requireHost(room, player) {
    if (room.hostId !== player.id) throw new RoomError('Это действие доступно только хосту комнаты.');
  }

  currentScene(room) {
    const game = room.game;
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    if (!game || !pack) return null;
    const clipId = game.sceneIds[game.sceneIndex];
    const clip = pack.clips.find((c) => c.id === clipId);
    if (!clip) return null;
    return {
      ...clip,
      url: this.library.getClipUrl(pack.id, clip),
      thumbUrl: this.library.getThumbUrl(pack.id, clip),
    };
  }

  effectiveRoleCount(room) {
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    if (this.isDubPack(pack)) return pack.characters.length;
    if (room.mode === 'solo') return room.config.roleCount;
    return Math.min(MAX_PLAYERS, Math.max(room.players.length, room.config.roleCount));
  }

  buildUploadStatus(room) {
    const game = room.game;
    if (!game) return null;
    const items = game.expected.map((id) => {
      const player = room.players.find((p) => p.id === id);
      return {
        playerId: id,
        name: player ? player.name : 'Игрок',
        color: player ? player.color : '#ffffff',
        status: game.uploads[id] || 'waiting',
      };
    });
    return {
      sceneIndex: game.sceneIndex,
      total: items.length,
      done: items.filter((i) => i.status !== 'waiting').length,
      items,
    };
  }

  publicState(room) {
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    const summary = pack ? this.library.packSummary(pack) : null;
    const game = room.game;
    const scene = game ? this.currentScene(room) : null;
    const results = game ? game.results.filter(Boolean) : [];
    return {
      code: room.code,
      mode: room.mode,
      hostId: room.hostId,
      phase: room.phase,
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        connected: p.connected,
        spectator: Boolean(p.spectator),
        isHost: p.id === room.hostId,
      })),
      pack: summary,
      config: {
        roleCount: room.config.roleCount,
        keepOriginal: room.config.keepOriginal,
        sceneIds: room.config.sceneIds.slice(),
        subtitleLang: room.config.subtitleLang || 'original',
      },
      effectiveRoleCount: this.effectiveRoleCount(room),
      roles: game ? this.rolesForRoom(room) : [],
      assignments: game ? { ...game.assignments } : {},
      sceneIndex: game ? game.sceneIndex : 0,
      totalScenes: game ? game.sceneIds.length : 0,
      currentScene: scene ? {
        id: scene.id,
        title: scene.title,
        part: scene.part,
        parts: scene.parts,
        duration: scene.duration,
        url: scene.url,
        thumbUrl: scene.thumbUrl,
      } : null,
      results,
      uploadStatus: game && (room.phase === 'recording' || room.phase === 'mixing') ? this.buildUploadStatus(room) : null,
      lastError: game && game.lastError ? game.lastError : null,
      serverNow: Date.now(),
    };
  }

  attachSocket(socket, room, player) {
    player.socketId = socket.id;
    player.connected = true;
    socket.data.roomCode = room.code;
    socket.join(this.channel(room));
    this.playerRooms.set(socket.id, { code: room.code, playerId: player.id });
  }

  ensureHostConnected(room) {
    const current = room.players.find((p) => p.id === room.hostId);
    if (current && current.connected) return;
    const next = room.players.find((p) => p.connected) || room.players[0];
    room.hostId = next ? next.id : null;
  }

  cleanupRoomFiles(room) {
    if (room.mode === 'solo') {
      try { fs.rmSync(path.join(this.library.uploadsDir, room.code), { recursive: true, force: true }); } catch (err) { /* noop */ }
    }
  }

  destroyRoom(room, reason = 'closed') {
    if (!this.rooms.has(room.code)) return;
    this.rooms.delete(room.code);
    if (room.game && room.game.timer) {
      clearTimeout(room.game.timer);
      room.game.timer = null;
    }
    for (const timer of room.timers || []) clearTimeout(timer);
    room.timers = new Set();
    const channel = this.channel(room);
    this.io.to(channel).emit('room:closed', { code: room.code, reason });
    for (const p of room.players) {
      if (p.socketId) {
        this.playerRooms.delete(p.socketId);
        const s = this.io.sockets.sockets.get(p.socketId);
        if (s) s.leave(channel);
      }
    }
    this.io.in(channel).socketsLeave(channel);
    this.cleanupRoomFiles(room);
  }

  // ----------------------------------------------------------- membership

  leaveBySocket(socket) {
    const ref = this.playerRooms.get(socket.id);
    if (!ref) return;
    this.playerRooms.delete(socket.id);
    const room = this.rooms.get(ref.code);
    if (!room) return;
    socket.leave(this.channel(room));
    if (socket.data) socket.data.roomCode = null;
    if (room.mode === 'solo') {
      this.destroyRoom(room, 'left');
      return;
    }
    this.removePlayer(room, ref.playerId, 'left');
  }

  removePlayer(room, playerId, reason = 'left') {
    if (!this.rooms.has(room.code)) return;
    const index = room.players.findIndex((p) => p.id === playerId);
    if (index === -1) return;
    const [player] = room.players.splice(index, 1);

    if (player.socketId) {
      const s = this.io.sockets.sockets.get(player.socketId);
      this.playerRooms.delete(player.socketId);
      if (s) {
        s.leave(this.channel(room));
        if (s.data) s.data.roomCode = null;
      }
    }

    const game = room.game;
    if (game) {
      for (const roleId of Object.keys(game.assignments)) {
        if (game.assignments[roleId] === playerId) game.assignments[roleId] = null;
      }
      if (game.expected.includes(playerId) && game.uploads[playerId] === 'waiting') {
        game.uploads[playerId] = 'none';
        queueMicrotask(() => this.maybeFinalize(room));
      }
    }

    if (room.hostId === playerId) {
    const next = room.players.find((p) => p.connected && !p.spectator) || room.players.find((p) => p.connected) || room.players[0];
      room.hostId = next ? next.id : null;
    }

    if (!room.players.length) {
      this.destroyRoom(room, 'empty');
      return;
    }

    this.emitState(room);
    if (room.phase === 'recording' || room.phase === 'mixing') this.broadcastUploadProgress(room);
  }

  handleDisconnect(socket) {
    const ref = this.playerRooms.get(socket.id);
    if (!ref) return;
    this.playerRooms.delete(socket.id);
    const room = this.rooms.get(ref.code);
    if (!room) return;
    const player = room.players.find((p) => p.id === ref.playerId);
    if (!player) return;

    player.socketId = null;
    player.connected = false;

    if (room.mode === 'solo') {
      this.destroyRoom(room, 'disconnected');
      return;
    }

    if (room.phase === 'lobby') {
      if (room.hostId === player.id) {
        const next = room.players.find((p) => p.connected && p.id !== player.id);
        if (next) room.hostId = next.id;
      }
      this.emitState(room);
      const timer = setTimeout(() => {
        if (!this.rooms.has(room.code)) return;
        const current = room.players.find((p) => p.id === player.id);
        if (current && !current.connected) this.removePlayer(room, player.id, 'disconnected');
        const still = this.rooms.get(room.code);
        if (still && !still.players.some((p) => p.connected)) this.destroyRoom(still, 'empty');
      }, DISCONNECT_GRACE_MS);
      if (timer.unref) timer.unref();
      if (!room.timers) room.timers = new Set();
      room.timers.add(timer);
      return;
    }

    // Во время активной игры не ждём: игрок выбывает, его реплики достанутся тишине.
    this.removePlayer(room, player.id, 'disconnected');
  }

  createRoom(socket, payload) {
    const profile = this.normalizeProfile(payload);
    this.leaveBySocket(socket);
    const code = this.generateCode(false);
    const host = { ...profile, connected: true, socketId: socket.id };
    const room = {
      code,
      mode: 'multi',
      hostId: host.id,
      players: [host],
      phase: 'lobby',
      packId: null,
      config: { roleCount: 3, keepOriginal: true, sceneIds: [], subtitleLang: 'original' },
      game: null,
      createdAt: Date.now(),
      timers: new Set(),
    };
    this.rooms.set(code, room);
    this.attachSocket(socket, room, host);
    this.emitState(room);
    return { code, playerId: host.id, state: this.publicState(room) };
  }

  joinRoom(socket, payload) {
    const code = String(payload.code || '').trim().toUpperCase();
    const room = this.rooms.get(code);
    if (!room || room.mode !== 'multi') throw new RoomError('Комната не найдена. Проверьте код из 4 символов.');
    if (room.phase !== 'lobby') throw new RoomError('В этой комнате уже идёт игра. Дождитесь окончания или создайте свою.');
    const spectate = Boolean(payload.spectate);
    const activeCount = room.players.filter((p) => !p.spectator).length;
    if (!spectate && activeCount >= MAX_PLAYERS) throw new RoomError(`В лобби уже максимум игроков (${MAX_PLAYERS}).`);
    if (room.players.length >= MAX_PLAYERS + 12) throw new RoomError('В комнате уже слишком много зрителей.');

    const profile = this.normalizeProfile(payload);
    this.leaveBySocket(socket);

    const player = { ...profile, connected: true, socketId: socket.id, spectator: spectate };
    room.players.push(player);
    const playersNow = room.players.filter((p) => !p.spectator).length;
    if (!spectate && playersNow > room.config.roleCount) {
      room.config.roleCount = Math.min(MAX_PLAYERS, playersNow);
    }
    this.attachSocket(socket, room, player);
    this.ensureHostConnected(room);
    this.emitState(room);
    return { code, playerId: player.id, state: this.publicState(room) };
  }

  rejoinRoom(socket, payload) {
    const code = String(payload.code || '').trim().toUpperCase();
    const playerId = String(payload.playerId || '');
    const room = this.rooms.get(code);
    if (!room || room.mode !== 'multi') {
      // Комната исчезла (например, сервер перезапускался) — сообщаем вкладке, что лобби больше нет.
      socket.emit('room:closed', { code, reason: 'gone' });
      throw new RoomError('Комната больше не существует.');
    }
    if (room.phase !== 'lobby') {
      socket.emit('room:closed', { code, reason: 'started' });
      throw new RoomError('Игра уже началась — переподключиться можно только в лобби.');
    }
    const player = room.players.find((p) => p.id === playerId);
    if (!player || player.connected) {
      socket.emit('room:closed', { code, reason: 'lost' });
      throw new RoomError('Не удалось восстановить место в лобби.');
    }
    this.leaveBySocket(socket);
    if (typeof payload.name === 'string' && payload.name.trim()) player.name = this.sanitizeName(payload.name);
    if (typeof payload.color === 'string') player.color = this.sanitizeColor(payload.color);
    this.attachSocket(socket, room, player);
    this.ensureHostConnected(room);
    this.emitState(room);
    return { code, playerId: player.id, state: this.publicState(room) };
  }

  updateProfile(socket, payload) {
    const { room, player } = this.getContext(socket);
    if (payload.name != null) player.name = this.sanitizeName(payload.name);
    if (payload.color != null) player.color = this.sanitizeColor(payload.color);
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  // ----------------------------------------------------------- lobby config

  setPack(socket, payload) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'lobby') throw new RoomError('Пак можно выбрать только в лобби.');
    const pack = this.library.getPack(String(payload.packId || ''));
    if (!pack) throw new RoomError('Пак не найден в библиотеке.');
    room.packId = pack.id;
    room.config.sceneIds = pack.clips.map((c) => c.id);
    room.config.subtitleLang = 'original';
    if (this.isDubPack(pack)) {
      room.config.roleCount = pack.characters.length;
      room.config.keepOriginal = true;
    }
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  setConfig(socket, payload) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'lobby') throw new RoomError('Настройки можно менять только в лобби.');
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    const packIsDub = this.isDubPack(pack);
    if (payload.roleCount != null && !packIsDub) {
      const n = Math.round(Number(payload.roleCount));
      if (Number.isFinite(n)) room.config.roleCount = Math.max(1, Math.min(MAX_PLAYERS, n));
    }
    if (payload.keepOriginal != null && !packIsDub) room.config.keepOriginal = Boolean(payload.keepOriginal);
    if (payload.subtitleLang != null) {
      const lang = String(payload.subtitleLang || 'original');
      if (lang !== 'original') {
        if (!pack) throw new RoomError('Сначала выберите пак.');
        if (!pack.translations || !pack.translations[lang]) {
          throw new RoomError('Перевод на этот язык ещё не готов. Подождите или выберите другой язык.');
        }
      }
      room.config.subtitleLang = lang;
    }
    if (Array.isArray(payload.sceneIds)) {
      const valid = pack ? new Set(pack.clips.map((c) => c.id)) : null;
      const ids = [...new Set(payload.sceneIds.map(String))].filter((id) => !valid || valid.has(id));
      if (pack && ids.length === 0) throw new RoomError('Выберите хотя бы одну сцену.');
      room.config.sceneIds = ids;
    }
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  startGame(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'lobby') throw new RoomError('Игра уже запущена.');
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    if (!pack) throw new RoomError('Сначала выберите пак или импортируйте видео.');

    // Отключившихся в лобби не берём в игру.
    room.players = room.players.filter((p) => p.connected);
    if (!room.players.length) throw new RoomError('В лобби нет игроков.');
    this.ensureHostConnected(room);

    const validIds = new Set(pack.clips.map((c) => c.id));
    const sceneIds = room.config.sceneIds.filter((id) => validIds.has(id));
    if (!sceneIds.length) {
      room.config.sceneIds = pack.clips.map((c) => c.id);
    }
    const selectedIds = (sceneIds.length ? sceneIds : pack.clips.map((c) => c.id));

    const activePlayers = room.players.filter((p) => !p.spectator);
    const packIsDub = this.isDubPack(pack);
    const roles = packIsDub ? this.packRoles(pack) : this.rolesFor(
      room.mode === 'solo'
        ? Math.max(1, Math.min(MAX_PLAYERS, room.config.roleCount))
        : Math.min(MAX_PLAYERS, Math.max(activePlayers.length, room.config.roleCount)),
    );
    const roleCount = roles.length;
    const assignments = {};
    for (const r of roles) assignments[r.id] = null;

    room.game = {
      roleCount,
      assignments,
      sceneIds: selectedIds,
      sceneIndex: 0,
      results: [],
      expected: [],
      uploads: {},
      tracks: {},
      sceneLines: [],
      sceneToken: null,
      timer: null,
      mixing: false,
      lastError: null,
    };
    room.phase = 'roles';
    if (room.mode === 'solo' || room.players.length === 1) {
      this.fillRolesInternal(room);
    }
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  // ---------------------------------------------------------------- roles

  fillRolesInternal(room) {
    const game = room.game;
    if (!game) return;
    const players = room.players.filter((p) => p.connected && !p.spectator);
    if (!players.length) return;
    const roles = this.rolesForRoom(room);
    const counts = new Map(players.map((p) => [p.id, 0]));
    for (const role of roles) {
      if (game.assignments[role.id]) {
        counts.set(game.assignments[role.id], (counts.get(game.assignments[role.id]) || 0) + 1);
      }
    }
    for (const role of roles) {
      if (game.assignments[role.id]) continue;
      if (room.mode === 'solo' || players.length === 1) {
        game.assignments[role.id] = players[0].id;
        counts.set(players[0].id, (counts.get(players[0].id) || 0) + 1);
        continue;
      }
      let best = players[0];
      for (const p of players) {
        if ((counts.get(p.id) || 0) < (counts.get(best.id) || 0)) best = p;
      }
      game.assignments[role.id] = best.id;
      counts.set(best.id, (counts.get(best.id) || 0) + 1);
    }
  }

  claimRole(socket, payload) {
    const { room, player } = this.getContext(socket);
    if (room.phase !== 'roles' || !room.game) throw new RoomError('Сейчас нельзя выбрать роль.');
    if (room.mode === 'solo') throw new RoomError('В Solo Play все роли уже твои.');
    if (player.spectator) throw new RoomError('Зрители не выбирают роли — смотри и болей за игроков.');
    const roleId = String(payload.roleId || '');
    if (!(roleId in room.game.assignments)) throw new RoomError('Такой роли нет.');
    const current = room.game.assignments[roleId];
    if (current === player.id) {
      room.game.assignments[roleId] = null;
    } else if (current) {
      const owner = room.players.find((p) => p.id === current);
      throw new RoomError(`Роль уже занял${owner && owner.name ? ` ${owner.name}` : ' другой игрок'}. Возьми свободную или попроси хоста перемешать роли.`);
    } else {
      room.game.assignments[roleId] = player.id;
    }
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  fillRoles(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'roles' || !room.game) throw new RoomError('Сейчас нельзя распределить роли.');
    if (room.mode === 'solo') throw new RoomError('В Solo Play все роли уже у тебя.');
    this.fillRolesInternal(room);
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  shuffleRoles(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'roles' || !room.game) throw new RoomError('Сейчас нельзя перемешать роли.');
    const players = shuffle(room.players.filter((p) => p.connected && !p.spectator));
    if (!players.length) return { state: this.publicState(room) };
    const roleIds = shuffle(this.rolesForRoom(room).map((r) => r.id));
    for (const roleId of Object.keys(room.game.assignments)) room.game.assignments[roleId] = null;
    roleIds.forEach((roleId, i) => {
      room.game.assignments[roleId] = players[i % players.length].id;
    });
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  // ------------------------------------------------------------- scenes

  emitSceneCountdown(room, token) {
    const game = room.game;
    const scene = this.currentScene(room);
    if (!game || !scene) return;
    const pack = room.packId ? this.library.getPack(room.packId) : null;
    const roles = this.rolesForRoom(room).map((r) => ({
      ...r,
      lines: game.sceneLines
        .filter((l) => l.roleIndex === r.index)
        .map((l) => ({ start: l.start, end: l.end, text: l.text || '' })),
    }));
    const payload = {
      token,
      startInMs: 0,
      index: game.sceneIndex,
      total: game.sceneIds.length,
      format: pack && pack.format === 'dub' ? 'dub' : 'clips',
      lineMode: pack && pack.format === 'dub' && game.mode === 'dub' ? 'lines' : 'scene',
      scene: {
        id: scene.id,
        title: scene.title,
        part: scene.part,
        parts: scene.parts,
        duration: scene.duration,
        url: scene.url,
        thumbUrl: scene.thumbUrl || null,
        lineCount: game.sceneLines.length,
      },
      roles,
      timeline: game.sceneLines,
      keepOriginal: Boolean(room.config.keepOriginal),
      subtitleLang: room.config.subtitleLang || 'original',
      mode: room.mode,
    };
    this.io.to(this.channel(room)).emit('scene:countdown', payload);
  }

  clearGameTimer(room) {
    if (room.game && room.game.timer) {
      clearTimeout(room.game.timer);
      room.game.timer = null;
    }
  }

  startScene(room) {
    const game = room.game;
    const scene = this.currentScene(room);
    if (!game || !scene) throw new RoomError('Не удалось найти сцену для озвучки.');
    this.fillRolesInternal(room);

    const pack = room.packId ? this.library.getPack(room.packId) : null;
    const isDubPackScene = Boolean(pack && pack.format === 'dub' && Array.isArray(scene.lines) && scene.lines.length);
    game.mode = isDubPackScene ? 'dub' : 'scene';
    if (isDubPackScene) {
      game.sceneLines = this.buildDubTimeline(pack, scene, room.config.subtitleLang || 'original');
    } else {
      game.sceneLines = buildTimeline(scene.phrases, scene.duration, game.roleCount);
    }
    game.expected = room.players.filter((p) => p.connected && !p.spectator).map((p) => p.id);
    if (!game.expected.length) throw new RoomError('В комнате нет подключённых игроков.');
    game.uploads = {};
    for (const id of game.expected) game.uploads[id] = 'waiting';
    game.tracks = {};
    game.dubTakes = {};
    game.dubShifts = {};
    game.dubScores = {};
    game.dubEffects = {};
    game.dubFinished = {};
    game.dubSkipped = {};
    game.mixing = false;
    game.lastError = null;
    game.sceneToken = crypto.randomUUID();
    game.sceneStartedAt = Date.now();
    game.results[game.sceneIndex] = null;

    room.phase = 'recording';
    this.clearGameTimer(room);
    const token = game.sceneToken;
    const deadline = RECORDING_TIMEOUT_MS;
    game.timer = setTimeout(() => this.forceFinalize(room.code, token), deadline);
    if (game.timer.unref) game.timer.unref();

    this.emitState(room);
    this.emitSceneCountdown(room, token);
    return { state: this.publicState(room) };
  }

  beginScene(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'roles' || !room.game) throw new RoomError('Сейчас нельзя начать озвучку.');
    return this.startScene(room);
  }

  nextScene(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'result' || !room.game) throw new RoomError('Сейчас нельзя перейти к следующей сцене.');
    const game = room.game;
    if (game.sceneIndex + 1 < game.sceneIds.length) {
      game.sceneIndex += 1;
      return this.startScene(room);
    }
    room.phase = 'finished';
    this.clearGameTimer(room);
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  retryScene(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'result' || !room.game) throw new RoomError('Сейчас нельзя переозвучить сцену.');
    return this.startScene(room);
  }

  returnToLobby(socket) {
    const { room, player } = this.getContext(socket);
    this.requireHost(room, player);
    if (room.phase !== 'finished') throw new RoomError('Игра ещё не завершена.');
    if (room.mode !== 'multi') throw new RoomError('Для Solo Play просто начни новый дубль.');
    this.clearGameTimer(room);
    room.players = room.players.filter((p) => p.connected);
    if (!room.players.length) {
      this.destroyRoom(room, 'empty');
      return { state: null };
    }
    this.ensureHostConnected(room);
    room.game = null;
    room.phase = 'lobby';
    this.emitState(room);
    return { state: this.publicState(room) };
  }

  endGameToLobbyInternal(room) {
    this.clearGameTimer(room);
    room.players = room.players.filter((p) => p.connected);
    if (!room.players.length) {
      this.destroyRoom(room, 'empty');
      return false;
    }
    this.ensureHostConnected(room);
    room.game = null;
    room.phase = 'lobby';
    this.emitState(room);
    return true;
  }

  // ----------------------------------------------------------- recording

  broadcastUploadProgress(room) {
    const game = room.game;
    if (!game) return;
    const status = this.buildUploadStatus(room);
    if (!status) return;
    this.io.to(this.channel(room)).emit('scene:uploadProgress', status);
  }

  markNoTrack(socket, payload = {}) {
    const ref = this.playerRooms.get(socket.id);
    if (!ref) return;
    const room = this.rooms.get(ref.code);
    if (!room || !room.game) return;
    const game = room.game;
    if (room.phase !== 'recording') return;
    if (payload.token && payload.token !== game.sceneToken) return;
    if (!game.expected.includes(ref.playerId)) return;
    if (game.uploads[ref.playerId] !== 'waiting') return;
    game.uploads[ref.playerId] = 'none';
    this.broadcastUploadProgress(room);
    this.maybeFinalize(room);
  }

  handleTrackUpload(code, sceneIndex, playerId, filePath, size) {
    const room = this.rooms.get(code);
    if (!room) throw new RoomError('Комната не найдена.');
    const game = room.game;
    if (!game) throw new RoomError('Сцена ещё не готова.');
    if (room.phase !== 'recording') throw new RoomError('Запись этой сцены уже завершена.');
    if (game.sceneIndex !== Number(sceneIndex)) throw new RoomError('Это уже другая сцена.');
    if (!game.expected.includes(playerId)) throw new RoomError('Игрок не участвует в этой сцене.');
    if (game.uploads[playerId] !== 'waiting') throw new RoomError('Голос этого игрока уже получен.');
    if (!size || size < 400) throw new RoomError('Запись получилась слишком короткой.');
    if (!fs.existsSync(filePath)) throw new RoomError('Файл записи не найден.');

    const destDir = path.join(this.library.uploadsDir, room.code, `scene-${game.sceneIndex + 1}`);
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, `${playerId}.webm`);
    try {
      fs.renameSync(filePath, dest);
    } catch (err) {
      fs.copyFileSync(filePath, dest);
      try { fs.unlinkSync(filePath); } catch (e) { /* noop */ }
    }
    game.uploads[playerId] = 'done';
    game.tracks[playerId] = dest;
    this.broadcastUploadProgress(room);
    this.maybeFinalize(room);
    return { ok: true };
  }

  /** Приём дубля одной реплики (пак озвучки, запись по репликам).
   * shiftMs — сдвиг записи, matchScore — оценка совпадения (0–100), effect — голосовой эффект. */
  handleDubTakeUpload(code, lineId, playerId, filePath, size, shiftMs = 0, matchScore = null, effect = 'none') {
    const room = this.rooms.get(code);
    if (!room) throw new RoomError('Комната не найдена.');
    const game = room.game;
    if (!game) throw new RoomError('Сцена ещё не готова.');
    if (room.phase !== 'recording') throw new RoomError('Запись уже завершена.');
    if (game.mode !== 'dub') throw new RoomError('Этот пак записывается не по репликам.');
    if (!game.expected.includes(playerId)) throw new RoomError('Игрок не участвует в этой сцене.');
    if (game.dubFinished && game.dubFinished[playerId]) throw new RoomError('Ты уже завершил озвучку своих реплик.');
    const line = game.sceneLines.find((l) => l.id === String(lineId));
    if (!line) throw new RoomError('Такая реплика не найдена.');
    const owner = game.assignments ? game.assignments[line.roleId] : null;
    if (owner !== playerId) throw new RoomError('Эта реплика принадлежит другому персонажу.');
    if (!size || size < 400) throw new RoomError('Запись получилась слишком короткой.');
    if (!fs.existsSync(filePath)) throw new RoomError('Файл записи не найден.');

    const destDir = path.join(this.library.uploadsDir, room.code, `dub-${game.sceneIndex + 1}`, playerId);
    fs.mkdirSync(destDir, { recursive: true });
    const safeId = String(line.id).replace(/[^\w-]/g, '_');
    const dest = path.join(destDir, `${safeId}.webm`);
    try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch (err) { /* noop */ }
    try {
      fs.renameSync(filePath, dest);
    } catch (err) {
      fs.copyFileSync(filePath, dest);
      try { fs.unlinkSync(filePath); } catch (e) { /* noop */ }
    }
    if (!game.dubTakes) game.dubTakes = {};
    if (!game.dubTakes[playerId]) game.dubTakes[playerId] = {};
    game.dubTakes[playerId][line.id] = dest;
    if (!game.dubShifts) game.dubShifts = {};
    if (!game.dubShifts[playerId]) game.dubShifts[playerId] = {};
    const shift = Math.max(-1500, Math.min(1500, Math.round(Number(shiftMs) || 0)));
    game.dubShifts[playerId][line.id] = shift;

    const eff = VOICE_EFFECT_FILTERS[String(effect || '').toLowerCase()] ? String(effect).toLowerCase() : 'none';
    if (!game.dubEffects) game.dubEffects = {};
    if (!game.dubEffects[playerId]) game.dubEffects[playerId] = {};
    game.dubEffects[playerId][line.id] = eff;

    let score = null;
    if (matchScore !== null && matchScore !== undefined && String(matchScore).trim() !== '') {
      const n = Math.round(Number(matchScore));
      if (Number.isFinite(n)) score = Math.max(0, Math.min(100, n));
    }
    if (score !== null) {
      if (!game.dubScores) game.dubScores = {};
      if (!game.dubScores[playerId]) game.dubScores[playerId] = {};
      game.dubScores[playerId][line.id] = score;
    }

    const player = room.players.find((p) => p.id === playerId);
    if (player && this.achievements) {
      const linesCount = this.achievements.bump(player.name, 'lines', 1);
      if (linesCount >= 1) this.awardToPlayer(room, playerId, 'first_take');
      if (linesCount >= 10) this.awardToPlayer(room, playerId, 'ten_lines');
      if (linesCount >= 50) this.awardToPlayer(room, playerId, 'fifty_lines');
      if (shift !== 0) this.awardToPlayer(room, playerId, 'tuner');
      if (score !== null && score >= 90) this.awardToPlayer(room, playerId, 'sniper');
      if (score === 100) this.awardToPlayer(room, playerId, 'perfect');
    }
    return { ok: true, lineId: line.id, shiftMs: shift, matchScore: score, effect: eff };
  }

  /** Игрок закончил записывать свои реплики (или пропустил их) — можно сводить, когда закончат все. */
  finishDub(socket, payload = {}) {
    const { room, player } = this.getContext(socket);
    const game = room.game;
    if (!game) throw new RoomError('Игра ещё не начата.');
    if (room.phase !== 'recording' || game.mode !== 'dub') throw new RoomError('Сейчас не идёт запись по репликам.');
    if (payload.token && payload.token !== game.sceneToken) throw new RoomError('Эта запись уже устарела.');
    if (!game.expected.includes(player.id)) throw new RoomError('Ты не участвуешь в этой сцене.');
    if (game.dubFinished && game.dubFinished[player.id]) return { state: this.publicState(room) };
    game.dubFinished = game.dubFinished || {};
    game.dubFinished[player.id] = true;
    const takes = game.dubTakes && game.dubTakes[player.id] ? Object.values(game.dubTakes[player.id]).filter((p) => p && fs.existsSync(p)) : [];
    game.uploads[player.id] = takes.length ? 'done' : 'none';
    this.broadcastUploadProgress(room);
    this.maybeFinalize(room);
    return { state: this.publicState(room) };
  }

  forceFinalize(code, token) {
    const room = this.rooms.get(code);
    if (!room || !room.game || room.phase !== 'recording' || room.game.sceneToken !== token) return;
    const game = room.game;
    for (const id of game.expected) {
      if (game.uploads[id] === 'waiting') game.uploads[id] = 'none';
    }
    this.broadcastUploadProgress(room);
    this.maybeFinalize(room);
  }

  maybeFinalize(room) {
    if (!this.rooms.has(room.code)) return;
    const game = room.game;
    if (!game || room.phase !== 'recording' || game.mixing) return;
    const allDone = game.expected.every((id) => game.uploads[id] && game.uploads[id] !== 'waiting');
    if (!allDone) return;
    const token = game.sceneToken;
    this.finalizeScene(room, token).catch((err) => {
      console.error('[finalize]', err);
    });
  }

  async finalizeScene(room, token) {
    const game = room.game;
    if (!this.rooms.has(room.code) || !game || game.sceneToken !== token || game.mixing || room.phase !== 'recording') return;
    if (game.mode === 'dub') {
      const dubScene = this.currentScene(room);
      const dubPack = this.library.getPack(room.packId);
      if (dubScene && dubPack && Array.isArray(dubScene.lines) && dubScene.lines.length) {
        return this.finalizeDubScene(room, token, dubScene, dubPack);
      }
    }
    game.mixing = true;
    this.clearGameTimer(room);

    const scene = this.currentScene(room);
    const pack = this.library.getPack(room.packId);
    if (!scene || !pack) {
      game.mixing = false;
      throw new Error('Сцена или пак пропали во время сведения');
    }

    room.phase = 'mixing';
    const activeIds = game.expected.filter((id) => game.uploads[id] === 'done' && game.tracks[id] && fs.existsSync(game.tracks[id]));
    this.emitState(room);
    this.io.to(this.channel(room)).emit('scene:mixing', {
      index: game.sceneIndex,
      uploaded: activeIds.length,
      total: game.expected.length,
    });

    const attemptDirName = `mix-${game.sceneIndex + 1}-${Date.now()}`;
    const workDir = path.join(this.library.uploadsDir, room.code, attemptDirName);
    const trackDir = path.join(this.library.uploadsDir, room.code, `scene-${game.sceneIndex + 1}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      const wavs = [];
      const mixedBy = [];
      for (const id of activeIds) {
        if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;
        const wav = path.join(workDir, `${id}.wav`);
        const ok = await normalizeTrack(game.tracks[id], wav, scene.duration);
        if (ok) {
          wavs.push(wav);
          const p = room.players.find((x) => x.id === id);
          mixedBy.push(p ? p.name : 'Игрок');
        }
      }
      if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;

      const outDir = path.join(this.library.resultsDir, room.code);
      fs.mkdirSync(outDir, { recursive: true });
      const fileName = `scene-${game.sceneIndex + 1}.mp4`;
      const outPath = path.join(outDir, fileName);
      const clipPath = path.join(this.library.packDir(pack.id), scene.file);

      let mixError = null;
      try {
        const packIsDub = pack.format === 'dub' && Array.isArray(scene.lines) && scene.lines.length > 0;
        if (packIsDub) {
          if (!activeIds.length) {
            // Никто не записал голос — оставляем оригинальный ролик с его звуком.
            await mixClip({
              clipPath,
              trackPaths: [],
              duration: scene.duration,
              outputPath: outPath,
              keepOriginal: true,
            });
          } else {
            const activeSet = new Set(activeIds);
            const originalLines = [];
            for (const line of scene.lines) {
              const roleId = line.roleId || (pack.characters && pack.characters[line.roleIndex] ? pack.characters[line.roleIndex].id : null);
              const ownerId = roleId && game.assignments ? game.assignments[roleId] : null;
              if (ownerId && activeSet.has(ownerId)) continue; // реплика уже озвучена дорожкой игрока
              if (!line.audio) continue;
              const lineAudioPath = path.join(this.library.packDir(pack.id), line.audio);
              if (fs.existsSync(lineAudioPath)) originalLines.push({ path: lineAudioPath, start: line.start });
            }
            const backingPath = scene.backingTrack ? path.join(this.library.packDir(pack.id), scene.backingTrack) : null;
            await mixDubClip({
              clipPath,
              backingPath: backingPath && fs.existsSync(backingPath) ? backingPath : null,
              trackPaths: wavs,
              originalLines,
              duration: scene.duration,
              outputPath: outPath,
            });
          }
        } else {
          await mixClip({
            clipPath,
            trackPaths: wavs,
            duration: scene.duration,
            outputPath: outPath,
            keepOriginal: Boolean(room.config.keepOriginal),
          });
        }
      } catch (err) {
        mixError = err;
        console.error('[mix]', err.message);
      }
      if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;

      if (mixError) {
        game.mixing = false;
        game.lastError = 'Не удалось свести звук. Попробуйте переозвучить сцену.';
        room.phase = 'result';
        this.emitState(room);
        this.io.to(this.channel(room)).emit('scene:error', { index: game.sceneIndex, message: game.lastError });
        return;
      }

      const result = {
        index: game.sceneIndex,
        sceneIndex: game.sceneIndex,
        part: scene.part,
        parts: scene.parts,
        title: scene.title,
        sceneId: scene.id,
        fileName,
        url: `/media/results/${room.code}/${fileName}?v=${Date.now()}`,
        tracksCount: mixedBy.length,
        totalPlayers: game.expected.length,
        mixedBy,
        matchScores: [],
        votes: {},
        createdAt: Date.now(),
        duration: scene.duration,
      };
      game.results[game.sceneIndex] = result;
      this.awardForScene(room, game.expected);
      game.mixing = false;
      game.lastError = null;
      room.phase = 'result';
      this.emitState(room);
      this.io.to(this.channel(room)).emit('scene:result', {
        ...result,
        isLast: game.sceneIndex >= game.sceneIds.length - 1,
      });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
      try { fs.rmSync(trackDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
    }
  }

  /** Сведение пака озвучки, записанного по репликам: каждая реплика ставится на своё место в фильме. */
  async finalizeDubScene(room, token, scene, pack) {
    const game = room.game;
    if (!this.rooms.has(room.code) || !game || game.sceneToken !== token || game.mixing || room.phase !== 'recording') return;
    game.mixing = true;
    this.clearGameTimer(room);

    room.phase = 'mixing';
    const finishedIds = game.expected.filter((id) => game.uploads[id] && game.uploads[id] !== 'waiting');
    this.emitState(room);
    this.io.to(this.channel(room)).emit('scene:mixing', {
      index: game.sceneIndex,
      uploaded: finishedIds.length,
      total: game.expected.length,
      lineMode: 'lines',
    });

    const sceneDirIndex = game.sceneIndex + 1;
    const attemptDirName = `mix-${sceneDirIndex}-${Date.now()}`;
    const workDir = path.join(this.library.uploadsDir, room.code, attemptDirName);
    const dubDir = path.join(this.library.uploadsDir, room.code, `dub-${sceneDirIndex}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      const positionedTracks = [];
      const originalLines = [];
      const mixedBySet = new Set();
      const rawById = new Map((scene.lines || []).map((l) => [l.id, l]));
      const packDir = this.library.packDir(pack.id);
      const takePlayers = Object.keys(game.dubTakes || {});
      const scoresByPlayer = new Map();

      for (const line of game.sceneLines) {
        if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;
        const rawLine = rawById.get(line.id) || null;
        const start = Math.max(0, Number(rawLine ? rawLine.start : line.start) || 0);
        let takePath = null;
        let takerId = null;
        for (const pid of takePlayers) {
          const t = game.dubTakes[pid] && game.dubTakes[pid][line.id];
          if (t && fs.existsSync(t)) { takePath = t; takerId = pid; break; }
        }
        if (takePath) {
          const safeName = String(line.id).replace(/[^\w-]/g, '_');
          const wav = path.join(workDir, `${safeName}.wav`);
          const lineDur = Math.max(0.5, (Number(line.end) - Number(line.start)) || 1);
          const effect = (game.dubEffects && takerId && game.dubEffects[takerId] && game.dubEffects[takerId][line.id]) || 'none';
          const ok = await normalizeTrack(takePath, wav, lineDur + 0.8, effectFilter(effect));
          if (ok) {
            const shiftMs = Number(
              game.dubShifts && takerId && game.dubShifts[takerId] && game.dubShifts[takerId][line.id]
            ) || 0;
            positionedTracks.push({ path: wav, start: Math.max(0, start + shiftMs / 1000) });
            if (takerId) {
              const p = room.players.find((x) => x.id === takerId);
              mixedBySet.add(p ? p.name : 'Игрок');
              const score = Number(game.dubScores && takerId && game.dubScores[takerId] && game.dubScores[takerId][line.id]);
              if (Number.isFinite(score)) {
                const arr = scoresByPlayer.get(takerId) || [];
                arr.push({ id: line.id, text: line.text || '', character: line.character || '', score });
                scoresByPlayer.set(takerId, arr);
              }
            }
            continue;
          }
        }
        if (rawLine && rawLine.audio) {
          const origPath = path.join(packDir, rawLine.audio);
          if (fs.existsSync(origPath)) originalLines.push({ path: origPath, start });
        }
      }
      if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;

      const outDir = path.join(this.library.resultsDir, room.code);
      fs.mkdirSync(outDir, { recursive: true });
      const fileName = `scene-${sceneDirIndex}.mp4`;
      const outPath = path.join(outDir, fileName);
      const clipPath = path.join(packDir, scene.file);

      let mixError = null;
      try {
        if (!positionedTracks.length) {
          await mixClip({ clipPath, trackPaths: [], duration: scene.duration, outputPath: outPath, keepOriginal: true });
        } else {
          const backingPath = scene.backingTrack ? path.join(packDir, scene.backingTrack) : null;
          await mixDubClip({
            clipPath,
            backingPath: backingPath && fs.existsSync(backingPath) ? backingPath : null,
            tracks: positionedTracks,
            originalLines,
            duration: scene.duration,
            outputPath: outPath,
          });
        }
      } catch (err) {
        mixError = err;
        console.error('[mix dub]', err.message);
      }
      if (!this.rooms.has(room.code) || room.game !== game || game.sceneToken !== token) return;

      if (mixError) {
        game.mixing = false;
        game.lastError = 'Не удалось свести звук. Попробуйте переозвучить сцену.';
        room.phase = 'result';
        this.emitState(room);
        this.io.to(this.channel(room)).emit('scene:error', { index: game.sceneIndex, message: game.lastError });
        return;
      }

      const mixedBy = [...mixedBySet];
      const matchScores = [...scoresByPlayer.entries()].map(([pid, lines]) => {
        const p = room.players.find((x) => x.id === pid);
        const avg = Math.round(lines.reduce((s, l) => s + l.score, 0) / lines.length);
        return { playerId: pid, playerName: p ? p.name : 'Игрок', score: avg, lines };
      }).sort((a, b) => b.score - a.score);
      const result = {
        index: game.sceneIndex,
        sceneIndex: game.sceneIndex,
        part: scene.part,
        parts: scene.parts,
        title: scene.title,
        sceneId: scene.id,
        fileName,
        url: `/media/results/${room.code}/${fileName}?v=${Date.now()}`,
        tracksCount: mixedBy.length,
        totalPlayers: game.expected.length,
        mixedBy,
        matchScores,
        votes: {},
        createdAt: Date.now(),
        duration: scene.duration,
        lineMode: 'lines',
      };
      game.results[game.sceneIndex] = result;
      this.awardForScene(room, game.expected);
      game.mixing = false;
      game.lastError = null;
      room.phase = 'result';
      this.emitState(room);
      this.io.to(this.channel(room)).emit('scene:result', {
        ...result,
        isLast: game.sceneIndex >= game.sceneIds.length - 1,
      });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
      try { fs.rmSync(dubDir, { recursive: true, force: true }); } catch (err) { /* noop */ }
    }
  }

  // --------------------------------------------------------------- solo

  soloStart(socket, payload) {
    const pack = this.library.getPack(String(payload.packId || ''));
    if (!pack) throw new RoomError('Пак не найден. Выберите другой или импортируйте видео.');
    const validIds = new Set(pack.clips.map((c) => c.id));
    let sceneIds = Array.isArray(payload.sceneIds) ? [...new Set(payload.sceneIds.map(String))].filter((id) => validIds.has(id)) : [];
    if (!sceneIds.length) sceneIds = pack.clips.map((c) => c.id);
    const rawRoleCount = Math.round(Number(payload.roleCount));
    const requestedRoleCount = Number.isFinite(rawRoleCount) ? Math.max(1, Math.min(MAX_PLAYERS, rawRoleCount)) : 3;
    const packIsDub = this.isDubPack(pack);
    const roles = packIsDub ? this.packRoles(pack) : this.rolesFor(requestedRoleCount);
    const roleCount = roles.length;
    const keepOriginal = packIsDub ? true : (payload.keepOriginal == null ? true : Boolean(payload.keepOriginal));
    const subtitleLang = this.resolveSubtitleLang(pack, payload.subtitleLang);
    const profile = this.normalizeProfile(payload);

    this.leaveBySocket(socket);
    const code = this.generateCode(true);
    const player = { ...profile, connected: true, socketId: socket.id };
    const assignments = {};
    for (const r of roles) assignments[r.id] = player.id;

    const room = {
      code,
      mode: 'solo',
      hostId: player.id,
      players: [player],
      phase: 'roles',
      packId: pack.id,
      config: { roleCount, keepOriginal, sceneIds, subtitleLang },
      game: {
        roleCount,
        assignments,
        sceneIds,
        sceneIndex: 0,
        results: [],
        expected: [],
        uploads: {},
        tracks: {},
        sceneLines: [],
        sceneToken: null,
        timer: null,
        mixing: false,
        lastError: null,
      },
      createdAt: Date.now(),
      timers: new Set(),
    };
    this.rooms.set(code, room);
    this.attachSocket(socket, room, player);
    this.emitState(room);
    return { code, playerId: player.id, state: this.publicState(room) };
  }

  // ------------------------------------------------ достижения, голоса, реакции

  awardToPlayer(room, playerId, achievementId) {
    if (!this.achievements) return null;
    const player = room.players.find((p) => p.id === playerId);
    if (!player || !player.name) return null;
    const def = this.achievements.award(player.name, achievementId);
    if (!def) return null;
    this.io.to(this.channel(room)).emit('achievement:unlocked', {
      playerId,
      playerName: player.name,
      achievement: def,
    });
    return def;
  }

  awardForScene(room, playerIds) {
    if (!this.achievements) return;
    const unique = [...new Set(playerIds || [])];
    for (const pid of unique) {
      const player = room.players.find((p) => p.id === pid);
      if (!player) continue;
      const scenes = this.achievements.bump(player.name, 'scenes', 1);
      if (scenes >= 1) this.awardToPlayer(room, pid, 'first_scene');
      if (room.mode === 'solo') this.awardToPlayer(room, pid, 'solo_star');
      else if (room.players.filter((p) => !p.spectator && p.connected).length >= 2) this.awardToPlayer(room, pid, 'duet');
    }
  }

  currentResult(room) {
    const game = room && room.game;
    if (!game) return null;
    return game.results && game.results[game.sceneIndex] ? game.results[game.sceneIndex] : null;
  }

  tallyVotes(result) {
    const tally = {};
    const votes = (result && result.votes) || {};
    for (const targetId of Object.values(votes)) {
      if (targetId) tally[targetId] = (tally[targetId] || 0) + 1;
    }
    return tally;
  }

  emitVotes(room, result) {
    this.io.to(this.channel(room)).emit('scene:votes', {
      index: result.index,
      votes: { ...(result.votes || {}) },
      tally: this.tallyVotes(result),
    });
  }

  voteResult(socket, payload = {}) {
    const { room, player } = this.getContext(socket);
    if (!room.game) throw new RoomError('Сейчас не идёт игра.');
    if (room.phase !== 'result') throw new RoomError('Голосовать можно на премьере сцены.');
    if (room.mode === 'solo') throw new RoomError('В Solo Play голосовать не за кого.');
    const result = this.currentResult(room);
    if (!result) throw new RoomError('Премьера ещё не готова.');
    if (!result.votes) result.votes = {};
    const targetId = String(payload.targetId || '');
    if (targetId) {
      const target = room.players.find((p) => p.id === targetId && !p.spectator);
      if (!target) throw new RoomError('Такого игрока нет в комнате.');
      if (targetId === player.id) throw new RoomError('За себя голосовать нельзя — выбери другого.');
      if (result.votes[player.id] === targetId) delete result.votes[player.id];
      else result.votes[player.id] = targetId;
    } else if (result.votes[player.id]) {
      delete result.votes[player.id];
    }
    const tally = this.tallyVotes(result);
    this.emitVotes(room, result);
    if (result.votes[player.id]) this.awardToPlayer(room, player.id, 'judge');
    for (const [pid, count] of Object.entries(tally)) {
      if (count >= 3) this.awardToPlayer(room, pid, 'beloved');
    }
    return { index: result.index, votes: { ...result.votes }, tally };
  }

  sendReaction(socket, payload = {}) {
    const { room, player } = this.getContext(socket);
    const kind = String(payload.kind || '').slice(0, 24);
    if (!kind) throw new RoomError('Пустая реакция.');
    this.io.to(this.channel(room)).emit('reaction:show', {
      playerId: player.id,
      name: player.name,
      color: player.color,
      kind,
      at: Date.now(),
    });
    return { ok: true };
  }

  // ------------------------------------------- фильм целиком и вертикальный экспорт

  async buildFilm(code) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    if (!room || !room.game) throw new RoomError('Комната или игра не найдены.');
    const total = room.game.sceneIds.length;
    const inputs = [];
    for (let i = 0; i < total; i += 1) {
      const r = (room.game.results || [])[i];
      if (!r || !r.fileName) throw new RoomError('Ещё не все сцены озвучены — склейка появится после премьеры последней сцены.');
      const p = path.join(this.library.resultsDir, room.code, r.fileName);
      if (!fs.existsSync(p)) throw new RoomError('Файл одной из сцен не найден — переозвучьте сцену.');
      inputs.push(p);
    }
    const outPath = path.join(this.library.resultsDir, room.code, 'film.mp4');
    await concatVideos({ inputs, outputPath: outPath });
    return { url: `/media/results/${room.code}/film.mp4?v=${Date.now()}`, scenes: inputs.length };
  }

  async buildVertical(code, index) {
    const room = this.rooms.get(String(code || '').toUpperCase());
    if (!room || !room.game) throw new RoomError('Комната или игра не найдены.');
    const numIndex = Number(index);
    const result = (room.game.results || [])[numIndex];
    if (!result || !result.fileName) throw new RoomError('Сцена ещё не озвучена.');
    const inPath = path.join(this.library.resultsDir, room.code, result.fileName);
    if (!fs.existsSync(inPath)) throw new RoomError('Файл сцены не найден.');
    const fileName = `scene-${numIndex + 1}-vertical.mp4`;
    const outPath = path.join(this.library.resultsDir, room.code, fileName);
    await makeVerticalVideo({ input: inPath, output: outPath, duration: result.duration || null });
    return { url: `/media/results/${room.code}/${fileName}?v=${Date.now()}` };
  }

  // ------------------------------------------------------------ socket API

  wrap(socket, event, fn) {
    socket.on(event, async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const result = await fn(payload || {});
        reply({ ok: true, ...(result || {}) });
      } catch (err) {
        if (!(err instanceof RoomError)) {
          console.error(`[socket:${event}]`, err);
        }
        reply({
          ok: false,
          error: err instanceof RoomError ? err.message : 'Не получилось. Попробуйте ещё раз.',
        });
      }
    });
  }

  register(socket) {
    this.wrap(socket, 'room:create', (p) => this.createRoom(socket, p));
    this.wrap(socket, 'room:join', (p) => this.joinRoom(socket, p));
    this.wrap(socket, 'room:rejoin', (p) => this.rejoinRoom(socket, p));
    this.wrap(socket, 'room:leave', () => { this.leaveBySocket(socket); return {}; });
    this.wrap(socket, 'room:updateProfile', (p) => this.updateProfile(socket, p));
    this.wrap(socket, 'room:setPack', (p) => this.setPack(socket, p));
    this.wrap(socket, 'room:setConfig', (p) => this.setConfig(socket, p));
    this.wrap(socket, 'room:start', () => this.startGame(socket));
    this.wrap(socket, 'room:claimRole', (p) => this.claimRole(socket, p));
    this.wrap(socket, 'room:fillRoles', () => this.fillRoles(socket));
    this.wrap(socket, 'room:shuffleRoles', () => this.shuffleRoles(socket));
    this.wrap(socket, 'room:beginScene', () => this.beginScene(socket));
    this.wrap(socket, 'room:nextScene', () => this.nextScene(socket));
    this.wrap(socket, 'room:retryScene', () => this.retryScene(socket));
    this.wrap(socket, 'room:returnToLobby', () => this.returnToLobby(socket));
    this.wrap(socket, 'solo:start', (p) => this.soloStart(socket, p));
    this.wrap(socket, 'dub:finish', (p) => this.finishDub(socket, p));
    this.wrap(socket, 'room:vote', (p) => this.voteResult(socket, p));
    this.wrap(socket, 'reaction:send', (p) => this.sendReaction(socket, p));

    socket.on('scene:noTrack', (payload) => {
      try { this.markNoTrack(socket, payload || {}); } catch (err) { /* noop */ }
    });
    socket.on('disconnect', () => this.handleDisconnect(socket));
  }
}

module.exports = {
  RoomManager,
  RoomError,
  ROLE_TEMPLATES,
  PLAYER_COLORS,
  MAX_PLAYERS,
  RECORDING_TIMEOUT_MS,
};
