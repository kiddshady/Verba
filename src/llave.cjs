'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   Verba — la clave de ElevenLabs
   Se guarda cifrada con la cuenta de Windows (safeStorage) y nunca en claro.
   La interfaz sabe si hay una y cómo termina; la clave entera no sale de acá.
   ═══════════════════════════════════════════════════════════════════════════ */

const store = require('./store.cjs');

const doc = store.doc('llave-elevenlabs', null);
let clara = null;
let leida = false;

const caja = () => require('electron').safeStorage;

async function leer() {
  if (leida) return clara;
  const d = await doc.read();
  if (d?.cifrada) {
    // Cifrada con otra cuenta de Windows (o en otra PC) no se puede abrir: es como no tenerla.
    try { clara = caja().decryptString(Buffer.from(d.cifrada, 'base64')); } catch { clara = null; }
  }
  leida = true;
  return clara;
}

async function poner(clave) {
  const k = String(clave || '').trim();
  if (!k) throw new Error('Pegá la clave primero.');
  if (!caja().isEncryptionAvailable()) throw new Error('Windows no puede cifrar la clave en este momento, así que no se guardó.');
  await doc.write({ cifrada: caja().encryptString(k).toString('base64') });
  clara = k; leida = true;
  return estado();
}

async function quitar() {
  await doc.remove();
  clara = null; leida = true;
  return estado();
}

async function estado() {
  const k = await leer();
  return { hay: !!k, final: k ? k.slice(-4) : '' };
}

module.exports = { leer, poner, quitar, estado };
