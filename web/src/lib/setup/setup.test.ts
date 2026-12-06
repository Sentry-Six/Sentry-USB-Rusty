import assert from "node:assert/strict"
import test from "node:test"
import { applySetup } from "./apply.ts"
import { detectDestructiveChanges, destructiveKeys, revertDestructiveChanges } from "./destructive.ts"
import { buildConfigBody } from "./requestBody.ts"
import {
  archiveError, configErrors, getStepError, keepAwakeError, keepAwakeMethod, networkError,
  notificationsError, securityError, storageError,
} from "./validation.ts"

test("each step's validation returns the wizard's error strings", () => {
  assert.equal(networkError({}), null)
  assert.equal(networkError({ AP_SSID: "Car", AP_PASS: "short" }), "WiFi Access Point password must be at least 8 characters.")
  assert.equal(networkError({ AP_SSID: "Car", AP_PASS: "longenough" }), null)

  for (const size of [undefined, "", "0", "0G", "abc", "-4"]) {
    assert.equal(storageError(size === undefined ? {} : { CAM_SIZE: size }), "Dashcam drive size must be greater than 0 GB.", String(size))
  }
  assert.equal(storageError({ CAM_SIZE: "40G" }), null)

  assert.equal(archiveError({ ARCHIVE_SYSTEM: "none" }), null)
  assert.equal(archiveError({}), "Archive Server is required.", "an unset system is validated as SMB")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "nas" }), "Share Name is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "nas", SHARE_NAME: "cam" }), "Username is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "nas", SHARE_NAME: "cam", SHARE_USER: "u" }), "Password is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "nas", SHARE_NAME: "cam", SHARE_USER: "u", SHARE_PASSWORD: "p" }), null)
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rsync" }), "Server is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rsync", RSYNC_SERVER: "nas" }), "Username is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rsync", RSYNC_SERVER: "nas", RSYNC_USER: "u" }), "Remote Path is required.")
  const rsync = { ARCHIVE_SYSTEM: "rsync", RSYNC_SERVER: "nas", RSYNC_USER: "u", RSYNC_PATH: "/cam" }
  assert.equal(archiveError(rsync), null)
  assert.equal(archiveError({ ...rsync, RSYNC_SSH_PORT: "ssh" }), "SSH Port must be a number.")
  assert.equal(archiveError({ ...rsync, RSYNC_SSH_PORT: "70000" }), "SSH Port must be between 1 and 65535.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rclone" }), "Remote Name is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rclone", RCLONE_DRIVE: "gdrive" }), "Remote Path is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "rclone", RCLONE_DRIVE: "gdrive", RCLONE_PATH: "/cam" }),
    "Archive Server (for connectivity check) is required for rclone.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "nfs" }), "NFS Server is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas" }), "Export Path is required.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas", SHARE_NAME: "/cam", NFS_VERSION: "4" }), "NFS Version must be 3 or 4.1.")
  assert.equal(archiveError({ ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas", SHARE_NAME: "/cam", NFS_VERSION: "4.1" }), null)

  assert.equal(notificationsError({ TELEGRAM_CHAT_ID: "1" }), "Complete all required fields for Telegram.")
  assert.equal(notificationsError({ TELEGRAM_CHAT_ID: "1", TELEGRAM_BOT_TOKEN: "t", DISCORD_WEBHOOK_URL: "https://d" }), null)
  assert.equal(notificationsError({ AWS_REGION: "us-east-1" }), "Complete all required fields for AWS SNS.")

  assert.equal(securityError({ WEB_USERNAME: "pi" }), "Web Password is required when a Web Username is set.")
  assert.equal(securityError({ WEB_PASSWORD: "secret" }), "Web Username is required when a Web Password is set.")
  assert.equal(securityError({ WEB_USERNAME: "pi", WEB_PASSWORD: "secret" }), null)
  assert.equal(securityError({}), null)
})

test("keep-awake validation follows the chosen method, and a bare VIN is not Bluetooth keep-awake", () => {
  assert.equal(keepAwakeMethod({ TESLA_BLE_VIN: "5YJ" }), "none")
  assert.equal(keepAwakeMethod({ TESLA_BLE_VIN: "5YJ", BLE_KEEP_AWAKE_ENABLED: "yes" }), "ble")
  assert.equal(keepAwakeMethod({ TESSIE_API_TOKEN: "t" }), "tessie")
  assert.equal(keepAwakeMethod({ TESSIE_API_TOKEN: "t", _KEEP_AWAKE_METHOD: "webhook" }), "webhook")
  assert.equal(keepAwakeError({ TESLA_BLE_VIN: "5YJ" }), null)
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "ble" }), "Vehicle VIN is required for Bluetooth LE.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "teslafi" }), "TeslaFi API Token is required.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "tessie" }), "Tessie API Token is required.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "tessie", TESSIE_API_TOKEN: "t" }), "Vehicle VIN is required for Tessie.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "webhook" }), "Webhook URL is required.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "webhook", KEEP_AWAKE_WEBHOOK_URL: "ha.local/hook" }),
    "Webhook URL must start with http:// or https://.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "webhook", KEEP_AWAKE_WEBHOOK_URL: "https://ha.local/hook" }),
    "Sentry Mode behavior must be selected.")
  assert.equal(keepAwakeError({ _KEEP_AWAKE_METHOD: "webhook", KEEP_AWAKE_WEBHOOK_URL: "https://ha.local/hook", SENTRY_CASE: "1" }), null)
})

