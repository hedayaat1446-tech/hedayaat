import http from 'node:http';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createBrotliCompress, createGzip, deflateRawSync, constants as zlibConstants } from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, extname, join, resolve, sep } from 'node:path';

const execFileAsync = promisify(execFile);
const requestedPort = Number(process.env.PORT || 3000);
const port = Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 3000;
const root = resolve(process.cwd(), 'dist');
const dataDir = process.env.DATA_DIR || join(process.cwd(), 'data');
const contactMessagesFile = process.env.CONTACT_MESSAGES_FILE || join(dataDir, 'contact-messages.jsonl');
const feedbackMessagesFile = process.env.FEEDBACK_MESSAGES_FILE || join(dataDir, 'feedback-messages.jsonl');
const satisfactionResponsesFile = process.env.SATISFACTION_RESPONSES_FILE || join(dataDir, 'satisfaction-responses.jsonl');
const participationRequestsFile = process.env.PARTICIPATION_REQUESTS_FILE || join(dataDir, 'participation-requests.jsonl');
const participationUpdatesFile = process.env.PARTICIPATION_UPDATES_FILE || join(dataDir, 'participation-updates.jsonl');
const persistedSiteFile = process.env.SITE_CONFIG_STORE || join(dataDir, 'site.json');
const adminPassword = process.env.ADMIN_PASSWORD || '';
const adminSecret = process.env.ADMIN_SECRET || adminPassword;
const SESSION_COOKIE = 'hedayat_admin';
const SESSION_TTL_SECONDS = 8 * 60 * 60;

const types = {
  '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8',
  '.mjs':'text/javascript; charset=utf-8', '.json':'application/json; charset=utf-8', '.png':'image/png', '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg', '.webp':'image/webp', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.pdf':'application/pdf',
  '.mp4':'video/mp4', '.woff':'font/woff', '.woff2':'font/woff2', '.ttf':'font/ttf', '.otf':'font/otf',
  '.txt':'text/plain; charset=utf-8', '.xml':'application/xml; charset=utf-8',
  '.webmanifest':'application/manifest+json; charset=utf-8'
};

// ===== Privacy-friendly visitor analytics (no cookies, no third parties) =====
// Only aggregate counters are stored. Unique visitors are estimated with a salted daily hash
// of IP + browser that is kept in memory only and discarded every day, so no personal data is saved.
const analyticsFile = process.env.ANALYTICS_FILE || join(dataDir, 'analytics.json');
const ANALYTICS_KEEP_DAYS = 400;
const analyticsSalt = createHash('sha256').update(`${adminSecret || 'hedayat'}:${randomUUID()}`).digest('hex');
let analytics = { days: {} };
let analyticsDirty = false;
let analyticsVisitorDay = '';
let analyticsVisitors = new Set();
const BOT_UA = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|quora|pinterest|vkshare|w3c_validator|lighthouse|pagespeed|headless|phantom|puppeteer|playwright|curl|wget|python|axios|node-fetch|go-http|java\/|okhttp|monitor|uptime|preview|^whatsapp|telegrambot|discordbot|slackbot|twitterbot|linkedinbot/i;

