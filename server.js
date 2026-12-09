const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const TREE_FILE = path.join(DATA_DIR, 'tree.json');
const REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const IS_PROD = process.env.NODE_ENV === 'production';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
const requestAttempts = new Map();

if (!ADMIN_PASSWORD) {
  console.error('Не задан ADMIN_PASSWORD. Создайте .env по образцу .env.example.');
  process.exit(1);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  });
  res.end(JSON.stringify(data));
}
function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => {
    const i = part.indexOf('=');
    return i < 0 ? ['', ''] : [part.slice(0, i).trim(), decodeURIComponent(part.slice(i + 1).trim())];
  }).filter(([k]) => k));
}
function getSession(req) {
  const token = parseCookies(req.headers.cookie || '').chirninov_session;
  if (!token) return null;
  const session = sessions.get(token);
  if (!session || session.expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  session.expires = Date.now() + SESSION_TTL_MS;
  return token;
}
function requireAdmin(req, res) {
  const token = getSession(req);
  if (!token) {
    sendJson(res, 401, { error: 'Требуется вход администратора.' });
    return false;
  }
  return true;
}
function readBody(req, max = 100_000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > max) {
        reject(new Error('Слишком большой запрос.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch { reject(new Error('Некорректный JSON.')); }
    });
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function cleanString(value, max = 3000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function validateTree(tree) {
  if (!tree || !Array.isArray(tree.people) || !Array.isArray(tree.families) || !Array.isArray(tree.locations)) return false;
  if (tree.people.length > 2000 || tree.families.length > 2000 || tree.locations.length > 1000) return false;
  const ids = new Set();
  for (const p of tree.people) {
    if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id) || typeof p.name !== 'string' || !p.name.trim()) return false;
    ids.add(p.id);
  }
  return true;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8'
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (req.method === 'GET' && pathname === '/api/tree') {
      return sendJson(res, 200, readJson(TREE_FILE, { people: [], families: [], locations: [], stories: [], events: [] }));
    }

    if (req.method === 'GET' && pathname === '/api/session') {
      return sendJson(res, 200, { authenticated: Boolean(getSession(req)) });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const ip = req.socket.remoteAddress || 'unknown';
      const attempt = loginAttempts.get(ip) || { count: 0, reset: Date.now() + 15 * 60 * 1000 };
      if (Date.now() > attempt.reset) { attempt.count = 0; attempt.reset = Date.now() + 15 * 60 * 1000; }
      if (attempt.count >= 8) return sendJson(res, 429, { error: 'Слишком много попыток. Попробуйте позже.' });
      const body = await readBody(req, 5000);
      if (!safeEqual(body.password || '', ADMIN_PASSWORD)) {
        attempt.count += 1;
        loginAttempts.set(ip, attempt);
        return sendJson(res, 401, { error: 'Неверный пароль.' });
      }
      loginAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      sessions.set(token, { expires: Date.now() + SESSION_TTL_MS });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `chirninov_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${IS_PROD ? '; Secure' : ''}`,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
      });
      return res.end(JSON.stringify({ authenticated: true }));
    }

    if (req.method === 'POST' && pathname === '/api/logout') {
      const token = parseCookies(req.headers.cookie || '').chirninov_session;
      if (token) sessions.delete(token);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': 'chirninov_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      return res.end(JSON.stringify({ authenticated: false }));
    }

    if (req.method === 'POST' && pathname === '/api/requests') {
      const ip = req.socket.remoteAddress || 'unknown';
      const attempt = requestAttempts.get(ip) || { count: 0, reset: Date.now() + 10 * 60 * 1000 };
      if (Date.now() > attempt.reset) { attempt.count = 0; attempt.reset = Date.now() + 10 * 60 * 1000; }
      if (attempt.count >= 12) return sendJson(res, 429, { error: 'Слишком много заявок. Попробуйте позже.' });
      const body = await readBody(req, 15_000);
      if (cleanString(body.website, 200)) return sendJson(res, 200, { ok: true }); // honeypot
      const text = cleanString(body.text, 5000);
      const personName = cleanString(body.personName, 180);
      const type = cleanString(body.type, 50) || 'correction';
      if (!text || text.length < 5) return sendJson(res, 400, { error: 'Добавьте чуть больше подробностей.' });
      const requests = readJson(REQUESTS_FILE, []);
      const item = {
        id: crypto.randomUUID(), type, personName,
        sender: cleanString(body.sender, 120), contact: cleanString(body.contact, 180),
        text, createdAt: new Date().toISOString(), status: 'pending'
      };
      requests.unshift(item);
      requestAttempts.set(ip, { count: attempt.count + 1, reset: attempt.reset });
      writeJson(REQUESTS_FILE, requests.slice(0, 1000));
      return sendJson(res, 201, { ok: true, id: item.id });
    }

    if (req.method === 'GET' && pathname === '/api/requests') {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, 200, readJson(REQUESTS_FILE, []));
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/requests/')) {
      if (!requireAdmin(req, res)) return;
      const id = pathname.slice('/api/requests/'.length);
      const body = await readBody(req, 5000);
      const requests = readJson(REQUESTS_FILE, []);
      const item = requests.find(r => r.id === id);
      if (!item) return sendJson(res, 404, { error: 'Заявка не найдена.' });
      if (!['pending', 'approved', 'rejected'].includes(body.status)) return sendJson(res, 400, { error: 'Некорректный статус.' });
      item.status = body.status;
      item.reviewedAt = new Date().toISOString();
      writeJson(REQUESTS_FILE, requests);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'PUT' && pathname === '/api/tree') {
      if (!requireAdmin(req, res)) return;
      const body = await readBody(req, 2_000_000);
      if (!validateTree(body)) return sendJson(res, 400, { error: 'Проверьте структуру древа: нужны уникальные ID и имена людей.' });
      writeJson(TREE_FILE, body);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/backup') {
      if (!requireAdmin(req, res)) return;
      const backup = {
        tree: readJson(TREE_FILE, {}),
        requests: readJson(REQUESTS_FILE, []),
        createdAt: new Date().toISOString()
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="chirninov-family-backup.json"',
        'Cache-Control': 'no-store'
      });
      return res.end(JSON.stringify(backup, null, 2));
    }

    // Static site files.
    const requested = pathname === '/' ? '/index.html' : pathname;
    const file = path.resolve(PUBLIC_DIR, `.${requested}`);
    if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    fs.createReadStream(file).pipe(res);
  } catch (error) {
    if (!res.headersSent) sendJson(res, 400, { error: error.message || 'Ошибка запроса.' });
    else res.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Сайт семьи Чирниновых доступен: http://localhost:${PORT}`);
});