test("the wizard's step gate keeps its step order and privacy messages", () => {
  const valid = { CAM_SIZE: "40", ARCHIVE_SYSTEM: "none" }
  assert.equal(getStepError(1, valid, false, false), "Confirming this device's setup status…")
  assert.equal(getStepError(1, { ...valid, _analytics_saving: "true" }, false, true), "Saving your privacy choice…")
  assert.equal(getStepError(1, valid, false, true), "Load your privacy settings to continue.")
  assert.equal(getStepError(1, { ...valid, _analytics_ready: "true" }, false, true), null)
  assert.equal(getStepError(1, valid, true, true), null)
  assert.equal(getStepError(2, { AP_SSID: "Car" }, true, true), "WiFi Access Point password must be at least 8 characters.")
  assert.equal(getStepError(3, {}, true, true), "Dashcam drive size must be greater than 0 GB.")
  assert.equal(getStepError(4, {}, true, true), null)
  assert.equal(getStepError(5, {}, true, true), "Archive Server is required.")
  assert.equal(getStepError(6, { _KEEP_AWAKE_METHOD: "ble" }, true, true), "Vehicle VIN is required for Bluetooth LE.")
  assert.equal(getStepError(7, { IFTTT_KEY: "k" }, true, true), "Complete all required fields for IFTTT.")
  assert.equal(getStepError(8, { WEB_USERNAME: "pi" }, true, true), "Web Password is required when a Web Username is set.")
  for (const step of [0, 9, 10]) assert.equal(getStepError(step, {}, true, true), null)
})

test("all errors are listed together in step order", () => {
  assert.deepEqual(configErrors({ CAM_SIZE: "40", ARCHIVE_SYSTEM: "none" }), [])
  assert.deepEqual(configErrors({ AP_SSID: "Car", ARCHIVE_SYSTEM: "nfs", WEB_USERNAME: "pi" }), [
    "WiFi Access Point password must be at least 8 characters.",
    "Dashcam drive size must be greater than 0 GB.",
    "NFS Server is required.",
    "Web Password is required when a Web Username is set.",
  ])
})

test("destructive changes keep their labels and reasons", () => {
  const original = { CAM_SIZE: "40G", MUSIC_SIZE: "4G", USE_EXFAT: "true", DATA_DRIVE: "/dev/sda" }
  assert.deepEqual(detectDestructiveChanges({ ...original, CAM_SIZE: "64" }, undefined), [], "first-time setup has nothing to lose")
  assert.deepEqual(detectDestructiveChanges({ ...original, CAM_SIZE: "40", ARCHIVE_SERVER: "nas" }, original), [], "40 and 40G are the same size")
  assert.deepEqual(detectDestructiveChanges({ ...original, CAM_SIZE: "64G", MUSIC_SIZE: "", LIGHTSHOW_SIZE: "1G" }, original), [
    { key: "CAM_SIZE", label: "Dashcam drive (live clips inside)",
      reason: "CAM_SIZE changed from 40G to 64G. Live clips currently inside the dashcam drive will be lost. Snapshots (in /backingfiles/snapshots) and other drives are not affected." },
    { key: "MUSIC_SIZE", label: "Music drive",
      reason: "Size changed from 4G to 0G — only this drive's image will be recreated. Other drives and snapshots are not affected." },
    { key: "LIGHTSHOW_SIZE", label: "Lightshow drive",
      reason: "Size changed from 0G to 1G — only this drive's image will be recreated. Other drives and snapshots are not affected." },
  ])
  assert.deepEqual(detectDestructiveChanges({ ...original, DATA_DRIVE: "/dev/sdb" }, original), [{
    key: "DATA_DRIVE", label: "External data drive: /dev/sdb",
    reason: "DATA_DRIVE changed from /dev/sda to /dev/sdb. The new drive will be formatted (everything currently on it will be lost). " +
      "Your old drive (/dev/sda) will be left untouched and unmounted — disconnect it before re-running setup if it's still plugged in.",
  }])
  assert.deepEqual(detectDestructiveChanges({ ...original, DATA_DRIVE: "" }, original), [], "clearing the data drive formats nothing")
  assert.deepEqual(detectDestructiveChanges({ ...original, USE_EXFAT: "false", CAM_SIZE: "64G" }, original), [{
    key: "USE_EXFAT", label: "All drives",
    reason: "Filesystem type changed from exFAT to FAT32 — all drive images will be recreated. Snapshots in /backingfiles/snapshots are not affected.",
  }], "a filesystem change stands for every drive, so sizes are not listed again")
  assert.deepEqual(detectDestructiveChanges({ CAM_SIZE: "40G" }, { CAM_SIZE: "40G" }), [], "an unset filesystem reads as exFAT on both sides")
})