function riyadhDay(date = new Date()) {
  return new Date(date.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function classifyReferrer(ref, host) {
  if (!ref) return 'direct';
  let h;
  try { h = new URL(ref).hostname.toLowerCase(); } catch { return 'other'; }
  if (host && h === String(host).split(':')[0].toLowerCase()) return null;
  if (/(^|\.)google\./.test(h)) return 'google';
  if (/(^|\.)(bing|duckduckgo|yahoo|yandex)\./.test(h)) return 'search';
  if (/whatsapp|wa\.me/.test(h)) return 'whatsapp';
  if (/instagram|l\.instagram/.test(h)) return 'instagram';
  if (/(^|\.)(t\.co|x\.com|twitter\.com)$/.test(h)) return 'x';
  if (/tiktok/.test(h)) return 'tiktok';
  if (/snapchat/.test(h)) return 'snapchat';
  if (/facebook|fb\./.test(h)) return 'facebook';
  if (/linkedin|lnkd/.test(h)) return 'linkedin';
  if (/youtube|youtu\.be/.test(h)) return 'youtube';
  return 'other';
}
function bump(obj, key, by = 1) { obj[key] = (obj[key] || 0) + by; }
async function loadAnalytics() {
  try {
    const parsed = JSON.parse(await readFile(analyticsFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.days) analytics = parsed;
  } catch {}
}
async function flushAnalytics() {
  if (!analyticsDirty) return;
  analyticsDirty = false;
  const keys = Object.keys(analytics.days).sort();
  while (keys.length > ANALYTICS_KEEP_DAYS) delete analytics.days[keys.shift()];
  try {
    await mkdir(dirname(analyticsFile), { recursive: true });
    const tmp = `${analyticsFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(analytics), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, analyticsFile);
  } catch (error) {
    analyticsDirty = true;
    console.error('analytics storage error:', error?.message || error);
  }
}
function recordPageView(req, pathname) {
  try {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_UA.test(ua)) return;
    const purpose = String(req.headers['sec-purpose'] || req.headers['purpose'] || req.headers['x-purpose'] || '');
    if (/prefetch|prerender/i.test(purpose)) return;
    if (req.headers['service-worker']) return;
    let page = pathname.replace(/index\.html$/, '');
    if (!page.endsWith('/') && !/\.[a-z0-9]+$/i.test(page)) page += '/';
    if (page.startsWith('/admin') || page === '/offline.html' || page === '/404.html' || page.length > 120) return;
    const day = riyadhDay();
    const d = analytics.days[day] || (analytics.days[day] = { views: 0, visitors: 0, pages: {}, sources: {}, devices: {}, langs: {} });
    d.views += 1;
    bump(d.pages, page);
    bump(d.langs, page.startsWith('/en/') || page === '/en' ? 'en' : 'ar');
    if (analyticsVisitorDay !== day) { analyticsVisitorDay = day; analyticsVisitors = new Set(); }
    const visitor = createHash('sha256').update(`${analyticsSalt}|${day}|${clientIp(req)}|${ua}`).digest('base64').slice(0, 16);
    if (!analyticsVisitors.has(visitor)) {
      analyticsVisitors.add(visitor);
      d.visitors += 1;
      bump(d.devices, /Mobi|Android|iPhone|iPad|iPod/i.test(ua) ? 'mobile' : 'desktop');
    }
    const source = classifyReferrer(String(req.headers.referer || ''), req.headers.host);
    if (source) bump(d.sources, source);
    analyticsDirty = true;
  } catch {}
}
function analyticsSummary(daysWanted) {
  const n = Math.min(Math.max(Number(daysWanted) || 30, 1), ANALYTICS_KEEP_DAYS);
  const series = [];
  const totals = { views: 0, visitors: 0, pages: {}, sources: {}, devices: {}, langs: {} };
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const day = riyadhDay(new Date(now.getTime() - i * 86400000));
    const d = analytics.days[day];
    series.push({ day, views: d?.views || 0, visitors: d?.visitors || 0 });
    if (!d) continue;
    totals.views += d.views || 0;
    totals.visitors += d.visitors || 0;
    for (const k of ['pages', 'sources', 'devices', 'langs']) for (const [key, v] of Object.entries(d[k] || {})) bump(totals[k], key, v);
  }
  const top = (o, limit) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key, count]) => ({ key, count }));
  const today = analytics.days[riyadhDay()] || {};
  return {
    days: n, series, today: { views: today.views || 0, visitors: today.visitors || 0 },
    totals: { views: totals.views, visitors: totals.visitors },
    pages: top(totals.pages, 15), sources: top(totals.sources, 12), devices: top(totals.devices, 4), langs: top(totals.langs, 4)
  };
}

// ===== Public live transparency indicators (aggregate numbers only, never individual records) =====
let transparencyCache = { at: 0, data: null };
async function transparencySummary() {
  if (transparencyCache.data && Date.now() - transparencyCache.at < 5 * 60 * 1000) return transparencyCache.data;
  const [requests, updates, feedback, sat] = await Promise.all([
    safeReadRecentJsonl(participationRequestsFile, 20000, 16 * 1024 * 1024).catch(() => []),
    safeReadRecentJsonl(participationUpdatesFile, 20000, 8 * 1024 * 1024).catch(() => []),
    safeReadRecentJsonl(feedbackMessagesFile, 20000, 8 * 1024 * 1024).catch(() => []),
    satisfactionSummary()
  ]);
  const latest = new Map(), first = new Map();
  for (const u of updates) {
    const ref = String(u?.reference || ''); const t = Date.parse(u?.updatedAt || '');
    if (!ref || Number.isNaN(t)) continue;
    if (!latest.has(ref)) latest.set(ref, u.status);           // newest first
    if (u.status !== 'received') first.set(ref, Math.min(first.get(ref) ?? Infinity, t));
  }
  let total = 0, done = 0, inReview = 0; const waits = [];
  for (const r of requests) {
    if (!r?.reference) continue;
    total += 1;
    const status = latest.get(r.reference) || r.status || 'received';
    if (status === 'resolved' || status === 'closed') done += 1; else if (status === 'in_review') inReview += 1;
    const received = Date.parse(r.receivedAt || ''); const answered = first.get(r.reference);
    if (!Number.isNaN(received) && Number.isFinite(answered) && answered >= received) waits.push((answered - received) / 3600000);
  }
  const helpful = feedback.filter((f) => f?.choice === 'yes').length;
  const rated = feedback.filter((f) => ['yes', 'somewhat', 'no'].includes(f?.choice)).length;
  const data = {
    satisfaction: { average: sat.average, count: sat.count },
    requests: { total, resolved: done, inReview, resolvedPercent: total ? Math.round((done / total) * 100) : null },
    response: { averageHours: waits.length ? Math.round((waits.reduce((a, b) => a + b, 0) / waits.length) * 10) / 10 : null, measured: waits.length },
    pages: { helpfulPercent: rated ? Math.round((helpful / rated) * 100) : null, count: rated },
    updatedAt: new Date().toISOString()
  };
  transparencyCache = { at: Date.now(), data };
  return data;
}

// ===== Public satisfaction average (aggregate only) =====
let satisfactionSummaryCache = { at: 0, data: null };
async function satisfactionSummary() {
  if (satisfactionSummaryCache.data && Date.now() - satisfactionSummaryCache.at < 60000) return satisfactionSummaryCache.data;
  const rows = await safeReadRecentJsonl(satisfactionResponsesFile, 5000, 8 * 1024 * 1024).catch(() => []);
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0, count = 0;
  for (const r of rows) {
    const s = Number(r?.score);
    if (Number.isInteger(s) && s >= 1 && s <= 5) { distribution[s] += 1; sum += s; count += 1; }
  }
  const data = { count, average: count ? Math.round((sum / count) * 10) / 10 : null, distribution };
  satisfactionSummaryCache = { at: Date.now(), data };
  return data;
}

const rateBuckets = new Map();
const feedbackRateBuckets = new Map();
const satisfactionRateBuckets = new Map();
const participationRateBuckets = new Map();
const participationStatusRateBuckets = new Map();
const adminLoginBuckets = new Map();
let adminSaveInProgress = false;

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin'
};

const HTML_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self'",
  "frame-src 'self' https://forms.cloud.microsoft https://forms.office.com https://*.forms.office.com",
  "connect-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline'"
].join('; ');

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const realIp = String(req.headers['x-real-ip'] || '').trim();
  return forwarded || realIp || req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(bucket, key, windowMs, max) {
  const now = Date.now();
  const recent = (bucket.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    bucket.set(key, recent);
    return true;
  }
  recent.push(now);
  bucket.set(key, recent);

  // Avoid an unbounded in-memory map if many one-off addresses hit the service.
  if (bucket.size > 5000) {
    for (const [candidate, values] of bucket) {
      const live = values.filter((t) => now - t < windowMs);
      if (live.length) bucket.set(candidate, live);
      else bucket.delete(candidate);
    }
    if (bucket.size > 5000) bucket.clear();
  }
  return false;
}

function rateLimited(req) {
  return checkRateLimit(rateBuckets, clientIp(req), 15 * 60 * 1000, 5);
}

function feedbackRateLimited(req) {
  return checkRateLimit(feedbackRateBuckets, clientIp(req), 60 * 60 * 1000, 12);
}

function satisfactionRateLimited(req) {
  return checkRateLimit(satisfactionRateBuckets, clientIp(req), 60 * 60 * 1000, 12);
}

function participationRateLimited(req) {
  return checkRateLimit(participationRateBuckets, clientIp(req), 60 * 60 * 1000, 8);
}

function participationStatusRateLimited(req) {
  return checkRateLimit(participationStatusRateBuckets, clientIp(req), 15 * 60 * 1000, 60);
}

function adminLoginRateLimited(req) {
  const key = clientIp(req);
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const recent = (adminLoginBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length) adminLoginBuckets.set(key, recent);
  else adminLoginBuckets.delete(key);
  return recent.length >= 8;
}

function recordAdminLoginFailure(req) {
  const key = clientIp(req);
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const recent = (adminLoginBuckets.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  adminLoginBuckets.set(key, recent);
  if (adminLoginBuckets.size > 5000) {
    for (const [candidate, values] of adminLoginBuckets) {
      if (!values.some((t) => now - t < windowMs)) adminLoginBuckets.delete(candidate);
    }
    if (adminLoginBuckets.size > 5000) adminLoginBuckets.clear();
  }
}

function clearAdminLoginFailures(req) {
  adminLoginBuckets.delete(clientIp(req));
}

function securityHeadersFor(contentType = '') {
  return contentType.startsWith('text/html')
    ? { ...BASE_SECURITY_HEADERS, 'Content-Security-Policy': HTML_CSP }
    : BASE_SECURITY_HEADERS;
}

function json(res, status, payload, headers = {}) {
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify(payload));
}

function requestError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readBody(req, maxBytes = 64 * 1024) {
  const announcedLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(announcedLength) && announcedLength > maxBytes) {
    throw requestError('body too large', 413);
  }

  return await new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        reject(requestError('body too large', 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
    });
  });
}

// ---------- Photo gallery (uploaded from the admin panel, stored on the persistent volume) ----------
const photosDir = process.env.PHOTOS_DIR || join(dataDir, 'photos');
const photosIndexFile = join(dataDir, 'photos.json');
const MAX_PHOTOS = 500;
let photosCache = null;

async function readPhotos() {
  if (photosCache) return photosCache;
  try {
    const list = JSON.parse(await readFile(photosIndexFile, 'utf8'));
    photosCache = Array.isArray(list) ? list : [];
  } catch { photosCache = []; }
  return photosCache;
}

async function writePhotos(list) {
  await mkdir(dirname(photosIndexFile), { recursive: true });
  const tmp = `${photosIndexFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2));
  await rename(tmp, photosIndexFile);
  photosCache = list;
}

function sortedPublicPhotos(list) {
  return [...list]
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(({ id, file, thumb, width, height, caption, captionEn, date }) => ({
      id, src: `/uploads/photos/${file}`, thumb: `/uploads/photos/${thumb}`, width, height, caption, captionEn, date
    }));
}

// Accepts a data URL produced by the admin page (already resized in the browser) and
// returns the decoded JPEG/WebP/PNG bytes after checking the file signature.
function decodeImageDataUrl(value, maxBytes) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(value || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > maxBytes) return null;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isWebp = buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  const ext = isJpeg ? '.jpg' : isPng ? '.png' : isWebp ? '.webp' : '';
  return ext ? { buf, ext } : null;
}

async function servePhotoFile(req, res, pathname) {
  const name = pathname.slice('/uploads/photos/'.length);
  if (!/^[a-f0-9-]{36}(-t)?\.(jpg|png|webp)$/.test(name)) throw requestError('bad photo path', 404);
  const file = join(photosDir, name);
  const s = await stat(file);
  const ext = extname(name);
  const headers = {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': types[ext] || 'application/octet-stream',
    // File names are unique per upload, so they can be cached for a long time.
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Length': String(s.size),
    'Last-Modified': s.mtime.toUTCString()
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

// ---------- News (published from the admin panel, stored on the persistent volume) ----------
const newsIndexFile = join(dataDir, 'news.json');
const MAX_NEWS = 1000;
let newsCache = null;

async function readNews() {
  if (newsCache) return newsCache;
  try {
    const list = JSON.parse(await readFile(newsIndexFile, 'utf8'));
    newsCache = Array.isArray(list) ? list : [];
  } catch { newsCache = []; }
  return newsCache;
}

async function writeNews(list) {
  await mkdir(dirname(newsIndexFile), { recursive: true });
  const tmp = `${newsIndexFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2));
  await rename(tmp, newsIndexFile);
  newsCache = list;
}

function publicNews(list) {
  return [...list]
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(({ id, title, titleEn, body, bodyEn, date, image, thumb, width, height }) => ({
      id, title, titleEn, body, bodyEn, date, width, height,
      image: image ? `/uploads/photos/${image}` : '',
      thumb: thumb ? `/uploads/photos/${thumb}` : ''
    }));
}

function cleanLongText(value, max) {
  return String(value ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

async function removeNewsImages(item) {
  if (item?.image) await rm(join(photosDir, item.image), { force: true });
  if (item?.thumb) await rm(join(photosDir, item.thumb), { force: true });
}

// ---------- Survey results (entered from the admin panel, shown on /surveys/results/) ----------
const surveyResultsFile = join(dataDir, 'survey-results.json');
const SURVEY_SLUGS = ['beneficiaries', 'volunteers', 'partners', 'staff'];
let surveyResultsCache = null;

async function readSurveyResults() {
  if (surveyResultsCache) return surveyResultsCache;
  try {
    const data = JSON.parse(await readFile(surveyResultsFile, 'utf8'));
    surveyResultsCache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { surveyResultsCache = {}; }
  return surveyResultsCache;
}

async function writeSurveyResults(data) {
  await mkdir(dirname(surveyResultsFile), { recursive: true });
  const tmp = `${surveyResultsFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2));
  await rename(tmp, surveyResultsFile);
  surveyResultsCache = data;
}

// Only surveys with a percentage are published.
function publicSurveyResults(data) {
  const out = {};
  for (const slug of SURVEY_SLUGS) {
    const r = data?.[slug];
    if (r && Number.isFinite(r.percent)) out[slug] = { percent: r.percent, count: r.count || 0, period: r.period || '', periodEn: r.periodEn || '', updatedAt: r.updatedAt || '' };
  }
  return out;
}

// ---------- Backup: one .zip of everything the admin panel stores (downloaded from the admin panel) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

async function listFilesRecursive(dir, prefix, out, skip = new Set()) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (skip.has(full) || e.name.endsWith('.tmp')) continue;
    if (e.isDirectory()) await listFilesRecursive(full, `${prefix}${e.name}/`, out, skip);
    else if (e.isFile()) out.push({ full, name: `${prefix}${e.name}` });
  }
  return out;
}

function writeChunk(res, buf) {
  return res.write(buf) ? Promise.resolve() : new Promise((ok) => res.once('drain', ok));
}

// Text files are compressed; photos and documents are stored as they are (already compressed).
async function streamBackupZip(res, items) {
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const central = [];
  let offset = 0;
  for (const item of items) {
    let data = item.buf;
    if (!data) { try { data = await readFile(item.full); } catch { continue; } }
    const name = Buffer.from(item.name, 'utf8');
    const crc = crc32(data);
    const deflate = /\.(json|jsonl|txt|csv|html)$/i.test(item.name) && data.length > 256;
    const body = deflate ? deflateRawSync(data) : data;
    const method = deflate ? 8 : 0;
    if (offset + body.length > 0xFFFFFFF0) throw new Error('backup too large');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    await writeChunk(res, local); await writeChunk(res, name); await writeChunk(res, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(dosTime, 12); cd.writeUInt16LE(dosDate, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, name]));
    offset += 30 + name.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  await writeChunk(res, cdBuf);
  res.end(end);
}

async function collectBackupItems() {
  const items = [];
  const inside = (p) => resolve(p).startsWith(resolve(dataDir) + sep);
  await listFilesRecursive(dataDir, 'data/', items);
  if (!inside(photosDir)) await listFilesRecursive(photosDir, 'data/photos/', items);
  if (!inside(filesDir)) await listFilesRecursive(filesDir, 'data/files/', items);
  try { items.push({ name: 'site.json', buf: await readFile(join(process.cwd(), 'site.json')) }); } catch {}
  const stamp = new Date().toISOString();
  items.unshift({ name: 'اقرأني.txt', buf: Buffer.from([
    'نسخة احتياطية من موقع مؤسسة هدايات التعليمية',
    `تاريخ النسخة: ${stamp}`,
    '',
    'data/news.json ............ الأخبار',
    'data/photos/ .............. صور المعرض وصور الأخبار',
    'data/files/ ............... الملفات والوثائق المرفوعة',
    'data/*.jsonl .............. الرسائل وطلبات المستفيدين والتقييمات',
    'data/survey-results.json .. نتائج الاستبانات',
    'site.json ................. محتوى الموقع (إعدادات المحتوى)',
    '',
    'احفظي هذا الملف في مكان آمن (جهازك أو OneDrive). فيه بيانات الزوار والرسائل، فلا تشاركيه.'
  ].join('\r\n'), 'utf8') });
  return items;
}

// ---------- Documents / files uploaded from the admin panel ----------
const filesDir = process.env.FILES_DIR || join(dataDir, 'files');
const filesIndexFile = join(dataDir, 'files.json');
const MAX_FILES = 500;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const FILE_CATEGORIES = { governance: 'السياسات واللوائح', operational: 'الخطة التشغيلية', financial: 'التقارير المالية', annual: 'التقارير السنوية', other: 'ملف برابط فقط' };
const FILE_TYPES = {
  '.pdf': { mime: 'application/pdf', inline: true, sig: (b) => b.slice(0, 4).toString('latin1') === '%PDF' },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sig: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sig: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', sig: (b) => b[0] === 0x50 && b[1] === 0x4b },
  '.jpg': { mime: 'image/jpeg', inline: true, sig: (b) => b[0] === 0xff && b[1] === 0xd8 },
  '.png': { mime: 'image/png', inline: true, sig: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 }
};
let filesCache = null;

async function readFilesIndex() {
  if (filesCache) return filesCache;
  try { const list = JSON.parse(await readFile(filesIndexFile, 'utf8')); filesCache = Array.isArray(list) ? list : []; }
  catch { filesCache = []; }
  return filesCache;
}
async function writeFilesIndex(list) {
  await mkdir(dirname(filesIndexFile), { recursive: true });
  const tmp = `${filesIndexFile}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(list, null, 2));
  await rename(tmp, filesIndexFile);
  filesCache = list;
}
function publicFiles(list, onlyListed) {
  return [...list]
    .filter((f) => !onlyListed || f.category !== 'other')
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .map(({ id, file, ext, title, titleEn, description, category, date, size, originalName }) => ({
      id, title, titleEn, description, category, categoryLabel: FILE_CATEGORIES[category] || '', date, size, ext: (ext || '').slice(1).toUpperCase(), originalName,
      href: `/uploads/files/${file}`
    }));
}
// Binary-safe body reader for file uploads.
async function readRawBody(req, maxBytes) {
  const announced = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(announced) && announced > maxBytes) throw requestError('body too large', 413);
  return await new Promise((ok, fail) => {
    const chunks = []; let total = 0; let done = false;
    req.on('data', (c) => { if (done) return; total += c.length; if (total > maxBytes) { done = true; chunks.length = 0; fail(requestError('body too large', 413)); req.resume(); return; } chunks.push(c); });
    req.on('end', () => { if (!done) ok(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) fail(e); });
  });
}
async function serveUploadedFile(req, res, pathname) {
  const name = pathname.slice('/uploads/files/'.length);
  if (!/^[a-f0-9-]{36}\.(pdf|docx|xlsx|pptx|jpg|png)$/.test(name)) throw requestError('bad file path', 404);
  const ext = extname(name); const type = FILE_TYPES[ext];
  const record = (await readFilesIndex()).find((f) => f.file === name);
  const s = await stat(join(filesDir, name));
  const dlName = (record?.originalName || name).replace(/[\r\n"]/g, '');
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': type.mime,
    'Content-Length': String(s.size),
    'Cache-Control': 'public, max-age=86400',
    'Content-Disposition': `${type.inline ? 'inline' : 'attachment'}; filename="file${ext}"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
    'Last-Modified': s.mtime.toUTCString()
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(join(filesDir, name)).on('error', () => res.destroy()).pipe(res);
}

function parseRequestBody(req, text) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) return JSON.parse(text || '{}');
  if (contentType.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  throw new Error('unsupported content type');
}

