/* ═══════════════════════════════════════════════════════════════════════════
   VERBA — la interfaz
   Transcribe audios con Whisper, en la PC, o con Scribe, y lee textos en voz
   alta. Las colas, los motores y los archivos viven en el proceso principal
   (src/motor.cjs y src/voz.cjs); acá se dibuja lo que cuentan y se piden las
   cosas por window.opal.verba.

     Cola          lo que espera y lo que se está transcribiendo
     Biblioteca    las transcripciones listas, por grupo
     Clase         el texto con sus tiempos, el reproductor y las correcciones
     Voz           un texto leído en voz alta (voz.js)
     Vocabularios  términos y correcciones por grupo
     Ajustes       el motor, la lectura, los datos y las actualizaciones
   ═══════════════════════════════════════════════════════════════════════════ */

import { Icons } from './icons.js';
import { Tooltip, Toast, Menu, FieldMenu, Modal } from './overlays.js';
import Router from './router.js';
import { initClickFlash, initScrollFades, raf2, bindSwitcher, bindToggle, reconcile, contador, swap, swapText } from './motion.js';
import { viewEl, esc, paint, head, empty, mark, attempt, copy, colorToken, setStateLabels } from './ui.js';
import { plural, fmtDate } from './format.js';
import { designHTML, wireDesign } from './design-view.js';
import { Shell } from './shell.js';
import {
  Z, iniciarVoz, cargarVoz, eventoVoz, selectorMotor, fraseVoz, lecturasListas, viewVoz, viewLectura, abrirLectura,
  abrirTexto, llevarAVoz, guardarAudio, menuLectura, ajustesVoz, cablearAjustesVoz,
} from './voz.js';
import { iniciarActualizaciones, vistaUpdate, accionUpdate, onUpdate } from './actualizar.js';

const api = window.opal;
const V = api.verba;

Icons.add({
  onda: '<path d="M2.5 6.8v2.4M5.2 4.6v6.8M8 3v10M10.8 5.2v5.6M13.5 6.8v2.4"/>',
  voz: '<path d="M2.5 6.2v3.6h2.3L8 12.6V3.4L4.8 6.2z"/><path d="M10.4 6.1a2.7 2.7 0 0 1 0 3.8M12.3 4.2a5.4 5.4 0 0 1 0 7.6"/>',
});
setStateLabels({ queued: 'En cola', running: 'Transcribiendo', done: 'Lista', failed: 'Falló' });
const ESTADO = { cola: 'queued', corriendo: 'running', lista: 'done', error: 'failed' };

/* ══ Datos ═══════════════════════════════════════════════════════════════════
   Un espejo en memoria de lo que sabe el proceso principal. Las vistas leen de
   acá; lo que cambia llega solo, por V.onEvento. */

const S = {
  info: null,
  settings: {},
  clases: new Map(),     // id → resumen (sin los segmentos)
  vocab: { grupos: {} },
  motor: { fase: 'apagado', corriendo: null, p: 0 },
  formatos: [],
  abierta: null,         // la clase que se está leyendo: { clase, parrafos, usos, picos, url }
  avance: null,          // { id, t0, p0 }: para estimar cuánto falta
  tab: 'corr',           // la solapa del panel
};

const lista = () => [...S.clases.values()];
const pendientes = () => lista().filter((c) => c.estado !== 'lista')
  .sort((a, b) => (a.estado === 'corriendo' ? -1 : b.estado === 'corriendo' ? 1 : 0) || a.creado - b.creado);
const listas = (grupo = null) => lista().filter((c) => c.estado === 'lista' && (!grupo || c.grupo === grupo))
  .sort((a, b) => (b.terminado || 0) - (a.terminado || 0));
const grupos = () => {
  const m = new Set(Object.keys(S.vocab.grupos));
  for (const c of S.clases.values()) if (c.grupo) m.add(c.grupo);
  return [...m];
};
const terminosDe = (grupo) => S.vocab.grupos[grupo]?.terminos || '';
/** Quién escribió el texto de una clase. */
const autorDe = (c) => (c?.motor === 'scribe' ? 'Scribe' : 'Whisper');
const nombreVoz = (c, h) => c.voces?.[h] || `Voz ${h + 1}`;
const contarTerminos = (t) => String(t || '').split(/[,;\n]/).map((x) => x.trim()).filter(Boolean).length;

/* ── Tiempos ─────────────────────────────────────────────────────────────── */

