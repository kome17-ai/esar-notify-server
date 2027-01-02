const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');
const admin = require("firebase-admin");
const express = require("express");
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: "https://jeko-b63b0-default-rtdb.firebaseio.com"
});

const db = admin.database();
const app = express();
require("./livekit.cjs")(app);
app.use((req,res,next)=>{res.set('Access-Control-Allow-Origin','*');res.set('Access-Control-Allow-Headers','Content-Type, Authorization');res.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');if(req.method==='OPTIONS')return res.sendStatus(204);next();});
app.use('/ai', require('./ai'));
app.use('/auth', require('./auth'));
app.use('/football', require('./football'));
app.use('/wa', require('./routes/wa'));
app.use(express.json());
app.use(express.static('public', { extensions: ['html'] }));
app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.send('User-agent: *\nAllow: /\n');
});
app.use('/', require('./routes/otp'));
app.use('/esarpay', require('./routes/esarpay'));
app.use('/marketplace', require('./routes/marketplace'));
app.use('/creator', require('./routes/creator'));
app.use('/promotion', require('./routes/promotion'));
app.use('/currency', require('./routes/currency'));
app.use('/music', require('./routes/music'));
app.use('/store', require('./routes/store'));
app.use('/privacy', require('./routes/privacy'));
app.use('/jobs', require('./routes/jobs'));
app.use('/finder', require('./routes/finder'));
app.use('/lang', require('./routes/lang'));
const SITE_STYLE = `
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:'Inter',-apple-system,sans-serif; background:#0b0f0d; color:#eaf5ef; line-height:1.6; }
  a { text-decoration:none; color:inherit; }
  img { max-width:100%; display:block; }
  nav { position:sticky; top:0; z-index:100; display:flex; align-items:center; justify-content:space-between;
        padding:18px 6%; background:rgba(11,15,13,0.92); backdrop-filter:blur(10px); border-bottom:1px solid #1c2620; }
  .logo { font-size:22px; font-weight:800; color:#25D366; }
  .nav-links { display:flex; gap:22px; flex-wrap:wrap; }
  .nav-links a { font-size:14px; font-weight:600; color:#b7c9bf; }
  .nav-links a:hover { color:#25D366; }
  .legal-body { max-width:720px; margin:0 auto; padding:60px 6% 100px; }
  .legal-body h1 { font-size:34px; font-weight:800; margin-bottom:8px; }
  .legal-body .updated { color:#6b8a76; font-size:13px; margin-bottom:36px; }
  .legal-body h2 { font-size:20px; font-weight:700; margin:32px 0 12px; color:#25D366; }
  .legal-body p, .legal-body li { color:#c3d4ca; font-size:15px; margin-bottom:8px; }
  .legal-body ul { padding-left:20px; margin-bottom:16px; }
  .legal-body strong { color:#eaf5ef; }
  footer { padding:50px 6% 30px; text-align:center; border-top:1px solid #1c2620; color:#6b8a76; font-size:13px; }
  footer a { color:#a9beb2; margin:0 10px; }
`;

const NAV = `
<nav>
  <a href="/" class="logo">ESAR</a>
  <div class="nav-links">
    <a href="/#chat">Chat</a>
    <a href="/#video">EsarVid</a>
    <a href="/#rides">Rides</a>
    <a href="/#jobs">Jobs</a>
    <a href="/#marketplace">Marketplace</a>
    <a href="/#latest">Latest</a>
  </div>
</nav>`;

const FOOTER = `
<footer>
  <div><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="mailto:komesammuel@gmail.com">Contact</a></div>
  <p style="margin-top:14px">© ${new Date().getFullYear()} ESAR. All rights reserved.</p>
</footer>`;


const ADMIN_KEY = process.env.ADMIN_KEY || "changeme123";

app.get('/api/ad', async (req, res) => {
  try {
    const snap = await db.ref('siteAd').once('value');
    res.json(snap.val() || { active: false });
  } catch (e) {
    res.json({ active: false });
  }
});

app.post('/api/ad', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const ad = {
    active: !!req.body.active,
    imageUrl: req.body.imageUrl || '',
    videoUrl: req.body.videoUrl || '',
    linkUrl: req.body.linkUrl || '#',
    headline: req.body.headline || '',
    description: req.body.description || ''
  };
  try {
    await db.ref('siteAd').set(ad);
    res.json({ ok: true, ad });
  } catch (e) {
    res.status(500).json({ error: 'failed to save ad' });
  }
});
require('./push')(admin, db, app);

const PORT = process.env.PORT || 3000;
const notifier = require('./notifier'); app.use('/notifier', notifier.router); notifier.start();
app.listen(PORT, () => console.log("Server listening on port " + PORT));
