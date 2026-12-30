'use strict';

/* ==========================================================================
   Съёмочная площадка: ручная запись микрофона по кнопке/удержанию (R/Р),
   прослушивание и перезапись, отправка дорожки, ожидание сведения и экраны результата/финала.
   ========================================================================== */

const AUDIO_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

function pickAudioMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const mime of AUDIO_MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch (err) { /* noop */ }
  }
  return '';
}

function setRecPill(cls, text) {
  const pill = $('#studio-rec-pill');
  if (!pill) return;
  pill.className = `rec-pill${cls ? ` ${cls}` : ''}`;
  const label = pill.querySelector('span');
  if (label) label.textContent = text;
}

function setStatePill(text, cls = '', color = '') {
  const pill = $('#studio-state-pill');
  if (!pill) return;
  pill.textContent = text;
  pill.className = `hud-pill${cls ? ` ${cls}` : ''}`;
  if (color) {
    pill.style.background = color;
    pill.style.color = '#180d0a';
    pill.style.borderColor = '#180d0a';
  } else {
    pill.style.background = '';
    pill.style.color = '';
    pill.style.borderColor = '';
  }
}

function overlayPlayersHtml(take) {
  if (!take || !take.players) return '';
  return `<div class="overlay-players">${take.players.map((p) => {
    const st = take.localUploads.get(p.id) || 'waiting';
    const label = st === 'done' ? 'получено' : st === 'none' ? 'без голоса' : 'ждём';
    return `<span class="overlay-player ${st}">${avatarHtml(p.name, p.color)}<span>${esc(p.name)} · ${label}</span></span>`;
  }).join('')}</div>`;
}

function renderOverlayState(take) {
  if (!take || (state.take !== take && state.dubTake !== take)) return;
  const overlay = $('#studio-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden', 'clear', 'ready', 'line-ready');
  overlay.classList.add('dim');
  const isLines = state.dubTake === take;
  if (take.overlayKind === 'mixing') {
    const bars = Array.from({ length: 9 }, (_, i) => `<i style="height:${28 + ((i * 37) % 60)}%"></i>`).join('');
    overlay.innerHTML = `
      <div class="overlay-card">
        <div class="mix-wave">${bars}</div>
        <h3>Сводим звук…</h3>
        <p>${isLines
          ? 'Ставим твои реплики на их места в фильме и добавляем фоновую дорожку. Обычно это занимает несколько секунд — не закрывай вкладку.'
          : 'Складываем голоса с видео. Обычно это занимает пару секунд — не закрывай вкладку.'}</p>
      </div>`;
    return;
  }
  overlay.innerHTML = `
    <div class="overlay-card">
      <div class="overlay-spinner"></div>
      <h3>${esc(take.overlayMessage || 'Ждём остальных игроков…')}</h3>
      <p>${isLines
        ? 'Фильм начнёт сводиться, как только все закончат записывать свои реплики.'
        : 'Сцена начнёт сводиться, как только все голоса будут получены.'}</p>
      ${overlayPlayersHtml(take)}
    </div>`;
}

function renderUploadList() {
  const take = state.dubTake || state.take;
  const wrap = $('#studio-upload-list');
  if (!wrap || !take) return;
  const players = take.players || [];
  const done = players.filter((p) => (take.localUploads.get(p.id) || 'waiting') !== 'waiting').length;
  const countEl = $('#studio-upload-count');
  if (countEl) countEl.textContent = `${done} / ${players.length}`;
  wrap.innerHTML = players.map((p) => {
    const st = take.localUploads.get(p.id) || 'waiting';
    const label = st === 'done' ? 'получено' : st === 'none' ? 'без голоса' : 'ждём';
    return `<div class="upload-item ${st}">${avatarHtml(p.name, p.color)}<span class="upload-item-name">${esc(p.name)}${p.id === state.playerId ? ' (ты)' : ''}</span><span class="upload-status">${label}</span></div>`;
  }).join('');
}

/* ------------------------------------------------------- очистка и переходы */
function cleanupRecorderNodes(take) {
  if (!take || !take.pipeline) return;
  const pipe = take.pipeline;
  take.pipeline = null;
  try { if (state.mic.source) state.mic.source.disconnect(pipe.gain); } catch (err) { /* noop */ }
  try { pipe.gain.disconnect(); } catch (err) { /* noop */ }
}

function stopCuePreviewAudio() {
  if (state.cuePreviewAudio) {
    try { state.cuePreviewAudio.pause(); } catch (err) { /* noop */ }
    state.cuePreviewAudio = null;
  }
  state.cuePreviewIndex = -1;
  $$('#studio-cues .cue-play.playing').forEach((b) => b.classList.remove('playing'));
}

function toggleCuePreview(index) {
  const take = state.dubTake || state.take;
  if (!take) return;
  const cue = take.ownCues[index];
  if (!cue || !cue.audioUrl) return;
  if (state.cuePreviewAudio && state.cuePreviewIndex === index) {
    stopCuePreviewAudio();
    return;
  }
  stopCuePreviewAudio();
  const audio = new Audio(cue.audioUrl);
  state.cuePreviewAudio = audio;
  state.cuePreviewIndex = index;
  const btn = $(`#studio-cues .cue-play[data-cue-play="${index}"]`);
  if (btn) btn.classList.add('playing');
  audio.addEventListener('ended', () => { if (state.cuePreviewAudio === audio) stopCuePreviewAudio(); });
  audio.addEventListener('error', () => { if (state.cuePreviewAudio === audio) stopCuePreviewAudio(); });
  audio.play().catch(() => {
    if (state.cuePreviewAudio === audio) stopCuePreviewAudio();
    toast('Не удалось включить оригинал реплики.', 'error');
  });
}

function cleanupStudioTake() {
  const take = state.take;
  if (!take) return;
  stopCuePreviewAudio();
  state.take = null;
  take.aborted = true;
  take.attempt = (take.attempt || 0) + 1;
  clearTimeout(take.endTimer);
  clearTimeout(take.prepTimer);
  take.prepTimer = null;
  if (take.raf) cancelAnimationFrame(take.raf);
  if (take.video && take.onEnded) {
    try { take.video.removeEventListener('ended', take.onEnded); } catch (err) { /* noop */ }
  }
  const rec = take.recorder || (take.pipeline && take.pipeline.rec);
  if (rec) {
    try { rec.ondataavailable = null; rec.onstop = null; } catch (err) { /* noop */ }
    if (rec.state && rec.state !== 'inactive') {
      try { rec.stop(); } catch (err) { /* noop */ }
    }
  }
  cleanupRecorderNodes(take);
  stopPreviewAudio(take);
  hideStudioControls();
  const video = $('#studio-video');
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.removeAttribute('src');
    try { video.load(); } catch (err) { /* noop */ }
  }
  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.innerHTML = '';
    overlay.classList.remove('hidden', 'dim', 'clear', 'ready');
  }
  const track = $('#studio-track');
  if (track) track.innerHTML = '';
  const cues = $('#studio-cues');
  if (cues) cues.innerHTML = '';
  const legend = $('#studio-legend');
  if (legend) legend.innerHTML = '';
  const myroles = $('#studio-myroles');
  if (myroles) myroles.innerHTML = '';
  const uploads = $('#studio-upload-list');
  if (uploads) uploads.innerHTML = '';
  const caption = $('#studio-caption');
  if (caption) {
    caption.classList.add('hidden');
    caption.classList.remove('speak', 'prep');
  }
  const playhead = $('#studio-playhead');
  if (playhead) {
    playhead.classList.remove('live');
    playhead.style.left = '0%';
  }
  const motor = $('#motor-flash');
  if (motor) motor.classList.remove('show');
}

function discardStudioTake() {
  cleanupStudioTake();
  cleanupDubTake();
}

function stopResultVideo() {
  const video = $('#result-video');
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.removeAttribute('src');
    delete video.dataset.src;
    try { video.load(); } catch (err) { /* noop */ }
  }
}

function onBeforeScreenChange(prev, next) {
  if (prev === 'studio' && next !== 'studio') {
    discardStudioTake();
  }
  if (prev === 'result' && next !== 'result') {
    stopResultVideo();
    state.lastResultError = null;
  }
}

/* ------------------------------------------------------------ подготовка сцены */
function setRecordingStateBadge(text, cls) {
  setStatePill(text, cls);
}

