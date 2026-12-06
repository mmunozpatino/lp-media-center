// Backend de LP Media Center: un solo script, solo con módulos nativos de Node.
// Consulta los programas de esta PC y entrega el estado en GET /api/status. Frena o levanta un programa
// con POST /api/parts/<id>/stop o /start, y actualiza Radarr, Sonarr y Prowlarr con /api/parts/<id>/update. Las claves se leen en cada consulta, viajan solo en cabeceras
// hacia 127.0.0.1 y nunca salen en una respuesta.
// Escucha en IPv4 para que llegue el celular. Desde esta PC no pide login; desde afuera exige un dispositivo
// emparejado y la contraseña del panel, y solo acepta direcciones privadas y de Tailscale. El firewall
// limita además quién llega. Nunca en IPv6: la PC tiene IPv6 público.

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ports from './ports.cjs';

const { currentPorts, findBotConfig } = ports;

// --- Configuración: solo rutas y puertos, nunca claves ---

const HOST = '0.0.0.0';
const PORT = 8787;

// La interfaz de Electron se sirve desde este origen. Nadie más puede leer el backend desde un
// navegador: sin esto, cualquier página abierta en la PC podría pedirle el estado a 127.0.0.1.
// http://localhost, sin puerto, es el origen fijo de la app de Android.
const ALLOWED_ORIGINS = ['app://lp-media-center', 'http://localhost'];

// Fuera de AppData, que en esta PC está virtualizado para las herramientas de la app de Claude.
const AUTH_FILE = path.join(os.homedir(), '.lp-media-center', 'auth.json');

/**
 * A program on 127.0.0.1 whose port comes from `ports` in the bot's config (backend/ports.cjs), read when used: if the
 * port changes in the file, the next query already uses it. Spreading the object (as the tests do) keeps the getters.
 */
function localService(id, extra = {}) {
  return Object.defineProperties(
    { ...extra },
    {
      port: { enumerable: true, get: () => currentPorts()[id] },
      url: { enumerable: true, get: () => `http://127.0.0.1:${currentPorts()[id]}` },
    },
  );
}

// --- The Telegram bot's process ---
// Two forms, both started by the 'Pelis Bot Agent' task:
// - installed by instalar-bot.exe: %LOCALAPPDATA%\Programs\LP-CineVault-Bot\cinevault-bot.exe agent, with version.txt
//   next to it;
// - development: node.exe ...\media-bot\agent\agent.js (or the old ...\pelis-bot\agent\agent.js, from before the
//   bot moved to its own repo on 2026-11-13).
// Nothing else counts, not even another agent.js: moving the bot's repo leaves it as down in the app.

export const BOT_EXE_NAME = 'cinevault-bot.exe';
const BOT_EXE_PART = '\\LP-CineVault-Bot\\cinevault-bot.exe';
const BOT_SCRIPT_PARTS = ['\\media-bot\\agent\\agent.js', '\\pelis-bot\\agent\\agent.js'];
const BOT_PROCESS_FILTER = `Name=''node.exe'' OR Name=''${BOT_EXE_NAME}''`;
// The exe path (quoted or not) followed by the 'agent' argument. Either slash, so the tests also run on Linux.
const BOT_EXE_COMMAND = /^\s*(?:"([^"]*[\\/]lp-cinevault-bot[\\/]cinevault-bot\.exe)"|(\S*[\\/]lp-cinevault-bot[\\/]cinevault-bot\.exe))\s+agent(?:\s|$)/i;
const BOT_SCRIPT_COMMAND = /[\\/](?:media-bot|pelis-bot)[\\/]agent[\\/]agent\.js(?:["\s]|$)/i;

/** Where instalar-bot.exe leaves the bot (only to tell the wizard it is installed). */
const defaultBotExe = () =>
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'LP-CineVault-Bot', BOT_EXE_NAME);

/** The installed bot's exe if this command line is it, or null. */
export function installedBotExe(commandLine) {
  const match = BOT_EXE_COMMAND.exec(String(commandLine ?? ''));
  return match ? match[1] ?? match[2] : null;
}

/** 'installed', 'script' (development, node + agent.js) or null if this command line is not the bot. */
export function botProcessKind(commandLine) {
  if (installedBotExe(commandLine)) return 'installed';
  return BOT_SCRIPT_COMMAND.test(String(commandLine ?? '')) ? 'script' : null;
}

/** The version in version.txt next to the installed exe, or null if it is missing or looks wrong. */
async function readBotVersion(exe) {
  try {
    const text = (await readFile(path.join(path.dirname(exe), 'version.txt'), 'utf8')).replace(/^\uFEFF/, '').trim();
    return /^v?\d+(?:\.\d+){0,3}(?:[-+][\w.]{1,20})?$/.test(text) ? text.replace(/^v/, '') : null;
  } catch {
    return null;
  }
}

export const DEFAULT_CONFIG = {
  services: {
    radarr: localService('radarr', { keyFile: 'C:\\ProgramData\\Radarr\\config.xml' }),
    sonarr: localService('sonarr', { keyFile: 'C:\\ProgramData\\Sonarr\\config.xml' }),
    prowlarr: localService('prowlarr', { keyFile: 'C:\\ProgramData\\Prowlarr\\config.xml' }),
    bazarr: localService('bazarr', { keyFile: 'C:\\ProgramData\\Bazarr\\config\\config.yaml' }),
    qbittorrent: localService('qbittorrent'),
    jellyfin: localService('jellyfin'),
    // C:\Seerr is where the pelis-bot setup wizard builds it; C:\Develop\seerr, the first manual install.
    // The first file that exists wins (same order as the wizard's uninstaller).
    seerr: localService('seerr', {
      keyFile: ['C:\\Seerr\\app\\config\\settings.json', 'C:\\Develop\\seerr\\app\\config\\settings.json'],
    }),
  },
  tailscaleExe: 'C:\\Program Files\\Tailscale\\tailscale.exe',
  botExe: defaultBotExe(),
  httpTimeoutMs: 4000,
  commandTimeoutMs: 15000,
  actionCommandTimeoutMs: 30000,
  lowDiskRatio: 0.1,
  queuePageSize: 100,
  pauseFile: path.join(os.homedir(), '.lp-media-center', 'pausa.json'),
  requestsPageSize: 50,
};

// --- Programs and functions the user chose (first-run wizard and Settings) ---
// What is not chosen is not queried and does not show up in the app. Without a saved choice (a fresh backend or one
// updated from a version without this), everything is on, so nobody loses anything on update.

const FEATURES_FILE = path.join(os.homedir(), '.lp-media-center', 'features.json');

export const SERVER_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr', 'bot', 'tailscale'];

/**
 * Each function is on only if it is chosen, at least one of the programs in `needs` is on (empty: none needed) and
 * every function in `requires` is on. Functions listed later may only require earlier ones.
 */
export const FUNCTIONS = {
  control: { needs: SERVER_IDS },
  downloads: { needs: ['radarr', 'sonarr'] },
  pauseDownloads: { needs: ['qbittorrent'], requires: ['downloads'] },
  manualImport: { needs: ['radarr', 'sonarr'], requires: ['downloads'] },
  requests: { needs: ['seerr', 'radarr', 'sonarr', 'bot'] },
  deleteRequests: { needs: ['radarr', 'sonarr'] },
  library: { needs: ['radarr', 'sonarr'] },
  jellyfin: { needs: ['jellyfin'] },
  storage: { needs: [] },
  network: { needs: [] },
};

const FUNCTION_IDS = Object.keys(FUNCTIONS);

/** From what is saved (or null) to what is chosen and what is actually on. Anything not saved counts as chosen. */
export function resolveFeatures(saved) {
  const valid = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : null;
  const pick = (ids, group) => Object.fromEntries(ids.map((id) => [id, group?.[id] !== false]));
  const servers = pick(SERVER_IDS, valid?.servers);
  const chosen = pick(FUNCTION_IDS, valid?.functions);
  const functions = {};
  for (const id of FUNCTION_IDS) {
    const { needs, requires = [] } = FUNCTIONS[id];
    functions[id] = chosen[id] && (needs.length === 0 || needs.some((server) => servers[server])) && requires.every((other) => functions[other]);
  }
  return { configured: Boolean(valid), selected: { servers, functions: chosen }, enabled: { servers: { ...servers }, functions } };
}

/** Only known ids with true or false. Null if the body is not a choice. */
export function cleanFeatureChoice(body) {
  if (!body || typeof body !== 'object') return null;
  const clean = (ids, group) => {
    if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
    const result = {};
    for (const id of ids) {
      if (group[id] === undefined) continue;
      if (typeof group[id] !== 'boolean') return null;
      result[id] = group[id];
    }
    return result;
  };
  const servers = clean(SERVER_IDS, body.servers);
  const functions = clean(FUNCTION_IDS, body.functions);
  return servers && functions ? { servers, functions } : null;
}

export function createFeatures({ file = FEATURES_FILE, now = Date.now } = {}) {
  function read() {
    let saved = null;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      saved = null;
    }
    return resolveFeatures(saved);
  }

  function save(body) {
    const choice = cleanFeatureChoice(body);
    if (!choice) return [400, { error: 'Elección inválida' }];
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      writeFileSync(temporary, JSON.stringify({ ...choice, savedAt: new Date(now()).toISOString() }, null, 2), { mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      return [500, { error: 'No se pudo guardar la elección' }];
    }
    return [200, { ok: true, message: 'Elección guardada', features: read() }];
  }

  return { read, save };
}

// --- Consultas y claves ---

/** Falla de una parte. `state` es lo que se le informa a la interfaz: 'down' o 'error'. */
class ProbeError extends Error {
  constructor(state, message) {
    super(message);
    this.state = state;
  }
}

async function httpGet(url, { headers = {}, timeoutMs }) {
  try {
    return await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new ProbeError('down', 'No responde');
  }
}

async function getJson(url, options) {
  const response = await httpGet(url, options);
  if (response.status === 401 || response.status === 403) throw new ProbeError('error', 'Rechazó la clave');
  if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new ProbeError('error', 'Respondió algo que no se pudo leer');
  }
}

async function readKeyFile(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    throw new ProbeError('error', 'No se pudo leer su configuración');
  }
}

function requireKey(key) {
  if (!key) throw new ProbeError('error', 'Su configuración no tiene clave');
  return key;
}

async function readXmlApiKey(file) {
  const text = await readKeyFile(file);
  return requireKey(/<ApiKey>\s*([^<\s]+)\s*<\/ApiKey>/i.exec(text)?.[1]);
}

