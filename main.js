'use strict';

// ============================================================================
// WhatsApp Desktop — Electron wrapper around https://web.whatsapp.com
//
// SECURITY MODEL
//   web.whatsapp.com is treated as UNTRUSTED remote content:
//     - nodeIntegration: false, contextIsolation: true, sandbox: true
//     - preload exposes a NARROW contextBridge surface only (no raw ipcRenderer)
//     - navigation confined to web.whatsapp.com; external links -> OS browser
//     - popups denied via setWindowOpenHandler
//   NOTE on --no-sandbox: this app launches with the Chromium OS-level sandbox
//   DISABLED (see package.json "start"). On this Ubuntu 25.10 box the SUID
//   sandbox helper cannot be made root-owned/4755 without sudo, and AppArmor
//   blocks the unprivileged-user-namespace fallback. --no-sandbox is the only
//   no-root option. The renderer is still hardened via contextIsolation + no
//   node integration + the lockdown above, but a renderer compromise would not
//   be contained by an OS sandbox. See README for the full tradeoff.
// ============================================================================

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  ipcMain,
  session,
  shell,
  nativeTheme,
  globalShortcut,
  screen,
  Notification,
  dialog,
  desktopCapturer,
} = require('electron');

const path = require('path');

// ----------------------------------------------------------------------------
// Constants
// ----------------------------------------------------------------------------

const WHATSAPP_URL = 'https://web.whatsapp.com/';

// A clean Windows Chrome UA. WhatsApp Web rejects UAs containing the literal
// "Electron/x" / "AppName/x" tokens, and its CLIENT-SIDE sniff reads
// navigator.userAgent (not just the HTTP header). We set this at BOTH the
// session level (setUserAgent -> updates navigator.userAgent) and via
// onBeforeSendHeaders (rewrites every sub-resource request + strips any
// Electron/AppName token Electron re-appends on reload). Keep the Chrome major
// >= WhatsApp's floor (currently 129+); bump it periodically.
const UA =
  process.env.WA_UA ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';

// "persist:" prefix is MANDATORY — a bare name is in-memory and wipes login
// (cookies/localStorage) on quit. Treat this partition as precious: never
// clearStorageData() on it except from the explicit "Log out" menu item.
const PARTITION = 'persist:whatsapp';

const SETTINGS_FILE = 'window-state.json';
const MAX_ZOOM = 3;
const MIN_ZOOM = -3;

// ----------------------------------------------------------------------------
// Globals
// ----------------------------------------------------------------------------

let win = null;
let tray = null;
let badgeCount = 0; // numeric, for Linux setBadgeCount
let badgeCapped = false; // true when the real total is higher (e.g. "99+")
let hasUnreadDot = false; // favicon-fallback boolean signal
let unreadLabel = '0 unread';
let deeplinkToOpen = null;
let domReadyOnce = false;

// When true, closing the window hides to tray instead of quitting (so messages
// keep arriving). Set from settings at startup; toggled from the menu.
let closeToTray = true;
// Distinguishes a real quit (menu/tray "Quit") from a close-to-tray hide.
app.isQuitting = false;

// ----------------------------------------------------------------------------
// Early command-line switches (must run before app.whenReady)
// ----------------------------------------------------------------------------

// No-root workaround (see SECURITY MODEL above).
app.commandLine.appendSwitch('no-sandbox');

// WebRTC / calling / screen-share switches:
//   - WebRTCPipeWireCapturer: required for screen/window capture on Wayland.
//   - Disable OS media-key handling so global play/pause etc. don't steal
//     WhatsApp call audio.
app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService');

// Stable window class. On X11 this becomes WM_CLASS; on Wayland it becomes the
// surface app_id. GNOME/KDE use it to match the running window to the installed
// <APP_ID>.desktop file and thus to the taskbar/dock icon. Without this the
// window inherits the generic "electron" identity and shows no custom icon.
const APP_ID = 'whatsapp-desktop';
app.commandLine.appendSwitch('class', APP_ID);

// ----------------------------------------------------------------------------
// Single-instance lock (must run before ready)
// ----------------------------------------------------------------------------

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  // Capture a cold-start deeplink from argv (e.g. opened via wa.me handler).
  for (const arg of process.argv) {
    const dl = parseDeeplink(arg);
    if (dl) {
      deeplinkToOpen = dl;
      break;
    }
  }

  app.on('second-instance', (_e, commandLine) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    for (const arg of commandLine) {
      const dl = parseDeeplink(arg);
      if (dl) {
        navigateToDeeplink(dl);
        break;
      }
    }
  });
}

