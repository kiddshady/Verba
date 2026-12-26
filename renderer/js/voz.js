/* ═══════════════════════════════════════════════════════════════════════════
   VERBA — leer en voz alta, y lo de ElevenLabs que se ve
   La vista Voz (escribir o pegar un texto, elegir quién lo lee, la lista de
   lecturas), la lectura abierta, el selector de motor que comparten los
   diálogos de transcribir, y las tarjetas de Ajustes de las dos voces.

   app.js le pasa lo suyo una vez (`iniciarVoz`): el estado, el reproductor y
   cómo se guardan los ajustes.
   ═══════════════════════════════════════════════════════════════════════════ */

import { Icons } from './icons.js';
import { Toast, Menu, Modal } from './overlays.js';
import Router from './router.js';
import { bindSwitcher, bindToggle, reconcile, swap, swapText } from './motion.js';
import { viewEl, esc, paint, head, empty, mark, attempt } from './ui.js';
import { plural } from './format.js';
import { Shell } from './shell.js';

const L = window.opal.voz, E = window.opal.eleven;
const LETRAS_POR_SEGUNDO = 14;

let S, Player, persist, reloj, lapso, updateChrome;

/** Lo de esta parte, en memoria. El borrador sobrevive a cambiar de vista. */
export const Z = {
  lecturas: new Map(),
  estado: { fase: 'apagado', corriendo: null, hechos: 0, total: 0 },
  clave: { hay: false, final: '' },
  precios: { hora: 0.2, terminos: 0.05, milCaracteres: 0.08, milCaracteresRapido: 0.04 },
  modelos: [],
  catalogo: null,         // { voces, modelos } de ElevenLabs, cuando se pidió
  borrador: { texto: '', nombre: '' },
  abierta: null,
};

export function iniciarVoz(deps) { ({ S, Player, persist, reloj, lapso, updateChrome } = deps); }

export async function cargarVoz() {
  const [lecturas, estado, clave, precios, modelos] = await Promise.all([L.lista(), L.estado(), E.estado(), E.precios(), L.modelos()]);
  Z.lecturas = new Map(lecturas.map((l) => [l.id, l]));
  Object.assign(Z, { estado, clave, precios, modelos });
}

const enOrden = () => [...Z.lecturas.values()].sort((a, b) => b.creado - a.creado);
export const lecturasListas = () => enOrden().filter((l) => l.estado === 'lista').length;

/** US$ 0,07. Por debajo de un centavo no tiene sentido dar una cifra. */
const plata = (n) => (n < 0.01 ? 'menos de US$ 0,01' : `unos US$ ${n.toFixed(2).replace('.', ',')}`);

/* ══ Con qué se transcribe: el selector de los diálogos ══════════════════════ */

