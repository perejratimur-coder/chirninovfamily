"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const root = path.resolve(__dirname, "..");
const partDir = path.join(root, "legacy", "index_chunks");
const parts = [];
for (let i = 0; i < 31; i++) {
  const partPath = path.join(partDir, String(i).padStart(3, "0") + ".b64");
  if (!fs.existsSync(partPath)) throw new Error("Missing archived Vercel UI part: " + partPath);
  parts.push(Buffer.from(fs.readFileSync(partPath, "utf8").trim(), "base64"));
}
let html = zlib.gunzipSync(Buffer.concat(parts)).toString("utf8");
if (!html.startsWith("<!doctype html>") || html.length < 100000) throw new Error("Archived Vercel HTML is incomplete.");

function replaceExactly(before, after, label) {
  const count = html.split(before).length - 1;
  if (count !== 1) throw new Error(label + ": expected one match, found " + count);
  html = html.replace(before, after);
}

replaceExactly(
  '    <div id="admin-dashboard" class="hidden">',
  '    <div id="admin-setup-view" class="hidden"><p style="color:var(--muted);font-size:12px;margin-top:0">Первичная настройка владельца архива. Одноразовый код нужен только для создания нового пароля администратора.</p><div id="setup-message"></div><form id="setup-form"><div class="field"><label for="admin-setup-token">Одноразовый код настройки</label><input id="admin-setup-token" type="password" autocomplete="one-time-code" required></div><div class="field"><label for="admin-setup-password">Новый пароль администратора</label><input id="admin-setup-password" type="password" autocomplete="new-password" minlength="14" required></div><div class="field"><label for="admin-setup-confirm">Повторите пароль</label><input id="admin-setup-confirm" type="password" autocomplete="new-password" minlength="14" required></div><div class="form-actions"><button class="btn primary" type="submit">Создать пароль администратора</button></div></form></div>\n    <div id="admin-dashboard" class="hidden">',
  "Add admin setup view"
);

replaceExactly(
  '      <div class="admin-status"><span><i class="dot"></i> Вы вошли как администратор</span><button class="text-button" onclick="logoutAdmin()">Выйти</button></div>',
  '      <div class="admin-status"><span><i class="dot"></i> Вы вошли как администратор</span><button class="text-button" onclick="logoutAdmin()">Выйти</button></div><div class="source-note" id="migration-readonly-note">Режим просмотра: актуальные данные Netlify ещё не импортированы. Чтобы не потерять изменения семьи, редактирование станет доступно после импорта резервной копии в разделе «Резервная копия».</div>',
  "Add migration warning"
);

replaceExactly(
  '<div class="form-actions"><button type="button" class="btn" id="person-form-reset">Очистить</button><button type="submit" class="btn primary" id="person-save">Сохранить человека</button></div>',
  '<div class="form-actions"><button type="button" class="btn" id="person-form-reset">Очистить</button><button type="button" class="btn danger hidden" id="person-delete" disabled>Удалить человека</button><button type="submit" class="btn primary" id="person-save">Сохранить человека</button></div>',
  "Add person delete button"
);

replaceExactly(
  '<div class="admin-pane" id="admin-pane-backup"><div class="source-note">Рекомендуется регулярно сохранять резервную копию. В неё войдут древо и заявки родственников.</div><div style="margin-top:17px"><a class="btn primary" href="/api/backup">↓ Скачать резервную копию JSON</a></div></div>',
  '<div class="admin-pane" id="admin-pane-backup"><div class="source-note">Рекомендуется регулярно сохранять резервную копию. В неё войдут древо и заявки родственников.</div><div style="margin-top:17px"><a class="btn primary" href="/api/backup">↓ Скачать резервную копию JSON</a></div><div class="source-note" style="margin-top:16px">Перенос из Netlify: загрузите сюда JSON, скачанный через «Резервная копия» на прежнем сайте. Сначала импортируйте архив, затем редактируйте дерево.</div><form id="restore-form" style="margin-top:12px"><div class="field"><label for="restore-file">Файл резервной копии Netlify</label><input id="restore-file" type="file" accept=".json,application/json" required></div><div id="restore-message"></div><div class="form-actions"><button class="btn primary" type="submit">Импортировать архив</button></div></form></div>',
  "Add restore form"
);

