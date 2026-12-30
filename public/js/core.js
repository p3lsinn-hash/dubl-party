'use strict';

/* ==========================================================================
   ДУБЛЬ! — ядро клиента: состояние, утилиты, профиль, модалки, сеть, микрофон.
   ========================================================================== */

const PROFILE_COLORS = ['#FF6B4A', '#3EE0C4', '#FFD166', '#9C7BFF', '#B7EE5C', '#FF8FB1', '#63B3FF', '#F59E0B'];
const PROFILE_KEY = 'dubl.profile.v1';
const SESSION_KEY = 'dubl.session.v1';
const SOLO_KEY = 'dubl.solo.v1';

const FALLBACK_THUMBS = [
  'linear-gradient(135deg,#2c1a62 0%,#7a3bd0 45%,#ff6b4a 100%)',
  'linear-gradient(135deg,#082f40 0%,#187f82 48%,#3ee0c4 100%)',
  'linear-gradient(135deg,#31133c 0%,#7a2c6d 48%,#ff8fb1 100%)',
  'linear-gradient(135deg,#1b1a5e 0%,#4636b8 48%,#ffd166 100%)',
];

const SUBTITLE_LANGS = [
  { code: 'en', label: 'English' },
  { code: 'ru', label: 'Русский' },
  { code: 'es', label: 'Español' },
  { code: 'pt', label: 'Português' },
  { code: 'de', label: 'Deutsch' },
  { code: 'fr', label: 'Français' },
  { code: 'pl', label: 'Polski' },
  { code: 'uk', label: 'Українська' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'th', label: 'ไทย' },
];

function subtitleLangLabel(code) {
  if (!code || code === 'original') return 'Оригинал';
  const found = SUBTITLE_LANGS.find((l) => l.code === code);
  return found ? found.label : String(code);
}

const state = {
  info: null,
  library: [],
  libraryLoaded: false,
  socket: null,
  socketConnected: false,
  everConnected: false,
  rejoinInFlight: false,
  profile: null,
  room: null,
  playerId: null,
  screen: 'menu',
  soloSettings: { packId: null, roleCount: 3, keepOriginal: true, sceneIds: null, subtitleLang: 'original' },
  lastSoloSettings: null,
  mic: { stream: null, ctx: null, source: null, analyser: null, data: null, status: 'idle', pending: null, error: null, raf: 0, level: 0 },
  import: {
    context: 'solo', tab: 'file', file: null,
    gb: { info: null, fileId: null, loading: false },
    clipLength: 8, maxClips: 10, title: '',
    jobId: null, pollTimer: null, running: false, done: false, progress: 0,
  },
  libraryCtx: 'menu',
  libView: { query: '', sort: 'default', favOnly: false },
  micSettings: { noiseSuppression: true },
  profileDraft: null,
  confirmResolver: null,
  savedSession: null,
  inviteCode: null,
  autoJoinTried: false,
};

/* -------------------------------------------------------------- утилиты */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function icon(name, cls = 'ico') {
  return `<svg class="${cls}"><use href="#i-${name}"></use></svg>`;
}

function initial(name) {
  const s = String(name || '?').trim();
  return (s ? s[0] : '?').toUpperCase();
}