// ----------------------------------------------------------------------------
// Settings (window bounds + dark-mode choice + zoom)
// ----------------------------------------------------------------------------

function settingsPath() {
  return path.join(app.getPath('userData'), SETTINGS_FILE);
}

function loadSettings() {
  const fs = require('fs');
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  const fs = require('fs');
  try {
    const cur = loadSettings();
    const next = { ...cur, ...patch };
    fs.writeFileSync(settingsPath(), JSON.stringify(next));
  } catch {
    /* non-fatal */
  }
}

// Launch-at-login on Linux. Electron's app.setLoginItemSettings is a no-op on
// Linux, so we manage a freedesktop autostart .desktop file ourselves.
function autostartFile() {
  const base = process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config');
  return path.join(base, 'autostart', 'whatsapp-desktop.desktop');
}

function isAutostartEnabled() {
  try {
    return require('fs').existsSync(autostartFile());
  } catch {
    return false;
  }
}

function setAutostart(enabled) {
  const fs = require('fs');
  const file = autostartFile();
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // From source: launch electron with the app dir. Packaged: the binary.
      const exec = app.isPackaged
        ? `"${process.execPath}" --no-sandbox`
        : `"${process.execPath}" "${app.getAppPath()}" --no-sandbox`;
      const desktop = [
        '[Desktop Entry]',
        'Type=Application',
        'Name=WhatsApp Desktop',
        'Comment=WhatsApp Web desktop wrapper',
        `Exec=${exec}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n');
      fs.writeFileSync(file, desktop);
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch {
    /* non-fatal */
  }
}

// Install a freedesktop .desktop entry + themed icons so GNOME/KDE can match
// the running window (app_id = APP_ID) to an icon. This is the only reliable
// way to get a custom taskbar/dock icon on Wayland. Idempotent; best-effort.
function installDesktopEntry() {
  const fs = require('fs');
  try {
    const dataHome =
      process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share');
    const iconSrc = path.join(__dirname, 'assets', 'icon.png');
    const traySrc = path.join(__dirname, 'assets', 'tray.png');
    if (!fs.existsSync(iconSrc)) return;

    // 1) Install icons into the hicolor theme at every standard size.
    // GNOME's panel/dock looks up an icon at a specific render size (e.g. 48/64);
    // if only a couple of sizes exist, small-size lookups can miss and fall back
    // to a generic icon while large previews (hover) still resolve. So emit the
    // full size ladder by resizing the high-res source.
    const themeBase = path.join(dataHome, 'icons', 'hicolor');
    const baseImg = nativeImage.createFromPath(iconSrc);
    const allSizes = [16, 24, 32, 48, 64, 128, 256, 512];
    for (const s of allSizes) {
      const dest = path.join(themeBase, `${s}x${s}`, 'apps', `${APP_ID}.png`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let buf;
      // Prefer the crisp pixel-art tray asset for the smallest slot if present.
      if (s === 32 && fs.existsSync(traySrc)) {
        buf = nativeImage.createFromPath(traySrc).toPNG();
      } else if (!baseImg.isEmpty()) {
        buf = baseImg.resize({ width: s, height: s, quality: 'best' }).toPNG();
      }
      if (buf && buf.length) fs.writeFileSync(dest, buf);
    }
    // Legacy pixmaps fallback for non-theme-aware lookups.
    try {
      const pix = path.join(dataHome, 'pixmaps');
      fs.mkdirSync(pix, { recursive: true });
      if (!baseImg.isEmpty()) {
        fs.writeFileSync(
          path.join(pix, `${APP_ID}.png`),
          baseImg.resize({ width: 256, height: 256, quality: 'best' }).toPNG()
        );
      }
    } catch {
      /* non-fatal */
    }

    // 2) Write the desktop entry. StartupWMClass must equal the window class.
    const exec = app.isPackaged
      ? `"${process.execPath}" --class=${APP_ID} --name=${APP_ID} %U`
      : `"${process.execPath}" "${app.getAppPath()}" --no-sandbox --class=${APP_ID} --name=${APP_ID} %U`;
    const desktop = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=WhatsApp',
      'GenericName=Messenger',
      'Comment=WhatsApp Web desktop wrapper',
      `Exec=${exec}`,
      `Icon=${APP_ID}`,
      'Terminal=false',
      `StartupWMClass=${APP_ID}`,
      'StartupNotify=true',
      'Categories=Network;InstantMessaging;Chat;',
      'MimeType=x-scheme-handler/whatsapp;',
      '',
    ].join('\n');
    const appsDir = path.join(dataHome, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    fs.writeFileSync(path.join(appsDir, `${APP_ID}.desktop`), desktop);

    // 3) Refresh caches (best-effort; GNOME usually picks up without this).
    const { execFile } = require('child_process');
    execFile('gtk-update-icon-cache', ['-f', '-t', path.join(dataHome, 'icons', 'hicolor')], () => {});
    execFile('update-desktop-database', [appsDir], () => {});
  } catch {
    /* non-fatal: icon just falls back to generic */
  }
}

let saveBoundsTimer = null;
function scheduleBoundsSave() {
  if (!win) return;
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(() => {
    saveSettings({
      bounds: win.getBounds(),
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
    });
  }, 250);
}

// ----------------------------------------------------------------------------
// Deeplink handling (wa.me / https://wa.me/<phone> -> web.whatsapp.com chat)
// ----------------------------------------------------------------------------

function parseDeeplink(arg) {
  if (!arg) return null;
  try {
    const u = new URL(arg);
    const h = u.hostname.toLowerCase();
    if (h === 'wa.me' || h.endsWith('.wa.me')) {
      const phone = u.pathname.replace(/^\//, '');
      const text = u.searchParams.get('text');
      let target = WHATSAPP_URL;
      if (phone) {
        target += `send?phone=${encodeURIComponent(phone)}`;
        if (text) target += `&text=${encodeURIComponent(text)}`;
      }
      return target;
    }
    if (h === 'web.whatsapp.com') {
      return u.toString();
    }
  } catch {
    /* not a URL */
  }
  return null;
}

function navigateToDeeplink(target) {
  if (!win) return;
  win.webContents.loadURL(target);
}

// ----------------------------------------------------------------------------
// Session hardening
// ----------------------------------------------------------------------------

function configureSession() {
  const ses = session.fromPartition(PARTITION);

  // (1) Set the UA at session level so navigator.userAgent is correct, not
  //     just the HTTP header. This applies to all requests in this session.
  ses.setUserAgent(UA);

  // NOTE: We intentionally do NOT inject a restrictive CSP or rewrite
  // response headers. WhatsApp Web is a large SPA that ships its own
  // inline/eval scripts from its own origins; a stricter CSP than WhatsApp's
  // own would break the app. The meaningful security boundary here is
  // contextIsolation + no node integration + navigation/pop-up lockdown
  // (see SECURITY MODEL), not a header override.

  // (3) Permissions: grant media (calls) for the WhatsApp origin, DENY web
  //     notifications (we relay our own via the main-world shim), deny
  //     everything else by default. MUST be set after app.whenReady.
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'notifications') return callback(false);
    if (permission === 'media') return callback(true);
    return callback(false);
  });
  ses.setPermissionCheckHandler((wc, permission) => {
    if (!wc) return false;
    let origin = '';
    try {
      origin = new URL(wc.getURL()).origin;
    } catch {
      return false;
    }
    if (origin !== 'https://web.whatsapp.com') return false;
    if (permission === 'notifications') return false;
    if (permission === 'media') return true;
    return false;
  });

  // (4) Downloads: use Electron's own save dialog (do NOT combine
  //     showSaveDialog + setSavePath — that path never reaches 'completed').
  ses.on('will-download', (_event, item) => {
    const filename = item.getFilename() || 'download';
    item.setSaveDialogOptions({
      defaultPath: filename,
      title: 'Save file from WhatsApp',
    });
  });

  // (5) Screen sharing: handle navigator.mediaDevices.getDisplayMedia()
  //     requests from WhatsApp Web. We enumerate sources with desktopCapturer,
  //     show a native picker, and return the chosen screen/window.
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!request.videoRequested) {
      return callback({ video: undefined, audio: request.audioRequested ? 'loopback' : undefined });
    }

    let origin = '';
    try {
      origin = new URL(request.frame.url).origin;
    } catch {
      origin = '';
    }
    if (origin !== 'https://web.whatsapp.com') {
      return callback({ video: undefined, audio: undefined });
    }

    desktopCapturer
      .getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 240, height: 140 },
        fetchWindowIcons: true,
      })
      .then((sources) => {
        if (!sources || sources.length === 0) {
          dialog.showMessageBox(win || undefined, {
            type: 'warning',
            buttons: ['OK'],
            title: 'Screen sharing unavailable',
            message:
              'No screen or window sources were found.\n' +
              'On Wayland, make sure PipeWire and xdg-desktop-portal are running.',
          });
          return callback({ video: undefined, audio: undefined });
        }
        showScreenSharePicker(sources, request.audioRequested, callback);
      })
      .catch((err) => {
        console.error('desktopCapturer.getSources failed:', err);
        dialog.showMessageBox(win || undefined, {
          type: 'error',
          buttons: ['OK'],
          title: 'Screen sharing failed',
          message: String(err.message || err),
        });
        callback({ video: undefined, audio: undefined });
      });
  });
}

// ----------------------------------------------------------------------------
// Unread badge
// ----------------------------------------------------------------------------

function updateBadge(base, capped, dot) {
  badgeCount = base || 0;
  badgeCapped = !!capped;
  hasUnreadDot = !!dot;

  const display = badgeCapped
    ? `${badgeCount}+`
    : badgeCount > 0
      ? String(badgeCount)
      : hasUnreadDot
        ? '•'
        : '';

  unreadLabel =
    badgeCount > 0
      ? `${badgeCapped ? badgeCount + '+' : badgeCount} unread`
      : hasUnreadDot
        ? 'unread'
        : '0 unread';

  // Linux launcher / taskbar count (Unity, Dash to Dock, etc.) — int-only API.
  app.setBadgeCount(badgeCapped ? badgeCount : badgeCount);

  if (win) {
    try {
      win.setOverlayIcon(
        badgeCount > 0 || hasUnreadDot ? renderDotImage(badgeCapped ? badgeCount + '+' : String(badgeCount)) : null,
        unreadLabel,
      );
    } catch {
      /* overlay icon not supported on this platform */
    }
  }

  if (tray) {
    tray.setToolTip(unreadLabel);
    try {
      tray.setImage(trayImage());
    } catch {
      /* tray image update not supported */
    }
  }
}

// ----------------------------------------------------------------------------
// Screen share picker
// ----------------------------------------------------------------------------

function showScreenSharePicker(sources, audioRequested, callback) {
  const buttons = sources.map((s) => {
    const prefix = s.id.startsWith('screen:') ? '🖵  Screen' : '🪟  Window';
    const name = s.name || 'Untitled';
    return `${prefix}: ${name}`;
  });
  buttons.push('Cancel');

  dialog
    .showMessageBox(win || undefined, {
      type: 'question',
      buttons,
      cancelId: buttons.length - 1,
      defaultId: 0,
      title: 'Share your screen',
      message: 'Choose what to share with the WhatsApp call:',
      detail: audioRequested
        ? 'Audio sharing is enabled when supported by the desktop environment.'
        : '',
    })
    .then(({ response }) => {
      if (response < 0 || response >= sources.length) {
        return callback({ video: undefined, audio: undefined });
      }
      const source = sources[response];
      callback({
        video: source,
        audio: audioRequested ? 'loopback' : undefined,
      });
    })
    .catch((err) => {
      console.error('Screen share picker failed:', err);
      callback({ video: undefined, audio: undefined });
    });
}

// Tiny programmatic badge image (no asset files required).
function renderDotImage(label) {
  try {
    const size = 16;
    const text = label && label.length <= 3 ? label : '•';
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
      `<rect width="${size}" height="${size}" rx="4" ry="4" fill="#25D366"/>` +
      `<text x="50%" y="55%" font-family="Arial,Helvetica,sans-serif" ` +
      `font-size="${text.length > 1 ? 8 : 11}" font-weight="bold" ` +
      `fill="white" text-anchor="middle" dominant-baseline="middle">${text}</text>` +
      `</svg>`;
    return nativeImage.createFromDataURL(
      'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'),
    );
  } catch {
    return nativeImage.createEmpty();
  }
}

// Generate a crisp WhatsApp-style icon (green rounded square + white phone
// handset) at any size, with an optional red unread badge in the corner. Drawn
// programmatically so the app needs no binary asset files.
function renderWhatsAppIcon(size, badgeText) {
  try {
    const r = Math.round(size * 0.22); // corner radius
    // Material "phone" glyph, designed on a 24x24 grid; we translate+scale it
    // to sit centered within ~64% of the icon.
    const phone =
      'M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 ' +
      '1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 ' +
      '1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 ' +
      '2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z';
    const glyphScale = (size * 0.6) / 24;
    const glyphOffset = size * 0.2;
    let badge = '';
    if (badgeText) {
      const bx = size - size * 0.27;
      const by = size * 0.27;
      const br = size * 0.26;
      const fontSize = badgeText.length > 1 ? size * 0.3 : size * 0.36;
      badge =
        `<circle cx="${bx}" cy="${by}" r="${br}" fill="#ff3b30" ` +
        `stroke="#ffffff" stroke-width="${size * 0.03}"/>` +
        `<text x="${bx}" y="${by}" font-family="Arial,Helvetica,sans-serif" ` +
        `font-size="${fontSize}" font-weight="bold" fill="#ffffff" ` +
        `text-anchor="middle" dominant-baseline="central">${badgeText}</text>`;
    }
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
      `<rect width="${size}" height="${size}" rx="${r}" ry="${r}" fill="#25D366"/>` +
      `<g transform="translate(${glyphOffset},${glyphOffset}) scale(${glyphScale})">` +
      `<path d="${phone}" fill="#ffffff"/></g>` +
      badge +
      `</svg>`;
    return nativeImage.createFromDataURL(
      'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'),
    );
  } catch {
    return nativeImage.createEmpty();
  }
}

// ----------------------------------------------------------------------------
// Tray (graceful: works with no asset files)
// ----------------------------------------------------------------------------

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: unreadLabel, enabled: false },
    { type: 'separator' },
    {
      label: 'Open',
      click: () => {
        if (win) {
          win.show();
          win.focus();
        }
      },
    },
    {
      label: 'New chat',
      click: () => {
        if (win) {
          win.show();
          win.focus();
          win.webContents.loadURL(WHATSAPP_URL);
        }
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
}

// Build the tray image at the current unread state (badge baked into the icon).
function trayImage() {
  try {
    const fs = require('fs');
    const trayPath = path.join(__dirname, 'assets', 'tray.png');
    if (fs.existsSync(trayPath)) return nativeImage.createFromPath(trayPath);
  } catch {
    /* ignore */
  }
  const badge = badgeCapped
    ? badgeCount + '+'
    : badgeCount > 0
      ? String(badgeCount > 99 ? '99' : badgeCount)
      : hasUnreadDot
        ? '•'
        : '';
  return renderWhatsAppIcon(32, badge);
}

function createTray() {
  try {
    tray = new Tray(trayImage());
    tray.setToolTip(unreadLabel);
    tray.setContextMenu(buildTrayMenu());
    // Linux requires setContextMenu() again even for single-item changes;
    // rebuild lazily on hover to avoid per-tick flicker.
    tray.on('mouse-enter', () => {
      if (tray) tray.setContextMenu(buildTrayMenu());
    });
    tray.on('click', () => {
      if (win) {
        if (win.isVisible()) {
          win.hide();
        } else {
          win.show();
          win.focus();
        }
      }
    });
  } catch {
    // Headless / no system tray: continue without one.
    tray = null;
  }
}

// ----------------------------------------------------------------------------
// Application menu (zoom / reload / dark mode / log out accelerators)
// ----------------------------------------------------------------------------

function buildAppMenu() {
  const isDark = nativeTheme.shouldUseDarkColors;
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Reload WhatsApp',
          accelerator: 'CmdOrCtrl+R',
          click: () => win && win.webContents.reload(),
        },
        {
          label: 'Log out (unlink this device)',
          click: async () => {
            const choice = await dialog.showMessageBox(win, {
              type: 'warning',
              buttons: ['Log out', 'Cancel'],
              defaultId: 1,
              title: 'Log out of WhatsApp?',
              message:
                'This clears the stored WhatsApp session and you will need to scan the QR code again.',
            });
            if (choice.response === 0) {
              await session.fromPartition(PARTITION).clearStorageData();
              if (win) win.webContents.loadURL(WHATSAPP_URL);
            }
          },
        },
        { type: 'separator' },
        { label: 'Quit', accelerator: 'CmdOrCtrl+Q', role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom', accelerator: 'CmdOrCtrl+0' },
        { role: 'zoomIn', accelerator: 'CmdOrCtrl+=' },
        { role: 'zoomOut', accelerator: 'CmdOrCtrl+-' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        {
          label: 'Always on top: ' + (win && win.isAlwaysOnTop() ? 'On' : 'Off'),
          click: () => {
            if (!win) return;
            const next = !win.isAlwaysOnTop();
            win.setAlwaysOnTop(next);
            saveSettings({ alwaysOnTop: next });
            Menu.setApplicationMenu(buildAppMenu());
          },
        },
        { type: 'separator' },
        {
          label: 'Close to tray (keep running in background)',
          type: 'checkbox',
          checked: closeToTray,
          click: (item) => {
            closeToTray = item.checked;
            saveSettings({ closeToTray });
          },
        },
        {
          label: 'Launch at login',
          type: 'checkbox',
          checked: isAutostartEnabled(),
          click: (item) => {
            setAutostart(item.checked);
            Menu.setApplicationMenu(buildAppMenu());
          },
        },
        { type: 'separator' },
        {
          label: 'Dark mode: ' + (isDark ? 'On' : 'Off'),
          click: () => {
            nativeTheme.themeSource = isDark ? 'light' : 'dark';
            saveSettings({ darkMode: nativeTheme.themeSource });
            Menu.setApplicationMenu(buildAppMenu());
          },
        },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About',
          click: () => {
            dialog.showMessageBox(win, {
              type: 'info',
              title: 'WhatsApp Desktop',
              message: 'WhatsApp Desktop',
              detail:
                'Unofficial Electron wrapper for web.whatsapp.com.\n' +
                'Electron ' + process.versions.electron + ' / Chromium ' +
                process.versions.chrome,
            });
          },
        },
        {
          label: 'Open web.whatsapp.com in browser',
          click: () => shell.openExternal(WHATSAPP_URL),
        },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

// ----------------------------------------------------------------------------
// Window
// ----------------------------------------------------------------------------

function createWindow() {
  const settings = loadSettings();
  let bounds = { width: 1100, height: 720 };
  let isMaximized = false;
  let isFullScreen = false;
  if (settings.bounds) {
    // Validate against currently-attached displays so we don't open off-screen.
    try {
      const display = screen.getDisplayMatching(settings.bounds);
      if (display && display.id !== undefined) bounds = settings.bounds;
      isMaximized = !!settings.isMaximized;
      isFullScreen = !!settings.isFullScreen;
    } catch {
      /* ignore corrupt bounds */
    }
  }

  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 380,
    minHeight: 500,
    title: 'WhatsApp',
    backgroundColor: '#111b21',
    show: false,
    // Hide the menu bar like a modern Windows/UWP app; press Alt to reveal it.
    autoHideMenuBar: true,
    icon: iconImage(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: true,
      // userAgent here would only cover the initial load; we set it on the
      // session instead (see configureSession) so it applies to navigator
      // AND every sub-resource. We also set it on webContents below.
    },
  });

  // Renderer-level UA (covers navigator.userAgent for this window).
  win.webContents.setUserAgent(UA);

  // ---- Navigation confinement -------------------------------------------
  win.webContents.on('will-navigate', (e, url) => {
    if (!url) return;
    let target;
    try {
      target = new URL(url);
    } catch {
      e.preventDefault();
      return;
    }
    const sameOrigin = target.origin === 'https://web.whatsapp.com';
    if (sameOrigin) return; // allow in-app SPA navigations
    e.preventDefault();
    // wa.me deeplink -> open inside the app
    const dl = parseDeeplink(url);
    if (dl) {
      navigateToDeeplink(dl);
    } else {
      shell.openExternal(url);
    }
  });

  // Popups: deny; route external http(s) to the OS browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const dl = parseDeeplink(url);
    if (dl) {
      navigateToDeeplink(dl);
    } else {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // ---- Unread badge via document.title "(N)" / "(N+)" -------------------
  win.webContents.on('page-title-updated', (_e, title) => {
    const m = title.match(/\((\d+)(\+)?\)/);
    const base = m ? parseInt(m[1], 10) : 0;
    const capped = !!(m && m[2] === '+');
    updateBadge(base, capped, base > 0 || capped ? false : hasUnreadDot);
  });

  // ---- Notification shim injection (main world) -------------------------
  // contextIsolation prevents the preload from reassigning window.Notification,
  // so we inject the shim into the page's main world from the privileged
  // process. Re-inject on in-page SPA navigations that may reassign it.
  win.webContents.on('dom-ready', () => {
    injectNotificationShim(win.webContents);
    unregisterStaleServiceWorkers(win.webContents);
    if (!domReadyOnce) {
      domReadyOnce = true;
      const zoom = loadSettings().zoom;
      if (typeof zoom === 'number') win.webContents.setZoomLevel(zoom);
    }
  });
  win.webContents.on('did-navigate-in-page', () => {
    injectNotificationShim(win.webContents);
  });

  // ---- Load failures -> retry page for genuine network errors only ------
  win.webContents.on('did-fail-load', (_e, errorCode, errorDesc, validatedURL) => {
    const isRealNetworkError =
      errorCode <= -100 && errorCode >= -118 &&
      errorCode !== -112 && // NO_SSL_BOSERVER_ALGORITHMS
      errorCode !== -115;     // SSL_CLIENT_AUTH_PRIVATE_KEY_ACCESS_DENIED
    if (validatedURL && validatedURL.startsWith('http') && isRealNetworkError) {
      win.webContents.loadURL(retryPageUrl(errorDesc || 'Network error'));
    } else {
      // Log non-network errors so we can diagnose blocks/crashes.
      console.error(
        `[did-fail-load] code=${errorCode} desc="${errorDesc}" url=${validatedURL}`,
      );
    }
  });

  // ---- Window state persistence -----------------------------------------
  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);
  win.on('maximize', () => scheduleBoundsSave());
  win.on('unmaximize', () => scheduleBoundsSave());
  win.on('enter-full-screen', () => scheduleBoundsSave());
  win.on('leave-full-screen', () => scheduleBoundsSave());
  win.on('close', () => {
    // Persist final zoom.
    try {
      saveSettings({ zoom: win.webContents.getZoomLevel() });
    } catch {
      /* ignore */
    }
  });

  // Close-to-tray: hide the window instead of quitting so messages keep
  // arriving in the background. A real quit (menu/tray "Quit") sets
  // app.isQuitting first, so this guard lets it through.
  win.on('close', (e) => {
    if (closeToTray && !app.isQuitting && tray) {
      e.preventDefault();
      win.hide();
    }
  });

  // Right-click context menu: editing actions + spell-check suggestions and
  // "Add to dictionary" (uses the addWord IPC already exposed via preload).
  win.webContents.on('context-menu', (_e, params) => {
    const template = [];
    const { selectionText, isEditable, misspelledWord, dictionarySuggestions } = params;

    if (misspelledWord && dictionarySuggestions && dictionarySuggestions.length) {
      for (const s of dictionarySuggestions) {
        template.push({ label: s, click: () => win.webContents.replaceMisspelling(s) });
      }
      template.push({ type: 'separator' });
      template.push({
        label: 'Add to dictionary',
        click: () =>
          session.fromPartition(PARTITION).addWordToSpellCheckerDictionary(misspelledWord),
      });
      template.push({ type: 'separator' });
    }

    if (isEditable) {
      template.push({ role: 'cut', enabled: !!selectionText });
      template.push({ role: 'copy', enabled: !!selectionText });
      template.push({ role: 'paste' });
      template.push({ role: 'selectAll' });
    } else if (selectionText) {
      template.push({ role: 'copy' });
      template.push({ role: 'selectAll' });
    }

    if (template.length) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  });

  // Show after layout to avoid the Windows maximize-shows-window-early bug.
  win.once('ready-to-show', () => {
    if (isMaximized) win.maximize();
    if (isFullScreen) win.setFullScreen(true);
    if (settings.alwaysOnTop) win.setAlwaysOnTop(true);
    win.show();
    if (deeplinkToOpen) {
      navigateToDeeplink(deeplinkToOpen);
      deeplinkToOpen = null;
    }
  });

  win.webContents.loadURL(deeplinkToOpen || WHATSAPP_URL);
}

function iconImage() {
  try {
    const fs = require('fs');
    const p = path.join(__dirname, 'assets', 'icon.png');
    if (fs.existsSync(p)) return nativeImage.createFromPath(p);
  } catch {
    /* ignore */
  }
  // No asset shipped: draw a proper WhatsApp-green app icon.
  return renderWhatsAppIcon(256, '');
}

// ----------------------------------------------------------------------------
// Notification shim (injected into the PAGE main world, not the preload)
// ----------------------------------------------------------------------------

const SHIM = `
(function () {
  try {
    if (window.__waDesktopNotificationShim) return;
    window.__waDesktopNotificationShim = true;
    function ShimNotification(title, options) {
      options = options || {};
      var payload = {
        title: String(title || ''),
        body: String(options.body || ''),
        tag: options.tag || '',
        icon: options.icon || '',
      };
      try { window.appBridge && window.appBridge.notify(payload); } catch (e) {}
    }
    ShimNotification.permission = 'granted';
    ShimNotification.requestPermission = function () {
      return Promise.resolve('granted');
    };
    ShimNotification.prototype.close = function () {};
    Object.defineProperty(ShimNotification, 'maxActions', { get: function () { return 0; } });
    Object.defineProperty(window, 'Notification', { value: ShimNotification, writable: true, configurable: true });
  } catch (e) {}
})();
`;

function injectNotificationShim(webContents) {
  try {
    webContents.executeJavaScript(SHIM, true);
  } catch {
    /* page may not be ready yet */
  }
}

// WhatsApp's cached Service Worker can keep serving the "unsupported browser"
// block page after the UA fix; unregister stale SWs once.
function unregisterStaleServiceWorkers(webContents) {
  try {
    webContents.executeJavaScript(
      `if(navigator.serviceWorker){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister();});}).catch(function(){});}`,
      true,
    );
  } catch {
    /* ignore */
  }
}

// ----------------------------------------------------------------------------
// Offline retry page
// ----------------------------------------------------------------------------

function retryPageUrl(reason) {
  const html =
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<style>body{font-family:sans-serif;background:#111b21;color:#e9edef;' +
    'display:flex;align-items:center;justify-content:center;height:100vh;' +
    'margin:0;text-align:center}.box{max-width:420px;padding:24px}h1{font-size:20px}' +
    'button{background:#00a884;color:#fff;border:0;border-radius:8px;padding:12px 20px;' +
    'font-size:15px;cursor:pointer;margin-top:16px}</style></head>' +
    '<body><div class="box"><h1>Could not reach WhatsApp Web</h1>' +
    '<p>' + (reason || 'Network error') + '. Check your connection.</p>' +
    "<button onclick=\"location.href='https://web.whatsapp.com/'\">Retry</button>" +
    '</div></body></html>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

// ----------------------------------------------------------------------------
// IPC handlers (each validates the sender frame)
// ----------------------------------------------------------------------------

ipcMain.handle('notify', (event, payload) => {
  if (!event.senderFrame || !Notification.isSupported()) return;
  try {
    const origin = new URL(event.senderFrame.url).origin;
    if (origin !== 'https://web.whatsapp.com') return;
  } catch {
    return;
  }
  const n = new Notification({
    title: payload.title || 'WhatsApp',
    body: payload.body || '',
    silent: false,
  });
  n.on('click', () => {
    if (win) {
      win.show();
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  n.show();
});

ipcMain.handle('dark-mode:get', () => nativeTheme.shouldUseDarkColors);

// Favicon-badge fallback from the preload. The title parser in
// page-title-updated is authoritative; this only supplies the boolean "dot"
// signal when the title has no "(N)".
ipcMain.on('unread-favicon', (_event, hasUnread) => {
  if (badgeCount > 0 || badgeCapped) return; // title signal wins
  updateBadge(0, false, !!hasUnread);
});

ipcMain.handle('add-dictionary-word', (event, word) => {
  try {
    const origin = new URL(event.senderFrame.url).origin;
    if (origin !== 'https://web.whatsapp.com') return;
  } catch {
    return;
  }
  session.fromPartition(PARTITION).addWordToSpellCheckerDictionary(String(word || ''));
});

// ----------------------------------------------------------------------------
// App lifecycle
// ----------------------------------------------------------------------------

app.whenReady().then(() => {
  // Apply persisted preferences.
  closeToTray = loadSettings().closeToTray !== false; // default: on
  installDesktopEntry();
  const darkChoice = loadSettings().darkMode;
  if (darkChoice) {
    // darkChoice may be 'system' | 'light' | 'dark'
    nativeTheme.themeSource = darkChoice;
  }

  configureSession();

  // Spell-checker language: try to match the system locale, fall back to en-US.
  const ses = session.fromPartition(PARTITION);
  const avail = ses.availableSpellCheckerLanguages || [];
  const locale = (app.getLocale() || 'en-US').replace('_', '-');
  if (avail.includes(locale)) ses.setSpellCheckerLanguages([locale]);
  else if (avail.includes('en-US')) ses.setSpellCheckerLanguages(['en-US']);

  createTray();
  createWindow();
  Menu.setApplicationMenu(buildAppMenu());

  // Push dark-mode changes to the renderer (WhatsApp Web follows
  // prefers-color-scheme, which Chromium derives from nativeTheme).
  nativeTheme.on('updated', () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('dark-mode-changed', nativeTheme.shouldUseDarkColors);
    }
    Menu.setApplicationMenu(buildAppMenu());
  });
});

// Keep running when no windows are open (tray-only) on all platforms.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // With a tray we can keep alive; but to behave like a normal app, quit.
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
  else if (win) win.show();
});

// Flush cookies promptly on quit so a just-written session isn't lost within
// the ~30s auto-flush window.
app.on('before-quit', () => {
  // Single choke point: every quit path (menu, tray, OS) routes through here,
  // so flagging it lets the close-to-tray window handler allow the close.
  app.isQuitting = true;
  try {
    session.fromPartition(PARTITION).cookies.flushStore();
  } catch {
    /* ignore */
  }
  if (tray) {
    try {
      tray.destroy();
    } catch {
      /* ignore */
    }
  }
});