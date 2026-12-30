'use strict';

/* ==========================================================================
   Библиотека паков и мастер импорта (ZIP, видео, GameBanana, демо-пак).
   ========================================================================== */

function getPackById(id) {
  return state.library.find((p) => p.id === id) || null;
}

function upsertLibraryPack(packSummary) {
  if (!packSummary || !packSummary.id) return;
  const idx = state.library.findIndex((p) => p.id === packSummary.id);
  if (idx >= 0) state.library[idx] = packSummary;
  else state.library.push(packSummary);
  updateLibraryCounters();
}

function reconcileSoloSettings() {
  const s = state.soloSettings;
  if (!s || typeof s !== 'object') return;
  const pack = s.packId ? getPackById(s.packId) : null;
  if (s.packId && !pack) {
    s.packId = null;
    s.sceneIds = null;
    saveSoloSettings();
    return;
  }
  if (pack) {
    const valid = new Set(pack.scenes.map((x) => x.id));
    if (!Array.isArray(s.sceneIds)) {
      s.sceneIds = pack.scenes.map((x) => x.id);
    } else {
      const filtered = s.sceneIds.filter((id) => valid.has(id));
      // Если после удаления сцен не осталось ни одной, возвращаем все сцены пака.
      s.sceneIds = filtered.length ? filtered : pack.scenes.map((x) => x.id);
    }
  } else {
    s.sceneIds = null;
  }
}

function updateLibraryCounters() {
  const countEl = $('#menu-lib-count');
  if (countEl) countEl.textContent = String(state.library.length);
  const libCount = $('#lib-count');
  if (libCount) {
    libCount.textContent = state.library.length
      ? `${state.library.length} ${plural(state.library.length, 'пак', 'пака', 'паков')}`
      : '';
  }
}

async function refreshLibrary(silent = false) {
  try {
    const data = await apiFetch('/api/library');
    state.library = Array.isArray(data.packs) ? data.packs : [];
    state.libraryLoaded = true;
    reconcileSoloSettings();
    updateLibraryCounters();
    if (typeof onLibraryChanged === 'function') onLibraryChanged();
    return state.library;
  } catch (err) {
    state.libraryLoaded = true;
    if (!silent) toast(err.message || 'Не удалось загрузить библиотеку.', 'error');
    return state.library;
  }
}

function handleLibraryUpdated(data) {
  refreshLibrary(true).then(() => {
    if ($('#modal-library') && $('#modal-library').classList.contains('open')) renderLibraryGrid();
  });
  if (data && data.removedId && state.room && state.room.pack && state.room.pack.id === data.removedId) {
    // Сервер не позволит удалить используемый пак, поэтому сюда попадаем редко.
  }
}

/* ------------------------------------------------------------ библиотека */
function openLibrary(context) {
  state.libraryCtx = context || 'solo';
  renderLibraryGrid();
  openModal('modal-library');
  refreshLibrary(true).then(() => {
    if ($('#modal-library') && $('#modal-library').classList.contains('open')) renderLibraryGrid();
  });
}

function currentLibrarySelection() {
  if (state.libraryCtx === 'solo') return state.soloSettings.packId;
  if (state.libraryCtx === 'lobby') return state.room && state.room.pack ? state.room.pack.id : null;
  return null;
}

