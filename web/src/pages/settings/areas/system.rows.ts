import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  {
    id: "this-pi", label: "This Pi", group: "This Pi",
    keywords: "board model hostname version uptime cpu temperature fan supply voltage usb to car",
  },
  {
    id: "pi-tools", label: "Health check", group: "This Pi",
    keywords: "speed test usb connect disconnect drives restart reboot",
  },
  { id: "RTC_BATTERY_ENABLED", label: "Enable RTC Battery support", group: "Clock battery", keywords: "rtc real-time clock pi 5 j5" },
  { id: "RTC_TRICKLE_CHARGE", label: "Enable trickle charging", group: "Clock battery", keywords: "rtc rechargeable battery" },
  { id: "backup_location", label: "Keep backups on", group: "Backup & restore", keywords: "archive server local ssd" },
  { id: "backups", label: "Backups", group: "Backup & restore", keywords: "restore config backup list" },
  {
    id: "backup-actions", label: "Backup Now", group: "Backup & restore",
    keywords: "import .conf existing config restore from file upload json download sentryusb.conf export",
  },
  { id: "about", label: "About", group: "About", keywords: "github repository discord community open-source licenses" },
  { id: "TEMPERATURE_WARNING", label: "Temperature warning", group: "Advanced", keywords: "threshold" },
  { id: "TEMPERATURE_CAUTION", label: "Temperature caution", group: "Advanced", keywords: "threshold" },
  { id: "TEMPERATURE_INTERVAL", label: "Temperature log interval", group: "Advanced" },
  { id: "TEMPERATURE_POSTARCHIVE", label: "Log temperature after each archive", group: "Advanced" },
  { id: "CPU_GOVERNOR", label: "CPU governor", group: "Advanced" },
  { id: "DIRTY_BACKGROUND_BYTES", label: "Dirty background bytes", group: "Advanced" },
  { id: "root-size", label: "Root size", group: "Advanced", keywords: "increase root size" },
  { id: "config-editor", label: "Configuration file", group: "Advanced", keywords: "raw editor sentryusb.conf" },
]