test("skipping data-affecting changes reverts every one of them and keeps the rest", () => {
  const original = { CAM_SIZE: "40G", MUSIC_SIZE: "4G", USE_EXFAT: "true", DATA_DRIVE: "/dev/sda", ARCHIVE_SERVER: "old" }
  const sizes = { ...original, CAM_SIZE: "64G", BOOMBOX_SIZE: "1G", DATA_DRIVE: "/dev/sdb", ARCHIVE_SERVER: "new" }
  const safeSizes = revertDestructiveChanges(sizes, original, detectDestructiveChanges(sizes, original))
  assert.deepEqual(safeSizes, { ...original, BOOMBOX_SIZE: "", ARCHIVE_SERVER: "new" })
  assert.deepEqual(detectDestructiveChanges(safeSizes, original), [])

  // The dialog lists a filesystem change as "All drives" and leaves the
  // sizes out; skipping it must put the sizes back too.
  const exfat = { ...original, USE_EXFAT: "false", CAM_SIZE: "64G", LIGHTSHOW_SIZE: "2G", ARCHIVE_SERVER: "new" }
  const listed = detectDestructiveChanges(exfat, original)
  assert.deepEqual(destructiveKeys(listed), ["USE_EXFAT", "CAM_SIZE", "MUSIC_SIZE", "LIGHTSHOW_SIZE", "BOOMBOX_SIZE"])
  const safeExfat = revertDestructiveChanges(exfat, original, listed)
  assert.deepEqual(safeExfat, { ...original, LIGHTSHOW_SIZE: "", BOOMBOX_SIZE: "", ARCHIVE_SERVER: "new" })
  assert.deepEqual(detectDestructiveChanges(safeExfat, original), [])

  const unset = { CAM_SIZE: "40G" }
  // Unset means FAT32, as the Pi reads it, so turning exFAT on is a change.
  const turnedOn = { CAM_SIZE: "40G", USE_EXFAT: "true" }
  assert.equal(detectDestructiveChanges(turnedOn, unset).length, 1)
  assert.equal(revertDestructiveChanges(turnedOn, unset, detectDestructiveChanges(turnedOn, unset)).USE_EXFAT, "false",
    "a filesystem that was never set goes back to the Pi's default")
  assert.deepEqual(detectDestructiveChanges({ CAM_SIZE: "40G", USE_EXFAT: "false" }, unset), [])
})

test("the request body is what the config file stores", () => {
  const body = buildConfigBody({
    _KEEP_AWAKE_METHOD: "ble", _community_wraps_enabled: "true", SHARE_DOMAIN: "",
    CAM_SIZE: "40", MUSIC_SIZE: "512M", LIGHTSHOW_SIZE: "1G", INCREASE_ROOT_SIZE: "2",
    TEMPERATURE_WARNING: "68.0", TEMPERATURE_CAUTION: "55000", TEMPERATURE_INTERVAL: "60",
    DISCORD_WEBHOOK_URL: "https://discord.example/hook", TELEGRAM_CHAT_ID: " ", NTFY_URL: "https://ntfy.example/t",
    PUSHOVER_ENABLED: "true",
  })
  assert.deepEqual(body, {
    CAM_SIZE: "40G", MUSIC_SIZE: "512M", LIGHTSHOW_SIZE: "1G", INCREASE_ROOT_SIZE: "2G",
    TEMPERATURE_WARNING: "68000", TEMPERATURE_CAUTION: "55000", TEMPERATURE_INTERVAL: "60",
    DISCORD_WEBHOOK_URL: "https://discord.example/hook", TELEGRAM_CHAT_ID: " ", NTFY_URL: "https://ntfy.example/t",
    PUSHOVER_ENABLED: "false", GOTIFY_ENABLED: "false", DISCORD_ENABLED: "true", TELEGRAM_ENABLED: "false",
    IFTTT_ENABLED: "false", SLACK_ENABLED: "false", SIGNAL_ENABLED: "false", MATRIX_ENABLED: "false",
    SNS_ENABLED: "false", WEBHOOK_ENABLED: "false", NTFY_ENABLED: "true",
    HOME_ASSISTANT_ENABLED: "true",
  })
  assert.equal(buildConfigBody({ HOME_ASSISTANT_ENABLED: "false" }).HOME_ASSISTANT_ENABLED, "false")
  assert.equal(buildConfigBody({ HOME_ASSISTANT_ENABLED: "" }).HOME_ASSISTANT_ENABLED, "true", "always written, on unless turned off")
})