function avatarHtml(name, color, extra = '') {
  return `<span class="avatar ${extra}" style="background:${esc(color || PROFILE_COLORS[0])}">${esc(initial(name))}</span>`;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

function fmtSec(sec) {
  const value = Math.max(0, Number(sec) || 0);
  const rounded = Math.round(value * 10) / 10;
  return `${String(rounded).replace('.', ',')} с`;
}

function fmtClock(sec) {
  const value = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(value / 60);
  const s = value % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function durationText(sec) {
  const value = Math.max(0, Number(sec) || 0);
  if (value < 60) return `${Math.round(value)} с`;
  return fmtClock(value);
}

function durationLongText(sec) {
  const value = Math.round(Number(sec) || 0);
  if (value < 60) return `${value} ${plural(value, 'секунда', 'секунды', 'секунд')}`;
  const m = Math.floor(value / 60);
  const s = value % 60;
  return `${m} ${plural(m, 'минута', 'минуты', 'минут')}${s ? ` ${s} ${plural(s, 'секунда', 'секунды', 'секунд')}` : ''}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} КБ`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} ГБ`;
}

function sceneLabel(scene) {
  if (!scene) return 'Сцена';
  const title = scene.title || 'Сцена';
  const part = Number(scene.part) || 0;
  const parts = Number(scene.parts) || 0;
  if (parts > 1 && part > 0) return `${title} · сцена ${part}`;
  return title;
}

function sourceLabel(source) {
  if (source === 'demo') return 'демо-пак';
  if (source === 'gamebanana') return 'GameBanana';
  if (source === 'video') return 'видео';
  return 'ZIP-архив';
}

function sceneThumbHtml(scene, index = 0) {
  const fallback = FALLBACK_THUMBS[index % FALLBACK_THUMBS.length];
  if (scene && scene.thumbUrl) return `<img src="${esc(scene.thumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`;
  return `<span class="pack-cover-fallback" style="background:${fallback}">${icon('film')}</span>`;
}

/* -------------------------------------------------------------- профиль */
function makeDefaultProfile() {
  const n = Math.floor(10 + Math.random() * 90);
  return { name: `Игрок ${n}`, color: PROFILE_COLORS[Math.floor(Math.random() * PROFILE_COLORS.length)] };
}

function loadProfile() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
    if (raw && typeof raw.name === 'string' && raw.name.trim()) {
      return {
        name: raw.name.trim().slice(0, 18),
        color: /^#[0-9a-f]{6}$/i.test(raw.color || '') ? raw.color : PROFILE_COLORS[0],
      };
    }
  } catch (err) { /* повреждённый профиль — создадим новый */ }
  return makeDefaultProfile();
}

function saveProfile() {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify(state.profile)); } catch (err) { /* noop */ }
}

/* Ник хранится и на сервере (data/profiles.json), чтобы не терялся при смене браузера/адреса. */
function pushProfileToServer(profile) {
  const data = profile || state.profile;
  if (!data) return;
  try {
    fetch('/api/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: data.name, color: data.color }),
    }).catch(() => {});
  } catch (err) { /* noop */ }
}

async function syncProfileFromServer() {
  let hasLocal = false;
  try { hasLocal = Boolean(localStorage.getItem(PROFILE_KEY)); } catch (err) { /* noop */ }
  if (hasLocal) return;
  try {
    const res = await fetch('/api/profile');
    if (!res.ok) return;
    const data = await res.json();
    const p = data && data.profile;
    if (!p || !p.name || typeof p.name !== 'string' || !p.name.trim()) return;
    state.profile = {
      name: p.name.trim().slice(0, 18) || state.profile.name,
      color: /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color : state.profile.color,
    };
    saveProfile();
    if (typeof updateProfileUI === 'function') updateProfileUI();
  } catch (err) { /* сервер недоступен — остаётся локальный профиль */ }
}

function loadSoloSettings() {
  const defaults = { packId: null, roleCount: 3, keepOriginal: true, sceneIds: null, subtitleLang: 'original' };
  try {
    const raw = JSON.parse(localStorage.getItem(SOLO_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      return {
        packId: typeof raw.packId === 'string' ? raw.packId : null,
        roleCount: clamp(Math.round(Number(raw.roleCount)) || 3, 2, 6),
        keepOriginal: raw.keepOriginal !== false,
        sceneIds: null,
        subtitleLang: typeof raw.subtitleLang === 'string' && raw.subtitleLang ? raw.subtitleLang : 'original',
      };
    }
  } catch (err) { /* noop */ }
  return defaults;
}

function saveSoloSettings() {
  try {
    const s = state.soloSettings;
    localStorage.setItem(SOLO_KEY, JSON.stringify({
      packId: s.packId,
      roleCount: s.roleCount,
      keepOriginal: s.keepOriginal,
      subtitleLang: s.subtitleLang || 'original',
    }));
  } catch (err) { /* noop */ }
}

function updateProfileUI() {
  const { name, color } = state.profile;
  $$('.js-profile-name').forEach((el) => { el.textContent = name; });
  $$('.js-avatar').forEach((el) => {
    el.textContent = initial(name);
    el.style.background = color;
  });
  const menuName = $('#menu-name');
  if (menuName) menuName.textContent = name;
  const menuAvatar = $('#menu-avatar');
  if (menuAvatar) {
    menuAvatar.textContent = initial(name);
    menuAvatar.style.background = color;
  }
}

function renderProfileDraft() {
  if (!state.profileDraft) return;
  const draft = state.profileDraft;
  const previewName = draft.name.trim() || 'Игрок';
  const previewAvatar = $('#profile-preview-avatar');
  const previewLabel = $('#profile-preview-name');
  if (previewAvatar) {
    previewAvatar.textContent = initial(previewName);
    previewAvatar.style.background = draft.color;
  }
  if (previewLabel) previewLabel.textContent = previewName;
  $$('#profile-colors .color-swatch').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color.toUpperCase() === draft.color.toUpperCase());
  });
}