const dos = (n) => String(n).padStart(2, '0');
function reloj(seg) {
  const s = Math.max(0, Math.floor(seg || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${dos(m)}:${dos(s % 60)}` : `${m}:${dos(s % 60)}`;
}
function lapso(seg) {
  const s = Math.round(seg || 0);
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
}

/** 14/11/2026: entra en una columna angosta. */
const fechaCorta = (ts) => new Date(ts).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });

async function loadAll() {
  const [info, settings, clases, vocab, motor, formatos] = await Promise.all([
    api.info(), api.settings.get(), V.lista(), V.vocab(), V.motor(), V.formatos(), cargarVoz(),
  ]);
  S.info = info;
  S.settings = settings;
  S.clases = new Map(clases.map((c) => [c.id, c]));
  S.vocab = vocab;
  S.motor = motor;
  S.formatos = formatos;
}

/* ══ Lo que cuenta la cola ═══════════════════════════════════════════════════ */

function alEvento(ev) {
  if (eventoVoz(ev)) return;
  if (ev.tipo === 'progreso') {
    S.motor.p = ev.p;
    if (!S.avance || S.avance.id !== ev.id) S.avance = { id: ev.id, t0: performance.now(), p0: ev.p };
    pintarAvance();
    return;
  }
  if (ev.tipo === 'motor') {
    S.motor = ev.estado;
    if (!S.motor.corriendo) S.avance = null;
    pintarAvance();
    updateChrome();
    return;
  }
  if (ev.tipo === 'quitada') {
    S.clases.delete(ev.id);
    updateChrome();
    if (Router.name === 'clase' && Router.param === ev.id) Router.go('biblioteca');
    else ponerAlDia();
    return;
  }
  if (ev.tipo === 'clase') {
    const antes = S.clases.get(ev.clase.id);
    S.clases.set(ev.clase.id, ev.clase);
    // la fecha es nueva solo si terminó de verdad: cancelar una vuelta también la deja lista
    if (antes?.estado === 'corriendo' && ev.clase.estado === 'lista' && antes.terminado !== ev.clase.terminado) {
      Toast.show({ title: 'Transcripción lista', text: `${ev.clase.nombre} · ${ev.clase.calidad?.alta ?? 0} % de confianza alta`, icon: 'check' });
    }
    if (ev.clase.estado === 'error' && antes?.estado !== 'error') Toast.error(`Falló ${ev.clase.nombre}`, ev.clase.error || '');
    updateChrome();
    if (Router.name === 'clase' && Router.param === ev.clase.id) {
      // solo si cambió algo que se ve: el aviso del audio leído no repinta la lectura
      if (antes?.estado !== ev.clase.estado || antes?.nombre !== ev.clase.nombre || antes?.grupo !== ev.clase.grupo || JSON.stringify(antes?.voces) !== JSON.stringify(ev.clase.voces)) recargarClase();
    } else ponerAlDia();
  }
}

/** Las listas a la vista, puestas al día fila por fila. */
function ponerAlDia() {
  if (Router.name === 'cola') ponerCola();
  if (Router.name === 'biblioteca') ponerBiblioteca();
}

/* ══ Agregar audios ══════════════════════════════════════════════════════════ */

/** Un `.op-select` de grupos. `alElegir(grupo)`; devuelve cómo leer la elegida. */
function selectorGrupo(btn, inicial, alElegir) {
  let elegida = inicial || '';
  const val = btn.querySelector('.op-select__value');
  val.textContent = elegida || 'Sin grupo';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    Menu.show(btn, [
      ...grupos().map((m) => ({ label: m, selected: elegida === m, onSelect: () => poner(m) })),
      { sep: true },
      { label: 'Sin grupo', selected: !elegida, onSelect: () => poner('') },
    ]);
  });
  function poner(m) {
    if (m === elegida) return;
    const anterior = elegida;
    elegida = m;
    swapText(val, m || 'Sin grupo', { relevo: true });
    alElegir?.(m, anterior);
  }
  return () => elegida;
}

async function agregar(archivos = null) {
  const elegidos = archivos || await attempt(() => V.elegir(), { errorTitle: 'No se pudo abrir el diálogo' });
  if (!elegidos || !elegidos.length) return;

  const inicial = (Router.name === 'biblioteca' && Router.param) || S.settings.ultimoGrupo || '';
  const body = document.createElement('div');
  body.className = 'op-col';
  body.style.gap = '16px';
  body.innerHTML = `
    <div class="op-field">
      <label class="op-field__label">${plural(elegidos.length, 'audio', 'audios')}</label>
      <div class="vb-archivos op-scroll">${elegidos.map((a) => `
        <div class="vb-archivo">${Icons.svg('onda')}<span class="op-truncate">${esc(a.archivo)}</span></div>`).join('')}</div>
    </div>
    <div class="op-field">
      <label class="op-field__label">Grupo</label>
      <button class="op-select" id="ag-grupo" style="max-width:240px"><span class="op-select__value"></span>${Icons.svg('chevronDown')}</button>
    </div>
    <div class="op-field">
      <label class="op-field__label">Términos</label>
      <textarea class="op-textarea" id="ag-terminos" rows="3" spellcheck="false" placeholder="Nombres propios, siglas, palabras técnicas"></textarea>
      <span class="op-field__hint">Nombres propios y palabras técnicas, separados por coma: así quedan bien escritos en todo el audio.</span>
    </div>
    <div id="ag-motor"></div>`;
  const campo = body.querySelector('#ag-terminos');
  campo.value = terminosDe(inicial);
  const grupo = selectorGrupo(body.querySelector('#ag-grupo'), grupos().includes(inicial) ? inicial : '', (m, anterior) => {
    // si no se tocaron los términos, se cambian por los del grupo nuevo
    if (campo.value.trim() === terminosDe(anterior).trim()) { campo.value = terminosDe(m); motor.actualizar(); }
  });

  const motor = selectorMotor(body.querySelector('#ag-motor'), { terminos: () => campo.value });
  campo.addEventListener('input', motor.actualizar);
  // la duración llega un poco después: la lee ffprobe, archivo por archivo
  if (Z.clave.hay) V.duraciones(elegidos.map((a) => a.ruta)).then((l) => { if (l.every(Boolean)) motor.ponerDuracion(l.reduce((n, x) => n + x, 0)); }).catch(() => {});

  const ok = await Modal.show({
    title: 'Agregar audios',
    sub: 'Se transcriben de a uno, en este orden. Los archivos no se mueven ni se copian.',
    body,
    width: 500,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Poner en cola', value: true, variant: 'primary', autofocus: true }],
  });
  if (!ok) return;

  await attempt(async () => {
    const m = grupo();
    const nuevos = await V.agregar(elegidos.map((a) => a.ruta), { grupo: m, terminos: campo.value, ...motor.leer() });
    if (m !== S.settings.ultimoGrupo) persist({ ultimoGrupo: m });
    Toast.show({ title: `${plural(nuevos.length, 'audio', 'audios')} en la cola`, text: nuevos.map((c) => c.nombre).slice(0, 3).join(', '), icon: 'onda' });
    Router.go('cola');
  }, { errorTitle: 'No se pudieron agregar' });
}

/** Lo que se soltó sobre la ventana: archivos sueltos o una carpeta. */
async function alSoltar(files) {
  const rutas = [...files].map((f) => V.rutaDe(f)).filter(Boolean);
  if (!rutas.length) return;
  const audios = await attempt(() => V.expandir(rutas), { errorTitle: 'No se pudo leer lo que soltaste' });
  if (!audios) return;
  if (!audios.length) { Toast.show({ title: 'Ahí no había audios', text: 'Verba lee mp3, m4a, ogg, opus, wav, flac y mp4.', icon: 'info' }); return; }
  agregar(audios);
}

/* ══ Vista: Cola ═════════════════════════════════════════════════════════════ */

function subCola() {
  const p = pendientes().filter((c) => c.estado !== 'error');
  if (!p.length) return 'No hay nada esperando';
  const dur = p.reduce((n, c) => n + (c.dur || 0), 0);
  return `${plural(p.length, 'audio', 'audios')}${dur ? ` · ${lapso(dur)} de grabación` : ''}`;
}

function filaCola(c) {
  const sub = [c.motor === 'scribe' ? 'Scribe' : '', c.grupo, c.archivo, c.terminos ? plural(contarTerminos(c.terminos), 'término', 'términos') : ''].filter(Boolean).join(' · ');
  const estado = c.estado === 'corriendo'
    ? `<div class="vb-fila__renglon"><b data-pct></b><span class="op-truncate" data-fase></span></div><div class="op-meter"><div class="op-meter__fill"></div></div>`
    : c.estado === 'error'
      ? `<div class="vb-fila__renglon vb-fila__error"><span class="op-truncate" data-tip="${esc(c.error || '')}">${esc(c.error || 'Falló')}</span></div>`
      : `<div class="vb-fila__renglon"><span>${c.conTexto ? 'En cola, para transcribir de nuevo' : 'En cola'}</span></div>`;
  return `<div class="vb-fila vb-fila--cola">
    <span>${mark(ESTADO[c.estado] || 'queued')}</span>
    <div style="min-width:0"><div class="vb-fila__nombre op-truncate">${esc(c.nombre)}</div><div class="vb-fila__sub op-truncate">${esc(sub)}</div></div>
    <span class="vb-fila__dato">${c.dur ? reloj(c.dur) : ''}</span>
    <div class="vb-fila__estado">${estado}</div>
    <div class="op-rowactions"><button class="op-iconbtn op-iconbtn--sm" data-menu="clase" data-menu-arg="${esc(c.id)}" data-tip="Más">${Icons.svg('more')}</button></div>
  </div>`;
}

function ponerCola(entrar = true) {
  const box = document.querySelector('#view #cola-filas');
  if (!box) return;
  const p = pendientes();
  reconcile(box, p.map((c) => ({ key: c.id, html: filaCola(c) })), { enter: entrar });
  swap(document.querySelector('#view #cola-vacia'), p.length ? '' : `<div class="op-empty" style="margin:40px auto">${Icons.svg('onda')}
    <div class="op-empty__title">La cola está vacía</div>
    <div class="op-empty__text">Los audios que agregues se transcriben de a uno. Cuando terminan, pasan a la Biblioteca.</div></div>`);
  const sub = document.querySelector('#view .op-viewhead__sub');
  if (sub) swapText(sub, subCola());
  pintarAvance();
}

/** El avance del audio que está corriendo: se escribe en su fila, sin repintarla. */
function pintarAvance() {
  const id = S.motor.corriendo;
  const fila = id && document.querySelector(`#view #cola-filas [data-key="${CSS.escape(id)}"]`);
  if (!fila) return;
  const pct = fila.querySelector('[data-pct]'), fase = fila.querySelector('[data-fase]'), barra = fila.querySelector('.op-meter');
  if (!pct || !fase || !barra) return;
  const p = S.motor.p || 0;
  let texto = 'Iniciando el motor';
  const f = S.motor.fase, conPct = f === 'transcribiendo' || f === 'subiendo';
  if (f === 'espera') texto = 'Espera a que termine la lectura';
  if (f === 'subiendo') texto = p ? 'Subiendo a ElevenLabs' : 'Preparando el audio';
  if (f === 'nube') texto = 'Scribe está transcribiendo';
  if (S.motor.fase === 'cargando') texto = `Cargando ${S.motor.modelo || 'el modelo'}`;
  if (S.motor.fase === 'transcribiendo') {
    texto = 'Transcribiendo';
    const a = S.avance, c = S.clases.get(id);
    const pasaron = a ? (performance.now() - a.t0) / 1000 : 0;
    if (a && pasaron > 2 && p - a.p0 > 0.02) {
      const falta = ((1 - p) * pasaron) / (p - a.p0);
      const vel = c?.dur ? ((p - a.p0) * c.dur) / pasaron : 0;
      texto = `faltan ${lapso(falta)}${vel >= 1.5 ? ` · ${Math.round(vel)}× tiempo real` : ''}`;
    }
  }
  pct.textContent = conPct && (p || f === 'transcribiendo') ? `${Math.floor(p * 100)} %` : '';
  fase.textContent = texto;
  barra.style.setProperty('--op-pct', `${(p * 100).toFixed(1)}%`);
}

function viewCola() {
  paint(head({
    title: 'Cola',
    sub: subCola(),
  }) + `
    <div class="vb-zona"><button class="vb-drop" id="drop" data-action="agregar"><i data-icon="onda"></i> Soltá audios o una carpeta acá. mp3, m4a, ogg, opus, wav, mp4.</button></div>
    <div class="op-scroll op-grow">
      <div class="vb-filas" id="cola-filas"></div>
      <div id="cola-vacia"></div>
      <div style="height:32px"></div>
    </div>`);
  ponerCola(false);
}

/* ══ Vista: Biblioteca ═══════════════════════════════════════════════════════ */

function filaBib(c) {
  const q = c.calidad || { alta: 0, bucles: 0 };
  return `<div class="vb-fila vb-fila--bib" role="button" tabindex="0" data-abrir="${esc(c.id)}">
    <div style="min-width:0"><div class="vb-fila__nombre op-truncate">${esc(c.nombre)}</div><div class="vb-fila__sub op-truncate">${esc([c.grupo, c.archivo].filter(Boolean).join(' · '))}</div></div>
    <span class="vb-fila__dato" data-tip="${esc(c.terminado ? fmtDate(c.terminado, { withTime: true }) : '')}">${esc(c.terminado ? fechaCorta(c.terminado) : '')}</span>
    <span class="vb-fila__dato">${reloj(c.dur)}</span>
    <div class="vb-calmini"><b>${q.alta} %</b><div class="op-meter" style="--op-pct:${q.alta}%"><div class="op-meter__fill"></div></div></div>
    <span class="vb-fila__dato">${q.bucles}</span>
    <div class="op-rowactions"><button class="op-iconbtn op-iconbtn--sm" data-menu="clase" data-menu-arg="${esc(c.id)}" data-tip="Más">${Icons.svg('more')}</button></div>
  </div>`;
}

const subBiblioteca = (grupo) => {
  const n = listas(grupo).length;
  return `${grupo ? `${grupo} · ` : ''}${plural(n, 'transcripción', 'transcripciones')}`;
};

function ponerBiblioteca(entrar = true) {
  const box = document.querySelector('#view #bib-filas');
  if (!box) return;
  const grupo = Router.param;
  const l = listas(grupo);
  reconcile(box, l.map((c) => ({ key: c.id, html: filaBib(c) })), { enter: entrar });
  document.querySelector('#view #bib-cols').hidden = !l.length;
  swap(document.querySelector('#view #bib-vacia'), l.length ? '' : `<div class="op-empty" style="margin:40px auto">${Icons.svg('inbox')}
    <div class="op-empty__title">${grupo ? `No hay transcripciones en ${esc(grupo)}` : 'Todavía no hay transcripciones'}</div>
    <div class="op-empty__text">${grupo ? 'Los audios que agregues con este grupo aparecen acá cuando terminan.' : 'Agregá un audio: cuando termina de transcribirse, queda acá con su texto, sus tiempos y su calidad.'}</div>
    ${grupo ? '' : '<div class="op-row" style="margin-top:6px"><button class="op-btn op-btn--secondary op-flashable" data-action="agregar"><i data-icon="plus"></i> Agregar audios</button></div>'}</div>`);
  Icons.mount(document.querySelector('#view #bib-vacia'));
  const sub = document.querySelector('#view .op-viewhead__sub');
  if (sub) swapText(sub, subBiblioteca(grupo));
}

function viewBiblioteca(grupo) {
  paint(head({ title: 'Biblioteca', sub: subBiblioteca(grupo) }) + `
    <div style="flex:0 0 auto;padding-top:8px"><div class="vb-cols vb-fila--bib" id="bib-cols">
      <span>Nombre</span><span>Lista el</span><span>Dura</span><span data-tip="Parte del tiempo en que el modelo estuvo seguro de lo que escribía">Confianza alta</span><span data-tip="Tramos donde se quedó repitiendo">Bucles</span><span></span>
    </div></div>
    <div class="op-scroll op-grow">
      <div class="vb-filas" id="bib-filas"></div>
      <div id="bib-vacia"></div>
      <div style="height:32px"></div>
    </div>`);
  ponerBiblioteca(false);
}

/* ══ Vista: una clase ════════════════════════════════════════════════════════ */

async function abrirClase(id) {
  await attempt(async () => {
    S.abierta = await V.abrir(id);
    if (!S.abierta) throw new Error('Esa transcripción ya no está.');
    Router.go('clase', id);
  }, { errorTitle: 'No se pudo abrir' });
}

/** Vuelve a pedir la clase abierta y repinta la lectura sin perder el lugar. */
async function recargarClase() {
  const id = Router.param;
  const v = await attempt(() => V.abrir(id), { errorTitle: 'No se pudo releer la transcripción' });
  if (!v || Router.name !== 'clase' || Router.param !== id) return;
  S.abierta = v;
  Router.refresh();
  pintarPanel();
}

const parteHTML = (x, autor) => (x.inv
  ? `<span class="vb-inv" data-tip="${autor} lo escribió donde no hay nadie hablando. No sale al exportar.">${esc(x.t)}</span>`
  : x.fx != null
    ? `<span class="vb-fx" data-fx="${x.fx}" data-tip="${autor} escribió «${esc(x.de)}»">${esc(x.t)}</span>`
    : esc(x.t));

function viewClase(id) {
  const v = S.abierta && S.abierta.clase.id === id ? S.abierta : null;
  if (!v) {
    paint(head({ title: 'Transcripción', crumbs: [{ label: 'Biblioteca', view: 'biblioteca' }] })
      + empty({ icon: 'alert', title: 'Esa transcripción ya no está', text: 'Puede que la hayas quitado de la biblioteca.' }));
    return;
  }
  const c = v.clase;
  const crumbs = [{ label: 'Biblioteca', view: 'biblioteca' }];
  if (c.grupo) crumbs.push({ label: c.grupo, view: 'biblioteca', param: c.grupo });

  if (c.estado !== 'lista') {
    const vuelve = c.conTexto ? ' La transcripción anterior sigue guardada hasta que esté la nueva.' : '';
    const texto = {
      cola: ['clock', 'Está en la cola', `Cuando le toque, se transcribe sola.${vuelve}`],
      corriendo: ['onda', 'Se está transcribiendo', 'El avance está en la Cola. Cuando termine, el texto aparece acá.' + vuelve],
      error: ['alert', 'No se pudo transcribir', `${c.error || ''}${vuelve}`],
    }[c.estado] || ['alert', 'Sin transcripción', ''];
    paint(head({ title: c.nombre, sub: c.archivo, crumbs }) + empty({
      icon: texto[0], title: texto[1], text: texto[2],
      actions: (c.conTexto ? `<button class="op-btn op-btn--secondary op-flashable" data-action="cancelar" data-arg="${esc(c.id)}">Volver a la anterior</button> ` : '')
        + (c.estado === 'error'
        ? `<button class="op-btn op-btn--secondary op-flashable" data-action="reintentar" data-arg="${esc(c.id)}"><i data-icon="retry"></i> Volver a intentar</button>`
        : '<button class="op-btn op-btn--secondary op-flashable" data-goto="cola">Ver la cola</button>'),
    }));
    Shell.set({ panel: false, composer: false });
    Player.soltar();
    return;
  }

  const q = c.calidad || { alta: 0, bucles: 0, inventos: 0 };
  const autor = autorDe(c);
  paint(head({
    title: c.nombre,
    sub: c.archivo,
    crumbs,
    actions: `
      <div class="vb-busca">
        <div class="op-inputwrap"><i data-icon="search"></i><input class="op-input" id="busca-q" spellcheck="false" placeholder="Buscar en el texto" aria-label="Buscar en el texto" data-tip="Ctrl+F"><span class="vb-busca__n" id="busca-n"></span></div>
        <button class="op-iconbtn" id="busca-ant" data-tip="Anterior · Shift+Enter" aria-label="Resultado anterior" disabled><i data-icon="chevronUp"></i></button>
        <button class="op-iconbtn" id="busca-sig" data-tip="Siguiente · Enter" aria-label="Resultado siguiente" disabled><i data-icon="chevronDown"></i></button>
      </div>
      <button class="op-btn op-btn--secondary op-flashable" id="btn-exportar"><i data-icon="download"></i> Exportar</button>
      <button class="op-iconbtn" data-menu="clase" data-menu-arg="${esc(c.id)}" data-tip="Más"><i data-icon="more"></i></button>`,
  }) + `
    <dl class="vb-cal">
      <div><dt>Confianza alta</dt><dd>${q.alta} %<div class="op-meter" style="--op-pct:${q.alta}%"><div class="op-meter__fill"></div></div></dd></div>
      <div><dt>Bucles</dt><dd>${q.bucles}</dd></div>
      <div data-tip="Segmentos que ${autor} escribió donde no hay nadie hablando. En el texto van tachados y no salen al exportar."><dt>Inventos</dt><dd>${q.inventos}</dd></div>
      <div><dt>Transcripta en</dt><dd${c.motor === 'scribe' ? ' data-tip="Con Scribe, de ElevenLabs"' : ''}>${c.tardo ? esc(lapso(c.tardo)) : ''}${c.tardo && c.dur ? ` · ${Math.max(1, Math.round(c.dur / c.tardo))}×` : ''}</dd></div>
    </dl>
    <div class="op-scroll op-grow vb-texto" id="texto">
      ${v.parrafos.map((p, i) => `
      <div class="vb-par${p.baja ? ' es-baja' : ''}" data-t="${p.t}" data-i="${i}">
        <span class="vb-par__hora">${reloj(p.t)}</span>
        <div>${p.h != null ? `<button class="vb-voz" data-voz="${p.h}" data-tip="Ponerle nombre">${esc(nombreVoz(c, p.h))}</button>` : ''}<p>${p.partes.map((x) => parteHTML(x, autor)).join('')}</p>${p.baja ? `<span class="vb-nota">${Icons.svg('alert')}Confianza baja: conviene escuchar este tramo</span>` : ''}</div>
      </div>`).join('')}
      ${v.parrafos.length ? '' : `<div class="vb-fin">${autor} no encontró voz en este audio.</div>`}
      <div style="height:24px"></div>
    </div>`);

  Shell.set({ panel: true, composer: true });
  Player.cargar(v);
  Player.marcar(false);
  pintarPanel();
  Busca.montar(c.id);

  /* Lo que se selecciona en el texto queda propuesto como «lo que escribió
     Whisper» en el panel: corregir una palabra es seleccionarla y escribir
     cómo va. El nodo muere con el pintado, así que el listener no se acumula. */
  document.querySelector('#view #texto').addEventListener('mouseup', () => {
    const sel = String(getSelection()).trim();
    const de = document.querySelector('#panel #pn-de');
    if (de && sel && sel.length <= 60 && !sel.includes('\n')) de.value = sel;
  });
}

/* ══ Buscar en el texto ══════════════════════════════════════════════════════
   Sin mayúsculas ni acentos («adrenergico» encuentra «adrenérgico»). Lo
   encontrado se marca con la Highlight API: rangos sobre los nodos de texto,
   sin envolver nada, así las correcciones y los inventos quedan como están y
   una coincidencia puede cruzar de un tramo corregido al siguiente. */

const Busca = (() => {
  let id = null, q = '', hits = [], k = -1;

  // Una letra por letra: los índices del texto plegado valen en el original.
  const plegar = (s) => { let o = ''; for (let i = 0; i < s.length; i++) o += s[i].normalize('NFD')[0].toLowerCase()[0] || s[i]; return o; };

  function borrar() { CSS.highlights.delete('vb-busca'); CSS.highlights.delete('vb-busca-actual'); }

  /** En qué nodo de texto cae un índice del párrafo. `fin`: el final de un rango se queda en el nodo anterior. */
  function donde(nodos, i, fin) {
    let j = nodos.length - 1;
    while (j > 0 && (fin ? nodos[j][1] >= i : nodos[j][1] > i)) j--;
    return [nodos[j][0], i - nodos[j][1]];
  }

  function contar() {
    const n = document.querySelector('#view #busca-n'), a = document.querySelector('#view #busca-ant'), s = document.querySelector('#view #busca-sig');
    if (!n) return;
    n.textContent = !q.trim() ? '' : hits.length ? `${k + 1} de ${hits.length}` : 'Sin resultados';
    a.disabled = s.disabled = hits.length < 2;
  }

  function actual(llevar) {
    CSS.highlights.delete('vb-busca-actual');
    if (k < 0) return;
    const h = new Highlight(hits[k]);
    h.priority = 1;
    CSS.highlights.set('vb-busca-actual', h);
    if (!llevar) return;
    const sc = document.querySelector('#view #texto'), r = hits[k].getBoundingClientRect(), c = sc.getBoundingClientRect();
    if (r.top < c.top + 40 || r.bottom > c.bottom - 40) sc.scrollTo({ top: Math.max(0, sc.scrollTop + r.top - c.top - sc.clientHeight * 0.35), behavior: 'smooth' });
  }

  function aplicar(llevar = true) {
    hits = [];
    borrar();
    const caja = document.querySelector('#view #texto'), aguja = plegar(q.trim());
    if (caja && aguja) {
      for (const p of caja.querySelectorAll('.vb-par p')) {
        const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT), nodos = [];
        let total = '';
        for (let n; (n = w.nextNode());) { nodos.push([n, total.length]); total += n.data; }
        const heno = plegar(total);
        for (let i = heno.indexOf(aguja); i >= 0; i = heno.indexOf(aguja, i + aguja.length)) {
          const r = new Range();
          r.setStart(...donde(nodos, i, false));
          r.setEnd(...donde(nodos, i + aguja.length, true));
          hits.push(r);
        }
      }
    }
    if (hits.length) CSS.highlights.set('vb-busca', new Highlight(...hits));
    k = hits.length ? Math.min(Math.max(k, 0), hits.length - 1) : -1;
    actual(llevar);
    contar();
  }

  function ir(paso) {
    if (!hits.length) return;
    k = (k + paso + hits.length) % hits.length;
    actual(true);
    contar();
  }

  /** La lectura se pintó (o se repintó): el campo es nuevo y los rangos viejos murieron. */
  function montar(clase) {
    if (clase !== id) { id = clase; q = ''; k = -1; }
    const campo = document.querySelector('#view #busca-q');
    if (!campo) return;
    campo.value = q;
    campo.addEventListener('input', () => { q = campo.value; k = 0; aplicar(); });
    campo.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); ir(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape' && campo.value) { e.preventDefault(); e.stopPropagation(); campo.value = q = ''; aplicar(); }
    });
    document.querySelector('#view #busca-ant').addEventListener('click', () => ir(-1));
    document.querySelector('#view #busca-sig').addEventListener('click', () => ir(1));
    aplicar(false);
  }

  function enfocar() {
    const campo = document.querySelector('#view #busca-q');
    if (campo) { campo.focus(); campo.select(); }
  }

  /** Al salir de la lectura: los rangos apuntan a nodos que ya no están. */
  function soltar() { id = null; q = ''; hits = []; k = -1; borrar(); }

  return { montar, enfocar, soltar };
})();

