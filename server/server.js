// Ronin Hop contest score server. Stores one entry per phone number and keeps that player's best score.
// The public board returns names and scores only; phone numbers are shown only on /admin with ADMIN_KEY.
const http = require('http');
const crypto = require('crypto');
const { Pool } = require('pg');
let WSS = null; try { WSS = require('ws').WebSocketServer; } catch (e) { console.error('ws missing: live challenges are off'); }
let webpush = null; try { webpush = require('web-push'); } catch (e) { console.error('web-push missing: record alerts are off'); }

const PORT = process.env.PORT || 10000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://carmasterq8.github.io').split(',').map(s => s.trim());
const ENDS_AT = new Date(process.env.CONTEST_END || '2026-11-30T23:59:59+03:00');
const SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const TOP_N = 10;
const TEST_PHONE = '96500000000';
const SITE = 'https://play.muriegarage.com/';
let VAPID = null;   // key pair for phone notifications, created once and kept in the database

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

async function migrate() {
  await pool.query(`create table if not exists players (
    phone text primary key, name text not null, best integer not null default 0, best_hops integer not null default 0,
    games integer not null default 0, best_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now())`);
  await pool.query(`create table if not exists used_runs (nonce text primary key, at timestamptz not null default now())`);
  await pool.query(`create index if not exists players_rank on players (best desc, best_at asc)`);
  // weekly challenge (after the November contest): each player's best of the current week, plus each finished week's winner
  await pool.query(`alter table players add column if not exists week text not null default ''`);
  await pool.query(`alter table players add column if not exists week_best integer not null default 0`);
  await pool.query(`alter table players add column if not exists week_at timestamptz`);
  await pool.query(`create index if not exists players_week on players (week, week_best desc, week_at asc)`);
  await pool.query(`create table if not exists weekly_winners (week text primary key, name text not null, phone text not null, score integer not null, at timestamptz not null default now())`);
  await pool.query('delete from players where phone = $1', [TEST_PHONE]);   // entry used for live checks, cleared on every start
  // record alerts: push subscriptions per player, and notices shown inside the game
  await pool.query(`create table if not exists settings (k text primary key, v text not null)`);
  await pool.query(`create table if not exists push_subs (endpoint text primary key, phone text not null, sub jsonb not null, created_at timestamptz not null default now())`);
  await pool.query(`create index if not exists push_subs_phone on push_subs (phone)`);
  await pool.query(`create table if not exists notices (id bigserial primary key, phone text not null, by_name text not null, by_score integer not null,
    rank integer not null, was integer not null, at timestamptz not null default now(), seen boolean not null default false)`);
  await pool.query(`create index if not exists notices_phone on notices (phone) where not seen`);
  // kids version: a nickname and a recovery code only, no personal data
  await pool.query(`create table if not exists kids (handle text primary key, name text not null, code_hash text not null, best integer not null default 0,
    best_hops integer not null default 0, games integer not null default 0, best_at timestamptz, week text not null default '', week_best integer not null default 0,
    week_at timestamptz, created_at timestamptz not null default now())`);
  await pool.query(`create index if not exists kids_rank on kids (best desc, best_at asc)`);
  await pool.query(`create index if not exists kids_week on kids (week, week_best desc, week_at asc)`);
  await pool.query('delete from push_subs where phone = $1', [TEST_PHONE]); await pool.query('delete from notices where phone = $1', [TEST_PHONE]);
  if (webpush) {
    await pool.query('insert into settings (k, v) values ($1, $2) on conflict do nothing', ['vapid', JSON.stringify(webpush.generateVAPIDKeys())]);
    VAPID = JSON.parse((await pool.query('select v from settings where k = $1', ['vapid'])).rows[0].v);
    webpush.setVapidDetails(SITE, VAPID.publicKey, VAPID.privateKey);
  }
}

