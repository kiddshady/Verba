'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — la cola y el motor
   Cada transcripción (un audio y su texto) vive en la colección `clases`, un
   JSON por audio: «clase» es su nombre interno, de cuando la app era para
   apuntes. Puede llevar un grupo, que le da su vocabulario. La cola corre acá, en el proceso principal, para que siga
   aunque la interfaz cambie de vista o se recargue: de a un audio, en el orden
   en que se agregaron.

   El motor es un proceso de Python aparte (motor/verba_motor.py) que carga
   Whisper una vez y habla JSON por líneas. Se levanta con el primer audio y se
   apaga solo cuando la cola lleva un rato vacía: con el modelo cargado ocupa
   varios GB de VRAM que son de todos.

   Un audio también puede ir a Scribe, en ElevenLabs, si se pidió para él. Usa
   la misma cola, pero no levanta el motor ni toca la placa.
   ═══════════════════════════════════════════════════════════════════════════ */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const store = require('./store.cjs');
const texto = require('./texto.cjs');
const { entorno, duracion, medir, paraSubir } = require('./audio.cjs');
const eleven = require('./eleven.cjs');
const llave = require('./llave.cjs');
const placa = require('./placa.cjs');

const AUDIO = ['.mp3', '.m4a', '.ogg', '.opus', '.oga', '.wav', '.flac', '.aac', '.wma', '.mp4', '.mkv', '.webm', '.mov'];
const OCIO_MS = 90000;

const col = store.collection('clases');
const vocabDoc = store.doc('vocabularios', null);

/** id → clase completa. El disco es la verdad; esto evita releerlo en cada vista. */
const clases = new Map();
let vocab = { grupos: {} };
let emitir = () => {};

/* ── El proceso ──────────────────────────────────────────────────────────── */

let proc = null;
let ocio = null;
/* Cada audio que empieza se lleva un número. Entre que se lo pide y que hay a
   quién pedírselo hay esperas (la placa, el arranque de Python): si en el
   medio se lo cortó, el número ya es otro y ese pedido se abandona. */
let turno = 0;
let nube = null;        // el AbortController de lo que está en ElevenLabs
let libre = null;       // cómo soltar la placa, si la tiene este audio
/* fase: apagado, ocioso, espera (la placa la tiene la voz), arrancando,
   cargando, transcribiendo; con Scribe: subiendo y nube. */
const M = { fase: 'apagado', corriendo: null, p: 0, dispositivo: null, gpu: null, modelo: null };

const estado = () => ({ ...M });
const avisarMotor = () => emitir({ tipo: 'motor', estado: estado() });

function guion() {
  if (process.env.VERBA_MOTOR) return process.env.VERBA_MOTOR;   // el motor de mentira de los tests
  let empaquetada = false;
  try { empaquetada = require('electron').app.isPackaged; } catch { /* node pelado */ }
  return empaquetada
    ? path.join(process.resourcesPath, 'motor', 'verba_motor.py')
    : path.join(__dirname, '..', 'motor', 'verba_motor.py');
}

/* Todo lo de un proceso (lo que va diciendo, si se fue porque se lo pidieron)
   vive en su cierre. Con variables compartidas, el final de un motor cortado
   llegaba cuando ya corría el siguiente, y se le anotaba la falla a él. */
