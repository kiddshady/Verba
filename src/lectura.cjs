'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — el texto que se va a leer en voz alta
   Lo que hay que sacarle para que suene bien y en qué tramos se parte. Puro:
   no toca el disco ni Electron.
   ═══════════════════════════════════════════════════════════════════════════ */

const LETRAS_POR_SEGUNDO = 14;
const estimar = (texto) => String(texto || '').length / LETRAS_POR_SEGUNDO;

/** Las marcas de Markdown no se leen, ni los minutos que Verba pone al exportar. */
function paraLeer(crudo) {
  return String(crudo || '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\uFEFF/, '')
    .replace(/^---\n[\s\S]*?\n---\n/, '')                    // la cabecera de un .md
    .replace(/^```.*$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, '$1')
    .replace(/^[ \t]*(?:\*\*)?\[\d{1,2}(?::\d\d){1,2}\](?:\*\*)?\s*/gm, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*(?::?-{3,}:?)?[ \t]*$/gm, '')   // la raya de una tabla
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, fila) => fila.split('|').map((x) => x.trim()).filter(Boolean).join(', '))
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^[ \t]{0,3}#{1,6}\s+/gm, '')
    .replace(/^[ \t]*>\s?/gm, '')
    .replace(/^[ \t]*[-*+•]\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Un punto termina la oración si lo que sigue empieza otra: ni «Dr. Zarelli»,
   ni «0.5 mg», ni «p. ej. la». */
const ABREVIADA = /(?:^|[\s(«"])(?:dr|dra|sr|sra|srta|prof|lic|ing|farm|etc|ej|pág|art|vs|p|aprox|núm|cap|fig)\.$/i;

function oraciones(parrafo) {
  const out = [];
  let desde = 0;
  for (const m of parrafo.matchAll(/[.?!…]+["»”)]*\s+(?=[\p{Lu}\p{N}¿¡«"“(])/gu)) {
    const hasta = m.index + m[0].length;
    if (ABREVIADA.test(parrafo.slice(desde, m.index + 1))) continue;
    out.push(parrafo.slice(desde, hasta).trim());
    desde = hasta;
  }
  out.push(parrafo.slice(desde).trim());
  return out.filter(Boolean);
}

/** Una oración más larga que el máximo: se corta en la última coma, o en un espacio. */
function acortar(frase, max) {
  const out = [];
  let resto = frase;
  while (resto.length > max) {
    const cabe = resto.slice(0, max + 1);
    let i = Math.max(cabe.lastIndexOf(', '), cabe.lastIndexOf('; '), cabe.lastIndexOf(': '));
    i = i > max * 0.4 ? i + 1 : cabe.lastIndexOf(' ');
    if (i <= 0) i = max;
    out.push(resto.slice(0, i).trim());
    resto = resto.slice(i).trim();
  }
  if (resto) out.push(resto);
  return out;
}

/** El texto partido en lo que se pide de una vez: [{ p, t }], `p` es el párrafo. */
function tramos(texto, { max = 240 } = {}) {
  const out = [];
  let p = 0;
  for (const linea of String(texto || '').split('\n')) {
    const parrafo = linea.trim();
    if (!/[\p{L}\p{N}]/u.test(parrafo)) continue;           // solo signos: no hay qué leer
    let t = '';
    for (const o of oraciones(parrafo).flatMap((x) => acortar(x, max))) {
      if (t && t.length + 1 + o.length > max) { out.push({ p, t }); t = ''; }
      t = t ? `${t} ${o}` : o;
    }
    if (t) out.push({ p, t });
    p++;
  }
  return out;
}

/** Los tramos ya leídos, juntados por párrafo: lo que muestra la vista. */
function parrafos(leidos = []) {
  const out = [];
  for (const x of leidos) {
    let q = out[out.length - 1];
    if (!q || q.p !== x.p) { q = { p: x.p, t: x.s, e: x.e, baja: false, partes: [] }; out.push(q); }
    q.partes.push({ t: `${q.partes.length ? ' ' : ''}${x.t}`, raro: !!x.raro });
    q.e = x.e;
    if (x.raro) q.baja = true;
  }
  return out;
}

/** Un nombre para la lectura, de sus primeras palabras. */
function nombreDe(texto) {
  const t = String(texto || '').trim().split('\n')[0].replace(/\s+/g, ' ');
  return t.length <= 48 ? t.replace(/[.,;:]$/, '') : `${t.slice(0, 48).replace(/\s+\S*$/, '')}…`;
}

module.exports = { paraLeer, tramos, parrafos, nombreDe, estimar, LETRAS_POR_SEGUNDO };
