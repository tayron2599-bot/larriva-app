'use strict';
const API_URL = 'https://script.google.com/macros/s/AKfycbzPdmUKqHwGGay-LaFZ75dAC8V-bYggmCU775p2VS13oJJpBZoA0ytfDU8tWdLs9Aaaaw/exec';

// ---------- Almacenamiento en el celular (IndexedDB) ----------
const db = new Promise((ok, mal) => {
  const r = indexedDB.open('larriva', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => mal(r.error);
});
async function kv(modo, accion) {
  const base = await db;
  return new Promise((ok, mal) => {
    const t = base.transaction('kv', modo);
    const r = accion(t.objectStore('kv'));
    t.oncomplete = () => ok(r.result);
    t.onerror = t.onabort = () => mal(t.error);
  });
}
const leer = k => kv('readonly', s => s.get(k));
const poner = (k, v) => kv('readwrite', s => s.put(v, k));

let sesion = null, datos = null, pendientes = {}, ocupado = false, pantalla = ['inicio'];
const guardarPendientes = () => poner('pend:' + sesion.usuario, pendientes)
  .catch(() => avisar('No se pudo guardar en el celular. Revise el espacio disponible.'));

// ---------- Utilidades ----------
const $ = s => document.querySelector(s);
const esc = t => String(t ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const bonito = t => String(t).replace(/_/g, ' ');
const claveCurso = c => [c.nivel, c.grado, c.jornada].join('|');
const claveForm = c => ['N', claveCurso(c), c.asignatura, c.trimestre].join('|');
let reloj;
function avisar(t) {
  const a = $('#aviso'); a.textContent = t; a.hidden = false;
  clearTimeout(reloj); reloj = setTimeout(() => a.hidden = true, 5000);
}
async function api(cuerpo) {
  const control = new AbortController();
  const limite = setTimeout(() => control.abort(), 120000);
  try {
    const r = await fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(cuerpo), signal: control.signal });
    const j = await r.json();
    if (!j.ok) { const e = new Error(j.error || 'Error del servidor'); e.sesionInvalida = j.sesionInvalida; throw e; }
    return j;
  } catch (e) {
    if (e.name === 'AbortError' || e.name === 'TypeError' || e.name === 'SyntaxError') throw new Error('No se pudo conectar con el servidor. Sus cambios siguen guardados en el celular.');
    throw e;
  } finally { clearTimeout(limite); }
}
// Mientras hay una tarea en curso se bloquea la edición.
async function tarea(fn) {
  if (ocupado) return;
  ocupado = true; $('#vista').inert = true; $('#atras').disabled = true; avisar('Procesando… espere.');
  try { $('#aviso').hidden = false; await fn(); }
  catch (e) {
    if (e.sesionInvalida && sesion) { sesion.token = null; await poner('sesion', sesion); pantalla = ['inicio']; }
    avisar(e.message);
  } finally { ocupado = false; $('#vista').inert = false; $('#atras').disabled = false; pintar(); }
}