function cleanText(value, max) {
  return String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(email) && email.length <= 254;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value, max = 10000) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function validateSiteConfig(site) {
  const errors = [];
  const needObject = (value, name) => { if (!isPlainObject(value)) errors.push(`${name} must be an object`); };
  const needString = (value, name, max = 1000) => { if (!nonEmptyString(value, max)) errors.push(`${name} must be a non-empty string`); };
  const needArray = (value, name) => { if (!Array.isArray(value)) errors.push(`${name} must be an array`); };
  const allowedFragments = new Set(['home','about','vision-item','mission-item','goals','values','programs','partners','contact']);
  const allowedRoutes = new Set(['/','/board/','/governance/','/transparency/','/accessibility/','/participation/','/en/','/en/videos/','/en/participation/','/videos/','/news/','/photos/','/en/news/','/en/photos/','/reports/','/privacy/','/thank/','/surveys/beneficiaries/','/surveys/volunteers/','/surveys/partners/','/surveys/staff/','/surveys/results/']);
  const validHref = (value, name, { externalOnly = false } = {}) => {
    if (!nonEmptyString(value, 1000)) { errors.push(`${name} must be a non-empty link`); return; }
    if (externalOnly) {
      try {
        const u = new URL(value);
        if (!['http:','https:'].includes(u.protocol)) errors.push(`${name} must use http/https`);
      } catch { errors.push(`${name} must be a valid absolute URL`); }
      return;
    }
    if (value.startsWith('#')) {
      if (!allowedFragments.has(value.slice(1))) errors.push(`${name} points to an unknown page section`);
      return;
    }
    if (value.startsWith('/#')) {
      if (!allowedFragments.has(value.slice(2))) errors.push(`${name} points to an unknown page section`);
      return;
    }
    if (value.startsWith('/')) {
      const route = value.split(/[?#]/, 1)[0];
      if (!allowedRoutes.has(route) && !/\.[a-z0-9]{2,8}$/i.test(route)) errors.push(`${name} points to an unknown local route`);
      if (value.includes('..') || value.includes('\\')) errors.push(`${name} contains an unsafe path`);
      return;
    }
    try {
      const u = new URL(value);
      if (!['http:','https:'].includes(u.protocol)) errors.push(`${name} uses an unsupported protocol`);
    } catch { errors.push(`${name} is not a valid link`); }
  };

  needObject(site, 'site');
  if (!isPlainObject(site)) return errors;
  for (const key of ['meta','assets','institution','hero','about','goals','values','docs','contact','footer','programs','partners']) needObject(site[key], key);
  if (errors.length) return errors;

  needString(site.meta.title, 'meta.title', 180);
  needString(site.meta.description, 'meta.description', 500);
  needString(site.meta.url, 'meta.url', 500);
  try {
    const u = new URL(site.meta.url);
    if (!['http:','https:'].includes(u.protocol)) errors.push('meta.url must use http/https');
  } catch { errors.push('meta.url must be a valid absolute URL'); }
  needString(site.meta.ogImage, 'meta.ogImage', 500);
  if (site.meta.siteName !== undefined) needString(site.meta.siteName, 'meta.siteName', 180);

  for (const key of ['logoNav','logoHero','heroBackground','nationalCenterLogo','trusteesBoard']) needString(site.assets[key], `assets.${key}`, 500);

  needString(site.institution.type, 'institution.type', 180);
  needString(site.institution.licenseNumber, 'institution.licenseNumber', 80);
  needString(site.institution.unifiedNationalNumber, 'institution.unifiedNationalNumber', 80);
  needString(site.institution.supervision, 'institution.supervision', 180);
  needString(site.institution.licenseValidUntil, 'institution.licenseValidUntil', 120);
  validHref(site.institution.verifyUrl, 'institution.verifyUrl', { externalOnly: true });

  needArray(site.nav, 'nav');
  if (Array.isArray(site.nav)) {
    site.nav.forEach((item, index) => {
      if (!isPlainObject(item)) { errors.push(`nav[${index}] must be an object`); return; }
      needString(item.label, `nav[${index}].label`, 120);
      if (Array.isArray(item.children) && item.children.length) {
        item.children.forEach((child, childIndex) => {
          if (!isPlainObject(child)) { errors.push(`nav[${index}].children[${childIndex}] must be an object`); return; }
          needString(child.label, `nav[${index}].children[${childIndex}].label`, 120);
          validHref(child.href, `nav[${index}].children[${childIndex}].href`);
        });
      } else {
        validHref(item.href, `nav[${index}].href`);
      }
    });
  }

  needString(site.hero.headline, 'hero.headline', 240);
  needString(site.hero.lead, 'hero.lead', 1000);
  needArray(site.hero.cta, 'hero.cta');
  if (Array.isArray(site.hero.cta)) site.hero.cta.forEach((item, index) => {
    if (!isPlainObject(item)) { errors.push(`hero.cta[${index}] must be an object`); return; }
    needString(item.label, `hero.cta[${index}].label`, 120);
    validHref(item.href, `hero.cta[${index}].href`);
  });

  for (const key of ['title','subtitle','cardTitle','cardText','textTitle','p1','p2']) needString(site.about[key], `about.${key}`, 2000);

  const validateFeatureGroup = (group, name) => {
    needString(group.title, `${name}.title`, 180);
    needString(group.subtitle, `${name}.subtitle`, 500);
    needArray(group.items, `${name}.items`);
    if (Array.isArray(group.items)) group.items.forEach((item, index) => {
      if (!isPlainObject(item)) { errors.push(`${name}.items[${index}] must be an object`); return; }
      needString(item.title, `${name}.items[${index}].title`, 180);
      needString(item.text, `${name}.items[${index}].text`, 1200);
      needString(item.icon, `${name}.items[${index}].icon`, 120);
    });
  };
  if (site.vision !== undefined) validateFeatureGroup(site.vision, 'vision');
  validateFeatureGroup(site.goals, 'goals');
  validateFeatureGroup(site.values, 'values');
  const validateCards = (items, name, keys) => {
    if (items === undefined) return;
    needArray(items, name);
    if (Array.isArray(items)) items.forEach((item, index) => {
      if (!isPlainObject(item)) { errors.push(`${name}[${index}] must be an object`); return; }
      for (const key of keys) needString(item[key], `${name}[${index}].${key}`, 1200);
    });
  };
  validateCards(site.about.pillars, 'about.pillars', ['title', 'text', 'icon']);
  validateCards(site.programs.tracks, 'programs.tracks', ['title', 'audience', 'text', 'icon']);
  if (isPlainObject(site.docs.trustees)) validateCards(site.docs.trustees.members, 'docs.trustees.members', ['role', 'name']);
  if (site.docs.orgChart !== undefined) {
    let nodes = 0;
    const walkNode = (node, path, depth) => {
      if (!isPlainObject(node)) { errors.push(`${path} must be an object`); return; }
      needString(node.title, `${path}.title`, 120);
      if (++nodes > 60) { errors.push('docs.orgChart has too many positions'); return; }
      if (node.children !== undefined) {
        if (!Array.isArray(node.children)) { errors.push(`${path}.children must be an array`); return; }
        if (depth >= 4 && node.children.length) { errors.push(`${path}: the chart supports up to 5 levels`); return; }
        node.children.forEach((child, i) => walkNode(child, `${path}.children[${i}]`, depth + 1));
      }
    };
    if (!isPlainObject(site.docs.orgChart)) errors.push('docs.orgChart must be an object');
    else walkNode(site.docs.orgChart.root, 'docs.orgChart.root', 0);
  }

  for (const [name, group] of [['programs', site.programs], ['partners', site.partners]]) {
    for (const key of ['title','subtitle','cardTitle','cardText','ctaLabel']) needString(group[key], `${name}.${key}`, 1500);
    validHref(group.ctaHref, `${name}.ctaHref`);
  }

  needString(site.contact.title, 'contact.title', 180);
  needString(site.contact.subtitle, 'contact.subtitle', 1000);
  needString(site.contact.email, 'contact.email', 254);
  if (!isValidEmail(String(site.contact.email || ''))) errors.push('contact.email is invalid');
  needString(site.contact.phone, 'contact.phone', 80);
  needString(site.contact.address, 'contact.address', 500);
  if (site.contact.locationUrl) validHref(site.contact.locationUrl, 'contact.locationUrl', { externalOnly: true });
  if (site.contact.linktreeUrl) validHref(site.contact.linktreeUrl, 'contact.linktreeUrl', { externalOnly: true });
  needArray(site.contact.social, 'contact.social');
  if (Array.isArray(site.contact.social)) site.contact.social.forEach((account, index) => {
    if (!isPlainObject(account)) { errors.push(`contact.social[${index}] must be an object`); return; }
    needString(account.name, `contact.social[${index}].name`, 80);
    needString(account.label, `contact.social[${index}].label`, 80);
    if (account.name !== 'X') needString(account.icon, `contact.social[${index}].icon`, 120);
    validHref(account.url, `contact.social[${index}].url`, { externalOnly: true });
  });

  needString(site.footer.licenseText, 'footer.licenseText', 500);
  needString(site.footer.copyrightText, 'footer.copyrightText', 500);

  needObject(site.docs.governance, 'docs.governance');
  needObject(site.docs.trustees, 'docs.trustees');
  needObject(site.docs.reports, 'docs.reports');
  if (isPlainObject(site.docs.governance)) {
    needString(site.docs.governance.title, 'docs.governance.title', 180);
    needString(site.docs.governance.subtitle, 'docs.governance.subtitle', 1000);
    needArray(site.docs.governance.official, 'docs.governance.official');
    needArray(site.docs.governance.policies, 'docs.governance.policies');
    for (const [groupName, items] of [['official', site.docs.governance.official], ['policies', site.docs.governance.policies]]) {
      if (!Array.isArray(items)) continue;
      items.forEach((doc, index) => {
        if (!isPlainObject(doc)) { errors.push(`docs.governance.${groupName}[${index}] must be an object`); return; }
        for (const key of ['title','description','fileHref','previewHref','meta']) needString(doc[key], `docs.governance.${groupName}[${index}].${key}`, 1000);
        for (const key of ['category','status','updated','version','approvalDate']) {
          if (doc[key] !== undefined && doc[key] !== '') needString(doc[key], `docs.governance.${groupName}[${index}].${key}`, 300);
        }
      });
    }
    if (site.docs.governance.planned !== undefined) {
      needArray(site.docs.governance.planned, 'docs.governance.planned');
      if (Array.isArray(site.docs.governance.planned)) site.docs.governance.planned.forEach((item, index) => {
        if (!isPlainObject(item)) { errors.push(`docs.governance.planned[${index}] must be an object`); return; }
        for (const key of ['title','category','status','message']) needString(item[key], `docs.governance.planned[${index}].${key}`, 500);
      });
    }
  }
  if (isPlainObject(site.docs.trustees)) {
    needString(site.docs.trustees.title, 'docs.trustees.title', 180);
    if (site.docs.trustees.subtitle !== undefined && site.docs.trustees.subtitle !== '') needString(site.docs.trustees.subtitle, 'docs.trustees.subtitle', 500);
    needString(site.docs.trustees.imageHref, 'docs.trustees.imageHref', 500);
  }
  if (isPlainObject(site.docs.reports)) {
    needString(site.docs.reports.title, 'docs.reports.title', 180);
    needString(site.docs.reports.subtitle, 'docs.reports.subtitle', 1000);
    needArray(site.docs.reports.items, 'docs.reports.items');
  }

  return errors;
}

function localConfigAssetRefs(site) {
  const refs = [];
  if (isPlainObject(site.assets)) refs.push(...Object.values(site.assets));
  if (isPlainObject(site.meta)) refs.push(site.meta.ogImage);
  if (isPlainObject(site.docs?.trustees)) refs.push(site.docs.trustees.imageHref);
  const governance = site.docs?.governance;
  for (const group of [governance?.official, governance?.policies]) {
    if (!Array.isArray(group)) continue;
    for (const doc of group) refs.push(doc?.fileHref, doc?.previewHref);
  }
  return refs.filter((value) => typeof value === 'string' && value && !/^https?:\/\//i.test(value));
}

async function missingConfigAssets(site) {
  const missing = [];
  const cwd = resolve(process.cwd());
  for (const ref of localConfigAssetRefs(site)) {
    const clean = ref.split(/[?#]/, 1)[0];
    const relative = clean.replace(/^\/+/, '');
    const candidate = resolve(cwd, relative);
    if (candidate !== cwd && !candidate.startsWith(`${cwd}${sep}`)) { missing.push(ref); continue; }
    try {
      const info = await stat(candidate);
      if (!info.isFile()) missing.push(ref);
    } catch { missing.push(ref); }
  }
  return [...new Set(missing)];
}

function sameOriginAllowed(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return false;
  try { return new URL(origin).origin === `${proto}://${host}`; } catch { return false; }
}

async function optionalEmailDelivery(message) {
  const apiKey = process.env.RESEND_API_KEY || '';
  if (!apiKey) return { attempted: false, delivered: false };

  let to = process.env.CONTACT_TO_EMAIL || '';
  if (!to) {
    try {
      const site = JSON.parse(await readFile(join(process.cwd(), 'site.json'), 'utf8'));
      to = site?.contact?.email || '';
    } catch {}
  }
  const from = process.env.CONTACT_FROM_EMAIL || '';
  if (!to || !from) return { attempted: false, delivered: false };

  const subject = `رسالة من موقع هدايات${message.subject ? ` — ${message.subject}` : ''}`;
  const body = [
    `الاسم: ${message.name}`,
    `البريد الإلكتروني: ${message.email}`,
    `الموضوع: ${message.subject || '—'}`,
    '',
    message.message
  ].join('\n');

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from, to: [to], reply_to: message.email, subject, text: body }),
      signal: AbortSignal.timeout(10000)
    });
    return { attempted: true, delivered: response.ok };
  } catch {
    return { attempted: true, delivered: false };
  }
}

