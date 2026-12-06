import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createApp, createFolderFixer, grantModifyScript, listen, serviceAccountForAcl } from '../backend/server.js';

// Everything is a double: never a real Radarr, Sonarr, qBittorrent, folder or permission of this PC.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lpmc-carpeta-'));
const keyFile = path.join(tmp, 'config.xml');
fs.writeFileSync(keyFile, '<Config><ApiKey>clave-de-ejemplo</ApiKey></Config>');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const NOTICE = {
  source: 'RemotePathMappingCheck',
  type: 'error',
  message: 'Download client qBittorrent places downloads in D:\\Media\\Descargas\\radarr but Radarr cannot see this directory.',
};
const FOLDER = 'D:\\Media\\Descargas\\radarr';

const config = {
  services: {
    radarr: { url: 'http://radarr.ejemplo', keyFile },
    sonarr: { url: 'http://sonarr.ejemplo', keyFile },
    qbittorrent: { url: 'http://qbittorrent.ejemplo' },
  },
  httpTimeoutMs: 1000,
  commandTimeoutMs: 1000,
};

/**
 * A fake Radarr + qBittorrent + Windows. `clearsWhen()` says if the notice is gone at each health read.
 * Records every call, folder created and command run.
 */
function world({
  clearsWhen = () => false,
  host = 'localhost',
  mappings = [],
  savePath = 'D:\\Media\\Descargas',
  categories = { radarr: { name: 'radarr', savePath: '' } },
  folders = new Set(['D:\\', 'D:\\Media\\Descargas', FOLDER]),
  startName = 'NT AUTHORITY\\LocalService',
  icacls = 'exit:0',
  clients,
} = {}) {
  const state = { calls: [], made: [], scripts: [], checks: 0, granted: false };
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (url, options = {}) => {
    const { pathname } = new URL(url);
    state.calls.push(`${options.method ?? 'GET'} ${url.startsWith('http://qbittorrent') ? 'qbt' : 'radarr'}${pathname}`);
    if (url.startsWith('http://qbittorrent')) {
      if (pathname === '/api/v2/app/preferences') return json({ save_path: savePath });
      if (pathname === '/api/v2/torrents/categories') return json(categories);
      return json({}, 404);
    }
    assert.equal(options.headers['X-Api-Key'], 'clave-de-ejemplo');
    if (pathname === '/api/v3/command' && options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), { name: 'CheckHealth' });
      state.checks += 1;
      return json({ id: 7, status: 'queued' });
    }
    if (pathname === '/api/v3/command/7') return json({ id: 7, status: 'completed' });
    if (pathname === '/api/v3/health') return json(clearsWhen(state) ? [] : [NOTICE]);
    if (pathname === '/api/v3/downloadclient') {
      return json(clients ?? [{ enable: true, implementation: 'QBittorrent', fields: [{ name: 'host', value: host }, { name: 'movieCategory', value: 'radarr' }] }]);
    }
    if (pathname === '/api/v3/remotepathmapping') return json(mappings);
    if (pathname === '/api/v3/rootfolder') return json([{ path: 'F:\\Movies\\_inbox' }]);
    return json({}, 404);
  };
  const run = async (file, args) => {
    const script = args.at(-1);
    state.scripts.push(script);
    if (script.includes('Win32_Service')) return JSON.stringify(startName ? { StartName: startName } : null);
    if (script.includes('icacls')) {
      state.granted = icacls === 'exit:0';
      return icacls;
    }
    throw new Error('inesperado');
  };
  const fixer = createFolderFixer(config, {
    fetchImpl,
    run,
    exists: (folder) => folders.has(folder),
    mkdir: (folder) => {
      state.made.push(folder);
      folders.add(folder);
    },
    sleep: async () => {},
    pollMs: 0,
  });
  return { fixer, state };
}

