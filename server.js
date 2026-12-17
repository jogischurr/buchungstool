#!/usr/bin/env node
/* =====================================================================
 * Buchungsportal der Gemeinde Spraitbach – Backend "Liegenschaften"
 * Version 1.4 (10.11.2026, Mehrere Liegenschaften: Kulturhalle, Sporthalle, Seniorenzentrum, Rathaus)
 *
 * Neu in 1.1:
 *  - Anfragen sperren den Zeitraum sofort als "reserviert" (im Kalender sichtbar,
 *    ohne Kontaktdaten) – parallele Buchungen desselben Slots sind unmöglich
 *  - Freigabe-Workflow: Bestätigung nur durch die Hallenverwalterin im Backend
 *    (im Backend vorbereitete E-Mail-Benachrichtigung + Buchungsbestätigung)
 *  - Verwalterin-E-Mail im Backend änderbar (data/einstellungen.json)
 *  - Öffentliche Kostenübersicht für Interessenten (im Backend pflegbar)
 *  - Rechnungs-Modus: nach Veranstaltungsende Rechnung im Backend erstellen
 *    (fortlaufende Nummer + Erstellungsdatum werden an der Buchung gespeichert)
 *
 * Zero-Dependency-Server (nur Node.js-Core, kein npm install nötig).
 * Ablageort z. B.: C:\tools\buchungsportal\server.js
 *                  C:\tools\buchungsportal\public\index.html
 *                  C:\tools\buchungsportal\public\admin.html
 *                  C:\tools\buchungsportal\.env
 *
 * Funktionen:
 *  - Bürger-Portal (public/index.html): BuchungsANFRAGE für die Kulturhalle
 *    in Stufen: Foyer, große Halle, kleine Halle, Küche (beliebig kombinierbar)
 *  - Verwaltungs-Backend (public/admin.html, login-geschützt):
 *    Anfragen bestätigen/ablehnen, Direktbuchungen, Sperrzeiten, Notizen
 *  - Konfliktprüfung: Überschneidungen bestätigter Buchungen werden
 *    erkannt (gleicher Tag + Zeitüberlappung + gemeinsamer Raum)
 *  - Persistenz: data/bookings.json (atomar geschrieben)
 *  - Sicherheit (an E-Mail-Assistent v2.5 angelehnt): APP_PASSWORD Pflicht
 *    (mind. 12 Zeichen, sonst Exit 1), HttpOnly-Cookie SameSite=Strict,
 *    Sitzungsablauf, Login-Rate-Limit, Host-/Origin-Prüfung,
 *    Sicherheits-Header, Timing-safe Passwortvergleich
 *
 * Start:      node server.js      (aus dem Programmordner)
 * Portal:     http://localhost:3141/
 * Verwaltung: http://localhost:3141/admin
 * ===================================================================== */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ---------- .env einlesen (Key=Wert, Kommentar #) ---------- */
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
})();

const PORT = parseInt(process.env.PORT || '3141', 10);
const BIND_HOST = process.env.BIND_HOST || '127.0.0.1';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_HOURS = parseFloat(process.env.SESSION_HOURS || '12');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = '1.4';

if (APP_PASSWORD.length < 12) {
  console.error('[buchung] FEHLER: APP_PASSWORD fehlt oder ist kürzer als 12 Zeichen. In .env setzen und neu starten.');
  process.exit(1);
}
if (SESSION_HOURS <= 0 || !isFinite(SESSION_HOURS)) {
  console.error('[buchung] FEHLER: SESSION_HOURS muss eine positive Zahl sein.');
  process.exit(1);
}

