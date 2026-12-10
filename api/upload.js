"use strict";

const crypto = require("node:crypto");
const { timingSafeEqual } = require("node:crypto");

const SESSION_COOKIE = "chirninov_session";

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.end(JSON.stringify(data));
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

function isAdmin(req) {
  try {
    const token = readCookie(req, SESSION_COOKIE);
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const expiry = Number(parts[0]);
    if (!Number.isSafeInteger(expiry) || expiry <= Math.floor(Date.now() / 1000)) return false;
    const secret = process.env.BLOB_READ_WRITE_TOKEN;
    if (!secret) return false;
    const expected = crypto.createHmac("sha256", secret).update(String(expiry)).digest("base64url");
    const a = Buffer.from(parts[1]);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function getBody(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString("utf8"));
  if (typeof req.body === "string") return JSON.parse(req.body);
  return {};
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== "POST") return send(res, 405, { error: "Метод не поддерживается." });
    if (!isAdmin(req)) return send(res, 401, { error: "Требуется вход администратора." });

    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== String(req.headers.host || "")) {
          return send(res, 403, { error: "Запрос отклонён: неверный источник." });
        }
      } catch {
        return send(res, 403, { error: "Запрос отклонён: неверный источник." });
      }
    }

    const photoToken = process.env.LEGACY_PHOTOS_BLOB_READ_WRITE_TOKEN;
    if (!photoToken) return send(res, 503, { error: "Хранилище фотографий ещё не подключено." });

    const body = getBody(req);
    const match = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(body.dataUrl || ""));
    if (!match) return send(res, 400, { error: "Ожидается изображение WebP. Выберите фото ещё раз." });

    const image = Buffer.from(match[1], "base64");
    if (image.length < 128 || image.length > 3 * 1024 * 1024) {
      return send(res, 413, { error: "Размер подготовленного фото должен быть не более 3 МБ." });
    }

    const { put } = await import("@vercel/blob");
    const blob = await put("family-photos/" + crypto.randomUUID() + ".webp", image, {
      access: "public",
      token: photoToken,
      contentType: "image/webp",
      addRandomSuffix: true,
      cacheControlMaxAge: 86400,
    });

    return send(res, 201, { url: blob.url });
  } catch (error) {
    console.error("Family photo upload error:", error);
    return send(res, 500, { error: "Не удалось загрузить фото. Проверьте настройки хранилища." });
  }
};

module.exports.config = {
  api: {
    bodyParser: { sizeLimit: "5mb" },
  },
};
