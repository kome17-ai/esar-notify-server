// ESAR football data (API-Football v3). Mount in your main server file:
//   app.use('/football', require('./football'));
// Render env vars: API_FOOTBALL_KEY (required), ELITE_ONE_ID (after you find it), ELITE_SEASON (optional)
const express = require('express');
const router = express.Router();
const KEY = () => process.env.API_FOOTBALL_KEY || '';
const BASE = 'https://v3.football.api-sports.io';
const DAILY_LIMIT = parseInt(process.env.API_FOOTBALL_DAILY_LIMIT || '95', 10);

function leagues() {
  const l = [
    { id: 39, name: 'Premier League', short: 'EPL', country: 'England' },
    { id: 140, name: 'La Liga', short: 'LAL', country: 'Spain' },
    { id: 135, name: 'Serie A', short: 'SA', country: 'Italy' },
    { id: 78, name: 'Bundesliga', short: 'BUN', country: 'Germany' },
    { id: 61, name: 'Ligue 1', short: 'L1', country: 'France' },
    { id: 2, name: 'Champions League', short: 'UCL', country: 'Europe' }
  ];
  const e = parseInt(process.env.ELITE_ONE_ID || '0', 10);
  if (e) l.push({ id: e, name: 'MTN Elite One', short: 'E1', country: 'Cameroon', season: process.env.ELITE_SEASON ? parseInt(process.env.ELITE_SEASON, 10) : undefined });
  return l;
}
const euSeason = () => { const d = new Date(); return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; };
// Elite One names its season by the year it ends (2026-27 = 2027), so ask the API which season is current (cached 24h).
async function seasonFor(lg) {
  if (lg.season) return lg.season;
  if (lg.short === 'E1') {
    try {
      const j = await api('/leagues?id=' + lg.id + '&current=true', 86400000);
      const s = j.response && j.response[0] && j.response[0].seasons && j.response[0].seasons.find(x => x.current);
      if (s) return s.year;
    } catch (e) {}
  }
  return euSeason();
}

/* ---------- cache + daily quota guard ---------- */
const cache = new Map();           // key -> {t, data}
let day = '', used = 0;
async function api(path, ttlMs) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.t < ttlMs) return hit.data;
  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) { day = today; used = 0; }
  if (!KEY()) throw Object.assign(new Error('no key'), { code: 'no_key' });
  if (used >= DAILY_LIMIT) { if (hit) return hit.data; throw Object.assign(new Error('quota'), { code: 'quota' }); }
  used++;
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(BASE + path, { headers: { 'x-apisports-key': KEY() }, signal: ctrl.signal });
    const j = await r.json();
    if (!r.ok || (j.errors && !Array.isArray(j.errors) && Object.keys(j.errors).length)) throw Object.assign(new Error('upstream ' + JSON.stringify(j.errors || r.status)), { code: 'upstream' });
    cache.set(path, { t: Date.now(), data: j });
    return j;
  } catch (e) { if (hit) return hit.data; throw e; }
  finally { clearTimeout(timer); }
}

