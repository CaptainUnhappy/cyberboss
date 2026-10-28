"use strict";

/**
 * wechat-bridge recipient resolution (label -> wxid).
 *
 * The client stores a conversation under the string it was created with, so a display label can
 * address a stray session instead of the person: measured 2026-10-13, "美女" existed as its own
 * session next to `wxid_6r2qv9w2hgth22` (whose remark is "美女") and a label-addressed send reached
 * the wrong contact. `contact.db` holds the real mapping, and these tests pin the lookup rules
 * against a temporary database - never the production one.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { DatabaseSync } = require("node:sqlite");
const {
  DEFAULT_CONTACT_DB,
  contactDbPath,
  isRecipientId,
  resolveLabelToId,
  resolveRecipient,
} = require("../src/integrations/wechat-bridge/client");

function makeContactDb(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-contacts-"));
  const file = path.join(dir, "contact.db");
  const db = new DatabaseSync(file);
  db.exec(
    "CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, remark TEXT, nick_name TEXT, alias TEXT)"
  );
  const insert = db.prepare("INSERT INTO contact (username, remark, nick_name, alias) VALUES (?, ?, ?, ?)");
  for (const [username, remark, nick, alias] of rows) insert.run(username, remark, nick, alias);
  db.close();
  return file;
}

test("only id-shaped recipients count as ids", () => {
  for (const id of ["filehelper", "wxid_ubo0cy5xh4px22", "45506408838@chatroom", "25984981895086308@openim", "gh_abc123"]) {
    assert.equal(isRecipientId(id), true, id);
  }
  for (const label of ["美女", "文件传输助手", "微信用户", ""]) {
    assert.equal(isRecipientId(label), false, label);
  }
});

test("a remark resolves to the wxid, not to the label's stray session", () => {
  const db = makeContactDb([
    ["wxid_6r2qv9w2hgth22", "美女", ".", ""],
    ["filehelper", "", "文件传输助手", ""],
  ]);
  assert.equal(resolveLabelToId("美女", { contactDbPath: db }), "wxid_6r2qv9w2hgth22");
  assert.equal(resolveLabelToId("文件传输助手", { contactDbPath: db }), "filehelper");
  assert.equal(resolveRecipient("美女", { contactDbPath: db }).resolvedFrom, "美女");
  assert.equal(resolveRecipient("wxid_6r2qv9w2hgth22", { contactDbPath: db }).resolvedFrom, "");
});

test("an alias and a nickname resolve too; unknown or ambiguous labels resolve to nothing", () => {
  const ambiguous = makeContactDb([
    ["wxid_one", "", "同名", ""],
    ["wxid_two", "", "同名", ""],
  ]);
  assert.equal(resolveLabelToId("同名", { contactDbPath: ambiguous }), "");
  assert.equal(resolveRecipient("同名", { contactDbPath: ambiguous }).id, "");

  const alias = makeContactDb([["wxid_three", "", "昵称", "Remarked"]]);
  assert.equal(resolveLabelToId("Remarked", { contactDbPath: alias }), "wxid_three");
  assert.equal(resolveLabelToId("没有这个人", { contactDbPath: alias }), "");
});

// 2026-10-28: the reader's snapshot cache moved off a full C: drive, but the bridge
// kept looking for contact.db at the old fixed path. Every label-addressed send then
// read as BRIDGE_BAD_RECIPIENT and fell back to the disabled Cua writer, so the bot
// received messages and answered nobody. The contact database must follow the cache.
test("the contact database follows the reader cache directory", () => {
  const savedCache = process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR;
  const savedContact = process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB;
  try {
    delete process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB;
    const cacheDir = path.join("D:", "cyberboss-data", "wechat-db-cache");
    process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR = cacheDir;
    assert.equal(contactDbPath(), path.join(cacheDir, "contact.db"));

    process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB = path.join("D:", "explicit", "contact.db");
    assert.equal(contactDbPath(), path.join("D:", "explicit", "contact.db"), "the explicit bridge path still wins");

    delete process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR;
    delete process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB;
    assert.equal(contactDbPath(), DEFAULT_CONTACT_DB, "without either setting the old default is kept");
  } finally {
    if (savedCache === undefined) delete process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR;
    else process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR = savedCache;
    if (savedContact === undefined) delete process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB;
    else process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB = savedContact;
  }
});
