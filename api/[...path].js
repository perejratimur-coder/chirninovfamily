"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scrypt = promisify(crypto.scrypt);
const initialTree = require("../data/tree.json");

const SESSION_COOKIE = "chirninov_session";
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const ADMIN_KEY = "family/admin.json";
const TREE_KEY = "family/tree.json";
const REQUESTS_KEY = "family/requests.json";
const MIGRATION_KEY = "family/migration.json";

function send(res, status, data, headers) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  Object.entries(headers || {}).forEach(([key, value]) => res.setHeader(key, value));
  res.end(JSON.stringify(data));
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function signingSecret() {
  const secret = process.env.BLOB_READ_WRITE_TOKEN;
  if (!secret) throw new Error("Не настроено приватное хранилище Vercel Blob.");
  return secret;
}

function readCookie(req, name) {
  const parts = String(req.headers.cookie || "").split(";");
  for (const part of parts) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); }
    catch { return ""; }
  }
  return "";
}

function signExpiry(expiry) {
  return crypto.createHmac("sha256", signingSecret()).update(String(expiry)).digest("base64url");
}

function createSessionToken() {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  return String(expiry) + "." + signExpiry(expiry);
}

function isAdmin(req) {
  try {
    const token = readCookie(req, SESSION_COOKIE);
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const expiry = Number(parts[0]);
    if (!Number.isSafeInteger(expiry) || expiry <= Math.floor(Date.now() / 1000)) return false;
    return safeEqual(parts[1], signExpiry(expiry));
  } catch {
    return false;
  }
}

function sessionCookie(token) {
  return SESSION_COOKIE + "=" + encodeURIComponent(token) + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=" + SESSION_TTL_SECONDS;
}

function clearSessionCookie() {
  return SESSION_COOKIE + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0";
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host || "");
  } catch {
    return false;
  }
}

async function bodyJSON(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > (maxBytes || 100000)) throw new Error("Слишком большой запрос.");
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw new Error("Некорректный JSON."); }
}

let blobSdkPromise;
function blobSDK() {
  if (!blobSdkPromise) blobSdkPromise = import("@vercel/blob");
  return blobSdkPromise;
}

async function readJSON(key, fallback) {
  const sdk = await blobSDK();
  const result = await sdk.get(key, { access: "private" });
  if (!result || result.statusCode === 404) return fallback;
  if (result.statusCode && result.statusCode !== 200) {
    throw new Error("Не удалось прочитать приватное хранилище (HTTP " + result.statusCode + ").");
  }
  const raw = await new Response(result.stream).text();
  try { return JSON.parse(raw); }
  catch { throw new Error("В приватном хранилище повреждён JSON: " + key); }
}

async function writeJSON(key, value) {
  const sdk = await blobSDK();
  await sdk.put(key, JSON.stringify(value), {
    access: "private",
    contentType: "application/json; charset=utf-8",
    allowOverwrite: true,
  });
}

async function getAdminConfig() {
  const stored = await readJSON(ADMIN_KEY, null);
  const salt = process.env.INITIAL_ADMIN_PASSWORD_SALT;
  const hash = process.env.INITIAL_ADMIN_PASSWORD_HASH;
  const forceReplace = process.env.INITIAL_ADMIN_PASSWORD_OVERRIDE === "1";
  if (salt && hash && (!stored || forceReplace)) {
    // Temporary, encrypted Vercel env vars provision the requested password.
    // Persist only the scrypt salt/hash; never store the plaintext password.
    const config = { salt, hash, createdAt: new Date().toISOString() };
    await writeJSON(ADMIN_KEY, config);
    return config;
  }
  return stored;
}

async function isDataMigrated() {
  const marker = await readJSON(MIGRATION_KEY, null);
  return Boolean(marker && marker.migrated === true);
}

function validateTree(tree) {
  if (!tree || !Array.isArray(tree.people) || !Array.isArray(tree.families) || !Array.isArray(tree.locations)) return false;
  if (tree.people.length > 2000 || tree.families.length > 2000 || tree.locations.length > 1000) return false;
  const ids = new Set();
  for (const person of tree.people) {
    if (!person || typeof person.id !== "string" || !person.id || ids.has(person.id)) return false;
    if (typeof person.name !== "string" || !person.name.trim()) return false;
    ids.add(person.id);
  }
  return true;
}

function cleanString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength || 3000) : "";
}

async function requireAdmin(req, res) {
  if (!isAdmin(req)) {
    send(res, 401, { error: "Требуется вход администратора." });
    return false;
  }
  return true;
}

