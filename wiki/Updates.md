# Updates

Sentry USB updates itself from its [GitHub releases](https://github.com/Sentry-Six/Sentry-USB-Rusty/releases). Updates need the Pi to be on Wi-Fi with internet.

## Update by hand

Open the web UI and go to **Settings → Updates**, then click **Check for updates**. If a new version is available, you can install it from there.

Under **Automatic** you can also choose:

- **Check after archiving**: look for a new version after each archive. This only checks; it doesn't install anything.
- **Include pre-releases**: also offer test builds. These may have bugs.

While a pre-release is installed, Settings → Updates also offers **Revert to Stable**, which installs the latest stable release.

## Install updates automatically

Turn on **Install stable updates automatically** under **Settings → Updates → Automatic**. It's off until you turn it on.

When it's on, Sentry USB installs a new **stable** release right after an archive that copied new footage, which normally means the car is parked at home. Before it installs, it checks that:

- the archive is still reachable, and
- if Tesla BLE is paired, the car is in **Park** with **Sentry Mode off**. (If your keep-awake method uses Sentry Mode, only Park is checked.) Some cars report no gear while parked and off; for those, a car that is plugged in counts as parked.

If a check fails, it waits for the next archive and tries again.

Good to know:

- Automatic updates only install stable releases newer than yours. They skip pre-releases and never go back to an older version.
- Installing restarts the Pi and briefly disconnects its USB drive from the car.
- You get an update notification when the install starts and another when it finishes or fails (see [Notifications](Notifications)).
- If an install fails, Sentry USB tries again after the next archive that copies new footage. You can also update by hand at any time.

## Developer builds

A developer build is a test version that Scott or Jhoan gives to someone to try, usually to check a fix before it's released.

- Its version ends in `d`, for example `2026.46.5d`.
- Every page of the web UI is watermarked as a developer build, with the version and a four-character code for your Pi, so a screenshot shows which build and which Pi it came from.
- **Settings → Updates** marks it as a developer build and offers **Return to official release**, which installs the latest official release. With **Include pre-releases** on, it also offers **Return to pre-release**, which installs the latest pre-release when that is newer than the official release.
- It ranks just below the official release with the same number. When `2026.46.5` or a later release comes out, a Pi running `2026.46.5d` gets it as a normal update, automatic updates included, and the developer build is replaced.

## Raspberry Pi OS packages

**Settings → Updates → Operating system** updates the operating system underneath Sentry USB, the same packages `apt upgrade` would.

- **Check** lists what is waiting. It changes nothing and leaves the system locked. **Versions** under it shows each package with the version it has and the one it would get.
- **Install** installs them, then asks for a restart. It waits for a running archive to finish first, and keeps the car awake while it works.
- **Include kernel & firmware** adds the kernel, device firmware and boot firmware. These are off by default: a bad one can stop the Pi from starting. Sentry USB's own Wi-Fi firmware is kept either way.

After an install, kernels that are no longer needed are removed. The one that was running and the newest one are kept.

If the Pi loses power during an install, press **Install** again after it is back; it finishes what was interrupted.

## Install from a file

A developer build comes as an update file (a `.zip`). Install it under **Settings → Updates → Install from a file**: drop the file there, or click **Choose file** and pick it.

Updates are not signed. After the upload, the Pi checks the file: its manifest, that it has a build for this Pi's board, and the size and checksum of every file in it. If anything is wrong, it says what and installs nothing.

If the file passes, Settings shows its version, its note, the commit and the build date beside your installed version, and says **Not newer than the installed version** when that applies. **Install** installs it like any update and restarts the Pi; **Discard** deletes the file. A file that isn't installed is deleted after a day.

As the screen says: "Only install builds from someone you trust."
