'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — el texto
   Todo lo que se hace con los segmentos de una transcripción, sin tocar el disco ni
   Electron: medir la calidad, armar párrafos, aplicar las correcciones del
   vocabulario y escribir cada formato de salida. Es puro a propósito: lo usan
   el proceso principal y los tests con node pelado.

   Un segmento es { s, e, t, lp, ns, cr, vz, h }: principio y fin en segundos,
   el texto, avg_logprob, no_speech_prob y compression_ratio, cuánto sube el
   audio sobre el piso (vz, en dB) y quién habla (h: 0, 1, 2… si se separó).
   ═══════════════════════════════════════════════════════════════════════════ */

const LP_ALTA = -0.3;     // por encima, Whisper estaba seguro
const LP_BAJA = -0.5;     // el promedio de un párrafo por debajo: confianza baja
const CR_BUCLE = 2.4;     // compresión por encima: se quedó repitiendo
const VENTANA = 55;       // segundos por párrafo, si no se pide otra cosa
const TOPE = 1.55;        // y no más que esto, por la ventana, aunque no haya un punto

/* Lo que Whisper escribe cuando no hay voz. La frase sola no alcanza para
   saberlo («Muchas gracias.» es como termina media clase), así que decide el
   audio: `vz` dice cuánto sube ese tramo sobre el piso de la grabación. Medido:
   con voz, de 15 dB para arriba; en silencio o ruido parejo, menos de 2. Una
   transcripción de antes de la 0.4 no trae `vz`: ahí queda solo la frase. */
const FRASE_HECHA = /^(¡?(muchas )?gracias\.?!?|¡?gracias por (ver|mirar|escuchar).*|¡?suscr[ií]b(ete|anse).*)$/i;
const CREDITOS = /^(subt[ií]tulos? (por|realizados|creados).*|.*amara\.org.*)$/i;   // esto no lo dice nadie
const VZ_NADA = 3;        // por debajo no hay nadie hablando, diga lo que diga el texto
const VZ_FRASE = 8;       // y si encima es una frase hecha, se le pide más
const VZ_DICHO = 99;      // Scribe no rellena los silencios: lo que escribe, alguien lo dijo

function esInvento(seg) {
  const t = String(seg.t || '').trim();
  if (CREDITOS.test(t)) return true;
  if (typeof seg.vz !== 'number') return FRASE_HECHA.test(t);
  return seg.vz < (FRASE_HECHA.test(t) ? VZ_FRASE : VZ_NADA);
}

function calidad(segs = []) {
  let total = 0, alta = 0, bucles = 0, inventos = 0;
  for (const g of segs) {
    if (esInvento(g)) { inventos++; continue; }
    const d = Math.max(0, g.e - g.s);
    total += d;
    if (g.lp > LP_ALTA) alta += d;
    if (g.cr > CR_BUCLE) bucles++;
  }
  return { alta: total ? Math.round((alta / total) * 100) : 0, bucles, inventos };
}

/* ── Tiempos ─────────────────────────────────────────────────────────────── */

const dos = (n) => String(n).padStart(2, '0');

