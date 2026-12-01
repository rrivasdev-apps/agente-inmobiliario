import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerCiudades, leerColega } from './colegas.ts';

const formulario = (campos: Record<string, string>) => {
  const datos = new FormData();
  for (const [clave, valor] of Object.entries(campos)) datos.set(clave, valor);
  return datos;
};

test('ciudades: separa por comas, limpia espacios y quita repetidas', () => {
  assert.deepEqual(leerCiudades(' Medellín ,  Envigado;medellín,, '), ['Medellín', 'Envigado']);
  assert.deepEqual(leerCiudades(''), []);
});

test('colega de zona: nombre y ciudades obligatorios', () => {
  assert.deepEqual(leerColega(formulario({ nombre: '', ciudades: 'Cali' })), { error: 'colega_sin_nombre' });
  assert.deepEqual(leerColega(formulario({ nombre: 'Ana' })), { error: 'colega_sin_ciudades' });
  assert.deepEqual(leerColega(formulario({ nombre: '  Ana   Ruiz ', ciudades: 'Cali', telefono: ' +57 300 ', correo: 'ANA@X.CO' })), {
    datos: { nombre: 'Ana Ruiz', telefono: '+57 300', correo: 'ana@x.co', ciudades: ['Cali'], valor_bajo: false, notas: null },
  });
});

test('colega de valor bajo: sin ciudades atiende todas', () => {
  const r = leerColega(formulario({ nombre: 'Carla', valor_bajo: 'on' }));
  assert.ok('datos' in r && r.datos.valor_bajo && r.datos.ciudades.length === 0);
});

test('correo inválido se rechaza; vacío se acepta', () => {
  assert.deepEqual(leerColega(formulario({ nombre: 'Ana', ciudades: 'Cali', correo: 'ana@' })), { error: 'colega_correo' });
  const r = leerColega(formulario({ nombre: 'Ana', ciudades: 'Cali', correo: '' }));
  assert.ok('datos' in r && r.datos.correo === null);
});
