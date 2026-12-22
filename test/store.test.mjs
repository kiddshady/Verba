/* ═══════════════════════════════════════════════════════════════════════════
   Escritura atómica bajo concurrencia.

   Existe porque en una app real dos guardados del mismo archivo se solaparon y
   el segundo murió con ENOENT: el `.tmp` tenía nombre fijo y el primero en
   renombrar se lo llevaba. La escritura perdida no dio ningún error visible —
   solo un registro que quedó congelado a mitad. Un test secuencial nunca lo
   habría encontrado, por eso acá se dispara todo a la vez.
   ═══════════════════════════════════════════════════════════════════════════ */

import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const require = createRequire(import.meta.url);

let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FALLA ${n} ${x}`); } };

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'opal-store-'));
process.env.VERBA_DATA = DIR;
const store = require('../src/store.cjs');

console.log('\n1. Escrituras simultáneas del mismo archivo');
const file = path.join(DIR, 'concurrente.json');

// 40 escrituras a la vez: el escenario que rompía antes.
const resultados = await Promise.allSettled(
  Array.from({ length: 40 }, (_, i) => store.writeJSON(file, { n: i })),
);
const fallidas = resultados.filter((r) => r.status === 'rejected');
ok('ninguna escritura falla', fallidas.length === 0,
  fallidas.slice(0, 2).map((f) => f.reason?.message).join(' · '));

ok('el archivo final es JSON válido y completo', (() => {
  try { return typeof JSON.parse(fs.readFileSync(file, 'utf8')).n === 'number'; } catch { return false; }
})());

ok('gana la última en encolarse', JSON.parse(fs.readFileSync(file, 'utf8')).n === 39);

const sobrantes = fs.readdirSync(DIR).filter((f) => f.includes('.tmp'));
ok('no quedan temporales tirados', sobrantes.length === 0, sobrantes.join(', '));

console.log('\n2. Bloqueo transitorio del destino (lo que pasa en Windows)');
const lockFile = path.join(DIR, 'bloqueado.json');
await store.writeJSON(lockFile, { v: 0 });
// Mantener el archivo abierto un rato simula el EPERM del rename en Windows.
const fh = fs.openSync(lockFile, 'r+');
const escritura = store.writeJSON(lockFile, { v: 99 });
setTimeout(() => fs.closeSync(fh), 120);
let sobrevivio = true;
try { await escritura; } catch (err) { sobrevivio = false; console.log('    →', err.message); }
ok('la escritura sobrevive al bloqueo', sobrevivio);
ok('y el valor nuevo quedó', JSON.parse(fs.readFileSync(lockFile, 'utf8')).v === 99);

console.log('\n3. Un JSON corrupto no borra los datos');
const roto = path.join(DIR, 'roto.json');
fs.writeFileSync(roto, '{ esto no es json');
const leido = await store.readJSON(roto, { fallback: true });
ok('devuelve el fallback', leido?.fallback === true);
ok('y aparta el archivo ilegible en vez de perderlo',
  fs.readdirSync(DIR).some((f) => f.startsWith('roto.json.corrupto-')),
  fs.readdirSync(DIR).join(', '));

console.log('\n4. Ajustes');
const base = await store.loadSettings();
ok('el primer arranque escribe los defaults', base.schema === store.SCHEMA && fs.existsSync(store.SETTINGS_FILE));
const parche = await store.saveSettings({ densidad: 'amplia' });
ok('guardar un parche no pisa el resto', parche.densidad === 'amplia' && parche.seguirAudio === store.DEFAULT_SETTINGS.seguirAudio && parche.seguirAudio === true);
// Una clave nueva del código tiene que aparecer en un archivo viejo.
await store.writeJSON(store.SETTINGS_FILE, { schema: store.SCHEMA, densidad: 'compacta' });
const completado = await store.loadSettings();
ok('las claves nuevas se completan solas', 'seguirAudio' in completado && completado.densidad === 'compacta');

console.log('\n5. Colección');
const col = store.collection('items');
const id = await col.nextId('n');
ok('el primer id es n-0001', id === 'n-0001', id);
await Promise.all([
  col.save({ id, name: 'uno' }),
  col.save({ id: 'n-0002', name: 'dos' }),
  col.save({ id: 'n-0003', name: 'tres' }),
]);
const lista = await col.list();
ok('lista los tres', lista.length === 3, String(lista.length));
ok('se pueden releer', (await col.get('n-0002'))?.name === 'dos');
ok('el id siguiente sigue la cuenta', (await col.nextId('n')) === 'n-0004');
await col.remove('n-0002');
ok('borrar saca de la lista', (await col.list()).length === 2);

console.log('\n6. Un id no puede escapar de la carpeta de datos');
for (const malo of ['../fuera', 'a/b', '..\\..\\x', '', 'con espacio', '.oculto']) {
  let tiro = false;
  try { store.assertId(malo); } catch { tiro = true; }
  ok(`rechaza ${JSON.stringify(malo)}`, tiro);
}

console.log('\n7. Lo que se aparta queda anotado, para avisar');
fs.writeFileSync(path.join(DIR, 'roto2.json'), '{ "a": ');
const d2 = store.doc('roto2');
ok('antes de leer, nada apartado', d2.aside === null);
await d2.read();
ok('el documento sabe adónde fue a parar', /roto2\.json\.corrupto-\d+$/.test(d2.aside || '') && fs.existsSync(d2.aside), String(d2.aside));
ok('y la lista de la corrida lo tiene', store.asides().some((a) => a.file.endsWith('roto2.json')));

console.log('\n8. Escritura sincrónica (el apagado de Windows)');
const sf = path.join(DIR, 'apagado.json');
store.writeJSONSync(sf, { n: 1 });
ok('vuelve con el archivo ya en el disco', JSON.parse(fs.readFileSync(sf, 'utf8')).n === 1);
const vieja = store.writeJSON(sf, { n: 'vieja' });   // encolada ANTES de la sincrónica
store.writeJSONSync(sf, { n: 2 });
await vieja;
ok('una asíncrona encolada antes no la pisa después', JSON.parse(fs.readFileSync(sf, 'utf8')).n === 2, fs.readFileSync(sf, 'utf8'));
await store.writeJSON(sf, { n: 3 });
ok('las que se encolan después escriben normal', JSON.parse(fs.readFileSync(sf, 'utf8')).n === 3);
ok('sin temporales tirados', !fs.readdirSync(DIR).some((f) => f.includes('.tmp')));

console.log('\n9. Un archivo tomado al leer no es un archivo vacío');
if (process.platform === 'win32') {
  const { spawn } = await import('child_process');
  const tomado = path.join(DIR, 'tomado.json');
  fs.writeFileSync(tomado, JSON.stringify({ v: 1 }));
  // Otro programa lo abre sin compartir nada (lo que hace un backup o un antivirus).
  const hold = (ms) => new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${tomado}', 'Open', 'ReadWrite', 'None'); 'listo'; Start-Sleep -Milliseconds ${ms}; $f.Close()`]);
    ps.stdout.once('data', () => resolve(ps));
  });
  const exited = (ps) => new Promise((r) => (ps.exitCode !== null ? r() : ps.on('exit', r)));
  // Soltarlo «enseguida» se cuenta en intentos y no en milisegundos: con un
  // bloqueo de 200 ms de verdad, la máquina lenta de GitHub no llegaba.
  const real = fs.promises.readFile; let veces = 0;
  fs.promises.readFile = async (...x) => { if (veces++ < 2) throw Object.assign(new Error('tomado'), { code: 'EBUSY' }); return real(...x); };
  const leido = await store.readJSON(tomado, null).catch((e) => e);
  fs.promises.readFile = real;
  ok('si se suelta enseguida, el reintento lo lee', leido?.v === 1 && veces === 3, leido?.code || JSON.stringify({ leido, veces }));
  const ps = await hold(4000);
  const err = await store.readJSON(tomado, null).then((v) => v, (e) => e);
  ok('si sigue tomado, el error sube (no es "no hay nada")', ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code), String(err?.code ?? JSON.stringify(err)));
  ps.kill();
  await exited(ps);
} else {
  console.log('  (solo en Windows)');
}

