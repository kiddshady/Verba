'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   OPAL — puente IPC
   El renderer no tiene fs, ni require, ni red: `contextIsolation` está activo.
   Todo lo que necesite del sistema pasa por acá, y acá se decide qué se puede
   pedir. Es la superficie de ataque de la app: todo lo que agregues es una
   puerta más.

   Convención: cada handler devuelve {ok:true, data} o {ok:false, error}. El
   preload la desenvuelve y convierte el error en una excepción real, así el
   renderer escribe try/catch normal en vez de chequear banderas.
   ═══════════════════════════════════════════════════════════════════════════ */

const { ipcMain, app, clipboard, dialog, shell, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const store = require('./store.cjs');
const motor = require('./motor.cjs');
const voz = require('./voz.cjs');
const audio = require('./audio.cjs');
const eleven = require('./eleven.cjs');
const llave = require('./llave.cjs');
const actualizador = require('./actualizador.cjs');
const { FORMATOS } = require('./texto.cjs');

/* Las colecciones que el renderer puede tocar. Es una lista blanca a
   propósito: sin ella, cualquier bug en el renderer puede crear carpetas
   sueltas en tu directorio de datos. Verba no le da ninguna: las clases y los
   vocabularios pasan por los canales `verba:` de abajo, que validan. */
const COLLECTIONS = [];

function coll(name) {
  if (!COLLECTIONS.includes(name)) throw new Error(`colección no permitida: ${name}`);
  return store.collection(name);
}

/** Envuelve un handler para que un throw viaje como error y no como crash. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      // Lo de Verba espera a que las clases y los vocabularios estén leídos.
      if (channel.startsWith('verba:')) await motor.listo;
      if (channel.startsWith('voz:')) await voz.listo;
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      console.error(`[ipc] ${channel}:`, err);
      return { ok: false, error: err?.message || String(err) };
    }
  });
}

function register({ alGuardarAjustes } = {}) {
  handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    dataDir: store.ROOT,
    electron: process.versions.electron,
    dev: process.argv.includes('--dev'),
  }));

  /* ── Verba ───────────────────────────────────────────────────────────────
     Las clases (audio + transcripción), la cola y los vocabularios. */
  handle('verba:lista', () => motor.lista());
  handle('verba:motor', () => motor.estado());
  handle('verba:formatos', () => Object.entries(FORMATOS).map(([id, f]) => ({ id, nombre: f.nombre, ext: f.ext.trim() })));
  // El diálogo de Windows para elegir audios. Devuelve [{ ruta, archivo }].
  handle('verba:elegir', async () => {
    const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, {
      title: 'Agregar audios',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Audio y video', extensions: motor.AUDIO.map((e) => e.slice(1)) }],
    });
    return r.canceled ? [] : motor.expandir(r.filePaths);
  });
  // Lo que se soltó sobre la ventana: archivos sueltos o carpetas.
  handle('verba:expandir', (rutas) => motor.expandir((Array.isArray(rutas) ? rutas : []).map(String)));
  handle('verba:agregar', (rutas, opciones) => motor.agregar((Array.isArray(rutas) ? rutas : []).map(String), opciones || {}));
  handle('verba:quitar', (id) => motor.quitar(String(id)));
  handle('verba:reintentar', (id, cambios) => motor.reintentar(String(id), cambios || {}));
  handle('verba:cancelar', (id) => motor.cancelar(String(id)));
  // Cuánto dura cada archivo, para estimar un costo antes de agregarlos.
  handle('verba:duraciones', (rutas) => Promise.all((Array.isArray(rutas) ? rutas : []).slice(0, 200).map((r) => audio.duracion(String(r)))));
  handle('verba:editar', (id, cambios) => motor.editar(String(id), cambios || {}));
  handle('verba:abrir', (id) => motor.abrir(String(id)));
  handle('verba:exportar', (id, formato, pisar) => motor.exportar(String(id), String(formato), pisar === true));
  handle('verba:texto', (id, opciones) => motor.textoPlano(String(id), opciones || {}));
  handle('verba:vocab', () => motor.vocabularios());
  handle('verba:grupo-guardar', (nombre, datos) => motor.guardarGrupo(nombre, datos || {}));
  handle('verba:grupo-quitar', (nombre) => motor.quitarGrupo(String(nombre)));
  handle('verba:grupo-renombrar', (viejo, nuevo) => motor.renombrarGrupo(String(viejo), nuevo));
  // Mostrar un archivo en el Explorador. Solo si existe: no abre nada.
  handle('verba:mostrar', (ruta) => {
    if (!fs.existsSync(String(ruta))) throw new Error('Ese archivo ya no está.');
    shell.showItemInFolder(path.normalize(String(ruta)));
    return true;
  });
  /* ── Leer en voz alta (src/voz.cjs) ── */
  const ventana = () => BrowserWindow.getFocusedWindow() || undefined;
  handle('voz:lista', () => voz.lista());
  handle('voz:estado', () => voz.estado());
  handle('voz:modelos', () => voz.MODELOS);
  handle('voz:crear', (datos) => voz.crear(datos || {}));
  handle('voz:quitar', (id) => voz.quitar(String(id)));
  handle('voz:reintentar', (id) => voz.reintentar(String(id)));
  handle('voz:renombrar', (id, nombre) => voz.renombrar(String(id), nombre));
  handle('voz:abrir', (id) => voz.abrir(String(id)));
  handle('voz:guardar-como', async (id) => {
    const l = voz.lista().find((x) => x.id === String(id));
    if (!l) throw new Error('Esa lectura ya no está.');
    const r = await dialog.showSaveDialog(ventana(), {
      title: 'Guardar el audio',
      defaultPath: path.join(app.getPath('music'), `${l.nombre.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '') || 'Lectura'}.mp3`),
      filters: [{ name: 'MP3', extensions: ['mp3'] }, { name: 'WAV', extensions: ['wav'] }],
    });
    return r.canceled ? null : voz.guardarComo(l.id, r.filePath);
  });
  // Un archivo de texto para leer: { nombre, texto }.
  handle('voz:abrir-texto', async () => {
    const r = await dialog.showOpenDialog(ventana(), { title: 'Abrir un texto', properties: ['openFile'], filters: [{ name: 'Texto', extensions: ['txt', 'md'] }] });
    if (r.canceled) return null;
    const ruta = r.filePaths[0];
    if ((await fs.promises.stat(ruta)).size > 2e6) throw new Error('Ese archivo es demasiado grande para leerlo de una vez.');
    return { nombre: path.basename(ruta, path.extname(ruta)), texto: await fs.promises.readFile(ruta, 'utf8') };
  });
  // Lo que se elige en Ajustes: devuelve la ruta y no guarda nada.
  handle('voz:elegir', async (que) => {
    const python = que === 'python';
    const r = await dialog.showOpenDialog(ventana(), {
      title: python ? 'El Python de la voz local' : 'Un audio con la voz a imitar',
      properties: ['openFile'],
      filters: python ? [{ name: 'Python', extensions: ['exe'] }] : [{ name: 'Audio', extensions: ['wav', 'mp3', 'flac', 'ogg'] }],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  /* ── ElevenLabs. La clave entra y no vuelve a salir: la interfaz solo sabe
     si hay una y cómo termina. ── */
  handle('eleven:estado', () => llave.estado());
  handle('eleven:poner', async (clave) => {
    const k = String(clave || '').trim();
    if (!k) throw new Error('Pegá la clave primero.');
    await eleven.comprobar(k);
    return llave.poner(k);
  });
  handle('eleven:quitar', () => llave.quitar());
  handle('eleven:precios', () => eleven.PRECIO);
  handle('eleven:catalogo', async () => {
    const k = await llave.leer();
    if (!k) throw new Error('Falta la clave de ElevenLabs: se carga en Ajustes.');
    return eleven.catalogo(k);
  });

  // Los archivos de datos que se apartaron por ilegibles: la app lo avisa.
  handle('store:asides', () => store.asides().map((a) => ({ file: path.basename(a.file), dead: a.dead })));

  /* El texto del portapapeles, para el "Pegar" del menú de los campos. Desde
     la página, leerlo pide un permiso; acá no. Con tope: un portapapeles
     gigante no tiene por qué cruzar entero. Desde Electron 44 el
     portapapeles del proceso principal es asíncrono, como el de la web. */
  handle('clip:read', async () => (await clipboard.readText()).slice(0, 100000));

  /* ── Actualizaciones (src/actualizador.cjs). El estado cambia solo y llega
     por 'update:cambio'. ── */
  handle('update:estado', () => actualizador.leer());
  handle('update:buscar', (opts) => actualizador.buscar(opts));
  handle('update:descargar', () => actualizador.descargar());
  handle('update:instalar', () => actualizador.instalar());

  handle('settings:get', () => store.loadSettings());
  handle('settings:save', async (patch) => {
    const st = await store.saveSettings(patch);
    alGuardarAjustes?.(st);   // el proceso principal usa algunos (cerrarAlTray)
    return st;
  });

  handle('doc:read', (name, fallback = null) => store.doc(name, fallback).read());
  handle('doc:write', (name, data) => store.doc(name).write(data).then(() => true));

  handle('col:list', (name) => coll(name).list());
  handle('col:get', (name, id) => coll(name).get(id));
  handle('col:save', (name, item) => coll(name).save(item));
  handle('col:remove', (name, id) => coll(name).remove(id).then(() => true));
  handle('col:next-id', (name, prefix) => coll(name).nextId(prefix));
}

module.exports = { register, COLLECTIONS };
