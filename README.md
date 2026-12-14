<p align="center">
  <img src="assets/icon.png" width="128" alt="Tele2Drive icon">
</p>

<h1 align="center">Tele2Drive</h1>

<p align="center">
  <b>Turn Telegram into an unlimited drive on Linux.</b><br>
  A mounted folder in your file manager (e.g. <code>~/Tele2Drive</code>) with everything stored in a
  private channel of your own Telegram account — managed from a <b>web UI</b> in your browser.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.12.0%20beta-2AABEE?style=for-the-badge" alt="Version 0.12.0 beta">
  <img src="https://img.shields.io/badge/Linux-FUSE%20%7C%20ext4-FCC624?style=for-the-badge&logo=linux" alt="Linux: FUSE or ext4">
  <img src="https://img.shields.io/badge/UI-web-3DFF9A?style=for-the-badge" alt="Web UI">
</p>

> [!IMPORTANT]
> **This is an unofficial English fork, ported to Linux.** Tele2Drive is a modified copy of
> [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco) by **Xerife Tech**,
> translated to English and rebranded. All credit for the original program goes to Xerife Tech.
> This fork is not affiliated with Xerife Tech or with Telegram.

> [!WARNING]
> **Beta: test it with files you can afford to lose.** The program may still have bugs nobody has
> found yet. Do not put family photos, personal documents or the only copy of anything in here.
> Keep anything irreplaceable somewhere else too.

---

## What it is

Tele2Drive mounts Telegram as a **drive folder** on Linux. After signing in, the drive appears at a
folder of your choice (default `~/Tele2Drive`), just like a USB stick: you copy, open, rename and
delete files normally. Behind the scenes each file becomes a message in a private channel named
**Tele2Drive**, created automatically in your own account.

Telegram does not limit how much you store in total, only the size of a single file (2 GB).
Tele2Drive splits larger files into parts automatically, so from your side it is **unlimited
space with no file-size limit**.

The old Electron window is gone: Tele2Drive now runs as a **headless daemon** and serves its
interface at `http://127.0.0.1:8765` — open it in any browser.

## Two drive modes

| Mode | How it works | Root? | Best for |
|---|---|---|---|
| **FUSE (rclone)** — default | One Telegram message per file, mounted with rclone + FUSE. Files appear individually in the folder. | No | Normal use: photos, documents, media. |
| **ext4 image** | A single disk image (default 8 GB) stored in your channel, formatted ext4 and loop-mounted. Inside the folder it is a real ext4 filesystem. | Yes (loop mount) | Apps that need real ext4: permissions, symlinks, in-place edits. |

In **ext4 image** mode the image is uploaded to Telegram when you unmount and periodically while
mounted (interval configurable, default 10 minutes). The channel is the source of truth: on another
computer, mounting downloads the newest image. Last person to unmount wins.

## Run it

Requires **Node.js 20+**, `rclone` and `fuse3` on Linux.

**One-line install** (clones to `~/.local/share/Tele2Drive`, puts `tele2d` in `~/.local/bin`,
installs Node via apt if missing, downloads rclone):

```bash
curl -fsSL https://raw.githubusercontent.com/alfiwillianz/Tele2Drive/main/install.sh | bash
# add --service to also install the systemd user service (starts on login)
```

**Or from source:**

```bash
git clone https://github.com/alfiwillianz/Tele2Drive.git
cd tele2drive
npm install
# rclone: either install it (apt install rclone) or drop the Linux binary in vendor/rclone
npm start                      # starts the daemon, opens http://127.0.0.1:8765
```

