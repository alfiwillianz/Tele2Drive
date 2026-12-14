# Tele2Drive — English rebuild notes

Personal fork of [XerifeTech-code/xerife-teledisco](https://github.com/XerifeTech-code/xerife-teledisco)
v0.10.0: translated to English, renamed to **Tele2Drive**, new theme/layout/icon, no YouTube links,
and a built-in form for using your own Telegram app key.

Upstream is kept as the `upstream` remote (branch `upstream/main`) so updates can be rebased in.

## Linux port (v0.12.0) — current state

The app was ported from Windows/Electron to **Linux-only, headless daemon + web UI**:

- **Electron removed.** `main.js`/`preload.js` are gone. `daemon.js` is a plain Node process:
  an HTTP server that serves `renderer/` (the web UI), exposes the old IPC handlers as
  `POST /api/<nome>`, and pushes `estado`/`erro` over SSE (`/api/events`). It binds to
  `127.0.0.1` only; a second instance detects the first via `/api/estado` and exits.
- **CLI** `bin/tele2d.js` (`npm link` → `tele2d`): start/stop/status/mount/unmount/open/url/service.
- **Secrets**: no DPAPI/safeStorage — `config.json` secrets (`apiHash`, `session`, `chaveCifra`)
  are AES-256-GCM encrypted with `dados/chave-local.bin` (0600). The `l1:` format is the same as
  the old Electron fallback, and a Windows config copied over is preserved (DPAPI values that
  cannot be decrypted stay in the file untouched).
- **Mounting** (`src/mount.js` rewritten): no drive letters, no WinFsp, no `net use`.
  - **FUSE mode (default):** `rclone mount :webdav: <point>` with the same flags as before
    (minus the WinFsp-only `-o FileSystemName`). Needs `/dev/fuse` + `fusermount3` (`fuse3`),
    no root. Mount state is read from `/proc/mounts` (never by stat-ing the point — deadlock rule).
  - **ext4 image mode** (`src/ext4img.js`, new): a disk image (`dados/tele2drive.img`, sparse,
    default 8 GB, Options › ext4 image) stored in the main channel as documents
    `tele2drive.img.partNNN` (1.9 GB parts, old parts deleted after each upload). Mount = download
    remote image (or create local), `mkfs.ext4` if needed, `losetup -f --show` + `mount` —
    **needs root** (`/dev/loop-control` is root:disk). Unmount = `sync` + `umount` + `losetup -d`
    + upload. Periodic upload while mounted (default 10 min, 0 = only on unmount).
    Last writer wins across machines (the channel is the source of truth).
- **Web UI** (`renderer/client.js`, new): recreates the old `window.api` (preload bridge) over
  fetch + EventSource, so `renderer/app.js` keeps working almost unchanged. UI changes: mount
  point + mode selector instead of drive letter, FUSE notice instead of WinFsp, cache folder is a
  text field instead of a folder picker, "Start on login" toggles the systemd user service,
  ext4 options card (image size + upload interval), thumbnails note "Windows-only".
- **miniaturas.js**: the PowerShell thumbnail worker is Windows-only; on Linux `iniciar()` is a
  no-op and `info().suportado` is false. The read cache (prévias) still works everywhere.
- **systemd**: `tele2d service install` writes a user unit; `--system` writes a root unit (needed
  for ext4 mode). `Options › Start on login` enables/disables the user unit via `systemctl --user`.
- **Tests**: `test-drive.js` mounts via rclone+FUSE (skips without `fuse3`/`vendor/rclone`);
  `test-icones.js` uses a synthetic PE instead of regedit.exe/electron.exe; new
  `test-ext4img.js` covers image create/mkfs/upload/download/grow offline (fake storage).
  All suites run on plain Node.
- **Data folder**: `~/.local/share/Tele2Drive/dados` (XDG), overridable with `TELEDISCO_DATA_DIR`.
  Port: `TELEDISCO_PORT` (default 8765). rclone: `TELEDISCO_RCLONE` or `vendor/rclone` or PATH.

The rest of this file describes the **Windows/Electron era** (v0.10–0.11) and is kept for history;
the `build/` scripts that mention Electron, electron-builder, WinFsp or NSIS are Windows-era tools
that no longer run here.

## Build (Windows era — historical)

Requires Node 20+ and Windows. On this machine the caches must live off the system drive (C: is
nearly full):

```bash
export npm_config_cache="E:/Hermes/data/cache/npm"
export ELECTRON_CACHE="E:/Hermes/data/cache/electron"
export electron_config_cache="E:/Hermes/data/cache/electron"
export ELECTRON_BUILDER_CACHE="E:/Hermes/data/cache/electron-builder"
npm install
node node_modules/electron/install.js   # if the electron binary is missing
npm test
npx electron-builder --win nsis portable
```

Two variants are built from the same tree. Only one thing differs: whether the Telegram app key
(`src/chave-api.dat`) is bundled.

| | Personal | Public |
|---|---|---|
| command | `npm run dist:personal` | `npm run dist:public` |
| config | `package.json` → `build` | `build/public.config.js` |
| output | `dist/` | `dist-public/` |
| app key | embedded, works out of the box | **not** embedded, user pastes their own in Options |
| productName | Tele2Drive | Tele2Drive Public |
| appId | com.dimzfrantic.tele2drive | com.dimzfrantic.tele2drive.public |
| artifacts | `Tele2Drive-0.10.0-setup.exe` / `-portable.exe` | `Tele2Drive-Public-0.10.0-setup.exe` / `-portable.exe` |

`npm run dist` builds both. Different productName/appId means both can be installed side by side
(separate folders, shortcuts and uninstall entries).

Artifacts:
- `dist/Tele2Drive-0.10.0-setup.exe` — NSIS installer, also installs WinFsp
- `dist/Tele2Drive-0.10.0-portable.exe`
- `dist-public/Tele2Drive-Public-0.10.0-setup.exe`
- `dist-public/Tele2Drive-Public-0.10.0-portable.exe`

Helpers:
- `npm run clean` — removes electron-builder/NSIS staging left in `%TEMP%` (`ns*.tmp`, `t-XXXXXX`);
  `npm run clean -- --all` also removes `dist\win-unpacked`. It is chained at the end of
  `npm run dist`, and skips locked entries (a portable copy running from `%TEMP%` locks its own).
- `node build/verify-asar.js [--public]` — checks a packaged bundle: English UI, categories, and
  that the key is present (personal) or absent (public)
- `node build/check-wiring.js` — every element id used by the renderer exists in the HTML
- `python3 build/gerar-icone-tele2drive.py` — regenerates `assets/icon.png` and `assets/icon.ico`

## App key (Telegram api_id / api_hash)

`src/chave-api.dat` is gitignored and is not in upstream. It is written from `.apikey.txt`
(two lines: api_id, api_hash) with `node build/definir-chave.js <api_id> <api_hash>`.

Two ways to supply a key at runtime:
1. Built-in key: `src/chave-api.dat`, baked into the build (what this build uses).
2. User key: Options → *Telegram app key* → *Use my own api_id and api_hash*. The public build has
   no built-in key, so it starts on this path and the form opens by itself. Stored in
   `config.json` with `apiHash` encrypted by Windows DPAPI; the hash is never shown again after
   saving. Changing the key signs the user out, because the session belongs to the old api_id.

`engine._api()` prefers the user key and falls back to the built-in one.

## What changed vs upstream

- **English everywhere**: UI, log lines, error messages, installer `DetailPrint`, build metadata.
- **Rename**: `productName`/`shortcutName` Tele2Drive, `appId` `com.dimzfrantic.tele2drive`,
  portable data folder `Tele2Drive-dados`, cache folder `Tele2Drive-cache`, drive label and WebDAV
  root name `Tele2Drive`, `deviceModel` shown in Telegram → Tele2Drive.
- **Theme + layout**: Telegram-blue palette (`#2aabee` family) and a top navigation bar instead of
  the left sidebar. Footer carries the credit.
- **Icon**: generated from `build/gerar-icone-tele2drive.py` (drive body + upload badge, 16–256 px ICO).
- **No YouTube**: the footer links, the `abrirLink` IPC channel and the "open YouTube when the
  window is closed" behaviour are all gone.
- **App key form**: see above.
- **Category folders**: `Fotos→Photos`, `Vídeos→Videos`, `Músicas→Music`, `Documentos→Documents`,
  `Programas→Programs`, `Compactados→Archives`, `Outros→Other`, plus an idempotent index-only
  migration (`migrarCategorias`) that runs at startup.
- **Phone login** no longer assumes Brazil: the old code injected `+55` and validated DDD lengths.
- Tests updated for the new strings, plus a migration/idempotency test.

## Intentionally NOT changed

- `CHANNEL_TITLE` is now `Tele2Drive` (the channel is created with this name at first login), but
  `CHANNEL_MARK = '#teledisco-v1'` stays: it is the marker used to find the channel again. Changing
  it makes the app create a second channel and ignore the existing one.
- `app: 'xerife-teledisco'` inside the index JSON stays as-is: nothing reads it, and keeping it
  keeps the index format identical to upstream.
- The XOR key in `src/chave-api.js` stays as-is (it obfuscates the embedded key file).
- "Based on Xerife TeleDisco" credit stays in the footer, per LICENCA.txt.

## Publishing

`publish.ps1` replaces the upstream `publicar-github.ps1` (removed: it pushed to a repo named
`xerife-teledisco`, committed as "Xerife Tech" and published Xerife-branded release notes).

```powershell
.\publish.ps1                      # create/refresh the repo (private by default), push source
.\publish.ps1 -Visibility public
.\publish.ps1 -Release             # also upload the PUBLIC build to a v<version> release
```

It refuses to continue when a sensitive file is tracked (`chave-api.dat`, `.apikey.txt`, `dados/`,
`config.json`, `registro.log`, `dist/`, `dist-public/`), and `-Release` only uploads artifacts from
`dist-public/` — the personal build in `dist/` carries the embedded app key and must never be
published.

Live repo: <https://github.com/dimzfrantic/Tele2Drive> (public). Releases use the fixed asset names
`Tele2Drive-Public-Setup.exe` / `Tele2Drive-Public-Portable.exe`, so
`releases/latest/download/<name>` always resolves to the newest version.

Docs are English-only now: `README.md` is the Tele2Drive README, `LICENSE` is the English version
of the terms, `LICENCA.txt` is the original Portuguese text (authoritative). The Portuguese
`LEIA-ME.md` and the upstream screenshots in `docs/imagens/` were removed — they showed the old
Portuguese sidebar UI.

## Update notice

`src/atualizacao.js` asks `api.github.com/repos/dimzfrantic/Tele2Drive/releases/latest` whether a
newer release exists and the renderer shows a banner with a link to it. At most once a day
(`config.atualizacao.checadoEm`); a failed attempt still counts as an attempt, so an offline or
rate-limited machine does not hammer the API. "Skip this version" stores `config.atualizacaoIgnorada`
and the banner stays away until something newer appears.

It is deliberately **not** `electron-updater`:

- the portable build has no install location, so it cannot update itself — a real auto-updater
  would silently only ever work for the installer build;
- the NSIS target here is `oneClick: false` + `allowToChangeInstallationDirectory: true`, which
  electron-updater supports worst;
- with no code-signing certificate an interrupted self-update is worse than no self-update: the
  user is left with a half-written install and there is no telemetry to notice it.

Consequences worth remembering: nothing downloads automatically, so a release only reaches people
who click the banner. And a build from before this feature has no check at all — 0.10.0 users will
never see a banner, they have to download once by hand.

`abrirAtualizacao` refuses any URL that is not `https://github.com/<REPO>/releases/...`.

Tests: `test/test-atualizacao.js` (comparison, cache interval, skip logic, fetch contract — offline)
and `build/verify-update-banner.js` (real renderer in a hidden Electron window: banner hidden/shown,
download click, skip click).

## Known limitations (Linux port)

- ext4 image mode needs root (loop mount): run `tele2d service install --system`, or add a sudoers
  rule. FUSE mode needs no root.
- ext4 image mode is last-writer-wins across machines: the image is uploaded on unmount and
  periodically while mounted; if the daemon crashes, changes since the last upload are lost.
- The image has a fixed size (grow only: Options › ext4 image › image size; shrinking needs manual
  `resize2fs`). Filling it up means growing the image.
- The web UI binds to 127.0.0.1 only (SSH tunnel for remote access). No authentication: anyone who
  can reach the port controls the drive.
- Icon/thumbnail pre-loading (miniaturas) is Windows-only (PowerShell worker); the read cache
  (prévias) still works on Linux.
- `test-drive.js` needs `fuse3` + `vendor/rclone`; it skips otherwise. The other suites run offline.
- Vendor binaries (`vendor/rclone` 1.76.1) are gitignored and must be downloaded again on a fresh
  clone (see README › Build from source).
- The embedded key stays extractable from the checkout (XOR obfuscation). If this build is ever
  shared, build a variant without `src/chave-api.dat` so each user must enter their own key.
- The Windows-era `build/` scripts (electron-builder, NSIS, verify-asar, verify-login-flow) no
  longer run; they are kept for history.