function renderLibraryGrid() {
  const grid = $('#library-grid');
  if (!grid) return;
  const selected = currentLibrarySelection();
  if (!state.library.length) {
    grid.innerHTML = `<div class="lib-empty"><b>Библиотека пока пуста</b><p>Загрузите ZIP-архив с видео, импортируйте мод с GameBanana или начните с демо-пака «Космический рейс» — он уже лежит в комплекте игры.</p></div>`;
    return;
  }
  const view = state.libView || (state.libView = { query: '', sort: 'default', favOnly: false });
  const favorites = loadLibraryFavorites();
  const query = String(view.query || '').trim().toLowerCase();
  let packs = state.library.map((pack) => ({ pack, i: state.library.indexOf(pack) }));
  if (query) {
    packs = packs.filter(({ pack }) => {
      const haystack = [pack.title, ...(pack.characters || []).map((c) => c.name)].join(' ').toLowerCase();
      return haystack.includes(query);
    });
  }
  if (view.favOnly) packs = packs.filter(({ pack }) => favorites.includes(pack.id));
  const sort = view.sort || 'default';
  if (sort === 'title') packs.sort((a, b) => String(a.pack.title || '').localeCompare(String(b.pack.title || ''), 'ru'));
  else if (sort === 'duration') packs.sort((a, b) => (Number(b.pack.totalDuration) || 0) - (Number(a.pack.totalDuration) || 0));
  else if (sort === 'lines') {
    packs.sort((a, b) => {
      const na = Number(a.pack.lineCount || a.pack.clipCount || 0);
      const nb = Number(b.pack.lineCount || b.pack.clipCount || 0);
      return nb - na;
    });
  }
  const libCount = $('#lib-count');
  if (libCount) {
    libCount.textContent = packs.length === state.library.length
      ? `${state.library.length} ${plural(state.library.length, 'пак', 'пака', 'паков')}`
      : `Найдено: ${packs.length} из ${state.library.length}`;
  }
  const searchEl = $('#lib-search');
  if (searchEl && searchEl.value !== view.query) searchEl.value = view.query;
  const sortEl = $('#lib-sort');
  if (sortEl) sortEl.value = sort;
  const favBtn = $('#lib-fav-only');
  if (favBtn) favBtn.classList.toggle('active', Boolean(view.favOnly));
  if (!packs.length) {
    grid.innerHTML = `<div class="lib-empty"><b>Ничего не нашлось</b><p>${view.favOnly ? 'В избранном пока нет паков — отметь звёздочкой то, что нравится.' : 'Попробуйте изменить запрос или сбросить фильтры.'}</p></div>`;
    return;
  }
  grid.innerHTML = packs.map(({ pack, i }) => {
    const fallback = FALLBACK_THUMBS[(pack.palette || i) % FALLBACK_THUMBS.length];
    const coverUrl = pack.coverUrl || pack.iconUrl || null;
    const cover = coverUrl
      ? `<img src="${esc(coverUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`
      : '';
    const selectedClass = pack.id === selected ? ' current' : '';
    const isDub = pack.format === 'dub';
    const isFav = favorites.includes(pack.id);
    const coverTitle = isDub ? (pack.title || 'Пак озвучки') : sceneLabel(pack.scenes[0]);
    let desc;
    if (isDub) {
      const names = (pack.characters || []).slice(0, 3).map((c) => c.name).join(', ');
      const rest = (pack.characters || []).length;
      desc = rest > 3 ? `${names} и ещё ${rest - 3}` : (names || 'Персонажи пака');
    } else {
      const sceneNames = pack.scenes.slice(0, 2).map((s) => `сцена ${s.part || 1}`).join(', ');
      desc = pack.clipCount > 2 ? `${sceneNames} и ещё ${pack.clipCount - 2}` : sceneNames;
    }
    const btnLabel = pack.id === selected ? 'Выбран' : 'Выбрать';
    const btnClass = pack.id === selected ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
    return `
      <article class="lib-card${selectedClass}${isDub ? ' lib-card-dub' : ''}" data-pack-id="${esc(pack.id)}">
        <div class="lib-cover" style="background:${fallback}">
          ${cover}
          <span class="lib-cover-title">${esc(coverTitle)}</span>
          <button type="button" class="fav-btn${isFav ? ' active' : ''}" data-action="fav-pack" data-pack-id="${esc(pack.id)}" title="${isFav ? 'Убрать из избранного' : 'В избранное'}" aria-label="${isFav ? 'Убрать из избранного' : 'В избранное'}">${icon('star')}</button>
        </div>
        <div class="lib-body">
          <h4>${esc(pack.title)}</h4>
          <div class="lib-meta">
            <span class="meta-pill src-${esc(pack.source)}">${esc(sourceLabel(pack.source))}</span>
            ${isDub ? `<span class="meta-pill dub-pill">${icon('mic')}пак озвучки</span>` : ''}
            ${isDub
              ? `<span class="meta-pill">${icon('film')}${pack.lineCount} ${plural(pack.lineCount, 'реплика', 'реплики', 'реплик')}</span>`
              : `<span class="meta-pill">${icon('film')}${pack.clipCount} ${plural(pack.clipCount, 'сцена', 'сцены', 'сцен')}</span>`}
            ${isDub ? `<span class="meta-pill">${icon('users')}${pack.characterCount} ${plural(pack.characterCount, 'роль', 'роли', 'ролей')}</span>` : ''}
            <span class="meta-pill">${icon('clock')}${durationText(pack.totalDuration)}</span>
          </div>
          <p class="lib-desc">${esc(desc)}</p>
          <div class="lib-actions">
            <button class="${btnClass}" data-action="select-pack" data-pack-id="${esc(pack.id)}">${btnLabel}</button>
            <button class="icon-btn" data-action="delete-pack" data-pack-id="${esc(pack.id)}" title="Удалить пак" aria-label="Удалить пак">${icon('trash')}</button>
          </div>
        </div>
      </article>`;
  }).join('');
}

