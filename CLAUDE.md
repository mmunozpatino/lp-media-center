# LP Cine Vault

Nombre elegido por la usuaria (LP es ladyPurple, su tag). Se ve en la interfaz (constante `PRODUCT_NAME`), en el acceso directo
y la lista de programas de Windows, y en el nombre de la app de Android. `productName` y la carpeta del repo siguen como
"LP Media Center": cambiarlos movería el `.exe`, y la regla de firewall y el inicio con Windows están atados a esa ruta.

App de administración del servidor casero de películas y series. Se instala en Android y Windows, y
muestra el estado de cada programa, qué se está bajando y da acceso a Seerr. Este proyecto se
conversa en español.

El servidor y el bot de Telegram se documentan en `C:\Develop\Media Center\pelis-bot\CLAUDE.md`. Este repo no los
reemplaza. Estado al 2026-11-06: instalada en esta PC, con backend abierto a la LAN y Tailscale tras login y emparejamiento. APK de prueba generado y probado en emulador, todavía sin probar en un celular real.

**Nunca guardes acá tokens, claves ni contraseñas.** No pidas al usuario que los pegue en el chat:
indicale qué dato cargar y en qué pantalla o terminal.

## Comandos
Desde `C:\Develop\Media Center\lp-media-center`, con Node 22 o más nuevo:

| Comando | Qué hace |
|---|---|
| `npm install` | Instala dependencias y baja el binario de Electron |
| `npm start` | Abre backend y app juntos; al cerrar la app, corta el backend |
| `npm run backend` | Solo el backend, en `http://127.0.0.1:8787/api/status` |
| `npm run app` | Solo la app, sin empaquetar |
| `npm test` | Tests del backend y la interfaz, con programas simulados |
| `npm run dist` | Genera el instalador `dist\LP Media Center Setup 0.1.0.exe` con electron-builder |
| `npm run apk` | Genera `dist\LP Media Center.apk`, firmado con la clave de depuración. Gradle solo corre desde una pestaña del panel Terminal |

Para actualizar la app de Windows: `npm run dist` y, desde el panel Terminal, `scripts\reinstalar.ps1`. Las reglas de firewall están en `scripts\firewall.ps1`.

La app instalada lanza su propio backend y se registra para abrirse al iniciar Windows. Sin empaquetar (`npm run app`) no hace
ninguna de las dos cosas.

**Segundo plano y bandeja** (pedido de la usuaria el 2026-12-05): se registra con `--hidden` (`electron/startup.cjs`, tests en
`test/startup.test.js`) y, abierta así, crea la ventana sin mostrarla. Siempre hay ícono en la bandeja (`build/icon.png`, que va
en `files`): clic o "Abrir LP Cine Vault" la muestra; "Salir" la cierra de verdad (el backend sigue). Abrirla otra vez (menú Inicio)
la muestra aunque esté oculta. Instalada, la X la esconde en la bandeja; `app.quit()` (Salir, "Actualizar ahora") y el cierre de
sesión de Windows (`session-end`) sí la cierran. Sin empaquetar, la X cierra como antes, para que `npm start` corte el backend.
Probado sin empaquetar: con `--hidden` no aparece ventana y abrirla de nuevo la muestra. **Sin probar:** la X y "Salir" en la app
instalada, el arranque real con Windows y el aspecto del ícono en la bandeja.

## Código
**Decisión del usuario:** el backend es un solo script de Node, solo con módulos nativos, sin dependencias de
npm ni framework. La interfaz es un solo archivo, sin framework. La app y el backend no tienen dependencias
en ejecución. Electron y Capacitor son la base de cada app; electron-builder y las herramientas de Capacitor son solo para construir.