/** El campo «Con qué», para un diálogo. `leer()` devuelve { motor, hablantes }. */
export function selectorMotor(caja, { motor = 'local', hablantes = false, dur = null, terminos = () => '' } = {}) {
  let cual = Z.clave.hay ? motor : 'local', separar = hablantes, seg = dur;
  caja.className = 'op-field';
  caja.innerHTML = `
    <label class="op-field__label">Con qué</label>
    <div class="op-segmented vb-motor" style="max-width:320px">
      <button class="op-segmented__opt${cual === 'local' ? ' is-active' : ''}" data-value="local">Whisper, en esta PC</button>
      <button class="op-segmented__opt${cual === 'scribe' ? ' is-active' : ''}" data-value="scribe"${Z.clave.hay ? '' : ' disabled'}>Scribe</button>
    </div>
    <span class="op-field__hint" data-que></span>
    <div data-hablantes></div>`;
  const que = caja.querySelector('[data-que]'), donde = caja.querySelector('[data-hablantes]');

  const frase = () => {
    if (!Z.clave.hay) return 'El audio no sale de tu máquina. Para usar también Scribe, de ElevenLabs, cargá tu clave en Ajustes.';
    if (cual === 'local') return 'El audio no sale de tu máquina.';
    const hora = Z.precios.hora + (terminos().trim() ? Z.precios.terminos : 0);
    return `El audio se sube a ElevenLabs y se cobra de tu cuenta: ${seg ? `${plata((seg / 3600) * hora)} por ${lapso(seg)}` : `US$ ${hora.toFixed(2).replace('.', ',')} por hora`}.`;
  };
  const pintar = (relevo) => {
    if (relevo) swapText(que, frase(), { relevo: true }); else que.textContent = frase();
    swap(donde, cual !== 'scribe' ? '' : `<label class="op-row" style="gap:10px;margin-top:6px"><button class="op-switch${separar ? ' is-on' : ''}" data-separar></button><span class="op-label">Separar quién habla</span></label>`);
    bindToggle(donde.querySelector('[data-separar]'), (on) => { separar = on; });
  };
  pintar(false);
  bindSwitcher(caja.querySelector('.vb-motor'), (v) => { cual = v; pintar(true); });
  return {
    leer: () => ({ motor: cual, hablantes: cual === 'scribe' && separar }),
    ponerDuracion: (n) => { seg = n; swapText(que, frase()); },
    actualizar: () => { if (que.textContent !== frase()) swapText(que, frase()); },
  };
}

/* ══ Lo que cuenta la cola de lecturas ═══════════════════════════════════════ */

/** Devuelve true si el evento era de acá. */
export function eventoVoz(ev) {
  if (ev.tipo === 'voz') {
    Z.estado = ev.estado;
    pintarAvance();
  } else if (ev.tipo === 'lectura') {
    const l = ev.lectura, antes = Z.lecturas.get(l.id);
    Z.lecturas.set(l.id, l);
    if (antes?.estado === 'corriendo' && l.estado === 'lista') {
      Toast.show({ title: 'Lectura lista', text: `${l.nombre} · ${lapso(l.dur)}`, icon: 'voz', action: { label: 'Escuchar', run: () => abrirLectura(l.id) } });
    }
    if (l.estado === 'error' && antes?.estado !== 'error') Toast.error(`No se pudo leer «${l.nombre}»`, l.error || '');
    if (Router.name === 'voz' && (!antes || antes.estado !== l.estado || antes.nombre !== l.nombre)) ponerLecturas();
    if (Router.name === 'lectura' && Router.param === l.id && antes?.nombre !== l.nombre && Z.abierta) { Z.abierta.clase = l; Router.refresh(); }
  } else if (ev.tipo === 'lectura-quitada') {
    Z.lecturas.delete(ev.id);
    if (Router.name === 'lectura' && Router.param === ev.id) Router.go('voz'); else ponerLecturas();
  } else return false;
  updateChrome();
  return true;
}

/* ══ Vista: Voz ══════════════════════════════════════════════════════════════ */

const cuantoFalta = () => {
  const f = Z.estado.fase;
  if (f === 'espera') return 'Espera a que termine Whisper';
  if (f === 'cargando') return 'Cargando la voz';
  if (f === 'armando') return 'Armando el audio';
  return 'Leyendo';
};
export const fraseVoz = () => {
  const l = Z.lecturas.get(Z.estado.corriendo);
  return l ? `${cuantoFalta()}${Z.estado.fase === 'leyendo' ? ` ${l.nombre}` : ''}` : '';
};

const quienLee = (l) => (l.motor === 'eleven' ? `${l.voz?.nombre || 'ElevenLabs'} · ElevenLabs` : 'Voz local');

