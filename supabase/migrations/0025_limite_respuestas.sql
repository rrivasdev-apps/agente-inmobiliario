-- Límite de respuestas por contacto (2 dic 2026).
--
-- Lucía entró en un bucle con el bot automático del operador de la línea: cada
-- respuesta suya provocaba otro menú del bot, ~900 ejecuciones de n8n por hora
-- durante horas. app.recibir_mensaje ahora registra el mensaje entrante pero
-- devuelve estado 'limite_respuestas' (n8n no responde) cuando el agente ya envió
-- conversacion.limite_respuestas.maximo respuestas a ese contacto en los últimos
-- ventana_minutos. Deja un aviso en app.eventos y el contacto queda silenciado
-- pausa_horas o hasta que alguien marque el aviso como resuelto.
-- Sin el parámetro: 20 respuestas en 10 minutos, pausa de 24 horas. maximo = 0 lo desactiva.

create index if not exists eventos_limite_respuestas
  on app.eventos (tenant_id, entidad_id, creado_en desc) where operacion = 'limite_respuestas';

create or replace function app.recibir_mensaje(p jsonb)
returns jsonb
language plpgsql
as $$
declare
  v_tipo      app.tipo_canal := (p->>'tipo_canal')::app.tipo_canal;
  v_canal     app.canales;
  v_telefono  text;
  v_contacto  uuid;
  v_conv      uuid;
  v_mensaje   uuid;
  v_plantilla text;
  v_anterior  uuid;
  v_rol_previo app.codigo_rol;
  v_limite    jsonb;
  v_maximo    int;
  v_ventana   interval;
  v_pausa     interval;
  v_enviadas  int;
