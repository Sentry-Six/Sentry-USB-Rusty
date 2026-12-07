import assert from "node:assert/strict"
import test from "node:test"
import { preferencesChanged, readAllPreferences, readPreference } from "./preferences.ts"

test("reads that start together share one request, and a save makes the next read ask again", async () => {
  const oldFetch = globalThis.fetch
  let requests = 0
  let stored: Record<string, unknown> = { holiday_theme: "disabled", community_wraps_enabled: "enabled" }
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "/api/config/preference")
    requests++
    return Response.json(stored)
  }
  preferencesChanged()
  try {
    // What a page load does: several parts each want a key or two.
    const [all, theme, wraps, missing] = await Promise.all([
      readAllPreferences(), readPreference("holiday_theme"), readPreference("community_wraps_enabled"), readPreference("never_set"),
    ])
    assert.equal(requests, 1)
    assert.deepEqual(all, stored)
    assert.equal(theme, "disabled")
    assert.equal(wraps, "enabled")
    assert.equal(missing, null)

    // After a save the shared answer is dropped.
    stored = { ...stored, holiday_theme: "enabled" }
    assert.equal(await readPreference("holiday_theme"), "disabled", "still the shared answer")
    preferencesChanged()
    assert.equal(await readPreference("holiday_theme"), "enabled")
    assert.equal(requests, 2)

    // A failed read is not kept for the next caller.
    preferencesChanged()
    globalThis.fetch = async () => new Response("no", { status: 500 })
    await assert.rejects(readAllPreferences())
    globalThis.fetch = async () => Response.json({ ok: 1 })
    assert.deepEqual(await readAllPreferences(), { ok: 1 })
  } finally {
    globalThis.fetch = oldFetch
    preferencesChanged()
  }
})
