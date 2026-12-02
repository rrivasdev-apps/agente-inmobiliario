import Link from 'next/link';
import { cargarTenant, normalizarTexto } from '@/lib/tenant';
import type { Colega } from '@/lib/colegas';
import { actualizarColega, agregarCiudad, agregarColega, cambiarCiudad, cambiarColega, sincronizarBarrios } from './actions';

const AVISOS: Record<string, { tipo: 'ok' | 'mal'; texto: string }> = {
  ciudad_agregada: { tipo: 'ok', texto: 'Ciudad agregada. El agente la atiende desde el próximo mensaje.' },
  ciudad_activada: { tipo: 'ok', texto: 'Ciudad activada.' },
  ciudad_desactivada: { tipo: 'ok', texto: 'Ciudad desactivada: el agente ya no la atiende directamente.' },
  ciudad_invalida: { tipo: 'mal', texto: 'Escribe el nombre de la ciudad.' },
  colega_agregado: { tipo: 'ok', texto: 'Colega agregado. El agente lo asigna desde el próximo mensaje.' },
  colega_actualizado: { tipo: 'ok', texto: 'Colega actualizado.' },
  colega_activado: { tipo: 'ok', texto: 'Colega activado.' },
  colega_desactivado: { tipo: 'ok', texto: 'Colega desactivado: ya no se asigna a nuevas referencias.' },
  colega_sin_nombre: { tipo: 'mal', texto: 'Escribe el nombre del colega.' },
  colega_correo: { tipo: 'mal', texto: 'El correo no es válido.' },
  colega_sin_ciudades: { tipo: 'mal', texto: 'Indica las ciudades que atiende o márcalo para propiedades de menor valor.' },
  sincronizacion_pedida: { tipo: 'ok', texto: 'Sincronización pedida. En un minuto recarga la página para ver los barrios actualizados.' },
  sincronizacion_reciente: { tipo: 'mal', texto: 'Ya se pidió una sincronización hace menos de 2 minutos. Espera un momento y recarga la página.' },
  sincronizacion_sin_configurar: { tipo: 'mal', texto: 'La sincronización a pedido no está configurada todavía.' },
  error: { tipo: 'mal', texto: 'No se pudo guardar el cambio.' },
};

const FILTROS = [
  { valor: '', titulo: 'Todos' },
  { valor: 'si', titulo: 'Se atienden' },
  { valor: 'no', titulo: 'Se refieren' },
  { valor: 'sin', titulo: 'Sin definir' },
];

interface EstadoSincronizacion {
  ultima: { fecha: string; mensaje: string } | null;
  pedida: string | null;
}

interface Barrio {
  id: string; localidad: string; upz: string | null; barrio: string; atiende: boolean | null; notas: string | null;
}

