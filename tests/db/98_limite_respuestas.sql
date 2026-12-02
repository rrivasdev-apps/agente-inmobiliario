-- Pruebas del límite de respuestas por contacto (migración 0025).
\set ON_ERROR_STOP on

create or replace function pg_temp.esperar(p_condicion boolean, p_mensaje text)
returns void language plpgsql as $$
begin
  if p_condicion is distinct from true then
    raise exception 'Falló: %', p_mensaje;
  end if;
end;
$$;

create or replace function pg_temp.recibir(p_id text, p_de text default '573112000000')
returns jsonb language sql as $$
  select app.recibir_mensaje(jsonb_build_object(
    'tipo_canal', 'whatsapp', 'identificador_canal', '1431701113368917',
    'id_externo', p_id, 'remitente_id', p_de, 'texto', 'Escribe el número de la opción'));
$$;

-- Límite bajo para la prueba: 3 respuestas en 10 minutos, 24 horas de silencio.
update app.tenants
set parametros = jsonb_set(parametros, '{conversacion,limite_respuestas}', '{"maximo": 3, "ventana_minutos": 10, "pausa_horas": 24}')
where slug = 'javier-nunez';

create temp table lr as
select (r->'tenant'->>'id')::uuid as t, (r->'conversacion'->>'id')::uuid as c, (r->'contacto'->>'id')::uuid as k
from (select pg_temp.recibir('lr.1') as r) x;
select pg_temp.esperar((select c from lr) is not null, 'primer mensaje: ok con conversación');

-- Por debajo del máximo se responde.
select app.registrar_respuesta((select t from lr), (select c from lr), '{"texto": "Hola, soy Lucía", "enviado": true, "id_externo": "lr.out1"}');
select app.registrar_respuesta((select t from lr), (select c from lr), '{"texto": "¿Me cuentas?", "enviado": true, "id_externo": "lr.out2"}');
select pg_temp.esperar(pg_temp.recibir('lr.2')->>'estado' = 'ok', 'con 2 respuestas: se sigue respondiendo');

-- Al llegar al máximo deja de responder y deja un aviso.
select app.registrar_respuesta((select t from lr), (select c from lr), '{"texto": "¿Sigues ahí?", "enviado": true, "id_externo": "lr.out3"}');
select pg_temp.esperar(pg_temp.recibir('lr.3')->>'estado' = 'limite_respuestas', 'con 3 respuestas: silenciado');
select pg_temp.esperar((select count(*) from app.eventos where operacion = 'limite_respuestas' and entidad_id = (select k from lr)) = 1, 'un aviso');
select pg_temp.esperar((select nivel from app.eventos where operacion = 'limite_respuestas' and entidad_id = (select k from lr)) = 'advertencia', 'aviso de nivel advertencia');
select pg_temp.esperar(exists (select 1 from app.mensajes where id_externo = 'lr.3'), 'el mensaje silenciado queda registrado');

-- Sigue silenciado aunque las respuestas salgan de la ventana, sin repetir el aviso.
update app.mensajes set creado_en = now() - interval '1 hour' where id_externo like 'lr.out%';
select pg_temp.esperar(pg_temp.recibir('lr.4')->>'estado' = 'limite_respuestas', 'silencio durante la pausa');
select pg_temp.esperar((select count(*) from app.eventos where operacion = 'limite_respuestas' and entidad_id = (select k from lr)) = 1, 'sin avisos repetidos');

-- Otros contactos no se ven afectados.
select pg_temp.esperar(pg_temp.recibir('lr.otro', '573001234567')->>'estado' = 'ok', 'otro contacto: ok');

-- Resolver el aviso reactiva al contacto.
update app.eventos set resuelto = true where operacion = 'limite_respuestas' and entidad_id = (select k from lr);
select pg_temp.esperar(pg_temp.recibir('lr.5')->>'estado' = 'ok', 'aviso resuelto: vuelve a responder');

-- También al terminar la pausa.
select app.registrar_respuesta((select t from lr), (select c from lr), jsonb_build_object('texto', 'r', 'enviado', true, 'id_externo', 'lr.out' || g))
from generate_series(4, 6) g;
select pg_temp.esperar(pg_temp.recibir('lr.6')->>'estado' = 'limite_respuestas', 'segundo silencio');
update app.eventos set creado_en = now() - interval '25 hours' where operacion = 'limite_respuestas' and not resuelto;
update app.mensajes set creado_en = now() - interval '25 hours' where id_externo like 'lr.out%';
select pg_temp.esperar(pg_temp.recibir('lr.7')->>'estado' = 'ok', 'pausa vencida: vuelve a responder');

-- maximo = 0 desactiva el límite.
update app.tenants set parametros = jsonb_set(parametros, '{conversacion,limite_respuestas,maximo}', '0') where slug = 'javier-nunez';
select app.registrar_respuesta((select t from lr), (select c from lr), jsonb_build_object('texto', 'r', 'enviado', true, 'id_externo', 'lr.out' || g))
from generate_series(7, 12) g;
select pg_temp.esperar(pg_temp.recibir('lr.8')->>'estado' = 'ok', 'maximo 0: sin límite');

-- Sin el parámetro se usan los valores por defecto (20 en 10 minutos).
update app.tenants set parametros = parametros #- '{conversacion,limite_respuestas}' where slug = 'javier-nunez';
select pg_temp.esperar(pg_temp.recibir('lr.9')->>'estado' = 'ok', 'sin parámetro: 6 respuestas no llegan al defecto');
