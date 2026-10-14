#!/usr/bin/env node
/**
 * "On by default" has to mean on.
 *
 * The two switches that let the bot ASK WeChat for a picture's original or a video's body
 * were written as `readBoolEnv(...) !== false`. `readBoolEnv` answers FALSE for an unset
 * variable, so that expression is false for everyone who never set the flag - the feature
 * was off, silently, while its comment and `docs/wechat-db-inbox.md` both said "on by
 * default". Measured 2026-10-10 by printing the resolved config on a machine where neither
 * variable is set: `{imageUpgrade:false, expandFetch:false}` - which is why three phone-sent
 * videos sat unprocessed with nobody clicking them.
 *
 * Run: node --test test/wechat-db-expand-config.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { readConfig } = require(path.join(__dirname, "..", "src", "core", "config"));

const IMAGE = "CYBERBOSS_WECHAT_DB_IMAGE_UPGRADE";
const EXPAND = "CYBERBOSS_WECHAT_DB_EXPAND_FETCH";

function withEnv(values, run) {
  const saved = {};
  for (const [name, value] of Object.entries(values)) {
    saved[name] = process.env[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return run(readConfig());
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

test("both fetch switches are ON when their variable is unset", () => {
  withEnv({ [IMAGE]: undefined, [EXPAND]: undefined }, (config) => {
    assert.equal(config.wechatDbImageUpgrade, true, "image upgrade is documented as on by default");
    assert.equal(config.wechatDbExpandFetch, true, "expand fetch is documented as on by default");
  });
});

test("an explicit false still switches each one off", () => {
  for (const off of ["false", "0", "no", "off"]) {
    withEnv({ [IMAGE]: off, [EXPAND]: off }, (config) => {
      assert.equal(config.wechatDbImageUpgrade, false, `${IMAGE}=${off}`);
      assert.equal(config.wechatDbExpandFetch, false, `${EXPAND}=${off}`);
    });
  }
});

test("an explicit true switches them on", () => {
  withEnv({ [IMAGE]: "true", [EXPAND]: "1" }, (config) => {
    assert.equal(config.wechatDbImageUpgrade, true);
    assert.equal(config.wechatDbExpandFetch, true);
  });
});
