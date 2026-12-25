import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as Updates from 'expo-updates';
import { BACKGROUND_LOCATION_TASK } from './locationTask';

/* ============================================================================
 * SALUD DEL GPS DE ESTE CELULAR
 * ============================================================================
 * Que permiso tiene la app, si la ubicacion esta prendida y si el GPS de fondo
 * esta andando. Viaja en cada lote y en cada latido, para que la Torre pueda
 * decir POR QUE un camion no reporta. Ademas, las decisiones de «Preparar el
 * celular» y de la autorreparacion, como funciones puras (se prueban sin
 * celular: scripts/probar_salud_gps.js).
 * ========================================================================= */

export type PermisoUbicacion = 'siempre' | 'en_uso' | 'no';

/** Misma forma que EstadoCelularApp en server/src/contratosTorre.ts. */
export interface EstadoCelularApp {
  permiso: PermisoUbicacion;
  ubicacionPrendida: boolean;
  /** La tarea de GPS esta prendida para el sistema. OJO: Android la sigue dando
   *  por prendida aunque haya matado el servicio (queda anotada en el celular). */
  gpsCorriendo: boolean;
  enPantalla: boolean;
  appVersion: string;
  /** El chofer dijo que dejo la bateria «Sin restricciones» (no se puede comprobar). */
  preparado?: boolean;
}

/** '1' = el chofer toco «Ya lo hice» en el punto de la bateria. */
const CLAVE_PREPARADO = 'r14_celular_preparado';
/** La ultima orden de reiniciar el GPS ya aplicada en este celular (ISO). */
export const CLAVE_REINICIO_APLICADO = 'r14_reiniciar_gps_aplicado';
/** «AAAA-MM-DD|chofer»: el dia y quien ficho entrada, mientras no fiche salida. Con el
 *  chofer, para que en un celular compartido no le valga a otro. */
export const CLAVE_FICHADO = 'r14_gps_fichado';

const GUARDADO_MS = 20000;
let _guardado: { estado: EstadoCelularApp; cuando: number } | null = null;
let _leyendo: Promise<EstadoCelularApp> | null = null;

/** Version de la app + el principio del id de la actualizacion: "1.0.0+a1b2c3d4". */
function versionApp(): string {
  const id = Updates.updateId ? `+${Updates.updateId.slice(0, 8)}` : '';
  return `${Updates.runtimeVersion || 'dev'}${id}`;
}

async function leerDelCelular(): Promise<EstadoCelularApp> {
  // Tope de 3 s: si el sistema no contesta, nadie queda esperando para siempre
  let tope: ReturnType<typeof setTimeout> | undefined;
  const demora = new Promise<never>((_, mal) => { tope = setTimeout(() => mal(new Error('sin respuesta')), 3000); });
  try {
    return await Promise.race([consultarCelular(), demora]);
  } finally {
    clearTimeout(tope);
  }
}

async function consultarCelular(): Promise<EstadoCelularApp> {
  const [frente, fondo, ubicacionPrendida, gpsCorriendo, preparado] = await Promise.all([
    Location.getForegroundPermissionsAsync(),
    Location.getBackgroundPermissionsAsync(),
    Location.hasServicesEnabledAsync(),
    Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => false),
    AsyncStorage.getItem(CLAVE_PREPARADO).catch(() => null),
  ]);
  return {
    permiso: fondo.status === 'granted' ? 'siempre' : frente.status === 'granted' ? 'en_uso' : 'no',
    ubicacionPrendida,
    gpsCorriendo,
    enPantalla: AppState.currentState === 'active',
    appVersion: versionApp(),
    preparado: preparado === '1',
  };
}

/** El estado del celular. Se recuerda 20 s para no consultar al sistema con
 *  cada lote; con `fresco` se vuelve a mirar. Tira error si no se pudo leer:
 *  mejor no informar que informar algo falso. */
export async function leerEstadoCelular(opts?: { fresco?: boolean }): Promise<EstadoCelularApp> {
  if (!opts?.fresco && _guardado && Date.now() - _guardado.cuando < GUARDADO_MS) {
    return { ..._guardado.estado, enPantalla: AppState.currentState === 'active' };
  }
  if (opts?.fresco || !_leyendo) {
    const lectura = leerDelCelular()
      .then((estado) => {
        _guardado = { estado, cuando: Date.now() };
        return estado;
      })
      .finally(() => { if (_leyendo === lectura) _leyendo = null; });
    _leyendo = lectura;
  }
  return _leyendo;
}

export async function marcarPreparado(): Promise<void> {
  await AsyncStorage.setItem(CLAVE_PREPARADO, '1').catch(() => {});
  _guardado = null;
}

// ─── Decisiones (sin tocar el celular) ───────────────────────────────────────

export type PuntoPreparar = 'ubicacion' | 'permiso' | 'bateria';

/** Que puntos de «Preparar el celular» faltan, en el orden de la pantalla. */
export function queFalta(e: Pick<EstadoCelularApp, 'permiso' | 'ubicacionPrendida' | 'preparado'>): PuntoPreparar[] {
  const falta: PuntoPreparar[] = [];
  if (!e.ubicacionPrendida) falta.push('ubicacion');
  if (e.permiso !== 'siempre') falta.push('permiso');
  if (!e.preparado) falta.push('bateria');
  return falta;
}

/** Antes de prender el GPS: ¿arranco o abro «Preparar el celular»? La bateria
 *  no frena (no se puede comprobar). Con el interruptor apagado, o si no se
 *  pudo leer el estado, se arranca como siempre. */
export function decidirArranque(
  exigirSiempre: boolean,
  estado: Pick<EstadoCelularApp, 'permiso' | 'ubicacionPrendida' | 'preparado'> | null,
): 'arrancar' | 'preparar' {
  if (!exigirSiempre || !estado) return 'arrancar';
  return queFalta(estado).some((p) => p !== 'bateria') ? 'preparar' : 'arrancar';
}

/** El chofer ficho entrada hoy, le queda un viaje abierto y el GPS no esta
 *  andando: hay que volver a prenderlo (sin contarlo como «prendido solo»). */
export function hayQueReparar(s: {
  corriendo: boolean; fichadoHoy: boolean; salidaFichadaHoy: boolean; hayViajeAbierto: boolean;
}): boolean {
  return !s.corriendo && s.fichadoHoy && !s.salidaFichadaHoy && s.hayViajeAbierto;
}

/** La tarea figura prendida, pero ¿anda? Android puede matar el servicio y dejarla
 *  anotada. Quieto no llegan puntos y es normal: hace falta que haya pasado un rato
 *  Y que el camion este lejos del ultimo (null = no hubo ninguno desde que abrio). */
export function gpsMudo(s: { sinPuntosMs: number; lejosM: number | null; desdeUltimoReinicioMs: number }): boolean {
  if (s.sinPuntosMs < 5 * 60000 || s.desdeUltimoReinicioMs < 10 * 60000) return false;
  return s.lejosM === null || s.lejosM > 150;
}

/** Metros entre dos puntos (cerca alcanza con la cuenta plana). */
export function metrosEntre(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const y = (b.lat - a.lat) * 111320;
  const x = (b.lng - a.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.sqrt(x * x + y * y);
}

/** ¿La orden de reinicio es mas nueva que la ultima aplicada? */
export function ordenMasNueva(orden: string | null | undefined, ultima: string | null | undefined): boolean {
  const o = Date.parse(orden || '');
  if (!Number.isFinite(o)) return false;
  const u = Date.parse(ultima || '');
  return !Number.isFinite(u) || o > u;
}
