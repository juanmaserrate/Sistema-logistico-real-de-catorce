/* ============================================================================
 * ASISTENTE IA DE VIAJES: LA LISTA DE HERRAMIENTAS
 * ============================================================================
 * Fase Base (agente 1). Completo.
 *
 * Junta las herramientas de los seis archivos de herramientas/ en un orden
 * FIJO (viajes, auditoria, exportable, pagos, gps, cambios). El orden importa:
 * la lista va al principio de cada pedido al modelo y se guarda en cache; si
 * cambia de orden, el cache no sirve.
 *
 * Revisa que los nombres sean unicos y validos (snake_case ascii). Si hay un
 * problema, tira Error al arrancar: mejor romper aca que mandarle al modelo
 * dos herramientas con el mismo nombre.
 * ========================================================================= */

import type { Herramienta } from './tipos';
import { HERRAMIENTAS_VIAJES } from './herramientas/viajes';
import { HERRAMIENTAS_AUDITORIA } from './herramientas/auditoria';
import { HERRAMIENTAS_EXPORTABLE } from './herramientas/exportable';
import { HERRAMIENTAS_PAGOS } from './herramientas/pagos';
import { HERRAMIENTAS_GPS } from './herramientas/gpsHorarios';
import { HERRAMIENTAS_CAMBIOS } from './herramientas/cambios';

/** snake_case ascii, de 1 a 64 letras (lo que acepta la API para un nombre). */
const NOMBRE_VALIDO = /^[a-z][a-z0-9_]{0,63}$/;

let lista: Herramienta[] | null = null;
let porNombre: Map<string, Herramienta> | null = null;

function armar(): Herramienta[] {
    if (lista) return lista;
    const grupos: Array<[string, Herramienta[]]> = [
        ['viajes', HERRAMIENTAS_VIAJES],
        ['auditoria', HERRAMIENTAS_AUDITORIA],
        ['exportable', HERRAMIENTAS_EXPORTABLE],
        ['pagos', HERRAMIENTAS_PAGOS],
        ['gpsHorarios', HERRAMIENTAS_GPS],
        ['cambios', HERRAMIENTAS_CAMBIOS],
    ];
    const todas: Herramienta[] = [];
    const mapa = new Map<string, Herramienta>();
    const donde = new Map<string, string>();
    const problemas: string[] = [];
    for (const [archivo, herramientas] of grupos) {
        if (!Array.isArray(herramientas)) {
            problemas.push(`herramientas/${archivo}.ts no exporta una lista`);
            continue;
        }
        for (const h of herramientas) {
            const nombre = h && h.nombre;
            if (typeof nombre !== 'string' || !NOMBRE_VALIDO.test(nombre)) {
                problemas.push(`nombre invalido "${String(nombre)}" en herramientas/${archivo}.ts (tiene que ser snake_case ascii)`);
                continue;
            }
            if (mapa.has(nombre)) {
                problemas.push(`"${nombre}" esta repetida (herramientas/${donde.get(nombre)}.ts y herramientas/${archivo}.ts)`);
                continue;
            }
            mapa.set(nombre, h);
            donde.set(nombre, archivo);
            todas.push(h);
        }
    }
    if (problemas.length) {
        throw new Error('Herramientas del asistente mal armadas: ' + problemas.join('; '));
    }
    lista = todas;
    porNombre = mapa;
    return lista;
}

/** Todas las herramientas, en orden fijo. Tira Error si hay nombres repetidos o invalidos. */
export function todasLasHerramientas(): Herramienta[] {
    return armar().slice();
}

/** La herramienta con ese nombre, o undefined si no existe. */
export function herramientaPorNombre(n: string): Herramienta | undefined {
    armar();
    return porNombre ? porNombre.get(n) : undefined;
}