On first run the web UI asks for your Telegram app key (`api_id`/`api_hash` from
[my.telegram.org](https://my.telegram.org) → *API development tools*), then you sign in with a
QR code or phone number — and the drive mounts by itself.

### CLI

```bash
tele2d start [--no-open] [--port N]   # run the daemon (npm start does the same)
tele2d status                         # status summary
tele2d mount [point] [--ext4]         # mount the drive (default ~/Tele2Drive)
tele2d unmount                        # unmount (ext4 mode uploads the image first)
tele2d open                           # open the mount point in the file manager
tele2d url                            # print the web UI address
tele2d stop                           # stop the daemon
tele2d service install [--system]     # systemd service (user or system/root)
```

Install the CLI system-wide with `npm link` (or call `node bin/tele2d.js` directly).

### systemd

`tele2d service install` writes a **user** service (`~/.config/systemd/user/tele2drive.service`)
and enables it: the daemon starts on login. FUSE mode works fully unprivileged.

`tele2d service install --system` writes a **system** service (runs as root) — needed for the
**ext4 image mode**, because loop mounts require root (`/dev/loop-control` is `root:disk`).
Add your user to the `disk` group plus a sudoers rule if you prefer a user service with ext4.

Environment variables: `TELEDISCO_DATA_DIR` (default `~/.local/share/Tele2Drive/dados`),
`TELEDISCO_PORT` (default 8765), `TELEDISCO_RCLONE` (path to the rclone binary).

## Features

- **Easy sign-in:** QR code (default) or phone number, with two-step verification support.
- **Saved login:** signs in by itself on start and after a reboot; without internet it keeps
  retrying instead of losing the session.
- **Drive in your file manager:** mount point of your choice, mounted automatically.
- **Two drive modes:** FUSE (rclone, no root) or a real ext4 disk image (root).
- **Direct upload, no filling up the system disk:** files copied to the drive go straight to
  Telegram with no temporary copy and no disk cache. If you prefer the fast copy (and direct
  editing of files), turn on **Options › Cache on disk** and pick the cache size and folder.
- **Web UI:** everything the old Electron window did, in your browser; state updates stream over
  SSE. The daemon binds to 127.0.0.1 only.
- **Optional encryption:** enable it in Options and every file is encrypted on your machine
  (AES-256) before it goes to Telegram. Only a scrambled file with a random name remains there —
  nobody can open it, not even Telegram itself. Off by default.
- **Sync schedule:** every 5 minutes up to once a day, or daily at a time you choose.
- **Files of any size:** split into parts of up to 2 GB without you noticing.
- **Move, rename and copy without re-uploading anything:** only the index changes.
- **Import what is already in Telegram:** pull files from Saved Messages, groups and channels,
  organised into Photos, Videos, Music, Documents, Programs, Archives and Other.
- **Folders = private channels:** each folder created on the drive becomes a private channel, and
  each private channel created on your phone becomes a folder. Works both ways, renaming included.
- **Several computers:** sign in with the same account on another machine and the drive looks the
  same; changes are merged instead of one machine overwriting the other.
- **Update notice:** once a day the daemon asks GitHub whether a newer release exists and the web
  UI shows a banner with a link to it. Nothing is downloaded automatically.
- **Log file** (`registro.log` inside the data folder) for troubleshooting.

## How it works

```
File manager ──► ~/Tele2Drive (rclone + FUSE, or ext4 image on a loop device)
                        │ WebDAV on 127.0.0.1 (random port + token)
                        ▼
               built-in server (src/webdav.js)
                 │ index: folders/files → messages   (src/index-store.js)
                 ▼
               Telegram — private channel "Tele2Drive"   (src/telegram.js, GramJS/MTProto)

Browser ──► http://127.0.0.1:8765 (web UI) ──► daemon.js ──► src/engine.js (all of the above)
```

- Every file becomes a message (document) in the private channel; anything above 1.9 GB is split
  into parts.
- **Streaming upload:** the bytes copied to the drive are sent to Telegram in 512 KB chunks,
  several at a time, with no temporary file. A file only enters the index after Telegram confirms it.
- **Encryption (optional):** AES-256-CTR per file with a random master key. The index only holds
  that key "wrapped" by your password (scrypt + AES-256-GCM); on the machine the secrets in
  `config.json` are encrypted with AES-256-GCM using a local key file (no Electron/DPAPI here).
- The **index** lives in `dados/indice.json` and also in the channel (a pinned message). On a new
  machine the app finds the channel and restores the index; with two machines the indexes are
  merged three-way.
- Reads happen on demand: opening a video does not download the whole file.
- The local server only accepts connections from `127.0.0.1` with a token regenerated on every
  mount.

## Telegram app key (api_id / api_hash)

Tele2Drive talks to the **official Telegram API** through [GramJS](https://github.com/gram-js/gramjs).
To use it, an application has to be registered at [my.telegram.org](https://my.telegram.org)
(*API development tools*), which hands out two values:

| Value | What it is |
|---|---|
| `api_id` | number that identifies the application to Telegram |
| `api_hash` | secret code that goes with the `api_id` |

There are two ways to supply a key:

1. **Built in** — `src/chave-api.dat` is baked into the checkout, so whoever runs it only has to
   sign in.
2. **Your own** — *Options › Telegram app key › Use my own api_id and api_hash*, or the form that
   opens by itself when no key exists. The hash is stored in `config.json` encrypted with a local
   key and is never shown again after saving. Changing the key signs the user out, because the
   session belongs to the old `api_id`.

**Why the key is not in this repository:** the API terms require every developer to keep their
`api_hash` secret. If it were public, anyone could use it in other programs, and abuse could get
the key blocked. `src/chave-api.dat` is gitignored, and so is `.apikey.txt`. If you build from
source, register your own application and write your key:

```bash
node build/definir-chave.js <api_id> <api_hash>
```

Never use the keys of official Telegram clients (Android, iPhone, Desktop): it is against the terms
and can get accounts blocked.

> Tele2Drive uses the official API but is not made by or affiliated with Telegram.

## FAQ

**Is it official? Is it safe for my account?** It uses the official Telegram API with its own key,
registered at Telegram's developer portal. It is not a Telegram app, but it connects the way
Telegram allows and documents.

**Is it free?** Yes. The space comes from your own Telegram account, which is free. No Premium
needed.

**Can anyone else see my files?** No. They live in private channels of your account with no public
link. The program has no server of its own.

**If I stop it, do I lose my files?** No. Everything stays in your Telegram; start it again, sign
in with the same account and the drive comes back.

**What is it not good for?** Files that change all the time (databases, an installed game) — unless
you use **ext4 image** mode, which behaves like a real disk. Use FUSE mode to store and read:
photos, videos, documents, installers, courses and backups.

**Why did copying get slower?** The copy goes **straight** to Telegram without passing through a
cache on disk. The progress shows the real upload speed. If you prefer the fast copy, choose
**Options › Cache on disk**.

**What if I forget the encryption password?** Encrypted files cannot be recovered by anyone.
That is why it is optional and off by default. Write the password down somewhere safe.

**Is FUSE required?** The default mode needs `/dev/fuse` and `fusermount3` (package `fuse3`,
present on every mainstream distro). Without FUSE you can still use **ext4 image** mode, which
needs root instead.

**Does ext4 image mode sync automatically?** The image is uploaded when you unmount and
periodically while mounted (default every 10 minutes; configurable in Options, or 0 = only on
unmount). If the daemon crashes, changes made since the last upload are lost — that is the trade
for real ext4 semantics.

**Can I access the web UI from another machine?** It binds to `127.0.0.1` only. For remote access
use an SSH tunnel: `ssh -L 8765:127.0.0.1:8765 your-server`.

## Build from source

Requires **Node.js 20+** and Linux.

```bash
git clone https://github.com/alfiwillianz/Tele2Drive.git
cd tele2drive
npm install
```

1. **Telegram app key:** create an app at [my.telegram.org](https://my.telegram.org) → *API
   development tools* and store your `api_id`/`api_hash` (written encrypted to
   `src/chave-api.dat`, which is not in the repository):
   ```bash
   node build/definir-chave.js <api_id> <api_hash>
   ```
2. **rclone** in `vendor/` (not in the repository, it is a binary):
   ```bash
   curl -fsSL -o /tmp/rclone.zip https://downloads.rclone.org/rclone-current-linux-amd64.zip
   cd /tmp && unzip rclone.zip && cp rclone-*-linux-amd64/rclone ~/tele2drive/vendor/rclone
   ```
   (or `apt install rclone` and set `TELEDISCO_RCLONE`).
3. Run and test:
   - `npm start` — run the daemon (web UI at http://127.0.0.1:8765)
   - `npm test` — test suites (the real drive test needs `fuse3` + `vendor/rclone`; it skips
     otherwise)

Build notes, the differences against upstream and the known limitations are in
[PROJECT-NOTES.md](PROJECT-NOTES.md).

## Project structure

| Folder / file | What it is |
|---|---|
| `daemon.js` | headless daemon: HTTP server (web UI + JSON API + SSE), config, systemd |
| `bin/tele2d.js` | CLI: start/stop/status/mount/unmount/open/service |
| `renderer/` | web interface (HTML, CSS, JS) + `client.js` (the `window.api` shim over HTTP) |
| `src/engine.js` | ties everything together: login, index, server, mount, sync |
| `src/telegram.js` | Telegram connection (GramJS), chunked upload/download, preview cache |
| `src/webdav.js` | local WebDAV server the drive talks to |
| `src/index-store.js` | index of folders and files |
| `src/mount.js` | mounting: rclone + FUSE (default) or ext4 image |
| `src/ext4img.js` | ext4 image mode: image in the channel, mkfs, loop mount, sync |
| `src/sync.js`, `src/pastas.js` | conversation sync and folders = private channels |
| `src/previas.js`, `src/miniaturas.js` | load cache and icon/thumbnail pre-loader (Windows-only worker) |
| `src/cifra.js` | optional file encryption (password key vault, AES-256) |
| `src/chave-api.js` | reads/writes the embedded Telegram app key |
| `test/` | automated tests (`npm test`) |
| `build/` | icon generator, key writer, verification helpers (Windows-era tools) |

Important code rule: never use `fs.*Sync` on the mount point inside the daemon. It serves the
drive's files itself, and a synchronous call freezes everything. Use `fs.promises`.

## Security and privacy

- **Everyone uses their own account.** Channel, index and session stay on the machine and account
  of whoever is using it.
- **Secrets encrypted locally:** `config.json` stores the session and the encryption key wrapped
  with AES-256-GCM using `dados/chave-local.bin` (mode 0600), plus a backup copy of the config.
  Lost the machine? End the session on your phone under Settings › Devices.
- **Optional file encryption** with your own password: not even Telegram can open the contents.
- **The program never asks for your account password**, only the Telegram code or the two-step
  password if you have one.
- **No telemetry**, no third-party server in the middle: your machine talks straight to Telegram.
- **Beta:** Tele2Drive is still being tested. Do not use it as the only place for important files.
  Telegram was not designed as a backup service either: keep a copy of anything irreplaceable in
  more than one place.

## License and credits

Free to use personally and at work; see [LICENSE](LICENSE) (English) and the original
[LICENCA.txt](LICENCA.txt) (Portuguese, authoritative). Not affiliated with Telegram.

Original program **Xerife TeleDisco** © 2026 **Xerife Tech** ·
[youtube.com/@xerifetech](https://www.youtube.com/@xerifetech) ·
[github.com/XerifeTech-code/xerife-teledisco](https://github.com/XerifeTech-code/xerife-teledisco)

English fork, rebrand and Linux port: **dimzfrantic**.

Built with [GramJS](https://github.com/gram-js/gramjs) (MIT) and [rclone](https://rclone.org/)
(MIT).