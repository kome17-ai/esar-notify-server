// ESAR match alerts + prediction scoring.
// Mount in server.js:   const notifier = require('./notifier'); app.use('/notifier', notifier.router); notifier.start();
// Env (Render): FIREBASE_SERVICE_ACCOUNT (already set), FIREBASE_DATABASE_URL (required),
//               NOTIFY_POLL_SEC (default 120), PREDICT_POINTS (default 3)
const express = require('express');
const router = express.Router();
const POLL_MS = Math.max(30, parseInt(process.env.NOTIFY_POLL_SEC || '120', 10)) * 1000;
const POINTS = parseInt(process.env.PREDICT_POINTS || '3', 10);
const GONE = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO', 'SUSP']);

let deps = null, timer = null, busy = false;
const info = { running: false, lastTick: 0, watching: 0, active: 0, sent: 0, lastError: '' };
const sched = new Map();   // matchId -> { ko: ms, st }
const states = new Map();  // matchId -> notif state (mirrors RTDB matchNotifState/{id})
const names = new Map();   // uid -> display name
let weekSet = '';

/* ---------- dependencies (real ones are built lazily; tests inject fakes) ---------- */
function realDeps() {
  const admin = require('firebase-admin');
  const url = process.env.FIREBASE_DATABASE_URL;
  if (!url) throw new Error('FIREBASE_DATABASE_URL is not set');
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)), databaseURL: url });
  }
  const app = admin.app();
  let db;
  try { db = require('firebase-admin/database').getDatabaseWithUrl(url, app); } catch (e) { db = admin.database(); }
  const store = {
    get: async p => (await db.ref(p).once('value')).val(),
    set: (p, v) => db.ref(p).set(v),
    update: (p, v) => db.ref(p).update(v),
    remove: p => db.ref(p).remove(),
    keys: async p => {
      const tok = (await app.options.credential.getAccessToken()).access_token;
      const r = await fetch(url.replace(/\/$/, '') + '/' + p + '.json?shallow=true&access_token=' + tok);
      const j = await r.json();
      return j && typeof j === 'object' && !j.error ? Object.keys(j) : [];
    }
  };
  const m = admin.messaging();
  const messaging = { send: msg => (m.sendEachForMulticast ? m.sendEachForMulticast(msg) : m.sendMulticast(msg)) };
  return { store, messaging, core: require('./football').core };
}
const D = () => deps || (deps = realDeps());

