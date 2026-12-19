const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8085);
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'database.json');
const PUBLIC_FILE = path.join(__dirname, 'index3.html');
const STYLES_FILE = path.join(__dirname, 'styles.css');
const APP_FILE = path.join(__dirname, 'app.js');
const LOGO_FILE = path.join(__dirname, 'logo.png');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify({ faculty: [], records: [] }, null, 2));
}

let db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
const sessions = new Map();
const adminCreds = {
  id: process.env.ADMIN_ID || 'admin',
  pass: process.env.ADMIN_PASS || 'admin123'
};

function saveDb() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  if (stored.startsWith('scrypt:')) {
    const [, salt, hash] = stored.split(':');
    const actual = crypto.scryptSync(password, salt, 64).toString('hex');
    const supplied = Buffer.from(hash, 'hex');
    const actualBuffer = Buffer.from(actual, 'hex');
    return supplied.length === actualBuffer.length && crypto.timingSafeEqual(supplied, actualBuffer);
  }
  return crypto.timingSafeEqual(Buffer.from(password), Buffer.from(stored));
}

function token() {
  return crypto.randomBytes(24).toString('hex');
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Request too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch (_) { reject(new Error('Invalid JSON')); }
    });
  });
}

function getSession(req) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return sessions.get(bearer) || null;
}

