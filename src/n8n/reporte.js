'use strict';

/**
 * Reporte semanal de leads no calificados y de prioridad baja (nutrición),
 * a partir de app.reportes_no_calificados(). Arma el correo para el
 * administrador del tenant (parametros.reporte_no_calificados.destinatarios).
 * Incluye los barrios que no se encontraron en la hoja de cobertura.
 */

const ROL = { lucia: 'Lucía (vende)', sonia: 'Sonia (compra / busca arriendo)' };

function escapar(texto) {
  return String(texto ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fecha(iso, zona) {
  return new Intl.DateTimeFormat('es-CO', { timeZone: zona, day: 'numeric', month: 'short', year: 'numeric' })
    .format(new Date(iso)).replace(/[  ]/g, ' ');
}

function tabla(titulo, filas, columnas, zona) {
  if (!filas.length) return `<h3>${escapar(titulo)} (0)</h3><p>Sin registros en el periodo.</p>`;
  const encabezado = columnas.map((c) => `<th style="text-align:left;padding:4px 8px;border-bottom:1px solid #ccc">${escapar(c.titulo)}</th>`).join('');
  const cuerpo = filas.map((f) => `<tr>${columnas.map((c) => `<td style="padding:4px 8px;border-bottom:1px solid #eee">${escapar(c.valor(f, zona))}</td>`).join('')}</tr>`).join('');
  return `<h3>${escapar(titulo)} (${filas.length})</h3><table style="border-collapse:collapse;font-size:14px"><thead><tr>${encabezado}</tr></thead><tbody>${cuerpo}</tbody></table>`;
}

// Fuera de cobertura: la referencia queda pendiente; marcarla como realizada es una gestión manual.
const REFERENCIA = { true: 'Autorizada (pendiente)', false: 'No autorizada' };

const COMUNES = [
  { titulo: 'Fecha', valor: (f, z) => fecha(f.fecha, z) },
  { titulo: 'Nombre', valor: (f) => f.nombre || '—' },
  { titulo: 'Teléfono', valor: (f) => f.telefono || '—' },
  { titulo: 'Canal', valor: (f) => f.canal || '—' },
  { titulo: 'Agente', valor: (f) => ROL[f.rol] || f.rol || '—' },
  { titulo: 'Operación', valor: (f) => f.operacion || '—' },
];

/**
 * @param {object} r  fila de app.reportes_no_calificados()
 * @returns {{ enviar: boolean, para: string, asunto: string, html: string }}
 */
function armarReporte(r) {
  const zona = (r.tenant && r.tenant.zona_horaria) || 'America/Bogota';
  const destinatarios = (r.destinatarios || []).filter((d) => typeof d === 'string' && d.includes('@'));
  const noCalificados = r.no_calificados || [];
  const baja = r.prioridad_baja || [];
  const barrios = r.barrios_no_listados || [];
  const periodo = `${fecha(r.desde, zona)} al ${fecha(r.hasta, zona)}`;
  const html = [
    `<h2>Leads no calificados y de prioridad baja</h2>`,
    `<p>${escapar(r.tenant && r.tenant.nombre)} · ${escapar(periodo)}</p>`,
    tabla('No calificados', noCalificados, [
      ...COMUNES,
      { titulo: 'Motivo', valor: (f) => f.motivo || '—' },
      { titulo: 'Referencia', valor: (f) => REFERENCIA[String(f.autoriza_referencia)] || '—' },
      // Colega que le toca según la ciudad y el motivo (app.colegas_referencia, 0024).
      { titulo: 'Colega', valor: (f) => (f.colega ? [f.colega, f.colega_contacto].filter(Boolean).join(' · ') : '—') },
    ], zona),
    tabla('Prioridad baja (en nutrición, no se agendaron)', baja, [
      ...COMUNES,
      { titulo: 'Plazo (meses)', valor: (f) => f.plazo_meses || '—' },
      { titulo: 'Estado actual', valor: (f) => f.estado_actual || '—' },
    ], zona),
    // Barrios que no están en la hoja de cobertura: revisar si se agregan (decisión del 4 nov 2026).
    tabla('Barrios que no están en el listado', barrios, [
      ...COMUNES.slice(0, 4),
      { titulo: 'Barrio', valor: (f) => f.barrio || '—' },
      { titulo: 'Dirección', valor: (f) => f.direccion || '—' },
      { titulo: 'Detalle', valor: (f) => f.detalle || '—' },
    ], zona),
  ].join('\n');
  return {
    enviar: destinatarios.length > 0,
    para: destinatarios.join(','),
    asunto: `Reporte semanal de leads: ${noCalificados.length} no calificados, ${baja.length} de prioridad baja (${periodo})`,
    html,
  };
}

module.exports = { armarReporte };