/* ══ El panel: correcciones y términos de la clase abierta ═══════════════════ */

function panelCuerpo() {
  const v = S.abierta;
  if (!v) return '';
  const c = v.clase;
  if (S.tab === 'term') {
    return `<div class="vb-panelbloque">
      <p class="vb-ayuda">Lo que se le dijo a ${autorDe(c)} antes de empezar, para que escriba bien los nombres.</p>
      <textarea class="op-textarea" id="pn-terminos" rows="6" spellcheck="false" placeholder="Nombres propios, siglas, palabras técnicas">${esc(c.terminos || '')}</textarea>
      <button class="op-btn op-btn--secondary op-flashable" data-action="rehacer"><i data-icon="retry"></i> Volver a transcribir</button>
      ${c.grupo ? `<button class="op-btn op-btn--ghost op-flashable" data-action="terminos-a-grupo">Guardar como términos de ${esc(c.grupo)}</button>` : ''}
    </div>`;
  }
  const usos = v.usos.length
    ? v.usos.map((u) => `<div class="vb-corr" data-fx="${u.i}">
        <div class="op-row" style="gap:6px;align-items:flex-start">
          <div class="op-grow" style="min-width:0"><div class="vb-corr__de">${esc(u.de)}</div><div class="vb-corr__a">${Icons.svg('arrowRight')}${esc(u.a)}</div></div>
          <button class="op-iconbtn op-iconbtn--sm" data-action="quitar-corr" data-arg="${u.i}" data-tip="Sacar del vocabulario">${Icons.svg('close')}</button>
        </div>
        <div class="vb-corr__donde">${u.en.map((t) => `<button class="vb-min" data-seg="${t}">${reloj(t)}</button>`).join('')}</div>
      </div>`).join('')
    : '<p class="vb-vacio">Ninguna corrección del vocabulario aparece en este audio.</p>';
  return `<div class="vb-panelbloque">
    <p class="vb-ayuda">${c.grupo
    ? `Del vocabulario del grupo ${esc(c.grupo)}. Se aplican al mostrar y al exportar: el texto original queda guardado como salió.`
    : 'Este audio no tiene grupo. Las correcciones se guardan por grupo: asignale uno desde el menú, en «Editar».'}</p>
    <div>${usos}</div>
    ${c.grupo ? `<div>
      <div class="vb-voc__rotulo" style="margin-bottom:6px">Corrección nueva</div>
      <div class="vb-nueva">
        <input class="op-input" id="pn-de" spellcheck="false" placeholder="Lo que escribió" aria-label="Lo que escribió el modelo">
        <input class="op-input" id="pn-a" spellcheck="false" placeholder="Cómo va" aria-label="Cómo va">
        <button class="op-iconbtn" data-action="agregar-corr" data-tip="Agregar al vocabulario">${Icons.svg('plus')}</button>
      </div>
      <span class="op-field__hint">Seleccioná una palabra en el texto y queda puesta en el primer campo.</span>
    </div>` : ''}
  </div>`;
}