function openProfileModal() {
  state.profileDraft = { name: state.profile.name, color: state.profile.color };
  const input = $('#profile-name-input');
  if (input) input.value = state.profile.name;
  const wrap = $('#profile-colors');
  if (wrap) {
    wrap.innerHTML = PROFILE_COLORS.map((c) => `<button type="button" class="color-swatch" data-color="${c}" style="background:${c}" aria-label="Цвет ${c}"></button>`).join('');
  }
  renderProfileDraft();
  openModal('modal-profile');
  if (input) setTimeout(() => { input.focus(); input.select(); }, 80);
}

function saveProfileDraft() {
  if (!state.profileDraft) return;
  const name = state.profileDraft.name.trim().slice(0, 18) || 'Игрок';
  state.profile = { name, color: state.profileDraft.color };
  saveProfile();
  pushProfileToServer(state.profile);
  updateProfileUI();
  closeModal('modal-profile');
  if (state.room && state.playerId && state.socket && state.socket.connected) {
    emitAck('room:updateProfile', { name, color: state.profile.color })
      .then((resp) => { if (resp && resp.state) applyRoomState(resp.state); })
      .catch(() => {});
  }
  if (typeof onProfileChanged === 'function') onProfileChanged();
}

/* --------------------------------------------------------------- тосты */
function toast(message, type = 'info', timeout = 4200) {
  const root = $('#toasts');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const iconName = type === 'error' ? 'zap' : type === 'success' ? 'check' : 'info';
  el.innerHTML = `${icon(iconName)}<span>${esc(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 240);
  }, timeout);
}

/* -------------------------------------------------------------- модалки */
function openModal(id) {
  const modal = typeof id === 'string' ? document.getElementById(id) : id;
  if (!modal) return;
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
  const focusable = modal.querySelector('input:not([type="hidden"]):not([disabled]), button:not([disabled]):not([data-close])');
  if (focusable) setTimeout(() => { try { focusable.focus({ preventScroll: true }); } catch (err) { /* noop */ } }, 70);
}

function closeModal(id) {
  const modal = typeof id === 'string' ? document.getElementById(id) : id;
  if (!modal) return;
  const wasOpen = modal.classList.contains('open');
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  if (wasOpen && modal.id === 'modal-import' && typeof onImportModalClosed === 'function') onImportModalClosed();
  if (modal.id === 'modal-video') {
    const video = $('#video-modal-el');
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  }
  if (!document.querySelector('.modal.open')) document.body.classList.remove('modal-open');
}

function closeTopModal() {
  const open = $$('.modal.open');
  if (!open.length) return false;
  const top = open[open.length - 1];
  if (top.id === 'modal-confirm') {
    resolveConfirm(false);
    return true;
  }
  closeModal(top);
  return true;
}

function confirmDialog({ title = 'Подтвердить действие?', text = '', okLabel = 'Подтвердить', cancelLabel = 'Отмена', danger = true } = {}) {
  if (state.confirmResolver) {
    state.confirmResolver(false);
    state.confirmResolver = null;
  }
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  const okBtn = $('#confirm-ok-btn');
  okBtn.textContent = okLabel;
  okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  $('#confirm-cancel-btn').textContent = cancelLabel;
  openModal('modal-confirm');
  return new Promise((resolve) => { state.confirmResolver = resolve; });
}

function resolveConfirm(value) {
  if (!state.confirmResolver) { closeModal('modal-confirm'); return; }
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  closeModal('modal-confirm');
  resolve(Boolean(value));
}

/* ---------------------------------------------------------------- сеть */
async function apiFetch(url, options = {}) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    throw new Error('Нет связи с сервером игры. Проверьте, что окно с игрой ещё запущено.');
  }
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error((data && data.error) || `Ошибка сервера (${res.status})`);
    err.code = data && data.code;
    err.info = data && data.info;
    err.status = res.status;
    throw err;
  }
  return data;
}

function emitAck(event, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!state.socket || !state.socket.connected) {
      reject(new Error('Нет соединения с сервером игры. Подождите пару секунд и попробуйте снова.'));
      return;
    }
    state.socket.timeout(15000).emit(event, payload, (err, resp) => {
      if (err) {
        reject(new Error('Сервер не ответил. Проверьте соединение и попробуйте ещё раз.'));
        return;
      }
      if (!resp || resp.ok !== true) {
        reject(new Error((resp && resp.error) || 'Не получилось. Попробуйте ещё раз.'));
        return;
      }
      resolve(resp);
    });
  });
}

function setBusy(btn, busy) {
  if (!btn) return;
  if (busy) {
    btn.dataset.wasDisabled = btn.disabled ? '1' : '0';
    btn.classList.add('is-busy');
    btn.disabled = true;
  } else {
    btn.classList.remove('is-busy');
    btn.disabled = btn.dataset.wasDisabled === '1' && btn.dataset.keepDisabled === '1';
    if (btn.dataset.keepDisabled !== '1') btn.disabled = false;
  }
}

function saveSession(code, playerId) {
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ code, playerId })); } catch (err) { /* noop */ }
}

function readSession() {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    if (raw && typeof raw.code === 'string' && typeof raw.playerId === 'string') return raw;
  } catch (err) { /* noop */ }
  return null;
}

function clearSession() {
  try { sessionStorage.removeItem(SESSION_KEY); } catch (err) { /* noop */ }
  state.savedSession = null;
}

function applyRoomState(roomState) {
  state.room = roomState;
  if (roomState && roomState.mode === 'multi' && roomState.phase === 'lobby' && state.playerId) {
    saveSession(roomState.code, state.playerId);
  }
}

function isSpectator() {
  const room = state.room;
  if (!room || !Array.isArray(room.players)) return false;
  const me = room.players.find((p) => p.id === state.playerId);
  return Boolean(me && me.spectator);
}

const MIC_SETTINGS_KEY = 'dubl.mic.v1';
function loadMicSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(MIC_SETTINGS_KEY) || 'null');
    if (raw && typeof raw === 'object') return { noiseSuppression: raw.noiseSuppression !== false };
  } catch (err) { /* noop */ }
  return { noiseSuppression: true };
}
function saveMicSettings() {
  try { localStorage.setItem(MIC_SETTINGS_KEY, JSON.stringify(state.micSettings || {})); } catch (err) { /* noop */ }
}

function cleanupUrlQuery() {
  try {
    if (location.search) history.replaceState(null, '', location.pathname);
  } catch (err) { /* noop */ }
  state.inviteCode = null;
}

function updateConnUI() {
  const el = $('#lobby-conn-state');
  if (el) {
    el.textContent = state.socketConnected ? 'онлайн' : 'переподключение…';
    el.style.color = state.socketConnected ? 'var(--mint)' : 'var(--yellow)';
  }
  const net = $('#menu-net');
  if (net && state.info) {
    const addr = state.info.radminUrl ? state.info.radminUrl.replace(/^http:\/\//, '') : state.info.primaryUrl.replace(/^http:\/\//, '');
    net.textContent = addr;
  }
}

function connectSocket() {
  if (state.socket) return state.socket;
  const socket = io({ reconnection: true, reconnectionDelay: 700, reconnectionDelayMax: 3500 });
  state.socket = socket;

  socket.on('connect', onSocketConnect);
  socket.on('disconnect', onSocketDisconnect);
  socket.on('connect_error', () => {
    state.socketConnected = false;
    updateConnUI();
  });
  socket.on('room:state', (roomState) => { if (typeof handleRoomState === 'function') handleRoomState(roomState); });
  socket.on('room:closed', (data) => { if (typeof handleRoomClosed === 'function') handleRoomClosed(data || {}); });
  socket.on('library:updated', (data) => { if (typeof handleLibraryUpdated === 'function') handleLibraryUpdated(data || {}); });
  socket.on('scene:countdown', (payload) => { if (typeof onSceneCountdown === 'function') onSceneCountdown(payload); });
  socket.on('scene:uploadProgress', (payload) => { if (typeof onUploadProgress === 'function') onUploadProgress(payload); });
  socket.on('scene:mixing', (payload) => { if (typeof onSceneMixing === 'function') onSceneMixing(payload); });
  socket.on('scene:result', (payload) => { if (typeof onSceneResult === 'function') onSceneResult(payload); });
  socket.on('scene:error', (payload) => { if (typeof onSceneError === 'function') onSceneError(payload); });
  socket.on('scene:votes', (payload) => handleSceneVotes(payload));
  socket.on('achievement:unlocked', (payload) => { if (typeof handleAchievementUnlocked === 'function') handleAchievementUnlocked(payload); });
  socket.on('reaction:show', (payload) => showReactionBubble(payload));
  return socket;
}

async function onSocketConnect() {
  const first = !state.everConnected;
  state.everConnected = true;
  state.socketConnected = true;
  updateConnUI();

  if (!first) {
    if (!state.room) return;
    if (state.room.mode === 'multi' && state.room.phase === 'lobby' && state.playerId) {
      tryRejoin();
    } else {
      toast('Связь с сервером прерывалась — партия для тебя завершена.', 'error');
      if (typeof resetToMenuLocal === 'function') resetToMenuLocal({ silent: true });
    }
    return;
  }

  if (state.room && state.room.mode === 'multi' && state.room.phase === 'lobby' && state.playerId) {
    tryRejoin();
  } else if (state.savedSession) {
    tryRejoin();
  } else if (state.inviteCode && !state.autoJoinTried) {
    state.autoJoinTried = true;
    if (typeof joinRoomByCode === 'function') joinRoomByCode(state.inviteCode, { auto: true });
  }
}

function onSocketDisconnect() {
  state.socketConnected = false;
  updateConnUI();
}

async function tryRejoin() {
  const session = state.savedSession || readSession();
  if (!session || state.rejoinInFlight) return false;
  state.savedSession = null;
  state.rejoinInFlight = true;
  try {
    const resp = await emitAck('room:rejoin', {
      code: session.code,
      playerId: session.playerId,
      name: state.profile.name,
      color: state.profile.color,
    });
    state.playerId = resp.playerId;
    applyRoomState(resp.state);
    cleanupUrlQuery();
    if (typeof showScreen === 'function') {
      showScreen('lobby');
      renderLobby();
    }
    toast('С возвращением в лобби!', 'success');
    return true;
  } catch (err) {
    clearSession();
    if (state.room && typeof resetToMenuLocal === 'function') {
      // Лобби на сервере уже нет (например, после перезапуска) — не оставляем на экране старый код и ссылку.
      resetToMenuLocal({ silent: true });
      toast('Комната была закрыта — создай новую.', 'info');
    }
    if (state.inviteCode && !state.autoJoinTried) {
      state.autoJoinTried = true;
      if (typeof joinRoomByCode === 'function') joinRoomByCode(state.inviteCode, { auto: true });
    }
    return false;
  } finally {
    state.rejoinInFlight = false;
  }
}

/* ------------------------------------------------------------- микрофон */
const MIC_TEXT = {
  idle: {
    title: 'Микрофон не проверен',
    soloSub: 'Нажми «Проверить микрофон» и скажи что-нибудь.',
    rolesSub: 'Нажми кнопку и проверь звук',
    menu: 'проверим в игре',
    button: 'Проверить микрофон',
    rolesButton: 'Проверить',
  },
  requesting: {
    title: 'Запрашиваем доступ…',
    soloSub: 'Разреши браузеру использовать микрофон.',
    rolesSub: 'Подтверди доступ в браузере',
    menu: 'запрашиваем…',
    button: 'Запрашиваем…',
    rolesButton: 'Запрашиваем…',
  },
  ready: {
    title: 'Микрофон готов',
    soloSub: 'Говори — полоска должна реагировать на голос.',
    rolesSub: 'Звук ловится, можно играть',
    menu: 'готов',
    button: 'Проверить снова',
    rolesButton: 'Проверить снова',
  },
  denied: {
    title: 'Нет доступа к микрофону',
    soloSub: 'Разреши микрофон в адресной строке браузера или сыграй без голоса.',
    rolesSub: 'Без микрофона сцена соберётся без твоего голоса',
    menu: 'нет доступа',
    button: 'Попросить доступ снова',
    rolesButton: 'Попросить снова',
  },
  unsupported: {
    title: 'Микрофон недоступен',
    soloSub: 'Нужен Chrome или Edge и защищённая ссылка: HTTPS (порт 3443) или localhost. По обычному HTTP-адресу сети браузер запись блокирует.',
    rolesSub: 'Открой HTTPS-ссылку с портом 3443 или localhost — иначе браузер не даст записывать звук',
    menu: 'нужен HTTPS / localhost',
    button: 'Проверить ещё раз',
    rolesButton: 'Проверить',
  },
};

function updateMicUI() {
  const status = state.mic.status || 'idle';
  const txt = MIC_TEXT[status] || MIC_TEXT.idle;
  const dotClass = status === 'ready' ? 'ready' : status === 'requesting' ? 'requesting' : (status === 'denied' || status === 'unsupported') ? 'denied' : '';

  const menuMic = $('#menu-mic');
  if (menuMic) menuMic.textContent = txt.menu;

  const soloTitle = $('#solo-mic-title');
  if (soloTitle) soloTitle.textContent = txt.title;
  const soloSub = $('#solo-mic-sub');
  if (soloSub) soloSub.textContent = txt.soloSub;
  const soloDot = $('#solo-mic-dot');
  if (soloDot) soloDot.className = `status-dot ${dotClass}`;
  const soloBtn = $('#solo-mic-btn');
  if (soloBtn) {
    soloBtn.disabled = status === 'requesting';
    const label = soloBtn.querySelector('span');
    if (label) label.textContent = txt.button;
  }

  const rolesTitle = $('#roles-mic-title');
  if (rolesTitle) rolesTitle.textContent = txt.title;
  const rolesSub = $('#roles-mic-sub');
  if (rolesSub) rolesSub.textContent = txt.rolesSub;
  const rolesDot = $('#roles-mic-dot');
  if (rolesDot) rolesDot.className = `status-dot ${dotClass}`;
  const rolesBtn = $('#roles-mic-btn');
  if (rolesBtn) {
    rolesBtn.disabled = status === 'requesting';
    const label = rolesBtn.querySelector('span');
    if (label) label.textContent = txt.rolesButton;
  }

  if (status !== 'ready') {
    $$('.js-mic-level').forEach((el) => { el.style.width = '0%'; });
  }
}

function updateMicLevelDom(level) {
  $$('.js-mic-level').forEach((el) => { el.style.width = `${Math.round(level)}%`; });
}

function startMicMeter() {
  cancelAnimationFrame(state.mic.raf);
  const loop = () => {
    const mic = state.mic;
    if (mic.analyser && mic.data) {
      try { mic.analyser.getByteTimeDomainData(mic.data); } catch (err) { /* noop */ }
      let sum = 0;
      for (let i = 0; i < mic.data.length; i += 1) {
        const v = (mic.data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / mic.data.length);
      const target = clamp(Math.round(Math.pow(rms * 4.2, 0.72) * 100), 0, 100);
      mic.level = mic.level * 0.55 + target * 0.45;
      updateMicLevelDom(mic.level);
    }
    mic.raf = requestAnimationFrame(loop);
  };
  state.mic.raf = requestAnimationFrame(loop);
}

function setupMicPipeline(stream) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) throw new Error('AudioContext не поддерживается');
  const ctx = new AC();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.6;
  source.connect(analyser);
  state.mic.stream = stream;
  state.mic.ctx = ctx;
  state.mic.source = source;
  state.mic.analyser = analyser;
  state.mic.data = new Uint8Array(analyser.fftSize);
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  startMicMeter();
}

function ensureMic() {
  if (state.mic.stream && state.mic.stream.active && state.mic.status === 'ready') {
    if (state.mic.ctx && state.mic.ctx.state === 'suspended') state.mic.ctx.resume().catch(() => {});
    return Promise.resolve(state.mic.stream);
  }
  if (state.mic.pending) return state.mic.pending;

  const supported = navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== 'undefined';
  if (!supported) {
    state.mic.status = 'unsupported';
    state.mic.error = 'unsupported';
    updateMicUI();
    return Promise.reject(new Error('Микрофон не поддерживается этим браузером'));
  }

  state.mic.status = 'requesting';
  updateMicUI();
  state.mic.pending = (async () => {
    try {
      const ns = state.micSettings.noiseSuppression !== false;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: ns, noiseSuppression: ns, autoGainControl: true },
      });
      setupMicPipeline(stream);
      state.mic.status = 'ready';
      state.mic.error = null;
      updateMicUI();
      return stream;
    } catch (err) {
      state.mic.status = 'denied';
      state.mic.error = (err && err.name) || 'denied';
      state.mic.stream = null;
      updateMicUI();
      throw new Error('Браузер не дал доступ к микрофону');
    } finally {
      state.mic.pending = null;
    }
  })();
  return state.mic.pending;
}

function stopMic() {
  cancelAnimationFrame(state.mic.raf);
  state.mic.raf = 0;
  if (state.mic.stream) {
    try { state.mic.stream.getTracks().forEach((t) => t.stop()); } catch (err) { /* noop */ }
  }
  if (state.mic.ctx) {
    try { state.mic.ctx.close(); } catch (err) { /* noop */ }
  }
  state.mic = { stream: null, ctx: null, source: null, analyser: null, data: null, status: 'idle', pending: null, error: null, raf: 0, level: 0 };
  updateMicUI();
}

async function handleMicButtonClick() {
  if (state.mic.status === 'requesting') return;
  try {
    await ensureMic();
    toast('Микрофон работает. Полоска должна реагировать на голос.', 'success');
  } catch (err) {
    if (state.mic.status === 'unsupported') {
      toast('Браузер не даёт записывать звук. Открой игру по HTTPS-ссылке (порт 3443) или через localhost в Chrome или Edge.', 'error', 6200);
    } else {
      toast('Нет доступа к микрофону. Разреши его в адресной строке браузера и попробуй снова.', 'error', 5200);
    }
    updateMicUI();
  }
}

/* ---------------------------------------------------- голосование, реакции, бейджи */
function handleSceneVotes(payload) {
  if (!payload || !state.room) return;
  const results = Array.isArray(state.room.results) ? state.room.results : [];
  const result = results.find((r) => r && Number(r.index) === Number(payload.index));
  if (result) {
    result.votes = payload.votes || {};
    result.voteTally = payload.tally || {};
  }
  if (typeof renderResultVotes === 'function' && state.screen === 'result') renderResultVotes();
}

function handleAchievementUnlocked(payload) {
  if (!payload || !payload.achievement) return;
  if (payload.playerId !== state.playerId) return;
  const title = payload.achievement.title || 'Достижение';
  toast(`Достижение: ${title}`, 'success', 6000);
}

async function openAchievementsModal() {
  const modal = $('#modal-achievements');
  const grid = $('#achievements-grid');
  const statsEl = $('#achievements-stats');
  const title = $('#achievements-title');
  if (title) title.textContent = `Бейджи: ${state.profile.name}`;
  if (grid) grid.innerHTML = '<div class="ach-empty">Загружаем…</div>';
  if (statsEl) statsEl.innerHTML = '';
  openModal('modal-achievements');
  try {
    const res = await fetch(`/api/achievements?name=${encodeURIComponent(state.profile.name)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Не удалось загрузить достижения');
    const ach = data.achievements || { stats: {}, items: [] };
    if (statsEl) {
      statsEl.innerHTML = `
        <span class="stat-chip">${icon('mic')}Реплик записано: <b>${ach.stats.lines || 0}</b></span>
        <span class="stat-chip">${icon('film')}Сцен озвучено: <b>${ach.stats.scenes || 0}</b></span>`;
    }
    if (grid) {
      grid.innerHTML = (ach.items || []).map((a) => `
        <div class="ach-card${a.unlocked ? ' unlocked' : ''}">
          <span class="ach-icon">${icon(a.icon || 'star')}</span>
          <div class="ach-text"><b>${esc(a.title)}</b><small>${esc(a.hint)}</small></div>
          ${a.unlocked ? `<span class="ach-mark">${icon('check')}<span>Получено</span></span>` : `<span class="ach-lock">${icon('lock')}</span>`}
        </div>`).join('');
    }
  } catch (err) {
    if (grid) grid.innerHTML = `<div class="ach-empty">${esc(err.message || 'Не удалось загрузить достижения')}</div>`;
  }
}

