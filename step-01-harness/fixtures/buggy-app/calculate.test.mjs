import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./calculate.mjs";

test("adds two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("handles negative numbers", () => {
  assert.equal(add(-2, 3), 1);
});