// ---------- Ingreso, descarga y sincronización ----------
async function ingresar(usuario, clave) {
  const r = await api({ accion: 'login', usuario, clave, dispositivo: navigator.userAgent });
  sesion = { token: r.token, usuario: r.usuario, nombre: r.nombre, rol: r.rol };
  await poner('sesion', sesion);
  datos = await leer('datos:' + sesion.usuario) || null;
  pendientes = await leer('pend:' + sesion.usuario) || {};
  await descargar();
}
async function descargar(filtro = datos?.filtro) {
  const r = await api({ accion: 'descargar', token: sesion.token, filtro });
  r.filtro = filtro;
  datos = r;
  await poner('datos:' + sesion.usuario, datos);
  avisar(r.soloContexto ? 'Elija los cursos y materias que desea descargar.' : 'Datos descargados.');
}
function contarPendientes() {
  return Object.values(pendientes).reduce((n, p) => n + Object.keys(p.filas).length, 0);
}
async function sincronizar(forzarId) {
  const ids = forzarId ? [forzarId] : Object.keys(pendientes).filter(id => !pendientes[id].conflictos);
  if (!ids.length) { await descargar(); return; }
  const cambios = ids.map(id => {
    const p = pendientes[id];
    if (p.tipo === 'asistencia') return { id, tipo: p.tipo, curso: p.curso, fecha: p.fecha, cambios: Object.entries(p.filas).map(([estudiante, estado]) => ({ estudiante, estado })) };
    const nombres = forzarId ? p.conflictos.map(c => c.estudiante) : Object.keys(p.filas);
    return { id, tipo: p.tipo, curso: p.curso, forzar: !!forzarId, filas: nombres.map(estudiante => ({ estudiante, ...p.filas[estudiante] })) };
  });
  const r = await api({ accion: 'sincronizar', token: sesion.token, cambios });
  let fallos = 0;
  r.resultados.forEach(res => {
    const p = pendientes[res.id];
    if (!p) return;
    delete p.error;
    if (res.estado === 'error') { p.error = res.mensaje; fallos++; return; }
    if (p.tipo === 'asistencia') {
      datos.asistencia ||= {};
      const dias = datos.asistencia[claveCurso(p.curso)] ||= {};
      Object.assign(dias[p.fecha] ||= {}, p.filas);
      delete pendientes[res.id]; return;
    }
    const form = datos.formularios.find(f => claveForm(f.curso) === res.id);
    res.guardados.forEach(g => {
      const fila = form?.filas.find(f => f.estudiante === g.estudiante);
      if (fila) { Object.assign(fila.valores, p.filas[g.estudiante].valores); fila.calculados = g.calculados; fila.ultimaModificacion = res.ultimaModificacion; }
      delete p.filas[g.estudiante];
    });
    if (res.conflictos.length) { p.conflictos = res.conflictos; fallos++; } else delete p.conflictos;
    if (!Object.keys(p.filas).length) delete pendientes[res.id];
  });
  await poner('datos:' + sesion.usuario, datos);
  await guardarPendientes();
  if (fallos || Object.keys(pendientes).length) avisar('Hay cambios por revisar en la pantalla principal.');
  else { await descargar(); avisar('Todo sincronizado.'); }
}
async function usarServidor(id) {
  await descargar();
  const p = pendientes[id];
  p.conflictos.forEach(c => delete p.filas[c.estudiante]);
  delete p.conflictos;
  if (!Object.keys(p.filas).length) delete pendientes[id];
  await guardarPendientes();
}