async function handleFeedback(req, res) {
  if (!sameOriginAllowed(req)) {
    json(res, 403, { ok: false, message: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.' });
    return;
  }

  if (feedbackRateLimited(req)) {
    json(res, 429, { ok: false, message: 'تم استلام عدة تقييمات مؤخرًا. يرجى المحاولة لاحقًا.' }, { 'Retry-After': '3600' });
    return;
  }

  let body;
  try {
    body = parseRequestBody(req, await readBody(req, 8 * 1024));
  } catch (error) {
    if (error?.statusCode === 413) json(res, 413, { ok: false, message: 'حجم التقييم أكبر من المسموح.' });
    else json(res, 400, { ok: false, message: 'تعذر قراءة التقييم.' });
    return;
  }

  const requestLang = cleanText(body.lang, 10).toLowerCase() === 'en' ? 'en' : 'ar';
  const text = requestLang === 'en' ? {
    invalid: 'Please choose an answer before submitting your feedback.',
    storage: 'Your feedback could not be saved right now. Please try again.',
    success: 'Thank you. Your feedback has been recorded.'
  } : {
    invalid: 'اختاري تقييمًا قبل إرسال رأيك.',
    storage: 'تعذر حفظ رأيك حاليًا. يرجى المحاولة مرة أخرى.',
    success: 'شكرًا لك. تم تسجيل رأيك بنجاح.'
  };

  // Honeypot: look successful to bots without storing anything.
  if (cleanText(body['bot-field'], 100)) {
    json(res, 201, { ok: true, message: text.success });
    return;
  }

  const choice = cleanText(body.choice, 20).toLowerCase();
  if (!['yes', 'somewhat', 'no'].includes(choice)) {
    json(res, 422, { ok: false, message: text.invalid });
    return;
  }

  let page = cleanText(body.page, 500) || '/';
  if (!page.startsWith('/') || page.startsWith('//') || page.includes('\\')) page = '/';

  const feedback = {
    id: randomUUID(),
    receivedAt: new Date().toISOString(),
    lang: requestLang,
    choice,
    page,
    comment: cleanText(body.comment, 1200)
  };

  try {
    await mkdir(dirname(feedbackMessagesFile), { recursive: true });
    await appendFile(feedbackMessagesFile, `${JSON.stringify(feedback)}\n`, { encoding: 'utf8', mode: 0o600 });
    transparencyCache.at = 0;
  } catch (error) {
    console.error('feedback storage error:', error?.message || error);
    json(res, 500, { ok: false, message: text.storage });
    return;
  }

  json(res, 201, { ok: true, message: text.success });
}


function isTruthy(value) {
  return value === true || value === 1 || String(value ?? '').toLowerCase() === 'true' || String(value ?? '') === '1' || String(value ?? '').toLowerCase() === 'on';
}

function participationReference() {
  const token = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  return `HDY-${new Date().getFullYear()}-${token}`;
}

async function safeReadRecentJsonl(filePath, maxLines = 200, maxBytes = 2 * 1024 * 1024) {
  try { return await readRecentJsonl(filePath, maxLines, maxBytes); }
  catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
}

async function mergedParticipationRows(limit = 500) {
  const [requests, updates] = await Promise.all([
    safeReadRecentJsonl(participationRequestsFile, Math.max(limit, 5000), 6 * 1024 * 1024),
    safeReadRecentJsonl(participationUpdatesFile, 5000, 4 * 1024 * 1024)
  ]);
  const latest = new Map();
  for (const update of updates) {
    const ref = cleanText(update?.reference, 80);
    if (ref && !latest.has(ref)) latest.set(ref, update);
  }
  return requests.slice(0, limit).map((item) => {
    const update = latest.get(item.reference);
    return {
      ...item,
      status: update?.status || item.status || 'received',
      statusUpdatedAt: update?.updatedAt || item.statusUpdatedAt || item.receivedAt
    };
  });
}

async function handleSatisfaction(req, res) {
  if (!sameOriginAllowed(req)) {
    json(res, 403, { ok: false, message: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.' });
    return;
  }
  if (satisfactionRateLimited(req)) {
    json(res, 429, { ok: false, message: 'تم استلام عدة تقييمات مؤخرًا. يرجى المحاولة لاحقًا.' }, { 'Retry-After': '3600' });
    return;
  }

  let body;
  try { body = parseRequestBody(req, await readBody(req, 12 * 1024)); }
  catch (error) {
    if (error?.statusCode === 413) json(res, 413, { ok: false, message: 'حجم التقييم أكبر من المسموح.' });
    else json(res, 400, { ok: false, message: 'تعذر قراءة التقييم.' });
    return;
  }

  const lang = cleanText(body.lang, 10).toLowerCase() === 'en' ? 'en' : 'ar';
  const t = lang === 'en' ? {
    invalid: 'Please select a satisfaction score from 1 to 5.',
    storage: 'We could not save your rating right now. Please try again.',
    success: 'Thank you. Your satisfaction rating has been recorded.'
  } : {
    invalid: 'يرجى اختيار مستوى الرضا من 1 إلى 5.',
    storage: 'تعذر حفظ تقييم الرضا حاليًا. يرجى المحاولة مرة أخرى.',
    success: 'شكرًا لك. تم تسجيل مستوى رضاك.'
  };
  if (cleanText(body['bot-field'], 100)) { json(res, 201, { ok: true, message: t.success }); return; }

  const score = Number(body.score);
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    json(res, 422, { ok: false, message: t.invalid });
    return;
  }
  const allowedReasons = new Set(['overall','clarity','ease','content','accessibility','speed','other']);
  const reason = cleanText(body.reason, 40).toLowerCase();
  let page = cleanText(body.page, 500) || '/participation/';
  if (!page.startsWith('/') || page.startsWith('//') || page.includes('\\')) page = '/participation/';
  const entry = {
    id: randomUUID(),
    receivedAt: new Date().toISOString(),
    lang,
    score,
    reason: allowedReasons.has(reason) ? reason : 'overall',
    page,
    comment: cleanText(body.comment, 1500)
  };
  try {
    await mkdir(dirname(satisfactionResponsesFile), { recursive: true });
    await appendFile(satisfactionResponsesFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    satisfactionSummaryCache.at = 0; transparencyCache.at = 0;
  } catch (error) {
    console.error('satisfaction storage error:', error?.message || error);
    json(res, 500, { ok: false, message: t.storage });
    return;
  }
  json(res, 201, { ok: true, message: t.success });
}

async function handleParticipationRequest(req, res) {
  if (!sameOriginAllowed(req)) {
    json(res, 403, { ok: false, message: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.' });
    return;
  }
  if (participationRateLimited(req)) {
    json(res, 429, { ok: false, message: 'تم إرسال عدة طلبات مؤخرًا. يرجى المحاولة لاحقًا.' }, { 'Retry-After': '3600' });
    return;
  }

  let body;
  try { body = parseRequestBody(req, await readBody(req, 24 * 1024)); }
  catch (error) {
    if (error?.statusCode === 413) json(res, 413, { ok: false, message: 'حجم الطلب أكبر من المسموح.' });
    else json(res, 400, { ok: false, message: 'تعذر قراءة بيانات الطلب.' });
    return;
  }

  const lang = cleanText(body.lang, 10).toLowerCase() === 'en' ? 'en' : 'ar';
  const t = lang === 'en' ? {
    invalid: 'Please complete the required fields and accept the privacy notice.',
    email: 'Please enter a valid email address if you would like a response.',
    storage: 'We could not save your request right now. Please try again.',
    success: 'Your request has been received.'
  } : {
    invalid: 'يرجى إكمال الحقول المطلوبة والموافقة على إشعار الخصوصية.',
    email: 'يرجى إدخال بريد إلكتروني صحيح إذا رغبت في الحصول على رد.',
    storage: 'تعذر حفظ طلبك حاليًا. يرجى المحاولة مرة أخرى.',
    success: 'تم استلام طلبك بنجاح.'
  };
  if (cleanText(body['bot-field'], 100)) {
    json(res, 201, { ok: true, reference: participationReference(), status: 'received', message: t.success });
    return;
  }

  const allowedTypes = new Set(['suggestion','complaint','inquiry','technical']);
  const allowedCategories = new Set(['programs','governance','website','accessibility','general']);
  const type = cleanText(body.type, 30).toLowerCase();
  const category = cleanText(body.category, 30).toLowerCase();
  const subject = cleanText(body.subject, 180);
  const details = cleanText(body.details, 4000);
  const privacyAccepted = isTruthy(body.privacyAccepted);
  const responseRequested = isTruthy(body.responseRequested);
  const name = cleanText(body.name, 120);
  const email = cleanText(body.email, 254).toLowerCase();

  if (!allowedTypes.has(type) || !allowedCategories.has(category) || subject.length < 3 || details.length < 10 || !privacyAccepted) {
    json(res, 422, { ok: false, message: t.invalid });
    return;
  }
  if ((responseRequested || email) && !isValidEmail(email)) {
    json(res, 422, { ok: false, message: t.email });
    return;
  }

  const now = new Date().toISOString();
  const request = {
    id: randomUUID(),
    reference: participationReference(),
    receivedAt: now,
    status: 'received',
    statusUpdatedAt: now,
    lang,
    type,
    category,
    subject,
    details,
    responseRequested,
    name: responseRequested ? name : '',
    email: responseRequested ? email : ''
  };
  try {
    await mkdir(dirname(participationRequestsFile), { recursive: true });
    await appendFile(participationRequestsFile, `${JSON.stringify(request)}\n`, { encoding: 'utf8', mode: 0o600 });
    transparencyCache.at = 0;
  } catch (error) {
    console.error('participation storage error:', error?.message || error);
    json(res, 500, { ok: false, message: t.storage });
    return;
  }
  json(res, 201, { ok: true, reference: request.reference, status: request.status, receivedAt: request.receivedAt, message: t.success });
}

async function handleParticipationStatus(req, res, url) {
  const lang = cleanText(url.searchParams.get('lang'), 10).toLowerCase() === 'en' ? 'en' : 'ar';
  const text = lang === 'en' ? {
    invalid: 'The reference number is not valid.',
    missing: 'No request was found with this reference number.',
    error: 'We could not check the request status right now.',
    limited: 'Too many status checks. Please try again later.'
  } : {
    invalid: 'رقم الطلب غير صالح.',
    missing: 'لم يتم العثور على طلب بهذا الرقم.',
    error: 'تعذر التحقق من حالة الطلب حاليًا.',
    limited: 'تم إجراء عدد كبير من عمليات التحقق. يرجى المحاولة لاحقًا.'
  };
  if (participationStatusRateLimited(req)) {
    json(res, 429, { ok: false, message: text.limited }, { 'Retry-After': '900' });
    return;
  }
  const reference = cleanText(url.searchParams.get('reference'), 80).toUpperCase();
  if (!/^HDY-\d{4}-[A-F0-9]{10}$/.test(reference)) {
    json(res, 422, { ok: false, message: text.invalid });
    return;
  }
  try {
    const rows = await mergedParticipationRows(5000);
    const match = rows.find((item) => item.reference === reference);
    if (!match) { json(res, 404, { ok: false, message: text.missing }); return; }
    json(res, 200, {
      ok: true,
      data: {
        reference: match.reference,
        status: match.status,
        receivedAt: match.receivedAt,
        statusUpdatedAt: match.statusUpdatedAt,
        type: match.type
      }
    });
  } catch (error) {
    console.error('participation status error:', error?.message || error);
    json(res, 500, { ok: false, message: text.error });
  }
}

async function handleContact(req, res) {
  if (!sameOriginAllowed(req)) {
    json(res, 403, { ok: false, message: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.' });
    return;
  }

  if (rateLimited(req)) {
    json(res, 429, { ok: false, message: 'تم تجاوز عدد المحاولات المسموح بها مؤقتًا. يرجى المحاولة لاحقًا.' }, { 'Retry-After': '900' });
    return;
  }

  let body;
  try {
    body = parseRequestBody(req, await readBody(req));
  } catch (error) {
    if (error?.statusCode === 413) json(res, 413, { ok: false, message: 'حجم بيانات النموذج أكبر من المسموح.' });
    else json(res, 400, { ok: false, message: 'تعذر قراءة بيانات النموذج.' });
    return;
  }

  const requestLang = cleanText(body.lang, 10).toLowerCase() === 'en' ? 'en' : 'ar';
  const contactText = requestLang === 'en' ? {
    rejected: 'This request could not be accepted from the current source.',
    limited: 'Too many attempts. Please try again later.',
    tooLarge: 'The submitted form is larger than allowed.',
    unreadable: 'The form data could not be read.',
    received: 'Your message has been received.',
    invalid: 'Please check your name, email address and message.',
    storage: 'Your message could not be saved right now. Please try again.',
    success: 'Your message has been received and recorded successfully.',
    consent: 'Please agree to the Privacy Policy before sending your message.'
  } : {
    rejected: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.',
    limited: 'تم تجاوز عدد المحاولات المسموح بها مؤقتًا. يرجى المحاولة لاحقًا.',
    tooLarge: 'حجم بيانات النموذج أكبر من المسموح.',
    unreadable: 'تعذر قراءة بيانات النموذج.',
    received: 'تم استلام الرسالة.',
    invalid: 'يرجى التأكد من الاسم والبريد الإلكتروني ونص الرسالة.',
    storage: 'تعذر حفظ الرسالة حاليًا. يرجى المحاولة مرة أخرى.',
    success: 'تم استلام رسالتك وتسجيلها بنجاح.',
    consent: 'يرجى الموافقة على سياسة الخصوصية قبل إرسال الرسالة.'
  };

  // Honeypot: return a normal-looking success response without recording spam.
  if (cleanText(body['bot-field'], 100)) {
    json(res, 200, { ok: true, message: contactText.received });
    return;
  }

  const message = {
    id: randomUUID(),
    receivedAt: new Date().toISOString(),
    lang: requestLang,
    name: cleanText(body.name, 120),
    email: cleanText(body.email, 254).toLowerCase(),
    subject: cleanText(body.subject, 180),
    message: cleanText(body.message, 5000),
    privacyAccepted: true,
    privacyAcceptedAt: new Date().toISOString()
  };

  if (message.name.length < 2 || !isValidEmail(message.email) || message.message.length < 3) {
    json(res, 422, { ok: false, message: contactText.invalid });
    return;
  }

  // Personal Data Protection Law: the sender must accept the privacy policy before we store their data.
  const consent = body.privacyAccepted;
  if (!(consent === true || ['yes', 'on', 'true', '1'].includes(String(consent || '').toLowerCase()))) {
    json(res, 422, { ok: false, message: contactText.consent });
    return;
  }

  try {
    await mkdir(dirname(contactMessagesFile), { recursive: true });
    await appendFile(contactMessagesFile, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    console.error('contact storage error:', error?.message || error);
    json(res, 500, { ok: false, message: contactText.storage });
    return;
  }

  const delivery = await optionalEmailDelivery(message);
  const acceptsJson = String(req.headers.accept || '').includes('application/json');
  if (!acceptsJson) {
    res.writeHead(303, { Location: requestLang === 'en' ? '/en/?sent=1#contact' : '/thank/', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  json(res, 201, {
    ok: true,
    delivered: delivery.delivered,
    message: contactText.success
  });
}

function signSession(exp) {
  const payload = String(exp);
  const sig = createHmac('sha256', adminSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySession(token) {
  if (!adminPassword || !adminSecret || !token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const [expText, sig] = parts;
  const exp = Number(expText);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = createHmac('sha256', adminSecret).update(expText).digest('hex');
  try {
    return sig?.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function cookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map((part) => {
    const i = part.indexOf('=');
    if (i < 0) return ['', ''];
    const key = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    try { return [key, decodeURIComponent(raw)]; } catch { return [key, raw]; }
  }).filter(([k]) => k));
}

function isAdmin(req) {
  return verifySession(cookies(req)[SESSION_COOKIE]);
}

function secureCookie(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' || Boolean(req.socket.encrypted);
}


// ===== Admin deletion of stored records (contact messages, page feedback, satisfaction, participation) =====
const fileLocks = new Map();
function withFileLock(filePath, task) {
  const previous = fileLocks.get(filePath) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  fileLocks.set(filePath, next.finally(() => { if (fileLocks.get(filePath) === next) fileLocks.delete(filePath); }));
  return next;
}

// Rewrites a JSONL file without the lines matching `shouldRemove`. Writes to a temp file first, then renames,
// so the file is never left half-written. Returns how many records were removed.
async function removeJsonlRecords(filePath, shouldRemove) {
  return withFileLock(filePath, async () => {
    let raw;
    try { raw = await readFile(filePath, 'utf8'); }
    catch (error) { if (error?.code === 'ENOENT') return 0; throw error; }
    let removed = 0;
    const kept = raw.split('\n').filter((line) => {
      if (!line.trim()) return false;
      let record;
      try { record = JSON.parse(line); } catch { return true; }
      if (shouldRemove(record)) { removed += 1; return false; }
      return true;
    });
    if (!removed) return 0;
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, kept.length ? `${kept.join('\n')}\n` : '', { encoding: 'utf8', mode: 0o600 });
    await rename(temp, filePath);
    return removed;
  });
}

async function readRecentJsonl(filePath, maxLines = 200, maxBytes = 2 * 1024 * 1024) {
  const handle = await open(filePath, 'r');
  try {
    const info = await handle.stat();
    const length = Math.min(info.size, maxBytes);
    if (length <= 0) return [];
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    let raw = buffer.toString('utf8');
    if (info.size > length) {
      const firstNewline = raw.indexOf('\n');
      raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : '';
    }
    return raw.split('\n').filter(Boolean).slice(-maxLines).reverse().map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } finally {
    await handle.close();
  }
}

async function handleAdminApi(req, res, pathname) {
  if (pathname.startsWith('/api/admin/') && ['POST','PUT','PATCH','DELETE'].includes(req.method || '') && !sameOriginAllowed(req)) {
    json(res, 403, { ok: false, message: 'تم رفض الطلب لأنه صادر من مصدر غير موثوق.' });
    return true;
  }

  if (pathname === '/api/admin/login' && req.method === 'POST') {
    if (adminLoginRateLimited(req)) {
      json(res, 429, { ok: false, message: 'محاولات دخول كثيرة. يرجى الانتظار قليلًا ثم المحاولة من جديد.' }, { 'Retry-After': '900' });
      return true;
    }
    if (!adminPassword) {
      json(res, 503, { ok: false, message: 'لوحة التحكم غير مفعّلة. أضف ADMIN_PASSWORD في متغيرات Railway.' });
      return true;
    }
    let body;
    try { body = parseRequestBody(req, await readBody(req, 8 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const supplied = String(body.password || '');
    const a = createHash('sha256').update(supplied).digest();
    const b = createHash('sha256').update(adminPassword).digest();
    const ok = timingSafeEqual(a, b);
    if (!ok) { recordAdminLoginFailure(req); json(res, 401, { ok: false, message: 'كلمة المرور غير صحيحة.' }); return true; }
    clearAdminLoginFailures(req);
    const exp = Date.now() + SESSION_TTL_SECONDS * 1000;
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(signSession(exp))}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}${secureCookie(req) ? '; Secure' : ''}`;
    json(res, 200, { ok: true }, { 'Set-Cookie': cookie });
    return true;
  }

  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    json(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie(req) ? '; Secure' : ''}` });
    return true;
  }

  if (!pathname.startsWith('/api/admin/')) return false;
  if (!isAdmin(req)) { json(res, 401, { ok: false, message: 'يرجى تسجيل الدخول.' }); return true; }

  if (pathname === '/api/admin/site' && req.method === 'GET') {
    try {
      const data = JSON.parse(await readFile(join(process.cwd(), 'site.json'), 'utf8'));
      json(res, 200, { ok: true, data });
    } catch {
      json(res, 500, { ok: false, message: 'تعذر قراءة محتوى الموقع.' });
    }
    return true;
  }

  if (pathname === '/api/admin/site' && req.method === 'PUT') {
    if (adminSaveInProgress) {
      json(res, 409, { ok: false, message: 'يوجد حفظ آخر قيد التنفيذ. انتظر اكتماله ثم أعد المحاولة.' }, { 'Retry-After': '5' });
      return true;
    }

    let next;
    try { next = parseRequestBody(req, await readBody(req, 1024 * 1024)); }
    catch (error) {
      if (error?.statusCode === 413) json(res, 413, { ok: false, message: 'ملف المحتوى أكبر من الحد المسموح.' });
      else json(res, 400, { ok: false, message: 'ملف المحتوى غير صالح.' });
      return true;
    }

    const validationErrors = validateSiteConfig(next);
    if (validationErrors.length) {
      console.warn('admin content validation rejected:', validationErrors.join('; '));
      json(res, 422, { ok: false, message: 'بنية المحتوى غير مكتملة أو غير صالحة. لم يتم الحفظ.' });
      return true;
    }
    const missingAssets = await missingConfigAssets(next);
    if (missingAssets.length) {
      json(res, 422, { ok: false, message: `تعذر الحفظ لأن بعض الملفات المشار إليها غير موجودة: ${missingAssets.join(', ')}` });
      return true;
    }

    const sourceFile = join(process.cwd(), 'site.json');
    const tempPersistedFile = `${persistedSiteFile}.tmp-${process.pid}`;
    let previous = '';
    adminSaveInProgress = true;
    try {
      previous = await readFile(sourceFile, 'utf8');
      const serialized = `${JSON.stringify(next, null, 2)}\n`;

      // 1) Apply to the build source only.
      await writeFile(sourceFile, serialized, 'utf8');
      // 2) Validate the complete site by building it. Nothing persistent is changed before this succeeds.
      await execFileAsync('npm', ['run', 'build'], { cwd: process.cwd(), timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      // 3) Commit the validated content atomically to the persistent volume.
      await mkdir(dirname(persistedSiteFile), { recursive: true });
      await writeFile(tempPersistedFile, serialized, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPersistedFile, persistedSiteFile);

      json(res, 200, { ok: true, message: 'تم التحقق من التعديل وحفظ المحتوى وإعادة بناء الموقع بنجاح.' });
    } catch (error) {
      console.error('admin save/build error:', error?.message || error);
      await rm(tempPersistedFile, { force: true }).catch(() => {});
      if (previous) {
        try {
          await writeFile(sourceFile, previous, 'utf8');
          await execFileAsync('npm', ['run', 'build'], { cwd: process.cwd(), timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
        } catch (restoreError) {
          console.error('admin rollback build error:', restoreError?.message || restoreError);
        }
      }
      json(res, 500, { ok: false, message: 'تعذر تطبيق التعديل. لم تُحفظ النسخة غير الصالحة وتمت استعادة النسخة السابقة.' });
    } finally {
      adminSaveInProgress = false;
    }
    return true;
  }

  if (pathname === '/api/admin/analytics' && req.method === 'GET') {
    const days = new URL(req.url || '/', 'http://x').searchParams.get('days');
    json(res, 200, { ok: true, data: analyticsSummary(days) });
    return true;
  }

  if (pathname === '/api/admin/info' && req.method === 'GET') {
    json(res, 200, { ok: true, data: { persistentStorage: Boolean(process.env.DATA_DIR) } });
    return true;
  }

  if (pathname === '/api/admin/delete' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 4 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const kind = cleanText(body.kind, 30).toLowerCase();
    const id = cleanText(body.id, 80);
    const files = { messages: contactMessagesFile, feedback: feedbackMessagesFile, satisfaction: satisfactionResponsesFile, participation: participationRequestsFile };
    if (!files[kind] || !/^[A-Za-z0-9-]{8,80}$/.test(id)) {
      json(res, 422, { ok: false, message: 'بيانات الحذف غير صالحة.' });
      return true;
    }
    try {
      let reference = '';
      const removed = await removeJsonlRecords(files[kind], (record) => {
        if (record?.id === id) { reference = record.reference || ''; return true; }
        return false;
      });
      if (!removed) { json(res, 404, { ok: false, message: 'العنصر غير موجود أو تم حذفه مسبقًا.' }); return true; }
      if (kind === 'participation' && reference) {
        await removeJsonlRecords(participationUpdatesFile, (record) => record?.reference === reference);
      }
      satisfactionSummaryCache.at = 0; transparencyCache.at = 0;
      json(res, 200, { ok: true, message: 'تم الحذف بنجاح.' });
    } catch (error) {
      console.error('admin delete error:', error?.message || error);
      json(res, 500, { ok: false, message: 'تعذر الحذف حاليًا. حاولي مرة أخرى.' });
    }
    return true;
  }

  if (pathname === '/api/admin/messages' && req.method === 'GET') {
    try {
      const data = await readRecentJsonl(contactMessagesFile, 200);
      json(res, 200, { ok: true, data });
    } catch (error) {
      if (error?.code === 'ENOENT') json(res, 200, { ok: true, data: [] });
      else json(res, 500, { ok: false, message: 'تعذر قراءة الرسائل.' });
    }
    return true;
  }

  if (pathname === '/api/admin/feedback' && req.method === 'GET') {
    try {
      const data = await readRecentJsonl(feedbackMessagesFile, 500);
      json(res, 200, { ok: true, data });
    } catch (error) {
      if (error?.code === 'ENOENT') json(res, 200, { ok: true, data: [] });
      else json(res, 500, { ok: false, message: 'تعذر قراءة آراء الزوار.' });
    }
    return true;
  }

  if (pathname === '/api/admin/satisfaction' && req.method === 'GET') {
    try {
      const data = await safeReadRecentJsonl(satisfactionResponsesFile, 1000, 4 * 1024 * 1024);
      json(res, 200, { ok: true, data });
    } catch {
      json(res, 500, { ok: false, message: 'تعذر قراءة قياسات الرضا.' });
    }
    return true;
  }

  if (pathname === '/api/admin/participation' && req.method === 'GET') {
    try {
      const data = await mergedParticipationRows(1000);
      json(res, 200, { ok: true, data });
    } catch {
      json(res, 500, { ok: false, message: 'تعذر قراءة طلبات المستفيدين.' });
    }
    return true;
  }

  if (pathname === '/api/admin/participation/status' && req.method === 'PATCH') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 8 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const reference = cleanText(body.reference, 80).toUpperCase();
    const status = cleanText(body.status, 30).toLowerCase();
    if (!/^HDY-\d{4}-[A-F0-9]{10}$/.test(reference) || !['received','in_review','resolved','closed'].includes(status)) {
      json(res, 422, { ok: false, message: 'رقم الطلب أو الحالة غير صالح.' });
      return true;
    }
    const rows = await mergedParticipationRows(5000);
    if (!rows.some((item) => item.reference === reference)) {
      json(res, 404, { ok: false, message: 'لم يتم العثور على الطلب.' });
      return true;
    }
    const update = { reference, status, updatedAt: new Date().toISOString() };
    try {
      await mkdir(dirname(participationUpdatesFile), { recursive: true });
      await appendFile(participationUpdatesFile, `${JSON.stringify(update)}\n`, { encoding: 'utf8', mode: 0o600 });
      transparencyCache.at = 0;
      json(res, 200, { ok: true, message: 'تم تحديث حالة الطلب.', data: update });
    } catch {
      json(res, 500, { ok: false, message: 'تعذر تحديث حالة الطلب.' });
    }
    return true;
  }

  if (pathname === '/api/admin/photos' && req.method === 'GET') {
    json(res, 200, { ok: true, data: sortedPublicPhotos(await readPhotos()), persistentStorage: Boolean(process.env.DATA_DIR) });
    return true;
  }

  if (pathname === '/api/admin/photos' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 14 * 1024 * 1024)); }
    catch (error) {
      json(res, error?.statusCode === 413 ? 413 : 400, { ok: false, message: error?.statusCode === 413 ? 'حجم الصورة كبير جدًا.' : 'طلب غير صالح.' });
      return true;
    }
    const image = decodeImageDataUrl(body.image, 8 * 1024 * 1024);
    const thumb = decodeImageDataUrl(body.thumb, 2 * 1024 * 1024);
    if (!image || !thumb) { json(res, 422, { ok: false, message: 'الملف ليس صورة صالحة (JPG أو PNG أو WebP).' }); return true; }
    const caption = cleanText(body.caption, 200);
    const captionEn = cleanText(body.captionEn, 200);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : new Date().toISOString().slice(0, 10);
    const width = Math.max(0, Math.min(10000, Number.parseInt(body.width, 10) || 0));
    const height = Math.max(0, Math.min(10000, Number.parseInt(body.height, 10) || 0));
    try {
      const list = await readPhotos();
      if (list.length >= MAX_PHOTOS) { json(res, 422, { ok: false, message: `وصل المعرض للحد الأعلى (${MAX_PHOTOS} صورة). احذفي صورًا قديمة أولًا.` }); return true; }
      const id = randomUUID();
      await mkdir(photosDir, { recursive: true });
      const file = `${id}${image.ext}`;
      const thumbFile = `${id}-t${thumb.ext}`;
      await writeFile(join(photosDir, file), image.buf);
      await writeFile(join(photosDir, thumbFile), thumb.buf);
      const record = { id, file, thumb: thumbFile, width, height, caption, captionEn, date, createdAt: new Date().toISOString() };
      await writePhotos([...list, record]);
      json(res, 200, { ok: true, message: 'تم نشر الصورة.', data: sortedPublicPhotos([record])[0] });
    } catch (error) {
      console.error('photo upload error:', error?.message || error);
      json(res, 500, { ok: false, message: 'تعذر حفظ الصورة حاليًا.' });
    }
    return true;
  }

  if (pathname === '/api/admin/photos/update' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 8 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const id = cleanText(body.id, 40);
    const list = await readPhotos();
    const index = list.findIndex((p) => p.id === id);
    if (index < 0) { json(res, 404, { ok: false, message: 'الصورة غير موجودة.' }); return true; }
    const next = { ...list[index], caption: cleanText(body.caption, 200), captionEn: cleanText(body.captionEn, 200) };
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ''))) next.date = String(body.date);
    const updated = [...list]; updated[index] = next;
    try { await writePhotos(updated); json(res, 200, { ok: true, message: 'تم حفظ التعديل.' }); }
    catch { json(res, 500, { ok: false, message: 'تعذر حفظ التعديل.' }); }
    return true;
  }

  if (pathname === '/api/admin/photos/delete' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 4 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const id = cleanText(body.id, 40);
    const list = await readPhotos();
    const photo = list.find((p) => p.id === id);
    if (!photo) { json(res, 404, { ok: false, message: 'الصورة غير موجودة أو تم حذفها مسبقًا.' }); return true; }
    try {
      await writePhotos(list.filter((p) => p.id !== id));
      await rm(join(photosDir, photo.file), { force: true });
      await rm(join(photosDir, photo.thumb), { force: true });
      json(res, 200, { ok: true, message: 'تم حذف الصورة.' });
    } catch { json(res, 500, { ok: false, message: 'تعذر حذف الصورة.' }); }
    return true;
  }

  if (pathname === '/api/admin/news' && req.method === 'GET') {
    json(res, 200, { ok: true, data: publicNews(await readNews()), persistentStorage: Boolean(process.env.DATA_DIR) });
    return true;
  }

  // Create a news item, or update it when an existing id is sent. The image is optional.
  if (pathname === '/api/admin/news' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 14 * 1024 * 1024)); }
    catch (error) {
      json(res, error?.statusCode === 413 ? 413 : 400, { ok: false, message: error?.statusCode === 413 ? 'حجم الصورة كبير جدًا.' : 'طلب غير صالح.' });
      return true;
    }
    const title = cleanText(body.title, 200);
    const text = cleanLongText(body.body, 20000);
    if (!title || !text) { json(res, 422, { ok: false, message: 'العنوان ونص الخبر بالعربي مطلوبين.' }); return true; }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? String(body.date) : new Date().toISOString().slice(0, 10);
    let image = null, thumb = null;
    if (body.image) {
      image = decodeImageDataUrl(body.image, 8 * 1024 * 1024);
      thumb = decodeImageDataUrl(body.thumb, 2 * 1024 * 1024);
      if (!image || !thumb) { json(res, 422, { ok: false, message: 'الملف ليس صورة صالحة (JPG أو PNG أو WebP).' }); return true; }
    }
    try {
      const list = await readNews();
      const id = cleanText(body.id, 40);
      const index = id ? list.findIndex((n) => n.id === id) : -1;
      if (id && index < 0) { json(res, 404, { ok: false, message: 'الخبر غير موجود.' }); return true; }
      if (index < 0 && list.length >= MAX_NEWS) { json(res, 422, { ok: false, message: 'وصل عدد الأخبار للحد الأعلى.' }); return true; }
      const prev = index >= 0 ? list[index] : null;
      const record = {
        ...(prev || { id: randomUUID(), createdAt: new Date().toISOString() }),
        title, titleEn: cleanText(body.titleEn, 200), body: text, bodyEn: cleanLongText(body.bodyEn, 20000), date,
        updatedAt: new Date().toISOString()
      };
      if (image) {
        await mkdir(photosDir, { recursive: true });
        const fileId = randomUUID();
        record.image = `${fileId}${image.ext}`;
        record.thumb = `${fileId}-t${thumb.ext}`;
        record.width = Math.max(0, Math.min(10000, Number.parseInt(body.width, 10) || 0));
        record.height = Math.max(0, Math.min(10000, Number.parseInt(body.height, 10) || 0));
        await writeFile(join(photosDir, record.image), image.buf);
        await writeFile(join(photosDir, record.thumb), thumb.buf);
      } else if (body.removeImage) {
        delete record.image; delete record.thumb; delete record.width; delete record.height;
      }
      const next = [...list];
      if (index >= 0) next[index] = record; else next.push(record);
      await writeNews(next);
      if (prev && (image || body.removeImage)) await removeNewsImages(prev);
      json(res, 200, { ok: true, message: index >= 0 ? 'تم حفظ التعديل.' : 'تم نشر الخبر.', data: publicNews([record])[0] });
    } catch (error) {
      console.error('news save error:', error?.message || error);
      json(res, 500, { ok: false, message: 'تعذر حفظ الخبر حاليًا.' });
    }
    return true;
  }

  if (pathname === '/api/admin/news/delete' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 4 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const id = cleanText(body.id, 40);
    const list = await readNews();
    const item = list.find((n) => n.id === id);
    if (!item) { json(res, 404, { ok: false, message: 'الخبر غير موجود أو تم حذفه مسبقًا.' }); return true; }
    try {
      await writeNews(list.filter((n) => n.id !== id));
      await removeNewsImages(item);
      json(res, 200, { ok: true, message: 'تم حذف الخبر.' });
    } catch { json(res, 500, { ok: false, message: 'تعذر حذف الخبر.' }); }
    return true;
  }

  if (pathname === '/api/admin/backup' && req.method === 'GET') {
    try {
      const items = await collectBackupItems();
      const day = new Date().toISOString().slice(0, 10);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="hedayat-backup-${day}.zip"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      await streamBackupZip(res, items);
    } catch (error) {
      console.error('backup error:', error?.message || error);
      if (!res.headersSent) json(res, 500, { ok: false, message: 'تعذر تجهيز النسخة الاحتياطية.' });
      else res.destroy();
    }
    return true;
  }

  if (pathname === '/api/admin/survey-results' && req.method === 'GET') {
    json(res, 200, { ok: true, data: await readSurveyResults(), persistentStorage: Boolean(process.env.DATA_DIR) });
    return true;
  }

  // Save all four survey results at once. An empty percentage hides that survey from the public page.
  if (pathname === '/api/admin/survey-results' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 8 * 1024)); }
    catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const next = {};
    for (const slug of SURVEY_SLUGS) {
      const r = body?.[slug] || {};
      const rawPercent = String(r.percent ?? '').trim();
      if (!rawPercent) continue;
      const percent = Number(rawPercent);
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) { json(res, 422, { ok: false, message: 'نسبة الرضا لازم تكون رقم من 0 إلى 100.' }); return true; }
      const count = Number.parseInt(String(r.count ?? '').trim() || '0', 10);
      if (!Number.isFinite(count) || count < 0 || count > 1000000) { json(res, 422, { ok: false, message: 'عدد المشاركات لازم يكون رقم صحيح.' }); return true; }
      next[slug] = { percent: Math.round(percent * 10) / 10, count, period: cleanText(r.period, 60), periodEn: cleanText(r.periodEn, 60), updatedAt: new Date().toISOString() };
    }
    try {
      await writeSurveyResults(next);
      json(res, 200, { ok: true, message: 'تم حفظ النتائج ونشرها.', data: next });
    } catch { json(res, 500, { ok: false, message: 'تعذر حفظ النتائج حاليًا.' }); }
    return true;
  }

  if (pathname === '/api/admin/files' && req.method === 'GET') {
    json(res, 200, { ok: true, data: publicFiles(await readFilesIndex(), false), categories: FILE_CATEGORIES, persistentStorage: Boolean(process.env.DATA_DIR) });
    return true;
  }

  // Upload: raw file bytes in the body; metadata in the query string.
  if (pathname === '/api/admin/files' && req.method === 'POST') {
    const q = new URL(req.url || '/', 'http://local').searchParams;
    const originalName = cleanText(q.get('name'), 180) || 'file';
    const ext = extname(originalName).toLowerCase().replace('.jpeg', '.jpg');
    const type = FILE_TYPES[ext];
    if (!type) { json(res, 422, { ok: false, message: 'نوع الملف غير مدعوم. الأنواع المسموحة: PDF وWord وExcel وPowerPoint والصور.' }); return true; }
    let buf;
    try { buf = await readRawBody(req, MAX_FILE_BYTES); }
    catch (error) { json(res, error?.statusCode === 413 ? 413 : 400, { ok: false, message: error?.statusCode === 413 ? 'حجم الملف أكبر من 25 ميجابايت.' : 'تعذر استلام الملف.' }); return true; }
    if (!buf.length || !type.sig(buf)) { json(res, 422, { ok: false, message: 'محتوى الملف لا يطابق نوعه، أو الملف تالف.' }); return true; }
    const title = cleanText(q.get('title'), 200) || originalName.replace(/\.[^.]+$/, '');
    const category = Object.hasOwn(FILE_CATEGORIES, q.get('category')) ? q.get('category') : 'other';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(q.get('date') || '')) ? q.get('date') : new Date().toISOString().slice(0, 10);
    try {
      const list = await readFilesIndex();
      if (list.length >= MAX_FILES) { json(res, 422, { ok: false, message: 'وصل عدد الملفات للحد الأعلى.' }); return true; }
      const id = randomUUID(); const file = `${id}${ext}`;
      await mkdir(filesDir, { recursive: true });
      await writeFile(join(filesDir, file), buf);
      const record = { id, file, ext, title, titleEn: cleanText(q.get('titleEn'), 200), description: cleanText(q.get('description'), 400), category, date, size: buf.length, originalName, createdAt: new Date().toISOString() };
      await writeFilesIndex([...list, record]);
      json(res, 200, { ok: true, message: 'تم رفع الملف.', data: publicFiles([record], false)[0] });
    } catch (error) { console.error('file upload error:', error?.message || error); json(res, 500, { ok: false, message: 'تعذر حفظ الملف حاليًا.' }); }
    return true;
  }

  if (pathname === '/api/admin/files/update' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 8 * 1024)); } catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const list = await readFilesIndex(); const i = list.findIndex((f) => f.id === cleanText(body.id, 40));
    if (i < 0) { json(res, 404, { ok: false, message: 'الملف غير موجود.' }); return true; }
    const next = { ...list[i], title: cleanText(body.title, 200) || list[i].title, titleEn: cleanText(body.titleEn, 200), description: cleanText(body.description, 400) };
    if (Object.hasOwn(FILE_CATEGORIES, body.category)) next.category = body.category;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.date || ''))) next.date = String(body.date);
    const updated = [...list]; updated[i] = next;
    try { await writeFilesIndex(updated); json(res, 200, { ok: true, message: 'تم حفظ التعديل.' }); } catch { json(res, 500, { ok: false, message: 'تعذر حفظ التعديل.' }); }
    return true;
  }

  if (pathname === '/api/admin/files/delete' && req.method === 'POST') {
    let body;
    try { body = parseRequestBody(req, await readBody(req, 4 * 1024)); } catch { json(res, 400, { ok: false, message: 'طلب غير صالح.' }); return true; }
    const list = await readFilesIndex(); const item = list.find((f) => f.id === cleanText(body.id, 40));
    if (!item) { json(res, 404, { ok: false, message: 'الملف غير موجود أو تم حذفه مسبقًا.' }); return true; }
    try { await writeFilesIndex(list.filter((f) => f.id !== item.id)); await rm(join(filesDir, item.file), { force: true }); json(res, 200, { ok: true, message: 'تم حذف الملف.' }); }
    catch { json(res, 500, { ok: false, message: 'تعذر حذف الملف.' }); }
    return true;
  }

  json(res, 404, { ok: false, message: 'المسار غير موجود.' });
  return true;
}

