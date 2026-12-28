import assert from "node:assert/strict"
import test from "node:test"
import { AREA_IDS, AREA_NAMES, areaForTab, areaFromParams, isAreaId } from "./areas.ts"
import {
  activeConfig, configDraft, draftNeedsRestart, liveSaveBody, pendingChanges, rebaseDraft, resetConfigDraftForTests, reviewDraft,
  reviewView, stagedChanges, withoutDestructive,
} from "./configDraft.ts"
import { HIDDEN_VALUE, SETTINGS_META, displayValue, settingMeta } from "./meta.ts"
import { highlightParts, searchRows } from "./search.ts"
import { areaSummaries } from "./summaries.ts"

test("the nine areas keep the page's order and names, and old tab links land in one of them", () => {
  assert.deepEqual([...AREA_IDS], ["footage", "car", "network", "notifications", "integrations", "display", "updates", "security", "system"])
  assert.deepEqual(AREA_IDS.map((id) => AREA_NAMES[id]), [
    "Footage & Archive", "Car", "Network & Remote Access", "Notifications", "Integrations", "Display & Units",
    "Updates", "Security & Privacy", "System & Maintenance",
  ])
  assert.equal(isAreaId("car"), true)
  assert.equal(isAreaId("Car"), false)
  assert.equal(isAreaId(null), false)

  assert.equal(areaForTab("Device"), "updates")
  assert.equal(areaForTab("Car & Network"), "network")
  assert.equal(areaForTab("Community"), "integrations")
  assert.equal(areaForTab("Notifications & Community"), "integrations")
  assert.equal(areaForTab("System"), "system")
  assert.equal(areaForTab("Nope"), null)

  const from = (search: string) => areaFromParams(new URLSearchParams(search))
  assert.equal(from("area=display"), "display")
  assert.equal(from("tab=Car+%26+Network&travel=1"), "network")
  assert.equal(from("tab=Car%20%26%20Network"), "network")
  assert.equal(from("tab=System&wizard=archive"), "system")
  assert.equal(from("area=security&tab=Device"), "security", "the area wins over an old tab")
  assert.equal(from("area=nope&tab=Device"), "updates")
  assert.equal(from(""), null)
})