/** Lee `auth.apikey` del YAML de Bazarr: la clave `apikey` dentro del bloque indentado de `auth:`. */
export async function readBazarrApiKey(file) {
  const text = await readKeyFile(file);
  const block = /^auth:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(text)?.[1] ?? '';
  return requireKey(/^[ \t]+apikey:[ \t]*['"]?([^'"\s]+)/m.exec(block)?.[1]);
}

/** First path of the list that exists, or the first one if none does (so the read fails as usual). */
export function firstExistingFile(files) {
  const list = [files].flat();
  return list.find((file) => existsSync(file)) ?? list[0];
}

/** `file` can be one path or a list of candidates: the first one that exists is read. */
export async function readSeerrApiKey(file) {
  const text = await readKeyFile(firstExistingFile(file));
  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new ProbeError('error', 'No se pudo leer su configuración');
  }
  return requireKey(settings.main?.apiKey);
}

function runCommand(file, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

function runPowerShell(run, script, options) {
  const prefix = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;";
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', prefix + script], options);
}

/** Devuelve una lista: ConvertTo-Json da un objeto suelto con un resultado, y nada sin resultados. */
async function powerShellList(run, script, options) {
  const stdout = await runPowerShell(run, script, options);
  const text = stdout.trim();
  if (!text) return [];
  const value = JSON.parse(text);
  return Array.isArray(value) ? value : [value];
}

// --- Una función por programa. Devuelven solo lo que la interfaz puede ver ---

const stateFromIssues = (issues) => (issues.length ? 'warning' : 'ok');

/** Fecha en ISO 8601, o null si no se puede leer. PowerShell 5.1 serializa las fechas como /Date(ms)/. */
function toIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const legacy = /^\/Date\((\d+)/.exec(value)?.[1];
  const date = new Date(legacy ? Number(legacy) : value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function arrPart(service, apiVersion, config) {
  const options = {
    headers: { 'X-Api-Key': await readXmlApiKey(service.keyFile) },
    timeoutMs: config.httpTimeoutMs,
  };
  const base = `${service.url}/api/${apiVersion}`;
  const status = await getJson(`${base}/system/status`, options);
  const version = status.version ?? null;
  const startedAt = toIso(status.startTime);
  try {
    const health = await getJson(`${base}/health`, options);
    // `source` lets the collector drop the "new update" notice when the card already offers the update; it never reaches the app.
    const issues = health.map((item) => downloadFolderIssue(service.name, item) ?? { level: item.type ?? 'warning', message: item.message ?? '', source: item.source ?? null });
    const serious = issues.filter((issue) => issue.level !== 'notice' && issue.level !== 'ok');
    return { state: stateFromIssues(serious), version, startedAt, detail: null, issues };
  } catch (error) {
    return { state: 'warning', version, startedAt, detail: `Sin datos de salud: ${error.message}`, issues: [] };
  }
}

// Radarr's and Sonarr's health check about the download client's folder (for example "Download client qBittorrent
// places downloads in … but Radarr cannot see this directory"). Recognized by its `source`, never by the English text.
export const DOWNLOAD_FOLDER_SOURCE = 'RemotePathMappingCheck';
const FOLDER_FIX_PROGRAMS = { radarr: 'Radarr', sonarr: 'Sonarr' };

/** The Spanish notice with its "Solucionar" button (`fix`), or null if the health item is something else. */
function downloadFolderIssue(name, item) {
  if (!name || item?.source !== DOWNLOAD_FOLDER_SOURCE) return null;
  return {
    level: item.type ?? 'warning',
    message: `${name} no puede ver la carpeta de descargas de qBittorrent. Puede ser pasajero (recién prendido o actualizado) o un permiso que falta en la carpeta.`,
    source: item.source,
    fix: 'downloadFolder',
  };
}

const PROBES = {
  radarr: (config) => arrPart({ ...config.services.radarr, name: 'Radarr' }, 'v3', config),
  sonarr: (config) => arrPart({ ...config.services.sonarr, name: 'Sonarr' }, 'v3', config),
  prowlarr: (config) => arrPart(config.services.prowlarr, 'v1', config),

  async bazarr(config) {
    const service = config.services.bazarr;
    const options = {
      headers: { 'X-API-KEY': await readBazarrApiKey(service.keyFile) },
      timeoutMs: config.httpTimeoutMs,
    };
    const status = await getJson(`${service.url}/api/system/status`, options);
    const [health, providers] = await Promise.allSettled([
      getJson(`${service.url}/api/system/health`, options),
      getJson(`${service.url}/api/providers`, options),
    ]);
    const issues = [];
    for (const item of health.value?.data ?? []) {
      issues.push({ level: 'warning', message: [item.object, item.issue].filter(Boolean).join(': ') });
    }
    for (const provider of providers.value?.data ?? []) {
      if (provider.status && provider.status !== 'Good') {
        const retry = provider.retry && provider.retry !== '-' ? ` (reintento: ${provider.retry})` : '';
        issues.push({ level: 'warning', message: `Subtítulos, ${provider.name}: ${provider.status}${retry}` });
      }
    }
    const missing = [health, providers].some((result) => result.status === 'rejected');
    return {
      state: missing ? 'warning' : stateFromIssues(issues),
      version: status.data?.bazarr_version ?? null,
      startedAt: Number.isFinite(status.data?.start_time) ? toIso(status.data.start_time * 1000) : null,
      detail: missing ? 'Sin datos completos de salud' : null,
      issues,
    };
  },

  /** Sin sesión responde 403: alcanza para saber que está vivo. Los torrents requieren su contraseña. */
  async qbittorrent(config) {
    const url = `${config.services.qbittorrent.url}/api/v2/app/version`;
    const response = await httpGet(url, { timeoutMs: config.httpTimeoutMs });
    if (response.status === 403) {
      return { state: 'ok', version: null, detail: 'Vivo. Velocidades y torrents requieren su contraseña', issues: [] };
    }
    if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
    const version = (await response.text()).trim().slice(0, 40);
    return { state: 'ok', version: version || null, detail: null, issues: [] };
  },

  async jellyfin(config) {
    const info = await getJson(`${config.services.jellyfin.url}/System/Info/Public`, {
      timeoutMs: config.httpTimeoutMs,
    });
    return {
      state: 'ok',
      version: info.Version ?? null,
      detail: info.ServerName ? `Servidor ${info.ServerName}` : null,
      issues: [],
    };
  },

  async seerr(config) {
    const service = config.services.seerr;
    const options = { timeoutMs: config.httpTimeoutMs };
    const status = await getJson(`${service.url}/api/v1/status`, options);
    const version = status.version ?? null;
    const issues = status.restartRequired ? [{ level: 'warning', message: 'Pide reiniciarse' }] : [];
    try {
      const key = await readSeerrApiKey(service.keyFile);
      const count = await getJson(`${service.url}/api/v1/request/count`, { ...options, headers: { 'X-Api-Key': key } });
      return {
        state: stateFromIssues(issues),
        version,
        detail: `Pedidos: ${count.pending ?? 0} por aprobar, ${count.processing ?? 0} en proceso`,
        issues,
      };
    } catch (error) {
      return { state: 'warning', version, detail: `Sin datos de pedidos: ${error.message}`, issues };
    }
  },

  /** Solo se comprueba el proceso: el bot no tiene latido, así que no se sabe si atiende pedidos. */
  async bot(config, run) {
    const processes = await powerShellList(
      run,
      `Get-CimInstance Win32_Process -Filter '${BOT_PROCESS_FILTER}' | Select-Object CommandLine,CreationDate | ConvertTo-Json -Compress`,
      { timeoutMs: config.commandTimeoutMs },
    );
    const agent = processes.find((process) => botProcessKind(process.CommandLine));
    if (!agent) throw new ProbeError('down', 'No encontré el proceso');
    const exe = installedBotExe(agent.CommandLine);
    return {
      state: 'ok',
      // Only the installed build has a version.txt; the development form (node + agent.js) has none.
      version: exe ? await readBotVersion(exe) : null,
      startedAt: toIso(agent.CreationDate),
      detail: 'Proceso activo. No indica si atiende pedidos',
      issues: [],
    };
  },

  async tailscale(config, run) {
    let stdout;
    try {
      stdout = await run(config.tailscaleExe, ['status', '--json'], { timeoutMs: config.commandTimeoutMs });
    } catch {
      throw new ProbeError('down', 'No responde');
    }
    let status;
    try {
      status = JSON.parse(stdout);
    } catch {
      throw new ProbeError('error', 'Respondió algo que no se pudo leer');
    }
    const ip = status.TailscaleIPs?.find((address) => address.includes('.')) ?? null;
    const version = status.Version?.split('-')[0] ?? null;
    if (status.BackendState === 'Stopped') {
      return { state: 'down', stateText: 'Desconectado', version, detail: null, issues: [], ip };
    }
    if (status.BackendState !== 'Running') {
      return { state: 'warning', version, detail: `Estado: ${status.BackendState ?? 'desconocido'}`, issues: [], ip };
    }
    const peers = Object.values(status.Peer ?? {});
    const online = peers.filter((peer) => peer.Online).length;
    return {
      state: 'ok',
      version,
      detail: `${online} de ${peers.length} equipos conectados`,
      issues: [],
      ip,
    };
  },
};

const PARTS = [
  { id: 'radarr', name: 'Radarr' },
  { id: 'sonarr', name: 'Sonarr' },
  { id: 'prowlarr', name: 'Prowlarr' },
  { id: 'bazarr', name: 'Bazarr' },
  { id: 'qbittorrent', name: 'qBittorrent' },
  { id: 'jellyfin', name: 'Jellyfin' },
  { id: 'seerr', name: 'Seerr' },
  { id: 'bot', name: 'Bot de Telegram' },
  { id: 'tailscale', name: 'Tailscale' },
];

async function readDisks(config, run) {
  const disks = await powerShellList(
    run,
    "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,VolumeName,Size,FreeSpace | ConvertTo-Json -Compress",
    { timeoutMs: config.commandTimeoutMs },
  );
  const items = disks
    .filter((disk) => disk.Size > 0)
    .map((disk) => ({
      id: disk.DeviceID,
      label: disk.VolumeName || null,
      totalBytes: disk.Size,
      freeBytes: disk.FreeSpace,
      low: disk.FreeSpace / disk.Size < config.lowDiskRatio,
    }));
  return { state: items.some((disk) => disk.low) ? 'warning' : 'ok', detail: null, items };
}

// --- Colas de Radarr y Sonarr. Los campos salen del openapi.json oficial; cualquiera puede faltar ---

function progressOf(size, left) {
  if (!(size > 0) || typeof left !== 'number') return null;
  return Math.min(1, Math.max(0, (size - left) / size));
}

function problemsOf(records) {
  const messages = new Set();
  for (const record of records) {
    if (record.errorMessage) messages.add(record.errorMessage);
    for (const status of record.statusMessages ?? []) {
      for (const message of status.messages ?? []) messages.add(message);
      if (!status.messages?.length && status.title) messages.add(status.title);
    }
  }
  return [...messages];
}

function normalizeDownload(source, records, { id, title, subtitle }) {
  const first = records[0];
  return {
    id: `${source}-${id}`,
    source,
    tmdbId: first.movie?.tmdbId ?? first.series?.tmdbId ?? null,
    mediaType: source === 'radarr' ? 'movie' : 'tv',
    title,
    subtitle,
    releaseTitle: first.title ?? null,
    downloadId: first.downloadId ?? null,
    status: first.status ?? null,
    trackedState: first.trackedDownloadState ?? null,
    trackedStatus: first.trackedDownloadStatus ?? null,
    progress: progressOf(first.size, first.sizeleft),
    sizeBytes: first.size ?? null,
    leftBytes: first.sizeleft ?? null,
    timeLeft: first.timeleft ?? null,
    quality: first.quality?.quality?.name ?? null,
    problems: problemsOf(records),
  };
}

export function normalizeRadarrQueue(records) {
  return records.map((record) =>
    normalizeDownload('radarr', [record], {
      id: record.id,
      title: record.movie?.title ?? record.title ?? 'Sin título',
      subtitle: record.movie?.year ? String(record.movie.year) : null,
    }),
  );
}

const pad = (number) => String(number).padStart(2, '0');

/** Un pack de temporada trae un registro por episodio con el mismo `downloadId`: se muestra uno solo. */
export function normalizeSonarrQueue(records) {
  const groups = new Map();
  for (const record of records) {
    const key = record.downloadId ?? `id-${record.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.values()].map((group) => {
    const [first] = group;
    const season = first.episode?.seasonNumber ?? first.seasonNumber;
    let subtitle = null;
    if (group.length > 1) {
      subtitle = `Temporada ${season ?? '?'} · ${group.length} episodios`;
    } else if (first.episode) {
      subtitle = `T${pad(season)}E${pad(first.episode.episodeNumber)}`;
      if (first.episode.title) subtitle += ` · ${first.episode.title}`;
    }
    return normalizeDownload('sonarr', group, {
      id: first.id,
      title: first.series?.title ?? first.title ?? 'Sin título',
      subtitle,
    });
  });
}

const QUEUES = [
  { source: 'radarr', name: 'Radarr', query: 'includeMovie=true', normalizeQueue: normalizeRadarrQueue },
  { source: 'sonarr', name: 'Sonarr', query: 'includeSeries=true&includeEpisode=true', normalizeQueue: normalizeSonarrQueue },
];

async function fetchQueue({ source, query }, config) {
  const service = config.services[source];
  const key = await readXmlApiKey(service.keyFile);
  const url = `${service.url}/api/v3/queue?page=1&pageSize=${config.queuePageSize}&${query}`;
  return getJson(url, { headers: { 'X-Api-Key': key }, timeoutMs: config.httpTimeoutMs });
}

/** Si una cola falla, se informa esa cola y la otra se muestra igual. */
async function collectDownloads(config, queues = QUEUES) {
  const results = await Promise.allSettled(queues.map((queue) => fetchQueue(queue, config)));
  const items = [];
  const errors = [];
  let truncated = false;
  results.forEach((result, index) => {
    const queue = queues[index];
    if (result.status === 'rejected') {
      errors.push({ source: queue.source, name: queue.name, message: result.reason.message });
      return;
    }
    const records = result.value.records ?? [];
    items.push(...queue.normalizeQueue(records));
    if ((result.value.totalRecords ?? 0) > records.length) truncated = true;
  });
  return { items, errors, truncated };
}

// --- Importaciones de hoy. Cuenta cada archivo importado: un pack de temporada suma un episodio por vez ---

const IMPORTED_EVENT = 'downloadFolderImported';

async function countImportsSince(source, date, config) {
  const service = config.services[source];
  const key = await readXmlApiKey(service.keyFile);
  const url = `${service.url}/api/v3/history/since?date=${encodeURIComponent(date)}&eventType=${IMPORTED_EVENT}`;
  const records = await getJson(url, { headers: { 'X-Api-Key': key }, timeoutMs: config.httpTimeoutMs });
  if (!Array.isArray(records)) throw new ProbeError('error', 'Respondió algo que no se pudo leer');
  return records.filter((record) => record.eventType === IMPORTED_EVENT).length;
}

/** Si falla un programa, suma el otro y lo avisa. Sin ninguno, no hay número. */
async function collectToday(config, queues = QUEUES) {
  if (!queues.length) return { today: null };
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const results = await Promise.allSettled(
    queues.map(({ source }) => countImportsSince(source, midnight.toISOString(), config)),
  );
  const counts = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
  if (!counts.length) return { today: null };
  const today = counts.reduce((sum, count) => sum + count, 0);
  return counts.length < results.length ? { today, todayPartial: true } : { today };
}

// --- Velocidad de qBittorrent. Sin la opción de omitir su contraseña desde esta PC, responde 403 ---

async function collectTransfer(config) {
  try {
    const url = `${config.services.qbittorrent.url}/api/v2/transfer/info`;
    const response = await httpGet(url, { timeoutMs: config.httpTimeoutMs });
    if (response.status === 403) return { transfer: null, transferBlocked: true };
    if (!response.ok) return { transfer: null };
    const { dl_info_speed: downloadBps, up_info_speed: uploadBps } = await response.json();
    if (typeof downloadBps !== 'number' || typeof uploadBps !== 'number') return { transfer: null };
    return { transfer: { downloadBps, uploadBps } };
  } catch {
    return { transfer: null };
  }
}

// --- Pedidos que todavía no llegaron. Para Seerr, "pending" es solo lo que espera aprobación: lo aprobado
// que todavía no se bajó está en "processing", y lo que falló en "failed". Solo sale el nombre de quien
// pidió, nunca su mail ---

const REQUEST_FILTERS = ['pending', 'processing', 'failed'];
const REQUEST_STATUS = { 1: 'approval', 2: 'approved', 4: 'failed' };

async function requestTitle(request, service, options) {
  const tmdbId = request.media?.tmdbId;
  const fallback = { title: tmdbId ? `TMDB ${tmdbId}` : 'Sin título', year: null, posterPath: null };
  if (!tmdbId) return fallback;
  try {
    const path = request.type === 'tv' ? 'tv' : 'movie';
    const info = await getJson(`${service.url}/api/v1/${path}/${tmdbId}`, options);
    const date = info.releaseDate ?? info.firstAirDate ?? '';
    return {
      title: info.title ?? info.name ?? fallback.title,
      year: date.slice(0, 4) || null,
      posterPath: info.posterPath ?? null,
    };
  } catch {
    return fallback;
  }
}

async function collectRequests(config) {
  const service = config.services.seerr;
  try {
    const key = await readSeerrApiKey(service.keyFile);
    const options = { headers: { 'X-Api-Key': key }, timeoutMs: config.httpTimeoutMs };
    const pages = await Promise.all(
      REQUEST_FILTERS.map((filter) =>
        getJson(`${service.url}/api/v1/request?filter=${filter}&sort=added&take=${config.requestsPageSize}`, options),
      ),
    );
    // Un pedido puede entrar en más de un filtro.
    const results = [...new Map(pages.flatMap((page) => page.results ?? []).map((request) => [request.id, request])).values()];
    const total = Math.max(results.length, pages.reduce((sum, page) => sum + (page.pageInfo?.results ?? 0), 0));
    const items = await Promise.all(
      results.map(async (request) => ({
        id: request.id,
        kind: request.type === 'tv' ? 'tv' : 'movie',
        tmdbId: request.media?.tmdbId ?? null,
        status: REQUEST_STATUS[request.status] ?? 'approved',
        ...(await requestTitle(request, service, options)),
        seasons: (request.seasons ?? []).map((season) => season.seasonNumber),
        requestedBy: request.requestedBy?.displayName ?? null,
        createdAt: request.createdAt ?? null,
        origin: 'seerr',
      })),
    );
    return { items, total, error: null };
  } catch (error) {
    return { items: [], total: 0, error: describeFailure(error).detail };
  }
}

/** Para Seerr, lo que ya se está bajando sigue "aprobado": se saca de los pedidos si está en una cola. */
export function withoutDownloading(requests, downloads) {
  const inQueue = new Set(downloads.items.map((item) => `${item.mediaType}-${item.tmdbId}`));
  const items = requests.items.filter((request) => !inQueue.has(`${request.kind}-${request.tmdbId}`));
  return { ...requests, items, total: requests.total - (requests.items.length - items.length) };
}

// --- Lo que Radarr y Sonarr esperan sin que haya pasado por Seerr, como lo pedido por el bot ---
// Su origen se informa como 'telegram': fuera de Seerr, los pedidos entran por el bot. El bot no los marca, así que
// algo agregado a mano en Radarr o Sonarr también sale así.

/** Monitoreado, sin archivo y fuera de la cola. Lo de Seerr gana si está en los dos lados. */
export function waitingInArrs({ movies = [], series = [] }, requests, downloads) {
  const known = new Set([
    ...requests.items.map((item) => `${item.kind}-${item.tmdbId}`),
    ...downloads.items.map((item) => `${item.mediaType}-${item.tmdbId}`),
  ]);
  const items = [];
  for (const movie of movies) {
    if (!movie.monitored || movie.hasFile || !movie.tmdbId || known.has(`movie-${movie.tmdbId}`)) continue;
    items.push({
      id: `radarr-${movie.id}`,
      kind: 'movie',
      tmdbId: movie.tmdbId,
      status: movie.isAvailable ? 'notGrabbed' : 'notReleased',
      title: movie.title ?? 'Sin título',
      year: movie.year > 0 ? String(movie.year) : null,
      posterPath: null,
      seasons: [],
      requestedBy: null,
      createdAt: movie.added ?? null,
      source: 'radarr',
      origin: 'telegram',
    });
  }
  for (const show of series) {
    const stats = show.statistics ?? {};
    if (!show.monitored || !(stats.episodeFileCount < stats.episodeCount)) continue;
    if (!show.tmdbId || known.has(`tv-${show.tmdbId}`)) continue;
    items.push({
      id: `sonarr-${show.id}`,
      kind: 'tv',
      tmdbId: show.tmdbId,
      status: 'notGrabbed',
      title: show.title ?? 'Sin título',
      year: show.year > 0 ? String(show.year) : null,
      posterPath: null,
      seasons: (show.seasons ?? []).filter((season) => season.monitored).map((season) => season.seasonNumber),
      requestedBy: null,
      createdAt: show.added ?? null,
      source: 'sonarr',
      origin: 'telegram',
    });
  }
  return { ...requests, items: [...requests.items, ...items], total: requests.total + items.length };
}

/** Si uno no responde, se usa lo que haya: esto solo suma pedidos, nunca los saca. */
async function collectLibraries(config, on = () => true) {
  const get = async (source, path) => {
    if (!on(source)) return null;
    const service = config.services[source];
    const key = await readXmlApiKey(service.keyFile);
    return getJson(`${service.url}/api/v3/${path}`, { headers: { 'X-Api-Key': key }, timeoutMs: config.httpTimeoutMs });
  };
  const [movies, series] = await Promise.allSettled([
    get('radarr', 'wanted/missing?page=1&pageSize=100&monitored=true'),
    get('sonarr', 'series'),
  ]);
  return {
    movies: movies.status === 'fulfilled' && Array.isArray(movies.value?.records) ? movies.value.records : [],
    series: series.status === 'fulfilled' && Array.isArray(series.value) ? series.value : [],
  };
}

// --- IP de LAN: se detecta en cada consulta, porque la PC la toma por DHCP y puede cambiar ---

const VIRTUAL_ADAPTER = /vethernet|hyper-v|virtualbox|vmware|wsl|docker|loopback|tailscale|zerotier|wireguard|vpn/i;

function isPrivateIpv4(address) {
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Elige la IP de LAN entre las interfaces. Prefiere la de la ruta por defecto, si es una candidata: con
 * un nodo de salida de Tailscale esa ruta no es la LAN, y entonces vale la primera que quede.
 */
export function pickLanIp(interfaces, routeIp) {
  const candidates = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (VIRTUAL_ADAPTER.test(name)) continue;
    for (const entry of addresses ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && isPrivateIpv4(entry.address)) {
        candidates.push(entry.address);
      }
    }
  }
  return candidates.includes(routeIp) ? routeIp : (candidates[0] ?? null);
}

/** Pregunta qué IP de origen usaría Windows para salir. Un `connect` UDP no manda ningún paquete. */
function defaultRouteIp() {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const finish = (value) => {
      socket.close();
      resolve(value);
    };
    socket.on('error', () => finish(null));
    socket.connect(53, '192.0.2.1', () => finish(socket.address().address));
  });
}

async function detectLanIp() {
  return pickLanIp(os.networkInterfaces(), await defaultRouteIp());
}

// --- Estado completo: si una parte falla, se informa esa parte y las demás siguen ---

function describeFailure(error) {
  if (error instanceof ProbeError) return { state: error.state, detail: error.message };
  return { state: 'error', detail: 'No se pudo comprobar' };
}

async function probePart({ id, name }, config, run) {
  const port = config.services[id]?.port ?? null;
  const control = CONTROLS[id]
    ? { stopWarning: CONTROLS[id].stopWarning, kind: CONTROLS[id].kind ?? 'program', bulk: CONTROLS[id].bulk ?? true }
    : null;
  try {
    return { id, name, port, control, startedAt: null, ...(await PROBES[id](config, run)) };
  } catch (error) {
    return { id, name, port, control, startedAt: null, version: null, issues: [], ...describeFailure(error) };
  }
}

// --- Lo que espera en el buzón del bot, todavía sin llegar a la PC ---
// GET /api/waiting solo lee: /api/pending y /api/series/pending no se usan, porque además guardan la señal de vida del
// programa de la PC. Es una consulta a internet, así que se repite como mucho una vez por minuto. Si el buzón no
// responde o todavía no tiene /api/waiting publicado, no se muestra nada de ahí.

// The bot's "simple mode" (no Cloudflare) serves the same mailbox from the PC's bot program, on loopback only.
const LOCAL_MAILBOX = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::(\d{1,5}))?(?:\/[^\s?#@]*)?$/i;

/** The bot's mailbox on this PC (simple mode): exactly http://127.0.0.1[:port] or http://localhost[:port]. */
export function isLocalMailboxUrl(url) {
  const match = typeof url === 'string' ? LOCAL_MAILBOX.exec(url) : null;
  if (!match) return false;
  const port = match[1] === undefined ? 80 : Number(match[1]);
  return port >= 1 && port <= 65535;
}

/** Where the backend may send the mailbox key: any https address, or the local mailbox of simple mode. */
export function isAllowedMailboxUrl(url) {
  if (typeof url !== 'string') return false;
  if (isLocalMailboxUrl(url)) return true;
  try {
    return /^https:\/\//i.test(url) && new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function createMailboxReader({ file = botConfigFile, fetchImpl = fetch, now = Date.now, everyMs = 60_000, timeoutMs = 5000 } = {}) {
  let cache = null;
  let cachedAt = -Infinity;
  /** True if the bot's config points at the mailbox on this PC (simple mode). Never says the address itself. */
  function isLocal() {
    try {
      const configFile = resolveFile(file);
      return Boolean(configFile) && isLocalMailboxUrl(JSON.parse(readFileSync(configFile, 'utf8')).mailboxUrl);
    } catch {
      return false;
    }
  }
  return Object.assign(async function readWaiting() {
    if (now() - cachedAt < everyMs) return cache;
    cachedAt = now();
    cache = null;
    try {
      const configFile = resolveFile(file);
      if (!configFile) return null;
      const { mailboxUrl, mailboxKey } = JSON.parse(readFileSync(configFile, 'utf8'));
      if (!isAllowedMailboxUrl(mailboxUrl) || !mailboxKey) return null;
      const response = await fetchImpl(`${mailboxUrl.replace(/\/+$/, '')}/api/waiting`, {
        headers: { Authorization: `Bearer ${mailboxKey}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return null;
      const body = await response.json();
      cache = { movies: Array.isArray(body?.movies) ? body.movies : [], series: Array.isArray(body?.series) ? body.series : [] };
    } catch {
      cache = null;
    }
    return cache;
  }, { isLocal });
}

/** Suma lo que espera en el buzón, salvo lo que ya aparece por otro lado. */
export function waitingInMailbox(waiting, requests, downloads) {
  if (!waiting) return requests;
  const known = new Set([
    ...requests.items.map((item) => `${item.kind}-${item.tmdbId}`),
    ...downloads.items.map((item) => `${item.mediaType}-${item.tmdbId}`),
  ]);
  const items = [];
  const add = (kind, entry) => {
    const id = Number(entry?.id);
    const tmdbId = Number(entry?.tmdbId);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(tmdbId) || tmdbId <= 0 || known.has(`${kind}-${tmdbId}`)) return;
    known.add(`${kind}-${tmdbId}`);
    const season = Number(entry.seasons);
    items.push({
      id: `buzon-${kind}-${id}-${tmdbId}`,
      kind,
      tmdbId,
      status: 'waiting',
      title: typeof entry.title === 'string' && entry.title ? entry.title : 'Sin título',
      year: entry.year ? String(entry.year) : null,
      posterPath: null,
      seasons: kind === 'tv' && Number.isInteger(season) && season >= 0 ? [season] : [],
      requestedBy: null,
      createdAt: null,
      origin: 'telegram',
    });
  };
  for (const movie of waiting.movies) add('movie', movie);
  for (const show of waiting.series) add('tv', show);
  return { ...requests, items: [...requests.items, ...items], total: requests.total + items.length };
}

/** Tailscale's IPv4 from the network adapters, without running tailscale.exe: for when Tailscale is not monitored. */
export function pickTailscaleIp(interfaces) {
  for (const addresses of Object.values(interfaces ?? {})) {
    for (const entry of addresses ?? []) {
      if (entry.family === 'IPv4' && isTailscaleAddress(entry.address)) return entry.address;
    }
  }
  return null;
}

const NO_REQUESTS = { items: [], total: 0, error: null };

export function createCollector(
  config,
  {
    run = runCommand,
    lanIp = detectLanIp,
    mailbox = null,
    features = () => resolveFeatures(null),
    interfaces = () => os.networkInterfaces(),
    updates = null,
  } = {},
) {
  return async function collect() {
    const { enabled } = features();
    const on = (id) => enabled.servers[id];
    const can = (id) => enabled.functions[id];
    const queues = can('downloads') ? QUEUES.filter((queue) => on(queue.source)) : [];
    const [parts, downloads, today, transfer, requests, disks, lan, libraries, waiting] = await Promise.all([
      Promise.all(PARTS.filter((part) => on(part.id)).map((part) => probePart(part, config, run))),
      collectDownloads(config, queues),
      collectToday(config, queues),
      on('qbittorrent') && (can('downloads') || can('network')) ? collectTransfer(config) : { transfer: null },
      can('requests') && on('seerr') ? collectRequests(config) : NO_REQUESTS,
      can('storage') ? readDisks(config, run).catch((error) => ({ items: [], ...describeFailure(error) })) : { items: [] },
      lanIp().catch(() => null),
      can('requests') ? collectLibraries(config, on) : { movies: [], series: [] },
      mailbox && can('requests') && on('bot') ? mailbox().catch(() => null) : null,
    ]);
    const tailscale = parts.find((part) => part.id === 'tailscale');
    let tailscaleIp = null;
    if (tailscale) {
      tailscaleIp = tailscale.ip ?? null;
      delete tailscale.ip;
    } else {
      try {
        tailscaleIp = pickTailscaleIp(interfaces());
      } catch {
        tailscaleIp = null;
      }
    }
    // Without "control", no part offers its stop and start buttons.
    if (!can('control')) for (const part of parts) part.control = null;
    for (const part of parts) {
      // The bot's simple mode: its mailbox lives on this PC instead of Cloudflare.
      if (part.id === 'bot' && part.state !== 'down' && mailbox?.isLocal?.()) part.detail = `Bot simple (en esta PC). ${part.detail ?? ''}`.trim();
      if (updates) updates.annotate(part, { canControl: can('control') });
      for (const issue of part.issues ?? []) delete issue.source;
    }
    return {
      generatedAt: new Date().toISOString(),
      network: { lanIp: lan, tailscaleIp },
      parts,
      downloads: { ...downloads, ...today },
      ...transfer,
      requests: requests.error
        ? requests
        : waitingInMailbox(waiting, waitingInArrs(libraries, withoutDownloading(requests, downloads), downloads), downloads),
      paused: on('qbittorrent') && can('pauseDownloads') ? readPausedHashes(config.pauseFile).length > 0 : false,
      disks,
    };
  };
}

// --- Frenar y levantar. Los comandos son fijos: del pedido solo se usa para elegir de esta lista ---

const QBITTORRENT_EXE = 'C:\\Program Files\\qBittorrent\\qbittorrent.exe';
const JELLYFIN_TRAY_EXE = 'C:\\Program Files\\Jellyfin\\Server\\jellyfin-windows-tray\\Jellyfin.Windows.Tray.exe';

// Frena los node.exe cuya línea de comando contiene alguna de estas rutas fijas (una o varias).
const stopNodeProcess = (pathParts) => {
  const match = [pathParts].flat().map((part) => `$_.CommandLine -like '*${part}*'`).join(' -or ');
  return `Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { ${match} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
};

// Pide cerrar qBittorrent, y solo lo fuerza si sigue abierto: puede estar configurado para ir a la bandeja.
const STOP_QBITTORRENT =
  "$p = Get-Process qbittorrent -ErrorAction SilentlyContinue; if ($p) { $p | ForEach-Object { [void]$_.CloseMainWindow() }; $p | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue; Get-Process qbittorrent -ErrorAction SilentlyContinue | Stop-Process -Force }";

const STOP_JELLYFIN =
  "Get-Process 'Jellyfin.Windows.Tray','jellyfin' -ErrorAction SilentlyContinue | Stop-Process -Force";

// Stops the bot in either form: the node.exe of agent.js or the installed exe run with 'agent'.
const STOP_BOT =
  `Get-CimInstance Win32_Process -Filter '${BOT_PROCESS_FILTER}' | Where-Object { ` +
  BOT_SCRIPT_PARTS.map((part) => `$_.CommandLine -like '*${part}*'`).join(' -or ') +
  ` -or ($_.CommandLine -like '*${BOT_EXE_PART}*' -and $_.CommandLine -match '\\.exe"?\\s+agent(\\s|$)') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;

async function powerShellAction(run, script, config) {
  try {
    await runPowerShell(run, script, { timeoutMs: config.actionCommandTimeoutMs });
  } catch {
    throw new ProbeError('error', 'Windows no pudo hacerlo');
  }
}

async function windowsService(verb, service, run, config) {
  try {
    await run('sc.exe', [verb, service], { timeoutMs: config.actionCommandTimeoutMs });
  } catch (error) {
    if (error.code === 1056 || error.code === 1062) return; // Ya estaba levantado o frenado.
    if (error.code === 5) {
      throw new ProbeError('error', 'Windows no da permiso: hay que otorgarlo una vez como administrador');
    }
    throw new ProbeError('error', 'Windows no pudo hacerlo');
  }
}

/** Abre un programa de la sesión por medio de Explorer, para que no quede como hijo del backend. */
async function openProgram(file, run, config) {
  try {
    await run('explorer.exe', [file], { timeoutMs: config.actionCommandTimeoutMs });
  } catch {
    // Explorer termina con código 1 aunque haya funcionado. El resultado se comprueba después.
  }
}

const serviceControl = (service, stopWarning) => ({
  stopWarning,
  start: (run, config) => windowsService('start', service, run, config),
  stop: (run, config) => windowsService('stop', service, run, config),
});

const taskControl = (task, stopPathPart, stopWarning) => ({
  stopWarning,
  start: (run, config) => powerShellAction(run, `Start-ScheduledTask -TaskName '${task}'`, config),
  stop: (run, config) => powerShellAction(run, stopNodeProcess(stopPathPart), config),
});

async function tailscaleCommand(verb, run, config) {
  try {
    await run(config.tailscaleExe, [verb], { timeoutMs: config.actionCommandTimeoutMs });
  } catch {
    throw new ProbeError('error', 'Tailscale no pudo hacerlo');
  }
}

const CONTROLS = {
  // No entra en "apagar todo", y no se puede desconectar por el propio Tailscale: se perdería el acceso.
  tailscale: {
    kind: 'connection',
    bulk: false,
    stopWarning:
      'Si estás fuera de casa, perdés el acceso a la PC y desde acá no vas a poder reconectarla. Solo vas a poder conectar de nuevo desde la red de casa.',
    done: { stop: 'desconectado', start: 'conectado' },
    pending: { stop: 'sigue conectado', start: 'todavía no se conecta' },
    start: (run, config) => tailscaleCommand('up', run, config),
    stop: (run, config) => tailscaleCommand('down', run, config),
  },
  radarr: serviceControl('Radarr', 'Deja de buscar e importar películas hasta que lo levantes.'),
  sonarr: serviceControl('Sonarr', 'Deja de buscar e importar series hasta que lo levantes.'),
  prowlarr: serviceControl('Prowlarr', 'Radarr y Sonarr se quedan sin indexadores hasta que lo levantes.'),
  bazarr: serviceControl('Bazarr', 'Deja de buscar subtítulos hasta que lo levantes.'),
  qbittorrent: {
    stopWarning: 'Se cortan todas las descargas. Si no cierra solo, se fuerza el cierre.',
    start: (run, config) => openProgram(QBITTORRENT_EXE, run, config),
    stop: (run, config) => powerShellAction(run, STOP_QBITTORRENT, config),
  },
  jellyfin: {
    stopWarning: 'Se corta lo que se esté viendo. Se fuerza el cierre, porque no tiene otra forma sin su clave.',
    start: (run, config) => openProgram(JELLYFIN_TRAY_EXE, run, config),
    stop: (run, config) => powerShellAction(run, STOP_JELLYFIN, config),
  },
  // Matches C:\Seerr\node\node.exe and C:\Develop\seerr\node\node.exe: PowerShell's -like ignores case.
  seerr: taskControl('Seerr', '\\seerr\\node\\node.exe', 'No se podrán hacer pedidos hasta que lo levantes.'),
  // The same task starts either form of the bot (installed exe or development agent.js).
  bot: {
    stopWarning: 'El bot de Telegram deja de atender pedidos hasta que lo levantes.',
    start: (run, config) => powerShellAction(run, "Start-ScheduledTask -TaskName 'Pelis Bot Agent'", config),
    stop: (run, config) => powerShellAction(run, STOP_BOT, config),
  },
};

// --- Which programs are on this PC (first-run wizard) ---
// Only for the wizard: it asks each program if it is up, with short timeouts and all at once. No keys are read and
// nothing is touched: the HTTP programs only have to answer something on their port, the bot is its process (installed
// exe or node.exe with agent.js) and Tailscale is `tailscale status`. "Installed" only checks that a file exists, without opening it.

const JELLYFIN_SERVER_EXE = 'C:\\Program Files\\Jellyfin\\Server\\jellyfin.exe';
const HTTP_DETECT_IDS = ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr'];

/** Files whose existence means the program is installed, by id. */
function installMarkers(config, mailboxFile) {
  const { services } = config;
  return {
    radarr: [services.radarr?.keyFile],
    sonarr: [services.sonarr?.keyFile],
    prowlarr: [services.prowlarr?.keyFile],
    bazarr: [services.bazarr?.keyFile],
    qbittorrent: [services.qbittorrent?.exe ?? QBITTORRENT_EXE],
    jellyfin: services.jellyfin?.exe ? [services.jellyfin.exe] : [JELLYFIN_SERVER_EXE, JELLYFIN_TRAY_EXE],
    seerr: [services.seerr?.keyFile].flat(),
    bot: [mailboxFile, config.botExe],
    tailscale: [config.tailscaleExe],
  };
}

export function createDetector(
  config,
  { run = runCommand, exists = existsSync, timeoutMs = 1500, commandTimeoutMs = 6000, mailboxFile = botConfigFile } = {},
) {
  // Built on each look, so the bot's config is found wherever it is at that moment.
  const markers = () => installMarkers(config, resolveFile(mailboxFile));
  const quick = { ...config, httpTimeoutMs: timeoutMs, commandTimeoutMs };

  /** Any HTTP answer on its port counts as up: without its key it may say 401, and that is enough. */
  async function answersHttp(id) {
    const url = config.services[id]?.url;
    if (!url) return false;
    try {
      const response = await fetch(`${url}/`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      await response.body?.cancel().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async function isRunning(id) {
    if (HTTP_DETECT_IDS.includes(id)) return answersHttp(id);
    try {
      const { state } = await PROBES[id](quick, run);
      return state !== 'down';
    } catch {
      return false;
    }
  }

  const isInstalled = (id) => {
    try {
      return (markers()[id] ?? []).some((file) => typeof file === 'string' && exists(file));
    } catch {
      return false;
    }
  };

  let inFlight = null;
  async function detect() {
    const entries = await Promise.all(
      SERVER_IDS.map(async (id) => {
        const running = await isRunning(id);
        return [id, { running, installed: running || isInstalled(id) }];
      }),
    );
    return [200, { servers: Object.fromEntries(entries) }];
  }

  // Two wizards (or a double click) share the same search.
  return function detectShared() {
    inFlight ??= detect().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

/** Si el pedido entró por Tailscale. Cubre IPv4 (100.64.0.0/10), IPv4 mapeada a IPv6 e IPv6 de Tailscale. */
export function isTailscaleAddress(address = '') {
  const plain = address.toLowerCase().replace(/^::ffff:/, '');
  if (plain.startsWith('fd7a:115c:a1e0:')) return true;
  const [a, b] = plain.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

export function createController(
  config,
  { run = runCommand, waitMs = 45000, pollMs = 1500, busy = new Set() } = {},
) {
  // `busy` is shared with the updater: a program being updated cannot be stopped or started at the same time.

  /** Hace la acción y espera hasta comprobarla: "levantado" significa que volvió a responder. */
  return async function act(id, action, { remoteAddress } = {}) {
    const part = PARTS.find((candidate) => candidate.id === id);
    const control = CONTROLS[id];
    if (!part || !control || (action !== 'start' && action !== 'stop')) return { status: 404 };
    if (id === 'tailscale' && action === 'stop' && isTailscaleAddress(remoteAddress)) {
      return { status: 200, ok: false, message: 'No se puede desconectar Tailscale por el propio Tailscale: perderías el acceso' };
    }
    if (busy.has(id)) return { status: 409, ok: false, message: `${part.name} ya tiene una acción en curso` };

    busy.add(id);
    try {
      await control[action](run, config);
      const reached = (state) => (action === 'stop' ? state === 'down' : state !== 'down');
      const deadline = Date.now() + waitMs;
      let state;
      do {
        ({ state } = await probePart(part, config, run));
        if (reached(state)) {
          const done = control.done?.[action] ?? (action === 'stop' ? 'frenado' : 'levantado');
          return { status: 200, ok: true, state, message: `${part.name} quedó ${done}` };
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      } while (Date.now() < deadline);
      const pending = control.pending?.[action] ?? (action === 'stop' ? 'sigue respondiendo' : 'todavía no responde');
      return { status: 200, ok: false, state, message: `Se pidió a Windows, pero ${part.name} ${pending}` };
    } catch (error) {
      const message = error instanceof ProbeError ? error.message : 'No se pudo hacer';
      return { status: 200, ok: false, message: `${part.name}: ${message}` };
    } finally {
      busy.delete(id);
    }
  };
}

// --- Updating Radarr, Sonarr and Prowlarr with their own updater ---
// The program's own updater (ApplicationUpdate) stops it, replaces its files and starts it again. The backend only asks
// for it and watches: the command, the program going down and coming back with the new version. If it does not come
// back, it starts it the same way as the start button. Jellyfin, qBittorrent, Bazarr and Seerr have no such updater.

const UPDATABLE = { radarr: 'v3', sonarr: 'v3', prowlarr: 'v1' };
const FAILED_COMMAND = new Set(['failed', 'aborted', 'cancelled']);
const UPDATE_CHECK_SOURCE = 'UpdateCheck';
const RUNNING_PHASES = new Set(['checking', 'updating', 'restarting', 'starting']);

const versionParts = (version) => String(version ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0);

/** Negative, zero or positive, like a sort function. Missing parts count as 0. */
export function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** The newest entry of `/update` that is newer than `current` and not installed, or null. */
export function pickUpdate(entries, current) {
  if (!Array.isArray(entries) || !current) return null;
  const newer = entries.filter(
    (entry) => entry && typeof entry.version === 'string' && entry.installed !== true && compareVersions(entry.version, current) > 0,
  );
  newer.sort((a, b) => compareVersions(b.version, a.version));
  return newer[0] ?? null;
}

/** What the card offers: null without a newer version; with `canInstall: false` and the reason if it cannot be done here. */
export function updateOffer(name, current, mechanism, entries) {
  const target = pickUpdate(entries, current);
  if (!target) return null;
  let reason = null;
  if (String(mechanism ?? '').toLowerCase() !== 'builtin') {
    reason = `${name} no se actualiza con su actualizador propio (está en "${mechanism || 'sin dato'}"): actualizalo por ese medio.`;
  } else if (target.installable !== true) {
    reason = `${name} dice que la versión ${target.version} no se puede instalar sola: actualizalo desde su web, en System → Updates.`;
  }
  return {
    current,
    latest: target.version,
    major: versionParts(target.version)[0] > versionParts(current)[0],
    releaseDate: typeof target.releaseDate === 'string' ? target.releaseDate : null,
    canInstall: !reason,
    reason,
  };
}

export function createUpdater(
  config,
  {
    run = runCommand,
    busy = new Set(),
    now = Date.now,
    checkEveryMs = 6 * 60 * 60 * 1000,
    retryCheckMs = 15 * 60 * 1000,
    checkTimeoutMs = 60000,
    pollMs = 3000,
    waitMs = 10 * 60 * 1000,
    backWaitMs = 3 * 60 * 1000,
    startWaitMs = 60000,
    keepMs = 10 * 60 * 1000,
  } = {},
) {
  const cache = new Map();
  const checking = new Map();
  const jobs = new Map();
  const nameOf = (id) => PARTS.find((part) => part.id === id)?.name ?? id;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function api(id, pathname, { method = 'GET', body, timeoutMs = config.httpTimeoutMs } = {}) {
    const service = config.services[id];
    const key = await readXmlApiKey(service.keyFile);
    let response;
    try {
      response = await fetch(`${service.url}/api/${UPDATABLE[id]}${pathname}`, {
        method,
        headers: { 'X-Api-Key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ProbeError('down', 'No responde');
    }
    if (response.status === 401 || response.status === 403) throw new ProbeError('error', 'Rechazó la clave');
    if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new ProbeError('error', 'Respondió algo que no se pudo leer');
    }
  }

  /** Reads the version, the update mechanism and the list of updates. Only `updateMechanism` is used from /config/host. */
  async function readOffer(id) {
    const [status, host, entries] = await Promise.all([
      api(id, '/system/status'),
      api(id, '/config/host'),
      api(id, '/update', { timeoutMs: checkTimeoutMs }),
    ]);
    const version = status.version ?? null;
    return { version, offer: updateOffer(nameOf(id), version, host.updateMechanism, entries) };
  }

  /** Checks again in the background; two calls share the same check. */
  function refresh(id) {
    if (!UPDATABLE[id]) return Promise.resolve(null);
    if (!checking.has(id)) {
      const pending = readOffer(id)
        .then(({ version, offer }) => cache.set(id, { at: now(), version, offer }))
        // On failure, try again in a while, not on every status.
        .catch(() => cache.set(id, { at: now() - checkEveryMs + retryCheckMs, version: null, offer: null, failed: true }))
        .finally(() => checking.delete(id));
      checking.set(id, pending);
    }
    return checking.get(id);
  }

  function visibleJob(id) {
    const job = jobs.get(id);
    if (!job) return null;
    if (job.finishedAt && now() - Date.parse(job.finishedAt) > keepMs) {
      jobs.delete(id);
      return null;
    }
    return { ...job };
  }

  const isRunning = (id) => RUNNING_PHASES.has(jobs.get(id)?.phase);

  /** Adds `update` and `updateJob` to a part of the status. Never waits for the check: it runs in the background. */
  function annotate(part, { canControl = true } = {}) {
    if (!UPDATABLE[part.id]) return;
    const entry = cache.get(part.id);
    const announced = (part.issues ?? []).some((issue) => issue.source === UPDATE_CHECK_SOURCE);
    const age = entry ? now() - entry.at : Infinity;
    const stale =
      !entry ||
      age >= checkEveryMs ||
      (!entry.failed && part.version && entry.version !== part.version) ||
      (announced && !entry.offer && age >= retryCheckMs);
    if (stale && part.state !== 'down' && part.state !== 'error' && !isRunning(part.id)) refresh(part.id);

    let offer = entry && (!part.version || entry.version === part.version) ? entry.offer : null;
    if (offer && !canControl) {
      offer = { ...offer, canInstall: false, reason: 'Para actualizar desde acá, prendé "Prender y apagar programas" en Settings.' };
    }
    part.update = offer ? { ...offer } : null;
    part.updateJob = visibleJob(part.id);
    // The card already offers the update: Radarr's own notice would say the same thing as a problem.
    if (offer && announced) {
      part.issues = part.issues.filter((issue) => issue.source !== UPDATE_CHECK_SOURCE);
      if (part.state === 'warning' && !part.detail) {
        part.state = stateFromIssues(part.issues.filter((issue) => issue.level !== 'notice' && issue.level !== 'ok'));
      }
    }
  }

  function setJob(id, changes) {
    const job = { ...jobs.get(id), ...changes };
    jobs.set(id, job);
    return job;
  }

  function finish(id, ok, message, version = null) {
    cache.delete(id);
    busy.delete(id);
    return setJob(id, { phase: ok ? 'done' : 'failed', ok, message, version, finishedAt: new Date(now()).toISOString() });
  }

  async function currentVersion(id) {
    try {
      return (await api(id, '/system/status')).version ?? null;
    } catch {
      return null;
    }
  }

  /** Follows the update until the program answers with a newer version, or gives up and says why. */
  async function follow(id, commandId, offer) {
    const name = nameOf(id);
    const deadline = now() + waitMs;
    let downCount = 0;
    let sawDown = false;
    let downSince = null;
    let completedAt = null;
    let lastMessage = null;
    while (now() < deadline) {
      await sleep(pollMs);
      const version = await currentVersion(id);
      if (!version) {
        // Two misses in a row: a single slow answer while it downloads is not a restart.
        downCount += 1;
        if (downCount >= 2) {
          sawDown = true;
          downSince ??= now();
          if (jobs.get(id).phase !== 'restarting') setJob(id, { phase: 'restarting', message: `Reiniciando ${name}…` });
          if (now() - downSince >= backWaitMs) break;
        }
        continue;
      }
      downCount = 0;
      downSince = null;
      if (compareVersions(version, offer.current) > 0) return finish(id, true, `Listo: ${name} quedó en la versión ${version}`, version);
      if (sawDown) {
        return finish(id, false, `${name} volvió a prender con la misma versión (${version}): su actualizador no pudo reemplazar los archivos. Mirá su registro en System → Logs.`, version);
      }
      let command = null;
      try {
        command = await api(id, `/command/${commandId}`);
      } catch {
        continue;
      }
      if (typeof command.message === 'string' && command.message) lastMessage = command.message.slice(0, 200);
      if (FAILED_COMMAND.has(command.status)) {
        return finish(id, false, `${name} no pudo actualizarse${lastMessage ? ` (dice: "${lastMessage}")` : ''}.`, version);
      }
      if (command.status === 'completed') {
        completedAt ??= now();
        if (now() - completedAt >= backWaitMs) {
          return finish(id, false, `${name} terminó el pedido pero no se reinició${lastMessage ? ` (dice: "${lastMessage}")` : ''}.`, version);
        }
      }
    }

    const version = await currentVersion(id);
    if (version) {
      if (compareVersions(version, offer.current) > 0) return finish(id, true, `Listo: ${name} quedó en la versión ${version}`, version);
      return finish(id, false, `Pasaron ${Math.round(waitMs / 60000)} minutos y ${name} sigue en la versión ${version}.`, version);
    }

    // It did not come back by itself: start it like the start button does.
    setJob(id, { phase: 'starting', message: `${name} no volvió solo: prendiéndolo…` });
    try {
      await CONTROLS[id].start(run, config);
    } catch (error) {
      return finish(id, false, `${name} no volvió a prender y no se pudo prender: ${error instanceof ProbeError ? error.message : 'Windows no pudo hacerlo'}.`);
    }
    const startDeadline = now() + startWaitMs;
    while (now() < startDeadline) {
      await sleep(pollMs);
      const back = await currentVersion(id);
      if (!back) continue;
      if (compareVersions(back, offer.current) > 0) return finish(id, true, `Listo: ${name} quedó en la versión ${back} (hubo que prenderlo)`, back);
      return finish(id, false, `${name} volvió a prender, pero con la misma versión (${back}).`, back);
    }
    return finish(id, false, `${name} no volvió a responder después de actualizarse: probá prenderlo desde acá.`);
  }

  /** Starts the update. Answers right away; the progress is in `job(id)` and in the status. */
  async function start(id) {
    if (!Object.hasOwn(UPDATABLE, id)) return [404, { error: 'No existe' }];
    const name = nameOf(id);
    if (busy.has(id)) return [409, { ok: false, message: `${name} ya tiene una acción en curso` }];
    busy.add(id);
    const startedAt = new Date(now()).toISOString();
    jobs.set(id, { phase: 'checking', ok: null, message: `Revisando la actualización de ${name}…`, from: null, to: null, startedAt, finishedAt: null, version: null });

    const refuse = (status, message) => {
      jobs.delete(id);
      busy.delete(id);
      return [status, { ok: false, message }];
    };
    let checked;
    try {
      checked = await readOffer(id);
    } catch (error) {
      return refuse(502, `${name}: ${error instanceof ProbeError ? error.message : 'no se pudo revisar la actualización'}`);
    }
    cache.set(id, { at: now(), ...checked });
    const { offer } = checked;
    if (!offer) return refuse(409, `${name} ya está en la última versión`);
    if (!offer.canInstall) return refuse(409, offer.reason);

    let command;
    try {
      command = await api(id, '/command', { method: 'POST', body: { name: 'ApplicationUpdate', installMajorUpdate: offer.major } });
    } catch (error) {
      return refuse(502, `${name} no aceptó el pedido: ${error instanceof ProbeError ? error.message : 'error desconocido'}`);
    }
    const job = setJob(id, { phase: 'updating', from: offer.current, to: offer.latest, message: `Actualizando ${name} a ${offer.latest}…` });
    follow(id, command?.id, offer).catch(() => finish(id, false, `No se pudo seguir la actualización de ${name}.`));
    return [202, { ok: true, message: job.message, job: { ...job } }];
  }

  /** What GET /api/parts/<id>/update answers. */
  function status(id) {
    if (!Object.hasOwn(UPDATABLE, id)) return [404, { error: 'No existe' }];
    const entry = cache.get(id);
    return [200, { job: visibleJob(id), update: entry?.offer ? { ...entry.offer } : null }];
  }

  return { annotate, refresh, start, status, isRunning };
}

// --- Login y emparejamiento. El protocolo de la app está en ui/index.html, sección "Protocolo" ---

const hmac = (key, message) => createHmac('sha256', key).update(message).digest();
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function sameBytes(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

const isNonce = (value) => typeof value === 'string' && /^[a-f0-9]{32,64}$/.test(value);

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const PAIRING_MS = 10 * 60 * 1000;
const PAIRING_MAX_FAILURES = 5;
const PAIRING_MAX_STARTS = 20;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 60 * 1000;
const ADMIN_MISSING = 'Todavía no hay administrador de LP Cine Vault: configuralo en la app de la PC.';
/** Nombre que se muestra de un dispositivo: sin caracteres de control y de hasta 60 letras. */
export function cleanDeviceName(name) {
  return typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex');
}

/**
 * Guarda hash de contraseña, dispositivos y sesiones en un archivo privado del usuario, fuera del repo.
 */
export function createAuth({ file = AUTH_FILE, now = Date.now } = {}) {
  let data = { user: null, salt: null, hash: null, devices: [], sessions: [] };
  try {
    data = { ...data, ...JSON.parse(readFileSync(file, 'utf8')) };
  } catch {
    // Sin archivo todavía: no hay contraseña ni dispositivos.
  }
  let pairing = null;
  const loginFailures = new Map();

  function save() {
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
    renameSync(temporary, file);
  }

  const activePairing = () => (pairing && now() < pairing.expires ? pairing : null);

  /** Bloqueado por intentos: 429 con los segundos que faltan. Null si se puede probar. */
  function lockedFor(key) {
    const failures = loginFailures.get(key);
    if (!failures || failures.count < LOGIN_MAX_FAILURES || now() >= failures.until) return null;
    const seconds = Math.max(1, Math.ceil((failures.until - now()) / 1000));
    return [429, { code: 'locked', retryInSeconds: seconds, error: `Demasiados intentos fallidos. Esperá ${seconds} segundos y probá de nuevo.` }];
  }

  /** Cuenta un intento fallido. Avisa cuántos quedan, o el bloqueo si fue el último. */
  function failed(key, message) {
    const previous = loginFailures.get(key);
    const count = previous && now() < previous.until ? previous.count + 1 : 1;
    loginFailures.set(key, { count, until: now() + LOGIN_LOCK_MS });
    const left = LOGIN_MAX_FAILURES - count;
    if (left <= 0) return lockedFor(key);
    return [401, { code: 'wrong-password', attemptsLeft: left, error: `${message} ${left === 1 ? 'Queda 1 intento' : `Quedan ${left} intentos`} antes de esperar un minuto.` }];
  }

  function failPairing() {
    pairing.failures += 1;
    if (pairing.failures >= PAIRING_MAX_FAILURES) pairing = null;
  }

  return {
    setupStatus() {
      const active = activePairing();
      return {
        hasPassword: Boolean(data.hash),
        user: data.user,
        devices: data.devices.map(({ id, name, createdAt }) => ({ id, name, createdAt })),
        pairing: active ? { expiresAt: new Date(active.expires).toISOString() } : null,
      };
    },

    /**
     * Crea el administrador o le pone una contraseña nueva sin pedir la anterior: solo se llega desde la app de esta PC,
     * que es de confianza local. Es el camino para recuperarla. Cierra las sesiones de todos los celulares.
     */
    setPassword({ user, password, repeat } = {}) {
      if (typeof user !== 'string' || !user.trim()) return [400, { error: 'Falta el usuario' }];
      if (user.trim().length > 40) return [400, { error: 'El usuario puede tener hasta 40 caracteres' }];
      if (typeof password !== 'string' || password.length < 8) {
        return [400, { error: 'La contraseña necesita al menos 8 caracteres' }];
      }
      if (password.length > 1024) return [400, { error: 'La contraseña es demasiado larga' }];
      if (repeat !== undefined && repeat !== password) return [400, { error: 'Las dos contraseñas no coinciden' }];
      const created = !data.hash;
      const closed = data.sessions.length;
      data.user = user.trim();
      data.salt = randomBytes(16).toString('hex');
      data.hash = hashPassword(password, data.salt);
      data.sessions = []; // Cambiar la contraseña cierra todas las sesiones.
      loginFailures.clear(); // Con la contraseña nueva, los intentos fallidos de antes no cuentan.
      save();
      const message = created
        ? `Listo: ${data.user} es el administrador de LP Cine Vault.`
        : `Contraseña restablecida para ${data.user}.${closed ? ' Los celulares y tablets tienen que volver a iniciar sesión.' : ''}`;
      return [200, { ok: true, created, message }];
    },

    /** Código de 12 caracteres, de un solo uso: se muestra en la PC y se escribe en el celular. */
    newPairing() {
      const bytes = randomBytes(12);
      const code = [...bytes].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
      pairing = { code, expires: now() + PAIRING_MS, failures: 0, starts: 0, serverNonce: null };
      return {
        code: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`,
        expiresAt: new Date(pairing.expires).toISOString(),
      };
    },

    /** La PC demuestra que conoce el código, sin mandarlo: un equipo ajeno no puede responder esto. */
    pairStart({ clientNonce }) {
      if (!activePairing()) return [404, { error: 'No hay un emparejamiento abierto' }];
      if (!isNonce(clientNonce)) return [400, { error: 'Pedido inválido' }];
      pairing.starts += 1;
      if (pairing.starts > PAIRING_MAX_STARTS) {
        pairing = null;
        return [404, { error: 'No hay un emparejamiento abierto' }];
      }
      pairing.serverNonce = randomBytes(16).toString('hex');
      const proof = hmac(pairing.code, `pc|${clientNonce}|${pairing.serverNonce}`).toString('hex');
      return [200, { serverNonce: pairing.serverNonce, proof }];
    },

    /** El celular demuestra lo mismo, y recibe su secreto cifrado con el código. */
    pairFinish({ clientNonce, serverNonce, proof, name }) {
      if (!activePairing()) return [404, { error: 'No hay un emparejamiento abierto' }];
      const nonces = `${clientNonce}|${serverNonce}`;
      const expected = hmac(pairing.code, `device|${nonces}`).toString('hex');
      if (!isNonce(clientNonce) || serverNonce !== pairing.serverNonce || !sameBytes(proof, expected)) {
        failPairing();
        return [403, { error: 'El código no coincide' }];
      }
      const secretBytes = randomBytes(32);
      const key = hmac(pairing.code, `seal|${nonces}`);
      const sealedSecret = Buffer.from(secretBytes.map((byte, index) => byte ^ key[index])).toString('hex');
      const device = {
        id: randomBytes(16).toString('hex'),
        name: cleanDeviceName(name) || 'Celular',
        secret: secretBytes.toString('hex'),
        createdAt: new Date(now()).toISOString(),
      };
      data.devices.push(device);
      pairing = null;
      save();
      return [200, { deviceId: device.id, sealedSecret }];
    },

    /** Con esto la app comprueba que habla con su PC, antes de mandar nada. También sirve para buscarla. */
    identify({ deviceId, clientNonce }) {
      const device = data.devices.find((candidate) => candidate.id === deviceId);
      if (!device || !isNonce(clientNonce)) return [404, { error: 'Dispositivo desconocido' }];
      return [200, { proof: hmac(device.secret, `pc|${clientNonce}`).toString('hex') }];
    },

    /** Quién es el administrador, para nombrarlo en la interfaz. Nunca el hash. */
    adminInfo() {
      return { configured: Boolean(data.hash), user: data.hash ? data.user : null };
    },

    login({ deviceId, user, password }) {
      const device = data.devices.find((candidate) => candidate.id === deviceId);
      if (!device) return [403, { error: 'Este celular no está emparejado' }];
      if (!data.hash) return [403, { code: 'admin-missing', error: ADMIN_MISSING }];
      const blocked = lockedFor(deviceId);
      if (blocked) return blocked;
      const good =
        typeof password === 'string' &&
        password.length <= 1024 &&
        sameBytes(user, data.user) &&
        sameBytes(hashPassword(password, data.salt), data.hash);
      if (!good) return failed(deviceId, 'Usuario o contraseña incorrectos.');
      loginFailures.delete(deviceId);
      const token = randomBytes(32).toString('hex');
      data.sessions = data.sessions.filter((session) => now() < session.expires);
      data.sessions.push({ tokenHash: sha256(token), deviceId, expires: now() + SESSION_MS });
      save();
      return [200, { token }];
    },

    /**
     * La contraseña del administrador de LP Cine Vault, pedida de nuevo para algo delicado: borrar un pedido, autorizar
     * un código de Jellyfin o desconectar un dispositivo. Vale también desde esta PC, donde no se pide login, y tiene su
     * propio límite de intentos.
     */
    verifyAdmin({ password } = {}) {
      if (!data.hash) return [403, { code: 'admin-missing', error: ADMIN_MISSING }];
      const blocked = lockedFor('admin');
      if (blocked) return blocked;
      const good =
        typeof password === 'string' && password.length <= 1024 && sameBytes(hashPassword(password, data.salt), data.hash);
      if (!good) return failed('admin', `Esa no es la contraseña del administrador (${data.user}).`);
      loginFailures.delete('admin');
      return [200, { ok: true }];
    },

    isValidToken(token) {
      if (typeof token !== 'string') return false;
      const tokenHash = sha256(token);
      return data.sessions.some(
        (session) =>
          sameBytes(session.tokenHash, tokenHash) &&
          now() < session.expires &&
          data.devices.some((device) => device.id === session.deviceId),
      );
    },

    logout(token) {
      const tokenHash = sha256(String(token));
      data.sessions = data.sessions.filter((session) => session.tokenHash !== tokenHash);
      save();
    },

    renameDevice(id, { name } = {}) {
      const device = data.devices.find((candidate) => candidate.id === id);
      if (!device) return [404, { error: 'No existe' }];
      const clean = cleanDeviceName(name);
      if (!clean) return [400, { error: 'Falta el nombre' }];
      device.name = clean;
      save();
      return [200, { ok: true, name: clean }];
    },

    removeDevice(id) {
      const before = data.devices.length;
      data.devices = data.devices.filter((device) => device.id !== id);
      data.sessions = data.sessions.filter((session) => session.deviceId !== id);
      if (data.devices.length === before) return [404, { error: 'No existe' }];
      save();
      return [200, { ok: true }];
    },
  };
}

// --- Pausar descargas. Requiere que qBittorrent no pida contraseña desde esta PC ---

const QBITTORRENT_NEEDS_BYPASS =
  'qBittorrent pide su contraseña. En sus Opciones, sección Web UI, activá "Omitir autenticación para clientes en localhost".';
const STOPPED_STATES = new Set(['stoppedDL', 'stoppedUP', 'pausedDL', 'pausedUP']);

function readPausedHashes(file) {
  try {
    const hashes = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(hashes) ? hashes : [];
  } catch {
    return [];
  }
}

function writePausedHashes(file, hashes) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(hashes));
}

/**
 * Frena lo que esté activo y recuerda cuáles fueron: reanudar no arranca lo que ya estaba frenado a mano.
 */
export function createDownloadControl(config) {
  // Read on each call: the port may change in the bot's config while the backend runs.
  const base = () => `${config.services.qbittorrent.url}/api/v2`;
  const file = config.pauseFile;
  let busy = false;

  function failure(response) {
    if (response.status === 403) throw new ProbeError('error', QBITTORRENT_NEEDS_BYPASS);
    throw new ProbeError('error', `qBittorrent respondió HTTP ${response.status}`);
  }

  async function request(pathname, options = {}) {
    try {
      return await fetch(`${base()}${pathname}`, { redirect: 'manual', signal: AbortSignal.timeout(config.httpTimeoutMs), ...options });
    } catch {
      throw new ProbeError('down', 'qBittorrent no responde');
    }
  }

  /** qBittorrent 5 usa stop y start; los anteriores, pause y resume. */
  async function applyTo(hashes, verb, oldVerb) {
    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ hashes: hashes.join('|') }).toString(),
    };
    let response = await request(`/torrents/${verb}`, options);
    if (response.status === 404) response = await request(`/torrents/${oldVerb}`, options);
    if (!response.ok) failure(response);
  }

  const actions = {
    async pause() {
      const response = await request('/torrents/info');
      if (!response.ok) failure(response);
      const torrents = await response.json();
      const hashes = torrents.filter((torrent) => !STOPPED_STATES.has(torrent.state)).map((torrent) => torrent.hash);
      if (hashes.length) await applyTo(hashes, 'stop', 'pause');
      writePausedHashes(file, [...new Set([...readPausedHashes(file), ...hashes])]);
      return hashes.length === 1 ? '1 torrent en pausa' : `${hashes.length} torrents en pausa`;
    },
    async resume() {
      const hashes = readPausedHashes(file);
      if (hashes.length) await applyTo(hashes, 'start', 'resume');
      writePausedHashes(file, []);
      return 'Descargas reanudadas';
    },
  };

  return async function control(action) {
    if (!Object.hasOwn(actions, action)) return { status: 404 };
    if (busy) return { status: 409, ok: false, message: 'Ya hay una acción en curso' };
    busy = true;
    try {
      return { status: 200, ok: true, message: await actions[action]() };
    } catch (error) {
      return { status: 200, ok: false, message: error instanceof ProbeError ? error.message : 'No se pudo hacer' };
    } finally {
      busy = false;
    }
  };
}

// --- Borrar un pedido: la única excepción a "no mover, renombrar ni borrar nada de la biblioteca" ---
// Lo pidió la usuaria el 2026-11-09: solo ella controla la app. Saca el pedido de cada paso al que llegó (buzón del bot,
// Seerr, cola de qBittorrent, Radarr o Sonarr con su archivo) y le pide a Jellyfin que revise. Todas las comprobaciones
// de que algo es un pedido se hacen acá, nunca en la interfaz:
// - Película: monitoreada y en su propia carpeta dentro de F:\Movies\_inbox, donde entran los pedidos de Seerr y del bot.
//   La biblioteca existente está en las otras carpetas de F:\Movies y sin monitorear.
// - Serie: monitoreada y en su propia carpeta dentro de F:\Series. Solo se borran archivos de episodios que Sonarr registra
//   como importados de una descarga; lo importado de la biblioteca nunca tiene ese registro. La serie entera, solo si todos
//   sus archivos entraron así.

export const REQUEST_ROOTS = { movie: 'F:\\Movies\\_inbox', tv: 'F:\\Series' };
const CONFIRM_MS = 3 * 60 * 1000;
// The bot's config: ~/.cine-vault/config.json, or the old ~/.pelis-bot/config.json if the new one does not exist yet.
// Looked up on every read, so the move shows up without restarting. Null if there is none.
const botConfigFile = () => findBotConfig();
/** A file option may be a path or a function that finds it (the default). */
const resolveFile = (file) => (typeof file === 'function' ? file() : file);
const JELLYFIN_KEY_FILE = path.join(os.homedir(), '.lp-media-center', 'jellyfin.key');
const IMPORT_EVENT = 'downloadFolderImported';

class NotARequest extends Error {}

/** Si `folder` es la carpeta propia de un título directamente dentro de `root`, sin subir ni bajar de nivel. */
export function isTitleFolder(folder, root) {
  if (typeof folder !== 'string' || !folder || folder.includes('..')) return false;
  const clean = path.win32.normalize(folder).replace(/\\+$/, '');
  return path.win32.dirname(clean).toLowerCase() === root.toLowerCase() && path.win32.basename(clean) !== '';
}

/** Si `file` está dentro de `folder`. */
export function isInsideFolder(file, folder) {
  if (typeof file !== 'string' || typeof folder !== 'string' || file.includes('..')) return false;
  return path.win32.normalize(file).toLowerCase().startsWith(path.win32.normalize(folder).replace(/\\+$/, '').toLowerCase() + '\\');
}

/** El id que lista la interfaz: Seerr (número), Radarr o Sonarr ("radarr-12"), o algo que sigue en el buzón. */
export function parseRequestId(id) {
  let match;
  if ((match = /^(\d{1,9})$/.exec(id))) return { origin: 'seerr', seerrId: Number(match[1]) };
  if ((match = /^(radarr|sonarr)-(\d{1,9})$/.exec(id))) {
    return { origin: 'telegram', kind: match[1] === 'radarr' ? 'movie' : 'tv', arrId: Number(match[2]) };
  }
  // Lo que se está bajando (Downloads): se busca por tmdbId en Radarr o Sonarr, con la comprobación estricta.
  if ((match = /^cola-(movie|tv)-(\d{1,9})$/.exec(id))) return { origin: 'cola', kind: match[1], tmdbId: Number(match[2]) };
  if ((match = /^buzon-(movie|tv)-(\d{1,9})-(\d{1,9})$/.exec(id))) {
    return { origin: 'telegram', kind: match[1], mailboxId: Number(match[2]), tmdbId: Number(match[3]) };
  }
  return null;
}

export function createRequestRemover(
  config,
  {
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    mailboxConfigFile = botConfigFile,
    jellyfinKeyFile = JELLYFIN_KEY_FILE,
    roots = REQUEST_ROOTS,
    takenRetries = 3,
    features = () => resolveFeatures(null),
  } = {},
) {
  const confirmations = new Map();
  const isOn = (server) => features().enabled.servers[server];
  const OFF_NOTE = 'está apagado en Programas y funciones: no se puede revisar este pedido.';
  let busy = false;

  async function call(url, { method = 'GET', headers = {}, body } = {}) {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(config.httpTimeoutMs * 4),
      });
    } catch {
      throw new ProbeError('down', 'No responde');
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
    const text = await response.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      throw new ProbeError('error', 'Respondió algo que no se pudo leer');
    }
  }

  const arrKeys = {};
  async function arr(source, pathname, options = {}) {
    const service = config.services[source];
    arrKeys[source] ??= await readXmlApiKey(service.keyFile);
    return call(`${service.url}/api/v3${pathname}`, { ...options, headers: { 'X-Api-Key': arrKeys[source] } });
  }

  async function seerr(pathname, options = {}) {
    const service = config.services.seerr;
    const key = await readSeerrApiKey(service.keyFile);
    return call(`${service.url}/api/v1${pathname}`, { ...options, headers: { 'X-Api-Key': key } });
  }

  async function findMovie(ref) {
    if (ref.arrId) return arr('radarr', `/movie/${ref.arrId}`);
    if (!ref.tmdbId) return null;
    const list = await arr('radarr', `/movie?tmdbId=${ref.tmdbId}`);
    return (Array.isArray(list) ? list : []).find((movie) => movie.tmdbId === ref.tmdbId) ?? null;
  }

  async function findSeries(ref) {
    if (ref.arrId) return arr('sonarr', `/series/${ref.arrId}`);
    const all = await arr('sonarr', '/series');
    return (
      (Array.isArray(all) ? all : []).find(
        (series) => (ref.tvdbId && series.tvdbId === ref.tvdbId) || (ref.tmdbId && series.tmdbId === ref.tmdbId),
      ) ?? null
    );
  }

  /** Película de un pedido: qué torrents y qué carpeta se van. Null si no está en Radarr. */
  async function moviePart(ref, strict) {
    const movie = await findMovie(ref);
    if (!movie) return null;
    if (!movie.monitored || !isTitleFolder(movie.path, roots.movie)) {
      if (strict) throw new NotARequest(`${movie.title ?? 'Esta película'} no figura como pedido: está en la biblioteca. No se borra.`);
      return { skipped: `Radarr: ${movie.title ?? 'la película'} está en la biblioteca, no se toca.` };
    }
    const file = movie.hasFile ? movie.movieFile?.path ?? null : null;
    if (file && !isInsideFolder(file, movie.path)) throw new NotARequest('El archivo no está en la carpeta de la película. No se borra.');
    const queue = await arr('radarr', `/queue?movieIds=${movie.id}&pageSize=100`);
    const queueIds = (queue?.records ?? []).filter((record) => record.movieId === movie.id).map((record) => record.id);
    return { source: 'radarr', id: movie.id, title: movie.title, folder: movie.path, files: file ? [file] : [], queueIds, whole: true };
  }

  /** Serie de un pedido: la serie entera o solo los episodios que entraron por una descarga. */
  async function seriesPart(ref, strict) {
    const series = await findSeries(ref);
    if (!series) return null;
    if (!series.monitored || !isTitleFolder(series.path, roots.tv)) {
      if (strict) throw new NotARequest(`${series.title ?? 'Esta serie'} no figura como pedido: está en la biblioteca. No se borra.`);
      return { skipped: `Sonarr: ${series.title ?? 'la serie'} está en la biblioteca, no se toca.` };
    }
    const [episodes, files, history, queue] = await Promise.all([
      arr('sonarr', `/episode?seriesId=${series.id}`),
      arr('sonarr', `/episodefile?seriesId=${series.id}`),
      arr('sonarr', `/history/series?seriesId=${series.id}&eventType=${IMPORT_EVENT}`),
      arr('sonarr', `/queue?seriesIds=${series.id}&pageSize=200`),
    ]);
    const downloaded = new Set((Array.isArray(history) ? history : []).filter((event) => event.eventType === IMPORT_EVENT).map((event) => event.episodeId));
    const allEpisodes = Array.isArray(episodes) ? episodes : [];
    const allFiles = Array.isArray(files) ? files : [];
    const requestedFileIds = new Set(
      allEpisodes.filter((episode) => episode.hasFile && downloaded.has(episode.id)).map((episode) => episode.episodeFileId),
    );
    const whole = allFiles.every((file) => requestedFileIds.has(file.id));
    const doomed = allFiles.filter((file) => requestedFileIds.has(file.id));
    for (const file of doomed) {
      if (!isInsideFolder(file.path, series.path)) throw new NotARequest('Un archivo no está en la carpeta de la serie. No se borra.');
    }
    // Además de lo bajado, deja de buscar lo que falta: los episodios monitoreados sin archivo.
    const unmonitor = allEpisodes
      .filter((episode) => (episode.hasFile && requestedFileIds.has(episode.episodeFileId)) || (episode.monitored && !episode.hasFile))
      .map((episode) => episode.id);
    const queueIds = (queue?.records ?? []).filter((record) => record.seriesId === series.id).map((record) => record.id);
    return {
      source: 'sonarr',
      id: series.id,
      title: series.title,
      folder: series.path,
      files: doomed.map((file) => file.path),
      fileIds: doomed.map((file) => file.id),
      unmonitor,
      queueIds,
      whole,
      keptFiles: allFiles.length - doomed.length,
    };
  }

  function readMailbox() {
    try {
      const configFile = resolveFile(mailboxConfigFile);
      if (!configFile) return null;
      const { mailboxUrl, mailboxKey } = JSON.parse(readFileSync(configFile, 'utf8'));
      if (!isAllowedMailboxUrl(mailboxUrl) || typeof mailboxKey !== 'string' || !mailboxKey) return null;
      return { url: mailboxUrl.replace(/\/+$/, ''), key: mailboxKey };
    } catch {
      return null;
    }
  }

  /** Arma lo que se va a borrar, sin tocar nada. Falla con NotARequest si no se puede asegurar que es un pedido. */
  async function buildPlan(id) {
    const ref = parseRequestId(id);
    if (!ref) throw new NotARequest('Ese pedido no existe');
    const plan = { id, title: null, kind: ref.kind, mailbox: null, seerr: null, arr: null, notes: [], jellyfin: isOn('jellyfin') };
    if (ref.origin === 'seerr' && !isOn('seerr')) throw new NotARequest(`Seerr ${OFF_NOTE}`);
    if (ref.mailboxId && !isOn('bot')) throw new NotARequest(`El bot de Telegram ${OFF_NOTE}`);
    if (ref.origin === 'seerr') {
      const request = await seerr(`/request/${ref.seerrId}`);
      if (!request) throw new NotARequest('Ese pedido ya no está en Seerr');
      ref.kind = request.type === 'tv' ? 'tv' : 'movie';
      ref.tmdbId = request.media?.tmdbId ?? null;
      ref.tvdbId = request.media?.tvdbId ?? null;
      plan.kind = ref.kind;
      plan.seerr = { id: ref.seerrId };
    }
    if (ref.origin === 'cola' && isOn('seerr')) {
      // Si vino de Seerr, su pedido también se borra.
      const page = await seerr('/request?take=100&skip=0&filter=all&sort=added');
      const match = (page?.results ?? []).find(
        (request) => request.media?.tmdbId === ref.tmdbId && (request.type === 'tv' ? 'tv' : 'movie') === ref.kind,
      );
      if (match) plan.seerr = { id: match.id };
    }
    if (ref.mailboxId) plan.mailbox = { kind: ref.kind, id: ref.mailboxId, tmdbId: ref.tmdbId };
    // Lo que viene de Telegram o de la cola solo existe como pedido en Radarr o Sonarr: ahí la comprobación es estricta.
    const strict = (ref.origin === 'telegram' && !ref.mailboxId) || ref.origin === 'cola';
    const arrName = ref.kind === 'tv' ? 'Sonarr' : 'Radarr';
    if (!isOn(arrName.toLowerCase())) throw new NotARequest(`${arrName} ${OFF_NOTE}`);
    const part = ref.kind === 'tv' ? await seriesPart(ref, strict) : await moviePart(ref, strict);
    if (strict && !part) throw new NotARequest('Ya no está en Radarr ni en Sonarr');
    if (part?.skipped) plan.notes.push(part.skipped);
    else plan.arr = part;
    plan.title = plan.arr?.title ?? (ref.origin === 'seerr' ? `Pedido ${ref.seerrId} de Seerr` : 'Pedido del bot');
    if (ref.origin === 'seerr' && part === null) plan.notes.push('Todavía no llegó a Radarr ni a Sonarr.');
    return plan;
  }

  /** Lo que ve la usuaria antes de confirmar: cada paso y cada archivo, sin claves ni direcciones internas. */
  function describe(plan) {
    const steps = [];
    if (plan.mailbox) steps.push('Cancelar el pedido que espera en el buzón del bot');
    if (plan.seerr) steps.push('Borrar el pedido en Seerr');
    const a = plan.arr;
    if (a) {
      const program = a.source === 'radarr' ? 'Radarr' : 'Sonarr';
      if (a.queueIds.length) steps.push(`Sacar ${a.queueIds.length === 1 ? 'el torrent' : `${a.queueIds.length} torrents`} de qBittorrent, con lo que ya se bajó`);
      if (a.whole) steps.push(`Borrar ${a.source === 'radarr' ? 'la película' : 'la serie'} de ${program}, con su carpeta: ${a.folder}`);
      else {
        steps.push(`Borrar de ${program} ${a.files.length === 1 ? 'el episodio pedido' : `los ${a.files.length} episodios pedidos`} y dejar de buscar los que faltan`);
        steps.push(`Se conservan ${a.keptFiles === 1 ? '1 episodio que ya estaba' : `${a.keptFiles} episodios que ya estaban`} en la biblioteca`);
      }
      if (plan.jellyfin) steps.push('Pedirle a Jellyfin que revise la biblioteca');
    }
    return { title: plan.title, steps, files: plan.arr?.files ?? [], notes: plan.notes, deletesFiles: Boolean(plan.arr?.files.length) };
  }

  const fingerprint = (plan) => sha256(JSON.stringify(plan));

  async function cancelInMailbox(mailbox) {
    const box = readMailbox();
    if (!box) return { ok: false, message: 'No se encontró la configuración del buzón del bot en esta PC.' };
    const route = mailbox.kind === 'tv' ? `/api/series/requests/${mailbox.id}/cancel` : `/api/requests/${mailbox.id}/cancel`;
    let result;
    try {
      result = await call(`${box.url}${route}`, { method: 'POST', headers: { Authorization: `Bearer ${box.key}` }, body: {} });
    } catch {
      result = undefined;
    }
    if (!result || typeof result.cancelled !== 'boolean') {
      return { ok: false, unpublished: true, message: 'El buzón todavía no acepta cancelar: el pedido sigue esperando ahí.' };
    }
    if (result.cancelled) return { ok: true, message: 'Cancelado en el buzón del bot' };
    return { ok: true, taken: true, message: 'La PC ya lo había tomado del buzón' };
  }

  async function removeFromArr(a) {
    const program = a.source === 'radarr' ? 'Radarr' : 'Sonarr';
    const results = [];
    for (const queueId of a.queueIds) {
      await arr(a.source, `/queue/${queueId}?removeFromClient=true&blocklist=false`, { method: 'DELETE' });
    }
    if (a.queueIds.length) results.push({ ok: true, message: `Torrents sacados de qBittorrent: ${a.queueIds.length}` });
    if (a.whole) {
      const kind = a.source === 'radarr' ? 'movie' : 'series';
      await arr(a.source, `/${kind}/${a.id}?deleteFiles=true&addImportExclusion=false`, { method: 'DELETE' });
      results.push({ ok: true, message: `${a.title} borrada de ${program}, con su carpeta` });
    } else {
      for (const fileId of a.fileIds) await arr('sonarr', `/episodefile/${fileId}`, { method: 'DELETE' });
      if (a.unmonitor.length) await arr('sonarr', '/episode/monitor', { method: 'PUT', body: { episodeIds: a.unmonitor, monitored: false } });
      results.push({ ok: true, message: `Episodios pedidos borrados de ${program}: ${a.fileIds.length}` });
    }
    return results;
  }

  async function refreshJellyfin() {
    let key;
    try {
      key = readFileSync(jellyfinKeyFile, 'utf8').trim();
    } catch {
      key = '';
    }
    if (!key) return { ok: true, skipped: true, message: 'Jellyfin lo va a notar en su próxima revisión: falta una clave de Jellyfin para pedírselo ya.' };
    try {
      // Este Jellyfin no acepta X-Emby-Token ni api_key (EnableLegacyAuthorization=false): solo esta cabecera.
      await call(`${config.services.jellyfin.url}/Library/Refresh`, { method: 'POST', headers: { Authorization: `MediaBrowser Token="${key}"` } });
      return { ok: true, message: 'Jellyfin está revisando la biblioteca' };
    } catch (error) {
      return { ok: false, message: `Jellyfin no pudo revisar la biblioteca: ${error.message}` };
    }
  }

  /** Paso por paso. Si uno falla, se corta ahí y el resultado dice qué se hizo y qué no. */
  async function execute(plan) {
    const results = [];
    const step = async (failureLabel, run) => {
      try {
        await run();
        return true;
      } catch (error) {
        results.push({ ok: false, message: `${failureLabel}: ${error.message || 'falló'}. Lo anterior ya quedó hecho; lo que sigue, no.` });
        return false;
      }
    };
    let arrPart = plan.arr;
    if (plan.mailbox) {
      const result = await cancelInMailbox(plan.mailbox);
      results.push(result);
      if (result.unpublished && !arrPart) return results;
      // Si la PC ya lo tomó, puede estar llegando a Radarr o Sonarr: se vuelve a mirar unos segundos después.
      if (result.taken && !arrPart) {
        for (let attempt = 0; attempt < takenRetries && !arrPart; attempt++) {
          await sleep(5000);
          const ref = { kind: plan.kind, tmdbId: plan.mailbox.tmdbId };
          const part = plan.kind === 'tv' ? await seriesPart(ref, false) : await moviePart(ref, false);
          if (part?.skipped) results.push({ ok: true, message: part.skipped });
          if (part && !part.skipped) arrPart = part;
          if (part?.skipped) break;
        }
        if (!arrPart && !results.some((result) => result.message?.includes('no se toca'))) {
          results.push({ ok: false, message: 'La PC lo tomó pero todavía no aparece en Radarr ni en Sonarr. Probá borrarlo de nuevo en un rato.' });
        }
      }
    }
    if (plan.seerr) {
      const done = await step('No se pudo borrar el pedido en Seerr', () => seerr(`/request/${plan.seerr.id}`, { method: 'DELETE' }));
      if (!done) return results;
      results.push({ ok: true, message: 'Pedido borrado en Seerr' });
    }
    if (arrPart) {
      const program = arrPart.source === 'radarr' ? 'Radarr' : 'Sonarr';
      const done = await step(`No se pudo terminar en ${program}`, async () => results.push(...(await removeFromArr(arrPart))));
      if (!done) return results;
      if (plan.jellyfin) results.push(await refreshJellyfin());
    }
    return results;
  }

  return {
    /** Después de verificar la contraseña: qué se va a borrar y un código para confirmarlo, que vence en 3 minutos. */
    async plan(id) {
      try {
        const plan = await buildPlan(id);
        const token = randomBytes(24).toString('hex');
        for (const [key, entry] of confirmations) if (now() > entry.expires) confirmations.delete(key);
        confirmations.set(token, { id, fingerprint: fingerprint(plan), expires: now() + CONFIRM_MS });
        return [200, { token, plan: describe(plan) }];
      } catch (error) {
        if (error instanceof NotARequest) return [409, { error: error.message }];
        return [502, { error: `No se pudo revisar el pedido: ${error.message || 'falló una consulta'}` }];
      }
    },

    /** Borra, solo si nada cambió desde la confirmación. Devuelve el resultado de cada paso. */
    async remove(id, { token } = {}) {
      const entry = typeof token === 'string' ? confirmations.get(token) : null;
      if (!entry || entry.id !== id || now() > entry.expires) return [403, { error: 'La confirmación venció. Empezá de nuevo.' }];
      confirmations.delete(token);
      if (busy) return [409, { error: 'Ya se está borrando otro pedido' }];
      busy = true;
      try {
        const plan = await buildPlan(id);
        if (fingerprint(plan) !== entry.fingerprint) return [409, { error: 'Algo cambió desde que confirmaste. Revisalo de nuevo.' }];
        const results = await execute(plan);
        return [200, { ok: results.every((result) => result.ok), results }];
      } catch (error) {
        if (error instanceof NotARequest) return [409, { error: error.message }];
        return [502, { error: `Se cortó a mitad del borrado: ${error.message || 'falló una consulta'}. Revisá el pedido antes de reintentar.` }];
      } finally {
        busy = false;
      }
    },
  };
}

// --- Importar a mano una descarga trabada ---
// Radarr o Sonarr frenan la importación cuando no pueden confirmar que el archivo es lo pedido (por ejemplo, un nombre con
// dos años). Es lo mismo que su "Manual Import": se importa como el título para el que se pidió la descarga. No borra nada.

const BLOCKED_STATES = new Set(['importBlocked', 'importPending']);

export function createImporter(config, { fetchImpl = fetch } = {}) {
  let busy = false;

  async function arr(source, pathname, { method = 'GET', body } = {}) {
    const service = config.services[source];
    const key = await readXmlApiKey(service.keyFile);
    let response;
    try {
      response = await fetchImpl(`${service.url}/api/v3${pathname}`, {
        method,
        redirect: 'manual',
        headers: body ? { 'X-Api-Key': key, 'Content-Type': 'application/json' } : { 'X-Api-Key': key },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(config.httpTimeoutMs * 5),
      });
    } catch {
      throw new ProbeError('down', 'No responde');
    }
    if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
    return response.json();
  }

  /** La descarga trabada y los archivos que Radarr o Sonarr proponen importar. */
  async function inspect(source, downloadId) {
    const program = source === 'radarr' ? 'Radarr' : 'Sonarr';
    const queue = await arr(source, `/queue?pageSize=200&include${source === 'radarr' ? 'Movie' : 'Series'}=true`);
    const record = (queue?.records ?? []).find((item) => item.downloadId === downloadId);
    if (!record) throw new NotARequest(`Ya no está en la cola de ${program}.`);
    if (!BLOCKED_STATES.has(record.trackedDownloadState)) throw new NotARequest('Esa descarga no está esperando una importación manual.');
    const target = source === 'radarr' ? record.movie : record.series;
    const targetId = source === 'radarr' ? record.movieId : record.seriesId;
    if (!target || !targetId) throw new NotARequest(`${program} no sabe para qué título era esta descarga.`);
    const scope = source === 'radarr' ? `movieId=${targetId}` : `seriesId=${targetId}`;
    const candidates = await arr(source, `/manualimport?downloadId=${encodeURIComponent(downloadId)}&${scope}&filterExistingFiles=true`);
    const files = (Array.isArray(candidates) ? candidates : []).filter(
      (file) => file.path && !(file.rejections ?? []).some((rejection) => /sample/i.test(rejection.reason ?? '')),
    );
    if (!files.length) throw new NotARequest(`${program} no encontró archivos para importar. Hacelo desde ${program}.`);
    if (source === 'sonarr' && files.some((file) => !file.episodes?.length)) {
      throw new NotARequest('Sonarr no sabe a qué episodio corresponde algún archivo. Hacelo desde Sonarr, en Manual Import.');
    }
    const title = target.year ? `${target.title} (${target.year})` : target.title;
    return { source, program, record, targetId, title, files };
  }

  return {
    async plan(source, downloadId) {
      try {
        const { program, title, record, files } = await inspect(source, downloadId);
        return [200, {
          program,
          title,
          release: record.title ?? null,
          files: files.map((file) => ({ name: file.relativePath ?? file.name ?? path.win32.basename(file.path), size: file.size ?? null })),
          reasons: [...new Set((record.statusMessages ?? []).flatMap((message) => message.messages ?? []))],
        }];
      } catch (error) {
        return [error instanceof NotARequest ? 409 : 502, { error: error.message || 'No se pudo revisar' }];
      }
    },

    async run(source, downloadId) {
      if (busy) return [409, { error: 'Ya hay una importación en curso' }];
      busy = true;
      try {
        const { program, title, targetId, files } = await inspect(source, downloadId);
        const common = (file) => ({ path: file.path, quality: file.quality, languages: file.languages, releaseGroup: file.releaseGroup, downloadId });
        const list = files.map((file) =>
          source === 'radarr'
            ? { ...common(file), movieId: targetId }
            : { ...common(file), seriesId: targetId, episodeIds: file.episodes.map((episode) => episode.id) },
        );
        await arr(source, '/command', { method: 'POST', body: { name: 'ManualImport', importMode: 'auto', files: list } });
        return [200, { ok: true, message: `${program} está importando ${title}. En un momento pasa a la biblioteca.` }];
      } catch (error) {
        return [error instanceof NotARequest ? 409 : 502, { error: error.message || 'No se pudo importar' }];
      } finally {
        busy = false;
      }
    },
  };
}

// --- Fix Radarr's or Sonarr's "cannot see the download folder" notice (pedido de la usuaria el 2026-12-06) ---
// In order, stopping as soon as the notice is gone:
//   a. ask the program to check its health again (it can be a passing notice right after starting or updating);
//   b. if the folder qBittorrent uses for that client's category is missing, create it, only inside qBittorrent's
//      download folder;
//   c. only from this PC, with the administrator password and Windows' UAC: give the service's account Modify on that
//      folder alone, then check again.
// Never inside the library (F:\Movies, F:\Series, or a root folder of Radarr or Sonarr), never a remote, network or
// mapped path: those are explained and nothing is touched.

const LIBRARY_ROOTS = ['F:\\Movies', 'F:\\Series'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const WELL_KNOWN_ACCOUNTS = new Map([
  ['nt authority\\localservice', '*S-1-5-19'],
  ['localservice', '*S-1-5-19'],
  ['nt authority\\networkservice', '*S-1-5-20'],
  ['networkservice', '*S-1-5-20'],
]);
// What may go inside the elevated command: no quotes, no PowerShell specials, no line breaks.
const SAFE_FOLDER = /^[A-Za-z]:\\[^"'`$%;&|<>\r\n\t*?]*$/;
const SAFE_ACCOUNT = /^[A-Za-z0-9 ._\\@-]{1,104}$/;

/** Inside (or equal to) `root`, both Windows paths. */
function isWithin(folder, root) {
  const relative = path.win32.relative(path.win32.resolve(root), path.win32.resolve(folder));
  return relative === '' || (!relative.startsWith('..') && !path.win32.isAbsolute(relative));
}

/** The account as icacls takes it, or null if it is LocalSystem (it can already see everything) or looks wrong. */
export function serviceAccountForAcl(startName) {
  const name = String(startName ?? '').trim();
  const lower = name.toLowerCase();
  if (!name || lower === 'localsystem' || lower === 'nt authority\\system') return null;
  if (WELL_KNOWN_ACCOUNTS.has(lower)) return WELL_KNOWN_ACCOUNTS.get(lower);
  return SAFE_ACCOUNT.test(name) ? name.replace(/^\.\\/, '') : null;
}

/** The PowerShell that runs icacls elevated (UAC) and says how it went: "exit:<code>" or "cancelled". */
export function grantModifyScript(folder, account) {
  if (!SAFE_FOLDER.test(folder) || !SAFE_ACCOUNT.test(account.replace(/^\*/, ''))) throw new Error('Ruta o cuenta inválida');
  const args = `"${folder.replace(/\\+$/, '')}" /grant "${account}:(OI)(CI)M"`;
  return (
    "try { $p = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\\icacls.exe') " +
    `-ArgumentList '${args}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; Write-Output ('exit:' + $p.ExitCode) } ` +
    "catch { Write-Output 'cancelled' }"
  );
}

export function createFolderFixer(
  config,
  { fetchImpl = fetch, run = runCommand, exists = existsSync, mkdir = (folder) => mkdirSync(folder, { recursive: true }), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), checkWaitMs = 30000, pollMs = 1000, libraryRoots = LIBRARY_ROOTS } = {},
) {
  const busy = new Set();

  async function call(url, { method = 'GET', headers = {}, body, what }) {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(config.httpTimeoutMs * 3),
      });
    } catch {
      throw new ProbeError('down', `${what} no responde`);
    }
    return response;
  }

  async function arr(id, pathname, options = {}) {
    const service = config.services[id];
    const key = await readXmlApiKey(service.keyFile);
    const name = FOLDER_FIX_PROGRAMS[id];
    const response = await call(`${service.url}/api/v3${pathname}`, { ...options, headers: { 'X-Api-Key': key }, what: name });
    if (!response.ok) throw new ProbeError('error', `${name} respondió HTTP ${response.status}`);
    return response.json();
  }

  async function qbittorrent(pathname) {
    const response = await call(`${config.services.qbittorrent.url}/api/v2${pathname}`, { what: 'qBittorrent' });
    if (response.status === 403) throw new ProbeError('error', QBITTORRENT_NEEDS_BYPASS);
    if (!response.ok) throw new ProbeError('error', `qBittorrent respondió HTTP ${response.status}`);
    return response.json();
  }

  /** The notice as Radarr or Sonarr report it now, or null if it is gone. */
  async function currentNotice(id) {
    const health = await arr(id, '/health');
    return (Array.isArray(health) ? health : []).find((item) => item?.source === DOWNLOAD_FOLDER_SOURCE) ?? null;
  }

  /** a. CheckHealth and wait for it to finish, then read the health again. */
  async function recheck(id) {
    const command = await arr(id, '/command', { method: 'POST', body: { name: 'CheckHealth' } });
    const deadline = Date.now() + checkWaitMs;
    while (command?.id !== undefined && Date.now() < deadline) {
      await sleep(pollMs);
      let state;
      try {
        state = await arr(id, `/command/${command.id}`);
      } catch {
        continue;
      }
      if (['completed', 'failed', 'aborted', 'cancelled'].includes(state?.status)) break;
    }
    return currentNotice(id);
  }

  /**
   * The local folder qBittorrent uses for this program's client, checked against every rule. Answers
   * { folder, root } or { stop: <why nothing is touched> }.
   */
  async function targetFolder(id, notice) {
    const name = FOLDER_FIX_PROGRAMS[id];
    const categoryField = id === 'radarr' ? 'movieCategory' : 'tvCategory';
    const clients = (await arr(id, '/downloadclient')).filter((client) => client?.enable !== false && client?.implementation === 'QBittorrent');
    if (!clients.length) return { stop: `${name} no tiene a qBittorrent como cliente de descargas: no sé qué carpeta revisar.` };
    const fieldOf = (client, fieldName) => client.fields?.find((item) => item?.name === fieldName)?.value;
    const remote = clients.filter((client) => !LOCAL_HOSTS.has(String(fieldOf(client, 'host') ?? '').toLowerCase()));
    if (remote.length === clients.length) {
      return { stop: `qBittorrent está en otra computadora para ${name}: la carpeta es de esa máquina y desde acá no se toca. Revisá ahí sus permisos o el mapeo de rutas en ${name}.` };
    }
    const mappings = await arr(id, '/remotepathmapping').catch(() => []);
    if (Array.isArray(mappings) && mappings.length) {
      return { stop: `${name} tiene mapeos de rutas remotas (Settings → Download Clients → Remote Path Mappings): la carpeta puede estar mapeada y no la toco. Revisá ese mapeo.` };
    }
    const preferences = await qbittorrent('/app/preferences');
    const root = typeof preferences?.save_path === 'string' ? preferences.save_path.trim() : '';
    if (!/^[A-Za-z]:[\\/]/.test(root)) return { stop: 'La carpeta de descargas de qBittorrent no es una carpeta de esta PC (es de red o remota): no toco nada.' };
    const categories = await qbittorrent('/torrents/categories').catch(() => ({}));
    const candidates = clients
      .filter((client) => !remote.includes(client))
      .map((client) => {
        const category = String(fieldOf(client, categoryField) ?? '').trim();
        if (!category) return path.win32.resolve(root);
        const own = typeof categories?.[category]?.savePath === 'string' ? categories[category].savePath.trim() : '';
        return path.win32.resolve(root, own || category);
      });
    // With more than one qBittorrent client, the one whose folder the notice names (only the path, not the wording).
    const message = String(notice?.message ?? '').toLowerCase();
    const named = [...new Set(candidates)].filter((folder) => message.includes(folder.toLowerCase()));
    const unique = [...new Set(candidates)];
    const folder = named.length === 1 ? named[0] : unique.length === 1 ? unique[0] : null;
    if (!folder) return { stop: `${name} tiene varios clientes de qBittorrent y no sé cuál es el del aviso: no toco nada.` };
    if (!/^[A-Za-z]:\\/.test(folder)) return { stop: `La carpeta ${folder} es de red o remota: no toco nada.` };
    if (!exists(folder.slice(0, 3))) return { stop: `La carpeta ${folder} está en una unidad que no existe en esta PC (puede ser de red o mapeada): no toco nada.` };
    if (!isWithin(folder, root)) return { stop: `La carpeta ${folder} queda fuera de la carpeta de descargas de qBittorrent (${path.win32.resolve(root)}): no toco nada.` };
    const roots = await arr(id, '/rootfolder').catch(() => []);
    const library = [...libraryRoots, ...(Array.isArray(roots) ? roots.map((item) => item?.path).filter((item) => typeof item === 'string') : [])];
    if (library.some((libraryRoot) => isWithin(folder, libraryRoot) || isWithin(libraryRoot, folder))) {
      return { stop: `La carpeta ${folder} toca la biblioteca: no se cambia nada ahí.` };
    }
    if (!SAFE_FOLDER.test(folder)) return { stop: `La carpeta ${folder} tiene caracteres raros: no la toco. Revisala a mano.` };
    return { folder, root: path.win32.resolve(root) };
  }

  /** The account the Windows service runs as, ready for icacls, or { stop }. */
  async function serviceAccount(id) {
    const name = FOLDER_FIX_PROGRAMS[id];
    let list;
    try {
      list = await powerShellList(
        run,
        `Get-CimInstance Win32_Service -Filter 'Name=''${name}''' | Select-Object StartName | ConvertTo-Json -Compress`,
        { timeoutMs: config.commandTimeoutMs },
      );
    } catch {
      return { stop: `No pude leer con qué cuenta corre el servicio ${name}.` };
    }
    const startName = list[0]?.StartName ?? null;
    if (!startName) return { stop: `No encontré el servicio ${name} en Windows.` };
    const account = serviceAccountForAcl(startName);
    if (!account) {
      return { stop: `El servicio ${name} corre como ${startName}, que ya puede ver todas las carpetas: un permiso no lo arregla. Revisá la carpeta y la configuración de qBittorrent.` };
    }
    return { account, accountName: startName };
  }

  async function guarded(id, work) {
    const name = FOLDER_FIX_PROGRAMS[id];
    if (!name) return [404, { error: 'No existe' }];
    if (busy.has(id)) return [409, { error: `Ya estoy revisando ${name}` }];
    busy.add(id);
    try {
      return await work(name);
    } catch (error) {
      return [502, { error: error.message || 'No se pudo' }];
    } finally {
      busy.delete(id);
    }
  }

  const fixed = (message, done) => [200, { ok: true, fixed: true, message, done }];

  return {
    /** a and b, from any device. If it is still there, says what c would do (and that it is only from the PC). */
    check(id) {
      return guarded(id, async (name) => {
        const done = [];
        let notice = await recheck(id);
        done.push(`Le pedí a ${name} que revise de nuevo.`);
        if (!notice) return fixed(`Listo, era pasajero: ${name} ya ve la carpeta de descargas.`, done);
        const target = await targetFolder(id, notice);
        if (target.stop) return [200, { ok: false, fixed: false, canGrant: false, message: target.stop, done }];
        if (!exists(target.folder)) {
          try {
            mkdir(target.folder);
          } catch {
            return [200, { ok: false, fixed: false, canGrant: false, message: `Faltaba la carpeta ${target.folder} y no la pude crear.`, done }];
          }
          done.push(`Faltaba la carpeta ${target.folder}: la creé.`);
          notice = await recheck(id);
          if (!notice) return fixed(`Listo: faltaba la carpeta ${target.folder} y ya la creé.`, done);
        } else {
          done.push(`La carpeta ${target.folder} existe.`);
        }
        const service = await serviceAccount(id);
        if (service.stop) return [200, { ok: false, fixed: false, canGrant: false, message: service.stop, done }];
        return [
          200,
          {
            ok: false,
            fixed: false,
            canGrant: true,
            folder: target.folder,
            account: service.accountName,
            message: `Sigue el aviso. Falta darle permiso de Modificar a ${service.accountName} (la cuenta del servicio ${name}) sobre ${target.folder}. Windows pide permiso de administrador, así que se hace desde la app de la PC.`,
            done,
          },
        ];
      });
    },

    /** c, only from this PC (checked in createApp, with the administrator password). Recomputes everything. */
    grant(id) {
      return guarded(id, async (name) => {
        const done = [];
        const notice = await recheck(id);
        if (!notice) return fixed(`Listo, era pasajero: ${name} ya ve la carpeta de descargas.`, done);
        const target = await targetFolder(id, notice);
        if (target.stop) return [409, { error: target.stop }];
        if (!exists(target.folder)) return [409, { error: `La carpeta ${target.folder} no existe: tocá "Solucionar" de nuevo para crearla.` }];
        const service = await serviceAccount(id);
        if (service.stop) return [409, { error: service.stop }];
        let output;
        try {
          output = await runPowerShell(run, grantModifyScript(target.folder, service.account), { timeoutMs: 180000 });
        } catch {
          return [502, { error: 'Windows no pudo pedir el permiso de administrador.' }];
        }
        const result = String(output ?? '').trim();
        if (result.includes('cancelled')) return [409, { error: 'Se canceló el permiso de administrador: no se cambió nada.' }];
        if (!/exit:0\b/.test(result)) return [502, { error: `Windows no pudo cambiar el permiso de ${target.folder}.` }];
        done.push(`Le di permiso de Modificar a ${service.accountName} sobre ${target.folder}.`);
        if (!(await recheck(id))) return fixed(`Listo: ${name} ya ve la carpeta de descargas.`, done);
        return [
          200,
          {
            ok: false,
            fixed: false,
            canGrant: false,
            message: `Le di el permiso, pero ${name} todavía no ve la carpeta. Probá reiniciarlo desde su tarjeta; si sigue, revisá la carpeta en qBittorrent.`,
            done,
          },
        ];
      });
    },
  };
}

// --- Jellyfin: acceso rápido, dispositivos, quién está mirando y actividad ---
// Necesita una clave de API de Jellyfin (Panel → Claves de API) en ~/.lp-media-center/jellyfin.key. Es de administrador:
// solo viaja en cabeceras hacia 127.0.0.1 y nunca sale en una respuesta ni en un registro. Autorizar un código de acceso
// rápido y desconectar un dispositivo piden además la contraseña del panel (en createApp).

const JELLYFIN_CLIENT = 'LP Cine Vault';
const QUICK_CODE = /^\d{6}$/;
const JELLYFIN_ID = /^[a-f0-9]{32}$/i;

export function createJellyfin(config, { fetchImpl = fetch, keyFile = JELLYFIN_KEY_FILE } = {}) {
  // Read on each call: the port may change in the bot's config while the backend runs.
  const base = () => config.services.jellyfin.url;

  function readKey() {
    try {
      return readFileSync(keyFile, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  async function call(pathname, { method = 'GET', key = readKey() } = {}) {
    if (!key) throw new ProbeError('error', 'Falta la clave de Jellyfin');
    let response;
    try {
      response = await fetchImpl(`${base()}${pathname}`, {
        method,
        redirect: 'manual',
        headers: { Authorization: `MediaBrowser Token="${key}"` },
        signal: AbortSignal.timeout(config.httpTimeoutMs * 2),
      });
    } catch {
      throw new ProbeError('down', 'Jellyfin no responde');
    }
    if (response.status === 401 || response.status === 403) throw new ProbeError('error', 'Jellyfin rechazó la clave');
    if (!response.ok) throw new ProbeError('error', `Jellyfin respondió HTTP ${response.status}`);
    const text = await response.text();
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  }

  // El dispositivo que usara esta app, si Jellyfin lo registrara: nunca se ofrece desconectarlo.
  const isOwnDevice = (device) => device.AppName === JELLYFIN_CLIENT;

  function playing(session, users) {
    const item = session.NowPlayingItem;
    const title = item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.ProductionYear ? `${item.Name} (${item.ProductionYear})` : item.Name;
    const total = item.RunTimeTicks ?? 0;
    const position = session.PlayState?.PositionTicks ?? 0;
    return {
      user: session.UserName ?? users.get(session.UserId) ?? null,
      device: session.DeviceName ?? null,
      app: session.Client ?? null,
      title: title ?? 'Sin título',
      progress: total > 0 ? Math.min(1, position / total) : null,
      paused: Boolean(session.PlayState?.IsPaused),
    };
  }

  return {
    hasKey: () => Boolean(readKey()),

    /** Todo lo que muestra la sección, en una consulta. Sin clave: { configured: false }. */
    async overview() {
      if (!readKey()) return [200, { configured: false }];
      try {
        const [quick, usersList, devices, sessions, activity] = await Promise.all([
          call('/QuickConnect/Enabled').catch(() => null),
          call('/Users'),
          call('/Devices'),
          call('/Sessions?activeWithinSeconds=960'),
          call('/System/ActivityLog/Entries?limit=30'),
        ]);
        const users = new Map((Array.isArray(usersList) ? usersList : []).map((user) => [user.Id, user.Name]));
        return [200, {
          configured: true,
          quickConnect: quick === true,
          users: [...users].map(([id, name]) => ({ id, name })),
          devices: (devices?.Items ?? []).map((device) => ({
            id: device.Id,
            name: device.Name ?? 'Sin nombre',
            app: [device.AppName, device.AppVersion].filter(Boolean).join(' ') || null,
            user: device.LastUserName ?? users.get(device.LastUserId) ?? null,
            lastActivity: device.DateLastActivity ?? null,
            own: isOwnDevice(device),
          })).sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity))),
          playing: (Array.isArray(sessions) ? sessions : []).filter((session) => session.NowPlayingItem).map((session) => playing(session, users)),
          activity: (activity?.Items ?? []).map((entry) => ({
            date: entry.Date ?? null,
            text: entry.Name ?? '',
            detail: entry.ShortOverview ?? null,
            user: users.get(entry.UserId) ?? null,
            severity: entry.Severity ?? null,
          })),
        }];
      } catch (error) {
        return [200, { configured: true, error: error.message }];
      }
    },

    /** Autoriza el código que muestra la tele para un usuario de Jellyfin. */
    async authorize({ code, userId } = {}) {
      const clean = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
      if (!QUICK_CODE.test(clean)) return [400, { error: 'El código tiene 6 números' }];
      if (typeof userId !== 'string' || !JELLYFIN_ID.test(userId)) return [400, { error: 'Elegí un usuario' }];
      try {
        const users = await call('/Users');
        const user = (Array.isArray(users) ? users : []).find((candidate) => candidate.Id === userId);
        if (!user) return [400, { error: 'Ese usuario no existe en Jellyfin' }];
        const ok = await call(`/QuickConnect/Authorize?code=${clean}&userId=${userId}`, { method: 'POST' });
        if (ok !== true) return [409, { error: 'Jellyfin no aceptó el código. Fijate que no haya vencido.' }];
        return [200, { ok: true, message: `Listo: el dispositivo entró como ${user.Name}.` }];
      } catch (error) {
        const expired = /HTTP 404/.test(error.message);
        return [expired ? 409 : 502, { error: expired ? 'Ese código no existe o ya venció.' : error.message }];
      }
    },

    /** Cierra la sesión de un dispositivo en Jellyfin. Nunca el de esta app. */
    async removeDevice(id) {
      if (!JELLYFIN_ID.test(id)) return [404, { error: 'No existe' }];
      try {
        const devices = await call('/Devices');
        const device = (devices?.Items ?? []).find((candidate) => candidate.Id === id);
        if (!device) return [404, { error: 'Ese dispositivo ya no está' }];
        if (isOwnDevice(device)) return [409, { error: 'Es el que usa esta app: no se desconecta.' }];
        await call(`/Devices?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
        return [200, { ok: true, message: `${device.Name ?? 'El dispositivo'} quedó desconectado. Para volver, tiene que iniciar sesión.` }];
      } catch (error) {
        return [502, { error: error.message }];
      }
    },

    /** Guarda la clave solo si Jellyfin la acepta como de administrador. Nunca la devuelve. */
    async saveKey({ key } = {}) {
      const clean = typeof key === 'string' ? key.trim() : '';
      if (!/^[A-Za-z0-9]{16,128}$/.test(clean)) return [400, { error: 'Eso no parece una clave de API de Jellyfin' }];
      try {
        await call('/Devices', { key: clean });
      } catch (error) {
        return [400, { error: error.message === 'Jellyfin rechazó la clave' ? 'Jellyfin no aceptó esa clave' : error.message }];
      }
      mkdirSync(path.dirname(keyFile), { recursive: true });
      writeFileSync(keyFile, clean + '\n', { mode: 0o600 });
      return [200, { ok: true }];
    },
  };
}

// --- Library: lo que ya llegó a Radarr y Sonarr ---
// Pedido de la usuaria el 2026-11-18: ver y administrar lo que ya se bajó, que desaparece de Downloads y de Requests al
// importarse. Solo lee. "Recientes" son los `downloadFolderImported` de los últimos 30 días cuyo archivo sigue en el disco;
// "Biblioteca" es todo lo que Radarr y Sonarr tienen con archivo. Son cientos de títulos, así que no se leen en cada
// /api/status: se arma una foto que dura 5 minutos (se puede pedir de nuevo, como mucho cada 30 s) y se descarta al borrar
// un pedido. Si algo es un pedido (y se puede borrar) se decide con la misma regla que createRequestRemover, que de todos
// modos lo vuelve a comprobar al borrar: acá solo sirve para mostrar u ocultar la papelera.

const LIBRARY_TTL_MS = 5 * 60 * 1000;
const LIBRARY_MIN_REFRESH_MS = 30 * 1000;
const RECENT_DAYS = 30;
const ALL_TIME = '2000-01-01T00:00:00Z';
const TMDB_IMAGE = /^https:\/\/image\.tmdb\.org\/t\/p\/[^/]+(\/[\w.-]+)$/;
const MAX_DETAIL_FILES = 300;

const localDay = (iso) => {
  const date = new Date(iso);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const languageNames = (languages) => [...new Set((languages ?? []).map((language) => language?.name).filter((name) => name && name !== 'Unknown'))];
const codeList = (text) => [...new Set(String(text ?? '').split(/[/,]/).map((code) => code.trim().toLowerCase()).filter(Boolean))];
const qualityName = (file) => file?.quality?.quality?.name ?? null;
const lowerPath = (value) => (typeof value === 'string' ? path.win32.normalize(value).replace(/\\+$/, '').toLowerCase() : '');

function mostCommon(values) {
  const counts = new Map();
  for (const value of values) if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Corre `task` sobre cada elemento, de a `limit` por vez. */
async function inBatches(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createLibrary(
  config,
  {
    fetchImpl = fetch,
    now = Date.now,
    jellyfinKeyFile = JELLYFIN_KEY_FILE,
    roots = REQUEST_ROOTS,
    ttlMs = LIBRARY_TTL_MS,
    minRefreshMs = LIBRARY_MIN_REFRESH_MS,
    recentDays = RECENT_DAYS,
    features = () => resolveFeatures(null),
  } = {},
) {
  const isOn = (server) => features().enabled.servers[server];
  // A program that is off is not read: its part comes back empty, as if it had nothing.
  const ifOn = (server, read) => (isOn(server) ? read() : Promise.resolve(null));
  let cache = null;
  let cachedAt = -Infinity;
  let inFlight = null;

  async function call(url, headers) {
    let response;
    try {
      response = await fetchImpl(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(config.httpTimeoutMs * 5) });
    } catch {
      throw new ProbeError('down', 'No responde');
    }
    if (response.status === 404) return null;
    if (response.status === 401 || response.status === 403) throw new ProbeError('error', 'Rechazó la clave');
    if (!response.ok) throw new ProbeError('error', `Respondió HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new ProbeError('error', 'Respondió algo que no se pudo leer');
    }
  }

  async function arr(source, pathname) {
    const service = config.services[source];
    return call(`${service.url}/api/v3${pathname}`, { 'X-Api-Key': await readXmlApiKey(service.keyFile) });
  }

  async function bazarr(pathname) {
    const service = config.services.bazarr;
    return call(`${service.url}${pathname}`, { 'X-API-KEY': await readBazarrApiKey(service.keyFile) });
  }

  function jellyfinKey() {
    try {
      return readFileSync(jellyfinKeyFile, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  const list = (value) => (Array.isArray(value) ? value : []);

  /** Todas las películas y series de Jellyfin, para abrir cada título ahí. Sin clave o sin respuesta: nada. */
  async function readJellyfin() {
    const key = jellyfinKey();
    if (!key) return null;
    const body = await call(
      `${config.services.jellyfin.url}/Items?Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds,Path&EnableImages=false&EnableUserData=false`,
      { Authorization: `MediaBrowser Token="${key}"` },
    );
    const items = list(body?.Items);
    const index = { serverId: items.find((item) => item.ServerId)?.ServerId ?? null, byPath: new Map(), byProvider: new Map() };
    for (const item of items) {
      if (typeof item.Id !== 'string' || !/^[a-f0-9]{32}$/i.test(item.Id)) continue;
      const kind = item.Type === 'Series' ? 'tv' : item.Type === 'Movie' ? 'movie' : null;
      if (!kind) continue;
      // Una película es un archivo: se busca por su carpeta, que es la que conoce Radarr. Una serie ya es una carpeta.
      const folder = kind === 'movie' ? lowerPath(path.win32.dirname(item.Path ?? '')) : lowerPath(item.Path);
      if (folder) index.byPath.set(`${kind}|${folder}`, item.Id);
      for (const provider of ['Tmdb', 'Tvdb']) {
        const value = item.ProviderIds?.[provider];
        if (value && !index.byProvider.has(`${kind}|${provider}|${value}`)) index.byProvider.set(`${kind}|${provider}|${value}`, item.Id);
      }
    }
    return index;
  }

  function jellyfinIdOf(index, kind, title) {
    if (!index) return null;
    return (
      index.byPath.get(`${kind}|${lowerPath(title.path)}`) ??
      (title.tmdbId ? index.byProvider.get(`${kind}|Tmdb|${title.tmdbId}`) : null) ??
      (kind === 'tv' && title.tvdbId ? index.byProvider.get(`tv|Tvdb|${title.tvdbId}`) : null) ??
      null
    );
  }

  async function readSeerr() {
    const service = config.services.seerr;
    const key = await readSeerrApiKey(service.keyFile);
    const page = await call(`${service.url}/api/v1/request?take=1000&skip=0&filter=all&sort=added`, { 'X-Api-Key': key });
    const keys = new Set();
    for (const request of list(page?.results)) {
      const kind = request.type === 'tv' ? 'tv' : 'movie';
      if (request.media?.tmdbId) keys.add(`${kind}-${request.media.tmdbId}`);
      if (kind === 'tv' && request.media?.tvdbId) keys.add(`tvdb-${request.media.tvdbId}`);
    }
    return keys;
  }

  async function readSonarr() {
    const [series, history] = await Promise.all([
      arr('sonarr', '/series'),
      arr('sonarr', `/history/since?date=${encodeURIComponent(ALL_TIME)}&eventType=${IMPORT_EVENT}&includeEpisode=true`),
    ]);
    const withFiles = list(series).filter((show) => (show.statistics?.episodeFileCount ?? 0) > 0);
    const files = await inBatches(withFiles, 4, (show) => arr('sonarr', `/episodefile?seriesId=${show.id}`));
    const filesBySeries = new Map();
    withFiles.forEach((show, index) => {
      if (files[index].ok) filesBySeries.set(show.id, list(files[index].value).filter((file) => file.seriesId === show.id || file.seriesId === undefined));
    });
    return { series: withFiles, filesBySeries, history: list(history).filter((event) => event.eventType === IMPORT_EVENT), missingFiles: files.some((result) => !result.ok) };
  }

  async function readRadarr(since) {
    const [movies, history] = await Promise.all([
      arr('radarr', '/movie'),
      arr('radarr', `/history/since?date=${encodeURIComponent(since)}&eventType=${IMPORT_EVENT}`),
    ]);
    return { movies: list(movies).filter((movie) => movie.hasFile && movie.movieFile), history: list(history).filter((event) => event.eventType === IMPORT_EVENT) };
  }

  /** Origen y papelera. Lo que no es pedido según la regla del borrado sale como "sin pedido" y no se puede borrar. */
  function requestInfo(kind, title, isRequest, seerrKeys) {
    if (!isRequest) return { origin: 'none', deletable: false, deleteId: null };
    const inSeerr =
      seerrKeys?.has(`${kind}-${title.tmdbId}`) || (kind === 'tv' && title.tvdbId && seerrKeys?.has(`tvdb-${title.tvdbId}`));
    // El mismo id que usa Downloads: busca por tmdbId, borra también el pedido de Seerr si lo hay y la comprobación es estricta.
    const deleteId = title.tmdbId ? `cola-${kind}-${title.tmdbId}` : `${kind === 'movie' ? 'radarr' : 'sonarr'}-${title.id}`;
    return { origin: inSeerr ? 'seerr' : 'telegram', deletable: true, deleteId };
  }

  function movieEntry(movie, seerrKeys, jellyfin) {
    const file = movie.movieFile;
    const posterPath = TMDB_IMAGE.exec(list(movie.images).find((image) => image.coverType === 'poster')?.remoteUrl ?? '')?.[1] ?? null;
    const isRequest = Boolean(movie.monitored) && isTitleFolder(movie.path, roots.movie) && isInsideFolder(file.path, movie.path);
    return {
      key: `movie-${movie.id}`,
      kind: 'movie',
      id: movie.id,
      tmdbId: movie.tmdbId ?? null,
      title: movie.title ?? 'Sin título',
      year: movie.year > 0 ? String(movie.year) : null,
      posterPath,
      addedAt: toIso(file.dateAdded) ?? toIso(movie.added),
      sizeBytes: file.size ?? movie.sizeOnDisk ?? null,
      quality: qualityName(file),
      languages: languageNames(file.languages),
      ...requestInfo('movie', movie, isRequest, seerrKeys),
      jellyfinId: jellyfinIdOf(jellyfin, 'movie', movie),
    };
  }

  function seriesEntry(show, files, importedFileIds, seerrKeys, jellyfin) {
    const known = files ?? [];
    const imported = files ? known.some((file) => importedFileIds.has(file.id)) : importedFileIds.size > 0;
    const isRequest = Boolean(show.monitored) && isTitleFolder(show.path, roots.tv) && imported;
    const dates = known.map((file) => toIso(file.dateAdded)).filter(Boolean).sort();
    return {
      key: `tv-${show.id}`,
      kind: 'tv',
      id: show.id,
      tmdbId: show.tmdbId || null,
      tvdbId: show.tvdbId || null,
      title: show.title ?? 'Sin título',
      year: show.year > 0 ? String(show.year) : null,
      posterPath: null,
      addedAt: dates.at(-1) ?? toIso(show.added),
      sizeBytes: show.statistics?.sizeOnDisk ?? known.reduce((sum, file) => sum + (file.size ?? 0), 0),
      episodes: show.statistics?.episodeFileCount ?? known.length,
      seasons: [...new Set(known.map((file) => file.seasonNumber).filter(Number.isInteger))].sort((a, b) => a - b),
      quality: mostCommon(known.map(qualityName)),
      languages: [...new Set(known.flatMap((file) => languageNames(file.languages)))],
      ...requestInfo('tv', show, isRequest, seerrKeys),
      jellyfinId: jellyfinIdOf(jellyfin, 'tv', show),
    };
  }

  async function collect() {
    const since = new Date(now() - recentDays * 24 * 60 * 60 * 1000).toISOString();
    const [radarr, sonarr, seerr, jellyfin] = await Promise.allSettled([
      ifOn('radarr', () => readRadarr(since)),
      ifOn('sonarr', readSonarr),
      ifOn('seerr', readSeerr),
      ifOn('jellyfin', readJellyfin),
    ]);
    const errors = [];
    const fail = (source, name, result, extra = '') => errors.push({ source, name, message: `${result.reason?.message || 'No se pudo leer'}${extra}` });
    if (radarr.status === 'rejected') fail('radarr', 'Radarr', radarr, ': faltan las películas');
    if (sonarr.status === 'rejected') fail('sonarr', 'Sonarr', sonarr, ': faltan las series');
    if (sonarr.value?.missingFiles) errors.push({ source: 'sonarr', name: 'Sonarr', message: 'No se pudieron leer los archivos de algunas series' });
    if (seerr.status === 'rejected') fail('seerr', 'Seerr', seerr, ': lo pedido por Seerr puede figurar como Telegram');
    const seerrKeys = seerr.value ?? null;
    const jellyfinIndex = jellyfin.value ?? null;
    const cutoff = now() - recentDays * 24 * 60 * 60 * 1000;
    const isRecent = (event) => {
      const time = Date.parse(event.date);
      return Number.isFinite(time) && time >= cutoff;
    };

    const items = [];
    const recent = [];

    if (radarr.value) {
      const byId = new Map();
      for (const movie of radarr.value.movies) {
        const entry = movieEntry(movie, seerrKeys, jellyfinIndex);
        byId.set(movie.id, { movie, entry });
        items.push(entry);
      }
      const seen = new Set();
      for (const event of radarr.value.history) {
        const found = byId.get(event.movieId);
        const fileId = Number(event.data?.fileId);
        // Solo si el archivo que entró sigue siendo el de la película: lo reemplazado o borrado no se muestra.
        if (!found || !isRecent(event) || found.movie.movieFile.id !== fileId || seen.has(fileId)) continue;
        seen.add(fileId);
        recent.push({ ...found.entry, key: `movie-${found.movie.id}-${fileId}`, arrivedAt: toIso(event.date) });
      }
    }

    if (sonarr.value) {
      const { series, filesBySeries, history } = sonarr.value;
      const importedBySeries = new Map();
      for (const event of history) {
        const fileId = Number(event.data?.fileId);
        if (!Number.isInteger(fileId)) continue;
        if (!importedBySeries.has(event.seriesId)) importedBySeries.set(event.seriesId, new Set());
        importedBySeries.get(event.seriesId).add(fileId);
      }
      const byId = new Map();
      for (const show of series) {
        const files = filesBySeries.get(show.id) ?? null;
        const entry = seriesEntry(show, files, importedBySeries.get(show.id) ?? new Set(), seerrKeys, jellyfinIndex);
        byId.set(show.id, { show, files, entry });
        items.push(entry);
      }
      // Capítulos de la misma serie que llegaron el mismo día: una sola tarjeta.
      const groups = new Map();
      const seen = new Set();
      for (const event of history) {
        const found = byId.get(event.seriesId);
        const fileId = Number(event.data?.fileId);
        const file = found?.files?.find((candidate) => candidate.id === fileId);
        if (!file || !isRecent(event) || seen.has(fileId)) continue;
        seen.add(fileId);
        const key = `tv-${event.seriesId}-${localDay(event.date)}`;
        if (!groups.has(key)) groups.set(key, { found, key, events: [], files: [] });
        const group = groups.get(key);
        group.events.push(event);
        group.files.push(file);
      }
      for (const { found, key, events, files } of groups.values()) {
        const episodes = events
          .map((event) => ({ season: event.episode?.seasonNumber ?? null, episode: event.episode?.episodeNumber ?? null, title: event.episode?.title ?? null }))
          .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
        recent.push({
          ...found.entry,
          key,
          arrivedAt: events.map((event) => toIso(event.date)).filter(Boolean).sort().at(-1) ?? null,
          sizeBytes: files.reduce((sum, file) => sum + (file.size ?? 0), 0),
          quality: mostCommon(files.map(qualityName)),
          languages: [...new Set(files.flatMap((file) => languageNames(file.languages)))],
          episodes: episodes.length,
          seasons: [...new Set(episodes.map((episode) => episode.season).filter(Number.isInteger))],
          episodeList: episodes,
          fileIds: files.map((file) => file.id),
        });
      }
    }

    const byDate = (field) => (a, b) => String(b[field] ?? '').localeCompare(String(a[field] ?? ''));
    items.sort(byDate('addedAt'));
    recent.sort(byDate('arrivedAt'));
    return {
      generatedAt: new Date(now()).toISOString(),
      recentDays,
      recent,
      items,
      errors,
      jellyfin: jellyfinIndex?.serverId ? { serverId: jellyfinIndex.serverId } : null,
    };
  }

  // --- Detalles de un título: release, archivos, audio y subtítulos. Se leen al abrir el panel ---

  /** Subtítulos según Bazarr. Si no responde, se dice y el resto del panel se muestra igual. */
  async function subtitles(read) {
    if (!isOn('bazarr')) return { ok: false, off: true, error: 'Bazarr está apagado en Programas y funciones: los subtítulos son los que trae el archivo' };
    try {
      const body = await read();
      return { ok: true, ...body };
    } catch (error) {
      return { ok: false, error: `Bazarr no respondió (${error.message || 'falló'}): no se pueden ver los subtítulos` };
    }
  }

  const subtitleLanguage = (sub) => ({
    code: sub.code3 ?? sub.code2 ?? null,
    name: sub.name ?? null,
    forced: Boolean(sub.forced),
    hi: Boolean(sub.hi),
    external: Boolean(sub.path),
  });

  /** Cada idioma una vez, con en cuántos episodios está. */
  function summarizeSubtitles(entries) {
    const languages = new Map();
    const missing = new Map();
    for (const entry of entries) {
      const here = new Set();
      for (const sub of list(entry.subtitles)) {
        const language = subtitleLanguage(sub);
        const key = `${language.code}|${language.forced}`;
        if (here.has(key)) continue;
        here.add(key);
        const current = languages.get(key) ?? { ...language, count: 0 };
        current.count += 1;
        current.external ||= language.external;
        current.hi ||= language.hi;
        languages.set(key, current);
      }
      for (const sub of list(entry.missing_subtitles)) {
        const code = sub.code3 ?? sub.code2 ?? sub.name;
        missing.set(code, { code, name: sub.name ?? null, count: (missing.get(code)?.count ?? 0) + 1 });
      }
    }
    return { of: entries.length, languages: [...languages.values()], missing: [...missing.values()] };
  }

  function fileFacts(file) {
    const media = file.mediaInfo ?? {};
    return {
      name: file.relativePath ?? path.win32.basename(file.path ?? ''),
      path: file.path ?? null,
      sizeBytes: file.size ?? null,
      quality: qualityName(file),
      languages: languageNames(file.languages),
      release: file.sceneName || null,
      audio: codeList(media.audioLanguages),
      embeddedSubtitles: codeList(media.subtitles),
      resolution: media.resolution || null,
      videoCodec: media.videoCodec || null,
    };
  }

  /** El torrent de cada importación: el `grabbed` con el mismo downloadId. */
  function torrentsOf(history, fileIds) {
    const events = list(history);
    const imports = events.filter((event) => event.eventType === IMPORT_EVENT && fileIds.has(Number(event.data?.fileId)));
    const names = [];
    for (const event of imports) {
      const grab = events.find((candidate) => candidate.eventType === 'grabbed' && candidate.downloadId && candidate.downloadId === event.downloadId);
      const name = grab?.sourceTitle ?? event.sourceTitle ?? null;
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  }

  async function movieDetails(id) {
    const movie = await arr('radarr', `/movie/${id}`);
    if (!movie?.hasFile || !movie.movieFile) return [404, { error: 'Esa película ya no tiene archivo en Radarr' }];
    const [history, subs] = await Promise.all([
      arr('radarr', `/history/movie?movieId=${id}`).catch(() => []),
      subtitles(async () => summarizeSubtitles(list((await bazarr(`/api/movies?radarrid[]=${id}`))?.data).filter((entry) => entry.radarrId === id))),
    ]);
    const file = fileFacts(movie.movieFile);
    return [200, {
      kind: 'movie',
      id,
      title: movie.title ?? 'Sin título',
      year: movie.year > 0 ? String(movie.year) : null,
      folder: movie.path ?? null,
      torrents: torrentsOf(history, new Set([movie.movieFile.id])),
      sizeBytes: file.sizeBytes,
      files: [file],
      totalFiles: 1,
      subtitles: subs,
    }];
  }

  async function seriesDetails(id, fileIds) {
    const show = await arr('sonarr', `/series/${id}`);
    if (!show) return [404, { error: 'Esa serie ya no está en Sonarr' }];
    const [files, episodes, history] = await Promise.all([
      arr('sonarr', `/episodefile?seriesId=${id}`),
      arr('sonarr', `/episode?seriesId=${id}`),
      arr('sonarr', `/history/series?seriesId=${id}`).catch(() => []),
    ]);
    const wanted = fileIds?.length ? new Set(fileIds) : null;
    const chosen = list(files)
      .filter((file) => !wanted || wanted.has(file.id))
      .sort((a, b) => String(a.relativePath ?? '').localeCompare(String(b.relativePath ?? '')));
    if (!chosen.length) return [404, { error: 'Esos episodios ya no tienen archivo en Sonarr' }];
    const chosenIds = new Set(chosen.map((file) => file.id));
    const episodesOf = new Map();
    for (const episode of list(episodes)) {
      if (!episode.hasFile || !chosenIds.has(episode.episodeFileId)) continue;
      if (!episodesOf.has(episode.episodeFileId)) episodesOf.set(episode.episodeFileId, []);
      episodesOf.get(episode.episodeFileId).push(episode);
    }
    const episodeIds = new Set([...episodesOf.values()].flat().map((episode) => episode.id));
    const subs = await subtitles(async () =>
      summarizeSubtitles(list((await bazarr(`/api/episodes?seriesid[]=${id}`))?.data).filter((entry) => episodeIds.has(entry.sonarrEpisodeId))),
    );
    return [200, {
      kind: 'tv',
      id,
      title: show.title ?? 'Sin título',
      year: show.year > 0 ? String(show.year) : null,
      folder: show.path ?? null,
      torrents: torrentsOf(history, chosenIds),
      sizeBytes: chosen.reduce((sum, file) => sum + (file.size ?? 0), 0),
      files: chosen.slice(0, MAX_DETAIL_FILES).map((file) => ({
        ...fileFacts(file),
        episodes: (episodesOf.get(file.id) ?? [])
          .map((episode) => ({ season: episode.seasonNumber ?? null, episode: episode.episodeNumber ?? null, title: episode.title ?? null }))
          .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0)),
      })),
      totalFiles: chosen.length,
      subtitles: subs,
    }];
  }

  return {
    /** La foto de la biblioteca. `refresh` la vuelve a armar si tiene más de 30 s. */
    async list({ refresh = false } = {}) {
      const age = now() - cachedAt;
      if (cache && (age < (refresh ? minRefreshMs : ttlMs))) return [200, cache];
      inFlight ??= collect()
        .then((value) => {
          cache = value;
          cachedAt = now();
          return value;
        })
        .finally(() => {
          inFlight = null;
        });
      return [200, await inFlight];
    },

    async details(kind, id, { files } = {}) {
      const program = kind === 'movie' ? 'Radarr' : 'Sonarr';
      if (!isOn(program.toLowerCase())) return [404, { error: `${program} está apagado en Programas y funciones` }];
      try {
        return kind === 'movie' ? await movieDetails(id) : await seriesDetails(id, files);
      } catch (error) {
        return [502, { error: `No se pudieron leer los detalles: ${error.message || 'falló una consulta'}` }];
      }
    },

    /** Después de borrar un pedido, la próxima consulta vuelve a leer todo. */
    invalidate() {
      cache = null;
      cachedAt = -Infinity;
    },
  };
}

// --- Servidor HTTP ---

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Direcciones de las que se acepta un pedido: esta PC, la red local y Tailscale. */
function remoteKind(address = '') {
  const plain = address.toLowerCase().replace(/^::ffff:/, '');
  if (plain === '::1' || plain.startsWith('127.')) return 'local';
  if (isTailscaleAddress(plain) || isPrivateIpv4(plain)) return 'network';
  return 'outside';
}

/** Frena el DNS rebinding: el Host tiene que ser una IP privada o local, nunca un nombre ajeno. */
function isAllowedHost(host = '', port) {
  const match = /^([^:]+):(\d+)$/.exec(host);
  if (!match || Number(match[2]) !== port) return false;
  const name = match[1].toLowerCase();
  if (name === 'localhost') return true;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return false;
  return remoteKind(name) !== 'outside';
}

class BadRequest extends Error {}

function readJsonBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BadRequest('Pedido demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('forma');
        resolve(value);
      } catch {
        reject(new BadRequest('Pedido inválido'));
      }
    });
    req.on('error', reject);
  });
}

export function createApp(
  collect,
  {
    allowedOrigins,
    act = null,
    auth = null,
    downloads = null,
    requests = null,
    imports = null,
    jellyfin = null,
    library = null,
    features = null,
    updates = null,
    detect = null,
    folders = null,
  },
) {
  let inFlight = null;
  const FEATURE_OFF = { error: 'Esa función está apagada en Settings → Programas y funciones', code: 'feature-off' };

  // Dos pedidos simultáneos comparten la misma consulta a los programas.
  function collectShared() {
    inFlight ??= collect().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function handle(req, res, pathname, kind, origin, searchParams) {
    const isLocal = kind === 'local';
    const post = req.method === 'POST';
    // What the user chose: a function or a program that is off answers as off, without touching anything.
    const chosen = features ? features.read() : null;
    const functionOff = (id) => Boolean(chosen) && !chosen.enabled.functions[id];
    const serverOff = (id) => Boolean(chosen) && chosen.enabled.servers[id] === false;

    // Sin sesión, desde la red: lo justo para emparejar, reconocer a la PC e iniciar sesión.
    if (auth && post && pathname === '/api/pair/start') return sendJson(res, ...auth.pairStart(await readJsonBody(req)));
    if (auth && post && pathname === '/api/pair/finish') return sendJson(res, ...auth.pairFinish(await readJsonBody(req)));
    if (auth && post && pathname === '/api/identify') return sendJson(res, ...auth.identify(await readJsonBody(req)));
    if (auth && post && pathname === '/api/login') return sendJson(res, ...auth.login(await readJsonBody(req)));

    // La configuración de login y dispositivos solo se toca desde la app de esta PC.
    if (auth && pathname.startsWith('/api/setup')) {
      if (!isLocal || origin === undefined) return sendJson(res, 403, { error: 'Solo desde la app de la PC' });
      if (req.method === 'GET' && pathname === '/api/setup') return sendJson(res, 200, auth.setupStatus());
      if (post && pathname === '/api/setup/password') return sendJson(res, ...auth.setPassword(await readJsonBody(req)));
      if (post && pathname === '/api/setup/pairing') return sendJson(res, 200, auth.newPairing());
      const remove = /^\/api\/setup\/devices\/([a-f0-9]+)\/remove$/.exec(pathname);
      if (post && remove) return sendJson(res, ...auth.removeDevice(remove[1]));
      const rename = /^\/api\/setup\/devices\/([a-f0-9]+)\/rename$/.exec(pathname);
      if (post && rename) return sendJson(res, ...auth.renameDevice(rename[1], await readJsonBody(req)));
      if (post && pathname === '/api/setup/jellyfin-key' && jellyfin) return sendJson(res, ...(await jellyfin.saveKey(await readJsonBody(req))));
      // First-run wizard: which programs are up on this PC. Read only, no keys.
      if (req.method === 'GET' && pathname === '/api/setup/detect' && detect) return sendJson(res, ...(await detect()));
      if (post && pathname === '/api/setup/features' && features) {
        const saved = features.save(await readJsonBody(req));
        // Library is rebuilt with the new choice, and the next status already uses it.
        if (saved[0] === 200) library?.invalidate();
        return sendJson(res, ...saved);
      }
      return sendJson(res, 404, { error: 'No existe' });
    }

    // De acá en adelante, desde afuera de la PC hace falta sesión.
    if (!isLocal) {
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (!auth?.isValidToken(token)) return sendJson(res, 401, { error: 'Hace falta iniciar sesión' });
      if (post && pathname === '/api/logout') {
        auth.logout(token);
        return sendJson(res, 200, { ok: true });
      }
    }

    // Update Radarr, Sonarr or Prowlarr with their own updater. Same protection as stopping and starting: it stops the
    // program for a moment. GET reads how it is going; POST starts it and answers right away (202).
    const updateRoute = /^\/api\/parts\/([a-z]+)\/update$/.exec(pathname);
    if (updateRoute && updates) {
      if (req.method !== 'GET' && !post) {
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { error: 'Solo GET o POST' });
      }
      if (post && origin === undefined) return sendJson(res, 403, { error: 'Origen no permitido' });
      if (functionOff('control') || serverOff(updateRoute[1])) return sendJson(res, 403, FEATURE_OFF);
      return sendJson(res, ...(post ? await updates.start(updateRoute[1]) : updates.status(updateRoute[1])));
    }

    // Radarr's or Sonarr's "cannot see the download folder": recheck and create the folder from any device; the
    // permission (UAC on this PC) only from the PC's app and with the administrator password.
    const folderRoute = /^\/api\/parts\/(radarr|sonarr)\/fix-download-folder$/.exec(pathname);
    if (folderRoute && folders) {
      if (!post) {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { error: 'Solo POST' });
      }
      if (origin === undefined) return sendJson(res, 403, { error: 'Origen no permitido' });
      if (serverOff(folderRoute[1])) return sendJson(res, 403, FEATURE_OFF);
      const body = await readJsonBody(req);
      if (body?.step === 'grant') {
        if (!isLocal || !auth) return sendJson(res, 403, { error: 'El permiso se da desde la app de la PC: Windows pide permiso de administrador ahí.', code: 'pc-only' });
        const [status, verdict] = auth.verifyAdmin(body);
        if (status !== 200) return sendJson(res, status, verdict);
        return sendJson(res, ...(await folders.grant(folderRoute[1])));
      }
      return sendJson(res, ...(await folders.check(folderRoute[1])));
    }

    // Las acciones solo se aceptan de la app: sin Origin permitido no hay acción.
    const actionRoute = /^\/api\/parts\/([a-z]+)\/(start|stop)$/.exec(pathname);
    if (actionRoute && act) {
      if (!post) {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { error: 'Solo POST' });
      }
      if (origin === undefined) return sendJson(res, 403, { error: 'Origen no permitido' });
      if (functionOff('control') || serverOff(actionRoute[1])) return sendJson(res, 403, FEATURE_OFF);
      const { status, ...body } = await act(actionRoute[1], actionRoute[2], {
        remoteAddress: req.socket.remoteAddress,
      });
      return sendJson(res, status, status === 404 ? { error: 'No existe' } : body);
    }

    // Borrar un pedido: primero la contraseña del panel y el plan, después el borrado con el código de confirmación.
    const requestRoute = /^\/api\/requests\/([a-z0-9-]{1,40})\/(plan|delete)$/.exec(pathname);
    if (requestRoute && requests && auth) {
      if (!post) return sendJson(res, 405, { error: 'Solo POST' });
      if (origin === undefined) return sendJson(res, 403, { error: 'Origen no permitido' });
      if (functionOff('deleteRequests')) return sendJson(res, 403, FEATURE_OFF);
      const body = await readJsonBody(req);
      if (requestRoute[2] === 'plan') {
        const [status, verdict] = auth.verifyAdmin(body);
        if (status !== 200) return sendJson(res, status, verdict);
        return sendJson(res, ...(await requests.plan(requestRoute[1])));
      }
      const removed = await requests.remove(requestRoute[1], body);
      // Lo borrado no tiene que seguir en Library: la próxima consulta vuelve a leer todo.
      if (removed[0] === 200) library?.invalidate();
      return sendJson(res, ...removed);
    }

    // Jellyfin: leer con la sesión de siempre; autorizar un código o desconectar, además con la contraseña del panel.
    if (jellyfin && pathname.startsWith('/api/jellyfin')) {
      if (functionOff('jellyfin')) return sendJson(res, 403, FEATURE_OFF);
      if (req.method === 'GET' && pathname === '/api/jellyfin') return sendJson(res, ...(await jellyfin.overview()));
      if (!post) return sendJson(res, 405, { error: 'Solo POST' });
      if (origin === undefined || !auth) return sendJson(res, 403, { error: 'Origen no permitido' });
      const body = await readJsonBody(req);
      const [status, verdict] = auth.verifyAdmin(body);
      if (status !== 200) return sendJson(res, status, verdict);
      if (pathname === '/api/jellyfin/quick-connect') return sendJson(res, ...(await jellyfin.authorize(body)));
      const device = /^\/api\/jellyfin\/devices\/([A-Za-z0-9]{1,64})\/remove$/.exec(pathname);
      if (device) return sendJson(res, ...(await jellyfin.removeDevice(device[1])));
      return sendJson(res, 404, { error: 'No existe' });
    }

    // Library: solo lectura, con la sesión de siempre. Borrar algo de acá pasa por /api/requests/<id>/plan y /delete.
    if (library && pathname.startsWith('/api/library')) {
      if (functionOff('library')) return sendJson(res, 403, FEATURE_OFF);
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return sendJson(res, 405, { error: 'Solo GET' });
      }
      if (pathname === '/api/library') return sendJson(res, ...(await library.list({ refresh: searchParams.get('refresh') === '1' })));
      const detail = /^\/api\/library\/(movie|tv)\/(\d{1,9})$/.exec(pathname);
      if (!detail) return sendJson(res, 404, { error: 'No existe' });
      const files = (searchParams.get('files') ?? '').split(',').filter(Boolean);
      if (files.length > MAX_DETAIL_FILES || files.some((file) => !/^\d{1,9}$/.test(file))) return sendJson(res, 400, { error: 'Pedido inválido' });
      return sendJson(res, ...(await library.details(detail[1], Number(detail[2]), { files: files.map(Number) })));
    }

    // Importar a mano una descarga trabada: solo desde la app de esta PC, como pidió la usuaria.
    const importRoute = /^\/api\/imports\/(radarr|sonarr)\/([A-Za-z0-9]{1,64})\/(plan|run)$/.exec(pathname);
    if (importRoute && imports) {
      if (!post) return sendJson(res, 405, { error: 'Solo POST' });
      if (!isLocal || origin === undefined) return sendJson(res, 403, { error: 'Solo desde la app de la PC' });
      if (functionOff('manualImport') || serverOff(importRoute[1])) return sendJson(res, 403, FEATURE_OFF);
      const [, source, downloadId, step] = importRoute;
      return sendJson(res, ...(await (step === 'plan' ? imports.plan(source, downloadId) : imports.run(source, downloadId))));
    }

    const downloadsRoute = /^\/api\/downloads\/([a-z]+)$/.exec(pathname);
    if (downloadsRoute && downloads) {
      if (!post) return sendJson(res, 405, { error: 'Solo POST' });
      if (origin === undefined) return sendJson(res, 403, { error: 'Origen no permitido' });
      if (functionOff('pauseDownloads')) return sendJson(res, 403, FEATURE_OFF);
      const { status, ...body } = await downloads(downloadsRoute[1]);
      return sendJson(res, status, status === 404 ? { error: 'No existe' } : body);
    }

    if (pathname !== '/api/status') return sendJson(res, 404, { error: 'No existe' });
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendJson(res, 405, { error: 'Solo GET' });
    }
    // Quién es el administrador, para nombrarlo al pedir su contraseña y para obligar a configurarlo en la PC.
    // `features` too: Windows and Android show only what was chosen, and the first-run wizard knows if it was chosen.
    return sendJson(res, 200, { ...(await collectShared()), admin: auth ? auth.adminInfo() : null, ...(chosen ? { features: chosen } : {}) });
  }

  const server = http.createServer(async (req, res) => {
    const kind = remoteKind(req.socket.remoteAddress);
    if (kind === 'outside') return sendJson(res, 403, { error: 'Dirección no permitida' });
    if (!isAllowedHost(req.headers.host, server.address().port)) return sendJson(res, 403, { error: 'Host no permitido' });

    const { origin } = req.headers;
    res.setHeader('Vary', 'Origin');
    if (origin !== undefined) {
      if (!allowedOrigins.includes(origin)) return sendJson(res, 403, { error: 'Origen no permitido' });
      res.setHeader('Access-Control-Allow-Origin', origin);
    }

    if (req.method === 'OPTIONS') {
      if (origin === undefined) return sendJson(res, 405, { error: 'Sin origen' });
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.headers['access-control-request-private-network']) res.setHeader('Access-Control-Allow-Private-Network', 'true');
      if (req.headers['access-control-request-local-network']) res.setHeader('Access-Control-Allow-Local-Network', 'true');
      res.writeHead(204).end();
      return undefined;
    }

    const { pathname, searchParams } = new URL(req.url, 'http://backend');
    try {
      return await handle(req, res, pathname, kind, origin, searchParams);
    } catch (error) {
      if (res.headersSent) return undefined;
      if (error instanceof BadRequest) return sendJson(res, 400, { error: error.message });
      return sendJson(res, 500, { error: 'No se pudo responder' });
    }
  });
  return server;
}

export function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address());
    });
  });
}

