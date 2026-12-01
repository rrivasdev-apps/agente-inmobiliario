// Colegas para referencias (app.colegas_referencia, migración 0024).

export interface Colega {
  id: string;
  nombre: string;
  telefono: string | null;
  correo: string | null;
  ciudades: string[];
  valor_bajo: boolean;
  activo: boolean;
  notas: string | null;
}

export type DatosColega = Pick<Colega, 'nombre' | 'telefono' | 'correo' | 'ciudades' | 'valor_bajo' | 'notas'>;

const CORREO = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const espacios = (texto: string) => texto.trim().replace(/\s+/g, ' ');

/** "Medellín, Envigado" → ["Medellín", "Envigado"], sin vacíos ni repetidas. */
export function leerCiudades(texto: string): string[] {
  const vistas = new Set<string>();
  return texto.split(/[,;\n]/).map(espacios).filter((ciudad) => {
    const clave = ciudad.toLowerCase();
    if (!ciudad || vistas.has(clave)) return false;
    vistas.add(clave);
    return true;
  });
}

/**
 * Valida el formulario. Devuelve el aviso de error o los datos listos para
 * guardar. La BD vuelve a validar el correo (check) y los permisos (RLS).
 */
export function leerColega(formulario: FormData): { error: string } | { datos: DatosColega } {
  const texto = (campo: string) => espacios(String(formulario.get(campo) ?? ''));
  const nombre = texto('nombre');
  const correo = texto('correo').toLowerCase();
  const ciudades = leerCiudades(String(formulario.get('ciudades') ?? ''));
  const valorBajo = formulario.get('valor_bajo') === 'on';

  if (!nombre) return { error: 'colega_sin_nombre' };
  if (correo && !CORREO.test(correo)) return { error: 'colega_correo' };
  // Un colega de zona sin ciudades nunca se asignaría; el de valor bajo sin ciudades atiende todas.
  if (!ciudades.length && !valorBajo) return { error: 'colega_sin_ciudades' };

  return {
    datos: {
      nombre,
      telefono: texto('telefono') || null,
      correo: correo || null,
      ciudades,
      valor_bajo: valorBajo,
      notas: texto('notas') || null,
    },
  };
}
