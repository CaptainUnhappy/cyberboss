#!/usr/bin/env node
/**
 * Offline tests for the target denylist ("the objects this bot must never operate").
 *
 * Why this list exists is a live incident, not a preference: two WeChat clients on one
 * desktop (Ally / Azzy, the same binary) left the Cua writer unable to tell which ACCOUNT
 * a window belongs to, and the canary receipts show it typing into the other one. The
 * denylist is what makes "azzy is not an object this service operates" a property of the
 * code rather than a habit of whoever edits `.env` next.
 *
 * Run: node test/target-denylist.test.js
 */

const assert = require("assert");

const {
  assertCanaryTargetAllowed,
  assertTargetAllowed,
  filterDeniedTargets,
  matchDeniedTarget,
  parseTargetDenylist,
} = require("../src/core/target-denylist");

function main() {
  the_list_accepts_wxids_and_labels_in_any_spelling();
  matching_is_case_and_space_insensitive_on_every_field();
  a_scope_that_shrank_says_what_it_dropped();
  a_denied_target_is_a_certain_failure_not_a_retry();
  a_denied_canary_stops_the_boot();
  an_empty_denylist_refuses_nothing();
  console.log("all denylist tests passed");
}

function the_list_accepts_wxids_and_labels_in_any_spelling() {
  const list = parseTargetDenylist("wxid_s3178hwvzsl922, Azzy ", "wxid_s3178hwvzsl922", ["FileHelper ", ""]);
  assert.deepStrictEqual(list, ["wxid_s3178hwvzsl922", "azzy", "filehelper"], "deduplicated, trimmed, lowercased");
  assert.ok(!list.includes(""), "an empty entry never becomes a wildcard");
  console.log("ok   the list accepts wxids and labels, and deduplicates them");
}

function matching_is_case_and_space_insensitive_on_every_field() {
  const list = parseTargetDenylist("Azzy");
  assert.strictEqual(matchDeniedTarget("Azzy", list), "azzy");
  assert.strictEqual(matchDeniedTarget(["wxid_x", "  aZZy"], list), "azzy", "any field a caller may address by");
  assert.strictEqual(matchDeniedTarget([undefined, null, ""], list), "", "empty fields never match");
  assert.strictEqual(matchDeniedTarget("wxid_other", list), "");
  console.log("ok   matching is case/space insensitive and needs a real hit");
}

function a_scope_that_shrank_says_what_it_dropped() {
  const list = parseTargetDenylist("wxid_s3178hwvzsl922");
  const { kept, dropped } = filterDeniedTargets(["wxid_ubo0cy5xh4px22", "wxid_s3178hwvzsl922", "filehelper"], list);
  assert.deepStrictEqual(kept, ["wxid_ubo0cy5xh4px22", "filehelper"]);
  assert.deepStrictEqual(dropped, [{ target: "wxid_s3178hwvzsl922", matched: "wxid_s3178hwvzsl922" }]);
  console.log("ok   a filtered scope reports what it dropped");
}

function a_denied_target_is_a_certain_failure_not_a_retry() {
  const list = parseTargetDenylist("Azzy");
  assert.throws(
    () => assertTargetAllowed({ target: ["wxid_x", "Azzy"], denylist: list, what: "send to" }),
    (error) => {
      assert.strictEqual(error.code, "WECHAT_TARGET_DENIED");
      assert.strictEqual(error.deliveryUncertain, false, "no retry can turn a denied target into an allowed one");
      assert.match(error.message, /refusing to send to/);
      return true;
    },
  );
  assert.doesNotThrow(() => assertTargetAllowed({ target: "wxid_x", denylist: list, what: "send to" }));
  console.log("ok   a denied target is a tagged, certain failure");
}

function a_denied_canary_stops_the_boot() {
  const list = parseTargetDenylist("wxid_s3178hwvzsl922");
  assert.throws(
    () => assertCanaryTargetAllowed({ canaryChat: "wxid_s3178hwvzsl922", denylist: list }),
    (error) => error.code === "CANARY_TALKER_DENIED" && error.repairable === false,
    "a probe aimed at a removed account must not stay scheduled",
  );
  assert.strictEqual(assertCanaryTargetAllowed({ canaryChat: "filehelper", denylist: list }), true);
  console.log("ok   a denied canary target stops the boot");
}

function an_empty_denylist_refuses_nothing() {
  const empty = parseTargetDenylist("", undefined, null);
  assert.deepStrictEqual(empty, []);
  assert.strictEqual(matchDeniedTarget("Azzy", empty), "");
  assert.doesNotThrow(() => assertTargetAllowed({ target: "Azzy", denylist: empty }));
  console.log("ok   an unset denylist changes nothing");
}

main();