console.log('\n10. Dos guardados de ajustes a la vez');
/* Guardar es leer, mezclar y escribir. Sin la fila, los dos leían el mismo
   archivo viejo y el segundo escribía encima sin el cambio del primero. */
await store.saveSettings({ autoGuardado: true, densidad: 'comoda' });
await Promise.all([store.saveSettings({ autoGuardado: false }), store.saveSettings({ densidad: 'compacta' })]);
const juntos = await store.loadSettings();
ok('los dos cambios quedan', juntos.autoGuardado === false && juntos.densidad === 'compacta', JSON.stringify(juntos));
await Promise.all(Array.from({ length: 10 }, (_, i) => store.saveSettings({ [`k${i}`]: i })));
const diez = await store.loadSettings();
ok('diez a la vez, ninguno se pierde', Array.from({ length: 10 }, (_, i) => diez[`k${i}`] === i).every(Boolean), JSON.stringify(diez));
// updateSettings ve lo que dejó el anterior, aunque se haya pedido antes de que llegue.
await store.saveSettings({ lista: [] });
await Promise.all(['a', 'b', 'c'].map((x) => store.updateSettings((cur) => ({ lista: [...cur.lista, x] }))));
const enFila = JSON.stringify((await store.loadSettings()).lista);
ok('updateSettings parte de lo último guardado', enFila === '["a","b","c"]', enFila);
const antes = fs.statSync(store.SETTINGS_FILE).mtimeMs;
await store.updateSettings(() => null);
ok('sin parche, el archivo no se toca', fs.statSync(store.SETTINGS_FILE).mtimeMs === antes);
// Un guardado que falla no traba la fila: los que vienen siguen andando.
await store.updateSettings(() => { throw new Error('a propósito'); }).catch(() => {});
ok('una falla no traba a los que vienen', (await store.saveSettings({ densidad: 'amplia' })).densidad === 'amplia');

console.log('\n11. Borrar: lo que no se pudo borrar se dice');
{
  const fsp = fs.promises; const real = fsp.unlink;
  const col = store.collection('borrables');
  await col.save({ id: 'uno' });
  let veces = 0;
  fsp.unlink = async (p) => { if (veces++ < 2) throw Object.assign(new Error('tomado'), { code: 'EBUSY' }); return real(p); };
  await col.remove('uno');
  ok('tomado un instante: reintenta y lo borra', (await col.get('uno')) === null && veces === 3, String(veces));
  await col.save({ id: 'dos' });
  fsp.unlink = async () => { throw Object.assign(new Error('tomado'), { code: 'EPERM' }); };
  ok('si no se suelta, el error sube y el ítem sigue', await col.remove('dos').then(() => false, (e) => e.code === 'EPERM') && (await col.get('dos'))?.id === 'dos');
  fsp.unlink = real;
  ok('borrar lo que no existe no es un error', await col.remove('nunca-estuvo').then(() => true, () => false));
  const g = col.save({ id: 'tres' }); const b = col.remove('tres'); await Promise.all([g, b]);
  ok('un guardado que venía de antes no revive lo borrado', (await col.get('tres')) === null);
}

fs.rmSync(DIR, { recursive: true, force: true });
console.log(`\n═══ ${pass} ok · ${fail} fallas ═══`);
process.exit(fail ? 1 : 0);
