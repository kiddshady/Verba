'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — leer en voz alta
   La vuelta de la transcripción: un texto que sale como audio. Cada lectura es
   un JSON en la colección `lecturas` y su audio, un WAV en `lecturas-audio`.

   Hay dos voces: la local (Qwen3-TTS, motor/voz_motor.py, que imita la voz de
   una muestra) y las de ElevenLabs, que se cobran por letra. El texto se lee de
   a tramos y cada uno queda en el disco apenas está: si algo se corta, volver a
   intentar sigue desde ahí y no paga de nuevo lo que ya estaba.
   ═══════════════════════════════════════════════════════════════════════════ */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const store = require('./store.cjs');
const lectura = require('./lectura.cjs');
const { entorno, medir, convertir } = require('./audio.cjs');
const eleven = require('./eleven.cjs');
const llave = require('./llave.cjs');
const placa = require('./placa.cjs');

const MODELOS = [
  { id: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base', nombre: 'Grande, 1.7B' },
  { id: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', nombre: 'Chico, 0.6B' },
];
const OCIO_MS = 180000;          // el modelo tarda casi un minuto en cargar: espera más que Whisper
const TRAMO_MS = 180000;         // un tramo que no llega en este rato no va a llegar
const SR = 24000;                // las dos voces entregan PCM de 16 bits, mono, a 24 kHz
const PAUSA = { frase: 0.18, parrafo: 0.55 };
const LARGO_MAX = 200000;        // letras: unas cuatro horas de audio

const col = store.collection('lecturas');
const AUDIOS = path.join(store.ROOT, 'lecturas-audio');
const wavDe = (id) => path.join(AUDIOS, `${store.assertId(id)}.wav`);
const partesDe = (id) => path.join(AUDIOS, `${store.assertId(id)}.partes`);

const lecturas = new Map();
let emitir = () => {};

/* fase: apagado, ocioso, espera (la placa la tiene Whisper), cargando, leyendo, armando */
const V = { fase: 'apagado', corriendo: null, hechos: 0, total: 0 };
const estado = () => ({ ...V });
const avisar = () => emitir({ tipo: 'voz', estado: estado() });
const cortado = () => Object.assign(new Error('Cancelado.'), { name: 'AbortError' });

/* ── La voz local ────────────────────────────────────────────────────────── */

let motor = null;     // { p, modelo, listo, pedidos }
let ocio = null;

function guion() {
  if (process.env.VERBA_VOZ_MOTOR) return process.env.VERBA_VOZ_MOTOR;   // el de mentira de los tests
  let empaquetada = false;
  try { empaquetada = require('electron').app.isPackaged; } catch { /* node pelado */ }
  return empaquetada ? path.join(process.resourcesPath, 'motor', 'voz_motor.py') : path.join(__dirname, '..', 'motor', 'voz_motor.py');
}

function levantar(python, modelo) {
  const p = spawn(python, ['-u', guion(), modelo], { env: entorno(), windowsHide: true });
  const m = { p, modelo, pedidos: new Map(), listo: null };
  let cola = '', quejas = '', abrir, romper;
  m.listo = new Promise((ok, mal) => { abrir = ok; romper = mal; });
  m.listo.catch(() => {});
  const caer = (err) => {
    if (motor === m) motor = null;
    romper(err);
    for (const x of m.pedidos.values()) x.mal(err);
    m.pedidos.clear();
  };
  m.soltar = () => { caer(cortado()); try { p.kill(); } catch { /* ya no estaba */ } };
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    cola += d;
    const lineas = cola.split('\n');
    cola = lineas.pop();
    for (const l of lineas) {
      let ev = null;
      try { ev = JSON.parse(l); } catch { continue; }   // un print suelto de una librería
      if (ev?.ev === 'listo') abrir();
      if (ev?.ev === 'error' && ev.id == null) caer(new Error(ev.msg));
      const x = m.pedidos.get(ev?.id);
      if (!x) continue;
      if (ev.ev === 'audio') { m.pedidos.delete(ev.id); x.ok({ pcm: Buffer.from(ev.pcm, 'base64'), raro: ev.raro === true }); }
      if (ev.ev === 'error') { m.pedidos.delete(ev.id); x.mal(new Error(`La voz local no pudo con un tramo: ${ev.msg}`)); }
    }
  });
  p.stderr.setEncoding('utf8');
  p.stderr.on('data', (d) => { quejas = (quejas + d).slice(-3000); });
  p.stdin.on('error', () => { /* lo cuenta `exit` */ });
  p.on('error', (err) => caer(new Error(`No se pudo iniciar Python («${python}»): ${err.code === 'ENOENT' ? 'no está en esa ruta' : err.message}. Revisala en Ajustes.`)));
  p.on('exit', (cod) => caer(new Error(`La voz local se cerró (código ${cod}). ${quejas.trim().split(/\r?\n/).pop() || ''}`.trim())));
  return m;
}

