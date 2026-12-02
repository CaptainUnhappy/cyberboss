/**
 * Without a CUA writer the client still downloads the HD copy on its own; the
 * inbox must watch the disk instead of skipping the upgrade entirely.
 * 2026-12-02 09:25: preview 108x180 at :18, `_h.dat` 681x1143 at :35, and the
 * reply went out with the preview because `imageUpgrade` was null.
 */
const assert = require("node:assert/strict");
const test = require("node:test");

const { WechatDbInboxSource } = require("../src/integrations/wechat-db/inbox");

test("passive upgrade reads the disk even without a click callback", async () => {
  const seen = [];
  const worker = {
    async snapshots() {
      return {
        chats: [{
          talker: "wxid_peer",
          chatUsername: "wxid_peer",
          displayName: "Peer",
          messages: [{ localId: 1, imageQuality: "original", text: "[图片]" }],
        }],
      };
    },
  };
  const source = new WechatDbInboxSource({
    onMessage: async () => true,
    worker,
    imageUpgrade: null,
    imageUpgradeWaitMs: 1,
    imageUpgradeCooldownMs: 30_000,
    logger: { warn() {}, log() {} },
    onImageUpgraded: (message) => seen.push(message),
  });
  const snapshot = {
    talker: "wxid_peer",
    chatUsername: "wxid_peer",
    displayName: "Peer",
    messages: [{ localId: 1, imageQuality: "thumbnail", text: "[图片]（微信只下载了缩略图 108x180，原图尚未到达）" }],
  };
  const upgraded = await source.upgradeThumbnailImages([snapshot]);
  assert.equal(upgraded[0].messages[0].imageQuality, "original");
  // The swap into a queued turn is the delivery-path notifier's job; this test only
  // proves the passive watch actually re-read the disk with no click callback.
  assert.equal(seen.length, 0);
});

test("passive cooling window is short enough to catch a late copy", () => {
  const source = new WechatDbInboxSource({
    onMessage: async () => true,
    worker: { async snapshots() { return { chats: [] }; } },
    imageUpgrade: null,
    imageUpgradeCooldownMs: 30_000,
  });
  source.markUpgradeAttempt(0, { talker: "wxid_peer" });
  const cooldown = source.imageUpgradeCooldownMs;
  assert.equal(cooldown, 30_000);
  assert.equal(source.isUpgradeCoolingDown(0, { talker: "wxid_peer" }), true);
  source.imageUpgradeAt.set("wxid_peer", Date.now() - 4_000);
  assert.equal(source.isUpgradeCoolingDown(0, { talker: "wxid_peer" }), false);
});
