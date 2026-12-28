# Settings

Once a Pi is set up, every setting is on the **Settings** page, one setting at a time. The [Setup Wizard](Setup-Wizard-Guide) is only for the first setup of a new Pi; Settings has no way to open it again.

## Finding a setting

Settings is split into nine areas. Each area shows a one-line summary of how it's set, so you can often see what you need without opening it.

| Area | What's in it |
|------|--------------|
| **Footage & Archive** | Which clips are archived and where they go, the drives the car sees, storage space, health and repair, and **Archive now** |
| **Car** | Bluetooth pairing and car data, keeping the car awake, power for a Pi on the 12V outlet, and the home location |
| **Network & Remote Access** | Wi-Fi and Ethernet status, the Pi's hostname, the WiFi hotspot, Away Mode, Travel Mode and Sentry Cloud |
| **Notifications** | Where notifications go and which events you hear about |
| **Integrations** | Home Assistant, and community wraps and lock chimes |
| **Display & Units** | The measurement system, temperature, distance and tire pressure units, tire pressure ranges, the time zone, and the Christmas and New Year themes |
| **Updates** | The installed version, checking for updates, automatic updates, and installing an update from a file |
| **Security & Privacy** | The web login, device counting, and the list of data Sentry USB sends |
| **System & Maintenance** | The Pi's status, health check, speed test, USB connect and disconnect, restart, the clock battery, backup and restore |

To find a setting by name, type in **Search settings** at the top (press `/` to jump to it). Results from every area appear together.

Less common settings sit under **Advanced** at the bottom of an area.

## Settings that restart the Pi

Some settings are applied by running setup, which restarts the Pi. Those are marked **Restart**:

- **Footage & Archive:** the archive method and server, the drive sizes, **Music share**, the external data drive and the filesystem, and under **Advanced** the SMB options.
- **Car:** the keep-awake method and its details, and **Sentry Mode**.
- **Network & Remote Access:** the WiFi access point.
- **Display & Units:** the time zone.
- **Security & Privacy:** the web login.
- **System & Maintenance:** the clock battery.

Nothing is saved as you change it. Your changes wait in a bar at the bottom of the page, which counts them.

When none of them needs a restart, the bar offers **Discard** and **Save**. Save writes them at once: which clips are archived and **Archive delay** count from the next archive, **Snapshot interval** from the next snapshot, and the temperature settings within a minute. A new **Device hostname** applies on Save too: the Pi then answers at the new `<name>.local`, and the row links to it. A few switches outside the Pi's main settings file, such as the notification events and the Community features, still save as you flip them.

When any of them is marked **Restart**, the bar offers these two buttons instead:

- **Discard** puts those settings back as they were.
- **Review & apply** lists each change, with the old and new value, and asks you to confirm.

So you can change several things across different areas and apply them with one restart.

When you confirm with **Apply & restart**, setup runs. The Pi may restart more than once. Leave it powered until the page says it's done.

**Apply at next restart** saves the changes without restarting. Setup runs the next time the Pi starts, for example when the car wakes, and the Pi restarts once more when it finishes. It needs no internet, unless the change needs software the Pi doesn't have yet, such as a new archive method. Until then Settings shows **Restart pending**, with **Restart now** to apply them straight away. It isn't offered for a change that erases a drive.

If something is missing or doesn't add up (for example an archive server with no share name, or a web username with no password), Review & apply shows **Fix these first** and lists what to correct.

## Changes that erase data

A few settings recreate one of the drives the car sees, which erases what's on that drive. They're marked **Erases drive**:

| Setting | What is erased |
|---------|----------------|
| **Dashcam** size | The dashcam drive is recreated. Clips still inside it are lost. Snapshots and the other drives are kept |
| **Music**, **LightShow** or **Boombox** size | Only that drive is recreated |
| **Use ExFAT filesystem** | Every drive is recreated with the other filesystem (exFAT or FAT32). Snapshots are kept |
| **External data drive** | The drive you select is wiped. A drive it replaces is left as it is |

**Use ExFAT filesystem** is off when it was never set, because the Pi then uses FAT32. Turning it on recreates the drives. If the Pi's system can't use exFAT, setup makes FAT32 drives instead.

Review & apply shows these under **Data Will Be Deleted**, with the reason for each, and gives you three choices:

- **Cancel** goes back without applying anything.
- **Skip Data-Affecting Changes** applies your other changes and leaves the drives as they are.
- **Delete Data & Apply All** applies everything.

When no change erases anything, Review & apply says **Your data is safe**: the dashcam drive, snapshots and other drives are kept.

Two more checks:

- **Dashcam size.** 40–60 GB is recommended. A larger dashcam drive leaves less room for snapshots, and Settings warns you from 80 GB up.
- **Not enough free space.** If larger drives don't fit, Review & apply stops with **Not enough free space**, says how much to free, and links to the Snapshots page.

## Keeping the car awake

**Car → Keep the car awake → While archiving** picks one method: **Bluetooth**, **TeslaFi**, **Tessie**, **Webhook** or **None**. The method's token, VIN or URL and the **Sentry Mode** choice appear under it.