export default async function PaginaCobertura({ params, searchParams }: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ q?: string; atiende?: string; aviso?: string }>;
}) {
  const { slug } = await params;
  const { q = '', atiende = '', aviso } = await searchParams;
  const { supabase, tenant, esAdmin } = await cargarTenant(slug);

  const { data: ciudades, error: errorCiudades } = await supabase
    .from('ciudades_cobertura').select('id, ciudad, activa').eq('tenant_id', tenant.id).order('ciudad');
  if (errorCiudades) throw new Error(`No se pudieron leer las ciudades: ${errorCiudades.message}`);

  const { data: colegas, error: errorColegas } = await supabase
    .from('colegas_referencia').select('id, nombre, telefono, correo, ciudades, valor_bajo, activo, notas')
    .eq('tenant_id', tenant.id).order('activo', { ascending: false }).order('nombre').returns<Colega[]>();
  if (errorColegas) throw new Error(`No se pudieron leer los colegas: ${errorColegas.message}`);

  let consulta = supabase
    .from('barrios_cobertura')
    .select('id, localidad, upz, barrio, atiende, notas', { count: 'exact' })
    .eq('tenant_id', tenant.id).eq('activo', true)
    .order('localidad').order('barrio')
    .limit(200);
  const busqueda = normalizarTexto(q);
  // Los comodines de LIKE en la búsqueda se escapan para que se busquen literalmente.
  if (busqueda) consulta = consulta.ilike('nombre_normalizado', `%${busqueda.replace(/[%_\\]/g, '\\$&')}%`);
  if (atiende === 'si') consulta = consulta.eq('atiende', true);
  if (atiende === 'no') consulta = consulta.eq('atiende', false);
  if (atiende === 'sin') consulta = consulta.is('atiende', null);
  const { data: barrios, count, error: errorBarrios } = await consulta.returns<Barrio[]>();
  if (errorBarrios) throw new Error(`No se pudieron leer los barrios: ${errorBarrios.message}`);

  const { data: datosEstado } = await supabase.rpc('estado_sincronizacion_barrios', { p_tenant: tenant.id });
  const estado = datosEstado as EstadoSincronizacion | null;
  const fechaHora = new Intl.DateTimeFormat('es-CO', { timeZone: tenant.zona_horaria, dateStyle: 'medium', timeStyle: 'short' });

  const mensaje = aviso ? AVISOS[aviso] : undefined;

  return (
    <>
      <h1>Cobertura</h1>
      <p className="subtitulo">Dónde atiende el agente directamente. Fuera de esto, ofrece una referencia a un colega.</p>
      {mensaje && <p className={`aviso ${mensaje.tipo}`} role="status" style={{ marginBottom: 20 }}>{mensaje.texto}</p>}

      <section className="tarjeta">
        <h2>Ciudades atendidas</h2>
        <p>Desactivar una ciudad no la borra: se puede volver a activar.</p>
        <table>
          <thead><tr><th>Ciudad</th><th>Estado</th>{esAdmin && <th />}</tr></thead>
          <tbody>
            {ciudades?.map((fila) => (
              <tr key={fila.id}>
                <td>{fila.ciudad}</td>
                <td><span className={`etiqueta ${fila.activa ? 'si' : ''}`}>{fila.activa ? 'Activa' : 'Inactiva'}</span></td>
                {esAdmin && (
                  <td>
                    <form action={cambiarCiudad.bind(null, slug, fila.id, !fila.activa)}>
                      <button type="submit">{fila.activa ? 'Desactivar' : 'Activar'}</button>
                    </form>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {esAdmin && (
          <form action={agregarCiudad.bind(null, slug)} className="fila-form" style={{ marginTop: 16 }}>
            <input type="text" name="ciudad" aria-label="Nueva ciudad" placeholder="Nueva ciudad, p. ej. Chía" required />
            <button type="submit">Agregar ciudad</button>
          </form>
        )}
      </section>

      <section className="tarjeta">
        <h2>Colegas para referencias</h2>
        <p>
          A quién se refiere una propiedad que no se atiende directamente. Por zona (otra ciudad o un barrio no atendido),
          el colega que tenga esa ciudad. Por menor valor, el marcado para eso en esa ciudad o, si no tiene ciudades, en cualquiera.
          El agente solo le dice a la persona el nombre; el teléfono y el correo salen en el reporte semanal.
        </p>
        <div className="tabla-desplazable">
          <table>
            <thead><tr><th>Nombre</th><th>Ciudades</th><th>Menor valor</th><th>Contacto</th><th>Estado</th>{esAdmin && <th />}</tr></thead>
            <tbody>
              {colegas?.length === 0 && (
                <tr><td colSpan={esAdmin ? 6 : 5}>Aún no hay colegas: el agente dice «un colega de confianza» sin nombre.</td></tr>
              )}
              {colegas?.map((colega) => (
                <tr key={colega.id}>
                  <td>{colega.nombre}{colega.notas && <div style={{ color: 'var(--suave)', fontSize: 13 }}>{colega.notas}</div>}</td>
                  <td>{colega.ciudades.length ? colega.ciudades.join(', ') : 'Todas'}</td>
                  <td>{colega.valor_bajo ? 'Sí' : 'No'}</td>
                  <td>{[colega.telefono, colega.correo].filter(Boolean).join(' · ') || '—'}</td>
                  <td><span className={`etiqueta ${colega.activo ? 'si' : ''}`}>{colega.activo ? 'Activo' : 'Inactivo'}</span></td>
                  {esAdmin && (
                    <td>
                      <form action={cambiarColega.bind(null, slug, colega.id, !colega.activo)}>
                        <button type="submit">{colega.activo ? 'Desactivar' : 'Activar'}</button>
                      </form>
                      <details>
                        <summary>Editar</summary>
                        <FormularioColega accion={actualizarColega.bind(null, slug, colega.id)} colega={colega} boton="Guardar" />
                      </details>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {esAdmin && (
          <details style={{ marginTop: 16 }}>
            <summary>Agregar colega</summary>
            <FormularioColega accion={agregarColega.bind(null, slug)} boton="Agregar colega" />
          </details>
        )}
      </section>

      <section className="tarjeta">
        <h2>Barrios</h2>
        <p>
          Se editan en la hoja de Google de barrios del equipo (columna «¿Lo atiendo?»). Los cambios de la hoja llegan
          al agente al pulsar «Sincronizar ahora». Aquí se consultan.
        </p>
        <div className="fila-form" style={{ marginBottom: 12, alignItems: 'center' }}>
          <p style={{ margin: 0, color: 'var(--suave)', fontSize: 13 }}>
            {estado?.ultima
              ? `Última sincronización: ${fechaHora.format(new Date(estado.ultima.fecha))}. ${estado.ultima.mensaje}.`
              : 'Aún no hay sincronizaciones registradas.'}
          </p>
          {esAdmin && (
            <form action={sincronizarBarrios.bind(null, slug)}>
              <button type="submit">Sincronizar ahora</button>
            </form>
          )}
        </div>
        <form className="fila-form" style={{ marginBottom: 12 }}>
          <input type="text" name="q" defaultValue={q} aria-label="Buscar barrio" placeholder="Buscar barrio" />
          <select name="atiende" defaultValue={atiende} aria-label="Filtrar" style={{ width: 'auto' }}>
            {FILTROS.map((filtro) => <option key={filtro.valor} value={filtro.valor}>{filtro.titulo}</option>)}
          </select>
          <button type="submit">Buscar</button>
          {(q || atiende) && <Link href={`/t/${slug}/cobertura`}>Limpiar</Link>}
        </form>
        <p style={{ color: 'var(--suave)', fontSize: 13 }}>
          {count ?? 0} {count === 1 ? 'barrio' : 'barrios'}{(count ?? 0) > 200 ? ' (se muestran los primeros 200; usa la búsqueda)' : ''}
        </p>
        <div className="tabla-desplazable">
          <table>
            <thead><tr><th>Barrio</th><th>Localidad</th><th>UPZ</th><th>¿Se atiende?</th><th>Notas</th></tr></thead>
            <tbody>
              {barrios?.map((fila) => (
                <tr key={fila.id}>
                  <td>{fila.barrio}</td>
                  <td>{fila.localidad}</td>
                  <td>{fila.upz ?? ''}</td>
                  <td>
                    <span className={`etiqueta ${fila.atiende === true ? 'si' : fila.atiende === false ? 'no' : ''}`}>
                      {fila.atiende === true ? 'Sí' : fila.atiende === false ? 'No' : 'Sin definir'}
                    </span>
                  </td>
                  <td>{fila.notas ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function FormularioColega({ accion, colega, boton }: {
  accion: (formulario: FormData) => Promise<void>; colega?: Colega; boton: string;
}) {
  return (
    <form action={accion} style={{ display: 'grid', gap: 8, marginTop: 8, maxWidth: 520 }}>
      <input type="text" name="nombre" aria-label="Nombre" placeholder="Nombre (se le dice a la persona)" defaultValue={colega?.nombre} required />
      <input type="text" name="ciudades" aria-label="Ciudades" placeholder="Ciudades que atiende, separadas por comas" defaultValue={colega?.ciudades.join(', ')} />
      <label className="casilla">
        <input type="checkbox" name="valor_bajo" defaultChecked={colega?.valor_bajo} />
        Recibe propiedades de menor valor
      </label>
      <input type="tel" name="telefono" aria-label="Teléfono" placeholder="Teléfono (interno)" defaultValue={colega?.telefono ?? ''} />
      <input type="email" name="correo" aria-label="Correo" placeholder="Correo (interno)" defaultValue={colega?.correo ?? ''} />
      <input type="text" name="notas" aria-label="Notas" placeholder="Notas (opcional)" defaultValue={colega?.notas ?? ''} />
      <div><button type="submit">{boton}</button></div>
    </form>
  );
}