function pintarPanel() {
  const p = document.getElementById('panel');
  if (!p) return;
  if (Router.name !== 'clase' || !S.abierta || S.abierta.clase.estado !== 'lista') { p.replaceChildren(); return; }
  let cuerpo = p.querySelector('#pn-cuerpo');
  if (!cuerpo) {
    p.innerHTML = `<div class="op-panel__swap">
      <div class="vb-tabs"><div class="op-segmented" id="pn-tabs">
        <button class="op-segmented__opt${S.tab === 'corr' ? ' is-active' : ''}" data-value="corr">Correcciones</button>
        <button class="op-segmented__opt${S.tab === 'term' ? ' is-active' : ''}" data-value="term">Términos</button>
      </div></div>
      <div class="op-panel__body op-scroll" id="pn-cuerpo" style="padding-top:12px"></div>
    </div>`;
    bindSwitcher(p.querySelector('#pn-tabs'), (value) => { S.tab = value; pintarPanel(); });
    cuerpo = p.querySelector('#pn-cuerpo');
    initScrollFades(p);
  }
  swap(cuerpo, panelCuerpo(), { relevo: true });
}

/** El nombre de quien habla, en una transcripción con las voces separadas. */
async function nombrarVoz(h) {
  const c = S.abierta?.clase;
  if (!c) return;
  const body = document.createElement('div');
  body.className = 'op-field';
  body.innerHTML = `<label class="op-field__label">Quién es</label><input class="op-input" spellcheck="false" placeholder="Voz ${h + 1}">`;
  const campo = body.querySelector('input');
  campo.value = c.voces?.[h] || '';
  const ok = await Modal.show({
    title: nombreVoz(c, h), sub: 'El nombre va en todos sus párrafos y en lo que exportes.', body, width: 400,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Guardar', value: true, variant: 'primary' }],
  });
  if (ok) await attempt(() => V.editar(c.id, { voz: { h, nombre: campo.value } }), { errorTitle: 'No se pudo guardar' });
}

async function guardarCorrecciones(correcciones) {
  const m = S.abierta?.clase.grupo;
  if (!m) return;
  await attempt(async () => {
    S.vocab = await V.guardarGrupo(m, { correcciones });
    await recargarClase();
  }, { errorTitle: 'No se pudo guardar el vocabulario' });
}

function agregarCorreccion() {
  const de = document.querySelector('#panel #pn-de'), a = document.querySelector('#panel #pn-a');
  const m = S.abierta?.clase.grupo;
  if (!de || !a || !m) return;
  const d = de.value.trim(), h = a.value.trim();
  if (!d || !h) { (d ? a : de).focus(); return; }
  if (d.toLowerCase() === h.toLowerCase()) { Toast.show({ title: 'Son iguales', text: 'La corrección tiene que cambiar algo.', icon: 'info' }); return; }
  const actuales = S.vocab.grupos[m]?.correcciones || [];
  guardarCorrecciones([...actuales.filter((c) => c.de.toLowerCase() !== d.toLowerCase()), { de: d, a: h }]);
}

async function rehacer() {
  const c = S.abierta?.clase;
  const campo = document.querySelector('#panel #pn-terminos');
  if (!c || !campo) return;
  const body = document.createElement('div');
  const motor = selectorMotor(body, { motor: c.motor, hablantes: c.hablantes, dur: c.dur, terminos: () => campo.value });
  const terminos = campo.value;
  const ok = await Modal.show({
    title: `¿Volver a transcribir «${c.nombre}»?`,
    sub: 'Va a la cola con estos términos. El texto de ahora queda guardado hasta que esté el nuevo, que lo reemplaza.',
    body, width: 460,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Volver a transcribir', value: true, variant: 'primary', autofocus: true }],
  });
  if (!ok) return;
  await attempt(async () => {
    await V.reintentar(c.id, { terminos, ...motor.leer() });
    Router.go('cola');
  }, { errorTitle: 'No se pudo mandar a la cola' });
}

/* ══ El reproductor ══════════════════════════════════════════════════════════
   Un <audio> de verdad sobre el archivo original, y la onda dibujada con los
   picos que midió el motor. Vive en el shell, fuera de la vista: repintar la
   lectura no lo corta. */

