import { useCallback, useEffect, useRef, useState } from "react"
import { CachedIcon } from "@/components/icons"
import { Callout, RowButton, RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { useConfigDraft, useSetting } from "@/lib/settings/configDraft"
import { storageError } from "@/lib/setup/validation"
import { InputRow, SizeRow, SwitchRow } from "./controls"

interface BlockDevice {
  path: string
  name: string
  size_gb: string
  model: string
}

/** The wizard's dashcam size warnings, for a size in GB. */
function camWarning(raw: string): string | undefined {
  if (/[mM]$/.test(raw)) return undefined
  const size = parseInt(raw.replace(/[^0-9]/g, "") || "0")
  if (size >= 100) return "Large dashcam sizes leave very little room for snapshots. The car saves ~1 hour of recent footage and rotates it. If there's not enough free space for snapshots, you won't see clips beyond the last hour. We recommend 40-60 GB for dashcam and leaving the rest for snapshots."
  if (size >= 80) return "Consider leaving more space for snapshots. If the dashcam partition is too large, the car's recent clips may not save properly."
  return undefined
}

/** "Drives the car sees": the drive sizes, the data drive and the filesystem. */
export function CarDrives() {
  const { draft } = useConfigDraft()
  const music = (draft.MUSIC_SIZE ?? "").replace(/[^0-9]/g, "")
  const rsync = draft.ARCHIVE_SYSTEM === "rsync"
  return (
    <>
      <SizeRow settingKey="CAM_SIZE" label="Dashcam" defaultVal="40" warning={camWarning(draft.CAM_SIZE ?? "")} error={storageError(draft)} />
      <SizeRow settingKey="MUSIC_SIZE" label="Music" defaultVal="" placeholder="Off" />
      {music && <InputRow settingKey="MUSIC_SHARE_NAME" label="Music share" placeholder={rsync ? "/mnt/user/music" : "Music"} />}
      <SizeRow settingKey="LIGHTSHOW_SIZE" label="LightShow" defaultVal="" placeholder="Off" />
      <SizeRow settingKey="BOOMBOX_SIZE" label="Boombox" defaultVal="" placeholder="Off" />
      <DataDriveRow />
      <SwitchRow settingKey="USE_EXFAT" label="Use ExFAT filesystem" fallback="false" />
    </>
  )
}

function DataDriveRow() {
  const drive = useSetting("DATA_DRIVE")
  const [devices, setDevices] = useState<BlockDevice[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const request = useRef<AbortController | null>(null)

  const fetchDevices = useCallback(() => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    return fetch("/api/system/block-devices", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not read storage devices. Try Refresh.")
        const data = await response.json()
        if (!Array.isArray(data) || !data.every((device) => typeof device.path === "string" && typeof device.name === "string")) {
          throw new Error("Could not read storage devices. Try Refresh.")
        }
        if (!controller.signal.aborted) { setDevices(data); setError(null) }
      })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Could not read storage devices.") })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
  }, [])

  useEffect(() => { void fetchDevices(); return () => request.current?.abort() }, [fetchDevices])

  const value = drive.value
  // Setup wipes a drive when one is newly chosen.
  const wipes = !!value && value !== drive.saved
  return (
    <SettingRow settingKey="DATA_DRIVE" label="External data drive"
      below={(error || wipes) && <div className="space-y-2">
        {error && <RowError>{error}</RowError>}
        {wipes && <Callout tone="amber">WARNING: The selected drive will be wiped.</Callout>}
      </div>}>
      <SelectMenu label="External data drive" value={value} disabled={!drive.ready} onChange={drive.set}
        options={[
          { value: "", label: "None (use SD card)" },
          ...(value && !devices.some((device) => device.path === value) ? [{ value, label: `${value} (configured)` }] : []),
          ...devices.map((device) => ({ value: device.path, label: device.name })),
        ]} />
      <RowButton disabled={loading} onClick={() => { setLoading(true); setError(null); void fetchDevices() }}>
        <CachedIcon className={loading ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
        Refresh
      </RowButton>
    </SettingRow>
  )
}
