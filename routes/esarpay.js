// routes/esarpay.js
// Mount this in server.js with: app.use('/esarpay', require('./routes/esarpay'));
//
// Core rule: the phone NEVER writes balance directly to Firebase.
// Every balance change goes through here, using the Firebase Admin SDK,
// which the phone has no access to. This is what makes the ledger trustworthy.

const express = require('express');
const router = express.Router();
const admin = require('firebase-admin');

function db() { return admin.database(); }

const MAX_AMOUNT = 100000000;
const round2 = n => Math.round(n * 100) / 100;

// Returns a positive number with at most 2 decimals, or 0 when the value is not acceptable.
// A text such as "500" is converted to a number so it can never be glued onto a balance.
function amountOf(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = round2(Number(value));
  return Number.isFinite(n) && n > 0 && n <= MAX_AMOUNT ? n : 0;
}

const validUid = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

// Takes money from a balance. Returns false when there is not enough.
async function takeMoney(ref, amount) {
  let enough = false;
  const result = await ref.transaction(current => {
    enough = false;
    if (current === null) return current; // not read from the database yet
    const balance = Number(current) || 0;
    if (balance < amount) return;
    enough = true;
    return round2(balance - amount);
  });
  return result.committed && enough;
}

const addMoney = (ref, amount) => ref.transaction(current => round2((Number(current) || 0) + amount));

// Verifies the request actually came from a signed-in ESAR user.
// The app must send: Authorization: Bearer <Firebase ID token>
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'missing auth token' });
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.uid = decoded.uid;
    next();
  } catch (e) {
    res.status(401).json({ error: 'invalid auth token' });
  }
}

// GET /esarpay/balance — server-authoritative balance read
router.get('/balance', requireAuth, async (req, res) => {
  const snap = await db().ref(`/users/${req.uid}/esarPay/balance`).once('value');
  res.json({ balance: snap.val() || 0 });
});

// POST /esarpay/deposit/initiate  { amount, currency }
// Creates a pending deposit record and returns a placeholder payment reference.
// Once you're signed up with Flutterwave, this is where you call their
// "initialize payment" API and return their real checkout link/reference
// instead of the placeholder below.
router.post('/deposit/initiate', requireAuth, async (req, res) => {
  const { currency } = req.body;
  const amount = amountOf(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'invalid amount' });

  const ref = db().ref(`/users/${req.uid}/esarPay/transactions`).push();
  const txn = {
    id: ref.key,
    type: 'deposit',
    amount,
    currency: currency || 'NGN',
    status: 'pending',
    time: Date.now(),
    // processorReference: filled in once Flutterwave integration is wired
  };
  await ref.set(txn);

  res.json({
    ok: true,
    transactionId: ref.key,
    // Placeholder — replace with the real Flutterwave checkout URL once wired
    checkoutUrl: null,
    note: 'Deposit recorded as pending.'
  });
});

// POST /esarpay/webhook/flutterwave
// Flutterwave calls THIS endpoint (not your app) when a payment succeeds.
// This is the only place a deposit is ever marked "completed" and credited —
// never trust a "success" claim coming from the phone itself.
router.post('/webhook/flutterwave', async (req, res) => {
const secretHash = process.env.FLUTTERWAVE_SECRET_HASH;
if (!secretHash) return res.status(503).json({error:'Payment verification is not configured'});
const received = req.headers['verif-hash'];
if (!received || received !== secretHash) return res.status(401).json({error:'Invalid payment signature'});
return res.status(503).json({error:'Provider transaction verification is not implemented; no balance was credited'});
});
// POST /esarpay/withdraw/initiate  { amount, methodId }
router.post('/withdraw/initiate', requireAuth, async (req, res) => {
  /* set APP_PIN_ONLY=1 in Render once everyone has the app that asks for the PIN */
  if (process.env.APP_PIN_ONLY === '1') return res.status(403).json({ error: 'update_required' });
  const methodId = String(req.body.methodId || '').slice(0, 128);
  const amount = amountOf(req.body.amount);
  if (!amount) return res.status(400).json({ error: 'invalid amount' });

  const balanceRef = db().ref(`/users/${req.uid}/esarPay/balance`);
  if (!(await takeMoney(balanceRef, amount))) {
    return res.status(400).json({ error: 'insufficient balance' });
  }

  const ref = db().ref(`/users/${req.uid}/esarPay/transactions`).push();
  await ref.set({
    id: ref.key,
    type: 'withdrawal',
    amount,
    methodId,
    status: 'pending', // becomes "completed" once Flutterwave payout API confirms
    time: Date.now()
  });

  /* the list the owner pays from; phones cannot write here */
  await db().ref(`/withdrawals/${ref.key}`).set({ uid: req.uid, amount, status: 'pending', txn: ref.key, time: Date.now() });

  res.json({ ok: true, transactionId: ref.key });
});