// Tells every top-3 player the new score has just passed: a notice inside the game, plus a phone notification if they turned alerts on.
async function overtaken(before, phone, name, best) {
  const mine = before.findIndex(p => p.phone === phone);
  for (let k = 0; k < before.length; k++) {
    const p = before[k];
    if (p.phone === phone || best <= p.best || (mine !== -1 && mine < k)) continue;
    const rank = (await pool.query('select count(*)::int + 1 as rank from players where best > $1 or (best = $1 and best_at < $2)', [p.best, p.best_at])).rows[0].rank;
    await pool.query('insert into notices (phone, by_name, by_score, rank, was) values ($1,$2,$3,$4,$5)', [p.phone, name, best, rank, k + 1]);
    if (!webpush || !VAPID) continue;
    const payload = JSON.stringify({ title: k === 0 ? 'Your record was broken! · كُسر رقمك القياسي' : 'You were passed · تم تجاوزك',
      body: `${name} scored ${best}. You are now #${rank}. Take it back! · أنت الآن في المركز ${rank}`, url: SITE });
    const subs = await pool.query('select endpoint, sub from push_subs where phone = $1', [p.phone]);
    for (const s of subs.rows) webpush.sendNotification(s.sub, payload, { TTL: 86400 }).catch(e => {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) pool.query('delete from push_subs where endpoint = $1', [s.endpoint]).catch(() => {});
      else console.error('push failed', e && (e.statusCode || e.message)); });
  }
}
async function subscribe(body) {
  const phone = cleanPhone(body.phone), sub = body.sub || {}, ep = String(sub.endpoint || '');
  if (!phone || !/^https:\/\/[^\s]{10,900}$/.test(ep) || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') return [400, { error: 'sub' }];
  if (!(await pool.query('select 1 from players where phone = $1', [phone])).rowCount) return [404, { error: 'player' }];
  await pool.query('insert into push_subs (endpoint, phone, sub) values ($1,$2,$3) on conflict (endpoint) do update set phone = excluded.phone, sub = excluded.sub',
    [ep, phone, JSON.stringify({ endpoint: ep, keys: { p256dh: sub.keys.p256dh.slice(0, 200), auth: sub.keys.auth.slice(0, 100) } })]);
  await pool.query('delete from push_subs where phone = $1 and endpoint not in (select endpoint from push_subs where phone = $1 order by created_at desc limit 5)', [phone]);
  return [200, { ok: true }];
}
async function notices(body) {
  const phone = cleanPhone(body.phone);
  if (!phone) return [200, { notices: [] }];
  const r = await pool.query('update notices set seen = true where phone = $1 and not seen returning by_name, by_score, rank, was, at', [phone]);
  return [200, { notices: r.rows.sort((a, b) => b.at - a.at).slice(0, 5).map(n => ({ name: n.by_name, score: n.by_score, rank: n.rank, was: n.was })) }];
}

const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('hex').slice(0, 32);
const newToken = () => { const p = Date.now() + '.' + crypto.randomBytes(9).toString('hex'); return p + '.' + sign(p); };
function readToken(t) {
  const m = /^(\d{13})\.([0-9a-f]{18})\.([0-9a-f]{32})$/.exec(String(t || ''));
  if (!m) return null;
  const want = sign(m[1] + '.' + m[2]);
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[3]))) return null;
  return { started: +m[1], nonce: m[2] };
}

const cleanName = s => String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
function cleanPhone(s) {
  let d = String(s || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g, '').replace(/^00/, '');
  if (d.length === 8) d = '965' + d;               // local Kuwait number
  return d.length >= 10 && d.length <= 15 ? d : '';
}
// A score no real run can reach for that many hops is refused.
const plausible = (score, hops, secs) => Number.isInteger(score) && Number.isInteger(hops) && score >= 0 && hops >= 0 && hops <= 5000
  && score <= hops * (hops + 1) + hops * 20 + 40 && secs >= hops * 0.4;

const hits = new Map();   // tiny per-IP rate limit
function limited(ip, max = 40) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) hits.clear();
  return h.length > max;
}

