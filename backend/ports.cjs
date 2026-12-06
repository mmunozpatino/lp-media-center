// Where the bot's config lives and which port each program uses. Shared by the backend (imported from server.js) and
// Electron (required from electron/seerr-url.cjs), so both read the same file the same way. CommonJS so both can load it.
//
// The config moved from ~/.pelis-bot to ~/.cine-vault (hidden folder on Windows). Read the new one first and fall back to
// the old one. LP Cine Vault only reads this file: it never creates, copies or changes it.
//
// Optional section `ports`: { jellyfin, radarr, sonarr, prowlarr, qbittorrent, bazarr, seerr }, each an integer between
// 1024 and 65535. Anything missing or invalid uses the usual port. Every program is reached on 127.0.0.1.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_PORTS = Object.freeze({
  jellyfin: 8096,
  radarr: 7878,
  sonarr: 8989,
  prowlarr: 9696,
  qbittorrent: 8080,
  bazarr: 6767,
  seerr: 5055,
});

const PORT_IDS = Object.keys(DEFAULT_PORTS);
const MIN_PORT = 1024;
const MAX_PORT = 65535;

/** The new path and the old one, under the given home folder. */
function botConfigPaths(home = os.homedir()) {
  return {
    current: path.join(home, '.cine-vault', 'config.json'),
    legacy: path.join(home, '.pelis-bot', 'config.json'),
  };
}

/** The config file to read: the new one if it exists, else the old one if it exists, else null. */
function findBotConfig({ home = os.homedir(), exists = fs.existsSync } = {}) {
  const { current, legacy } = botConfigPaths(home);
  try {
    if (exists(current)) return current;
    if (exists(legacy)) return legacy;
  } catch {
    // An unreadable folder counts as missing.
  }
  return null;
}

/** The parsed config (an object), or null if there is none or it is broken. */
function readBotConfig(options = {}) {
  const file = options.file ?? findBotConfig(options);
  if (!file) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT;
}

/** Every program's port from a config object (or null): the chosen one if valid, the usual one otherwise. */
function resolvePorts(config) {
  const chosen = config && typeof config.ports === 'object' && config.ports !== null && !Array.isArray(config.ports) ? config.ports : {};
  const ports = {};
  for (const id of PORT_IDS) ports[id] = isValidPort(chosen[id]) ? chosen[id] : DEFAULT_PORTS[id];
  return Object.freeze(ports);
}

/**
 * Reads the ports when asked, at most once every `everyMs`, so a change in the file shows up without restarting
 * while a status (which asks dozens of times) reads the file only once.
 */
function createPortReader({ home, everyMs = 5000, now = Date.now } = {}) {
  let cache = null;
  let cachedAt = -Infinity;
  return function currentPorts() {
    if (!cache || now() - cachedAt >= everyMs) {
      cache = resolvePorts(readBotConfig(home === undefined ? {} : { home }));
      cachedAt = now();
    }
    return cache;
  };
}

const currentPorts = createPortReader();

module.exports = {
  DEFAULT_PORTS,
  PORT_IDS,
  botConfigPaths,
  createPortReader,
  currentPorts,
  findBotConfig,
  isValidPort,
  readBotConfig,
  resolvePorts,
};
