'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — ElevenLabs
   Lo único de la app que sale a internet además de las actualizaciones, y solo
   cuando se elige: Scribe (audio → texto) y sus voces (texto → audio). La clave
   la pasa quien llama; acá no se guarda nada ni se reintenta solo, porque cada
   pedido se cobra.

   VERBA_ELEVEN_URL lo apunta a un servidor de mentira: es el que usan los tests.
   ═══════════════════════════════════════════════════════════════════════════ */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const base = () => (process.env.VERBA_ELEVEN_URL || 'https://api.elevenlabs.io').replace(/\/+$/, '');

const SCRIBE = 'scribe_v3';
const PLAZO_MS = 20000;               // comprobar la clave, listar voces
const SUBIDA_MUDA_MS = 60000;         // la subida no avanza en este rato: se cortó
const RESPUESTA_MS = 45 * 60000;      // lo que se espera la transcripción de un audio largo
const PESO_MAX = 5e9;                 // lo que acepta un archivo

/* Precios de lista en US$, vistos en diciembre de 2026. Son para estimar antes
   de gastar; lo que se cobra lo decide ElevenLabs. Con términos, su página de
   precios dice +0,05 por hora y la de la API +20 %: se usa el más alto. */
const PRECIO = { hora: 0.2, terminos: 0.05, milCaracteres: 0.08, milCaracteresRapido: 0.04 };
const costoScribe = (seg, conTerminos) => ((seg || 0) / 3600) * (PRECIO.hora + (conTerminos ? PRECIO.terminos : 0));
const esRapido = (modelo) => /flash|turbo|conversational/i.test(String(modelo || ''));
const costoVoz = (caracteres, modelo) => ((caracteres || 0) / 1000) * (esRapido(modelo) ? PRECIO.milCaracteresRapido : PRECIO.milCaracteres);

/* ── Errores ─────────────────────────────────────────────────────────────── */

/** El cuerpo de un pedido rechazado → { status, codigo, mensaje }. */
function leerError(status, crudo) {
  let cuerpo = null;
  try { cuerpo = JSON.parse(crudo); } catch { /* no era JSON */ }
  const d = Array.isArray(cuerpo?.detail) ? cuerpo.detail[0] : cuerpo?.detail;   // un 422 trae una lista
  const obj = d && typeof d === 'object';
  return {
    status,
    codigo: obj ? String(d.status ?? d.code ?? d.type ?? '') : '',
    mensaje: String(typeof d === 'string' ? d : obj ? (d.message ?? d.msg ?? '') : (cuerpo?.message ?? '')).slice(0, 300),
  };
}

function frase(e) {
  if (e.codigo === 'quota_exceeded' || e.status === 402) return 'No te alcanzan los créditos de ElevenLabs para esto.';
  if (e.codigo === 'missing_permissions') return `A la clave de ElevenLabs le falta un permiso.${e.mensaje ? ` ${e.mensaje}` : ''}`;
  if (e.status === 401) return 'ElevenLabs rechazó la clave. Volvé a cargarla en Ajustes.';
  if (e.codigo === 'voice_not_found' || e.status === 404) return 'Esa voz ya no está en tu cuenta de ElevenLabs. Elegí otra.';
  if (e.status === 429) return 'ElevenLabs está recibiendo demasiados pedidos. Probá de nuevo en un momento.';
  return `ElevenLabs no pudo hacerlo (${e.status})${e.mensaje ? `: ${e.mensaje}` : '.'}`;
}

const cortado = () => Object.assign(new Error('Cancelado.'), { name: 'AbortError' });
const SIN_RED = 'No hay conexión con ElevenLabs.';

/* ── La clave y las voces ────────────────────────────────────────────────── */

async function pedir(clave, ruta) {
  let res, crudo;
  try {
    res = await fetch(base() + ruta, { headers: { 'xi-api-key': clave }, signal: AbortSignal.timeout(PLAZO_MS) });
    crudo = await res.text();
  } catch (err) {
    throw new Error(err?.name === 'TimeoutError' ? 'ElevenLabs no contestó a tiempo.' : SIN_RED);
  }
  if (!res.ok) { const e = leerError(res.status, crudo); throw Object.assign(new Error(frase(e)), e); }
  try { return JSON.parse(crudo); } catch { throw new Error('ElevenLabs mandó una respuesta que no se pudo leer.'); }
}