**While using this web app** keeps the car awake while you use the web UI: **Off**, **Start manually** or **While browsing**. It takes effect at once.

## Disconnect USB during archive

Under **Footage & Archive → Advanced**, enable **Disconnect USB during archive** and save. It defaults to off. With a matching archive script you can also set `export DISCONNECT_USB_DURING_ARCHIVE=true` in `/root/sentryusb.conf`. The change takes effect on the next archive.

**Only use this when parked.** Dashcam and Sentry cannot save new incidents to this drive while it is disconnected. All emulated drives disappear together, including Music and Boombox. The Pi keeps its physical storage mounted for uploads. The car may display a USB warning. The setting does not detect the car’s gear.

On arrival the Pi waits out **Archive delay** before disconnecting and starting keep-awake. The startup archive has no arrival delay. With a camera disk and an archive destination, the drives stay disconnected through the transfer, processing and cloud upload. The Pi presents them again after keep-awake stops. A failed or cancelled transfer can restore them earlier. Travel Mode and Away Mode skip this extra disconnect.

## Home location

**Car → Home → Home location** is where you set home: click **Edit on map**, then **Save home location**. Pi power and Away Mode both use it, and **Edit on map** under **Away Mode → Home area** opens the same editor.

If past charges are tagged Home and would end up outside the new area, it offers to keep them under another name (**Keep & move**) or to **Move without keeping them**.

## Travel Mode

Travel Mode is for a Pi that stays online while you drive, for example through a phone hotspot or a travel router in the car. Travel Mode keeps the drive connected so the dashcam can record while the Pi archives in the background at a set pace. It overrides **Disconnect USB during archive**.

**Travel Mode** is a switch under **Network & Remote Access → Away Mode**, with **How often to take snapshots** and **Retry quickly after failures**. They take effect at once. They can't be changed while an archive is running.

## Units and the holiday themes

**Display & Units → Measurement system** sets temperature, distance and tire pressure together: **Metric** or **Imperial**. You can still set each one on its own below it. The Pi's own temperatures have a separate unit, **Pi temperatures**, under **Advanced**.

**Christmas theme** and **New Year theme** are under **Appearance**. Only one shows at a time: turning one on turns the other off. A theme you turn on shows whatever the date, so you can have Christmas in July.

They also follow the seasons by themselves. Christmas comes on December 1 and goes off December 26; New Year comes on January 1 and goes off January 3. The Pi only does this once its clock has been checked with a time server, so a Pi that starts with the wrong date doesn't switch early. Each year's theme comes on by itself even if you turned last year's off, and turning a theme off lasts for the rest of that season.

To see a theme outside its season, open the web UI with `?holiday=christmas` or `?holiday=new-year` at the end of the address.

## The clock battery

Under **System & Maintenance → Clock battery** (Raspberry Pi 5):

- **Enable RTC Battery support** needs a battery connected to the Pi's J5 header. Without one, the Pi loses the time at every power loss.
- **Enable trickle charging** is **only safe with a rechargeable battery** (ML-2020, ML-2032, LIR2032). A standard CR2032 can leak, rupture or damage the Pi. Settings asks you to confirm that your battery is rechargeable before it turns this on.

## Backup & restore

**System & Maintenance → Backup & restore** has:

- **Keep backups on**: the **Archive Server** (with your footage) or the **Local SSD**.
- The list of configuration backups, each with **Restore**. A backup is made after each archive; **Backup Now** makes one.
- **Import .conf** loads a `sentryusb.conf` file. Its settings wait in the bar at the bottom of the page like any other change, for **Review & apply**. The root size is not imported.
- **Restore from file** restores a `sentryusb-backup-*.json` backup from your computer.
- **Download sentryusb.conf** saves the current settings.

A restore, from the list or from a file, asks you to confirm, then replaces your settings, SSH keys, BLE pairing and notification credentials with the backup's. To apply them, click **Run setup now**; the Pi restarts.

## Where things were before

| Before | Now |
|--------|-----|
| The Setup Wizard, re-run from Settings → System | Each setting is in its own area. The wizard only runs on a new Pi |
| Device → Web App Keep Awake | Car → Keep the car awake → While using this web app |
| Device → Display & Units | Display & Units |
| Device → Keep Accessory | Car → Pi power |
| The home location in Keep Accessory and Away Mode | Car → Home |
| Device → Software Updates and Update Preferences | Updates |
| Car & Network → WiFi and Ethernet | Network & Remote Access → Connection |
| Car & Network → Tesla BLE and BLE Pairing | Car → Bluetooth |
| Car & Network → Away Mode | Network & Remote Access → Away Mode |
| Car & Network → SentryCloud | Network & Remote Access → Sentry Cloud |
| Car & Network → Home Assistant | Integrations → Home Assistant |
| Community → Community Features | Integrations → Community |
| System → Config Backup and Configuration | System & Maintenance → Backup & restore, and the configuration file under Advanced |
| System → Repair Storage | Footage & Archive → Storage |
| System → Privacy | Security & Privacy → Privacy |
| **Archive Sync** at the top of the page | **Archive now** in Footage & Archive |
| **Health Check**, **Speed Test**, the USB button and **Restart Pi** at the top of the page | System & Maintenance → This Pi |