const Player = (() => {
  const VELOCIDADES = [1, 1.25, 1.5, 2];
  let audio, lienzo, pista, btn, ahora, total, vel;
  let id = null, picos = [], dur = 0, bajos = [], cuadro = 0, seguir = true, suena = -1;

  const duracion = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : dur);

  function dibujar() {
    const w = pista.clientWidth, h = pista.clientHeight;
    if (!w || !h) return;
    const d = devicePixelRatio || 1;
    if (lienzo.width !== Math.round(w * d) || lienzo.height !== Math.round(h * d)) { lienzo.width = Math.round(w * d); lienzo.height = Math.round(h * d); }
    const g = lienzo.getContext('2d');
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, w, h);
    const rgb = getComputedStyle(document.documentElement).getPropertyValue('--op-accent-rgb').trim().split(/\s+/).join(',');
    const n = Math.max(1, Math.floor(w / 3)), D = duracion() || 1, px = (audio.currentTime / D) * w;
    for (let i = 0; i < n; i++) {
      const a = Math.floor((i / n) * picos.length), b = Math.max(a + 1, Math.floor(((i + 1) / n) * picos.length));
      let m = 0;
      for (let k = a; k < b && k < picos.length; k++) if (picos[k] > m) m = picos[k];
      const x = (i / n) * w, t = (i / n) * D, alto = Math.max(2, (m / 255) * (h - 4));
      const baja = bajos.some(([s, e]) => t >= s && t < e);
      g.fillStyle = x < px ? `rgba(${rgb},.92)` : baja ? 'rgba(255,255,255,.11)' : 'rgba(255,255,255,.26)';
      g.fillRect(x, (h - alto) / 2, 1.6, alto);
    }
    g.fillStyle = `rgb(${rgb})`;
    g.fillRect(Math.min(w - 2, Math.max(0, px)), 0, 2, h);
  }

  /** Prende el párrafo que está sonando; si se sigue el audio, lo lleva a la vista. */
  function marcar(llevar = true) {
    const pars = document.querySelectorAll('#view #texto .vb-par');
    let k = -1;
    pars.forEach((el, i) => { if (Number(el.dataset.t) <= audio.currentTime + 0.05) k = i; });
    if (!pars.length) { suena = -1; return; }
    if (k < 0) k = 0;
    const cambio = k !== suena || !pars[k].classList.contains('is-suena');
    if (!cambio) return;
    suena = k;
    pars.forEach((el, i) => el.classList.toggle('is-suena', i === k));
    if (llevar && seguir) {
      const sc = document.querySelector('#view #texto');
      sc.scrollTo({ top: Math.max(0, pars[k].offsetTop - sc.clientHeight * 0.3), behavior: 'smooth' });
    }
  }

  function tic() {
    ahora.textContent = reloj(audio.currentTime);
    dibujar();
    marcar();
  }
  function bucle() {
    cancelAnimationFrame(cuadro);
    const paso = () => { tic(); if (!audio.paused) cuadro = requestAnimationFrame(paso); };
    cuadro = requestAnimationFrame(paso);
  }

  function ir(seg, sonar = false) {
    audio.currentTime = Math.max(0, Math.min(duracion() - 0.05, seg));
    suena = -1;
    tic();
    if (sonar && audio.paused) audio.play().catch(() => {});
  }

  function alternar() {
    if (btn.disabled) return;
    if (audio.paused) audio.play().catch((err) => Toast.error('No se pudo reproducir', err.message)); else audio.pause();
  }

  function ponerVelocidad(v) {
    audio.playbackRate = v;
    vel.textContent = `${String(v).replace('.', ',')}×`;
  }

  function init() {
    audio = document.getElementById('pl-audio'); lienzo = document.getElementById('pl-onda');
    pista = document.getElementById('pl-pista'); btn = document.getElementById('pl-play');
    ahora = document.getElementById('pl-ahora'); total = document.getElementById('pl-total');
    vel = document.getElementById('pl-vel');
    btn.addEventListener('click', alternar);
    const estado = () => {
      const on = !audio.paused;
      btn.classList.toggle('is-b', on);
      btn.setAttribute('aria-label', on ? 'Pausar' : 'Reproducir');
      if (on) bucle();
    };
    audio.addEventListener('play', estado);
    audio.addEventListener('pause', estado);
    audio.addEventListener('ended', estado);
    audio.addEventListener('loadedmetadata', () => { total.textContent = ` / ${reloj(duracion())}`; dibujar(); });
    audio.addEventListener('seeked', tic);
    audio.addEventListener('error', () => { if (id) { btn.disabled = true; Toast.error('No se puede reproducir el audio', 'El archivo ya no está, o Chromium no lee ese formato. El texto se puede leer igual.'); } });
    // arrastrar sobre la onda: va a ese punto
    const aPunto = (e) => { const r = pista.getBoundingClientRect(); ir(((e.clientX - r.left) / r.width) * duracion()); };
    pista.addEventListener('pointerdown', (e) => {
      if (btn.disabled) return;
      pista.setPointerCapture(e.pointerId);
      aPunto(e);
      const mover = (ev) => aPunto(ev);
      const soltarlo = () => { pista.removeEventListener('pointermove', mover); pista.removeEventListener('pointerup', soltarlo); pista.removeEventListener('pointercancel', soltarlo); };
      pista.addEventListener('pointermove', mover);
      pista.addEventListener('pointerup', soltarlo);
      pista.addEventListener('pointercancel', soltarlo);
    });
    vel.addEventListener('click', () => {
      const v = VELOCIDADES[(VELOCIDADES.indexOf(audio.playbackRate) + 1) % VELOCIDADES.length];
      ponerVelocidad(v);
      persist({ velocidad: v });
    });
    seguir = S.settings.seguirAudio !== false;
    const sw = document.getElementById('pl-seguir');
    sw.classList.toggle('is-on', seguir);
    bindToggle(sw, (on) => { seguir = on; persist({ seguirAudio: on }); if (on) { suena = -1; marcar(); } });
    new ResizeObserver(dibujar).observe(pista);
  }

  function cargar(v) {
    picos = v.picos || [];
    bajos = v.parrafos.filter((p) => p.baja).map((p) => [p.t, p.e]);
    dur = v.clase.dur || 0;
    if (id === v.clase.id) { dibujar(); return; }
    id = v.clase.id;
    suena = -1;
    btn.disabled = !v.hayAudio;
    total.textContent = ` / ${reloj(dur)}`;
    ahora.textContent = '0:00';
    if (v.hayAudio) { audio.src = v.url; audio.load(); } else { audio.removeAttribute('src'); audio.load(); }
    ponerVelocidad(VELOCIDADES.includes(S.settings.velocidad) ? S.settings.velocidad : 1);
    dibujar();
  }

  function soltar() {
    if (!id) return;
    id = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }

  return { init, cargar, soltar, ir, alternar, marcar, dibujar, get id() { return id; } };
})();

/* ══ Exportar ════════════════════════════════════════════════════════════════ */

async function exportar(id, formato) {
  await attempt(async () => {
    let r = await V.exportar(id, formato, false);
    if (r.existe) {
      const nombre = r.ruta.split(/[\\/]/).pop();
      const ok = await Modal.confirm({
        title: `Ya existe «${nombre}»`,
        sub: 'Está al lado del audio. Si seguís, se reemplaza por esta versión.',
        confirmLabel: 'Reemplazar',
      });
      if (!ok) return;
      r = await V.exportar(id, formato, true);
    }
    Toast.show({
      title: 'Guardado al lado del audio', text: r.ruta, icon: 'download', duration: 7000,
      action: { label: 'Mostrar en la carpeta', run: () => attempt(() => V.mostrar(r.ruta), { errorTitle: 'No se pudo mostrar' }) },
    });
  }, { errorTitle: 'No se pudo exportar' });
}

function menuExportar(btn, id) {
  Menu.show(btn, [
    ...S.formatos.map((f) => ({ label: f.nombre, key: f.ext, icon: 'file', onSelect: () => exportar(id, f.id) })),
    { sep: true },
    { label: 'Copiar el texto', icon: 'copy', onSelect: () => attempt(async () => copy(await V.texto(id), { label: 'Texto copiado' })) },
    { label: 'Mostrar el audio en la carpeta', icon: 'folder', onSelect: () => attempt(() => V.mostrar(S.clases.get(id)?.audio), { errorTitle: 'No se pudo mostrar' }) },
  ], { align: 'end' });
}

/* ══ Menú de una clase ═══════════════════════════════════════════════════════ */

async function editarClase(id) {
  const c = S.clases.get(id);
  if (!c) return;
  const body = document.createElement('div');
  body.className = 'op-col';
  body.style.gap = '16px';
  body.innerHTML = `
    <div class="op-field"><label class="op-field__label">Nombre</label><input class="op-input" id="ed-nombre" spellcheck="false"></div>
    <div class="op-field"><label class="op-field__label">Grupo</label>
      <button class="op-select" id="ed-grupo" style="max-width:240px"><span class="op-select__value"></span>${Icons.svg('chevronDown')}</button>
      <span class="op-field__hint">El grupo decide qué vocabulario de correcciones se le aplica.</span></div>`;
  const nombre = body.querySelector('#ed-nombre');
  nombre.value = c.nombre;
  const grupo = selectorGrupo(body.querySelector('#ed-grupo'), c.grupo);
  const ok = await Modal.show({
    title: 'Editar', body, width: 440,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Guardar', value: true, variant: 'primary' }],
  });
  if (!ok) return;
  await attempt(() => V.editar(id, { nombre: nombre.value, grupo: grupo() }), { errorTitle: 'No se pudo guardar' });
}

async function quitarClase(id) {
  const c = S.clases.get(id);
  if (!c) return;
  // Rehaciéndose: no se borra nada, vuelve la que ya tenía. No hace falta preguntar.
  if (c.conTexto && c.estado !== 'lista') { await attempt(() => V.cancelar(id), { errorTitle: 'No se pudo cancelar' }); return; }
  const lista_ = c.estado === 'lista';
  const ok = await Modal.confirm({
    title: lista_ ? `¿Quitar «${c.nombre}» de la biblioteca?` : `¿Quitar «${c.nombre}» de la cola?`,
    sub: c.estado === 'corriendo' && c.motor === 'scribe' ? 'Se corta el pedido a ElevenLabs. Si el audio ya se subió, puede que lo cobren igual.' : lista_
      ? 'Se borra la transcripción guardada en Verba. El audio y lo que hayas exportado quedan donde están.'
      : c.estado === 'corriendo' ? 'Se corta la transcripción que está en curso. El audio queda donde está.' : 'El audio queda donde está.',
    confirmLabel: 'Quitar',
    danger: true,
  });
  if (!ok) return;
  await attempt(() => V.quitar(id), { errorTitle: 'No se pudo quitar' });
}

