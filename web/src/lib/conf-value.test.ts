import assert from "node:assert/strict"
import test from "node:test"

import { unquoteConfValue } from "./conf-value.ts"

test("imported config values read like bash, as sentryusb_config does", () => {
  const cases: Record<string, string> = {
    "'it'\\''s'": "it's",
    "'a b' # note": "a b",
    '"say \\"hi\\" \\$5 C:\\dir"': 'say "hi" $5 C:\\dir',
    "'abc": "'abc",
    "'ab'c'": "ab'c",
    "'hello world'": "hello world",
    "$'x'": "x",
    "plain": "plain",
    "$'": "$'",
  }
  for (const [raw, want] of Object.entries(cases)) {
    assert.equal(unquoteConfValue(raw), want, raw)
  }
})