/** 75 → «1:15», 3725 → «1:02:05». */
function reloj(seg) {
  const s = Math.max(0, Math.floor(seg));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${dos(m)}:${dos(s % 60)}` : `${m}:${dos(s % 60)}`;
}

/** 4 min 31 s, 1 h 26 min. */
function lapso(seg) {
  const s = Math.round(seg);
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

function relojSrt(seg) {
  const ms = Math.max(0, Math.round(seg * 1000));
  return `${dos(Math.floor(ms / 3600000))}:${dos(Math.floor(ms / 60000) % 60)}:${dos(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
}

/* ── Correcciones ────────────────────────────────────────────────────────────
   [{ de, a }]: lo que Whisper escribe y lo que debería decir. Se aplican al
   mostrar y al exportar, nunca sobre lo guardado: sacar una corrección
   devuelve el texto original. Palabra entera, sin distinguir mayúsculas; si
   lo que estaba empezaba en mayúscula, lo corregido también. */

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function armarCorrector(correcciones = []) {
  const validas = correcciones
    .map((c, i) => ({ i, de: String(c?.de || '').trim(), a: String(c?.a || '').trim() }))
    .filter((c) => c.de && c.a && c.de.toLowerCase() !== c.a.toLowerCase());
  if (!validas.length) return null;
  const porTexto = new Map(validas.map((c) => [c.de.toLowerCase(), c]));
  const alternativas = [...porTexto.keys()].sort((x, y) => y.length - x.length).map(escRe).join('|');
  return { re: new RegExp(`(?<![\\p{L}\\p{N}])(${alternativas})(?![\\p{L}\\p{N}])`, 'giu'), porTexto };
}

/** El texto partido en partes: { t } o { t, fx: índice, de: lo que decía }. */
function corregir(texto, corrector) {
  if (!corrector) return [{ t: texto }];
  const partes = [];
  let desde = 0;
  corrector.re.lastIndex = 0;
  for (let m; (m = corrector.re.exec(texto));) {
    const c = corrector.porTexto.get(m[1].toLowerCase());
    if (!c) continue;
    if (m.index > desde) partes.push({ t: texto.slice(desde, m.index) });
    const mayus = m[1][0] !== m[1][0].toLowerCase() && c.a[0] === c.a[0].toLowerCase();
    partes.push({ t: mayus ? c.a[0].toUpperCase() + c.a.slice(1) : c.a, fx: c.i, de: m[1] });
    desde = m.index + m[1].length;
  }
  if (desde < texto.length) partes.push({ t: texto.slice(desde) });
  return partes;
}

const plano = (partes) => partes.map((p) => p.t).join('');

/* ── Párrafos ────────────────────────────────────────────────────────────────
   Tramos de unos 55 segundos (o lo que se pida) que cortan en el fin de una oración. Cada uno
   lleva su minuto, si la confianza fue baja y el texto ya en partes. */

function parrafos(segs = [], correcciones = [], { ventana } = {}) {
  const minimo = Number(ventana) > 0 ? Number(ventana) : VENTANA;
  const corrector = armarCorrector(correcciones);
  const usos = new Map();   // índice de corrección → [segundos]
  const out = [];
  let p = null;
  const cerrar = () => {
    if (!p) return;
    p.lp = p.peso ? p.suma / p.peso : 0;
    p.baja = p.peso > 0 && p.lp < LP_BAJA;
    delete p.suma; delete p.peso;
    out.push(p);
    p = null;
  };
  for (const g of segs) {
    const texto = String(g.t || '').trim();
    if (!texto) continue;
    // cuando cambia quien habla, cambia el párrafo
    if (p && (p.h ?? null) !== (g.h ?? null)) cerrar();
    if (!p) p = { t: g.s, e: g.e, partes: [], suma: 0, peso: 0, ...(g.h != null && { h: g.h }) };
    if (p.partes.length) p.partes.push({ t: ' ' });
    if (esInvento(g)) {
      p.partes.push({ t: texto, inv: true });
    } else {
      for (const parte of corregir(texto, corrector)) {
        p.partes.push(parte);
        if (parte.fx != null) (usos.get(parte.fx) || usos.set(parte.fx, []).get(parte.fx)).push(g.s);
      }
      const d = Math.max(0.01, g.e - g.s);
      p.suma += g.lp * d; p.peso += d;
    }
    p.e = g.e;
    const largo = g.e - p.t;
    if ((largo >= minimo && /[.?!…]["»)]?$/.test(texto)) || largo >= minimo * TOPE) cerrar();
  }
  cerrar();
  return {
    parrafos: out,
    usos: [...usos.entries()].sort((a, b) => a[1][0] - b[1][0])
      .map(([i, en]) => ({ i, de: correcciones[i].de, a: correcciones[i].a, en })),
  };
}

/** El texto de un párrafo para exportar: corregido y sin los inventos. */
const textoDe = (p) => plano(p.partes.filter((x) => !x.inv)).replace(/\s+/g, ' ').trim();

/** Cómo se llama quien habla: el nombre que se le puso, o «Voz 1». */
const nombreVoz = (clase, h) => String(clase.voces?.[h] || '').trim() || `Voz ${h + 1}`;
const quien = (clase) => (clase.motor === 'scribe' ? 'Scribe' : 'Whisper');

/* ── Las palabras de Scribe ──────────────────────────────────────────────────
   Scribe devuelve palabra por palabra; acá se juntan en segmentos como los de
   Whisper: una oración, o menos si cambia quien habla, hay una pausa larga o la
   oración no termina nunca. La confianza es el promedio de sus palabras. */

const ABREVIADA = /^(dr|dra|sr|sra|srta|prof|lic|ing|farm|etc|ej|pág|art|vs)\.$/i;

function segmentosDe(palabras = []) {
  const out = [], voces = new Map();
  let g = null;
  const cerrar = () => {
    if (g && g.t.trim()) {
      const { suma, n, ...seg } = g;
      out.push({ ...seg, t: g.t.replace(/\s+/g, ' ').trim(), s: +g.s.toFixed(2), e: +g.e.toFixed(2), lp: +(suma / n).toFixed(3), ns: 0, cr: 1, vz: VZ_DICHO });
    }
    g = null;
  };
  let ultimo = 0;
  for (const w of palabras) {
    const t = String(w?.text ?? '');
    if (w?.type === 'audio_event' || !t) continue;
    if (w.type === 'spacing') { if (g) g.t += ' '; continue; }
    const s = Number.isFinite(w.start) ? w.start : ultimo;
    const e = Number.isFinite(w.end) ? w.end : s;
    const quienes = w.speaker_id ?? null;
    if (quienes !== null && !voces.has(quienes)) voces.set(quienes, voces.size);
    const h = quienes === null ? null : voces.get(quienes);
    if (g && (g.h !== h || s - g.e > 1.5 || e - g.s > 20)) cerrar();
    if (!g) g = { s, e, t: '', h, suma: 0, n: 0 };
    g.t += t; g.e = e; g.n++;
    g.suma += Number.isFinite(w.logprob) ? w.logprob : 0;
    ultimo = e;
    if (/[.?!…]["»)]?$/.test(t) && !ABREVIADA.test(t)) cerrar();
  }
  cerrar();
  // una sola voz: decir «Voz 1» en cada párrafo no agrega nada
  if (voces.size < 2) for (const seg of out) delete seg.h;
  return out;
}

/* ── Salidas ─────────────────────────────────────────────────────────────── */

function aMarkdown(clase, correcciones = [], opciones = {}) {
  const { parrafos: ps, usos } = parrafos(clase.segs, correcciones, opciones);
  const q = calidad(clase.segs);
  const l = [`# ${clase.nombre}`, ''];
  l.push(`- **Audio:** ${clase.archivo}`);
  if (clase.grupo) l.push(`- **Grupo:** ${clase.grupo}`);
  l.push(`- **Duración:** ${reloj(clase.dur || 0)}`);
  l.push(`- **Confianza alta:** ${q.alta} % del tiempo (logprob > −0,3)`);
  l.push(`- **Bucles:** ${q.bucles}`);
  l.push(`- **Posibles inventos en silencios:** ${q.inventos}`);
  if (clase.modelo) l.push(`- **Modelo:** ${clase.modelo}${clase.tardo ? `, transcripta en ${lapso(clase.tardo)}` : ''}`);
  l.push('', '## Transcripción', '');
  for (const p of ps) {
    const t = textoDe(p);
    if (t) l.push(`**[${reloj(p.t)}]**${p.h != null ? ` **${nombreVoz(clase, p.h)}:**` : ''} ${t}`, '');
  }
  if (usos.length) {
    l.push('## Correcciones aplicadas', '', `| ${quien(clase)} escribió | Corregido a | Dónde |`, '|---|---|---|');
    for (const u of usos) l.push(`| ${u.de} | ${u.a} | ${u.en.map(reloj).join(', ')} |`);
    l.push('');
  }
  const bajos = ps.filter((p) => p.baja && textoDe(p));
  const inv = (clase.segs || []).filter(esInvento);
  if (bajos.length || inv.length) {
    l.push('## Para chequear', '');
    for (const p of bajos) l.push(`- [${reloj(p.t)}] Confianza baja: «${textoDe(p).slice(0, 140)}${textoDe(p).length > 140 ? '…' : ''}»`);
    for (const g of inv) l.push(`- [${reloj(g.s)}] Posible invento en un silencio, sacado del texto: «${g.t}»`);
    l.push('');
  }
  return l.join('\n');
}

function aTexto(clase, correcciones = [], { tiempos = false, ventana, voces = true } = {}) {
  const { parrafos: ps } = parrafos(clase.segs, correcciones, { ventana });
  return ps.map((p) => ({ p, t: textoDe(p) })).filter((x) => x.t)
    .map(({ p, t }) => `${tiempos ? `[${reloj(p.t)}] ` : ''}${voces && p.h != null ? `${nombreVoz(clase, p.h)}: ` : ''}${t}`).join('\n\n') + '\n';
}

function aSrt(clase, correcciones = []) {
  const corrector = armarCorrector(correcciones);
  let n = 0, habla = null;
  const l = [];
  for (const g of clase.segs || []) {
    if (esInvento(g) || !String(g.t || '').trim()) continue;
    l.push(String(++n), `${relojSrt(g.s)} --> ${relojSrt(g.e)}`,
      `${g.h != null && g.h !== habla ? `${nombreVoz(clase, g.h)}: ` : ''}${plano(corregir(g.t.trim(), corrector))}`, '');
    habla = g.h ?? null;
  }
  return l.join('\n');
}

const FORMATOS = {
  md: { ext: '.md', nombre: 'Markdown con tiempos', escribir: aMarkdown },
  txt: { ext: '.txt', nombre: 'Texto corrido', escribir: (c, k, o) => aTexto(c, k, o) },
  tiempos: { ext: ' (con tiempos).txt', nombre: 'Texto con tiempos', escribir: (c, k, o) => aTexto(c, k, { ...o, tiempos: true }) },
  srt: { ext: '.srt', nombre: 'Subtítulos', escribir: aSrt },
};

module.exports = {
  LP_ALTA, LP_BAJA, CR_BUCLE, esInvento, segmentosDe, nombreVoz, calidad, reloj, lapso, relojSrt,
  armarCorrector, corregir, parrafos, textoDe, aMarkdown, aTexto, aSrt, FORMATOS,
};