test("the metadata table says how each setting is saved and what changing it costs", () => {
  const setup = [
    "ARCHIVE_SYSTEM", "ARCHIVE_SERVER", "SHARE_NAME", "SHARE_USER", "SHARE_PASSWORD", "SHARE_DOMAIN", "CIFS_VERSION",
    "CIFS_NOSERVERINO", "NFS_VERSION", "RSYNC_SERVER", "RSYNC_USER", "RSYNC_PATH", "RSYNC_SSH_PORT", "RCLONE_DRIVE",
    "RCLONE_PATH", "CAM_SIZE", "MUSIC_SIZE", "MUSIC_SHARE_NAME", "LIGHTSHOW_SIZE", "BOOMBOX_SIZE", "DATA_DRIVE",
    "USE_EXFAT", "_KEEP_AWAKE_METHOD", "BLE_KEEP_AWAKE_ENABLED", "TESLAFI_API_TOKEN", "TESSIE_API_TOKEN", "TESSIE_VIN",
    "KEEP_AWAKE_WEBHOOK_URL", "SENTRY_CASE", "TESLA_BLE_VIN", "AP_SSID", "AP_PASS", "AP_IP",
    "TIME_ZONE", "RTC_BATTERY_ENABLED", "RTC_TRICKLE_CHARGE", "WEB_USERNAME", "WEB_PASSWORD",
  ]
  for (const key of setup) assert.equal(SETTINGS_META[key]?.kind, "setup", key)

  const live = [
    "TEMPERATURE_UNIT", "DRIVE_MAP_UNIT", "PRESSURE_UNIT", "SYSTEM_TEMPERATURE_UNIT", "TIRE_PSI_BANDS",
    "HOME_ASSISTANT_ENABLED", "NOTIFICATION_TITLE", "MOBILE_PUSH_ENABLED", "DISCORD_WEBHOOK_URL", "TELEGRAM_BOT_TOKEN",
    "NTFY_PRIORITY", "AWS_SNS_TOPIC_ARN", "DRIVE_MAP_ENABLED", "REPO", "BLE_ENABLED",
    // The Pi takes a new hostname as soon as it is saved.
    "SENTRYUSB_HOSTNAME",
    // The archive loop and the temperature monitor read these where they use them.
    "ARCHIVE_RECENTCLIPS", "ARCHIVE_RECENTCLIPS_DRIVING_ONLY", "ARCHIVE_SAVEDCLIPS", "ARCHIVE_SENTRYCLIPS",
    "ARCHIVE_TRACKMODECLIPS", "ARCHIVE_DELAY", "DISCONNECT_USB_DURING_ARCHIVE", "SNAPSHOT_INTERVAL", "DRIVE_MAP_WHILE_AWAY", "TEMPERATURE_WARNING",
    "TEMPERATURE_CAUTION", "TEMPERATURE_INTERVAL", "TEMPERATURE_POSTARCHIVE", "CPU_GOVERNOR", "DIRTY_BACKGROUND_BYTES",
    "RSYNC_CHOWN",
  ]
  for (const key of live) {
    assert.equal(SETTINGS_META[key]?.kind, "live", key)
    assert.ok(!SETTINGS_META[key].pref, key)
  }
  const prefs = [
    "storage_auto_repair", "storage_auto_force_repair", "keep_awake_webui_mode", "community_wraps_enabled",
    "community_chimes_enabled", "auto_install_stable_updates", "auto_update_check", "update_channel", "analytics_opt_in",
    "backup_location", "notify_archive_start", "notify_music_sync", "holiday_theme", "new_year_theme",
  ]
  assert.equal(Object.keys(SETTINGS_META).filter((key) => key.startsWith("notify_")).length, 11)
  assert.equal(SETTINGS_META.notify_rtc_battery.label, "Clock battery low")
  assert.equal(SETTINGS_META.BLE_ENABLED.area, "car")
  for (const key of prefs) assert.deepEqual([SETTINGS_META[key]?.kind, SETTINGS_META[key]?.pref], ["live", true], key)

  const destructive = Object.keys(SETTINGS_META).filter((key) => SETTINGS_META[key].destructive)
  assert.deepEqual(destructive.sort(), ["BOOMBOX_SIZE", "CAM_SIZE", "DATA_DRIVE", "LIGHTSHOW_SIZE", "MUSIC_SIZE", "USE_EXFAT"])
  for (const key of destructive) assert.equal(SETTINGS_META[key].kind, "setup", key)

  for (const key of ["SHARE_PASSWORD", "AP_PASS", "WEB_PASSWORD", "TESLAFI_API_TOKEN", "TESSIE_API_TOKEN", "KEEP_AWAKE_WEBHOOK_URL", "DISCORD_WEBHOOK_URL", "MATRIX_PASSWORD", "AWS_SECRET_ACCESS_KEY"]) {
    assert.equal(SETTINGS_META[key].secret, true, key)
  }
  for (const key of ["ARCHIVE_SERVER", "AP_SSID", "SHARE_USER", "TESSIE_VIN"]) assert.ok(!SETTINGS_META[key].secret, key)

  // The setup run ignores these two, so Settings does not offer them.
  assert.equal(SETTINGS_META.BRANCH, undefined)
  assert.equal(SETTINGS_META.INSTALL_USER_REQUESTED_PACKAGES, undefined)

  for (const id of Object.values(SETTINGS_META).map((meta) => meta.area)) assert.ok(isAreaId(id), id)

  // A setting the table does not list is read by where it lives.
  assert.deepEqual(settingMeta("SOME_NEW_KEY"), { kind: "setup", area: "system", label: "SOME_NEW_KEY" })
  assert.deepEqual(settingMeta("some_pref"), { kind: "live", area: "system", label: "some_pref", pref: true })
})

test("values are listed the way people read them, and secrets as dots", () => {
  assert.equal(displayValue("WEB_PASSWORD", "hunter2"), HIDDEN_VALUE)
  assert.equal(displayValue("WEB_PASSWORD", ""), "empty")
  assert.equal(displayValue("WEB_PASSWORD", undefined), "empty")
  assert.equal(displayValue("ARCHIVE_SYSTEM", "cifs"), "SMB")
  assert.equal(displayValue("USE_EXFAT", "false"), "Off")
  assert.equal(displayValue("SENTRY_CASE", "3"), "Off (periodic nudge)")
  assert.equal(displayValue("CAM_SIZE", "128G"), "128 GB")
  assert.equal(displayValue("CAM_SIZE", "128"), "128 GB")
  assert.equal(displayValue("MUSIC_SIZE", "512M"), "512 MB")
  assert.equal(displayValue("CAM_SIZE", "90%"), "90%")
  assert.equal(displayValue("ARCHIVE_SERVER", "nas.local"), "nas.local")
  assert.equal(displayValue("TEMPERATURE_WARNING", "68000"), "68.0 °C", "the file holds thousandths")
  assert.equal(displayValue("TEMPERATURE_CAUTION", "70.0"), "70.0 °C")
})