async function levantar() {
  const python = (await store.loadSettings()).python || 'python';
  M.fase = 'arrancando';
  avisarMotor();
  const p = spawn(python, ['-u', guion()], { env: entorno(), windowsHide: true });
  let cola = '';        // lo que llegó por stdout sin terminar en salto de línea
  let quejas = '';      // la cola de stderr, para decir por qué se cayó
  proc = p;
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    cola += d;
    const lineas = cola.split('\n');
    cola = lineas.pop();
    for (const l of lineas) {
      let ev = null;
      try { ev = JSON.parse(l); } catch { continue; }   // un print suelto de una librería
      if (ev && ev.ev && proc === p) alEvento(ev).catch((err) => console.error('[motor]', err));
    }
  });
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (d) => { quejas = (quejas + d).slice(-4000); });
  p.stdin.on('error', () => { /* se fue mientras se le escribía: lo cuenta `exit` */ });
  p.on('exit', (code) => {
    if (proc !== p) return;   // se lo apagó a propósito
    proc = null;
    const ultima = quejas.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    caida(`El motor se cerró (código ${code}).${ultima ? ` ${ultima}` : ''}`);
  });
  await new Promise((ok, mal) => {
    p.once('spawn', ok);
    p.on('error', (err) => {
      if (proc === p) proc = null;
      mal(new Error(`No se pudo iniciar Python («${python}»): ${err.code === 'ENOENT' ? 'no está en esa ruta' : err.message}. Revisala en Ajustes.`));
    });
  });
  return p;
}

/** Mata el proceso, si hay, y espera a que suelte la memoria. */
function soltarMotor() {
  clearTimeout(ocio); ocio = null;
  const p = proc;
  proc = null;
  if (M.fase === 'ocioso') { M.fase = 'apagado'; avisarMotor(); }
  if (!p || p.exitCode !== null) return Promise.resolve();
  return new Promise((ok) => {
    p.once('exit', ok);
    setTimeout(ok, 3000).unref?.();
    try { p.kill(); } catch { ok(); }
  });
}
placa.registrar('whisper', soltarMotor);

/** El audio en curso dejó de estarlo: terminó, falló o se lo cortó. */
function cerrarTurno() {
  turno++;
  M.corriendo = null; M.p = 0;
  nube = null;
  libre?.(); libre = null;
}

/** Corta lo que esté corriendo. */
function cortar() {
  if (nube) nube.abort();
  else soltarMotor();
  M.fase = proc ? 'ocioso' : 'apagado';
  cerrarTurno();
}

function apagar() {
  cortar();
  soltarMotor();
  M.fase = 'apagado';
}

/** El motor murió sin que se lo pidan: el audio que estaba corriendo falla. */
function caida(msg) {
  const id = nube ? null : M.corriendo;   // lo que está en la nube no se entera
  if (!nube) M.fase = 'apagado';
  if (id && clases.has(id)) terminarMal(id, msg).catch((err) => console.error('[motor]', err));
  else avisarMotor();
}

async function terminarMal(id, msg) {
  cerrarTurno();
  await fallar(id, msg);
  await bombear();
}

/** Lo transcripto entra en la clase y sigue el próximo. */
async function terminarBien(c, datos) {
  delete c.previo; delete c.voces;
  Object.assign(c, { estado: 'lista', error: null, terminado: Date.now(), calidad: texto.calidad(datos.segs), ...datos });
  cerrarTurno();
  await guardar(c);
  await bombear();
}

async function fallar(id, msg) {
  const c = clases.get(id);
  if (!c) return;
  c.estado = 'error'; c.error = msg;
  await guardar(c);
}

async function alEvento(ev) {
  const c = ev.id ? clases.get(ev.id) : null;
  switch (ev.ev) {
    case 'listo':
      M.dispositivo = ev.dispositivo; M.gpu = ev.gpu;
      avisarMotor();
      break;
    case 'cargando':
      M.fase = 'cargando'; M.modelo = ev.modelo;
      if (ev.dispositivo) M.dispositivo = ev.dispositivo;
      avisarMotor();
      break;
    case 'audio':
      if (!c) break;
      c.dur = ev.dur; c.picos = ev.picos;
      await guardar(c);
      break;
    case 'progreso':
      if (ev.id !== M.corriendo) break;
      if (M.fase !== 'transcribiendo') { M.fase = 'transcribiendo'; avisarMotor(); }
      M.p = ev.p;
      emitir({ tipo: 'progreso', id: ev.id, p: ev.p });
      break;
    case 'hecho':
      if (!c || ev.id !== M.corriendo) break;
      M.modelo = ev.modelo; M.dispositivo = ev.dispositivo || M.dispositivo;
      await terminarBien(c, { segs: ev.segs, dur: ev.dur, tardo: ev.tardo, modelo: ev.modelo, dispositivo: ev.dispositivo });
      break;
    case 'error':
      if (c && ev.id === M.corriendo) await terminarMal(c.id, ev.msg);
      break;
    default:
  }
}

