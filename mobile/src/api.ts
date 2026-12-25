import { API_BASE, assertApiConfigured, STORAGE_KEYS } from './config';
import type { Route, RouteGeometry, SessionUser, Incident } from './types';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';

function apiUrl(path: string): string {
  assertApiConfigured();
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

const ROUTES_CACHE_KEY = STORAGE_KEYS.routesCache;

// ── Política de reintento por código HTTP ─────────────────────────────────────
// Regla unica para TODAS las colas offline. Antes cada cola decidia distinto y
// se perdian marcas del chofer: un 401 (token vencido a mitad del dia) hacia
// que la entrega se descartara con un cartel de error, en vez de esperar a que
// el chofer se relogueara.
//   RETRY   → conservar en la cola y volver a intentar (red mala, server caido,
//             sesion vencida, rate limit).
//   DISCARD → el server dijo que esto no va a funcionar nunca (parada borrada,
//             body invalido): sacarlo de la cola para no bloquearla.
function httpDisposition(status: number): 'retry' | 'discard' {
  if (status >= 500) return 'retry';           // server caido
  if (status === 401 || status === 403) return 'retry'; // sesion vencida → se recupera al reloguear
  if (status === 408 || status === 429) return 'retry'; // timeout / rate limit
  if (status >= 400) return 'discard';         // 400/404/409/422: no tiene arreglo
  return 'discard';                            // 2xx/3xx: ya se proceso
}

/** true si el error de un fetch es de red (sin señal, timeout, abort). */
function isNetworkError(e: any): boolean {
  const msg = String(e?.message || '');
  return (
    e?.name === 'TypeError' ||
    e?.name === 'AbortError' ||
    /network|fetch|abort|timeout|failed to fetch/i.test(msg)
  );
}

// ── Manejo global de sesión vencida (token 401) ───────────────────────────────
// La app guarda la sesión del chofer pero el token JWT dura 30 días. Cuando
// vence, todas las llamadas autenticadas devuelven 401. Sin este manejo, el
// chofer quedaba "logueado" pero sin poder hacer nada y sin aviso. Ahora una
// sola respuesta 401 dispara el handler que App.tsx usa para cerrar sesión y
// mandarlo a Login con un mensaje claro. La cola offline NO se borra.
let _authExpiredHandler: (() => void) | null = null;
let _authExpiredCoolingDown = false;
export function setAuthExpiredHandler(fn: (() => void) | null): void {
  _authExpiredHandler = fn;
}
function notifyAuthExpired(): void {
  if (_authExpiredCoolingDown) return; // evitar múltiples disparos en ráfaga
  _authExpiredCoolingDown = true;
  try { _authExpiredHandler?.(); } catch { /* */ }
  setTimeout(() => { _authExpiredCoolingDown = false; }, 8000);
}

/** Fetch with automatic retry (exponential backoff) and configurable timeout.
 *  noAuthGuard: true en el login (un 401 ahí = credenciales malas, no sesión vencida). */
async function fetchWithRetry(
  url: string,
  options: RequestInit & { timeout?: number; noAuthGuard?: boolean } = {},
  retries = 3
): Promise<Response> {
  const { timeout = 10000, noAuthGuard = false, ...fetchOpts } = options;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { ...fetchOpts, signal: controller.signal });
      clearTimeout(tid);
      // Token vencido/inválido → avisar a la app (salvo en el propio login).
      // SOLO si la request llevaba Authorization: un 401 en una llamada que
      // salió SIN token es un bug de headers nuestro, no una sesión vencida.
      // (Esto deslogueaba a los choferes en loop cuando geometry iba sin token.)
      if (res.status === 401 && !noAuthGuard) {
        const h = (fetchOpts.headers || {}) as Record<string, string>;
        const hadAuth = Object.keys(h).some((k) => k.toLowerCase() === 'authorization');
        if (hadAuth) notifyAuthExpired();
      }
      return res;
    } catch (e) {
      clearTimeout(tid);
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr;
}

/** Fetch de UN intento con timeout (sin retry/backoff). Para colas offline y
 *  llamadas best-effort: si falla, el caller decide rapido (encolar/descartar)
 *  en vez de colgarse esperando una red que no responde. */
function fetchWithTimeout(
  url: string,
  options: RequestInit & { timeout?: number } = {}
): Promise<Response> {
  return fetchWithRetry(url, options, 0);
}

const AUTH_TOKEN_KEY = 'r14_auth_token';

