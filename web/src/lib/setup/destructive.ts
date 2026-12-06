import type { SetupFormData } from "./types"

// ── Destructive change detection ──
// These settings cause data loss when changed because the underlying disk
// images must be deleted and recreated with the new size/filesystem. The
// backingfiles partition itself is preserved across config-only re-runs
// (the partition wipe used to fire on missing fstab entries — fixed in
// crates/setup/src/partition.rs setup_data_drive). Snapshots also
// survive size changes (fixed in disk_images.rs — was being wiped on
// every CAM_SIZE change).
export const DESTRUCTIVE_SIZE_KEYS: Record<string, string> = {
  CAM_SIZE: "Dashcam drive (live clips inside)",
  MUSIC_SIZE: "Music drive",
  LIGHTSHOW_SIZE: "Lightshow drive",
  BOOMBOX_SIZE: "Boombox drive",
}

export interface DestructiveChange {
  key: string
  label: string
  reason: string
}

export function normalizeSizeValue(val: string | undefined): string {
  if (!val) return "0"
  return val.replace(/G$/i, "").trim() || "0"
}

export function detectDestructiveChanges(
  current: SetupFormData,
  original: SetupFormData | undefined,
): DestructiveChange[] {
  // No original config = first-time setup, nothing to lose
  if (!original) return []

  const changes: DestructiveChange[] = []

  // Check if DATA_DRIVE changed — this points setup at a different external
  // disk, formatting the new one. The OLD drive is left untouched (the Rust
  // setup_data_drive refuses to proceed if the old drive is still attached
  // with the SentryUSB labels, prompting the user to disconnect it first
  // so we never overwrite their old data). Treat as the loudest possible
  // warning since the user is asking to format a different physical disk.
  const oldDataDrive = (original.DATA_DRIVE ?? "").trim()
  const newDataDrive = (current.DATA_DRIVE ?? "").trim()
  if (!oldDataDrive && newDataDrive) {
    // Moving from the SD card to an external drive formats that drive too.
    changes.push({
      key: "DATA_DRIVE",
      label: `External data drive: ${newDataDrive}`,
      reason: "WARNING: The selected drive will be wiped.",
    })
  } else if (oldDataDrive && newDataDrive && oldDataDrive !== newDataDrive) {
    changes.push({
      key: "DATA_DRIVE",
      label: `External data drive: ${newDataDrive}`,
      reason:
        `DATA_DRIVE changed from ${oldDataDrive} to ${newDataDrive}. ` +
        `The new drive will be formatted (everything currently on it will be lost). ` +
        `Your old drive (${oldDataDrive}) will be left untouched and unmounted — ` +
        `disconnect it before re-running setup if it's still plugged in.`,
    })
  }

  // Check if filesystem type changed — this forces ALL drives to be recreated
  const exfatChanged = (current.USE_EXFAT ?? "false") !== (original.USE_EXFAT ?? "false")
  if (exfatChanged) {
    const from = original.USE_EXFAT === "true" ? "exFAT" : "FAT32"
    const to = current.USE_EXFAT === "true" ? "exFAT" : "FAT32"
    changes.push({
      key: "USE_EXFAT",
      label: "All drives",
      reason: `Filesystem type changed from ${from} to ${to} — all drive images will be recreated. Snapshots in /backingfiles/snapshots are not affected.`,
    })
    // When exFAT changes, all drives are affected so we don't need to list individual size changes
    return changes
  }

  // Check individual size changes
  for (const [key, label] of Object.entries(DESTRUCTIVE_SIZE_KEYS)) {
    const newVal = normalizeSizeValue(current[key])
    const oldVal = normalizeSizeValue(original[key])
    if (newVal !== oldVal) {
      // Size-change recreates that drive's image only. Sibling drives
      // and the snapshots directory are preserved (FAT32/exFAT have no
      // reliable Linux-side resize tool, so the affected image itself
      // gets a fresh mkfs — same as teslausb has always done).
      const reason =
        key === "CAM_SIZE"
          ? `CAM_SIZE changed from ${oldVal || "0"}G to ${newVal}G. Live clips currently inside the dashcam drive will be lost. Snapshots (in /backingfiles/snapshots) and other drives are not affected.`
          : `Size changed from ${oldVal || "0"}G to ${newVal}G — only this drive's image will be recreated. Other drives and snapshots are not affected.`
      changes.push({ key, label, reason })
    }
  }

  return changes
}

/**
 * The settings behind the listed changes. "All drives" (a filesystem
 * change) stands for the drive sizes too: the dialog leaves them out
 * because every image is recreated anyway.
 */
export function destructiveKeys(changes: DestructiveChange[]): string[] {
  const keys = new Set<string>()
  for (const change of changes) {
    keys.add(change.key)
    if (change.key === "USE_EXFAT") for (const size of Object.keys(DESTRUCTIVE_SIZE_KEYS)) keys.add(size)
  }
  return [...keys]
}

/**
 * "Skip Data-Affecting Changes": the settings with every listed change put
 * back to its original value, so what is left recreates no drive.
 */
export function revertDestructiveChanges(
  current: SetupFormData,
  original: SetupFormData,
  changes: DestructiveChange[],
): SetupFormData {
  const safe = { ...current }
  for (const key of destructiveKeys(changes)) {
    safe[key] = original[key] ?? (key === "USE_EXFAT" ? "false" : "")
  }
  return safe
}
