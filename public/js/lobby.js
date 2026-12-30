'use strict';

/* ==========================================================================
   Экраны: меню, Solo Play, Multiplayer, лобби, выбор ролей.
   ========================================================================== */

const SCREEN_IDS = ['menu', 'solo', 'multi', 'lobby', 'roles', 'studio', 'result', 'finished'];
const ROLE_COUNT_OPTIONS = [2, 3, 4, 5, 6];

function showScreen(name) {
  const next = SCREEN_IDS.includes(name) ? name : 'menu';
  const prev = state.screen;
  if (typeof onBeforeScreenChange === 'function') onBeforeScreenChange(prev, next);
  state.screen = next;
  SCREEN_IDS.forEach((id) => {
    const el = document.getElementById(`screen-${id}`);
    if (el) el.classList.toggle('active', id === next);
  });
  document.body.dataset.screen = next;
  window.scrollTo(0, 0);
}

function isHost() {
  return Boolean(state.room && state.playerId && state.room.hostId === state.playerId);
}

function selectedScenes(room) {
  if (!room || !room.pack || !Array.isArray(room.pack.scenes)) return [];
  const ids = new Set(Array.isArray(room.config && room.config.sceneIds) ? room.config.sceneIds : []);
  const scenes = ids.size ? room.pack.scenes.filter((s) => ids.has(s.id)) : room.pack.scenes.slice();
  return scenes.length ? scenes : room.pack.scenes.slice();
}

async function copyText(text, okMessage = 'Скопировано') {
  if (!text) return;
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch (err) { /* попробуем запасной способ */ }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch (err) { ok = false; }
  }
  toast(ok ? okMessage : 'Не удалось скопировать автоматически — выделите текст вручную.', ok ? 'success' : 'error');
}

