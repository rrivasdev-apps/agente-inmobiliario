'use strict';

// Genera los flujos de n8n (n8n/agente-inmobiliario.json, n8n/reporte-no-calificados.json y
// n8n/sincronizar-barrios.json)
// a partir de src/ y prompts/.
// Uso: node scripts/generar-n8n.js [--check]
//   --check  falla si el archivo no está actualizado.
//
// Los nodos Code incrustan src/n8n/*.js y src/calificacion/evaluar.js, así la
// lógica que corre en n8n es la misma que prueban tests/*.test.js. La BD se
// usa solo a través de las funciones de supabase/migrations/0002_funciones_n8n.sql.

const fs = require('node:fs');
const path = require('node:path');

const raiz = path.resolve(__dirname, '..');
const leer = (...p) => fs.readFileSync(path.join(raiz, ...p), 'utf8');
const destino = path.join(raiz, 'n8n', 'agente-inmobiliario.json');

const RUTA_WEBHOOK = 'agente-inmobiliario/meta';

// --- Código incrustado ------------------------------------------------------------

// Cada módulo queda en su propio ámbito: `module.exports =` pasa a ser `return`.
function modulo(nombre, archivo) {
  const fuente = leer(archivo).replace(/^module\.exports = /m, 'return ');
  return `const ${nombre} = (function () {\n${fuente.trim()}\n})();`;
}

const MODULOS = {
  meta: () => modulo('meta', 'src/n8n/meta.js'),
  conversacion: () => modulo('conversacion', 'src/n8n/conversacion.js'),
  geocodificacion: () => modulo('geocodificacion', 'src/n8n/geocodificacion.js'),
  evaluar: () => modulo('evaluar', 'src/calificacion/evaluar.js'),
  agenda: () => modulo('agenda', 'src/n8n/agenda.js'),
  ghl: () => modulo('ghl', 'src/integraciones/gohighlevel.js'),
  reporte: () => modulo('reporte', 'src/n8n/reporte.js'),
  recordatorios: () => modulo('recordatorios', 'src/n8n/recordatorios.js'),
  barrios: () => modulo('barrios', 'src/cobertura/barrios.js'),
};

const B64 = "const b64 = (v) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');";

function codigo(modulos, cuerpo) {
  return [
    '// GENERADO por scripts/generar-n8n.js desde src/. Editar allí, no aquí.',
    ...modulos.map((m) => MODULOS[m]()),
    B64,
    '',
    cuerpo.trim(),
    '',
  ].join('\n');
}

// --- Fábrica de nodos ----------------------------------------------------------------

const nodos = [];
const conexiones = {};
let secuencia = 0;

function idNodo() {
  secuencia += 1;
  return `a91e0000-0000-4000-8000-${String(secuencia).padStart(12, '0')}`;
}

function nodo(nombre, tipo, version, posicion, parametros, extra = {}) {
  nodos.push({ parameters: parametros, id: idNodo(), name: nombre, type: tipo, typeVersion: version, position: posicion, ...extra });
  return nombre;
}

function conectar(desde, hacia, salida = 0) {
  conexiones[desde] = conexiones[desde] || { main: [] };
  while (conexiones[desde].main.length <= salida) conexiones[desde].main.push([]);
  conexiones[desde].main[salida].push({ node: hacia, type: 'main', index: 0 });
}

// n8n Cloud ejecuta los nodos Code en un "task runner" que a veces no responde
// a tiempo; el código es determinista, así que reintentar es seguro.
const REINTENTOS_CODE = { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 };

const code = (nombre, pos, modulos, cuerpo, porItem = true, nota) => nodo(
  nombre, 'n8n-nodes-base.code', 2, pos,
  { ...(porItem ? { mode: 'runOnceForEachItem' } : {}), jsCode: codigo(modulos, cuerpo) },
  { ...REINTENTOS_CODE, ...(nota ? { notes: nota, notesInFlow: true } : {}) },
);

const postgres = (nombre, pos, consulta) => nodo(
  nombre, 'n8n-nodes-base.postgres', 2.5, pos,
  { operation: 'executeQuery', query: `=${consulta}`, options: { queryBatching: 'independently' } },
  { notes: 'Credencial Postgres: Supabase agente-inmobiliario', alwaysOutputData: false },
);

// Las cargas útiles viajan en base64 para que ningún texto del usuario se
// interprete como SQL.
const jsonb = (campo = 'payload_b64') => `convert_from(decode('{{ $json.${campo} }}', 'base64'), 'UTF8')::jsonb`;
const llamada = (funcion) => `select app.${funcion}('{{ $json.t }}'::uuid, '{{ $json.c }}'::uuid, ${jsonb()}) as r`;

const si = (nombre, pos, expresion) => nodo(nombre, 'n8n-nodes-base.if', 2.2, pos, {
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
    conditions: [{
      id: idNodo(),
      leftValue: `={{ ${expresion} }}`,
      rightValue: '',
      operator: { type: 'boolean', operation: 'true', singleValue: true },
    }],
    combinator: 'and',
  },
  options: {},
});

