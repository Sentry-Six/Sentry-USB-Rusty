import type { SearchRow } from "@/lib/settings/search"

const SAVED = "What gets saved"
const WHERE = "Where it goes"
const DRIVES = "Drives the car sees"
const STORAGE = "Storage"
const ADVANCED = "Advanced"

export const rows: SearchRow[] = [
  { id: "ARCHIVE_RECENTCLIPS", label: "Recent clips", group: SAVED, keywords: "recentclips archive" },
  { id: "ARCHIVE_RECENTCLIPS_DRIVING_ONLY", label: "Only Recent Clips from driving", group: SAVED, keywords: "parked" },
  { id: "ARCHIVE_SAVEDCLIPS", label: "Saved clips", group: SAVED, keywords: "savedclips archive" },
  { id: "ARCHIVE_SENTRYCLIPS", label: "Sentry clips", group: SAVED, keywords: "sentryclips archive" },
  { id: "ARCHIVE_TRACKMODECLIPS", label: "Track Mode clips", group: SAVED, keywords: "trackmode archive" },

  { id: "ARCHIVE_SYSTEM", label: "Archive to", group: WHERE, keywords: "archive method nas nfs smb cifs rsync rclone none" },
  { id: "nfs-server", label: "NFS server", group: WHERE, keywords: "nas archive server" },
  { id: "NFS_VERSION", label: "NFS version", hint: "Use 4.1 only if your NAS requires it", group: WHERE },
  { id: "nfs-export", label: "Export path", group: WHERE, keywords: "nfs share" },
  { id: "smb-server", label: "Server", group: WHERE, keywords: "smb cifs archive server nas" },
  { id: "smb-share", label: "Share name", hint: "The share name only, not a full path", group: WHERE, keywords: "smb cifs" },
  { id: "SHARE_USER", label: "Username", group: WHERE, keywords: "smb cifs" },
  { id: "SHARE_PASSWORD", label: "Password", group: WHERE, keywords: "smb cifs" },
  { id: "RSYNC_SERVER", label: "Server", group: WHERE, keywords: "rsync archive server" },
  { id: "RSYNC_USER", label: "Username", group: WHERE, keywords: "rsync" },
  { id: "RSYNC_PATH", label: "Remote path", group: WHERE, keywords: "rsync" },
  { id: "RSYNC_SSH_PORT", label: "SSH port", group: WHERE, keywords: "rsync" },
  { id: "RSYNC_CHOWN", label: "File owner", hint: "user:group on the server", group: WHERE, keywords: "rsync chown owner permissions root unraid nobody users" },
  { id: "rsync-ssh-key", label: "SSH key", group: WHERE, keywords: "rsync nas generate check existing public key" },
  { id: "RCLONE_DRIVE", label: "Remote name", group: WHERE, keywords: "rclone" },
  { id: "RCLONE_PATH", label: "Remote path", group: WHERE, keywords: "rclone" },
  { id: "rclone-server", label: "Archive server", hint: "For connectivity checks", group: WHERE, keywords: "rclone" },
  { id: "archive-test", label: "Test connection", group: WHERE, keywords: "find shares nfs smb rsync rclone" },

  { id: "CAM_SIZE", label: "Dashcam", group: DRIVES, keywords: "size teslacam drive" },
  { id: "MUSIC_SIZE", label: "Music", group: DRIVES, keywords: "size drive" },
  { id: "MUSIC_SHARE_NAME", label: "Music share", group: DRIVES },
  { id: "LIGHTSHOW_SIZE", label: "LightShow", group: DRIVES, keywords: "light show size drive" },
  { id: "BOOMBOX_SIZE", label: "Boombox", group: DRIVES, keywords: "size drive" },
  { id: "DATA_DRIVE", label: "External data drive", group: DRIVES, keywords: "ssd nvme usb" },
  { id: "USE_EXFAT", label: "Use ExFAT filesystem", group: DRIVES },

  { id: "storage-space", label: "Space", group: STORAGE, keywords: "free used full disk" },
  { id: "storage-snapshots", label: "Snapshots", group: STORAGE },
  { id: "storage-health", label: "Health", group: STORAGE, keywords: "storage xfs" },
  { id: "repair-storage", label: "Repair Storage", group: STORAGE, keywords: "storage health check auto repair at boot force fix destructive xfs reboot" },

  { id: "SNAPSHOT_INTERVAL", label: "Snapshot interval", hint: "About 2 min shorter than the car's Recent Clips retention", group: ADVANCED },
  { id: "ARCHIVE_DELAY", label: "Archive delay", group: ADVANCED },
  { id: "DISCONNECT_USB_DURING_ARCHIVE", label: "Disconnect USB during archive", group: ADVANCED, keywords: "pause recording sentry dashcam home keep awake" },
  { id: "DRIVE_MAP_ENABLED", label: "Map drives after archive", group: ADVANCED, keywords: "drive map" },
  { id: "DRIVE_MAP_WHILE_AWAY", label: "Map drives while away", hint: "Turn off if the Pi overheats", group: ADVANCED },
  { id: "SHARE_DOMAIN", label: "Domain", group: ADVANCED, keywords: "smb cifs" },
  { id: "CIFS_VERSION", label: "SMB version", group: ADVANCED, keywords: "cifs" },
  { id: "CIFS_NOSERVERINO", label: "Unraid SMB compatibility", hint: "For Unraid shares reporting “Stale file handle”", group: ADVANCED, keywords: "cifs noserverino" },
]
