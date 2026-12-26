'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — la placa de video, de a uno
   Whisper y la voz local ocupan varios GB cada uno: los dos a la vez pueden no
   entrar. Cada trabajo pide la placa, espera a que termine el que la tiene y,
   al recibirla, el otro motor suelta la memoria que le hubiera quedado tomada.
   ═══════════════════════════════════════════════════════════════════════════ */

const motores = new Map();   // quién → cómo se le pide que suelte la memoria
let cola = Promise.resolve();
let tomada = null;

const registrar = (quien, soltar) => { motores.set(quien, soltar); };

/** Espera el turno y devuelve la función que lo suelta (llamarla dos veces no hace nada). */
async function tomar(quien) {
  let libre;
  const mio = new Promise((ok) => { libre = ok; });
  const antes = cola;
  cola = antes.then(() => mio);
  await antes;
  tomada = quien;
  for (const [otro, soltar] of motores) {
    if (otro !== quien) { try { await soltar(); } catch (err) { console.error('[placa]', err); } }
  }
  return () => { if (tomada === quien) tomada = null; libre(); };
}

module.exports = { registrar, tomar, ocupada: () => tomada };