/** Si no hay nada corriendo, arranca el próximo de la cola. */
async function bombear() {
  if (M.corriendo) return;
  const sig = [...clases.values()].filter((c) => c.estado === 'cola').sort((a, b) => a.creado - b.creado)[0];
  // sin trabajo para él, el motor descansa: también mientras corre uno en la nube
  if (proc && !ocio && sig?.motor !== 'local') ocio = setTimeout(soltarMotor, OCIO_MS);
  if (!sig) {
    M.fase = proc ? 'ocioso' : 'apagado';
    avisarMotor();
    return;
  }
  const mio = ++turno;
  const sigo = () => turno === mio;
  M.corriendo = sig.id; M.p = 0;
  try {
    if (!fs.existsSync(sig.audio)) throw new Error('El audio ya no está en esa ruta.');
    sig.estado = 'corriendo'; sig.error = null;
    await guardar(sig);
    if (sigo()) await (sig.motor === 'scribe' ? enLaNube(sig, sigo) : enLaPC(sig, sigo));
  } catch (err) {
    if (sigo()) await terminarMal(sig.id, err.message);
  }
}

async function enLaPC(c, sigo) {
  if (placa.ocupada()) { M.fase = 'espera'; avisarMotor(); }
  const soltar = await placa.tomar('whisper');
  if (!sigo()) { soltar(); return; }
  libre = soltar;
  clearTimeout(ocio); ocio = null;
  const p = proc || await levantar();
  const st = await store.loadSettings();
  if (!sigo() || proc !== p) return;
  if (M.fase !== 'arrancando') M.fase = 'transcribiendo';
  p.stdin.write(`${JSON.stringify({
    op: 'transcribir', id: c.id, audio: c.audio, prompt: c.terminos || '',
    modelo: st.modelo || 'large-v3-turbo', idioma: st.idioma === 'auto' ? null : (st.idioma || 'es'),
    dispositivo: st.dispositivo === 'cpu' ? 'cpu' : 'auto',
  })}\n`);
  avisarMotor();
}

async function enLaNube(c, sigo) {
  const clave = await llave.leer();
  if (!clave) throw new Error('Falta la clave de ElevenLabs: se carga en Ajustes.');
  if (!sigo()) return;
  const t0 = Date.now();
  const { signal } = nube = new AbortController();
  M.fase = 'subiendo';
  avisarMotor();
  // La onda se dibuja con esto. Sin ffmpeg no hay onda, pero sí transcripción.
  const m = await medir(c.audio, { signal }).catch((err) => { if (signal.aborted) throw err; return null; });
  if (!sigo()) return;
  if (m) { c.dur = m.dur; c.picos = m.picos; await guardar(c); }
  const sube = await paraSubir(c.audio, { signal });
  try {
    if (!sigo()) return;
    let aviso = 0;
    const r = await eleven.transcribir(sube.ruta, {
      clave, signal, terminos: c.terminos, hablantes: c.hablantes === true,
      idioma: (await store.loadSettings()).idioma === 'auto' ? null : 'es',
      alSubir: (p) => {
        if (!sigo() || (p < 1 && Date.now() - aviso < 200)) return;
        aviso = Date.now();
        M.p = p < 1 ? p : 0;
        if (p < 1) emitir({ tipo: 'progreso', id: c.id, p });
        else if (M.fase !== 'nube') { M.fase = 'nube'; avisarMotor(); }
      },
    });
    if (!sigo()) return;
    await terminarBien(c, {
      segs: texto.segmentosDe(r.palabras), dur: c.dur || r.dur || 0, tardo: (Date.now() - t0) / 1000,
      modelo: eleven.SCRIBE, dispositivo: 'nube',
    });
  } finally { await sube.borrar(); }
}