const http = (nombre, pos, parametros, nota) => nodo(
  nombre, 'n8n-nodes-base.httpRequest', 4.2, pos,
  { ...parametros, options: { timeout: 30000, ...(parametros.options || {}) } },
  { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 1000, notes: nota, notesInFlow: true },
);

const openai = (nombre, pos, expresionCuerpo) => http(nombre, pos, {
  method: 'POST',
  url: 'https://api.openai.com/v1/chat/completions',
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'openAiApi',
  sendBody: true,
  specifyBody: 'json',
  jsonBody: `={{ JSON.stringify(${expresionCuerpo}) }}`,
}, 'Credencial: OpenAI');

const graph = (nombre, pos, nota) => http(nombre, pos, {
  method: 'POST',
  url: '={{ $json.envio.url }}',
  authentication: 'genericCredentialType',
  genericAuthType: 'httpHeaderAuth',
  sendBody: true,
  specifyBody: 'json',
  jsonBody: '={{ JSON.stringify($json.envio.cuerpo) }}',
}, nota);

// Contexto compacto para las llamadas a la BD: tenant (t), conversación (c).
const SALIDA_BD = (expresionCtx, expresionPayload) =>
  `const r = ${expresionCtx};\nreturn { json: { r, t: r.tenant.id, c: r.conversacion.id, payload_b64: b64(${expresionPayload}) } };`;

const x = (col) => col * 240;

// --- Verificación del webhook (GET) -------------------------------------------------

nodo('Meta: verificación (GET)', 'n8n-nodes-base.webhook', 2, [x(0), -400], {
  httpMethod: 'GET', path: RUTA_WEBHOOK, responseMode: 'responseNode', options: {},
}, { webhookId: 'b7c4e2a0-6f1d-4c3e-9a51-2d8f0e6b1c01' });

code('Preparar token', [x(1), -400], [], `
const q = $json.query || {};
return { json: { modo: q['hub.mode'] || '', challenge: q['hub.challenge'] || '', token_b64: b64(String(q['hub.verify_token'] || '')) } };
`);

postgres('Validar token', [x(2), -400],
  "select app.verificar_token_meta(convert_from(decode('{{ $json.token_b64 }}', 'base64'), 'UTF8')::jsonb #>> '{}') as valido");

si('¿Token válido?', [x(3), -400], "$json.valido === true && $('Preparar token').item.json.modo === 'subscribe'");

nodo('Responder challenge', 'n8n-nodes-base.respondToWebhook', 1.1, [x(4), -480], {
  respondWith: 'text', responseBody: "={{ $('Preparar token').item.json.challenge }}", options: { responseCode: 200 },
});
nodo('Responder 403', 'n8n-nodes-base.respondToWebhook', 1.1, [x(4), -320], {
  respondWith: 'text', responseBody: 'Forbidden', options: { responseCode: 403 },
});

conectar('Meta: verificación (GET)', 'Preparar token');
conectar('Preparar token', 'Validar token');
conectar('Validar token', '¿Token válido?');
conectar('¿Token válido?', 'Responder challenge', 0);
conectar('¿Token válido?', 'Responder 403', 1);

// --- Eventos (POST) ------------------------------------------------------------------

nodo('Meta: eventos (POST)', 'n8n-nodes-base.webhook', 2, [x(0), 0], {
  httpMethod: 'POST', path: RUTA_WEBHOOK, responseMode: 'onReceived', options: { rawBody: true },
}, { webhookId: 'b7c4e2a0-6f1d-4c3e-9a51-2d8f0e6b1c02' });

// Meta envía varios avisos de estado (sent, delivered, read) por cada respuesta.
// Se descartan aquí, con una expresión y sin nodos Code, para no saturar el
// task runner de n8n Cloud. normalizarWebhook hace el filtro fino después.
// Números que nunca reciben respuesta: bots automáticos que contestan a cada mensaje y
// dejan a Lucía en un bucle sin fin. 573112000000 es el bot de atención del operador de
// la línea del agente: el 2 dic 2026 generó ~900 ejecuciones por hora durante 14 horas.
const NUMEROS_IGNORADOS = ['573112000000'];
const EXPRESION_TRAE_MENSAJES = "(($json.body || {}).entry || []).some(e => (e.changes || []).some(c => c.field === 'comments' || ((c.value || {}).messages || []).length > 0) || (e.messaging || []).some(m => !!m.message && !m.message.is_echo))"
  + ` && !(($json.body || {}).entry || []).some(e => (e.changes || []).some(c => ((c.value || {}).messages || []).some(m => ${JSON.stringify(NUMEROS_IGNORADOS).replace(/"/g, "'")}.includes(m.from))))`;
si('¿Trae mensajes?', [x(0), 200], EXPRESION_TRAE_MENSAJES);

