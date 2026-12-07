# Home Assistant

Sentry USB can show up in [Home Assistant](https://www.home-assistant.io/) as a device with sensors for the car and the Pi: battery, charging, temperatures, tire pressures, archive state, storage and more. Home Assistant reads the Pi directly over your own network. Nothing goes through a cloud service.

Home Assistant can't see where the car is and has no access to your footage. It can only read, unless you allow it to control charging, climate or Sentry Mode: see [Controls](#controls).

## What you need

- Sentry USB v2026.50.1 or newer.
- Home Assistant on the same network as the Pi.
- The **Sentry USB** integration, installed in Home Assistant through HACS. The steps are in the integration's README: **[Sentry-Six/Sentry-USB-Home-Assistant](https://github.com/Sentry-Six/Sentry-USB-Home-Assistant#installation)**.

With the car at home and the Pi on your WiFi, Home Assistant finds the Pi by itself and offers it under **Settings → Devices & services → Discovered**. If it doesn't, add the integration by hand and enter the Pi's address, for example `sentryusb.local`.

## Turning it on or off

Home Assistant support is **on by default**. The switch is **Let Home Assistant read this Sentry USB** in **Settings → Integrations → Home Assistant**, and it takes effect at once. The list of connections is under it. The first setup of a new Pi shows the same switch on the [Setup Wizard's Security step](Setup-Wizard-Guide#9-security).

While it's off, the Pi turns Home Assistant's requests away, the entities in Home Assistant become unavailable, and the list of connections is hidden. Turning it back on brings the entities back; Home Assistant doesn't need to sign in again.

## Signing in

What Home Assistant needs depends on whether your Pi has a web login (**Settings → Security & Privacy → Web login**).

**With a web login:** Home Assistant asks for that username and password once, when you add the Pi.

- Home Assistant sends them to the Pi one time. The Pi answers with an **access key**, and Home Assistant keeps the key, not your password.
- The key only works for the Home Assistant integration. It reads the status and can ask the Pi to check for updates. It can't sign in to the web UI or open any other part of it.
- Wrong passwords count toward the same lockout as the web login page: after several failed attempts, sign-in is locked for a few minutes.
- Changing or removing the web login cancels every key. Home Assistant then asks you to sign in again.

**Without a web login:** no sign-in is needed. The status is readable by anything on your network, like the rest of the web UI.

## What Home Assistant can read

About the car (needs [Tesla BLE Telemetry](Tesla-BLE-Telemetry) turned on):

- Battery level, charge limit, charging state, range and charger power
- Inside and outside temperature
- The four tire pressures
- Odometer
- Whether the Pi is connected to the car over Bluetooth, and when the car's values were last read

About the Pi:

- Archive state (idle, archiving or failed) and the time of the last archive
- Storage free and storage used
- Number of snapshots
- Installed version, and whether an update is available

These are the values the Pi already has; reading them sends nothing to the car. Home Assistant shows distances, temperatures and tire pressures in the units you chose in **Settings → Display & Units**.

The one thing Home Assistant can do besides read is **Check for updates**: it asks the Pi to look for a new release now, the same check as the button in Settings. It installs nothing. The result of the last check is kept across restarts.

The car's location is not part of what the Pi offers to Home Assistant.

## Controls

With Sentry USB v2026.50.4 or newer, Home Assistant can also change a few things on the car. Each group is off until you turn it on in **Settings → Integrations → Home Assistant**:

- **Control charging**: set the charge limit (50 to 100%) and the charging current, start and stop charging, open and close the charge port.
- **Control climate**: turn climate on or off, set the temperature (15 to 28 °C).
- **Control Sentry Mode**: turn Sentry Mode on or off.

The commands go to the car over Bluetooth, the same way as the buttons on the Dashboard, so the car has to be in range of the Pi. A sleeping car is woken first, which can take up to half a minute. Starting and stopping a charge, and changing the current, need the car awake with the cable connected.

Turning a switch off takes effect at once: the entities in Home Assistant go away at its next refresh, and a command sent anyway is refused. Home Assistant can't lock or unlock the car.

## Connections and Revoke

Open **Settings → Integrations → Home Assistant**. On a Pi with a web login it lists every Home Assistant that has signed in, with when it signed in and when it last read the status.

To cut one off, click **Revoke**, then **Yes, revoke**. Its key stops working at once, and it gets no status until someone signs it in again from Home Assistant.

The Pi keeps up to 10 connections. One more sign-in replaces the connection that was used longest ago.

## When the car is away

The Pi is on your WiFi only while the car is at home. When the car leaves, the entities in Home Assistant become unavailable, and they come back by themselves when it returns.

## More

- [The integration's README](https://github.com/Sentry-Six/Sentry-USB-Home-Assistant): installing, the full list of entities, and troubleshooting on the Home Assistant side.
- [Privacy](Privacy#home-assistant-local-on-by-default): what the Pi stores for this feature.