/* ── Las clases ──────────────────────────────────────────────────────────── */

function resumen(c) {
  const { segs, picos, previo, ...resto } = c;
  // `conTexto`: hay una transcripción guardada, aunque se la esté rehaciendo
  return { ...resto, motor: c.motor || 'local', conTexto: Array.isArray(segs) };
}

async function guardar(c) {
  clases.set(c.id, c);
  await col.save(c);
  emitir({ tipo: 'clase', clase: resumen(c) });
  return c;
}

function proximoId() {
  let max = 0;
  for (const id of clases.keys()) max = Math.max(max, Number(String(id).replace(/^c-/, '')) || 0);
  return `c-${String(max + 1).padStart(4, '0')}`;
}

/** Una lista de rutas (archivos o carpetas) → solo los audios, sin repetir. */
async function expandir(rutas = []) {
  const out = [];
  for (const r of rutas) {
    const st = await fs.promises.stat(r).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) {
      const dentro = (await fs.promises.readdir(r)).sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
      for (const f of dentro) if (AUDIO.includes(path.extname(f).toLowerCase())) out.push(path.join(r, f));
    } else if (AUDIO.includes(path.extname(r).toLowerCase())) out.push(r);
  }
  return [...new Set(out)].map((ruta) => ({ ruta, archivo: path.basename(ruta) }));
}

async function agregar(rutas = [], { grupo = '', terminos = '', motor = 'local', hablantes = false } = {}) {
  const nuevos = [];
  for (const { ruta, archivo } of await expandir(rutas)) {
    const c = {
      id: proximoId(), nombre: path.basename(archivo, path.extname(archivo)), archivo, audio: ruta,
      grupo: String(grupo || ''), terminos: String(terminos || '').trim(),
      motor: motor === 'scribe' ? 'scribe' : 'local', hablantes: motor === 'scribe' && hablantes === true,
      estado: 'cola', creado: Date.now() + nuevos.length, dur: await duracion(ruta),
    };
    await guardar(c);
    nuevos.push(resumen(c));
  }
  bombear();
  return nuevos;
}

/** Saca un audio de Verba, con su transcripción. Si se lo estaba rehaciendo, no
    borra nada: vuelve la transcripción que ya tenía (`cancelar`). */
async function quitar(id) {
  const c = clases.get(id);
  if (!c) return false;
  if (c.estado !== 'lista' && Array.isArray(c.segs)) return cancelar(id);
  if (M.corriendo === id) cortar();
  clases.delete(id);
  try { await col.remove(id); } catch (err) {
    // No se pudo borrar: sigue en la lista, que es lo que hay en el disco.
    if (c.estado === 'corriendo') c.estado = 'cola';
    clases.set(id, c);
    bombear();
    throw err;
  }
  emitir({ tipo: 'quitada', id });
  bombear();
  return true;
}

/** Deja sin efecto un «volver a transcribir»: queda la de antes, como estaba. */
async function cancelar(id) {
  const c = clases.get(id);
  if (!c || c.estado === 'lista' || !Array.isArray(c.segs)) return false;
  if (M.corriendo === id) cortar();
  Object.assign(c, c.previo || {}, { estado: 'lista', error: null });
  delete c.previo;
  await guardar(c);
  bombear();
  return true;
}

