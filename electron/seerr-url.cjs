// Qué direcciones puede abrir la app: los puertos de los programas, por HTTP, en esta PC, la LAN o
// Tailscale. Cualquier otra se rechaza.
// The ports come from `ports` in the bot's config, through the same module the backend uses, read when asked:
// a port changed in the file applies without restarting the app.

const { currentPorts } = require('../backend/ports.cjs');

/** Seerr's port, as text (URL.port is text). */
const seerrPort = (ports = currentPorts()) => String(ports.seerr);
/** Radarr, Sonarr, Prowlarr, Bazarr, qBittorrent, Jellyfin and Seerr, as text. */
const servicePorts = (ports = currentPorts()) => Object.values(ports).map(String);

function isPrivateHost(hostname) {
  if (hostname === 'localhost') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const [a, b] = match.slice(1, 3).map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isAllowedUrl(text, ports) {
  try {
    const url = new URL(text);
    return url.protocol === 'http:' && ports.includes(url.port) && isPrivateHost(url.hostname);
  } catch {
    return false;
  }
}

/** `ports` is only for tests; the app always uses the ones in the config. */
const isSeerrUrl = (text, ports) => isAllowedUrl(text, [seerrPort(ports)]);
const isServiceUrl = (text, ports) => isAllowedUrl(text, servicePorts(ports));

/** Las versiones publicadas de este repo: su página, para ver el historial, y sus descargas. */
function isReleaseUrl(text) {
  try {
    const url = new URL(text);
    const base = '/mmunozpatino/lp-media-center/releases';
    return url.protocol === 'https:' && url.hostname === 'github.com' && (url.pathname === base || url.pathname.startsWith(base + '/'));
  } catch {
    return false;
  }
}

module.exports = { isReleaseUrl, isSeerrUrl, isServiceUrl };
