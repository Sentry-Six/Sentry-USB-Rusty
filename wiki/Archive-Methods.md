# Archive Methods

Pick whichever fits how you already store stuff. Sentry USB archives your clips to one of four backends. You also choose which kinds go: Saved, Sentry, Recent and Track Mode clips (all on by default).

On a new Pi you choose these on the Setup Wizard's **Archive** step. Afterwards they're in **Settings → Footage & archive**: **What gets saved** for the kinds of clips and **Where it goes** for the server. The kinds of clips are saved as you change them and count from the next archive. The server settings are marked **Restart**, so they wait for **Review & apply** (see [Settings](Settings#settings-that-restart-the-pi)).

## Only Recent Clips from driving

Recent Clips are the car's rolling recording of everything, including while it
sits parked. To archive only the parts recorded while driving, open
**Settings → Footage & archive → What gets saved**, keep **Recent clips** on and
turn on **Only Recent Clips from driving**, then use **Review & apply**.

Each recording counts as driving if the car was in Drive, Reverse or Neutral at
any point, including stopped at a light, and then all of its cameras are
archived. Recordings made entirely in Park are skipped. Saved Clips, Sentry
Clips and Track Mode clips are never affected.

The check reads the driving data Tesla records in each clip. Cars that don't
record it (older hardware or software) keep all of their Recent Clips. If a
clip can't be read, or the check fails, the clips are archived anyway.

## CIFS / SMB

For Windows file sharing, macOS file sharing, and most consumer NAS devices (Synology, QNAP, TrueNAS).

**On your server:** create a shared folder, give a user read/write access, note the share name.

**In Settings** (choose **SMB** under **Archive to**):

| Field | Example |
|-------|---------|
| Server | `192.168.1.100` or `nas.local` |
| Share name | `TeslaCam` (the share name only, not a full path) |
| Username | `tesla` |
| Password | _your password_ |

Under **Advanced**:

| Field | Example |
|-------|---------|
| Domain | leave blank; usually not needed |
| SMB version | leave blank unless you know you need 2.0 / 1.0 |
| Unraid SMB compatibility | enable only for Unraid shares reporting `Stale file handle` |

If the connection fails, the most common cause is an older NAS that needs **SMB version** `2.0` set explicitly.

For Unraid shares that report `Stale file handle`, enable **Unraid SMB compatibility**
under **Advanced**, then use **Review & apply**. This saves
`CIFS_NOSERVERINO=true` and adds `noserverino` to the archive and music SMB mounts,
including connection tests. It survives reboots, updates, and setup reruns. It is
off by default and has no effect on NFS, rsync, or rclone.

`noserverino` tells the Pi to generate file IDs locally instead of relying on the
server's IDs, which can change when Unraid moves files between storage locations.
The client cannot reliably identify hard links with this option. Disable the
setting and apply again to restore the default SMB behavior.

After a failed transfer in normal mode, Sentry USB retries automatically after
60 seconds, then 120, 240, and at most 300 seconds between attempts while the server
remains reachable. **Archive now** (Settings → Footage & archive) can start an
attempt sooner. A successful transfer or a departure resets the delay; cancelled
transfers still wait for departure. Travel Mode keeps its own interval and its
**Retry quickly after failures** setting. Repeated retry
failures are logged without repeating push notifications.

## rsync

For Linux/Unix servers. Faster and more reliable than CIFS over the open internet, but requires SSH key setup.

**On your server:** create a user, create a destination folder.

**In Settings** (choose **rsync** under **Archive to**):

| Field | Example |
|-------|---------|
| Server | `archive.example.com` |
| Username | `tesla` |
| Remote path | `/home/tesla/dashcam` |
| SSH port | leave blank unless your server's SSH daemon listens on a port other than 22 |

The Pi signs in to your server with an SSH key. Under **NAS SSH Key**, click **Generate SSH Key** (or **Check Existing** if the Pi already has one), copy the public key, then SSH into your server as the user above and run:

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
echo "<paste-key-here>" >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

Click **Test connection** to confirm. You'll only have to do this once.

> The connection test is permissive about host keys, but scheduled archiving is
> strict. Setup trusts the server's key for you. If a transfer later fails with
> *"Host key verification failed"*, verify the server's fingerprint before adding
> its key to `/root/.ssh/known_hosts`.

## rclone

For cloud storage — Google Drive, OneDrive, Dropbox, S3, Backblaze B2, and ~60 other providers. Best for offsite backups.

**Set up the remote first** by SSH'ing into the Pi and running:

```bash
sudo rclone config
```

(Run it as root — the archive loop reads `/root/.config/rclone/rclone.conf`.)

Follow the prompts — it'll ask which cloud service, walk you through OAuth, and let you name the remote (e.g., `gdrive`).

**In Settings** (choose **rclone** under **Archive to**):

| Field | Example |
|-------|---------|
| Remote name | `gdrive` (matches the name you set in `rclone config`) |
| Remote path | `Dashcam` or `Backups/TeslaCam` |
| Archive server | an address the Pi can ping to tell it's online, for example `8.8.8.8` |

## NFS

For Linux NAS devices that prefer NFS over CIFS (some Synology and TrueNAS setups). **Typically faster than CIFS / SMB** on the same hardware — worth using if you have a lot of clips to back up and your NAS supports it.

**On your server:** export a directory in `/etc/exports` (or your NAS's GUI), allow the Pi's IP.

**In Settings** (choose **NFS** under **Archive to**):

| Field | Example |
|-------|---------|
| NFS server | `192.168.1.100` |
| NFS version | **3** or **4.1**. Use 4.1 only if your NAS requires it |
| Export path | `/volume1/TeslaCam` (the exact path from your `exports` file) |

**Find shares** asks the NAS what it shares and lists the paths; pick one to fill in **Export path**. If the list says your NAS isn't sharing anything with this Pi, add the Pi's address to the share's allowed list on the NAS. The path is usually different for NFS 4.1, so run **Find shares** again after switching versions.

NFS is unauthenticated — anyone on your LAN with the path can read/write. Use CIFS or rsync if that's a concern.

## Switching methods later

Pick a different method under **Settings → Footage & archive → Where it goes → Archive to**, fill in its details and use **Review & apply**. Already-archived clips stay where they are — Sentry USB doesn't re-archive past clips, only future ones go to the new destination.
