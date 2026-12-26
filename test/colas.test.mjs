/* Las dos colas (src/motor.cjs y src/voz.cjs) y ElevenLabs (src/eleven.cjs), con
   motores y servidor de mentira: ni placa, ni internet, ni créditos.
   `node test/colas.test.mjs`. Necesita el `python` del PATH. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const AQUI = import.meta.dirname;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-colas-'));
process.env.VERBA_DATA = path.join(DIR, 'data');
process.env.VERBA_MOTOR = path.join(AQUI, 'falsos', 'motor.py');
process.env.VERBA_VOZ_MOTOR = path.join(AQUI, 'falsos', 'voz.py');
const srv = await req('./falsos/eleven.cjs')();
process.env.VERBA_ELEVEN_URL = srv.url;

const store = req('../src/store.cjs'), motor = req('../src/motor.cjs'), voz = req('../src/voz.cjs');
const eleven = req('../src/eleven.cjs'), llave = req('../src/llave.cjs'), placa = req('../src/placa.cjs');
llave.leer = async () => 'clave-de-prueba';      // cifrarla necesita Electron: eso lo mira el humo

let n = 0;
const caso = async (nombre, fn) => { await fn(); n++; console.log(`  pass  ${nombre}`); };
const hasta = async (cond, que, ms = 12000) => { const t = Date.now(); while (!cond()) { if (Date.now() - t > ms) throw new Error(`no llegó: ${que}`); await new Promise((r) => setTimeout(r, 15)); } };
function audio(nombre) {
  const f = path.join(DIR, `${nombre}.wav`), b = Buffer.alloc(44 + 16000);
  b.write('RIFF', 0); b.writeUInt32LE(36 + 16000, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(16000, 40);
  for (let i = 0; i < 8000; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), 44 + i * 2);
  fs.writeFileSync(f, b);
  return f;
}
const clase = (id) => motor.lista().find((c) => c.id === id);
const lectura = (id) => voz.lista().find((l) => l.id === id);
const enDisco = (id) => { try { return JSON.parse(fs.readFileSync(path.join(process.env.VERBA_DATA, 'clases', `${id}.json`), 'utf8')); } catch { return null; } };
/** Lista también en el disco: la memoria se entera un instante antes. */
const guardada = (id) => clase(id)?.estado === 'lista' && enDisco(id)?.estado === 'lista';
const agregar = async (nombre, op) => (await motor.agregar([audio(nombre)], op))[0].id;

await store.saveSettings({ vozPython: 'python', vozMuestra: audio('muestra') });
const progresos = [];
await motor.init((ev) => { if (ev.tipo === 'progreso') progresos.push(ev); });
await voz.init(() => {});