/* ---------- helpers ---------- */
// ISO week in Cameroon time (UTC+1) -> "2026-W49"
function weekKey(date) {
  const t = new Date(date.getTime() + 3600000);
  const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) + 3);
  const y = d.getUTCFullYear(), jan4 = new Date(Date.UTC(y, 0, 4));
  const wk = 1 + Math.round(((d - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return y + '-W' + String(wk).padStart(2, '0');
}
async function ensureWeek(store) {
  const w = weekKey(new Date());
  if (w !== weekSet) { await store.set('leaderboardMeta/week', w); weekSet = w; }
}
async function displayName(store, uid) {
  if (names.has(uid)) return names.get(uid);
  const u = (await store.get('users/' + uid)) || {};
  const n = u.username || u.name || u.fullName || 'Fan';
  names.set(uid, n); return n;
}

/* ---------- sending ---------- */
async function notify(uids, title, body, matchId) {
  const { store, messaging } = D();
  uids = [...new Set(uids)];
  if (!uids.length) return;
  const rows = await Promise.all(uids.map(async uid => ({ uid, tok: await store.get('users/' + uid + '/fcmToken') })));
  const list = rows.filter(r => typeof r.tok === 'string' && r.tok.length > 20);
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    try {
      const res = await messaging.send({
        tokens: chunk.map(r => r.tok),
        notification: { title, body },
        data: { type: 'match', match_id: String(matchId) },
        android: { priority: 'high', notification: { tag: 'match_' + matchId } }
      });
      info.sent += res.successCount || 0;
      (res.responses || []).forEach((r, k) => {
        const c = r.error && r.error.code;
        if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token')
          store.remove('users/' + chunk[k].uid + '/fcmToken').catch(() => {});
      });
    } catch (e) { info.lastError = 'send: ' + e.message; }
  }
}

/* ---------- scoring ---------- */
async function bump(store, path, uid, ok, pts) {
  const cur = (await store.get(path)) || {};
  await store.set(path, {
    uid, name: cur.name || await displayName(store, uid),
    points: (cur.points || 0) + pts, correct: (cur.correct || 0) + (ok ? 1 : 0), played: (cur.played || 0) + 1
  });
}
async function scorePredictions(f) {
  const { store } = D();
  const id = f.fixture.id;
  if (await store.get('matchScored/' + id)) return [];
  const ft = f.score && f.score.fulltime && f.score.fulltime.home != null ? f.score.fulltime : { home: f.goals.home, away: f.goals.away };
  const result = ft.home > ft.away ? 'home' : ft.home < ft.away ? 'away' : 'draw';
  const ko = new Date(f.fixture.date).getTime();
  const wk = weekKey(new Date(ko));
  const preds = (await store.get('predictions/' + id)) || {};
  const uids = Object.keys(preds);
  for (const uid of uids) {
    const p = preds[uid];
    if (!p || !['home', 'draw', 'away'].includes(p.pick)) continue;
    const late = typeof p.ts === 'number' && p.ts > ko + 60000;   // written after kick-off -> void
    const ok = !late && p.pick === result, pts = ok ? POINTS : 0;
    await store.update('predictions/' + id + '/' + uid, { result, points: pts, correct: ok, late, scored: true });
    if (late) continue;
    await bump(store, 'leaderboard/' + wk + '/' + uid, uid, ok, pts);
    await bump(store, 'leaderboard/all/' + uid, uid, ok, pts);
  }
  await store.set('matchScored/' + id, { at: Date.now(), result, home: ft.home, away: ft.away, count: uids.length });
  return uids;
}

/* ---------- one match ---------- */
async function processMatch(f) {
  const { store, core } = D();
  const id = String(f.fixture.id);
  const m = core.slim(f), ev = f.events || [];
  const hs = m.home.score || 0, as = m.away.score || 0;
  let s = states.get(id) || await store.get('matchNotifState/' + id);
  const first = !s;
  if (!s) s = { st: m.status, n: ev.length, hs, as };          // first sight: baseline, never replay old events
  const followers = Object.keys((await store.get('matchFollows/' + id)) || {});
  const line = m.home.name + ' ' + hs + '-' + as + ' ' + m.away.name;

  if (!first) {
    if (s.st === 'NS' && (m.status === 'LIVE' || m.status === 'HT' || m.status === 'FT'))
      await notify(followers, '⏱ Kick-off!', m.home.name + ' vs ' + m.away.name + ' · ' + m.league.name, id);
    for (let i = s.n; i < ev.length; i++) {
      const e = ev[i];
      const min = e.time.elapsed + (e.time.extra ? '+' + e.time.extra : '') + "'";
      const who = e.player && e.player.name || '';
      if (e.type === 'Goal' && e.detail !== 'Missed Penalty') {
        const tag = e.detail === 'Own Goal' ? ' (OG)' : e.detail === 'Penalty' ? ' (pen)' : '';
        const as_ = e.assist && e.assist.name ? ' · assist ' + e.assist.name : '';
        await notify(followers, '⚽ GOAL! ' + line, min + ' ' + who + tag + as_ + ' · ' + e.team.name, id);
      } else if (e.type === 'Card' && /Red/.test(e.detail || '')) {
        await notify(followers, '🟥 Red card · ' + m.home.name + ' vs ' + m.away.name, min + ' ' + who + ' (' + e.team.name + ')', id);
      }
    }
    if (m.status === 'HT' && s.st !== 'HT') await notify(followers, '⏸ Half-time', line, id);
  }
  s = { st: m.status, n: ev.length, hs, as };
  states.set(id, s);

  if (m.status === 'FT') {
    const preds = await scorePredictions(f);
    if (!first || preds.length || followers.length) await notify([...followers, ...preds], '🏁 Full-time', line + (preds.length ? ' · see how your prediction did' : ''), id);
    s.done = true;
    await store.set('matchDone/' + id, Date.now());
    states.delete(id); sched.delete(id);
    await store.remove('matchNotifState/' + id);
    return;
  }
  await store.set('matchNotifState/' + id, s);
}

/* ---------- loop ---------- */
async function tick() {
  if (busy) return; busy = true;
  try {
    const { store, core } = D();
    await ensureWeek(store);
    const [fol, pre, done] = await Promise.all([store.keys('matchFollows'), store.keys('predictions'), store.keys('matchDone')]);
    const doneSet = new Set(done);
    const ids = [...new Set([...fol, ...pre])].filter(x => /^\d+$/.test(x) && !doneSet.has(x));
    info.watching = ids.length;
    // 1) learn kick-off times of matches we have not seen yet (one call per 20 matches)
    const fresh = ids.filter(x => !sched.has(x));
    for (let i = 0; i < fresh.length; i += 20) {
      const part = fresh.slice(i, i + 20);
      const j = await core.api('/fixtures?ids=' + part.join('-'), 600000);
      for (const f of (j.response || [])) {
        const id = String(f.fixture.id), st = f.fixture.status && f.fixture.status.short;
        if (GONE.has(st)) { await store.set('matchDone/' + id, Date.now()); continue; }
        sched.set(id, { ko: new Date(f.fixture.date).getTime() });
        if (!states.has(id) && !(await store.get('matchNotifState/' + id))) {
          const m = core.slim(f);
          const s = { st: m.status, n: (f.events || []).length, hs: m.home.score || 0, as: m.away.score || 0 };
          states.set(id, s); await store.set('matchNotifState/' + id, s);
        }
      }
    }
    // 2) poll only matches that are (about to be) in play
    const now = Date.now();
    const act = ids.filter(x => { const c = sched.get(x); return c && now >= c.ko - 600000 && now <= c.ko + 4 * 3600000; });
    info.active = act.length;
    for (let i = 0; i < act.length; i += 20) {
      const part = act.slice(i, i + 20);
      const j = await core.api('/fixtures?ids=' + part.join('-'), POLL_MS - 5000);
      for (const f of (j.response || [])) {
        const st = f.fixture.status && f.fixture.status.short;
        if (GONE.has(st)) { await store.set('matchDone/' + f.fixture.id, Date.now()); sched.delete(String(f.fixture.id)); continue; }
        try { await processMatch(f); } catch (e) { info.lastError = 'match ' + f.fixture.id + ': ' + e.message; }
      }
    }
    // 3) matches long past kick-off that never finished (data gaps): stop watching after 12h
    for (const [id, c] of sched) if (now > c.ko + 12 * 3600000) { sched.delete(id); states.delete(id); await store.set('matchDone/' + id, now); }
    info.lastError = info.lastError.startsWith('match ') || info.lastError.startsWith('send') ? info.lastError : '';
  } catch (e) { info.lastError = e.message || String(e); console.error('[notifier]', info.lastError); }
  finally { info.lastTick = Date.now(); busy = false; }
}

function start() {
  if (timer) return;
  info.running = true;
  timer = setInterval(tick, POLL_MS); timer.unref && timer.unref();
  setTimeout(tick, 5000).unref && 0;
}
router.get('/status', (req, res) => res.json({ ok: true, ...info, week: weekSet, pollSec: POLL_MS / 1000 }));
module.exports = { router, start, tick, weekKey, _inject: d => { deps = d; sched.clear(); states.clear(); names.clear(); weekSet = ''; info.sent = 0; } };