const PRIZE = process.env.WEEKLY_PRIZE || 'Free oil change at Murei Garage';
const PRIZE_AR = process.env.WEEKLY_PRIZE_AR || 'تغيير زيت مجاني في كراج مرعي';
const weekEnd = () => { const k = weekKey(); return new Date(Date.parse(k + 'T00:00:00+03:00') + 7*864e5); };
const prevWeek = () => weekKey(new Date(Date.now() - 7*864e5));
async function keepWinner() {          // the first call in a new week records last week's winner before anyone's week rolls over
  const pw = prevWeek(), has = await pool.query('select 1 from weekly_winners where week = $1', [pw]);
  if (has.rowCount) return;
  const w = await pool.query('select name, phone, week_best from players where week = $1 and week_best > 0 order by week_best desc, week_at asc limit 1', [pw]);
  if (w.rowCount) await pool.query('insert into weekly_winners (week, name, phone, score) values ($1,$2,$3,$4) on conflict do nothing', [pw, w.rows[0].name, w.rows[0].phone, w.rows[0].week_best]);
}
async function weeklyBoard() {
  await keepWinner();
  const wk = weekKey();
  const [top, n, last] = await Promise.all([
    pool.query('select name, week_best from players where week = $1 and week_best > 0 order by week_best desc, week_at asc limit $2', [wk, TOP_N]),
    pool.query('select count(*)::int as n from players where week = $1 and week_best > 0', [wk]),
    pool.query('select name, score from weekly_winners order by week desc limit 1')]);
  return { open: true, weekly: true, week: wk, endsAt: weekEnd().toISOString(), players: n.rows[0].n, prize: PRIZE, prizeAr: PRIZE_AR,
    last: last.rowCount ? { name: last.rows[0].name, score: last.rows[0].score } : null, top: top.rows.map(r => ({ name: r.name, score: r.week_best })) };
}
async function board() {
  if (Date.now() >= ENDS_AT.getTime()) return weeklyBoard();
  const [top, n] = await Promise.all([
    pool.query('select name, best from players where best > 0 order by best desc, best_at asc limit $1', [TOP_N]),
    pool.query('select count(*)::int as n from players where best > 0')]);
  return { open: Date.now() < ENDS_AT.getTime(), endsAt: ENDS_AT.toISOString(), players: n.rows[0].n, top: top.rows.map(r => ({ name: r.name, score: r.best })) };
}

async function submit(body) {
  const name = cleanName(body.name), phone = cleanPhone(body.phone);
  const score = Number(body.score), hops = Number(body.hops);
  if (name.length < 2) return [400, { error: 'name' }];
  if (!phone) return [400, { error: 'phone' }];
  const tok = readToken(body.token);
  if (!tok || Date.now() - tok.started > 3 * 3600e3) return [400, { error: 'token' }];
  if (!plausible(score, hops, (Date.now() - tok.started) / 1000)) return [400, { error: 'score' }];
  if (Date.now() >= ENDS_AT.getTime()) {   // after the contest: the November winners stay frozen; scores go to the weekly challenge
    await keepWinner();
    const wk = weekKey();
    const r = await pool.query(`insert into players (phone, name, games, week, week_best, week_at) values ($1,$2,1,$3,$4,now())
      on conflict (phone) do update set name = excluded.name, games = players.games + 1, updated_at = now(),
        week_best = case when players.week = $3 then greatest(players.week_best, $4) else $4 end,
        week_at = case when players.week <> $3 or $4 > players.week_best then now() else players.week_at end, week = $3
      returning week_best, week_at`, [phone, name, wk, score]);
    const me = r.rows[0], rank = await pool.query('select count(*)::int + 1 as rank from players where week = $3 and (week_best > $1 or (week_best = $1 and week_at < $2))', [me.week_best, me.week_at, wk]);
    return [200, Object.assign({ best: me.week_best, rank: rank.rows[0].rank }, await weeklyBoard())];
  }
  await pool.query('insert into used_runs (nonce) values ($1) on conflict do nothing', [tok.nonce]);   // a run may send again after a continue; best scores only go up
  const before = phone === TEST_PHONE ? [] : (await pool.query('select phone, name, best, best_at from players where best > 0 order by best desc, best_at asc limit 3')).rows;
  const was = await pool.query('select best from players where phone = $1', [phone]), oldBest = was.rowCount ? was.rows[0].best : 0;
  const r = await pool.query(`insert into players (phone, name, best, best_hops, games, best_at) values ($1,$2,$3,$4,1,now())
    on conflict (phone) do update set name = excluded.name, games = players.games + 1, updated_at = now(),
      best_hops = case when excluded.best > players.best then excluded.best_hops else players.best_hops end,
      best_at = case when excluded.best > players.best then now() else players.best_at end,
      best = greatest(players.best, excluded.best)
    returning best, best_at`, [phone, name, score, hops]);
  const me = r.rows[0];
  if (me.best > oldBest && before.length) overtaken(before, phone, name, me.best).catch(e => console.error('alerts failed', e.message));
  const rank = await pool.query('select count(*)::int + 1 as rank from players where best > $1 or (best = $1 and best_at < $2)', [me.best, me.best_at]);
  return [200, Object.assign({ best: me.best, rank: rank.rows[0].rank }, await board())];
}