/** Apaga el proceso, si hay, y espera a que suelte la memoria. */
function soltarMotor() {
  clearTimeout(ocio); ocio = null;
  const m = motor;
  if (V.fase === 'ocioso') { V.fase = 'apagado'; avisar(); }
  if (!m) return Promise.resolve();
  const ido = new Promise((ok) => { m.p.once('exit', ok); setTimeout(ok, 3000).unref?.(); });
  m.soltar();
  return ido;
}
placa.registrar('voz', soltarMotor);

let numero = 0;
function decirLocal(m, op, signal) {
  const id = ++numero;
  return new Promise((ok, mal) => {
    if (signal.aborted) { mal(cortado()); return; }
    const plazo = setTimeout(() => { terminar(mal)(new Error('La voz local dejó de contestar.')); m.soltar(); }, TRAMO_MS);
    const cortar = () => terminar(mal)(cortado());   // el tramo en curso termina solo y no se lo escucha
    const terminar = (fn) => (v) => { clearTimeout(plazo); signal.removeEventListener('abort', cortar); m.pedidos.delete(id); fn(v); };
    signal.addEventListener('abort', cortar, { once: true });
    m.pedidos.set(id, { ok: terminar(ok), mal: terminar(mal) });
    m.p.stdin.write(`${JSON.stringify({ op: 'decir', id, ...op })}\n`);
  });
}

/* ── La cola ─────────────────────────────────────────────────────────────── */

const resumen = (l) => {
  const { tramos, picos, hechos, texto, ...resto } = l;
  return { ...resto, letras: texto.length, avance: hechos?.length || 0 };
};
async function guardar(l) {
  if (lecturas.get(l.id) !== l) return;   // se la quitó mientras se leía: no vuelve al disco
  await col.save(l);
  emitir({ tipo: 'lectura', lectura: resumen(l) });
}

let actual = null;     // { id, ctl } de lo que se está leyendo

async function bombear() {
  if (actual) return;
  const l = [...lecturas.values()].filter((x) => x.estado === 'cola').sort((a, b) => a.creado - b.creado)[0];
  if (!l) {
    V.fase = motor ? 'ocioso' : 'apagado';
    if (motor && !ocio) ocio = setTimeout(soltarMotor, OCIO_MS);
    avisar();
    return;
  }
  const mio = actual = { id: l.id, ctl: new AbortController() };
  Object.assign(V, { corriendo: l.id, hechos: l.hechos?.length || 0, total: l.tramos.length });
  try {
    l.estado = 'corriendo'; l.error = null;
    await guardar(l);
    const t0 = Date.now();
    await (l.motor === 'eleven' ? leerEnLaNube(l, mio.ctl.signal) : leerEnLaPC(l, mio.ctl.signal));
    l.tardo = (l.tardo || 0) + (Date.now() - t0) / 1000;
    if (!mio.ctl.signal.aborted) {
      V.fase = 'armando'; avisar();
      await armar(l);
      if (lecturas.get(l.id) !== l) await fs.promises.rm(wavDe(l.id), { force: true });
      else { Object.assign(l, { estado: 'lista', terminado: Date.now() }); await guardar(l); }
    }
  } catch (err) {
    if (!mio.ctl.signal.aborted) {
      Object.assign(l, { estado: 'error', error: err.message });
      await guardar(l).catch((e) => console.error('[voz]', e));
    }
  } finally {
    if (actual === mio) { actual = null; Object.assign(V, { corriendo: null, hechos: 0, total: 0 }); }
  }
  bombear().catch((err) => console.error('[voz]', err));
}

