begin;
-- =============================================================================
-- Colegas para referencias (Rafael, 1 dic 2026).
--
-- Cuando la propiedad no la atiende el asesor (otra ciudad, barrio no atendido
-- o valor por debajo del mínimo), Lucía ofrece pasarle los datos a un colega.
-- Los colegas se configuran en el panel (Cobertura → Colegas):
--
-- * app.colegas_referencia: nombre (se le dice a la persona), teléfono y correo
--   (internos), las ciudades que atiende y si recibe propiedades de menor valor.
-- * app.colega_referencia(tenant, ciudad, valor_bajo): el colega que le toca.
--   Zona (ciudad o barrio no atendido): el que tenga esa ciudad. Valor bajo: el
--   marcado para valor bajo en esa ciudad o, si no hay, uno sin ciudades (todas).
--   Entre varios, el más antiguo.
-- * El contexto de la conversación trae los nombres que le tocarían por zona y
--   por valor; el reporte semanal, el colega de cada no calificado referible.
-- * El aviso al colega sigue siendo manual: Javier lo ve en el reporte semanal.
-- =============================================================================

create table app.colegas_referencia (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references app.tenants (id) on delete cascade,
  nombre      text not null check (btrim(nombre) <> ''),
  telefono    text,
  correo      text check (correo is null or correo ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  ciudades    text[] not null default '{}',
  valor_bajo  boolean not null default false,
  activo      boolean not null default true,
  notas       text,
  creado_en   timestamptz not null default now()
);

create index colegas_referencia_tenant on app.colegas_referencia (tenant_id) where activo;

alter table app.colegas_referencia enable row level security;
create policy colegas_referencia_lectura_miembros on app.colegas_referencia for select to authenticated
  using (tenant_id in (select app.tenants_del_usuario()));
create policy colegas_referencia_escritura_admin on app.colegas_referencia for all to authenticated
  using (app.es_admin_de(tenant_id))
  with check (app.es_admin_de(tenant_id));
grant select, insert, update, delete on app.colegas_referencia to authenticated;
grant all on app.colegas_referencia to service_role;

create or replace function app.colega_referencia(p_tenant uuid, p_ciudad text, p_valor_bajo boolean)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object('id', c.id, 'nombre', c.nombre, 'telefono', c.telefono, 'correo', c.correo)
  from app.colegas_referencia c
  cross join lateral (
    select exists (
      select 1 from unnest(c.ciudades) x
      where app.normalizar_texto(x) = app.normalizar_texto(p_ciudad) and app.normalizar_texto(p_ciudad) <> ''
    ) as de_la_ciudad
  ) m
  where c.tenant_id = p_tenant and c.activo
    and case when p_valor_bajo
             then c.valor_bajo and (m.de_la_ciudad or cardinality(c.ciudades) = 0)
             else m.de_la_ciudad end
  -- Valor bajo: primero el de esa ciudad. Zona: primero quien no es solo de valor bajo.
  order by m.de_la_ciudad desc, (c.valor_bajo = p_valor_bajo) desc, c.creado_en, c.id
  limit 1
$$;

-- Motivo de no calificación → colega (mismo orden que src/n8n/conversacion.js:
-- ciudad, barrio y luego valor). null si el motivo no se refiere.
create or replace function app.colega_por_motivo(p_tenant uuid, p_ciudad text, p_codigo_motivo text)
returns jsonb
language sql
stable
as $$
  select case
    when string_to_array(coalesce(p_codigo_motivo, ''), ',') && array['cobertura_ciudad', 'cobertura_barrio']
      then app.colega_referencia(p_tenant, p_ciudad, false)
    when 'valor_minimo' = any (string_to_array(coalesce(p_codigo_motivo, ''), ','))
      then app.colega_referencia(p_tenant, p_ciudad, true)
  end
$$;

-- Contexto: solo los nombres, que es lo que el agente le dice a la persona.
alter function app.contexto_conversacion(uuid, uuid) rename to contexto_sin_colegas;

create or replace function app.contexto_conversacion(p_tenant uuid, p_conversacion uuid)
returns jsonb
language plpgsql
stable
as $$
declare
  v_ctx    jsonb := app.contexto_sin_colegas(p_tenant, p_conversacion);
  v_ciudad text  := v_ctx->'contacto'->'datos'->>'ciudad';
begin
  return v_ctx || jsonb_build_object('colegas_referencia', jsonb_build_object(
    'zona', app.colega_referencia(p_tenant, v_ciudad, false)->>'nombre',
    'valor', app.colega_referencia(p_tenant, v_ciudad, true)->>'nombre'));
end;
$$;

-- Reporte semanal: a cada no calificado referible se le agrega su colega.
alter function app.reporte_no_calificados(uuid, timestamptz) rename to reporte_no_calificados_sin_colegas;

create or replace function app.reporte_no_calificados(p_tenant uuid, p_desde timestamptz)
returns jsonb
language sql
stable
as $$
  with r as (select app.reporte_no_calificados_sin_colegas(p_tenant, p_desde) as j)
  select r.j || jsonb_build_object('no_calificados', coalesce((
    select jsonb_agg(f.fila || jsonb_build_object('colega', col->>'nombre', 'colega_contacto',
                       nullif(concat_ws(' · ', col->>'telefono', col->>'correo'), ''))
                     order by f.n)
    from jsonb_array_elements(r.j->'no_calificados') with ordinality f(fila, n)
    left join lateral (
      select c.datos->>'ciudad' as ciudad, c.motivo_estado
      from app.contactos c
      where c.tenant_id = p_tenant and c.id = (f.fila->>'contacto_id')::uuid
    ) k on true
    cross join lateral (select app.colega_por_motivo(p_tenant, k.ciudad, k.motivo_estado) as col) x
  ), '[]'::jsonb))
  from r;
$$;

-- La fila base no traía el id del contacto: se agrega para poder enlazarla.
create or replace function app.reporte_no_calificados_base(p_tenant uuid, p_desde timestamptz)
returns jsonb
language sql
stable
as $$
  with movimientos as (
    select distinct on (h.contacto_id) h.contacto_id, h.hacia, h.creado_en
    from app.historial_estados h
    where h.tenant_id = p_tenant and h.creado_en >= p_desde
      and h.hacia in ('no_calificado', 'nutricion')
    order by h.contacto_id, h.creado_en desc
  ),
  filas as (
    select m.hacia as categoria,
           jsonb_build_object(
             'contacto_id', c.id,
             'fecha', m.creado_en,
             'nombre', coalesce(c.datos->>'nombre', c.nombre),
             'telefono', coalesce(c.telefono, c.datos->>'telefono'),
             'canal', c.canal_origen,
             'rol', c.rol_origen,
             'operacion', c.datos->>'operacion',
             'estado_actual', c.estado,
             'motivo', coalesce(e.motivo, c.motivo_estado),
             'plazo_meses', coalesce(c.datos->>'plazo_meses', c.datos->>'horizonte_compra_meses'),
             'autoriza_referencia', c.datos->'autoriza_referencia'
           ) as fila
    from movimientos m
    join app.contactos c on c.tenant_id = p_tenant and c.id = m.contacto_id
    left join lateral (
      select motivo from app.evaluaciones_calificacion ev
      where ev.tenant_id = p_tenant and ev.contacto_id = c.id
      order by ev.creado_en desc, ev.id desc
      limit 1
    ) e on true
  )
  select jsonb_build_object(
    'tenant', (select jsonb_build_object('id', id, 'nombre', nombre, 'zona_horaria', zona_horaria) from app.tenants where id = p_tenant),
    'desde', p_desde,
    'hasta', now(),
    'no_calificados', coalesce((select jsonb_agg(fila order by fila->>'fecha') from filas where categoria = 'no_calificado'), '[]'::jsonb),
    'prioridad_baja', coalesce((select jsonb_agg(fila order by fila->>'fecha') from filas where categoria = 'nutricion'), '[]'::jsonb)
  );
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'app.colega_referencia(uuid, text, boolean)',
    'app.colega_por_motivo(uuid, text, text)',
    'app.contexto_sin_colegas(uuid, uuid)',
    'app.contexto_conversacion(uuid, uuid)',
    'app.reporte_no_calificados_base(uuid, timestamptz)',
    'app.reporte_no_calificados_sin_colegas(uuid, timestamptz)',
    'app.reporte_no_calificados(uuid, timestamptz)'
  ] loop
    execute format('revoke execute on function %s from public, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

commit;