/** Vuelve a la cola. `cambios`: { terminos, motor, hablantes }. */
async function reintentar(id, cambios = {}) {
  const c = clases.get(id);
  if (!c || c.estado === 'corriendo') return null;
  // lo que hace falta para volver atrás; de un segundo intento vale el primero
  if (Array.isArray(c.segs) && !c.previo) {
    c.previo = { terminos: c.terminos || '', motor: c.motor || 'local', hablantes: c.hablantes === true, creado: c.creado };
  }
  if (typeof cambios.terminos === 'string') c.terminos = cambios.terminos.trim();
  if (cambios.motor) c.motor = cambios.motor === 'scribe' ? 'scribe' : 'local';
  if (typeof cambios.hablantes === 'boolean') c.hablantes = cambios.hablantes;
  if (c.motor !== 'scribe') c.hablantes = false;
  Object.assign(c, { estado: 'cola', error: null, creado: Date.now() });
  await guardar(c);
  bombear();
  return resumen(c);
}

async function editar(id, { nombre, grupo, voz } = {}) {
  const c = clases.get(id);
  if (!c) return null;
  if (typeof nombre === 'string' && nombre.trim()) c.nombre = nombre.trim();
  if (typeof grupo === 'string') c.grupo = grupo;
  // el nombre de quien habla: { h, nombre }; vacío vuelve a «Voz 1»
  if (voz && Number.isInteger(voz.h) && voz.h >= 0) {
    c.voces = { ...c.voces, [voz.h]: String(voz.nombre || '').trim().slice(0, 60) };
    if (!c.voces[voz.h]) delete c.voces[voz.h];
  }
  await guardar(c);
  return resumen(c);
}

const correccionesDe = (grupo) => vocab.grupos[grupo]?.correcciones || [];

async function abrir(id) {
  const c = clases.get(id);
  if (!c) return null;
  const ventana = (await store.loadSettings()).parrafo;
  return {
    clase: resumen(c),
    picos: c.picos || [],
    url: pathToFileURL(c.audio).href,
    hayAudio: fs.existsSync(c.audio),
    ...texto.parrafos(c.segs || [], correccionesDe(c.grupo), { ventana }),
  };
}

async function exportar(id, formato, pisar = false) {
  const c = clases.get(id);
  const f = texto.FORMATOS[formato];
  if (!c || !f) throw new Error('No hay nada que exportar.');
  if (c.estado !== 'lista') throw new Error('La transcripción todavía no está lista.');
  const ruta = path.join(path.dirname(c.audio), path.basename(c.audio, path.extname(c.audio)) + f.ext);
  if (!pisar && fs.existsSync(ruta)) return { existe: true, ruta };
  await fs.promises.writeFile(ruta, f.escribir(c, correccionesDe(c.grupo), { ventana: (await store.loadSettings()).parrafo }), 'utf8');
  return { ruta };
}

/** El texto para copiar; con `voces: false`, sin decir quién habla. */
async function textoPlano(id, { voces = true } = {}) {
  const c = clases.get(id);
  return c ? texto.aTexto(c, correccionesDe(c.grupo), { voces, ventana: (await store.loadSettings()).parrafo }) : '';
}

/* ── Vocabularios ────────────────────────────────────────────────────────── */

function limpiarVocab(v) {
  const out = { grupos: {} };
  for (const [m, d] of Object.entries(v?.grupos || {})) {
    out.grupos[m] = {
      terminos: String(d?.terminos || ''),
      correcciones: (Array.isArray(d?.correcciones) ? d.correcciones : [])
        .map((c) => ({ de: String(c?.de || '').trim(), a: String(c?.a || '').trim() }))
        .filter((c) => c.de && c.a),
    };
  }
  return out;
}

async function guardarGrupo(nombre, datos) {
  const m = String(nombre || '').trim();
  if (!m) throw new Error('El grupo necesita un nombre.');
  vocab.grupos[m] = { ...(vocab.grupos[m] || { terminos: '', correcciones: [] }), ...datos };
  vocab = limpiarVocab(vocab);
  await vocabDoc.write(vocab);
  return vocab;
}