function prepareStudioTake(payload) {
  const duration = Math.max(0.5, Number(payload.scene && payload.scene.duration) || 0.5);
  const roles = Array.isArray(payload.roles) ? payload.roles : [];
  const rawTimeline = Array.isArray(payload.timeline) ? payload.timeline : [];
  const isDubPack = payload.format === 'dub';
  const sceneKey = `${(payload.scene && payload.scene.id) || 'scene'}:${payload.index || 0}`;
  // В паках озвучки текст реплик настоящий (из txt-файлов пака) — банк шуточных фраз не подмешиваем.
  const timeline = (!isDubPack && window.DublLines && typeof window.DublLines.assignTimelineTexts === 'function')
    ? window.DublLines.assignTimelineTexts(rawTimeline, sceneKey)
    : rawTimeline;
  const roleByIndex = {};
  roles.forEach((r) => { roleByIndex[r.index] = r; });

  const room = state.room;
  const assignments = (room && room.assignments) || {};
  let ownRoleIndices;
  if (payload.mode === 'solo') {
    ownRoleIndices = new Set(roles.map((r) => r.index));
  } else {
    ownRoleIndices = new Set(roles.filter((r) => assignments[r.id] === state.playerId).map((r) => r.index));
  }

  const ownCues = timeline
    .filter((line) => ownRoleIndices.has(line.roleIndex))
    .sort((a, b) => a.start - b.start)
    .map((line, i) => ({
      ...line,
      cueIndex: i,
      roleName: (roleByIndex[line.roleIndex] && roleByIndex[line.roleIndex].name) || 'Роль',
      roleColor: (roleByIndex[line.roleIndex] && roleByIndex[line.roleIndex].color) || '#FFD166',
    }));

  const ownIntervals = [];
  for (const cue of ownCues) {
    const last = ownIntervals[ownIntervals.length - 1];
    if (last && cue.start - last.end < 0.3) last.end = Math.max(last.end, cue.end);
    else ownIntervals.push({ start: cue.start, end: cue.end });
  }

  let players = (room && Array.isArray(room.players) ? room.players.filter((p) => p.connected) : [])
    .map((p) => ({ id: p.id, name: p.name, color: p.color }));
  if (payload.mode === 'solo') {
    players = players.filter((p) => p.id === state.playerId);
  }
  if (!players.length) {
    players = [{ id: state.playerId || 'me', name: state.profile.name, color: state.profile.color }];
  }

  const localUploads = new Map();
  players.forEach((p) => localUploads.set(p.id, 'waiting'));

  const take = {
    token: payload.token,
    payload,
    duration,
    roles,
    roleByIndex,
    timeline,
    ownRoleIndices,
    ownCues,
    ownIntervals,
    players,
    localUploads,
    phase: 'ready',
    attempt: 0,
    started: false,
    finished: false,
    aborted: false,
    noTrack: false,
    sentLocal: false,
    sentTerminal: false,
    stopHandledForAttempt: -1,
    mixStarted: false,
    recorder: null,
    chunks: [],
    recorderMime: '',
    pipeline: null,
    startPerf: 0,
    raf: 0,
    endTimer: null,
    prepTimer: null,
    onEnded: null,
    lastCueKey: '',
    overlayKind: 'ready',
    overlayMessage: '',
    uploadState: 'idle',
    recordedBlob: null,
    recordedDuration: 0,
    previewUrl: null,
    pendingHold: null,
    recordingHoldOrigin: null,
    recordingStartedAt: 0,
    video: $('#studio-video'),
    stageDuration: duration,
  };
  state.take = take;

  // Заголовки и подписи
  const sceneTitle = $('#studio-scene-title');
  if (sceneTitle) sceneTitle.textContent = `Сцена ${payload.index + 1}: ${sceneLabel(payload.scene)}`;
  const packTitle = $('#studio-pack-title');
  if (packTitle) {
    const packName = room && room.pack ? room.pack.title : 'Дубль';
    packTitle.textContent = `${packName} · ${payload.mode === 'solo' ? 'Solo Play' : `комната ${room ? room.code : ''}`}`;
  }
  const progress = $('#studio-progress');
  if (progress) progress.textContent = `Сцена ${payload.index + 1} / ${payload.total}`;
  const durEl = $('#studio-duration');
  if (durEl) durEl.textContent = fmtSec(duration);
  const timeEl = $('#studio-time');
  if (timeEl) timeEl.textContent = '0,0 с';
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = ownCues.length ? 'Нажми «Записать» или зажми R / Р' : 'В этой сцене у тебя нет реплик';

  setRecPill('', 'REC');
  setStatePill('ГОТОВ К ЗАПИСИ', '');
  const motor = $('#motor-flash');
  if (motor) motor.classList.remove('show');
  const caption = $('#studio-caption');
  if (caption) {
    caption.classList.add('hidden');
    caption.classList.remove('speak', 'prep');
    caption.textContent = '';
  }

  // Видео стоит на первом кадре, пока игрок не нажмёт «Записать»
  const video = take.video;
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.muted = true;
    video.playsInline = true;
    video.src = payload.scene.url;
    video.style.display = 'block';
    try { video.load(); } catch (err) { /* noop */ }
    try { video.currentTime = 0; } catch (err) { /* noop */ }
  }

  // Легенда и тайминг
  const legend = $('#studio-legend');
  if (legend) {
    legend.innerHTML = roles.map((r) => `<span class="legend-item${ownRoleIndices.has(r.index) ? ' mine' : ''}" style="--role-color:${esc(r.color)}"><i></i>${esc(r.name)}${ownRoleIndices.has(r.index) ? ' · ты' : ''}</span>`).join('');
  }
  const track = $('#studio-track');
  if (track) {
    track.innerHTML = timeline.map((line, idx) => {
      const role = roleByIndex[line.roleIndex] || { name: 'Роль', color: '#FFD166' };
      const left = clamp((line.start / duration) * 100, 0, 100);
      const width = Math.max(1.4, ((line.end - line.start) / duration) * 100);
      const mine = ownRoleIndices.has(line.roleIndex);
      const title = `${role.name}: ${fmtSec(line.start)}–${fmtSec(line.end)}${line.text ? ` — ${line.text}` : ''}`;
      return `<span class="tl-block${mine ? ' mine' : ''}" data-line-index="${idx}" data-role-index="${line.roleIndex}" style="--role-color:${esc(role.color)};left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" title="${esc(title)}"></span>`;
    }).join('');
  }
  const playhead = $('#studio-playhead');
  if (playhead) {
    playhead.classList.remove('live');
    playhead.style.left = '0%';
  }

  // Мои роли
  const myRolesWrap = $('#studio-myroles');
  if (myRolesWrap) {
    if (!ownRoleIndices.size) {
      myRolesWrap.innerHTML = '<div class="cues-empty">В этой сцене у тебя нет ролей — запись не понадобится.</div>';
    } else {
      myRolesWrap.innerHTML = roles.filter((r) => ownRoleIndices.has(r.index)).map((r) => {
        const count = ownCues.filter((c) => c.roleIndex === r.index).length;
        return `<span class="myrole-chip" style="--role-color:${esc(r.color)}"><i></i><span>${esc(r.name)}</span><small>${count} ${plural(count, 'реплика', 'реплики', 'реплик')}</small></span>`;
      }).join('');
    }
  }

  // Список реплик
  const cuesEl = $('#studio-cues');
  const cuesCount = $('#studio-cues-count');
  if (cuesCount) cuesCount.textContent = ownCues.length ? `${ownCues.length} ${plural(ownCues.length, 'реплика', 'реплики', 'реплик')}` : 'нет реплик';
  if (cuesEl) {
    if (!ownCues.length) {
      cuesEl.innerHTML = '<li class="cues-empty">Твоих реплик в этой сцене нет — просто смотри и болей за команду.</li>';
    } else {
      cuesEl.innerHTML = ownCues.map((cue, i) => `
        <li class="cue-item" data-cue-index="${i}" style="--role-color:${esc(cue.roleColor)}">
          <span class="cue-time">${fmtSec(cue.start)}–${fmtSec(cue.end)}</span>
          <span class="cue-role"><i></i><span>${esc(cue.roleName)}</span></span>
          <span class="cue-status">${i + 1}</span>
          <span class="cue-main">
            ${cue.imageUrl ? `<img class="cue-thumb" src="${esc(cue.imageUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
            <span class="cue-text">${esc(cue.text || '')}</span>
          </span>
          ${cue.audioUrl ? `<button type="button" class="cue-play" data-cue-play="${i}" title="Прослушать, как реплика звучит в оригинале">${icon('play')}<span>Оригинал</span></button>` : ''}
        </li>`).join('');
    }
  }

  // Список голосов сцены
  renderUploadList();

  hideStudioControls();
  renderReadyOverlay(take);
  prepareRecorderPipeline(take);
}

function createRecorderPipeline() {
  const mic = state.mic;
  if (!mic.ctx || !mic.source || !mic.stream) return null;
  if (mic.ctx.state === 'suspended') mic.ctx.resume().catch(() => {});
  let gain = null;
  let dest = null;
  try {
    gain = mic.ctx.createGain();
    gain.gain.value = 0;
    dest = mic.ctx.createMediaStreamDestination();
    mic.source.connect(gain);
    gain.connect(dest);
    const mime = pickAudioMime();
    let rec;
    try {
      rec = new MediaRecorder(dest.stream, mime ? { mimeType: mime, audioBitsPerSecond: 128000 } : { audioBitsPerSecond: 128000 });
    } catch (err) {
      rec = new MediaRecorder(dest.stream);
    }
    return { ctx: mic.ctx, gain, dest, rec, mime: mime || rec.mimeType || 'audio/webm' };
  } catch (err) {
    try { if (gain) gain.disconnect(); } catch (e) { /* noop */ }
    return null;
  }
}

/* ---------------------------------------------------------- запись и отправка */
function prepareRecorderPipeline(take) {
  if (!take || state.take !== take || take.aborted || take.pipeline) return;
  const attach = () => {
    if (state.take !== take || take.aborted || take.pipeline) return;
    if (!state.mic.ctx || !state.mic.source || !state.mic.stream || !state.mic.stream.active) return;
    take.pipeline = createRecorderPipeline();
    if (!take.pipeline) return;
    if (take.phase === 'ready' && take.overlayKind === 'ready' && !take.pendingHold) {
      renderReadyOverlay(take);
    }
  };
  if (state.mic.status === 'ready' && state.mic.ctx && state.mic.source && state.mic.stream && state.mic.stream.active) {
    attach();
    return;
  }
  ensureMic().then(attach).catch(() => {
    if (state.take === take && !take.aborted && take.phase === 'ready') renderReadyOverlay(take);
  });
}

function renderReadyOverlay(take) {
  if (!take || state.take !== take) return;
  const overlay = $('#studio-overlay');
  if (!overlay) return;
  take.phase = 'ready';
  take.overlayKind = 'ready';
  take.pendingHold = null;
  take.recordingHoldOrigin = null;
  overlay.classList.remove('hidden', 'clear', 'dim');
  overlay.classList.add('ready');
  hideStudioControls();
  setRecPill('', 'REC');
  setStatePill('ГОТОВ К ЗАПИСИ', '');
  const caption = $('#studio-caption');
  if (caption) {
    caption.classList.add('hidden');
    caption.classList.remove('speak', 'prep');
    caption.textContent = '';
  }
  const playhead = $('#studio-playhead');
  if (playhead) {
    playhead.classList.remove('live');
    playhead.style.left = '0%';
  }
  const timeEl = $('#studio-time');
  if (timeEl) timeEl.textContent = '0,0 с';
  $$('#studio-track .tl-block').forEach((b) => b.classList.remove('active'));
  $$('#studio-cues .cue-item').forEach((li) => li.classList.remove('active', 'done', 'next'));
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = take.ownCues.length ? 'Нажми «Записать» или зажми R / Р' : 'В этой сцене у тебя нет реплик';

  if (!take.ownCues.length) {
    overlay.innerHTML = `
      <div class="overlay-card record-card">
        <div class="record-kicker">СЦЕНА ГОТОВА</div>
        <h3>У тебя нет реплик в этой сцене</h3>
        <p>Можно пропустить запись — сцена соберётся без твоего голоса, а остальные игроки озвучат свои роли.</p>
        <div class="review-actions">
          <button type="button" class="btn btn-primary btn-xl" data-studio-action="skip">${icon('arrow-right')}<span>Продолжить</span></button>
        </div>
      </div>`;
    return;
  }

  const micStatus = state.mic.status;
  const micProblem = micStatus === 'denied' || micStatus === 'unsupported';
  const hasOriginalAudio = take.ownCues.some((c) => c.audioUrl);
  const textHint = hasOriginalAudio
    ? 'Текст своих реплик — в списке «Реплики» справа; кнопка «Оригинал» рядом с репликой проигрывает исходную фразу. Во время записи текст крупно появится на плашке.'
    : 'Текст своих реплик смотри в списке «Реплики» справа, а во время записи он крупно появится на плашке.';
  const micNotice = micProblem
    ? `<div class="record-warning">${icon('mic')}<span>${micStatus === 'unsupported'
      ? 'Микрофон здесь недоступен: нужен Chrome или Edge и HTTPS-ссылка либо localhost. Можно попробовать снова или пропустить голос.'
      : 'Доступ к микрофону закрыт. Разреши его в адресной строке браузера и нажми «Записать» ещё раз — или пропусти голос.'}</span></div>
       <button type="button" class="btn btn-secondary btn-sm" data-studio-action="skip">${icon('arrow-right')}<span>Продолжить без голоса</span></button>`
    : `<div class="record-tip">Нажми или зажми кнопку либо клавишу <b>R / Р</b> — после секундной подготовки начнётся запись. ${textHint} После остановки дубль можно прослушать, при желании сдвинуть запись по волнам и перезаписать.</div>`;

  overlay.innerHTML = `
    <div class="record-ready">
      <div class="record-kicker">СЦЕНА ГОТОВА · РЕПЛИК: ${take.ownCues.length}</div>
      <button type="button" class="record-btn" id="studio-record-btn" aria-label="Начать запись">
        <span class="record-btn-dot"></span>
        <span class="record-btn-label">ЗАПИСАТЬ</span>
      </button>
      <div class="record-key-row"><kbd>R</kbd><span>/</span><kbd>Р</kbd><span>— нажми или зажми</span></div>
      ${micNotice}
    </div>`;
}

function beginManualRecording(origin) {
  const take = state.take;
  if (!take || state.screen !== 'studio' || take.aborted) return;
  if (take.phase === 'recording') {
    stopRecording(take);
    return;
  }
  if (take.phase !== 'ready') return;
  if (!take.ownCues.length) {
    sendNoTrack(take, 'В этой сцене у тебя нет реплик — голос не записывается.');
    return;
  }
  take.pendingHold = origin || null;
  take.phase = 'starting';
  take.overlayKind = 'starting';
  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.classList.remove('hidden', 'clear', 'ready', 'dim');
    overlay.innerHTML = `
      <div class="overlay-card">
        <div class="overlay-spinner"></div>
        <h3>Включаем микрофон…</h3>
        <p>Подтверди доступ в браузере, если появился запрос.</p>
      </div>`;
  }
  setStatePill('ПОДГОТОВКА', '');

  const startAttempt = () => {
    if (state.take !== take || take.aborted || take.phase !== 'starting') return;
    if (!take.pipeline && state.mic.status === 'ready' && state.mic.ctx && state.mic.source && state.mic.stream && state.mic.stream.active) {
      take.pipeline = createRecorderPipeline();
    }
    if (!take.pipeline || !state.mic.stream || !state.mic.stream.active) {
      take.phase = 'ready';
      take.pendingHold = null;
      renderReadyOverlay(take);
      toast('Не удалось получить доступ к микрофону. Разреши его в браузере или пропусти голос.', 'error', 5200);
      return;
    }
    // Секунда на подготовку перед началом записи.
    clearTimeout(take.prepTimer);
    take.prepTimer = null;
    const prepOverlay = $('#studio-overlay');
    if (prepOverlay) {
      prepOverlay.innerHTML = `
        <div class="overlay-card prep-card">
          <div class="countdown-label">ПРИГОТОВЬСЯ</div>
          <div class="countdown-num pop">1</div>
          <div class="countdown-hint">Запись начнётся через секунду…</div>
        </div>`;
    }
    setStatePill('ПРИГОТОВЬСЯ', '');
    take.prepTimer = setTimeout(() => {
      take.prepTimer = null;
      if (state.take !== take || take.aborted || take.phase !== 'starting') return;
      startRecording(take);
    }, STUDIO_PREP_MS);
  };

  if (state.mic.status === 'ready' && state.mic.ctx && state.mic.source && state.mic.stream && state.mic.stream.active) {
    Promise.resolve().then(startAttempt);
  } else {
    ensureMic().then(startAttempt).catch(() => {
      if (state.take !== take || take.aborted) return;
      take.phase = 'ready';
      take.pendingHold = null;
      renderReadyOverlay(take);
      toast('Не удалось получить доступ к микрофону. Разреши его в браузере или пропусти голос.', 'error', 5200);
    });
  }
}

function startRecording(take) {
  if (!take || state.take !== take || take.aborted || take.phase !== 'starting') return;
  const pipe = take.pipeline;
  const ctx = pipe && (pipe.ctx || state.mic.ctx);
  if (!pipe || !ctx || !state.mic.stream || !state.mic.stream.active) {
    take.phase = 'ready';
    take.pendingHold = null;
    renderReadyOverlay(take);
    return;
  }

  take.attempt += 1;
  const attempt = take.attempt;
  stopCuePreviewAudio();
  take.phase = 'recording';
  take.overlayKind = 'recording';
  take.started = true;
  take.finished = false;
  take.noTrack = false;
  take.sentLocal = false;
  take.stopHandledForAttempt = -1;
  take.chunks = [];
  take.recordedBlob = null;
  take.recordedDuration = 0;
  take.recorder = pipe.rec;
  take.recorderMime = pipe.mime || pipe.rec.mimeType || 'audio/webm';
  take.recordingHoldOrigin = take.pendingHold || null;
  take.pendingHold = null;
  take.recordingStartedAt = Date.now();
  take.lastCueKey = '';

  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const g = pipe.gain.gain;
  const now = ctx.currentTime + 0.04;
  try {
    g.cancelScheduledValues(0);
    g.setValueAtTime(0, ctx.currentTime);
    g.setValueAtTime(0, now);
    for (const iv of take.ownIntervals) {
      const s = Math.max(0, iv.start - 0.08);
      const e = Math.min(take.duration, iv.end + 0.12);
      const off = Math.max(s + 0.07, e);
      g.setValueAtTime(0, now + s);
      g.linearRampToValueAtTime(1, now + s + 0.045);
      g.setValueAtTime(1, now + off);
      g.linearRampToValueAtTime(0, now + off + 0.05);
    }
  } catch (err) { /* noop */ }

  pipe.rec.ondataavailable = (event) => {
    if (state.take !== take || take.attempt !== attempt) return;
    if (event.data && event.data.size > 0) take.chunks.push(event.data);
  };
  pipe.rec.onstop = () => onRecorderStopped(take, attempt);
  let startedRec = false;
  try { pipe.rec.start(250); startedRec = true; } catch (err) {
    try { pipe.rec.start(); startedRec = true; } catch (err2) { startedRec = false; }
  }
  if (!startedRec) {
    take.phase = 'ready';
    take.recordingHoldOrigin = null;
    cleanupRecorderNodes(take);
    take.pipeline = null;
    take.recorder = null;
    renderReadyOverlay(take);
    prepareRecorderPipeline(take);
    toast('Не удалось запустить запись. Попробуй ещё раз или пропусти голос.', 'error', 5000);
    return;
  }

  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.classList.remove('ready', 'dim', 'clear');
    overlay.innerHTML = '';
  }
  const motor = $('#motor-flash');
  if (motor) {
    motor.classList.remove('show');
    void motor.offsetWidth;
    motor.classList.add('show');
    setTimeout(() => { if (motor) motor.classList.remove('show'); }, 920);
  }
  showStudioControls();
  setRecPill('live', 'REC');
  setStatePill('ЗАПИСЬ', 'live');

  // Видео идёт с самого начала без звука; оригинал нужен только для финального сведения.
  const video = take.video;
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.muted = true;
    try { video.currentTime = 0; } catch (err) { /* noop */ }
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
    take.onEnded = () => stopRecording(take, { atEnd: true });
    video.addEventListener('ended', take.onEnded, { once: true });
  }

  const playhead = $('#studio-playhead');
  if (playhead) playhead.classList.remove('live');
  take.startPerf = performance.now();
  take.endTimer = setTimeout(() => stopRecording(take, { atEnd: true }), Math.round(take.duration * 1000) + 450);
  updateRecordingLoop(take);
}

function showStudioControls() {
  const el = $('#studio-controls');
  if (el) el.classList.remove('hidden');
}

function hideStudioControls() {
  const el = $('#studio-controls');
  if (el) el.classList.add('hidden');
}

function stopPreviewAudio(take) {
  const audio = $('#studio-review-audio');
  if (audio) {
    try { audio.pause(); } catch (err) { /* noop */ }
  }
  if (take && take.previewUrl) {
    try { URL.revokeObjectURL(take.previewUrl); } catch (err) { /* noop */ }
    take.previewUrl = null;
  }
}

function showReviewOverlay(take, { blob = null, empty = false } = {}) {
  if (!take || state.take !== take || take.aborted) return;
  take.phase = 'review';
  take.overlayKind = 'review';
  hideStudioControls();
  setRecPill('done', 'ДУБЛЬ ЗАПИСАН');
  setStatePill('ПРОВЕРЬ ЗАПИСЬ', 'done');
  const caption = $('#studio-caption');
  if (caption) caption.classList.add('hidden');
  const overlay = $('#studio-overlay');
  if (!overlay) return;

  if (take.previewUrl) {
    try { URL.revokeObjectURL(take.previewUrl); } catch (err) { /* noop */ }
    take.previewUrl = null;
  }
  let audioHtml = '';
  if (blob) {
    take.previewUrl = URL.createObjectURL(blob);
    audioHtml = `<audio class="review-audio" id="studio-review-audio" controls preload="metadata" src="${take.previewUrl}"></audio>`;
  }
  overlay.classList.remove('hidden', 'clear', 'ready');
  overlay.classList.add('dim');
  const durText = take.recordedDuration > 0 ? `Длительность записи: ${take.recordedDuration.toFixed(1).replace('.', ',')} с` : '';
  overlay.innerHTML = `
    <div class="overlay-card review-card">
      <div class="record-kicker">ДУБЛЬ ЗАПИСАН</div>
      <h3>${empty ? 'Запись получилась пустой' : 'Прослушай и реши'}</h3>
      ${audioHtml}
      <p>${empty ? 'Похоже, запись остановилась слишком рано. Попробуй ещё раз.' : 'Можно прослушать дубль, перезаписать его или отправить в сведение.'}</p>
      ${durText ? `<small class="review-meta">${durText}</small>` : ''}
      <div class="review-actions">
        ${blob ? `<button type="button" class="btn btn-primary btn-xl" data-studio-action="send">${icon('check')}<span>Отправить дубль</span></button>` : ''}
        <button type="button" class="btn btn-secondary" data-studio-action="rerecord">${icon('refresh')}<span>Перезаписать</span></button>
        <button type="button" class="btn btn-ghost btn-sm" data-studio-action="skip">Продолжить без голоса</button>
      </div>
      <div class="record-tip">Клавиша <b>R / Р</b> — сразу начать новую запись.</div>
    </div>`;
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = 'Прослушай дубль или перезапиши';
}

function resetTakeToReady(take, { start = false, origin = null } = {}) {
  if (!take || state.take !== take || take.aborted) return;
  if (take.sentTerminal || take.phase === 'sent' || take.phase === 'mixing') return;

  take.attempt += 1;
  const rec = take.recorder || (take.pipeline && take.pipeline.rec);
  if (rec) {
    try { rec.ondataavailable = null; rec.onstop = null; } catch (err) { /* noop */ }
    if (rec.state && rec.state !== 'inactive') {
      try { rec.stop(); } catch (err) { /* noop */ }
    }
  }
  cleanupRecorderNodes(take);
  take.recorder = null;
  if (take.raf) {
    cancelAnimationFrame(take.raf);
    take.raf = 0;
  }
  clearTimeout(take.endTimer);
  take.endTimer = null;
  clearTimeout(take.prepTimer);
  take.prepTimer = null;
  if (take.video) {
    if (take.onEnded) {
      try { take.video.removeEventListener('ended', take.onEnded); } catch (err) { /* noop */ }
      take.onEnded = null;
    }
    try { take.video.pause(); } catch (err) { /* noop */ }
    try { take.video.currentTime = 0; } catch (err) { /* noop */ }
  }
  stopPreviewAudio(take);
  take.chunks = [];
  take.recordedBlob = null;
  take.recordedDuration = 0;
  take.started = false;
  take.finished = false;
  take.stopHandledForAttempt = -1;
  take.pendingHold = null;
  take.recordingHoldOrigin = null;
  take.recordingStartedAt = 0;
  take.lastCueKey = '';
  renderReadyOverlay(take);
  prepareRecorderPipeline(take);
  if (start) beginManualRecording(origin);
}

function sendRecordedTake(take) {
  if (!take || state.take !== take || take.phase !== 'review') return;
  const blob = take.recordedBlob;
  if (!blob || blob.size < 600) {
    toast('Запись пустая — перезапиши дубль.', 'info');
    return;
  }
  const audio = $('#studio-review-audio');
  if (audio) {
    try { audio.pause(); } catch (err) { /* noop */ }
  }
  uploadTake(take, blob);
}

function setStudioCaption({ kicker, text, mode = 'prep', color = '#FFD166' }) {
  const caption = $('#studio-caption');
  if (!caption) return;
  caption.classList.remove('hidden');
  caption.classList.toggle('speak', mode === 'speak');
  caption.classList.toggle('prep', mode !== 'speak');
  caption.style.setProperty('--role-color', color);
  const kickerEl = document.createElement('span');
  kickerEl.className = 'caption-kicker';
  kickerEl.textContent = kicker;
  caption.replaceChildren(kickerEl);
  if (text) {
    const textEl = document.createElement('span');
    textEl.className = 'caption-text';
    textEl.textContent = text;
    caption.appendChild(textEl);
  }
}

function scrollActiveCueIntoView() {
  const list = $('#studio-cues');
  const activeEl = list && list.querySelector('.cue-item.active');
  if (!list || !activeEl) return;
  const listRect = list.getBoundingClientRect();
  const elRect = activeEl.getBoundingClientRect();
  if (elRect.top < listRect.top) list.scrollTop -= (listRect.top - elRect.top) + 8;
  else if (elRect.bottom > listRect.bottom) list.scrollTop += (elRect.bottom - listRect.bottom) + 8;
}

function updateRecordingLoop(take) {
  const loop = () => {
    if (!take || state.take !== take || take.aborted || take.phase !== 'recording') return;
    const elapsed = clamp((performance.now() - take.startPerf) / 1000, 0, take.duration);

    const playhead = $('#studio-playhead');
    if (playhead) {
      playhead.classList.add('live');
      playhead.style.left = `${clamp((elapsed / take.duration) * 100, 0, 100)}%`;
    }
    const timeEl = $('#studio-time');
    if (timeEl) timeEl.textContent = `${elapsed.toFixed(1).replace('.', ',')} с`;

    // Активная реплика на общей ленте
    let activeLine = -1;
    for (let i = 0; i < take.timeline.length; i += 1) {
      const line = take.timeline[i];
      if (elapsed >= line.start && elapsed <= line.end) { activeLine = i; break; }
    }
    $$('#studio-track .tl-block').forEach((block) => {
      const idx = Number(block.dataset.lineIndex);
      block.classList.toggle('active', idx === activeLine && !take.noTrack);
    });

    // Активная/следующая собственная реплика
    let activeCue = -1;
    let nextCue = -1;
    for (let i = 0; i < take.ownCues.length; i += 1) {
      const cue = take.ownCues[i];
      if (elapsed >= cue.start && elapsed <= cue.end) activeCue = i;
    }
    if (activeCue === -1) {
      for (let i = 0; i < take.ownCues.length; i += 1) {
        if (take.ownCues[i].start > elapsed) { nextCue = i; break; }
      }
    }
    const cueKey = `${activeCue}:${nextCue}`;
    if (take.lastCueKey !== cueKey) {
      take.lastCueKey = cueKey;
      $$('#studio-cues .cue-item').forEach((li) => {
        const i = Number(li.dataset.cueIndex);
        const cue = take.ownCues[i];
        const isDone = activeCue === -1 ? (cue && cue.end < elapsed) : i < activeCue;
        li.classList.toggle('active', i === activeCue);
        li.classList.toggle('done', Boolean(isDone));
        li.classList.toggle('next', i === nextCue);
      });
      scrollActiveCueIntoView();
    }

    const caption = $('#studio-caption');
    const hint = $('#studio-role-hint');
    if (take.noTrack) {
      if (caption) caption.classList.add('hidden');
    } else if (activeCue >= 0 && take.ownCues[activeCue]) {
      const cue = take.ownCues[activeCue];
      setStudioCaption({
        kicker: `ТВОЯ РЕПЛИКА · ${cue.roleName.toUpperCase()}`,
        text: cue.text || '',
        mode: 'speak',
        color: cue.roleColor,
      });
      setStatePill('ГОВОРИ!', '', cue.roleColor);
      if (hint) hint.textContent = `Твоя реплика: ${cue.roleName} — читай текст на плашке или говори своё!`;
    } else if (activeLine >= 0) {
      const line = take.timeline[activeLine];
      const role = take.roleByIndex[line.roleIndex] || { name: 'Роль', color: '#FFD166' };
      setStudioCaption({
        kicker: `ГОВОРИТ ${role.name.toUpperCase()}`,
        text: line.text || '',
        mode: 'prep',
        color: role.color,
      });
      setStatePill('ЗАПИСЬ', 'live');
      if (hint) hint.textContent = state.room && state.room.mode === 'solo' ? 'Слушай паузу и готовься' : 'Слушай и жди своей реплики';
    } else if (nextCue >= 0) {
      const cue = take.ownCues[nextCue];
      const left = Math.max(0, cue.start - elapsed);
      setStudioCaption({
        kicker: left <= 1.25
          ? `ГОТОВЬСЯ: ${cue.roleName.toUpperCase()} ЧЕРЕЗ ${left.toFixed(1).replace('.', ',')} С`
          : `СЛЕДУЮЩАЯ РЕПЛИКА — ${cue.roleName.toUpperCase()}`,
        text: cue.text || '',
        mode: 'prep',
        color: cue.roleColor,
      });
      setStatePill('ЗАПИСЬ', 'live');
      if (hint) hint.textContent = `Следующая реплика твоя: ${cue.roleName}`;
    } else {
      if (caption) caption.classList.add('hidden');
      setStatePill(elapsed < take.duration ? 'ЗАПИСЬ' : 'ГОТОВО', elapsed < take.duration ? 'live' : 'done');
      if (hint) hint.textContent = elapsed < take.duration ? 'Слушай и жди своей реплики' : 'Сцена доиграна';
    }

    take.raf = requestAnimationFrame(loop);
  };
  take.raf = requestAnimationFrame(loop);
}

function stopRecording(take) {
  if (!take || state.take !== take || take.aborted || take.phase !== 'recording') return;
  take.phase = 'stopping';
  take.finished = true;
  if (take.raf) {
    cancelAnimationFrame(take.raf);
    take.raf = 0;
  }
  clearTimeout(take.endTimer);
  take.endTimer = null;
  if (take.video) {
    if (take.onEnded) {
      try { take.video.removeEventListener('ended', take.onEnded); } catch (err) { /* noop */ }
      take.onEnded = null;
    }
    try { take.video.pause(); } catch (err) { /* noop */ }
  }
  take.recordingHoldOrigin = null;
  take.pendingHold = null;
  hideStudioControls();
  const caption = $('#studio-caption');
  if (caption) caption.classList.add('hidden');
  setRecPill('done', 'ГОТОВО');
  setStatePill('ЗАПИСЬ ОСТАНОВЛЕНА', 'done');
  const elapsed = take.startPerf ? clamp((performance.now() - take.startPerf) / 1000, 0, take.duration) : 0;
  take.recordedDuration = elapsed;
  const timeEl = $('#studio-time');
  if (timeEl) timeEl.textContent = `${elapsed.toFixed(1).replace('.', ',')} с`;
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = 'Обрабатываем запись…';
  const rec = take.recorder || (take.pipeline && take.pipeline.rec);
  const attempt = take.attempt;
  if (rec && rec.state && rec.state !== 'inactive') {
    try { rec.stop(); } catch (err) { onRecorderStopped(take, attempt); }
  } else {
    onRecorderStopped(take, attempt);
  }
}

function finishTake(take) {
  stopRecording(take);
}

function onRecorderStopped(take, attempt) {
  if (!take || state.take !== take || take.aborted) return;
  if (typeof attempt === 'number' && attempt !== take.attempt) return;
  if (take.stopHandledForAttempt === take.attempt) return;
  take.stopHandledForAttempt = take.attempt;
  if (take.mixStarted) return;
  const mime = (take.recorder && take.recorder.mimeType) || take.recorderMime || 'audio/webm';
  cleanupRecorderNodes(take);
  take.recorder = null;
  const blob = new Blob(take.chunks || [], { type: mime.split(';')[0] || 'audio/webm' });
  take.chunks = [];
  if (!blob.size || blob.size < 600) {
    take.recordedBlob = null;
    showReviewOverlay(take, { empty: true });
    return;
  }
  take.recordedBlob = blob;
  showReviewOverlay(take, { blob });
}

function sendNoTrack(take, message) {
  if (!take || state.take !== take) return;
  if (take.sentLocal || take.sentTerminal) return;
  take.attempt += 1;
  take.pendingHold = null;
  take.recordingHoldOrigin = null;
  if (take.raf) {
    cancelAnimationFrame(take.raf);
    take.raf = 0;
  }
  clearTimeout(take.endTimer);
  take.endTimer = null;
  const rec = take.recorder || (take.pipeline && take.pipeline.rec);
  if (rec) {
    try { rec.ondataavailable = null; rec.onstop = null; } catch (err) { /* noop */ }
    if (rec.state && rec.state !== 'inactive') {
      try { rec.stop(); } catch (err) { /* noop */ }
    }
  }
  cleanupRecorderNodes(take);
  take.recorder = null;
  if (take.video) {
    if (take.onEnded) {
      try { take.video.removeEventListener('ended', take.onEnded); } catch (err) { /* noop */ }
      take.onEnded = null;
    }
    try { take.video.pause(); } catch (err) { /* noop */ }
  }
  stopPreviewAudio(take);
  take.sentLocal = true;
  take.sentTerminal = true;
  take.noTrack = true;
  take.phase = 'sent';
  take.localUploads.set(state.playerId, 'none');
  take.overlayKind = 'waiting';
  take.overlayMessage = message || 'Ждём остальных игроков…';
  if (state.socket && state.socket.connected) {
    state.socket.emit('scene:noTrack', { token: take.token });
  }
  hideStudioControls();
  const caption = $('#studio-caption');
  if (caption) caption.classList.add('hidden');
  setRecPill('', 'БЕЗ ГОЛОСА');
  setStatePill('БЕЗ ГОЛОСА', '');
  renderUploadList();
  renderOverlayState(take);
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = take.ownIntervals.length ? 'Голос не записывается' : 'В этой сцене у тебя нет реплик';
}

async function uploadTake(take, blob) {
  if (!take || state.take !== take || take.aborted || !state.room) return;
  if (take.sentLocal || take.sentTerminal) return;
  take.attempt += 1;
  take.pendingHold = null;
  take.recordingHoldOrigin = null;
  take.phase = 'sent';
  take.overlayKind = 'waiting';
  take.uploadState = 'uploading';
  hideStudioControls();
  stopPreviewAudio(take);
  take.overlayMessage = 'Отправляем твою запись…';
  renderOverlayState(take);
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = 'Отправляем запись на сервер…';

  const form = new FormData();
  form.append('playerId', state.playerId);
  form.append('track', blob, 'track.webm');
  const url = `/api/rooms/${encodeURIComponent(state.room.code)}/scenes/${take.payload.index}/track`;
  let lastError = null;

  for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
    if (state.take !== take || take.aborted) return;
    try {
      const res = await fetch(url, { method: 'POST', body: form });
      let data = null;
      try { data = await res.json(); } catch (err) { /* noop */ }
      if (state.take !== take || take.aborted) return;
      if (res.ok && data && data.ok) {
        take.uploadState = 'uploaded';
        take.sentLocal = true;
        take.localUploads.set(state.playerId, 'done');
        take.overlayKind = 'waiting';
        take.overlayMessage = 'Запись получена! Ждём остальных игроков…';
        setRecPill('done', 'ОТПРАВЛЕНО');
        renderUploadList();
        renderOverlayState(take);
        return;
      }
      if (res.status === 409) {
        // Сцена уже сведена или голос уже принят — просто ждём результат.
        take.uploadState = 'uploaded';
        take.sentLocal = true;
        take.localUploads.set(state.playerId, 'done');
        renderUploadList();
        return;
      }
      lastError = new Error((data && data.error) || 'Не удалось отправить запись.');
    } catch (err) {
      lastError = err;
    }
    if (tryIndex === 0) await sleep(650);
  }
  if (state.take !== take || take.aborted) return;
  toast((lastError && lastError.message) || 'Не удалось отправить запись.', 'error');
  if (!take.sentLocal) sendNoTrack(take, 'Не удалось отправить запись — сцена продолжится без твоего голоса.');
}

/* ==========================================================================
   Паки озвучки: запись по репликам (каждая реплика — отдельная «сцена»).
   Игрок последовательно записывает свои реплики: кадр + текст + «Оригинал»,
   запись/стоп, прослушивание, перезапись, «Отправить и далее». Когда все
   реплики обработаны — «Завершить и отправить дубль», и сервер сводит фильм.
   ========================================================================== */

function hideStudioCaption() {
  const caption = $('#studio-caption');
  if (!caption) return;
  caption.classList.add('hidden');
  caption.classList.remove('speak', 'prep');
  caption.replaceChildren();
}

/* ---------------------------------------------- вырезка из видео для реплики
   Вместо статичного PNG на сцене играет настоящий кусок фильма, который
   озвучивается: от cue.start до cue.end, без звука, по кругу. При записи
   вырезка запускается с начала реплики, при остановке — замирает. */

function dubLineVideoEl() {
  return $('#studio-line-video');
}

function lineVideoSegment(dt, cue) {
  // Готовая вырезка реплики (файл из data/tmp/lineclips) играет с начала и целиком.
  if (cue && cue.clipUrl) {
    const len = Math.max(0.2, (Number(cue.end) || 0) - (Number(cue.start) || 0));
    return { start: 0, end: len };
  }
  const total = Math.max(0.5, Number(dt && dt.duration) || 0.5);
  const start = clamp(Number(cue && cue.start) || 0, 0, Math.max(0, total - 0.1));
  const rawEnd = Number(cue && cue.end);
  const end = clamp(Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + 1.2, start + 0.2, total);
  return { start, end };
}

function pauseDubLineVideo(dt) {
  if (dt && dt.videoRaf) {
    cancelAnimationFrame(dt.videoRaf);
    dt.videoRaf = 0;
  }
  const video = dubLineVideoEl();
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.classList.remove('recording');
  }
}

function dubLineVideoLoop(dt) {
  if (!dt || state.dubTake !== dt || dt.aborted) return;
  dt.videoRaf = 0;
  const video = dubLineVideoEl();
  const seg = dt.lineSegment;
  if (!video || !seg || video.classList.contains('hidden')) return;
  if (video.ended || video.currentTime >= seg.end - 0.02) {
    try { video.currentTime = seg.start; } catch (err) { /* noop */ }
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } else if (video.paused) {
    return;
  }
  dt.videoRaf = requestAnimationFrame(() => dubLineVideoLoop(dt));
}

function playDubLineVideo(dt) {
  const video = dubLineVideoEl();
  const seg = dt && dt.lineSegment;
  if (!video || !seg || video.classList.contains('hidden')) return;
  video.muted = true;
  video.playsInline = true;
  const begin = () => {
    if (!dt || state.dubTake !== dt || dt.aborted) return;
    if (video.currentTime < seg.start - 0.05 || video.currentTime >= seg.end - 0.02) {
      try { video.currentTime = seg.start; } catch (err) { /* noop */ }
    }
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
    if (!dt.videoRaf) dt.videoRaf = requestAnimationFrame(() => dubLineVideoLoop(dt));
  };
  if (video.readyState >= 1) begin();
  else {
    const onMeta = () => {
      video.removeEventListener('loadedmetadata', onMeta);
      begin();
    };
    video.addEventListener('loadedmetadata', onMeta);
  }
}

function restartDubLineVideo(dt) {
  const video = dubLineVideoEl();
  const seg = dt && dt.lineSegment;
  if (!video || !seg || video.classList.contains('hidden')) return;
  video.muted = true;
  const begin = () => {
    if (!dt || state.dubTake !== dt || dt.aborted) return;
    try { video.currentTime = seg.start; } catch (err) { /* noop */ }
    playDubLineVideo(dt);
  };
  if (video.readyState >= 1) begin();
  else {
    const onMeta = () => {
      video.removeEventListener('loadedmetadata', onMeta);
      begin();
    };
    video.addEventListener('loadedmetadata', onMeta);
  }
}

function showDubLineImageFallback(dt, cue) {
  const video = dubLineVideoEl();
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.classList.add('hidden');
    video.classList.remove('recording');
  }
  const img = $('#studio-line-image');
  if (!img) return;
  const sceneThumb = dt && dt.payload && dt.payload.scene && dt.payload.scene.thumbUrl;
  const src = (cue && cue.imageUrl) || sceneThumb || '';
  if (src) {
    img.src = src;
    img.classList.remove('hidden');
  } else {
    img.classList.add('hidden');
  }
  img.classList.remove('recording');
}

function configureDubLineVideo(dt, cue) {
  const video = dubLineVideoEl();
  const img = $('#studio-line-image');
  const scene = (dt && dt.payload && dt.payload.scene) || {};
  // Сначала пробуем отдельную вырезку реплики (data/tmp/lineclips), иначе — весь клип пака.
  const sceneUrl = (cue && cue.clipUrl) || scene.url || '';
  const token = (dt.videoToken || 0) + 1;
  dt.videoToken = token;
  dt.lineSegment = lineVideoSegment(dt, cue);
  pauseDubLineVideo(dt);
  if (!video || !sceneUrl) {
    showDubLineImageFallback(dt, cue);
    return;
  }
  if (img) img.classList.add('hidden');
  if (video.dataset.src !== sceneUrl) {
    video.dataset.src = sceneUrl;
    video.src = sceneUrl;
    try { video.load(); } catch (err) { /* noop */ }
  }
  video.muted = true;
  video.playsInline = true;
  video.classList.remove('hidden', 'recording');
  const seekAndPlay = () => {
    if (!dt || state.dubTake !== dt || dt.aborted || dt.videoToken !== token) return;
    try { video.currentTime = dt.lineSegment.start; } catch (err) { /* noop */ }
    playDubLineVideo(dt);
  };
  if (video.readyState >= 1) {
    seekAndPlay();
  } else {
    const onMeta = () => {
      video.removeEventListener('loadedmetadata', onMeta);
      seekAndPlay();
    };
    video.addEventListener('loadedmetadata', onMeta);
  }
}

function configureDubFinishVideo(dt) {
  pauseDubLineVideo(dt);
  dt.lineSegment = null;
  const video = dubLineVideoEl();
  const img = $('#studio-line-image');
  const scene = (dt && dt.payload && dt.payload.scene) || {};
  const sceneUrl = scene.url || '';
  if (video && sceneUrl) {
    if (video.dataset.src !== sceneUrl) {
      video.dataset.src = sceneUrl;
      video.src = sceneUrl;
      try { video.load(); } catch (err) { /* noop */ }
    }
    video.muted = true;
    video.classList.remove('hidden', 'recording');
    try { video.currentTime = 0; } catch (err) { /* noop */ }
    if (img) img.classList.add('hidden');
    return;
  }
  if (img && scene.thumbUrl) {
    img.src = scene.thumbUrl;
    img.classList.remove('hidden');
  }
}

function abortDubRecording(dt) {
  if (!dt) return;
  clearTimeout(dt.autoStopTimer);
  dt.autoStopTimer = null;
  clearTimeout(dt.prepTimer);
  dt.prepTimer = null;
  if (dt.raf) {
    cancelAnimationFrame(dt.raf);
    dt.raf = 0;
  }
  dt.pendingStop = false;
  const rec = dt.recorder;
  dt.recorder = null;
  if (rec) {
    try { rec.ondataavailable = null; rec.onstop = null; } catch (err) { /* noop */ }
    if (rec.state && rec.state !== 'inactive') {
      try { rec.stop(); } catch (err) { /* noop */ }
    }
  }
  pauseDubLineVideo(dt);
  const img = $('#studio-line-image');
  if (img) img.classList.remove('recording');
}

function cleanupDubTake() {
  const dt = state.dubTake;
  if (!dt) return;
  state.dubTake = null;
  dt.aborted = true;
  dt.attempt += 1;
  abortDubRecording(dt);
  revokeDubEffectUrl(dt);
  if (dt.previewUrl) {
    try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
    dt.previewUrl = null;
  }
  stopCuePreviewAudio();
  hideStudioControls();
  hideStudioCaption();
  const screen = $('#screen-studio');
  if (screen) screen.classList.remove('line-mode');
  const img = $('#studio-line-image');
  if (img) {
    img.classList.add('hidden');
    img.removeAttribute('src');
    img.classList.remove('recording');
  }
  const lineVideo = dubLineVideoEl();
  if (lineVideo) {
    pauseDubLineVideo(dt);
    lineVideo.classList.add('hidden');
    lineVideo.classList.remove('recording');
    lineVideo.removeAttribute('src');
    delete lineVideo.dataset.src;
    try { lineVideo.load(); } catch (err) { /* noop */ }
  }
  const video = $('#studio-video');
  if (video) video.classList.remove('hidden');
  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.innerHTML = '';
    overlay.classList.remove('hidden', 'dim', 'clear', 'ready', 'line-ready');
  }
  const cues = $('#studio-cues');
  if (cues) cues.innerHTML = '';
  const legend = $('#studio-legend');
  if (legend) legend.innerHTML = '';
  const myroles = $('#studio-myroles');
  if (myroles) myroles.innerHTML = '';
  const uploads = $('#studio-upload-list');
  if (uploads) uploads.innerHTML = '';
  const uploadCount = $('#studio-upload-count');
  if (uploadCount) uploadCount.textContent = '';
  const track = $('#studio-track');
  if (track) track.innerHTML = '';
  const playhead = $('#studio-playhead');
  if (playhead) {
    playhead.classList.remove('live');
    playhead.style.left = '0%';
  }
}

function renderDubHeader(dt) {
  const pack = state.room && state.room.pack;
  const total = dt.ownCues.length;
  const done = dt.ownCues.filter((c) => c.lineState !== 'todo').length;
  const cue = dt.ownCues[dt.currentIndex] || null;
  const sceneTitle = $('#studio-scene-title');
  if (sceneTitle) {
    sceneTitle.textContent = total
      ? `Реплика ${Math.min(dt.currentIndex + 1, total)} из ${total}: ${cue ? cue.roleName : ''}`
      : 'Реплик нет';
  }
  const packTitle = $('#studio-pack-title');
  if (packTitle) {
    packTitle.textContent = `${pack && pack.title ? pack.title : 'Дубль'} · ${dt.payload.mode === 'solo' ? 'Solo Play' : `комната ${state.room ? state.room.code : ''}`} · по репликам`;
  }
  const progress = $('#studio-progress');
  if (progress) progress.textContent = `${done} / ${total}`;
  const durationEl = $('#studio-duration');
  if (durationEl) durationEl.textContent = fmtClock(dt.duration);
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = 'Запиши реплику и подтверди — начнётся следующая';
  const legend = $('#studio-legend');
  if (legend) {
    legend.innerHTML = dt.roles.map((r) => `<span class="legend-item${dt.ownRoleIndices.has(r.index) ? ' mine' : ''}" style="--role-color:${esc(r.color)}"><i></i>${esc(r.name)}${dt.ownRoleIndices.has(r.index) ? ' · ты' : ''}</span>`).join('');
  }
}

function renderDubMyRoles(dt) {
  const wrap = $('#studio-myroles');
  if (!wrap) return;
  if (!dt.ownRoleIndices.size) {
    wrap.innerHTML = '<div class="cues-empty">В этом паке у тебя нет ролей — можно пропустить запись.</div>';
    return;
  }
  wrap.innerHTML = dt.roles.filter((r) => dt.ownRoleIndices.has(r.index)).map((r) => {
    const count = dt.ownCues.filter((c) => c.roleIndex === r.index).length;
    return `<span class="myrole-chip" style="--role-color:${esc(r.color)}"><i></i><span>${esc(r.name)}</span><small>${count} ${plural(count, 'реплика', 'реплики', 'реплик')}</small></span>`;
  }).join('');
}

function renderDubCuesList(dt) {
  if (!dt || state.dubTake !== dt) return;
  const cuesEl = $('#studio-cues');
  const cuesCount = $('#studio-cues-count');
  const total = dt.ownCues.length;
  const done = dt.ownCues.filter((c) => c.lineState !== 'todo').length;
  if (cuesCount) cuesCount.textContent = total ? `${done} / ${total} ${plural(total, 'реплика', 'реплики', 'реплик')}` : 'нет реплик';
  if (!cuesEl) return;
  if (!total) {
    cuesEl.innerHTML = '<li class="cues-empty">В этом паке тебе не досталось реплик — просто заверши запись.</li>';
    return;
  }
  const selectable = dt.phase === 'line' || dt.phase === 'finish';
  const activePhase = dt.phase === 'line' || dt.phase === 'recording' || dt.phase === 'stopping' || dt.phase === 'review';
  cuesEl.innerHTML = dt.ownCues.map((cue, i) => {
    const isActive = activePhase && i === dt.currentIndex;
    const stateTag = cue.lineState === 'recorded' ? 'записано' : (cue.lineState === 'skipped' ? 'оригинал' : '');
    const statusMark = cue.lineState === 'recorded' ? '✓' : (cue.lineState === 'skipped' ? '–' : String(i + 1));
    return `
      <li class="cue-item${isActive ? ' active' : ''}${cue.lineState === 'recorded' ? ' done' : ''}${cue.lineState === 'skipped' ? ' skipped' : ''}" data-cue-index="${i}" style="--role-color:${esc(cue.roleColor)}" ${selectable ? `data-select-cue="${i}"` : ''}>
        <span class="cue-time">${fmtClock(cue.start)}</span>
        <span class="cue-role"><i></i><span>${esc(cue.roleName)}</span></span>
        <span class="cue-status">${statusMark}</span>
        <span class="cue-main">
          ${cue.imageUrl ? `<img class="cue-thumb" src="${esc(cue.imageUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
          <span class="cue-text">${esc(cue.text || '')}${stateTag ? ` <em class="cue-state-tag">${stateTag}</em>` : ''}</span>
        </span>
        ${cue.audioUrl ? `<button type="button" class="cue-play" data-cue-play="${i}" title="Прослушать, как реплика звучит в оригинале">${icon('play')}<span>Оригинал</span></button>` : ''}
      </li>`;
  }).join('');
}

function startDubLineStudio(payload) {
  if (!payload || !state.room) return;
  const roles = Array.isArray(payload.roles) ? payload.roles : [];
  const timeline = Array.isArray(payload.timeline) ? payload.timeline : [];
  const roleByIndex = {};
  roles.forEach((r) => { roleByIndex[r.index] = r; });
  const assignments = state.room.assignments || {};
  let ownRoleIndices;
  if (payload.mode === 'solo') ownRoleIndices = new Set(roles.map((r) => r.index));
  else ownRoleIndices = new Set(roles.filter((r) => assignments[r.id] === state.playerId).map((r) => r.index));
  const ownCues = timeline
    .filter((line) => ownRoleIndices.has(line.roleIndex))
    .sort((a, b) => a.start - b.start)
    .map((line, i) => ({
      ...line,
      cueIndex: i,
      roleName: (roleByIndex[line.roleIndex] && roleByIndex[line.roleIndex].name) || line.character || 'Роль',
      roleColor: (roleByIndex[line.roleIndex] && roleByIndex[line.roleIndex].color) || '#FFD166',
      lineState: 'todo',
    }));
  let players = (state.room.players || []).filter((p) => p.connected).map((p) => ({ id: p.id, name: p.name, color: p.color }));
  if (payload.mode === 'solo') players = players.filter((p) => p.id === state.playerId);
  if (!players.length) players = [{ id: state.playerId || 'me', name: state.profile.name, color: state.profile.color }];
  const localUploads = new Map();
  players.forEach((p) => localUploads.set(p.id, 'waiting'));

  const dt = {
    token: payload.token,
    payload,
    duration: Math.max(0.5, Number(payload.scene && payload.scene.duration) || 0.5),
    roles, roleByIndex, timeline, ownRoleIndices, ownCues,
    players, localUploads,
    currentIndex: 0,
    phase: 'line',
    overlayKind: 'line',
    aborted: false,
    videoToken: 0,
    videoRaf: 0,
    lineSegment: null,
    attempt: 0,
    recorder: null,
    recMime: '',
    recStartedAt: 0,
    recStartedPerf: 0,
    recordingStartMs: 0,
    autoStopTimer: null,
    prepTimer: null,
    raf: 0,
    recHoldOrigin: null,
    pendingStop: false,
    shiftMs: 0,
    wave: null,
    waveToken: 0,
    effect: 'none',
    effectAudioUrl: null,
    rawBuffer: null,
    effectToken: 0,
    chunks: [],
    recordedBlob: null,
    previewUrl: null,
    recordedDuration: 0,
    uploading: false,
    lastPointerTs: 0,
    overlayMessage: '',
  };
  state.dubTake = dt;
  stopCuePreviewAudio();
  const screen = $('#screen-studio');
  if (screen) screen.classList.add('line-mode');
  const video = $('#studio-video');
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.classList.add('hidden');
    try { video.removeAttribute('src'); } catch (err) { /* noop */ }
  }
  const lineImg = $('#studio-line-image');
  if (lineImg) {
    lineImg.classList.add('hidden');
    lineImg.classList.remove('recording');
  }
  const lineVideo = dubLineVideoEl();
  if (lineVideo) {
    try { lineVideo.pause(); } catch (err) { /* noop */ }
    lineVideo.classList.add('hidden');
    lineVideo.classList.remove('recording');
  }
  hideStudioControls();
  hideStudioCaption();
  const overlay = $('#studio-overlay');
  if (overlay) overlay.classList.remove('hidden', 'dim', 'clear', 'ready', 'line-ready');
  renderDubMyRoles(dt);
  renderUploadList();
  if (!ownCues.length) {
    renderDubFinishOverlay(dt);
    return;
  }
  showDubLine(dt, 0);
}

