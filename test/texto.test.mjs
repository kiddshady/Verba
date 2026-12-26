/* El texto: calidad, párrafos, correcciones y formatos de salida (src/texto.cjs).
   Node pelado, sin Electron: `node test/texto.test.mjs`. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const T = createRequire(import.meta.url)('../src/texto.cjs');
let n = 0;
const caso = (nombre, fn) => { fn(); n++; console.log(`  pass  ${nombre}`); };

const seg = (s, e, t, lp = -0.1, extra = {}) => ({ s, e, t, lp, ns: 0.01, cr: 1.4, ...extra });

caso('reloj y lapso', () => {
  assert.equal(T.reloj(0), '0:00');
  assert.equal(T.reloj(75), '1:15');
  assert.equal(T.reloj(3725), '1:02:05');
  assert.equal(T.lapso(45), '45 s');
  assert.equal(T.lapso(271), '4 min 31 s');
  assert.equal(T.lapso(5160), '1 h 26 min');
  assert.equal(T.relojSrt(3661.5), '01:01:01,500');
});

caso('calidad: confianza por tiempo, bucles e inventos', () => {
  const q = T.calidad([
    seg(0, 30, 'Uno.', -0.1), seg(30, 40, 'Dos.', -0.8), seg(40, 50, 'Tres tres tres.', -0.2, { cr: 3.1 }),
    seg(50, 52, 'Gracias.', -0.9),
  ]);
  assert.deepEqual(q, { alta: 80, bucles: 1, inventos: 1 });
  assert.deepEqual(T.calidad([]), { alta: 0, bucles: 0, inventos: 0 });
});

caso('lo que decide si es un invento es el audio, no la frase', () => {
  assert.equal(T.esInvento(seg(0, 1, 'Muchas gracias.', -0.1, { vz: 41 })), false);
  assert.equal(T.esInvento(seg(0, 1, 'Muchas gracias.', -0.2, { vz: 15.5 })), false);
  assert.equal(T.esInvento(seg(0, 1, 'Gracias.', -0.2, { vz: 0.8 })), true);
  assert.equal(T.esInvento(seg(0, 20, 'Glosario, guanetidina, reserpina.', -0.5, { vz: 1.5 })), true);
  assert.equal(T.esInvento(seg(0, 5, 'Una oración dicha bajito.', -0.5, { vz: 5 })), false);
});

caso('las palabras de Scribe: oraciones, pausas y quién habla', () => {
  const w = (text, start, end, speaker_id = null, logprob = -0.1) => ({ text, type: 'word', start, end, speaker_id, logprob });
  const una = T.segmentosDe([w('El', 0, 0.2), { text: ' ', type: 'spacing' }, w('Dr.', 0.2, 0.4), { text: ' ', type: 'spacing' }, w('midió.', 0.5, 1), w('Después', 1.1, 1.5), w('siguió', 4, 4.5)]);
  assert.deepEqual(una.map((g) => [g.s, g.e, g.t]), [[0, 1, 'El Dr. midió.'], [1.1, 1.5, 'Después'], [4, 4.5, 'siguió']]);
  assert.equal('h' in una[0], false);
  const dos = T.segmentosDe([w('Hola', 0, 1, 'x'), w('Muchas gracias.', 1.1, 2, 'y')]);
  assert.deepEqual(dos.map((g) => g.h), [0, 1]);
  const c = { nombre: 'x', archivo: 'x', motor: 'scribe', dur: 2, segs: dos, voces: { 1: 'Marta' } };
  assert.match(T.aMarkdown(c, []), /\*\*\[0:01\]\*\* \*\*Marta:\*\* Muchas gracias\./);
  assert.match(T.aSrt(c, []), /Voz 1: Hola[\s\S]*Marta: Muchas gracias\./);
  assert.deepEqual(T.segmentosDe([]), []);
});

caso('un «gracias» adentro de una oración no es invento', () => {
  assert.equal(T.esInvento(seg(0, 1, 'Gracias.')), true);
  assert.equal(T.esInvento(seg(0, 1, '¡Gracias!')), true);
  assert.equal(T.esInvento(seg(0, 1, 'Gracias a la MAO, se degrada.')), false);
  assert.equal(T.esInvento(seg(0, 1, 'Subtítulos realizados por la comunidad de Amara.org')), true);
});

caso('correcciones: palabra entera, sin distinguir mayúsculas', () => {
  const k = T.armarCorrector([{ de: 'reserfina', a: 'reserpina' }, { de: 'receptores H1', a: 'receptores α1' }]);
  const p = T.corregir('La reserfina baja la presión. Reserfina, dije. Los receptores H1 no; la reserfinada tampoco.', k);
  assert.equal(p.map((x) => x.t).join(''), 'La reserpina baja la presión. Reserpina, dije. Los receptores α1 no; la reserfinada tampoco.');
  assert.deepEqual(p.filter((x) => x.fx != null).map((x) => [x.fx, x.de]), [[0, 'reserfina'], [0, 'Reserfina'], [1, 'receptores H1']]);
  assert.equal(T.armarCorrector([{ de: '', a: 'x' }, { de: 'igual', a: 'Igual' }]), null);
});

caso('párrafos: cortan cerca de los 55 s y en un punto', () => {
  const segs = [];
  for (let i = 0; i < 20; i++) segs.push(seg(i * 10, i * 10 + 10, i % 2 ? 'sigue la idea' : 'Termina acá.'));
  const { parrafos } = T.parrafos(segs);
  assert.ok(parrafos.length >= 3);
  assert.equal(parrafos[0].t, 0);
  for (const p of parrafos.slice(0, -1)) {
    assert.ok(p.e - p.t >= 55 && p.e - p.t <= 90, `párrafo de ${p.e - p.t} s`);
    assert.match(T.textoDe(p), /\.$/);
  }
});

caso('párrafos: el largo se puede pedir', () => {
  const segs = [];
  for (let i = 0; i < 18; i++) segs.push(seg(i * 10, i * 10 + 10, 'Una oración.'));
  const cortos = T.parrafos(segs, [], { ventana: 30 }).parrafos;
  const largos = T.parrafos(segs, [], { ventana: 90 }).parrafos;
  assert.equal(cortos.length, 6);
  assert.equal(largos.length, 2);
  assert.equal(T.parrafos(segs, [], { ventana: 0 }).parrafos.length, T.parrafos(segs).parrafos.length);
});

caso('párrafos: confianza baja, inventos marcados y usos con su minuto', () => {
  const segs = [seg(0, 20, 'La reserfina bloquea el VMAT.', -0.1), seg(20, 60, 'Otra vez reserfina.', -0.2), seg(60, 62, 'Gracias.', -1.2),
    seg(62, 120, '¿Y el propranolol dónde entra?', -0.9)];
  const { parrafos, usos } = T.parrafos(segs, [{ de: 'reserfina', a: 'reserpina' }]);
  assert.equal(parrafos.length, 2);
  assert.equal(parrafos[0].baja, false);
  assert.equal(parrafos[1].baja, true);
  assert.equal(parrafos[1].partes.some((x) => x.inv), true);
  assert.equal(T.textoDe(parrafos[1]), '¿Y el propranolol dónde entra?');
  assert.deepEqual(usos, [{ i: 0, de: 'reserfina', a: 'reserpina', en: [0, 20] }]);
});

const clase = {
  nombre: 'Sistema adrenérgico', archivo: 'QM 08-10.mp3', grupo: 'Medicinal', dur: 122, modelo: 'large-v3-turbo', tardo: 9,
  segs: [seg(0, 20, 'La reserfina bloquea el VMAT.'), seg(20, 60, 'Otra vez reserfina.'), seg(60, 62, 'Gracias.'), seg(62, 120, '¿Y el propranolol?', -0.9)],
};
const corr = [{ de: 'reserfina', a: 'reserpina' }];

caso('Markdown: cabecera, tiempos, tabla de correcciones y lo que hay que chequear', () => {
  const md = T.aMarkdown(clase, corr);
  assert.match(md, /^# Sistema adrenérgico\n/);
  assert.match(md, /\*\*Duración:\*\* 2:02/);
  assert.match(md, /\*\*Grupo:\*\* Medicinal/);
  assert.match(md, /\*\*\[0:00\]\*\* La reserpina bloquea el VMAT\. Otra vez reserpina\./);
  assert.match(md, /\| reserfina \| reserpina \| 0:00, 0:20 \|/);
  assert.match(md, /\[1:00\] Posible invento en un silencio/);
  assert.match(md, /Confianza baja: «¿Y el propranolol\?»/);
  assert.doesNotMatch(md.split('## Correcciones')[0], /Gracias/);
});

caso('texto corrido, con tiempos y SRT', () => {
  assert.equal(T.aTexto(clase, corr), 'La reserpina bloquea el VMAT. Otra vez reserpina.\n\n¿Y el propranolol?\n');
  assert.match(T.aTexto(clase, corr, { tiempos: true }), /^\[0:00\] La reserpina/);
  const srt = T.aSrt(clase, corr);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:20,000\nLa reserpina bloquea el VMAT\.\n\n2\n/);
  assert.equal(srt.includes('Gracias'), false);
  assert.equal((srt.match(/-->/g) || []).length, 3);
});

const { paraLeer, tramos, parrafos: leidos } = createRequire(import.meta.url)('../src/lectura.cjs');
caso('leer en voz alta: sin marcas de Markdown ni minutos', () => {
  const t = paraLeer('---\ntitulo: x\n---\n# Uno\n\n**[0:58]** Con **negrita** y [un link](http://a.b/c).\n\n| a | b |\n|---|---|\n| c | d |\n\n- item\n');
  assert.equal(t, 'Uno\n\nCon negrita y un link.\n\na, b\n\nc, d\n\nitem');
});
caso('leer en voz alta: los tramos no pierden ni una palabra y respetan el máximo', () => {
  const texto = `El Dr. Zarelli midió 0.5 mg. ¿Y ahora? ${'palabra larga, '.repeat(60)}fin.\n***\nOtro.`;
  const l = tramos(texto, { max: 200 });
  assert.ok(l.every((x) => x.t.length <= 200));
  assert.equal(l.map((x) => x.t).join(' '), texto.replace('\n***\n', ' '));
  assert.equal(l.at(-1).p, 1);
  assert.deepEqual(leidos([{ p: 0, t: 'a', s: 0, e: 1 }, { p: 0, t: 'b', s: 1, e: 2, raro: true }, { p: 1, t: 'c', s: 2, e: 3 }]).map((p) => [p.t, p.e, p.baja]), [[0, 2, true], [2, 3, false]]);
});

console.log(`texto: ${n} casos, todos pasan`);