async function serveStatic(req, res, pathname) {
  let safePath;
  try { safePath = decodeURIComponent(pathname); }
  catch { throw requestError('bad path encoding', 400); }
  if (safePath === '/') safePath = '/index.html';
  let file = resolve(root, `.${safePath}`);
  if (file !== root && !file.startsWith(`${root}${sep}`)) throw new Error('bad path');

  try {
    const s = await stat(file);
    if (s.isDirectory()) file = join(file, 'index.html');
  } catch {
    if (!extname(file)) file = join(file, 'index.html');
  }

  const s = await stat(file);
  if (!s.isFile()) throw new Error('not a file');
  const ext = extname(file).toLowerCase();
  const contentType = types[ext] || 'application/octet-stream';
  if (ext === '.html' && req.method === 'GET') recordPageView(req, safePath);
  // Caching: HTML is always revalidated (so updates show immediately); CSS/JS loaded with ?v= are versioned
  // and can be cached for a week; fonts/images for a week; everything is revalidated via Last-Modified.
  const isVersioned = /[?&]v=/.test(String(req.url || ''));
  const isAsset = ['.woff', '.woff2', '.ttf', '.otf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico', '.mp4'].includes(ext);
  let cacheControl = 'no-cache';
  if ((ext === '.css' || ext === '.js') && isVersioned) cacheControl = 'public, max-age=604800';
  else if (isAsset) cacheControl = 'public, max-age=604800';
  else if (ext === '.pdf') cacheControl = 'public, max-age=3600';
  const lastModified = s.mtime.toUTCString();
  const commonHeaders = {
    ...securityHeadersFor(contentType),
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Last-Modified': lastModified,
    'Accept-Ranges': 'bytes'
  };

  const ifModifiedSince = Date.parse(String(req.headers['if-modified-since'] || ''));
  if (Number.isFinite(ifModifiedSince) && Math.floor(s.mtimeMs / 1000) <= Math.floor(ifModifiedSince / 1000) && !req.headers.range) {
    res.writeHead(304, { 'Cache-Control': cacheControl, 'Last-Modified': lastModified });
    res.end();
    return;
  }

  const range = String(req.headers.range || '');
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [startText, endText] = range.replace('bytes=', '').split('-');
    let start;
    let end;
    if (startText === '') {
      const suffix = Number(endText);
      start = Math.max(0, s.size - suffix);
      end = s.size - 1;
    } else {
      start = Number(startText);
      end = endText ? Number(endText) : s.size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= s.size) {
      res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${s.size}` });
      res.end();
      return;
    }
    end = Math.min(end, s.size - 1);
    res.writeHead(206, {
      ...commonHeaders,
      'Content-Range': `bytes ${start}-${end}/${s.size}`,
      'Content-Length': String(end - start + 1)
    });
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = createReadStream(file, { start, end });
    stream.on('error', (error) => {
      console.error('static range stream error:', error?.message || error);
      if (!res.destroyed) res.destroy(error);
    });
    stream.pipe(res);
    return;
  }

  // Compress text files (HTML, CSS, JS, JSON, SVG, XML, TXT) when the browser supports it.
  const compressible = /^(text\/|application\/(json|xml|javascript)|image\/svg\+xml)/.test(contentType) && s.size > 1024;
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const encoding = !compressible ? '' : /\bbr\b/.test(acceptEncoding) ? 'br' : /\bgzip\b/.test(acceptEncoding) ? 'gzip' : '';
  if (encoding) {
    res.writeHead(200, { ...commonHeaders, 'Content-Encoding': encoding, 'Vary': 'Accept-Encoding' });
    if (req.method === 'HEAD') { res.end(); return; }
    const compressor = encoding === 'br'
      ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
      : createGzip({ level: 6 });
    const source = createReadStream(file);
    const fail = (error) => {
      console.error('static compressed stream error:', error?.message || error);
      if (!res.destroyed) res.destroy(error);
    };
    source.on('error', fail);
    compressor.on('error', fail);
    source.pipe(compressor).pipe(res);
    return;
  }

  res.writeHead(200, { ...commonHeaders, 'Content-Length': String(s.size), ...(compressible ? { 'Vary': 'Accept-Encoding' } : {}) });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(file);
  stream.on('error', (error) => {
    console.error('static stream error:', error?.message || error);
    if (!res.destroyed) res.destroy(error);
  });
  stream.pipe(res);
}

async function bootstrapPersistentSite() {
  try {
    const persisted = await readFile(persistedSiteFile, 'utf8');
    const parsed = JSON.parse(persisted);
    if (!parsed?.meta || !parsed?.contact) return;
    const sourceFile = join(process.cwd(), 'site.json');
    const current = await readFile(sourceFile, 'utf8').catch(() => '');
    if (current.trim() === persisted.trim()) return;

    await writeFile(sourceFile, persisted, 'utf8');
    try {
      await execFileAsync('npm', ['run', 'build'], { cwd: process.cwd(), timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
      console.log('Loaded persisted site content and rebuilt dist.');
    } catch (buildError) {
      // A bad persisted edit must never trap every future restart in the same failed build.
      console.error('persisted site build failed; restoring bundled content:', buildError?.message || buildError);
      if (current) {
        await writeFile(sourceFile, current, 'utf8');
        await execFileAsync('npm', ['run', 'build'], { cwd: process.cwd(), timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
        await mkdir(dirname(persistedSiteFile), { recursive: true });
        await writeFile(persistedSiteFile, current, { encoding: 'utf8', mode: 0o600 });
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') console.error('persistent site bootstrap skipped:', error?.message || error);
  }
}

await bootstrapPersistentSite();
await loadAnalytics();
setInterval(() => { flushAnalytics(); }, 60000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { await flushAnalytics(); process.exit(0); });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // Official domain: when CANONICAL_HOST is set (e.g. hedayatedu.org), visits to the Railway
    // address or to www. are sent permanently (301) to the official domain, keeping the same page.
    const canonicalHost = String(process.env.CANONICAL_HOST || '').trim().toLowerCase();
    if (canonicalHost && (req.method === 'GET' || req.method === 'HEAD')) {
      const host = String(req.headers.host || '').split(':')[0].toLowerCase();
      if (host && host !== canonicalHost && (host.endsWith('.up.railway.app') || host === `www.${canonicalHost}`)) {
        res.writeHead(301, { Location: `https://${canonicalHost}${req.url || '/'}`, 'Cache-Control': 'public, max-age=3600' });
        res.end();
        return;
      }
    }

    if (pathname === '/api/contact' && req.method === 'POST') {
      await handleContact(req, res);
      return;
    }

    if (pathname === '/api/feedback' && req.method === 'POST') {
      await handleFeedback(req, res);
      return;
    }

    if (pathname === '/api/satisfaction' && req.method === 'POST') {
      await handleSatisfaction(req, res);
      return;
    }

    if (pathname === '/api/participation' && req.method === 'POST') {
      await handleParticipationRequest(req, res);
      return;
    }

    if (pathname === '/api/files' && req.method === 'GET') {
      json(res, 200, { ok: true, data: publicFiles(await readFilesIndex(), true) }, { 'Cache-Control': 'no-cache' });
      return;
    }

    if (pathname.startsWith('/uploads/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
      await serveUploadedFile(req, res, pathname);
      return;
    }

    if (pathname === '/api/survey-results' && req.method === 'GET') {
      json(res, 200, { ok: true, data: publicSurveyResults(await readSurveyResults()) }, { 'Cache-Control': 'no-cache' });
      return;
    }

    if (pathname === '/api/news' && req.method === 'GET') {
      json(res, 200, { ok: true, data: publicNews(await readNews()) }, { 'Cache-Control': 'no-cache' });
      return;
    }

    if (pathname === '/api/photos' && req.method === 'GET') {
      json(res, 200, { ok: true, data: sortedPublicPhotos(await readPhotos()) }, { 'Cache-Control': 'no-cache' });
      return;
    }

    if (pathname.startsWith('/uploads/photos/') && (req.method === 'GET' || req.method === 'HEAD')) {
      await servePhotoFile(req, res, pathname);
      return;
    }

    if (pathname === '/api/transparency/summary' && req.method === 'GET') {
      json(res, 200, { ok: true, data: await transparencySummary() }, { 'Cache-Control': 'public, max-age=120' });
      return;
    }

    if (pathname === '/api/satisfaction/summary' && req.method === 'GET') {
      json(res, 200, { ok: true, data: await satisfactionSummary() }, { 'Cache-Control': 'public, max-age=60' });
      return;
    }

    if (pathname === '/api/participation/status' && req.method === 'GET') {
      await handleParticipationStatus(req, res, url);
      return;
    }

    if (await handleAdminApi(req, res, pathname)) return;

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { ok: false, message: 'الطريقة غير مسموحة.' }, { Allow: 'GET, HEAD' });
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (error) {
    if (error?.statusCode === 400) {
      res.writeHead(400, { ...BASE_SECURITY_HEADERS, 'Content-Type':'text/plain; charset=utf-8', 'Cache-Control':'no-store' });
      res.end('Bad Request');
      return;
    }
    try {
      const notFoundFile = join(root, '404.html');
      const body = await readFile(notFoundFile);
      res.writeHead(404, {
        ...securityHeadersFor('text/html; charset=utf-8'),
        'Content-Type':'text/html; charset=utf-8',
        'Cache-Control':'no-cache, no-store, must-revalidate'
      });
      res.end(body);
    } catch {
      res.writeHead(404, { ...BASE_SECURITY_HEADERS, 'Content-Type':'text/plain; charset=utf-8', 'Cache-Control':'no-store' });
      res.end('Not Found');
    }
  }
});