describe('Solucionar "no ve la carpeta de descargas"', () => {
  it('si era pasajero, alcanza con pedirle que revise de nuevo', async () => {
    const { fixer, state } = world({ clearsWhen: (s) => s.checks >= 1 });
    const [status, body] = await fixer.check('radarr');
    assert.equal(status, 200);
    assert.equal(body.fixed, true);
    assert.match(body.message, /Listo, era pasajero/);
    assert.equal(state.checks, 1);
    assert.deepEqual(state.made, []);
    assert.deepEqual(state.scripts, [], 'no corre nada en Windows');
  });

  it('si falta la carpeta de qBittorrent, la crea dentro de la de descargas y vuelve a revisar', async () => {
    const folders = new Set(['D:\\', 'D:\\Media\\Descargas']);
    const { fixer, state } = world({ folders, clearsWhen: () => folders.has(FOLDER) });
    const [, body] = await fixer.check('radarr');
    assert.equal(body.fixed, true);
    assert.deepEqual(state.made, [FOLDER]);
    assert.equal(state.checks, 2);
    assert.match(body.message, /faltaba la carpeta/);
  });

  it('la carpeta propia de la categoría en qBittorrent manda sobre la de siempre', async () => {
    const folders = new Set(['D:\\', 'D:\\Media\\Descargas']);
    const categories = { radarr: { name: 'radarr', savePath: 'Peliculas' } };
    const { fixer, state } = world({ folders, categories, clearsWhen: () => folders.has('D:\\Media\\Descargas\\Peliculas') });
    assert.equal((await fixer.check('radarr'))[1].fixed, true);
    assert.deepEqual(state.made, ['D:\\Media\\Descargas\\Peliculas']);
  });

  it('si la carpeta existe y sigue, explica qué permiso falta sin cambiar nada', async () => {
    const { fixer, state } = world();
    const [, body] = await fixer.check('radarr');
    assert.equal(body.fixed, false);
    assert.equal(body.canGrant, true);
    assert.equal(body.folder, FOLDER);
    assert.equal(body.account, 'NT AUTHORITY\\LocalService');
    assert.match(body.message, /permiso de Modificar/);
    assert.deepEqual(state.made, []);
    assert.ok(state.scripts.every((script) => !script.includes('icacls')), 'solo lee la cuenta del servicio');
    assert.match(state.scripts[0], /Name=''Radarr''/);
  });

  it('el permiso: icacls con UAC solo sobre esa carpeta, para la cuenta del servicio, y revisa de nuevo', async () => {
    const { fixer, state } = world({ clearsWhen: (s) => s.granted });
    const [status, body] = await fixer.grant('radarr');
    assert.equal(status, 200);
    assert.equal(body.fixed, true);
    const script = state.scripts.find((item) => item.includes('icacls'));
    assert.match(script, /-Verb RunAs/);
    assert.ok(script.includes(`"${FOLDER}" /grant "*S-1-5-19:(OI)(CI)M"`), script);
    assert.ok(!/F:\\/.test(script), 'nunca la biblioteca');
  });

  it('si se cancela el cartel de Windows, lo dice y no sigue', async () => {
    const { fixer, state } = world({ icacls: 'cancelled' });
    const [status, body] = await fixer.grant('radarr');
    assert.equal(status, 409);
    assert.match(body.error, /canceló/);
    assert.equal(state.checks, 1, 'no vuelve a revisar');
  });

  it('qBittorrent en otra computadora o una ruta mapeada: lo explica y no toca nada', async () => {
    for (const options of [{ host: '192.168.0.50' }, { mappings: [{ host: 'localhost', remotePath: '/downloads/', localPath: 'D:\\Media\\Descargas\\' }] }]) {
      const { fixer, state } = world({ ...options, folders: new Set(['D:\\']) });
      const [, body] = await fixer.check('radarr');
      assert.equal(body.canGrant, false);
      assert.match(body.message, /otra computadora|mapeo/);
      assert.deepEqual(state.made, []);
      assert.deepEqual(state.scripts, []);
      assert.equal((await fixer.grant('radarr'))[0], 409);
      assert.ok(state.scripts.every((script) => !script.includes('icacls')));
    }
  });

  it('nunca dentro de la biblioteca, fuera de la carpeta de descargas, en red o en una unidad que no existe', async () => {
    const cases = [
      [{ savePath: 'F:\\Movies' }, /biblioteca/],
      [{ categories: { radarr: { name: 'radarr', savePath: 'E:\\Otra' } }, folders: new Set(['D:\\', 'E:\\']) }, /fuera de la carpeta de descargas/],
      [{ savePath: '\\\\nas\\descargas' }, /de red o remota/],
      [{ savePath: 'Z:\\Descargas', folders: new Set(['D:\\']) }, /unidad que no existe/],
    ];
    for (const [options, expected] of cases) {
      const { fixer, state } = world({ folders: new Set(['D:\\', 'F:\\']), ...options });
      const [, body] = await fixer.check('radarr');
      assert.equal(body.canGrant, false, JSON.stringify(options));
      assert.match(body.message, expected);
      assert.deepEqual(state.made, []);
      assert.deepEqual(state.scripts, []);
    }
  });

  it('con LocalSystem un permiso no lo arregla: no lo ofrece', async () => {
    const { fixer } = world({ startName: 'LocalSystem' });
    const [, body] = await fixer.check('radarr');
    assert.equal(body.canGrant, false);
    assert.match(body.message, /LocalSystem/);
  });

  it('Sonarr usa su propia categoría y su servicio', async () => {
    const { fixer, state } = world({
      clients: [{ enable: true, implementation: 'QBittorrent', fields: [{ name: 'host', value: '127.0.0.1' }, { name: 'tvCategory', value: 'tv-sonarr' }] }],
      folders: new Set(['D:\\', 'D:\\Media\\Descargas', 'D:\\Media\\Descargas\\tv-sonarr']),
    });
    const [, body] = await fixer.check('sonarr');
    assert.equal(body.folder, 'D:\\Media\\Descargas\\tv-sonarr');
    assert.match(state.scripts[0], /Name=''Sonarr''/);
    assert.equal((await fixer.check('prowlarr'))[0], 404);
  });

  it('cuentas y comandos seguros', () => {
    assert.equal(serviceAccountForAcl('NT AUTHORITY\\LocalService'), '*S-1-5-19');
    assert.equal(serviceAccountForAcl('NT AUTHORITY\\NetworkService'), '*S-1-5-20');
    assert.equal(serviceAccountForAcl('.\\usuario'), 'usuario');
    assert.equal(serviceAccountForAcl('LocalSystem'), null);
    assert.equal(serviceAccountForAcl("x'; rm"), null);
    assert.throws(() => grantModifyScript("D:\\Media\\Descargas\\a'b", '*S-1-5-19'));
    assert.throws(() => grantModifyScript('D:\\Media\\$x', '*S-1-5-19'));
    assert.throws(() => grantModifyScript('\\\\nas\\x', '*S-1-5-19'));
  });
});