code('Preparar firma', [x(1), 0], ['meta'], `
const entrada = $input.first();
let crudo;
try {
  crudo = await this.helpers.getBinaryDataBuffer(0, 'data');
} catch (e) {
  crudo = Buffer.from('');   // sin cuerpo crudo la firma no puede validar
}
return [{ json: meta.prepararFirma(crudo, entrada.json.headers) }];
`, false, 'La firma se compara en Supabase con el secreto de Vault "meta_app_secret".');

postgres('Verificar firma', [x(2), 0],
  "select app.verificar_firma_meta(decode('{{ $json.cuerpo_b64 }}', 'base64'), '{{ $json.firma }}') as valida");

si('¿Firma válida?', [x(3), 0], '$json.valida === true');

code('Rechazar firma inválida', [x(4), 160], [], `
throw new Error('Webhook de Meta con firma inválida o sin secreto configurado en Vault: se descarta.');
`, false);
Object.assign(nodos.at(-1), { retryOnFail: false });

code('Normalizar eventos de Meta', [x(4), 0], ['meta'], `
const cuerpo = $('Meta: eventos (POST)').first().json.body;
return meta.normalizarWebhook(cuerpo).map((m) => ({ json: { ...m, payload_b64: b64(m) } }));
`, false);

postgres('Registrar mensaje entrante', [x(5), 0], `select app.recibir_mensaje(${jsonb()}) as r`);

si('¿Mensaje nuevo?', [x(6), 0], "$json.r.estado === 'ok'");
si('¿Comentario?', [x(7), 240], "$json.r.estado === 'comentario' && !!$json.r.texto");

code('Preparar respuesta a comentario', [x(8), 240], ['meta'], `
return { json: { envio: meta.solicitudRespuestaComentario($json.r.comentario_id, $json.r.texto) } };
`);
graph('Instagram: responder comentario', [x(9), 240], 'Credencial Header Auth: Meta Instagram');

conectar('Meta: eventos (POST)', '¿Trae mensajes?');
conectar('¿Trae mensajes?', 'Preparar firma', 0);
conectar('Preparar firma', 'Verificar firma');
conectar('Verificar firma', '¿Firma válida?');
conectar('¿Firma válida?', 'Normalizar eventos de Meta', 0);
conectar('¿Firma válida?', 'Rechazar firma inválida', 1);
conectar('Normalizar eventos de Meta', 'Registrar mensaje entrante');
conectar('Registrar mensaje entrante', '¿Mensaje nuevo?');
conectar('¿Mensaje nuevo?', '¿Tiene rol?', 0);
conectar('¿Mensaje nuevo?', '¿Comentario?', 1);
conectar('¿Comentario?', 'Preparar respuesta a comentario', 0);
conectar('Preparar respuesta a comentario', 'Instagram: responder comentario');

// --- Clasificación de intención --------------------------------------------------------

si('¿Tiene rol?', [x(7), -80], '!!$json.r.rol');

code('Preparar clasificación', [x(8), -320], ['conversacion'], `
const PROMPT_CLASIFICADOR = ${JSON.stringify(leer('prompts', 'clasificador.md').trim())};
return { json: { r: $json.r, solicitud: conversacion.solicitudClasificacion($json.r, PROMPT_CLASIFICADOR) } };
`);
openai('OpenAI: clasificar intención', [x(9), -320], '$json.solicitud');
code('Interpretar intención', [x(10), -320], ['conversacion'],
  SALIDA_BD("$('Preparar clasificación').item.json.r", 'conversacion.interpretarClasificacion($json)'));
postgres('Asignar rol', [x(11), -320], llamada('asignar_rol'));
si('¿Rol asignado?', [x(12), -320], '!!$json.r.rol');

conectar('¿Tiene rol?', 'Preparar extracción', 0);
conectar('¿Tiene rol?', 'Preparar clasificación', 1);
conectar('Preparar clasificación', 'OpenAI: clasificar intención');
conectar('OpenAI: clasificar intención', 'Interpretar intención');
conectar('Interpretar intención', 'Asignar rol');
conectar('Asignar rol', '¿Rol asignado?');
conectar('¿Rol asignado?', 'Preparar extracción', 0);
conectar('¿Rol asignado?', 'Planificar respuesta', 1);

// --- Extracción, verificación y evaluación ---------------------------------------------

code('Preparar extracción', [x(13), -80], ['conversacion'], `
return { json: { r: $json.r, solicitud: conversacion.solicitudExtraccion($json.r) } };
`);
openai('OpenAI: extraer datos', [x(14), -80], '$json.solicitud');
code('Interpretar extracción', [x(15), -80], ['conversacion'],
  SALIDA_BD("$('Preparar extracción').item.json.r", 'conversacion.interpretarExtraccion($json, r)'));
postgres('Registrar datos', [x(16), -80], llamada('registrar_datos_y_seleccion'));
si('¿Verificar dirección?', [x(17), -80], '$json.r.verificacion_pendiente === true');