/* ---------- Buchbare Räume (Stufen der Kulturhalle) ---------- */
/* ---------- Buchbare Liegenschaften und Räume ---------- */
const GEBAEUDE = {
  kulturhalle: {
    name: 'Kulturhalle',
    raeume: {
      foyer:        { name: 'Foyer', beschreibung: 'Empfangsbereich mit Garderobe, gut für kleine Anlässe und Empfänge' },
      grosse_halle: { name: 'Große Halle', beschreibung: 'Hauptsaal der Kulturhalle, maximaler Fassungsraum' },
      kleine_halle: { name: 'Kleine Halle', beschreibung: 'Nebenraum, gut für Sitzungen, Kurse und Feiern' },
      kueche:       { name: 'Küche', beschreibung: 'Schulküche mit Ausgabe' },
    },
  },
  sporthalle: {
    name: 'Sporthalle',
    raeume: {
      halle:  { name: 'Halle', beschreibung: 'Sporthalle inkl. Nebenanlagen' },
      foyer:  { name: 'Foyer', beschreibung: 'Foyer der Sporthalle' },
      kueche: { name: 'Küche', beschreibung: 'Küche der Sporthalle' },
    },
  },
  seniorenzentrum: {
    name: 'Seniorenzentrum',
    raeume: {
      begegnungsraum: { name: 'Begegnungsraum', beschreibung: 'Begegnungsraum des Seniorenzentrums' },
    },
  },
  rathaus: {
    name: 'Rathaus',
    raeume: {
      buergersaal: { name: 'Bürgersaal', beschreibung: 'Bürgersaal im Rathaus' },
      kueche:      { name: 'Küche', beschreibung: 'Küche im Rathaus' },
      ofen:        { name: 'Ofen', beschreibung: 'Ofen' },
    },
  },
};

function istGebaeude(g) { return typeof g === 'string' && !!GEBAEUDE[g]; }
function raumName(gebKey, raumKey) {
  const g = GEBAEUDE[gebKey];
  return g && g.raeume[raumKey] ? g.raeume[raumKey].name : raumKey;
}
const STATUSSE = ['angefragt', 'bestaetigt', 'abgelehnt', 'abgesagt', 'sperrung'];

/* ---------- Persistenz ---------- */
const DATA_FILE = path.join(DATA_DIR, 'bookings.json');
let bookings = [];
try {
  if (fs.existsSync(DATA_FILE)) {
    bookings = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(bookings)) throw new Error('kein Array');
  }
} catch (e) {
  console.error('[buchung] FEHLER: data/bookings.json unlesbar, starte mit leeren Buchungen. Datei prüfen!');
  bookings = [];
}
/* Migration: Alte Buchungen ohne Gebäude gehören zur Kulturhalle */
for (const b of bookings) {
  if (!istGebaeude(b.gebaeude)) b.gebaeude = 'kulturhalle';
  if (!Array.isArray(b.raeume)) b.raeume = [];
  if (typeof b.status !== 'string') b.status = 'angefragt';
}

function saveBookings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(bookings, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

/* ---------- Einstellungen (Verwalterin-E-Mail, Kostenübersicht) ---------- */
const SETTINGS_FILE = path.join(DATA_DIR, 'einstellungen.json');
let einstellungen = {
  verwalterEmail: 'brenner@spraitbach.de',
  kosten: [], /* Zeilen: [{raum, kategorie, preis}] – wird über das Backend gepflegt */
};
try {
  if (fs.existsSync(SETTINGS_FILE)) {
    const geladen = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (geladen && typeof geladen === 'object') einstellungen = { ...einstellungen, ...geladen };
  }
} catch (e) {
  console.error('[buchung] FEHLER: data/einstellungen.json unlesbar, nutze Standardwerte.');
}

function saveSettings() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(einstellungen, null, 2), 'utf8');
  fs.renameSync(tmp, SETTINGS_FILE);
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function sanitizeEinstellungen(body) {
  const out = { error: null, value: null };
  if (!body || typeof body !== 'object') return { error: 'Ungültige Anfrage.' };
  const mail = str(body.verwalterEmail, 160);
  if (!EMAIL_RE.test(mail)) return { error: 'Bitte eine gültige E-Mail-Adresse der Verwalterin angeben.' };
  let kosten = [];
  if (Array.isArray(body.kosten)) {
    if (body.kosten.length > 300) return { error: 'Maximal 300 Kostenzeilen.' };
    for (const z of body.kosten) {
      if (!z || typeof z !== 'object') return { error: 'Ungültige Kostenzeile.' };
      const betrag = Number(z.betrag);
      const betragOk = !(z.betrag === null || z.betrag === '' || z.betrag === undefined) && !isNaN(betrag) && betrag >= 0 && betrag <= 1000000;
      kosten.push({
        gebaeude: str(z.gebaeude, 40),
        raum: str(z.raum, 80), kategorie: str(z.kategorie, 120), preis: str(z.preis, 60),
        betrag: betragOk ? betrag : null, /* Zahl für die Gesamtberechnung im Portal */
      });
    }
  } else return { error: 'Ungültige Kostenübersicht.' };
  return { value: { verwalterEmail: mail.toLowerCase(), kosten } };
}