function filaLectura(l) {
  const estado = l.estado === 'corriendo'
    ? '<div class="vb-fila__renglon"><b data-pct></b><span class="op-truncate" data-fase></span></div><div class="op-meter"><div class="op-meter__fill"></div></div>'
    : l.estado === 'error'
      ? `<div class="vb-fila__renglon vb-fila__error"><span class="op-truncate" data-tip="${esc(l.error || '')}">${esc(l.error || 'Falló')}</span></div>`
      : l.estado === 'cola' ? '<div class="vb-fila__renglon"><span>En cola</span></div>' : '';
  const abre = l.estado === 'lista' ? ` role="button" tabindex="0" data-lectura="${esc(l.id)}"` : '';
  return `<div class="vb-fila vb-fila--cola${abre ? ' vb-fila--abre' : ''}"${abre}>
    <span>${mark({ cola: 'queued', corriendo: 'running', lista: 'done', error: 'failed' }[l.estado])}</span>
    <div style="min-width:0"><div class="vb-fila__nombre op-truncate">${esc(l.nombre)}</div><div class="vb-fila__sub op-truncate">${esc(quienLee(l))}</div></div>
    <span class="vb-fila__dato">${l.dur ? reloj(l.dur) : ''}</span>
    <div class="vb-fila__estado">${estado}</div>
    <div class="op-rowactions"><button class="op-iconbtn op-iconbtn--sm" data-menu="lectura" data-menu-arg="${esc(l.id)}" data-tip="Más">${Icons.svg('more')}</button></div>
  </div>`;
}

function ponerLecturas(entrar = true) {
  const box = document.querySelector('#view #voz-filas');
  if (!box) return;
  const l = enOrden();
  reconcile(box, l.map((x) => ({ key: x.id, html: filaLectura(x) })), { enter: entrar });
  swap(document.querySelector('#view #voz-vacia'), l.length ? '' : `<div class="op-empty" style="margin:28px auto">${Icons.svg('voz')}
    <div class="op-empty__title">Todavía no hay lecturas</div>
    <div class="op-empty__text">Pegá un texto arriba, o abrí una transcripción y elegí «Leer en voz alta» en su menú.</div></div>`);
  pintarAvance();
}

function pintarAvance() {
  const id = Z.estado.corriendo;
  const fila = id && document.querySelector(`#view #voz-filas [data-key="${CSS.escape(id)}"]`);
  const pct = fila && fila.querySelector('[data-pct]');
  if (!pct) return;
  const p = Z.estado.total ? Z.estado.hechos / Z.estado.total : 0;
  pct.textContent = Z.estado.fase === 'leyendo' ? `${Math.floor(p * 100)} %` : '';
  fila.querySelector('[data-fase]').textContent = cuantoFalta();
  fila.querySelector('.op-meter').style.setProperty('--op-pct', `${(p * 100).toFixed(1)}%`);
}

/** Qué falta para poder leer con lo elegido, o '' si está todo. */
function queFalta() {
  if (S.settings.vozMotor === 'eleven') {
    if (!Z.clave.hay) return 'Falta tu clave de ElevenLabs: se carga en Ajustes.';
    return S.settings.elevenVoz ? '' : 'Elegí una voz.';
  }
  if (!S.settings.vozPython) return 'Falta decir con qué Python corre la voz local: se elige en Ajustes.';
  return S.settings.vozMuestra ? '' : 'Falta el audio con la voz a imitar: se elige en Ajustes.';
}

function cuenta() {
  const n = Z.borrador.texto.trim().length;
  if (!n) return '';
  const dur = lapso(Math.max(1, n / LETRAS_POR_SEGUNDO));
  if (S.settings.vozMotor !== 'eleven') return `Dura cerca de ${dur}`;
  const m = S.settings.elevenModelo;
  const mil = /flash|turbo|conversational/i.test(m) ? Z.precios.milCaracteresRapido : Z.precios.milCaracteres;
  return `Dura cerca de ${dur} · ${plata((n / 1000) * mil)}`;
}

/** El nombre del modelo. Sin el catálogo todavía, sale del id: eleven_multilingual_v2 → Multilingual v2. */
const nombreModelo = () => Z.catalogo?.modelos.find((m) => m.id === S.settings.elevenModelo)?.nombre
  || S.settings.elevenModelo.replace(/^eleven_/, '').replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());

