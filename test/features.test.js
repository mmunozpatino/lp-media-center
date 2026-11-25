// Programas y funciones elegidos: qué se consulta, qué rutas responden y qué muestra la interfaz.
// Todo con archivos temporales y programas simulados: nunca toca ~/.lp-media-center.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  DEFAULT_CONFIG,
  FUNCTIONS,
  SERVER_IDS,
  cleanFeatureChoice,
  createApp,
  createAuth,
  createCollector,
  createFeatures,
  createLibrary,
  createRequestRemover,
  listen,
  pickTailscaleIp,
  resolveFeatures,
} from '../backend/server.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-features-'));
const servers = [];

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const textos = /--- Textos ---([\s\S]*)\/\/ --- Fin de textos ---/.exec(html)[1];
const ui = new Function(
  `${textos}; return { SERVER_CHOICES, FUNCTION_CHOICES, VIEW_FUNCTION, functionOn, serverOn, viewVisible, functionBlockedReason, featureChoiceOf, featuresSummary };`,
)();

/** Un programa falso que anota cada pedido que recibe y responde 200 con `{}`. */
async function countingService(seen, name) {
  const server = http.createServer((req, res) => {
    seen.push(`${name} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await listen(server, '127.0.0.1', 0);
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

async function countingConfig(seen) {
  const keyFile = path.join(tmp, 'arr.xml');
  fs.writeFileSync(keyFile, '<Config><ApiKey>EJEMPLO</ApiKey></Config>');
  const services = {};
  for (const id of ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr']) {
    services[id] = { url: await countingService(seen, id), port: 1, keyFile };
  }
  services.bazarr.keyFile = path.join(tmp, 'bazarr.yaml');
  fs.writeFileSync(services.bazarr.keyFile, 'auth:\n  apikey: EJEMPLO\n');
  services.seerr.keyFile = path.join(tmp, 'seerr.json');
  fs.writeFileSync(services.seerr.keyFile, JSON.stringify({ main: { apiKey: 'EJEMPLO' } }));
  return { ...DEFAULT_CONFIG, services, httpTimeoutMs: 400, pauseFile: path.join(tmp, 'pausa.json') };
}

const allOff = (ids) => Object.fromEntries(ids.map((id) => [id, false]));
const only = (on, ids) => ({ ...allOff(ids), ...Object.fromEntries(on.map((id) => [id, true])) });

describe('elección de programas y funciones', () => {
  it('sin nada guardado, todo está prendido (así nadie pierde nada al actualizar)', () => {
    const features = resolveFeatures(null);
    assert.equal(features.configured, false);
    for (const id of SERVER_IDS) assert.equal(features.enabled.servers[id], true);
    for (const id of Object.keys(FUNCTIONS)) assert.equal(features.enabled.functions[id], true);
  });

  it('lo que no figura en lo guardado cuenta como elegido', () => {
    const features = resolveFeatures({ servers: { bazarr: false }, functions: {} });
    assert.equal(features.configured, true);
    assert.equal(features.enabled.servers.bazarr, false);
    assert.equal(features.enabled.servers.radarr, true);
    assert.equal(features.enabled.functions.library, true);
  });

  it('una función sin sus programas o sin la función de la que depende queda apagada', () => {
    const noArrs = resolveFeatures({ servers: { radarr: false, sonarr: false }, functions: {} });
    for (const id of ['downloads', 'pauseDownloads', 'manualImport', 'deleteRequests', 'library']) assert.equal(noArrs.enabled.functions[id], false, id);
    // Pedidos sigue: Seerr y el bot también traen pedidos.
    assert.equal(noArrs.enabled.functions.requests, true);
    assert.equal(noArrs.selected.functions.library, true);

    const noDownloads = resolveFeatures({ servers: {}, functions: { downloads: false } });
    assert.equal(noDownloads.enabled.functions.pauseDownloads, false);
    assert.equal(noDownloads.enabled.functions.manualImport, false);

    const noJellyfin = resolveFeatures({ servers: { jellyfin: false }, functions: {} });
    assert.equal(noJellyfin.enabled.functions.jellyfin, false);

    const nothing = resolveFeatures({ servers: allOff(SERVER_IDS), functions: {} });
    assert.equal(nothing.enabled.functions.control, false);
    assert.equal(nothing.enabled.functions.storage, true);
    assert.equal(nothing.enabled.functions.network, true);
  });

  it('solo acepta ids conocidos con true o false', () => {
    assert.deepEqual(cleanFeatureChoice({ servers: { radarr: false, otro: true }, functions: { library: true } }), {
      servers: { radarr: false },
      functions: { library: true },
    });
    assert.equal(cleanFeatureChoice({ servers: { radarr: 'no' }, functions: {} }), null);
    assert.equal(cleanFeatureChoice({ servers: [], functions: {} }), null);
    assert.equal(cleanFeatureChoice({ servers: {} }), null);
    assert.equal(cleanFeatureChoice(null), null);
  });

  it('guarda la elección en su archivo y la vuelve a leer', () => {
    const file = path.join(tmp, 'sub', 'features.json');
    const features = createFeatures({ file });
    assert.equal(features.read().configured, false);
    assert.equal(features.save({ servers: 'mal' })[0], 400);
    const [status, body] = features.save({ servers: { seerr: false }, functions: { storage: false } });
    assert.equal(status, 200);
    assert.equal(body.features.enabled.servers.seerr, false);
    const again = createFeatures({ file }).read();
    assert.equal(again.configured, true);
    assert.equal(again.enabled.functions.storage, false);
    assert.equal(again.enabled.servers.radarr, true);
    fs.writeFileSync(file, '{ roto');
    assert.equal(createFeatures({ file }).read().configured, false);
  });

  it('la IP de Tailscale sale de los adaptadores si Tailscale no se vigila', () => {
    const interfaces = {
      Ethernet: [{ family: 'IPv4', address: '192.168.1.20', internal: false }],
      Tailscale: [
        { family: 'IPv6', address: 'fd7a:115c:a1e0::1', internal: false },
        { family: 'IPv4', address: '100.101.102.103', internal: false },
      ],
    };
    assert.equal(pickTailscaleIp(interfaces), '100.101.102.103');
    assert.equal(pickTailscaleIp({ Ethernet: interfaces.Ethernet }), null);
  });
});

describe('el backend no consulta lo que no se eligió', () => {
  it('con solo Jellyfin y Red, no habla con los demás programas ni corre comandos', async () => {
    const seen = [];
    const config = await countingConfig(seen);
    const commands = [];
    const run = async (file, args) => {
      commands.push([file, ...args].join(' '));
      return '[]';
    };
    const chosen = resolveFeatures({ servers: only(['jellyfin'], SERVER_IDS), functions: only(['network'], Object.keys(FUNCTIONS)) });
    let asked = 0;
    const collect = createCollector(config, {
      run,
      lanIp: async () => '192.168.1.20',
      features: () => chosen,
      mailbox: async () => {
        asked += 1;
        return null;
      },
      interfaces: () => ({ Tailscale: [{ family: 'IPv4', address: '100.64.0.9', internal: false }] }),
    });
    const status = await collect();
    assert.deepEqual(status.parts.map((part) => part.id), ['jellyfin']);
    assert.equal(status.parts[0].control, null, 'sin "Prender y apagar", no hay botones');
    assert.deepEqual([...new Set(seen.map((entry) => entry.split(' ')[0]))], ['jellyfin']);
    assert.deepEqual(commands, [], 'ni tailscale.exe, ni discos, ni el proceso del bot');
    assert.equal(asked, 0, 'el buzón no se lee');
    assert.deepEqual(status.downloads.items, []);
    assert.equal(status.downloads.today, null);
    assert.deepEqual(status.requests, { items: [], total: 0, error: null });
    assert.deepEqual(status.disks.items, []);
    assert.equal(status.network.tailscaleIp, '100.64.0.9');
    assert.equal(status.paused, false);
  });

  it('con todo elegido, sigue consultando todo como antes', async () => {
    const seen = [];
    const config = await countingConfig(seen);
    const commands = [];
    const run = async (file, args) => {
      commands.push([file, ...args].join(' '));
      return file.endsWith('tailscale.exe') ? '{"BackendState":"Running","TailscaleIPs":["100.64.0.5"]}' : '[]';
    };
    const status = await createCollector(config, { run, lanIp: async () => null })();
    assert.equal(status.parts.length, SERVER_IDS.length);
    for (const id of ['radarr', 'sonarr', 'prowlarr', 'bazarr', 'qbittorrent', 'jellyfin', 'seerr']) {
      assert.ok(seen.some((entry) => entry.startsWith(`${id} `)), id);
    }
    assert.ok(commands.some((command) => command.includes('Win32_LogicalDisk')));
    assert.equal(status.network.tailscaleIp, '100.64.0.5');
  });

  it('Library no lee Seerr, Jellyfin ni Bazarr si están apagados', async () => {
    const seen = [];
    const config = await countingConfig(seen);
    const features = () => resolveFeatures({ servers: { seerr: false, jellyfin: false, bazarr: false, sonarr: false }, functions: {} });
    const keyFile = path.join(tmp, 'jellyfin.key');
    fs.writeFileSync(keyFile, 'CLAVE-DE-EJEMPLO');
    const library = createLibrary(config, { features, jellyfinKeyFile: keyFile });
    const [status] = await library.list();
    assert.equal(status, 200);
    assert.deepEqual([...new Set(seen.map((entry) => entry.split(' ')[0]))], ['radarr']);
    const [detailStatus, detail] = await library.details('tv', 1);
    assert.equal(detailStatus, 404);
    assert.match(detail.error, /Sonarr está apagado/);
  });

  it('borrar un pedido de Seerr con Seerr apagado se rechaza sin tocar nada', async () => {
    const seen = [];
    const config = await countingConfig(seen);
    const remover = createRequestRemover(config, { features: () => resolveFeatures({ servers: { seerr: false }, functions: {} }) });
    const [status, body] = await remover.plan('12');
    assert.equal(status, 409);
    assert.match(body.error, /Seerr está apagado/);
    assert.deepEqual(seen, []);
  });
});

describe('rutas según lo elegido', () => {
  const ORIGIN = 'app://lp-media-center';

  async function startApp(features) {
    const auth = createAuth({ file: path.join(tmp, `auth-${Math.random().toString(16).slice(2)}.json`) });
    const touched = [];
    const server = createApp(async () => ({ parts: [] }), {
      allowedOrigins: [ORIGIN],
      auth,
      features,
      act: async (id) => {
        touched.push(`act ${id}`);
        return { status: 200, ok: true };
      },
      downloads: async () => {
        touched.push('downloads');
        return { status: 200, ok: true };
      },
      library: {
        list: async () => {
          touched.push('library');
          return [200, {}];
        },
        invalidate: () => touched.push('invalidate'),
      },
    });
    const { port } = await listen(server, '127.0.0.1', 0);
    servers.push(server);
    const request = (pathname, { method = 'GET', body } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${port}${pathname}`, { method, headers: { Origin: ORIGIN, 'Content-Type': 'application/json' } }, (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || '{}') }));
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    return { request, touched };
  }

  it('lo apagado responde 403 con feature-off y no se ejecuta', async () => {
    const features = createFeatures({ file: path.join(tmp, 'rutas-1.json') });
    features.save({ servers: { qbittorrent: false }, functions: { library: false, control: true } });
    const { request, touched } = await startApp(features);
    const library = await request('/api/library');
    assert.equal(library.status, 403);
    assert.equal(library.json.code, 'feature-off');
    assert.equal((await request('/api/downloads/pause', { method: 'POST' })).status, 403, 'sin qBittorrent no hay pausa');
    assert.equal((await request('/api/parts/qbittorrent/stop', { method: 'POST' })).status, 403, 'un programa apagado no se frena');
    assert.equal((await request('/api/parts/radarr/stop', { method: 'POST' })).status, 200);
    assert.deepEqual(touched, ['act radarr']);
  });

  it('el estado trae la elección, y la app de la PC la cambia', async () => {
    const features = createFeatures({ file: path.join(tmp, 'rutas-2.json') });
    const { request, touched } = await startApp(features);
    let status = await request('/api/status');
    assert.equal(status.json.features.configured, false);
    const saved = await request('/api/setup/features', { method: 'POST', body: { servers: { bot: false }, functions: { storage: false } } });
    assert.equal(saved.status, 200);
    assert.ok(touched.includes('invalidate'), 'Library se rehace con la elección nueva');
    status = await request('/api/status');
    assert.equal(status.json.features.configured, true);
    assert.equal(status.json.features.enabled.servers.bot, false);
    assert.equal(status.json.features.enabled.functions.storage, false);
    assert.equal((await request('/api/setup/features', { method: 'POST', body: { servers: 1 } })).status, 400);
  });
});

