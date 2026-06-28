# WhatsApp Desktop for Ubuntu / Linux

> An unofficial, minimal Electron wrapper around [web.whatsapp.com](https://web.whatsapp.com) — giving you a real desktop app experience without the overhead of a full Electron port.

![Platform](https://img.shields.io/badge/platform-Linux-blue)
![Electron](https://img.shields.io/badge/built%20with-Electron-47848F)
![License](https://img.shields.io/badge/license-MIT-green)

---

## Why

WhatsApp doesn't ship an official Linux client. Running it as a browser tab loses desktop notifications, tray icon, unread badge, file-save dialogs, and calling support. This wrapper gives you all of that in ~two source files with no build step.

---

## Features

| Feature | Details |
|---|---|
| Persistent login | `persist:whatsapp` session + cookie flush on quit — stay logged in across restarts |
| User-agent fix | Clean Windows Chrome UA set at the **session** level so WhatsApp never shows "unsupported browser" |
| Unread badge | Parses `document.title` for `(N)` / `(99+)`; `app.setBadgeCount` on Linux |
| Desktop notifications | `window.Notification` shimmed in-page and relayed to OS; click to focus |
| System tray | Open / new chat / quit; tooltip shows unread count |
| File downloads | `will-download` triggers a native save dialog |
| `wa.me` links | `wa.me/<phone>` links open inside the app |
| Dark mode | Follows system theme or override via View menu |
| Zoom | `Ctrl +` / `Ctrl -` / `Ctrl 0` |
| Spellcheck | Misspelled words get suggestions + "Add to dictionary" in the context menu |
| Single instance | Second launch focuses the existing window |
| Voice / video calls | WebRTC via WhatsApp Web; camera and microphone auto-granted for `web.whatsapp.com` |
| Screen share | Native screen/window picker during calls; Wayland (PipeWire) + X11 supported |
| Window state | Size, position, zoom, maximized, always-on-top — all persisted across restarts |

---

## Requirements

- **Node.js** (any recent LTS)
- **Ubuntu / Debian-based Linux** (tested on Ubuntu 25.10)
- A WhatsApp account with a phone to scan the QR code

---

## Quick Start

```bash
git clone https://github.com/saxill/whatsapp-wrapper-ubuntulinux.git
cd whatsapp-wrapper-ubuntulinux
npm install
npm start
```

A QR code appears on first launch. Scan it with your phone:
**WhatsApp → Settings → Linked Devices → Link a Device**

Your session is stored in Electron's `userData` under the `persist:whatsapp` partition — you stay logged in across restarts.

> **Tip:** the menu bar is hidden by default (like a modern Windows app). Press `Alt` to reveal it.

---

## Optional: Custom Icons

Drop these into an `assets/` folder for a custom tray/window icon. The app runs fine without them (it falls back gracefully):

```
assets/icon.png   # window icon, e.g. 512×512 PNG
assets/tray.png   # tray icon, ideally 16×16 with transparency
```

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Alt` | Show / hide menu bar |
| `Ctrl R` | Reload WhatsApp |
| `Ctrl Q` | Quit |
| `Ctrl 0` / `+` / `-` | Reset / zoom in / zoom out |
| `F11` | Toggle fullscreen |

---

## Sandbox Note (Ubuntu 23.10+)

Electron normally uses a SUID sandbox helper or unprivileged user namespaces. On Ubuntu 23.10 and later, AppArmor blocks unprivileged user namespaces for Chromium processes — so both fallbacks fail without root.

The `npm start` script therefore passes `--no-sandbox`. This **disables the Chromium OS-level sandbox**, but the renderer is still hardened:

- Context isolation **on**
- Node integration **off**
- No raw `ipcRenderer` exposed to the page
- Navigation and pop-ups locked to `web.whatsapp.com`

If you're on a system where the SUID sandbox can be configured (or unprivileged namespaces are allowed), remove `--no-sandbox` from the `start` script in `package.json`.

---

## WhatsApp-Specific Notes

- **Linked-device expiry:** WhatsApp unlinks a device if your phone hasn't come online in ~14 days — re-scan the QR to re-link. There is also a 4-device companion cap.
- **User-agent floor:** The spoofed UA claims Chrome 129. If WhatsApp raises the minimum Chrome version, bump the `UA` constant at the top of `main.js`.
- **Screen share on Wayland:** Requires a working PipeWire + `xdg-desktop-portal` setup. X11 works out of the box.
- **Log out:** `File → Log Out` clears the stored session and forces a fresh QR scan on next launch.

---

## Project Structure

```
main.js      # Main process: window, session/UA, badge, tray, downloads, IPC, screen share
preload.js   # Isolated-world preload: narrow contextBridge surface + favicon observer
package.json # Scripts + Electron dev dependency
assets/      # Optional icons (not committed)
```

---

## Credits

Built by [Sahil Channa](https://github.com/saxill) — [sahilchanna14@gmail.com](mailto:sahilchanna14@gmail.com)

---

## Disclaimer

This is an unofficial wrapper around WhatsApp's own web interface. It is not affiliated with or endorsed by Meta or WhatsApp Inc. Use of WhatsApp is subject to their [Terms of Service](https://www.whatsapp.com/legal/terms-of-service).