code('Preparar geocodificación', [x(18), -240], ['geocodificacion'], `
const r = $json.r;
return { json: { r, solicitud: geocodificacion.solicitudGeocodificacion(r.direccion_a_verificar, r.integraciones.geocodificacion) } };
`);
http('Google Maps: geocodificar', [x(19), -240], {
  method: 'GET',
  url: '={{ $json.solicitud.url }}',
  authentication: 'genericCredentialType',
  genericAuthType: 'httpQueryAuth',
  sendQuery: true,
  specifyQuery: 'json',
  jsonQuery: '={{ JSON.stringify($json.solicitud.consulta) }}',
}, 'Credencial Query Auth: Google Maps (parámetro "key")');
code('Clasificar dirección', [x(20), -240], ['geocodificacion'],
  SALIDA_BD("$('Preparar geocodificación').item.json.r", "geocodificacion.clasificarGeocodificacion($json, $('Preparar geocodificación').item.json.r.contacto.datos.ciudad)"));
postgres('Registrar verificación', [x(21), -240], llamada('registrar_verificacion'));

code('Evaluar calificación', [x(22), -80], ['evaluar', 'barrios', 'conversacion'],
  SALIDA_BD('$json.r', 'conversacion.evaluarTurno(r, evaluar.evaluarCalificacion, barrios.resolverBarrio)'));
postgres('Guardar evaluación', [x(23), -80], llamada('guardar_evaluacion'));

conectar('Preparar extracción', 'OpenAI: extraer datos');
conectar('OpenAI: extraer datos', 'Interpretar extracción');
conectar('Interpretar extracción', 'Registrar datos');
conectar('Registrar datos', '¿Verificar dirección?');
conectar('¿Verificar dirección?', 'Preparar geocodificación', 0);
conectar('¿Verificar dirección?', 'Evaluar calificación', 1);
conectar('Preparar geocodificación', 'Google Maps: geocodificar');
conectar('Google Maps: geocodificar', 'Clasificar dirección');
conectar('Clasificar dirección', 'Registrar verificación');
conectar('Registrar verificación', 'Evaluar calificación');
conectar('Evaluar calificación', 'Guardar evaluación');
conectar('Guardar evaluación', 'Planificar agenda');

// --- Agendamiento con GoHighLevel -------------------------------------------------------
// ofrecer:  upsert del contacto -> horarios libres -> app.registrar_oferta
// reservar: crear cita -> app.registrar_cita (si el horario se ocupó, vuelve a ofrecer)

// Las llamadas a GoHighLevel devuelven { statusCode, body } sin fallar en 4xx/5xx:
// src/integraciones/gohighlevel.js clasifica el error.
const ghlHttp = (nombre, pos, metodo, extra = {}) => {
  const conCuerpo = metodo !== 'GET';
  const n = http(nombre, pos, {
    method: metodo,
    url: '={{ ($json.solicitud || {}).url || "" }}',
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    sendHeaders: true,
    specifyHeaders: 'json',
    jsonHeaders: '={{ JSON.stringify(($json.solicitud || {}).cabeceras || {}) }}',
    ...(conCuerpo
      ? { sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify(($json.solicitud || {}).cuerpo || {}) }}' }
      : { sendQuery: true, specifyQuery: 'json', jsonQuery: '={{ JSON.stringify(($json.solicitud || {}).consulta || {}) }}' }),
    options: { response: { response: { fullResponse: true, neverError: true } } },
  }, 'Credencial Header Auth: GoHighLevel (Authorization: Bearer <Private Integration Token>)');
  Object.assign(nodos.at(-1), extra);
  return n;
};

const AG = 340; // fila de los nodos de agendamiento

code('Planificar agenda', [x(24), -80], ['agenda'], `
const datos = $('Registrar datos').item.json.r;
return { json: { r: $json.r, plan: agenda.planificarAgenda($json.r, datos.seleccion, datos.preferencia_horario || null) } };
`);
si('¿Agendar ahora?', [x(25), -80], '!!$json.plan.paso');
si('¿Nota para el asesor?', [x(25), AG - 160], "$json.plan.paso === 'nota'");
si('¿Reservar?', [x(25), AG], "$json.plan.paso === 'reservar'");

code('Preparar contacto GHL', [x(26), AG + 160], ['agenda', 'ghl'], `
const s = agenda.solicitudContacto($json.r, ghl);
return { json: { r: $json.r, plan: $json.plan, solicitud: s.solicitud, error: s.error } };
`);
ghlHttp('GHL: registrar contacto', [x(27), AG + 160], 'POST');
code('Preparar horarios', [x(28), AG + 160], ['agenda', 'ghl'], `
// Llega del upsert del contacto o de una reserva cuyo horario ya se ocupó.
let r, ghlId = null, error = null, motivo = 'ofrecidos', preferencia = null;
if ($json.r) {
  r = $json.r;
  ghlId = r.contacto.ghl_contact_id;
  motivo = 'agotado';
} else {
  const previo = $('Preparar contacto GHL').item.json;
  r = previo.r;
  preferencia = (previo.plan && previo.plan.preferencia) || null;
  const c = previo.error ? { ghl_contact_id: null, error: previo.error } : agenda.interpretarContacto($json, ghl);
  ghlId = c.ghl_contact_id;
  error = c.error;
}
const s = error ? { solicitud: null, error } : agenda.solicitudHorarios(r, ghl, new Date(), preferencia);
return { json: { r, ghl_contact_id: ghlId, motivo, preferencia, solicitud: s.solicitud, error: s.error } };
`);
ghlHttp('GHL: horarios libres', [x(29), AG + 160], 'GET');
code('Interpretar horarios', [x(30), AG + 160], ['agenda', 'ghl'], `
const previo = $('Preparar horarios').item.json;
const r = previo.r;
const h = previo.error ? { ofrecidos: [], texto: '', error: previo.error } : agenda.interpretarHorarios($json, r, ghl, new Date(), previo.preferencia);
return { json: { r, t: r.tenant.id, c: r.conversacion.id, payload_b64: b64({ ghl_contact_id: previo.ghl_contact_id, motivo: previo.motivo, ...h }) } };
`);
postgres('Registrar oferta', [x(31), AG + 160], llamada('registrar_oferta'));