const REACTION_EMOJI = { like: '👍', fire: '🔥', laugh: '😂', wow: '😮', clap: '👏', heart: '❤️' };
let reactionAudioCtx = null;

function playReactionSound(kind) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!reactionAudioCtx) reactionAudioCtx = new AC();
    const ctx = reactionAudioCtx;
    if (ctx.state === 'suspended') { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); }
    const now = ctx.currentTime + 0.01;
    const tones = {
      like: [523, 659, 784], fire: [392, 523], laugh: [523, 494, 440, 392],
      wow: [330, 494], heart: [440, 554, 659], clap: [],
    };
    const seq = tones[kind] || tones.like;
    seq.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === 'fire' ? 'sawtooth' : 'triangle';
      osc.frequency.value = freq;
      const t = now + i * 0.08;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.1, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.18);
    });
    if (kind === 'clap') {
      for (let i = 0; i < 3; i += 1) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.value = 900 + i * 140;
        const t = now + i * 0.09;
        gain.gain.setValueAtTime(0.05, t);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
        osc.connect(gain).connect(ctx.destination);
        osc.start(t);
        osc.stop(t + 0.06);
      }
    }
  } catch (err) { /* звук не критичен */ }
}

function showReactionBubble(data) {
  if (!data || !data.kind) return;
  const layer = $('#reaction-layer');
  if (!layer) return;
  const emoji = REACTION_EMOJI[data.kind] || '✨';
  const el = document.createElement('div');
  el.className = 'reaction-bubble';
  el.style.setProperty('--reaction-color', data.color || '#ffd166');
  el.style.left = `${10 + Math.random() * 76}%`;
  el.innerHTML = `<span class="reaction-emoji">${emoji}</span><span class="reaction-name">${esc(data.name || 'Игрок')}</span>`;
  layer.appendChild(el);
  setTimeout(() => { try { el.remove(); } catch (err) { /* noop */ } }, 2400);
  playReactionSound(data.kind);
}