// Se inicia solo al ejecutarlo; los tests importan este archivo sin abrir el puerto.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const features = createFeatures();
  // Shared: a program that is being updated cannot be stopped or started at the same time, and the other way around.
  const busy = new Set();
  const updates = createUpdater(DEFAULT_CONFIG, { busy });
  const server = createApp(createCollector(DEFAULT_CONFIG, { mailbox: createMailboxReader(), features: features.read, updates }), {
    allowedOrigins: ALLOWED_ORIGINS,
    act: createController(DEFAULT_CONFIG, { busy }),
    updates,
    auth: createAuth(),
    downloads: createDownloadControl(DEFAULT_CONFIG),
    requests: createRequestRemover(DEFAULT_CONFIG, { features: features.read }),
    imports: createImporter(DEFAULT_CONFIG),
    jellyfin: createJellyfin(DEFAULT_CONFIG),
    library: createLibrary(DEFAULT_CONFIG, { features: features.read }),
    features,
    detect: createDetector(DEFAULT_CONFIG),
    folders: createFolderFixer(DEFAULT_CONFIG),
  });
  try {
    await listen(server, HOST, PORT);
    console.log(`Backend de LP Media Center en el puerto ${PORT}`);
  } catch (error) {
    console.error(
      error.code === 'EADDRINUSE'
        ? `El puerto ${PORT} ya está en uso: el backend puede estar corriendo.`
        : `No se pudo iniciar el backend: ${error.message}`,
    );
    process.exitCode = 1;
  }
}