code('Preparar reserva', [x(26), AG], ['agenda', 'ghl'], `
const s = agenda.solicitudReserva($json.r, $json.plan, ghl);
return { json: { r: $json.r, plan: $json.plan, solicitud: s.solicitud, error: s.error } };
`);
// AC 40: antes de crear, se buscan las citas del contacto para no duplicar una
// que un intento anterior ya creó en GoHighLevel pero no quedó registrada.
code('Preparar consulta de citas', [x(26), AG + 80], ['agenda', 'ghl'], `
const s = $json.error ? { solicitud: null } : agenda.solicitudCitasPrevias($json.r, ghl);
return { json: { solicitud: s.solicitud } };
`);
ghlHttp('GHL: citas del contacto', [x(27), AG + 80], 'GET');
code('Buscar cita existente', [x(28), AG + 80], ['agenda', 'ghl'], `
const previo = $('Preparar reserva').item.json;
const existente = previo.error ? null : agenda.citaYaCreada($json, previo.r, previo.plan, ghl);
return { json: { ...previo, existente } };
`);
si('¿Cita ya creada?', [x(29), AG + 80], '!!$json.existente');
// Sin reintento automático: repetir un POST que sí llegó crearía otra cita.
ghlHttp('GHL: crear cita', [x(27), AG], 'POST', { retryOnFail: false });
code('Interpretar reserva', [x(28), AG], ['agenda', 'ghl'], `
const previo = $('Preparar reserva').item.json;
const r = previo.r;
// Llega de "GHL: crear cita" o, si la cita ya existía, de "¿Cita ya creada?".
const respuesta = $json.existente || $json;
return { json: { r, t: r.tenant.id, c: r.conversacion.id, payload_b64: b64(agenda.interpretarReserva(respuesta, r, previo.plan, previo, ghl)) } };
`);
postgres('Registrar cita', [x(29), AG], llamada('registrar_cita'));

// Otra propiedad que se revisa en la reunión ya agendada: nota para el asesor.
code('Preparar nota GHL', [x(26), AG - 160], ['agenda', 'ghl'], `
const s = agenda.solicitudNota($json.r, ghl);
return { json: { r: $json.r, solicitud: s.solicitud, error: s.error } };
`);
ghlHttp('GHL: nota para el asesor', [x(27), AG - 160], 'POST', { retryOnFail: false });
code('Interpretar nota', [x(28), AG - 160], ['agenda', 'ghl'], `
const previo = $('Preparar nota GHL').item.json;
const r = previo.r;
return { json: { r, t: r.tenant.id, c: r.conversacion.id, payload_b64: b64({ ...agenda.interpretarNota($json, previo, ghl), evaluacion: r.evaluacion }) } };
`);
postgres('Registrar nota', [x(29), AG - 160], llamada('registrar_nota_asesor'));
si('¿Horario agotado?', [x(30), AG], "$json.r.resultado_agenda && $json.r.resultado_agenda.tipo === 'agotado'");

conectar('Planificar agenda', '¿Agendar ahora?');
conectar('¿Agendar ahora?', '¿Nota para el asesor?', 0);
conectar('¿Nota para el asesor?', 'Preparar nota GHL', 0);
conectar('¿Nota para el asesor?', '¿Reservar?', 1);
conectar('Preparar nota GHL', 'GHL: nota para el asesor');
conectar('GHL: nota para el asesor', 'Interpretar nota');
conectar('Interpretar nota', 'Registrar nota');
conectar('Registrar nota', 'Planificar respuesta');
conectar('¿Agendar ahora?', 'Planificar respuesta', 1);
conectar('¿Reservar?', 'Preparar reserva', 0);
conectar('¿Reservar?', 'Preparar contacto GHL', 1);
conectar('Preparar contacto GHL', 'GHL: registrar contacto');
conectar('GHL: registrar contacto', 'Preparar horarios');
conectar('Preparar horarios', 'GHL: horarios libres');
conectar('GHL: horarios libres', 'Interpretar horarios');
conectar('Interpretar horarios', 'Registrar oferta');
conectar('Registrar oferta', 'Planificar respuesta');
conectar('Preparar reserva', 'Preparar consulta de citas');
conectar('Preparar consulta de citas', 'GHL: citas del contacto');
conectar('GHL: citas del contacto', 'Buscar cita existente');
conectar('Buscar cita existente', '¿Cita ya creada?');
conectar('¿Cita ya creada?', 'Interpretar reserva', 0);
conectar('¿Cita ya creada?', 'GHL: crear cita', 1);
conectar('GHL: crear cita', 'Interpretar reserva');
conectar('Interpretar reserva', 'Registrar cita');
conectar('Registrar cita', '¿Horario agotado?');
conectar('¿Horario agotado?', 'Preparar horarios', 0);
conectar('¿Horario agotado?', 'Planificar respuesta', 1);