const quienHTML = () => (S.settings.vozMotor === 'eleven'
  ? `<button class="op-select" id="voz-voz"${Z.clave.hay ? '' : ' disabled'} aria-label="Voz"><span class="op-select__value">${esc(S.settings.elevenVoz?.nombre || 'Elegir una voz')}</span>${Icons.svg('chevronDown')}</button>
     <button class="op-select" id="voz-modelo"${Z.clave.hay ? '' : ' disabled'} aria-label="Modelo"><span class="op-select__value">${esc(nombreModelo())}</span>${Icons.svg('chevronDown')}</button>`
  : '');

export function viewVoz() {
  const eleven = S.settings.vozMotor === 'eleven';
  paint(head({
    title: 'Voz',
    sub: 'Un texto, leído en voz alta',
    actions: '<button class="op-btn op-btn--secondary op-flashable" data-action="voz-abrir-texto"><i data-icon="file"></i> Abrir un texto</button>',
  }) + `
    <div class="op-scroll op-grow">
      <section class="vb-dictado">
        <textarea class="op-textarea vb-dictado__texto" id="voz-texto" spellcheck="false" placeholder="Escribí o pegá lo que querés escuchar" aria-label="El texto a leer"></textarea>
        <div class="vb-dictado__pie">
          <div class="op-segmented" id="voz-motor">
            <button class="op-segmented__opt${eleven ? '' : ' is-active'}" data-value="local">En esta PC</button>
            <button class="op-segmented__opt${eleven ? ' is-active' : ''}" data-value="eleven">ElevenLabs</button>
          </div>
          <div class="vb-dictado__quien" id="voz-quien">${quienHTML()}</div>
          <span class="vb-dictado__cuenta" id="voz-cuenta"></span>
          <button class="op-btn op-btn--primary op-flashable" id="voz-leer"><i data-icon="voz"></i> Leer en voz alta</button>
        </div>
      </section>
      <div class="vb-filas" id="voz-filas"></div>
      <div id="voz-vacia"></div>
      <div style="height:32px"></div>
    </div>`);

  const campo = document.querySelector('#view #voz-texto'), boton = document.querySelector('#view #voz-leer');
  const cta = document.querySelector('#view #voz-cuenta'), quien = document.querySelector('#view #voz-quien');
  campo.value = Z.borrador.texto;
  const alDia = () => {
    const falta = queFalta(), t = falta || cuenta();
    if (cta.textContent !== t) cta.textContent = t;
    boton.disabled = !!falta || !Z.borrador.texto.trim();
  };
  alDia();
  campo.addEventListener('input', () => { Z.borrador.texto = campo.value; if (!campo.value.trim()) Z.borrador.nombre = ''; alDia(); });
  bindSwitcher(document.querySelector('#view #voz-motor'), async (v) => {
    await persist({ vozMotor: v });
    swap(quien, quienHTML(), { relevo: true });
    alDia();
  });

  // El catálogo se pide recién cuando se abre uno de los dos menús.
  const catalogo = async () => (Z.catalogo ||= await attempt(() => E.catalogo(), { errorTitle: 'No se pudieron traer las voces' }));
  quien.addEventListener('click', async (e) => {
    const b = e.target.closest('.op-select');
    if (!b || b.disabled) return;
    e.stopPropagation();
    const c = await catalogo();
    if (!c || !b.isConnected) return;
    const voz = b.id === 'voz-voz', l = voz ? c.voces : c.modelos;
    if (!l.length) { Toast.show({ title: voz ? 'Tu cuenta no tiene voces' : 'No hay modelos de voz', text: 'Se agregan desde la web de ElevenLabs.', icon: 'info' }); return; }
    Menu.show(b, l.map((x) => ({
      label: x.nombre,
      ...(!voz && { key: `US$ ${(x.rapido ? Z.precios.milCaracteresRapido : Z.precios.milCaracteres).toFixed(2).replace('.', ',')} / 1.000 letras` }),
      selected: voz ? S.settings.elevenVoz?.id === x.id : S.settings.elevenModelo === x.id,
      onSelect: async () => {
        swapText(b.querySelector('.op-select__value'), x.nombre, { relevo: true });
        await persist(voz ? { elevenVoz: { id: x.id, nombre: x.nombre } } : { elevenModelo: x.id });
        alDia();
      },
    })));
  });

  boton.addEventListener('click', async () => {
    boton.disabled = true;
    const l = await attempt(() => L.crear({
      texto: Z.borrador.texto, nombre: Z.borrador.nombre, motor: S.settings.vozMotor,
      voz: S.settings.elevenVoz, modelo: S.settings.elevenModelo,
    }), { errorTitle: 'No se pudo empezar a leer' });
    if (l) { Z.borrador = { texto: '', nombre: '' }; campo.value = ''; }
    alDia();
  });
  ponerLecturas(false);
}

