# Setup Wizard Guide

The Setup Wizard runs the first time you open `http://sentryusb.local` on a new Pi and walks you through the steps below.

It's for first-time setup. Afterwards, everything the wizard asked is on the [Settings](Settings) page, where you change one setting at a time; each step below says where. Settings can't open the wizard again. It only comes back if setup stops on an error: the page then offers **Open setup to fix**.

## 1. Welcome

Confirms the device is reachable. From here you can also upload an existing `.conf` file or restore a `sentryusb-backup-*.json` configuration backup; either pre-fills every later step.

On a Pi that's already set up, these are **Restore from file** and **Import .conf** in **Settings → System & Maintenance → Backup & restore**.

Click **Next**.

## 2. Privacy

Lists the outbound data flows and shows the device-reporting choice near the top of the page.

- **No thanks** — no device analytics reports are sent. Update checks still work.
- **Yes, count me** — share a pseudonymous device ID (a hash of the board serial with a salt that is public in the source code) and running software version. This counts unique reporting Pis and shows their latest reported versions. The server keeps first/last report times; the board serial keeps the ID stable across reinstalls.

For a **new installation with no saved choice**, choose Yes or No before continuing. Neither opening the Privacy step nor changing the selection sends a report: the choice is saved when you click Next or otherwise continue to a later step. If saving fails, the wizard stays on Privacy. Cancelling or going Back leaves the saved setting unchanged.

Existing installations keep their saved choice. An existing installation that never made a choice remains off; updating the software does not enable it.

You can change reporting any time at **Settings → Security & Privacy → Privacy → Device counting**. Full per-flow disclosure is on the [Privacy](Privacy) page.

## 3. Network

- **Device Hostname** — defaults to `sentryusb`. Leave it unless you have a reason to change. The Pi is reachable at `http://<hostname>.local`.
- **WiFi Access Point** (optional) — broadcast a backup WiFi network from the Pi itself. Useful when you're away from home WiFi and want to reach the web UI from your phone. Turn on **Enable WiFi Access Point**, then set **AP SSID** (the network's name) and **AP Password** (at least 8 characters). **AP IP Address** is optional and defaults to `192.168.66.1`.

Your home WiFi itself is set when you write the SD card in Raspberry Pi Imager, not in the wizard.

Later: **Settings → Network & Remote Access** has the hostname, the hotspot, Away Mode and Travel Mode.

**Using the Access Point on an Armbian board?** If you updated from an older version, setup has to run once with the access point on so the hotspot is set up for Armbian: change something marked **Restart** and apply it. The simplest is the access point password under **Settings → Network & Remote Access → Hotspot**: change it, then **Review & apply**. Your home Wi-Fi settings are kept.

When you start **Away Mode**, it shows "Starting" until the hotspot is ready. If the hotspot can't start, Away Mode shows the error and your home Wi-Fi connection comes back. The Pi's Wi-Fi hardware has to support hotspot mode.

## 4. Storage

Pick how much of the SD card each "virtual USB drive" gets. The remainder is used for snapshots (saved and sentry clips). Defaults are sensible — most users only touch **Dashcam Size**.

- **Dashcam Size** — the rolling dashcam partition. **40–60 GB is recommended.** Bigger isn't better: Tesla writes ~7–10 GB per hour, but it also needs free space to save Sentry clips. If the dashcam partition is too large, recent clips may fail to save.
- **Music** (optional) — separate partition for Tesla's music drive. Leave empty if you don't need it. If you set a size, you can also point it at a folder on your archive server to auto-sync.
- **LightShow** / **Boombox** (optional) — same idea, for custom light shows and boombox sounds.
- **External Data Drive** (optional) — point Sentry USB at a USB or NVMe drive instead of the SD card. Best for heavy users. **The selected drive will be wiped.**
- **Use ExFAT filesystem** — on by default in the wizard. Leave it on unless you have a specific reason to use FAT32. With it off, the drives are FAT32.

### Changing storage later

