'use strict';

/**
 * Turno de conversación: solicitudes a OpenAI y decisión de la respuesta.
 *
 * El LLM hace tres cosas acotadas: clasificar la intención, extraer datos y
 * redactar el mensaje. La calificación la decide src/calificacion/evaluar.js
 * y planificarRespuesta elige qué plantilla del tenant corresponde (selección
 * de intención, no calificado, dirección ambigua, agenda...).
 *
 * guiarRespuesta decide cómo se dice (26 oct 2026): las plantillas aprobadas
 * por Meta salen literales; las demás son una guía que el LLM redacta con sus
 * palabras, conservando el sentido. Los datos exactos (horarios, fechas,
 * comisión, enlaces) viajan como marcadores {{...}} que el código rellena
 * después: el LLM nunca los escribe.
 *
 * `ctx` es el contexto que devuelve app.contexto_conversacion.
 */

const MODELO_POR_DEFECTO = 'gpt-4.1-mini';
const MENSAJES_EN_CONTEXTO = 20;
const NOMBRE_CANAL = { whatsapp: 'WhatsApp', instagram_dm: 'Instagram', facebook_messenger: 'Messenger' };

// AC 46: respuesta segura cuando el LLM falla.
const RESPUESTA_SEGURA = 'Gracias por tu mensaje. Tuvimos un inconveniente técnico; en breve continuamos la conversación por este medio.';

function modelo(ctx) {
  const m = ctx.integraciones && ctx.integraciones.llm && ctx.integraciones.llm.modelo;
  return m && !String(m).startsWith('PENDIENTE') ? m : MODELO_POR_DEFECTO;
}

function rellenar(texto, valores) {
  return String(texto).replace(/\{\{(\w+)\}\}/g, (todo, clave) => (valores[clave] !== undefined && valores[clave] !== null ? valores[clave] : todo));
}

// --- Nombre --------------------------------------------------------------------------

const NOMBRES_GENERICOS = new Set([
  'cliente', 'usuario', 'contacto', 'vip', 'admin', 'info', 'ventas', 'inmobiliaria', 'test', 'prueba',
  'whatsapp', 'null', 'undefined', 'sin', 'nombre',
]);
const TRATAMIENTOS = new Set(['sr', 'sra', 'srta', 'señor', 'senor', 'señora', 'senora', 'don', 'doña', 'dona', 'dr', 'dra', 'ing', 'lic', 'arq']);

const capitalizar = (p) => p.charAt(0).toLocaleUpperCase('es') + p.slice(1).toLocaleLowerCase('es');

/**
 * Primer nombre utilizable de un nombre (p. ej. el del perfil de WhatsApp), o
 * null si no parece el nombre de una persona: vacío, con números, genérico,
 * solo iniciales o sin letras. Omite tratamientos ("Dr.", "Sra.").
 */