const MENUS = {
  lectura: menuLectura,
  clase: (id) => {
    const c = S.clases.get(id);
    if (!c) return [];
    const mostrar = { label: 'Mostrar el audio en la carpeta', icon: 'folder', onSelect: () => attempt(() => V.mostrar(c.audio), { errorTitle: 'No se pudo mostrar' }) };
    if (c.estado !== 'lista') {
      return [
        ...(c.estado === 'error' ? [{ label: 'Volver a intentar', icon: 'retry', onSelect: () => attempt(() => V.reintentar(id)) }] : []),
        { label: 'Editar…', icon: 'edit', onSelect: () => editarClase(id) },
        mostrar,
        { sep: true },
        c.conTexto
          ? { label: 'Volver a la transcripción anterior', icon: 'undo', onSelect: () => quitarClase(id) }
          : { label: c.estado === 'corriendo' ? 'Cortar y quitar' : 'Quitar de la cola', icon: 'trash', danger: true, onSelect: () => quitarClase(id) },
      ];
    }
    return [
      ...(Router.name === 'clase' ? [] : [{ label: 'Abrir', icon: 'external', onSelect: () => abrirClase(id) }]),
      { label: 'Editar…', icon: 'edit', onSelect: () => editarClase(id) },
      { label: 'Leer en voz alta', icon: 'voz', onSelect: () => attempt(async () => llevarAVoz(await V.texto(id, { voces: false }), c.nombre), { errorTitle: 'No se pudo leer' }) },
      mostrar,
      { sep: true },
      { label: 'Quitar de la biblioteca', icon: 'trash', danger: true, onSelect: () => quitarClase(id) },
    ];
  },
};

/* ══ Vista: Vocabularios ═════════════════════════════════════════════════════ */

function viewVocabularios() {
  const ms = Object.keys(S.vocab.grupos);
  paint(head({
    title: 'Vocabularios',
    sub: 'Un grupo junta los audios que comparten vocabulario: un tema, un podcast, un cliente.',
    actions: '<button class="op-btn op-btn--primary op-flashable" data-action="nuevo-grupo"><i data-icon="plus"></i> Nuevo grupo</button>',
  }) + (ms.length ? `
    <div class="op-scroll op-grow"><div class="vb-vocs">${ms.map((m) => {
    const d = S.vocab.grupos[m];
    const n = lista().filter((c) => c.grupo === m).length;
    return `<section class="vb-voc" data-grupo="${esc(m)}">
        <div class="vb-voc__head">
          <div class="op-grow" style="min-width:0"><div class="vb-voc__nombre op-truncate">${esc(m)}</div><div class="op-meta">${n ? plural(n, 'audio', 'audios') : 'Sin audios todavía'}</div></div>
          <button class="op-iconbtn op-iconbtn--sm" data-action="renombrar-grupo" data-arg="${esc(m)}" data-tip="Cambiar el nombre">${Icons.svg('edit')}</button>
          <button class="op-iconbtn op-iconbtn--sm" data-action="quitar-grupo" data-arg="${esc(m)}" data-tip="Quitar el grupo">${Icons.svg('trash')}</button>
        </div>
        <div class="op-field">
          <label class="vb-voc__rotulo">Términos</label>
          <textarea class="op-textarea" rows="3" spellcheck="false" data-terminos="${esc(m)}" placeholder="Nombres y palabras técnicas, separados por coma">${esc(d.terminos || '')}</textarea>
        </div>
        <div>
          <div class="vb-voc__rotulo" style="margin-bottom:6px">Correcciones</div>
          ${d.correcciones.length ? d.correcciones.map((c, i) => `<div class="vb-pareja">
            <span class="vb-pareja__de">${esc(c.de)}</span>${Icons.svg('arrowRight')}<span>${esc(c.a)}</span>
            <button class="op-iconbtn op-iconbtn--sm" data-action="voc-quitar" data-arg="${i}" data-tip="Sacar">${Icons.svg('close')}</button></div>`).join('')
        : '<p class="vb-vacio">Ninguna todavía. Se agregan acá o desde una transcripción abierta.</p>'}
          <div class="vb-nueva" style="margin-top:8px">
            <input class="op-input" spellcheck="false" placeholder="Lo que escribe" data-de aria-label="Lo que escribe el modelo">
            <input class="op-input" spellcheck="false" placeholder="Cómo va" data-a aria-label="Cómo va">
            <button class="op-iconbtn" data-action="voc-agregar" data-tip="Agregar">${Icons.svg('plus')}</button>
          </div>
        </div>
      </section>`;
  }).join('')}</div><div style="height:32px"></div></div>`
    : empty({ icon: 'book', title: 'No hay grupos', text: 'Creá uno para guardarle los términos y las correcciones que comparten sus audios.' })));

  // Los términos se guardan al salir del campo. El nodo muere con el pintado.
  viewEl().querySelectorAll('[data-terminos]').forEach((t) => t.addEventListener('blur', () => {
    const m = t.dataset.terminos;
    if (t.value === (S.vocab.grupos[m]?.terminos || '')) return;
    attempt(async () => { S.vocab = await V.guardarGrupo(m, { terminos: t.value }); }, { errorTitle: 'No se pudieron guardar los términos' });
  }));
}

async function vocCambiar(grupo, correcciones) {
  await attempt(async () => {
    S.vocab = await V.guardarGrupo(grupo, { correcciones });
    Router.refresh();
  }, { errorTitle: 'No se pudo guardar el vocabulario' });
}

async function nuevoGrupo() {
  const body = document.createElement('div');
  body.className = 'op-field';
  body.innerHTML = '<label class="op-field__label">Nombre</label><input class="op-input" spellcheck="false" placeholder="Reuniones de equipo">';
  const input = body.querySelector('input');
  const ok = await Modal.show({
    title: 'Nuevo grupo', body, width: 400,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Crear', value: true, variant: 'primary' }],
  });
  const nombre = input.value.trim();
  if (!ok || !nombre) return;
  if (S.vocab.grupos[nombre]) { Toast.show({ title: 'Ese grupo ya existe', text: nombre, icon: 'info' }); return; }
  await attempt(async () => {
    S.vocab = await V.guardarGrupo(nombre, {});
    updateChrome();
    if (Router.name === 'vocabularios') Router.refresh();
  }, { errorTitle: 'No se pudo crear el grupo' });
}

async function renombrarGrupo(m) {
  const body = document.createElement('div');
  body.className = 'op-field';
  body.innerHTML = '<label class="op-field__label">Nombre</label><input class="op-input" spellcheck="false">';
  const input = body.querySelector('input');
  input.value = m;
  const ok = await Modal.show({
    title: 'Cambiar el nombre del grupo', sub: 'Su vocabulario y sus audios lo siguen.', body, width: 400,
    actions: [{ label: 'Cancelar', value: null }, { label: 'Guardar', value: true, variant: 'primary' }],
  });
  const nombre = input.value.trim();
  if (!ok || !nombre || nombre === m) return;
  await attempt(async () => {
    S.vocab = await V.renombrarGrupo(m, nombre);
    updateChrome();
    Router.refresh();
  }, { errorTitle: 'No se pudo cambiar el nombre' });
}

async function quitarGrupo(m) {
  const n = lista().filter((c) => c.grupo === m).length;
  const ok = await Modal.confirm({
    title: `¿Quitar el grupo «${m}»?`,
    sub: `Se borran sus términos y sus correcciones.${n ? ` ${n === 1 ? 'Su audio queda' : `Sus ${n} audios quedan`} en la biblioteca, sin grupo.` : ''}`,
    confirmLabel: 'Quitar',
    danger: true,
  });
  if (!ok) return;
  await attempt(async () => {
    S.vocab = await V.quitarGrupo(m);
    updateChrome();
    Router.refresh();
  }, { errorTitle: 'No se pudo quitar' });
}

/* ══ Vista: Ajustes ══════════════════════════════════════════════════════════ */

const MODELOS = ['large-v3-turbo', 'large-v3', 'medium', 'small', 'base'];
const PARRAFOS = [{ seg: 30, nombre: 'Cortos, 30 s' }, { seg: 55, nombre: 'Medios, 55 s' }, { seg: 90, nombre: 'Largos, 90 s' }];

