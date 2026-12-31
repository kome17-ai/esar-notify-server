/* Stolen songs: users report them, an admin removes them from the list, from every video and from Cloudinary. */
const express = require('express');
const crypto = require('crypto');
const admin = require('firebase-admin');
const router = express.Router();

const CLOUD = process.env.CLOUDINARY_CLOUD || 'dtdohzvu';
const KEY = process.env.CLOUDINARY_API_KEY, SECRET = process.env.CLOUDINARY_API_SECRET;
const ADMIN_UIDS = (process.env.ADMIN_UIDS || '').split(',').map(x => x.trim()).filter(Boolean);
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'komesammuel@gmail.com').toLowerCase().split(',').map(x => x.trim());
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const AUDIO = /\.(mp3|m4a|wav|ogg|oga|aac|flac|opus|weba|wma|amr)$/i;
const db = () => admin.database();
const val = async path => (await db().ref(path).once('value')).val() || {};
const fail = (res, status, error) => res.status(status).json({ ok: false, error });

async function isAdmin(user) {
  if (ADMIN_UIDS.includes(user.uid)) return true;
  if (user.email_verified && ADMIN_EMAILS.includes(String(user.email).toLowerCase())) return true;
  return (await db().ref(`esar_users/${user.uid}/isAdmin`).once('value')).val() === true;
}
async function signedIn(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    req.user = await admin.auth().verifyIdToken(h.slice(7), true);
    next();
  } catch (e) { fail(res, 401, 'invalid_token'); }
}
const adminOnly = async (req, res, next) => {
  try { if (await isAdmin(req.user)) return next(); } catch (e) { console.error('[music]', e.message); }
  fail(res, 403, 'admin_only');
};
const safe = fn => (req, res) => fn(req, res).catch(e => { console.error('[music]', e); fail(res, 500, 'server_error'); });

router.get('/admin', signedIn, safe(async (req, res) => res.json({ ok: true, admin: await isAdmin(req.user) })));

const last = new Map();
router.post('/report', signedIn, safe(async (req, res) => {
  const { songId, reason } = req.body || {};
  if (!ID_RE.test(songId || '')) return fail(res, 400, 'bad_song');
  if (Date.now() - (last.get(req.user.uid) || 0) < 10000) return fail(res, 429, 'too_many_requests');
  last.set(req.user.uid, Date.now());
  if (!(await val('songs/' + songId)).url) return fail(res, 404, 'not_found');
  await db().ref(`songReports/${songId}/${req.user.uid}`).set({ reason: String(reason || '').slice(0, 300), time: Date.now() });
  res.json({ ok: true });
}));

router.get('/reports', signedIn, adminOnly, safe(async (req, res) => {
  const [reports, songs] = await Promise.all([val('songReports'), val('songs')]);
  const list = Object.entries(reports).filter(([id]) => songs[id]).map(([id, r]) => ({
    songId: id, title: songs[id].title, artist: songs[id].artist, count: Object.keys(r).length,
    reasons: Object.values(r).map(x => x.reason).filter(Boolean).slice(-5)
  })).sort((a, b) => b.count - a.count);
  res.json({ ok: true, reports: list });
}));

router.post('/dismiss', signedIn, adminOnly, safe(async (req, res) => {
  if (!ID_RE.test(req.body?.songId || '')) return fail(res, 400, 'bad_song');
  await db().ref('songReports/' + req.body.songId).remove();
  res.json({ ok: true });
}));

/* "https://res.cloudinary.com/<cloud>/video/upload/v123/folder/name.mp3" -> "folder/name", only for our own cloud */
function publicId(url) {
  const m = String(url || '').match(new RegExp(`^https://res\\.cloudinary\\.com/${CLOUD}/video/upload/(?:v\\d+/)?([^?#]+)\\.[a-z0-9]+$`, 'i'));
  return m && !m[1].includes(',') ? decodeURIComponent(m[1]) : '';
}
async function destroyFile(id) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHash('sha1').update(`invalidate=true&public_id=${id}&timestamp=${timestamp}${SECRET}`).digest('hex');
  const r = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/video/destroy`, {
    method: 'POST', body: new URLSearchParams({ public_id: id, invalidate: 'true', timestamp: String(timestamp), api_key: KEY, signature })
  });
  const out = await r.json().catch(() => ({}));
  return out.result === 'ok' || out.result === 'not found';
}
/* throws away the edited copies of these videos (the ones with the song inside); the originals stay */
async function destroyEdits(ids) {
  for (let i = 0; i < ids.length; i += 50) {
    const q = new URLSearchParams({ keep_original: 'true', invalidate: 'true' });
    ids.slice(i, i + 50).forEach(id => q.append('public_ids[]', id));
    await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/resources/video/upload?${q}`, {
      method: 'DELETE', headers: { Authorization: 'Basic ' + Buffer.from(KEY + ':' + SECRET).toString('base64') }
    });
  }
}
const thumb = url => url.replace('/video/upload/', '/video/upload/so_0,w_720,c_limit/').replace(/\.[a-z0-9]+$/i, '.jpg');

router.post('/remove', signedIn, adminOnly, safe(async (req, res) => {
  const songId = req.body?.songId;
  if (!ID_RE.test(songId || '')) return fail(res, 400, 'bad_song');
  const [songs, posts] = await Promise.all([val('songs'), val('posts')]);
  const song = songs[songId];
  if (!song) return fail(res, 404, 'not_found');
  const file = publicId(song.url), layer = file && `l_audio:${file.replace(/\//g, ':')}/`;

  /* every video made with the song goes back to the way it was filmed */
  const changes = {}, clips = [];
  let fixed = 0;
  for (const [id, p] of Object.entries(posts)) {
    const used = p.sound?.id === songId || (layer && String(p.videoUrl || p.mediaUrl || '').includes(layer));
    if (!used) continue;
    fixed++;
    const original = publicId(p.originalUrl) ? p.originalUrl : '';
    if (!original) { changes['posts/' + id] = null; continue; }
    clips.push(publicId(original));
    Object.assign(changes, { [`posts/${id}/videoUrl`]: original, [`posts/${id}/mediaUrl`]: original, [`posts/${id}/thumbUrl`]: thumb(original),
      [`posts/${id}/thumbnailUrl`]: thumb(original), [`posts/${id}/sound`]: null, [`posts/${id}/originalUrl`]: null });
  }
  Object.assign(changes, { ['songs/' + songId]: null, ['songUses/' + songId]: null, ['songReports/' + songId]: null });
  if (song.ownerUid && ID_RE.test(song.ownerUid)) {
    changes[`notifications/${song.ownerUid}/${db().ref().push().key}`] = { type: 'song_removed', senderName: 'ESAR', time: Date.now(),
      message: `Your song "${String(song.title).slice(0, 80)}" was removed after a rights report` };
  }
  await db().ref().update(changes);

  /* then the files; only a real audio file that no other song entry points to is deleted */
  let deleted = false;
  const shared = Object.entries(songs).some(([id, x]) => id !== songId && publicId(x.url) === file);
  if (KEY && SECRET) {
    try {
      if (file && !shared && AUDIO.test(song.url)) deleted = await destroyFile(file);
      if (clips.length) await destroyEdits(clips);
    } catch (e) { console.error('[music] cloudinary', e.message); }
  }
  res.json({ ok: true, posts: fixed, file: deleted ? 'deleted' : 'manual', publicId: file });
}));

module.exports = router;