test("only the active settings of the Pi's reply are kept", () => {
  assert.deepEqual(activeConfig({
    CAM_SIZE: { value: "128G", active: true },
    MUSIC_SIZE: { value: "4G", active: false },
    AP_SSID: { value: "", active: true },
    PLAIN: "text",
    BROKEN: null,
  }), { CAM_SIZE: "128G", AP_SSID: "", PLAIN: "text" })
  assert.deepEqual(activeConfig(null), {})
  assert.deepEqual(activeConfig("nope"), {})
})

const original = {
  ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas.local", SHARE_NAME: "/USB", NFS_VERSION: "4.1",
  CAM_SIZE: "128G", USE_EXFAT: "true", TESLA_BLE_VIN: "5YJ3E1EA4JF000001", BLE_KEEP_AWAKE_ENABLED: "yes", SENTRY_CASE: "3",
  WEB_USERNAME: "pi", WEB_PASSWORD: "old", TEMPERATURE_UNIT: "C", DISCORD_WEBHOOK_URL: "https://discord.example/hook",
}

test("pending lists what the draft changes: label, from and to, secrets as dots", () => {
  assert.deepEqual(pendingChanges(original, { ...original }), [])
  assert.deepEqual(pendingChanges(original, { ...original, CAM_SIZE: "128" }), [], "128 and 128G are one size")
  assert.deepEqual(pendingChanges(original, { ...original, MUSIC_SIZE: "" }), [], "unset and empty are the same")
  assert.deepEqual(pendingChanges({ TEMPERATURE_WARNING: "68000" }, { TEMPERATURE_WARNING: "68.0" }), [], "68000 and 68.0 are one temperature")
  assert.deepEqual(pendingChanges({ TEMPERATURE_WARNING: "68000" }, { TEMPERATURE_WARNING: "70.0" }).map((change) => [change.from, change.to]),
    [["68.0 °C", "70.0 °C"]])

  const draft = {
    ...original, CAM_SIZE: "200", WEB_PASSWORD: "new", ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "",
    _KEEP_AWAKE_METHOD: "tessie", BLE_KEEP_AWAKE_ENABLED: "no", TESSIE_API_TOKEN: "t", TESSIE_VIN: "5YJ",
    SOME_NEW_KEY: "x",
  }
  assert.deepEqual(pendingChanges(original, draft), [
    { key: "ARCHIVE_SYSTEM", label: "Archive to", area: "footage", from: "NFS", to: "SMB", destructive: false },
    { key: "ARCHIVE_SERVER", label: "Archive server", area: "footage", from: "nas.local", to: "empty", destructive: false },
    { key: "CAM_SIZE", label: "Dashcam size", area: "footage", from: "128 GB", to: "200 GB", destructive: true },
    { key: "_KEEP_AWAKE_METHOD", label: "Keep awake while archiving", area: "car", from: "Bluetooth", to: "Tessie", destructive: false },
    { key: "TESSIE_API_TOKEN", label: "Tessie token", area: "car", from: "empty", to: HIDDEN_VALUE, destructive: false },
    { key: "TESSIE_VIN", label: "Tessie VIN", area: "car", from: "empty", to: "5YJ", destructive: false },
    { key: "WEB_PASSWORD", label: "Web password", area: "security", from: HIDDEN_VALUE, to: HIDDEN_VALUE, destructive: false },
    { key: "SOME_NEW_KEY", label: "SOME_NEW_KEY", area: "system", from: "empty", to: "x", destructive: false },
  ], "in the table's order; the Bluetooth flag follows the method and is not listed on its own")

  // Turning the access point off clears its three keys; the switch itself is listed too.
  const ap = { AP_SSID: "Car", AP_PASS: "longenough", AP_IP: "192.168.66.1" }
  assert.deepEqual(pendingChanges(ap, { AP_SSID: "", AP_PASS: "", AP_IP: "" }).map((change) => [change.key, change.from, change.to]), [
    ["_AP_ENABLED", "On", "Off"],
    ["AP_SSID", "Car", "empty"],
    ["AP_PASS", HIDDEN_VALUE, "empty"],
    ["AP_IP", "192.168.66.1", "empty"],
  ])
})

