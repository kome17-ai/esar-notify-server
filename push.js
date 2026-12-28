// Sends a push for every new item under /notifications, to the phone app and to browsers.
// Env (Render): WEB_PUSH_KEY = the public "Web Push certificate" key from
// Firebase console > Project settings > Cloud Messaging.
const DAY = 24 * 3600 * 1000;

const small = url => typeof url !== 'string' || !url.startsWith('https://') ? ''
  : url.includes('res.cloudinary.com') ? url.replace('/upload/', '/upload/c_fill,g_face,w_192,h_192,r_max,f_png/') : url;

const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

function preview(m) {
  if (m.type === 'image') return 'Photo';
  if (m.type === 'video') return 'Video';
  if (m.type === 'voice') {
    const s = Math.floor((Number(m.duration) || 0) / 1000);
    return 'Voice message' + (s ? ` (${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')})` : '') + ' - tap to listen';
  }
  return m.text || '';
}

module.exports = (admin, db, app) => {
  app.get('/push/key', (req, res) => res.json({ key: process.env.WEB_PUSH_KEY || '' }));

  const read = async path => (await db.ref(path).get()).val();

  async function build(uid, key, n) {
    const type = n.type || 'general';
    const sender = n.senderId || n.fromUid || n.callerId || '';
    const user = sender ? (await read('users/' + sender)) || {} : {};
    const name = user.fullname || user.fullName || user.name || user.username || n.senderName || 'ESAR';
    let body = n.message || 'You have a new notification';
    let image = '';

    if ((type === 'conversation' || type === 'message') && n.conversationId) {
      const last = await db.ref('messages/' + n.conversationId).orderByChild('time').limitToLast(5).get();
      let text = '';
      last.forEach(c => { const m = c.val(); if (m.senderId === sender) text = preview(m); });
      body = text || n.preview || body;
    } else if (n.postId) {
      const post = (await read('posts/' + n.postId)) || {};
      image = post.thumbUrl || post.thumbnailUrl || (post.mediaType === 'image' ? post.mediaUrl : '') || '';
    }

    const data = { title: clip(name, 100), body: clip(body, 240), type: String(type), notificationId: String(key) };
    for (const f of ['conversationId', 'postId', 'callId', 'callerId', 'callerName']) if (n[f]) data[f] = String(n[f]);
    if (sender) data.senderId = String(sender);
    const icon = small(user.photoUrl || user.profilePhoto || user.profileImage || n.senderPhoto);
    if (icon) data.icon = icon;
    if (typeof image === 'string' && image.startsWith('https://')) data.image = image;
    return data;
  }

  async function send(uid, path, token, data) {
    const call = /_call$/.test(data.type);
    try {
      await admin.messaging().send({
        token, data,
        android: { priority: 'high', ttl: call ? 45000 : 7 * DAY },
        webpush: { headers: { Urgency: 'high', TTL: call ? '45' : '604800' } }
      });
    } catch (e) {
      console.error('[push]', uid, e.code || e.message);
      if (e.code === 'messaging/registration-token-not-registered') await db.ref(path).remove();
    }
  }

  async function handle(uid, snap) {
    const n = snap.val();
    if (!n || n.sent === true) return;
    const when = Number(n.time || n.timestamp) || 0;
    // after a restart, do not flood people with old news
    if (!when || Date.now() - when < DAY) {
      const [phone, web] = await Promise.all([read(`users/${uid}/fcmToken`), read(`users/${uid}/webTokens`)]);
      const targets = [];
      if (phone) targets.push([`users/${uid}/fcmToken`, phone]);
      for (const [k, t] of Object.entries(web || {})) if (typeof t === 'string') targets.push([`users/${uid}/webTokens/${k}`, t]);
      if (targets.length) {
        const data = await build(uid, snap.key, n);
        await Promise.all(targets.map(([path, token]) => send(uid, path, token, data)));
      }
    }
    await snap.ref.child('sent').set(true);
  }

  db.ref('notifications').on('child_added', parent => {
    parent.ref.on('child_added', snap => {
      handle(parent.key, snap).catch(e => console.error('[push] failed', e.message));
    }, e => console.error('[push] listener', e.message));
  }, e => console.error('[push] listener', e.message));
};