describe('ruta de Solucionar', () => {
  const servers = [];
  after(() => servers.forEach((server) => server.close()));
  const ORIGIN = 'app://lp-media-center';

  async function start() {
    const calls = [];
    const folders = {
      check: async (id) => (calls.push(['check', id]), [200, { ok: false, fixed: false }]),
      grant: async (id) => (calls.push(['grant', id]), [200, { ok: true, fixed: true }]),
    };
    const auth = { verifyAdmin: ({ password } = {}) => (password === 'buena' ? [200, { ok: true }] : [401, { code: 'wrong-password', error: 'No' }]), adminInfo: () => null };
    const server = createApp(async () => ({}), { allowedOrigins: [ORIGIN], auth, folders });
    const { port } = await listen(server, '127.0.0.1', 0);
    servers.push(server);
    const post = async (route, body, headers = { Origin: ORIGIN }) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
      return { status: response.status, json: await response.json() };
    };
    return { calls, post };
  }

  it('revisar desde la app; dar permiso pide la contraseña de administrador', async () => {
    const { calls, post } = await start();
    assert.equal((await post('/api/parts/radarr/fix-download-folder', { step: 'check' }, {})).status, 403, 'sin origen de la app');
    assert.equal((await post('/api/parts/radarr/fix-download-folder', { step: 'check' })).status, 200);
    assert.equal((await post('/api/parts/radarr/fix-download-folder', { step: 'grant', password: 'mala' })).status, 401);
    assert.equal((await post('/api/parts/sonarr/fix-download-folder', { step: 'grant', password: 'buena' })).status, 200);
    assert.equal((await post('/api/parts/prowlarr/fix-download-folder', { step: 'check' })).status, 404);
    assert.deepEqual(calls, [['check', 'radarr'], ['grant', 'sonarr']]);
  });
});