/** Lleva un texto a la vista Voz, listo para leer. */
export function llevarAVoz(texto, nombre = '') {
  Z.borrador = { texto, nombre };
  if (Router.name === 'voz') Router.refresh(); else Router.go('voz');
}

export async function abrirTexto() {
  const r = await attempt(() => L.abrirTexto(), { errorTitle: 'No se pudo abrir el texto' });
  if (r) llevarAVoz(r.texto, r.nombre);
}

/* ══ Una lectura abierta ═════════════════════════════════════════════════════ */

export async function abrirLectura(id) {
  await attempt(async () => {
    Z.abierta = await L.abrir(id);
    if (!Z.abierta) throw new Error('Esa lectura ya no está.');
    Router.go('lectura', id);
  }, { errorTitle: 'No se pudo abrir' });
}

export function viewLectura(id) {
  const v = Z.abierta?.clase.id === id ? Z.abierta : null;
  const crumbs = [{ label: 'Voz', view: 'voz' }];
  if (!v || !v.hayAudio) {
    paint(head({ title: v?.clase.nombre || 'Lectura', crumbs })
      + empty({ icon: 'alert', title: 'El audio de esa lectura no está', text: 'Puede que se haya quitado. El texto se puede volver a leer desde Voz.' }));
    return;
  }
  const l = v.clase;
  paint(head({
    title: l.nombre,
    sub: `${quienLee(l)} · ${lapso(l.dur)}`,
    crumbs,
    actions: `<button class="op-btn op-btn--secondary op-flashable" data-action="voz-guardar" data-arg="${esc(l.id)}"><i data-icon="download"></i> Guardar el audio</button>
      <button class="op-iconbtn" data-menu="lectura" data-menu-arg="${esc(l.id)}" data-tip="Más"><i data-icon="more"></i></button>`,
  }) + `
    <div class="op-scroll op-grow vb-texto" id="texto">
      ${v.parrafos.map((p) => `<div class="vb-par" data-t="${p.t}">
        <span class="vb-par__hora">${reloj(p.t)}</span>
        <div><p>${p.partes.map((x) => esc(x.t)).join('')}</p>${p.baja ? `<span class="vb-nota">${Icons.svg('alert')}La voz pudo haberse salteado o repetido algo acá: conviene escucharlo</span>` : ''}</div>
      </div>`).join('')}
      <div style="height:24px"></div>
    </div>`);
  Shell.set({ panel: false, composer: true });
  Player.cargar(v);
  Player.marcar(false);
}

export async function guardarAudio(id) {
  const r = await attempt(() => L.guardarComo(id), { errorTitle: 'No se pudo guardar el audio' });
  if (!r) return;
  Toast.show({
    title: 'Audio guardado', text: r.ruta, icon: 'download', duration: 7000,
    action: { label: 'Mostrar en la carpeta', run: () => attempt(() => window.opal.verba.mostrar(r.ruta), { errorTitle: 'No se pudo mostrar' }) },
  });
}

