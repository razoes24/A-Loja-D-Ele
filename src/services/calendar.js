'use strict';
// "Adicionar ao calendário" no fim da marcação: link do Google Calendar e ficheiro .ics
// (calendário do iPhone/Mac, Outlook, etc.). Datas sempre em UTC, por isso funcionam em qualquer fuso.
const { config } = require('../config');

/** 2026-10-16T14:30:00.000Z -> 20261016T143000Z */
function utcStamp(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function eventInfo(row) {
  return {
    title: `${row.service_name} – ${config.shopName}`,
    details: `${row.service_name} (${row.duration_min} min). Se não puder vir, avise a barbearia.`,
    location: config.shopAddress || config.shopName,
  };
}

function googleCalendarUrl(row) {
  const e = eventInfo(row);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: e.title,
    dates: `${utcStamp(row.start_at)}/${utcStamp(row.end_at)}`,
    details: e.details,
    location: e.location,
    ctz: config.TZ,
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

/** Escapa texto para o formato iCalendar (RFC 5545). */
function icsText(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Linhas iCalendar com mais de 75 octetos são dobradas (RFC 5545 §3.1). */
function fold(line) {
  const out = [];
  let cur = '';
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch) > 73) { out.push(cur); cur = ' '; }
    cur += ch;
  }
  out.push(cur);
  return out.join('\r\n');
}

function icsFile(row, now = new Date()) {
  const e = eventInfo(row);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${icsText(config.shopName)}//Marcacoes//PT`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsText(config.shopName)}`,
    'BEGIN:VEVENT',
    `UID:${row.public_token}@alojadele`,
    `DTSTAMP:${utcStamp(now.toISOString())}`,
    `DTSTART:${utcStamp(row.start_at)}`,
    `DTEND:${utcStamp(row.end_at)}`,
    `SUMMARY:${icsText(e.title)}`,
    `DESCRIPTION:${icsText(e.details)}`,
    `LOCATION:${icsText(e.location)}`,
    'STATUS:CONFIRMED',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${icsText(e.title)}`,
    'TRIGGER:-PT1H',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** Links a mostrar ao cliente no fim da marcação. */
function links(row) {
  if (!row.public_token) return null;
  return { google: googleCalendarUrl(row), ics: `/api/calendar/${row.public_token}.ics` };
}

module.exports = { googleCalendarUrl, icsFile, links, utcStamp };
