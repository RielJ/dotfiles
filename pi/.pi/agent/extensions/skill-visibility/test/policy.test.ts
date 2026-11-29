import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { applyPolicy, parsePolicy } from "../policy.ts";

const policyOf = (hidden: string[]) => {
  const parsed = parsePolicy(JSON.stringify({ hidden }));
  assert.ok(parsed.ok);
  return parsed.policy;
};

describe("parsePolicy", () => {
  it("accepts the shipped hidden-skills.json", () => {
    const raw = readFileSync(
      new URL("../hidden-skills.json", import.meta.url),
      "utf8",
    );
    const parsed = parsePolicy(raw);
    assert.ok(parsed.ok);
    // Safety triggers must stay visible.
    for (const keep of [
      "shell-safety",
      "extension-security-audit",
      "writing-for-agents",
      "telegram-bridge",
    ]) {
      assert.ok(!parsed.policy.hidden.has(keep), `${keep} must stay visible`);
    }
  });

  it("rejects bad shapes with a reason", () => {
    const broken = parsePolicy("{");
    assert.ok(!broken.ok && broken.error.startsWith("invalid JSON"));
    assert.equal(parsePolicy("[]").ok, false);
    assert.equal(parsePolicy('{"hidden":"ste"}').ok, false);
    assert.equal(parsePolicy('{"hidden":[1]}').ok, false);
  });
});

describe("applyPolicy", () => {
  it("hides listed skills, leaves the rest, and reports unknown names", () => {
    const skills = [
      { name: "tdd", disableModelInvocation: false },
      { name: "ste", disableModelInvocation: false },
      { name: "teach", disableModelInvocation: true },
    ];
    const result = applyPolicy(skills, policyOf(["ste", "teach", "gone"]));
    assert.deepEqual(result, { hiddenNow: ["ste"], unknown: ["gone"] });
    assert.deepEqual(
      skills.map((s) => s.disableModelInvocation),
      [false, true, true],
    );
  });

  it("is idempotent, so every turn builds the same prompt", () => {
    const skills = [{ name: "ste", disableModelInvocation: false }];
    const policy = policyOf(["ste"]);
    applyPolicy(skills, policy);
    assert.deepEqual(applyPolicy(skills, policy).hiddenNow, []);
    assert.equal(skills[0]?.disableModelInvocation, true);
  });
});
