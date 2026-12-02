/**
 * The reader derives the WeChat V2 image key from the account uin. Multi-instance
 * WeChat writes one network profile per client: net/kvcomm for the first account,
 * net_1/kvcomm for the second. Reading only net/ meant the second account's uin was
 * never a candidate, so every picture it received failed to decrypt
 * (2026-11-30: Ally's uin 246794235 lived in net_1).
 */
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.resolve(__dirname, "..");
const readerPath = path.join(projectRoot, "scripts", "wechat-db-inbox-read.py");

test("image key derivation reads every net*/kvcomm profile", {
  skip: process.platform !== "win32",
}, (t) => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "cb-image-uins-"));
  t.after(() => fs.rmSync(appData, { recursive: true, force: true }));
  const accounts = [["net", "3472089850"], ["net_1", "246794235"]];
  for (const [dirName, uin] of accounts) {
    const kv = path.join(appData, "Tencent", "xwechat", dirName, "kvcomm");
    fs.mkdirSync(kv, { recursive: true });
    fs.writeFileSync(path.join(kv, `key_${uin}_4065597719_1_1_2_3600_input.statistic`), "");
  }

  const code = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location("reader_mod", r"${readerPath}")`,
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    'print(json.dumps(mod.derive_image_keys("wxid_probe_abcd")))',
  ].join("\n");

  const result = spawnSync("python", ["-c", code], {
    cwd: projectRoot,
    encoding: "utf8",
    env: { ...process.env, APPDATA: appData, CYBERBOSS_WECHAT_IMAGE_UINS: "" },
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const pairs = JSON.parse(result.stdout.trim());
  const keys = pairs.map((pair) => pair[0]);
  const expected = ["3472089850", "246794235"].map((uin) =>
    require("node:crypto").createHash("md5").update(`${uin}wxid_probe`).digest("hex").slice(0, 16));
  for (const key of expected) {
    assert.ok(keys.includes(key), `missing key ${key} in ${JSON.stringify(keys)}`);
  }
});