/* ---------- normalising ---------- */
const LIVE = new Set(['1H', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT']);
const FIN = new Set(['FT', 'AET', 'PEN']);
function status(s) { if (LIVE.has(s)) return 'LIVE'; if (s === 'HT') return 'HT'; if (FIN.has(s)) return 'FT'; if (s === 'NS' || s === 'TBD') return 'NS'; return s || 'NS'; }
function slim(f) {
  const st = f.fixture.status || {};
  return {
    id: f.fixture.id, time: f.fixture.date, status: status(st.short), minute: st.elapsed || null,
    league: { id: f.league.id, name: f.league.name, logo: f.league.logo, round: f.league.round || '' },
    home: { id: f.teams.home.id, name: f.teams.home.name, logo: f.teams.home.logo, score: f.goals.home },
    away: { id: f.teams.away.id, name: f.teams.away.name, logo: f.teams.away.logo, score: f.goals.away }
  };
}
const wanted = () => new Set(leagues().map(l => l.id));
const ip = req => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
const hits = new Map();
function limited(k, max) { const n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < 60000); a.push(n); hits.set(k, a); return a.length > max; }
setInterval(() => { const n = Date.now(); for (const [k, a] of hits) if (!a.some(t => n - t < 60000)) hits.delete(k); }, 120000).unref();
function fail(res, e) {
  const code = e.code || 'error';
  res.status(code === 'no_key' ? 503 : code === 'quota' ? 429 : 502).json({ ok: false, code, error: code === 'quota' ? 'Daily data limit reached, showing saved data soon' : 'Football data is not available right now' });
}
router.use((req, res, next) => limited('f:' + ip(req), 90) ? res.status(429).json({ ok: false, code: 'rate_limited' }) : next());

router.get('/leagues', (req, res) => res.json({ ok: true, leagues: leagues() }));

router.get('/health', (req, res) => res.json({ ok: true, key: !!KEY(), usedToday: used, limit: DAILY_LIMIT, elite: !!process.env.ELITE_ONE_ID }));

// Matches for a day (default today), only for our leagues. One upstream call per day, cached.
router.get('/matches', async (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : new Date().toISOString().slice(0, 10);
  try {
    const j = await api('/fixtures?date=' + date, date === new Date().toISOString().slice(0, 10) ? 120000 : 900000);
    const w = wanted();
    const list = (j.response || []).filter(f => w.has(f.league.id)).map(slim).sort((a, b) => a.time < b.time ? -1 : 1);
    res.json({ ok: true, date, matches: list });
  } catch (e) { fail(res, e); }
});

// All matches live right now.
router.get('/live', async (req, res) => {
  try {
    const j = await api('/fixtures?live=all', 30000);
    const w = wanted();
    res.json({ ok: true, matches: (j.response || []).filter(f => w.has(f.league.id)).map(slim) });
  } catch (e) { fail(res, e); }
});

// Full match centre: header + events + line-ups + stats.
router.get('/match/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ ok: false, code: 'bad_id' });
  try {
    const j = await api('/fixtures?id=' + id, 30000);
    const f = (j.response || [])[0];
    if (!f) return res.status(404).json({ ok: false, code: 'not_found' });
    const m = slim(f);
    m.venue = f.fixture.venue ? (f.fixture.venue.name || '') : '';
    m.referee = f.fixture.referee || '';
    m.events = (f.events || []).map(e => ({ minute: e.time.elapsed, extra: e.time.extra || 0, team: e.team.id, player: e.player && e.player.name || '', assist: e.assist && e.assist.name || '', type: e.type, detail: e.detail }));
    m.lineups = (f.lineups || []).map(l => ({ team: l.team.id, formation: l.formation || '', coach: l.coach && l.coach.name || '', start: (l.startXI || []).map(p => ({ n: p.player.number, name: p.player.name, pos: p.player.pos, grid: p.player.grid })), subs: (l.substitutes || []).map(p => ({ n: p.player.number, name: p.player.name, pos: p.player.pos })) }));
    m.stats = (f.statistics || []).map(s => ({ team: s.team.id, items: (s.statistics || []).map(i => ({ type: i.type, value: i.value })) }));
    m.hasDetails = m.events.length > 0 || m.lineups.length > 0 || m.stats.length > 0;
    res.json({ ok: true, match: m });
  } catch (e) { fail(res, e); }
});

// League table.
router.get('/standings/:league', async (req, res) => {
  const id = parseInt(req.params.league, 10);
  const lg = leagues().find(l => l.id === id);
  if (!lg) return res.status(404).json({ ok: false, code: 'unknown_league' });
  try {
    const j = await api('/standings?league=' + id + '&season=' + await seasonFor(lg), 3600000);
    const groups = (j.response && j.response[0] && j.response[0].league && j.response[0].league.standings) || [];
    const rows = (groups[0] || []).map(r => ({ rank: r.rank, team: { id: r.team.id, name: r.team.name, logo: r.team.logo }, played: r.all.played, win: r.all.win, draw: r.all.draw, lose: r.all.lose, gf: r.all.goals.for, ga: r.all.goals.against, gd: r.goalsDiff, points: r.points, form: r.form || '' }));
    res.json({ ok: true, league: lg, rows });
  } catch (e) { fail(res, e); }
});

// Upcoming fixtures for one league.
router.get('/fixtures/:league', async (req, res) => {
  const id = parseInt(req.params.league, 10);
  const lg = leagues().find(l => l.id === id);
  if (!lg) return res.status(404).json({ ok: false, code: 'unknown_league' });
  try {
    const j = await api('/fixtures?league=' + id + '&season=' + await seasonFor(lg) + '&next=15', 600000);
    res.json({ ok: true, league: lg, matches: (j.response || []).map(slim) });
  } catch (e) { fail(res, e); }
});

router.core = { api, slim, status };
module.exports = router;