function viewAjustes() {
  const st = S.settings;
  paint(head({ title: 'Ajustes' }) + `
    <div class="op-scroll op-grow">
      <div style="max-width:620px">

        <div class="op-section">
          <div class="op-section__head"><span class="op-section__title">Whisper</span></div>
          <div class="op-card"><div class="op-card__body op-col" style="gap:18px">
            <div class="op-field">
              <label class="op-field__label">Modelo</label>
              <button class="op-select" id="set-modelo" style="max-width:240px"><span class="op-select__value">${esc(st.modelo)}</span><i data-icon="chevronDown"></i></button>
              <span class="op-field__hint">Vale desde el próximo audio. Uno que no esté bajado, Whisper lo descarga la primera vez que se usa.</span>
            </div>
            <div class="op-field">
              <label class="op-field__label">Idioma</label>
              <div class="op-segmented" id="set-idioma" style="max-width:280px">
                <button class="op-segmented__opt${st.idioma !== 'auto' ? ' is-active' : ''}" data-value="es">Español</button>
                <button class="op-segmented__opt${st.idioma === 'auto' ? ' is-active' : ''}" data-value="auto">Que lo detecte</button>
              </div>
            </div>
            <div class="op-field">
              <label class="op-field__label">Dispositivo</label>
              <div class="op-segmented" id="set-dispositivo" style="max-width:280px">
                <button class="op-segmented__opt${st.dispositivo !== 'cpu' ? ' is-active' : ''}" data-value="auto">Automático</button>
                <button class="op-segmented__opt${st.dispositivo === 'cpu' ? ' is-active' : ''}" data-value="cpu">Solo CPU</button>
              </div>
              <span class="op-field__hint">Automático usa la placa de video si hay una y, si no, la CPU. En CPU tarda varias veces más: conviene un modelo más chico, como small. Vale desde el próximo audio.</span>
            </div>
            <div class="op-field">
              <label class="op-field__label">Python</label>
              <input class="op-input op-input--mono" id="set-python" spellcheck="false" value="${esc(st.python || 'python')}">
              <span class="op-field__hint">El Python que tiene instalado openai-whisper y torch. Vale desde la próxima vez que arranque el motor.</span>
            </div>
            <div class="op-kv">
              <span class="op-kv__k">Corre en</span><span class="op-kv__v">${esc(S.motor.dispositivo === 'cpu' ? 'CPU' : S.motor.gpu || 'Se sabe cuando arranca el motor')}</span>
            </div>
          </div></div>
        </div>

        ${ajustesVoz()}

        <div class="op-section">
          <div class="op-section__head"><span class="op-section__title">Lectura</span></div>
          <div class="op-card"><div class="op-card__body">
            <div class="op-field">
              <label class="op-field__label">Párrafos</label>
              <div class="op-segmented" id="set-parrafo" style="max-width:360px">
                ${PARRAFOS.map((p) => `<button class="op-segmented__opt${(st.parrafo || 55) === p.seg ? ' is-active' : ''}" data-value="${p.seg}">${p.nombre}</button>`).join('')}
              </div>
              <span class="op-field__hint">Cada cuánto corta el texto, en la lectura y en lo que se exporta. Espera al final de una oración, salvo que el texto venga sin puntos.</span>
            </div>
          </div></div>
        </div>

        <div class="op-section">
          <div class="op-section__head"><span class="op-section__title">Ventana</span></div>
          <div class="op-card"><div class="op-card__body">
            <div class="op-field">
              <label class="op-row" style="gap:10px"><button class="op-switch${st.cerrarAlTray !== false ? ' is-on' : ''}" id="set-tray"></button> <span class="op-label">Al cerrar, seguir en la bandeja</span></label>
              <span class="op-field__hint">La X esconde la ventana y la cola sigue transcribiendo; cuando un audio termina, avisa Windows. Para salir del todo: clic derecho en el ícono de la bandeja, «Salir».</span>
            </div>
          </div></div>
        </div>

        <div class="op-section">
          <div class="op-section__head"><span class="op-section__title">Datos</span></div>
          <div class="op-card"><div class="op-card__body">
            <div class="op-kv">
              <span class="op-kv__k">Carpeta</span>
              <span class="op-kv__v op-mono op-copyable" data-copy="${esc(S.info?.dataDir || '')}">${esc(S.info?.dataDir || '')}</span>
              <span class="op-kv__k">Transcripciones</span><span class="op-kv__v op-num">${S.clases.size}</span>
            </div>
            <p class="op-meta" style="margin-top:14px;line-height:1.65">
              Cada transcripción es un JSON con el texto tal como salió del modelo. Los audios no se copian:
              Verba guarda la ruta y los lee de donde están. Las lecturas en voz alta sí guardan su audio acá.
            </p>
          </div></div>
        </div>

        <div class="op-section">
          <div class="op-section__head"><span class="op-section__title">Acerca de</span></div>
          <div class="op-card"><div class="op-card__body">
            <div class="op-kv">
              <span class="op-kv__k">App</span><span class="op-kv__v">${esc(S.info?.name || '')} ${esc(S.info?.version || '')}</span>
              <span class="op-kv__k">Electron</span><span class="op-kv__v op-mono">${esc(S.info?.electron || '')}</span>
            </div>
            <div class="op-row" style="gap:12px;margin-top:16px;flex-wrap:wrap">
              <button class="op-btn op-btn--secondary op-flashable" id="upd-boton" style="min-width:196px;justify-content:center"></button>
              <span class="op-meta op-grow" id="upd-texto" style="min-width:200px"></span>
            </div>
          </div></div>
        </div>

      </div>
      <div style="height:32px"></div>
    </div>`);

  // Las actualizaciones: el estado cambia solo (se baja en segundo plano).
  const pintarUpdate = () => {
    const b = document.querySelector('#view #upd-boton'), t = document.querySelector('#view #upd-texto');
    if (!b || !t) return;
    const u = vistaUpdate();
    if (b.textContent !== u.boton) b.textContent = u.boton;
    b.disabled = u.apagado;
    if (t.textContent !== u.texto) t.textContent = u.texto;
  };
  pintarUpdate();
  Router.onLeave(onUpdate(pintarUpdate));
  document.getElementById('upd-boton').addEventListener('click', accionUpdate);

  const modelo = document.getElementById('set-modelo');
  modelo.addEventListener('click', (e) => {
    e.stopPropagation();
    Menu.show(modelo, MODELOS.map((m) => ({
      label: m, selected: S.settings.modelo === m,
      onSelect: () => { swapText(modelo.querySelector('.op-select__value'), m, { relevo: true }); persist({ modelo: m }); },
    })));
  });
  cablearAjustesVoz();
  bindSwitcher(document.getElementById('set-idioma'), (value) => persist({ idioma: value }));
  bindSwitcher(document.getElementById('set-parrafo'), (value) => persist({ parrafo: Number(value) }));
  bindSwitcher(document.getElementById('set-dispositivo'), (value) => persist({ dispositivo: value }));
  bindToggle(document.getElementById('set-tray'), (on) => persist({ cerrarAlTray: on }));
  const py = document.getElementById('set-python');
  py.addEventListener('blur', () => { const v = py.value.trim() || 'python'; if (v !== S.settings.python) persist({ python: v }); });
}

function viewPiezas() {
  paint(head({ title: 'Piezas', sub: 'Todos los primitivos de Opal, vivos' }) + designHTML());
  wireDesign(viewEl());
}

/* ══ La ventana ══════════════════════════════════════════════════════════════ */

/* Verba es solo la variante oscura de Opal: ventana opaca, vidrio en las hojas.
   Un `vidrio` guardado de cuando existía la opción se ignora. */
function aplicarVentana() {
  api?.win?.setAcrilico?.(false);
  Shell.set({ vidrio: 'tarjeta' });
}

async function persist(patch) {
  S.settings = { ...S.settings, ...patch };
  const saved = await attempt(() => api.settings.save(patch), { errorTitle: 'No se pudieron guardar los ajustes' });
  if (saved) S.settings = saved;
  updateChrome();
}

/* ══ Router ══════════════════════════════════════════════════════════════════ */

Router.define({
  cola: { view: viewCola },
  biblioteca: { view: viewBiblioteca },
  clase: { view: viewClase, nav: 'biblioteca' },
  voz: { view: viewVoz },
  lectura: { view: viewLectura, nav: 'voz' },
  vocabularios: { view: viewVocabularios },
  ajustes: { view: viewAjustes },
  piezas: { view: viewPiezas },
}, document.getElementById('view'));

/* ══ Shell ═══════════════════════════════════════════════════════════════════ */