function showDubLine(dt, index) {
  if (!dt || state.dubTake !== dt || dt.aborted) return;
  abortDubRecording(dt);
  stopCuePreviewAudio();
  if (dt.previewUrl) {
    try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
    dt.previewUrl = null;
  }
  dt.recordedBlob = null;
  dt.uploading = false;
  dt.shiftMs = 0;
  dt.wave = null;
  dt.waveToken = (dt.waveToken || 0) + 1;
  dt.effect = 'none';
  dt.effectToken = (dt.effectToken || 0) + 1;
  dt.rawBuffer = null;
  revokeDubEffectUrl(dt);
  const cue = dt.ownCues[index];
  if (!cue) return;
  dt.currentIndex = index;
  dt.phase = 'line';
  dt.overlayKind = 'line';
  hideStudioControls();
  hideStudioCaption();
  setRecPill('', 'РЕПЛИКА');
  setStatePill(cue.lineState === 'recorded' ? 'РЕПЛИКА ЗАПИСАНА' : 'ГОТОВ К ЗАПИСИ', cue.lineState === 'recorded' ? 'done' : '');
  configureDubLineVideo(dt, cue);
  if (state.screen !== 'studio') showScreen('studio');
  renderDubHeader(dt);
  renderDubCuesList(dt);
  renderDubLineOverlay(dt, cue);
}

