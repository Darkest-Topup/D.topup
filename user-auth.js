'use strict';

// User registration, email login, Google Identity Services login and session API.
// This module is intentionally separate so the existing Admin Panel code stays intact.
const crypto = require('crypto');
const mongoose = require('mongoose');
const { OAuth2Client } = require('google-auth-library');

const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || '').trim();
const COOKIE_NAME = 'ffx_customer';
const SESSION_DAYS = 7;
const sessionSecret = String(
  process.env.FFX_SESSION_SECRET || process.env.GOOGLE_CLIENT_SECRET ||
  process.env.FFX_PASS || process.env.MONGODB_URI || ''
);
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID || undefined);

const UserSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, trim: true, lowercase: true, unique: true, index: true },
  passwordHash: { type: String, default: null },
  googleSub: { type: String, default: null, index: true },
  balance: { type: Number, default: 0, min: 0 },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const User = mongoose.models.FFXCustomer || mongoose.model('FFXCustomer', UserSchema);

let connectPromise = null;
async function connectDb() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (!uri) throw new Error('Render Environment-এ MONGODB_URI সেট করা নেই');
  if (mongoose.connection.readyState === 1) return;
  if (!connectPromise) {
    connectPromise = mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 })
      .then(() => undefined)
      .catch((err) => { connectPromise = null; throw err; });
  }
  await connectPromise;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function cookieOptions(req, maxAge) {
  const secure = process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https';
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
function signSession(userId) {
  if (!sessionSecret) throw new Error('FFX_SESSION_SECRET সেট করা নেই');
  const payload = Buffer.from(JSON.stringify({ uid: String(userId), exp: Date.now() + SESSION_DAYS * 86400000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function readSession(req) {
  if (!sessionSecret) return null;
  const token = parseCookies(req)[COOKIE_NAME] || '';
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', sessionSecret).update(parts[0]).digest();
  let actual;
  try { actual = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!p.uid || !Number.isFinite(p.exp) || p.exp < Date.now()) return null;
    return p.uid;
  } catch { return null; }
}
function setSession(req, res, userId) {
  const token = signSession(userId);
  const secure = process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure ? '; Secure' : ''}`);
}
function publicUser(user) {
  return {
    id: String(user._id), name: user.name, email: user.email,
    balance: Number(user.balance) || 0, createdAt: user.createdAt
  };
}
function cleanEmail(v) { return String(v || '').trim().toLowerCase(); }
function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254; }
function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(String(password), salt, 64, (err, key) => {
      if (err) return reject(err);
      resolve('scrypt$' + salt + '$' + key.toString('hex'));
    });
  });
}
function verifyPassword(password, stored) {
  return new Promise((resolve, reject) => {
    const p = String(stored || '').split('$');
    if (p.length !== 3 || p[0] !== 'scrypt') return resolve(false);
    crypto.scrypt(String(password), p[1], 64, (err, key) => {
      if (err) return reject(err);
      const old = Buffer.from(p[2], 'hex');
      resolve(old.length === key.length && crypto.timingSafeEqual(old, key));
    });
  });
}
async function readJson(req, maxBytes = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error('অনুরোধের ডাটা অনেক বড়')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('অনুরোধের ডাটা সঠিক JSON নয়')); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res, pathname) {
  try {
    if (req.method === 'GET' && pathname === '/api/auth/config') {
      return sendJson(res, 200, { googleClientId: GOOGLE_CLIENT_ID });
    }
    await connectDb();

    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const id = readSession(req);
      if (!id) return sendJson(res, 200, { user: null });
      const user = await User.findById(id).lean();
      if (!user) return sendJson(res, 200, { user: null });
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      res.setHeader('Set-Cookie', cookieOptions(req, 0));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJson(req);
      const name = String(body.name || '').trim();
      const email = cleanEmail(body.email);
      const password = String(body.password || '');
      if (name.length < 2 || name.length > 80) return sendJson(res, 400, { error: 'নাম ২ থেকে ৮০ অক্ষরের মধ্যে দিন' });
      if (!validEmail(email)) return sendJson(res, 400, { error: 'সঠিক Email দিন' });
      if (password.length < 8 || password.length > 128) return sendJson(res, 400, { error: 'পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের হতে হবে' });
      if (await User.exists({ email })) return sendJson(res, 409, { error: 'এই Email দিয়ে আগে অ্যাকাউন্ট খোলা হয়েছে' });
      const user = await User.create({ name, email, passwordHash: await hashPassword(password), balance: 0 });
      setSession(req, res, user._id);
      return sendJson(res, 201, { user: publicUser(user) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJson(req);
      const email = cleanEmail(body.email);
      const password = String(body.password || '');
      if (!validEmail(email) || !password) return sendJson(res, 400, { error: 'Email ও Password দিন' });
      const user = await User.findOne({ email });
      if (!user || !user.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
        return sendJson(res, 401, { error: 'Email অথবা Password সঠিক নয়' });
      }
      setSession(req, res, user._id);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/google') {
      if (!GOOGLE_CLIENT_ID) return sendJson(res, 503, { error: 'Render-এ GOOGLE_CLIENT_ID সেট করা নেই' });
      const body = await readJson(req);
      const credential = String(body.credential || '');
      if (!credential) return sendJson(res, 400, { error: 'Google credential পাওয়া যায়নি' });
      const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
      const p = ticket.getPayload();
      if (!p || !p.sub || !p.email || p.email_verified !== true) return sendJson(res, 401, { error: 'Google অ্যাকাউন্ট যাচাই করা যায়নি' });
      const email = cleanEmail(p.email);
      let user = await User.findOne({ $or: [{ googleSub: p.sub }, { email }] });
      if (!user) {
        user = await User.create({ name: String(p.name || email.split('@')[0]).slice(0, 80), email, googleSub: p.sub, balance: 0 });
      } else if (!user.googleSub) {
        user.googleSub = p.sub;
        if (!user.name && p.name) user.name = String(p.name).slice(0, 80);
        await user.save();
      }
      setSession(req, res, user._id);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    return sendJson(res, 404, { error: 'Auth endpoint পাওয়া যায়নি' });
  } catch (err) {
    console.error('User auth error:', err && err.message ? err.message : err);
    if (err && err.code === 11000) return sendJson(res, 409, { error: 'এই Email দিয়ে আগে অ্যাকাউন্ট খোলা হয়েছে' });
    if (err && /Invalid token|Wrong number of segments|Token used too late|audience/i.test(err.message || '')) {
      return sendJson(res, 401, { error: 'Google Login যাচাই ব্যর্থ হয়েছে। Client ID ও Google সেটিংস পরীক্ষা করুন।' });
    }
    return sendJson(res, 500, { error: (err && err.message) || 'সার্ভারে সমস্যা হয়েছে' });
  }
}

module.exports = { handle };
