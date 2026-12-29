import assert from "node:assert/strict";
import test from "node:test";
import { splitRepo } from "../src/plugins/github.ts";

test("splitRepo：owner/repo 解析与校验", () => {
  assert.deepEqual(splitRepo("a/b"), { owner: "a", repo: "b" });
  assert.throws(() => splitRepo("a"), /Not in owner\/repo form/);
  assert.throws(() => splitRepo("a/b/c"), /Not in owner\/repo form/);
});