/** Mira si la clave sirve, sin gastar créditos. Una clave sin permiso para ver
    las voces igual puede servir para Scribe: solo se rechaza la inválida. */
async function comprobar(clave) {
  try { await pedir(clave, '/v2/voices?page_size=1'); } catch (err) {
    if (err.codigo === 'missing_permissions') return true;
    if (err.status === 401) throw new Error('ElevenLabs no reconoce esa clave. Fijate que esté completa.');
    throw err;
  }
  return true;
}

/** Las voces de la cuenta y los modelos que hablan. */
async function catalogo(clave) {
  const voces = [];
  let token = '';
  for (let i = 0; i < 10; i++) {
    const r = await pedir(clave, `/v2/voices?page_size=100${token ? `&next_page_token=${encodeURIComponent(token)}` : ''}`);
    for (const v of r?.voices || []) if (v?.voice_id) voces.push({ id: String(v.voice_id), nombre: String(v.name || v.voice_id).slice(0, 80) });
    token = r?.has_more && r.next_page_token ? String(r.next_page_token) : '';
    if (!token) break;
  }
  const lista = await pedir(clave, '/v1/models');
  const modelos = (Array.isArray(lista) ? lista : [])
    .filter((m) => m?.can_do_text_to_speech === true && m.requires_alpha_access !== true && m.model_id)
    .map((m) => ({ id: String(m.model_id), nombre: String(m.name || m.model_id).slice(0, 80), rapido: esRapido(m.model_id) }));
  return { voces, modelos };
}

/* ── Scribe ──────────────────────────────────────────────────────────────── */

/** Los términos como los acepta Scribe: hasta 50 letras y 5 palabras cada uno,
    y hasta 100 (con más, cobra un mínimo de 20 s por pedido). */