The drive sizes, the external data drive and **Use ExFAT filesystem** are in **Settings → Footage & Archive → Drives the car sees**. Changing a size erases that drive; changing the filesystem recreates every drive; a newly chosen external drive is wiped. Settings asks you to confirm first. See [Settings → Changes that erase data](Settings#changes-that-erase-data).

> **EU users:** Tesla's RecentClips retention is 10 minutes in the EU (vs 1 hour in North America). You'll need to lower the **Snapshot Interval** to **480 seconds** (8 minutes) on the [Advanced](#10-advanced) step (later: **Settings → Footage & Archive → Advanced**), otherwise recent clips can roll off before they get archived.

## 5. Community

Toggle two optional features:

- **Wraps & License Plates** — browse and apply community-made wraps and license plates.
- **Lock Chimes** — replace the default lock chime with sounds from the community library.

Both are stored as folders on the cam drive — no extra partition needed. You can change them later under **Settings → Integrations → Community**.

## 6. Archive

Pick where your clips get backed up.

| Option | What it is |
|--------|-----------|
| **CIFS / SMB** | Network share on a Windows PC, Mac, or NAS |
| **rsync** | SSH-based file sync — for Linux/Unix servers |
| **rclone** | Cloud storage (Google Drive, S3, Backblaze, Dropbox, etc.) |
| **NFS** | Network File System — common on Linux NAS devices |
| **None** | No archiving — clips stay on the SD card until overwritten |

See [Archive Methods](Archive-Methods) for setup details for each. **Test Connection** checks the server before you move on. Later: **Settings → Footage & Archive**.

Below the server details:

- **What to Archive** — **Saved Clips**, **Sentry Clips**, **Recent Clips** and **Track Mode Clips**, all on by default. With Recent Clips on you can also choose [Only Recent Clips from driving](Archive-Methods#only-recent-clips-from-driving).
- **Config Backup Location** — your configuration is backed up after each archive, either to the **Archive Server** (with your footage) or to the **Local SSD** (the data drive).

## 7. Keep Awake

Tesla's Sentry Mode shuts off after the car sleeps. Keep Awake holds the car awake so the Pi keeps getting power.

| Option | Requires |
|--------|----------|
| **Bluetooth LE** | Pair the Pi to your car once (free, no subscription) |
| **TeslaFi** | TeslaFi paid subscription |
| **Tessie** | Tessie paid subscription |
| **Webhook** | Your own service (e.g., Home Assistant) |
| **None** | Use the car's built-in Sentry/Camp modes manually |

With any method except None, pick a **Sentry Mode Behavior**:

- **Case 1: Sentry ON everywhere except home** — Sentry Mode turns off after archiving at home and back on when you drive.
- **Case 3: No Sentry Mode (periodic nudge)** — keeps the car awake with a periodic command and leaves Sentry Mode alone. Bluetooth LE, Tessie and Webhook only.

For Bluetooth LE, enter the **Vehicle VIN** here and finish pairing after setup in **Settings → Car → Bluetooth**. **Also enable BLE telemetry for drive tracking** turns on [Tesla BLE Telemetry](Tesla-BLE-Telemetry) with the same pairing.

**Pi Power (12V outlet)** is for a Pi powered from the car's 12V / cigarette-lighter outlet. It keeps the Pi powered for Sentry coverage while you're parked away from home. Leave it off for a Pi on the glovebox USB port, which the car powers itself.

Later: **Settings → Car** has the keep-awake method (**Keep the car awake → While archiving**), **Sentry Mode** and **Pi power**, and **Car → Home** has the home location.

## 8. Notifications

Pick one or more push notification providers. Sentry USB will notify you about archive failures, full drives, BLE pairing issues, etc.

See [Notifications](Notifications) for the full list of providers and how to get API keys for each. Later: **Settings → Notifications** has the providers and the list of events you hear about.

## 9. Security

Set a **Web Username** and **Web Password** for the web UI.

Leave both empty to disable web auth entirely — only do this if your network is fully trusted. Later: **Settings → Security & Privacy → Web login**.

**Let Home Assistant read this Sentry USB** is on by default. It lets a Home Assistant on your network read the Pi's status: battery, charging, temperatures, tire pressures, archive and storage. It can't see the car's location, and it can't control the car unless you allow it later in Settings. With a web username and password set, Home Assistant asks for them once when you add the Pi. Later: **Settings → Integrations → Home Assistant**. See [Home Assistant](Home-Assistant).

## 10. Advanced

- **Time Zone** — **Detect automatically** (the default) asks `sentryusb.com` to estimate your time zone from your public IP address during setup and at boot; see [Privacy](Privacy). Or pick yours from the list. It's used for log timestamps and notification times.
- **Archive Delay (seconds)** — how long to wait after WiFi connects before archiving starts. Default 20 is fine.
- **Snapshot Interval (seconds)** — how often the Pi looks for new saved clips to archive. Default works for most users. **EU users: set this to 480** (8 min) because Tesla rotates RecentClips faster in the EU. Rule of thumb: set ~2 minutes shorter than the car's RecentClips retention.
- **Measurement System** — Metric or Imperial. Sets temperature, distance and tire-pressure units together.
- **Temperature Monitoring** — optional Warning and Caution thresholds, a log interval, and a post-archive temperature log.
- **RTC Battery** (Raspberry Pi 5 only) — **Enable RTC Battery support** uses the Pi 5's built-in clock. Turn it on only with a battery connected to the Pi's J5 header; without one the Pi loses the time at every power loss. **Enable trickle charging** is **only safe with a rechargeable battery** (ML-2020, ML-2032, LIR2032). A standard CR2032 can leak, rupture or damage the Pi, so the wizard asks you to confirm the battery is rechargeable.
- **Drive Map** — **Enable drive map processing after archive** (on by default) builds the [Drives](Drives) list from your clips. **Map drives while away** also processes clips after each snapshot away from home; turn it off if the Pi runs hot.
- **Expert system settings** and **Update Source** — optional overrides (extra root space, CPU governor, a fork to update from). Leave them empty. Extra root space can only be set here, before the first setup.

Later, these are spread over Settings: the time zone and **Measurement system** in **Display & Units**, the snapshot interval, archive delay and drive mapping under **Footage & Archive → Advanced**, the clock battery in **System & Maintenance → Clock battery**, the temperature settings and **CPU governor** under **System & Maintenance → Advanced**, and **Update source** under **Updates → Advanced**. Extra root space can't be changed after the first setup.

## 11. Review

Final summary of every choice. Click **Apply & Run Setup** to write the configuration and run setup; the Pi reboots during setup. The Pi will come back up at the new hostname (`http://sentryusb.local` by default) in about a minute.