try {
  await caso('cortar un audio no le echa la culpa al que sigue', async () => {
    for (let i = 0; i < 4; i++) {
      progresos.length = 0;
      const a = await agregar(`largo ${i}`), b = await agregar(`corto ${i}`);
      await hasta(() => progresos.some((p) => p.id === a), 'que arranque');
      await motor.quitar(a);
      await hasta(() => ['lista', 'error'].includes(clase(b)?.estado), 'el que sigue');
      assert.equal(clase(b).estado, 'lista', clase(b).error);
    }
  });

  await caso('cortar enseguida, antes de que el motor arranque', async () => {
    motor.apagar();
    const a = await agregar('largo ya');
    await motor.quitar(a);
    const b = await agregar('corto ya');
    await hasta(() => clase(b).estado === 'lista', 'el que sigue');
    assert.equal(motor.lista().some((c) => c.nombre === 'largo ya'), false);
  });

  await caso('un motor que se cae de verdad se le anota a su audio, y la cola sigue', async () => {
    const a = await agregar('muere'), b = await agregar('despues');
    await hasta(() => clase(b).estado === 'lista', 'el que sigue');
    assert.equal(clase(a).estado, 'error');
    assert.match(clase(a).error, /CUDA out of memory/);
  });

  await caso('volver a transcribir no pierde lo anterior: en la cola, corriendo o si falla', async () => {
    const id = await agregar('vieja', { terminos: 'uno' });
    await hasta(() => guardada(id), 'la primera');
    const antes = enDisco(id);
    const tapa = await agregar('largo tapa');
    await motor.reintentar(id, { terminos: 'dos', motor: 'scribe' });
    assert.equal(clase(id).conTexto, true);
    await motor.quitar(id);
    assert.deepEqual(enDisco(id), antes, 'quitar de la cola tiene que dejar la de antes, igual');
    await motor.quitar(tapa);

    fs.renameSync(antes.audio, `${antes.audio}.x`);          // ahora falla
    await motor.reintentar(id, { terminos: 'dos' });
    await hasta(() => enDisco(id).estado === 'error', 'la falla');
    assert.deepEqual(enDisco(id).segs, antes.segs);
    await motor.quitar(id);
    assert.deepEqual(enDisco(id), antes);
    fs.renameSync(`${antes.audio}.x`, antes.audio);

    await motor.reintentar(id, { terminos: 'dos' });
    await hasta(() => guardada(id), 'la segunda');
    assert.match(enDisco(id).segs[0].t, /dos$/);
    assert.equal('previo' in enDisco(id), false);
    await motor.quitar(id);
    assert.equal(enDisco(id), null, 'quitar de la biblioteca sí borra');
  });

  await caso('sin Python lo dice en castellano', async () => {
    motor.apagar();
    await store.saveSettings({ python: 'C:/no/existe/python.exe' });
    const id = await agregar('sin python');
    await hasta(() => clase(id).estado === 'error', 'la falla');
    assert.match(clase(id).error, /No se pudo iniciar Python .*Revisala en Ajustes/);
    await store.saveSettings({ python: 'python' });
  });

  await caso('Scribe: sube el archivo entero, con los términos, y separa las voces', async () => {
    const id = await agregar('nube', { motor: 'scribe', hablantes: true, terminos: 'Giai, Folin-Ciocalteu' });
    await hasta(() => ['lista', 'error'].includes(clase(id).estado), 'Scribe');
    assert.equal(clase(id).estado, 'lista', clase(id).error);
    await hasta(() => guardada(id), 'el disco');
    const p = srv.pedidos.at(-1), c = p.cuerpo.toString('latin1');
    assert.equal(p.clave, 'clave-de-prueba');
    assert.ok(p.cuerpo.includes(fs.readFileSync(path.join(DIR, 'nube.wav'))), 'el audio llegó distinto');
    assert.equal((c.match(/name="keyterms"/g) || []).length, 2);
    assert.match(c, /name="diarize"\r\n\r\ntrue/);
    assert.doesNotMatch(c, /nube\.wav/, 'el nombre del archivo no hace falta mandarlo');
    assert.deepEqual(enDisco(id).segs.map((s) => [s.t, s.h]), [['Hola, Dr. Giai.', 0], ['Muchas gracias.', 1]]);
    assert.ok(enDisco(id).picos.length > 10);
    await motor.editar(id, { voz: { h: 0, nombre: 'Fulano' } });
    assert.equal(await motor.textoPlano(id), 'Fulano: Hola, Dr. Giai.\n\nVoz 2: Muchas gracias.\n');
    assert.equal(await motor.textoPlano(id, { voces: false }), 'Hola, Dr. Giai.\n\nMuchas gracias.\n');
  });

  await caso('Scribe: sin créditos lo dice, y cortar mientras espera suelta la cola', async () => {
    srv.modo.stt = 'cuota';
    const a = await agregar('sin creditos', { motor: 'scribe' });
    await hasta(() => clase(a).estado === 'error', 'la falla');
    assert.match(clase(a).error, /créditos/);
    srv.modo.stt = 'mudo';
    const b = await agregar('mudo', { motor: 'scribe' }), c = await agregar('despues de la nube');
    await hasta(() => motor.estado().fase === 'nube', 'que suba');
    await motor.quitar(b);
    await hasta(() => clase(c).estado === 'lista', 'el que sigue');
    srv.modo.stt = 'ok';
  });

  await caso('la clave: una mala se rechaza con palabras', async () => {
    await assert.rejects(eleven.comprobar('mala'), /no reconoce esa clave/);
    assert.equal(await eleven.comprobar('buena'), true);
    const c = await eleven.catalogo('buena');
    assert.deepEqual([c.voces.length, c.modelos.map((m) => m.rapido)], [2, [false, true]]);
  });

  await caso('una lectura local: el audio entero, con pausas y el minuto de cada párrafo', async () => {
    const { id } = await voz.crear({ texto: '# Uno\n\nEl segundo párrafo. Suena raro.' });
    await hasta(() => ['lista', 'error'].includes(lectura(id).estado), 'la lectura');
    assert.equal(lectura(id).estado, 'lista', lectura(id).error);
    const v = voz.abrir(id);
    assert.deepEqual(v.parrafos.map((p) => [+p.t.toFixed(2), p.baja]), [[0, false], [1.05, true]]);
    const wav = fs.readFileSync(path.join(process.env.VERBA_DATA, 'lecturas-audio', `${id}.wav`));
    assert.equal(wav.readUInt32LE(40), wav.length - 44);
    assert.equal(wav.length - 44, (0.5 + 0.55 + 0.5) * 48000);
    assert.equal(fs.existsSync(path.join(process.env.VERBA_DATA, 'lecturas-audio', `${id}.partes`)), false);
    const mp3 = path.join(DIR, 'sale.mp3');
    await voz.guardarComo(id, mp3);
    assert.ok(fs.statSync(mp3).size > 1000);
  });

  await caso('Whisper y la voz se turnan la placa', async () => {
    const l = await voz.crear({ texto: 'Va lento.' });
    await hasta(() => placa.ocupada() === 'voz', 'la voz con la placa');
    const a = await agregar('espera su turno');
    await hasta(() => motor.estado().fase === 'espera', 'que espere');
    await hasta(() => clase(a).estado === 'lista', 'la transcripción');
    assert.equal(lectura(l.id).estado, 'lista');
    assert.equal(voz.estado().fase, 'apagado', 'la voz tiene que soltar la memoria');
  });

  await caso('ElevenLabs: si se corta, reintentar sigue desde ahí y no paga de nuevo', async () => {
    const tts = () => srv.pedidos.filter((p) => p.url.startsWith('/v1/text-to-speech/'));
    srv.modo.cortarEn = 3;
    const { id } = await voz.crear({ texto: 'Uno.\n\nDos.\n\nTres.', motor: 'eleven', voz: { id: 'v1', nombre: 'Marta' }, modelo: 'eleven_multilingual_v2' });
    await hasta(() => lectura(id).estado === 'error', 'el corte');
    assert.equal(lectura(id).avance, 2);
    srv.modo.cortarEn = Infinity;
    await voz.reintentar(id);
    await hasta(() => lectura(id).estado === 'lista', 'la lectura');
    assert.deepEqual(tts().map((p) => JSON.parse(p.cuerpo).text), ['Uno.', 'Dos.', 'Tres.', 'Tres.']);
    assert.equal(JSON.parse(tts()[1].cuerpo).previous_text, 'Uno.');
  });

  await caso('quitar una lectura a medio hacer no deja nada', async () => {
    const { id } = await voz.crear({ texto: 'Lento lento.\n\nMás lento.\n\nY lento.' });
    await hasta(() => voz.estado().fase === 'leyendo', 'que empiece');
    await voz.quitar(id);
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(fs.readdirSync(path.join(process.env.VERBA_DATA, 'lecturas-audio')).filter((f) => f.startsWith(id)), []);
    assert.equal(fs.existsSync(path.join(process.env.VERBA_DATA, 'lecturas', `${id}.json`)), false);
  });

  console.log(`colas: ${n} casos, todos pasan`);
} catch (err) {
  console.error('  FALLA', err);
  process.exitCode = 1;
} finally {
  motor.apagar(); voz.apagar(); srv.cerrar();
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 5 });
  process.exit();
}