replaceExactly(
  "  let isAdmin = false;",
  "  let isAdmin = false;\n  let familyDataMigrated = false;\n  let setupRequired = false;",
  "Add migration state"
);

replaceExactly(
  "  async function saveTree() {\n    try {",
  "  async function saveTree() {\n    if (!familyDataMigrated) { toast('Сначала импортируйте актуальную резервную копию Netlify'); return false; }\n    try {",
  "Prevent writes before migration"
);

replaceExactly(
  "      isAdmin = !!(session && session.authenticated);\n    } catch (sessionError) {\n      isAdmin = false;\n    }\n    $('admin-login-view').classList.toggle('hidden', isAdmin);\n    $('admin-dashboard').classList.toggle('hidden', !isAdmin);",
  "      isAdmin = !!(session && session.authenticated);\n      setupRequired = !!(session && session.setupRequired);\n      familyDataMigrated = !!(session && session.dataMigrated);\n    } catch (sessionError) {\n      isAdmin = false; setupRequired = false; familyDataMigrated = false;\n    }\n    $('admin-login-view').classList.toggle('hidden', isAdmin || setupRequired);\n    $('admin-setup-view').classList.toggle('hidden', isAdmin || !setupRequired);\n    $('admin-dashboard').classList.toggle('hidden', !isAdmin);\n    $('migration-readonly-note').classList.toggle('hidden', familyDataMigrated);",
  "Use session setup and migration state"
);

const setupHandler = [
"  $('setup-form').addEventListener('submit', async (event) => {",
"    event.preventDefault();",
"    $('setup-message').innerHTML = '';",
"    const password = $('admin-setup-password').value;",
"    const confirmPassword = $('admin-setup-confirm').value;",
"    if (password !== confirmPassword) { $('setup-message').innerHTML = '<div class=\"notice error\">Пароли не совпадают.</div>'; return; }",
"    try {",
"      await api('/api/setup', { method: 'POST', body: JSON.stringify({ token: $('admin-setup-token').value, password, confirmPassword }) });",
"      $('setup-form').reset();",
"      await refreshAdminView(); renderAll(); toast('Пароль администратора создан');",
"    } catch (error) { $('setup-message').innerHTML = '<div class=\"notice error\">' + esc(error.message) + '</div>'; }",
"  });",
"",
"  $('login-form').addEventListener('submit', async (event) => {"
].join("\n");
replaceExactly("  $('login-form').addEventListener('submit', async (event) => {", setupHandler, "Add setup handler");

replaceExactly(
  "    $('person-save').textContent = 'Сохранить человека';\n    fillAdminSelects();",
  "    $('person-save').textContent = 'Сохранить человека';\n    $('person-delete').classList.add('hidden');\n    $('person-delete').disabled = !familyDataMigrated;\n    fillAdminSelects();",
  "Hide delete button on reset"
);

replaceExactly(
  "      $('person-save').textContent = 'Сохранить изменения';\n      openDialog('admin-modal');",
  "      $('person-save').textContent = 'Сохранить изменения';\n      $('person-delete').classList.remove('hidden');\n      $('person-delete').disabled = !familyDataMigrated;\n      $('person-delete').title = familyDataMigrated ? 'Удалить эту запись и очистить её родственные связи' : 'Сначала импортируйте актуальные данные Netlify';\n      openDialog('admin-modal');",
  "Show delete button while editing"
);

