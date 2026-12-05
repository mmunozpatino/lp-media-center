// Starting with Windows: the installed app registers itself with HIDDEN_ARG and, when Windows opens it that way,
// it starts in the background (tray only), without showing the window or stealing focus.

const HIDDEN_ARG = '--hidden';

/** Login item settings for the installed app: open at login, in the background. */
function loginItemSettings() {
  return { openAtLogin: true, args: [HIDDEN_ARG] };
}

/** True when this launch should not show the window (started by Windows at login). */
function isHiddenStart(argv = [], loginSettings = {}) {
  return argv.includes(HIDDEN_ARG) || loginSettings.wasOpenedAtLogin === true;
}

/**
 * What the X button does. Installed, the window hides to the tray (the backend keeps serving the phone);
 * when the app is really quitting (tray "Salir", an update, Windows shutting down) or in development, it closes.
 */
function closeAction({ packaged, quitting }) {
  return packaged && !quitting ? 'hide' : 'close';
}

module.exports = { HIDDEN_ARG, closeAction, isHiddenStart, loginItemSettings };