/** Pide los tramos que faltan y deja cada uno en el disco. */
async function recorrer(l, signal, pedir) {
  const dir = partesDe(l.id);
  await fs.promises.mkdir(dir, { recursive: true });
  l.hechos = (l.hechos || []).slice(0, l.tramos.length);
  const falta = l.hechos.findIndex((_, i) => !fs.existsSync(path.join(dir, `${i}.pcm`)));
  if (falta >= 0) l.hechos.length = falta;
  for (let i = l.hechos.length; i < l.tramos.length; i++) {
    if (signal.aborted) throw cortado();
    Object.assign(V, { fase: 'leyendo', hechos: i }); avisar();
    const { pcm, raro } = await pedir(i);
    if (signal.aborted) throw cortado();
    if (pcm.length < 200) throw new Error('Un tramo volvió sin audio.');
    await fs.promises.writeFile(path.join(dir, `${i}.pcm`), pcm);
    l.hechos.push({ raro: raro === true });
    await guardar(l);
  }
  V.hechos = l.tramos.length;
}

async function leerEnLaPC(l, signal) {
  const st = await store.loadSettings();
  if (!st.vozPython) throw new Error('Falta decir con qué Python corre la voz local: se elige en Ajustes.');
  if (!st.vozMuestra) throw new Error('Falta la muestra de la voz: se elige en Ajustes.');
  if (!fs.existsSync(st.vozMuestra)) throw new Error('La muestra de la voz ya no está en esa ruta. Elegila de nuevo en Ajustes.');
  if (placa.ocupada() && placa.ocupada() !== 'voz') { V.fase = 'espera'; avisar(); }
  const soltar = await placa.tomar('voz');
  try {
    if (signal.aborted) return;
    clearTimeout(ocio); ocio = null;
    if (motor && motor.modelo !== l.modelo) await soltarMotor();
    if (!motor) { V.fase = 'cargando'; avisar(); motor = levantar(st.vozPython, l.modelo); }
    const m = motor;
    // cortar mientras carga: no hay un tramo que esperar, se baja el motor
    const cortar = () => { if (V.fase === 'cargando') m.soltar(); };
    signal.addEventListener('abort', cortar, { once: true });
    await m.listo;
    const idioma = st.idioma === 'auto' ? 'Auto' : 'Spanish';
    await recorrer(l, signal, (i) => decirLocal(m, { texto: l.tramos[i].t, idioma, muestra: st.vozMuestra }, signal));
  } finally { soltar(); }
}

async function leerEnLaNube(l, signal) {
  const clave = await llave.leer();
  if (!clave) throw new Error('Falta la clave de ElevenLabs: se carga en Ajustes.');
  const idioma = (await store.loadSettings()).idioma === 'auto' ? null : 'es';
  await recorrer(l, signal, async (i) => ({
    pcm: await eleven.hablar(l.tramos[i].t, {
      clave, voz: l.voz.id, modelo: l.modelo, idioma, signal,
      previo: l.tramos[i - 1]?.t, siguiente: l.tramos[i + 1]?.t,
    }),
  }));
}

/** Los tramos, en un WAV solo, con sus pausas. De paso, el minuto de cada uno. */
async function armar(l) {
  const dir = partesDe(l.id), sale = wavDe(l.id), borrador = `${sale}.tmp`;
  const f = await fs.promises.open(borrador, 'w');
  let bytes = 0;
  try {
    await f.write(Buffer.alloc(44));
    for (const [i, x] of l.tramos.entries()) {
      const pcm = await fs.promises.readFile(path.join(dir, `${i}.pcm`));
      const par = pcm.length - (pcm.length % 2);
      x.s = bytes / 2 / SR;
      await f.write(pcm.subarray(0, par));
      bytes += par;
      x.e = bytes / 2 / SR;
      x.raro = l.hechos[i].raro;
      const sig = l.tramos[i + 1];
      if (!sig) continue;
      const pausa = Buffer.alloc(Math.round((sig.p === x.p ? PAUSA.frase : PAUSA.parrafo) * SR) * 2);
      await f.write(pausa);
      bytes += pausa.length;
    }
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
    h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28);
    h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(bytes, 40);
    await f.write(h, 0, 44, 0);
  } finally { await f.close(); }
  await fs.promises.rename(borrador, sale);
  l.dur = bytes / 2 / SR;
  // la onda es para dibujar: sin ffmpeg no hay, y el audio está igual
  l.picos = (await medir(sale).catch(() => null))?.picos || [];
  l.hechos = [];
  await fs.promises.rm(dir, { recursive: true, force: true });
}

/* ── Las lecturas ────────────────────────────────────────────────────────── */