const LIB_FAV_KEY = 'dubl.lib.fav.v1';
function loadLibraryFavorites() {
  try {
    const raw = JSON.parse(localStorage.getItem(LIB_FAV_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : [];
  } catch (err) {
    return [];
  }
}
function saveLibraryFavorites(list) {
  try { localStorage.setItem(LIB_FAV_KEY, JSON.stringify(list)); } catch (err) { /* noop */ }
}
function toggleLibraryFavorite(packId) {
  if (!packId) return;
  const favorites = loadLibraryFavorites();
  const idx = favorites.indexOf(packId);
  if (idx >= 0) favorites.splice(idx, 1);
  else favorites.push(packId);
  saveLibraryFavorites(favorites);
  renderLibraryGrid();
}

function selectPackForSolo(packId) {
  const pack = getPackById(packId);
  if (!pack) {
    toast('Пак не найден — возможно, его удалили.', 'error');
    return false;
  }
  state.soloSettings.packId = pack.id;
  state.soloSettings.sceneIds = pack.scenes.map((s) => s.id);
  state.soloSettings.subtitleLang = 'original';
  if (pack.format === 'dub') state.soloSettings.roleCount = Number(pack.characterCount) || 3;
  saveSoloSettings();
  if (typeof renderSolo === 'function') renderSolo();
  return true;
}

async function selectPackFromLibrary(packId) {
  const pack = getPackById(packId);
  if (!pack) {
    toast('Пак не найден. Обновите библиотеку.', 'error');
    return;
  }
  const ctx = state.libraryCtx;
  if (ctx === 'solo') {
    selectPackForSolo(packId);
    closeModal('modal-library');
    return;
  }
  if (ctx === 'lobby') {
    const ok = await hostSetPack(packId);
    if (ok) closeModal('modal-library');
    return;
  }
  selectPackForSolo(packId);
  closeModal('modal-library');
  if (state.screen !== 'solo') {
    showScreen('solo');
  }
  renderSolo();
}

async function deletePackById(packId) {
  const pack = getPackById(packId);
  if (!pack) return;
  const ok = await confirmDialog({
    title: `Удалить пак «${pack.title}»?`,
    text: 'Все сцены и обложки этого пака будут удалены с компьютера. Это действие нельзя отменить.',
    okLabel: 'Удалить',
    cancelLabel: 'Оставить',
    danger: true,
  });
  if (!ok) return;
  try {
    await apiFetch(`/api/packs/${encodeURIComponent(packId)}`, { method: 'DELETE' });
    if (state.soloSettings.packId === packId) {
      state.soloSettings.packId = null;
      state.soloSettings.sceneIds = null;
      saveSoloSettings();
    }
    await refreshLibrary(true);
    renderLibraryGrid();
    toast('Пак удалён из библиотеки.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ------------------------------------------------------------ мастер импорта */
function getImportEls() {
  return {
    modal: $('#modal-import'),
    formArea: $('#import-form-area'),
    progress: $('#import-progress'),
    submit: $('#import-submit-btn'),
    cancel: $('#import-cancel-btn'),
    error: $('#import-error'),
    title: $('#import-title'),
    fileInput: $('#import-file-input'),
    fileName: $('#import-file-name'),
    dropzone: $('#import-dropzone'),
    gbInput: $('#gb-url-input'),
    gbResult: $('#gb-result'),
    gbStatus: $('#gb-status'),
    gbResolve: $('#gb-resolve-btn'),
  };
}

function resetImportUI(context) {
  const keep = state.import || {};
  state.import = {
    context: context || 'solo',
    tab: 'file',
    file: null,
    gb: { info: null, fileId: null, loading: false },
    clipLength: keep.clipLength || 8,
    maxClips: keep.maxClips || 10,
    title: '',
    jobId: null,
    pollTimer: null,
    running: false,
    done: false,
    progress: 0,
  };
  const els = getImportEls();
  if (!els.modal) return;
  els.formArea.classList.remove('hidden');
  els.progress.classList.add('hidden');
  els.error.classList.add('hidden');
  els.error.textContent = '';
  els.submit.classList.remove('hidden');
  els.submit.disabled = false;
  els.submit.classList.remove('is-busy');
  els.submit.innerHTML = `${icon('zap')}<span>Импортировать</span>`;
  els.cancel.textContent = 'Отмена';
  els.title.value = '';
  els.fileName.classList.add('hidden');
  els.fileName.textContent = '';
  els.gbInput.value = '';
  els.gbResult.classList.add('hidden');
  els.gbResult.innerHTML = '';
  els.gbStatus.textContent = 'Вставь ссылку на страницу мода — игра найдёт ZIP-файлы и скачает выбранный.';
  els.gbStatus.classList.remove('error');
  els.dropzone.classList.remove('dragover');
  els.fileInput.value = '';
  els.submit.dataset.mode = 'form';
  $$('#import-length button').forEach((b) => b.classList.toggle('active', Number(b.dataset.length) === state.import.clipLength));
  $$('#import-max button').forEach((b) => b.classList.toggle('active', Number(b.dataset.max) === state.import.maxClips));
  switchImportTab('file');
  setImportFormEnabled(true);
}

function setImportFormEnabled(enabled) {
  const els = getImportEls();
  [els.title, els.gbInput, els.gbResolve, els.fileInput].forEach((el) => { if (el) el.disabled = !enabled; });
  $$('#import-length button, #import-max button').forEach((b) => { b.disabled = !enabled; });
}

function openImportModal(context, tab = 'file') {
  resetImportUI(context);
  openModal('modal-import');
  switchImportTab(tab);
  setTimeout(() => {
    if (tab === 'gb') { const input = $('#gb-url-input'); if (input) input.focus(); }
  }, 100);
}

function switchImportTab(tab) {
  if (!state.import) return;
  state.import.tab = tab === 'gb' ? 'gb' : 'file';
  $$('.import-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.importTab === state.import.tab));
  const filePane = $('#import-pane-file');
  const gbPane = $('#import-pane-gb');
  if (filePane) filePane.classList.toggle('hidden', state.import.tab !== 'file');
  if (gbPane) gbPane.classList.toggle('hidden', state.import.tab !== 'gb');
}

function setImportFile(file) {
  if (!file) return;
  const name = String(file.name || '');
  if (!/\.(zip|mp4|webm|mov|mkv|avi|m4v|ogv|mpg|mpeg|wmv)$/i.test(name)) {
    showImportError('Поддерживаются ZIP-архивы и видеофайлы MP4, WebM, MOV, MKV, AVI.');
    return;
  }
  const maxSize = 800 * 1024 * 1024;
  if (file.size > maxSize) {
    showImportError(`Файл «${name}» больше 800 МБ (${formatBytes(file.size)}). Выберите файл поменьше.`);
    return;
  }
  state.import.file = file;
  clearImportError();
  const chip = $('#import-file-name');
  chip.textContent = `${name} · ${formatBytes(file.size)}`;
  chip.classList.remove('hidden');
}

function clearImportError() {
  const els = getImportEls();
  els.error.classList.add('hidden');
  els.error.textContent = '';
}

function showImportError(message) {
  const els = getImportEls();
  els.error.textContent = message;
  els.error.classList.remove('hidden');
}

function setGbStatus(message, isError = false) {
  const el = $('#gb-status');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', Boolean(isError));
}

async function resolveGameBananaLink() {
  const els = getImportEls();
  const url = els.gbInput.value.trim();
  if (!url) {
    setGbStatus('Вставь ссылку на мод с gamebanana.com — например, https://gamebanana.com/mods/12345', true);
    return;
  }
  clearImportError();
  state.import.gb = { info: null, fileId: null, loading: true };
  els.gbResult.classList.add('hidden');
  els.gbResult.innerHTML = '';
  setGbStatus('Проверяем ссылку и ищем ZIP-файлы…', false);
  setBusy(els.gbResolve, true);
  try {
    const data = await apiFetch('/api/gamebanana/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const info = data.info;
    state.import.gb.info = info;
    state.import.gb.fileId = info.files.length ? info.files[0].id : null;
    state.import.gb.loading = false;
    renderGbResult();
  } catch (err) {
    state.import.gb = { info: null, fileId: null, loading: false };
    els.gbResult.classList.add('hidden');
    els.gbResult.innerHTML = '';
    setGbStatus(err.message || 'Не удалось проверить ссылку.', true);
  } finally {
    setBusy(els.gbResolve, false);
  }
}

function renderGbResult() {
  const els = getImportEls();
  const gb = state.import.gb;
  const info = gb.info;
  if (!info) return;
  if (!info.files || !info.files.length) {
    els.gbResult.classList.add('hidden');
    els.gbResult.innerHTML = '';
    const extra = info.otherExtensions && info.otherExtensions.length ? ` Найдены только: ${info.otherExtensions.join(', ')}.` : '';
    setGbStatus(`У мода «${info.name}» нет ZIP-файлов.${extra} Игра умеет распаковывать только ZIP — выбери другой мод или скачай ZIP вручную.`, true);
    return;
  }
  const owner = info.owner ? `автор: ${info.owner}` : '';
  const cat = info.category ? `категория: ${info.category}` : '';
  const sub = [owner, cat].filter(Boolean).join(' · ');
  const files = info.files.map((f) => {
    const selected = f.id === gb.fileId;
    const warning = f.avResult && !['clean', 'ok', 'unknown'].includes(String(f.avResult).toLowerCase());
    return `
      <label class="gb-file${selected ? ' selected' : ''}">
        <input type="radio" name="gb-file" value="${esc(f.id)}" ${selected ? 'checked' : ''}>
        <span class="gb-file-name">${esc(f.name)}${f.archived ? ' (архивный)' : ''}</span>
        <span class="gb-file-size">${f.version ? `v${esc(f.version)} · ` : ''}${formatBytes(f.size)}</span>
        ${warning ? `<span class="gb-warning">Проверка GameBanana: ${esc(f.avResult)}</span>` : ''}
      </label>`;
  }).join('');
  els.gbResult.innerHTML = `
    <div class="gb-mod-head">
      <div><b>${esc(info.name)}</b><small>${esc(sub)}</small></div>
      <span class="meta-pill src-gamebanana">${info.files.length} ${plural(info.files.length, 'ZIP', 'ZIP', 'ZIP')}</span>
    </div>
    <div class="gb-files">${files}</div>
    <p class="field-hint">${info.files.length > 1 ? 'Выбери ZIP-архив, который нужно скачать и нарезать.' : 'Найден один ZIP-архив — можно импортировать.'} Внутри должны быть видеофайлы (MP4, WebM, MOV, MKV, AVI).</p>`;
  els.gbResult.classList.remove('hidden');
  setGbStatus(`Мод найден: «${info.name}». Осталось выбрать ZIP и нажать «Импортировать».`, false);
}

function onGbFileChange(event) {
  const input = event.target.closest('input[name="gb-file"]');
  if (!input) return;
  state.import.gb.fileId = input.value;
  $$('#gb-result .gb-file').forEach((label) => {
    const radio = label.querySelector('input');
    label.classList.toggle('selected', Boolean(radio && radio.checked));
  });
  clearImportError();
}

function setImportProgressUI({ title, percent, message, steps, error }) {
  const els = getImportEls();
  if (title != null) $('#import-progress-title').textContent = title;
  if (percent != null) {
    $('#import-progress-percent').textContent = `${percent}%`;
    $('#import-progress-fill').style.width = `${clamp(percent, 0, 100)}%`;
  }
  if (message != null) $('#import-progress-msg').textContent = message;
  if (steps) {
    $('#import-progress-steps').innerHTML = steps.map((s) => `<span class="p-step ${s.state}">${esc(s.label)}</span>`).join('');
  }
  if (error) showImportError(error);
}

function computeJobSteps(job) {
  const defs = [
    ['downloading', 'Скачивание'],
    ['extracting', 'Распаковка'],
    ['analyzing', 'Анализ'],
    ['slicing', 'Нарезка'],
    ['finalizing', 'Сборка'],
  ].filter(([key]) => key !== 'downloading' || job.type === 'gamebanana');
  const order = ['downloading', 'extracting', 'analyzing', 'slicing', 'finalizing'];
  const currentIdx = job.status === 'done' ? order.length : order.indexOf(job.status);
  return defs.map(([key, label]) => {
    const idx = order.indexOf(key);
    let st = 'pending';
    if (job.status === 'error') {
      const failIdx = order.indexOf(job.failedStatus || job.lastStatus || '') >= 0 ? order.indexOf(job.failedStatus || job.lastStatus) : Math.max(0, currentIdx < 0 ? 0 : currentIdx - 1);
      st = idx < failIdx ? 'done' : idx === failIdx ? 'error' : 'pending';
    } else if (job.status === 'done' || idx < currentIdx) {
      st = 'done';
    } else if (idx === currentIdx) {
      st = 'active';
    }
    return { key, label, state: st };
  });
}

function applyJobProgress(job) {
  const statusLabel = {
    queued: 'В очереди',
    downloading: 'Скачиваем архив',
    extracting: 'Распаковываем',
    analyzing: 'Анализируем',
    slicing: 'Нарезаем сцены',
    finalizing: 'Собираем пак',
    done: 'Готово',
    error: 'Ошибка',
  }[job.status] || 'Импортируем';
  let title = `${statusLabel}: «${job.title}»`;
  if (job.status === 'slicing' && job.scenesTotal) {
    title = `Нарезаем сцены ${job.scenesDone || 0} из ${job.scenesTotal}`;
  }
  setImportProgressUI({
    title,
    percent: job.progress || 0,
    message: job.message || '',
    steps: computeJobSteps(job),
    error: null,
  });
}

function startDemoFlow(context) {
  const existing = state.library.find((p) => p.isDemo);
  if (existing) {
    finishImportSelection(existing.id, context);
    return;
  }
  resetImportUI(context);
  openModal('modal-import');
  beginProgressView('Готовим демо-пак…');
  state.import.running = true;
  state.import.progress = 3;
  setImportProgressUI({
    title: 'Готовим демо-пак «Космический рейс»',
    percent: 3,
    message: 'Распаковываем пример и нарезаем сцены…',
    steps: [
      { label: 'Распаковка', state: 'active' },
      { label: 'Анализ', state: 'pending' },
      { label: 'Нарезка', state: 'pending' },
      { label: 'Сборка', state: 'pending' },
    ],
    error: null,
  });
  apiFetch('/api/packs/demo', { method: 'POST' })
    .then((data) => {
      if (data && data.done && data.packId) {
        state.import.running = false;
        state.import.done = true;
        setImportProgressUI({ percent: 100, title: 'Демо-пак готов', message: 'Добавляем пак в библиотеку…' });
        setTimeout(() => finishImportSelection(data.packId, state.import.context), 350);
        return;
      }
      startImportPolling(data.jobId, data.job);
    })
    .catch((err) => {
      state.import.running = false;
      setImportProgressUI({ title: 'Не удалось подготовить демо-пак', message: err.message || '', error: err.message || 'Ошибка импорта' });
      endProgressViewWithError();
    });
}

function beginProgressView(title) {
  const els = getImportEls();
  els.formArea.classList.add('hidden');
  els.progress.classList.remove('hidden');
  els.error.classList.add('hidden');
  els.submit.classList.add('hidden');
  els.submit.disabled = true;
  els.cancel.textContent = 'Свернуть';
  $$('.import-tab').forEach((b) => { b.disabled = true; });
  setImportFormEnabled(false);
  $('#import-progress-title').textContent = title;
  $('#import-progress-percent').textContent = '0%';
  $('#import-progress-fill').style.width = '0%';
  $('#import-progress-msg').textContent = '';
  $('#import-progress-steps').innerHTML = '';
}

function endProgressViewWithError() {
  const els = getImportEls();
  els.submit.classList.remove('hidden');
  els.submit.disabled = false;
  els.submit.innerHTML = `${icon('refresh')}<span>Попробовать снова</span>`;
  els.submit.dataset.mode = 'retry';
  els.cancel.textContent = 'Закрыть';
}

function startImportPolling(jobId, initialJob) {
  const imp = state.import;
  imp.jobId = jobId;
  imp.running = true;
  imp.done = false;
  if (imp.pollTimer) clearTimeout(imp.pollTimer);
  beginProgressView(initialJob ? `Импортируем «${initialJob.title}»` : 'Импортируем…');
  if (initialJob) applyJobProgress(initialJob);

  const tick = async () => {
    if (state.import.jobId !== jobId || state.import.done) return;
    try {
      const data = await apiFetch(`/api/jobs/${jobId}`);
      if (state.import.jobId !== jobId || state.import.done) return;
      const job = data.job;
      applyJobProgress(job);
      if (job.status === 'done') {
        handleImportJobDone(job);
        return;
      }
      if (job.status === 'error') {
        handleImportJobError(job);
        return;
      }
    } catch (err) {
      // Разовый сбой сети не должен ломать импорт — попробуем ещё раз.
      setImportProgressUI({ message: 'Ждём ответ сервера…' });
    }
    if (state.import.jobId === jobId && !state.import.done) {
      state.import.pollTimer = setTimeout(tick, 450);
    }
  };
  state.import.pollTimer = setTimeout(tick, 300);
}

function handleImportJobDone(job) {
  const imp = state.import;
  imp.running = false;
  imp.done = true;
  applyJobProgress({ ...job, status: 'done', progress: 100 });
  setImportProgressUI({
    title: 'Пак готов!',
    percent: 100,
    message: job.message || 'Добавляем пак в библиотеку…',
    error: null,
  });
  const els = getImportEls();
  els.submit.classList.add('hidden');
  els.cancel.textContent = 'Закрыть';
  $('#import-progress-steps').innerHTML = computeJobSteps({ ...job, status: 'done' }).map((s) => `<span class="p-step done">${esc(s.label)}</span>`).join('');
  toast(job.message || 'Пак готов!', 'success');
  setTimeout(() => {
    if (state.import.done && state.import.jobId === job.id) {
      finishImportSelection(job.packId, state.import.context);
    }
  }, 750);
}

function handleImportJobError(job) {
  const imp = state.import;
  imp.running = false;
  const steps = computeJobSteps({ ...job, status: 'active', failedStatus: job.failedStatus });
  setImportProgressUI({
    title: 'Импорт не получился',
    percent: job.progress || 0,
    message: 'Можно попробовать другой файл или ссылку.',
    steps,
    error: job.error || 'Не удалось импортировать пак.',
  });
  endProgressViewWithError();
}

function finishImportSelection(packId, context) {
  const ctx = context || 'solo';
  closeModal('modal-import');
  refreshLibrary(true).then(async () => {
    const pack = getPackById(packId);
    if (!pack) {
      toast('Пак готов, но не найден в библиотеке. Обновите страницу.', 'error');
      return;
    }
    if (ctx === 'solo') {
      closeModal('modal-library');
      selectPackForSolo(packId);
      if (state.screen !== 'solo') showScreen('solo');
      renderSolo();
      toast(`Пак «${pack.title}» готов и выбран.`, 'success');
    } else if (ctx === 'lobby') {
      closeModal('modal-library');
      const ok = await hostSetPack(packId);
      if (ok) toast(`Пак «${pack.title}» выбран для лобби.`, 'success');
    } else {
      if ($('#modal-library').classList.contains('open')) {
        renderLibraryGrid();
        const card = $(`.lib-card[data-pack-id="${CSS.escape(packId)}"]`);
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  });
}

async function handleImportSubmit() {
  const els = getImportEls();
  const imp = state.import;
  if (imp.running) return;
  clearImportError();
  const title = els.title.value.trim();
  const clipLength = imp.clipLength;
  const maxClips = imp.maxClips;

  if (imp.tab === 'file') {
    if (!imp.file) {
      showImportError('Сначала выбери ZIP-архив или видеофайл.');
      return;
    }
    beginProgressView(`Загружаем «${imp.file.name}»…`);
    state.import.running = true;
    state.import.done = false;
    setImportProgressUI({
      percent: 4,
      message: `Передаём файл на сервер (${formatBytes(imp.file.size)}). Для больших архивов это может занять несколько секунд…`,
      steps: [
        { label: 'Загрузка', state: 'active' },
        { label: 'Распаковка', state: 'pending' },
        { label: 'Анализ', state: 'pending' },
        { label: 'Нарезка', state: 'pending' },
        { label: 'Сборка', state: 'pending' },
      ],
      error: null,
    });
    const form = new FormData();
    form.append('file', imp.file, imp.file.name);
    form.append('title', title);
    form.append('clipLength', String(clipLength));
    form.append('maxClips', String(maxClips));
    try {
      const data = await apiFetch('/api/packs/import', { method: 'POST', body: form });
      startImportPolling(data.jobId, data.job);
    } catch (err) {
      state.import.running = false;
      setImportProgressUI({
        title: 'Файл не принят',
        percent: 0,
        message: 'Проверьте файл и попробуйте снова.',
        steps: [{ label: 'Загрузка', state: 'error' }, { label: 'Распаковка', state: 'pending' }],
        error: err.message || 'Не удалось загрузить файл.',
      });
      endProgressViewWithError();
    }
    return;
  }

  // Вкладка GameBanana
  if (!imp.gb.info) {
    showImportError('Сначала проверь ссылку на мод кнопкой «Проверить».');
    return;
  }
  if (!imp.gb.fileId) {
    showImportError('Выбери ZIP-файл из списка.');
    return;
  }
  const url = els.gbInput.value.trim();
  beginProgressView('Готовим импорт с GameBanana…');
  state.import.running = true;
  state.import.done = false;
  setImportProgressUI({
    percent: 2,
    message: 'Передаём задачу серверу…',
    steps: [
      { label: 'Скачивание', state: 'active' },
      { label: 'Распаковка', state: 'pending' },
      { label: 'Анализ', state: 'pending' },
      { label: 'Нарезка', state: 'pending' },
      { label: 'Сборка', state: 'pending' },
    ],
    error: null,
  });
  try {
    const data = await apiFetch('/api/gamebanana/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, fileId: imp.gb.fileId, title, clipLength, maxClips }),
    });
    startImportPolling(data.jobId, data.job);
  } catch (err) {
    state.import.running = false;
    if (err.info) {
      imp.gb.info = err.info;
    }
    setImportProgressUI({
      title: 'Импорт не запустился',
      percent: 0,
      message: 'Проверьте ссылку и выбранный файл.',
      steps: [{ label: 'Скачивание', state: 'error' }, { label: 'Распаковка', state: 'pending' }],
      error: err.message || 'Не удалось запустить импорт.',
    });
    endProgressViewWithError();
  }
}

function onImportSubmitClick() {
  const els = getImportEls();
  if (els.submit.dataset.mode === 'retry') {
    // Возвращаемся к форме с сохранёнными данными, чтобы можно было поправить файл или ссылку.
    els.formArea.classList.remove('hidden');
    els.progress.classList.add('hidden');
    els.error.classList.add('hidden');
    els.submit.classList.remove('hidden');
    els.submit.disabled = false;
    els.submit.innerHTML = `${icon('zap')}<span>Импортировать</span>`;
    els.submit.dataset.mode = 'form';
    els.cancel.textContent = 'Отмена';
    $$('.import-tab').forEach((b) => { b.disabled = false; });
    setImportFormEnabled(true);
    if (state.import.gb.info) renderGbResult();
    return;
  }
  handleImportSubmit();
}

function onImportModalClosed() {
  const imp = state.import;
  if (!imp) return;
  if (imp.pollTimer) clearTimeout(imp.pollTimer);
  imp.pollTimer = null;
  imp.running = false;
  imp.jobId = null;
  imp.done = false;
  const els = getImportEls();
  if (els.modal) {
    els.cancel.textContent = 'Отмена';
    els.submit.dataset.mode = 'form';
  }
}

/* ------------------------------------------------------- события библиотеки */
function initLibraryEvents() {
  const menuLib = $('#menu-library-btn');
  if (menuLib) menuLib.addEventListener('click', () => openLibrary('library'));

  const libGrid = $('#library-grid');
  if (libGrid) {
    libGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-action]');
      if (!btn) return;
      const packId = btn.dataset.packId;
      if (btn.dataset.action === 'select-pack') selectPackFromLibrary(packId);
      else if (btn.dataset.action === 'delete-pack') deletePackById(packId);
      else if (btn.dataset.action === 'fav-pack') toggleLibraryFavorite(packId);
    });
  }

  const libSearch = $('#lib-search');
  if (libSearch) {
    libSearch.addEventListener('input', () => {
      state.libView = state.libView || { query: '', sort: 'default', favOnly: false };
      state.libView.query = libSearch.value || '';
      renderLibraryGrid();
    });
  }
  const libSort = $('#lib-sort');
  if (libSort) {
    libSort.addEventListener('change', () => {
      state.libView = state.libView || { query: '', sort: 'default', favOnly: false };
      state.libView.sort = libSort.value || 'default';
      renderLibraryGrid();
    });
  }
  const libFav = $('#lib-fav-only');
  if (libFav) {
    libFav.addEventListener('click', () => {
      state.libView = state.libView || { query: '', sort: 'default', favOnly: false };
      state.libView.favOnly = !state.libView.favOnly;
      renderLibraryGrid();
    });
  }

  const libZip = $('#lib-upload-zip');
  if (libZip) libZip.addEventListener('click', () => openImportModal(state.libraryCtx, 'file'));
  const libGb = $('#lib-gamebanana');
  if (libGb) libGb.addEventListener('click', () => openImportModal(state.libraryCtx, 'gb'));
  const libDemo = $('#lib-demo');
  if (libDemo) libDemo.addEventListener('click', () => startDemoFlow(state.libraryCtx));

  // Вкладки импорта
  $$('.import-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.import.running) return;
      switchImportTab(btn.dataset.importTab);
    });
  });

  // Сегментированные настройки импорта
  const lenWrap = $('#import-length');
  if (lenWrap) {
    lenWrap.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-length]');
      if (!btn || btn.disabled) return;
      state.import.clipLength = Number(btn.dataset.length) || 8;
      $$('button', lenWrap).forEach((b) => b.classList.toggle('active', b === btn));
    });
  }
  const maxWrap = $('#import-max');
  if (maxWrap) {
    maxWrap.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-max]');
      if (!btn || btn.disabled) return;
      state.import.maxClips = Number(btn.dataset.max) || 10;
      $$('button', maxWrap).forEach((b) => b.classList.toggle('active', b === btn));
    });
  }

  // Файл и dropzone
  const dropzone = $('#import-dropzone');
  const fileInput = $('#import-file-input');
  if (dropzone && fileInput) {
    dropzone.addEventListener('click', (event) => {
      if (event.target === fileInput) return;
      if (!fileInput.disabled) fileInput.click();
    });
    dropzone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!fileInput.disabled) fileInput.click();
      }
    });
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files[0]) setImportFile(fileInput.files[0]);
      fileInput.value = '';
    });
    ['dragenter', 'dragover'].forEach((ev) => {
      dropzone.addEventListener(ev, (event) => {
        event.preventDefault();
        if (!dropzone.classList.contains('locked')) dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'dragend'].forEach((ev) => {
      dropzone.addEventListener(ev, (event) => {
        event.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
      if (fileInput.disabled) return;
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
      if (file) setImportFile(file);
    });
  }

  // GameBanana
  const gbResolve = $('#gb-resolve-btn');
  if (gbResolve) gbResolve.addEventListener('click', resolveGameBananaLink);
  const gbInput = $('#gb-url-input');
  if (gbInput) {
    gbInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        resolveGameBananaLink();
      }
    });
  }
  const gbResult = $('#gb-result');
  if (gbResult) gbResult.addEventListener('change', onGbFileChange);

  const submit = $('#import-submit-btn');
  if (submit) submit.addEventListener('click', onImportSubmitClick);
}
