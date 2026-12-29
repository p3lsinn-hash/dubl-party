'use strict';

/* ==========================================================================
   Перевод текстов реплик пака озвучки.
   Основной бесплатный endpoint — Google Translate (clients5, без ключа),
   запасной — MyMemory. Готовый перевод кэшируется в meta.json пака:
   pack.translations[lang] = { [lineId]: 'текст на языке' }.
   ========================================================================== */

const SUPPORTED_TRANSLATION_LANGS = ['en', 'ru', 'es', 'pt', 'de', 'fr', 'pl', 'uk', 'tr', 'th'];

class TranslateError extends Error {
  constructor(message, code = 'TRANSLATE_ERROR') {
    super(message);
    this.name = 'TranslateError';
    this.code = code;
  }
}

function detectSourceLang(text) {
  const s = String(text || '');
  const cyr = (s.match(/[А-Яа-яЁёІіЇїЄєҐґ]/g) || []).length;
  const lat = (s.match(/[A-Za-z]/g) || []).length;
  if (cyr >= lat && cyr > 0) {
    if (/[ІіЇїЄєҐґ]/.test(s)) return 'uk';
    return 'ru';
  }
  return 'en';
}

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'DublParty/1.0 (local LAN dubbing game)', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function extractGoogleText(data) {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) {
    const parts = [];
    for (const item of data) {
      if (typeof item === 'string') parts.push(item);
      else if (Array.isArray(item)) parts.push(item.filter((x) => typeof x === 'string').join(''));
    }
    return parts.join(' ').trim();
  }
  if (data && typeof data === 'object') {
    if (typeof data.translatedText === 'string') return data.translatedText;
    if (Array.isArray(data.sentences)) return data.sentences.map((s) => (s && s.trans) || '').join(' ').trim();
  }
  return '';
}

async function translateViaGoogle(text, source, target) {
  const sl = source || 'auto';
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(target)}&q=${encodeURIComponent(text)}`;
  const data = await fetchJson(url);
  const out = extractGoogleText(data);
  if (!out) throw new Error('Пустой ответ Google Translate');
  return out;
}

async function translateViaMyMemory(text, source, target) {
  const sl = source && source !== 'auto' ? source : detectSourceLang(text);
  if (sl === target) return text;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(sl)}|${encodeURIComponent(target)}`;
  const data = await fetchJson(url);
  if (data && data.quotaFinished) {
    throw new TranslateError('Дневной лимит бесплатного перевода исчерпан. Попробуйте позже или выберите другой язык.', 'QUOTA');
  }
  if (data && data.responseStatus && Number(data.responseStatus) >= 400) {
    throw new Error(String(data.responseDetails || 'Ошибка MyMemory'));
  }
  const out = data && data.responseData && data.responseData.translatedText;
  if (typeof out !== 'string' || !out.trim()) throw new Error('Пустой ответ MyMemory');
  return out.trim();
}

async function translateText(text, target, source) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  const src = source || detectSourceLang(clean);
  if (src === target) return clean;
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const out = await translateViaGoogle(clean, src, target);
      if (out && out.trim()) return out.trim();
    } catch (err) {
      lastErr = err;
    }
    try {
      const out = await translateViaMyMemory(clean, src, target);
      if (out && out.trim()) return out.trim();
    } catch (err) {
      lastErr = err;
      if (err instanceof TranslateError && err.code === 'QUOTA') break;
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * 400));
  }
  throw lastErr || new Error('Сервис перевода недоступен');
}

/**
 * Переводит все тексты реплик пака на язык target и сохраняет результат в pack.translations[target].
 * @returns {{ translated: number, total: number, cached: boolean }}
 */
async function translatePack(pack, lang, library) {
  const target = String(lang || '').toLowerCase();
  if (!SUPPORTED_TRANSLATION_LANGS.includes(target)) {
    throw new TranslateError('Этот язык перевода не поддерживается.', 'BAD_LANG');
  }
  const entries = [];
  for (const clip of pack.clips || []) {
    for (const line of clip.lines || []) {
      if (line && line.id && typeof line.text === 'string' && line.text.trim()) entries.push(line);
    }
  }
  if (!entries.length) {
    throw new TranslateError('В паке нет текста реплик для перевода.', 'NO_TEXT');
  }
  const existing = pack.translations && pack.translations[target];
  if (existing && entries.every((line) => typeof existing[line.id] === 'string' && existing[line.id].trim())) {
    return { translated: entries.length, total: entries.length, cached: true };
  }

  const result = {};
  let firstError = null;
  let index = 0;
  const worker = async () => {
    while (index < entries.length && !firstError) {
      const line = entries[index];
      index += 1;
      try {
        result[line.id] = await translateText(line.text, target);
      } catch (err) {
        firstError = err;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (firstError) {
    if (firstError instanceof TranslateError) throw firstError;
    throw new TranslateError('Не удалось связаться с сервисом перевода. Проверьте интернет и попробуйте ещё раз.', 'NETWORK');
  }
  for (const line of entries) {
    if (typeof result[line.id] !== 'string' || !result[line.id].trim()) result[line.id] = line.text;
  }
  pack.translations = pack.translations || {};
  pack.translations[target] = result;
  pack.translationsUpdatedAt = { ...(pack.translationsUpdatedAt || {}), [target]: Date.now() };
  library.savePack(pack);
  return { translated: entries.length, total: entries.length, cached: false };
}

module.exports = {
  SUPPORTED_TRANSLATION_LANGS,
  TranslateError,
  detectSourceLang,
  translateText,
  translatePack,
};
