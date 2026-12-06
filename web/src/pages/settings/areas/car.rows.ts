import type { SearchRow } from "@/lib/settings/search"

const BLUETOOTH = "Bluetooth"
const KEEP_AWAKE = "Keep the car awake"
const PI_POWER = "Pi power"
const HOME = "Home"

export const rows: SearchRow[] = [
  { id: "car-ble-telemetry", label: "Read car data over Bluetooth", group: BLUETOOTH, keywords: "ble telemetry battery temperature tires tpms odometer location" },
  { id: "car-ble-pairing", label: "Pairing", group: BLUETOOTH, keywords: "ble pair re-pair vin key card driver key adapter dongle show output poll refresh clock install" },
  { id: "car-keep-awake-method", label: "While archiving", group: KEEP_AWAKE, keywords: "keep awake method bluetooth ble teslafi tessie webhook none" },
  { id: "TESLAFI_API_TOKEN", label: "TeslaFi API token", group: KEEP_AWAKE, keywords: "keep awake" },
  { id: "TESSIE_API_TOKEN", label: "Tessie API token", group: KEEP_AWAKE, keywords: "keep awake" },
  { id: "TESSIE_VIN", label: "Vehicle VIN", group: KEEP_AWAKE, keywords: "tessie keep awake" },
  { id: "KEEP_AWAKE_WEBHOOK_URL", label: "Webhook URL", group: KEEP_AWAKE, keywords: "keep awake home assistant" },
  { id: "SENTRY_CASE", label: "Sentry Mode", group: KEEP_AWAKE, keywords: "sentry case periodic nudge keep awake" },
  { id: "car-web-keep-awake", label: "While using this web app", group: KEEP_AWAKE, keywords: "keep awake browsing start manually" },
  { id: "car-keep-accessory", label: "My Pi is powered from the 12V / cigarette-lighter outlet", group: PI_POWER, keywords: "keep accessory power 12v outlet" },
  { id: "car-keep-accessory-override", label: "Keep Accessory Power", group: PI_POWER, keywords: "force on off manual override" },
  { id: "car-home-location", label: "Home location", group: HOME, keywords: "geofence radius map away mode charging" },
]
