'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — lo que se le pide a ffmpeg
   La duración, la onda para dibujar, el audio de un video y pasar de un
   formato a otro. Whisper mide la onda por su cuenta; esto es para lo que no
   pasa por él (Scribe y las lecturas en voz alta).
   ═══════════════════════════════════════════════════════════════════════════ */

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FFMPEG = 'C:\\tools\\ffmpeg\\bin';
const PICOS = 2400;
const VIDEO = ['.mp4', '.mkv', '.webm', '.mov'];

/** El entorno de los procesos hijos: UTF-8 y ffmpeg a mano. */
function entorno() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
  const clave = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  if (fs.existsSync(FFMPEG) && !String(env[clave] || '').toLowerCase().includes(FFMPEG.toLowerCase())) {
    env[clave] = `${FFMPEG};${env[clave] || ''}`;
  }
  return env;
}

/** La duración sin decodificar el audio. */
function duracion(ruta) {
  return new Promise((ok) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', ruta],
      { env: entorno(), windowsHide: true, timeout: 8000 }, (err, out) => {
        const n = err ? NaN : parseFloat(out);
        ok(Number.isFinite(n) ? n : null);
      });
  });
}

const cortado = () => Object.assign(new Error('Cancelado.'), { name: 'AbortError' });

function ffmpeg(args, { signal, alSalir } = {}) {
  return new Promise((ok, mal) => {
    if (signal?.aborted) { mal(cortado()); return; }
    const p = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { env: entorno(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const cortar = () => p.kill();
    signal?.addEventListener('abort', cortar, { once: true });
    let quejas = '';
    p.stdout.on('data', (d) => alSalir?.(d));
    p.stderr.on('data', (d) => { quejas = (quejas + d).slice(-1000); });
    p.on('error', () => mal(new Error('No se encontró ffmpeg.')));
    p.on('close', (cod) => {
      signal?.removeEventListener('abort', cortar);
      if (signal?.aborted) mal(cortado());
      else if (cod) mal(new Error(`ffmpeg no pudo leer el audio. ${quejas.trim().split(/\r?\n/).pop() || ''}`.trim()));
      else ok();
    });
  });
}

/** { dur, picos }: el audio decodificado de corrido, sin guardarlo en memoria. */
async function medir(ruta, { signal } = {}) {
  const SR = 8000, CAJA = 80;          // un máximo cada 10 ms
  const maximos = [];
  let max = 0, n = 0, total = 0, resto = null;
  await ffmpeg(['-i', ruta, '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', '-'], {
    signal,
    alSalir: (d) => {
      let b = resto ? Buffer.concat([resto, d]) : d;
      resto = b.length % 2 ? b.subarray(b.length - 1) : null;
      if (resto) b = b.subarray(0, b.length - 1);
      for (let i = 0; i < b.length; i += 2) {
        const v = Math.abs(b.readInt16LE(i));
        if (v > max) max = v;
        if (++n === CAJA) { maximos.push(max); max = 0; n = 0; }
      }
      total += b.length / 2;
    },
  });
  if (n) maximos.push(max);
  const cuantos = Math.min(PICOS, maximos.length);
  const picos = [];
  for (let i = 0; i < cuantos; i++) {
    let m = 0;
    for (let k = Math.floor((i / cuantos) * maximos.length); k < Math.floor(((i + 1) / cuantos) * maximos.length); k++) if (maximos[k] > m) m = maximos[k];
    picos.push(m);
  }
  const techo = [...picos].sort((a, b) => a - b)[Math.floor((picos.length - 1) * 0.995)] || 1;
  return { dur: total / SR, picos: picos.map((p) => Math.min(255, Math.round((p / techo) * 255))) };
}

/** Lo que se sube: un audio va como está; de un video, solo su audio, en un
    archivo temporal. Devuelve { ruta, borrar }. */
async function paraSubir(ruta, { signal } = {}) {
  if (!VIDEO.includes(path.extname(ruta).toLowerCase())) return { ruta, borrar: async () => {} };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'verba-'));
  const borrar = () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  const sale = path.join(dir, 'audio.ogg');
  try { await ffmpeg(['-i', ruta, '-vn', '-ac', '1', '-c:a', 'libopus', '-b:a', '64k', sale], { signal }); } catch (err) { await borrar(); throw err; }
  return { ruta: sale, borrar };
}

/** De un formato a otro, por la extensión del destino. */
const convertir = (de, a) => ffmpeg(['-i', de, ...(path.extname(a).toLowerCase() === '.mp3' ? ['-b:a', '192k'] : []), a]);

module.exports = { entorno, duracion, medir, paraSubir, convertir };