function renderDubLineOverlay(dt, cue) {
  const overlay = $('#studio-overlay');
  if (!overlay) return;
  const isRecorded = cue.lineState === 'recorded';
  const isSkipped = cue.lineState === 'skipped';
  const anyTodo = dt.ownCues.some((c) => c.lineState === 'todo');
  const canBack = (isRecorded || isSkipped) && !anyTodo;
  overlay.classList.remove('hidden', 'clear', 'dim', 'ready');
  overlay.classList.add('line-ready');
  overlay.innerHTML = `
    <div class="line-card" style="--role-color:${esc(cue.roleColor)}">
      <div class="line-card-head">
        <span class="line-role"><i></i>${esc(cue.roleName)}</span>
        <span class="line-timing">${fmtClock(cue.start)} в фильме · ${fmtSec(Math.max(0.3, (Number(cue.end) || 0) - (Number(cue.start) || 0)))}</span>
      </div>
      <div class="line-text-big">${esc(cue.text || '')}</div>
      <div class="line-actions-row">
        ${cue.audioUrl ? `<button type="button" class="btn btn-secondary btn-sm" data-line-action="hear">${icon('play')}<span>Оригинал</span></button>` : ''}
        ${cue.lineState === 'todo' ? `<button type="button" class="link-btn line-skip-btn" data-line-action="skip">Пропустить — останется оригинал</button>` : ''}
        ${canBack ? `<button type="button" class="btn btn-secondary btn-sm" data-line-action="back-finish">${icon('arrow-left')}<span>К завершению</span></button>` : ''}
      </div>
      <button type="button" class="record-btn" id="dub-record-btn" aria-label="Начать запись реплики">
        <span class="record-btn-dot"></span>
        <span class="record-btn-label">${isRecorded ? 'ПЕРЕЗАПИСАТЬ' : 'ЗАПИСАТЬ'}</span>
      </button>
      <div class="record-key-row"><kbd>R</kbd><span>/</span><kbd>Р</kbd><span>— нажми или зажми</span></div>
      <div class="record-tip">Запиши только эту реплику — в фильме она встанет на своё место (${fmtClock(cue.start)}).${isSkipped ? ' Сейчас для неё останется оригинал.' : ''}</div>
    </div>`;
}

function renderDubLinePrepOverlay(dt, cue) {
  const overlay = $('#studio-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden', 'clear', 'dim', 'ready');
  overlay.classList.add('line-ready');
  overlay.innerHTML = `
    <div class="line-card prep-card" style="--role-color:${esc(cue.roleColor)}">
      <div class="line-card-head">
        <span class="line-role"><i></i>${esc(cue.roleName)}</span>
        <span class="line-timing">${fmtClock(cue.start)} в фильме · ${fmtSec(Math.max(0.3, (Number(cue.end) || 0) - (Number(cue.start) || 0)))}</span>
      </div>
      <div class="prep-main">
        <div class="prep-ring" aria-hidden="true">
          <svg class="prep-ring-svg" viewBox="0 0 120 120">
            <circle class="prep-ring-track" cx="60" cy="60" r="52"></circle>
            <circle class="prep-ring-bar" cx="60" cy="60" r="52"></circle>
          </svg>
          <span class="prep-ring-num pop">1</span>
        </div>
        <div class="prep-text-col">
          <div class="prep-label">ПРИГОТОВЬСЯ</div>
          <div class="line-text-big">${esc(cue.text || '')}</div>
          <div class="prep-hint">Запись начнётся через секунду — успей вдохнуть.</div>
        </div>
      </div>
      <button type="button" class="link-btn line-skip-btn prep-cancel-btn" data-line-action="cancel-prep"><kbd>R</kbd><span>Отменить</span></button>
    </div>`;
}

function cancelDubLinePrep(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'prep') return;
  clearTimeout(dt.prepTimer);
  dt.prepTimer = null;
  dt.recHoldOrigin = null;
  dt.phase = 'line';
  dt.overlayKind = 'line';
  showDubLine(dt, dt.currentIndex);
}

function renderDubReviewOverlay(dt) {
  if (!dt || state.dubTake !== dt || dt.aborted) return;
  const cue = dt.ownCues[dt.currentIndex];
  const overlay = $('#studio-overlay');
  if (!overlay || !cue) return;
  pauseDubLineVideo(dt);
  hideStudioControls();
  hideStudioCaption();
  overlay.classList.remove('hidden', 'clear', 'ready', 'line-ready');
  overlay.classList.add('dim');
  setRecPill('done', 'ДУБЛЬ ЗАПИСАН');
  setStatePill('ПРОВЕРЬ ЗАПИСЬ', 'done');
  const shiftMs = Number(dt.shiftMs) || 0;
  const shiftLabel = `${shiftMs > 0 ? '+' : ''}${shiftMs} мс`;
  overlay.innerHTML = `
    <div class="line-card review-card" style="--role-color:${esc(cue.roleColor)}">
      <div class="record-kicker">ПРОСЛУШАЙ ЗАПИСЬ · ${esc((cue.roleName || '').toUpperCase())}</div>
      <div class="line-text-recap">${esc(cue.text || '')}</div>
      <div class="match-box">
        <div class="match-head"><span>Оценка совпадения</span><b id="dub-match-score">—%</b></div>
        <div class="match-bar"><i id="dub-match-bar"></i></div>
      </div>
      <div class="wave-panel">
        <div class="wave-head">
          <span class="wave-title">Наложение звуковых волн</span>
          <span class="wave-legend">
            <span class="wave-lg orig"><i></i>Оригинал</span>
            <span class="wave-lg dub"><i></i>Твой дубль</span>
          </span>
        </div>
        <canvas id="dub-wave-canvas" class="wave-canvas" aria-label="Наложение звуковых волн: потяни мышкой, чтобы сдвинуть запись"></canvas>
        <div class="shift-row">
          <span class="shift-title">Сдвиг записи</span>
          <button type="button" class="shift-btn" id="dub-shift-prev" data-line-action="shift" data-shift="${-DUB_SHIFT_STEP_MS}" aria-label="Сдвинуть запись раньше">‹</button>
          <span class="shift-value" id="dub-shift-value">${shiftLabel}</span>
          <button type="button" class="shift-btn" id="dub-shift-next" data-line-action="shift" data-shift="${DUB_SHIFT_STEP_MS}" aria-label="Сдвинуть запись позже">›</button>
          <button type="button" class="shift-reset" id="dub-shift-reset" data-line-action="shift-reset">Сброс</button>
          <span class="shift-hint">или потяни волну мышкой</span>
        </div>
      </div>
      <div class="effect-row" id="dub-effect-row" role="group" aria-label="Голосовой эффект">
        <span class="effect-title">Голос</span>
        ${VOICE_EFFECTS.map((eff) => `<button type="button" class="effect-chip${eff.id === (dt.effect || 'none') ? ' active' : ''}" data-line-action="effect" data-effect="${eff.id}">${eff.name}</button>`).join('')}
      </div>
      <audio class="review-audio" id="dub-review-audio" controls src="${esc(dt.effectAudioUrl || dt.previewUrl || '')}"></audio>
      <div class="review-meta">Длительность: ${fmtSec(dt.recordedDuration)} · реплика ${dt.currentIndex + 1} из ${dt.ownCues.length}</div>
      <div class="review-hotkeys">← / → — сдвиг · Пробел — прослушать</div>
      <div class="review-actions">
        <button type="button" class="btn btn-secondary" data-line-action="rerecord">${icon('refresh')}<span>Перезаписать</span></button>
        <button type="button" class="btn btn-primary btn-xl" data-line-action="send">${icon('check')}<span>Отправить и далее</span></button>
      </div>
    </div>`;
  updateDubShiftButtons(dt);
  setupDubWaveDrag(dt);
  setupDubReviewWave(dt);
}

/* ------------------------------------- волны, оценка совпадения и сдвиг записи */

const VOICE_EFFECTS = [
  { id: 'none', name: 'Обычный' },
  { id: 'radio', name: 'Телефон' },
  { id: 'deep', name: 'Демон' },
  { id: 'chipmunk', name: 'Бурундук' },
  { id: 'robot', name: 'Робот' },
  { id: 'echo', name: 'Эхо' },
  { id: 'stadium', name: 'Стадион' },
];

function revokeDubEffectUrl(dt) {
  if (dt && dt.effectAudioUrl) {
    try { URL.revokeObjectURL(dt.effectAudioUrl); } catch (err) { /* noop */ }
    dt.effectAudioUrl = null;
  }
}

