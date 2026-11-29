// services/redeem.js — customer redeems a BC Topup code on OUR site → diamonds go to the UID they type.
// Render → Environment:
//   BCTOPUP_REDEEM_URL   the supplier's redeem endpoint (from the supplier's API doc). EMPTY = redeem is OFF and nothing is consumed.
//   (uses the same BCTOPUP_API_KEY, PUBLIC_URL, BCTOPUP_CALLBACK_SECRET as bctopup.js)
// Safety: a code can be claimed only ONCE (unique DB index). Unknown/timeout answers are never retried automatically.
const mongoose = require('mongoose');
const { Order } = require('../models');

const schema = new mongoose.Schema({
  codeKey: { type: String, unique: true, required: true },
  customerId: String,
  uid: String,
  orderId: String,
  state: { type: String, default: 'sending' }, // sending | success | used | processing
  message: String,
  createdAt: { type: Date, default: Date.now }
});
const Redeem = mongoose.models.Redeem || mongoose.model('Redeem', schema);

const env = (k) => String(process.env[k] || '').trim();
const norm = (s) => String(s || '').toUpperCase().replace(/\s+/g, ' ').trim();
const key = (s) => norm(s).replace(/[\s-]/g, '');
const TIMEOUT_MS = 25000;

function callbackUrl() {
  const base = (env('PUBLIC_URL') || env('RENDER_EXTERNAL_URL')).replace(/\/+$/, '');
  const s = env('BCTOPUP_CALLBACK_SECRET');
  return base && s ? base + '/api/bctopup/callback?s=' + encodeURIComponent(s) : '';
}

// Is this code one the customer really bought on our site?
async function ownedCode(customerId, code) {
  const k = key(code);
  if (k.length < 12) return null;
  const orders = await Order.find({ customerId, status: 'Completed', deliveredCode: { $exists: true, $ne: '' } })
    .sort({ createdAt: -1 }).limit(300).lean();
  for (const o of orders) {
    const lines = String(o.deliveredCode || '').split('\n');
    if (lines.some((l) => key(l) === k)) return o;
  }
  return null;
}

async function redeem(customerId, rawCode, rawUid) {
  if (!env('BCTOPUP_REDEEM_URL') || !env('BCTOPUP_API_KEY')) return { status: 503, error: 'রিডিম সিস্টেম এখনো চালু হয়নি।' };
  const uid = String(rawUid || '').trim();
  if (!/^\d{6,14}$/.test(uid)) return { status: 400, error: 'সঠিক Free Fire UID দিন (শুধু সংখ্যা)।' };
  const code = norm(rawCode);
  if (key(code).length < 12 || code.length > 80) return { status: 400, error: 'সঠিক রিডিম কোড দিন।' };

  const order = await ownedCode(customerId, code);
  if (!order) return { status: 404, error: 'এই কোডটি আপনার অ্যাকাউন্টের কেনা কোডের মধ্যে পাওয়া যায়নি।' };

  // Claim once. Second try on the same code hits the unique index.
  let claim;
  try { claim = await Redeem.create({ codeKey: key(code), customerId, uid, orderId: String(order._id) }); }
  catch (e) {
    if (e && e.code === 11000) return { status: 409, error: 'এই কোড আগেই ব্যবহার হয়েছে বা প্রসেস হচ্ছে।' };
    throw e;
  }

  let data = null, httpStatus = 0, netErr = '';
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(env('BCTOPUP_REDEEM_URL'), {
        method: 'POST',
        headers: { 'X-API-Key': env('BCTOPUP_API_KEY'), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code, playerid: uid, orderid: String(claim._id), url: callbackUrl() }),
        signal: ctl.signal
      });
      httpStatus = r.status;
      data = await r.json().catch(() => null);
    } finally { clearTimeout(timer); }
  } catch (e) { netErr = e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || e).slice(0, 100); }

  const status = data && String(data.status || '').toLowerCase();
  const msg = String((data && data.message) || netErr || ('HTTP ' + httpStatus)).slice(0, 200);

  if (status === 'success') {
    await Redeem.updateOne({ _id: claim._id }, { $set: { state: 'success', message: msg } });
    return { status: 200, ok: true, message: 'সফল! ' + uid + ' UID-তে ডায়মন্ড পাঠানো হয়েছে।' };
  }
  if (status === 'failed' || (!netErr && httpStatus >= 400 && httpStatus < 500)) {
    // code already used / invalid → keep it locked. Otherwise (bad key, etc.) free it so the customer can retry.
    if (/used|redeem|already|invalid|expired/i.test(msg)) {
      await Redeem.updateOne({ _id: claim._id }, { $set: { state: 'used', message: msg } });
      return { status: 400, error: 'কোডটি ভুল বা আগেই ব্যবহার করা হয়েছে।' };
    }
    await Redeem.deleteOne({ _id: claim._id });
    console.error('[redeem] refused:', msg);
    return { status: 502, error: 'এখন রিডিম করা যাচ্ছে না। একটু পরে আবার চেষ্টা করুন।' };
  }
  // timeout / unknown answer → NEVER resend; admin checks supplier dashboard
  await Redeem.updateOne({ _id: claim._id }, { $set: { state: 'processing', message: msg } });
  console.error('[redeem] PROCESSING — check supplier dashboard:', String(claim._id), msg);
  return { status: 202, ok: true, pending: true, message: 'রিকোয়েস্ট পাঠানো হয়েছে, ডায়মন্ড আসতে কিছুক্ষণ লাগতে পারে। না আসলে সাপোর্টে জানান।' };
}

module.exports = { redeem };