server.requestTimeout = 300000;
server.headersTimeout = 15000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
// One-time publishing of news shipped with the site (news-seed.json in the repository).
// Each seeded id is recorded, so an item deleted later from the admin panel is not re-added.
async function seedNewsFromFile() {
  let seeds;
  try { seeds = JSON.parse(await readFile(resolve(process.cwd(), 'news-seed.json'), 'utf8')); } catch { return; }
  if (!Array.isArray(seeds) || !seeds.length) return;
  const markerFile = join(dataDir, 'news-seeded.json');
  let done = [];
  try { done = JSON.parse(await readFile(markerFile, 'utf8')); if (!Array.isArray(done)) done = []; } catch {}
  const list = await readNews();
  const added = [];
  for (const s of seeds) {
    const id = cleanText(s.id, 80);
    if (!id || done.includes(id)) continue;
    done.push(id);
    if (list.some((n) => n.id === id)) continue;
    const title = cleanText(s.title, 200); const body = cleanLongText(s.body, 20000);
    if (!title || !body) continue;
    added.push({ id, title, titleEn: cleanText(s.titleEn, 200), body, bodyEn: cleanLongText(s.bodyEn, 20000),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(s.date || '')) ? s.date : new Date().toISOString().slice(0, 10),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  if (added.length) await writeNews([...list, ...added]);
  await mkdir(dirname(markerFile), { recursive: true });
  await writeFile(markerFile, JSON.stringify(done, null, 2));
  if (added.length) console.log(`Published ${added.length} seeded news item(s).`);
}

seedNewsFromFile().catch((error) => console.error('news seed error:', error?.message || error));
server.listen(port, '0.0.0.0', () => console.log(`Hedayaat site on ${port}`));
