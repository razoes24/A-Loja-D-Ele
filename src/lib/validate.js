'use strict';

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Caracteres de controlo (passam a espaço) e caracteres invisíveis ou de mudança de direção
// do texto (removidos), que podiam disfarçar nomes na agenda.
const CONTROL_CHARS = new RegExp('[\u0000-\u001f\u007f-\u009f\u2028\u2029]', 'g');
const INVISIBLE_CHARS = new RegExp('[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]', 'g');

// Remove caracteres de controlo e espaços repetidos.
function cleanText(value, max = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(INVISIBLE_CHARS, '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Normaliza um telemóvel português: aceita espaços, hífens, pontos, parênteses e os prefixos
 * +351 / 00351 / 351. Devolve "9XXXXXXXX" (9 dígitos) ou null se inválido.
 */
function normalizePhone(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  let s = String(value).trim().replace(/[\s\-.()]/g, '');
  if (s.startsWith('+351')) s = s.slice(4);
  else if (s.startsWith('00351')) s = s.slice(5);
  else if (s.length === 12 && s.startsWith('351')) s = s.slice(3);
  return /^9\d{8}$/.test(s) ? s : null;
}

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (s.length > 254 || !EMAIL_RE.test(s)) return null;
  const tld = s.split('.').pop();
  if (tld.length < 2) return null;
  return s;
}

function normalizeName(value) {
  const s = cleanText(value, 80);
  return s.length >= 2 ? s : null;
}

function toInt(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : NaN);
  return Number.isSafeInteger(n) ? n : null;
}

module.exports = { HttpError, cleanText, normalizePhone, normalizeEmail, normalizeName, toInt };