begin
  -- AC 05: el canal identifica al tenant sin ambigüedad.
  select c.* into v_canal
  from app.canales c join app.tenants t on t.id = c.tenant_id
  where c.tipo = v_tipo and c.identificador_externo = p->>'identificador_canal' and c.activo and t.activo;
  if not found then
    return jsonb_build_object('estado', 'canal_desconocido');
  end if;

  -- AC 08: un comentario solo recibe la invitación a escribir por DM.
  if v_tipo = 'instagram_comentario' then
    insert into app.eventos (tenant_id, nivel, proveedor, operacion, mensaje, clave_ejecucion, contexto)
    values (v_canal.tenant_id, 'info', 'meta', 'comentario_instagram', 'Respuesta a comentario', p->>'id_externo',
            jsonb_build_object('texto', p->>'texto', 'remitente_id', p->>'remitente_id'))
    on conflict (tenant_id, clave_ejecucion) where operacion = 'comentario_instagram' do nothing;
    if not found then
      return jsonb_build_object('estado', 'duplicado');
    end if;
    select texto into v_plantilla from app.plantillas
    where tenant_id = v_canal.tenant_id and rol_codigo is null and clave = 'comentario_instagram';
    return jsonb_build_object('estado', 'comentario', 'tenant_id', v_canal.tenant_id,
                              'comentario_id', p->>'id_externo', 'texto', v_plantilla);
  end if;

  -- Contacto: en WhatsApp por teléfono (E.164), en Instagram por su id.
  if v_tipo = 'whatsapp' then
    v_telefono := '+' || regexp_replace(p->>'remitente_id', '\D', '', 'g');
    insert into app.contactos (tenant_id, nombre, telefono, canal_origen, datos)
    values (v_canal.tenant_id, nullif(p->>'nombre', ''), v_telefono, v_tipo, jsonb_build_object('telefono', v_telefono))
    on conflict (tenant_id, telefono) where telefono is not null do nothing;
    select id into v_contacto from app.contactos where tenant_id = v_canal.tenant_id and telefono = v_telefono;
  else
    insert into app.contactos (tenant_id, nombre, instagram_id, canal_origen)
    values (v_canal.tenant_id, nullif(p->>'nombre', ''), p->>'remitente_id', v_tipo)
    on conflict (tenant_id, instagram_id) where instagram_id is not null do nothing;
    select id into v_contacto from app.contactos
    where tenant_id = v_canal.tenant_id and instagram_id = p->>'remitente_id';
  end if;

  -- Una conversación sin mensajes durante las horas configuradas se cierra.
  -- El mensaje nuevo abre otra que conserva el rol y apunta a la anterior,
  -- para que el agente salude a quien regresa.
  update app.conversaciones c
  set abierta = false, cerrada_en = now(), motivo_cierre = 'inactividad'
  where c.tenant_id = v_canal.tenant_id and c.contacto_id = v_contacto and c.canal_id = v_canal.id and c.abierta
    and app.conversacion_inactiva(c.tenant_id, c.id);

  select id, rol_codigo into v_anterior, v_rol_previo
  from app.conversaciones
  where tenant_id = v_canal.tenant_id and contacto_id = v_contacto and not abierta
  order by coalesce(cerrada_en, creado_en) desc
  limit 1;

  insert into app.conversaciones (tenant_id, contacto_id, canal_id, rol_codigo, conversacion_anterior_id)
  values (v_canal.tenant_id, v_contacto, v_canal.id, v_rol_previo, v_anterior)
  on conflict (tenant_id, contacto_id, canal_id) where abierta do nothing;
  select id into v_conv from app.conversaciones
  where tenant_id = v_canal.tenant_id and contacto_id = v_contacto and canal_id = v_canal.id and abierta;

  -- Idempotencia: Meta reintenta webhooks; el mismo id_externo no se procesa dos veces.
  insert into app.mensajes (tenant_id, conversacion_id, direccion, remitente, contenido, id_externo, metadatos)
  values (v_canal.tenant_id, v_conv, 'entrante', 'contacto', coalesce(nullif(p->>'texto', ''), '[mensaje sin texto]'),
          p->>'id_externo', jsonb_build_object('tipo_mensaje', coalesce(p->>'tipo_mensaje', 'text')))
  on conflict (tenant_id, id_externo) where id_externo is not null do nothing
  returning id into v_mensaje;
  if v_mensaje is null then
    return jsonb_build_object('estado', 'duplicado');
  end if;

  update app.conversaciones set ultimo_mensaje_contacto_en = now()
  where tenant_id = v_canal.tenant_id and id = v_conv;

  -- Límite de respuestas por contacto: el mensaje queda registrado, pero no se responde.
  -- Detiene bucles con bots que contestan a cada mensaje (2 dic 2026: el bot del
  -- operador generó ~900 ejecuciones de n8n por hora). Valores por defecto si el
  -- tenant aún no tiene el parámetro.
  v_limite  := coalesce((select parametros->'conversacion'->'limite_respuestas' from app.tenants where id = v_canal.tenant_id), '{}'::jsonb);
  v_maximo  := coalesce((v_limite->>'maximo')::int, 20);
  v_ventana := make_interval(mins => coalesce((v_limite->>'ventana_minutos')::int, 10));
  v_pausa   := make_interval(hours => coalesce((v_limite->>'pausa_horas')::int, 24));

  -- Ya silenciado: un aviso sin resolver dentro de la pausa mantiene el silencio.
  -- Marcar el evento como resuelto reactiva al contacto antes de que acabe la pausa.
  if exists (
    select 1 from app.eventos e
    where e.tenant_id = v_canal.tenant_id and e.operacion = 'limite_respuestas'
      and e.entidad_id = v_contacto and not e.resuelto and e.creado_en > now() - v_pausa
  ) then
    return jsonb_build_object('estado', 'limite_respuestas', 'tenant_id', v_canal.tenant_id, 'contacto_id', v_contacto);
  end if;

  select count(*) into v_enviadas
  from app.mensajes m
  join app.conversaciones c on c.tenant_id = m.tenant_id and c.id = m.conversacion_id
  where c.tenant_id = v_canal.tenant_id and c.contacto_id = v_contacto
    and m.direccion = 'saliente' and m.remitente = 'agente'
    and m.creado_en > now() - v_ventana;

  if v_maximo > 0 and v_enviadas >= v_maximo then
    insert into app.eventos (tenant_id, nivel, proveedor, operacion, entidad, entidad_id, mensaje, contexto)
    values (v_canal.tenant_id, 'advertencia', 'meta', 'limite_respuestas', 'contactos', v_contacto,
            format('El agente dejó de responder a %s: %s respuestas en %s minutos (¿un bot?). Silenciado %s horas o hasta resolver este aviso.',
                   coalesce(v_telefono, p->>'remitente_id'), v_enviadas, extract(epoch from v_ventana)::int / 60,
                   extract(epoch from v_pausa)::int / 3600),
            jsonb_build_object('conversacion_id', v_conv, 'respuestas', v_enviadas,
                               'ventana_minutos', extract(epoch from v_ventana)::int / 60,
                               'pausa_horas', extract(epoch from v_pausa)::int / 3600));
    return jsonb_build_object('estado', 'limite_respuestas', 'tenant_id', v_canal.tenant_id, 'contacto_id', v_contacto);
  end if;

  return app.contexto_conversacion(v_canal.tenant_id, v_conv) || jsonb_build_object('estado', 'ok');
end;
$$;