async function renombrar(id) {
  const body = document.createElement('div');
  body.className = 'op-field';
  body.innerHTML = '<label class="op-field__label">Nombre</label><input class="op-input" spellcheck="false">';
  const campo = body.querySelector('input');
  campo.value = Z.lecturas.get(id)?.nombre || '';
  const ok = await Modal.show({ title: 'Cambiar el nombre', body, width: 420, actions: [{ label: 'Cancelar', value: null }, { label: 'Guardar', value: true, variant: 'primary' }] });
  if (ok && campo.value.trim()) await attempt(() => L.renombrar(id, campo.value), { errorTitle: 'No se pudo guardar' });
}

async function quitar(id) {
  const l = Z.lecturas.get(id);
  if (!l) return;
  const ok = await Modal.confirm({
    title: `¿Quitar «${l.nombre}»?`,
    sub: l.estado === 'lista' ? 'Se borra el audio que guarda Verba. Las copias que hayas guardado en otra carpeta quedan.'
      : `Se corta y se borra lo que ya estaba leído.${l.motor === 'eleven' && l.avance ? ' ElevenLabs ya cobró esa parte.' : ''}`,
    confirmLabel: 'Quitar', danger: true,
  });
  if (ok) await attempt(() => L.quitar(id), { errorTitle: 'No se pudo quitar' });
}

export function menuLectura(id) {
  const l = Z.lecturas.get(id);
  if (!l) return [];
  return [
    ...(l.estado === 'lista' && Router.name !== 'lectura' ? [{ label: 'Abrir', icon: 'external', onSelect: () => abrirLectura(id) }] : []),
    ...(l.estado === 'lista' ? [{ label: 'Guardar el audio…', icon: 'download', onSelect: () => guardarAudio(id) }] : []),
    ...(l.estado === 'error' ? [{ label: 'Volver a intentar', icon: 'retry', onSelect: () => attempt(() => L.reintentar(id), { errorTitle: 'No se pudo reintentar' }) }] : []),
    { label: 'Usar el texto de nuevo', icon: 'edit', onSelect: async () => { const v = await attempt(() => L.abrir(id)); if (v) llevarAVoz(v.texto, l.nombre); } },
    { label: 'Cambiar el nombre…', icon: 'edit', onSelect: () => renombrar(id) },
    { sep: true },
    { label: l.estado === 'corriendo' ? 'Cortar y quitar' : 'Quitar', icon: 'trash', danger: true, onSelect: () => quitar(id) },
  ];
}

/* ══ Ajustes ═════════════════════════════════════════════════════════════════ */

const rutaHTML = (ruta, falta) => (ruta ? `<span class="op-mono op-copyable">${esc(ruta)}</span>` : `<span>${falta}</span>`);

const claveHTML = () => (Z.clave.hay
  ? `<div class="op-row" style="gap:12px"><span class="op-grow">Cargada. Termina en <span class="op-mono">${esc(Z.clave.final)}</span></span>
      <button class="op-btn op-btn--secondary op-flashable" id="el-quitar">Quitar la clave</button></div>`
  : `<div class="op-row" style="gap:8px"><input class="op-input op-input--mono op-grow" id="el-clave" type="password" autocomplete="off" spellcheck="false" placeholder="sk_…" aria-label="Clave de ElevenLabs">
      <button class="op-btn op-btn--secondary op-flashable" id="el-guardar">Guardar</button></div>`);

