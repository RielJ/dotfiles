import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { optionalArg, requestCwd } from "../test-coordinator/child.ts";

describe("optionalArg", () => {
  it("treats null, empty and the text 'null' as no setup", () => {
    for (const value of [
      null,
      undefined,
      "",
      "  ",
      "null",
      "undefined",
      "none",
    ]) {
      assert.equal(optionalArg(value), undefined, String(value));
    }
  });
  it("keeps a real command, trimmed", () => {
    assert.equal(optionalArg(" pnpm dev "), "pnpm dev");
  });
});

describe("requestCwd", () => {
  it("runs in the caller's directory when cwd is missing, null or the text 'null'", () => {
    for (const value of [undefined, null, "", "null", "undefined", "none"]) {
      assert.equal(requestCwd("/repo/wt", value), "/repo/wt", String(value));
    }
  });
  it("resolves a relative cwd from the caller and keeps an absolute one", () => {
    assert.equal(
      requestCwd("/repo/wt", "packages/web"),
      "/repo/wt/packages/web",
    );
    assert.equal(requestCwd("/repo/wt", "/other"), "/other");
  });
});
