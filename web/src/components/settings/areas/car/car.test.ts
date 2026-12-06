import assert from "node:assert/strict"
import test from "node:test"
import { keepAwakeMethod } from "@/lib/setup/validation"
import { SENTRY_CASE_REQUIRED, keepAwakeFieldError, methodPatch, sentryCaseOptions } from "./keepAwake"
import { homeMoved, readKeepAccessory, saveHomeLocation } from "./homeLocation"
import { rows } from "@/pages/settings/areas/car.rows"

// Made-up values only.
const VIN = "TESTVIN0000000001"
const HOME = { lat: 10.5, lon: 20.25, radiusM: 150 }

test("choosing a method stages the wizard's batch and keeps the Bluetooth VIN", () => {
  const data = { TESLA_BLE_VIN: VIN, TESSIE_API_TOKEN: "t", TESSIE_VIN: VIN, SENTRY_CASE: "1" }
  const patch = methodPatch("ble", data)
  assert.deepEqual(patch, {
    _KEEP_AWAKE_METHOD: "ble", BLE_KEEP_AWAKE_ENABLED: "yes",
    TESLAFI_API_TOKEN: "", TESSIE_API_TOKEN: "", TESSIE_VIN: "", KEEP_AWAKE_WEBHOOK_URL: "",
  })
  assert.equal(keepAwakeMethod({ ...data, ...patch }), "ble")
  assert.equal(methodPatch("tessie", data).TESSIE_API_TOKEN, "t")
  assert.equal(methodPatch("none", data).BLE_KEEP_AWAKE_ENABLED, "no")
})

test("Case 3 is unavailable for TeslaFi and is cleared when TeslaFi is chosen", () => {
  assert.equal(sentryCaseOptions("teslafi").find((option) => option.value === "3")?.disabled, true)
  assert.equal(sentryCaseOptions("tessie").find((option) => option.value === "3")?.disabled, false)
  assert.equal(methodPatch("teslafi", { SENTRY_CASE: "3" }).SENTRY_CASE, "")
  assert.equal("SENTRY_CASE" in methodPatch("teslafi", { SENTRY_CASE: "1" }), false)
  assert.equal("SENTRY_CASE" in methodPatch("tessie", { SENTRY_CASE: "3" }), false)
})

test("keep-awake errors use the wizard's wording under the row they concern", () => {
  assert.equal(keepAwakeFieldError({ _KEEP_AWAKE_METHOD: "none" }), null)
  assert.deepEqual(keepAwakeFieldError({ _KEEP_AWAKE_METHOD: "ble", SENTRY_CASE: "1" }),
    { field: "_KEEP_AWAKE_METHOD", message: "Vehicle VIN is required for Bluetooth LE." })
  assert.deepEqual(keepAwakeFieldError({ _KEEP_AWAKE_METHOD: "tessie", TESSIE_API_TOKEN: "t" }),
    { field: "TESSIE_VIN", message: "Vehicle VIN is required for Tessie." })
  assert.deepEqual(keepAwakeFieldError({ _KEEP_AWAKE_METHOD: "webhook", KEEP_AWAKE_WEBHOOK_URL: "example.test/hook" }),
    { field: "KEEP_AWAKE_WEBHOOK_URL", message: "Webhook URL must start with http:// or https://." })
  assert.deepEqual(keepAwakeFieldError({ _KEEP_AWAKE_METHOD: "teslafi", TESLAFI_API_TOKEN: "t" }),
    { field: "SENTRY_CASE", message: SENTRY_CASE_REQUIRED })
})

function recorder(replies: Record<string, unknown>, failing: string[] = []) {
  const calls: { url: string; method: string; body: unknown }[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (failing.includes(url)) return Response.json({ error: "nope" }, { status: 500 })
    return Response.json(replies[url] ?? { ok: true })
  }) as typeof fetch
  return { calls, fetcher }
}

test("the home location is read from Keep Accessory and saved to both stores", async () => {
  const stored = { home_lat: HOME.lat, home_lon: HOME.lon, home_radius_m: HOME.radiusM }
  const { calls, fetcher } = recorder({
    "/api/system/keep-accessory-config": { enabled: true, ...stored },
    "/api/away-mode/config": { ...stored, home_radius_m: 300 },
  })
  const state = await readKeepAccessory(fetcher)
  assert.deepEqual(state, { enabled: true, home: HOME, storesDiffer: true })

  calls.length = 0
  assert.equal(await saveHomeLocation(HOME, "Old House", fetcher), null)
  assert.deepEqual(calls.map((call) => [call.url, call.method]), [
    ["/api/system/keep-accessory-config", "PUT"], ["/api/away-mode/config", "PUT"],
  ])
  assert.deepEqual(calls[0].body, { ...stored, freeze_home_as: "Old House" })
  assert.deepEqual(calls[1].body, stored)
})

test("a failed Keep Accessory save stops before Away Mode", async () => {
  const { calls, fetcher } = recorder({}, ["/api/system/keep-accessory-config"])
  assert.equal(await saveHomeLocation(HOME, null, fetcher), "nope")
  assert.equal(calls.length, 1)
})

test("only a real change counts as moving home", () => {
  assert.equal(homeMoved(HOME, { ...HOME }), false)
  assert.equal(homeMoved(HOME, { ...HOME, radiusM: 200 }), true)
  assert.equal(homeMoved({ lat: null, lon: null, radiusM: 120 }, HOME), true)
  assert.equal(homeMoved(HOME, { lat: null, lon: null, radiusM: 120 }), false)
})

test("search rows have unique ids", () => {
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
})
