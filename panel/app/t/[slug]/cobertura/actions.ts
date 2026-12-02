'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { cargarTenant } from '@/lib/tenant';
import { leerColega } from '@/lib/colegas';

// Las escrituras pasan por RLS (ciudades_cobertura_escritura_admin): aunque
// alguien llame a la acción sin ser admin, la BD no cambia nada.

function volver(slug: string, aviso: string) {
  revalidatePath(`/t/${slug}/cobertura`);
  redirect(`/t/${slug}/cobertura?aviso=${aviso}`);
}

export async function agregarCiudad(slug: string, formulario: FormData) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  const ciudad = String(formulario.get('ciudad') ?? '').trim().replace(/\s+/g, ' ');
  if (!esAdmin || !ciudad) volver(slug, 'ciudad_invalida');

  const { error } = await supabase.from('ciudades_cobertura').insert({ tenant_id: tenant.id, ciudad });
  // 23505: ya existe (quizá desactivada); se reactiva en lugar de duplicarla.
  if (error?.code === '23505') {
    await supabase.from('ciudades_cobertura').update({ activa: true }).eq('tenant_id', tenant.id).eq('ciudad', ciudad);
  } else if (error) {
    volver(slug, 'error');
  }
  volver(slug, 'ciudad_agregada');
}

// Colegas para referencias: también pasan por RLS (colegas_referencia_escritura_admin).
export async function agregarColega(slug: string, formulario: FormData) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  if (!esAdmin) volver(slug, 'error');
  const leido = leerColega(formulario);
  if ('error' in leido) volver(slug, leido.error);
  else {
    const { error } = await supabase.from('colegas_referencia').insert({ tenant_id: tenant.id, ...leido.datos });
    volver(slug, error ? 'error' : 'colega_agregado');
  }
}

export async function actualizarColega(slug: string, id: string, formulario: FormData) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  if (!esAdmin) volver(slug, 'error');
  const leido = leerColega(formulario);
  if ('error' in leido) volver(slug, leido.error);
  else {
    const { error } = await supabase.from('colegas_referencia').update(leido.datos).eq('tenant_id', tenant.id).eq('id', id);
    volver(slug, error ? 'error' : 'colega_actualizado');
  }
}

export async function cambiarColega(slug: string, id: string, activo: boolean) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  if (!esAdmin) volver(slug, 'error');
  // Se desactiva en lugar de borrar: el reporte de semanas anteriores lo nombra.
  const { error } = await supabase.from('colegas_referencia').update({ activo }).eq('tenant_id', tenant.id).eq('id', id);
  volver(slug, error ? 'error' : activo ? 'colega_activado' : 'colega_desactivado');
}

export async function cambiarCiudad(slug: string, id: string, activa: boolean) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  if (!esAdmin) volver(slug, 'error');
  // Se desactiva en lugar de borrar: el seed volvería a sembrar una ciudad borrada.
  const { error } = await supabase.from('ciudades_cobertura').update({ activa }).eq('tenant_id', tenant.id).eq('id', id);
  volver(slug, error ? 'error' : activa ? 'ciudad_activada' : 'ciudad_desactivada');
}

// La BD verifica que sea admin, limita a un pedido cada 2 minutos y llama a n8n
// con el token de Vault (app.solicitar_sincronizacion_barrios, migración 0023).
export async function sincronizarBarrios(slug: string) {
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);
  if (!esAdmin) volver(slug, 'error');
  const { data, error } = await supabase.rpc('solicitar_sincronizacion_barrios', { p_tenant: tenant.id });
  if (error) volver(slug, 'error');
  const respuesta = data as { ok: boolean; motivo?: string } | null;
  volver(slug, respuesta?.ok ? 'sincronizacion_pedida'
    : respuesta?.motivo === 'reciente' ? 'sincronizacion_reciente' : 'sincronizacion_sin_configurar');
}
