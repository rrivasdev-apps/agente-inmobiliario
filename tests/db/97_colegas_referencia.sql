-- Pruebas de colegas para referencias (migración 0024).
\set ON_ERROR_STOP on

create or replace function pg_temp.esperar(p_condicion boolean, p_mensaje text)
returns void language plpgsql as $$
begin
  if p_condicion is distinct from true then
    raise exception 'Falló: %', p_mensaje;
  end if;
end;
$$;

create temp table cr_t as select id as t from app.tenants where slug = 'javier-nunez';

-- Sin colegas no hay a quién referir.
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Medellín', false) is null, 'sin colegas: null');

insert into app.colegas_referencia (tenant_id, nombre, telefono, correo, ciudades, valor_bajo, activo, creado_en)
select t, v.nombre, v.telefono, v.correo, v.ciudades, v.valor_bajo, v.activo, now() - v.antes
from cr_t, (values
  ('Ana Medellín',   '+573001', 'ana@x.co',   array['Medellín', 'Envigado'], false, true,  interval '3 days'),
  ('Inactivo',       null,      null,         array['Cali'],                 false, false, interval '4 days'),
  ('Bruno Bogotá',   '+573002', null,         array['Bogotá'],               false, true,  interval '2 days'),
  ('Carla General',  null,      'carla@x.co', array[]::text[],               true,  true,  interval '5 days'),
  ('Dora Bogotá VB', null,      null,         array['bogota'],               true,  true,  interval '1 day')
) v(nombre, telefono, correo, ciudades, valor_bajo, activo, antes);

-- Zona: por ciudad, sin importar tildes ni mayúsculas; los inactivos no cuentan.
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'medellin', false)->>'nombre' = 'Ana Medellín', 'zona por ciudad sin tildes');
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Cali', false) is null, 'colega inactivo no se asigna');
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Pereira', false) is null, 'zona sin colega: null (no hay colega general de zona)');
select pg_temp.esperar(app.colega_referencia((select t from cr_t), null, false) is null, 'sin ciudad: null');
-- En Bogotá, para zona va primero quien no es solo de valor bajo, aunque sea más nuevo.
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Bogotá', false)->>'nombre' = 'Bruno Bogotá', 'zona prefiere colega de zona');

-- Valor bajo: el de la ciudad primero; si no, el general (sin ciudades).
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Bogotá', true)->>'nombre' = 'Dora Bogotá VB', 'valor bajo de la ciudad');
select pg_temp.esperar(app.colega_referencia((select t from cr_t), 'Pereira', true)->>'nombre' = 'Carla General', 'valor bajo general');

-- Motivo → colega, en el orden del agente (ciudad o barrio antes que valor).
select pg_temp.esperar(app.colega_por_motivo((select t from cr_t), 'Bogotá', 'cobertura_barrio')->>'nombre' = 'Bruno Bogotá', 'barrio no atendido: colega de la ciudad');
select pg_temp.esperar(app.colega_por_motivo((select t from cr_t), 'Bogotá', 'valor_minimo')->>'nombre' = 'Dora Bogotá VB', 'valor mínimo');
select pg_temp.esperar(app.colega_por_motivo((select t from cr_t), 'Medellín', 'valor_minimo,cobertura_ciudad')->>'nombre' = 'Ana Medellín', 'ciudad antes que valor');
select pg_temp.esperar(app.colega_por_motivo((select t from cr_t), 'Bogotá', 'solo_venta') is null, 'motivo no referible: null');

-- Contexto y reporte: una persona de Bogotá que no calificó por valor.
create temp table cr (paso text primary key, v jsonb);
insert into cr select 'in', app.recibir_mensaje(jsonb_build_object(
  'tipo_canal', 'whatsapp', 'identificador_canal', '1431701113368917',
  'id_externo', 'wamid.cr1', 'remitente_id', '573005550197', 'texto', 'Quiero vender mi casa'));
create temp table cr_ids as select ((select v->'tenant'->>'id' from cr where paso = 'in'))::uuid as t,
                                   ((select v->'conversacion'->>'id' from cr where paso = 'in'))::uuid as c;
select app.asignar_rol((select t from cr_ids), (select c from cr_ids), '{"intencion": "vender"}');
select app.registrar_datos((select t from cr_ids), (select c from cr_ids),
  '{"datos": {"nombre": "Javier Prueba", "ciudad": "Bogotá", "autoriza_referencia": true}}');
select app.guardar_evaluacion((select t from cr_ids), (select c from cr_ids),
  '{"evaluacion": {"resultado": "no_calificado", "accion": "archivar", "codigo_motivo": "valor_minimo", "motivo": "Valor por debajo del mínimo", "campos_faltantes": []}}');

select pg_temp.esperar(app.contexto_conversacion((select t from cr_ids), (select c from cr_ids))->'colegas_referencia'
  = '{"zona": "Bruno Bogotá", "valor": "Dora Bogotá VB"}'::jsonb, 'contexto con los colegas que le tocan');
select pg_temp.esperar(not (app.contexto_conversacion((select t from cr_ids), (select c from cr_ids))::text like '%+573002%'),
  'el contexto del agente no trae teléfonos de colegas');

select pg_temp.esperar(exists (
  select 1 from jsonb_array_elements(app.reporte_no_calificados((select t from cr_ids), now() - interval '1 day')->'no_calificados') f
  where f->>'telefono' = '+573005550197' and f->>'colega' = 'Dora Bogotá VB' and f ? 'colega_contacto' and f->'colega_contacto' = 'null'::jsonb),
  'reporte con el colega asignado (sin contacto si no tiene)');
select pg_temp.esperar(app.reporte_no_calificados((select t from cr_ids), now() - interval '1 day') ? 'barrios_no_listados',
  'el reporte conserva la sección de barrios');

-- Permisos: un admin del tenant edita; un asesor solo lee; RLS activo.
select pg_temp.esperar((select relrowsecurity from pg_class where oid = 'app.colegas_referencia'::regclass), 'RLS activo');
insert into app.miembros_tenant (tenant_id, user_id, rol) select t, '00000000-0000-0000-0000-0000000000c1', 'admin_operacion' from cr_t
  on conflict do nothing;
insert into app.miembros_tenant (tenant_id, user_id, rol) select t, '00000000-0000-0000-0000-0000000000c2', 'asesor' from cr_t
  on conflict do nothing;
grant select on cr_t to authenticated;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c2';
select pg_temp.esperar((select count(*) from app.colegas_referencia) = 5, 'el asesor ve los colegas');
update app.colegas_referencia set nombre = 'X' where nombre = 'Ana Medellín';
select pg_temp.esperar((select count(*) from app.colegas_referencia where nombre = 'X') = 0, 'el asesor no edita');

set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c1';
update app.colegas_referencia set telefono = '+573111' where nombre = 'Ana Medellín';
select pg_temp.esperar((select telefono from app.colegas_referencia where nombre = 'Ana Medellín') = '+573111', 'el admin edita');
reset role;
reset request.jwt.claim.sub;

-- El correo, si se da, debe tener forma de correo.
do $$ begin
  insert into app.colegas_referencia (tenant_id, nombre, correo) select t, 'Mal', 'no-es-correo' from cr_t;
  raise exception 'Falló: aceptó un correo inválido';
exception when check_violation then null;
end $$;