/* --------------------------------------------------------- меню и навигация */
function updateMenuDynamic() {
  if (state.info) {
    const addr = state.info.radminUrl || state.info.primaryUrl;
    const net = $('#menu-net');
    if (net) net.textContent = addr ? addr.replace(/^http:\/\//, '') : 'локальный сервер';
  }
  updateLibraryCounters();
  const featured = state.library.find((p) => p.coverUrl) || state.library[0] || null;
  const img = $('#menu-hero-img');
  const packLabel = $('#menu-hero-pack');
  const durLabel = $('#menu-hero-duration');
  if (featured) {
    if (packLabel) packLabel.textContent = featured.title;
    if (durLabel) durLabel.textContent = durationText(featured.totalDuration);
    if (img && featured.coverUrl) img.src = featured.coverUrl;
  } else {
    if (packLabel) packLabel.textContent = 'Космический рейс';
    if (durLabel) durLabel.textContent = '0:24';
    if (img) img.removeAttribute('src');
  }
  updateMicUI();
}

function onLibraryChanged() {
  updateMenuDynamic();
  if (state.screen === 'solo') renderSolo();
  if (state.screen === 'lobby' && state.room) renderLobby();
  if ($('#modal-library') && $('#modal-library').classList.contains('open')) renderLibraryGrid();
}

function onProfileChanged() {
  updateProfileUI();
  updateMenuDynamic();
  if (state.screen === 'solo') renderSolo();
  if (state.screen === 'multi') updateMultiDynamic();
  if (state.screen === 'lobby' && state.room) renderLobby();
  if (state.screen === 'roles' && state.room) renderRoles();
}

function updateMultiDynamic() {
  const el = $('#multi-radmin-address');
  if (!el) return;
  if (state.info) {
    const url = state.info.radminUrl || state.info.primaryUrl;
    el.textContent = url || 'http://localhost';
  } else {
    el.textContent = 'Определяем адрес…';
  }
}

function setJoinHint(message, isError = false) {
  const el = $('#join-hint');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', Boolean(isError));
}

function openSoloScreen() {
  const go = async () => {
    if (!state.libraryLoaded) await refreshLibrary(true);
    reconcileSoloSettings();
    showScreen('solo');
    renderSolo();
  };
  go();
}

function openMultiScreen(prefillCode) {
  updateMultiDynamic();
  const input = $('#join-code-input');
  if (input && prefillCode) input.value = String(prefillCode).toUpperCase().slice(0, 4);
  setJoinHint('Код состоит из 4 букв и цифр, например K7MP.', false);
  showScreen('multi');
}

function resetToMenuLocal({ silent = false } = {}) {
  if (typeof discardStudioTake === 'function') discardStudioTake();
  if (typeof stopResultVideo === 'function') stopResultVideo();
  $$('.modal.open').forEach((m) => {
    if (m.id === 'modal-confirm') resolveConfirm(false);
    else closeModal(m);
  });
  state.room = null;
  state.playerId = null;
  clearSession();
  stopMic();
  showScreen('menu');
  updateMenuDynamic();
  if (!silent) toast('Ты в главном меню.', 'info');
}

async function leaveCurrentRoomAndGoMenu() {
  const hadRoom = Boolean(state.room);
  if (typeof discardStudioTake === 'function') discardStudioTake();
  if (typeof stopResultVideo === 'function') stopResultVideo();
  $$('.modal.open').forEach((m) => {
    if (m.id === 'modal-confirm') resolveConfirm(false);
    else closeModal(m);
  });
  state.room = null;
  state.playerId = null;
  clearSession();
  stopMic();
  showScreen('menu');
  updateMenuDynamic();
  if (hadRoom && state.socket && state.socket.connected) {
    try { await emitAck('room:leave', {}); } catch (err) { /* комната могла уже закрыться */ }
  }
}

/* --------------------------------------------------------------- SOLO PLAY */
function selectedSoloScenes(pack) {
  if (!pack) return [];
  const ids = new Set(Array.isArray(state.soloSettings.sceneIds) ? state.soloSettings.sceneIds : pack.scenes.map((s) => s.id));
  return pack.scenes.filter((s) => ids.has(s.id));
}

function coverHtml(scene, paletteIndex = 0, badge = '') {
  const fallback = FALLBACK_THUMBS[paletteIndex % FALLBACK_THUMBS.length];
  const img = scene && scene.thumbUrl
    ? `<img src="${esc(scene.thumbUrl)}" alt="" onerror="this.style.display='none'">`
    : '';
  return `<div class="pack-cover" style="background:${fallback}">${img}<span class="pack-cover-fallback" style="background:${fallback};font-size:0">${icon('film')}</span>${badge ? `<span class="cover-badge">${esc(badge)}</span>` : ''}</div>`;
}

function packMetaHtml(pack) {
  const pills = [
    `<span class="meta-pill src-${esc(pack.source)}">${esc(sourceLabel(pack.source))}</span>`,
  ];
  if (pack.format === 'dub') {
    pills.push(`<span class="meta-pill dub-pill">${icon('mic')}пак озвучки</span>`);
    pills.push(`<span class="meta-pill">${icon('film')}${pack.lineCount} ${plural(pack.lineCount, 'реплика', 'реплики', 'реплик')}</span>`);
    pills.push(`<span class="meta-pill">${icon('users')}${pack.characterCount} ${plural(pack.characterCount, 'роль', 'роли', 'ролей')}</span>`);
    pills.push(`<span class="meta-pill">${icon('clock')}${durationText(pack.totalDuration)}</span>`);
    return pills.join('');
  }
  pills.push(`<span class="meta-pill">${icon('film')}${pack.clipCount} ${plural(pack.clipCount, 'сцена', 'сцены', 'сцен')}</span>`);
  pills.push(`<span class="meta-pill">${icon('clock')}${durationText(pack.totalDuration)}</span>`);
  if (pack.clipLength) pills.push(`<span class="meta-pill">${icon('zap')}нарезка ${pack.clipLength} с</span>`);
  return pills.join('');
}

function packCoverHtml(pack, badge = '') {
  if (!pack) return '';
  const firstScene = pack.scenes && pack.scenes[0];
  if (pack.format === 'dub' && pack.iconUrl) {
    return coverHtml({ thumbUrl: pack.iconUrl, title: pack.title }, pack.palette, badge || 'пак озвучки');
  }
  return coverHtml(firstScene, pack.palette, badge);
}

function characterChipsHtml(characters) {
  return (characters || []).map((c) => `
    <span class="char-chip" style="--role-color:${esc(c.color)}">
      <i></i>
      <span class="char-chip-name">${esc(c.name)}</span>
      <small>${c.linesCount} ${plural(c.linesCount, 'реплика', 'реплики', 'реплик')}</small>
    </span>`).join('');
}

function fillSubtitleSelect(selectEl, pack, currentLang, disabled) {
  if (!selectEl) return;
  const cur = currentLang || 'original';
  selectEl.innerHTML = `<option value="original">Оригинал (без перевода)</option>`
    + SUBTITLE_LANGS.map((l) => `<option value="${l.code}">${esc(l.label)}</option>`).join('');
  const valid = cur === 'original' || SUBTITLE_LANGS.some((l) => l.code === cur);
  selectEl.value = valid ? cur : 'original';
  selectEl.disabled = Boolean(disabled);
}

function packRoleCount(pack) {
  if (pack && pack.format === 'dub') {
    return Number(pack.characterCount) || (Array.isArray(pack.characters) ? pack.characters.length : 1) || 1;
  }
  return state.soloSettings.roleCount;
}

function packAuthorsText(pack) {
  const authors = Array.isArray(pack && pack.authors) ? pack.authors.filter(Boolean) : [];
  return authors.length ? `Автор: ${authors.join(', ')}` : '';
}

function emptyPackPanelHtml({ title, text, actions }) {
  return `
    <div class="pack-empty">
      <span class="pack-empty-icon">${icon('film')}</span>
      <div class="pack-empty-text">
        <h3>${esc(title)}</h3>
        <p>${esc(text)}</p>
        <div class="pack-empty-actions">${actions}</div>
      </div>
    </div>`;
}

function sceneCardHtml(scene, index, total, selected, disabled) {
  const fallback = FALLBACK_THUMBS[index % FALLBACK_THUMBS.length];
  const thumb = scene.thumbUrl
    ? `<img src="${esc(scene.thumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`
    : '';
  return `
    <button type="button" class="scene-card${selected ? ' selected' : ''}" data-scene-id="${esc(scene.id)}" aria-pressed="${selected ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}>
      <span class="scene-thumb" style="background:${fallback}">
        ${thumb}
        <span class="scene-duration">${fmtSec(scene.duration)}</span>
        <span class="scene-check">${icon('check')}</span>
      </span>
      <span class="scene-name">${esc(scene.title || 'Сцена')}</span>
      <span class="scene-sub">Сцена ${index + 1} из ${total}</span>
    </button>`;
}

function renderSolo() {
  const pack = getPackById(state.soloSettings.packId);
  const packPanel = $('#solo-pack-panel');
  if (!packPanel) return;

  if (!pack) {
    packPanel.innerHTML = emptyPackPanelHtml({
      title: 'Здесь появится твой режиссёрский материал',
      text: 'Загрузи ZIP с видео, вставь ссылку на мод GameBanana или начни с готового демо-пака «Космический рейс». Игра сама нарежет ролик на сцены.',
      actions: `
        <button class="btn btn-primary btn-sm" data-solo-action="demo">${icon('sparkle')}<span>Демо-пак</span></button>
        <button class="btn btn-secondary btn-sm" data-solo-action="zip">${icon('upload')}<span>Загрузить ZIP</span></button>
        <button class="btn btn-secondary btn-sm" data-solo-action="gb">${icon('link')}<span>GameBanana</span></button>
        ${state.library.length ? `<button class="btn btn-ghost btn-sm" data-solo-action="library">${icon('folder')}<span>Библиотека (${state.library.length})</span></button>` : ''}`,
    });
  } else {
    const authorsText = packAuthorsText(pack);
    packPanel.innerHTML = `
      <div class="pack-selected">
        ${packCoverHtml(pack)}
        <div class="pack-info">
          <div class="pack-meta">${packMetaHtml(pack)}</div>
          <h3>${esc(pack.title)}</h3>
          ${authorsText ? `<p class="pack-by">${esc(authorsText)}</p>` : ''}
          <div class="pack-actions">
            <button class="btn btn-secondary btn-sm" data-solo-action="library">${icon('folder')}<span>Сменить пак</span></button>
            <button class="btn btn-secondary btn-sm" data-solo-action="zip">${icon('upload')}<span>ZIP / видео</span></button>
            <button class="btn btn-secondary btn-sm" data-solo-action="gb">${icon('link')}<span>GameBanana</span></button>
          </div>
        </div>
      </div>`;
  }

  // Роли / персонажи пака
  const isDubPack = Boolean(pack && pack.format === 'dub');
  const rolesWrap = $('#solo-roles');
  const rolesLabel = $('#solo-roles-label');
  const rolesNote = $('#solo-roles-note');
  if (rolesWrap) {
    if (isDubPack) {
      rolesWrap.classList.add('character-chips');
      rolesWrap.innerHTML = characterChipsHtml(pack.characters);
    } else {
      rolesWrap.classList.remove('character-chips');
      rolesWrap.innerHTML = ROLE_COUNT_OPTIONS.map((n) => `<button type="button" data-role-count="${n}" class="${state.soloSettings.roleCount === n ? 'active' : ''}">${n}</button>`).join('');
    }
  }
  if (rolesLabel) rolesLabel.textContent = isDubPack ? 'Персонажи пака' : 'Сколько ролей';
  if (rolesNote) {
    rolesNote.textContent = isDubPack
      ? 'Ты один озвучишь всех персонажей — в списке реплик будет видно, кто говорит, а во время записи подсветится нужная роль.'
      : 'Ты озвучишь их все — по очереди. Подсказки появятся на экране съёмки.';
  }
  const keepBlock = $('#solo-keep-block');
  if (keepBlock) keepBlock.classList.toggle('hidden', isDubPack);
  const keep = $('#solo-keep');
  if (keep) {
    keep.checked = Boolean(state.soloSettings.keepOriginal);
    keep.disabled = !pack || isDubPack;
  }
  const subBlock = $('#solo-subtitle-block');
  if (subBlock) subBlock.classList.toggle('hidden', !isDubPack);
  if (isDubPack) {
    const translated = Array.isArray(pack.translations) ? pack.translations : [];
    let subLang = state.soloSettings.subtitleLang || 'original';
    if (subLang !== 'original' && !translated.includes(subLang)) subLang = 'original';
    const select = $('#solo-subtitle-lang');
    fillSubtitleSelect(select, pack, subLang, false);
    const subNote = $('#solo-subtitle-note');
    if (subNote) {
      subNote.textContent = subLang === 'original'
        ? 'Выбери язык — реплики переведутся, оригинал можно вернуть в любой момент.'
        : `Сейчас реплики показываются на языке: ${subtitleLangLabel(subLang)}. Можно вернуть оригинал.`;
    }
  }

  // Сцены
  const scenesWrap = $('#solo-scenes');
  if (scenesWrap) {
    if (!pack) {
      scenesWrap.innerHTML = '<div class="cues-empty">Сцены появятся здесь после выбора пака.</div>';
    } else {
      const selected = new Set(Array.isArray(state.soloSettings.sceneIds) ? state.soloSettings.sceneIds : pack.scenes.map((s) => s.id));
      scenesWrap.innerHTML = pack.scenes.map((scene, i) => sceneCardHtml(scene, i, pack.scenes.length, selected.has(scene.id), false)).join('');
    }
  }
  updateSoloActionState();
  updateMicUI();
}

function updateSoloActionState() {
  const pack = getPackById(state.soloSettings.packId);
  const selectedWrap = $('#solo-scenes');
  const selectedIds = pack ? Array.from(selectedWrap ? selectedWrap.querySelectorAll('.scene-card.selected') : []).map((el) => el.dataset.sceneId) : [];
  const count = selectedIds.length;
  const countEl = $('#solo-scene-count');
  if (countEl) countEl.textContent = pack ? `${count} из ${pack.scenes.length}` : '';
  const summary = $('#solo-summary');
  if (summary) {
    const roleN = packRoleCount(pack);
    if (!pack) summary.textContent = 'Пак не выбран';
    else if (!count) summary.textContent = 'Выбери хотя бы одну сцену';
    else if (pack.format === 'dub') {
      summary.textContent = `${pack.lineCount} ${plural(pack.lineCount, 'реплика', 'реплики', 'реплик')} · ${roleN} ${plural(roleN, 'роль', 'роли', 'ролей')} · ${durationText(pack.totalDuration)}`;
    } else {
      summary.textContent = `${count} ${plural(count, 'сцена', 'сцены', 'сцен')} · ${roleN} ${plural(roleN, 'роль', 'роли', 'ролей')} · ${durationText(pack.totalDuration)}`;
    }
  }
  const startBtn = $('#solo-start-btn');
  if (startBtn) startBtn.disabled = !pack || count === 0 || startBtn.classList.contains('is-busy');
  const allBtn = $('#solo-scenes-all');
  const noneBtn = $('#solo-scenes-none');
  if (allBtn) allBtn.disabled = !pack;
  if (noneBtn) noneBtn.disabled = !pack;
}

function setSoloScenes(selectedIds) {
  const pack = getPackById(state.soloSettings.packId);
  if (!pack) return;
  const valid = new Set(pack.scenes.map((s) => s.id));
  const ids = selectedIds.filter((id) => valid.has(id));
  state.soloSettings.sceneIds = ids;
  const wrap = $('#solo-scenes');
  if (wrap) {
    $$('.scene-card', wrap).forEach((card) => {
      const on = ids.includes(card.dataset.sceneId);
      card.classList.toggle('selected', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  updateSoloActionState();
}

async function startSoloFromSettings() {
  const pack = getPackById(state.soloSettings.packId);
  const sceneIds = selectedSoloScenes(pack).map((s) => s.id);
  if (!pack || !sceneIds.length) {
    toast('Выбери пак и хотя бы одну сцену.', 'error');
    return;
  }
  const btn = $('#solo-start-btn');
  setBusy(btn, true);
  ensureMic().catch(() => {});
  const translated = Array.isArray(pack.translations) ? pack.translations : [];
  const subLang = state.soloSettings.subtitleLang && state.soloSettings.subtitleLang !== 'original' && translated.includes(state.soloSettings.subtitleLang)
    ? state.soloSettings.subtitleLang
    : 'original';
  const settings = {
    packId: pack.id,
    roleCount: packRoleCount(pack),
    keepOriginal: pack.format === 'dub' ? true : Boolean(state.soloSettings.keepOriginal),
    sceneIds,
    subtitleLang: subLang,
  };
  try {
    const resp = await emitAck('solo:start', {
      ...settings,
      name: state.profile.name,
      color: state.profile.color,
    });
    state.playerId = resp.playerId;
    state.lastSoloSettings = settings;
    applyRoomState(resp.state);
    showScreen('roles');
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
    updateSoloActionState();
  }
}

/* --------------------------------------------------------------- MULTIPLAYER */
async function createRoomAction() {
  const btn = $('#btn-create-room');
  setBusy(btn, true);
  try {
    const resp = await emitAck('room:create', { name: state.profile.name, color: state.profile.color });
    state.playerId = resp.playerId;
    applyRoomState(resp.state);
    saveSession(resp.state.code, state.playerId);
    cleanupUrlQuery();
    showScreen('lobby');
    renderLobby();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
  }
}

async function joinRoomByCode(rawCode, opts = {}) {
  const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  const input = $('#join-code-input');
  if (input) input.value = code;
  if (code.length !== 4) {
    setJoinHint('Код комнаты состоит из 4 букв и цифр. Посмотри его в лобби у хоста.', true);
    if (!opts.auto) toast('Введи код комнаты из 4 символов.', 'error');
    return false;
  }
  const spectate = Boolean(opts.spectate);
  const btn = spectate ? $('#btn-spectate-join') : $('#btn-join-room');
  if (!opts.auto && !opts.fromConfirm) setBusy(spectate ? $('#btn-join-room') : btn, true);
  if (spectate) setBusy(btn, true);
  try {
    const resp = await emitAck('room:join', { code, name: state.profile.name, color: state.profile.color, spectate });
    state.playerId = resp.playerId;
    applyRoomState(resp.state);
    saveSession(resp.state.code, state.playerId);
    cleanupUrlQuery();
    showScreen('lobby');
    renderLobby();
    toast(spectate ? `Ты зашёл зрителем в комнату ${resp.state.code}.` : `Ты в лобби ${resp.state.code}.`, 'success');
    return true;
  } catch (err) {
    setJoinHint(err.message, true);
    if (state.screen !== 'multi') openMultiScreen(code);
    if (!opts.auto) toast(err.message, 'error');
    return false;
  } finally {
    if (!opts.auto) setBusy(btn, false);
  }
}

/* ------------------------------------------------------------------- лобби */
async function hostSetPack(packId) {
  try {
    const resp = await emitAck('room:setPack', { packId });
    applyRoomState(resp.state);
    if (state.screen === 'lobby') renderLobby();
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

async function hostSetConfig(patch) {
  try {
    const resp = await emitAck('room:setConfig', patch);
    applyRoomState(resp.state);
    if (state.screen === 'lobby') renderLobby();
    return true;
  } catch (err) {
    toast(err.message, 'error');
    if (state.room) renderLobby();
    return false;
  }
}

async function hostStartGame() {
  if (!isHost()) return;
  const btn = $('#btn-lobby-start');
  setBusy(btn, true);
  ensureMic().catch(() => {});
  try {
    const resp = await emitAck('room:start', {});
    applyRoomState(resp.state);
    showScreen('roles');
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
  }
}

async function hostReturnToLobby() {
  if (!isHost()) return;
  try {
    const resp = await emitAck('room:returnToLobby', {});
    if (resp.state) applyRoomState(resp.state);
    showScreen('lobby');
    renderLobby();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function lobbyLinkUrl(code) {
  const base = (state.info && (state.info.radminUrl || state.info.primaryUrl)) || location.origin;
  return `${String(base).replace(/\/+$/, '')}/?room=${code}`;
}

function renderLobby() {
  const room = state.room;
  if (!room || room.mode !== 'multi') return;
  const host = isHost();

  const code = room.code || '----';
  const codeEl = $('#lobby-code');
  if (codeEl) codeEl.textContent = code;
  const codeMini = $('#lobby-code-mini');
  if (codeMini) codeMini.textContent = code;
  const link = lobbyLinkUrl(code);
  const linkEl = $('#lobby-link');
  if (linkEl) linkEl.textContent = link;
  const radminUrl = state.info ? (state.info.radminUrl || state.info.primaryUrl) : '';
  const radminEl = $('#lobby-radmin');
  if (radminEl) {
    radminEl.textContent = state.info && state.info.radminUrl
      ? `Radmin VPN: ${state.info.radminUrl.replace(/^http:\/\//, '')}`
      : `Локальная сеть: ${radminUrl ? radminUrl.replace(/^http:\/\//, '') : 'не определена'}`;
  }

  // Игроки и зрители
  const playersWrap = $('#lobby-players');
  const countEl = $('#lobby-players-count');
  const activePlayers = room.players.filter((p) => !p.spectator);
  if (countEl) countEl.textContent = `${activePlayers.length} / ${state.info ? state.info.maxPlayers : 6}`;
  if (playersWrap) {
    playersWrap.innerHTML = [...activePlayers, ...room.players.filter((p) => p.spectator)].map((p) => `
      <li class="player-row${p.connected ? '' : ' offline'}${p.spectator ? ' spectator' : ''}">
        ${avatarHtml(p.name, p.color)}
        <span class="player-row-name">${esc(p.name)}</span>
        ${p.id === state.playerId ? '<span class="player-you">ТЫ</span>' : ''}
        ${p.spectator ? `<span class="player-badge spectator-badge">${icon('info')} зритель</span>` : ''}
        ${p.isHost ? `<span class="player-badge">${icon('crown')} хост</span>` : ''}
        ${p.connected ? '' : '<span class="player-badge" style="background:rgba(255,255,255,.08);color:var(--muted)">отключён</span>'}
      </li>`).join('');
  }
  const hint = $('#lobby-players-hint');
  if (hint) {
    const max = state.info ? state.info.maxPlayers : 6;
    hint.textContent = activePlayers.length >= max
      ? 'Лобби заполнено. Можно начинать!'
      : 'Позови друзей — им достаточно открыть ссылку выше или ввести код комнаты.';
  }
  const spectateBtn = $('#btn-spectate-join');
  if (spectateBtn) spectateBtn.classList.toggle('hidden', Boolean(activePlayers.find((p) => p.id === state.playerId)));

  // Пак
  const packPanel = $('#lobby-pack-panel');
  const pack = room.pack || null;
  if (packPanel) {
    if (!pack) {
      if (host) {
        packPanel.innerHTML = emptyPackPanelHtml({
          title: 'Выберите материал для озвучки',
          text: 'Возьмите готовый пак из библиотеки, импортируйте ZIP с видео или мод с GameBanana. Можно начать с демо-пака «Космический рейс».',
          actions: `
            <button class="btn btn-primary btn-sm" data-lobby-action="demo">${icon('sparkle')}<span>Демо-пак</span></button>
            <button class="btn btn-secondary btn-sm" data-lobby-action="library">${icon('folder')}<span>Из библиотеки</span></button>
            <button class="btn btn-secondary btn-sm" data-lobby-action="zip">${icon('upload')}<span>ZIP / видео</span></button>
            <button class="btn btn-secondary btn-sm" data-lobby-action="gb">${icon('link')}<span>GameBanana</span></button>`,
        });
      } else {
        packPanel.innerHTML = `
          <div class="pack-empty">
            <span class="pack-empty-icon">${icon('film')}</span>
            <div class="pack-empty-text">
              <h3>Хост выбирает материал</h3>
              <p>Как только он выберет пак или импортирует видео, здесь появятся сцены для озвучки. Можно проверить микрофон, пока ждёте.</p>
            </div>
          </div>`;
      }
    } else {
      const authorsText = packAuthorsText(pack);
      packPanel.innerHTML = `
        <div class="pack-selected">
          ${packCoverHtml(pack)}
          <div class="pack-info">
            <div class="pack-meta">${packMetaHtml(pack)}</div>
            <h3>${esc(pack.title)}</h3>
            ${authorsText ? `<p class="pack-by">${esc(authorsText)}</p>` : ''}
            ${host ? `
              <div class="pack-actions">
                <button class="btn btn-secondary btn-sm" data-lobby-action="library">${icon('folder')}<span>Сменить пак</span></button>
                <button class="btn btn-secondary btn-sm" data-lobby-action="zip">${icon('upload')}<span>ZIP / видео</span></button>
                <button class="btn btn-secondary btn-sm" data-lobby-action="gb">${icon('link')}<span>GameBanana</span></button>
              </div>` : `<p class="muted" style="font-size:13px">Пак выбрал хост. Сцены можно посмотреть ниже.</p>`}
          </div>
        </div>`;
    }
  }

  // Настройки
  const configPanel = $('#lobby-config-panel');
  if (configPanel) configPanel.classList.toggle('guest-view', !host);
  const hostTag = $('#lobby-host-tag');
  if (hostTag) hostTag.textContent = host ? 'только хост' : 'настройки хоста';

  const isDubPack = Boolean(pack && pack.format === 'dub');
  const effectiveRoles = isDubPack ? (pack.characterCount || (pack.characters ? pack.characters.length : 1)) : (room.effectiveRoleCount || room.config.roleCount);
  const rolesLabel = $('#lobby-roles-label');
  const rolesWrap = $('#lobby-roles');
  if (rolesLabel) rolesLabel.textContent = isDubPack ? 'Персонажи пака' : 'Сколько ролей';
  if (rolesWrap) {
    if (isDubPack) {
      rolesWrap.classList.add('character-chips');
      rolesWrap.innerHTML = characterChipsHtml(pack.characters);
    } else {
      rolesWrap.classList.remove('character-chips');
      rolesWrap.innerHTML = ROLE_COUNT_OPTIONS.map((n) => `<button type="button" data-role-count="${n}" class="${n === effectiveRoles ? 'active' : ''}" ${host ? '' : 'disabled'}>${n}</button>`).join('');
    }
  }
  const rolesNote = $('#lobby-roles-note');
  if (rolesNote) {
    if (isDubPack) {
      rolesNote.textContent = `В паке ${effectiveRoles} ${plural(effectiveRoles, 'персонаж', 'персонажа', 'персонажей')} — свободные роли можно раздать или взять нескольким игрокам.`;
    } else if (room.players.length > room.config.roleCount) {
      rolesNote.textContent = `Игроков ${room.players.length} — ролей будет ${effectiveRoles}, чтобы хватило каждому.`;
    } else {
      rolesNote.textContent = host
        ? 'Если игроков станет больше, ролей автоматически добавится.'
        : `Хост выбрал ${effectiveRoles} ${plural(effectiveRoles, 'роль', 'роли', 'ролей')}.`;
    }
  }
  const keepBlock = $('#lobby-keep-block');
  if (keepBlock) keepBlock.classList.toggle('hidden', isDubPack);
  const keep = $('#lobby-keep');
  if (keep) {
    keep.checked = isDubPack ? true : Boolean(room.config.keepOriginal);
    keep.disabled = !host || isDubPack;
  }
  const subBlock = $('#lobby-subtitle-block');
  if (subBlock) subBlock.classList.toggle('hidden', !isDubPack);
  if (isDubPack) {
    const curLang = room.config.subtitleLang || 'original';
    const subSelect = $('#lobby-subtitle-lang');
    fillSubtitleSelect(subSelect, pack, curLang, !host);
    const subNote = $('#lobby-subtitle-note');
    if (subNote) {
      if (curLang !== 'original') {
        subNote.textContent = `Сейчас реплики показываются на языке: ${subtitleLangLabel(curLang)}. Хост может вернуть оригинал.`;
      } else {
        subNote.textContent = host
          ? 'Выбери язык — реплики переведутся для всех игроков. Оригинал можно вернуть в любой момент.'
          : 'Хост может включить перевод субтитров.';
      }
    }
  }

  const scenesWrap = $('#lobby-scenes');
  const selectedIds = Array.isArray(room.config.sceneIds) ? room.config.sceneIds : [];
  const selectedSet = new Set(selectedIds);
  if (scenesWrap) {
    if (!pack) {
      scenesWrap.innerHTML = '<div class="cues-empty">Сначала выберите пак — его сцены появятся здесь.</div>';
    } else {
      scenesWrap.innerHTML = pack.scenes.map((scene, i) => sceneCardHtml(scene, i, pack.scenes.length, selectedSet.has(scene.id), !host)).join('');
    }
  }
  const sceneCount = $('#lobby-scene-count');
  if (sceneCount) sceneCount.textContent = pack ? `${selectedSet.size} из ${pack.scenes.length}` : '';
  const sceneActions = $('#lobby-scene-actions');
  if (sceneActions) sceneActions.classList.toggle('hidden', !host || !pack);

  // Нижняя панель
  const footerInfo = $('#lobby-footer-info');
  const startBtn = $('#btn-lobby-start');
  const guestWait = $('#lobby-guest-wait');
  const canStart = Boolean(pack && selectedSet.size > 0 && room.players.some((p) => p.connected));
  if (host) {
    if (guestWait) guestWait.classList.add('hidden');
    if (startBtn) {
      startBtn.classList.remove('hidden');
      startBtn.disabled = !canStart || startBtn.classList.contains('is-busy');
    }
    if (footerInfo) {
      if (!pack) footerInfo.textContent = 'Выберите пак или импортируйте видео, чтобы начать подготовку.';
      else if (!selectedSet.size) footerInfo.textContent = 'Отметьте хотя бы одну сцену для озвучки.';
      else if (isDubPack) {
        footerInfo.innerHTML = `<b>«${esc(pack.title)}» · ${pack.lineCount} ${plural(pack.lineCount, 'реплика', 'реплики', 'реплик')} · ${effectiveRoles} ${plural(effectiveRoles, 'роль', 'роли', 'ролей')} · ${room.players.length} ${plural(room.players.length, 'игрок', 'игрока', 'игроков')}</b> — всё готово, можно распределять роли.`;
      } else {
        footerInfo.innerHTML = `<b>${selectedSet.size} ${plural(selectedSet.size, 'сцена', 'сцены', 'сцен')} · ${effectiveRoles} ${plural(effectiveRoles, 'роль', 'роли', 'ролей')} · ${room.players.length} ${plural(room.players.length, 'игрок', 'игрока', 'игроков')}</b> — всё готово, можно распределять роли.`;
      }
    }
  } else {
    if (startBtn) startBtn.classList.add('hidden');
    if (guestWait) guestWait.classList.remove('hidden');
    if (footerInfo) {
      footerInfo.textContent = pack
        ? 'Хост настраивает игру. Как только он нажмёт «Раздать роли», начнётся выбор персонажей.'
        : 'Ждём, пока хост выберет пак или импортирует видео.';
    }
  }
  updateConnUI();
}

function renderLobbyIfNeeded() {
  if (state.screen === 'lobby' && state.room && state.room.phase === 'lobby') renderLobby();
}

/* -------------------------------------------------------------------- роли */
function currentRoleOwner(roleId) {
  return state.room && state.room.assignments ? state.room.assignments[roleId] || null : null;
}

function renderRoles() {
  const room = state.room;
  if (!room || !Array.isArray(room.roles) || !room.roles.length) return;
  const host = isHost();
  const solo = room.mode === 'solo';
  const roles = room.roles;
  const players = room.players;
  const assignments = room.assignments || {};

  const chip = $('#roles-room-chip');
  if (chip) chip.textContent = solo ? 'SOLO' : (room.code || '----');

  const kicker = $('#roles-kicker');
  const title = $('#roles-title');
  const subtitle = $('#roles-subtitle');
  if (kicker) kicker.textContent = solo ? 'ОДИНОЧНЫЙ ДУБЛЬ' : (host ? 'ТЫ — ХОСТ' : 'РАСПРЕДЕЛЕНИЕ РОЛЕЙ');
  if (title) title.textContent = solo ? 'Все роли — твои' : 'Кто кем будет?';
  if (subtitle) {
    subtitle.textContent = solo
      ? 'Ты — единственный актёр этой постановки. Игра будет подсвечивать, когда говорить за каждого героя, а микрофон запишет голос только в твои интервалы.'
      : host
        ? 'Нажми на свободную карточку, чтобы взять роль. Можно брать несколько, если игроков меньше, чем ролей. Когда все готовы — запускай съёмку.'
        : 'Выбери свободную роль — можно занять несколько карточек. Хост запустит съёмку, когда все будут готовы.';
  }

  let assignedCount = 0;
  let freeCount = 0;
  const grid = $('#roles-grid');
  if (grid) {
    grid.innerHTML = roles.map((role) => {
      const ownerId = assignments[role.id] || null;
      const owner = ownerId ? players.find((p) => p.id === ownerId) : null;
      const mine = ownerId === state.playerId;
      if (ownerId) assignedCount += 1; else freeCount += 1;
      const cls = ['role-card'];
      if (mine) cls.push('mine');
      if (owner && !mine) cls.push('taken');
      if (solo) cls.push('disabled');
      let ownerHtml = '';
      if (mine) {
        ownerHtml = `<span class="role-owner mine">${avatarHtml(owner ? owner.name : state.profile.name, owner ? owner.color : state.profile.color)}<span>${solo ? 'Твоя роль' : 'Твоя роль — нажми, чтобы освободить'}</span>${icon('check')}</span>`;
      } else if (owner) {
        ownerHtml = `<span class="role-owner taken">${avatarHtml(owner.name, owner.color)}<span>${esc(owner.name)}</span></span>`;
      } else {
        ownerHtml = `<span class="role-owner free">${icon('plus')}<span>Свободная роль — нажми, чтобы взять</span></span>`;
      }
      return `
        <button type="button" class="${cls.join(' ')}" data-role-id="${esc(role.id)}" style="--role-color:${esc(role.color)}" ${solo ? 'disabled' : ''}>
          <span class="role-card-top">
            <span class="role-shape">${String(role.index + 1).padStart(2, '0')}</span>
            <span class="role-tag">${esc(role.tag)}</span>
          </span>
          <h3>${esc(role.name)}</h3>
          <p>${esc(role.desc)}</p>
          ${ownerHtml}
        </button>`;
    }).join('');
  }

  const summary = $('#roles-summary');
  if (summary) {
    const scene = room.currentScene;
    const sceneText = scene ? `Сцена ${room.sceneIndex + 1} из ${room.totalScenes}: ${esc(sceneLabel(scene))}.` : '';
    if (solo) {
      summary.innerHTML = `<b>${roles.length} ${plural(roles.length, 'роль', 'роли', 'ролей')}</b> — все твои. ${sceneText}`;
    } else if (freeCount === 0) {
      summary.innerHTML = `<b>Все роли распределены.</b> ${host ? 'Можно начинать озвучку.' : 'Ждём, пока хост начнёт озвучку.'} ${sceneText}`;
    } else {
      summary.innerHTML = `<b>Свободных ролей: ${freeCount}.</b> ${host ? 'Нажми «Начать озвучку» — пустые роли раздадутся автоматически.' : 'Выбери свою или дождись старта — пустые роли раздадутся сами.'} ${sceneText}`;
    }
  }

  const fillBtn = $('#roles-fill-btn');
  const shuffleBtn = $('#roles-shuffle-btn');
  const beginBtn = $('#roles-begin-btn');
  const guestWait = $('#roles-guest-wait');
  const showHostTools = host && !solo;
  if (fillBtn) fillBtn.classList.toggle('hidden', !showHostTools);
  if (shuffleBtn) shuffleBtn.classList.toggle('hidden', !showHostTools);
  if (beginBtn) {
    beginBtn.classList.toggle('hidden', !host);
    beginBtn.disabled = !host || beginBtn.classList.contains('is-busy');
  }
  if (guestWait) guestWait.classList.toggle('hidden', host);
  updateMicUI();
}

async function claimRole(roleId) {
  if (!state.room || state.room.phase !== 'roles' || state.room.mode === 'solo') return;
  try {
    const resp = await emitAck('room:claimRole', { roleId });
    applyRoomState(resp.state);
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function fillRolesAction() {
  if (!isHost()) return;
  const btn = $('#roles-fill-btn');
  setBusy(btn, true);
  try {
    const resp = await emitAck('room:fillRoles', {});
    applyRoomState(resp.state);
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
  }
}

async function shuffleRolesAction() {
  if (!isHost()) return;
  const btn = $('#roles-shuffle-btn');
  setBusy(btn, true);
  try {
    const resp = await emitAck('room:shuffleRoles', {});
    applyRoomState(resp.state);
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
  }
}

async function beginSceneAction() {
  if (!isHost()) return;
  const btn = $('#roles-begin-btn');
  setBusy(btn, true);
  ensureMic().catch(() => {});
  try {
    const resp = await emitAck('room:beginScene', {});
    applyRoomState(resp.state);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    setBusy(btn, false);
    if (state.room && state.room.phase === 'roles') renderRoles();
  }
}

/* ------------------------------------------------------ обработка состояния */
function routeRoomState() {
  const room = state.room;
  if (!room) return;
  const active = state.screen;
  if (room.phase === 'lobby') {
    if (room.mode === 'multi') {
      if (active !== 'lobby') showScreen('lobby');
      renderLobby();
    }
    return;
  }
  if (room.phase === 'roles') {
    if (active !== 'roles') showScreen('roles');
    renderRoles();
    if (!isSpectator() && state.mic.status === 'idle') ensureMic().catch(() => {});
    return;
  }
  if (room.phase === 'finished') {
    if (active !== 'finished') {
      if (typeof stopResultVideo === 'function') stopResultVideo();
      showScreen('finished');
    }
    if (typeof renderFinished === 'function') renderFinished();
    return;
  }
  if (room.phase === 'result') {
    if (active !== 'studio' && active !== 'result') {
      if (typeof showResultFromState === 'function') showResultFromState();
    }
    return;
  }
  // recording / mixing: экран съёмки переключается по событию scene:countdown.
}

function handleRoomState(roomState) {
  if (!roomState) return;
  if (!state.playerId) return;
  applyRoomState(roomState);
  routeRoomState();
}

function handleRoomClosed() {
  const wasInRoom = Boolean(state.room) || ['lobby', 'roles', 'studio', 'result', 'finished'].includes(state.screen);
  if (!wasInRoom) return;
  resetToMenuLocal({ silent: true });
  toast('Комната закрыта.', 'info');
}

async function confirmLeaveCurrentScreen() {
  const room = state.room;
  if (!room) {
    resetToMenuLocal({ silent: true });
    return;
  }
  const solo = room.mode === 'solo';
  let title = 'Выйти?';
  let text = '';
  let okLabel = 'Выйти';
  if (room.phase === 'lobby') {
    const others = room.players.filter((p) => p.id !== state.playerId).length;
    title = 'Выйти из лобби?';
    if (isHost() && others === 0) text = 'Ты единственный в лобби — комната закроется.';
    else if (isHost()) text = 'Ты хост. Хостом станет следующий игрок, а лобби останется открытым.';
    else text = 'Ты сможешь вернуться по тому же коду, пока игра не началась.';
  } else if (room.phase === 'finished') {
    title = 'Выйти в меню?';
    text = solo ? 'Готовые сцены останутся на компьютере до следующего запуска.' : 'Если ты хост, управление комнатой перейдёт следующему игроку.';
  } else {
    title = solo ? 'Прервать дубль?' : 'Выйти из партии?';
    text = solo
      ? 'Текущая сцена и запись будут потеряны. Уже готовые сцены останутся в результатах до выхода.'
      : isHost()
        ? 'Ты хост. Партия продолжится без тебя, а хостом станет другой игрок. Текущая сцена будет озвучена без твоего голоса.'
        : 'Ты выйдешь из партии. Текущая сцена продолжится без твоего голоса, вернуться можно будет только в новое лобби.';
  }
  const ok = await confirmDialog({ title, text, okLabel, cancelLabel: 'Остаться', danger: room.phase !== 'lobby' });
  if (!ok) return;
  await leaveCurrentRoomAndGoMenu();
}

/* ------------------------------------------------- перевод субтитров (UI) */
async function applySoloSubtitleLang(lang) {
  const pack = getPackById(state.soloSettings.packId);
  if (!pack) return;
  const value = String(lang || 'original');
  if (value === 'original') {
    state.soloSettings.subtitleLang = 'original';
    saveSoloSettings();
    renderSolo();
    return;
  }
  const select = $('#solo-subtitle-lang');
  const note = $('#solo-subtitle-note');
  if (select) select.disabled = true;
  if (note) note.textContent = `Переводим реплики на ${subtitleLangLabel(value)}… Это может занять несколько секунд.`;
  try {
    const resp = await apiFetch(`/api/packs/${encodeURIComponent(pack.id)}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: value }),
    });
    if (resp && resp.pack) upsertLibraryPack(resp.pack);
    state.soloSettings.subtitleLang = value;
    saveSoloSettings();
    const n = Number(resp && resp.translated) || Number(pack.lineCount) || 0;
    toast(`Субтитры переведены: ${subtitleLangLabel(value)} (${n} ${plural(n, 'реплика', 'реплики', 'реплик')}).`, 'success');
  } catch (err) {
    toast(err.message || 'Не удалось перевести субтитры. Попробуйте позже.', 'error');
  }
  renderSolo();
}

async function applyLobbySubtitleLang(lang) {
  if (!state.room || !state.room.pack || !isHost()) return;
  const pack = state.room.pack;
  const value = String(lang || 'original');
  if (value === 'original') {
    try {
      const resp = await emitAck('room:setConfig', { subtitleLang: 'original' });
      applyRoomState(resp.state);
    } catch (err) {
      toast(err.message, 'error');
    }
    if (state.screen === 'lobby') renderLobby();
    return;
  }
  const select = $('#lobby-subtitle-lang');
  const note = $('#lobby-subtitle-note');
  if (select) select.disabled = true;
  if (note) note.textContent = `Переводим реплики на ${subtitleLangLabel(value)}… Это может занять несколько секунд.`;
  try {
    const resp = await apiFetch(`/api/packs/${encodeURIComponent(pack.id)}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: value }),
    });
    if (resp && resp.pack) upsertLibraryPack(resp.pack);
    const roomResp = await emitAck('room:setConfig', { subtitleLang: value });
    applyRoomState(roomResp.state);
    const n = Number(resp && resp.translated) || Number(pack.lineCount) || 0;
    toast(`Субтитры переведены: ${subtitleLangLabel(value)} (${n} ${plural(n, 'реплика', 'реплики', 'реплик')}).`, 'success');
  } catch (err) {
    toast(err.message || 'Не удалось перевести субтитры. Попробуйте позже.', 'error');
  }
  if (state.screen === 'lobby') renderLobby();
}

/* ---------------------------------------------------- привязка событий UI */
function initLobbyEvents() {
  // Профиль в шапках экранов
  $$('.js-profile-chip').forEach((btn) => btn.addEventListener('click', openProfileModal));

  // Главное меню
  const brandHome = $('#brand-home');
  if (brandHome) brandHome.addEventListener('click', (e) => { e.preventDefault(); if (state.screen === 'menu') window.scrollTo(0, 0); });
  const btnSolo = $('#btn-solo');
  if (btnSolo) btnSolo.addEventListener('click', openSoloScreen);
  const btnMulti = $('#btn-multi');
  if (btnMulti) btnMulti.addEventListener('click', () => openMultiScreen());
  const howto = $('#menu-howto-btn');
  if (howto) howto.addEventListener('click', () => openModal('modal-howto'));

  // Solo
  const soloBack = $('#solo-back-btn');
  if (soloBack) soloBack.addEventListener('click', () => { stopMic(); showScreen('menu'); updateMenuDynamic(); });
  const soloPackPanel = $('#solo-pack-panel');
  if (soloPackPanel) {
    soloPackPanel.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-solo-action]');
      if (!btn) return;
      const action = btn.dataset.soloAction;
      if (action === 'library') openLibrary('solo');
      else if (action === 'zip') openImportModal('solo', 'file');
      else if (action === 'gb') openImportModal('solo', 'gb');
      else if (action === 'demo') startDemoFlow('solo');
    });
  }
  const soloScenes = $('#solo-scenes');
  if (soloScenes) {
    soloScenes.addEventListener('click', (event) => {
      const card = event.target.closest('.scene-card');
      if (!card) return;
      const pack = getPackById(state.soloSettings.packId);
      if (!pack) return;
      const current = new Set(Array.isArray(state.soloSettings.sceneIds) ? state.soloSettings.sceneIds : pack.scenes.map((s) => s.id));
      const id = card.dataset.sceneId;
      if (current.has(id)) current.delete(id); else current.add(id);
      const ordered = pack.scenes.map((s) => s.id).filter((sid) => current.has(sid));
      setSoloScenes(ordered);
    });
  }
  const soloRoles = $('#solo-roles');
  if (soloRoles) {
    soloRoles.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-role-count]');
      if (!btn) return;
      state.soloSettings.roleCount = clamp(Number(btn.dataset.roleCount) || 3, 2, 6);
      saveSoloSettings();
      $$('button', soloRoles).forEach((b) => b.classList.toggle('active', b === btn));
      updateSoloActionState();
    });
  }
  const soloKeep = $('#solo-keep');
  if (soloKeep) soloKeep.addEventListener('change', () => { state.soloSettings.keepOriginal = soloKeep.checked; saveSoloSettings(); });
  const soloSubtitle = $('#solo-subtitle-lang');
  if (soloSubtitle) soloSubtitle.addEventListener('change', () => { applySoloSubtitleLang(soloSubtitle.value); });
  const soloAll = $('#solo-scenes-all');
  if (soloAll) soloAll.addEventListener('click', () => {
    const pack = getPackById(state.soloSettings.packId);
    if (pack) setSoloScenes(pack.scenes.map((s) => s.id));
  });
  const soloNone = $('#solo-scenes-none');
  if (soloNone) soloNone.addEventListener('click', () => setSoloScenes([]));
  const soloMic = $('#solo-mic-btn');
  if (soloMic) soloMic.addEventListener('click', handleMicButtonClick);
  const soloStart = $('#solo-start-btn');
  if (soloStart) soloStart.addEventListener('click', startSoloFromSettings);

  // Multiplayer: вход
  const multiBack = $('#multi-back-btn');
  if (multiBack) multiBack.addEventListener('click', () => { stopMic(); showScreen('menu'); updateMenuDynamic(); });
  const createBtn = $('#btn-create-room');
  if (createBtn) createBtn.addEventListener('click', createRoomAction);
  const joinBtn = $('#btn-join-room');
  if (joinBtn) joinBtn.addEventListener('click', () => joinRoomByCode($('#join-code-input').value));
  const spectateJoinBtn = $('#btn-spectate-join');
  if (spectateJoinBtn) {
    spectateJoinBtn.addEventListener('click', () => {
      const code = $('#join-code-input') ? $('#join-code-input').value : '';
      if (String(code || '').trim().length !== 4) {
        setJoinHint('Введи код комнаты из 4 символов, чтобы войти зрителем.', true);
        toast('Введи код комнаты из 4 символов.', 'error');
        return;
      }
      joinRoomByCode(code, { spectate: true });
    });
  }
  const joinInput = $('#join-code-input');
  if (joinInput) {
    joinInput.addEventListener('input', () => {
      const clean = joinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (joinInput.value !== clean) joinInput.value = clean;
      setJoinHint(clean.length === 4 ? 'Нажми «Войти» или Enter.' : 'Код состоит из 4 букв и цифр, например K7MP.', false);
    });
    joinInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); joinRoomByCode(joinInput.value); }
    });
  }
  const copyRadmin = $('#copy-radmin-address-btn');
  if (copyRadmin) copyRadmin.addEventListener('click', () => {
    const url = state.info ? (state.info.radminUrl || state.info.primaryUrl) : '';
    copyText(url, 'Адрес скопирован');
  });

  // Лобби
  const lobbyLeave = $('#lobby-leave-btn');
  if (lobbyLeave) lobbyLeave.addEventListener('click', confirmLeaveCurrentScreen);
  const copyLink = $('#copy-link-btn');
  if (copyLink) copyLink.addEventListener('click', () => {
    if (state.room) copyText(lobbyLinkUrl(state.room.code), 'Ссылка-приглашение скопирована');
  });
  const copyRadminLobby = $('#copy-radmin-btn');
  if (copyRadminLobby) copyRadminLobby.addEventListener('click', () => {
    const url = state.info ? (state.info.radminUrl || state.info.primaryUrl) : '';
    copyText(url, 'Radmin-адрес скопирован');
  });
  const lobbyPackPanel = $('#lobby-pack-panel');
  if (lobbyPackPanel) {
    lobbyPackPanel.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-lobby-action]');
      if (!btn || !isHost()) return;
      const action = btn.dataset.lobbyAction;
      if (action === 'library') openLibrary('lobby');
      else if (action === 'zip') openImportModal('lobby', 'file');
      else if (action === 'gb') openImportModal('lobby', 'gb');
      else if (action === 'demo') startDemoFlow('lobby');
    });
  }
  const lobbyRoles = $('#lobby-roles');
  if (lobbyRoles) {
    lobbyRoles.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-role-count]');
      if (!btn || btn.disabled || !isHost()) return;
      hostSetConfig({ roleCount: Number(btn.dataset.roleCount) });
    });
  }
  const lobbyKeep = $('#lobby-keep');
  if (lobbyKeep) {
    lobbyKeep.addEventListener('change', () => {
      if (!isHost()) return;
      hostSetConfig({ keepOriginal: lobbyKeep.checked });
    });
  }
  const lobbySubtitle = $('#lobby-subtitle-lang');
  if (lobbySubtitle) {
    lobbySubtitle.addEventListener('change', () => {
      if (!isHost()) return;
      applyLobbySubtitleLang(lobbySubtitle.value);
    });
  }
  const lobbyScenes = $('#lobby-scenes');
  if (lobbyScenes) {
    lobbyScenes.addEventListener('click', (event) => {
      const card = event.target.closest('.scene-card');
      if (!card || card.disabled || !isHost() || !state.room || !state.room.pack) return;
      const ids = state.room.config.sceneIds.slice();
      const id = card.dataset.sceneId;
      const idx = ids.indexOf(id);
      if (idx >= 0) {
        if (ids.length === 1) { toast('Нужна хотя бы одна сцена для озвучки.', 'info'); return; }
        ids.splice(idx, 1);
      } else {
        // сохраняем порядок пака
        const order = state.room.pack.scenes.map((s) => s.id);
        ids.push(id);
        ids.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      }
      hostSetConfig({ sceneIds: ids });
    });
  }
  const lobbyAll = $('#lobby-scenes-all');
  if (lobbyAll) lobbyAll.addEventListener('click', () => {
    if (!isHost() || !state.room || !state.room.pack) return;
    hostSetConfig({ sceneIds: state.room.pack.scenes.map((s) => s.id) });
  });
  const lobbyNone = $('#lobby-scenes-none');
  if (lobbyNone) lobbyNone.addEventListener('click', () => { toast('Нужна хотя бы одна сцена для озвучки.', 'info'); });
  const lobbyStart = $('#btn-lobby-start');
  if (lobbyStart) lobbyStart.addEventListener('click', hostStartGame);

  // Роли
  const rolesLeave = $('#roles-leave-btn');
  if (rolesLeave) rolesLeave.addEventListener('click', confirmLeaveCurrentScreen);
  const rolesGrid = $('#roles-grid');
  if (rolesGrid) {
    rolesGrid.addEventListener('click', (event) => {
      const card = event.target.closest('.role-card');
      if (!card || card.disabled) return;
      claimRole(card.dataset.roleId);
    });
  }
  const rolesFill = $('#roles-fill-btn');
  if (rolesFill) rolesFill.addEventListener('click', fillRolesAction);
  const rolesShuffle = $('#roles-shuffle-btn');
  if (rolesShuffle) rolesShuffle.addEventListener('click', shuffleRolesAction);
  const rolesBegin = $('#roles-begin-btn');
  if (rolesBegin) rolesBegin.addEventListener('click', beginSceneAction);
  const rolesMic = $('#roles-mic-btn');
  if (rolesMic) rolesMic.addEventListener('click', handleMicButtonClick);
}