/** Кодирует AudioBuffer в WAV (PCM 16 бит) — для предпросмотра эффектов голоса. */
function encodeWavBlob(buffer) {
  const chs = buffer.numberOfChannels;
  const len = buffer.length;
  const sr = buffer.sampleRate;
  const blockAlign = chs * 2;
  const dataSize = len * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); writeStr(8, 'WAVE');
  writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, chs, true);
  view.setUint32(24, sr, true); view.setUint32(28, sr * blockAlign, true); view.setUint16(32, blockAlign, true); view.setUint16(34, 16, true);
  writeStr(36, 'data'); view.setUint32(40, dataSize, true);
  let off = 44;
  const chData = [];
  for (let c = 0; c < chs; c += 1) chData.push(buffer.getChannelData(c));
  for (let i = 0; i < len; i += 1) {
    for (let c = 0; c < chs; c += 1) {
      const s = Math.max(-1, Math.min(1, chData[c][i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return new Blob([ab], { type: 'audio/wav' });
}

/** Предпрослушивание дубля с выбранным голосовым эффектом (офлайн-рендер в браузере). */
async function renderDubEffectPreview(dt) {
  if (!dt) return;
  const effect = dt.effect || 'none';
  if (effect === 'none' || !dt.recordedBlob) {
    revokeDubEffectUrl(dt);
    const el = $('#dub-review-audio');
    if (el) {
      el.src = dt.previewUrl || '';
      try { el.load(); } catch (err) { /* noop */ }
    }
    return;
  }
  const token = (dt.effectToken || 0) + 1;
  dt.effectToken = token;
  try {
    const ctx = getStudioAudioContext();
    if (!ctx) return;
    if (!dt.rawBuffer) {
      const ab = await dt.recordedBlob.arrayBuffer();
      dt.rawBuffer = await ctx.decodeAudioData(ab);
    }
    if (state.dubTake !== dt || dt.effectToken !== token || dt.effect !== effect) return;
    const raw = dt.rawBuffer;
    const sr = raw.sampleRate;
    const rate = effect === 'deep' ? 0.82 : effect === 'chipmunk' ? 1.32 : 1;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const off = new OfflineCtx(2, Math.ceil(raw.length / rate) + Math.round(sr * 0.7), sr);
    const src = off.createBufferSource();
    src.buffer = raw;
    src.playbackRate.value = rate;
    let node = src;
    if (effect === 'radio') {
      const hp = off.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 350;
      const lp = off.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3200;
      node.connect(hp); node = hp; node.connect(lp); node = lp;
    } else if (effect === 'robot') {
      const bp = off.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1200; bp.Q.value = 0.9;
      const vca = off.createGain(); vca.gain.value = 0.55;
      const lfo = off.createOscillator(); lfo.type = 'sine'; lfo.frequency.value = 32;
      const lfoGain = off.createGain(); lfoGain.gain.value = 0.45;
      lfo.connect(lfoGain); lfoGain.connect(vca.gain); lfo.start(0);
      node.connect(bp); bp.connect(vca); node = vca;
    } else if (effect === 'echo' || effect === 'stadium') {
      const delay = off.createDelay(1); delay.delayTime.value = effect === 'echo' ? 0.14 : 0.12;
      const fb = off.createGain(); fb.gain.value = effect === 'echo' ? 0.35 : 0.3;
      const wet = off.createGain(); wet.gain.value = 0.45;
      node.connect(delay); delay.connect(fb); fb.connect(delay); delay.connect(wet);
      const dry = off.createGain(); dry.gain.value = 1;
      const sink = off.createGain();
      node.connect(dry); dry.connect(sink); wet.connect(sink);
      if (effect === 'stadium') {
        const delay2 = off.createDelay(1); delay2.delayTime.value = 0.24;
        const wet2 = off.createGain(); wet2.gain.value = 0.25;
        sink.connect(delay2); delay2.connect(wet2); wet2.connect(sink);
      }
      node = sink;
    }
    node.connect(off.destination);
    const rendered = await off.startRendering();
    if (state.dubTake !== dt || dt.effectToken !== token || dt.effect !== effect) return;
    revokeDubEffectUrl(dt);
    dt.effectAudioUrl = URL.createObjectURL(encodeWavBlob(rendered));
    const el = $('#dub-review-audio');
    if (el) {
      el.src = dt.effectAudioUrl;
      try { el.load(); } catch (err) { /* noop */ }
    }
  } catch (err) { /* предпросмотр не критичен */ }
}

function setDubEffect(dt, effectId) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
  const known = VOICE_EFFECTS.some((e) => e.id === effectId);
  dt.effect = known ? effectId : 'none';
  $$('#dub-effect-row .effect-chip').forEach((btn) => btn.classList.toggle('active', btn.dataset.effect === dt.effect));
  renderDubEffectPreview(dt);
}

function getStudioAudioContext() {
  if (!state.audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { state.audioCtx = new AC(); } catch (err) { return null; }
  }
  try { if (state.audioCtx.state === 'suspended') state.audioCtx.resume().catch(() => {}); } catch (err) { /* noop */ }
  return state.audioCtx;
}

/** Пики для рисования и огибающая (100 кадров/с) для оценки совпадения. */
function buildWaveAnalysis(buffer) {
  const sr = buffer.sampleRate || 48000;
  const length = buffer.length;
  const chs = Math.min(2, buffer.numberOfChannels || 1);
  const mono = new Float32Array(length);
  for (let c = 0; c < chs; c += 1) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < length; i += 1) mono[i] += data[i] / chs;
  }
  const duration = Math.max(0.05, Number(buffer.duration) || length / sr);

  const buckets = 420;
  const peaks = new Float32Array(buckets);
  const step = length / buckets;
  let maxPeak = 0;
  for (let b = 0; b < buckets; b += 1) {
    const from = Math.floor(b * step);
    const to = Math.min(length, Math.max(from + 1, Math.ceil((b + 1) * step)));
    let peak = 0;
    for (let i = from; i < to; i += 1) {
      const v = Math.abs(mono[i]);
      if (v > peak) peak = v;
    }
    peaks[b] = peak;
    if (peak > maxPeak) maxPeak = peak;
  }
  if (maxPeak > 0.0001) for (let b = 0; b < buckets; b += 1) peaks[b] = Math.min(1, peaks[b] / maxPeak);

  const hopSec = 0.01;
  const hopLen = Math.max(1, Math.round(sr * hopSec));
  const frames = Math.max(1, Math.ceil(length / hopLen));
  const env = new Float32Array(frames);
  let maxEnv = 0;
  for (let f = 0; f < frames; f += 1) {
    const from = f * hopLen;
    const to = Math.min(length, from + hopLen);
    let sum = 0;
    for (let i = from; i < to; i += 1) { const v = mono[i]; sum += v * v; }
    env[f] = Math.sqrt(sum / Math.max(1, to - from));
    if (env[f] > maxEnv) maxEnv = env[f];
  }
  if (maxEnv > 0.00001) for (let f = 0; f < frames; f += 1) env[f] /= maxEnv;
  return { duration, peaks, env, hopSec };
}

/** Корреляция огибающих оригинала и дубля с учётом сдвига (мс). */
function computeDubMatchScore(wave, shiftMs) {
  if (!wave || !wave.orig || !wave.dub) return null;
  const orig = wave.orig;
  const dub = wave.dub;
  const hop = orig.hopSec || 0.01;
  const n = orig.env.length;
  if (!n || !dub.env.length) return null;
  const lag = Math.round(((Number(shiftMs) || 0) / 1000) / hop);
  const O = new Float32Array(n);
  const U = new Float32Array(n);
  let meanO = 0;
  let meanU = 0;
  for (let f = 0; f < n; f += 1) {
    O[f] = orig.env[f];
    const j = f - lag;
    U[f] = (j >= 0 && j < dub.env.length) ? dub.env[j] : 0;
    meanO += O[f];
    meanU += U[f];
  }
  meanO /= n;
  meanU /= n;
  let cov = 0;
  let vo = 0;
  let vu = 0;
  for (let f = 0; f < n; f += 1) {
    const a = O[f] - meanO;
    const b = U[f] - meanU;
    cov += a * b;
    vo += a * a;
    vu += b * b;
  }
  if (vo < 1e-9 || vu < 1e-9) {
    // Ровные по громкости сигналы (тон, шум): сравниваем напрямую, без вычитания среднего.
    let dot = 0;
    let oo = 0;
    let uu = 0;
    for (let f = 0; f < n; f += 1) {
      dot += O[f] * U[f];
      oo += O[f] * O[f];
      uu += U[f] * U[f];
    }
    const flat = (oo > 1e-9 && uu > 1e-9) ? dot / Math.sqrt(oo * uu) : 0;
    return Math.max(0, Math.min(100, Math.round(flat * 100)));
  }
  const corr = cov / Math.sqrt(vo * vu);
  return Math.max(0, Math.min(100, Math.round(corr * 100)));
}

function renderDubMatch(dt) {
  const scoreEl = $('#dub-match-score');
  const barEl = $('#dub-match-bar');
  const wave = dt && dt.wave;
  let score = null;
  if (wave && wave.state === 'ready' && wave.orig && wave.dub) {
    score = computeDubMatchScore(wave, Number(dt.shiftMs) || 0);
  }
  if (scoreEl) scoreEl.textContent = score === null ? '—%' : `${score}%`;
  if (barEl) {
    barEl.style.width = score === null ? '0%' : `${Math.max(3, score)}%`;
    barEl.dataset.tone = score === null ? 'none' : score >= 75 ? 'great' : score >= 50 ? 'ok' : 'low';
  }
}

function updateDubShiftButtons(dt) {
  const shift = Number(dt && dt.shiftMs) || 0;
  const prev = $('#dub-shift-prev');
  const next = $('#dub-shift-next');
  if (prev) prev.disabled = shift <= -DUB_SHIFT_LIMIT_MS;
  if (next) next.disabled = shift >= DUB_SHIFT_LIMIT_MS;
}

function setDubShift(dt, value) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
  const next = Math.max(-DUB_SHIFT_LIMIT_MS, Math.min(DUB_SHIFT_LIMIT_MS, Math.round(Number(value) || 0)));
  dt.shiftMs = next;
  const valueEl = $('#dub-shift-value');
  if (valueEl) valueEl.textContent = `${next > 0 ? '+' : ''}${next} мс`;
  updateDubShiftButtons(dt);
  renderDubMatch(dt);
  renderDubWave(dt);
}

function adjustDubShift(dt, delta, reset = false) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
  const cur = Number(dt.shiftMs) || 0;
  setDubShift(dt, reset ? 0 : cur + (Number(delta) || 0));
}

/** Тянем волну мышкой (или пальцем) по горизонтали — сдвиг записи меняется на лету. */
function setupDubWaveDrag(dt) {
  const canvas = $('#dub-wave-canvas');
  if (!canvas) return;
  let drag = null;
  const end = (event) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    try { canvas.releasePointerCapture(drag.pointerId); } catch (err) { /* noop */ }
    drag = null;
    canvas.classList.remove('dragging');
  };
  canvas.addEventListener('pointerdown', (event) => {
    if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
    if (event.button !== undefined && event.button !== 0) return;
    if (!dt.wave || dt.wave.state !== 'ready') return;
    const cue = (dt.ownCues && dt.ownCues[dt.currentIndex]) || {};
    const lineDur = Math.max(0.4, (Number(cue.end) || 0) - (Number(cue.start) || 0) || 1);
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2) return;
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startShiftMs: Number(dt.shiftMs) || 0,
      cssW: rect.width,
      totalSec: lineDur + DUB_WAVE_CONTEXT_SEC * 2,
    };
    try { canvas.setPointerCapture(event.pointerId); } catch (err) { /* noop */ }
    canvas.classList.add('dragging');
    event.preventDefault();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
    const dx = event.clientX - drag.startX;
    const deltaMs = (dx / drag.cssW) * drag.totalSec * 1000;
    const next = drag.startShiftMs + deltaMs;
    if (next !== (Number(dt.shiftMs) || 0)) setDubShift(dt, next);
  });
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('lostpointercapture', end);
}

function drawWaveShape(g, peaks, x0, x1, mid, halfH, rgb, fillAlpha, strokeAlpha) {
  if (!peaks || !peaks.length || x1 - x0 < 2) return;
  const cols = Math.max(2, Math.round(x1 - x0));
  const top = new Array(cols + 1);
  for (let i = 0; i <= cols; i += 1) {
    const idx = Math.min(peaks.length - 1, Math.floor((i / cols) * peaks.length));
    top[i] = peaks[idx];
  }
  g.beginPath();
  for (let i = 0; i <= cols; i += 1) {
    const x = x0 + ((x1 - x0) * i) / cols;
    const y = mid - top[i] * halfH;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  for (let i = cols; i >= 0; i -= 1) {
    const x = x0 + ((x1 - x0) * i) / cols;
    g.lineTo(x, mid + top[i] * halfH);
  }
  g.closePath();
  g.fillStyle = `rgba(${rgb},${fillAlpha})`;
  g.fill();
  g.beginPath();
  for (let i = 0; i <= cols; i += 1) {
    const x = x0 + ((x1 - x0) * i) / cols;
    const y = mid - top[i] * halfH;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.strokeStyle = `rgba(${rgb},${strokeAlpha})`;
  g.lineWidth = 1.5;
  g.lineJoin = 'round';
  g.stroke();
}

function renderDubWave(dt) {
  const canvas = $('#dub-wave-canvas');
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(260, Math.round(rect.width || 640));
  const cssH = Math.max(78, Math.round(rect.height || 104));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const g = canvas.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, cssW, cssH);

  const cue = (dt && dt.ownCues && dt.ownCues[dt.currentIndex]) || {};
  const lineDur = Math.max(0.4, (Number(cue.end) || 0) - (Number(cue.start) || 0) || 1);
  const wave = dt && dt.wave;
  const ctxSec = DUB_WAVE_CONTEXT_SEC;
  const total = lineDur + ctxSec * 2;
  const padX = 10;
  const padTop = 8;
  const padBottom = 19;
  const W = cssW - padX * 2;
  const H = cssH - padTop - padBottom;
  const mid = padTop + H / 2;
  const halfH = H / 2 - 2;
  const xOf = (t) => padX + ((t + ctxSec) / total) * W;

  // Фон и окно реплики (от 0 до длительности)
  g.fillStyle = 'rgba(255,255,255,0.025)';
  g.fillRect(padX, padTop, W, H);
  const xStart = xOf(0);
  const xEnd = xOf(lineDur);
  g.fillStyle = 'rgba(255,255,255,0.05)';
  g.fillRect(xStart, padTop, Math.max(1, xEnd - xStart), H);

  // Базовая линия и границы окна
  g.strokeStyle = 'rgba(255,255,255,0.14)';
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(padX, Math.round(mid) + 0.5);
  g.lineTo(padX + W, Math.round(mid) + 0.5);
  g.stroke();
  g.setLineDash([4, 4]);
  g.strokeStyle = 'rgba(255,255,255,0.22)';
  for (const t of [0, lineDur]) {
    const x = Math.round(xOf(t)) + 0.5;
    g.beginPath();
    g.moveTo(x, padTop);
    g.lineTo(x, padTop + H);
    g.stroke();
  }
  g.setLineDash([]);

  // Оригинал — розовый
  if (wave && wave.orig) {
    const origDur = Math.min(wave.orig.duration, lineDur);
    drawWaveShape(g, wave.orig.peaks, Math.max(padX, xOf(0)), Math.min(padX + W, xOf(origDur)), mid, halfH, '255,143,177', 0.24, 0.9);
  }
  // Твой дубль — мятный, со сдвигом
  if (wave && wave.dub) {
    const shift = (Number(dt.shiftMs) || 0) / 1000;
    const d0 = shift;
    const d1 = shift + wave.dub.duration;
    const v0 = Math.max(-ctxSec, d0);
    const v1 = Math.min(lineDur + ctxSec, d1);
    if (v1 > v0) {
      const peaks = wave.dub.peaks;
      const from = Math.max(0, Math.floor(((v0 - d0) / wave.dub.duration) * peaks.length));
      const to = Math.min(peaks.length, Math.max(from + 1, Math.ceil(((v1 - d0) / wave.dub.duration) * peaks.length)));
      drawWaveShape(g, peaks.subarray(from, to), xOf(v0), xOf(v1), mid, halfH, '62,224,196', 0.22, 0.95);
    }
  }

  // Подписи времени
  g.font = '700 10px Manrope, "Segoe UI", sans-serif';
  g.fillStyle = 'rgba(174,166,200,0.85)';
  g.textBaseline = 'top';
  g.textAlign = 'left';
  g.fillText(`−${ctxSec.toFixed(0)} с`, padX, cssH - padBottom + 4);
  g.textAlign = 'center';
  g.fillText('0.0', xOf(0), cssH - padBottom + 4);
  g.fillText(`${lineDur.toFixed(1).replace('.', ',')} с`, xOf(lineDur), cssH - padBottom + 4);
  g.textAlign = 'right';
  g.fillText(`+${ctxSec.toFixed(0)} с`, padX + W, cssH - padBottom + 4);

  if (!wave || wave.state === 'loading') {
    g.fillStyle = 'rgba(174,166,200,0.75)';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = '700 11px Manrope, "Segoe UI", sans-serif';
    g.fillText('Строим волну…', padX + W / 2, mid - halfH * 0.55);
  } else if (wave.state === 'error') {
    g.fillStyle = 'rgba(255,143,177,0.85)';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = '700 11px Manrope, "Segoe UI", sans-serif';
    g.fillText('Не удалось разобрать звук для сравнения', padX + W / 2, mid - halfH * 0.55);
  }
}

async function setupDubReviewWave(dt) {
  if (!dt || state.dubTake !== dt) return;
  const cue = dt.ownCues[dt.currentIndex];
  const blob = dt.recordedBlob;
  if (!cue || !blob) {
    renderDubMatch(dt);
    renderDubWave(dt);
    return;
  }
  if (dt.wave && dt.wave.blob === blob && dt.wave.state === 'ready') {
    renderDubMatch(dt);
    renderDubWave(dt);
    return;
  }
  const token = (dt.waveToken || 0) + 1;
  dt.waveToken = token;
  const wave = { state: 'loading', orig: null, dub: null, blob };
  dt.wave = wave;
  renderDubMatch(dt);
  renderDubWave(dt);
  const ctx = getStudioAudioContext();
  if (!ctx) {
    wave.state = 'error';
    renderDubMatch(dt);
    renderDubWave(dt);
    return;
  }
  const origPromise = cue.audioUrl
    ? fetch(cue.audioUrl)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('orig fetch'))))
      .then((ab) => ctx.decodeAudioData(ab))
      .then((buf) => buildWaveAnalysis(buf))
      .catch(() => null)
    : Promise.resolve(null);
  const dubPromise = blob.arrayBuffer()
    .then((ab) => ctx.decodeAudioData(ab))
    .then((buf) => buildWaveAnalysis(buf))
    .catch(() => null);
  try {
    const [orig, dub] = await Promise.all([origPromise, dubPromise]);
    if (state.dubTake !== dt || dt.aborted || dt.waveToken !== token || dt.wave !== wave) return;
    wave.orig = orig || null;
    wave.dub = dub || null;
    wave.state = dub ? 'ready' : 'error';
    renderDubMatch(dt);
    renderDubWave(dt);
  } catch (err) {
    if (state.dubTake !== dt || dt.aborted || dt.waveToken !== token || dt.wave !== wave) return;
    wave.state = 'error';
    renderDubMatch(dt);
    renderDubWave(dt);
  }
}