function primerNombre(nombre) {
  if (typeof nombre !== 'string' || /\d/.test(nombre)) return null;
  const palabras = nombre.replace(/[^\p{L}\s'.-]/gu, ' ').split(/\s+/).filter(Boolean);
  if (palabras.some((w) => NOMBRES_GENERICOS.has(w.toLowerCase()))) return null;
  const sinTratamiento = palabras.filter((w, i) => i > 0 || !TRATAMIENTOS.has(w.toLowerCase().replace(/\.$/, '')));
  const resto = sinTratamiento.length < palabras.length ? sinTratamiento : palabras;
  const primera = (resto[0] || '').replace(/^[.'-]+|[.'-]+$/g, '');
  if (primera.includes('.') || primera.replace(/[^\p{L}]/gu, '').length < 2) return null;
  if (TRATAMIENTOS.has(primera.toLowerCase())) return null;
  return primera.split('-').map(capitalizar).join('-');
}

function nombreParaDirigirse(ctx) {
  return primerNombre((ctx.contacto.datos || {}).nombre) || primerNombre(ctx.contacto.nombre);
}

// Repetir el nombre en cada mensaje suena forzado (Javier, 1 dic 2026): se usa
// al saludar, al cerrar y, en medio, solo cada tantos mensajes del agente.
const MENSAJES_ENTRE_NOMBRES = 3;

/** ¿Conviene usar el nombre en este mensaje? Sí al primero y tras MENSAJES_ENTRE_NOMBRES sin usarlo. */
function tocaUsarNombre(ctx, nombre) {
  const salientes = mensajesDelCaso(ctx).filter((m) => m.direccion === 'saliente');
  // Límites con \p{L}: \b no reconoce letras con tilde (Ángela, Sofía).
  const conNombre = new RegExp(`(?<!\\p{L})${nombre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'iu');
  let sinNombre = 0;
  for (let i = salientes.length - 1; i >= 0; i -= 1) {
    if (conNombre.test(String(salientes[i].contenido || ''))) return sinNombre >= MENSAJES_ENTRE_NOMBRES;
    sinNombre += 1;
  }
  return true;
}

/** Instrucción sobre cómo dirigirse a la persona en este mensaje. */
function instruccionNombre(ctx, nombre) {
  if (tocaUsarNombre(ctx, nombre)) {
    return `- La persona se llama "${nombre}". No le preguntes su nombre. Puedes llamarla así en este mensaje si suena natural.`;
  }
  return `- La persona se llama "${nombre}". No le preguntes su nombre. No lo uses en este mensaje: ya lo usaste hace poco y repetirlo en cada mensaje suena forzado.`;
}

function valoresPrompt(ctx) {
  const comercial = (ctx.tenant.parametros && ctx.tenant.parametros.comercial) || {};
  return {
    nombre_tenant: ctx.tenant.nombre,
    canal: NOMBRE_CANAL[ctx.canal.tipo] || ctx.canal.tipo,
    asesor: comercial.asesor || 'un asesor',
    argumento_exclusividad: comercial.argumento_exclusividad || '',
    ciudades_cobertura: listaHumana(((ctx.tenant.parametros || {}).cobertura || {}).ciudades || []) || 'su zona de cobertura',
    propuesta: textoPropuesta(comercial.propuesta, comercial.asesor || 'el asesor'),
    condiciones_propuesta: condicionesPropuesta(comercial.propuesta).replace(/el asesor/g, comercial.asesor || 'el asesor'),
    valor_minimo: millones(valorMinimoEfectivo(((ctx.tenant.parametros || {}).propietarios || {}))),
    valor_premium: millones(((ctx.tenant.parametros || {}).propietarios || {}).valor_premium_cop),
  };
}

/**
 * Mínimo que se atiende, ya con la tolerancia (como lo aplica el evaluador):
 * 450 M con 10 % -> 405 M. Así el agente no trata como referencia un valor que sí califica.
 */
function valorMinimoEfectivo(p) {
  const minimo = p.valor_minimo_cop;
  const pct = p.tolerancia_valor_pct;
  if (typeof minimo !== 'number') return minimo;
  return typeof pct === 'number' && pct > 0 && pct < 100 ? Math.round(minimo * (1 - pct / 100)) : minimo;
}

/** 450000000 -> "450 millones de pesos"; 1000000000 -> "mil millones de pesos". */
function millones(cop) {
  if (typeof cop !== 'number') return 'el rango que se atiende';
  if (cop === 1e9) return 'mil millones de pesos';
  return `${new Intl.NumberFormat('es-CO').format(cop / 1e6)} millones de pesos`;
}

/** A nombre de quién se presenta la asistente: parametros.comercial.asesor_nombre_completo o la marca. */
function representado(ctx) {
  const c = (ctx.tenant.parametros && ctx.tenant.parametros.comercial) || {};
  return c.asesor_nombre_completo || ctx.tenant.nombre;
}

function listaHumana(items) {
  const l = items.filter(Boolean);
  return l.length <= 1 ? (l[0] || '') : `${l.slice(0, -1).join(', ')} y ${l.at(-1)}`;
}

/** Propuesta comercial aprobada (parametros.comercial.propuesta) en una o dos frases. */
function textoPropuesta(p, asesor) {
  if (!p) return 'aún no hay una propuesta aprobada; si preguntan por condiciones, explica que las aclara el asesor.';
  const partes = [];
  if (p.exclusiva) partes.push(`${asesor} trabaja la propiedad en exclusiva`);
  if (typeof p.comision_pct === 'number') {
    partes.push(`con una comisión del ${p.comision_pct} %${p.comision_solo_si_vende ? ', que solo se paga si se concreta la venta' : ''}`);
  }
  const beneficios = (p.beneficios || []).filter(Boolean);
  return `${partes.join(' ') || `${asesor} explica sus condiciones en la llamada`}.${beneficios.length ? ` Beneficios aprobados: ${beneficios.join('; ')}.` : ''}`;
}

const frase = (t) => { const x = String(t).trim(); return `${x.charAt(0).toUpperCase()}${x.slice(1)}${/[.!?]$/.test(x) ? '' : '.'}`; };

/**
 * Condiciones aprobadas para responder dudas (no van en la presentación de la
 * propuesta). Las que están en null en los parámetros no se mencionan.
 */
function condicionesPropuesta(p) {
  if (!p) return 'ninguna adicional: lo demás lo aclara el asesor.';
  const c = [
    typeof p.comision_comprador_propio_pct === 'number'
      ? `${frase(p.comision_comprador_propio_condicion || 'si el propietario consigue al comprador').replace(/\.$/, '')}, la comisión es del ${String(p.comision_comprador_propio_pct).replace('.', ',')} %.`
      : null,
    typeof p.plazo_exclusividad_meses === 'number' ? `La exclusividad es por ${p.plazo_exclusividad_meses} meses.` : null,
    p.clausula_salida ? `Al final del plazo, ${String(p.clausula_salida).trim().replace(/\.$/, '')}.` : null,
    p.informe_mensual ? 'Durante la exclusividad se entrega un informe mensual con los resultados de la gestión.' : null,
  ].filter(Boolean);
  return c.length ? c.join(' ') : 'ninguna adicional: lo demás lo aclara el asesor.';
}

function mensajesHistorial(ctx, { soloCasoActual = false } = {}) {
  let historial = (ctx.historial || []).slice(-MENSAJES_EN_CONTEXTO);
  // Con casos anteriores, la extracción lee solo desde que empezó el actual (más
  // la última pregunta y respuesta), para no mezclar datos de otra propiedad.
  const desde = soloCasoActual && ctx.oportunidad && ctx.oportunidad.anteriores > 0 && ctx.oportunidad.creada_en;
  if (desde) {
    const t = new Date(desde).getTime();
    const delCaso = historial.filter((m) => m.creado_en && new Date(m.creado_en).getTime() >= t);
    historial = delCaso.length >= 2 ? delCaso : historial.slice(-2);
  }
  return historial.map((m) => ({ role: m.direccion === 'entrante' ? 'user' : 'assistant', content: m.contenido }));
}

function evento(nivel, proveedor, operacion, mensaje, contexto) {
  return { nivel, proveedor, operacion, mensaje, contexto: contexto || {} };
}

/** Contenido del primer choice o un error legible. */
function contenidoOpenAI(respuesta) {
  const r = respuesta || {};
  if (r.error) return { error: r.error.message || JSON.stringify(r.error) };
  const c = r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content;
  if (typeof c !== 'string' || !c.trim()) return { error: 'Respuesta de OpenAI sin contenido' };
  return { contenido: c.trim() };
}

function jsonOpenAI(respuesta) {
  const r = contenidoOpenAI(respuesta);
  if (r.error) return r;
  try {
    return { json: JSON.parse(r.contenido) };
  } catch (e) {
    return { error: `JSON inválido de OpenAI: ${r.contenido.slice(0, 200)}` };
  }
}

// --- Clasificación de intención (AC 06, AC 07) --------------------------------

function solicitudClasificacion(ctx, promptClasificador) {
  const recientes = (ctx.historial || []).filter((m) => m.direccion === 'entrante').slice(-3).map((m) => m.contenido);
  return {
    model: modelo(ctx),
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: promptClasificador },
      { role: 'user', content: recientes.join('\n') },
    ],
  };
}

function interpretarClasificacion(respuesta) {
  const r = jsonOpenAI(respuesta);
  if (r.error) {
    return { intencion: 'ambigua', eventos: [evento('error', 'openai', 'clasificar_intencion', r.error)] };
  }
  const { intencion, confianza } = r.json || {};
  const valida = ['vender', 'comprar'].includes(intencion) && Number(confianza) >= 0.7;
  return { intencion: valida ? intencion : 'ambigua', eventos: [] };
}

// --- Extracción de datos ----------------------------------------------------------

function describirCampo(c) {
  const tipo = c.tipo === 'opcion' ? `una de: ${c.opciones.join(', ')}`
    : c.tipo === 'booleano' ? 'true o false'
      : c.tipo === 'numero' ? 'número sin separadores ni unidades'
        : 'texto';
  return `- ${c.clave} (${tipo}): ${c.etiqueta}${c.descripcion ? `. ${c.descripcion}` : ''}`;
}

function modalidades(ctx) {
  const m = ctx.integraciones && ctx.integraciones.calendario && ctx.integraciones.calendario.modalidades;
  return m && typeof m === 'object' ? Object.keys(m) : [];
}

const CAMPOS_DE_LA_PERSONA = new Set(['nombre', 'telefono', 'email']);

function hoyTexto(ctx) {
  const zona = ctx.tenant.zona_horaria;
  const ahora = new Date();
  const largo = new Intl.DateTimeFormat('es-CO', { timeZone: zona, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(ahora);
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora);
  return `${largo} (${iso})`;
}

/**
 * Hora local del tenant y momento del día, para que el saludo y la despedida
 * correspondan a la hora (a las 11 p. m. no se desea "un buen día"). `ctx.ahora` permite fijarla.
 */
function momentoDelDia(ctx) {
  const ahora = new Date(ctx.ahora || Date.now());
  const zona = ctx.tenant.zona_horaria;
  const hora = Number(new Intl.DateTimeFormat('en-US', { timeZone: zona, hour: 'numeric', hourCycle: 'h23' }).format(ahora));
  const texto = new Intl.DateTimeFormat('es-CO', { timeZone: zona, hour: 'numeric', minute: '2-digit', hour12: true }).format(ahora).replace(/[  ]/g, ' ');
  const momento = hora >= 5 && hora < 12 ? 'mañana' : hora >= 12 && hora < 19 ? 'tarde' : 'noche';
  return `- Hora local de la persona: ${texto} (es de ${momento}). Si saludas o te despides, que corresponda a ese momento del día${momento === 'noche' ? ' (por ejemplo, no le desees "un buen día")' : ''}. No hace falta mencionar la hora.`;
}

const NOMBRE_FRANJA = { manana: 'En la mañana', tarde: 'En la tarde', noche: 'En la noche' };

/** Franjas del día para el extractor (parametros.agenda.franjas: { manana: ["09:00", "12:00"], ... }). */
function textoFranjas(ctx) {
  const f = (((ctx.tenant.parametros || {}).agenda) || {}).franjas
    || { manana: ['09:00', '12:00'], tarde: ['12:00', '18:00'], noche: ['18:00', null] };
  return Object.entries(f)
    .filter(([, r]) => Array.isArray(r))
    .map(([k, [desde, hasta]]) => `"${(NOMBRE_FRANJA[k] || k)}" = desde ${desde}${hasta ? ` hasta ${hasta}` : ''}`)
    .join('; ') + '.';
}

/** preferencia_horario del extractor, validada: { fecha, desde, hasta } o null. */
function preferenciaValida(v) {
  if (!v || typeof v !== 'object') return null;
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(v.fecha) ? v.fecha : null;
  const hora = (h) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(h) ? h : null);
  const p = { fecha, desde: hora(v.desde), hasta: hora(v.hasta) };
  return p.fecha || p.desde || p.hasta ? p : null;
}

// Necesidad que atiende la otra asistente: el sistema cambia de rol (app.cambiar_rol).
const CAMBIO_INTENCION = {
  lucia: { valor: 'comprar', instruccion: 'Si en su ÚLTIMO mensaje la persona dice que en realidad quiere comprar o tomar en arriendo una propiedad (no vender ni ofrecer la suya), agrega "cambio_intencion": "comprar".' },
  sonia: { valor: 'vender', instruccion: 'Si en su ÚLTIMO mensaje la persona dice que en realidad quiere vender u ofrecer en arriendo una propiedad suya (no comprar ni buscar), agrega "cambio_intencion": "vender".' },
};

/** El caso actual ya tiene datos de una propiedad (o búsqueda) o ya se evaluó. */
function tienePropiedad(ctx) {
  const datos = ctx.contacto.datos || {};
  return Object.keys(datos).some((k) => !CAMPOS_DE_LA_PERSONA.has(k))
    || !['en_calificacion', 'informacion_incompleta'].includes(ctx.contacto.estado);
}

function direccionVerificada(ctx) {
  return Boolean((ctx.contacto.datos || {}).direccion && ctx.verificacion && ctx.verificacion.resultado === 'verificada');
}

function solicitudExtraccion(ctx) {
  const agenda = ctx.conversacion.agenda || {};
  const conHorarios = Array.isArray(agenda.ofrecidos) && agenda.ofrecidos.length > 0;
  const sistema = [
    'Extraes datos de una conversación inmobiliaria. No conversas.',
    conHorarios
      ? 'Devuelve solo JSON con la forma {"datos": {...}, "seleccion": {...} | null}.'
      : 'Devuelve solo JSON con la forma {"datos": {...}}.',
    'Puedes agregar "nueva_propiedad", "misma_cita" y "cambio_intencion" solo en los casos que se indican abajo.',
    'Incluye únicamente claves de esta lista y solo valores que la persona dijo de forma explícita.',
    'Si la persona corrigió un dato, usa el valor más reciente. Omite lo que no sepas; nunca adivines.',
    ...(tienePropiedad(ctx) ? [
      `Ya hay ${ctx.rol.codigo === 'sonia' ? 'una búsqueda registrada' : 'una propiedad registrada'}: son los datos ya registrados de abajo.`,
      'Si en su ÚLTIMO mensaje la persona presenta OTRA propiedad distinta (otro inmueble para vender o arrendar, u otra búsqueda), agrega "nueva_propiedad": true y en "datos" incluye solo lo que dijo de esa nueva propiedad. Si solo responde a tus preguntas sobre la propiedad de la que ya se está hablando, no lo agregues.',
      'Si solo corrige o completa un dato de la misma propiedad, no agregues "nueva_propiedad".',
      // Con la dirección ya verificada, otra dirección no es una aclaración: heredar los datos
      // del caso anterior haría calificar a una propiedad de la que no se ha preguntado nada.
      ...(direccionVerificada(ctx) ? [
        'La dirección de esta propiedad ya está verificada. Si en su ÚLTIMO mensaje da una dirección o un barrio distintos de los registrados y no dice claramente que está corrigiendo un error, trátalo como OTRA propiedad: agrega "nueva_propiedad": true.',
      ] : []),
    ] : []),
    ...(CAMBIO_INTENCION[ctx.rol.codigo] ? [
      CAMBIO_INTENCION[ctx.rol.codigo].instruccion,
    ] : []),
    ...(tienePropiedad(ctx) || (ctx.oportunidad && ctx.oportunidad.anteriores > 0) ? [
      'Si la persona pide de forma explícita que esta propiedad se revise en la reunión o cita que ya tiene agendada, o lo acepta cuando se le pregunta, agrega "misma_cita": true.',
      'Preguntar si se atiende una zona no es presentar otra propiedad ni dar un dato: no lo registres.',
    ] : []),
    'Campos:',
    ...ctx.rol.campos.map(describirCampo),
    '',
    `Datos ya registrados: ${JSON.stringify(ctx.contacto.datos || {})}`,
    ...(!(ctx.contacto.datos || {}).nombre && primerNombre(ctx.contacto.nombre)
      ? [`Nombre del perfil de ${NOMBRE_CANAL[ctx.canal.tipo] || 'la red'}: "${ctx.contacto.nombre}". Si la persona no dio otro nombre ni lo contradijo, úsalo como "nombre".`]
      : []),
    ...(conHorarios || ctx.contacto.estado === 'calificado_pendiente_agendamiento' ? [
      '',
      `Hoy es ${hoyTexto(ctx)}.`,
      'Si en su ÚLTIMO mensaje la persona no elige un horario de la lista sino que pide otro día u otra hora (p. ej. "otra opción el miércoles", "el viernes en la tarde", "después de las 3"),',
      'agrega "preferencia_horario": {"fecha": "AAAA-MM-DD" o null, "desde": "HH:MM" o null, "hasta": "HH:MM" o null}, en hora de 24 h.',
      `${textoFranjas(ctx)} Un día de la semana es el próximo con ese nombre.`,
    ] : []),
    ...(conHorarios ? [
      '',
      'Horarios que se le ofrecieron a la persona:',
      agenda.texto || agenda.ofrecidos.join('\n'),
      'Si en su ÚLTIMO mensaje la persona elige uno de estos horarios, incluye',
      `"seleccion": {"horario": <número de la lista>, "modalidad": <una de: ${modalidades(ctx).join(', ') || 'llamada'}, o null si no la menciona>}.`,
      'Si no eligió un horario de la lista, o es ambiguo, usa "seleccion": null.',
    ] : []),
  ].join('\n');

  return {
    model: modelo(ctx),
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: sistema }, ...mensajesHistorial(ctx, { soloCasoActual: true })],
  };
}

/**
 * Un nombre ya registrado no se reemplaza por uno más corto que lo contiene
 * (p. ej. "Rafael" sacado de un saludo del agente cuando ya se tiene "Rafael Rivas").
 */
function conservarNombreCompleto(datos, ctx) {
  const actual = ctx && ctx.contacto && (ctx.contacto.datos || {}).nombre;
  const nuevo = datos.nombre;
  if (typeof actual !== 'string' || typeof nuevo !== 'string') return datos;
  const palabras = (t) => t.trim().toLocaleLowerCase('es').split(/\s+/).filter(Boolean);
  const a = palabras(actual);
  const n = palabras(nuevo);
  if (n.length < a.length && n.every((w) => a.includes(w))) {
    const { nombre, ...resto } = datos;
    return resto;
  }
  return datos;
}

function interpretarExtraccion(respuesta, ctx) {
  const r = jsonOpenAI(respuesta);
  if (r.error) {
    // Sin extracción el turno continúa con los datos que ya había (AC 46).
    return { datos: {}, seleccion: null, eventos: [evento('error', 'openai', 'extraer_datos', r.error)] };
  }
  const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const datos = conservarNombreCompleto(r.json && esObjeto(r.json.datos) ? r.json.datos : {}, ctx);
  const seleccion = r.json && esObjeto(r.json.seleccion) ? r.json.seleccion : null;
  const nueva_propiedad = Boolean(r.json && r.json.nueva_propiedad === true);
  const misma_cita = Boolean(r.json && r.json.misma_cita === true);
  const cambio_intencion = r.json && ['comprar', 'vender'].includes(r.json.cambio_intencion) ? r.json.cambio_intencion : null;
  const preferencia_horario = preferenciaValida(r.json && r.json.preferencia_horario);
  return { datos, seleccion, nueva_propiedad, misma_cita, cambio_intencion, preferencia_horario, eventos: [] };
}

// --- Evaluación ----------------------------------------------------------------------

const sinTildes = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/**
 * Cobertura por barrio (docs/cobertura.md): con la ciudad atendida y el barrio
 * dado, resolverBarrio dice si se atiende. El resultado entra al evaluador
 * como el dato derivado `zona_barrio`; no se guarda en los datos del contacto.
 * Un barrio que no se reconoce no descarta a nadie, pero tampoco llega a la llamada:
 * queda en revisión hasta que el asesor lo confirme en la hoja (5 nov 2026).
 */
function zonaBarrio(ctx, resolverBarrio) {
  const datos = ctx.contacto.datos || {};
  const barrios = ctx.barrios_cobertura;
  if (!resolverBarrio || !Array.isArray(barrios) || !barrios.length || !datos.barrio) return { zona: null, eventos: [] };
  const ciudades = (((ctx.tenant.parametros || {}).cobertura || {}).ciudades || []).map(sinTildes);
  if (!ciudades.includes(sinTildes(datos.ciudad))) return { zona: null, eventos: [] };
  const r = resolverBarrio(datos.barrio, barrios);
  const eventos = ['desconocido', 'ambiguo', 'sin_definir'].includes(r.estado)
    ? [evento('advertencia', null, 'cobertura_barrio', `Barrio ${r.estado.replace('_', ' ')}: "${datos.barrio}"`, { candidatos: r.candidatos })]
    : [];
  return { zona: r.estado, eventos };
}

const ZONA_POR_CONFIRMAR = new Set(['desconocido', 'ambiguo', 'sin_definir']);

/** Ejecuta el evaluador determinista con la configuración del rol. */
function evaluarTurno(ctx, evaluarCalificacion, resolverBarrio) {
  try {
    const zona = zonaBarrio(ctx, resolverBarrio);
    const evaluacion = evaluarCalificacion({
      criterios: ctx.rol.criterios,
      requiereVerificacionDireccion: ctx.rol.requiere_verificacion_direccion,
      datos: zona.zona ? { ...ctx.contacto.datos, zona_barrio: zona.zona } : ctx.contacto.datos,
      verificacionDireccion: ctx.verificacion,
      parametros: ctx.tenant.parametros || {},
    });
    // Una propiedad que se revisa en una reunión ya agendada no se nutre: va a esa reunión.
    if (evaluacion.resultado === 'calificado' && ctx.oportunidad && ctx.oportunidad.cita_compartida) {
      evaluacion.accion = 'ofrecer_agenda';
    }
    exigirPalabrasMinimas(ctx, evaluacion);
    // informacion_incompleta, no calificado: sin estado de "pendiente de agendar" no hay
    // recordatorios de agenda, y al confirmarse el barrio el siguiente turno lo reevalúa.
    if (evaluacion.resultado === 'calificado' && evaluacion.accion === 'ofrecer_agenda' && ZONA_POR_CONFIRMAR.has(zona.zona)) {
      evaluacion.resultado = 'informacion_incompleta';
      evaluacion.accion = 'revision_zona';
      evaluacion.codigo_motivo = 'zona_por_confirmar';
    }
    // Ya tiene llamada por otra propiedad: antes de nada, ¿la misma llamada o por separado?
    if (evaluacion.accion === 'ofrecer_agenda' && debePreguntarMismaCita(ctx)) {
      evaluacion.accion = 'preguntar_misma_cita';
    }
    // Antes de ofrecer horarios, la persona conoce la propuesta y dice que quiere continuar.
    if (evaluacion.accion === 'ofrecer_agenda' && pidePropuesta(ctx) && (ctx.contacto.datos || {}).desea_continuar !== true) {
      evaluacion.accion = 'presentar_propuesta';
    }
    return { evaluacion, eventos: zona.eventos };
  } catch (e) {
    // Configuración inválida: no se califica ni se descarta a nadie.
    return {
      evaluacion: { resultado: 'informacion_incompleta', accion: 'solicitar_datos', campos_faltantes: [], reglas: [], motivo: e.message, codigo_motivo: 'error_configuracion' },
      eventos: [evento('error', null, 'evaluar_calificacion', e.message)],
    };
  }
}

const ESTADOS_CON_CITA = new Set(['seleccion_pendiente_confirmacion', 'cita_confirmada', 'entregado_asesor', 'cita_reprogramada', 'atencion_comercial_iniciada']);

const tieneCampo = (ctx, clave) => (ctx.rol.campos || []).some((c) => c.clave === clave);

function debePreguntarMismaCita(ctx) {
  return Boolean(ctx.cita_otro_caso)
    && tieneCampo(ctx, 'llamada_aparte')
    && (ctx.contacto.datos || {}).llamada_aparte !== true
    && !ctx.cita
    && !(ctx.oportunidad && ctx.oportunidad.cita_compartida);
}

/** El rol presenta la propuesta antes de agendar (campo desea_continuar), salvo que ya haya cita. */
function pidePropuesta(ctx) {
  return tieneCampo(ctx, 'desea_continuar')
    && !(ctx.oportunidad && ctx.oportunidad.cita_compartida)
    && !ctx.cita
    && !ESTADOS_CON_CITA.has(ctx.contacto.estado);
}

/** Campo obligatorio con palabras_minimas (p. ej. nombre completo): con menos palabras, falta. */
function exigirPalabrasMinimas(ctx, ev) {
  if (ev.resultado === 'no_calificado') return;
  const obligatorios = ((ctx.rol.criterios || {}).campos_obligatorios || []).map((c) => (typeof c === 'string' ? c : c.campo));
  const cortos = (ctx.rol.campos || []).filter((c) => c.palabras_minimas && obligatorios.includes(c.clave)).filter((c) => {
    const v = (ctx.contacto.datos || {})[c.clave];
    return typeof v === 'string' && v.trim() && v.trim().split(/\s+/).length < c.palabras_minimas;
  }).map((c) => c.clave);
  if (!cortos.length) return;
  const faltan = new Set([...(ev.campos_faltantes || []), ...cortos]);
  ev.campos_faltantes = obligatorios.filter((c) => faltan.has(c));
  if (ev.resultado === 'calificado') {
    Object.assign(ev, { resultado: 'informacion_incompleta', accion: 'solicitar_datos', prioridad: null, codigo_motivo: 'campos_faltantes', motivo: `Faltan campos obligatorios: ${ev.campos_faltantes.join(', ')}` });
  }
}

// --- Respuesta ----------------------------------------------------------------------

const PLANTILLA_POR_ACCION = {
  archivar: 'no_calificado',
  aclarar_direccion: 'direccion_ambigua',
  nutrir: 'prioridad_baja',
};

// Estado del contacto en el que la plantilla de cada acción ya se envió. En
// los turnos siguientes no se repite: el LLM responde con normalidad.
const ESTADO_YA_INFORMADO = {
  archivar: 'no_calificado',
  nutrir: 'nutricion',
};

/** Nombre del encuentro y quién contacta a quién, según la modalidad (parametros.agenda.encuentros). */
function encuentroDe(ctx, modalidad) {
  const e = ((((ctx.tenant.parametros || {}).agenda || {}).encuentros || {})[modalidad]) || {};
  const asesor = valoresPrompt(ctx).asesor;
  return {
    nombre: e.nombre || `tu ${modalidad || 'reunión'}`,
    quien_contacta: rellenar(e.quien_contacta || '', { asesor }),
  };
}

/**
 * La propuesta se presenta la primera vez con la plantilla fija (texto
 * aprobado); si ya se envió, el agente responde las dudas (instruccionPropuesta).
 */
function planPropuesta(ctx, ev, fija) {
  const p = ctx.plantillas || {};
  const datos = ctx.contacto.datos || {};
  if (ev.accion !== 'presentar_propuesta' || datos.desea_continuar === false || !p.propuesta) return null;
  const comercial = (ctx.tenant.parametros && ctx.tenant.parametros.comercial) || {};
  const pct = comercial.propuesta && comercial.propuesta.comision_pct;
  if (typeof pct !== 'number') return null;
  const nombre = nombreParaDirigirse(ctx);
  // Con el video del proceso (parametros.comercial.propuesta.video_url), la propuesta lo incluye.
  const video = comercial.propuesta.video_url;
  const clave = video && /^https:\/\//.test(video) && p.propuesta_video ? 'propuesta_video' : 'propuesta';
  const minutos = comercial.propuesta.video_minutos;
  const plan = fija(clave, [], { nombre, comision_pct: String(pct).replace('.', ','), video_url: video, video_minutos: typeof minutos === 'number' ? String(minutos) : null });
  // Sin duración configurada, la frase del video no la menciona.
  if (typeof minutos !== 'number') {
    const sinMinutos = (t) => t.replace(/ de \{\{video_minutos\}\} minutos/, '');
    plan.respuesta_fija.texto = sinMinutos(plan.respuesta_fija.texto);
    plan.respuesta_fija.guia = sinMinutos(plan.respuesta_fija.guia);
  }
  if (!nombre) {
    const sinNombre = (t) => t.replace(/,\s*\{\{nombre\}\}/, '');
    plan.respuesta_fija.texto = sinNombre(plan.respuesta_fija.texto);
    plan.respuesta_fija.guia = sinNombre(plan.respuesta_fija.guia);
  }
  const yaEnviada = mensajesDelCaso(ctx).some((m) => m.direccion === 'saliente'
    && (['propuesta', 'propuesta_video'].includes(m.plantilla) || m.contenido === plan.respuesta_fija.texto));
  return yaEnviada ? null : plan;
}

/** Mensajes del caso actual: con casos anteriores, desde que se creó el actual. */
function mensajesDelCaso(ctx) {
  const historial = ctx.historial || [];
  const desde = ctx.oportunidad && ctx.oportunidad.anteriores > 0 && ctx.oportunidad.creada_en;
  if (!desde) return historial;
  const t = new Date(desde).getTime();
  return historial.filter((m) => m.creado_en && new Date(m.creado_en).getTime() >= t);
}

function ultimoMensajeDelAgente(ctx) {
  const salientes = (ctx.historial || []).filter((m) => m.direccion === 'saliente');
  return salientes.length ? salientes[salientes.length - 1] : null;
}

/** ¿El último mensaje del agente fue esta plantilla? Redactada con otras palabras, se reconoce por su clave. */
function ultimoFuePlantilla(ctx, clave) {
  const m = ultimoMensajeDelAgente(ctx);
  return Boolean(m && (m.plantilla === clave || m.contenido === (ctx.plantillas || {})[clave]));
}

function nutreNoCalificados(ctx) {
  const n = ctx.tenant.parametros && ctx.tenant.parametros.nutricion;
  return Boolean(n && n.incluir_no_calificados);
}

/** Dossier del rol en los parámetros del tenant: { url, nombre_archivo } o null. */
function dossier(ctx) {
  const d = ctx.tenant.parametros && ctx.tenant.parametros.dossier && ctx.tenant.parametros.dossier[ctx.rol.codigo];
  return d && typeof d.url === 'string' && /^https:\/\//.test(d.url) ? { url: d.url, nombre_archivo: d.nombre_archivo || 'informacion.pdf' } : null;
}

// Resultado del agendamiento en este turno (app.registrar_oferta / registrar_cita).
const PLANTILLA_POR_RESULTADO_AGENDA = {
  ofrecidos: 'calificado',
  agotado: 'horario_agotado',
  confirmada: 'confirmacion',
  preferencia: 'horarios_preferencia',
  preferencia_sin_cupo: 'horarios_preferencia_sin_cupo',
  sin_disponibilidad: 'falla_agenda',
  error: 'falla_agenda',
};

function instruccionAgenda(ctx) {
  const agenda = ctx.conversacion.agenda || {};
  const cita = ctx.cita;
  const compartida = ctx.oportunidad && ctx.oportunidad.cita_compartida;
  if (compartida) {
    return `Esta propiedad se revisará en la reunión que la persona ya tiene agendada con ${valoresPrompt(ctx).asesor} el ${fechaYHora(compartida.inicio, ctx.tenant.zona_horaria)}. Confírmaselo en una frase. No ofrezcas horarios ni agendes otra cita.`;
  }
  if (ctx.resultado_agenda && ctx.resultado_agenda.tipo === 'pendiente_confirmacion') {
    return 'La reserva se registró, pero el calendario debe confirmarla. Informa que la solicitud de cita quedó registrada y que recibirá la confirmación por este medio. No digas que está confirmada.';
  }
  if (cita && cita.estado === 'confirmada' && new Date(cita.inicio) > new Date()) {
    return `La persona ya tiene una cita confirmada (${cita.inicio}, ${ctx.tenant.zona_horaria}, modalidad ${cita.modalidad}). Responde con cordialidad a lo que diga. No agendes otra cita ni cambies la existente ni ofrezcas otra llamada; si quiere cambiarla, indica que el asesor la atenderá. Si pregunta por otra zona o parece hablar de otro inmueble, respóndele y pregúntale si se trata de otra propiedad que quiere vender; no le pidas todavía la dirección.`;
  }
  if (cita && cita.estado === 'seleccion_pendiente') {
    return 'La solicitud de cita está pendiente de confirmación del calendario. Responde con cordialidad; no digas que está confirmada.';
  }
  if (Array.isArray(agenda.ofrecidos) && agenda.ofrecidos.length) {
    return `La persona ya calificó y debe elegir un horario. Pídele que responda con el número del horario que prefiere de esta lista, sin inventar otros:\n${agenda.texto}`;
  }
  return 'La persona ya calificó. Indica que el siguiente paso es reservar con un asesor. No inventes horarios ni digas que la cita está confirmada.';
}

/**
 * Al empezar, Lucía pide permiso antes de las preguntas (campo acepta_preguntas).
 * Solo en los primeros mensajes: si la persona ya dio datos o siguió la
 * conversación, no se vuelve a pedir.
 */
function instruccionPermiso(ctx) {
  if (!tieneCampo(ctx, 'acepta_preguntas') || ctx.retorno) return null;
  const acepta = (ctx.contacto.datos || {}).acepta_preguntas;
  if (acepta === false) {
    return 'La persona dijo que ahora no tiene tiempo: respétalo, dile que puede escribir cuando le resulte conveniente para retomar y no hagas preguntas.';
  }
  const entrantes = (ctx.historial || []).filter((m) => m.direccion === 'entrante').length;
  if (acepta === undefined && entrantes <= 2) {
    return 'Pide permiso para hacerle unas preguntas breves sobre su propiedad, como en la plantilla de presentación, con una sola pregunta. No pidas ningún dato todavía; si ya contó algo, reconócelo.';
  }
  return null;
}

// Motivos de no calificación que se ofrecen como referencia a un colega, con su
// plantilla, en orden de prioridad: ciudad, barrio (19 oct) y valor (< 450 M, 26 oct).
const REFERENCIA_POR_MOTIVO = [
  ['cobertura_ciudad', 'fuera_cobertura'],
  ['cobertura_barrio', 'fuera_cobertura_barrio'],
  ['valor_minimo', 'referencia_valor'],
];
const motivos = (ev) => String(ev.codigo_motivo || '').split(',');
/** Primer motivo referible de la evaluación ([motivo, plantilla]) o null. */
const motivoReferencia = (ev) => REFERENCIA_POR_MOTIVO.find(([m]) => motivos(ev).includes(m)) || null;
const fueraDeCobertura = (ev) => Boolean(motivoReferencia(ev));
// Lucía solo atiende ventas (reunión del 19 oct 2026): quien solo quiere arrendar no sigue.
const soloArriendo = (ev) => String(ev.codigo_motivo || '').split(',').includes('solo_venta');

const RAZON_REFERENCIA = {
  cobertura_ciudad: (v) => `La propiedad está fuera de la cobertura directa (${v.ciudades_cobertura}).`,
  cobertura_barrio: (v) => `El barrio de la propiedad no es una de las zonas que ${v.asesor} atiende directamente.`,
  valor_minimo: (v) => `${v.asesor} concentra su trabajo directo en propiedades desde ${v.valor_minimo}; esta tiene un valor menor. No digas cifras ni opines sobre el valor.`,
};

const REFERENCIAS = new Set(REFERENCIA_POR_MOTIVO.map(([, plantilla]) => plantilla));
// El LLM llegó a decir "te comparto los datos de un colega" (Javier, 1 dic 2026).
const SENTIDO_REFERENCIA = '- Ojo con el sentido: tú le pasas los datos de la persona y de su propiedad al colega, y es el colega quien la contacta. Nunca digas que le compartes a ella los datos del colega.';

/**
 * Nombre del colega que le toca, o null. Lo resuelve la BD con la ciudad de la
 * propiedad (app.colegas_referencia, migración 0024; se configura en el panel).
 */
function colegaDe(ctx, motivo) {
  const r = ctx.colegas_referencia || {};
  const nombre = motivo === 'valor_minimo' ? r.valor : r.zona;
  return typeof nombre === 'string' && nombre.trim() ? nombre.trim() : null;
}

/** Mensajes del agente después de la última plantilla de referencia (0 si fue la última o no hay). */
function mensajesTrasReferencia(ctx) {
  const salientes = mensajesDelCaso(ctx).filter((m) => m.direccion === 'saliente');
  const i = salientes.map((m) => REFERENCIAS.has(m.plantilla)).lastIndexOf(true);
  return i === -1 ? 0 : salientes.length - 1 - i;
}

// Javier (1 dic 2026): si rechaza la referencia, se insiste una vez pidiendo el
// permiso; si autoriza, se le dice quién la contactará y se cierra. En ningún
// caso se pregunta si se archiva ni se reabre la calificación.
function instruccionReferencia(ctx, ev = ctx.evaluacion || {}) {
  const datos = ctx.contacto.datos || {};
  const v = valoresPrompt(ctx);
  const motivo = (motivoReferencia(ev) || ['cobertura_ciudad'])[0];
  const quien = colegaDe(ctx, motivo);
  const limites = `No ofrezcas una llamada con ${v.asesor}, no pidas otros datos de la propiedad ni hagas preguntas de calificación. ${SENTIDO_REFERENCIA.slice(2)}`;
  const cierre = 'Despídete con cordialidad, sin hacer preguntas: no preguntes si necesita algo más ni si quiere archivar o cerrar la conversación.';
  if (datos.autoriza_referencia === true) {
    return [
      'La persona autorizó que le pases sus datos al colega.',
      quien
        ? `Si aún no se lo dijiste, agradécele y dile que ${quien}, un colega de confianza, la contactará.`
        : 'Si aún no se lo dijiste, agradécele y dile que un colega de confianza la contactará.',
      'No prometas fechas. Si ya se lo dijiste, responde brevemente a lo que diga.',
      cierre, limites,
    ].join(' ');
  }
  if (datos.autoriza_referencia === false) {
    if (mensajesTrasReferencia(ctx) === 0) {
      return [
        `La persona no quiere la referencia o insiste en que la atienda ${v.asesor}.`,
        `Con tus palabras y con amabilidad, reitérale que ${v.asesor} no atiende directamente este tipo de propiedad y que la mejor opción que le podemos ofrecer es un colega de confianza que la atenderá con la misma dedicación.`,
        'Vuelve a pedirle permiso para pasarle sus datos al colega, en una sola pregunta.',
        limites,
      ].join(' ');
    }
    return `La persona volvió a decir que no quiere la referencia: respétalo, confírmale que no se compartirán sus datos y que puede escribir cuando quiera. ${cierre} ${limites}`;
  }
  const colega = motivo === 'valor_minimo' ? 'que trabaja con propiedades de ese rango' : 'que trabaja esa zona';
  return `${RAZON_REFERENCIA[motivo](v)} Si hizo una pregunta, respóndela primero. El concepto que debes transmitir, con tus palabras y en primera persona: si quiere y te lo permite, le pasas sus datos y los de la propiedad a un colega de confianza ${colega}, para que la contacte. Pídele permiso de forma directa, en una sola pregunta. No digas que ya pasaste sus datos. ${limites}`;
}

function instruccionPropuesta(ctx) {
  const v = valoresPrompt(ctx);
  const datos = ctx.contacto.datos || {};
  if (datos.desea_continuar === false) {
    return 'La persona prefirió no avanzar por ahora: respétalo sin insistir, dile que puede escribir cuando quiera retomar y no ofrezcas horarios.';
  }
  return [
    'La persona cumple los criterios. Antes de ofrecer horarios debe entender cómo trabaja el asesor y decir que quiere continuar.',
    `Si aún no lo explicaste en esta conversación, explícalo en dos frases: ${v.propuesta} No garantices precio ni plazo de venta.`,
    `Si ya lo explicaste, responde sus dudas solo con esa información y con estas condiciones aprobadas: ${v.condiciones_propuesta} Si algo requiere el criterio del asesor, di que lo registras y que él lo aclarará.`,
    'No menciones beneficios que no estén en la propuesta ni comentes qué está o no aprobado.',
    datos.solicita_acuerdo === true ? 'Pidió el borrador del acuerdo: no está disponible por este medio; dile que registras la solicitud y que el asesor lo revisa con ella.' : null,
    'Termina con una sola pregunta: "¿Hay algún punto que quieras aclarar antes de continuar?" o, si ya resolviste sus dudas, si desea continuar para agendar una llamada con el asesor.',
    'No ofrezcas horarios en este mensaje.',
  ].filter(Boolean).join(' ').replace(/\bdel asesor\b/g, `de ${v.asesor}`).replace(/\bel asesor\b/g, v.asesor);
}

// Mientras falten datos el agente no adelanta la agenda: así no da por terminada
// la calificación ni ofrece horarios que el sistema no le dio.
const FALTAN_DATOS = 'Aún faltan datos: no digas que ya tienes toda la información, no hables de agendar ni ofrezcas días u horarios.';

/** Pregunta fija del campo (roles_agente.campos[].pregunta). */
function preguntaDeCampo(ctx, clave) {
  const campo = (ctx.rol.campos || []).find((c) => c.clave === clave);
  return campo && campo.pregunta ? campo.pregunta : null;
}

/**
 * Campo que se pide en este turno, o null (aún se pide permiso). El sistema lo
 * elige para poder acompañar la pregunta con sus botones (campos con `menu`).
 */
function campoSiguiente(ctx, ev) {
  if (ev.accion !== 'solicitar_datos' || ctx.retorno || instruccionPermiso(ctx)) return null;
  return (ev.campos_faltantes || [])[0] || null;
}

/** Opciones del campo que se pide (roles_agente.campos[].menu): botones en WhatsApp, lista con emojis en Instagram. */
function opcionesDeCampo(ctx, ev) {
  const campo = (ctx.rol.campos || []).find((c) => c.clave === campoSiguiente(ctx, ev));
  return campo && Array.isArray(campo.menu) && campo.menu.length >= 2
    ? { tipo: 'campo', titulos: campo.menu.map((m) => m.titulo) }
    : null;
}

function instruccionSiguientePaso(ctx, ev) {
  const etiquetas = new Map(ctx.rol.campos.map((c) => [c.clave, c.etiqueta]));
  switch (ev.accion) {
    case 'solicitar_datos': {
      const permiso = instruccionPermiso(ctx);
      if (permiso) return permiso;
      const siguiente = campoSiguiente(ctx, ev);
      if (siguiente === 'nombre' && (ctx.contacto.datos || {}).nombre) {
        return 'Pide su nombre completo con una frase cordial de este sentido: "¿Me puedes facilitar tu nombre completo, por favor?"';
      }
      const pregunta = preguntaDeCampo(ctx, siguiente);
      const opciones = opcionesDeCampo(ctx, ev);
      return [
        pregunta
          ? `Pide solo el siguiente dato (${etiquetas.get(siguiente) || siguiente}) con una pregunta de este sentido; puedes variar las palabras: "${pregunta}"`
          : siguiente
            ? `Pide solo el siguiente dato: ${etiquetas.get(siguiente) || siguiente}.`
            : 'Pide la información que falte para continuar.',
        opciones ? `El sistema agrega estas opciones debajo de tu mensaje: ${opciones.titulos.join(' / ')}. No las enumeres en el texto.` : null,
        FALTAN_DATOS,
      ].filter(Boolean).join(' ');
    }
    case 'presentar_propuesta':
      return instruccionPropuesta(ctx);
    case 'verificar_direccion':
      return 'Confirma con la persona la ciudad, el barrio y la dirección completa del inmueble.';
    case 'aclarar_direccion': {
      const sugerida = ctx.verificacion && ctx.verificacion.direccion_normalizada;
      return [
        'La dirección todavía no se pudo ubicar con precisión y ya se lo dijiste: no repitas ese mensaje.',
        sugerida ? `Google encontró "${sugerida}": pregúntale en una frase si esa es la dirección del inmueble y en qué barrio queda.` : 'Pídele una aclaración concreta: el número exacto de la calle o carrera, o un punto de referencia cercano.',
        'Si la persona habló de otra cosa, respóndele brevemente y retoma la dirección.',
      ].join(' ');
    }
    case 'reintentar_verificacion':
      return 'Informa que vas a revisar la dirección y que continúan en breve. No descartes a la persona ni pidas otra vez la dirección.';
    case 'revision_zona':
      return `${valoresPrompt(ctx).asesor} debe confirmar si atiende ese sector, porque no está en su listado de zonas. Dilo con naturalidad y agradece la información. No ofrezcas ni menciones una llamada, no digas que la zona no se atiende, no des fechas ni prometas que alguien la contactará; invítala a escribir por aquí en unos días para retomar. Si habla de otra cosa, respóndele.`;
    case 'preguntar_misma_cita':
      return `Esta propiedad cumple los criterios y la persona ya tiene una llamada con ${valoresPrompt(ctx).asesor} por otra propiedad, el ${fechaYHora(ctx.cita_otro_caso.inicio, ctx.tenant.zona_horaria)}. Pregúntale, con tus palabras, si prefiere hablar de las dos propiedades en esa misma llamada o trabajarlas por separado. No ofrezcas horarios todavía.`;
    case 'ofrecer_agenda':
      return instruccionAgenda(ctx);
    case 'archivar':
      if (fueraDeCobertura(ev)) return instruccionReferencia(ctx, ev);
      return 'Ya se le informó a la persona que su caso no cumple las condiciones para continuar. Responde con cordialidad y brevedad a lo que diga. No expliques los criterios internos, no pidas más datos ni reabras la calificación.';
    case 'nutrir':
      return 'La persona cumple los criterios pero no tiene prisa; ya se le informó que quedó registrada. Responde con cordialidad y brevedad a lo que diga. No ofrezcas ni agendes citas ni horarios. Si dice que ahora sí quiere avanzar pronto, pregúntale en cuánto tiempo quiere concretar.';
    default:
      return 'Continúa la conversación según tus reglas.';
  }
}

// --- Retorno tras días sin contacto -----------------------------------------------------

const ESTADOS_AGENDA_PENDIENTE = new Set([
  'calificado_pendiente_agendamiento', 'seleccion_pendiente_confirmacion', 'sin_disponibilidad', 'error_agendamiento',
]);

function fechaYHora(iso, zona) {
  const opciones = { timeZone: zona, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' };
  return new Intl.DateTimeFormat('es-CO', opciones).format(new Date(iso)).replace(/[\u00a0\u202f]/g, ' ');
}

/**
 * Lo que quedó pendiente con quien regresa, calculado del estado y no del
 * LLM, o null si no hay nada que retomar (no calificado, cita ya pasada).
 */
function temaAbierto(ctx) {
  const asesor = valoresPrompt(ctx).asesor;
  const ahora = new Date((ctx.retorno && ctx.retorno.ahora) || Date.now());
  const cita = ctx.cita;
  if (cita && new Date(cita.inicio) > ahora) {
    if (cita.estado === 'seleccion_pendiente') return 'su solicitud de cita está pendiente de confirmación';
    if (['confirmada', 'reprogramada'].includes(cita.estado)) {
      return `tiene una reunión con ${asesor} el ${fechaYHora(cita.inicio, ctx.tenant.zona_horaria)}`;
    }
  }
  const estado = ctx.contacto.estado;
  if (ESTADOS_AGENDA_PENDIENTE.has(estado)) return `quedó pendiente agendar la reunión con ${asesor}`;
  if (estado === 'nutricion') {
    const plazo = Number((ctx.contacto.datos || {}).plazo_meses || (ctx.contacto.datos || {}).horizonte_compra_meses);
    return plazo > 0 ? `nos contó que pensaba concretar en unos ${plazo} meses` : 'quedó en avisarnos cuando quisiera avanzar';
  }
  if (['en_calificacion', 'informacion_incompleta'].includes(estado) && Object.keys(ctx.contacto.datos || {}).length > 1) {
    return ctx.rol.codigo === 'lucia'
      ? 'quedaron pendientes unos datos de su propiedad'
      : 'quedaron pendientes unos datos de lo que busca';
  }
  return null;
}

function instruccionRetorno(ctx) {
  const horas = Number(ctx.retorno.horas_sin_contacto) || 0;
  const tiempo = horas >= 48 ? `${Math.floor(horas / 24)} días` : `${horas} horas`;
  const tema = temaAbierto(ctx);
  return [
    `La persona vuelve a escribir después de ${tiempo} sin contacto. En un solo mensaje, de máximo dos frases:`,
    '1) salúdala con cordialidad por su nombre y dile que es un gusto saludarla de nuevo;',
    tema
      ? `2) recuérdale en pocas palabras lo que quedó pendiente: ${tema};`
      : '2) no menciones detalles de la conversación anterior;',
    '3) termina preguntándole en qué la puedes ayudar hoy.',
    'Si en su mensaje ya dijo qué necesita, no hagas esa pregunta: retoma lo que pidió. No ofrezcas horarios en este mensaje.',
  ].join(' ');
}

function solicitudRedaccion(ctx) {
  const ev = ctx.evaluacion || {};
  const sistema = rellenar(ctx.rol.prompt_sistema, valoresPrompt(ctx));
  const nombre = nombreParaDirigirse(ctx);
  const estado = [
    '## Estado de la conversación (lo calcula el sistema)',
    'El sistema ya registró los datos y evaluó la calificación en este turno; tú solo redactas el siguiente mensaje.',
    `- Ya te presentaste como asistente virtual: ${ctx.conversacion.identificado_como_virtual ? 'sí' : 'no'}.`,
    ctx.conversacion.identificado_como_virtual || !ctx.plantillas.inicio
      ? null
      : ctx.retorno
        ? `- Preséntate en pocas palabras como ${ctx.rol.nombre_visible}, asistente virtual de ${representado(ctx)}.`
        : `- Preséntate como en esta plantilla, sin repetir preguntas ya respondidas: "${ctx.plantillas.inicio}". Si la plantilla termina en una pregunta distinta del siguiente paso, omítela: haz una sola pregunta.`,
    nombre
      ? instruccionNombre(ctx, nombre)
      : '- Aún no sabes cómo se llama la persona: si el siguiente dato no es otro, pregúntale su nombre de forma natural.',
    `- Datos registrados: ${JSON.stringify(ctx.contacto.datos || {})}`,
    momentoDelDia(ctx),
    ctx.oportunidad && ctx.oportunidad.rol_anterior && ctx.oportunidad.rol_anterior !== ctx.rol.codigo
      ? `- La persona venía hablando con otra asistente sobre otra necesidad y ahora la atiendes tú. Si aún no lo hiciste, preséntate en una frase como ${ctx.rol.nombre_visible}, asistente virtual de ${representado(ctx)}, y continúa con el siguiente paso.`
      : null,
    ctx.oportunidad && ctx.oportunidad.anteriores > 0
      ? '- La persona ya tuvo otro caso con nosotros (otra propiedad o búsqueda). Los datos registrados son solo los de este caso: no los mezcles con lo hablado antes ni digas que una dirección nueva ya está registrada.'
      : null,
    // Solo mientras se piden datos: con el caso archivado, la lista de faltantes
    // hacía que el agente siguiera preguntando (relación con el inmueble, etc.).
    ev.accion === 'solicitar_datos'
      ? `- Acción: ${ev.accion}. Campos faltantes: ${(ev.campos_faltantes || []).join(', ') || 'ninguno'}.`
      : `- Acción: ${ev.accion || 'ninguna'}. No pidas más datos.`,
    `- Siguiente paso: ${ctx.retorno ? instruccionRetorno(ctx) : instruccionSiguientePaso(ctx, ev)}`,
    'Responde solo con el texto del mensaje para la persona, sin comillas ni explicaciones.',
  ].filter(Boolean).join('\n');

  return {
    model: modelo(ctx),
    temperature: 0.6,
    messages: [{ role: 'system', content: `${sistema}\n\n${estado}` }, ...mensajesHistorial(ctx)],
  };
}

// --- Redacción guiada (26 oct 2026) ----------------------------------------------------

// Datos que el LLM no escribe: viajan como marcadores {{clave}} y los rellena el código.
const DATOS_EXACTOS = new Set([
  'horarios_disponibles', 'horarios_alternativos', 'fecha', 'hora', 'zona_horaria', 'dia',
  'modalidad', 'comision_pct', 'enlace_agenda', 'video_url', 'video_minutos',
]);

/** Valores de los datos exactos (true) o de los demás (false); sin nulos. */
function soloDatos(valores, exactos) {
  return Object.fromEntries(Object.entries(valores)
    .filter(([k, v]) => DATOS_EXACTOS.has(k) === exactos && v !== undefined && v !== null));
}

const marcadores = (t) => (String(t).match(/\{\{\w+\}\}/g) || []);
const contar = (lista) => lista.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
const numerosDe = (t) => new Set(String(t).replace(/\{\{\w+\}\}/g, ' ').match(/\d+/g) || []);

/** Plantillas aprobadas por Meta (app.plantillas.requiere_aprobacion_meta): van literales. */
function esLiteral(ctx, clave) {
  return (ctx.plantillas_literales || []).includes(clave);
}

/**
 * Convierte la plantilla elegida por planificarRespuesta en una solicitud de
 * redacción: el LLM transmite la guía con sus palabras. Las plantillas de Meta
 * y las respuestas sin plantilla se devuelven sin cambios. Si la redacción
 * falla o no respeta los marcadores, interpretarRedaccion envía el texto literal.
 */
function guiarRespuesta(ctx, plan) {
  const rf = plan && plan.respuesta_fija;
  if (!rf || !rf.plantilla || !rf.guia || esLiteral(ctx, rf.plantilla)) return plan;
  return { ...plan, respuesta_fija: null, solicitud_llm: solicitudGuia(ctx, rf), guia: rf };
}

function solicitudGuia(ctx, rf) {
  const v = valoresPrompt(ctx);
  const sistema = ctx.rol
    ? rellenar(ctx.rol.prompt_sistema, v)
    : `Eres la asistente virtual de ${representado(ctx)} y atiendes por ${v.canal}. Escribes en español neutro, cordial y breve, tuteas, sin emojis. Nunca afirmas ser una persona.`;
  const nombre = nombreParaDirigirse(ctx);
  const instrucciones = [
    '## Mensaje que envías ahora (lo eligió el sistema)',
    `Guía: "${rf.guia}"`,
    '- Transmite ese concepto con tus propias palabras, como lo dirías en esta conversación; si la persona acaba de preguntar algo, respóndele eso primero. No copies la guía literal.',
    '- No quites ni agregues información, condiciones, promesas, cifras ni preguntas. Si la guía termina en una pregunta, termina con una pregunta equivalente.',
    marcadores(rf.guia).length
      ? `- Escribe cada marcador (${[...new Set(marcadores(rf.guia))].join(', ')}) tal cual, una vez y en el lugar que tenga sentido: el sistema lo reemplaza por el dato exacto. No escribas tú esos datos.`
      : null,
    nombre ? instruccionNombre(ctx, nombre).replace(' No le preguntes su nombre.', '') : null,
    REFERENCIAS.has(rf.plantilla) ? SENTIDO_REFERENCIA : null,
    momentoDelDia(ctx),
    'Responde solo con el texto del mensaje, sin comillas ni explicaciones.',
  ].filter(Boolean).join('\n');
  return {
    model: modelo(ctx),
    temperature: 0.6,
    messages: [{ role: 'system', content: `${sistema}\n\n${instrucciones}` }, ...mensajesHistorial(ctx)],
  };
}

/** Texto redactado con la guía, o null si no conserva los marcadores o trae cifras nuevas. */
function textoGuiado(redactado, guia) {
  const esperados = contar(marcadores(guia.guia));
  const usados = contar(marcadores(redactado));
  if (esperados.size !== usados.size || [...esperados].some(([k, n]) => usados.get(k) !== n)) return null;
  const permitidos = numerosDe(guia.guia);
  if ([...numerosDe(redactado)].some((n) => !permitidos.has(n))) return null;
  return rellenar(redactado, guia.datos || {});
}

/** Vacaciones del asesor en curso hoy (hora del tenant), o null. `ctx.ahora` permite fijar la fecha. */
function vacacionesVigentes(ctx) {
  const v = (((ctx.tenant && ctx.tenant.parametros) || {}).agenda || {}).vacaciones;
  if (!v || !v.desde || !v.hasta) return null;
  const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.tenant.zona_horaria, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(ctx.ahora || Date.now()));
  return hoy >= v.desde && hoy <= v.hasta ? v : null;
}

/**
 * Decide la respuesta del turno.
 * @returns {{ respuesta_fija: {texto, plantilla} | null, solicitud_llm: object | null, eventos: object[] }}
 */
function planificarRespuesta(ctx) {
  const p = ctx.plantillas || {};
  const comunes = ctx.rol || ctx.tenant ? { asesor: valoresPrompt(ctx).asesor, ciudades_cobertura: valoresPrompt(ctx).ciudades_cobertura } : {};
  // `guia` es la plantilla con los datos exactos aún como marcadores; `texto`, el mensaje literal.
  const fija = (clave, eventos = [], valores = {}) => {
    const todos = { ...comunes, ...valores };
    const guia = rellenar(p[clave], soloDatos(todos, false));
    return { respuesta_fija: { texto: rellenar(guia, todos), plantilla: clave, guia, datos: soloDatos(todos, true) }, solicitud_llm: null, eventos };
  };

  if (!ctx.rol) {
    if (p.seleccion_intencion) return fija('seleccion_intencion');
    return { respuesta_fija: { texto: RESPUESTA_SEGURA, plantilla: null }, solicitud_llm: null, eventos: [evento('error', null, 'planificar_respuesta', 'Falta la plantilla seleccion_intencion')] };
  }

  // Quien regresa tras días sin escribir recibe un saludo redactado, no una plantilla.
  // El primer mensaje del rol también se redacta: saluda, se presenta y, si aplica, pide permiso.
  if (ctx.retorno || !ctx.conversacion.identificado_como_virtual) {
    return { respuesta_fija: null, solicitud_llm: solicitudRedaccion(ctx), eventos: [] };
  }

  const ra = ctx.resultado_agenda;
  let claveAgenda = ra && PLANTILLA_POR_RESULTADO_AGENDA[ra.tipo];
  // Prioridad B (agendar a futuro): los primeros horarios se ofrecen con su plantilla.
  if (claveAgenda === 'calificado' && (ctx.evaluacion || {}).agendar_desde_dias !== undefined && p.calificado_futuro) claveAgenda = 'calificado_futuro';
  // En vacaciones del asesor (parametros.agenda.vacaciones) se explica por qué los horarios son después.
  const vac = vacacionesVigentes(ctx);
  if (['calificado', 'calificado_futuro'].includes(claveAgenda) && vac && p.calificado_vacaciones) claveAgenda = 'calificado_vacaciones';
  if (claveAgenda && p[claveAgenda]) {
    const encuentro = encuentroDe(ctx, ra.modalidad);
    // Horarios numerados: en WhatsApp también como lista para tocar; en Instagram, con emojis.
    const lineas = String(ra.texto || '').split('\n').filter((l) => /^\d+\.\s/.test(l));
    const conOpciones = (plan) => (lineas.length ? { ...plan, opciones: { tipo: 'horarios', titulos: lineas.map((l) => l.replace(/^\d+\.\s*/, '')) } } : plan);
    return conOpciones(fija(claveAgenda, [], {
      encuentro: encuentro.nombre,
      quien_contacta: encuentro.quien_contacta,
      horarios_disponibles: ra.texto,
      dia: ra.dia,
      horarios_alternativos: ra.texto,
      fecha: ra.fecha,
      hora: ra.hora,
      zona_horaria: ra.zona_texto || ra.zona_horaria,
      modalidad: ra.modalidad,
      retorno: vac && vac.retorno_texto,
    }));
  }

  const ev = ctx.evaluacion || {};
  const propuesta = planPropuesta(ctx, ev, fija);
  if (propuesta) return propuesta;
  const clave = PLANTILLA_POR_ACCION[ev.accion];
  const yaInformado = (ESTADO_YA_INFORMADO[ev.accion] && ctx.estado_anterior === ESTADO_YA_INFORMADO[ev.accion])
    // La dirección imprecisa se avisa con la plantilla una vez; después, aclaración redactada.
    || (ev.accion === 'aclarar_direccion' && ultimoFuePlantilla(ctx, clave));
  if (clave && p[clave] && !yaInformado) {
    // No calificados: si el tenant los nutre, mensaje cordial + dossier en vez de solo "no cumples".
    const referencia = ev.accion === 'archivar' && motivoReferencia(ev);
    if (referencia && p[referencia[1]]) return fija(referencia[1]);
    if (referencia && p.fuera_cobertura) return fija('fuera_cobertura');
    if (ev.accion === 'archivar' && soloArriendo(ev) && p.solo_venta) return fija('solo_venta');
    const nutrirNoCalificado = ev.accion === 'archivar' && nutreNoCalificados(ctx) && p.no_calificado_nutricion;
    const plan = fija(nutrirNoCalificado ? 'no_calificado_nutricion' : clave);
    if ((ev.accion === 'nutrir' || nutrirNoCalificado) && dossier(ctx)) plan.respuesta_fija.documento = dossier(ctx);
    return plan;
  }
  const opciones = opcionesDeCampo(ctx, ev);
  return { respuesta_fija: null, solicitud_llm: solicitudRedaccion(ctx), eventos: [], ...(opciones ? { opciones } : {}) };
}

// "10:00 a. m.", "3 p. m.", "15:30": horas en un mensaje.
const HORA = /\b\d{1,2}(:\d{2})?\s*(a|p)\.?\s?m\b\.?|\b\d{1,2}:\d{2}\b/i;

/**
 * Red de seguridad (AC 30): si el sistema no dio horarios en este turno y el
 * texto redactado trae horas, el LLM los inventó. Se descarta y se envía la
 * pregunta pendiente. Devuelve null si el texto es válido.
 */
function reemplazoSinHorarios(ctx, texto) {
  const ev = (ctx && ctx.evaluacion) || {};
  if (!ctx || ctx.retorno || !['solicitar_datos', 'presentar_propuesta'].includes(ev.accion) || !HORA.test(texto)) return null;
  if (ev.accion === 'presentar_propuesta') return '¿Hay algún punto que quieras aclarar antes de continuar?';
  const siguiente = (ev.campos_faltantes || [])[0];
  const pregunta = preguntaDeCampo(ctx, siguiente);
  if (pregunta) return pregunta;
  const campo = (ctx.rol.campos || []).find((c) => c.clave === siguiente);
  return campo ? `Para continuar, ¿me indicas ${campo.etiqueta.toLowerCase()}?` : RESPUESTA_SEGURA;
}

function interpretarRedaccion(respuesta, ctx, plan) {
  const r = contenidoOpenAI(respuesta);
  const guia = plan && plan.guia;
  if (guia) {
    const extra = { plantilla: guia.plantilla, ...(guia.documento ? { documento: guia.documento } : {}), ...(plan.opciones ? { opciones: plan.opciones } : {}) };
    const texto = r.error ? null : textoGuiado(r.contenido.replace(/^"(.*)"$/s, '$1'), guia);
    if (texto) return { texto, ...extra, eventos: [] };
    // La guía es un texto aprobado: ante una falla o una redacción que no la respeta, se envía literal.
    return {
      texto: guia.texto,
      ...extra,
      eventos: [r.error
        ? evento('error', 'openai', 'redactar_guia', r.error)
        : evento('advertencia', 'openai', 'redactar_guia', 'La redacción no conservó los datos de la plantilla; se envió el texto literal', { texto_descartado: r.contenido })],
    };
  }
  if (r.error) {
    return { texto: RESPUESTA_SEGURA, plantilla: null, eventos: [evento('error', 'openai', 'redactar_respuesta', r.error)] };
  }
  const texto = r.contenido.replace(/^"(.*)"$/s, '$1');
  const reemplazo = reemplazoSinHorarios(ctx, texto);
  if (reemplazo) {
    return {
      texto: reemplazo,
      plantilla: null,
      eventos: [evento('advertencia', 'openai', 'redactar_respuesta', 'La redacción ofrecía horarios que el sistema no dio; se reemplazó por la pregunta pendiente', { texto_descartado: texto })],
    };
  }
  return { texto, plantilla: null, ...(plan && plan.opciones ? { opciones: plan.opciones } : {}), eventos: [] };
}

module.exports = {
  RESPUESTA_SEGURA,
  primerNombre,
  temaAbierto,
  rellenar,
  solicitudClasificacion,
  interpretarClasificacion,
  solicitudExtraccion,
  interpretarExtraccion,
  evaluarTurno,
  planificarRespuesta,
  guiarRespuesta,
  interpretarRedaccion,
};