/* ---------- kids version: nickname + recovery code, nickname-only boards ---------- */
const BAD = /(fuck|shit|bitch|sexy|porn|nigg|dick|pussy|asshole|sharmo|kalb|منيك|شرموط|قحب|نيك|خول|حمار|كلب|طيز)/i;
const cleanNick = s => String(s || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/[^A-Za-z0-9_\u0600-\u06FF ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
const handleOf = n => n.toLowerCase().replace(/\s/g, '');
const nickOk = n => n.length >= 3 && !/\d{5,}/.test(n) && !BAD.test(handleOf(n));     // no phone numbers or rude words
const CODE_CH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(6), b => CODE_CH[b % CODE_CH.length]).join('');
const codeHash = c => crypto.createHmac('sha256', SECRET + ':kids').update(String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
function weekKey(d = new Date()) {   // weeks start Sunday, Kuwait time
  const k = new Date(d.getTime() + 3 * 3600e3); k.setUTCHours(0, 0, 0, 0); k.setUTCDate(k.getUTCDate() - k.getUTCDay()); return k.toISOString().slice(0, 10);
}
async function kidsAuth(body) {
  const name = cleanNick(body.name), r = await pool.query('select * from kids where handle = $1', [handleOf(name)]);
  if (!r.rowCount) return null;
  const k = r.rows[0], a = Buffer.from(k.code_hash), b = Buffer.from(codeHash(body.code));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? k : null;
}
async function kidsBoard() {
  const wk = weekKey();
  const [all, week, n] = await Promise.all([
    pool.query('select name, best from kids where best > 0 order by best desc, best_at asc limit 10'),
    pool.query('select name, week_best from kids where week = $1 and week_best > 0 order by week_best desc, week_at asc limit 10', [wk]),
    pool.query('select count(*)::int as n from kids where best > 0')]);
  return { players: n.rows[0].n, week: wk, all: all.rows.map(r => ({ name: r.name, score: r.best })), weekTop: week.rows.map(r => ({ name: r.name, score: r.week_best })) };
}
async function kidsJoin(body, ip) {
  if (limited('join:' + ip, 6)) return [429, { error: 'slow' }];
  const name = cleanNick(body.name);
  if (!nickOk(name)) return [400, { error: 'name' }];
  const code = newCode();
  const r = await pool.query('insert into kids (handle, name, code_hash) values ($1,$2,$3) on conflict do nothing', [handleOf(name), name, codeHash(code)]);
  if (!r.rowCount) return [409, { error: 'taken' }];
  return [200, { name, code }];
}
async function kidsLogin(body, ip) {
  if (limited('login:' + ip, 10)) return [429, { error: 'slow' }];
  const k = await kidsAuth(body);
  return k ? [200, { name: k.name, best: k.best }] : [401, { error: 'code' }];
}
async function kidsScore(body) {
  const k = await kidsAuth(body);
  if (!k) return [401, { error: 'code' }];
  const score = Number(body.score), hops = Number(body.hops), tok = readToken(body.token);
  if (!tok || Date.now() - tok.started > 3 * 3600e3) return [400, { error: 'token' }];
  if (!plausible(score, hops, (Date.now() - tok.started) / 1000)) return [400, { error: 'score' }];
  const used = await pool.query('insert into used_runs (nonce) values ($1) on conflict do nothing', [tok.nonce]);
  if (!used.rowCount) return [409, { error: 'used' }];
  const wk = weekKey();
  const r = await pool.query(`update kids set games = games + 1,
      best_hops = case when $2 > best then $3 else best_hops end, best_at = case when $2 > best then now() else best_at end, best = greatest(best, $2),
      week_best = case when week = $4 then greatest(week_best, $2) else $2 end,
      week_at = case when week <> $4 or $2 > week_best then now() else week_at end, week = $4
    where handle = $1 returning best, best_at, week_best, week_at`, [k.handle, score, hops, wk]);
  const me = r.rows[0];
  const [ra, rw] = await Promise.all([
    pool.query('select count(*)::int + 1 as n from kids where best > $1 or (best = $1 and best_at < $2)', [me.best, me.best_at]),
    pool.query('select count(*)::int + 1 as n from kids where week = $3 and (week_best > $1 or (week_best = $1 and week_at < $2))', [me.week_best, me.week_at, wk])]);
  return [200, Object.assign({ best: me.best, weekBest: me.week_best, rank: ra.rows[0].n, weekRank: rw.rows[0].n }, await kidsBoard())];
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function adminPage(key) {
  const r = await pool.query('select name, phone, best, best_hops, games, best_at from players order by best desc, best_at asc limit 500');
  const rows = r.rows.map((p, i) => `<tr><td>${i + 1}</td><td>${esc(p.name)}</td><td>+${esc(p.phone)}</td><td><b>${p.best}</b></td><td>${p.best_hops}</td><td>${p.games}</td><td>${p.best_at ? new Date(p.best_at).toLocaleString('en-GB', { timeZone: 'Asia/Kuwait' }) : ''}</td><td><form method="post" action="/admin/remove" onsubmit="return confirm('Remove this player from the contest?')"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="phone" value="${esc(p.phone)}"><button>Remove</button></form></td></tr>`).join('');
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Ronin Hop contest</title>
<style>body{font:15px system-ui,sans-serif;margin:16px;color:#16181d}table{border-collapse:collapse;width:100%}td,th{padding:8px 6px;border-bottom:1px solid #ddd;text-align:left}th{font-size:12px;text-transform:uppercase;letter-spacing:.06em}</style>
<h1>Ronin Hop contest</h1><p>${r.rows.length} players · closes ${ENDS_AT.toLocaleString('en-GB', { timeZone: 'Asia/Kuwait' })} (Kuwait time)</p>
<div style="overflow-x:auto"><table><tr><th>#</th><th>Name</th><th>Phone</th><th>Best</th><th>Hops</th><th>Games</th><th>Record set</th><th></th></tr>${rows}</table></div>${await weeklyAdmin()}`;
}

async function weeklyAdmin() {
  const wk = weekKey(), [cur, win] = await Promise.all([
    pool.query('select name, phone, week_best from players where week = $1 and week_best > 0 order by week_best desc, week_at asc limit 20', [wk]),
    pool.query('select week, name, phone, score from weekly_winners order by week desc limit 20')]);
  const t = (rows, cols) => `<div style="overflow-x:auto"><table>${rows.map(r => '<tr>' + cols.map(c => `<td>${esc(r[c])}</td>`).join('') + '</tr>').join('')}</table></div>`;
  return `<h2>This week (from ${wk}) · prize: ${esc(PRIZE)}</h2>${t(cur.rows, ['name','phone','week_best'])}<h2>Weekly winners</h2>${t(win.rows, ['week','name','phone','score'])}`;
}
const keyOk = k => !!ADMIN_KEY && k.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY));
function readRaw(req) {
  return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > 4000) { rej(new Error('big')); req.destroy(); } }); req.on('end', () => res(b)); req.on('error', rej); });
}
function readBody(req) {
  return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > 4000) { rej(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } }); req.on('error', rej); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), origin = req.headers.origin;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (origin && ORIGINS.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (url.pathname === '/health') return json(200, { ok: true });
    if (limited(ip)) return json(429, { error: 'slow' });
    if (req.method === 'GET' && url.pathname === '/api/board') return json(200, await board());
    if (req.method === 'GET' && url.pathname === '/api/kids/board') return json(200, await kidsBoard());
    if (req.method === 'POST' && url.pathname === '/api/kids/join') { const [c, o] = await kidsJoin(await readBody(req), ip); return json(c, o); }
    if (req.method === 'POST' && url.pathname === '/api/kids/login') { const [c, o] = await kidsLogin(await readBody(req), ip); return json(c, o); }
    if (req.method === 'POST' && url.pathname === '/api/kids/score') { const [c, o] = await kidsScore(await readBody(req)); return json(c, o); }
    if (req.method === 'POST' && url.pathname === '/api/start') return json(200, { token: newToken(), open: Date.now() < ENDS_AT.getTime() });
    if (req.method === 'POST' && url.pathname === '/api/score') { const [c, o] = await submit(await readBody(req)); return json(c, o); }
    if (req.method === 'GET' && url.pathname === '/api/push/key') return json(200, { key: VAPID ? VAPID.publicKey : null });
    if (req.method === 'POST' && url.pathname === '/api/push/sub') { const [c, o] = await subscribe(await readBody(req)); return json(c, o); }
    if (req.method === 'POST' && url.pathname === '/api/notices') { const [c, o] = await notices(await readBody(req)); return json(c, o); }
    if (req.method === 'GET' && url.pathname === '/admin') {
      const k = url.searchParams.get('key') || '';
      if (!keyOk(k)) return json(403, { error: 'forbidden' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(await adminPage(k));
    }
    if (req.method === 'POST' && url.pathname === '/admin/remove') {
      const f = new URLSearchParams(await readRaw(req)), k = f.get('key') || '';
      if (!keyOk(k)) return json(403, { error: 'forbidden' });
      await pool.query('delete from players where phone = $1', [f.get('phone') || '']);
      res.writeHead(303, { Location: '/admin?key=' + encodeURIComponent(k) }); return res.end();
    }
    json(404, { error: 'not found' });
  } catch (e) { console.error(req.method, url.pathname, e.message); json(500, { error: 'server' }); }
});