function terminosDe(texto) {
  const vistos = new Set(), out = [];
  for (const crudo of String(texto || '').split(/[,;\n]/)) {
    const t = crudo.replace(/[<>{}[\]\\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 50 || t.split(' ').length > 5 || vistos.has(t.toLowerCase())) continue;
    vistos.add(t.toLowerCase());
    out.push(t);
    if (out.length === 100) break;
  }
  return out;
}

/* El formulario se arma a mano y el archivo sale del disco a medida que se
   sube: `fetch` no dice cuánto va subiendo y corta a los cinco minutos sin
   respuesta, que un audio de varias horas puede pasar. */
function subir(ruta, { clave, campos, archivo, peso, signal, alSubir }) {
  return new Promise((ok, mal) => {
    if (signal?.aborted) { mal(cortado()); return; }
    const url = new URL(base() + ruta);
    const borde = `----verba${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
    const antes = Buffer.from(campos.map(([k, v]) => `--${borde}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('')
      // el nombre real del archivo no hace falta: no se manda
      + `--${borde}\r\nContent-Disposition: form-data; name="file"; filename="audio${path.extname(archivo).toLowerCase()}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
    const despues = Buffer.from(`\r\n--${borde}--\r\n`);
    const req = (url.protocol === 'http:' ? http : https).request(url, {
      method: 'POST',
      headers: { 'xi-api-key': clave, 'content-type': `multipart/form-data; boundary=${borde}`, 'content-length': antes.length + peso + despues.length },
    });
    const lector = fs.createReadStream(archivo);
    let listo = false, respondio = false, subidos = 0;
    const fin = (fn, v) => { if (listo) return; listo = true; signal?.removeEventListener('abort', alCortar); lector.destroy(); fn(v); };
    const alCortar = () => { fin(mal, cortado()); req.destroy(); };
    signal?.addEventListener('abort', alCortar, { once: true });

    req.setTimeout(SUBIDA_MUDA_MS, () => { fin(mal, new Error(subidos >= peso ? 'Scribe tardó demasiado en contestar.' : 'La subida a ElevenLabs se frenó.')); req.destroy(); });
    req.on('error', () => { if (!respondio) fin(mal, new Error(subidos ? 'Se cortó la conexión con ElevenLabs.' : SIN_RED)); });
    req.on('response', (res) => {
      respondio = true;
      const partes = [];
      res.on('data', (d) => partes.push(d));
      res.on('error', () => fin(mal, new Error('Se cortó la conexión con ElevenLabs.')));
      res.on('end', () => {
        const crudo = Buffer.concat(partes).toString('utf8');
        if (res.statusCode < 200 || res.statusCode > 299) { fin(mal, new Error(frase(leerError(res.statusCode, crudo)))); return; }
        try { fin(ok, JSON.parse(crudo)); } catch { fin(mal, new Error('ElevenLabs mandó una respuesta que no se pudo leer.')); }
      });
    });

    lector.on('error', (err) => { fin(mal, new Error(`No se pudo leer el audio: ${err.message}`)); req.destroy(); });
    lector.on('data', (d) => {
      subidos += d.length;
      alSubir?.(Math.min(1, subidos / (peso || 1)));
      if (!req.write(d)) { lector.pause(); req.once('drain', () => lector.resume()); }
    });
    lector.on('end', () => { req.end(despues); req.setTimeout(RESPUESTA_MS); });
    req.write(antes);
  });
}

/** Un archivo de audio → { palabras, idioma, dur }. */
async function transcribir(archivo, { clave, idioma, terminos = '', hablantes = false, signal, alSubir } = {}) {
  const peso = (await fs.promises.stat(archivo)).size;
  if (peso >= PESO_MAX) throw new Error('El archivo pasa los 5 GB que acepta ElevenLabs.');
  const campos = [['model_id', SCRIBE], ['tag_audio_events', 'false'], ['timestamps_granularity', 'word'], ['diarize', hablantes ? 'true' : 'false']];
  if (idioma) campos.push(['language_code', idioma]);
  for (const t of terminosDe(terminos)) campos.push(['keyterms', t]);
  const r = await subir('/v1/speech-to-text', { clave, campos, archivo, peso, signal, alSubir });
  return { palabras: Array.isArray(r?.words) ? r.words : [], idioma: r?.language_code || null, dur: Number(r?.audio_duration_secs) || null };
}

/* ── La voz ──────────────────────────────────────────────────────────────── */

const SIN_IDIOMA = /^eleven_multilingual_v2/;                       // decide el idioma por el texto
const CON_CONTEXTO = /^eleven_(multilingual_v2|flash|turbo)/;       // los que aceptan previous_text y next_text

/** Un tramo de texto → PCM de 16 bits, mono, a 24 kHz (Buffer). */
async function hablar(texto, { clave, voz, modelo, idioma, previo = '', siguiente = '', signal } = {}) {
  const cuerpo = { text: texto, model_id: modelo };
  if (idioma && !SIN_IDIOMA.test(modelo)) cuerpo.language_code = idioma;
  if (CON_CONTEXTO.test(modelo)) {
    if (previo) cuerpo.previous_text = previo.slice(-500);
    if (siguiente) cuerpo.next_text = siguiente.slice(0, 500);
  }
  let res;
  try {
    res = await fetch(`${base()}/v1/text-to-speech/${encodeURIComponent(voz)}?output_format=pcm_24000`, {
      method: 'POST',
      headers: { 'xi-api-key': clave, 'content-type': 'application/json' },
      body: JSON.stringify(cuerpo),
      signal,
    });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (signal?.aborted) throw cortado();
    throw new Error(res ? 'Se cortó la conexión con ElevenLabs.' : SIN_RED);
  }
  throw new Error(frase(leerError(res.status, await res.text().catch(() => ''))));
}

module.exports = { SCRIBE, PRECIO, costoScribe, costoVoz, esRapido, comprobar, catalogo, terminosDe, transcribir, hablar, frase, leerError };