// ---------- Pantallas ----------
function ir(...p) { pantalla = p; pintar(); scrollTo(0, 0); }
function opciones(lista, actual) {
  return lista.map(([v, t]) => `<option value="${esc(v)}"${v === actual ? ' selected' : ''}>${esc(t)}</option>`).join('');
}
function pintar() {
  const v = $('#vista');
  $('#atras').hidden = pantalla[0] === 'inicio';
  $('#titulo').textContent = { inicio: 'Larriva Docentes', notas: 'Notas', asistencia: 'Asistencia' }[pantalla[0]];
  if (!sesion?.token) return pintarIngreso(v);
  if (!datos) { v.innerHTML = '<div class="card">Aún no hay datos en este celular.</div><button id="bajar">Descargar datos</button><button class="sec" id="salir">Cerrar sesión</button>'; $('#bajar').onclick = () => tarea(() => descargar()); $('#salir').onclick = salir; return; }
  if (datos.soloContexto) return pintarFiltro(v);
  ({ inicio: pintarInicio, notas: pintarNotas, asistencia: pintarAsistencia })[pantalla[0]](v);
}
function pintarIngreso(v) {
  v.innerHTML = `<form class="card"><label>Usuario<input name="u" autocomplete="username" autocapitalize="none" required></label>
    <label>Clave<input name="c" type="password" autocomplete="current-password" required></label><button>Ingresar</button></form>`;
  v.querySelector('form').onsubmit = e => { e.preventDefault(); const f = e.target; tarea(() => ingresar(f.u.value.trim(), f.c.value)); };
}
function pintarFiltro(v) {
  const marca = (n, val, t) => `<label class="check"><input type="checkbox" name="${n}" value="${esc(val)}">${esc(t)}</label>`;
  v.innerHTML = `<form><div class="card"><h3>Cursos</h3>${datos.contexto.cursos.map(c => marca('c', claveCurso(c), c.etiqueta)).join('')}</div>
    <div class="card"><h3>Materias</h3>${datos.contexto.materias.map(m => marca('m', m, m)).join('')}</div><button>Descargar selección</button></form>
    <button class="sec" id="salir">Cerrar sesión</button>`;
  v.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const sel = n => [...v.querySelectorAll(`[name=${n}]:checked`)].map(x => x.value);
    const filtro = { cursos: sel('c'), materias: sel('m') };
    if (!filtro.cursos.length || !filtro.materias.length) return avisar('Marque al menos un curso y una materia.');
    tarea(() => descargar(filtro));
  };
  $('#salir').onclick = salir;
}
const resumen = o => Object.entries(o).filter(([, x]) => x !== '').map(([k, x]) => `${bonito(k)}: ${x}`).join(', ') || 'sin notas';
const hoyLocal = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil' }).format(new Date());
function pintarInicio(v) {
  const lista = datos.contexto.cursos.filter(c => datos.estudiantesPorCurso[claveCurso(c)]).map(c => [claveCurso(c), c.etiqueta]);
  const problemas = Object.entries(pendientes).filter(([, p]) => p.error || p.conflictos).map(([id, p]) => `
    <div class="card pend" data-id="${esc(id)}"><h3>${esc(p.curso.grado)} · ${esc(p.curso.asignatura || p.fecha)} ${esc(bonito(p.curso.trimestre || ''))}</h3>
    ${p.error ? `<p class="error">${esc(p.error)}</p>` : ''}
    ${p.conflictos ? p.conflictos.map(c => `<p><b>${esc(c.estudiante)}</b>: modificado en el servidor por ${esc(c.modificadoPor)}.<br><small>Servidor: ${esc(resumen(c.valoresServidor))}<br>Celular (cambios): ${esc(resumen(p.filas[c.estudiante]?.valores || {}))}</small></p>`).join('') +
      '<button data-a="mia">Guardar la del celular</button><button class="sec" data-a="servidor">Quedarme con la del servidor</button>' : '<button class="sec" data-a="descartar">Descartar estos cambios</button>'}</div>`).join('');
  v.innerHTML = `<div class="card"><b>${esc(sesion.nombre)}</b><br>Cambios por subir: <b>${contarPendientes()}</b></div>
    <button id="sync">Sincronizar</button>${problemas}
    <div class="card"><label>Curso<select id="curso">${opciones(lista)}</select></label>
    <label>Materia<select id="materia">${opciones(datos.contexto.materias.map(m => [m, m]))}</select></label>
    <label>Trimestre<select id="tri">${opciones(datos.trimestres.map(t => [t, bonito(t)]))}</select></label>
    <div class="fila2"><button id="bn">Notas</button><button id="ba">Asistencia</button></div></div>
    ${datos.filtro ? '<button class="sec" id="otro">Elegir otros cursos</button>' : ''}<button class="sec" id="salir">Cerrar sesión</button>`;
  $('#sync').onclick = () => tarea(() => sincronizar());
  v.querySelectorAll('[data-a]').forEach(b => b.onclick = () => {
    const id = b.closest('[data-id]').dataset.id, a = b.dataset.a;
    if (a === 'mia') tarea(() => sincronizar(id));
    else if (a === 'servidor') tarea(() => usarServidor(id));
    else if (confirm('¿Borrar estos cambios del celular?')) { delete pendientes[id]; guardarPendientes(); pintar(); }
  });
  $('#bn').onclick = () => {
    const id = ['N', $('#curso').value, $('#materia').value, $('#tri').value].join('|');
    if (datos.formularios.some(f => claveForm(f.curso) === id)) ir('notas', id); else avisar('No hay datos para esa selección.');
  };
  $('#ba').onclick = () => $('#curso').value ? ir('asistencia', $('#curso').value, hoyLocal()) : avisar('No hay cursos.');
  if ($('#otro')) $('#otro').onclick = () => {
    if (contarPendientes()) return avisar('Primero sincronice los cambios pendientes.');
    tarea(() => { datos.filtro = undefined; return descargar(); });
  };
  $('#salir').onclick = salir;
}
async function salir() {
  if (contarPendientes() && !confirm('Tiene cambios sin subir. Quedarán en este celular hasta que vuelva a ingresar. ¿Salir?')) return;
  api({ accion: 'cerrar', token: sesion.token }).catch(() => {});
  await poner('sesion', null);
  sesion = null; datos = null; pendientes = {}; ir('inicio');
}
const textoCalc = c => Object.entries(c || {}).filter(([, x]) => x !== '' && x !== null && typeof x !== 'object').map(([k, x]) => `${bonito(k)}: ${x}`).join(' · ');
function pintarNotas(v) {
  const id = pantalla[1], form = datos.formularios.find(f => claveForm(f.curso) === id);
  if (!form) return ir('inicio');
  v.innerHTML = `<p><b>${esc(form.curso.grado)} · ${esc(form.curso.asignatura)}</b><br>${esc(bonito(form.curso.trimestre))} · Se guarda en el celular</p>
    <input id="buscar" placeholder="Buscar estudiante">` + form.filas.map((f, i) => {
    const cambio = pendientes[id]?.filas[f.estudiante];
    const val = { ...f.valores, ...cambio?.valores };
    return `<div class="card${cambio ? ' pend' : ''}" data-i="${i}"><h3>${esc(f.numero)}. ${esc(f.estudiante)}</h3><div class="notas">${datos.camposEditables.map(c => {
      const x = val[c] ?? '';
      const texto = (datos.camposFormativos || []).includes(c) ? false : x !== '' && isNaN(Number(String(x).replace(',', '.')));
      return `<label>${esc(bonito(c))}<input data-c="${esc(c)}" value="${esc(x)}" inputmode="decimal"${texto ? ' readonly' : ''}></label>`;
    }).join('')}</div><div class="calc">${cambio ? 'Cálculos pendientes de sincronizar' : esc(textoCalc(f.calculados))}</div></div>`;
  }).join('');
  $('#buscar').oninput = e => v.querySelectorAll('[data-i]').forEach(d => d.hidden = !form.filas[d.dataset.i].estudiante.toLowerCase().includes(e.target.value.toLowerCase()));
  v.querySelectorAll('input[data-c]:not([readonly])').forEach(inp => inp.oninput = () => {
    const card = inp.closest('[data-i]'), f = form.filas[card.dataset.i], campo = inp.dataset.c;
    const texto = inp.value.trim().replace(',', '.');
    const n = texto === '' ? '' : Number(texto);
    const mal = n !== '' && !(n >= 0 && n <= 10);
    inp.style.outline = mal ? '2px solid #a31515' : '';
    if (mal) return avisar('La nota debe estar entre 0 y 10. Este valor no se guardó.');
    const q = pendientes[id] ||= { tipo: 'insumos', curso: form.curso, filas: {} };
    delete q.error;
    (q.filas[f.estudiante] ||= { base: f.ultimaModificacion, valores: {} }).valores[campo] = n;
    card.classList.add('pend'); card.querySelector('.calc').textContent = 'Cálculos pendientes de sincronizar';
    guardarPendientes();
  });
}
function pintarAsistencia(v) {
  const [, curso, fecha] = pantalla;
  const [nivel, grado, jornada] = curso.split('|');
  const id = ['A', curso, fecha].join('|');
  const estados = datos.estadosAsistencia.map(e => typeof e === 'object'
    ? [e.codigo ?? e.valor ?? e.estado ?? e.id ?? e.nombre, e.etiqueta ?? e.nombre ?? e.texto ?? e.codigo ?? e.valor ?? e.estado]
    : [e, bonito(e)]);
  const guardado = datos.asistencia?.[curso]?.[fecha] || {};
  const nombres = datos.estudiantesPorCurso[curso] || [];
  v.innerHTML = `<p><b>${esc(grado)} · ${esc(jornada)}</b></p><label>Fecha<input type="date" id="fecha" value="${esc(fecha)}" min="${esc(datos.asistenciaDesde)}" max="${hoyLocal()}"></label>
    <label>Marcar a quienes faltan por registrar<select id="todos">${opciones([['', 'Elegir estado…'], ...estados])}</select></label>` +
    nombres.map((n, i) => {
      const pend = pendientes[id]?.filas[n];
      return `<div class="card${pend ? ' pend' : ''}"><h3>${i + 1}. ${esc(n)}</h3><select data-i="${i}">${opciones([['', 'Sin registro'], ...estados], pend ?? guardado[n] ?? '')}</select></div>`;
    }).join('');
  $('#fecha').onchange = e => { const f = e.target.value; if (f && f >= datos.asistenciaDesde && f <= hoyLocal()) ir('asistencia', curso, f); else { avisar('Elija una fecha dentro del período permitido.'); pintar(); } };
  const marcar = (nombre, estado) => {
    const q = pendientes[id] ||= { tipo: 'asistencia', curso: { nivel, grado, jornada }, fecha, filas: {} };
    delete q.error;
    q.filas[nombre] = estado;
  };
  v.querySelectorAll('select[data-i]').forEach(s => s.onchange = () => {
    if (!s.value) { avisar('Elija un estado.'); return pintar(); }
    marcar(nombres[s.dataset.i], s.value); s.closest('.card').classList.add('pend'); guardarPendientes();
  });
  $('#todos').onchange = e => {
    if (!e.target.value) return;
    nombres.forEach(n => { if (!(pendientes[id]?.filas[n] ?? guardado[n])) marcar(n, e.target.value); });
    guardarPendientes(); pintar();
  };
}

// ---------- Arranque ----------
$('#atras').onclick = () => ir('inicio');
function red() { const r = $('#red'); r.textContent = navigator.onLine ? 'En línea' : 'Sin internet'; r.className = navigator.onLine ? '' : 'off'; }
addEventListener('online', red); addEventListener('offline', red); red();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
(async () => {
  sesion = await leer('sesion') || null;
  if (sesion) { datos = await leer('datos:' + sesion.usuario) || null; pendientes = await leer('pend:' + sesion.usuario) || {}; }
  navigator.storage?.persist?.();
  pintar();
})();