async function getAuthToken(): Promise<string | null> {
  try { return await AsyncStorage.getItem(AUTH_TOKEN_KEY); } catch { return null; }
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function login(username: string, password: string): Promise<SessionUser> {
  const url = apiUrl('/api/auth/login');
  let res: Response;
  try {
    res = await fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      timeout: 15000,
      noAuthGuard: true, // un 401 aquí = credenciales inválidas, no sesión vencida
    }, 2);
  } catch (e) {
    throw new Error(`No se pudo conectar al servidor (${API_BASE}). Verificá tu conexión a internet.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || 'Error de login');
  const token = (data as { token?: string }).token;
  if (token) await AsyncStorage.setItem(AUTH_TOKEN_KEY, token).catch(() => {});
  const u = (data as { user?: SessionUser }).user;
  if (!u) throw new Error('Respuesta inválida');
  return u;
}

export async function logout(): Promise<void> {
  await AsyncStorage.removeItem(AUTH_TOKEN_KEY).catch(() => {});
}

function localYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Superpone sobre las rutas las marcas que quedaron en la cola offline.
 *  Sin esto, un chofer sin señal marcaba "llegué" o "entregado", la marca iba
 *  a la cola, pero la pantalla seguía mostrando la parada como pendiente
 *  (el refresh traía el estado viejo del server o del cache) — no podía ni
 *  abrir "Finalizar entrega". Ahora lo que él marcó se ve SIEMPRE, y cuando
 *  la cola se envía, el estado real del server coincide y el overlay
 *  desaparece solo (la cola queda vacía). */
async function overlayQueuedStops(routes: Route[]): Promise<Route[]> {
  try {
    const q = await readStopQueue();
    const retries = await readRetryQueue();
    if (!q.length && !retries.length) return routes;
    const byStop = new Map<number, Record<string, unknown>>();
    for (const a of q) {
      byStop.set(a.stopId, { ...(byStop.get(a.stopId) || {}), ...a.body });
    }
    // Las paradas pospuestas sin señal se muestran YA como pospuestas: el chofer
    // tiene que ver su recorrido en el orden real para seguir trabajando, no
    // esperar a que vuelva la señal.
    for (const r of retries) {
      byStop.set(r.stopId, { ...(byStop.get(r.stopId) || {}), status: 'RETRY', actualArrival: null });
    }
    return routes.map((r: any) => {
      let stops = (r.stops || []).map((s: any) => (byStop.has(s.id) ? { ...s, ...byStop.get(s.id) } : s));
      if (retries.length) stops = applyPendingReorder(stops, retries);
      return { ...r, stops };
    });
  } catch {
    return routes;
  }
}

/** Reubica localmente las paradas pospuestas que todavía no se sincronizaron,
 *  con la misma regla que aplica el server: después de `afterStopId`, o al final
 *  del recorrido — pero siempre antes de la vuelta al depósito. */
function applyPendingReorder(stops: any[], retries: OfflineRetryAction[]): any[] {
  let list = [...stops];
  for (const r of retries) {
    const idx = list.findIndex((s) => s.id === r.stopId);
    if (idx < 0) continue;
    const [moved] = list.splice(idx, 1);
    const base = list.filter((s) => s.isReturnToBase);
    const rest = list.filter((s) => !s.isReturnToBase);
    const dest = r.afterStopId != null
      ? rest.findIndex((s) => s.id === r.afterStopId) + 1
      : rest.length;
    rest.splice(dest > 0 ? dest : rest.length, 0, moved);
    list = [...rest, ...base];
  }
  return list.map((s, i) => ({ ...s, sequence: i + 1 }));
}

export async function fetchRoutesToday(driverId: string): Promise<Route[]> {
  const today = localYmd(new Date());
  const q = new URLSearchParams({
    driverId,
    date: today,
    // Los viajes concluidos DE HOY tambien se piden: el chofer conserva la
    // vista de su dia (solo consulta) aunque el operador cierre el viaje.
    // Antes se le "desaparecia la ruta" apenas finalizaba. Mañana el filtro
    // de fecha los saca solo.
    excludeFinished: 'false',
    _ts: String(Date.now()),
  });
  try {
    // Timeout 12s + 1 reintento: si la red esta mal, caemos RAPIDO al cache
    // de hoy (el chofer ve su lista al toque) y el auto-retry de TrackScreen
    // sigue intentando en background hasta que el server responda.
    const res = await fetchWithRetry(
      apiUrl(`/api/v1/routes?${q}`),
      { headers: { 'Cache-Control': 'no-cache', ...(await authHeaders()) }, timeout: 12000 },
      1
    );
    if (!res.ok) throw new Error('No se pudieron cargar las rutas');
    const routes = (await res.json()) as Route[];

    // Filtro anti-zona-horaria: solo viajes cuya fecha sea HOY en el celular.
    const filtered = routes.filter((r: any) => {
      if (r?.date) {
        try {
          const routeYmd = localYmd(new Date(r.date));
          if (routeYmd !== today) return false;
        } catch { /* si el parseo falla, dejamos pasar */ }
      }
      return true;
    });

    // Cachear el resultado para futuros offline fallbacks (SIN overlay: la
    // cola offline se aplica al leer, no al guardar).
    AsyncStorage.setItem(
      ROUTES_CACHE_KEY,
      JSON.stringify({ driverId, date: today, routes: filtered, ts: Date.now() })
    ).catch(() => {});
    return overlayQueuedStops(filtered);
  } catch (e) {
    // Offline fallback: cache del MISMO chofer y del MISMO dia. Si el chofer
    // abre la app al dia siguiente sin señal, no ve el viaje de ayer como
    // activo: muestra vacio hasta reconectar, que es el estado real.
    try {
      const raw = await AsyncStorage.getItem(ROUTES_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached?.driverId === driverId && cached?.date === today && Array.isArray(cached.routes)) {
          return overlayQueuedStops(cached.routes as Route[]);
        }
      }
    } catch {}
    // Marcamos el error para que la pantalla pueda distinguir "no pude bajar
    // las rutas" de "hoy no tenés viajes". Antes los dos casos mostraban el
    // mismo cartel y el chofer creía que no tenía trabajo asignado.
    (e as any).code = 'OFFLINE_NO_CACHE';
    throw e;
  }
}

/** Cantidad de ubicaciones GPS pendientes en la cola offline. */
export async function getPendingLocationCount(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlineLocationQueue);
    if (!raw) return 0;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.length : 0;
  } catch {
    return 0;
  }
}

export async function fetchRouteGeometry(routeId: number): Promise<RouteGeometry | null> {
  const q = new URLSearchParams({ _ts: String(Date.now()) });
  // /api/v1/routes/* requiere token desde abr-2026: esta llamada iba SIN
  // Authorization y devolvía 401 siempre ("Ruta no disponible en el mapa").
  const res = await fetchWithRetry(apiUrl(`/api/v1/routes/${routeId}/geometry?${q}`), {
    headers: { 'Cache-Control': 'no-cache', ...(await authHeaders()) },
    timeout: 8000,
  }, 1);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.points?.length) return null;
  return data as RouteGeometry;
}

export type NavStep = {
  instruction: string;
  distanceText: string;
  distanceMeters: number | null;
  durationText: string;
  maneuver: string | null;
};

export type NavigationToNext = {
  done: boolean;
  message?: string;
  targetStop: { sequence: number; name: string; lat: number; lng: number } | null;
  summary?: string | null;
  steps: NavStep[];
  overviewPolyline?: string | null;
  error?: string;
};

export async function fetchNavigationToNext(
  routeId: number,
  lat: number,
  lng: number
): Promise<NavigationToNext> {
  const q = new URLSearchParams({
    lat: String(lat),
    lng: String(lng),
    _ts: String(Date.now()),
  });
  const res = await fetchWithRetry(apiUrl(`/api/v1/routes/${routeId}/navigation-to-next?${q}`), {
    headers: { 'Cache-Control': 'no-cache', ...(await authHeaders()) },
    timeout: 8000,
  }, 1);
  const data = (await res.json().catch(() => ({}))) as NavigationToNext & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Indicaciones no disponibles');
  }
  return {
    done: !!data.done,
    message: data.message,
    targetStop: data.targetStop ?? null,
    summary: data.summary ?? null,
    steps: Array.isArray(data.steps) ? data.steps : [],
    overviewPolyline: (data as any).overviewPolyline ?? null,
    error: data.error,
  };
}

// ── Offline Stop Queue ────────────────────────────────────────────────────────

interface OfflineStopAction {
  stopId: number;
  body: {
    status?: string;
    actualArrival?: string;
    actualDeparture?: string;
    observations?: string;
    proofPhotoUrl?: string | null;
    deliveryWithoutIssues?: boolean | null;
    cratesDelivered?: number | null;
    cratesRecovered?: number | null;
    cratesDeliveredPeco?: number | null;
    cratesRecoveredPeco?: number | null;
    cratesDeliveredPlasticos?: number | null;
    cratesRecoveredPlasticos?: number | null;
    cratesDeliveredBurzaco?: number | null;
    cratesRecoveredBurzaco?: number | null;
    cratesDeliveredJaula?: number | null;
    cratesRecoveredJaula?: number | null;
    cratesDeliveredDeposito?: number | null;
    cratesRecoveredDeposito?: number | null;
    reasonCode?: string | null;
    llegadaUbicacion?: UbicacionDeMarca | null;
    salidaUbicacion?: UbicacionDeMarca | null;
  };
  timestamp: string;
}

async function readStopQueue(): Promise<OfflineStopAction[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlineStopQueue);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// Tope alto a proposito: una jornada larga sin señal puede acumular cientos de
// marcas y antes se truncaba a 100 EN SILENCIO (se perdian las mas viejas, que
// son justo las que tienen la hora real de las primeras entregas del dia).
const STOP_QUEUE_MAX = 1000;
async function writeStopQueue(queue: OfflineStopAction[]): Promise<void> {
  if (queue.length > STOP_QUEUE_MAX) {
    console.warn(`[stopQueue] DESBORDE: descartando ${queue.length - STOP_QUEUE_MAX} marcas viejas`);
  }
  await AsyncStorage.setItem(STORAGE_KEYS.offlineStopQueue, JSON.stringify(queue.slice(-STOP_QUEUE_MAX)));
}

// Mutex: si flushStopQueue ya está corriendo (ej. polling + AppState dispararon a la vez),
// reusamos la misma promise. Evita que dos llamadas en paralelo lean la misma cola y manden
// las mismas entregas DOS VECES al servidor (lo que crearía duplicados de paradas COMPLETED).
let _stopQueueFlushing: Promise<number> | null = null;
export function flushStopQueue(): Promise<number> {
  if (_stopQueueFlushing) return _stopQueueFlushing;
  _stopQueueFlushing = (async (): Promise<number> => {
    try {
      const queue = await readStopQueue();
      if (!queue.length) return 0;
      // BUG FIX: antes el for usaba `break` ante cualquier error y dejaba
      // los demas stops colgados eternamente. Ahora:
      //  - Error de red (TypeError/timeout): break (no hay senial, esperar)
      //  - Error 4xx (404/409/etc): la parada ya esta procesada o no existe,
      //    la descartamos de la cola y seguimos con la siguiente.
      //  - Error 5xx: break (server caido, reintentar despues)
      //  - 200/2xx OK: sent++ y seguir.
      const stillPending: OfflineStopAction[] = [];
      let sent = 0;
      let networkBroke = false;
      for (let i = 0; i < queue.length; i++) {
        const action = queue[i];
        if (networkBroke) {
          // Una vez que detectamos red caida, ya no intentamos los demas en este pase
          stillPending.push(action);
          continue;
        }
        try {
          const res = await fetchWithTimeout(apiUrl(`/api/v1/stops/${action.stopId}`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify(action.body),
            timeout: 6000,
          });
          if (res.ok) {
            sent++;
          } else if (httpDisposition(res.status) === 'discard') {
            // El stop no existe o ya fue procesado: descartar de la cola
            console.warn(`[flushStopQueue] Descartando stop ${action.stopId} HTTP ${res.status}`);
            sent++; // contar como procesado para no quedarnos atascados
          } else {
            // 5xx / 401 / 429: conservar. El 401 se recupera solo cuando el
            // chofer se reloguea; antes se descartaba y la entrega se perdia.
            stillPending.push(action);
            networkBroke = true;
          }
        } catch {
          // Error de red real: detener y conservar
          stillPending.push(action);
          networkBroke = true;
        }
      }
      if (stillPending.length === 0) {
        await AsyncStorage.removeItem(STORAGE_KEYS.offlineStopQueue);
      } else {
        await writeStopQueue(stillPending);
      }
      return sent;
    } finally {
      _stopQueueFlushing = null;
    }
  })();
  return _stopQueueFlushing;
}

export async function getPendingStopCount(): Promise<number> {
  const q = await readStopQueue();
  return q.length;
}

export interface UbicacionDeMarca { lat: number; lng: number; acc: number | null }

/** La ultima posicion que tiene el celular (la del seguimiento, de hace
 *  segundos), sin pedirle al GPS una nueva. Tope 1,5 s; si no hay, null. */
async function ubicacionRapida(): Promise<UbicacionDeMarca | null> {
  try {
    const pos = await Promise.race([
      Location.getLastKnownPositionAsync({ maxAge: 120000, requiredAccuracy: 150 }),
      new Promise<null>((ok) => setTimeout(() => ok(null), 1500)),
    ]);
    if (!pos) return null;
    return { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy ?? null };
  } catch {
    return null;
  }
}

/** Como tiene que mandar el GPS este celular (lo decide el servidor). Se
 *  guarda para la tarea de fondo; si no hay señal, queda lo ultimo que se supo. */
export interface ConfigGps {
  lotes: boolean; intervaloMs: number; distanciaM: number; autoInicio: boolean;
  /** Hora (ISO) en que la oficina pidio destrabar esta app, o null. */
  destrabar?: string | null;
  /** Mandar un «estoy vivo» por minuto aunque el camion no se mueva (latido.ts). */
  latido: boolean;
  latidoCadaMs: number;
  /** No prender el GPS sin el permiso «todo el tiempo» y la ubicacion prendida. */
  exigirSiempre: boolean;
  /** Con la app abierta, reiniciar el GPS que figura prendido pero no entrega puntos. */
  reparar: boolean;
  telefonoOficina: string | null;
  /** Hora (ISO) de la ultima orden de reiniciar el GPS, o null. */
  reiniciarGps: string | null;
}
export async function cargarConfigGps(driverId: string, deviceId: string): Promise<ConfigGps> {
  const porDefecto: ConfigGps = {
    lotes: false, intervaloMs: 5000, distanciaM: 15, autoInicio: false,
    latido: false, latidoCadaMs: 60000, exigirSiempre: false, reparar: false, telefonoOficina: null, reiniciarGps: null,
  };
  try {
    const q = `?driverId=${encodeURIComponent(driverId)}&deviceId=${encodeURIComponent(deviceId)}`;
    const res = await fetchWithTimeout(apiUrl(`/api/v1/tracking/config${q}`), { timeout: 4000 });
    if (!res.ok) throw new Error(String(res.status));
    const d = (await res.json()) as Partial<ConfigGps>;
    const cfg: ConfigGps = {
      lotes: !!d.lotes,
      intervaloMs: Math.min(30000, Math.max(1000, Number(d.intervaloMs) || 5000)),
      distanciaM: Math.min(100, Math.max(0, Number.isFinite(Number(d.distanciaM)) ? Number(d.distanciaM) : 15)),
      autoInicio: !!d.autoInicio,
      destrabar: typeof (d as any).destrabar === 'string' ? (d as any).destrabar : null,
      latido: d.latido === true,
      latidoCadaMs: Math.min(600000, Math.max(30000, Number(d.latidoCadaMs) || 60000)),
      exigirSiempre: d.exigirSiempre === true,
      reparar: d.reparar === true,
      telefonoOficina: (d.telefonoOficina != null && String(d.telefonoOficina).trim()) || null,
      reiniciarGps: typeof d.reiniciarGps === 'string' ? d.reiniciarGps : null,
    };
    await AsyncStorage.setItem(STORAGE_KEYS.gpsConfig, JSON.stringify(cfg));
    return cfg;
  } catch {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEYS.gpsConfig);
      const c = raw ? JSON.parse(raw) : null;
      if (c && typeof c === 'object') return { ...porDefecto, ...c };
    } catch { /* sin nada guardado */ }
    return porDefecto;
  }
}

export async function patchStop(
  stopId: number,
  body: {
    status?: string;
    actualArrival?: string;
    actualDeparture?: string;
    observations?: string;
    proofPhotoUrl?: string | null;
    deliveryWithoutIssues?: boolean | null;
    cratesDelivered?: number | null;
    cratesRecovered?: number | null;
    cratesDeliveredPeco?: number | null;
    cratesRecoveredPeco?: number | null;
    cratesDeliveredPlasticos?: number | null;
    cratesRecoveredPlasticos?: number | null;
    cratesDeliveredBurzaco?: number | null;
    cratesRecoveredBurzaco?: number | null;
    cratesDeliveredJaula?: number | null;
    cratesRecoveredJaula?: number | null;
    cratesDeliveredDeposito?: number | null;
    cratesRecoveredDeposito?: number | null;
    reasonCode?: string | null;
    llegadaUbicacion?: UbicacionDeMarca | null;
    salidaUbicacion?: UbicacionDeMarca | null;
  }
): Promise<unknown> {
  // Donde esta el celular al marcar. Nunca demora la marca: si en 1,5 s no hay
  // una posicion reciente, se manda sin ella (el servidor la completa con el
  // recorrido).
  if ((body.actualArrival || body.actualDeparture) && !body.llegadaUbicacion && !body.salidaUbicacion) {
    const u = await ubicacionRapida();
    if (u) body = { ...body, ...(body.actualArrival ? { llegadaUbicacion: u } : {}), ...(body.actualDeparture ? { salidaUbicacion: u } : {}) };
  }
  const enqueue = async () => {
    const queue = await readStopQueue();
    queue.push({ stopId, body, timestamp: new Date().toISOString() });
    await writeStopQueue(queue);
    return { queued: true };
  };
  try {
    // Timeout 6s: con senial debil el fetch sin timeout colgaba la UI del
    // chofer; al abortar, cae al catch de abajo y la accion va a la cola offline.
    const res = await fetchWithTimeout(apiUrl(`/api/v1/stops/${stopId}`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify(body),
      timeout: 6000,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // BUG FIX: antes CUALQUIER respuesta no-OK tiraba un throw y la marca del
      // chofer se perdia con un cartel de error. El caso mas comun era el 401
      // (token de 30 dias vencido a mitad de la jornada): la entrega, con su
      // hora real, se iba a la basura. Ahora los codigos recuperables van a la
      // cola y salen solos cuando el chofer se reloguea o vuelve el server.
      if (httpDisposition(res.status) === 'retry') return await enqueue();
      throw new Error((data as { error?: string }).error || 'No se pudo actualizar la parada');
    }
    // Flush any pending offline actions on success
    flushStopQueue().catch(() => {});
    return data;
  } catch (e: any) {
    // Network error → queue for later.
    // navigator.onLine NO existe en React Native: la única señal confiable de estar offline
    // es que fetch lance (TypeError o AbortError). Cualquier error de red lo encolamos.
    if (isNetworkError(e)) return await enqueue();
    throw e;
  }
}

/**
 * Sube foto al servidor y devuelve URL absoluta lista para guardar en proofPhotoUrl.
 */
export async function uploadProofPhoto(localUri: string): Promise<string> {
  assertApiConfigured();
  const form = new FormData();
  form.append('photo', {
    uri: localUri,
    name: 'proof.jpg',
    type: 'image/jpeg',
  } as unknown as Blob);

  const res = await fetchWithTimeout(apiUrl('/api/upload-photo'), {
    method: 'POST',
    headers: { ...(await authHeaders()) },
    body: form,
    timeout: 25000, // fotos son grandes; 25s antes de abortar y dejar en cola
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !data.url) {
    throw new Error(data.error || 'No se pudo subir la foto');
  }
  const path = data.url.startsWith('/') ? data.url : `/${data.url}`;
  const base = API_BASE.replace(/\/$/, '');
  return `${base}${path}`;
}

export async function postTrackingLocation(payload: {
  deviceId: string;
  deviceLabel: string;
  driverId: string;
  routeId: number | null;
  latitude: number;
  longitude: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
}): Promise<void> {
  // Reintentos exponenciales (0.5s, 2s, 5s) antes de considerar fallido.
  const delays = [0, 500, 2000, 5000];
  let lastErr: unknown = null;
  for (const d of delays) {
    if (d > 0) await new Promise((r) => setTimeout(r, d));
    try {
      const res = await fetchWithTimeout(apiUrl('/api/v1/tracking/location'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        timeout: 7000,
      });
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('postTrackingLocation failed');
}

/** Healthcheck al servidor: devuelve latencia (ms) o null si falla. */
export async function pingServer(timeout = 4000): Promise<number | null> {
  const started = Date.now();
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(apiUrl('/api/v1/ping'), { signal: controller.signal });
    clearTimeout(tid);
    if (!res.ok) return null;
    return Date.now() - started;
  } catch {
    clearTimeout(tid);
    return null;
  }
}

// ── Cola offline de fichajes (entrada / salida) ───────────────────────────────
// Antes el fichaje no tenia cola: si el chofer fichaba entrada sin señal, la
// llamada fallaba, se tragaba el error con .catch(()=>{}) y el operador veia el
// viaje en PENDING toda la mañana. Ahora se encola CON LA HORA DEL CELULAR y el
// server la respeta al sincronizar (parametro `at`).

interface OfflinePunchAction {
  routeId: number;
  driverId: string;
  action: 'start' | 'end';
  at: string; // ISO del momento real en que el chofer ficho
}

const PUNCH_QUEUE_MAX = 200;

async function readPunchQueue(): Promise<OfflinePunchAction[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlinePunchQueue);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

async function writePunchQueue(queue: OfflinePunchAction[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEYS.offlinePunchQueue, JSON.stringify(queue.slice(-PUNCH_QUEUE_MAX)));
}

export async function getPendingPunchCount(): Promise<number> {
  return (await readPunchQueue()).length;
}

/** Un fichaje ya sincronizado no se reintenta: el backend es idempotente
 *  ("ya fue iniciado" devuelve OK), asi que descartamos por disposicion HTTP. */
let _punchQueueFlushing: Promise<number> | null = null;
export function flushPunchQueue(): Promise<number> {
  if (_punchQueueFlushing) return _punchQueueFlushing;
  _punchQueueFlushing = (async (): Promise<number> => {
    try {
      const queue = await readPunchQueue();
      if (!queue.length) return 0;
      const stillPending: OfflinePunchAction[] = [];
      let sent = 0;
      let networkBroke = false;
      for (const item of queue) {
        if (networkBroke) { stillPending.push(item); continue; }
        try {
          const res = await fetchWithTimeout(apiUrl(`/api/v1/routes/${item.routeId}/recorrido`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify({ driverId: item.driverId, action: item.action, at: item.at }),
            timeout: 8000,
          });
          if (res.ok || httpDisposition(res.status) === 'discard') sent++;
          else { stillPending.push(item); networkBroke = true; }
        } catch {
          stillPending.push(item);
          networkBroke = true;
        }
      }
      if (stillPending.length === 0) await AsyncStorage.removeItem(STORAGE_KEYS.offlinePunchQueue);
      else await writePunchQueue(stillPending);
      return sent;
    } finally {
      _punchQueueFlushing = null;
    }
  })();
  return _punchQueueFlushing;
}

// ── Cerrar una ruta y finalizar el viaje ─────────────────────────────────
// Hasta ahora el viaje lo cerraba la parada del deposito: si el chofer no la
// marcaba, quedaba abierto para siempre. Y un viaje de dos o tres rutas no
// tenia forma de cerrar la primera sin terminar todo.
//
// La hora que se guarda es la del momento en que el chofer APRETO, no la que
// llega al servidor. Sin eso, un cierre hecho en un sotano quedaria con la hora
// en que el telefono recupero senal, que puede ser dos horas despues.

interface OfflineTramoAction {
  tripId: number;
  /** 'cerrar' = una ruta; 'finalizar' = todo el viaje. */
  tipo: 'cerrar' | 'finalizar';
  ruta?: string;
  motivo?: string | null;
  at: string;
}

const TRAMO_QUEUE_MAX = 200;

async function readTramoQueue(): Promise<OfflineTramoAction[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlineTramoQueue);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

async function writeTramoQueue(q: OfflineTramoAction[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEYS.offlineTramoQueue, JSON.stringify(q.slice(-TRAMO_QUEUE_MAX)));
}

export async function getPendingTramoCount(): Promise<number> {
  return (await readTramoQueue()).length;
}

async function encolarTramo(accion: OfflineTramoAction): Promise<void> {
  const q = await readTramoQueue();
  q.push(accion);
  await writeTramoQueue(q);
}

async function enviarTramo(a: OfflineTramoAction): Promise<Response> {
  const url = a.tipo === 'cerrar'
    ? apiUrl(`/api/v1/trips/${a.tripId}/tramos/cerrar`)
    : apiUrl(`/api/v1/trips/${a.tripId}/finalizar`);
  const body = a.tipo === 'cerrar'
    ? { ruta: a.ruta, motivo: a.motivo ?? null, at: a.at }
    : { motivo: a.motivo ?? null, at: a.at };
  return fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(body),
    timeout: 10000,
  });
}

/** Cierra una ruta del viaje sin terminarlo. Si no hay senal, queda en cola. */
export async function cerrarRutaDelViaje(
  tripId: number, ruta: string, motivo?: string | null
): Promise<{ enviado: boolean; error?: string }> {
  const accion: OfflineTramoAction = { tripId, tipo: 'cerrar', ruta, motivo: motivo ?? null, at: new Date().toISOString() };
  try {
    const res = await enviarTramo(accion);
    if (res.ok) return { enviado: true };
    // 4xx = el servidor lo rechazo por un motivo concreto (saltear una ruta,
    // hora imposible). Reintentarlo no lo va a arreglar: se avisa y listo.
    if (httpDisposition(res.status) === 'discard') {
      const d = await res.json().catch(() => ({} as any));
      return { enviado: false, error: d?.error || 'El servidor rechazo el cierre' };
    }
    await encolarTramo(accion);
    return { enviado: false };
  } catch {
    await encolarTramo(accion);
    return { enviado: false };
  }
}

/** Finaliza el viaje este donde este el chofer. Si no hay senal, queda en cola. */
export async function finalizarViaje(
  tripId: number, motivo?: string | null
): Promise<{ enviado: boolean; error?: string; code?: string }> {
  const accion: OfflineTramoAction = { tripId, tipo: 'finalizar', motivo: motivo ?? null, at: new Date().toISOString() };
  try {
    const res = await enviarTramo(accion);
    if (res.ok) return { enviado: true };
    if (httpDisposition(res.status) === 'discard') {
      const d = await res.json().catch(() => ({} as any));
      return { enviado: false, error: d?.error || 'El servidor rechazo el cierre', code: d?.code };
    }
    await encolarTramo(accion);
    return { enviado: false };
  } catch {
    await encolarTramo(accion);
    return { enviado: false };
  }
}

let _tramoQueueFlushing: Promise<number> | null = null;
export function flushTramoQueue(): Promise<number> {
  if (_tramoQueueFlushing) return _tramoQueueFlushing;
  _tramoQueueFlushing = (async (): Promise<number> => {
    try {
      const queue = await readTramoQueue();
      if (!queue.length) return 0;
      const stillPending: OfflineTramoAction[] = [];
      let sent = 0;
      let networkBroke = false;
      for (const item of queue) {
        if (networkBroke) { stillPending.push(item); continue; }
        try {
          const res = await enviarTramo(item);
          // Un rechazo del servidor no se reintenta eternamente: si la ruta ya
          // estaba cerrada o el viaje ya termino, la accion ya no tiene sentido.
          if (res.ok || httpDisposition(res.status) === 'discard') sent++;
          else { stillPending.push(item); networkBroke = true; }
        } catch {
          stillPending.push(item);
          networkBroke = true;
        }
      }
      if (stillPending.length === 0) await AsyncStorage.removeItem(STORAGE_KEYS.offlineTramoQueue);
      else await writeTramoQueue(stillPending);
      return sent;
    } finally {
      _tramoQueueFlushing = null;
    }
  })();
  return _tramoQueueFlushing;
}

// ── Posponer una parada ("no pude, vuelvo más tarde") ─────────────────────────
// El chofer llega, el local está cerrado, y piensa pasar de nuevo al final del
// recorrido. Antes solo podía marcar "No entregado" (definitivo, aunque después
// entregara) o no marcar nada. Ahora la parada queda viva y se reubica.

interface OfflineRetryAction {
  stopId: number;
  reason: string;
  note?: string | null;
  afterStopId?: number | null;
  at: string; // hora real del intento fallido
}

const RETRY_QUEUE_MAX = 200;

async function readRetryQueue(): Promise<OfflineRetryAction[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlineRetryQueue);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

async function writeRetryQueue(q: OfflineRetryAction[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEYS.offlineRetryQueue, JSON.stringify(q.slice(-RETRY_QUEUE_MAX)));
}

export async function getPendingRetryCount(): Promise<number> {
  return (await readRetryQueue()).length;
}

/** Las acciones pendientes se superponen sobre las rutas (igual que las paradas)
 *  para que el chofer vea el reintento aunque todavía no haya salido al server. */
export async function readPendingRetries(): Promise<
  { stopId: number; afterStopId: number | null }[]
> {
  const q = await readRetryQueue();
  return q.map((a) => ({ stopId: a.stopId, afterStopId: a.afterStopId ?? null }));
}

let _retryQueueFlushing: Promise<number> | null = null;
export function flushRetryQueue(): Promise<number> {
  if (_retryQueueFlushing) return _retryQueueFlushing;
  _retryQueueFlushing = (async (): Promise<number> => {
    try {
      const queue = await readRetryQueue();
      if (!queue.length) return 0;
      const stillPending: OfflineRetryAction[] = [];
      let sent = 0;
      let networkBroke = false;
      for (const item of queue) {
        if (networkBroke) { stillPending.push(item); continue; }
        try {
          const res = await fetchWithTimeout(apiUrl(`/api/v1/stops/${item.stopId}/retry-later`), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify(item),
            timeout: 8000,
          });
          if (res.ok || httpDisposition(res.status) === 'discard') sent++;
          else { stillPending.push(item); networkBroke = true; }
        } catch {
          stillPending.push(item);
          networkBroke = true;
        }
      }
      if (stillPending.length === 0) await AsyncStorage.removeItem(STORAGE_KEYS.offlineRetryQueue);
      else await writeRetryQueue(stillPending);
      return sent;
    } finally {
      _retryQueueFlushing = null;
    }
  })();
  return _retryQueueFlushing;
}

export async function postponeStop(params: {
  stopId: number;
  reason: string;
  note?: string | null;
  /** Parada después de la cual quiere reintentarla. null = al final. */
  afterStopId?: number | null;
}): Promise<{ queued?: boolean }> {
  const item: OfflineRetryAction = {
    stopId: params.stopId,
    reason: params.reason,
    note: params.note ?? null,
    afterStopId: params.afterStopId ?? null,
    at: new Date().toISOString(),
  };
  const enqueue = async () => {
    const q = await readRetryQueue();
    q.push(item);
    await writeRetryQueue(q);
    return { queued: true };
  };
  try {
    const res = await fetchWithTimeout(apiUrl(`/api/v1/stops/${item.stopId}/retry-later`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify(item),
      timeout: 8000,
    });
    if (!res.ok) {
      if (httpDisposition(res.status) === 'retry') return await enqueue();
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || 'No se pudo posponer la parada');
    }
    return {};
  } catch (e: any) {
    if (isNetworkError(e)) return await enqueue();
    throw e;
  }
}

export async function patchRouteRecorrido(
  routeId: number,
  driverId: string,
  action: 'start' | 'end'
): Promise<{ queued?: boolean }> {
  // `at` se calcula ACA, no en el server: si esto termina en la cola offline y
  // sincroniza tres horas mas tarde, la hora que queda registrada sigue siendo
  // la real del fichaje.
  const at = new Date().toISOString();
  const enqueue = async () => {
    const q = await readPunchQueue();
    q.push({ routeId, driverId, action, at });
    await writePunchQueue(q);
    return { queued: true };
  };
  try {
    // Fichar entrada/salida es accion critica del chofer: 1 retry + timeout 8s
    // para que con senial debil falle rapido y encole en vez de colgarse.
    const res = await fetchWithRetry(apiUrl(`/api/v1/routes/${routeId}/recorrido`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify({ driverId, action, at }),
      timeout: 8000,
    }, 1);
    if (!res.ok) {
      if (httpDisposition(res.status) === 'retry') return await enqueue();
      const data = await res.json().catch(() => ({}));
      const msg = (data as { error?: string }).error || '';
      // Filtramos los avisos benignos del backend ("ya fue iniciado" / "ya fue terminado").
      // Cualquier otro mensaje SI es un error real y se eleva al chofer.
      const benign = /ya fue (iniciado|terminado|finalizado|comenzado)/i.test(msg);
      if (!benign) throw new Error(msg || 'Error al actualizar recorrido');
    }
    flushPunchQueue().catch(() => {});
    return {};
  } catch (e: any) {
    if (isNetworkError(e)) return await enqueue();
    throw e;
  }
}

/** Notifica al servidor que el dispositivo ya no está en ruta: marca sus DeviceLocations como inactivas */
export async function deactivateDevice(deviceId: string): Promise<void> {
  try {
    await fetchWithTimeout(apiUrl('/api/v1/tracking/deactivate-device'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId }),
      timeout: 5000,
    });
  } catch {
    // Si falla (sin red), no bloquear el flujo del chofer
  }
}

// ── Historial de rutas ────────────────────────────────────────────────────────

export async function fetchRouteHistory(driverId: string, days = 30): Promise<Route[]> {
  // excludeFinished=false es OBLIGATORIO aca: el server excluye viajes
  // terminados por defecto, y el historial es justamente eso — sin este
  // parametro el Historial del chofer venia practicamente vacio.
  const q = new URLSearchParams({ driverId, days: String(days), excludeFinished: 'false', _ts: String(Date.now()) });
  const res = await fetchWithRetry(
    apiUrl(`/api/v1/routes?${q}`),
    { headers: { 'Cache-Control': 'no-cache', ...(await authHeaders()) } }
  );
  if (!res.ok) throw new Error('No se pudo cargar el historial');
  return (await res.json()) as Route[];
}

// ── Reordenamiento de paradas ─────────────────────────────────────────────────

export async function reorderRouteStops(
  routeId: number,
  newOrder: { stopId: number; sequence: number }[],
  justification: string,
  driverName: string
): Promise<void> {
  const res = await fetchWithRetry(apiUrl(`/api/v1/routes/${routeId}/stops/reorder`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify({ newOrder, justification, driverName }),
    timeout: 8000,
  }, 1);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || 'No se pudo reordenar las paradas');
  }
}

// ── Push Token ────────────────────────────────────────────────────────────────
export async function registerPushToken(userId: string, token: string): Promise<void> {
  try {
    await fetchWithTimeout(apiUrl(`/api/v1/users/${userId}/push-token`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify({ token }),
      timeout: 5000,
    });
  } catch (e) {
    console.warn('[push] Error registering token:', e);
  }
}

// ── Vehicle KM ────────────────────────────────────────────────────────────────
export async function updateVehicleKm(plate: string, km: number): Promise<void> {
  try {
    await fetchWithTimeout(apiUrl(`/api/v1/vehicles/${encodeURIComponent(plate)}/km`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify({ km }),
      timeout: 5000,
    });
  } catch (e) {
    console.warn('[km] Error updating km:', e);
  }
}

// ── Incidents ─────────────────────────────────────────────────────────────────

interface OfflineIncidentAction {
  driverId: string;
  tripId?: number | null;
  type: string;
  description: string;
  photoUrl?: string | null;
  timestamp: string;
}

const INCIDENT_QUEUE_MAX = 200;

async function readIncidentQueue(): Promise<OfflineIncidentAction[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlineIncidentQueue);
    if (!raw) return [];
    return JSON.parse(raw) || [];
  } catch { return []; }
}

async function writeIncidentQueue(q: OfflineIncidentAction[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEYS.offlineIncidentQueue, JSON.stringify(q.slice(-INCIDENT_QUEUE_MAX)));
}

export async function getPendingIncidentCount(): Promise<number> {
  return (await readIncidentQueue()).length;
}

/** Total de acciones del chofer esperando señal (las 4 colas).
 *  El poller usaba SOLO la cola de paradas para decidir si flushear: si un
 *  chofer tenia una foto o una incidencia pendiente pero ninguna parada, no se
 *  sincronizaba nunca hasta que minimizara y volviera a abrir la app. */
export async function getPendingTotalCount(): Promise<number> {
  const [stops, photos, incidents, punches, retries] = await Promise.all([
    getPendingStopCount(),
    getPendingPhotoCount(),
    getPendingIncidentCount(),
    getPendingPunchCount(),
    getPendingRetryCount(),
  ]);
  return stops + photos + incidents + punches + retries;
}

// ─── Cola offline de FOTOS de comprobante ────────────────────────────────────
// Cuando un chofer entrega con foto pero no tiene señal, la foto se guarda acá
// con el stopId. Cuando vuelve la red, flushPhotoQueue() la sube y patchea el
// stop con la URL para que figure en planificación.
type OfflinePhoto = { stopId: number; localUri: string; queuedAt: string };

async function readPhotoQueue(): Promise<OfflinePhoto[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEYS.offlinePhotoQueue);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

const PHOTO_QUEUE_MAX = 200; // antes 50: una jornada sin señal excede ese tope
async function writePhotoQueue(q: OfflinePhoto[]): Promise<void> {
  if (q.length > PHOTO_QUEUE_MAX) {
    console.warn(`[photoQueue] DESBORDE: descartando ${q.length - PHOTO_QUEUE_MAX} fotos viejas`);
  }
  await AsyncStorage.setItem(STORAGE_KEYS.offlinePhotoQueue, JSON.stringify(q.slice(-PHOTO_QUEUE_MAX)));
}

export async function enqueueOfflinePhoto(stopId: number, localUri: string): Promise<void> {
  const q = await readPhotoQueue();
  q.push({ stopId, localUri, queuedAt: new Date().toISOString() });
  await writePhotoQueue(q);
}

export async function getPendingPhotoCount(): Promise<number> {
  const q = await readPhotoQueue();
  return q.length;
}

let _photoQueueFlushing: Promise<void> | null = null;
export function flushPhotoQueue(): Promise<void> {
  if (_photoQueueFlushing) return _photoQueueFlushing;
  _photoQueueFlushing = (async (): Promise<void> => {
    try {
      const queue = await readPhotoQueue();
      if (!queue.length) return;
      const remaining: OfflinePhoto[] = [];
      // networkBroke: sin esto, con 10 fotos y sin señal el flush tardaba
      // 10 × 25s = 4 minutos peleando contra una red que no está.
      let networkBroke = false;
      for (const p of queue) {
        if (networkBroke) { remaining.push(p); continue; }
        try {
          const url = await uploadProofPhoto(p.localUri);
          // Patcheamos el stop con la URL (idempotente: si el stop ya estaba COMPLETED,
          // solo le agregamos la foto). Si el patch falla, mantenemos en cola.
          const res = await fetchWithTimeout(apiUrl(`/api/v1/stops/${p.stopId}`), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify({ proofPhotoUrl: url }),
            timeout: 6000,
          });
          if (!res.ok) {
            remaining.push(p);
            if (httpDisposition(res.status) === 'retry') networkBroke = true;
          }
        } catch (e) {
          remaining.push(p);
          if (isNetworkError(e)) networkBroke = true;
        }
      }
      if (remaining.length === 0) await AsyncStorage.removeItem(STORAGE_KEYS.offlinePhotoQueue);
      else await writePhotoQueue(remaining);
    } finally {
      _photoQueueFlushing = null;
    }
  })();
  return _photoQueueFlushing;
}

// Mismo mutex que flushStopQueue: evita que dos llamadas en paralelo dupliquen incidencias.
let _incidentQueueFlushing: Promise<void> | null = null;
export function flushIncidentQueue(): Promise<void> {
  if (_incidentQueueFlushing) return _incidentQueueFlushing;
  _incidentQueueFlushing = (async (): Promise<void> => {
    try {
      const queue = await readIncidentQueue();
      if (!queue.length) return;
      // Antes: `break` ante CUALQUIER !res.ok. Una incidencia rechazada con 400
      // (ej. viaje borrado) bloqueaba la cola para siempre y las siguientes
      // nunca llegaban. Ahora se descarta la mala y se sigue.
      const stillPending: OfflineIncidentAction[] = [];
      let networkBroke = false;
      for (const action of queue) {
        if (networkBroke) { stillPending.push(action); continue; }
        try {
          const res = await fetchWithTimeout(apiUrl('/api/v1/incidents'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify(action),
            timeout: 8000,
          });
          if (!res.ok && httpDisposition(res.status) === 'retry') {
            stillPending.push(action);
            networkBroke = true;
          }
        } catch {
          stillPending.push(action);
          networkBroke = true;
        }
      }
      if (stillPending.length === 0) await AsyncStorage.removeItem(STORAGE_KEYS.offlineIncidentQueue);
      else await writeIncidentQueue(stillPending);
    } finally {
      _incidentQueueFlushing = null;
    }
  })();
  return _incidentQueueFlushing;
}

export async function reportIncident(payload: {
  driverId: string;
  tripId?: number | null;
  type: string;
  description: string;
  photoUrl?: string | null;
}): Promise<Incident | { queued: true }> {
  try {
    const res = await fetchWithTimeout(apiUrl('/api/v1/incidents'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
      body: JSON.stringify(payload),
      timeout: 8000,
    });
    if (!res.ok) throw new Error('Server error');
    flushIncidentQueue().catch(() => {});
    return (await res.json()) as Incident;
  } catch {
    // Queue offline
    const queue = await readIncidentQueue();
    queue.push({ ...payload, timestamp: new Date().toISOString() });
    await writeIncidentQueue(queue);
    return { queued: true };
  }
}