/** Quita el grupo. Sus audios quedan en la biblioteca, sin grupo. */
async function quitarGrupo(nombre) {
  delete vocab.grupos[nombre];
  await vocabDoc.write(vocab);
  for (const c of clases.values()) if (c.grupo === nombre) { c.grupo = ''; await guardar(c); }
  return vocab;
}

/** Cambia el nombre de un grupo: su vocabulario y sus audios lo siguen. */
async function renombrarGrupo(viejo, nuevo) {
  const n = String(nuevo || '').trim();
  if (!n) throw new Error('El grupo necesita un nombre.');
  if (n === viejo) return vocab;
  if (vocab.grupos[n]) throw new Error(`Ya hay un grupo que se llama «${n}».`);
  // se rearma el objeto para que el grupo conserve su lugar en la lista
  vocab = { grupos: Object.fromEntries(Object.entries(vocab.grupos).map(([k, d]) => [k === viejo ? n : k, d])) };
  if (!vocab.grupos[n]) vocab.grupos[n] = { terminos: '', correcciones: [] };
  await vocabDoc.write(vocab);
  for (const c of clases.values()) if (c.grupo === viejo) { c.grupo = n; await guardar(c); }
  return vocab;
}

/* Hasta la 0.1 los grupos eran «materias» y la app nacía con siete de fábrica.
   De ese archivo se quedan las que tienen algo adentro o algún audio: las de
   fábrica que nadie tocó no eran de nadie. */
function migrarVocab(v) {
  if (!v) return { grupos: {} };
  if (v.grupos) return v;
  const usados = new Set([...clases.values()].map((c) => c.grupo).filter(Boolean));
  const grupos = {};
  for (const [m, d] of Object.entries(v['materias'] || {})) {
    const lleno = String(d?.terminos || '').trim() || (Array.isArray(d?.correcciones) && d.correcciones.length);
    if (lleno || usados.has(m)) grupos[m] = d;
  }
  return { grupos };
}

/* ── Arranque ────────────────────────────────────────────────────────────── */

/* La interfaz puede preguntar antes de que termine de leerse el disco (la
   ventana carga en paralelo): quien pregunta espera a `listo`. Sin esto, la
   lista llegaba vacía y las clases guardadas no aparecían. */
let avisarListo;
const listo = new Promise((ok) => { avisarListo = ok; });

async function init(emisor) {
  emitir = emisor || emitir;
  try { await cargar(); } finally { avisarListo(); }
  bombear();
}

async function cargar() {
  for (const c of await col.list()) {
    let cambio = false;
    // lo que estaba corriendo cuando se cerró la app vuelve a la cola
    // …salvo lo que estaba en ElevenLabs: pudo haberse cobrado, y repetirlo se
    // cobra de nuevo. Eso lo decide la persona.
    if (c.estado === 'corriendo') {
      const enNube = c.motor === 'scribe';
      c.estado = enNube ? 'error' : 'cola';
      if (enNube) c.error = 'Se cerró Verba mientras estaba en ElevenLabs. Puede que ya se haya cobrado: si volvés a intentar, se cobra de nuevo.';
      cambio = true;
    }
    // hasta la 0.1 el grupo se llamaba «materia»
    if ('materia' in c) { c.grupo = c.grupo || c['materia'] || ''; delete c['materia']; cambio = true; }
    if (cambio) await col.save(c);
    clases.set(c.id, c);
  }
  const guardado = await vocabDoc.read();
  vocab = limpiarVocab(migrarVocab(guardado));
  if (!guardado || !guardado.grupos) await vocabDoc.write(vocab);
}

module.exports = {
  AUDIO, init, listo, apagar, estado,
  lista: () => [...clases.values()].map(resumen),
  expandir, agregar, quitar, cancelar, reintentar, editar, abrir, exportar, textoPlano,
  vocabularios: () => vocab, guardarGrupo, quitarGrupo, renombrarGrupo,
};