function renderDubFinishOverlay(dt) {
  if (!dt || state.dubTake !== dt || dt.aborted) return;
  abortDubRecording(dt);
  stopCuePreviewAudio();
  dt.phase = 'finish';
  dt.overlayKind = 'finish';
  if (dt.previewUrl) {
    try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
    dt.previewUrl = null;
  }
  dt.recordedBlob = null;
  hideStudioControls();
  hideStudioCaption();
  const total = dt.ownCues.length;
  const recorded = dt.ownCues.filter((c) => c.lineState === 'recorded').length;
  const skipped = dt.ownCues.filter((c) => c.lineState === 'skipped').length;
  setRecPill('done', 'ГОТОВО');
  setStatePill(recorded ? 'ВСЕ РЕПЛИКИ ОБРАБОТАНЫ' : 'НЕТ ЗАПИСЕЙ', 'done');
  const overlay = $('#studio-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden', 'dim', 'clear', 'line-ready');
  overlay.classList.add('ready');
  configureDubFinishVideo(dt);
  renderDubHeader(dt);
  renderDubCuesList(dt);
  overlay.innerHTML = `
    <div class="line-card line-finish-card">
      <div class="record-kicker">${total ? `РЕПЛИК ОЗВУЧЕНО: ${recorded} ИЗ ${total}${skipped ? ` · ПРОПУЩЕНО: ${skipped}` : ''}` : 'У ТЕБЯ НЕТ РЕПЛИК В ЭТОМ ПАКЕ'}</div>
      <h3>${recorded ? 'Все твои реплики записаны!' : 'Ни одной реплики не записано'}</h3>
      <p>${recorded
        ? 'Нажми «Завершить и отправить дубль» — как только все игроки закончат, фильм соберётся целиком. Можно перезаписать любую реплику: выбери её в списке справа.'
        : 'Можно завершить — твои роли останутся в оригинальном озвучании, а остальные реплики озвучат другие игроки.'}</p>
      <div class="review-actions">
        <button type="button" class="btn btn-primary btn-xl" data-line-action="finish">${icon('check')}<span>Завершить и отправить${recorded ? ' дубль' : ''}</span></button>
      </div>
    </div>`;
}

function advanceDubLine(dt) {
  if (!dt || state.dubTake !== dt) return;
  const nextIdx = dt.ownCues.findIndex((c) => c.lineState === 'todo');
  if (nextIdx >= 0) {
    showDubLine(dt, nextIdx);
    return;
  }
  dt.currentIndex = Math.max(0, dt.ownCues.length - 1);
  renderDubFinishOverlay(dt);
}

function selectDubLine(index) {
  const dt = state.dubTake;
  if (!dt) return;
  if (dt.phase !== 'line' && dt.phase !== 'finish') return;
  if (!(index >= 0 && index < dt.ownCues.length)) return;
  showDubLine(dt, index);
}

function skipDubLine(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'line') return;
  const cue = dt.ownCues[dt.currentIndex];
  if (!cue || cue.lineState === 'recorded') return;
  abortDubRecording(dt);
  stopCuePreviewAudio();
  cue.lineState = 'skipped';
  renderDubCuesList(dt);
  advanceDubLine(dt);
}

function startDubLineRecording(origin) {
  const dt = state.dubTake;
  if (!dt || state.screen !== 'studio' || dt.aborted) return;
  if (dt.phase === 'recording') {
    stopDubLineRecording(dt);
    return;
  }
  if (dt.phase === 'prep') {
    cancelDubLinePrep(dt);
    return;
  }
  if (dt.phase !== 'line') return;
  const cue = dt.ownCues[dt.currentIndex];
  if (!cue) return;
  stopCuePreviewAudio();
  abortDubRecording(dt);
  dt.attempt += 1;
  const attempt = dt.attempt;
  dt.phase = 'prep';
  dt.overlayKind = 'line';
  dt.recHoldOrigin = origin || null;
  dt.pendingStop = false;
  dt.recordingStartMs = Date.now();
  dt.recStartedAt = dt.recordingStartMs;
  dt.shiftMs = 0;
  dt.wave = null;
  dt.waveToken = (dt.waveToken || 0) + 1;
  dt.recordedBlob = null;
  dt.recordedDuration = 0;
  if (dt.previewUrl) {
    try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
    dt.previewUrl = null;
  }
  setStatePill('ПРИГОТОВЬСЯ', '');
  // Микрофон готовим уже во время секундной паузы.
  if (!(state.mic.status === 'ready' && state.mic.stream && state.mic.stream.active)) {
    ensureMic().catch(() => {});
  }
  renderDubLinePrepOverlay(dt, cue);
  renderDubCuesList(dt);
  dt.prepTimer = setTimeout(() => {
    dt.prepTimer = null;
    if (state.dubTake !== dt || dt.aborted || dt.phase !== 'prep' || dt.attempt !== attempt) return;
    beginDubLineCapture(dt, attempt, cue);
  }, STUDIO_PREP_MS);
}

function beginDubLineCapture(dt, attempt, cue) {
  if (!dt || state.dubTake !== dt || dt.aborted || dt.phase !== 'prep' || dt.attempt !== attempt) return;
  dt.phase = 'recording';
  const nowMs = Date.now();
  dt.recStartedAt = nowMs;
  dt.recStartedPerf = performance.now();
  dt.chunks = [];
  dt.recordedBlob = null;
  dt.recordedDuration = 0;
  setStatePill('ПОДГОТОВКА', '');

  const startWithStream = () => {
    if (state.dubTake !== dt || dt.aborted || dt.phase !== 'recording' || dt.attempt !== attempt) return;
    if (!state.mic.stream || !state.mic.stream.active || typeof MediaRecorder === 'undefined') {
      dt.phase = 'line';
      showDubLine(dt, dt.currentIndex);
      toast('Не удалось получить доступ к микрофону. Разреши его в браузере или пропусти реплику.', 'error', 5200);
      return;
    }
    let rec = null;
    const mime = pickAudioMime();
    try {
      rec = new MediaRecorder(state.mic.stream, mime ? { mimeType: mime, audioBitsPerSecond: 128000 } : { audioBitsPerSecond: 128000 });
    } catch (err) {
      try { rec = new MediaRecorder(state.mic.stream); } catch (err2) { rec = null; }
    }
    if (!rec) {
      dt.phase = 'line';
      showDubLine(dt, dt.currentIndex);
      toast('Не удалось запустить запись. Попробуй ещё раз или пропусти реплику.', 'error', 5000);
      return;
    }
    dt.recorder = rec;
    dt.recMime = rec.mimeType || mime || 'audio/webm';
    rec.ondataavailable = (event) => {
      if (state.dubTake !== dt || dt.attempt !== attempt) return;
      if (event.data && event.data.size > 0) dt.chunks.push(event.data);
    };
    rec.onstop = () => onDubRecorderStopped(dt, attempt);
    try {
      rec.start(200);
    } catch (err) {
      try {
        rec.start();
      } catch (err2) {
        dt.recorder = null;
        dt.phase = 'line';
        showDubLine(dt, dt.currentIndex);
        toast('Не удалось запустить запись. Попробуй ещё раз или пропусти реплику.', 'error', 5000);
        return;
      }
    }
    if (state.dubTake !== dt || dt.phase !== 'recording' || dt.attempt !== attempt) return;
    dt.recStartedPerf = performance.now();
    const overlay = $('#studio-overlay');
    if (overlay) {
      // Скрываем мгновенно и очищаем: иначе карточка «Приготовься» на долю секунды
      // проявляется поверх субтитров записи.
      overlay.classList.add('hidden');
      overlay.classList.remove('line-ready', 'ready', 'dim', 'clear');
      overlay.innerHTML = '';
    }
    restartDubLineVideo(dt);
    const lineVideo = dubLineVideoEl();
    if (lineVideo && !lineVideo.classList.contains('hidden')) lineVideo.classList.add('recording');
    const img = $('#studio-line-image');
    if (img && !img.classList.contains('hidden')) img.classList.add('recording');
    showStudioControls();
    setRecPill('live', 'REC');
    setStatePill('ЗАПИСЬ', 'live');
    renderDubCuesList(dt);
    const caption = $('#studio-caption');
    if (caption) {
      caption.classList.remove('hidden', 'prep');
      caption.classList.add('speak');
      caption.style.setProperty('--role-color', cue.roleColor);
      caption.replaceChildren();
      const kicker = document.createElement('span');
      kicker.className = 'caption-kicker';
      kicker.textContent = `ЗАПИСЬ РЕПЛИКИ · ${cue.roleName.toUpperCase()}`;
      const textEl = document.createElement('span');
      textEl.className = 'caption-text';
      textEl.textContent = cue.text || '';
      caption.append(kicker, textEl);
    }
    const lineDur = Math.max(0.4, (Number(cue.end) - Number(cue.start)) || 1);
    dt.autoStopTimer = setTimeout(() => {
      if (state.dubTake === dt && dt.phase === 'recording' && dt.attempt === attempt) stopDubLineRecording(dt);
    }, Math.round((lineDur + 0.7) * 1000));
    const tick = () => {
      if (state.dubTake !== dt || dt.aborted || dt.phase !== 'recording' || dt.attempt !== attempt) return;
      const el = Math.max(0, (performance.now() - dt.recStartedPerf) / 1000);
      setStatePill(`ЗАПИСЬ · ${el.toFixed(1).replace('.', ',')} с`, 'live');
      dt.raf = requestAnimationFrame(tick);
    };
    dt.raf = requestAnimationFrame(tick);
    if (dt.pendingStop) {
      dt.pendingStop = false;
      stopDubLineRecording(dt);
    }
  };

  if (state.mic.status === 'ready' && state.mic.stream && state.mic.stream.active) {
    Promise.resolve().then(startWithStream);
  } else {
    ensureMic().then(startWithStream).catch(() => {
      if (state.dubTake !== dt || dt.aborted) return;
      dt.phase = 'line';
      showDubLine(dt, dt.currentIndex);
      toast('Не удалось получить доступ к микрофону. Разреши его в браузере или пропусти реплику.', 'error', 5200);
    });
  }
}

function stopDubLineRecording(dt) {
  if (!dt || state.dubTake !== dt || dt.aborted || dt.phase !== 'recording') return;
  clearTimeout(dt.autoStopTimer);
  dt.autoStopTimer = null;
  dt.recHoldOrigin = null;
  dt.recordedDuration = Math.max(0.05, (performance.now() - dt.recStartedPerf) / 1000);
  const rec = dt.recorder;
  if (!rec) {
    dt.pendingStop = true;
    return;
  }
  dt.phase = 'stopping';
  if (dt.raf) {
    cancelAnimationFrame(dt.raf);
    dt.raf = 0;
  }
  hideStudioControls();
  hideStudioCaption();
  pauseDubLineVideo(dt);
  const img = $('#studio-line-image');
  if (img) img.classList.remove('recording');
  setRecPill('done', 'ГОТОВО');
  setStatePill('ОБРАБОТКА ЗАПИСИ', 'done');
  try {
    rec.stop();
  } catch (err) {
    onDubRecorderStopped(dt, dt.attempt);
  }
}

function cancelDubRecording(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'recording') return;
  abortDubRecording(dt);
  hideStudioControls();
  hideStudioCaption();
  showDubLine(dt, dt.currentIndex);
}

function onDubRecorderStopped(dt, attempt) {
  if (!dt || state.dubTake !== dt || dt.aborted || dt.attempt !== attempt) return;
  pauseDubLineVideo(dt);
  const rec = dt.recorder;
  dt.recorder = null;
  const mime = (rec && rec.mimeType) || dt.recMime || 'audio/webm';
  const blob = new Blob(dt.chunks, { type: mime });
  dt.chunks = [];
  if (dt.raf) {
    cancelAnimationFrame(dt.raf);
    dt.raf = 0;
  }
  if (!blob || blob.size < 250) {
    dt.phase = 'line';
    showDubLine(dt, dt.currentIndex);
    toast('Запись получилась слишком короткой — попробуй ещё раз.', 'error');
    return;
  }
  dt.recordedBlob = blob;
  dt.recMime = mime;
  dt.shiftMs = 0;
  dt.wave = null;
  dt.waveToken = (dt.waveToken || 0) + 1;
  dt.effect = 'none';
  dt.effectToken = (dt.effectToken || 0) + 1;
  dt.rawBuffer = null;
  revokeDubEffectUrl(dt);
  dt.phase = 'review';
  dt.overlayKind = 'review';
  if (dt.previewUrl) {
    try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
  }
  dt.previewUrl = URL.createObjectURL(blob);
  renderDubCuesList(dt);
  renderDubReviewOverlay(dt);
}

function rerecordDubLine(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'review') return;
  abortDubRecording(dt);
  stopCuePreviewAudio();
  dt.phase = 'line';
  dt.overlayKind = 'line';
  startDubLineRecording(null);
}

async function uploadDubTake(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'review' || dt.uploading) return;
  const cue = dt.ownCues[dt.currentIndex];
  if (!cue || !dt.recordedBlob) return;
  const room = state.room;
  if (!room) return;
  dt.uploading = true;
  dt.phase = 'uploading';
  const audio = $('#dub-review-audio');
  if (audio) {
    try { audio.pause(); } catch (err) { /* noop */ }
  }
  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.innerHTML = `
      <div class="overlay-card">
        <div class="overlay-spinner"></div>
        <h3>Отправляем реплику…</h3>
        <p>Секунду…</p>
      </div>`;
    overlay.classList.remove('line-ready', 'ready');
    overlay.classList.add('dim');
  }
  setStatePill('ОТПРАВКА', '');
  try {
    let matchScore = '';
    if (dt.wave && dt.wave.state === 'ready' && dt.wave.orig && dt.wave.dub) {
      const sc = computeDubMatchScore(dt.wave, Number(dt.shiftMs) || 0);
      if (sc !== null) matchScore = String(sc);
    }
    const form = new FormData();
    form.append('playerId', state.playerId);
    form.append('token', dt.token);
    form.append('shiftMs', String(Math.round(Number(dt.shiftMs) || 0)));
    if (matchScore !== '') form.append('matchScore', matchScore);
    form.append('effect', dt.effect || 'none');
    const isOgg = /ogg/i.test(dt.recMime || '');
    form.append('track', dt.recordedBlob, `${cue.id}.${isOgg ? 'ogg' : 'webm'}`);
    const res = await fetch(`/api/rooms/${encodeURIComponent(room.code)}/dub/lines/${encodeURIComponent(cue.id)}/take`, { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Не удалось отправить реплику.');
    if (state.dubTake !== dt || dt.aborted) return;
    cue.lineState = 'recorded';
    dt.uploading = false;
    if (dt.previewUrl) {
      try { URL.revokeObjectURL(dt.previewUrl); } catch (err) { /* noop */ }
      dt.previewUrl = null;
    }
    dt.recordedBlob = null;
    dt.rawBuffer = null;
    revokeDubEffectUrl(dt);
    renderDubCuesList(dt);
    advanceDubLine(dt);
  } catch (err) {
    if (state.dubTake !== dt || dt.aborted) return;
    dt.uploading = false;
    dt.phase = 'review';
    renderDubReviewOverlay(dt);
    toast(err.message || 'Не удалось отправить реплику. Попробуй ещё раз.', 'error');
  }
}

async function finishDubTake(dt) {
  if (!dt || state.dubTake !== dt || dt.phase !== 'finish') return;
  dt.phase = 'waiting';
  dt.overlayKind = 'waiting';
  dt.overlayMessage = 'Твои реплики отправлены! Ждём остальных игроков…';
  hideStudioControls();
  hideStudioCaption();
  setRecPill('done', 'ОТПРАВЛЕНО');
  setStatePill('ЖДЁМ ОСТАЛЬНЫХ', '');
  renderDubCuesList(dt);
  renderOverlayState(dt);
  try {
    await emitAck('dub:finish', { token: dt.token });
  } catch (err) {
    if (state.dubTake !== dt || dt.aborted) return;
    dt.phase = 'finish';
    dt.overlayKind = 'finish';
    renderDubFinishOverlay(dt);
    toast(err.message || 'Не удалось завершить дубль. Попробуй ещё раз.', 'error');
  }
}

function handleDubHoldRelease(origin) {
  const dt = state.dubTake;
  if (!dt) return;
  if (dt.recHoldOrigin === origin) {
    const held = Date.now() - (dt.recordingStartMs || Date.now());
    dt.recHoldOrigin = null;
    if (dt.phase === 'recording' && held >= STUDIO_HOLD_MS) stopDubLineRecording(dt);
  }
}

/* --------------------------------------------------- события сервера: съёмка */
function startSpectatorStudio(payload) {
  state.lastResult = null;
  state.lastResultError = null;
  const screen = $('#screen-studio');
  if (screen) screen.classList.remove('line-mode');
  const video = $('#studio-video');
  if (video) {
    try { video.pause(); } catch (err) { /* noop */ }
    video.classList.add('hidden');
  }
  const lineVideo = dubLineVideoEl();
  if (lineVideo) {
    try { lineVideo.pause(); } catch (err) { /* noop */ }
    lineVideo.classList.add('hidden');
  }
  const img = $('#studio-line-image');
  if (img) img.classList.add('hidden');
  hideStudioControls();
  hideStudioCaption();
  const sceneTitle = $('#studio-scene-title');
  if (sceneTitle) sceneTitle.textContent = `Сцена ${Number(payload.index || 0) + 1} из ${payload.total || 1}: ${sceneLabel(payload.scene)}`;
  const packTitle = $('#studio-pack-title');
  if (packTitle) {
    const packName = state.room && state.room.pack ? state.room.pack.title : 'Дубль';
    packTitle.textContent = `${packName} · комната ${state.room ? state.room.code : ''} · ты зритель`;
  }
  const progress = $('#studio-progress');
  if (progress) progress.textContent = `${Number(payload.index || 0) + 1} / ${payload.total || 1}`;
  setRecPill('', 'ЗРИТЕЛЬ');
  setStatePill('ИДЁТ ЗАПИСЬ', '');
  const overlay = $('#studio-overlay');
  if (overlay) {
    overlay.classList.remove('hidden', 'clear', 'ready', 'line-ready');
    overlay.classList.add('dim');
    overlay.innerHTML = `
      <div class="line-card spectate-card">
        <div class="record-kicker">ТЫ ЗРИТЕЛЬ</div>
        <h3>Идёт запись сцены</h3>
        <p>Игроки озвучивают свои роли. Сразу после сведения начнётся премьера — сможешь проголосовать и поставить реакции.</p>
      </div>`;
  }
  const cues = $('#studio-cues');
  if (cues) cues.innerHTML = '<li class="cues-empty">Ты зритель — реплики записывают игроки.</li>';
  const roles = $('#studio-myroles');
  if (roles) roles.innerHTML = '<div class="cues-empty">Смотри и болей за игроков.</div>';
  const legend = $('#studio-legend');
  if (legend) legend.innerHTML = '';
  renderUploadList();
  showScreen('studio');
}

function onSceneCountdown(payload) {
  if (!payload || !state.room) return;
  cleanupStudioTake();
  cleanupDubTake();
  state.lastResult = null;
  state.lastResultError = null;
  if (isSpectator()) { startSpectatorStudio(payload); return; }
  ensureMic().catch(() => {});
  if (state.screen !== 'studio') showScreen('studio');
  if (payload.format === 'dub' && payload.lineMode === 'lines') {
    startDubLineStudio(payload);
    return;
  }
  prepareStudioTake(payload);
}

function onUploadProgress(payload) {
  const take = state.dubTake || state.take;
  if (!take || !payload || payload.index !== take.payload.index) return;
  if (Array.isArray(payload.items)) {
    payload.items.forEach((item) => take.localUploads.set(item.playerId, item.status));
  }
  renderUploadList();
  if (take.overlayKind === 'waiting') renderOverlayState(take);
}

function onSceneMixing(payload) {
  if (state.dubTake && payload && payload.index === state.dubTake.payload.index) {
    const dt = state.dubTake;
    abortDubRecording(dt);
    stopCuePreviewAudio();
    hideStudioControls();
    hideStudioCaption();
    dt.phase = 'mixing';
    dt.overlayKind = 'mixing';
    setRecPill('done', 'СВЕДЕНИЕ');
    setStatePill('СВОДИМ ЗВУК', '');
    renderDubCuesList(dt);
    renderOverlayState(dt);
    const hint = $('#studio-role-hint');
    if (hint) hint.textContent = 'Сводим твои реплики с фильмом…';
    return;
  }
  const take = state.take;
  if (!take || !payload || payload.index !== take.payload.index) return;
  take.attempt += 1;
  take.mixStarted = true;
  take.noTrack = true;
  take.overlayKind = 'mixing';
  const rec = take.recorder || (take.pipeline && take.pipeline.rec);
  if (rec) {
    try { rec.ondataavailable = null; rec.onstop = null; } catch (err) { /* noop */ }
    if (rec.state && rec.state !== 'inactive') {
      try { rec.stop(); } catch (err) { /* noop */ }
    }
  }
  cleanupRecorderNodes(take);
  stopPreviewAudio(take);
  hideStudioControls();
  setRecPill('done', 'СВЕДЕНИЕ');
  setStatePill('СВОДИМ ЗВУК', '');
  renderOverlayState(take);
  const hint = $('#studio-role-hint');
  if (hint) hint.textContent = 'Сводим голоса с видео…';
}

/* --------------------------------------------------- ручное управление записью */
const STUDIO_HOLD_MS = 380;
const STUDIO_PREP_MS = 1000;
const DUB_SHIFT_STEP_MS = 25;
const DUB_SHIFT_LIMIT_MS = 1000;
const DUB_WAVE_CONTEXT_SEC = 1.0;

function isRecordKeyEvent(event) {
  if (!event) return false;
  if (event.code === 'KeyR') return true;
  const key = String(event.key || '').toLowerCase();
  return key === 'r' || key === 'р' || key === 'к';
}

function isFormTarget(target) {
  if (!target || !target.tagName) return false;
  const tag = target.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

function handleHoldRelease(origin) {
  if (state.dubTake) {
    handleDubHoldRelease(origin);
    return;
  }
  const take = state.take;
  if (!take) return;
  if (take.pendingHold === origin) take.pendingHold = null;
  if (take.recordingHoldOrigin === origin) {
    const held = Date.now() - take.recordingStartedAt;
    take.recordingHoldOrigin = null;
    if (take.phase === 'recording' && held >= STUDIO_HOLD_MS) stopRecording(take);
  }
}

function handleStudioKeyDown(event) {
  if (state.screen !== 'studio') return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isFormTarget(event.target)) return;
  if (document.querySelector('.modal.open')) return;
  // Горячие клавиши в прослушивании: стрелки — сдвиг записи, пробел — прослушать дубль.
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (state.dubTake && state.dubTake.phase === 'review') {
      event.preventDefault();
      adjustDubShift(state.dubTake, event.key === 'ArrowLeft' ? -DUB_SHIFT_STEP_MS : DUB_SHIFT_STEP_MS);
      return;
    }
  }
  if (event.code === 'Space') {
    let audio = null;
    if (state.dubTake && state.dubTake.phase === 'review') audio = $('#dub-review-audio');
    else if (!state.dubTake && state.take && state.take.phase === 'review') audio = $('#studio-review-audio');
    if (audio) {
      event.preventDefault();
      if (audio.paused) { const p = audio.play(); if (p && p.catch) p.catch(() => {}); }
      else audio.pause();
      return;
    }
  }
  if (!isRecordKeyEvent(event)) return;
  event.preventDefault();
  if (event.repeat) return;
  if (state.dubTake) {
    const dt = state.dubTake;
    if (dt.phase === 'line') startDubLineRecording('key');
    else if (dt.phase === 'prep') cancelDubLinePrep(dt);
    else if (dt.phase === 'recording') stopDubLineRecording(dt);
    return;
  }
  if (!state.take) return;
  const take = state.take;
  if (take.phase === 'ready') {
    beginManualRecording('key');
  } else if (take.phase === 'starting' && take.prepTimer) {
    clearTimeout(take.prepTimer);
    take.prepTimer = null;
    take.phase = 'ready';
    take.pendingHold = null;
    renderReadyOverlay(take);
  } else if (take.phase === 'recording') {
    stopRecording(take);
  } else if (take.phase === 'review') {
    resetTakeToReady(take, { start: true, origin: 'key' });
  }
}