module.exports = async function handler(req, res) {
  try {
    const url = new URL(req.url, "https://" + (req.headers.host || "localhost"));
    const pathname = decodeURIComponent(url.pathname);
    const method = String(req.method || "GET").toUpperCase();

    if (!pathname.startsWith("/api/")) return send(res, 404, { error: "Not found" });
    if (method !== "GET" && !originAllowed(req)) {
      return send(res, 403, { error: "Запрос отклонён: неверный источник." });
    }

    if (method === "GET" && pathname === "/api/session") {
      const admin = await getAdminConfig();
      const migrated = await isDataMigrated();
      return send(res, 200, {
        authenticated: isAdmin(req),
        setupRequired: !admin,
        dataMigrated: migrated,
      });
    }

    if (method === "POST" && pathname === "/api/setup") {
      if (await getAdminConfig()) return send(res, 409, { error: "Администратор уже настроен. Используйте обычный вход." });
      const body = await bodyJSON(req, 5000);
      const setupTokenHash = "2ffa255fc06420be48bc27f3ef9d6877c65f68e8f5153e55f0801a2655acf27c";
      const suppliedTokenHash = crypto.createHash("sha256").update(String(body.token || "")).digest("hex");
      if (!safeEqual(suppliedTokenHash, setupTokenHash)) return send(res, 401, { error: "Неверный одноразовый код настройки." });
      const password = String(body.password || "");
      if (password.length < 8) return send(res, 400, { error: "Новый пароль должен содержать не менее 8 символов." });
      if (password !== String(body.confirmPassword || "")) return send(res, 400, { error: "Пароли не совпадают." });
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = Buffer.from(await scrypt(password, salt, 64)).toString("hex");
      await writeJSON(ADMIN_KEY, { salt, hash, createdAt: new Date().toISOString() });
      return send(res, 200, { authenticated: true }, { "Set-Cookie": sessionCookie(createSessionToken()) });
    }

    if (method === "POST" && pathname === "/api/login") {
      const config = await getAdminConfig();
      if (!config) return send(res, 409, { error: "Сначала выполните первичную настройку администратора." });
      const body = await bodyJSON(req, 5000);
      const password = String(body.password || "");
      const candidate = Buffer.from(await scrypt(password, config.salt, 64));
      const saved = Buffer.from(config.hash, "hex");
      if (!safeEqual(candidate, saved)) return send(res, 401, { error: "Неверный пароль." });
      return send(res, 200, { authenticated: true }, { "Set-Cookie": sessionCookie(createSessionToken()) });
    }

    if (method === "POST" && pathname === "/api/logout") {
      return send(res, 200, { authenticated: false }, { "Set-Cookie": clearSessionCookie() });
    }

    if (method === "GET" && pathname === "/api/tree") {
      const migrated = await isDataMigrated();
      const tree = await readJSON(TREE_KEY, initialTree);
      return send(res, 200, tree, { "X-Family-Data-State": migrated ? "migrated" : "read-only-seed" });
    }

    if (method === "PUT" && pathname === "/api/tree") {
      if (!(await requireAdmin(req, res))) return;
      if (!(await isDataMigrated())) {
        return send(res, 409, { error: "Редактирование пока закрыто: сначала импортируйте актуальную резервную копию Netlify в разделе «Резервная копия»." });
      }
      const tree = await bodyJSON(req, 2000000);
      if (!validateTree(tree)) return send(res, 400, { error: "Проверьте структуру древа: нужны уникальные ID и имена людей." });
      await writeJSON(TREE_KEY, tree);
      return send(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/requests") {
      const body = await bodyJSON(req, 15000);
      if (cleanString(body.website, 200)) return send(res, 200, { ok: true });
      const text = cleanString(body.text, 5000);
      if (text.length < 5) return send(res, 400, { error: "Добавьте чуть больше подробностей." });
      const requests = await readJSON(REQUESTS_KEY, []);
      const item = {
        id: crypto.randomUUID(),
        type: cleanString(body.type, 50) || "correction",
        personName: cleanString(body.personName, 180),
        sender: cleanString(body.sender, 120),
        contact: cleanString(body.contact, 180),
        text,
        createdAt: new Date().toISOString(),
        status: "pending",
      };
      requests.unshift(item);
      await writeJSON(REQUESTS_KEY, requests.slice(0, 1000));
      return send(res, 201, { ok: true, id: item.id });
    }

    if (method === "GET" && pathname === "/api/requests") {
      if (!(await requireAdmin(req, res))) return;
      return send(res, 200, await readJSON(REQUESTS_KEY, []));
    }

    if (method === "PATCH" && pathname.startsWith("/api/requests/")) {
      if (!(await requireAdmin(req, res))) return;
      const id = pathname.slice("/api/requests/".length);
      const body = await bodyJSON(req, 5000);
      const requests = await readJSON(REQUESTS_KEY, []);
      const item = requests.find((entry) => entry.id === id);
      if (!item) return send(res, 404, { error: "Заявка не найдена." });
      if (!["pending", "approved", "rejected"].includes(body.status)) return send(res, 400, { error: "Некорректный статус." });
      item.status = body.status;
      item.reviewedAt = new Date().toISOString();
      await writeJSON(REQUESTS_KEY, requests);
      return send(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/restore") {
      if (!(await requireAdmin(req, res))) return;
      const backup = await bodyJSON(req, 2500000);
      const tree = backup && backup.tree ? backup.tree : backup;
      const requests = backup && Array.isArray(backup.requests) ? backup.requests : [];
      if (!validateTree(tree)) return send(res, 400, { error: "В файле резервной копии нет корректного семейного древа." });
      if (!Array.isArray(requests) || requests.length > 1000) return send(res, 400, { error: "Список заявок в резервной копии некорректен." });
      await writeJSON(TREE_KEY, tree);
      await writeJSON(REQUESTS_KEY, requests);
      await writeJSON(MIGRATION_KEY, { migrated: true, importedAt: new Date().toISOString(), people: tree.people.length });
      return send(res, 200, { ok: true, people: tree.people.length, requests: requests.length });
    }

    if (method === "GET" && pathname === "/api/backup") {
      if (!(await requireAdmin(req, res))) return;
      const backup = {
        tree: await readJSON(TREE_KEY, initialTree),
        requests: await readJSON(REQUESTS_KEY, []),
        createdAt: new Date().toISOString(),
        migrated: await isDataMigrated(),
      };
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="chirninov-family-backup.json"');
      res.setHeader("Cache-Control", "no-store, private");
      return res.end(JSON.stringify(backup, null, 2));
    }

    return send(res, 404, { error: "Not found" });
  } catch (error) {
    console.error("Chirninov Vercel API error:", error);
    return send(res, 500, { error: "Внутренняя ошибка сервера. Проверьте логи Vercel." });
  }
};
