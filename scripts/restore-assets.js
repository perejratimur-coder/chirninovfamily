"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const root = path.resolve(__dirname, "..");
const files = ["buryat-girl.svg", "mongol-boy.svg"];
const output = path.join(root, "public", "assets");
fs.mkdirSync(output, { recursive: true });
for (const name of files) {
  const source = path.join(root, "legacy", "assets", name + ".gz.b64");
  const compressed = Buffer.from(fs.readFileSync(source, "utf8").trim(), "base64");
  fs.writeFileSync(path.join(output, name), zlib.gunzipSync(compressed));
}
console.log("Restored legacy Buryat and Mongolian illustrations.");
