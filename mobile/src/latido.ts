import * as TaskManager from 'expo-task-manager';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS } from './config';
import { aPuntoLote } from './gpsLote';
import { leerEstadoCelular } from './saludGps';

/* ============================================================================
 * LATIDO: "estoy vivo" una vez por minuto, aunque el camion no se mueva
 * ============================================================================
 * El GPS principal no manda nada con el camion quieto (filtro de 5 m) y la
 * Torre no sabe si esta detenido o si se corto. Esto va en una tarea APARTE,
 * liviana: no toca la principal ni su intervalo (el 20-nov-2026, 1 s / 0 m en
 * la principal colgo las apps). Se prende desde el servidor (gps_config.latido).
 * No es un punto del recorrido y no se guarda: sin señal, se pierde.
 *
 * OJO, NO PRENDER PARA TODOS SIN PROBARLO: expo-location guarda la hora de la
 * ultima ubicacion en una sola variable para todas las tareas
 * (LocationTaskConsumer.kt, sLastTimestamp) y descarta lo que no sea mas nuevo.
 * Un latido con la hora adelantada puede tapar puntos del recorrido. Probar
 * antes en 1 o 2 celulares, uno con el reloj 2 o 3 minutos adelantado, y
 * comparar cuantos puntos llegan con y sin latido.
 * ========================================================================= */

export const LATIDO_TASK = 'r14-latido';
/** Con que intervalo esta corriendo ahora (para reiniciarla si cambia). */
const CLAVE_CADA_MS = 'r14_latido_cada_ms';

let _ultimoLatido = 0;
let _mandando = false;

/** Prende, apaga o deja como esta el latido segun la config. Se llama con el GPS
 *  principal prendido. Nunca tira error: el latido no puede frenar al GPS. */
export async function ajustarLatido(cfg: { latido: boolean; latidoCadaMs: number }): Promise<void> {
  try {
    if (!cfg.latido) { await apagarLatido(); return; }
    // Sin «todo el tiempo», Android solo la deja prender con otro aviso fijo en
    // la barra. No se agrega: la Torre ya se entera por el estado de los lotes.
    const fondo = await Location.getBackgroundPermissionsAsync();
    if (fondo.status !== 'granted') return;
    const cada = String(cfg.latidoCadaMs);
    if (await Location.hasStartedLocationUpdatesAsync(LATIDO_TASK)) {
      if ((await AsyncStorage.getItem(CLAVE_CADA_MS)) === cada) return;
    }
    await Location.startLocationUpdatesAsync(LATIDO_TASK, {
      accuracy: Location.Accuracy.Balanced,
      timeInterval: cfg.latidoCadaMs,
      distanceInterval: 0,
      pausesUpdatesAutomatically: false,
    });
    await AsyncStorage.setItem(CLAVE_CADA_MS, cada);
  } catch {
    // Sin latido, la app sigue igual que siempre
  }
}

export async function apagarLatido(): Promise<void> {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(LATIDO_TASK)) {
      await Location.stopLocationUpdatesAsync(LATIDO_TASK);
    }
  } catch { /* no estaba prendido */ }
}

/** Avisa como esta el celular sin puntos ni latido. Con la ubicacion apagada o sin
 *  permiso el sistema no entrega nada, y sin esto la Torre no sabria por que. Lo
 *  llama la pantalla mientras el GPS no entrega. Sin señal, se pierde. */
export async function informarEstado(): Promise<void> {
  try {
    const map = Object.fromEntries(await AsyncStorage.multiGet([
      STORAGE_KEYS.apiBase, STORAGE_KEYS.driverId, STORAGE_KEYS.driverName, STORAGE_KEYS.deviceId,
    ])) as Record<string, string | null>;
    const driverId = map[STORAGE_KEYS.driverId];
    const deviceId = map[STORAGE_KEYS.deviceId];
    if (!map[STORAGE_KEYS.apiBase]?.trim() || !driverId || !deviceId) return;
    const estado = await leerEstadoCelular({ fresco: true });
    await mandar(map[STORAGE_KEYS.apiBase]!, {
      deviceId, deviceLabel: map[STORAGE_KEYS.driverName] || 'Chofer', driverId,
      enviadoEn: new Date().toISOString(), points: [], estado,
    });
  } catch { /* se vuelve a probar en un minuto */ }
}

async function mandar(apiBase: string, cuerpo: object): Promise<void> {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 10000);
  try {
    await fetch(`${apiBase.replace(/\/$/, '')}/api/v1/tracking/lote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(tid);
  }
}

TaskManager.defineTask(LATIDO_TASK, async ({ data, error }) => {
  if (error || _mandando) return;
  _mandando = true;
  try {
    const locations = (data as { locations?: Location.LocationObject[] })?.locations;
    if (!locations?.length) return;

    const map = Object.fromEntries(await AsyncStorage.multiGet([
      STORAGE_KEYS.apiBase,
      STORAGE_KEYS.driverId,
      STORAGE_KEYS.driverName,
      STORAGE_KEYS.deviceId,
      STORAGE_KEYS.activeRouteId,
      STORAGE_KEYS.gpsConfig,
    ])) as Record<string, string | null>;

    let cfg: { latido?: boolean; latidoCadaMs?: number } = {};
    try { cfg = JSON.parse(map[STORAGE_KEYS.gpsConfig] || '{}') || {}; } catch { /* sin config */ }
    // Se apago el interruptor: esta tarea no tiene nada que hacer
    if (!cfg.latido) { await apagarLatido(); return; }
    // Si el sistema entrega varios juntos, alcanza con uno
    if (Date.now() - _ultimoLatido < (cfg.latidoCadaMs || 60000) / 2) return;

    const apiBase = map[STORAGE_KEYS.apiBase];
    const driverId = map[STORAGE_KEYS.driverId];
    const deviceId = map[STORAGE_KEYS.deviceId];
    // Cerro sesion: no hay de quien informar
    if (!driverId) { await apagarLatido(); return; }
    if (!apiBase?.trim() || !deviceId) return;
    _ultimoLatido = Date.now();

    const routeRaw = map[STORAGE_KEYS.activeRouteId];
    const routeId = routeRaw && Number.isFinite(Number(routeRaw)) ? Number(routeRaw) : null;
    const p = aPuntoLote(locations[locations.length - 1], routeId);
    const estado = await leerEstadoCelular().catch(() => undefined);

    await mandar(apiBase, {
      deviceId,
      deviceLabel: map[STORAGE_KEYS.driverName] || 'Chofer',
      driverId,
      routeId,
      enviadoEn: new Date().toISOString(),
      points: [],
      latido: { lat: p.lat, lng: p.lng, acc: p.acc, t: p.t },
      estado,
    });
  } catch {
    // Sin señal: este latido se pierde, el proximo sale en un minuto
  } finally {
    _mandando = false;
  }
});