/* ------------------------------------------------------------ инициализация ядра */
function initCore() {
  state.profile = loadProfile();
  state.soloSettings = loadSoloSettings();
  state.micSettings = loadMicSettings();
  state.savedSession = readSession();
  updateProfileUI();
  updateMicUI();
  const noiseToggleInit = $('#studio-noise-suppress');
  if (noiseToggleInit) noiseToggleInit.checked = state.micSettings.noiseSuppression !== false;

  const achBtn = $('#menu-achievements-btn');
  if (achBtn) achBtn.addEventListener('click', openAchievementsModal);
  const reactionBarEl = $('#reaction-bar');
  if (reactionBarEl) {
    reactionBarEl.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-reaction]');
      if (!btn) return;
      const kind = btn.dataset.reaction;
      const socket = state.socket;
      if (socket && socket.connected && state.room) {
        socket.emit('reaction:send', { kind });
      } else {
        showReactionBubble({ kind, name: state.profile.name, color: state.profile.color });
      }
    });
  }

  document.addEventListener('click', (event) => {
    const closer = event.target.closest && event.target.closest('[data-close]');
    if (closer) {
      const modal = closer.closest('.modal');
      if (modal) closeModal(modal);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (closeTopModal()) event.preventDefault();
    }
  });

  const confirmOk = $('#confirm-ok-btn');
  const confirmCancel = $('#confirm-cancel-btn');
  if (confirmOk) confirmOk.addEventListener('click', () => resolveConfirm(true));
  if (confirmCancel) confirmCancel.addEventListener('click', () => resolveConfirm(false));
  const confirmBackdrop = $('#modal-confirm .modal-backdrop');
  if (confirmBackdrop) confirmBackdrop.addEventListener('click', () => resolveConfirm(false));

  // Профиль
  const profileForm = $('#modal-profile');
  if (profileForm) {
    profileForm.addEventListener('click', (event) => {
      const swatch = event.target.closest('.color-swatch');
      if (swatch && state.profileDraft) {
        state.profileDraft.color = swatch.dataset.color;
        renderProfileDraft();
      }
    });
  }
  const nameInput = $('#profile-name-input');
  if (nameInput) {
    nameInput.addEventListener('input', () => {
      if (state.profileDraft) {
        state.profileDraft.name = nameInput.value.slice(0, 18);
        renderProfileDraft();
      }
    });
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveProfileDraft(); }
    });
  }
  const profileSave = $('#profile-save-btn');
  if (profileSave) profileSave.addEventListener('click', saveProfileDraft);
  $$('#profile-btn, .js-edit-profile, [data-open-profile]').forEach((btn) => {
    btn.addEventListener('click', openProfileModal);
  });
}