/* ---------- live challenges: two players race the same course; the server only pairs them and relays scores ---------- */
const rooms = new Map();
const ROOM_CH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newRoomCode = () => { for (let k = 0; k < 50; k++) { const c = Array.from(crypto.randomBytes(4), b => ROOM_CH[b % ROOM_CH.length]).join(''); if (!rooms.has(c)) return c; } return null; };
const FIGHTERS = ['ronin', 'shizuka', 'momo'];
const sendTo = (ws, o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (e) {} };
const roster = room => room.players.map(p => ({ name: p.name, fighter: p.fighter, ready: !!p.ws }));
function roomGo(room) {
  room.seed = crypto.randomBytes(4).readUInt32BE(0); room.state = 'race'; room.round++;
  room.players.forEach(p => { p.score = 0; p.hops = 0; p.done = false; p.again = false; });
  room.players.forEach((p, i) => sendTo(p.ws, { t: 'go', seed: room.seed, round: room.round, in: 3600, you: i, players: roster(room) }));
}
function roomResult(room) {
  room.state = 'done';
  const sc = room.players.map(p => ({ name: p.name, fighter: p.fighter, score: p.score, hops: p.hops }));
  room.players.forEach((p, i) => sendTo(p.ws, { t: 'result', you: i, scores: sc }));
}
function attachDuel(server) {
  if (!WSS) return;
  const wss = new WSS({ noServer: true, maxPayload: 2048 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x'), origin = req.headers.origin;
    if (url.pathname !== '/duel' || (origin && !ORIGINS.includes(origin) && !/^http:\/\/localhost(:\d+)?$/.test(origin))) { socket.destroy(); return; }
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (limited('ws:' + ip, 20)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => duelConn(ws));
  });
  setInterval(() => { const now = Date.now();
    for (const [c, room] of rooms) if (now - room.touched > 30 * 60e3 || !room.players.some(p => p.ws)) { room.players.forEach(p => { try { p.ws && p.ws.close(); } catch (e) {} }); rooms.delete(c); }
    wss.clients.forEach(ws => { if (ws.alive === false) return ws.terminate(); ws.alive = false; try { ws.ping(); } catch (e) {} });
  }, 20000);
}
function duelConn(ws) {
  let room = null, me = null, last = 0;
  ws.alive = true; ws.on('pong', () => { ws.alive = true; });
  const other = () => room && room.players.find(p => p !== me);
  ws.on('message', raw => {
    let m; try { m = JSON.parse(String(raw)); } catch (e) { return; }
    const now = Date.now(); if (room) room.touched = now;
    const name = cleanName(m.name).slice(0, 16) || 'Player', fighter = FIGHTERS.includes(m.fighter) ? m.fighter : 'ronin';
    if (m.t === 'create' && !room) {
      if (rooms.size > 3000) return sendTo(ws, { t: 'error', error: 'busy' });
      const code = newRoomCode(); if (!code) return sendTo(ws, { t: 'error', error: 'busy' });
      me = { ws, name, fighter }; room = { code, players: [me], state: 'lobby', round: 0, touched: now }; rooms.set(code, room);
      return sendTo(ws, { t: 'room', code, you: 0, players: roster(room) });
    }
    if (m.t === 'join' && !room) {
      const r = rooms.get(String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
      if (!r) return sendTo(ws, { t: 'error', error: 'nocode' });
      const free = r.players.find(p => !p.ws);
      if (r.players.length >= 2 && !free) return sendTo(ws, { t: 'error', error: 'full' });
      room = r; if (free) { me = free; Object.assign(me, { ws, name, fighter }); } else { me = { ws, name, fighter }; r.players.push(me); }
      room.players.forEach((p, i) => sendTo(p.ws, { t: 'room', code: room.code, you: i, players: roster(room) }));
      if (room.players.length === 2 && room.players.every(p => p.ws) && room.state === 'lobby') roomGo(room);
      return;
    }
    if (!room || !me) return;
    if (m.t === 'live' && room.state === 'race' && now - last > 120) {
      last = now; me.score = Math.max(0, Math.min(1e6, m.score | 0)); me.hops = Math.max(0, Math.min(1e5, m.hops | 0));
      return sendTo(other() && other().ws, { t: 'peer', score: me.score, hops: me.hops, combo: Math.min(99, m.combo | 0), city: Math.min(9, m.city | 0), perfect: !!m.perfect });
    }
    if (m.t === 'over' && room.state === 'race' && !me.done) {
      me.done = true; me.score = Math.max(0, Math.min(1e6, m.score | 0)); me.hops = Math.max(0, Math.min(1e5, m.hops | 0));
      sendTo(other() && other().ws, { t: 'peerOver', score: me.score, hops: me.hops });
      if (room.players.length === 2 && room.players.every(p => p.done || !p.ws)) roomResult(room);
      return;
    }
    if (m.t === 'again' && room.state === 'done') {
      me.again = true; sendTo(other() && other().ws, { t: 'peerAgain' });
      if (room.players.length === 2 && room.players.every(p => p.again && p.ws)) roomGo(room);
    }
  });
  ws.on('close', () => {
    if (!room || !me) return;
    me.ws = null; const o = other();
    if (o && o.ws) { sendTo(o.ws, { t: 'left' }); if (room.state === 'race' && o.done) roomResult(room); }
    if (!room.players.some(p => p.ws)) rooms.delete(room.code);
  });
}
attachDuel(server);

migrate().then(() => server.listen(PORT, () => console.log('contest server on', PORT, 'ends', ENDS_AT.toISOString())))
  .catch(e => { console.error('startup failed', e.message); process.exit(1); });