describe('la interfaz muestra solo lo elegido', () => {
  it('conoce los mismos programas y funciones que el backend, con las mismas dependencias', () => {
    assert.deepEqual(ui.SERVER_CHOICES.map((server) => server.id).sort(), [...SERVER_IDS].sort());
    assert.deepEqual(ui.FUNCTION_CHOICES.map((option) => option.id).sort(), Object.keys(FUNCTIONS).sort());
    for (const option of ui.FUNCTION_CHOICES) {
      const rule = FUNCTIONS[option.id];
      if (option.anyServer) assert.deepEqual(rule.needs, SERVER_IDS, option.id);
      else assert.deepEqual(option.needs, rule.needs, option.id);
      assert.deepEqual(option.requires ?? [], rule.requires ?? [], option.id);
    }
  });

  it('sin elección (PC de una versión anterior), se ve todo', () => {
    for (const view of ['overview', 'services', 'downloads', 'requests', 'library', 'storage', 'network', 'jellyfin', 'devices', 'settings']) {
      assert.equal(ui.viewVisible(undefined, view), true, view);
    }
    assert.equal(ui.functionOn(undefined, 'deleteRequests'), true);
    assert.equal(ui.serverOn(null, 'seerr'), true);
  });

  it('esconde las secciones de lo apagado y deja Overview, Celulares y Settings', () => {
    const features = resolveFeatures({ servers: { radarr: false, sonarr: false, jellyfin: false }, functions: { network: false } });
    const visible = (view) => ui.viewVisible(features, view);
    assert.equal(visible('downloads'), false);
    assert.equal(visible('library'), false);
    assert.equal(visible('jellyfin'), false);
    assert.equal(visible('network'), false);
    assert.equal(visible('requests'), true);
    assert.equal(visible('storage'), true);
    for (const view of ['overview', 'services', 'devices', 'settings']) assert.equal(visible(view), true, view);
    const none = resolveFeatures({ servers: allOff(SERVER_IDS), functions: {} });
    assert.equal(ui.viewVisible(none, 'services'), false);
  });

  it('explica por qué una función elegida no va a aparecer', () => {
    const choice = ui.featureChoiceOf(null);
    assert.equal(ui.functionBlockedReason(choice, 'library'), null);
    choice.servers.radarr = false;
    choice.servers.sonarr = false;
    assert.equal(ui.functionBlockedReason(choice, 'library'), 'Necesita Radarr o Sonarr');
    assert.equal(ui.functionBlockedReason(choice, 'pauseDownloads'), 'Necesita Descargas');
    choice.servers.radarr = true;
    choice.functions.downloads = false;
    assert.equal(ui.functionBlockedReason(choice, 'manualImport'), 'Necesita Descargas');
    choice.servers.jellyfin = false;
    assert.equal(ui.functionBlockedReason(choice, 'jellyfin'), 'Necesita Jellyfin');
    for (const server of ui.SERVER_CHOICES) choice.servers[server.id] = false;
    assert.equal(ui.functionBlockedReason(choice, 'control'), 'Necesita algún programa');
  });

  it('parte de lo guardado y resume cuánto quedó prendido', () => {
    const features = resolveFeatures({ servers: { bot: false }, functions: { storage: false } });
    const choice = ui.featureChoiceOf(features);
    assert.equal(choice.servers.bot, false);
    assert.equal(choice.functions.storage, false);
    assert.equal(choice.functions.library, true);
    assert.equal(ui.featuresSummary(features), '8 de 9 programas · 9 de 10 funciones');
  });
});