export const ajustesVoz = () => `
  <div class="op-section">
    <div class="op-section__head"><span class="op-section__title">Voz local</span></div>
    <div class="op-card"><div class="op-card__body op-col" style="gap:18px">
      <div class="op-field">
        <label class="op-field__label">Voz a imitar</label>
        <div class="op-row" style="gap:12px"><span class="op-grow vb-ruta" id="vz-muestra">${rutaHTML(S.settings.vozMuestra, 'Sin elegir')}</span>
          <button class="op-btn op-btn--secondary op-flashable" data-elegir="muestra">Elegir</button></div>
        <span class="op-field__hint">Un audio de unos segundos con una sola persona hablando. Usá tu voz, o la de alguien que te haya dado permiso.</span>
      </div>
      <div class="op-field">
        <label class="op-field__label">Modelo</label>
        <div class="op-segmented" id="vz-modelo" style="max-width:280px">
          ${Z.modelos.map((m) => `<button class="op-segmented__opt${S.settings.vozModelo === m.id ? ' is-active' : ''}" data-value="${esc(m.id)}">${esc(m.nombre)}</button>`).join('')}
        </div>
        <span class="op-field__hint">Qwen3-TTS. El grande suena mejor y usa unos 5 GB de la placa. Uno que no esté bajado se descarga la primera vez.</span>
      </div>
      <div class="op-field">
        <label class="op-field__label">Python</label>
        <div class="op-row" style="gap:12px"><span class="op-grow vb-ruta" id="vz-python">${rutaHTML(S.settings.vozPython, 'Sin elegir')}</span>
          <button class="op-btn op-btn--secondary op-flashable" data-elegir="python">Elegir</button></div>
        <span class="op-field__hint">El que tiene instalado faster-qwen3-tts. Puede ser otro que el de Whisper.</span>
      </div>
    </div></div>
  </div>
  <div class="op-section">
    <div class="op-section__head"><span class="op-section__title">ElevenLabs</span></div>
    <div class="op-card"><div class="op-card__body">
      <div class="op-field">
        <label class="op-field__label">Clave</label>
        <div id="el-caja">${claveHTML()}</div>
        <span class="op-field__hint">Habilita Scribe para transcribir y sus voces para leer. Se guarda cifrada con tu cuenta de Windows. Verba solo sube un audio o un texto cuando elegís ElevenLabs para eso, y se cobra de tu cuenta.</span>
      </div>
    </div></div>
  </div>`;

export function cablearAjustesVoz() {
  const v = viewEl();
  bindSwitcher(v.querySelector('#vz-modelo'), (id) => persist({ vozModelo: id }));
  v.querySelectorAll('[data-elegir]').forEach((b) => b.addEventListener('click', async () => {
    const que = b.dataset.elegir;
    const ruta = await attempt(() => L.elegir(que), { errorTitle: 'No se pudo abrir el diálogo' });
    if (!ruta) return;
    swap(v.querySelector(`#vz-${que}`), rutaHTML(ruta, ''), { relevo: true });
    persist(que === 'python' ? { vozPython: ruta } : { vozMuestra: ruta });
  }));

  const caja = v.querySelector('#el-caja');
  const guardar = async () => {
    const campo = caja.querySelector('#el-clave'), b = caja.querySelector('#el-guardar');
    if (!campo?.value.trim() || b.disabled) { campo?.focus(); return; }
    b.disabled = true;
    const r = await attempt(() => E.poner(campo.value), { errorTitle: 'No se pudo guardar la clave' });
    b.disabled = false;
    if (!r) return;
    Object.assign(Z, { clave: r, catalogo: null });
    campo.value = '';
    swap(caja, claveHTML(), { relevo: true });
    Toast.show({ title: 'Clave guardada', text: 'Ya podés usar Scribe y las voces de ElevenLabs.', icon: 'check' });
  };
  caja.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'el-clave') { e.preventDefault(); guardar(); } });
  caja.addEventListener('click', async (e) => {
    if (e.target.closest('#el-guardar')) { guardar(); return; }
    if (!e.target.closest('#el-quitar')) return;
    const ok = await Modal.confirm({ title: '¿Quitar la clave de ElevenLabs?', sub: 'Se borra de esta PC. Tu cuenta no cambia, y para volver a usarla hay que pegarla de nuevo.', confirmLabel: 'Quitar' });
    if (!ok) return;
    const r = await attempt(() => E.quitar(), { errorTitle: 'No se pudo quitar' });
    if (r) { Object.assign(Z, { clave: r, catalogo: null }); swap(caja, claveHTML(), { relevo: true }); }
  });
}