function requireSession(req, res, allowedRole) {
  const sess = getSession(req);
  if (!sess || (allowedRole && sess.role !== allowedRole)) {
    sendJson(res, 401, { error: 'Please login again.' });
    return null;
  }
  return sess;
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-CA');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(PUBLIC_FILE));
    }

    if (req.method === 'GET' && url.pathname === '/index3.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(PUBLIC_FILE));
    }

    if (req.method === 'GET' && url.pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      return res.end(fs.readFileSync(STYLES_FILE));
    }

    if (req.method === 'GET' && url.pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(fs.readFileSync(APP_FILE));
    }

    if (req.method === 'GET' && url.pathname === '/logo.png') {
      if (!fs.existsSync(LOGO_FILE)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Logo file not found.');
      }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(fs.readFileSync(LOGO_FILE));
    }

    if (req.method === 'POST' && url.pathname === '/api/register') {
      const body = await readJson(req);
      const id = String(body.id || '').trim();
      const name = String(body.name || '').trim();
      const phone = String(body.phone || '').trim();
      const subject = String(body.subject || '').trim();
      const pass = String(body.pass || '');
      if (!id || !name || !phone || !subject || pass.length < 4) {
        return sendJson(res, 400, { error: 'All fields required; password needs 4 characters.' });
      }
      if (db.faculty.some(f => f.id.toLowerCase() === id.toLowerCase())) {
        return sendJson(res, 409, { error: 'Emp-ID already registered.' });
      }
      const faculty = { id, name, phone, subject, passHash: hashPassword(pass) };
      db.faculty.push(faculty);
      saveDb();
      const authToken = token();
      sessions.set(authToken, { role: 'faculty', id });
      return sendJson(res, 201, { token: authToken, faculty: { id, name, phone, subject } });
    }

    if (req.method === 'POST' && url.pathname === '/api/login') {
      const body = await readJson(req);
      const id = String(body.id || '').trim();
      const pass = String(body.pass || '');
      const faculty = db.faculty.find(f => f.id.toLowerCase() === id.toLowerCase());
      if (!faculty || !verifyPassword(pass, faculty.passHash)) {
        return sendJson(res, 401, { error: 'Invalid Emp-ID or password.' });
      }
      const openRecord = db.records.find(r => r.empId === faculty.id && !r.exitISO);
      const authToken = token();
      sessions.set(authToken, { role: 'faculty', id: faculty.id });
      return sendJson(res, 200, {
        token: authToken,
        openRecordId: openRecord?.id || null,
        faculty: { id: faculty.id, name: faculty.name, phone: faculty.phone, subject: faculty.subject }
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      const body = await readJson(req);
      if (body.id !== adminCreds.id || body.pass !== adminCreds.pass) {
        return sendJson(res, 401, { error: 'Invalid admin credentials.' });
      }
      const authToken = token();
      sessions.set(authToken, { role: 'admin', id: adminCreds.id });
      return sendJson(res, 200, { token: authToken });
    }

    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const auth = req.headers.authorization || '';
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      sessions.delete(bearer);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/session') {
      const sess = requireSession(req, res);
      if (!sess) return;
      if (sess.role === 'admin') return sendJson(res, 200, { role: 'admin', id: sess.id });
      const faculty = db.faculty.find(f => f.id === sess.id);
      if (!faculty) return sendJson(res, 401, { error: 'Faculty not found.' });
      const openRecord = db.records.find(r => r.empId === faculty.id && !r.exitISO);
      return sendJson(res, 200, {
        role: 'faculty',
        openRecordId: openRecord?.id || null,
        faculty: { id: faculty.id, name: faculty.name, phone: faculty.phone, subject: faculty.subject }
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/attendance/entry') {
      const sess = requireSession(req, res, 'faculty');
      if (!sess) return;
      const body = await readJson(req);
      if (String(body.empId || '') !== sess.id) return sendJson(res, 403, { error: 'Invalid faculty session.' });
      const faculty = db.faculty.find(f => f.id === sess.id);
      const entryISO = String(body.entryISO || new Date().toISOString());
      const room = String(body.room || 'MANUAL-ENTRY');
      const slotFlags = Array.isArray(body.slotFlags) ? body.slotFlags : [];
      const record = {
        id: `REC_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        date: fmtDate(entryISO),
        empId: faculty.id,
        name: faculty.name,
        subject: faculty.subject,
        room,
        entryISO,
        exitISO: null,
        status: slotFlags.length ? 'Flagged' : 'Active',
        flags: Array.from(new Set(slotFlags))
      };
      db.records.unshift(record);
      saveDb();
      return sendJson(res, 201, record);
    }

    if (req.method === 'POST' && url.pathname === '/api/attendance/exit') {
      const sess = requireSession(req, res, 'faculty');
      if (!sess) return;
      const body = await readJson(req);
      if (String(body.empId || '') !== sess.id) return sendJson(res, 403, { error: 'Invalid faculty session.' });
      const faculty = db.faculty.find(f => f.id === sess.id);
      const exitISO = String(body.exitISO || new Date().toISOString());
      const exitRoom = String(body.room || 'MANUAL-EXIT');
      const exitFlags = Array.isArray(body.exitFlags) ? body.exitFlags : [];

      let record = db.records.find(r => r.empId === sess.id && !r.exitISO);
      if (record) {
        if (record.room && record.room !== exitRoom) exitFlags.push(`Room mismatch (${record.room} vs ${exitRoom})`);
        if (record.entryISO) {
          const diffMin = Math.round((new Date(exitISO) - new Date(record.entryISO)) / 60000);
          if (diffMin < 15) exitFlags.push(`Duration ${diffMin}m < 15m`);
        }
        record.exitISO = exitISO;
        record.flags = Array.from(new Set([...(record.flags || []), ...exitFlags]));
        record.status = record.flags.length ? 'Flagged' : 'Completed';
      } else {
        exitFlags.push('Missing entry record');
        record = {
          id: `REC_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          date: fmtDate(exitISO),
          empId: faculty.id,
          name: faculty.name,
          subject: faculty.subject,
          room: exitRoom,
          entryISO: null,
          exitISO,
          status: 'Exit Only',
          flags: Array.from(new Set(exitFlags))
        };
        db.records.unshift(record);
      }
      saveDb();
      return sendJson(res, 200, record);
    }

    if (req.method === 'GET' && url.pathname === '/api/attendance') {
      const sess = requireSession(req, res);
      if (!sess) return;
      const records = sess.role === 'admin'
        ? db.records
        : db.records.filter(r => r.empId === sess.id);
      return sendJson(res, 200, { records });
    }

    sendJson(res, 404, { error: 'API route not found.' });
  } catch (err) {
    sendJson(res, 500, { error: err.message || 'Server error.' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Faculty Attendance Pass running at http://localhost:${PORT}`);
});