test("the draft is rebuilt on what the Pi holds now, keeping only what was staged", () => {
  const draft = { ...original, CAM_SIZE: "200", ARCHIVE_SERVER: "", _KEEP_AWAKE_METHOD: "none" }
  assert.deepEqual(stagedChanges(original, draft), { CAM_SIZE: "200", ARCHIVE_SERVER: "", _KEEP_AWAKE_METHOD: "none" })
  // Meanwhile another part of the app changed the units and turned Bluetooth data on.
  const now = { ...original, TEMPERATURE_UNIT: "F", BLE_ENABLED: "yes" }
  assert.deepEqual(rebaseDraft(now, original, draft), { ...now, CAM_SIZE: "200", ARCHIVE_SERVER: "", _KEEP_AWAKE_METHOD: "none" })
  assert.deepEqual(rebaseDraft(now, original, { ...original }), now, "nothing staged: the draft is the Pi's copy")
})

test("a live save sends the whole active config with the change on top", () => {
  const active = { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs", NOTIFICATION_TITLE: "Car", DISCORD_WEBHOOK_URL: "https://d", DISCORD_ENABLED: "true" }
  assert.deepEqual(liveSaveBody(active, { DRIVE_MAP_ENABLED: "false" }), { ...active, DRIVE_MAP_ENABLED: "false" })
  // A threshold goes to the file in thousandths of a degree, as the Pi reads it.
  assert.equal(liveSaveBody(active, { TEMPERATURE_WARNING: "68.0" }).TEMPERATURE_WARNING, "68000")
  assert.equal(liveSaveBody({ ...active, TEMPERATURE_CAUTION: "55000" }, { ARCHIVE_DELAY: "30" }).TEMPERATURE_CAUTION, "55000")
  assert.deepEqual(liveSaveBody(active, { NOTIFICATION_TITLE: "" }),
    { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs", DISCORD_WEBHOOK_URL: "https://d", DISCORD_ENABLED: "true" },
    "an emptied setting is left out, which turns it off in the file")
  assert.deepEqual(liveSaveBody(active, { DISCORD_WEBHOOK_URL: "" }),
    { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs", NOTIFICATION_TITLE: "Car", DISCORD_ENABLED: "false" },
    "a provider goes off with its last required field")
  const telegram = liveSaveBody(active, { TELEGRAM_CHAT_ID: "1" })
  assert.equal(telegram.TELEGRAM_ENABLED, "true")
  assert.equal(telegram.DISCORD_ENABLED, "true", "other providers' flags are left as the file has them")
  assert.equal("PUSHOVER_ENABLED" in telegram, false)
  assert.deepEqual(liveSaveBody({}, { _KEEP_AWAKE_METHOD: "ble", REPO: "me" }), { REPO: "me" }, "editing-only keys are never sent")
})

test("the review shows errors first, then the space rejection, then data loss, else the changes", () => {
  const clean = reviewDraft(original, { ...original, SHARE_NAME: "/cam" })
  assert.deepEqual(clean.errors, [])
  assert.deepEqual(clean.destructive, [])
  assert.deepEqual(reviewView(clean, null), { kind: "changes", pending: clean.pending, safe: true })
  assert.deepEqual(reviewView(clean, "Disk images need 200 GB"), { kind: "space", message: "Disk images need 200 GB", pending: clean.pending })

  const invalid = reviewDraft(original, { ...original, ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "", WEB_PASSWORD: "", CAM_SIZE: "200" })
  assert.deepEqual(invalid.errors, ["Archive Server is required.", "Web Password is required when a Web Username is set."])
  assert.deepEqual(reviewView(invalid, "Disk images need 200 GB"), { kind: "errors", errors: invalid.errors },
    "errors come before the space rejection and the data-loss warning")

  const bigger = reviewDraft(original, { ...original, CAM_SIZE: "200", SHARE_NAME: "/cam", TIME_ZONE: "auto" })
  assert.deepEqual(bigger.destructive.map((change) => [change.key, change.label]), [["CAM_SIZE", "Dashcam drive (live clips inside)"]])
  assert.match(bigger.destructive[0].reason, /^CAM_SIZE changed from 128G to 200G\. Live clips currently inside the dashcam drive will be lost\./)
  assert.deepEqual(reviewView(bigger, null), { kind: "destructive", changes: bigger.destructive, others: 2 })
  assert.equal(reviewView(bigger, "No room").kind, "space", "the space rejection comes before the data-loss warning")

  // A filesystem change stands for the drive sizes too.
  const fat = reviewView(reviewDraft(original, { ...original, USE_EXFAT: "false", CAM_SIZE: "200", TIME_ZONE: "auto" }), null)
  assert.equal(fat.kind, "destructive")
  assert.deepEqual(fat.kind === "destructive" && [fat.changes.map((change) => change.label), fat.others], [["All drives"], 1])

  // With no archive system in the file there is no archive, as the Pi reads it.
  assert.deepEqual(reviewDraft({ CAM_SIZE: "40G" }, { CAM_SIZE: "40G", TIME_ZONE: "auto" }).errors, [])
  assert.deepEqual(reviewDraft({}, { TIME_ZONE: "auto" }).errors, ["Dashcam drive size must be greater than 0 GB."])
})

test("a newly chosen data drive is listed as data loss, and leaving one is never called safe", () => {
  const chosen = reviewDraft(original, { ...original, DATA_DRIVE: "/dev/sdb" })
  assert.deepEqual(chosen.destructive, [
    { key: "DATA_DRIVE", label: "External data drive: /dev/sdb", reason: "WARNING: The selected drive will be wiped." },
  ])
  const swapped = reviewDraft({ ...original, DATA_DRIVE: "/dev/sda" }, { ...original, DATA_DRIVE: "/dev/sdb" })
  assert.equal(swapped.destructive.length, 1, "the wizard's own entry is not doubled")
  assert.match(swapped.destructive[0].reason, /^DATA_DRIVE changed from \/dev\/sda to \/dev\/sdb\./)

  const removed = reviewView(reviewDraft({ ...original, DATA_DRIVE: "/dev/sda" }, { ...original, DATA_DRIVE: "" }), null)
  assert.deepEqual([removed.kind, removed.kind === "changes" && removed.safe], ["changes", false])
})

test("skipping the data-affecting changes puts them back and keeps the rest", () => {
  const draft = { ...original, CAM_SIZE: "200", MUSIC_SIZE: "8", DATA_DRIVE: "/dev/sdb", SHARE_NAME: "/cam" }
  assert.deepEqual(withoutDestructive(original, draft), { ...original, SHARE_NAME: "/cam" })
  assert.deepEqual(pendingChanges(original, withoutDestructive(original, draft)).map((change) => change.key), ["SHARE_NAME"])

  // A filesystem change takes the sizes back with it.
  assert.deepEqual(withoutDestructive(original, { ...original, USE_EXFAT: "false", CAM_SIZE: "200", TIME_ZONE: "auto" }),
    { ...original, TIME_ZONE: "auto" })
  assert.deepEqual(withoutDestructive(original, { ...original, SHARE_NAME: "/cam" }), { ...original, SHARE_NAME: "/cam" })
})

/** A fake Pi: its config file, its preference store, and every request made. */
function fakePi(t: { after: (fn: () => void) => void }, file: Record<string, string>, prefs: Record<string, unknown> = {}) {
  const oldFetch = globalThis.fetch
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  const pi = {
    file: { ...file },
    prefs: { ...prefs },
    calls: [] as { url: string; method: string; body: unknown; cache?: string }[],
    events: [] as string[],
    /** Requests that fail, by "METHOD url". */
    failing: new Set<string>(),
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true, value: { dispatchEvent: (event: Event) => { pi.events.push(event.type); return true } },
  })
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    pi.calls.push({ url, method, body, cache: init?.cache })
    if (pi.failing.has(`${method} ${url}`)) return new Response("", { status: 500 })
    if (url === "/api/setup/config" && method === "GET") {
      return Response.json(Object.fromEntries(Object.entries(pi.file).map(([key, value]) => [key, { value, active: true }])))
    }
    if (url === "/api/setup/config" && method === "PUT") {
      // As the Pi does: a key the body leaves out is no longer active.
      pi.file = body
      return Response.json({ success: true })
    }
    if (url === "/api/config/preference" && method === "GET") return Response.json(pi.prefs)
    if (url === "/api/config/preference" && method === "PUT") {
      pi.prefs[body.key] = body.value
      return Response.json({ success: true })
    }
    return Response.json({})
  }
  resetConfigDraftForTests()
  t.after(() => {
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else Reflect.deleteProperty(globalThis, "window")
  })
  return pi
}

test("the store loads the config and preferences once it has a listener", async (t) => {
  const pi = fakePi(t, { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "none" }, { analytics_opt_in: true })
  assert.equal(configDraft.getState().status, "idle")
  let notified = 0
  const unsubscribe = configDraft.subscribe(() => { notified++ })
  assert.equal(configDraft.getState().status, "loading")
  assert.equal(await configDraft.load(), true)
  assert.deepEqual(configDraft.getState(), {
    status: "ready", loadError: null, error: null,
    original: { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "none" }, draft: { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "none" },
    prefs: { analytics_opt_in: true },
  })
  assert.ok(notified >= 2)
  assert.deepEqual(pi.calls.map((call) => [call.method, call.url, call.cache]), [
    ["GET", "/api/setup/config", "no-store"], ["GET", "/api/config/preference", "no-store"],
  ], "one read, shared by the listener and the caller, and never from the browser cache")
  unsubscribe()

  pi.failing.add("GET /api/setup/config")
  assert.equal(await configDraft.load(), false)
  assert.equal(configDraft.getState().status, "ready", "a failed re-read keeps the last good copy")

  resetConfigDraftForTests()
  assert.equal(await configDraft.load(), false)
  assert.deepEqual([configDraft.getState().status, configDraft.getState().loadError], ["error", "Couldn't load settings."])
})

test("a live setting saves at once with the full active config, and is put back if the save fails", async (t) => {
  const pi = fakePi(t, { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs", DRIVE_MAP_ENABLED: "true" })
  await configDraft.load()
  // Another part of the app saves a setting after Settings read the file.
  pi.file.BLE_ENABLED = "yes"
  pi.calls.length = 0

  const saving = configDraft.setLive("DRIVE_MAP_ENABLED", "false")
  assert.equal(configDraft.getState().original.DRIVE_MAP_ENABLED, "false", "shown before the Pi answers")
  assert.equal(configDraft.getState().draft.DRIVE_MAP_ENABLED, "false")
  assert.equal(await saving, true)
  assert.deepEqual(pi.calls.map((call) => [call.method, call.url]), [["GET", "/api/setup/config"], ["PUT", "/api/setup/config"]])
  assert.deepEqual(pi.calls[1].body, { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs", DRIVE_MAP_ENABLED: "false", BLE_ENABLED: "yes" },
    "every active key goes back, the other save's included, so the Pi comments nothing out")
  assert.deepEqual(configDraft.pending(), [], "a live save is never a pending change")

  pi.failing.add("PUT /api/setup/config")
  assert.equal(await configDraft.setLive("DRIVE_MAP_ENABLED", "true"), false)
  assert.equal(configDraft.getState().original.DRIVE_MAP_ENABLED, "false", "put back")
  assert.equal(configDraft.getState().draft.DRIVE_MAP_ENABLED, "false")
  assert.equal(configDraft.getState().error, "Couldn't save Map drives after archive. Try again.")
  assert.equal(pi.file.DRIVE_MAP_ENABLED, "false")

  pi.failing.clear()
  assert.equal(await configDraft.setLiveMany({ TEMPERATURE_UNIT: "F", DRIVE_MAP_UNIT: "mi" }), true)
  assert.equal(configDraft.getState().error, null, "the next save clears the error")
  assert.deepEqual([pi.file.TEMPERATURE_UNIT, pi.file.DRIVE_MAP_UNIT], ["F", "mi"])

  // A setting that could not be read back is not written blind.
  pi.failing.add("GET /api/setup/config")
  pi.calls.length = 0
  assert.equal(await configDraft.setLive("REPO", "me"), false)
  assert.deepEqual(pi.calls.map((call) => call.method), ["GET"])
  assert.equal(configDraft.getState().error, "Couldn't save Update source. Try again.")
  configDraft.clearError()
  assert.equal(configDraft.getState().error, null)
})

test("a live save does not send or disturb what is staged", async (t) => {
  const pi = fakePi(t, { CAM_SIZE: "128G", ARCHIVE_SYSTEM: "nfs" })
  await configDraft.load()
  configDraft.stage("CAM_SIZE", "200")
  assert.equal(await configDraft.setLive("DRIVE_MAP_ENABLED", "false"), true)
  assert.equal(pi.file.CAM_SIZE, "128G", "the staged size waits for the setup run")
  assert.deepEqual(configDraft.pending().map((change) => change.key), ["CAM_SIZE"])
  assert.equal(configDraft.getState().draft.DRIVE_MAP_ENABLED, "false")
})

test("preferences save through the preference store, one key at a time", async (t) => {
  const pi = fakePi(t, { CAM_SIZE: "128G" }, { analytics_opt_in: false })
  await configDraft.load()
  pi.calls.length = 0

  assert.equal(await configDraft.setLive("analytics_opt_in", true), true)
  assert.deepEqual(pi.calls, [{ url: "/api/config/preference", method: "PUT", body: { key: "analytics_opt_in", value: true }, cache: undefined }])
  assert.equal(configDraft.getState().prefs.analytics_opt_in, true)
  assert.deepEqual(pi.events, [])

  assert.equal(await configDraft.setLive("community_wraps_enabled", "disabled"), true)
  assert.deepEqual(pi.events, ["community-prefs-changed"], "the sidebar is told when Community changes")

  pi.failing.add("PUT /api/config/preference")
  const saving = configDraft.setLive("analytics_opt_in", false)
  assert.equal(configDraft.getState().prefs.analytics_opt_in, false)
  assert.equal(await saving, false)
  assert.equal(configDraft.getState().prefs.analytics_opt_in, true, "put back")
  assert.equal(configDraft.getState().error, "Couldn't save Device counting. Try again.")
  assert.equal(await configDraft.setLive("backup_location", "local"), false)
  assert.equal("backup_location" in configDraft.getState().prefs, false, "a preference that was not set is unset again")
})

test("staging changes the draft only, until it is discarded or applied", async (t) => {
  const pi = fakePi(t, { ...original })
  await configDraft.load()
  pi.calls.length = 0

  configDraft.stage("CAM_SIZE", "200")
  configDraft.stageMany({ SHARE_NAME: "/cam", TIME_ZONE: "auto" })
  configDraft.change("WEB_PASSWORD", "new")
  assert.deepEqual(pi.calls, [], "nothing is sent")
  assert.deepEqual(configDraft.getState().original, original)
  assert.deepEqual(configDraft.pending().map((change) => [change.key, change.from, change.to]), [
    ["SHARE_NAME", "/USB", "/cam"], ["CAM_SIZE", "128 GB", "200 GB"], ["TIME_ZONE", "empty", "Detect automatically"],
    ["WEB_PASSWORD", HIDDEN_VALUE, HIDDEN_VALUE],
  ])
  assert.deepEqual(configDraft.review().destructive.map((change) => change.key), ["CAM_SIZE"])

  configDraft.skipDestructive()
  assert.deepEqual(configDraft.pending().map((change) => change.key), ["SHARE_NAME", "TIME_ZONE", "WEB_PASSWORD"])

  // Reading the Pi again keeps what is staged, on top of what it holds now.
  pi.file.TEMPERATURE_UNIT = "F"
  await configDraft.load()
  assert.equal(configDraft.getState().draft.TEMPERATURE_UNIT, "F")
  assert.deepEqual(configDraft.pending().map((change) => change.key), ["SHARE_NAME", "TIME_ZONE", "WEB_PASSWORD"])

  configDraft.discard()
  assert.deepEqual(configDraft.pending(), [])
  assert.deepEqual(configDraft.getState().draft, configDraft.getState().original)

  // A setting the Pi takes at once waits in the draft too. Saving it is
  // one write, with no setup run.
  pi.calls.length = 0
  configDraft.change("REPO", "me")
  assert.deepEqual(pi.calls.filter((call) => !call.startsWith("GET ")), [], "nothing is sent")
  assert.deepEqual(configDraft.pending().map((change) => change.key), ["REPO"])
  assert.equal(draftNeedsRestart(configDraft.getState().original, configDraft.getState().draft), false)
  assert.equal(await configDraft.saveStaged(), true)
  assert.equal(pi.file.REPO, "me")
  assert.deepEqual(configDraft.pending(), [])
  configDraft.stage("CAM_SIZE", "200")
  assert.equal(draftNeedsRestart(configDraft.getState().original, configDraft.getState().draft), true)
  configDraft.discard()

  // Once a setup run has saved the draft, nothing is pending.
  configDraft.stageMany({ ARCHIVE_SERVER: "", _KEEP_AWAKE_METHOD: "none", SHARE_NAME: "/cam" })
  configDraft.markApplied()
  assert.deepEqual(configDraft.pending(), [])
  assert.equal(configDraft.getState().original.SHARE_NAME, "/cam")
  assert.equal("ARCHIVE_SERVER" in configDraft.getState().original, false)
  assert.equal("_KEEP_AWAKE_METHOD" in configDraft.getState().original, false)
})

test("search finds rows by label, hint, group and area name, grouped by area", () => {
  const areas = [
    { area: "footage" as const, rows: [
      { id: "CAM_SIZE", label: "Dashcam", group: "Drives the car sees" },
      { id: "SNAPSHOT_INTERVAL", label: "Snapshot interval", group: "Advanced", hint: "About 2 min shorter than the car's Recent Clips retention" },
    ] },
    { area: "car" as const, rows: [
      { id: "TESLA_BLE_VIN", label: "Vehicle VIN", group: "Bluetooth" },
      { id: "pairing", label: "Pairing", group: "Bluetooth", keywords: "re-pair key card" },
    ] },
    { area: "display" as const, rows: [{ id: "TIME_ZONE", label: "Time zone", group: "Region" }] },
  ]
  assert.deepEqual(searchRows(areas, ""), [])
  assert.deepEqual(searchRows(areas, "   "), [])
  assert.deepEqual(searchRows(areas, "dashcam"), [{ area: "footage", ids: ["CAM_SIZE"] }])
  assert.deepEqual(searchRows(areas, "RETENTION"), [{ area: "footage", ids: ["SNAPSHOT_INTERVAL"] }], "by hint, any case")
  assert.deepEqual(searchRows(areas, "bluetooth"), [{ area: "car", ids: ["TESLA_BLE_VIN", "pairing"] }], "by group")
  assert.deepEqual(searchRows(areas, " car "), [
    { area: "footage", ids: ["CAM_SIZE", "SNAPSHOT_INTERVAL"] },
    { area: "car", ids: ["TESLA_BLE_VIN", "pairing"] },
  ], "by area name, and by a word in a group title or hint, in the page's order")
  assert.deepEqual(searchRows(areas, "key card"), [{ area: "car", ids: ["pairing"] }], "by keyword")
  assert.deepEqual(searchRows(areas, "nothing like this"), [])

  assert.deepEqual(highlightParts("Snapshot interval", "SHOT"), [
    { text: "Snap", match: false }, { text: "shot", match: true }, { text: " interval", match: false },
  ])
  assert.deepEqual(highlightParts("Dashcam", "dash"), [{ text: "Dash", match: true }, { text: "cam", match: false }])
  assert.deepEqual(highlightParts("Dashcam", "zone"), [{ text: "Dashcam", match: false }])
  assert.deepEqual(highlightParts("Dashcam", ""), [{ text: "Dashcam", match: false }])
})

test("each area's one-line summary is made from what the page already knows", () => {
  const units = { tempF: false, systemTempF: false, km: true, pressureBar: false }
  const input = {
    config: { ...original, MOBILE_PUSH_ENABLED: "true", TELEGRAM_CHAT_ID: "1" },
    prefs: { analytics_opt_in: true, notify_archive_start: "false", notify_drives: false, notify_update: "true" },
    status: {
      total_space: "1000", free_space: "50", uptime: "85680.5", cpu_temp: "52400", sbc_model: "Raspberry Pi 5 Model B Rev 1.0",
      wifi_ssid: "Home", wifi_adapters: [{ connected: false }, { connected: true, band: "5 GHz", signal_dbm: -62 }], ether_speed: "Unknown!",
    },
    version: "2026.49.4", updateAvailable: false, units,
  }
  assert.deepEqual(areaSummaries(input), {
    footage: "NFS 4.1 · 95% full",
    car: "Keep awake: Bluetooth",
    network: "Wi-Fi 5 GHz, -62 dBm",
    notifications: "Mobile push, Discord · 9 of 11 events",
    integrations: "Home Assistant on",
    display: "°C · km · psi",
    updates: "v2026.49.4 · up to date",
    security: "Web login on · device counting on",
    system: "Pi 5 · up 23 h · 52 °C",
  })

  const bare = areaSummaries({
    config: { HOME_ASSISTANT_ENABLED: "false" }, prefs: {}, status: null, version: null, updateAvailable: false,
    units: { tempF: true, systemTempF: true, km: false, pressureBar: true },
  })
  assert.deepEqual(bare, {
    footage: "No archive", car: "Keep awake off", network: "", notifications: "Off", integrations: "Home Assistant off",
    display: "°F · mi · bar", updates: "", security: "No web login · device counting off", system: "",
  })

  const with_ = (patch: Partial<typeof input>) => areaSummaries({ ...input, ...patch })
  assert.equal(with_({ version: "v2026.49.4", updateAvailable: true }).updates, "v2026.49.4 · update available")
  assert.equal(with_({ version: "2026.49.5d" }).updates, "v2026.49.5d · developer build")
  assert.equal(with_({ status: { ether_speed: "1000Mb/s" } }).network, "Ethernet")
  assert.equal(with_({ status: {} }).network, "Not connected")
  assert.equal(with_({ status: { uptime: "300", cpu_temp: "52400" }, units: { ...units, systemTempF: true } }).system, "up 5 min · 126 °F")
  assert.equal(with_({ config: { ARCHIVE_SYSTEM: "cifs" }, status: null }).footage, "SMB")
})