const deleteHandler = [
"  window.editPerson = editPerson;",
"",
"  async function deletePerson(id) {",
"    if (!isAdmin || !familyDataMigrated || !tree) { toast('Сначала импортируйте актуальную резервную копию Netlify'); return; }",
"    const person = personById(id);",
"    if (!person) return;",
"    if (!window.confirm('Удалить ' + person.name + '? Запись будет удалена из древа, а родительские, супружеские и семейные связи очищены.')) return;",
"    const previous = JSON.stringify(tree);",
"    tree.people = (tree.people || []).filter((entry) => entry.id !== id);",
"    tree.people.forEach((entry) => {",
"      entry.parentIds = (entry.parentIds || []).filter((linkedId) => linkedId !== id);",
"      entry.spouseIds = (entry.spouseIds || []).filter((linkedId) => linkedId !== id);",
"    });",
"    tree.families = (tree.families || []).map((family) => {",
"      family.partnerIds = (family.partnerIds || []).filter((linkedId) => linkedId !== id);",
"      family.childIds = (family.childIds || []).filter((linkedId) => linkedId !== id);",
"      return family;",
"    }).filter((family) => (family.partnerIds || []).length || (family.childIds || []).length);",
"    ['stories', 'events'].forEach((collectionName) => {",
"      if (!Array.isArray(tree[collectionName])) return;",
"      tree[collectionName].forEach((item) => {",
"        ['personId', 'subjectId', 'authorId'].forEach((key) => { if (item[key] === id) item[key] = null; });",
"        ['personIds', 'relatedPersonIds'].forEach((key) => { if (Array.isArray(item[key])) item[key] = item[key].filter((linkedId) => linkedId !== id); });",
"      });",
"    });",
"    if (await saveTree()) { resetPersonForm(); toast('Человек удалён из семейного древа'); }",
"    else { tree = JSON.parse(previous); renderAll(); }",
"  }",
"  window.deletePerson = deletePerson;",
"  $('person-delete').addEventListener('click', () => deletePerson($('edit-person-id').value));",
"",
"  function addRelative(personId, direction) {"
].join("\n");
replaceExactly(
  "  window.editPerson = editPerson;\n\n  function addRelative(personId, direction) {",
  deleteHandler,
  "Add delete logic"
);

const personSubmit = "  $('person-form').addEventListener('submit', async (event) => {\n    event.preventDefault();";
replaceExactly(personSubmit, personSubmit + "\n    if (!familyDataMigrated) { toast('Сначала импортируйте актуальную резервную копию Netlify'); return; }", "Guard person form");
const placeSubmit = "  $('place-form').addEventListener('submit', async (event) => {\n    event.preventDefault();";
if (html.includes(placeSubmit)) replaceExactly(placeSubmit, placeSubmit + "\n    if (!familyDataMigrated) { toast('Сначала импортируйте актуальную резервную копию Netlify'); return; }", "Guard place form");

const publishNeedle = "  window.publishRequest = async (id) => {";
if (html.includes(publishNeedle)) replaceExactly(publishNeedle, publishNeedle + "\n    if (!familyDataMigrated) { toast('Сначала импортируйте актуальную резервную копию Netlify'); return; }", "Guard story publish");

const loadStart = html.indexOf("  async function loadData() {");
if (loadStart < 0) throw new Error("loadData function missing");
const sub = html.slice(loadStart);
const loadAssignment = "        isAdmin = !!(session && session.authenticated);";
const at = sub.indexOf(loadAssignment);
if (at < 0) throw new Error("loadData session assignment missing");
const abs = loadStart + at;
html = html.slice(0, abs) + loadAssignment +
  "\n        familyDataMigrated = !!(session && session.dataMigrated);\n        setupRequired = !!(session && session.setupRequired);" +
  html.slice(abs + loadAssignment.length);

const restoreHandler = [
"  $('restore-form').addEventListener('submit', async (event) => {",
"    event.preventDefault();",
"    if (!isAdmin) return;",
"    const file = $('restore-file').files && $('restore-file').files[0];",
"    if (!file) return;",
"    $('restore-message').innerHTML = '';",
"    if (!window.confirm('Импортировать архив? Данные в новом хранилище Vercel будут заменены содержимым файла.')) return;",
"    try {",
"      const backup = JSON.parse(await file.text());",
"      const result = await api('/api/restore', { method: 'POST', body: JSON.stringify(backup) });",
"      familyDataMigrated = true;",
"      $('restore-form').reset();",
"      await loadData(); await refreshAdminView();",
"      $('restore-message').innerHTML = '<div class=\"notice success\">Импорт завершён. Людей: ' + esc(result.people) + ', заявок: ' + esc(result.requests) + '.</div>';",
"      toast('Семейный архив импортирован');",
"    } catch (error) { $('restore-message').innerHTML = '<div class=\"notice error\">' + esc(error.message) + '</div>'; }",
"  });",
"",
"  $('place-form').addEventListener('submit', async (event) => {"
].join("\n");
replaceExactly("  $('place-form').addEventListener('submit', async (event) => {", restoreHandler, "Add restore handler");

fs.mkdirSync(path.join(root, "public"), { recursive: true });
fs.writeFileSync(path.join(root, "public", "index.html"), html, "utf8");
console.log("Restored legacy Vercel UI (" + html.length + " chars) with theme/book/map/photo/relative-edit features, archive restore and person deletion.");
