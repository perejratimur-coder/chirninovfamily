import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { getStore } from "@netlify/blobs";
import { initialTree } from "./initial-tree.mjs";

const STORE = getStore("chirninov-family-data", { region: "eu-central-1" });
const SESSION_COOKIE = "chirninov_session";
const SESSION_TTL_SECONDS = 8 * 60 * 60;
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

export const config = {
  path: "/api/*",
  rateLimit: { action: "rate_limit", aggregateBy: "ip", windowSize: 60, windowLimit: 120 },
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function readCookie(request, name) {
  const cookieHeader = request.headers.get("cookie") || "";
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); }
      catch { return ""; }
    }
  }
  return "";
}

function sessionSignature(expiry) {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET is not configured correctly.");
  return createHmac("sha256", secret).update(String(expiry)).digest("base64url");
}

function createSessionToken() {
  const expiry = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  return `${expiry}.${sessionSignature(expiry)}`;
}

function isAdmin(request) {
  try {
    const token = readCookie(request, SESSION_COOKIE);
    const [expiryText, signature, extra] = token.split(".");
    if (!expiryText || !signature || extra !== undefined) return false;
    const expiry = Number(expiryText);
    if (!Number.isSafeInteger(expiry) || expiry <= Math.floor(Date.now() / 1000)) return false;
    return constantTimeEqual(signature, sessionSignature(expiry));
  } catch {
    return false;
  }
}

function cookieFor(token) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}

function expiredCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

function cleanString(value, max = 3000) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function readBody(request, maxBytes = 100_000) {
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Слишком большой запрос.");
  try { return text ? JSON.parse(text) : {}; }
  catch { throw new Error("Некорректный JSON."); }
}

async function readStoredJSON(key, fallback) {
  const current = await STORE.get(key, { type: "json", consistency: "strong" });
  if (current !== null) return current;

  // Seed the permanent store once. Later deploys will not overwrite family edits.
  const result = await STORE.setJSON(key, fallback, { onlyIfNew: true });
  if (result.modified) return fallback;
  return (await STORE.get(key, { type: "json", consistency: "strong" })) ?? fallback;
}

async function writeStoredJSON(key, value) {
  await STORE.setJSON(key, value);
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

function originIsAllowed(request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === new URL(request.url).host; }
  catch { return false; }
}

export default async (request) => {
  try {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);
    const method = request.method.toUpperCase();

    if (!pathname.startsWith("/api/")) return json({ error: "Not found" }, 404);
    if (method !== "GET" && !originIsAllowed(request)) {
      return json({ error: "Запрос отклонён: неверный источник." }, 403);
    }

    if (method === "GET" && pathname === "/api/tree") {
      return json(await readStoredJSON("tree", initialTree));
    }

    if (method === "GET" && pathname === "/api/session") {
      return json({ authenticated: isAdmin(request) });
    }

    if (method === "POST" && pathname === "/api/login") {
      if (!process.env.ADMIN_PASSWORD || !process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
        return json({ error: "Администратор ещё не настроен. Добавьте ADMIN_PASSWORD и SESSION_SECRET в Netlify." }, 503);
      }
      const body = await readBody(request, 5_000);
      if (!constantTimeEqual(body.password || "", process.env.ADMIN_PASSWORD)) {
        return json({ error: "Неверный пароль." }, 401);
      }
      return json({ authenticated: true }, 200, { "Set-Cookie": cookieFor(createSessionToken()) });
    }

    if (method === "POST" && pathname === "/api/logout") {
      return json({ authenticated: false }, 200, { "Set-Cookie": expiredCookie() });
    }

    if (method === "POST" && pathname === "/api/requests") {
      const body = await readBody(request, 15_000);
      if (cleanString(body.website, 200)) return json({ ok: true }); // honeypot
      const text = cleanString(body.text, 5_000);
      if (text.length < 5) return json({ error: "Добавьте чуть больше подробностей." }, 400);
      const requests = await readStoredJSON("requests", []);
      const item = {
        id: randomUUID(),
        type: cleanString(body.type, 50) || "correction",
        personName: cleanString(body.personName, 180),
        sender: cleanString(body.sender, 120),
        contact: cleanString(body.contact, 180),
        text,
        createdAt: new Date().toISOString(),
        status: "pending",
      };
      requests.unshift(item);
      await writeStoredJSON("requests", requests.slice(0, 1000));
      return json({ ok: true, id: item.id }, 201);
    }

    if (method === "GET" && pathname === "/api/requests") {
      if (!isAdmin(request)) return json({ error: "Требуется вход администратора." }, 401);
      return json(await readStoredJSON("requests", []));
    }

    if (method === "PATCH" && pathname.startsWith("/api/requests/")) {
      if (!isAdmin(request)) return json({ error: "Требуется вход администратора." }, 401);
      const id = pathname.slice("/api/requests/".length);
      const body = await readBody(request, 5_000);
      const requests = await readStoredJSON("requests", []);
      const item = requests.find((entry) => entry.id === id);
      if (!item) return json({ error: "Заявка не найдена." }, 404);
      if (!["pending", "approved", "rejected"].includes(body.status)) {
        return json({ error: "Некорректный статус." }, 400);
      }
      item.status = body.status;
      item.reviewedAt = new Date().toISOString();
      await writeStoredJSON("requests", requests);
      return json({ ok: true });
    }

    if (method === "PUT" && pathname === "/api/tree") {
      if (!isAdmin(request)) return json({ error: "Требуется вход администратора." }, 401);
      const tree = await readBody(request, 2_000_000);
      if (!validateTree(tree)) {
        return json({ error: "Проверьте структуру древа: нужны уникальные ID и имена людей." }, 400);
      }
      await writeStoredJSON("tree", tree);
      return json({ ok: true });
    }

    if (method === "GET" && pathname === "/api/backup") {
      if (!isAdmin(request)) return json({ error: "Требуется вход администратора." }, 401);
      const backup = {
        tree: await readStoredJSON("tree", initialTree),
        requests: await readStoredJSON("requests", []),
        createdAt: new Date().toISOString(),
      };
      return new Response(JSON.stringify(backup, null, 2), {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="chirninov-family-backup.json"',
          "Cache-Control": "no-store",
        },
      });
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    console.error("Chirninov API error:", error);
    return json({ error: error.message || "Внутренняя ошибка сервера." }, 400);
  }
};