- `backend/server.js`: todo el backend, con las rutas al principio.
- `backend/ports.cjs`: único módulo aparte del backend (lo comparten el backend, con `import`, y Electron, con `require`;
  por eso es CommonJS). Dice dónde está la configuración del bot y qué puerto usa cada programa (ver "Configuración del bot
  y puertos").
- `ui/index.html`: toda la interfaz, la misma en Windows y Android. Solo su sección "Conexión" conoce la dirección
  de la PC, y ahí está la búsqueda. La sección "Protocolo" no toca el DOM y se prueba con Node.
- `android/`: proyecto de Capacitor. `LpNetworkPlugin.java` da la IP del Wi-Fi y abre webs en el navegador. No se importa
  `@capacitor/core` en la interfaz: se usa `Capacitor.nativePromise` del puente nativo.
- `electron/`: sirve `ui/` como `app://lp-media-center` y abre Seerr en su propia ventana.
- `electron/backend.cjs`: lanza `backend/server.js` con el mismo `.exe` y `ELECTRON_RUN_AS_NODE=1`, como proceso aparte. Sigue
  vivo al cerrar la ventana; si el puerto está ocupado, termina solo.
- `backend/package.json`: solo marca el módulo ESM. El backend va desempaquetado en `app.asar.unpacked`, donde no se ve el
  `package.json` de la raíz.
- El instalador es NSIS, por usuario y sin administrador. No lleva firma. Ícono: el carrete del logo (`build/icono.svg`);
  `npx electron scripts/iconos.cjs` genera `build/icon.png` (Windows) y los `mipmap-*` de Android, que quedan commiteados.
- `GET /api/status` devuelve `generatedAt`, `network` (`lanIp`, `tailscaleIp`), `parts`, `downloads`, `requests`
  y `disks`. Cada parte tiene `state`: `ok`, `warning`, `down` (no responde) o `error` (responde, pero no se pudo
  leer), y `control`, que es `null` si no se puede frenar ni levantar.
- `POST /api/parts/<id>/stop` o `/start` responde `ok` y `message`. Solo se acepta con el `Origin` de la app.
- `POST /api/parts/<radarr|sonarr|prowlarr>/update` y `GET` de la misma ruta: actualizar con el actualizador propio del
  programa (ver "Actualizar Radarr, Sonarr y Prowlarr").
- `GET /api/library` y `GET /api/library/<movie|tv>/<id>`: la sección Library (ver "Qué hace la app"). Solo GET, con la sesión de
  siempre desde la red.

## Configuración del bot y puertos
Contrato común con pelis-bot, media-bot y lp-jellyfin-admin (2026-12-05). Código en `backend/ports.cjs`, tests en
`test/ports.test.js` (siempre con carpetas temporales, nunca la carpeta real del usuario).
- **Ruta:** `%USERPROFILE%\.cine-vault\config.json` (carpeta oculta; en Linux `~/.cine-vault/config.json`). Si no existe y la
  vieja `%USERPROFILE%\.pelis-bot\config.json` sí, se usa la vieja. Si existe la nueva pero está rota, no se cae a la vieja.
  **LP Cine Vault solo lee este archivo:** no crea `.cine-vault`, no copia ni toca la vieja (la migración la hacen las partes
  que escriben ahí). Se busca en cada lectura (`findBotConfig`), así la mudanza se ve sin reiniciar.
- **Puertos (`ports`, opcional):** `jellyfin`, `radarr`, `sonarr`, `prowlarr`, `qbittorrent`, `bazarr` y `seerr`, cada uno un
  entero entre 1024 y 65535. Si falta o no es válido (texto, decimal, fuera de rango), el de siempre: Jellyfin 8096, Radarr
  7878, Sonarr 8989, Prowlarr 9696, qBittorrent 8080, Bazarr 6767, Seerr 5055. Siempre en 127.0.0.1. El 8787 propio no cambia.
- **Cuándo se leen:** `currentPorts()` relee el archivo como mucho cada 5 s. En el backend, `port` y `url` de cada servicio de
  `DEFAULT_CONFIG.services` son getters (`localService`), así que todo lo que arma direcciones (estado, colas, qBittorrent,
  pausa, Library, Jellyfin, actualizar, borrar, importar, detector) usa el puerto vigente sin reiniciar.
- **Android y la interfaz** nunca leen el archivo: cada parte de `/api/status` trae su `port`, y la flecha, "Abrir Seerr" y
  "Abrir en Jellyfin" arman la dirección con él (sin `port`, "Abrir en Jellyfin" no aparece).
- **Electron:** `electron/seerr-url.cjs` toma los puertos de `ports.cjs` en cada pedido para decidir qué webs abre.
- **Scripts de PowerShell:** `scripts/firewall.ps1` (regla `Seerr (Tailscale)`) y `scripts/set-jellyfin-key.ps1` leen el
  puerto con la misma regla. Si Seerr cambia de puerto, hay que volver a correr `firewall.ps1` (con administrador y el OK de la
  usuaria) para que la regla de Tailscale lo siga.

## Seguridad del backend
Escucha en `0.0.0.0`, solo IPv4, porque la PC tiene IPv6 público.
- **Desde esta PC:** sin login. La configuración (`/api/setup`) solo se acepta desde acá y con `Origin` de la app.
- **Desde la red:** rechaza direcciones que no sean privadas o de Tailscale, y exige sesión. El `Host` tiene que ser una IP
  privada o `localhost`, lo que frena el DNS rebinding. Orígenes: `app://lp-media-center` y `http://localhost` de Android. Nunca `*` ni `null`.
- **Datos:** `~/.lp-media-center/auth.json`, fuera del repo y de AppData: hash scrypt, secretos de dispositivos y hash de sesiones.
- **Emparejar:** código de 12 caracteres que se crea en la app de Windows, de un solo uso, 10 minutos, se anula a los 5 errores.
  La PC prueba que lo conoce con un HMAC antes de que el celular mande nada, y el secreto viaja cifrado con él.
  El código se puede copiar y trae un QR (generador propio en la sección "QR" de la interfaz) con
  `lpcinevault://emparejar?codigo=…&pc=<IP>`. En Android, "Escanear QR" usa el lector de Google Play Services
  (`play-services-code-scanner`, única dependencia nativa agregada; no pide permiso de cámara), y si la cámara abre
  ese enlace, la app llega con los datos cargados pero no empareja sola. Cada dispositivo tiene nombre: se elige al
  emparejar y se cambia desde la PC (`/api/setup/devices/<id>/rename`). Sin probar con una cámara real: en el emulador
  se probó el enlace con `adb` y que el lector abre y se cierra.
- **Entrar:** `/api/identify` prueba que es la PC antes de mandar la contraseña. Sesión de 30 días; 5 errores frenan un minuto.
- **Administrador de LP Cine Vault** (pedido de la usuaria el 2026-11-13, porque "la contraseña del panel" le daba incorrecta y no
  sabía cuál era): usuario y contraseña en `auth.json` (hash scrypt). Con ellos entran los celulares, y `verifyAdmin` los pide
  para borrar pedidos, autorizar códigos de Jellyfin y desconectar dispositivos; la ventana dice "Contraseña de administrador
  (<usuario>)". `GET /api/status` trae `admin: { configured, user }`, nunca el hash. Sin administrador, la app de la PC muestra
  "Creá el administrador" (usuario, contraseña y repetición) y no deja usar nada más; en el celu, el login dice que falta
  configurarlo en la PC. **Recuperar:** Settings → "Administrador de LP Cine Vault" → "Restablecer contraseña", sin saber la
  anterior (solo desde la app de la PC, que es de confianza local), con confirmación; cierra las sesiones de los celulares y
  borra los bloqueos. Errores con `code`: `admin-missing` (403), `wrong-password` (401, con `attemptsLeft`) y `locked` (429, con
  `retryInSeconds`); el quinto error ya bloquea. Tests en `test/admin.test.js`. Ninguna prueba creó la contraseña de
  `~/.lp-media-center/auth.json`: todas usan archivos temporales (revisado en el historial el 2026-11-13).
- **Firewall:** `scripts/firewall.ps1` crea `LP Media Center (LAN y Tailscale)`, atada al `.exe`, y `Seerr (Tailscale)`, en perfil Privado. Si se cancela el cartel de Windows al abrir el puerto, se crean reglas de bloqueo que ganan sobre el permiso: ese script las borra. Sin probar desde otro equipo. Bazarr y qBittorrent no tienen regla
  de LAN: la flecha desde el celu solo los abre por Tailscale.

## Reglas que puso el usuario
- Usar instaladores o paquetes oficiales.
- Dejar los servicios iniciando con la PC.
- Proteger las interfaces web con usuario y contraseña, y no exponerlas a internet.
- Limitar el acceso a la PC, la red local y Tailscale. Nunca abrir puertos en el router.
- No mover, renombrar ni borrar nada de la biblioteca. **Única excepción:** borrar un pedido desde la app (ver "Borrar un
  pedido"), que la usuaria pidió y confirmó el 2026-11-09 porque solo ella controla la app.
- Pedir confirmación antes de cambios importantes, permisos de administrador o reglas de firewall.
- No agregar indexadores: de eso se encarga el usuario.

## Diseño acordado
```text
En casa:  App --HTTP por la LAN----------> IP actual de la PC:8787 --> backend --> programas
Afuera:   App --HTTP dentro de Tailscale-> <IP de Tailscale>:8787    --> backend --> programas
```
- **Apps:** una sola interfaz web, empaquetada con Capacitor (APK de Android) y Electron (Windows). En
Windows es un instalador NSIS. La interfaz va dentro
  de la app, para poder avisar si no llega a la PC.
- **Sin PWA:** una PWA no se instala desde HTTP en la LAN, y en casa la app tiene que funcionar sin
  Tailscale. Por eso tampoco se usa Tailscale Serve.
- **Backend:** Node en la PC, iniciado con la sesión. Lee las claves de cada programa localmente y
  ninguna sale de la PC. Puerto previsto: 8787, libre al 2026-11-05.
- **Conexión:** la IP de la LAN no es fija: la PC la toma por DHCP y el usuario no tiene acceso al
  router para reservarla. La app no depende de ninguna IP de LAN escrita en el código:
  1. Prueba la última IP que funcionó y Tailscale a la vez. Si responden las dos, usa la LAN.
  2. Si conecta por Tailscale, el backend le informa su IP de LAN actual y la app la guarda.
  3. Si no responde ninguna, busca en la red: prueba el puerto 8787 en las 254 direcciones de su propia
     subred `/24`, de a pocas por vez y con timeout corto.
  4. Solo acepta el equipo que responda bien el desafío del emparejamiento. El secreto nunca se envía.
- **Límite de la búsqueda:** es automática solo en la subred donde ya encontró la PC. En otra subred,
  solo con el botón "Buscar PC", para no recorrer redes ajenas.
- **Sin mDNS:** sumaría otra regla de firewall y puede fallar según el router; la búsqueda alcanza.
- **Direcciones que dependen de la IP:** el backend no las fija; la app arma la de Seerr con la dirección
  que esté usando. En Seerr, `externalUrl` de Radarr y Sonarr quedó con `<IP de LAN>`: si la IP cambia,
  solo se rompen sus links, no la conexión, que usa `localhost`.
- **Autenticación:** usuario y contraseña propios del panel.
- **Emparejamiento:** cada dispositivo se empareja una vez con un secreto. La app comprueba con él que
  habla con esta PC antes de mandar la contraseña: en otro Wi-Fi, la misma IP puede ser de otra persona.
- **Cifrado:** Tailscale cifra el tráfico cuando está afuera. En casa la contraseña viaja por HTTP,
  igual que hoy en Radarr o Seerr. Se aceptó para empezar; un certificado propio queda para después.
- **Android:** como la IP de LAN cambia, el HTTP no se puede limitar a dos direcciones. Hay que permitirlo
  y que la app solo lo use hacia direcciones privadas y de Tailscale.
- **Seerr:** se abre dentro de la app con su propia dirección y su propio login, sin iframe.

## Qué hace la app
**Ya está:** ver todo, con cada sección colapsable, pedidos pendientes en una sección aparte, y frenar o
levantar cada programa o todos juntos. Frenar pide confirmación; levantar no.

**Falta:** reintentar una descarga. Lo único que borra archivos es borrar un pedido.

**Library (lo que ya se bajó):** pedido de la usuaria el 2026-11-18, porque lo que llega desaparece de Downloads y de Requests.
`createLibrary` en `backend/server.js`, tests en `test/library.test.js`. Solo lee; en el celu está en "Más". Dos pestañas:
Recientes y Biblioteca. No tiene "buscar otra versión": la usuaria no lo pidió.
- **`GET /api/library`:** una foto que dura 5 minutos (`?refresh=1`, que manda el botón Actualizar en esa vista, la rehace si tiene
  más de 30 s) y se descarta al borrar un pedido. No se lee en `/api/status`. Lee Radarr `/movie` y `/history/since` (30 días),
  Sonarr `/series`, `/episodefile?seriesId=` por serie (de a 4) y `/history/since` de siempre, Seerr `/request?filter=all` y, si hay
  clave, Jellyfin `/Items` (películas y series, con `ProviderIds` y `Path`). Si uno falla, lo informa en `errors` y muestra el resto.
  Con la biblioteca real (2026-11-18, solo lectura): 279 títulos, 30 recientes, 113 KB, unos 260 ms.
- **Recientes:** los `downloadFolderImported` de los últimos 30 días cuyo archivo sigue siendo el actual (lo reemplazado o borrado no
  sale), lo más nuevo arriba. Capítulos de la misma serie del mismo día (hora de la PC) van en una tarjeta. **Biblioteca:** todo lo
  que tiene archivo, por fecha de llegada (`dateAdded` del archivo; en series, el último), con búsqueda por título y año sin tildes,
  de a 60 con "Mostrar más". Avisos, buscador y lista no se reemplazan al llegar datos, para no sacarle el foco al buscador.
- **Origen y papelera:** la regla del borrado (película monitoreada en su carpeta de `F:\Movies\_inbox`; serie monitoreada en su
  carpeta de `F:\Series` con algún archivo actual importado de una descarga). Si la cumple: `seerr` si Seerr la tiene pedida, si no
  `telegram`, y la papelera usa el id `cola-<movie|tv>-<tmdbId>` (o `radarr-|sonarr-<id>`) del borrado de siempre, que vuelve a
  comprobar todo. Si no: `none` ("Sin pedido"), sin papelera, y el borrado igual lo rechaza con 409 (está en los tests).
  Borrar una tarjeta de serie borra todos los episodios pedidos de esa serie, como en Requests: el diálogo lista los archivos.
- **Abrir en Jellyfin:** `<dirección que usa la app>:<puerto de Jellyfin>/web/#/details?id=&serverId=`, con el item buscado por carpeta y después
  por TMDB o TVDB. Sin clave o sin encontrarlo, abre `#/search?query=<título>`. Pasa por `window.open(url, 'navegador')` y
  `isServiceUrl`, sin cambios en `electron/seerr-url.cjs`. Las dos rutas salen de la web de Jellyfin 12.4 de esta PC.
- **Ver detalles (`/api/library/<movie|tv>/<id>[?files=…]`):** se pide al abrir el panel. Torrent (el `grabbed` con el mismo
  `downloadId` que la importación), release, carpeta, archivos, tamaño, calidad, video, audio (`mediaInfo.audioLanguages`) y
  subtítulos de Bazarr (`/api/movies?radarrid[]=` o `/api/episodes?seriesid[]=`: idiomas, si son externos, en cuántos episodios y qué
  falta). Si Bazarr no responde, lo dice en amarillo y muestra los subtítulos que trae el archivo según Radarr o Sonarr.
- **Probado:** tests con programas simulados; lectura real de la foto y de los detalles contra los programas de esta PC; la interfaz
  en Electron con datos simulados a 412 px (`?celular`) y 1600 px, y las otras secciones comparadas píxel por píxel con la versión
  anterior (en Windows cambia solo la barra lateral). **Sin probar:** borrar desde Library en real, abrir Jellyfin desde un celular
  real y la búsqueda de Jellyfin cuando no encuentra el título.

**Borrar un pedido (la excepción a no tocar la biblioteca):** papelera en cada tarjeta de Requests y de Downloads. Pedido de la
usuaria el 2026-11-09: sacar un pedido de Telegram o de Seerr de todos los pasos a los que llegó, archivo incluido; existe porque
solo ella controla la app. `createRequestRemover` en `backend/server.js`, tests en `test/borrar.test.js`.
- **Contraseña primero:** `POST /api/requests/<id>/plan` con `{ password }` verifica la contraseña del panel (`auth.verifyAdmin`,
  también desde esta PC, 5 errores frenan un minuto) antes de revisar nada. Devuelve el plan (pasos, archivos, notas) y un
  `token` de 3 minutos. `POST /api/requests/<id>/delete` con `{ token }` rehace el plan y solo borra si es idéntico.
- **Ids:** Seerr (número), `radarr-<id>` o `sonarr-<id>` (Telegram), `cola-movie|tv-<tmdbId>` (Downloads; busca además el pedido
  de Seerr) y `buzon-movie|tv-<idDelBuzón>-<tmdbId>` (lo que sigue en el buzón).
- **Qué es un pedido lo decide el backend:** película monitoreada y en su propia carpeta dentro de `F:\Movies\_inbox` (raíz de
  Seerr y del bot; la biblioteca está en las otras carpetas de `F:\Movies`, sin monitorear). Serie monitoreada y en su carpeta
  dentro de `F:\Series`: solo se borran archivos de episodios con `downloadFolderImported` en el historial de Sonarr; la serie
  entera, solo si todos sus archivos entraron así. Si no, borra esos episodios y deja de monitorear los pedidos que faltan.
  Todo archivo tiene que estar dentro de la carpeta del título. Si algo no cumple, 409 y no se toca nada.
- **Pasos, en orden, cortando en el primero que falle y diciendo qué quedó hecho:** buzón del bot
  (`POST /api/requests|series/requests/<id>/cancel` con `mailboxUrl` y `mailboxKey` de `%USERPROFILE%\.cine-vault\config.json` (o la vieja `.pelis-bot`), que
  nunca salen de la PC; si responde `cancelled: false`, vuelve a mirar Radarr o Sonarr tres veces cada 5 s; si el buzón todavía no
  lo acepta, lo dice y no sigue), Seerr (`DELETE /api/v1/request/<id>`), cola (`removeFromClient=true`), Radarr o Sonarr
  (`deleteFiles=true`) y Jellyfin (`POST /Library/Refresh`).
- **Jellyfin:** necesita una clave en `~/.lp-media-center/jellyfin.key`, que todavía no existe: sin ella el paso solo avisa.
- **Lo que espera en el buzón:** `createMailboxReader` lee `GET /api/waiting` (solo lectura, misma clave) como mucho una vez por
  minuto, y `waitingInMailbox` lo suma a `requests` con estado `waiting` e id `buzon-…`. Nunca `/api/pending` ni
  `/api/series/pending`: guardan además la señal de vida del programa de la PC (`agent_seen`). Al 2026-11-09, `/api/waiting` está
  escrito en pelis-bot pero sin publicar: responde 404 y la app no muestra nada de ahí.
- **Dirección del buzón (`isAllowedMailboxUrl`, 2026-12-06):** la clave solo viaja a una dirección `https`, o al buzón del
  **modo simple** del bot (sin Cloudflare: el programa de la PC sirve las mismas rutas en loopback), que se acepta solo como
  `http://127.0.0.1[:puerto]` o `http://localhost[:puerto]` exactos (`isLocalMailboxUrl`). Cualquier otro `http` (LAN,
  `127.0.0.1.evil.com`, con usuario) se rechaza y no se pregunta nada. La usan `createMailboxReader` y `readMailbox` del borrado.
  En modo simple, la tarjeta del bot prendido dice "Bot simple (en esta PC)" (`readWaiting.isLocal()`); la dirección nunca
  llega a la app. Tests en `test/borrar.test.js` y `test/backend.test.js`. Sin probar contra el modo simple real.
- **Sin probar en real:** solo con programas simulados. Probarlo solo con un pedido que elija la usuaria: es irreversible.

**Pantalla de carga:** `#splash` tapa todo al abrir, con el carrete girando y "Conectando con la PC…" (en el celu, "Buscando la
PC…"). Se va con el primer estado, un error (`showFailure`) o cualquier pantalla de `showGate`.

**Importar a mano (solo Windows):** una descarga con `trackedState` `importBlocked` muestra "Importar…" en Downloads. Pasa cuando
Radarr o Sonarr no pueden confirmar el título, por ejemplo con dos años en el nombre (*Obsession.2025.2026…*, 2026-11-09: "release
was matched to movie by ID. Manual Import required"). `createImporter`: `POST /api/imports/<radarr|sonarr>/<downloadId>/plan`
lee la cola y `/manualimport` y propone los archivos (sin muestras); `/run` manda el comando `ManualImport` con el título para el
que se pidió la descarga. Solo desde esta PC y con el origen de la app. No borra nada. La revisión se probó contra Radarr real
con *Obsession*; la importación real no se hizo desde acá: la tiene que hacer la usuaria.

**Jellyfin (vista propia, en "Más" en el celu):** pedido de la usuaria el 2026-11-13. `createJellyfin` en `backend/server.js`,
tests en `test/jellyfin.test.js`. Usa la clave de API de `~/.lp-media-center/jellyfin.key` (de administrador; solo en cabeceras
`Authorization: MediaBrowser Token=…` hacia 127.0.0.1, nunca en una respuesta). Sin clave, la vista explica cómo crearla
(Panel de control → Claves de API) y, en la PC, la guarda con `POST /api/setup/jellyfin-key`, solo si Jellyfin la acepta.
También se puede cargar con `scripts\set-jellyfin-key.ps1` desde una pestaña del panel Terminal: la pide oculta, la prueba contra
`/System/Info` y `/Devices` y deja el archivo legible solo por esta cuenta. Este Jellyfin tiene `EnableLegacyAuthorization=false`:
no acepta `X-Emby-Token` ni `api_key`, solo `Authorization: MediaBrowser Token="…"`.
- `GET /api/jellyfin`: `/QuickConnect/Enabled`, `/Users`, `/Devices`, `/Sessions?activeWithinSeconds=960` (solo lo que se está
  reproduciendo) y `/System/ActivityLog/Entries?limit=30`.
- Con la contraseña del panel (`verifyAdmin`) y el origen de la app: `POST /api/jellyfin/quick-connect` (`{ code, userId }` →
  `/QuickConnect/Authorize?code=&userId=`) y `POST /api/jellyfin/devices/<id>/remove` (`DELETE /Devices?id=`). Nunca se
  desconecta un dispositivo con `AppName` "LP Cine Vault".
- **Probado en real el 2026-11-13 (solo lectura):** con la clave cargada, `GET /api/jellyfin` trajo 3 usuarios, 18 dispositivos
  (todos con app, usuario y fecha), 30 entradas de actividad y el acceso rápido habilitado, sin la clave en la respuesta.
- **Sin probar en real:** autorizar y desconectar. Que una clave de API autorice para otro usuario con `userId` sale del
  código de Jellyfin (las claves cuentan como administrador), sin comprobar. Si falla, se dice; no se guardan contraseñas de
  Jellyfin. Autorizar y desconectar se prueban en real solo si la usuaria lo pide en el momento.

**Actualizar Radarr, Sonarr y Prowlarr:** pedido de la usuaria el 2026-12-02, porque veía en la app los avisos "New update is
available". `createUpdater` en `backend/server.js`, tests al final de `test/backend.test.js` y de `test/ui.test.js`.
- **Qué hay:** lee `/system/status`, `/config/host` (solo `updateMechanism`; el resto, que trae la clave, nunca sale del backend) y
  `/update`, en segundo plano y como mucho cada 6 horas (antes si cambia la versión, o a los 15 min si falló o si el aviso
  `UpdateCheck` del `/health` dice que hay una y la app no la tiene). `/update` de Radarr tardó 31 s una vez: nunca frena el estado.
  Cada parte trae `update: { current, latest, major, releaseDate, canInstall, reason }` o `null`, y `updateJob`. Con la oferta en la
  tarjeta, el aviso `UpdateCheck` se saca de `issues` (y deja de poner la parte en amarillo); en Overview la tile dice "Nueva versión".
- **Por qué no se instalan solas:** al 2026-12-02 eran versiones mayores (Radarr 6 → 7, Prowlarr 2 → 3), y su actualización
  automática las saltea a propósito ("Unable to install major update" en su registro). El pedido manda
  `{ name: 'ApplicationUpdate', installMajorUpdate: <major> }`, como su web, y la confirmación avisa que es una versión grande.
- **No se ofrece:** si `updateMechanism` no es `builtIn`, si la versión no es `installable`, o sin "Prender y apagar" (`reason` dice
  por qué y la tarjeta lo muestra). Mismas protecciones que frenar y levantar: `Origin` de la app, la función `control` y el programa
  prendido. Comparte el `busy` con `createController`: mientras se actualiza no se frena ni se prende.
- **Seguimiento:** `POST` responde 202 con `job` (o 409 con el motivo, 502 si no responde). Fases `checking`, `updating`,
  `restarting` (dos consultas seguidas sin respuesta), `starting`, `done` y `failed`, con `message` en español. Termina bien si
  `system/status` responde una versión más nueva; mal si vuelve con la misma, si el comando queda `failed`/`aborted`/`cancelled`, o si
  terminó y a los 3 minutos no se reinició. Si a los 10 minutos (o 3 caído) no responde, lo prende como el botón (`sc.exe start`) y
  espera un minuto. El resultado queda 10 minutos. La interfaz lee `GET` cada 3 s mientras dura, también si se reabre a la mitad.
- **Sin probar en real:** solo GET de lectura contra los programas de esta PC (vieron las dos versiones mayores, Sonarr al día). No se
  mandó `ApplicationUpdate` a ninguno. Tampoco se comprobó que el actualizador, que corre como `LocalService`, pueda frenar y
  prender su propio servicio en esta PC: si no puede, el backend lo prende al final.

**Solucionar "no ve la carpeta de descargas":** pedido de la usuaria el 2026-12-06, porque Radarr, recién actualizado a 7.0.3,
mostró "Download client qBittorrent places downloads in … but Radarr cannot see this directory" (a los minutos se fue solo: era
del arranque). `createFolderFixer` en `backend/server.js`, tests en `test/download-folder.test.js`, más uno de la sonda en
`test/backend.test.js` y los textos en `test/ui.test.js`.
- **Reconocerlo:** por `source` = `RemotePathMappingCheck` del `/health` de Radarr o Sonarr, nunca por el texto. La sonda lo
  cambia por un aviso en español con `fix: 'downloadFolder'`, y la tarjeta muestra el botón "Solucionar" (`folderFixSection`).
- **`POST /api/parts/<radarr|sonarr>/fix-download-folder`** con `{ step: 'check' }` (cualquier dispositivo, origen de la app):
  a. comando `CheckHealth` y espera a que termine (hasta 30 s); si el aviso ya no está, "Listo, era pasajero";
  b. si sigue, calcula la carpeta: `save_path` de qBittorrent (`/app/preferences`, necesita "Omitir autenticación para clientes
  en localhost") más la categoría del cliente (`movieCategory` o `tvCategory`), o el `savePath` propio de la categoría
  (`/torrents/categories`). Si no existe, la crea y revisa de nuevo; si sigue, lee el `StartName` del servicio
  (`Win32_Service`) y responde `canGrant: true` con `folder` y `account`.
- **`{ step: 'grant', password }`:** solo desde la app de la PC (`code: 'pc-only'` desde la red) y con `verifyAdmin`. Rehace todo
  y corre `icacls "<carpeta>" /grant "<cuenta>:(OI)(CI)M"` con `Start-Process -Verb RunAs` (cartel de UAC; LocalService va como
  `*S-1-5-19`, NetworkService `*S-1-5-20`). Cancelar el cartel no cambia nada. Después, `CheckHealth` otra vez.
- **No toca nada y lo explica si:** qBittorrent está en otra máquina (host que no es `localhost`/`127.0.0.1`), hay mapeos de rutas
  remotas, la carpeta es de red o está en una unidad que no existe, queda fuera del `save_path` de qBittorrent, toca la biblioteca
  (`F:\Movies`, `F:\Series` o un root folder de Radarr o Sonarr), hay varios clientes de qBittorrent sin saber cuál (elige el que
  nombra la ruta del aviso), o el servicio corre como LocalSystem (un permiso no lo arregla). La ruta y la cuenta pasan por listas
  de caracteres permitidos antes de ir al comando elevado.
- **En el celu:** hace a y b; para el permiso dice que se haga desde la app de la PC.
- **Sin probar en real:** solo con dobles. No se mandó `CheckHealth` al Radarr real ni se cambió ningún permiso en esta PC; el
  cartel de UAC lanzado desde el backend de la app instalada tampoco se probó.

**Pausar descargas:** frena en qBittorrent lo que esté activo y guarda cuáles fueron en `~/.lp-media-center/pausa.json`, para que
reanudar no arranque lo frenado a mano. Requiere activar en qBittorrent "Omitir autenticación para clientes en localhost"; sin eso,
el botón explica qué activar.

**Programas y funciones (qué se vigila y qué se ve):** pedido de la usuaria el 2026-11-25.
- **Código:** `createFeatures`, `resolveFeatures`, `cleanFeatureChoice`, `SERVER_IDS` y `FUNCTIONS` en `backend/server.js`;
  tests en `test/features.test.js`.
- **Dónde se guarda:** `~/.lp-media-center/features.json` (fuera de AppData), con `{ servers, functions, savedAt }`. Solo
  acepta ids conocidos con `true` o `false`.
- **Sin archivo o con archivo roto:** todo prendido, con `configured: false`. Lo que no figura en el archivo cuenta como
  elegido, así lo nuevo llega prendido. El backend y los celulares siguen viendo todo hasta que se guarde una elección.
- **Asistente de primer arranque, no página del instalador NSIS:** una página NSIS no sirve en Android y no se ve en las
  actualizaciones con `/S`. **Desde el 2026-12-05** (la usuaria reinstaló de cero y no lo vio: `auth.json` sobrevive a la
  desinstalación y antes el asistente solo salía sin administrador) aparece en la app de la PC siempre que
  `features.configured` sea false, haya o no administrador (`firstRunStep` en la sección Textos): primero el asistente,
  después "Creá el administrador" si falta; con administrador, directo a la app. Así, quien actualice sin elección guardada
  lo ve una vez, precargado con lo detectado. Nunca en el celular, ni sin `features` en el estado (backend viejo).
- **Buscar los programas (`GET /api/setup/detect`, `createDetector`):** como el resto de `/api/setup`, solo desde esta PC y
  con el origen de la app. Prueba todos los de `SERVER_IDS` a la vez, con timeouts cortos (1,5 s HTTP, 6 s comandos) y sin
  leer claves ni tocar nada: los programas web cuentan como prendidos si su puerto responde algo en `/` (aunque sea 401);
  el bot, por su proceso (la sonda de siempre, ver "Proceso del bot"); Tailscale, por `tailscale status` (desconectado = apagado).
  Responde `{ servers: { <id>: { running, installed } } }`; `installed` solo mira si existe un archivo (`config.xml` o
  `config.yaml`, `settings.json` de Seerr, el `.exe` de qBittorrent, Jellyfin o Tailscale; para el bot, `~/.cine-vault/config.json`, el viejo `~/.pelis-bot/config.json` o su `cinevault-bot.exe` instalado), sin
  abrirlo. Dos pedidos simultáneos comparten la búsqueda. Lo apagado no se consulta, salvo acá, que es a pedido.
- **Pantalla del asistente:** primero "Buscando programas en esta PC…" con el carrete del splash girando y la barra, al menos
  3,5 s aunque termine antes (pedido de la usuaria: que el primer arranque se vea buscando; "Buscar de nuevo", 1,5 s).
  Después, los programas marcados solo si están prendidos, con etiqueta "Encontrado", "Instalado, no está corriendo" o "No
  está corriendo", y las funciones marcadas salvo las que quedan sin lo que necesitan (`featureChoiceFromDetection`,
  `detectionTag`). Si la búsqueda falla, todo marcado como antes y un aviso amarillo.
- **Cambiarlo después:** Settings, "Programas y funciones". Editable en la PC (Guardar y Descartar cambios); en el celular
  solo se ve.
- **`POST /api/setup/features`** con `{ servers, functions }`: como el resto de `/api/setup`, solo desde esta PC y con el
  origen de la app. Al guardar descarta la foto de Library.
- **`GET /api/status`** trae `features: { configured, selected: { servers, functions }, enabled: { servers, functions } }`.
  `selected` es lo marcado; `enabled`, lo que de verdad queda prendido según las dependencias. Sin `features` (PC de versión
  anterior), la interfaz muestra todo.
- **Lo apagado no se consulta:** no se prueba el programa; no se leen las colas, las importaciones del día ni la velocidad de
  qBittorrent; no se leen Seerr ni lo pendiente de Radarr y Sonarr, y sin el bot tampoco el buzón; no se leen los discos; no
  se corre `tailscale.exe` (sin Tailscale, su IP sale de los adaptadores con `pickTailscaleIp`, para que el celular siga
  encontrando la PC). Sin "Prender y apagar", cada parte llega con `control: null`. Library no lee Seerr, Jellyfin ni Bazarr
  si están apagados; los subtítulos dicen que Bazarr está apagado (`off: true`).
- **Rutas de lo apagado:** 403 con `code: 'feature-off'`, sin hacer nada: `/api/parts/<id>/…` (sin "Prender y apagar" o con
  ese programa apagado), `/api/downloads/…`, `/api/imports/…`, `/api/requests/<id>/plan|delete`, `/api/jellyfin…` y
  `/api/library…`.
- **Borrar pedidos:** con Seerr o el bot apagados, rechaza sus pedidos con 409 sin tocar nada. Sin Seerr, el borrado desde
  Downloads no busca el pedido en Seerr; sin Jellyfin, no le pide revisar la biblioteca. Esto entra en la huella del plan.
- **Interfaz:** esconde entradas del menú, tarjetas de Overview, paneles, la papelera, "Importar…", la pausa, "Abrir Seerr",
  "Abrir en Jellyfin" y "Apagar todo" / "Prender todo". Una vista apagada lleva a Overview. Overview, Celulares y Settings
  están siempre; Services, si queda algún programa.
- **Programas elegibles:** Jellyfin, Radarr, Sonarr, Prowlarr, qBittorrent, Bazarr, Seerr, Bot de Telegram (también decide si
  se lee el buzón) y Tailscale.

| Función (id) | Necesita |
|---|---|
| Prender y apagar programas (`control`) | algún programa |
| Descargas (`downloads`) | Radarr o Sonarr |
| Pausar y reanudar descargas (`pauseDownloads`) | qBittorrent y Descargas |
| Importar a mano (`manualImport`) | Radarr o Sonarr, y Descargas |
| Pedidos (`requests`) | Seerr, Radarr, Sonarr o el bot |
| Borrar pedidos (`deleteRequests`) | Radarr o Sonarr |
| Library (`library`) | Radarr o Sonarr |
| Sección Jellyfin (`jellyfin`) | Jellyfin |
| Discos (`storage`) | nada |
| Red (`network`) | nada |

- **Sin probar en real:** la interfaz en Electron y Android (asistente, Settings, menús escondidos, celular a 412 px); el
  asistente en una instalación nueva (Windows Sandbox u otra PC); la selección contra los programas reales. La búsqueda
  (`createDetector`) sí se corrió el 2026-12-05 contra esta PC (los 9 prendidos, unos 600 ms); la pantalla, no.

**Pantalla:** diseño CineVault (dark cinematic) con barra lateral y vistas Overview, Services, Downloads, Requests, Library,
Storage, Network, Jellyfin, Celulares y Settings. En celular, servicios de a dos por fila, como pidió la usuaria, sin descripción ni gráfica; descargas, pedidos y red de a uno. La barra de abajo flota y muestra Overview, Services, Downloads, Requests y "Más", que abre Library, Storage, Network, Jellyfin y Settings. Fuera de Overview, el estado general queda en una línea. Tema oscuro por defecto, o claro.
- **Overview del celu (pedido de la usuaria el 2026-11-13):** distinta de la de Windows, que no cambia ni con la ventana angosta.
  Se decide por la plataforma, no por el ancho: con `isMobile` (Capacitor nativo o `?celular`) se pone la clase `app-android` en
  `<html>`, y todo el CSS propio cuelga de ella (nunca de una media query de ancho). Arriba siguen las cuatro métricas; en lugar
  de una tarjeta por servicio hay un resumen (`servicesHealth`: "Todo funcionando" o "2 servicios con problemas: Radarr,
  Bazarr", con los estados `ok/warning/down/error`) que lleva a Services; después, el acceso rápido de Jellyfin y Network status.
  Storage, Download activity y Request queue quedan solo en sus vistas. El acceso rápido es el mismo formulario de la vista
  Jellyfin (`createQuickConnect` y `updateQuickConnect`, una copia en cada lugar); sin clave, con error o con el acceso rápido
  apagado, muestra el aviso corto. En la home, `/api/jellyfin` se relee como mucho una vez por minuto, y el formulario no se
  vuelve a insertar en cada actualización para no cerrar el teclado. Probado con datos simulados en Electron (`?celular` a 412
  y 900 px, y Windows a 1600 y 600 px, idéntica a la versión anterior); sin probar en un celular real ni autorizando un código real.

**Pedidos fuera de Seerr:** el bot de Telegram agrega directo a Radarr o Sonarr. Por eso `requests` suma lo que Radarr
(`/wanted/missing`) y Sonarr (`/series`) tienen monitoreado, sin archivo y fuera de la cola, con estado `notGrabbed` o
`notReleased`. Cada pedido trae `origin`: `seerr` o `telegram` (lo de Radarr o Sonarr fuera de Seerr; el bot no lo marca, así que lo
 agregado a mano también sale como Telegram), y la interfaz lo muestra como etiqueta. El 2026-11-07, Radarr no pudo mandar un pedido del bot porque qBittorrent todavía no había abierto tras
el arranque, y no vuelve a buscarlo solo: hay que buscarlo de nuevo en Radarr. Conviene que el bot espere a qBittorrent.

**Buscar la PC:** la subred propia en 254 direcciones, de a 24 y con timeout de 2 s. Con 800 ms fallaba: el primer pedido del
WebView tardó 750 ms. Solo sale sola en subredes donde ya encontró la PC; en otras, con el botón "Buscar PC".

### Cómo se frena y levanta cada programa
| Programa | Frenar | Levantar | Permiso |
|---|---|---|---|
| Radarr, Sonarr, Prowlarr | `sc.exe stop` | `sc.exe start` | Ya lo tienen los usuarios autenticados |
| Bazarr | `sc.exe stop` | `sc.exe start` | **Falta:** su servicio solo se lo da a administradores |
| qBittorrent | Pide cerrar; a los 15 s, fuerza | Abre el `.exe` por Explorer | Es de la sesión |
| Jellyfin | Fuerza el cierre de la bandeja y del servidor | Abre la bandeja por Explorer | Es de la sesión |
| Seerr | Termina su `node.exe` | Tarea `Seerr` | Es de la sesión |
| Bot | Termina su proceso (`cinevault-bot.exe agent` o el `node.exe` de `agent.js`) | Tarea `Pelis Bot Agent` | Es de la sesión |

- **Tailscale:** se conecta con `tailscale up` y se desconecta con `tailscale down`, sin tocar su servicio ni
  su configuración. No entra en "apagar todo", y el backend rechaza desconectarlo si el pedido llega por el propio
  Tailscale: se perdería el acceso. Conectar sin opciones falla o se corta a los 30 s si pide iniciar sesión.
- **El backend no se frena a sí mismo,** para poder prender todo de nuevo.
- **"Quedó hecho" se comprueba:** el backend espera hasta 45 s a que el programa deje de responder o vuelva.
- **Apagar y prender todo:** la interfaz manda los pedidos de a 3. El navegador abre 6 conexiones por servidor,
  y con más se trabaría la actualización del estado y aparecería un falso "No llego a la PC".
- **Explorer para abrir programas:** así no quedan como hijos del backend ni heredan el AppData virtualizado
  de la app de Claude.
- **Seerr:** los pedidos salen de `/api/v1/request` con `filter=pending`, `processing` y `failed`, porque para
  Seerr `pending` es solo lo que espera aprobación. El título sale de `/api/v1/movie/<tmdbId>` o `/tv/<tmdbId>`. A la
  interfaz solo llega `displayName`, nunca el mail.
- **Flecha de cada programa:** abre su web en el navegador del sistema con `window.open(url, 'navegador')`.
  `electron/seerr-url.cjs` solo deja pasar los puertos de los programas (los de `config.ports`) en direcciones privadas.

## De dónde sale cada estado
Solo `127.0.0.1` desde el backend. Lo marcado como comprobado se probó el 2026-11-05. Los puertos de la tabla son los de
siempre; `ports` en la configuración del bot los puede cambiar (ver "Configuración del bot y puertos").

| Parte | Puerto | Cómo | Clave | Comprobado |
|---|---|---|---|---|
| Radarr | 7878 | `/api/v3/system/status`, `/health`, `/queue` | `C:\ProgramData\Radarr\config.xml` | Sí; cola vacía |
| Sonarr | 8989 | `/api/v3/system/status`, `/health`, `/queue` | `C:\ProgramData\Sonarr\config.xml` | Sí; cola vacía |
| Prowlarr | 9696 | `/api/v1/system/status`, `/health` | `C:\ProgramData\Prowlarr\config.xml` | Sí |
| Bazarr | 6767 | `/api/system/status`, `/api/system/health`, `/api/providers`, con cabecera `X-API-KEY` | `auth.apikey` en `C:\ProgramData\Bazarr\config\config.yaml` | Sí |
| qBittorrent | 8080 | Si `/api/v2/app/version` responde 403 sin sesión, está vivo | Velocidades y torrents requieren su contraseña | Sí |
| Jellyfin | 8096 | `/System/Info/Public`; quién está viendo requiere clave | La crea el usuario en Jellyfin | Parte pública |
| Seerr | 5055 | `/api/v1/status`, `/api/v1/request/count` | `main.apiKey` en `C:\Seerr\app\config\settings.json` (donde lo arma el asistente de pelis-bot) o, si no existe, `C:\Develop\seerr\app\config\settings.json` (esta PC). Usa el primero que exista, como el desinstalador del asistente; frenarlo busca `\seerr\node\node.exe` con `-like`, que no distingue mayúsculas, así que sirve para las dos | Sí, solo la carpeta vieja |
| Bot | - | Su proceso (ver "Proceso del bot"); versión de `version.txt` si es el instalado | - | Desarrollo, sí; instalado, solo tests |
| Tailscale | - | `C:\Program Files\Tailscale\tailscale.exe status --json` | - | Sí |
| Discos | - | `Win32_LogicalDisk` por PowerShell; avisa con menos de 10% libre | - | Sí |

- **Bazarr:** `/api/system/status` trae la versión en `data.bazarr_version`. `/api/providers` trae
  `data[]` con `name`, `status` (`Good` o el motivo) y `retry`; así se ve el límite de OpenSubtitles.
  `/api/system/settings` no se usa, para no traer su configuración al backend.
- **Seerr:** `/request/count` devuelve `total`, `movie`, `tv`, `pending`, `approved`, `declined`,
  `processing`, `available` y `completed`.
- **Descargas:** salen de las colas de Radarr y Sonarr, sin credenciales de qBittorrent. Lo agregado a mano
  en qBittorrent no aparece ahí. Se vio con descargas reales el 2026-11-06, incluido un pack de temporada agrupado. Los campos
  usados salen del `openapi.json` oficial: `title`, `size`, `sizeleft`, `timeleft`, `status`,
  `trackedDownloadState`, `trackedDownloadStatus`, `statusMessages`, `errorMessage` y `downloadId`, más
  `movie`, `series` y `episode` con `includeMovie`, `includeSeries` e `includeEpisode`.
- **Proceso del bot** (2026-12-06, cuando media-bot sumó su instalador `instalar-bot.exe`): `botProcessKind` e
  `installedBotExe` en `backend/server.js`, tests en `test/backend.test.js` y `test/features.test.js`. Dos formas, las dos
  arrancadas por la tarea `Pelis Bot Agent`:
  - **Instalado:** `%LOCALAPPDATA%\Programs\LP-CineVault-Bot\cinevault-bot.exe agent`. Se reconoce por
    `\LP-CineVault-Bot\cinevault-bot.exe` (sin importar mayúsculas) seguido del argumento `agent`; con otro argumento no es el
    bot. La versión sale de `version.txt`, al lado del exe del proceso, solo si parece una versión (si no, ninguna). El detector
    lo da por instalado si existe `config.botExe` (por defecto esa ruta, con el `LOCALAPPDATA` real del backend).
  - **Desarrollo:** `node.exe` con `\media-bot\agent\agent.js` o la vieja `\pelis-bot\agent\agent.js`. Sin versión.
  - Ningún otro `agent.js` cuenta (antes la sonda aceptaba cualquiera): mover el repo del bot lo deja como apagado.
  - Frenar busca `node.exe` y `cinevault-bot.exe` con esas mismas rutas (`STOP_BOT`). **Sin probar en real** con el exe instalado.
- **Bot:** `agent.log` no sirve como latido, porque solo escribe cuando hay eventos. Saber si atiende
  pedidos requiere agregarle un latido en `pelis-bot`.

## Antes de usarla
Requieren OK del usuario:
- **Firewall, con permisos de administrador:** puerto del backend solo desde `192.168.1.0/24`,
  `100.64.0.0/10` y `fd7a:115c:a1e0::/48`, en perfil Privado. Además, `Seerr (Tailscale)` para el puerto de Seerr (5055 o `ports.seerr`).
- **Herramientas:** no hace falta instalar nada. Android Studio trae el JDK en `jbr`, y el SDK y el emulador `Pixel_10_Pro` ya están.

Los hace el usuario:
- **Celu:** todavía no está en la cuenta de Tailscale, y tiene que permitir instalar el APK a mano.
- **Copia de la clave de firma:** conviene guardar `~/.lp-media-center-firma` en otro lado.

## Repo público y actualizaciones
Repo público: `github.com/mmunozpatino/lp-media-center`, para que las apps se actualicen sin la PC prendida. Se publicó sin
el historial anterior, que tenía datos personales; ese historial queda solo en esta PC, en la rama local `historial-privado`.
**No subir datos personales:** IP reales, nombre de usuario de Windows, nombre de la PC, mails ni nombres de quienes piden.
En los tests van IP y nombres de ejemplo. Los commits usan el mail privado de GitHub, configurado solo en este repo.

- **Cada push a main** corre `.github/workflows/version.yml`: tests, APK firmado y `LP-Cine-Vault-Setup.exe`, y publica
  la versión `v0.1.<número de corrida>` con los dos archivos y `version.json`.
- **version.json** (desde 2026-11-19, idea copiada de LP Exchange): lo arma `scripts/version-json.mjs` en el job `publicar`
  (test en `test/version-json.test.js`) con `{ version, notes, assets: { "LP-Cine-Vault.apk": { size, sha256 },
  "LP-Cine-Vault-Setup.exe": { size, sha256 } } }`; `notes` es el texto de `changelog.mjs --notas`, y tamaño y huella salen
  de los archivos que se publican.
- **Versión de cada app:** `scripts/build-info.mjs` escribe `ui/build-info.json`, que no se commitea. Sin ese archivo, la app es
  de desarrollo y no busca actualizaciones.
- **Sin la API de GitHub:** la API permite 60 consultas por hora sin autenticar, contadas por IP pública y compartidas por la
  PC, el celu, la tablet y las pruebas (el 2026-11-13 se agotó). Por eso todo lo resuelve la parte nativa sin ella:
  1. **Última versión:** la redirección de `github.com/<repo>/releases/latest` a `/releases/tag/vX.Y.Z`. En Windows,
     `latestTagWithNet` con `net.request` (`net.fetch` con `redirect: 'manual'` cancela la redirección; probado); en Android,
     `AppUpdater.latestTag` (`HEAD` sin seguir la redirección).
  2. **Novedades, tamaño y huella:** `github.com/<repo>/releases/download/<tag>/version.json`, con tope de 256 KB y
     comprobando que `version` sea la del tag. La dirección del instalador la arma el código nativo con el tag, nunca el
     archivo (`parseManifest` en `electron/updater.cjs` y `AppUpdater.parseManifest`), y la descarga se valida contra ese
     `size` y `sha256`.
  3. **La pantalla no habla con GitHub:** pide `{ tag, notes }` con `window.lpDesktop.latestRelease()` (IPC
     `lp:latest-release`) o `LpNetwork.latestRelease`. Si la versión instalada ya es la última, la parte nativa no baja
     nada más. `connect-src` de la CSP ya no tiene `https://api.github.com` (ojo: `http:` en CSP3 también deja pasar
     `https:`, así que la CSP no frena por sí sola un pedido a otro sitio; lo que importa es que la pantalla no lo haga).
  - **Fallback para versiones sin version.json** (las hasta la 0.1.21): si `version.json` da 404, la parte nativa usa la API
    como antes (`digest` del asset para instalar y `body` para las novedades). Si corta por el límite (403 con
    `X-RateLimit-Remaining: 0`, o 429), guarda hasta cuándo en memoria y no la vuelve a consultar antes; instalar dice la
    hora y no instala, y el aviso sale igual pero sin novedades, con la descarga directa (`releaseDownloadUrl`).
  - **Probado el 2026-11-19:** tests con GitHub simulado (con y sin version.json, huella o tamaño que no coinciden, archivo
    dañado o enorme, límite); `AppUpdater` en la JVM de escritorio contra GitHub real (fallback, sin version.json) y su
    `parseManifest` con datos de ejemplo; Electron sin empaquetar diciendo ser 0.1.20 (aviso de 0.1.21 con novedades por el
    fallback); y en el emulador un APK 0.1.20 local: aviso con novedades después de cerrar el diálogo de novedades, y
    "Actualizar ahora" bajó y validó la 0.1.21 por el fallback hasta el cartel de Android. **Sin probar en real:** el camino
    con version.json en las apps, porque ninguna versión publicada lo trae todavía; se comprueba con la primera que sí.
  - **Gradle desde Bash o PowerShell de Claude:** falla con "Unable to establish loopback connection" (el sandbox no deja a
    Java abrir su pipe por loopback). Anda con `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=<carpeta temporal propia>`.
- **Aviso:** la app consulta GitHub al abrir y cada 6 horas, y cuando se pide en Settings, "Versión", con "Buscar
  actualizaciones" (ahí el aviso aparece aunque se haya tocado "Más tarde"). Si hay una más nueva, ofrece descargarla: en Android el
  APK con "Actualizar ahora" (`AppUpdater.java` y `installUpdate` de `LpNetworkPlugin`): misma validación que en Windows, baja a la
  caché y abre el cartel de Android con el FileProvider, que siempre pide confirmar. La primera vez abre el ajuste "instalar apps
  desconocidas" (`REQUEST_INSTALL_PACKAGES`). Probado el 2026-11-08 en el emulador, de un 0.1.7 local a la 0.1.8 publicada; Play
  Protect pidió escanearla la primera vez. En Windows, "Actualizar ahora" (`electron/updater.cjs`, por `electron/preload.cjs`) baja el instalador de la versión,
  comprueba tamaño y SHA-256 (de `version.json`, o el `digest` de la API en las versiones viejas) y lo corre con `--updated /S --force-run`: cierra la app y su backend
  (`build/installer.nsh`), instala en silencio y la vuelve a abrir. Qué bajar lo decide el proceso principal, nunca la interfaz.
  Probado el 2026-11-08 de punta a punta, de un 0.1.5 local a la 0.1.6 publicada. Si falla, ofrece bajarla a mano.
  El aviso lista los títulos de la release nueva. Hasta el 2026-11-07 la CSP no dejaba leer `build-info.json` en Windows
  (`app://` no entra en `http:`), así que la app de Windows nunca avisó; ahora `connect-src` incluye `'self'`.
- **Novedades (changelog):** salen de los mensajes de commit, así que **cada mensaje es público y lo lee la usuaria en la app**:
  en español, entendible y sin datos personales. Primera línea = título; el cuerpo, sin `Co-Authored-By` ni `Signed-off-by`,
  es la explicación. `scripts/changelog.mjs` toma los tags `v0.1.*` que son ancestros de HEAD: cada versión son los commits
  desde el tag anterior, y la nueva, los que van del último tag a HEAD (si una corrida falló sin publicar, sus commits pasan a
  la siguiente). Por eso el workflow hace checkout con `fetch-depth: 0`. `build-info.mjs` escribe además `ui/changelog.json`
  (últimas 40 versiones, no se commitea), y el job `publicar` usa `changelog.mjs --notas` como texto de la release.
- **Diálogo de novedades:** al abrir, si la versión de `build-info.json` es más nueva que la guardada en `localStorage`
  (`lp-media-center:novedades-vistas`), muestra los cambios de las versiones posteriores a esa, y la guarda al cerrarlo (con
  "Listo" o Escape). Sin versión guardada muestra solo la actual: no se distingue una instalación nueva de una
  actualización desde una versión sin novedades. En desarrollo no muestra nada. Muestra solo la versión instalada, aunque se hayan salteado otras; en Settings, "Novedades", también se ve solo esa. Las anteriores, con "Ver versiones anteriores en GitHub" (pedido de la usuaria el 2026-11-08: sin historial en la app).
- **Firma del APK:** clave en `~/.lp-media-center-firma` (`lp-release.jks` y `clave.txt`), fuera del repo. En GitHub está en los
  secretos `ANDROID_KEYSTORE_BASE64` y `ANDROID_KEYSTORE_PASSWORD`. **Si se pierde, hay que desinstalar la app en cada
  dispositivo.** `npm run apk` la usa si está, para que el APK local también se instale encima.
- **Cambio de firma del 2026-11-07:** los APK anteriores estaban firmados con la clave de depuración. En cada celu o tablet
  hay que desinstalar una vez y volver a emparejar.

## Instalación
Instalada el 2026-11-06 en `%LOCALAPPDATA%\Programs\LP Media Center`, con `Setup /S` desde una pestaña del panel Terminal.
El Setup y el primer arranque no pueden correr desde Bash ni PowerShell de Claude (ver "AppData virtualizado"). Esa pestaña pide
una aprobación, así que una tarea programada sin la usuaria presente no puede instalar.

Comprobado ese día desde esa pestaña: la app abre y lanza su backend, que responde datos reales y escucha solo en
`127.0.0.1:8787`; existe `electron.app.LP Media Center` en `HKCU\...\Run`, apuntando al `.exe`; el backend sigue al
cerrar la ventana, y reabrir con el puerto ocupado funciona, con un solo proceso escuchando.

Para actualizar: `npm run dist` y volver a instalar. El backend queda corriendo y conserva la versión vieja hasta que termine.

## Sin probar
- **La app en un celular real:** Wi-Fi que deje ver a la PC, firewall desde otro equipo, Tailscale desde afuera. Se probó en el
  emulador (Android 17): emparejar buscando en la red, login, botones simulados, reabrir, IP cambiada y subred desconocida. Ahí
  el tráfico entra por loopback y no pasa por el firewall.
- **Pausar y reanudar con qBittorrent real:** solo tests y botón simulado.
- **El inicio real tras reiniciar Windows:** solo se comprobó el valor en el registro.
- **Reinstalar:** el backend corre con el mismo nombre de `.exe` que la app; no se probó qué hace el instalador si está corriendo.
- **Conectar y desconectar Tailscale en real:** solo pasó por tests, incluido si Windows lo deja sin permisos de
  administrador.
- **Frenar y levantar en los programas reales, salvo Prowlarr:** Prowlarr se probó de verdad desde la app el
  2026-11-05 (frenó en 2 s y volvió en 4 s, sin avisos en Radarr ni Sonarr), lo que valida `sc.exe` en un servicio.
  El resto solo pasó por tests y por un backend simulado, sobre todo qBittorrent con su bandeja, Jellyfin al
  forzar el cierre y Seerr y el bot por sus tareas. Apagar y prender todo tampoco se probó en real.
- Un pedido real que espere aprobación o que haya fallado: al 2026-11-05 solo había uno aprobado, *Wildwood*, que
  sigue sin bajarse porque Radarr lo marca en cines.
- La caída real de un programa en la app. Se comprobó con tests y un backend simulado, sin detener servicios.
- El cambio automático entre LAN y Tailscale.
- Seerr desde el celu: abre en el navegador del sistema, no dentro de la app. No se probó iniciar sesión.

## Trampa de esta PC: AppData virtualizado
La app de escritorio de Claude es una app empaquetada. Lo que sus herramientas Bash y PowerShell
escriben en `%APPDATA%`, `%LOCALAPPDATA%` o `HKCU` va a una copia privada que el resto de Windows no ve.
Para configuración por usuario o inicio automático, escribí y comprobá desde una pestaña del panel
Terminal, o usá una ruta fuera de AppData.

**Firewall:** una prueba desde la misma PC no vale, porque Windows no filtra esas conexiones. Probá
desde otro equipo o decí que no quedó comprobado.