// --- Respuesta y envío ------------------------------------------------------------------

code('Planificar respuesta', [x(32), -80], ['conversacion'], `
// planificarRespuesta elige la plantilla; guiarRespuesta la deja literal (Meta) o la manda a redactar.
return { json: { r: $json.r, plan: conversacion.guiarRespuesta($json.r, conversacion.planificarRespuesta($json.r)) } };
`);
si('¿Respuesta fija?', [x(33), -80], '!!$json.plan.respuesta_fija');
openai('OpenAI: redactar respuesta', [x(34), -240], '$json.plan.solicitud_llm');
code('Interpretar redacción', [x(35), -240], ['conversacion'], `
const previo = $('Planificar respuesta').item.json;
const redaccion = conversacion.interpretarRedaccion($json, previo.r, previo.plan);
return { json: { r: previo.r, respuesta: { ...redaccion, eventos: [...previo.plan.eventos, ...redaccion.eventos] } } };
`);

code('Preparar envío', [x(36), -80], ['meta'], `
const respuesta = $json.respuesta || { ...$json.plan.respuesta_fija, opciones: $json.plan.opciones, eventos: $json.plan.eventos };
const retraso = ((($json.r.tenant || {}).parametros || {}).conversacion || {}).retraso_escritura;
return { json: {
  r: $json.r,
  respuesta,
  envio: meta.solicitudEnvio($json.r, respuesta.texto, respuesta.documento, respuesta.opciones),
  espera_s: meta.segundosEscritura(respuesta.texto, retraso),
} };
`);
// Pausa proporcional al largo del mensaje, para que no parezca prehecho (parametros.conversacion.retraso_escritura).
nodo('Simular escritura', 'n8n-nodes-base.wait', 1.1, [x(36), 120], { amount: '={{ $json.espera_s }}', unit: 'seconds' });
si('¿WhatsApp?', [x(37), -80], "$json.r.canal.tipo === 'whatsapp'");
graph('WhatsApp: enviar', [x(38), -240], 'Credencial Header Auth: Meta WhatsApp');
graph('Instagram: enviar', [x(38), 80], 'Credencial Header Auth: Meta Instagram');
code('Resultado del envío', [x(39), -80], ['meta'], `
const previo = $('Preparar envío').item.json;
const envio = meta.interpretarEnvio($json);
const p = { texto: previo.respuesta.texto, plantilla: previo.respuesta.plantilla, eventos: previo.respuesta.eventos, ...envio };
return { json: { t: previo.r.tenant.id, c: previo.r.conversacion.id, payload_b64: b64(p) } };
`);
postgres('Registrar respuesta', [x(40), -80], llamada('registrar_respuesta'));

conectar('Planificar respuesta', '¿Respuesta fija?');
conectar('¿Respuesta fija?', 'Preparar envío', 0);
conectar('¿Respuesta fija?', 'OpenAI: redactar respuesta', 1);
conectar('OpenAI: redactar respuesta', 'Interpretar redacción');
conectar('Interpretar redacción', 'Preparar envío');
conectar('Preparar envío', 'Simular escritura');
conectar('Simular escritura', '¿WhatsApp?');
conectar('¿WhatsApp?', 'WhatsApp: enviar', 0);
conectar('¿WhatsApp?', 'Instagram: enviar', 1);
conectar('WhatsApp: enviar', 'Resultado del envío');
conectar('Instagram: enviar', 'Resultado del envío');
conectar('Resultado del envío', 'Registrar respuesta');

// --- Salida ---------------------------------------------------------------------------------

const flujo = {
  name: 'Agente inmobiliario: Meta (Lucía y Sonia)',
  nodes: [...nodos],
  connections: { ...conexiones },
  settings: { executionOrder: 'v1' },
};

// --- Flujo 2: reporte semanal de leads no calificados ----------------------------------------
// Los lunes a las 7:50 (hora de Bogotá) envía a los destinatarios de
// parametros.reporte_no_calificados de cada tenant los leads no calificados
// (con motivo) y los de prioridad baja de los últimos `dias`.

nodos.length = 0;
for (const k of Object.keys(conexiones)) delete conexiones[k];
secuencia = 100;