function handleStudioKeyUp(event) {
  if (state.screen !== 'studio') return;
  if (isFormTarget(event.target)) return;
  if (!isRecordKeyEvent(event)) return;
  event.preventDefault();
  if (state.dubTake) {
    handleDubHoldRelease('key');
    return;
  }
  if (!state.take) return;
  handleHoldRelease('key');
}

function handleStudioOverlayPointerDown(event) {
  if (state.screen !== 'studio') return;
  if (state.dubTake) {
    const dt = state.dubTake;
    const recBtn = event.target.closest && event.target.closest('#dub-record-btn');
    if (!recBtn) return;
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    dt.lastPointerTs = Date.now();
    if (dt.phase === 'line') startDubLineRecording('pointer');
    else if (dt.phase === 'recording') stopDubLineRecording(dt);
    return;
  }
  const take = state.take;
  if (!take) return;
  const recBtn = event.target.closest && event.target.closest('#studio-record-btn');
  if (!recBtn) return;
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  if (take.phase === 'ready') {
    beginManualRecording('pointer');
  } else if (take.phase === 'recording') {
    stopRecording(take);
  } else if (take.phase === 'review') {
    resetTakeToReady(take, { start: true, origin: 'pointer' });
  }
}

function handleStudioOverlayClick(event) {
  if (state.screen !== 'studio') return;
  if (state.dubTake) {
    const dt = state.dubTake;
    const actionEl = event.target.closest && event.target.closest('[data-line-action]');
    if (actionEl) {
      const name = actionEl.dataset.lineAction;
      if (name === 'hear') toggleCuePreview(dt.currentIndex);
      else if (name === 'skip') skipDubLine(dt);
      else if (name === 'back-finish') renderDubFinishOverlay(dt);
      else if (name === 'rerecord') rerecordDubLine(dt);
      else if (name === 'send') uploadDubTake(dt);
      else if (name === 'finish') finishDubTake(dt);
      else if (name === 'cancel-prep') cancelDubLinePrep(dt);
      else if (name === 'shift') adjustDubShift(dt, Number(actionEl.dataset.shift) || 0);
      else if (name === 'shift-reset') adjustDubShift(dt, 0, true);
      else if (name === 'effect') setDubEffect(dt, actionEl.dataset.effect || 'none');
      return;
    }
    const recBtn = event.target.closest && event.target.closest('#dub-record-btn');
    if (recBtn) {
      // Клик с pointerdown уже обработан в pointerdown; сюда попадает только активация с клавиатуры.
      if (Date.now() - (dt.lastPointerTs || 0) < 700) return;
      if (dt.phase === 'line') startDubLineRecording(null);
      else if (dt.phase === 'recording') stopDubLineRecording(dt);
    }
    return;
  }
  const take = state.take;
  if (!take) return;
  if (event.target.closest && event.target.closest('#studio-record-btn')) {
    if (take.phase === 'ready') beginManualRecording(null);
    return;
  }
  const action = event.target.closest && event.target.closest('[data-studio-action]');
  if (!action) return;
  const name = action.dataset.studioAction;
  if (name === 'send') sendRecordedTake(take);
  else if (name === 'rerecord') resetTakeToReady(take, { start: true, origin: null });
  else if (name === 'skip') sendNoTrack(take, 'Ты пропустил голос в этой сцене. Ждём остальных игроков…');
}

/* ============================================================ результат сцены */
function playerRolesText(room, player) {
  if (!room || !player) return '';
  const names = (room.roles || [])
    .filter((r) => (room.assignments || {})[r.id] === player.id)
    .map((r) => r.name);
  return names.length ? names.join(', ') : 'без роли';
}

function showResultFromState() {
  const room = state.room;
  if (!room) return;
  const result = (room.results || []).find((r) => r && r.index === room.sceneIndex) || null;
  const error = !result ? (room.lastError || null) : null;
  state.lastResult = result;
  state.lastResultError = error;
  if (state.screen !== 'result') showScreen('result');
  renderResultScreen();
}

function onSceneResult(payload) {
  if (!payload || !state.room) return;
  const currentIndex = state.take
    ? state.take.payload.index
    : (state.dubTake ? state.dubTake.payload.index : state.room.sceneIndex);
  if (Number(payload.index) !== Number(currentIndex)) return;
  cleanupStudioTake();
  cleanupDubTake();
  state.lastResult = payload;
  state.lastResultError = null;
  if (!Array.isArray(state.room.results)) state.room.results = [];
  state.room.results[payload.index] = payload;
  if (state.screen !== 'result') showScreen('result');
  renderResultScreen();
}

function onSceneError(payload) {
  if (!state.room) return;
  cleanupStudioTake();
  cleanupDubTake();
  state.lastResult = null;
  state.lastResultError = (payload && payload.message) || state.room.lastError || 'Не удалось свести звук.';
  if (state.screen !== 'result') showScreen('result');
  renderResultScreen();
}

function renderResultScreen() {
  const room = state.room;
  if (!room) return;
  const host = isHost();
  const solo = room.mode === 'solo';
  const idx = room.sceneIndex || 0;
  const total = room.totalScenes || 1;
  const selected = selectedScenes(room);
  const scene = selected[idx] || room.currentScene || null;

  let result = state.lastResult;
  if (!result && Array.isArray(room.results)) result = room.results.find((r) => r && r.index === idx) || null;
  let error = state.lastResultError || room.lastError || null;
  if (result) error = null;
  if (!result && !error) error = 'Результат сцены ещё не готов. Попробуйте переозвучить сцену.';

  const chip = $('#result-room-chip');
  if (chip) chip.textContent = solo ? 'SOLO' : (room.code || '----');
  const kicker = $('#result-kicker');
  if (kicker) kicker.textContent = `СЦЕНА ${idx + 1} ИЗ ${total}`;
  const title = $('#result-title');
  if (title) title.textContent = result ? sceneLabel(result) : (sceneLabel(scene) || `Сцена ${idx + 1}`);
  const meta = $('#result-meta');
  if (meta) {
    if (result) {
      const names = Array.isArray(result.mixedBy) ? result.mixedBy : [];
      meta.textContent = names.length
        ? `Озвучили: ${names.join(', ')}`
        : 'Голосов в дубле нет — остался оригинальный звук.';
    } else {
      meta.textContent = error;
    }
  }

  const video = $('#result-video');
  const badge = $('#result-badge');
  const errorBox = $('#result-error');
  const download = $('#result-download');
  const retryBtn = $('#result-retry-btn');
  const nextBtn = $('#result-next-btn');
  const waitHost = $('#result-wait-host');

  if (result) {
    if (video) {
      video.style.display = 'block';
      if (video.dataset.src !== result.url) {
        video.dataset.src = result.url;
        video.muted = false;
        video.src = result.url;
        try { video.load(); } catch (err) { /* noop */ }
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    }
    if (badge) {
      badge.classList.remove('hidden');
      badge.textContent = 'ДУБЛЬ ГОТОВ';
    }
    if (errorBox) errorBox.classList.add('hidden');
    if (download) {
      download.classList.remove('hidden');
      download.href = result.url;
      const prefix = solo ? 'solo' : (room.code || 'room');
      download.setAttribute('download', `dubl-${prefix}-scena-${idx + 1}.mp4`);
    }
  } else {
    if (video) {
      try { video.pause(); } catch (err) { /* noop */ }
      video.style.display = 'none';
    }
    if (badge) badge.classList.add('hidden');
    if (errorBox) errorBox.classList.remove('hidden');
    const errTitle = $('#result-error-title');
    const errText = $('#result-error-text');
    if (errTitle) errTitle.textContent = 'Сцена не свелась';
    if (errText) errText.textContent = error || 'Попробуйте переозвучить сцену.';
    if (download) download.classList.add('hidden');
  }

  if (retryBtn) {
    retryBtn.classList.toggle('hidden', !host);
    retryBtn.disabled = false;
    retryBtn.classList.remove('is-busy');
    const label = retryBtn.querySelector('span');
    if (label) label.textContent = (!result && error) ? 'Попробовать снова' : 'Переозвучить';
  }
  if (nextBtn) {
    const canNext = host && Boolean(result);
    nextBtn.classList.toggle('hidden', !canNext);
    nextBtn.disabled = false;
    nextBtn.classList.remove('is-busy');
    const label = nextBtn.querySelector('span');
    if (label) label.textContent = idx + 1 >= total ? 'К финалу' : 'Следующая сцена';
  }
  if (waitHost) {
    waitHost.classList.toggle('hidden', host);
    waitHost.textContent = !result && error
      ? 'Хост перезапустит сцену — подожди немного.'
      : 'Ждём хоста — он включит следующую сцену.';
  }

  // Кто озвучил
  const castWrap = $('#result-cast');
  const castCount = $('#result-cast-count');
  if (castCount) castCount.textContent = result ? `${result.tracksCount} из ${result.totalPlayers} дорожек` : '';
  if (castWrap) {
    if (!result) {
      castWrap.innerHTML = '<div class="cast-empty">Сцена ещё не сведена — список голосов появится после премьеры.</div>';
    } else {
      const mixed = Array.isArray(result.mixedBy) ? result.mixedBy : [];
      const items = mixed.map((name, i) => {
        const pl = room.players.find((p) => p.name === name) || null;
        const color = pl ? pl.color : PROFILE_COLORS[i % PROFILE_COLORS.length];
        const rolesText = pl ? playerRolesText(room, pl) : 'голос в дубле';
        return `<div class="cast-item">${avatarHtml(name, color)}<div class="cast-text"><b>${esc(name)}</b><small>${esc(rolesText)}</small></div>${icon('check')}</div>`;
      });
      const missing = Math.max(0, (result.totalPlayers || 0) - (result.tracksCount || 0));
      if (!items.length) {
        items.push('<div class="cast-empty">Голосовых дорожек нет — в дубле остался только оригинальный звук (или тишина, если фон был отключён).</div>');
      }
      if (missing > 0 && mixed.length > 0) {
        items.push(`<div class="cast-empty">Ещё ${missing} ${plural(missing, 'игрок', 'игрока', 'игроков')} без голоса — микрофон не был подключён.</div>`);
      }
      castWrap.innerHTML = items.join('');
    }
  }

  // Прогресс дубля
  const progressWrap = $('#result-scenes');
  if (progressWrap) {
    const rows = [];
    const totalRows = Math.max(total, selected.length);
    for (let i = 0; i < totalRows; i += 1) {
      const sc = selected[i] || null;
      const res = (i === idx && result) ? result : ((room.results || []).find((r) => r && r.index === i) || null);
      let cls = 'pending';
      let stateText = 'впереди';
      if (i === idx) {
        if (result) { cls = 'done current'; stateText = 'готово'; }
        else if (error) { cls = 'error current'; stateText = 'ошибка'; }
        else { cls = 'current'; stateText = 'сейчас'; }
      } else if (res) {
        cls = 'done';
        stateText = 'готово';
      }
      const rowTitle = sc ? sceneLabel(sc) : (res ? sceneLabel(res) : `Сцена ${i + 1}`);
      rows.push(`<div class="rs-item ${cls}"><span class="rs-num">${i + 1}</span><span class="rs-title">${esc(rowTitle)}</span><span class="rs-state">${stateText}</span></div>`);
    }
    progressWrap.innerHTML = rows.join('');
  }
  resetVerticalExportUI();
  renderResultExtras(result);
}

function resetVerticalExportUI() {
  const vBtn = $('#result-vertical-btn');
  const vLink = $('#result-vertical-link');
  if (vLink) vLink.classList.add('hidden');
  if (vBtn) {
    vBtn.classList.remove('hidden');
    vBtn.disabled = false;
    const label = vBtn.querySelector('span');
    if (label) label.textContent = 'Вертикальное 9:16';
  }
}

function renderResultExtras(result) {
  const scoresPanel = $('#result-scores-panel');
  const scoresEl = $('#result-scores');
  if (scoresPanel && scoresEl) {
    const scores = result && Array.isArray(result.matchScores) ? result.matchScores : [];
    if (!scores.length) {
      scoresPanel.classList.add('hidden');
      scoresEl.innerHTML = '';
    } else {
      scoresPanel.classList.remove('hidden');
      scoresEl.innerHTML = scores.map((s) => {
        const best = (Array.isArray(s.lines) ? s.lines.slice() : []).sort((a, b) => b.score - a.score)[0] || null;
        return `<div class="score-item">
          <div class="score-head"><b>${esc(s.playerName)}</b><span class="score-val">${Number(s.score) || 0}%</span></div>
          <div class="score-bar"><i style="width:${Math.max(2, Number(s.score) || 0)}%"></i></div>
          ${best ? `<small class="score-line">«${esc(best.text || '')}» — ${Number(best.score) || 0}%</small>` : ''}
        </div>`;
      }).join('');
    }
  }
  renderResultVotes();
}

function renderResultVotes() {
  const room = state.room;
  if (!room) return;
  const panel = $('#result-vote-panel');
  const list = $('#result-vote-list');
  const hintEl = $('#result-vote-hint');
  const countEl = $('#result-vote-count');
  if (!panel || !list) return;
  const idx = room.sceneIndex || 0;
  const results = Array.isArray(room.results) ? room.results : [];
  const result = results.find((r) => r && Number(r.index) === Number(idx)) || state.lastResult || null;
  const solo = room.mode === 'solo';
  const candidates = (room.players || []).filter((p) => !p.spectator && p.connected !== false);
  if (!result || solo || candidates.length < 2) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  const votes = result.votes || {};
  const tally = {};
  Object.values(votes).forEach((target) => { if (target) tally[target] = (tally[target] || 0) + 1; });
  const myVote = votes[state.playerId] || null;
  const totalVotes = Object.keys(votes).length;
  const best = Math.max(0, ...Object.values(tally));
  if (countEl) countEl.textContent = `${totalVotes} ${plural(totalVotes, 'голос', 'голоса', 'голосов')}`;
  list.innerHTML = candidates.map((p) => {
    const count = tally[p.id] || 0;
    const isMine = myVote === p.id;
    const isSelf = p.id === state.playerId;
    const leader = best > 0 && count === best;
    return `<button type="button" class="vote-item${isMine ? ' voted' : ''}${leader ? ' leader' : ''}" data-vote-player="${esc(p.id)}" ${isSelf ? 'disabled' : ''}>
      ${avatarHtml(p.name, p.color)}
      <span class="vote-name">${esc(p.name)}${isSelf ? ' <small>(ты)</small>' : ''}</span>
      <span class="vote-count">${count > 0 ? `${count}${leader ? ` ${icon('crown')}` : ''}` : ''}</span>
    </button>`;
  }).join('');
  if (hintEl) hintEl.textContent = myVote ? 'Голос засчитан — можно поменять или снять.' : 'Выбери, кто озвучил круче всех.';
}

async function verticalExportAction() {
  const room = state.room;
  if (!room) return;
  const btn = $('#result-vertical-btn');
  const link = $('#result-vertical-link');
  if (!btn || btn.disabled) return;
  const idx = room.sceneIndex || 0;
  btn.disabled = true;
  const label = btn.querySelector('span');
  if (label) label.textContent = 'Готовим 9:16…';
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(room.code)}/scenes/${idx}/vertical`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Не удалось сделать вертикальное видео.');
    if (link) {
      link.href = data.url;
      const prefix = room.mode === 'solo' ? 'solo' : (room.code || 'room');
      link.setAttribute('download', `dubl-${prefix}-scena-${idx + 1}-vertical.mp4`);
      link.classList.remove('hidden');
    }
    toast('Вертикальное видео 9:16 готово', 'success');
  } catch (err) {
    toast(err.message || 'Не удалось сделать вертикальное видео.', 'error');
  } finally {
    btn.disabled = false;
    if (label) label.textContent = 'Вертикальное 9:16';
  }
}

async function filmAction(btn) {
  const room = state.room;
  if (!room) return;
  if (btn) { btn.disabled = true; const sp = btn.querySelector('span'); if (sp) sp.textContent = 'Склеиваем фильм…'; }
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(room.code)}/film`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Не удалось склеить фильм.');
    const prefix = room.mode === 'solo' ? 'solo' : (room.code || 'room');
    if (btn) btn.outerHTML = `<a class="btn btn-secondary" href="${esc(data.url)}" download="dubl-${esc(prefix)}-film.mp4">${icon('download')}<span>Скачать фильм целиком</span></a>`;
    toast('Фильм склеен — можно скачивать!', 'success');
  } catch (err) {
    if (btn) { btn.disabled = false; const sp = btn.querySelector('span'); if (sp) sp.textContent = 'Склеить все сцены в фильм'; }
    toast(err.message || 'Не удалось склеить фильм.', 'error');
  }
}

