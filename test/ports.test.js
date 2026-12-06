// Dónde está la configuración del bot (.cine-vault, o la vieja .pelis-bot) y qué puerto usa cada programa.
// Siempre con carpetas temporales: nunca la carpeta del usuario real.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createDetector, createMailboxReader, DEFAULT_CONFIG } from '../backend/server.js';

const require = createRequire(import.meta.url);
const { DEFAULT_PORTS, PORT_IDS, botConfigPaths, createPortReader, findBotConfig, readBotConfig, resolvePorts } = require('../backend/ports.cjs');
const { isSeerrUrl, isServiceUrl } = require('../electron/seerr-url.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-puertos-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let homes = 0;
/** A fake home folder with the new config, the old one, both or none. */
function fakeHome({ current, legacy } = {}) {
  const home = path.join(tmp, `home-${++homes}`);
  fs.mkdirSync(home);
  const paths = botConfigPaths(home);
  for (const [file, content] of [[paths.current, current], [paths.legacy, legacy]]) {
    if (content === undefined) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return { home, ...paths };
}

describe('configuración del bot', () => {
  it('la ruta nueva es .cine-vault y la vieja .pelis-bot', () => {
    const { current, legacy } = botConfigPaths(path.join('X:', 'Usuario'));
    assert.equal(current, path.join('X:', 'Usuario', '.cine-vault', 'config.json'));
    assert.equal(legacy, path.join('X:', 'Usuario', '.pelis-bot', 'config.json'));
  });

  it('usa la nueva si existe, aunque también esté la vieja', () => {
    const { home, current } = fakeHome({ current: { mailboxUrl: 'https://nuevo.example' }, legacy: { mailboxUrl: 'https://viejo.example' } });
    assert.equal(findBotConfig({ home }), current);
    assert.equal(readBotConfig({ home }).mailboxUrl, 'https://nuevo.example');
  });

  it('sin la nueva, usa la vieja', () => {
    const { home, legacy } = fakeHome({ legacy: { mailboxUrl: 'https://viejo.example' } });
    assert.equal(findBotConfig({ home }), legacy);
    assert.equal(readBotConfig({ home }).mailboxUrl, 'https://viejo.example');
  });

  it('sin ninguna, no hay configuración', () => {
    const { home } = fakeHome();
    assert.equal(findBotConfig({ home }), null);
    assert.equal(readBotConfig({ home }), null);
  });

  it('un archivo roto cuenta como sin configuración, y no cae a la vieja', () => {
    const { home } = fakeHome({ current: '{ roto', legacy: { mailboxUrl: 'https://viejo.example' } });
    assert.equal(readBotConfig({ home }), null);
    assert.equal(readBotConfig({ home: fakeHome({ current: '[1, 2]' }).home }), null);
  });

  it('solo lee: no crea la carpeta nueva ni toca la vieja', () => {
    const { home, current, legacy } = fakeHome({ legacy: { mailboxUrl: 'https://viejo.example' } });
    const before = fs.readFileSync(legacy, 'utf8');
    readBotConfig({ home });
    createPortReader({ home })();
    assert.equal(fs.existsSync(path.dirname(current)), false);
    assert.equal(fs.readFileSync(legacy, 'utf8'), before);
  });

  it('el buzón se lee de la nueva, de la vieja o de ninguna', async () => {
    const reply = async (url) => (url.startsWith('https://nuevo.example') ? Response.json({ movies: [{ id: 1 }], series: [] }) : Response.json({ movies: [{ id: 2 }], series: [] }));
    const readFrom = (home) => createMailboxReader({ file: () => findBotConfig({ home }), fetchImpl: reply })();
    const both = fakeHome({ current: { mailboxUrl: 'https://nuevo.example', mailboxKey: 'k' }, legacy: { mailboxUrl: 'https://viejo.example', mailboxKey: 'k' } });
    assert.deepEqual((await readFrom(both.home)).movies, [{ id: 1 }]);
    const old = fakeHome({ legacy: { mailboxUrl: 'https://viejo.example', mailboxKey: 'k' } });
    assert.deepEqual((await readFrom(old.home)).movies, [{ id: 2 }]);
    let asked = false;
    const none = fakeHome();
    const nothing = await createMailboxReader({ file: () => findBotConfig({ home: none.home }), fetchImpl: async () => ((asked = true), Response.json({})) })();
    assert.equal(nothing, null);
    assert.equal(asked, false);
  });

  it('si la carpeta nueva aparece con la app abierta, se usa sin reiniciar', async () => {
    const { home, current } = fakeHome({ legacy: { mailboxUrl: 'https://viejo.example', mailboxKey: 'k' } });
    let clock = 0;
    const asked = [];
    const read = createMailboxReader({ file: () => findBotConfig({ home }), now: () => clock, fetchImpl: async (url) => (asked.push(url), Response.json({ movies: [], series: [] })) });
    await read();
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.writeFileSync(current, JSON.stringify({ mailboxUrl: 'https://nuevo.example', mailboxKey: 'k' }));
    clock += 61_000;
    await read();
    assert.deepEqual(asked, ['https://viejo.example/api/waiting', 'https://nuevo.example/api/waiting']);
  });

  it('el asistente da el bot por instalado con la nueva o con la vieja', async () => {
    const run = async () => '';
    for (const [setup, installed] of [[{ current: {} }, true], [{ legacy: {} }, true], [{}, false]]) {
      const { home } = fakeHome(setup);
      const config = { ...DEFAULT_CONFIG, services: {}, tailscaleExe: path.join(home, 'no-hay-tailscale.exe') };
      const detect = createDetector(config, { run, timeoutMs: 200, mailboxFile: () => findBotConfig({ home }) });
      const [, body] = await detect();
      assert.equal(body.servers.bot.installed, installed, JSON.stringify(setup));
    }
  });
});

describe('puertos de los programas', () => {
  it('sin sección ports, los de siempre', () => {
    assert.deepEqual(resolvePorts(null), DEFAULT_PORTS);
    assert.deepEqual(resolvePorts({}), DEFAULT_PORTS);
    assert.deepEqual({ ...DEFAULT_PORTS }, { jellyfin: 8096, radarr: 7878, sonarr: 8989, prowlarr: 9696, qbittorrent: 8080, bazarr: 6767, seerr: 5055 });
    assert.deepEqual(PORT_IDS, ['jellyfin', 'radarr', 'sonarr', 'prowlarr', 'qbittorrent', 'bazarr', 'seerr']);
  });

  it('usa los elegidos', () => {
    const chosen = { jellyfin: 18096, radarr: 17878, sonarr: 18989, prowlarr: 19696, qbittorrent: 18080, bazarr: 16767, seerr: 15055 };
    assert.deepEqual(resolvePorts({ ports: chosen }), chosen);
    assert.deepEqual(resolvePorts({ ports: { seerr: 1024 } }), { ...DEFAULT_PORTS, seerr: 1024 });
    assert.deepEqual(resolvePorts({ ports: { seerr: 65535 } }), { ...DEFAULT_PORTS, seerr: 65535 });
  });

  it('los inválidos caen al de siempre, uno por uno', () => {
    for (const bad of [1023, 65536, 0, -8096, 8096.5, '8097', null, true, [8097], { port: 8097 }, Number.NaN]) {
      assert.deepEqual(resolvePorts({ ports: { jellyfin: bad, radarr: 17878 } }), { ...DEFAULT_PORTS, radarr: 17878 }, String(bad));
    }
    for (const ports of ['8096', [8096], null, 42]) assert.deepEqual(resolvePorts({ ports }), DEFAULT_PORTS, JSON.stringify(ports));
  });

  it('se leen del archivo, nuevo o viejo, y un cambio se ve sin reiniciar', () => {
    const { home, current } = fakeHome({ current: { ports: { seerr: 15055 } }, legacy: { ports: { seerr: 25055 } } });
    let clock = 0;
    const read = createPortReader({ home, everyMs: 5000, now: () => clock });
    assert.equal(read().seerr, 15055);
    fs.writeFileSync(current, JSON.stringify({ ports: { seerr: 16055 } }));
    assert.equal(read().seerr, 15055); // Dentro de los 5 s, la misma lectura.
    clock += 5000;
    assert.equal(read().seerr, 16055);
    assert.equal(createPortReader({ home: fakeHome({ legacy: { ports: { radarr: 17878 } } }).home })().radarr, 17878);
    assert.deepEqual(createPortReader({ home: fakeHome().home })(), DEFAULT_PORTS);
  });

  it('el backend arma las direcciones con 127.0.0.1 y el puerto de cada programa', () => {
    for (const id of PORT_IDS) {
      const service = DEFAULT_CONFIG.services[id];
      assert.equal(service.url, `http://127.0.0.1:${service.port}`, id);
      assert.ok(service.port >= 1024 && service.port <= 65535, id);
    }
    // Copiar los servicios (como hacen los tests) conserva la lectura al usarlos.
    const copy = { ...DEFAULT_CONFIG.services };
    assert.equal(copy.radarr, DEFAULT_CONFIG.services.radarr);
  });

  it('la app de Windows solo abre los puertos elegidos', () => {
    const ports = resolvePorts({ ports: { seerr: 15055, jellyfin: 18096 } });
    assert.equal(isSeerrUrl('http://192.168.1.20:15055', ports), true);
    assert.equal(isSeerrUrl('http://192.168.1.20:5055', ports), false);
    assert.equal(isServiceUrl('http://192.168.1.20:18096', ports), true);
    assert.equal(isServiceUrl('http://192.168.1.20:8096', ports), false);
    assert.equal(isServiceUrl('http://192.168.1.20:7878', ports), true); // Radarr sigue con el de siempre.
    assert.equal(isServiceUrl('http://8.8.8.8:18096', ports), false);
    assert.equal(isServiceUrl('http://192.168.1.20:8787', ports), false);
  });
});