nodo('Cada lunes 7:50', 'n8n-nodes-base.scheduleTrigger', 1.2, [x(0), 0], {
  rule: { interval: [{ field: 'weeks', weeksInterval: 1, triggerAtDay: [1], triggerAtHour: 7, triggerAtMinute: 50 }] },
});
nodo('Ejecutar ahora', 'n8n-nodes-base.manualTrigger', 1, [x(0), 200], {});
postgres('Reportes por tenant', [x(1), 100], 'select app.reportes_no_calificados() as r');
code('Armar correo', [x(2), 100], ['reporte'], `
return { json: reporte.armarReporte($json.r) };
`);
si('¿Hay destinatarios?', [x(3), 100], '$json.enviar === true');
nodo('Enviar reporte', 'n8n-nodes-base.gmail', 2.1, [x(4), 100], {
  sendTo: '={{ $json.para }}',
  subject: '={{ $json.asunto }}',
  emailType: 'html',
  message: '={{ $json.html }}',
  options: { appendAttribution: false },
}, { notes: 'Credencial: Gmail (OAuth2) de la cuenta que envía el reporte', notesInFlow: true });

conectar('Cada lunes 7:50', 'Reportes por tenant');
conectar('Ejecutar ahora', 'Reportes por tenant');
conectar('Reportes por tenant', 'Armar correo');
conectar('Armar correo', '¿Hay destinatarios?');
conectar('¿Hay destinatarios?', 'Enviar reporte', 0);

const flujoReporte = {
  name: 'Agente inmobiliario: reporte semanal de no calificados',
  nodes: [...nodos],
  connections: { ...conexiones },
  settings: { executionOrder: 'v1', timezone: 'America/Bogota' },
};

// --- Flujo 3: sincronizar barrios atendidos desde la hoja de Google ---------------------------
// Solo cuando un admin lo pide desde el panel (o «Ejecutar ahora» en n8n): lee la hoja que
// edita el equipo (config/tenants/<t>/tenant.json → hoja_barrios) y actualiza
// app.barrios_cobertura (docs/cobertura.md). Fue cada 15 minutos y luego diaria; desde el
// 2 dic 2026 no hay disparo programado: los cambios de la hoja llegan cuando Javier pulsa
// «Sincronizar ahora». Si la hoja llega vacía o incompleta, app.sincronizar_barrios lo
// rechaza y la ejecución queda en error.

nodos.length = 0;
for (const k of Object.keys(conexiones)) delete conexiones[k];
secuencia = 200;

const tenantBarrios = JSON.parse(leer('config', 'tenants', 'javier-nunez', 'tenant.json'));
const hoja = tenantBarrios.hoja_barrios;

nodo('Ejecutar ahora', 'n8n-nodes-base.manualTrigger', 1, [x(0), 200], {});
// Pedido del panel: lo envía la BD (app.solicitar_sincronizacion_barrios, migración 0023)
// con el token de Vault en X-Token. Responde enseguida; la sincronización sigue después.
nodo('Pedido del panel', 'n8n-nodes-base.webhook', 2, [x(0), -300], {
  httpMethod: 'POST', path: 'agente-inmobiliario/barrios', responseMode: 'onReceived', options: {},
}, { webhookId: 'b7c4e2a0-6f1d-4c3e-9a51-2d8f0e6b1c03' });
nodo('Preparar token del panel', 'n8n-nodes-base.set', 3.4, [x(1), -300], {
  mode: 'manual',
  assignments: { assignments: [{ id: 'token', name: 'token_b64', type: 'string',
    value: "={{ JSON.stringify(String(($json.headers || {})['x-token'] || '')).base64Encode() }}" }] },
  options: {},
});
postgres('Validar token del panel', [x(2), -300],
  "select app.verificar_token_barrios(convert_from(decode('{{ $json.token_b64 }}', 'base64'), 'UTF8')::jsonb #>> '{}') as valido");
si('¿Pedido válido?', [x(3), -300], '$json.valido === true');
// Un rango sin nombre de pestaña ("A:Z") lee la primera pestaña: no depende de su
// id ni de su nombre, que el equipo puede cambiar.
nodo('Leer hoja de barrios', 'n8n-nodes-base.httpRequest', 4.2, [x(1), 100], {
  method: 'GET',
  url: `https://sheets.googleapis.com/v4/spreadsheets/${hoja.spreadsheet_id}/values/A:Z`,
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'googleSheetsOAuth2Api',
  options: { timeout: 30000 },
}, {
  retryOnFail: true, maxTries: 2, waitBetweenTries: 5000,
  notes: 'Credencial: Google Sheets (OAuth2) con acceso a la hoja', notesInFlow: true,
});
code('Preparar filas', [x(2), 100], ['barrios'], `
// Una hoja vacía produce 0 filas: app.sincronizar_barrios la rechaza y la ejecución queda en error.
const filas = barrios.filasDesdeValores($input.first().json.values);
const r = barrios.prepararSincronizacion(filas);
return [{ json: { filas_b64: b64(r.filas), advertencias_b64: b64(r.advertencias), filas: r.filas.length, advertencias: r.advertencias.length } }];
`, false);
postgres('Sincronizar en Supabase', [x(3), 100],
  `select app.sincronizar_barrios('${tenantBarrios.slug}', ${jsonb('filas_b64')}, ${jsonb('advertencias_b64')}) as r`);