test("temperature thresholds are saved in thousandths of a degree, whichever form they arrive in", () => {
  const saved = (value: string) => buildConfigBody({ TEMPERATURE_WARNING: value, TEMPERATURE_CAUTION: value }).TEMPERATURE_CAUTION
  for (const [given, stored] of [
    ["68.0", "68000"], ["65.6", "65600"], ["68", "68000"], ["-5.0", "-5000"], ["0.0", "0"], ["100.0", "100000"],
    // Already read from the file: left alone, including values that are not a whole degree.
    ["68000", "68000"], ["65600", "65600"], ["100000", "100000"], ["1000", "1000"],
    ["not a number", "not a number"],
  ]) assert.equal(saved(given), stored, given)
})

test("applying checks free space, saves the config and preferences, then starts setup", async (t) => {
  const oldFetch = globalThis.fetch
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
  t.after(() => {
    globalThis.fetch = oldFetch
    if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else Reflect.deleteProperty(globalThis, "window")
  })
  const events: string[] = []
  Object.defineProperty(globalThis, "window", { configurable: true, value: { dispatchEvent: (event: Event) => { events.push(event.type); return true } } })
  let calls: { url: string; method: string; body: unknown }[] = []
  let replies: Record<string, () => Response> = {}
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return (replies[url] ?? (() => Response.json({ success: true })))()
  }
  const data = {
    CAM_SIZE: "40", ARCHIVE_SYSTEM: "none", _BACKUP_LOCATION: "local",
    _community_wraps_enabled: "true", _community_chimes_enabled: "false",
  }
  const body = buildConfigBody(data)

  let savedBeforeRun = false
  const started = await applySetup(data, () => { savedBeforeRun = !calls.some(call => call.url === "/api/setup/run") })
  assert.deepEqual(started, { status: "started" })
  assert.equal(savedBeforeRun, true, "the saved callback fires after the saves and before the run starts")
  assert.deepEqual(calls, [
    { url: "/api/setup/preflight", method: "POST", body },
    { url: "/api/setup/config", method: "PUT", body },
    { url: "/api/config/preference", method: "PUT", body: { key: "backup_location", value: "local" } },
    { url: "/api/config/preference", method: "PUT", body: { key: "community_wraps_enabled", value: "enabled" } },
    { url: "/api/config/preference", method: "PUT", body: { key: "community_chimes_enabled", value: "disabled" } },
    { url: "/api/setup/run", method: "POST", body: undefined },
  ])
  assert.deepEqual(events, ["community-prefs-changed"])

  calls = []
  replies = { "/api/setup/preflight": () => Response.json({ ok: false, error: "Disk images need 200 GB" }) }
  assert.deepEqual(await applySetup(data), { status: "space", message: "Disk images need 200 GB" })
  assert.deepEqual(calls.map(call => call.url), ["/api/setup/preflight"], "a free-space rejection saves nothing")

  calls = []
  replies = { "/api/setup/preflight": () => new Response("", { status: 500 }), "/api/setup/config": () => new Response("", { status: 500 }) }
  assert.deepEqual(await applySetup({ CAM_SIZE: "40" }), { status: "error", message: "Failed to save configuration" })
  assert.deepEqual(calls.map(call => call.url), ["/api/setup/preflight", "/api/setup/config"], "a failed save starts nothing")

  calls = []
  replies = { "/api/setup/preflight": () => { throw new Error("offline") }, "/api/setup/run": () => Response.json({ error: "Setup is already running" }, { status: 409 }) }
  assert.deepEqual(await applySetup({ CAM_SIZE: "40" }), { status: "error", message: "Setup is already running" })
  assert.deepEqual(calls.map(call => call.url), ["/api/setup/preflight", "/api/setup/config", "/api/setup/run"],
    "an unreachable preflight does not block the apply; no preference is written when none was chosen")
})