/* ---------- Sitzungen & Rate-Limit ---------- */
const SESSION_MS = SESSION_HOURS * 3600 * 1000;
const sessions = new Map(); // token -> {expires:ms}
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.expires <= now) sessions.delete(t);
}, 5 * 60 * 1000).unref();

const loginAttempts = new Map(); // ip -> {count, resetAt}
setInterval(() => {
  const now = Date.now();
  for (const [ip, a] of loginAttempts) if (a.resetAt <= now) loginAttempts.delete(ip);
}, 60 * 1000).unref();

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getIp(req) {
  return (req.socket && req.socket.remoteAddress) || 'unbekannt';
}

function isAuthed(req) {
  const token = parseCookies(req).buchung_session;
  if (!token || !sessions.has(token)) return false;
  const s = sessions.get(token);
  if (s.expires <= Date.now()) { sessions.delete(token); return false; }
  return true;
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/* ---------- Validierung ---------- */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function validDatum(d) { return DATE_RE.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z')); }
function validTime(t) { return TIME_RE.test(t); }
function validRooms(gebaeude, list) {
  const g = GEBAEUDE[gebaeude];
  return !!g && Array.isArray(list) && list.length > 0 && list.every((r) => g.raeume[r]);
}
function str(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

function sanitizeBookingInput(body, { requireContact }) {
  const gebaeude = str(body.gebaeude, 40);
  const raeume = body.raeume;
  const datum = str(body.datum, 10);
  const beginn = str(body.beginn, 5);
  const ende = str(body.ende, 5);
  if (!istGebaeude(gebaeude)) return { error: 'Bitte ein gültiges Gebäude wählen.' };
  if (!validRooms(gebaeude, raeume)) return { error: 'Bitte mindestens einen gültigen Raum wählen.' };
  if (!validDatum(datum)) return { error: 'Bitte ein gültiges Datum (JJJJ-MM-TT) angeben.' };
  if (!validTime(beginn) || !validTime(ende)) return { error: 'Bitte gültige Zeiten (HH:MM) angeben.' };
  if (ende <= beginn) return { error: 'Ende muss nach Beginn liegen.' };
  const name = str(body.name, 120);
  if (requireContact && name.length < 2) return { error: 'Bitte einen Ansprechpartner angeben.' };
  return {
    value: {
      gebaeude,
      raeume: [...new Set(raeume)],
      datum, beginn, ende,
      name,
      organisation: str(body.organisation, 120),
      email: str(body.email, 160),
      telefon: str(body.telefon, 60),
      zweck: str(body.zweck, 1000),
      personen: body.personen === undefined || body.personen === '' ? null : Math.max(0, Math.min(100000, parseInt(body.personen, 10) || 0)),
    },
  };
}

function raumUeberschneidung(a, b) {
  return a.some((r) => b.includes(r));
}

function zeitUeberschneidung(x, y) {
  return x.beginn < y.ende && y.beginn < x.ende;
}

/* Konflikt gegen alle BLOCKierenden Buchungen:
 * Reservierung (angefragt), Bestätigung und Sperrung sperren den Zeitraum.
 * Nur Buchungen im SELBEN Gebäude können kollidieren. */
function findeKonflikte(candidate, exceptId) {
  return bookings.filter((b) =>
    b.id !== exceptId &&
    (b.gebaeude || 'kulturhalle') === candidate.gebaeude &&
    ['angefragt', 'bestaetigt', 'sperrung'].includes(b.status) &&
    b.datum === candidate.datum &&
    zeitUeberschneidung(b, candidate) &&
    raumUeberschneidung(b.raeume, candidate.raeume)
  );
}

function publicView(b) {
  /* Öffentliche Ansicht: KEINE personenbezogenen Daten, nur Belegung.
   * Anfragen erscheinen nach außen als "reserviert" (Zeitraum gesperrt). */
  const status = b.status === 'angefragt' ? 'reserviert'
    : ['bestaetigt', 'sperrung'].includes(b.status) ? b.status : null;
  if (!status) return null;
  return { id: b.id, gebaeude: b.gebaeude || 'kulturhalle', raeume: b.raeume, datum: b.datum, beginn: b.beginn, ende: b.ende, status, titel: b.titel || null };
}

/* ---------- HTTP-Helfer ---------- */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendError(res, code, msg) { sendJson(res, code, { error: msg }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 100 * 1024) { reject(new Error('zu groß')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch { resolve(null); }
    });
    req.on('error', reject);
  });
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'");
}

/* Host-/Origin-Prüfung (DNS-Rebinding/CSRF); /login + /logout tolerieren Origin: null */
function hostOriginOk(req) {
  const host = (req.headers.host || '').toLowerCase();
  if (!/^([a-z0-9.\-\[\]:]+)$/.test(host)) return false;
  const allowed = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`, `localhost`, '127.0.0.1']);
  if (process.env.ALLOWED_HOSTS) {
    for (const h of process.env.ALLOWED_HOSTS.split(',').map((s) => s.trim().toLowerCase())) if (h) allowed.add(h);
  }
  if (!allowed.has(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') {
    const p = req.url.split('?')[0];
    if (p === '/login' || p === '/logout') return true;
    return false;
  }
  try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
}

/* ---------- Statische Dateien ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  let file = urlPath === '/' ? '/index.html' : urlPath === '/admin' ? '/admin.html' : urlPath;
  const safe = path.normalize(file).replace(/^([/\\])+/, '');
  const full = path.join(PUBLIC_DIR, safe);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Verboten'); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Nicht gefunden'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

/* ---------- API-Routen ---------- */
async function handleApi(req, res, url) {
  const p = url.pathname;

  if (p === '/login' && req.method === 'POST') {
    const ip = getIp(req);
    const now = Date.now();
    let att = loginAttempts.get(ip);
    if (!att || att.resetAt <= now) { att = { count: 0, resetAt: now + 5 * 60 * 1000 }; loginAttempts.set(ip, att); }
    att.count++;
    if (att.count > 10) return sendError(res, 429, 'Zu viele Anmeldeversuche. Bitte in 5 Minuten erneut versuchen.');
    const body = await readBody(req);
    if (!body || typeof body.password !== 'string') return sendError(res, 400, 'Ungültige Anfrage.');
    if (!timingSafeEqualStr(body.password, APP_PASSWORD)) return sendError(res, 401, 'Passwort falsch.');
    att.count = 0;
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expires: Date.now() + SESSION_MS });
    res.setHeader('Set-Cookie', `buchung_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}`);
    return sendJson(res, 200, { ok: true, version: VERSION });
  }

  if (p === '/logout' && req.method === 'POST') {
    const token = parseCookies(req).buchung_session;
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', 'buchung_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, { version: VERSION, loginErforderlich: true });
  }

  if (p === '/api/rooms' && req.method === 'GET') {
    /* Liegenschaften inkl. Räume – öffentlich für Portal und Backend */
    const out = {};
    for (const [k, g] of Object.entries(GEBAEUDE)) out[k] = { name: g.name, raeume: g.raeume };
    return sendJson(res, 200, out);
  }

  /* Öffentliche Belegungsansicht: reserviert + bestätigt + Sperrung, ohne Kontaktdaten */
  if (p === '/api/belegung' && req.method === 'GET') {
    const q = url.searchParams;
    const from = q.get('from') || '';
    const to = q.get('to') || '';
    const list = bookings
      .map(publicView)
      .filter(Boolean)
      .filter((b) => (!from || b.datum >= from) && (!to || b.datum <= to))
      .sort((a, b) => (a.datum + a.beginn).localeCompare(b.datum + b.beginn));
    return sendJson(res, 200, list);
  }

  /* Öffentliche Kostenübersicht für Interessenten */
  if (p === '/api/kosten' && req.method === 'GET') {
    return sendJson(res, 200, einstellungen.kosten);
  }

  /* Öffentliche Buchungsanfrage */
  if (p === '/api/anfrage' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body) return sendError(res, 400, 'Ungültige Anfrage.');
    const check = sanitizeBookingInput(body, { requireContact: true });
    if (check.error) return sendError(res, 400, check.error);
    const v = check.value;
    if (v.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) return sendError(res, 400, 'Bitte eine gültige E-Mail-Adresse angeben.');
    const konflikte = findeKonflikte(v);
    if (konflikte.length > 0) {
      return sendJson(res, 409, {
        error: 'Für den gewählten Zeitraum liegt bereits eine Buchung oder Reservierung vor.',
        konfliktRaeume: [...new Set(konflikte.flatMap((k) => k.raeume))].filter((r) => v.raeume.includes(r)).map((r) => raumName(v.gebaeude, r)),
      });
    }
    /* Kategorie + voraussichtliche Gebühr (vom Portal berechnet, im Backend änderbar) */
    const gebuehrZahl = Number(body.gebuehr);
    const booking = {
      id: crypto.randomUUID(), ...v, titel: '',
      kategorie: str(body.kategorie, 60),
      gebuehr: (body.gebuehr === null || body.gebuehr === undefined || body.gebuehr === '' || isNaN(gebuehrZahl) || gebuehrZahl < 0 || gebuehrZahl > 1000000) ? null : gebuehrZahl,
      gebuehrHinweis: '',
      status: 'angefragt', notiz: '',
      erstelltAm: new Date().toISOString(), entschiedenAm: null,
    };
    bookings.push(booking);
    saveBookings();
    console.log(`[buchung] Neue Anfrage von ${v.name} für ${GEBAEUDE[v.gebaeude].name}, ${v.datum} ${v.beginn}-${v.ende} (${v.raeume.map((r) => raumName(v.gebaeude, r)).join(', ')})`);
    return sendJson(res, 201, { ok: true, id: booking.id, status: booking.status });
  }

  /* ---------- Ab hier: Admin-API (login-geschützt) ---------- */
  if (p.startsWith('/api/admin/')) {
    if (!isAuthed(req)) return sendError(res, 401, 'Nicht angemeldet.');

    if (p === '/api/admin/bookings' && req.method === 'GET') {
      const list = [...bookings].sort((a, b) => (b.datum + b.beginn).localeCompare(a.datum + a.beginn));
      return sendJson(res, 200, list);
    }

    if (p === '/api/admin/einstellungen' && req.method === 'GET') {
      return sendJson(res, 200, { verwalterEmail: einstellungen.verwalterEmail, kosten: einstellungen.kosten, kostenHinweis: einstellungen.kostenHinweis || '' });
    }

    if (p === '/api/admin/einstellungen' && req.method === 'PUT') {
      const body = await readBody(req);
      const check = sanitizeEinstellungen(body);
      if (check.error) return sendError(res, 400, check.error);
      einstellungen.verwalterEmail = check.value.verwalterEmail;
      einstellungen.kosten = check.value.kosten;
      if (body && typeof body.kostenHinweis === 'string') einstellungen.kostenHinweis = str(body.kostenHinweis, 500);
      saveSettings();
      console.log(`[buchung] Einstellungen geändert: Verwalterin=${einstellungen.verwalterEmail}, ${einstellungen.kosten.length} Kostenzeilen`);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/admin/bookings' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body) return sendError(res, 400, 'Ungültige Anfrage.');
      const check = sanitizeBookingInput(body, { requireContact: false });
      if (check.error) return sendError(res, 400, check.error);
      const v = check.value;
      const typ = body.typ === 'sperrung' ? 'sperrung' : 'bestaetigt';
      const konflikte = findeKonflikte(v);
      if (konflikte.length > 0 && !body.force) {
        return sendJson(res, 409, { error: 'Konflikt mit bestehender Buchung – bitte Zeiten anpassen oder „trotzdem speichern“ wählen.', konflikte: konflikte.map(publicView) });
      }
      const booking = {
        id: crypto.randomUUID(), ...v, titel: str(body.titel, 120),
        kategorie: str(body.kategorie, 60),
        gebuehr: (body.gebuehr === null || body.gebuehr === undefined || body.gebuehr === '' || isNaN(Number(body.gebuehr)) || Number(body.gebuehr) < 0) ? null : Math.min(1000000, Number(body.gebuehr)),
        gebuehrHinweis: str(body.gebuehrHinweis, 160),
        status: typ, notiz: str(body.notiz, 2000),
        erstelltAm: new Date().toISOString(), entschiedenAm: new Date().toISOString(),
      };
      bookings.push(booking);
      saveBookings();
      return sendJson(res, 201, booking);
    }

    let m = p.match(/^\/api\/admin\/bookings\/([0-9a-f-]+)\/status$/);
    if (m && req.method === 'POST') {
      const b = bookings.find((x) => x.id === m[1]);
      if (!b) return sendError(res, 404, 'Buchung nicht gefunden.');
      const body = await readBody(req);
      if (!body || !STATUSSE.includes(body.status)) return sendError(res, 400, 'Ungültiger Status.');
      if (body.status === 'bestaetigt') {
        const konflikte = findeKonflikte(b, b.id);
        if (konflikte.length > 0 && !body.force) {
          return sendJson(res, 409, { error: 'Zeitraum kollidiert mit einer anderen bestätigten Buchung.', konflikte: konflikte.map(publicView) });
        }
      }
      b.status = body.status;
      if (typeof body.notiz === 'string') b.notiz = body.notiz.trim().slice(0, 2000);
      if (typeof body.titel === 'string') b.titel = body.titel.trim().slice(0, 120);
      b.entschiedenAm = new Date().toISOString();
      saveBookings();
      console.log(`[buchung] Buchung ${b.id} → ${b.status} (${b.datum} ${b.beginn}-${b.ende})`);
      return sendJson(res, 200, b);
    }

    m = p.match(/^\/api\/admin\/bookings\/([0-9a-f-]+)$/);
    if (m && req.method === 'PATCH') {
      const b = bookings.find((x) => x.id === m[1]);
      if (!b) return sendError(res, 404, 'Buchung nicht gefunden.');
      const body = await readBody(req);
      if (!body) return sendError(res, 400, 'Ungültige Anfrage.');
      const neu = {
        gebaeude: body.gebaeude !== undefined ? body.gebaeude : b.gebaeude,
        raeume: body.raeume !== undefined ? body.raeume : b.raeume,
        datum: body.datum !== undefined ? body.datum : b.datum,
        beginn: body.beginn !== undefined ? body.beginn : b.beginn,
        ende: body.ende !== undefined ? body.ende : b.ende,
      };
      const check = sanitizeBookingInput(neu, { requireContact: false });
      if (check.error) return sendJson(res, 400, check.error);
      const kandidat = { ...b, ...check.value };
      const konflikte = findeKonflikte(kandidat, b.id);
      if (konflikte.length > 0 && !body.force) {
        return sendJson(res, 409, { error: 'Neue Zeiten kollidieren mit einer bestätigten Buchung.', konflikte: konflikte.map(publicView) });
      }
      /* Nur übergebene Felder übernehmen – Kontakt­daten bleiben sonst unangetastet */
      const wert = check.value;
      if (body.gebaeude !== undefined) b.gebaeude = wert.gebaeude;
      if (body.raeume !== undefined) b.raeume = wert.raeume;
      if (body.datum !== undefined) b.datum = wert.datum;
      if (body.beginn !== undefined) b.beginn = wert.beginn;
      if (body.ende !== undefined) b.ende = wert.ende;
      if (typeof body.notiz === 'string') b.notiz = body.notiz.trim().slice(0, 2000);
      if (typeof body.titel === 'string') b.titel = body.titel.trim().slice(0, 120);
      /* Alle übrigen Werte vor der Bestätigung änderbar (z. B. rabattierte Gebühr) */
      for (const f of ['name', 'organisation', 'email', 'telefon', 'zweck', 'kategorie', 'gebuehrHinweis', 'rechnungNummer', 'rechnungErstelltAm']) {
        if (typeof body[f] === 'string') b[f] = body[f].trim().slice(0, f === 'zweck' ? 1000 : 160);
      }
      if (body.personen !== undefined) {
        if (body.personen === null || body.personen === '') b.personen = null;
        else { const p = parseInt(body.personen, 10); b.personen = (isNaN(p) || p < 0) ? null : Math.min(100000, p); }
      }
      if (body.gebuehr !== undefined) {
        if (body.gebuehr === null || body.gebuehr === '') b.gebuehr = null;
        else { const g = Number(body.gebuehr); b.gebuehr = (isNaN(g) || g < 0 || g > 1000000) ? null : g; }
      }
      saveBookings();
      return sendJson(res, 200, b);
    }

    if (m && req.method === 'DELETE') {
      const idx = bookings.findIndex((x) => x.id === m[1]);
      if (idx === -1) return sendError(res, 404, 'Buchung nicht gefunden.');
      const [removed] = bookings.splice(idx, 1);
      saveBookings();
      console.log(`[buchung] Buchung ${removed.id} gelöscht (${removed.datum})`);
      return sendJson(res, 200, { ok: true });
    }

    return sendError(res, 404, 'Unbekannte Admin-Route.');
  }

  return sendError(res, 404, 'Unbekannte Route.');
}

/* ---------- Server ---------- */
const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || 'localhost'}`); }
  catch { res.writeHead(400); return res.end('Ungültige URL'); }

  const p = url.pathname;
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  if (isMutation && !hostOriginOk(req)) return sendError(res, 403, 'Ungültiger Host/Origin.');

  try {
    if (p === '/login' || p === '/logout' || p.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET') return serveStatic(req, res, p);
    return sendError(res, 405, 'Methode nicht erlaubt.');
  } catch (e) {
    console.error('[buchung] Fehler bei', req.method, p, '-', e.message);
    if (!res.headersSent) return sendError(res, 500, 'Interner Serverfehler.');
  }
});

server.listen(PORT, BIND_HOST, () => {
  const nur = BIND_HOST === '127.0.0.1' ? 'nur localhost' : 'NETZWERK (Achtung: HTTPS empfohlen)';
  console.log(`[buchung] Buchungsportal Liegenschaften v${VERSION} aktiv | http://localhost:${PORT}/ | Verwaltung: /admin | ${nur} | Login aktiv`);
});