async function crear({ texto, nombre = '', motor: cual = 'local', voz = null, modelo = '' } = {}) {
  const limpio = lectura.paraLeer(texto);
  // ElevenLabs entona mejor con más texto de una vez; la voz local se pierde
  const tramos = lectura.tramos(limpio, { max: cual === 'eleven' ? 2400 : 240 });
  if (!tramos.length) throw new Error('No hay nada para leer.');
  if (limpio.length > LARGO_MAX) throw new Error('Es demasiado largo para una sola lectura. Partilo en capítulos.');
  if (cual === 'eleven' && !voz?.id) throw new Error('Elegí una voz de ElevenLabs.');
  const st = await store.loadSettings();
  const l = {
    id: await col.nextId('v'), nombre: String(nombre).trim() || lectura.nombreDe(limpio), texto: limpio,
    motor: cual === 'eleven' ? 'eleven' : 'local', modelo: cual === 'eleven' ? String(modelo) : st.vozModelo,
    voz: cual === 'eleven' ? { id: String(voz.id), nombre: String(voz.nombre || '') } : null,
    estado: 'cola', creado: Date.now(), tramos, hechos: [],
  };
  lecturas.set(l.id, l);
  await guardar(l);
  bombear();
  return resumen(l);
}

async function quitar(id) {
  const l = lecturas.get(id);
  if (!l) return false;
  if (actual?.id === id) { const a = actual; actual = null; Object.assign(V, { corriendo: null, hechos: 0, total: 0 }); a.ctl.abort(); }
  lecturas.delete(id);
  await col.remove(id);
  await fs.promises.rm(partesDe(id), { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(wavDe(id), { force: true }).catch(() => {});
  emitir({ tipo: 'lectura-quitada', id });
  bombear();
  return true;
}

async function reintentar(id) {
  const l = lecturas.get(id);
  if (!l || l.estado !== 'error') return null;
  // con otro modelo local elegido, lo hecho quedaría con dos voces distintas
  const { vozModelo } = await store.loadSettings();
  if (l.motor === 'local' && l.modelo !== vozModelo) { l.modelo = vozModelo; l.hechos = []; }
  Object.assign(l, { estado: 'cola', error: null });
  await guardar(l);
  bombear();
  return resumen(l);
}

async function renombrar(id, nombre) {
  const l = lecturas.get(id);
  if (!l || !String(nombre || '').trim()) return null;
  l.nombre = String(nombre).trim().slice(0, 120);
  await guardar(l);
  return resumen(l);
}

function abrir(id) {
  const l = lecturas.get(id);
  if (!l) return null;
  const wav = wavDe(id);
  return {
    clase: resumen(l), texto: l.texto, picos: l.picos || [], url: pathToFileURL(wav).href,
    hayAudio: l.estado === 'lista' && fs.existsSync(wav),
    parrafos: l.estado === 'lista' ? lectura.parrafos(l.tramos) : [],
  };
}

/** Deja una copia del audio en `destino`: MP3 o WAV, según la extensión. */
async function guardarComo(id, destino) {
  const l = lecturas.get(id);
  if (l?.estado !== 'lista') throw new Error('La lectura todavía no está lista.');
  if (path.extname(destino).toLowerCase() === '.wav') await fs.promises.copyFile(wavDe(id), destino);
  else await convertir(wavDe(id), destino);
  return { ruta: destino };
}

/* ── Arranque ────────────────────────────────────────────────────────────── */

let avisarListo;
const listo = new Promise((ok) => { avisarListo = ok; });

async function init(emisor) {
  emitir = emisor || emitir;
  try {
    for (const l of await col.list()) {
      if (l.estado === 'corriendo') {
        // la local sigue sola desde donde iba; la que se cobra, solo si se lo piden
        const cobra = l.motor === 'eleven';
        l.estado = cobra ? 'error' : 'cola';
        if (cobra) l.error = 'Se cerró Verba mientras leía. Lo que ya estaba quedó guardado: volver a intentar sigue desde ahí.';
        await col.save(l);
      }
      lecturas.set(l.id, l);
    }
  } finally { avisarListo(); }
  bombear();
}

function apagar() {
  actual?.ctl.abort();
  soltarMotor();
}

module.exports = {
  MODELOS, init, listo, apagar, estado, crear, quitar, reintentar, renombrar, abrir, guardarComo,
  lista: () => [...lecturas.values()].map(resumen),
};