function wireShell() {
  const w = api?.win;
  document.getElementById('win-min')?.addEventListener('click', () => w?.minimize());
  document.getElementById('win-close')?.addEventListener('click', () => w?.close());
  const maxBtn = document.getElementById('win-max');
  maxBtn?.addEventListener('click', () => w?.toggleMaximize());
  w?.onMaximized((isMax) => {
    maxBtn.classList.toggle('is-b', isMax);
    maxBtn.setAttribute('aria-label', isMax ? 'Restaurar' : 'Maximizar');
  });

  document.getElementById('btn-agregar')?.addEventListener('click', () => agregar());

  /* Delegación global: las vistas se repintan enteras y el panel se releva,
     así que el cableado se hace una sola vez acá y sobrevive a todo. */
  document.addEventListener('click', (e) => {
    const nav = e.target.closest('.op-navitem:not([data-action])');
    if (nav) { nav.dataset.grupo ? Router.go('biblioteca', nav.dataset.grupo) : Router.go(nav.dataset.view); return; }

    const goto = e.target.closest('[data-goto]');
    if (goto) { Router.go(goto.dataset.goto, goto.dataset.param || null); return; }

    const cp = e.target.closest('[data-copy]');
    if (cp) { copy(cp.dataset.copy); return; }

    const trigger = e.target.closest('[data-menu]');
    if (trigger) {
      e.stopPropagation();
      const items = MENUS[trigger.dataset.menu]?.(trigger.dataset.menuArg) || [];
      if (items.length) Menu.show(trigger, items, { align: 'end' });
      return;
    }

    const exp = e.target.closest('#btn-exportar');
    if (exp) { e.stopPropagation(); menuExportar(exp, Router.param); return; }

    const seg = e.target.closest('[data-seg]');
    if (seg) { Player.ir(Number(seg.dataset.seg), true); return; }

    const act = e.target.closest('[data-action]');
    if (act) {
      const a = act.dataset.action, arg = act.dataset.arg;
      if (a === 'agregar') agregar();
      if (a === 'reintentar') attempt(() => V.reintentar(arg), { errorTitle: 'No se pudo mandar a la cola' });
      if (a === 'cancelar') quitarClase(arg);
      if (a === 'voz-abrir-texto') abrirTexto();
      if (a === 'voz-guardar') guardarAudio(arg);
      if (a === 'rehacer') rehacer();
      if (a === 'agregar-corr') agregarCorreccion();
      if (a === 'quitar-corr') {
        const m = S.abierta?.clase.grupo;
        guardarCorrecciones((S.vocab.grupos[m]?.correcciones || []).filter((_, i) => i !== Number(arg)));
      }
      if (a === 'terminos-a-grupo') {
        const m = S.abierta?.clase.grupo, campo = document.querySelector('#panel #pn-terminos');
        if (m && campo) attempt(async () => {
          S.vocab = await V.guardarGrupo(m, { terminos: campo.value });
          Toast.show({ title: `Términos de ${m} guardados`, text: plural(contarTerminos(campo.value), 'término', 'términos'), icon: 'check' });
        }, { errorTitle: 'No se pudieron guardar los términos' });
      }
      if (a === 'nuevo-grupo') nuevoGrupo();
      if (a === 'quitar-grupo') quitarGrupo(arg);
      if (a === 'renombrar-grupo') renombrarGrupo(arg);
      if (a === 'voc-quitar' || a === 'voc-agregar') {
        const caja = act.closest('[data-grupo]'), m = caja?.dataset.grupo;
        const actuales = S.vocab.grupos[m]?.correcciones || [];
        if (a === 'voc-quitar') vocCambiar(m, actuales.filter((_, i) => i !== Number(arg)));
        else {
          const de = caja.querySelector('[data-de]'), ha = caja.querySelector('[data-a]');
          const d = de.value.trim(), h = ha.value.trim();
          if (!d || !h) { (d ? ha : de).focus(); return; }
          vocCambiar(m, [...actuales.filter((c) => c.de.toLowerCase() !== d.toLowerCase()), { de: d, a: h }]);
        }
      }
      return;
    }

    const voz = e.target.closest('[data-voz]');
    if (voz) { nombrarVoz(Number(voz.dataset.voz)); return; }

    const lec = e.target.closest('[data-lectura]');
    if (lec) { abrirLectura(lec.dataset.lectura); return; }

    const fila = e.target.closest('[data-abrir]');
    if (fila) { abrirClase(fila.dataset.abrir); return; }

    // Un click en un párrafo lleva el audio ahí, salvo que se esté seleccionando texto.
    const par = e.target.closest('#view #texto .vb-par');
    if (par && !String(getSelection()).trim()) Player.ir(Number(par.dataset.t));
  });

  // Pasar por una corrección del panel señala dónde cae en el texto.
  const panel = document.getElementById('panel');
  const luz = (fx, on) => document.querySelectorAll(`#view .vb-fx[data-fx="${fx}"]`).forEach((el) => el.classList.toggle('is-luz', on));
  panel.addEventListener('mouseover', (e) => { const c = e.target.closest('.vb-corr'); if (c) luz(c.dataset.fx, true); });
  panel.addEventListener('mouseout', (e) => { const c = e.target.closest('.vb-corr'); if (c && !c.contains(e.relatedTarget)) luz(c.dataset.fx, false); });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('#pn-de, #pn-a')) { e.preventDefault(); agregarCorreccion(); }
  });

  document.addEventListener('keydown', (e) => {
    const enCampo = e.target.closest?.('input, textarea, [contenteditable]');
    // Enter y Espacio sobre una fila: la lista tiene que ser usable sin mouse.
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-abrir]')) { e.preventDefault(); abrirClase(e.target.dataset.abrir); return; }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('[data-lectura]')) { e.preventDefault(); abrirLectura(e.target.dataset.lectura); return; }
    if (e.key === 'Enter' && e.target.matches?.('.vb-voc [data-de], .vb-voc [data-a]')) {
      e.preventDefault();
      e.target.closest('.vb-voc').querySelector('[data-action="voc-agregar"]').click();
      return;
    }
    // Ctrl+F: al buscador de la lectura.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f' && Router.name === 'clase' && !document.querySelector('#op-layer .op-modal')) {
      e.preventDefault();
      Busca.enfocar();
      return;
    }
    // Espacio reproduce o pausa mientras se lee una clase o una lectura.
    if (e.key === ' ' && (Router.name === 'clase' || Router.name === 'lectura') && !enCampo && !e.target.closest?.('button') && !document.querySelector('#op-layer .op-modal') && !Menu.isOpen) {
      e.preventDefault();
      Player.alternar();
    }
  });

  /* Soltar audios sobre la ventana, en cualquier vista. La zona de la Cola se
     enciende mientras hay algo arriba. */
  let encima = 0;
  const zona = () => document.querySelector('#view #drop');
  const conArchivos = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', (e) => { if (!conArchivos(e)) return; encima++; zona()?.classList.add('is-sobre'); });
  addEventListener('dragleave', (e) => { if (!conArchivos(e)) return; encima = Math.max(0, encima - 1); if (!encima) zona()?.classList.remove('is-sobre'); });
  addEventListener('dragover', (e) => { if (conArchivos(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  addEventListener('drop', (e) => {
    if (!conArchivos(e)) return;
    e.preventDefault();
    encima = 0;
    zona()?.classList.remove('is-sobre');
    alSoltar(e.dataTransfer.files);
  });
}

/** Todo lo que vive fuera de la vista: el rail, la statusbar, el contexto. */
let firmaGrupos = '';
function updateChrome() {
  contador(document.getElementById('n-cola'), pendientes().filter((c) => c.estado !== 'error').length);
  contador(document.getElementById('n-biblioteca'), listas().length);
  contador(document.getElementById('n-voz'), lecturasListas());

  // los grupos del rail: se rehacen solo si cambió la lista o un número
  const ms = grupos().map((m) => [m, listas(m).length]);
  const firma = JSON.stringify(ms);
  const caja = document.getElementById('rail-grupos');
  if (firma !== firmaGrupos) {
    firmaGrupos = firma;
    caja.innerHTML = ms.map(([m, n]) => `<button class="op-navitem" data-grupo="${esc(m)}">
      <span class="vb-grupo__punto"></span><span class="op-truncate">${esc(m)}</span><span class="op-navitem__count">${n || ''}</span></button>`).join('');
  }
  const filtro = Router.name === 'biblioteca' ? Router.param : null;
  caja.querySelectorAll('.op-navitem').forEach((b) => b.classList.toggle('is-active', b.dataset.grupo === filtro));
  if (filtro) document.getElementById('nav-biblioteca').classList.remove('is-active');

  // la statusbar
  const m = S.motor, c = m.corriendo ? S.clases.get(m.corriendo) : null;
  const quedan = pendientes().filter((x) => x.estado === 'cola').length;
  const cola = quedan ? ` · ${quedan === 1 ? 'queda 1' : `quedan ${quedan}`} en la cola` : '';
  const voz = !m.corriendo && Z.estado.corriendo;   // si no hay audios corriendo, lo que se está leyendo
  const texto = voz ? fraseVoz() : {
    espera: 'Esperando que termine la lectura',
    subiendo: `Subiendo ${c?.nombre || ''} a ElevenLabs${cola}`,
    nube: `Scribe transcribe ${c?.nombre || ''}${cola}`,
    apagado: 'Motor apagado',
    ocioso: 'Motor en espera',
    arrancando: 'Iniciando el motor',
    cargando: `Cargando ${m.modelo || 'el modelo'}`,
    transcribiendo: `Transcribiendo ${c?.nombre || ''}${cola}`,
  }[m.fase] || '';
  const vivo = !!(m.corriendo || voz);
  swap(document.getElementById('stat-motor'), `${mark(vivo ? 'running' : 'idle')}<span>${esc(texto)}</span>`, { relevo: true });
  swapText(document.getElementById('stat-equipo'), c?.motor === 'scribe' ? 'Scribe · ElevenLabs' : [m.modelo || S.settings.modelo, m.dispositivo === 'cpu' ? 'CPU' : m.gpu || ''].filter(Boolean).join(' · '));

  const ctx = document.getElementById('titlebar-context');
  const abierta = Router.name === 'clase' ? S.clases.get(Router.param) : null;
  ctx.innerHTML = abierta ? `${Icons.svg('onda', 'op-icon--sm')}<span>${esc(abierta.nombre)}</span>` : '';
}

/** El panel y el reproductor acompañan a la vista: solo con una clase lista abierta. */
function alNavegar() {
  const leyendo = Router.name === 'clase' && S.abierta?.clase.estado === 'lista';
  const escuchando = Router.name === 'lectura' && Z.abierta?.hayAudio && Z.abierta.clase.id === Router.param;
  if (!leyendo) { Shell.set({ panel: false, composer: escuchando }); Busca.soltar(); if (!escuchando) Player.soltar(); }
  pintarPanel();
  updateChrome();
}

function syncWindowColor() {
  const hex = colorToken('--op-bg');
  if (hex) api?.win?.setBackground(hex);
}

/* Un archivo de datos ilegible se aparta (store.cjs) y la app arranca sin él.
   Sin este aviso, para la persona sus datos simplemente desaparecieron. */
async function tellAsides() {
  const list = await api.asides().catch(() => []);
  if (!list.length) return;
  const files = [...new Set(list.map((a) => a.file))];
  Toast.show({
    tone: 'error',
    duration: 0,
    title: files.length === 1 ? `${files[0]} estaba dañado` : `${files.join(', ')} estaban dañados`,
    text: `${files.length === 1 ? 'Quedó' : 'Quedaron'} aparte en la carpeta de datos, con «.corrupto-» en el nombre, y la app arrancó sin ${files.length === 1 ? 'él' : 'ellos'}.`,
  });
}

/* ══ Arranque ════════════════════════════════════════════════════════════════ */

/* El splash se va recién cuando ya hay algo pintado debajo: el doble rAF
   garantiza que el navegador aplicó los estilos de la vista antes del fade.
   También cuando el arranque FALLA: es opaco y tapaba el error, así que la app
   parecía colgada en su marca. */
function retirarSplash() {
  raf2(() => {
    const splash = document.getElementById('boot-splash');
    if (!splash) return;
    splash.style.opacity = '0';
    splash.addEventListener('transitionend', () => splash.remove(), { once: true });
    setTimeout(() => splash.remove(), 600);
  });
}

async function boot() {
  Icons.mount(document);
  Tooltip.init();
  FieldMenu.init();
  initClickFlash();
  initScrollFades();
  Shell.init();
  wireShell();
  syncWindowColor();

  iniciarVoz({ S, Player, persist, reloj, lapso, updateChrome });
  try {
    await loadAll();
  } catch (err) {
    paint(empty({ icon: 'alert', title: 'No se pudo iniciar', text: err.message }));
    console.error(err);
    retirarSplash();
    return;
  }

  if (S.info.dev) document.getElementById('nav-piezas').hidden = false;
  Player.init();
  aplicarVentana(S.settings);
  V.onEvento(alEvento);
  iniciarActualizaciones({ transcribiendo: () => !!(S.motor.corriendo || Z.estado.corriendo) });
  Router.onChange(alNavegar);
  // Con algo en la cola se abre ahí; si no, en la biblioteca.
  Router.go(pendientes().length || !listas().length ? 'cola' : 'biblioteca');
  tellAsides();

  retirarSplash();
}

boot();