conectar('Ejecutar ahora', 'Leer hoja de barrios');
conectar('Pedido del panel', 'Preparar token del panel');
conectar('Preparar token del panel', 'Validar token del panel');
conectar('Validar token del panel', '¿Pedido válido?');
conectar('¿Pedido válido?', 'Leer hoja de barrios', 0);
conectar('Leer hoja de barrios', 'Preparar filas');
conectar('Preparar filas', 'Sincronizar en Supabase');

const flujoBarrios = {
  name: 'Agente inmobiliario: sincronizar barrios atendidos',
  nodes: [...nodos],
  connections: { ...conexiones },
  settings: { executionOrder: 'v1', timezone: 'America/Bogota' },
};

// --- Flujo 4: recordatorio diario de prioridad B -------------------------------------------
// Cada día a las 7:40 (hora de Bogotá) envía por correo a los destinatarios del
// reporte los propietarios de prioridad B cuya fecha estimada de venta está a
// parametros.prioridad.recordatorio_meses_antes meses, y deja constancia en
// app.eventos para no repetirlos (migración 0018).

nodos.length = 0;
for (const k of Object.keys(conexiones)) delete conexiones[k];
secuencia = 300;

nodo('Cada día 7:40', 'n8n-nodes-base.scheduleTrigger', 1.2, [x(0), 0], {
  rule: { interval: [{ field: 'days', daysInterval: 1, triggerAtHour: 7, triggerAtMinute: 40 }] },
});
nodo('Ejecutar ahora', 'n8n-nodes-base.manualTrigger', 1, [x(0), 200], {});
postgres('Recordatorios por tenant', [x(1), 100], 'select app.recordatorios_prioridad_b() as r');
code('Armar correo', [x(2), 100], ['recordatorios'], `
return { json: recordatorios.armarRecordatorio($json.r) };
`);
si('¿Hay a quién avisar?', [x(3), 100], '$json.enviar === true');
nodo('Enviar recordatorio', 'n8n-nodes-base.gmail', 2.1, [x(4), 100], {
  sendTo: '={{ $json.para }}',
  subject: '={{ $json.asunto }}',
  emailType: 'html',
  message: '={{ $json.html }}',
  options: { appendAttribution: false },
}, { notes: 'Credencial: Gmail (OAuth2) de la cuenta que envía el reporte', notesInFlow: true });
// Se marca solo lo que se envió: si el correo falla, el recordatorio sale al día siguiente.
postgres('Marcar enviados', [x(5), 100],
  "select app.marcar_recordatorios_prioridad_b('{{ $('Armar correo').item.json.tenant_id }}'::uuid, "
  + "convert_from(decode('{{ $('Armar correo').item.json.contactos_b64 }}', 'base64'), 'UTF8')::jsonb) as r");

conectar('Cada día 7:40', 'Recordatorios por tenant');
conectar('Ejecutar ahora', 'Recordatorios por tenant');
conectar('Recordatorios por tenant', 'Armar correo');
conectar('Armar correo', '¿Hay a quién avisar?');
conectar('¿Hay a quién avisar?', 'Enviar recordatorio', 0);
conectar('Enviar recordatorio', 'Marcar enviados');

const flujoRecordatorios = {
  name: 'Agente inmobiliario: recordatorio de prioridad B',
  nodes: [...nodos],
  connections: { ...conexiones },
  settings: { executionOrder: 'v1', timezone: 'America/Bogota' },
};

const SALIDAS = [
  [destino, flujo],
  [path.join(raiz, 'n8n', 'reporte-no-calificados.json'), flujoReporte],
  [path.join(raiz, 'n8n', 'sincronizar-barrios.json'), flujoBarrios],
  [path.join(raiz, 'n8n', 'recordatorio-prioridad-b.json'), flujoRecordatorios],
];

if (require.main === module) {
  const desactualizados = [];
  for (const [archivo, f] of SALIDAS) {
    const contenido = `${JSON.stringify(f, null, 2)}\n`;
    const rel = path.relative(raiz, archivo);
    if (process.argv.includes('--check')) {
      const actual = fs.existsSync(archivo) ? fs.readFileSync(archivo, 'utf8') : '';
      if (actual !== contenido) desactualizados.push(rel);
    } else {
      fs.mkdirSync(path.dirname(archivo), { recursive: true });
      fs.writeFileSync(archivo, contenido);
      console.log(`Generado ${rel}`);
    }
  }
  if (desactualizados.length) {
    console.error(`${desactualizados.join(', ')} no está actualizado. Ejecuta: node scripts/generar-n8n.js`);
    process.exit(1);
  }
  if (process.argv.includes('--check')) console.log('Flujos de n8n actualizados.');
}

module.exports = { flujo, flujoReporte, flujoBarrios, flujoRecordatorios, EXPRESION_TRAE_MENSAJES };