async function retrySceneAction() {
  if (!isHost()) return;
  const btn = $('#result-retry-btn');
  const ok = await confirmDialog({
    title: 'Переозвучить сцену?',
    text: 'Текущий дубль этой сцены будет заменён новой записью. Все игроки запишут свои реплики заново.',
    okLabel: 'Переозвучить',
    cancelLabel: 'Оставить как есть',
    danger: false,
  });
  if (!ok) return;
  setBusy(btn, true);
  stopResultVideo();
  try {
    const resp = await emitAck('room:retryScene', {});
    applyRoomState(resp.state);
  } catch (err) {
    toast(err.message, 'error');
    if (state.screen === 'result') renderResultScreen();
  } finally {
    if (btn) {
      btn.classList.remove('is-busy');
      btn.disabled = false;
    }
  }
}

async function nextSceneAction() {
  if (!isHost()) return;
  const btn = $('#result-next-btn');
  setBusy(btn, true);
  stopResultVideo();
  try {
    const resp = await emitAck('room:nextScene', {});
    applyRoomState(resp.state);
    if (resp.state && resp.state.phase === 'finished') {
      showScreen('finished');
      renderFinished();
    }
  } catch (err) {
    toast(err.message, 'error');
    if (state.screen === 'result') renderResultScreen();
  } finally {
    if (btn) {
      btn.classList.remove('is-busy');
      if (state.room && state.room.phase === 'result') btn.disabled = false;
    }
  }
}

/* ===================================================================== финал */
function renderConfetti() {
  const el = $('#confetti');
  if (!el) return;
  const colors = ['#FF6B4A', '#3EE0C4', '#FFD166', '#9C7BFF', '#B7EE5C', '#FF8FB1'];
  el.innerHTML = Array.from({ length: 36 }, (_, i) => {
    const left = Math.round(Math.random() * 100);
    const delay = (-Math.random() * 6).toFixed(2);
    const duration = (4.2 + Math.random() * 3.2).toFixed(2);
    const dx = Math.round((Math.random() * 2 - 1) * 150);
    const width = 6 + Math.round(Math.random() * 6);
    const height = 10 + Math.round(Math.random() * 10);
    return `<i style="left:${left}%;background:${colors[i % colors.length]};width:${width}px;height:${height}px;animation-delay:${delay}s;animation-duration:${duration}s;--dx:${dx}px"></i>`;
  }).join('');
}

function renderFinished() {
  const room = state.room;
  if (!room) return;
  const host = isHost();
  const solo = room.mode === 'solo';
  const selected = selectedScenes(room);
  const results = Array.isArray(room.results) ? room.results.filter(Boolean) : [];
  const packTitle = room.pack ? room.pack.title : 'Дубль';

  const chip = $('#finished-room-chip');
  if (chip) chip.textContent = solo ? 'SOLO' : (room.code || '----');

  const voices = new Set();
  let totalSec = 0;
  results.forEach((r) => {
    totalSec += Number(r.duration) || 0;
    (r.mixedBy || []).forEach((name) => voices.add(name));
  });
  const readyCount = results.length;
  const subtitle = $('#finished-subtitle');
  if (subtitle) {
    subtitle.textContent = solo
      ? `«${packTitle}»: ${selected.length} ${plural(selected.length, 'сцена', 'сцены', 'сцен')} ${plural(selected.length, 'озвучена', 'озвучены', 'озвучены')} тобой и ${plural(selected.length, 'сведена', 'сведены', 'сведены')} в готовые видео. Можно пересматривать и скачивать.`
      : `«${packTitle}»: ${selected.length} ${plural(selected.length, 'сцена', 'сцены', 'сцен')} ${plural(selected.length, 'озвучена', 'озвучены', 'озвучены')} и ${plural(selected.length, 'сведена', 'сведены', 'сведены')} в готовые дубли. Забирайте премьеру в архив!`;
  }
  const stats = $('#finished-stats');
  if (stats) {
    stats.innerHTML = `
      <span class="stat-chip">${icon('film')}Сцен готово: <b>${readyCount} из ${selected.length}</b></span>
      <span class="stat-chip">${icon('mic')}Голосов: <b>${voices.size}</b></span>
      <span class="stat-chip">${icon('clock')}Хронометраж: <b>${durationText(totalSec)}</b></span>`;
  }

  const grid = $('#finished-grid');
  if (grid) {
    grid.innerHTML = selected.map((scene, i) => {
      const result = results.find((r) => Number(r.index) === i) || null;
      if (!result) {
        return `
          <article class="finish-card missing">
            <div class="finish-poster" style="background:${FALLBACK_THUMBS[i % FALLBACK_THUMBS.length]}">
              <span class="finish-num">СЦЕНА ${i + 1}</span>
            </div>
            <div class="finish-body">
              <h4>${esc(sceneLabel(scene))}</h4>
              <p>Эта сцена осталась без готового дубля.</p>
            </div>
          </article>`;
      }
      const thumb = scene && scene.thumbUrl
        ? `<img src="${esc(scene.thumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`
        : '';
      const safeCode = solo ? 'solo' : (room.code || 'room');
      return `
        <article class="finish-card">
          <div class="finish-poster" style="background:${FALLBACK_THUMBS[i % FALLBACK_THUMBS.length]}">
            ${thumb}
            <span class="finish-num">СЦЕНА ${i + 1}</span>
            <button type="button" class="finish-play" data-play-result="${i}" aria-label="Смотреть сцену ${i + 1}">${icon('play')}</button>
          </div>
          <div class="finish-body">
            <h4>${esc(sceneLabel(scene || result))}</h4>
            <p>${result.tracksCount} ${plural(result.tracksCount, 'голос', 'голоса', 'голосов')} · ${fmtSec(result.duration)}${result.tracksCount === 0 ? ' · оригинальный звук' : ''}</p>
            <div class="finish-actions">
              <button type="button" class="btn btn-primary btn-sm" data-play-result="${i}">${icon('play')}<span>Смотреть</span></button>
              <a class="btn btn-secondary btn-sm" href="${esc(result.url)}" download="dubl-${esc(safeCode)}-scena-${i + 1}.mp4">${icon('download')}<span>Скачать</span></a>
            </div>
          </div>
        </article>`;
    }).join('');
  }

  const actions = $('#finished-actions');
  if (actions) {
    if (solo) {
      actions.innerHTML = `
        <button type="button" class="btn btn-primary btn-xl" data-finish-action="solo-again">${icon('refresh')}<span>Сыграть ещё</span></button>
        <button type="button" class="btn btn-secondary" data-finish-action="film">${icon('film')}<span>Склеить все сцены в фильм</span></button>
        <button type="button" class="btn btn-secondary" data-finish-action="solo-settings">${icon('film')}<span>Изменить настройки</span></button>
        <button type="button" class="btn btn-ghost" data-finish-action="menu">В меню</button>`;
    } else if (host) {
      actions.innerHTML = `
        <button type="button" class="btn btn-primary btn-xl" data-finish-action="lobby">${icon('users')}<span>Вернуться в лобби</span></button>
        <button type="button" class="btn btn-secondary" data-finish-action="film">${icon('film')}<span>Склеить все сцены в фильм</span></button>
        <button type="button" class="btn btn-ghost" data-finish-action="menu">Выйти в меню</button>`;
    } else {
      actions.innerHTML = `
        <span class="wait-host">Хост может вернуть всех в лобби и запустить новый дубль.</span>
        <button type="button" class="btn btn-secondary" data-finish-action="film">${icon('film')}<span>Склеить все сцены в фильм</span></button>
        <button type="button" class="btn btn-secondary" data-finish-action="menu">Выйти в меню</button>`;
    }
  }
  renderConfetti();
}

function openVideoModalByIndex(index) {
  const room = state.room;
  if (!room) return;
  const result = (room.results || []).find((r) => r && Number(r.index) === Number(index));
  if (!result) { toast('Эта сцена ещё не готова.', 'info'); return; }
  const video = $('#video-modal-el');
  const title = $('#video-modal-title');
  const download = $('#video-modal-download');
  if (title) title.textContent = sceneLabel(result);
  if (video) {
    video.pause();
    video.src = result.url;
    try { video.load(); } catch (err) { /* noop */ }
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }
  if (download) {
    const prefix = room.mode === 'solo' ? 'solo' : (room.code || 'room');
    download.href = result.url;
    download.setAttribute('download', `dubl-${prefix}-scena-${Number(index) + 1}.mp4`);
  }
  openModal('modal-video');
}

async function soloAgainAction() {
  const settings = state.lastSoloSettings;
  if (!settings || !getPackById(settings.packId)) {
    toast('Пак больше недоступен — выбери новый.', 'error');
    return;
  }
  ensureMic().catch(() => {});
  try {
    const resp = await emitAck('solo:start', {
      packId: settings.packId,
      roleCount: settings.roleCount,
      keepOriginal: Boolean(settings.keepOriginal),
      sceneIds: settings.sceneIds,
      name: state.profile.name,
      color: state.profile.color,
    });
    state.playerId = resp.playerId;
    applyRoomState(resp.state);
    state.lastResult = null;
    state.lastResultError = null;
    showScreen('roles');
    renderRoles();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function soloSettingsAction() {
  const settings = state.lastSoloSettings;
  if (settings && getPackById(settings.packId)) {
    state.soloSettings = {
      packId: settings.packId,
      roleCount: settings.roleCount,
      keepOriginal: Boolean(settings.keepOriginal),
      sceneIds: Array.isArray(settings.sceneIds) ? settings.sceneIds.slice() : null,
    };
    saveSoloSettings();
  }
  const hadRoom = Boolean(state.room);
  if (typeof stopResultVideo === 'function') stopResultVideo();
  state.room = null;
  state.playerId = null;
  clearSession();
  showScreen('solo');
  reconcileSoloSettings();
  renderSolo();
  if (hadRoom && state.socket && state.socket.connected) {
    try { await emitAck('room:leave', {}); } catch (err) { /* noop */ }
  }
}

/* --------------------------------------------------------------- события UI */
function initStudioEvents() {
  const studioExit = $('#studio-exit-btn');
  if (studioExit) studioExit.addEventListener('click', confirmLeaveCurrentScreen);
  const resultLeave = $('#result-leave-btn');
  if (resultLeave) resultLeave.addEventListener('click', confirmLeaveCurrentScreen);
  const resultRetry = $('#result-retry-btn');
  if (resultRetry) resultRetry.addEventListener('click', retrySceneAction);
  const resultNext = $('#result-next-btn');
  if (resultNext) resultNext.addEventListener('click', nextSceneAction);
  const resultVertical = $('#result-vertical-btn');
  if (resultVertical) resultVertical.addEventListener('click', verticalExportAction);
  const voteList = $('#result-vote-list');
  if (voteList) {
    voteList.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-vote-player]');
      if (!btn || btn.disabled) return;
      try {
        const resp = await emitAck('room:vote', { targetId: btn.dataset.votePlayer });
        handleSceneVotes({ index: resp.index, votes: resp.votes, tally: resp.tally });
      } catch (err) {
        toast(err.message || 'Не удалось проголосовать.', 'error');
      }
    });
  }
  const finishedMenu = $('#finished-menu-btn');
  if (finishedMenu) finishedMenu.addEventListener('click', confirmLeaveCurrentScreen);

  const finishedActions = $('#finished-actions');
  if (finishedActions) {
    finishedActions.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-finish-action]');
      if (!btn) return;
      const action = btn.dataset.finishAction;
      if (action === 'lobby') hostReturnToLobby();
      else if (action === 'menu') confirmLeaveCurrentScreen();
      else if (action === 'solo-again') soloAgainAction();
      else if (action === 'solo-settings') soloSettingsAction();
      else if (action === 'film') filmAction(btn);
    });
  }

  const finishedGrid = $('#finished-grid');
  if (finishedGrid) {
    finishedGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-play-result]');
      if (!btn) return;
      openVideoModalByIndex(Number(btn.dataset.playResult));
    });
  }

  // Ручная запись: кнопка «Записать», удержание, клавиша R / Р, «Стоп» и «Заново».
  const studioOverlay = $('#studio-overlay');
  if (studioOverlay) {
    studioOverlay.addEventListener('pointerdown', handleStudioOverlayPointerDown);
    studioOverlay.addEventListener('click', handleStudioOverlayClick);
  }
  const studioStop = $('#studio-stop-btn');
  if (studioStop) {
    studioStop.addEventListener('click', () => {
      if (state.take) stopRecording(state.take);
      else if (state.dubTake) stopDubLineRecording(state.dubTake);
    });
  }
  const studioRedo = $('#studio-redo-btn');
  if (studioRedo) {
    studioRedo.addEventListener('click', () => {
      if (state.take) resetTakeToReady(state.take);
      else if (state.dubTake) cancelDubRecording(state.dubTake);
    });
  }
  const lineVideo = $('#studio-line-video');
  if (lineVideo) {
    // Видео не загрузилось (нет файла или сеть) — показываем PNG-кадр реплики, чтобы сцена не была пустой.
    lineVideo.addEventListener('error', () => {
      const dt = state.dubTake;
      if (!dt || dt.aborted) return;
      const cue = dt.ownCues[dt.currentIndex] || null;
      showDubLineImageFallback(dt, cue);
    });
  }
  const studioCues = $('#studio-cues');
  if (studioCues) {
    studioCues.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cue-play]');
      if (btn) {
        event.preventDefault();
        toggleCuePreview(Number(btn.dataset.cuePlay));
        return;
      }
      if (state.dubTake) {
        const item = event.target.closest('.cue-item[data-select-cue]');
        if (item) selectDubLine(Number(item.dataset.selectCue));
      }
    });
  }
  const noiseToggle = $('#studio-noise-suppress');
  if (noiseToggle) {
    noiseToggle.checked = state.micSettings.noiseSuppression !== false;
    noiseToggle.addEventListener('change', () => {
      const busy = (state.take && ['recording', 'stopping'].includes(state.take.phase))
        || (state.dubTake && ['prep', 'recording', 'stopping'].includes(state.dubTake.phase));
      if (busy) {
        noiseToggle.checked = !noiseToggle.checked;
        toast('Нельзя менять шумоподавление во время записи.', 'info', 2600);
        return;
      }
      state.micSettings = { ...state.micSettings, noiseSuppression: Boolean(noiseToggle.checked) };
      saveMicSettings();
      const wasActive = state.mic.status === 'ready' || state.mic.status === 'requesting';
      if (wasActive) {
        stopMic();
        ensureMic().then(() => {
          if (state.take && !state.take.aborted && state.take.phase === 'ready') prepareRecorderPipeline(state.take);
        }).catch(() => {});
      }
      toast(noiseToggle.checked ? 'Шумоподавление включено' : 'Шумоподавление выключено', 'info', 2200);
    });
  }
  window.addEventListener('pointerup', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    handleHoldRelease('pointer');
  });
  window.addEventListener('pointercancel', () => handleHoldRelease('pointer'));
  window.addEventListener('keydown', handleStudioKeyDown);
  window.addEventListener('keyup', handleStudioKeyUp);
  window.addEventListener('resize', () => {
    const dt = state.dubTake;
    if (dt && dt.phase === 'review' && dt.wave) renderDubWave(dt);
  });
  window.addEventListener('blur', () => {
    handleHoldRelease('pointer');
    handleHoldRelease('key');
  });
}

/* -------------------------------------------------------------- запуск игры */
async function bootApp() {
  initCore();
  initLibraryEvents();
  initLobbyEvents();
  initStudioEvents();
  updateProfileUI();
  await syncProfileFromServer();

  const params = new URLSearchParams(location.search);
  const invite = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (invite.length === 4) state.inviteCode = invite;

  connectSocket();
  showScreen('menu');
  updateMenuDynamic();

  try {
    state.info = await apiFetch('/api/info');
  } catch (err) {
    toast(err.message || 'Сервер игры недоступен. Перезапустите игру.', 'error', 6500);
  }
  updateMenuDynamic();
  updateMultiDynamic();
  await refreshLibrary(true);
  updateMenuDynamic();

  // Если сокет подключился раньше, чем мы успели прочитать адрес приглашения, пробуем войти сейчас.
  if (state.inviteCode && !state.autoJoinTried && state.socket && state.socket.connected && !state.room && !state.savedSession) {
    state.autoJoinTried = true;
    joinRoomByCode(state.inviteCode, { auto: true });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootApp);
} else {
  bootApp();
}