// POST /esarpay/send  { toUid, amount, note }
// Atomic transfer — both balances update together via Firebase transactions,
// so money can never be "lost" or duplicated between two users.
router.post('/send', requireAuth, async (req, res) => {
  /* set APP_PIN_ONLY=1 in Render once everyone has the app that asks for the PIN */
  if (process.env.APP_PIN_ONLY === '1') return res.status(403).json({ error: 'update_required' });
  const { toUid } = req.body;
  const note = String(req.body.note || '').slice(0, 200);
  const amount = amountOf(req.body.amount);
  if (!validUid(toUid) || !amount) return res.status(400).json({ error: 'invalid request' });
  if (toUid === req.uid) return res.status(400).json({ error: 'cannot send to yourself' });
  if (!(await db().ref(`/users/${toUid}`).once('value')).exists()) {
    return res.status(404).json({ error: 'user not found' });
  }

  const failed = await moveMoney(req.uid, toUid, amount, note);
  if (failed === 'insufficient_balance') return res.status(400).json({ error: 'insufficient balance' });
  if (failed) return res.status(500).json({ error: 'send failed' });
  res.json({ ok: true });
});

/* also used by the website's PIN protected send; returns '' when the money moved */
async function moveMoney(fromUid, toUid, amount, note) {
  const senderRef = db().ref(`/users/${fromUid}/esarPay/balance`);
  if (!(await takeMoney(senderRef, amount))) {
    return 'insufficient_balance';
  }

  try {
    await addMoney(db().ref(`/users/${toUid}/esarPay/balance`), amount);
  } catch (e) {
    console.error('Send failed, returning money:', fromUid, toUid, amount, e.message);
    await addMoney(senderRef, amount);
    return 'send_failed';
  }

  const senderTxn = db().ref(`/users/${fromUid}/esarPay/transactions`).push();
  await senderTxn.set({ id: senderTxn.key, type: 'send', toUid, amount, note: note || '', status: 'completed', time: Date.now() });

  const receiverTxn = db().ref(`/users/${toUid}/esarPay/transactions`).push();
  await receiverTxn.set({ id: receiverTxn.key, type: 'receive', fromUid, amount, note: note || '', status: 'completed', time: Date.now() });

  return '';
}
router.moveMoney = moveMoney;

// GET /esarpay/transactions
router.get('/transactions', requireAuth, async (req, res) => {
  const snap = await db().ref(`/users/${req.uid}/esarPay/transactions`).limitToLast(100).once('value');
  const list = [];
  snap.forEach(child => list.push(child.val()));
  list.reverse();
  res.json({ transactions: list });
});

// POST /esarpay/request  { toUid, amount, reason }
// Just creates a notification for the other user — never touches balance.
router.post('/request', requireAuth, async (req, res) => {
  const { toUid } = req.body;
  const reason = String(req.body.reason || '').slice(0, 200);
  const amount = amountOf(req.body.amount);
  if (!validUid(toUid) || !amount) return res.status(400).json({ error: 'invalid request' });

  const requesterSnap = await db().ref(`/users/${req.uid}/fullName`).once('value');
  const ref = db().ref(`/notifications/${toUid}`).push();
  await ref.set({
    type: 'payment_request',
    senderName: requesterSnap.val() || 'An ESAR user',
    message: `requested ${amount} from you${reason ? ' for ' + reason : ''}`,
    fromUid: req.uid,
    amount,
    time: Date.now()
  });

  res.json({ ok: true });
});

module.exports = router;
