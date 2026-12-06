import assert from "node:assert/strict"
import test from "node:test"
import { isAreaId } from "../../lib/settings/areas.ts"
import { AREAS } from "../../pages/settings/registry.ts"
import { LOCAL_UI_ACTIONS } from "./uiActions.ts"

const path = (id: string) => LOCAL_UI_ACTIONS[id]?.path

test("the nine-area Settings buttons open their area, and their group's row", () => {
  const expected: Record<string, [string, string]> = {
    "open-settings-footage": ["Open Footage & archive settings", "/settings?area=footage"],
    "open-settings-car": ["Open Car settings", "/settings?area=car"],
    "open-settings-network": ["Open Network & remote access settings", "/settings?area=network"],
    "open-settings-notifications": ["Open Notification settings", "/settings?area=notifications"],
    "open-settings-integrations": ["Open Integrations settings", "/settings?area=integrations"],
    "open-settings-display": ["Open Display & units settings", "/settings?area=display"],
    "open-settings-updates": ["Open Updates", "/settings?area=updates"],
    "open-settings-security": ["Open Security & privacy settings", "/settings?area=security"],
    "open-settings-system": ["Open System & maintenance", "/settings?area=system"],
    "open-settings-drive-sizes": ["Open drive sizes", "/settings?area=footage&row=CAM_SIZE"],
    "open-settings-storage-repair": ["Open storage health and repair", "/settings?area=footage&row=storage-health"],
    "open-settings-bluetooth": ["Open Bluetooth pairing", "/settings?area=car&row=car-ble-pairing"],
    "open-settings-keep-awake": ["Open Keep the car awake", "/settings?area=car&row=car-keep-awake-method"],
    "open-settings-hotspot": ["Open Hotspot settings", "/settings?area=network&row=hotspot"],
    "open-settings-away-mode": ["Open Away Mode", "/settings?area=network&row=away-mode"],
    "open-settings-sentry-cloud": ["Open Sentry Cloud pairing", "/settings?area=network&row=sentry-cloud"],
    "open-settings-home-assistant": ["Open Home Assistant connections", "/settings?area=integrations&row=home-assistant"],
    "open-settings-community": ["Open Community features", "/settings?area=integrations&row=community-wraps"],
    "open-settings-backup": ["Open Backup & restore", "/settings?area=system&row=backup_location"],
  }
  assert.equal(Object.keys(expected).length, 19)
  for (const [id, [label, target]] of Object.entries(expected)) {
    assert.deepEqual(LOCAL_UI_ACTIONS[id], { kind: "navigate", label, path: target }, id)
  }
  assert.equal(path("open-archive-settings"), "/settings?area=footage&row=ARCHIVE_SYSTEM")
  assert.equal(path("open-travel-mode"), "/settings?area=network&travel=1")
  assert.equal(LOCAL_UI_ACTIONS["run-archive-sync"].endpoint, "/api/system/trigger-sync")
})

test("old tab and wizard-step ids still work, at the nearest new place", () => {
  assert.deepEqual(Object.fromEntries([
    "open-device-settings", "open-car-network-settings", "open-notifications-settings", "open-system-settings",
    "open-welcome-setup", "open-privacy-setup", "open-network-setup", "open-storage-setup", "open-community-setup",
    "open-keep-awake-setup", "open-notifications-setup", "open-security-setup", "open-advanced-setup", "open-review-setup",
  ].map((id) => [id, path(id)])), {
    "open-device-settings": "/settings?area=updates",
    "open-car-network-settings": "/settings?area=car",
    "open-notifications-settings": "/settings?area=integrations&row=community-wraps",
    "open-system-settings": "/settings?area=system",
    "open-welcome-setup": "/settings?area=system&row=backup_location",
    "open-privacy-setup": "/settings?area=security",
    "open-network-setup": "/settings?area=network&row=hotspot",
    "open-storage-setup": "/settings?area=footage&row=CAM_SIZE",
    "open-community-setup": "/settings?area=integrations&row=community-wraps",
    "open-keep-awake-setup": "/settings?area=car&row=car-keep-awake-method",
    "open-notifications-setup": "/settings?area=notifications",
    "open-security-setup": "/settings?area=security",
    "open-advanced-setup": "/settings?area=system",
    "open-review-setup": "/settings",
  })
})

test("no button opens the wizard or an old tab, and every row it names is one its area lists", () => {
  for (const [id, action] of Object.entries(LOCAL_UI_ACTIONS)) {
    if (!action.path?.startsWith("/settings")) continue
    const params = new URL(action.path, "http://pi").searchParams
    assert.equal(params.has("wizard"), false, id)
    assert.equal(params.has("tab"), false, id)
    const area = params.get("area")
    if (area === null) continue
    assert.ok(isAreaId(area), id)
    const row = params.get("row")
    if (row) assert.ok(AREAS.find((def) => def.id === area)!.rows.some((entry) => entry.id === row), `${id}: ${row}`)
  }
})
