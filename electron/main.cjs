const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, Menu, nativeImage, net, protocol, shell, Tray } = require('electron');
const { startBackend } = require('./backend.cjs');
const { isReleaseUrl, isSeerrUrl, isServiceUrl } = require('./seerr-url.cjs');
const { closeAction, isHiddenStart, loginItemSettings } = require('./startup.cjs');
const { installLatest, latestRelease, latestTagWithNet } = require('./updater.cjs');

// La interfaz se sirve como app://lp-media-center, el único origen que acepta el backend. No se marca
// como `secure`: la app va a pedirle datos por HTTP a la IP de LAN, y un origen seguro lo bloquearía.
const APP_HOST = 'lp-media-center';
const APP_URL = `app://${APP_HOST}/index.html`;
const UI_DIR = path.join(__dirname, '..', 'ui');
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, supportFetchAPI: true } },
]);

const hardened = { contextIsolation: true, sandbox: true, nodeIntegration: false };

let mainWindow = null;
let seerrWindow = null;
let tray = null;
// True once the app is really quitting (tray "Salir", an update, Windows shutting down): the X stops hiding.
let quitting = false;

function serveUi(request) {
  const url = new URL(request.url);
  const file = path.normalize(path.join(UI_DIR, decodeURIComponent(url.pathname)));
  if (url.host !== APP_HOST || !file.startsWith(UI_DIR + path.sep)) {
    return new Response('No existe', { status: 404 });
  }
  return net.fetch(pathToFileURL(file).toString());
}

function openExternally(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

/** Seerr va en su propia ventana y sesión, con su login. Lo que salga de Seerr se abre en el navegador. */
function openSeerr(url) {
  if (seerrWindow) {
    seerrWindow.loadURL(url);
    seerrWindow.show();
    seerrWindow.focus();
    return;
  }
  const origin = new URL(url).origin;
  const isSameOrigin = (target) => {
    try {
      return new URL(target).origin === origin;
    } catch {
      return false;
    }
  };
  seerrWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Seerr',
    autoHideMenuBar: true,
    webPreferences: { ...hardened, partition: 'persist:seerr' },
  });
  seerrWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isSameOrigin(target)) seerrWindow.loadURL(target);
    else openExternally(target);
    return { action: 'deny' };
  });
  seerrWindow.webContents.on('will-navigate', (event, target) => {
    if (!isSameOrigin(target)) {
      event.preventDefault();
      openExternally(target);
    }
  });
  seerrWindow.on('closed', () => {
    seerrWindow = null;
  });
  seerrWindow.loadURL(url);
}

function createMainWindow({ hidden }) {
  mainWindow = new BrowserWindow({
    show: !hidden,
    icon: ICON_PATH,
    width: 1180,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    title: 'LP Cine Vault',
    webPreferences: { ...hardened, preload: path.join(__dirname, 'preload.cjs') },
  });
  // La interfaz pide el navegador con window.open(url, 'navegador'); sin ese nombre, abre Seerr en su ventana.
  mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === 'navegador') {
      if (isServiceUrl(url) || isReleaseUrl(url)) shell.openExternal(url);
    } else if (isSeerrUrl(url)) {
      openSeerr(url);
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  // Installed, the X hides the window to the tray: the backend keeps serving the phone.
  mainWindow.on('close', (event) => {
    if (closeAction({ packaged: app.isPackaged, quitting }) === 'hide') {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  // Windows is logging off or shutting down: let the window close so it doesn't block it.
  mainWindow.on('session-end', () => {
    quitting = true;
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadURL(APP_URL);
}

function showMainWindow() {
  if (!mainWindow) {
    createMainWindow({ hidden: false });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitApp() {
  quitting = true;
  app.quit();
}

/** Tray icon: click opens the window; its menu opens it or really quits the app (the backend keeps running). */
function createTray() {
  const source = nativeImage.createFromPath(ICON_PATH);
  const image = nativeImage.createEmpty();
  if (!source.isEmpty()) {
    for (const scaleFactor of [1, 2]) {
      const size = 16 * scaleFactor;
      image.addRepresentation({ scaleFactor, width: size, height: size, buffer: source.resize({ width: size, height: size, quality: 'best' }).toPNG() });
    }
  }
  tray = new Tray(image);
  tray.setToolTip('LP Cine Vault');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Abrir LP Cine Vault', click: showMainWindow },
      { type: 'separator' },
      { label: 'Salir', click: quitApp },
    ]),
  );
  tray.on('click', showMainWindow);
}

/** La versión de esta app, de build-info.json. Sin ese archivo es de desarrollo. */
function currentVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(UI_DIR, 'build-info.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

let updating = false;

/** "Actualizar ahora": solo desde la interfaz de la app y una vez por vez. */
async function handleInstallUpdate(event) {
  if (!event.senderFrame?.url?.startsWith(`app://${APP_HOST}/`)) return { ok: false, message: 'Pedido no permitido.' };
  if (!app.isPackaged) return { ok: false, message: 'Sin instalar, la app no se actualiza sola.' };
  if (updating) return { ok: false, message: 'Ya se está actualizando.' };
  updating = true;
  try {
    const { version } = await installLatest({
      currentVersion: currentVersion(),
      tempDir: app.getPath('temp'),
      fetchImpl: (url, options) => net.fetch(url, options),
      latestTag: () => latestTagWithNet(net),
      onProgress: (progress) => {
        if (!event.sender.isDestroyed()) event.sender.send('lp:update-progress', progress);
      },
    });
    // El instalador igual cierra la app; salir antes evita que la mate a mitad de algo.
    setTimeout(() => app.quit(), 1500);
    return { ok: true, version };
  } catch (error) {
    updating = false;
    return { ok: false, message: error.message || 'No se pudo actualizar.' };
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Opened again (Start menu, shortcut) while running, even hidden in the tray: show it. A second
  // background start from Windows does nothing.
  app.on('second-instance', (_event, argv) => {
    if (!isHiddenStart(argv)) showMainWindow();
  });
  // app.quit() (tray "Salir", or an update) closes the window for real.
  app.on('before-quit', () => {
    quitting = true;
  });
  app.whenReady().then(() => {
    // Solo la app instalada se registra al iniciar Windows (en segundo plano) y lanza su propio backend.
    if (app.isPackaged) {
      app.setLoginItemSettings(loginItemSettings());
      startBackend(app.getAppPath());
    }
    Menu.setApplicationMenu(null);
    protocol.handle('app', serveUi);
    ipcMain.handle('lp:install-update', handleInstallUpdate);
    // La última versión (redirección de github.com) y sus novedades (version.json), sin el límite de la API. Solo para
    // la interfaz de la app.
    ipcMain.handle('lp:latest-release', async (event) => {
      if (!event.senderFrame?.url?.startsWith(`app://${APP_HOST}/`)) return { ok: false, message: 'Pedido no permitido.' };
      try {
        const { tag, notes } = await latestRelease({
          currentVersion: currentVersion(),
          fetchImpl: (url, options) => net.fetch(url, options),
          latestTag: () => latestTagWithNet(net),
        });
        return { ok: true, tag, notes };
      } catch (error) {
        return { ok: false, message: error.message };
      }
    });
    createTray();
    createMainWindow({ hidden: isHiddenStart(process.argv, app.getLoginItemSettings(loginItemSettings())) });
  });
  app.on('window-all-closed', () => app.quit());
}
