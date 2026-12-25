import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  ActivityIndicator,
  Alert,
  Platform,
  Linking,
  AppState,
  type AppStateStatus,
  RefreshControl,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/types';
import { StatusBar } from 'expo-status-bar';
// Micro-interacciones. Es Animated de React Native, JavaScript puro: viaja por
// aire con `eas update`, sin APK nuevo.
import {
  Aparece, BarraProgreso, BotonToque, Destello, Golpe, Late, useNumero,
} from '../components/motion';

// La pestaña "Mapa" fue dada de baja (jul-2026, pedido del usuario): los
// choferes usan solo el listado de paradas; el mapa con trazado no se usaba
// y consumía geometría del servidor. react-native-maps ya no se importa acá.
import * as Location from 'expo-location';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { SessionUser, Route, Stop } from '../types';
import {
  fetchRoutesToday,
  postTrackingLocation,
  patchStop,
  patchRouteRecorrido,
  deactivateDevice,
  flushStopQueue,
  flushIncidentQueue,
  flushPhotoQueue,
  flushPunchQueue,
  flushRetryQueue,
  flushTramoQueue,
  cerrarRutaDelViaje,
  finalizarViaje,
  getPendingTotalCount,
  getPendingLocationCount,
  pingServer,
  cargarConfigGps,
  type ConfigGps,
} from '../api';
import AsyncStorage from '@react-native-async-storage/async-storage';
import StopDeliveryModal from '../components/StopDeliveryModal';
import MotivoModal from '../components/MotivoModal';
import CratesModal from '../components/CratesModal';
import { resumenPorTipo } from '../components/CajonesPorTipo';
import IncidentModal from '../components/IncidentModal';
import ReorderModal from '../components/ReorderModal';
import PrepararCelular, { abrirAjusteBateria } from '../components/PrepararCelular';
import {
  getOrCreateDeviceId,
  setActiveRouteId,
  clearSession,
} from '../sessionStorage';
import { BACKGROUND_LOCATION_TASK } from '../locationTask';
import { ultimaEntregaGps } from '../gpsLote';
import { decidirGpsAlAbrir } from '../gpsAuto';
import { soltarTodo, ordenPendiente, marcarOrdenAplicada } from '../destrabar';
import { ajustarLatido, apagarLatido, informarEstado } from '../latido';
import {
  CLAVE_FICHADO, CLAVE_REINICIO_APLICADO,
  leerEstadoCelular, decidirArranque, hayQueReparar, ordenMasNueva, gpsMudo, metrosEntre,
} from '../saludGps';
import { API_BASE, STORAGE_KEYS } from '../config';
import { colors, font, radius, spacing, shadow } from '../theme';

type Props = {
  session: SessionUser;
  onLogout: () => void;
  navigation: NativeStackNavigationProp<RootStackParamList, 'Track'>;
};

/** Un viaje esta concluido si la ruta tiene fin real o el trip esta en estado
 *  final. Los concluidos DE HOY se siguen mostrando (solo consulta): antes se
 *  le "desaparecia la ruta" al chofer apenas el viaje se finalizaba. */
/** AAAA-MM-DD con la fecha del celular (sin depender del idioma del telefono). */
function hoyLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isConcluded(r: Route): boolean {
  if (r.actualEndTime) return true;
  const ts = (r.trip?.status || '').toUpperCase();
  return ts === 'COMPLETED' || ts === 'RETURNED';
}

/** El tramo final del viaje, igual que en el servidor. */
const TRAMO_VUELTA = 'VUELTA AL DEPOSITO';

/** Parada de retorno al depósito. El flag lo pone el backend; el fallback por
 *  nombre cubre las rutas creadas antes de que existiera el campo. */
function isBaseStop(st: Stop): boolean {
  if (st.isReturnToBase) return true;
  const n = (st.client?.name || '')
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toUpperCase().trim();
  // "R14" tambien: el servidor ya lo reconocia y el celular no, asi que la
  // misma parada se veia como deposito de un lado y como cliente del otro.
  return /^(REAL\s*(DE\s*)?(14|CATORCE))\b/.test(n) || /^DEPOSITO\b/.test(n) || /^R\s*14\b/.test(n);
}

/** Que rutas ve el chofer:
 *  - Si tiene rutas ACTIVAS → solo las activas (al asignarle un viaje nuevo,
 *    el concluido se oculta solo y la app pasa al nuevo).
 *  - Sin nada activo → las concluidas de HOY como resumen del dia (solo
 *    consulta). A medianoche desaparecen solas por el filtro de fecha. */
function visibleRoutes(all: Route[]): Route[] {
  const actives = all.filter((r) => !isConcluded(r));
  return actives.length > 0 ? actives : all;
}

export default function TrackScreen({ session, onLogout, navigation }: Props) {
  const insets = useSafeAreaInsets();
  const [routes, setRoutes] = useState<Route[]>([]);
  const [selId, setSelId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  // true = el error fue "no llegué al servidor", no "no tenés viajes hoy"
  const [errIsOffline, setErrIsOffline] = useState(false);
  const [tracking, setTracking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [deliveryModalStop, setDeliveryModalStop] = useState<Stop | null>(null);
  // Cajones con seña de una parada ya cerrada (el chofer vuelve mas tarde a buscarlos)
  const [cratesModalStop, setCratesModalStop] = useState<Stop | null>(null);
  // Estado de la señal: 'ok' verde, 'queued' amarillo (hay cola pendiente), 'error' rojo.
  const [signalState, setSignalState] = useState<'ok' | 'queued' | 'error'>('ok');
  const [pendingLoc, setPendingLoc] = useState(0);
  const deviceIdRef = useRef<string>('');
  const socketRef = useRef<any>(null);
  // Incidencias
  const [incidentModalOpen, setIncidentModalOpen] = useState(false);
  // Modo offline
  const [isOnline, setIsOnline] = useState(true);
  const [pendingOffline, setPendingOffline] = useState(0);
  // Reordenamiento de paradas
  const [reorderModalOpen, setReorderModalOpen] = useState(false);
  // Toast de ruta actualizada
  const [routeChangedToast, setRouteChangedToast] = useState(false);
  // Búsqueda de paradas
  const [stopSearch, setStopSearch] = useState('');
  // «Destrabar»: lo usan el boton 🔧 y la orden de la oficina (socket o config)
  const [destrabando, setDestrabando] = useState(false);
  const destrabarRef = useRef<((origen: 'chofer' | 'oficina') => Promise<void>) | null>(null);
  // «Preparar el celular»: para que se abrio (al quedar bien, sigue con eso)
  const [prepararAbierto, setPrepararAbierto] = useState(false);
  const prepararPara = useRef<'fichar' | 'auto' | null>(null);
  const prepararCerrado = useRef(0);
  const [telefonoOficina, setTelefonoOficina] = useState<string | null>(null);
  // Orden de la oficina de reiniciar el GPS que llego por socket (hora ISO)
  const reinicioPendiente = useRef<string | null>(null);
  const aplicarReinicioRef = useRef<((cfg?: ConfigGps) => Promise<void>) | null>(null);

  const selected = useMemo(
    () => (selId != null ? routes.find((r) => r.id === selId) ?? null : null),
    [routes, selId]
  );
  /** Viaje seleccionado ya concluido: se ve todo, pero sin botones de acción. */
  const selConcluded = selected ? isConcluded(selected) : false;
  /** Paradas que quedaron sin marcar en un viaje ya cerrado (lo cerro la
   *  oficina): se le explica al chofer por que no puede marcarlas. */
  const sinMarcarAlCerrar = useMemo(() => {
    if (!selected || !selConcluded) return 0;
    return (selected.stops || []).filter((s) => !isBaseStop(s) && ['PENDING', 'ARRIVED', 'RETRY'].includes(String(s.status || '').toUpperCase())).length;
  }, [selected, selConcluded]);

  /** Primera parada PENDING con cliente (Maps, navegación embebida, registro). */
  const firstPendingStop = useMemo(() => {
    if (!selected?.stops?.length) return null;
    if (selected.trip?.status === 'COMPLETED') return null;
    const pending = [...selected.stops]
      // RETRY cuenta como pendiente: es una parada que todavia tiene que hacer.
      .filter((s) => s.status === 'PENDING' || s.status === 'RETRY')
      .sort((a, b) => a.sequence - b.sequence);
    const st = pending[0];
    if (!st?.client) return null;
    return st;
  }, [selected]);

  const firstPendingClient = firstPendingStop?.client ?? null;

  const openFirstDeliveryInMaps = useCallback(async () => {
    const c = firstPendingClient;
    if (!c) return;

    const destLat = c.latitude;
    const destLng = c.longitude;
    const hasCoords = destLat != null && destLng != null;
    const destLabel = hasCoords
      ? `${destLat},${destLng}`
      : (c.address || c.name || '').trim();
    if (!destLabel) return;

    let origin: { lat: number; lng: number } | null = null;
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status === 'granted') {
        const pos = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        origin = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      }
    } catch {
      /* seguimos sin origen */
    }

    const openGoogleMapsHttps = () => {
      const p = new URLSearchParams({
        api: '1',
        travelmode: 'driving',
      });
      if (origin) p.set('origin', `${origin.lat},${origin.lng}`);
      p.set('destination', destLabel);
      return Linking.openURL(`https://www.google.com/maps/dir/?${p.toString()}`);
    };

    /** Android: navegación turn-by-turn nativa si está Google Maps. */
    if (Platform.OS === 'android' && hasCoords) {
      const navUri = `google.navigation:q=${destLat},${destLng}`;
      try {
        await Linking.openURL(navUri);
        return;
      } catch {
        /* fallback */
      }
    }

    /** iOS: app Google Maps si está instalada (saddr opcional). */
    if (Platform.OS === 'ios' && hasCoords) {
      const gmaps =
        origin != null
          ? `comgooglemaps://?saddr=${origin.lat},${origin.lng}&daddr=${destLat},${destLng}&directionsmode=driving`
          : `comgooglemaps://?daddr=${destLat},${destLng}&directionsmode=driving`;
      try {
        const can = await Linking.canOpenURL('comgooglemaps://');
        if (can) {
          await Linking.openURL(gmaps);
          return;
        }
      } catch {
        /* fallback */
      }
    }

    try {
      await openGoogleMapsHttps();
    } catch (e) {
      Alert.alert('Maps', e instanceof Error ? e.message : 'No se pudo abrir el mapa.');
    }
  }, [firstPendingClient]);

  const hasPendingStops = useMemo(() => {
    if (!selected?.stops) return false;
    return selected.stops.some((s) => s.status === 'PENDING' || s.status === 'RETRY');
  }, [selected]);

  /** true = terminó todas las entregas y solo le queda marcar el depósito. */
  const basePendingReminder = useMemo(() => {
    const stops = selected?.stops || [];
    const base = stops.find((s) => isBaseStop(s));
    if (!base) return false;
    const baseSt = String(base.status || '').toUpperCase();
    if (baseSt === 'COMPLETED' || baseSt === 'UNDELIVERABLE') return false;
    return !stops.some((s) => {
      if (s.id === base.id) return false;
      const st = String(s.status || '').toUpperCase();
      return st !== 'COMPLETED' && st !== 'UNDELIVERABLE';
    });
  }, [selected]);

  /** Las rutas del viaje, en el orden en que se recorren, sacadas de las
   *  paradas. La vuelta al deposito es su propio tramo. */
  const tramosDelViaje = useMemo(() => {
    if (!selected?.stops?.length) return [] as string[];
    const orden: string[] = [];
    [...selected.stops].sort((a, b) => a.sequence - b.sequence).forEach((st) => {
      const nombre = isBaseStop(st) ? TRAMO_VUELTA : String(st.ruta || '').trim();
      if (nombre && !orden.includes(nombre)) orden.push(nombre);
    });
    return orden;
  }, [selected]);

  /** Las que ya se cerraron. */
  const tramosCerrados = useMemo(() => {
    const set = new Set<string>();
    (selected?.trip?.tramos || []).forEach((t) => { if (t.fin) set.add(t.ruta); });
    return set;
  }, [selected]);

  /** La primera sin cerrar: es la unica que se puede cerrar. */
  const tramoAbierto = useMemo(
    () => tramosDelViaje.find((r) => !tramosCerrados.has(r)) || null,
    [tramosDelViaje, tramosCerrados]
  );

  /** Si el viaje hace UNA sola ruta no aparece ningun boton de cerrar ruta:
   *  funciona igual que siempre, con FINALIZAR VIAJE agregado. Es la enorme
   *  mayoria de los viajes y no hay por que agregarles un paso. */
  const tieneVariasRutas = useMemo(
    () => tramosDelViaje.filter((r) => r !== TRAMO_VUELTA).length >= 2,
    [tramosDelViaje]
  );

  const routeStopsSorted = useMemo(() => {
    if (!selected?.stops?.length) return [];
    return [...selected.stops].sort((a, b) => a.sequence - b.sequence);
  }, [selected]);

  /** Paradas filtradas por búsqueda */
  const filteredStops = useMemo(() => {
    const q = stopSearch.trim().toLowerCase();
    if (!q) return routeStopsSorted;
    return routeStopsSorted.filter((s) => {
      const name = (s.client?.name ?? '').toLowerCase();
      const addr = (s.client?.address ?? '').toLowerCase();
      const barrio = (s.client?.barrio ?? '').toLowerCase();
      return name.includes(q) || addr.includes(q) || barrio.includes(q);
    });
  }, [routeStopsSorted, stopSearch]);

  /** Stats del recorrido de hoy */
  const todayStats = useMemo(() => {
    if (!selected) return null;
    const stops = selected.stops;
    const total = stops.length;
    const completed = stops.filter((s) => s.status === 'COMPLETED').length;
    const undeliverable = stops.filter((s) => s.status === 'UNDELIVERABLE').length;
    const pending = stops.filter((s) => ['PENDING', 'ARRIVED', 'RETRY'].includes(s.status)).length;
    const times = stops
      .filter((s) => s.actualArrival && s.actualDeparture)
      .map((s) => (new Date(s.actualDeparture!).getTime() - new Date(s.actualArrival!).getTime()) / 60000);
    const avgMin = times.length > 0
      ? Math.round(times.reduce((a, b) => a + b, 0) / times.length)
      : null;
    return { total, completed, undeliverable, pending, avgMin };
  }, [selected]);

  // Los numeros del panel suben hasta el valor nuevo en vez de saltar: cuando
  // el chofer marca una entrega ve el contador moverse, que es la unica
  // confirmacion visual que tiene de que quedo registrada.
  const nTotal = useNumero(todayStats?.total ?? 0);
  const nHechas = useNumero(todayStats?.completed ?? 0);
  const nFallidas = useNumero(todayStats?.undeliverable ?? 0);
  const nPendientes = useNumero(todayStats?.pending ?? 0);

  const fmtStopTime = (iso: string | null | undefined) => {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '—';
    }
  };

  const loadRoutes = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true;
    if (!silent) {
      setErr('');
      setLoading(true);
    }
    try {
      const fullList = await fetchRoutesToday(session.id);
      const list = visibleRoutes(fullList);
      setRoutes(list);
      setSelId((prev) => {
        if (list.length === 0) return null;
        if (prev != null && list.some((r) => r.id === prev)) return prev;
        return list[0].id;
      });
      // Exito: limpiar cualquier error previo (corta el auto-retry y saca el
      // cartel rojo). Incluso en modo silent, porque el auto-recovery llama
      // silent y necesita que el error desaparezca cuando la red vuelve.
      setErr('');
      setErrIsOffline(false);
      // Con la lista del dia a mano: prender (o apagar) el GPS solo, si corresponde
      void asegurarGpsRef.current?.(list);
    } catch (e) {
      // Distinguimos "no pude bajar las rutas" de "hoy no tenés viajes": antes
      // los dos casos terminaban mostrando "No tenés rutas asignadas para hoy"
      // y el chofer se iba a su casa creyendo que no tenía trabajo.
      setErrIsOffline((e as any)?.code === 'OFFLINE_NO_CACHE');
      setErr(e instanceof Error ? e.message : 'Error al cargar rutas');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [session.id]);

  const onMarkArrival = useCallback(
    (st: Stop) => {
      const name = st.client?.name || `Parada ${st.sequence}`;
      Alert.alert('Registrar llegada', `¿Confirmás llegada a ${name}? Se envía el horario a planificación.`, [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Sí, llegué',
          onPress: () => {
            void (async () => {
              try {
                await patchStop(st.id, {
                  status: 'ARRIVED',
                  actualArrival: new Date().toISOString(),
                });
                await loadRoutes({ silent: true });
              } catch (e) {
                Alert.alert('Error', e instanceof Error ? e.message : 'No se pudo registrar la llegada');
              }
            })();
          },
        },
      ]);
    },
    [loadRoutes]
  );

  const onPullRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadRoutes({ silent: true });
    } finally {
      setRefreshing(false);
    }
  }, [loadRoutes]);

  useEffect(() => {
    (async () => {
      deviceIdRef.current = await getOrCreateDeviceId();
    })();
    loadRoutes();
  }, [loadRoutes]);

  /** Auto-recuperación: si la carga de rutas falló (red lenta a la mañana,
   *  hora pico), reintentar SOLO en background cada 8s hasta que funcione.
   *  Antes el chofer quedaba con "Sin conexión... Reintentando" sin que la
   *  app reintentara de verdad — tenía que recargar a mano. Ahora se
   *  recupera sola en cuanto la red se estabiliza. */
  useEffect(() => {
    if (!err) return; // solo cuando hay error de carga
    let cancelled = false;
    const id = setInterval(() => {
      if (cancelled) return;
      loadRoutes({ silent: true }); // silent: no parpadea el spinner grande
    }, 8000);
    return () => { cancelled = true; clearInterval(id); };
  }, [err, loadRoutes]);

  /** Monitor de conectividad: flush de colas offline. */
  useEffect(() => {
    // Detectamos conectividad haciendo ping al servidor cada 5s.
    // FIX (jun-2026): el timeout era 5s y declarabamos "sin senial" tras UN
    // solo ping fallido. El server responde ~1.8s en buenas condiciones, pero
    // con 4G normal puede demorar mas — el ping abortaba y el chofer veia
    // "Sin senial" con LTE pleno. Ahora:
    //  - Timeout 10s (no 5s) -> margen para conexiones reales lentas.
    //  - Hacen falta 2 pings fallidos CONSECUTIVOS para declarar offline.
    //  - 1 ping OK basta para volver a "online".
    // La cola offline sigue tirando flush si hay items y estamos online —
    // eso no cambia.
    let cancelled = false;
    let consecutiveFails = 0;
    let inFlight = false; // evita ticks solapados (ping 10s > intervalo 5s)
    const FAILS_FOR_OFFLINE = 2;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await tickBody();
      } finally {
        inFlight = false;
      }
    };
    const tickBody = async () => {
      // BUG FIX: antes esto contaba SOLO las paradas pendientes. Si al chofer
      // le quedaba una foto o una incidencia en cola pero ninguna parada, la
      // condicion de abajo (pending > 0) daba falso y nunca se sincronizaba.
      const pending = await getPendingTotalCount();
      if (cancelled) return;
      setPendingOffline(pending);
      const latency = await pingServer(10000); // antes 5000
      if (cancelled) return;
      if (latency != null) {
        consecutiveFails = 0;
        setIsOnline(true);
      } else {
        consecutiveFails++;
        if (consecutiveFails >= FAILS_FOR_OFFLINE) setIsOnline(false);
      }
      // Flushear: si tuvimos UN ping OK (latency!=null), hay senial real.
      if (latency != null && pending > 0) {
        try {
          // El fichaje va PRIMERO: si el chofer ficho entrada sin señal, el
          // operador tiene que ver el viaje en curso antes que las entregas.
          await flushPunchQueue();
          await flushTramoQueue();
          // Los pospuestos ANTES que las paradas: reordenan el recorrido, y las
          // marcas de entrega tienen que caer sobre el orden ya corregido.
          await flushRetryQueue();
          const sent = await flushStopQueue();
          await flushIncidentQueue();
          await flushPhotoQueue();
          const after = await getPendingTotalCount();
          if (!cancelled) setPendingOffline(after);
          if (sent > 0) console.log(`[Sync] Flush OK: ${sent} stops enviados, ${after} restantes`);
        } catch (e) {
          console.warn('[Sync] flush error:', e);
        }
      }
    };
    void tick();
    const poll = setInterval(() => { void tick(); }, 5000);
    return () => { cancelled = true; clearInterval(poll); };
  }, []);

  /** Al volver del escritorio / otra app: misma ruta que editó logística en la web. */
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') {
        loadRoutes({ silent: true });
        void (async () => {
          await flushPunchQueue().catch(() => 0);
          await flushTramoQueue().catch(() => 0);
          await flushRetryQueue().catch(() => 0);
          await flushStopQueue().catch(() => 0);
          await flushIncidentQueue().catch(() => {});
          await flushPhotoQueue().catch(() => {});
          getPendingTotalCount().then(setPendingOffline).catch(() => {});
        })();
      }
    });
    return () => sub.remove();
  }, [loadRoutes]);

  /** Socket.IO: escuchar cambios de ruta en tiempo real desde planificación. */
  useEffect(() => {
    if (!API_BASE) return;
    let socket: any;
    let toastTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { io } = require('socket.io-client');
      const base = API_BASE.replace(/\/api\/v1\/?$/, '');
      // Reconexion INFINITA con backoff (antes: 5 intentos y el socket moria
      // para siempre — tras un corte de ~10s el chofer dejaba de recibir
      // cambios de ruta hasta reabrir la app).
      socket = io(base, {
        transports: ['websocket'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 2000,
        reconnectionDelayMax: 30000,
      });
      socketRef.current = socket;
      let yaConectoAntes = false;
      socket.on('connect', () => {
        socket.emit('join:driver', session.id);
        // Al RECONECTAR (volvio la señal) se pide la ruta de nuevo: si el operador
        // agrego o reordeno paradas mientras el celular estaba sin señal, ese
        // aviso se perdio y el chofer no veia las paradas nuevas.
        // Solo LEE la ruta: no inicia, no cierra ni modifica el viaje. Las marcas
        // hechas sin señal que todavia no subieron se siguen viendo (se aplican
        // encima de la lista) y la ruta nueva queda guardada en el celular, asi
        // que despues se puede seguir trabajando sin señal.
        if (yaConectoAntes) loadRoutes({ silent: true });
        yaConectoAntes = true;
      });
      socket.on('route:updated', () => {
        loadRoutes({ silent: true });
        setRouteChangedToast(true);
        // Cancelar el timer anterior si todavía estaba pendiente — evita memory leak y warnings
        // de "setState en componente desmontado" cuando el chofer cambia de pantalla.
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => setRouteChangedToast(false), 3500);
      });
      // Si cambia el viaje (status, horarios, chofer asignado, etc.), refrescar la ruta
      socket.on('trip:updated', () => {
        loadRoutes({ silent: true });
      });
      // Si el operador crea un viaje nuevo, refrescar por si me lo asignaron
      socket.on('trip:created', () => {
        loadRoutes({ silent: true });
      });
      // Si una parada cambió (otro dispositivo marca entrega), refrescar
      socket.on('stop:updated', () => {
        loadRoutes({ silent: true });
      });
      // DESTRABAR desde la oficina (Usuarios > «Destrabar app»): suelta el GPS y
      // las colas trabadas, reintenta lo pendiente y recarga el viaje.
      socket.on('app:destrabar', (payload: any) => {
        const target = payload?.driverId;
        if (target && target !== session.id) return;
        void (async () => {
          const orden = typeof payload?.at === 'string' ? payload.at : null;
          if (orden) {
            if (!(await ordenPendiente(orden))) return;   // ya aplicada (por la config)
            await marcarOrdenAplicada(orden);
          }
          await destrabarRef.current?.('oficina');
        })();
      });
      // REINICIAR EL GPS desde la Torre. Si la app esta guardada, espera a que
      // el chofer la abra (ver aplicarReinicio).
      socket.on('app:reiniciar-gps', (payload: any) => {
        if (payload?.driverId !== session.id || typeof payload?.at !== 'string') return;
        reinicioPendiente.current = payload.at;
        void aplicarReinicioRef.current?.();
      });
      // FORCE REFRESH desde la web admin: limpia el cache local y vuelve a pedir
      // todo fresco al server. Solo actua si el driverId del evento coincide con el
      // de esta sesion (o si el evento no trae driverId = es broadcast general).
      socket.on('cache:invalidate', (payload: any) => {
        const targetDriverId = payload?.driverId;
        if (targetDriverId && targetDriverId !== session.id) return;
        (async () => {
          try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const AsyncStorage = require('@react-native-async-storage/async-storage').default;
            await AsyncStorage.removeItem('r14_routes_today_cache');
          } catch { /* */ }
          loadRoutes({ silent: true });
        })();
      });
    } catch {
      /* socket.io-client no disponible en este build */
    }
    return () => {
      if (toastTimer) clearTimeout(toastTimer);
      try {
        if (socket) {
          socket.emit('leave:driver', session.id);
          socket.disconnect();
        }
        socketRef.current = null;
      } catch { /* */ }
    };
  }, [session.id, loadRoutes]);

  const firstFocusSkip = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocusSkip.current) {
        firstFocusSkip.current = false;
        return;
      }
      loadRoutes({ silent: true });
    }, [loadRoutes])
  );

  useEffect(() => {
    setStopSearch('');
  }, [selId]);

  useEffect(() => {
    (async () => {
      const on = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      // Si el GPS lo prendio la app sola, el chofer todavia no ficho: tiene
      // que seguir viendo «Fichar entrada» (es lo que marca la hora de inicio)
      const prendidoSolo = (await AsyncStorage.getItem(STORAGE_KEYS.gpsAutoIniciado).catch(() => null)) === '1';
      setTracking(on && !prendidoSolo);
      if (on && !prendidoSolo) await AsyncStorage.setItem(CLAVE_FICHADO, marcaFichado()).catch(() => {});
    })();
  }, []);

  /** Si el GPS no esta entregando puntos, se avisa como esta el celular (al abrir, al
   *  volver y cada minuto en pantalla): con la ubicacion apagada o sin permiso no
   *  sale ningun lote, y la Torre no sabria por que falta. */
  useEffect(() => {
    const avisar = () => {
      if (AppState.currentState !== 'active' || !deviceIdRef.current) return;
      if (Date.now() - ultimaEntregaGps().cuando < 60000 && ultimaEntregaGps().lugar) return;
      void informarEstado();
    };
    const primero = setTimeout(avisar, 3000);     // el id del celular se lee al abrir
    const id = setInterval(avisar, 60000);
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') avisar(); });
    return () => { clearTimeout(primero); clearInterval(id); sub.remove(); };
  }, []);

  /** Heartbeat de señal: cada 10s mide latencia al servidor y chequea la cola offline.
   *  Verde = OK, Amarillo = hay cola pendiente, Rojo = sin respuesta del servidor. */
  useEffect(() => {
    if (!tracking) return;
    let cancelled = false;
    const tick = async () => {
      const [latency, pending] = await Promise.all([
        pingServer(4000),
        getPendingLocationCount(),
      ]);
      if (cancelled) return;
      setPendingLoc(pending);
      if (latency == null) {
        setSignalState('error');
      } else if (pending > 0) {
        setSignalState('queued');
      } else {
        setSignalState('ok');
      }
    };
    void tick();
    const id = setInterval(() => void tick(), 10000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [tracking]);

  const sendOnePing = async (routeId: number | null) => {
    const pos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    }).catch(() => null);
    if (!pos || !deviceIdRef.current) return;
    try {
      await postTrackingLocation({
        deviceId: deviceIdRef.current,
        deviceLabel: session.fullName,
        driverId: session.id,
        routeId,
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy ?? null,
        speed: pos.coords.speed ?? null,
        heading: pos.coords.heading ?? null,
      });
      setSignalState('ok');
    } catch {
      setSignalState('error');
    }
  };

  // Fichar entrada: solo activa el seguimiento GPS. Ya NO requiere tener una ruta
  // seleccionada — el chofer puede arrancar el tracking aunque todavía no haya
  // mirado los viajes. Si tiene una ruta seleccionada, los pings GPS se asocian
  // a esa ruta para el mapa de Torre de Control. Si no, los pings se mandan sin
  // routeId (siguen sirviendo para ver al chofer en el mapa por su deviceLabel).
  const startTracking = (sinPreparar = false) => {
    // Cualquier error que se escape tiene que verse: antes fallaba callado y
    // el chofer creia que la app "no lo dejaba fichar" (R18, 10/11/2026).
    fichandoRef.current = true;
    void doStartTracking(sinPreparar).catch((e) => avisarGpsNoArranca(e)).finally(() => { fichandoRef.current = false; });
  };
  const fichandoRef = useRef(false);

  /** Lo que se guarda en CLAVE_FICHADO: el dia y quien ficho. */
  const marcaFichado = () => `${hoyLocal()}|${session.id}`;
  const yaFichoSalidaHoy = async () =>
    (await AsyncStorage.getItem(STORAGE_KEYS.gpsSalidaFichada).catch(() => null)) === hoyLocal();

  /** Avisa al servidor la hora de inicio del viaje. Repetirlo no la cambia. */
  const mandarInicio = (routeId: number | null) => {
    if (routeId == null) return;
    void patchRouteRecorrido(routeId, session.id, 'start')
      .then((r) => { if (r?.queued) getPendingTotalCount().then(setPendingOffline).catch(() => {}); })
      .catch(() => {});
  };

  const abrirPreparar = (para: 'fichar' | 'auto' | null) => {
    // Si ya esta esperando para fichar, el arranque automatico no lo pisa
    if (prepararPara.current !== 'fichar') prepararPara.current = para;
    setPrepararAbierto(true);
  };

  /** true = falta la ubicacion o el permiso «todo el tiempo» y el servidor los
   *  exige: no hay que prender el GPS. Con el interruptor apagado, nunca. */
  const faltaPreparar = async (exigirSiempre: boolean): Promise<boolean> => {
    if (!exigirSiempre) return false;
    const estado = await leerEstadoCelular({ fresco: true }).catch(() => null);
    return decidirArranque(true, estado) === 'preparar';
  };

  /** El cartel cuando el GPS no se puede prender, con el camino para
   *  arreglarlo. Sin esto el chofer repartia todo el dia sin ubicacion. */
  const avisarGpsNoArranca = (e?: unknown) => {
    const detalle = e instanceof Error && e.message ? `\n\n(${e.message})` : '';
    Alert.alert(
      'No se pudo prender el GPS',
      'Planificación no te va a ver en el mapa hasta que lo arregles. Revisá en el celular:\n\n'
        + '• Ubicación prendida\n'
        + '• Permiso de ubicación de la app en «Permitir todo el tiempo»\n'
        + '• Batería de la app «Sin restricciones»\n\n'
        + 'Después volvé a tocar «Fichar entrada».' + detalle,
      [
        { text: 'Entendido', style: 'cancel' },
        { text: 'Abrir ajustes', onPress: () => { Linking.openSettings().catch(() => {}); } },
      ]
    );
  };

  /** sinPreparar: cerro «Preparar el celular» sin terminar; se ficha como siempre. */
  const doStartTracking = async (sinPreparar = false) => {
    // Lo ultimo que dijo el servidor, sin esperar a la red
    let exigir = false;
    try {
      exigir = JSON.parse((await AsyncStorage.getItem(STORAGE_KEYS.gpsConfig)) || '{}')?.exigirSiempre === true;
    } catch { /* como siempre */ }
    if (!sinPreparar && await faltaPreparar(exigir)) {
      // La hora de entrada no espera a los ajustes (la usan las horas y el Motor de Costos)
      mandarInicio(selId);
      abrirPreparar('fichar');
      return;
    }
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== 'granted') {
      Alert.alert(
        'Falta el permiso de ubicación',
        'Sin ese permiso la app no puede mandar tu posición. Activalo en los ajustes de la app y volvé a tocar «Fichar entrada».',
        [
          { text: 'Entendido', style: 'cancel' },
          { text: 'Abrir ajustes', onPress: () => { Linking.openSettings().catch(() => {}); } },
        ]
      );
      return;
    }
    // Ubicacion del celular apagada: en Android se ofrece prenderla ahi mismo.
    let gpsPrendido = await Location.hasServicesEnabledAsync().catch(() => true);
    if (!gpsPrendido && Platform.OS === 'android') {
      await Location.enableNetworkProviderAsync().catch(() => {});
      gpsPrendido = await Location.hasServicesEnabledAsync().catch(() => false);
    }
    if (!gpsPrendido) {
      Alert.alert(
        'La ubicación del celular está apagada',
        'Prendela (bajando la barra de arriba, ícono «Ubicación») y volvé a tocar «Fichar entrada».'
      );
      return;
    }
    // Si acaba de decir «Fichar igual», no se le vuelve a abrir el ajuste
    const bg = await (sinPreparar ? Location.getBackgroundPermissionsAsync() : Location.requestBackgroundPermissionsAsync()).catch(() => ({ status: 'denied' as const }));
    if (bg.status !== 'granted' && Platform.OS === 'android') {
      Alert.alert(
        'Ubicación en segundo plano',
        'Sin permiso «siempre», el envío puede pausarse al minimizar. Podés activarlo en Ajustes del sistema.'
      );
    }
    const routeForPing = selId; // puede ser null — está permitido
    await setActiveRouteId(routeForPing);
    // FIX: estos dos await bloqueaban el fichaje hasta ~45s con señal mala
    // (postTrackingLocation reintenta 4 veces × 7s) sin ningún spinner en
    // pantalla: el chofer creía que la app se había colgado y tocaba de nuevo.
    // Ahora salen en background — el GPS de fondo arranca igual, y el fichaje
    // que no llegue queda en la cola offline y sale solo al recuperar señal.
    void sendOnePing(routeForPing);
    // El start sobre /routes/:id/recorrido sigue mandándose si hay ruta seleccionada,
    // pero ya NO afecta el cierre/finalización del viaje (eso es solo del operador).
    mandarInicio(routeForPing);
    try {
      // Cada cuanto tomar un punto lo dice el servidor (con el modo nuevo, cada
      // 2 s en movimiento). Sin señal, queda lo ultimo que se supo.
      const cfg = await cargarConfigGps(session.id, deviceIdRef.current || '');
      await arrancarGpsDeFondo(cfg);
    } catch (e) {
      // El fichaje ya salio (el viaje figura iniciado); lo que fallo es el
      // GPS. El boton sigue en «Fichar entrada» para poder reintentar.
      avisarGpsNoArranca(e);
      return;
    }
    // Lo prendio el chofer: deja de contar como prendido solo, y si habia
    // fichado salida antes en el dia, vuelve a estar en jornada
    await AsyncStorage.multiRemove([STORAGE_KEYS.gpsAutoIniciado, STORAGE_KEYS.gpsSalidaFichada]).catch(() => {});
    await AsyncStorage.setItem(CLAVE_FICHADO, marcaFichado()).catch(() => {});
    setTracking(true);
    // Con «Preparar el celular» abierta, la bateria se pide ahi
    if (!prepararAbierto) void pedirSacarDelAhorroDeBateria();
  };

  /** DESTRABAR: suelta el GPS y las colas, manda lo pendiente, recarga el
   *  viaje y vuelve a prender el GPS si estaba prendido. No borra nada que el
   *  chofer haya marcado (ver destrabar.ts). */
  const destrabar = async (origen: 'chofer' | 'oficina') => {
    if (destrabandoRef.current) return;
    destrabandoRef.current = true;
    setDestrabando(true);
    try {
      const s = await soltarTodo();
      await flushPunchQueue().catch(() => 0);
      await flushTramoQueue().catch(() => 0);
      await flushRetryQueue().catch(() => 0);
      await flushStopQueue().catch(() => 0);
      await flushIncidentQueue().catch(() => {});
      await flushPhotoQueue().catch(() => {});
      await loadRoutes({ silent: true });
      if (s.gpsEstabaPrendido) {
        try {
          const cfg = await cargarConfigGps(session.id, deviceIdRef.current || '');
          await arrancarGpsDeFondo(cfg);
        } catch { /* queda «Fichar entrada» para prenderlo a mano */ }
      }
      getPendingTotalCount().then(setPendingOffline).catch(() => {});
      Alert.alert(
        'App destrabada',
        origen === 'oficina'
          ? 'La oficina destrabó tu app. Ya podés seguir marcando.'
          : 'Listo, ya podés seguir. Si sigue sin responder, cerrá la app del todo y volvé a abrirla: no se pierde nada de lo que marcaste.'
      );
    } finally {
      destrabandoRef.current = false;
      setDestrabando(false);
    }
  };
  const destrabandoRef = useRef(false);
  destrabarRef.current = destrabar;

  const onDestrabar = () => {
    Alert.alert(
      'Destrabar la app',
      'Usalo si la app no te deja marcar, no se actualiza o el GPS se cortó. Reinicia el GPS y vuelve a cargar tu viaje. No se borra nada de lo que marcaste.',
      [
        { text: 'Cancelar', style: 'cancel' },
        { text: 'Destrabar', onPress: () => { void destrabar('chofer'); } },
      ]
    );
  };

  /** Prende el GPS de fondo (o lo reinicia si cambio el intervalo). Lo usan
   *  «Fichar entrada» y la apertura de la app. Tira error si no arranca. */
  const arrancarGpsDeFondo = async (cfg: ConfigGps) => {
    const opciones = `${cfg.intervaloMs}/${cfg.distanciaM}`;
    let started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    if (started) {
      // Corriendo con otro intervalo (cambio la configuracion): se reinicia
      const activas = await AsyncStorage.getItem(STORAGE_KEYS.gpsOpcionesActivas).catch(() => null);
      if (activas !== opciones) {
        await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
        started = false;
      }
    }
    if (!started) {
      await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
        accuracy: Location.Accuracy.High,
        timeInterval: cfg.intervaloMs,
        distanceInterval: cfg.distanciaM,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: 'R14 · Seguimiento activo',
          notificationBody: 'Tu posición se envía a planificación en tiempo real',
        },
      });
      await AsyncStorage.setItem(STORAGE_KEYS.gpsOpcionesActivas, opciones).catch(() => {});
    }
    void ajustarLatido(cfg);
  };

  /** Orden de reiniciar el GPS (socket o config): lo apaga y lo prende, una sola
   *  vez por orden. Si no estaba prendido, lo ve asegurarGpsAlAbrir.
   *  Con la app guardada NO se toca: Android no deja volver a prenderlo desde el
   *  fondo y quedaria apagado del todo. La orden se aplica al abrir la app. */
  const reiniciandoRef = useRef(false);
  const aplicarReinicio = async (cfg?: ConfigGps) => {
    if (reiniciandoRef.current || destrabandoRef.current) return;
    reiniciandoRef.current = true;
    try {
      const ultima = await AsyncStorage.getItem(CLAVE_REINICIO_APLICADO);
      let orden = cfg?.reiniciarGps ?? null;
      if (ordenMasNueva(reinicioPendiente.current, orden)) orden = reinicioPendiente.current;
      if (!orden || !ordenMasNueva(orden, ultima)) return;
      if (AppState.currentState !== 'active') return;
      if (!(await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK))) {
        if (!cfg) void asegurarGpsRef.current(routes);     // con cfg ya viene de ahi
        return;
      }
      const c = cfg ?? await cargarConfigGps(session.id, deviceIdRef.current || '');
      await AsyncStorage.setItem(CLAVE_REINICIO_APLICADO, orden);
      // Pudo guardar el celular mientras se consultaba la config
      if ((AppState.currentState as string) !== 'active') {
        await AsyncStorage.removeItem(CLAVE_REINICIO_APLICADO);
        return;
      }
      if (await yaFichoSalidaHoy()) return;     // se esta yendo: no se vuelve a prender
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      await arrancarGpsDeFondo(c);
    } catch {
      // Si no volvio a prender, lo repara asegurarGpsAlAbrir
    } finally {
      reiniciandoRef.current = false;
    }
  };
  aplicarReinicioRef.current = aplicarReinicio;

  /** El GPS figura prendido, pero hace rato que no entrega y el camion esta en otro
   *  lado: Android mato el servicio. Se apaga y se prende (como mucho cada 10 min).
   *  Solo si el servidor lo prende para este chofer (gps_config.reparar): toca un GPS
   *  que figura andando, asi que se prueba primero en pocos celulares. */
  const ultimoRearme = useRef(0);
  const ultimaMirada = useRef(0);
  const revivirSiEstaMudo = async (cfg: ConfigGps) => {
    if (!cfg.lotes || !cfg.reparar) return;     // sin el modo lotes no se anota la ultima entrega
    const u = { ...ultimaEntregaGps() };
    const s = { sinPuntosMs: Date.now() - u.cuando, desdeUltimoReinicioMs: Date.now() - ultimoRearme.current };
    if (AppState.currentState !== 'active' || !gpsMudo({ ...s, lejosM: null })) return;
    // Parado tampoco llegan puntos: no se pide la posicion mas de una vez por minuto
    if (Date.now() - ultimaMirada.current < 60000) return;
    ultimaMirada.current = Date.now();
    if (!(await Location.hasServicesEnabledAsync().catch(() => false))) return;
    if (u.lugar) {
      // Tope de 8 s: adentro de un galpon puede no contestar nunca
      const pos = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }).catch(() => null),
        new Promise<null>((ok) => setTimeout(() => ok(null), 8000)),
      ]);
      if (!pos || (pos.coords.accuracy ?? 0) > 100) return;
      if (!gpsMudo({ ...s, lejosM: metrosEntre(u.lugar, { lat: pos.coords.latitude, lng: pos.coords.longitude }) })) return;
    }
    // Mientras se miraba: pudo volver solo, guardar el celular o fichar salida
    if (ultimaEntregaGps().cuando !== u.cuando) return;
    if (reiniciandoRef.current || destrabandoRef.current || await yaFichoSalidaHoy()) return;
    if ((AppState.currentState as string) !== 'active') return;
    ultimoRearme.current = Date.now();
    await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
    await arrancarGpsDeFondo(cfg);
  };

  /** Al abrir la app (o volver a ella): si el chofer tiene un viaje de hoy sin
   *  terminar, el GPS arranca solo, aunque no haya tocado «Fichar entrada».
   *  NO ficha: la hora de inicio del viaje la sigue marcando «Fichar entrada»
   *  (la usan las horas y el Motor de Costos), y el boton queda a la vista.
   *  - Si hoy ficho salida, no se vuelve a prender solo.
   *  - Si ya no queda ningun viaje abierto, el GPS que se prendio solo se
   *    apaga solo (antes los celulares seguian mandando horas despues).
   *  Se prende desde el servidor (gps_config.autoInicio), sin publicar la app.
   *  Tambien REPARA: si el chofer ficho entrada y el GPS se apago, lo vuelve a
   *  prender en silencio. Pasa por aca al abrir, al volver a la app y al marcar
   *  una parada; como mucho un intento cada 30 s. */
  const autoEnCurso = useRef(false);
  const ultimoIntento = useRef(0);
  const asegurarGpsAlAbrir = async (lista: Route[]) => {
    if (autoEnCurso.current) return;
    autoEnCurso.current = true;
    try {
      const cfg = await cargarConfigGps(session.id, deviceIdRef.current || '');
      setTelefonoOficina(cfg.telefonoOficina);
      // Orden de destrabar de la oficina que no llego por el socket: se aplica
      // al terminar esto (destrabar vuelve a pasar por aca y no se repite)
      const orden = await ordenPendiente(cfg.destrabar);
      if (orden) {
        await marcarOrdenAplicada(orden);
        setTimeout(() => { void destrabarRef.current?.('oficina'); }, 0);
      }
      const corriendo = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      const prendidoSolo = (await AsyncStorage.getItem(STORAGE_KEYS.gpsAutoIniciado).catch(() => null)) === '1';
      const abierta = lista.find((r) => !isConcluded(r)) || null;
      const salidaFichadaHoy = (await AsyncStorage.getItem(STORAGE_KEYS.gpsSalidaFichada).catch(() => null)) === hoyLocal();
      const que = decidirGpsAlAbrir({
        autoInicio: cfg.autoInicio, hayViajeAbierto: !!abierta, corriendo, prendidoSolo, salidaFichadaHoy,
      });
      if (que === 'apagar') {
        await apagarLatido();
        await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
        await setActiveRouteId(null);
        await AsyncStorage.removeItem(STORAGE_KEYS.gpsAutoIniciado).catch(() => {});
        return;
      }
      if (corriendo) {
        void ajustarLatido(cfg);
        if (!orden) await aplicarReinicio(cfg);
        if (!orden && abierta && !salidaFichadaHoy) await revivirSiEstaMudo(cfg);
        return;
      }
      const fichadoHoy = (await AsyncStorage.getItem(CLAVE_FICHADO).catch(() => null)) === marcaFichado();
      const reparar = hayQueReparar({ corriendo, fichadoHoy, salidaFichadaHoy, hayViajeAbierto: !!abierta });
      if ((que !== 'prender' && !reparar) || !abierta) return;
      if (Date.now() - ultimoIntento.current < 30000) return;
      if (cfg.exigirSiempre) {
        // Esta fichando: de prender el GPS se ocupa «Fichar entrada»
        if (fichandoRef.current || prepararPara.current === 'fichar') return;
        if (await faltaPreparar(true)) {
          // Si la cerro sin terminar, no se la vuelve a abrir por 10 minutos y el
          // GPS se prende como siempre: con «mientras se usa» algo se ve
          if (Date.now() - prepararCerrado.current > 10 * 60 * 1000) { abrirPreparar('auto'); return; }
        }
      }
      // Permiso: se pide solo si nunca se pidio; si lo nego, no se insiste
      // (eso lo resuelve «Fichar entrada», que explica que hacer)
      const perm = await Location.getForegroundPermissionsAsync();
      let permiso = perm.status === 'granted';
      if (!permiso && perm.status === 'undetermined') {
        permiso = (await Location.requestForegroundPermissionsAsync()).status === 'granted';
      }
      if (!permiso) return;
      if (!(await Location.hasServicesEnabledAsync().catch(() => false))) return;
      const rid = selected && !isConcluded(selected) ? selected.id : abierta.id;
      // Pudo fichar salida mientras se consultaba la config
      if (await yaFichoSalidaHoy()) return;
      await setActiveRouteId(rid);
      // Con la app guardada Android no lo deja prender: ese intento no cuenta
      if (AppState.currentState === 'active') ultimoIntento.current = Date.now();
      await arrancarGpsDeFondo(cfg);
      if (reparar) setTracking(true);
      else await AsyncStorage.setItem(STORAGE_KEYS.gpsAutoIniciado, '1').catch(() => {});
      void sendOnePing(rid);
    } catch {
      // Si no arranca, queda «Fichar entrada» como siempre
    } finally {
      autoEnCurso.current = false;
    }
  };
  const asegurarGpsRef = useRef(asegurarGpsAlAbrir);
  asegurarGpsRef.current = asegurarGpsAlAbrir;

  /** Algunos celulares (Xiaomi, Samsung, Motorola) cortan la app de fondo para
   *  ahorrar bateria y la Torre deja de ver al camion. Se le pide al chofer
   *  sacarla del ahorro, una sola vez (o de nuevo a la semana si dijo «mas
   *  tarde»). No se puede saber desde aca si ya lo hizo: por eso no insiste. */
  const pedirSacarDelAhorroDeBateria = async () => {
    if (Platform.OS !== 'android') return;
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEYS.bateriaPedida);
      const antes = raw ? JSON.parse(raw) : null;
      if (antes?.abrio) return;
      if (antes?.cuando && Date.now() - Number(antes.cuando) < 7 * 24 * 3600 * 1000) return;
    } catch { /* se pregunta */ }
    Alert.alert(
      'Que la Torre te vea siempre',
      'Para que tu posición no se corte, sacá «R14» del ahorro de batería: en la pantalla que se abre buscá la app y elegí «Sin restricciones» o «No optimizar».',
      [
        {
          text: 'Más tarde', style: 'cancel',
          onPress: () => { AsyncStorage.setItem(STORAGE_KEYS.bateriaPedida, JSON.stringify({ cuando: Date.now() })).catch(() => {}); },
        },
        {
          text: 'Abrir ajuste',
          onPress: abrirAjusteBateria,
        },
      ]
    );
  };

  /** Lo que se esta por cerrar cuando hace falta un motivo. Se usa un modal
   *  propio y no Alert.prompt porque ese es SOLO de iOS: en Android, que es lo
   *  que usan los choferes, no habria donde escribir. */
  const [pedirMotivo, setPedirMotivo] = useState<
    { tipo: 'ruta' | 'viaje'; ruta?: string; pendientes: number } | null
  >(null);

  /** Manda el cierre de una ruta. La parte que escribe, separada de la que
   *  pregunta, para que la pueda llamar tanto el boton como el modal del motivo. */
  const cerrarRutaAhora = useCallback(async (ruta: string, motivo?: string | null) => {
    const tripId = selected?.trip?.id;
    if (!tripId) return;
    const r = await cerrarRutaDelViaje(tripId, ruta, motivo ?? null);
    if (r.error) { Alert.alert('No se pudo cerrar', r.error); return; }
    Alert.alert(
      r.enviado ? 'Ruta cerrada' : 'Guardado sin señal',
      r.enviado
        ? `Terminaste ${ruta}. El viaje sigue abierto.`
        : `Terminaste ${ruta}. Se va a mandar solo cuando vuelva la señal, con la hora de ahora.`
    );
    await loadRoutes({ silent: true });
  }, [selected, loadRoutes]);

  /** Lo mismo para el viaje entero. */
  const finalizarViajeAhora = useCallback(async (motivo?: string | null) => {
    const tripId = selected?.trip?.id;
    if (!tripId) return;
    const r = await finalizarViaje(tripId, motivo ?? null);
    if (r.error) { Alert.alert('No se pudo finalizar', r.error); return; }
    Alert.alert(
      r.enviado ? 'VIAJE FINALIZADO' : 'Guardado sin señal',
      r.enviado
        ? 'Listo, el viaje quedó cerrado.'
        : 'El viaje se va a cerrar solo cuando vuelva la señal, con la hora de ahora.'
    );
    await loadRoutes({ silent: true });
  }, [selected, loadRoutes]);

  /** Cuantas paradas de esa ruta quedaron sin marcar. */
  const pendientesDe = useCallback((ruta?: string) => {
    return (selected?.stops || []).filter((st) => {
      if (ruta) {
        const mia = isBaseStop(st) ? TRAMO_VUELTA : String(st.ruta || '').trim();
        if (mia !== ruta) return false;
      }
      const e = String(st.status || '').toUpperCase();
      return e !== 'COMPLETED' && e !== 'UNDELIVERABLE';
    }).length;
  }, [selected]);

  /** Cierra una ruta sin terminar el viaje. Con paradas sin marcar pide motivo. */
  const onCerrarRuta = useCallback((ruta: string) => {
    if (!selected?.trip?.id) return;
    const pendientes = pendientesDe(ruta);
    if (pendientes > 0) { setPedirMotivo({ tipo: 'ruta', ruta, pendientes }); return; }
    Alert.alert(`Terminar ${ruta}`, '¿Terminaste esta ruta? El viaje sigue abierto.', [
      { text: 'Todavía no', style: 'cancel' },
      { text: 'Sí, terminé', onPress: () => cerrarRutaAhora(ruta) },
    ]);
  }, [selected, pendientesDe, cerrarRutaAhora]);

  /** Termina el viaje donde sea que este el chofer, sin pasar por el deposito. */
  const onFinalizarViaje = useCallback(() => {
    if (!selected?.trip?.id) return;
    const pendientes = pendientesDe();
    if (pendientes > 0) { setPedirMotivo({ tipo: 'viaje', pendientes }); return; }
    Alert.alert('Finalizar viaje', '¿Terminaste el viaje?', [
      { text: 'Todavía no', style: 'cancel' },
      { text: 'Sí, finalizar', onPress: () => finalizarViajeAhora() },
    ]);
  }, [selected, pendientesDe, finalizarViajeAhora]);

  /** Fichar salida es el momento natural para cerrar el viaje: el chofer ya
   *  volvió y lo hace por costumbre. Si terminó todas las entregas y solo le
   *  falta marcar la vuelta al depósito, se lo ofrecemos acá — sin esto el
   *  viaje quedaba abierto porque nadie está acostumbrado a marcar la base.
   *  Devuelve true si el chofer eligió cerrar (y ya se marcó). */
  const offerCloseAtBase = useCallback(async (): Promise<boolean> => {
    const route = routes.find((r) => r.id === selId);
    if (!route || isConcluded(route)) return false;
    const stops = route.stops || [];
    const base = stops.find((s) => isBaseStop(s));
    if (!base) return false;
    const baseSt = String(base.status || '').toUpperCase();
    if (baseSt === 'COMPLETED' || baseSt === 'UNDELIVERABLE') return false; // ya marcada
    // Solo ofrecemos si el resto del recorrido está terminado.
    const restoPendiente = stops.some((s) => {
      if (s.id === base.id) return false;
      const st = String(s.status || '').toUpperCase();
      return st !== 'COMPLETED' && st !== 'UNDELIVERABLE';
    });
    if (restoPendiente) return false;

    return new Promise<boolean>((resolve) => {
      Alert.alert(
        '¿Terminaste el viaje?',
        'Ya entregaste todas las paradas. Si volviste al depósito, cerramos el viaje con la hora de ahora.',
        [
          { text: 'Todavía no', style: 'cancel', onPress: () => resolve(false) },
          {
            text: 'Sí, terminé',
            onPress: () => {
              void (async () => {
                const now = new Date().toISOString();
                try {
                  await patchStop(base.id, {
                    status: 'COMPLETED',
                    actualArrival: base.actualArrival || now,
                    actualDeparture: now,
                  });
                  await loadRoutes({ silent: true });
                  getPendingTotalCount().then(setPendingOffline).catch(() => {});
                } catch { /* queda en la cola, sale al recuperar señal */ }
                resolve(true);
              })();
            },
          },
        ]
      );
    });
  }, [routes, selId, loadRoutes]);

  // Fichar salida: apaga el seguimiento GPS. Antes NO cerraba el viaje nunca;
  // ahora, si el recorrido está terminado, ofrece cerrarlo marcando la vuelta
  // al depósito (ver offerCloseAtBase). Si el chofer dice que no, el viaje
  // sigue abierto y lo cierra el operador desde la web, como siempre.
  /** «Fichar salida» queda en el mismo lugar que «Fichar entrada»: un doble
   *  toque, o confundirlo con «salir del deposito», apagaba el GPS al
   *  arrancar y el chofer repartia todo el dia sin ubicacion (R18,
   *  10/11/2026). Ahora pregunta antes. */
  const confirmarFicharSalida = () => {
    Alert.alert(
      '¿Terminaste tu jornada?',
      'Fichar salida apaga el GPS: planificación deja de verte en el mapa.\n\n'
        + 'Hacelo recién cuando terminaste de repartir. Para salir del depósito no hace falta tocar nada.',
      [
        { text: 'Todavía no', style: 'cancel' },
        { text: 'Sí, fichar salida', style: 'destructive', onPress: () => { void stopTracking(); } },
      ]
    );
  };

  const stopTracking = async () => {
    // Termino la jornada: hoy el GPS ya no se prende solo. Se anota ANTES de apagarlo:
    // con señal lenta lo de abajo tarda, y la reparacion lo volveria a prender.
    await AsyncStorage.setItem(STORAGE_KEYS.gpsSalidaFichada, hoyLocal()).catch(() => {});
    await AsyncStorage.multiRemove([STORAGE_KEYS.gpsAutoIniciado, CLAVE_FICHADO]).catch(() => {});
    await offerCloseAtBase();
    if (selId != null) {
      // Notificación al backend (no cierra el viaje, solo registra el evento).
      // No se espera: si no hay señal, patchRouteRecorrido lo deja en la cola.
      void patchRouteRecorrido(selId, session.id, 'end').catch(() => {});
    }
    await apagarLatido();
    try {
      const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      if (started) await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    } catch {
      /* */
    }
    if (deviceIdRef.current) {
      await deactivateDevice(deviceIdRef.current);
    }
    await setActiveRouteId(null);
    setTracking(false);
  };

  // Cambiar de viaje: si el chofer está trackeando, el GPS sigue activo y los
  // próximos pings se asocian a la nueva ruta seleccionada — no hay que detener
  // ni re-fichar. También intentamos disparar 'start' silencioso por si la ruta
  // nueva todavía no estaba registrada como iniciada en el backend.
  const onChangeRoute = async (id: number) => {
    setSelId(id);
    if (tracking) {
      await setActiveRouteId(id);
      // Best-effort: marcar la nueva ruta como iniciada (silencioso si ya estaba)
      void patchRouteRecorrido(id, session.id, 'start').catch(() => {});
    }
  };

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />

      {/* Barra superior (la pestaña "Mapa" fue dada de baja) */}
      <View style={[styles.tabBar, { paddingTop: Math.max(insets.top, 12) + 4 }]}>
        <View style={[styles.tab, styles.tabActive]}>
          <Text style={[styles.tabTxt, styles.tabTxtActive]}>Mi Recorrido</Text>
        </View>
      </View>

      <View style={styles.tabContent}>
        {/* Vista: Mi Recorrido (pantalla completa) */}
        <View style={styles.tabPage}>
          <ScrollView
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onPullRefresh}
                colors={[colors.primary]}
                tintColor={colors.primary}
              />
            }
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            bounces
            contentContainerStyle={[styles.recorridoContent, { paddingBottom: Math.max(20, insets.bottom) }]}
          >
        <View style={styles.panelHeader}>
          <View style={{ flex: 1 }}>
            <Text style={styles.panelTitle}>
              {selected?.trip?.businessUnit || selected?.trip?.reparto || 'Mi recorrido'}
            </Text>
            <Text style={styles.panelSub}>{session.fullName}</Text>
          </View>
          <BotonToque style={styles.iconBtn} onPress={onDestrabar} accessibilityLabel="Destrabar la app">
            <Text style={styles.iconBtnTxt}>{destrabando ? '⏳' : '🔧'}</Text>
          </BotonToque>
          <BotonToque style={styles.iconBtn} onPress={() => navigation.navigate('History')}>
            <Text style={styles.iconBtnTxt}>📋</Text>
          </BotonToque>
          <BotonToque style={styles.iconBtn} onPress={() => navigation.navigate('Profile')}>
            <Text style={styles.iconBtnTxt}>👤</Text>
          </BotonToque>
        </View>
          {/* Toast: ruta actualizada por planificación */}
          {routeChangedToast ? (
            <View style={styles.toastBanner}>
              <Text style={styles.toastTxt}>🔄 Tu ruta fue actualizada por planificación</Text>
            </View>
          ) : null}

          {/* Banner offline. Antes solo aparecía si había cola pendiente: un
              chofer sin señal y sin nada marcado todavía no tenía ninguna
              señal visual de que estaba desconectado. */}
          {!isOnline ? (
            <View style={styles.noSignalBanner}>
              <Text style={styles.noSignalTxt}>📵 Sin señal — seguí marcando normalmente</Text>
              <Text style={styles.noSignalSub}>
                {pendingOffline > 0
                  ? `${pendingOffline} acción(es) guardada(s) en el celular. Se envían solas al volver la señal.`
                  : 'Todo lo que marques se guarda acá y se envía solo cuando vuelva la señal.'}
              </Text>
            </View>
          ) : pendingOffline > 0 ? (
            <View style={styles.offlineBanner}>
              <Text style={styles.offlineTxt}>⚡ Sincronizando {pendingOffline} acción(es) pendiente(s)…</Text>
            </View>
          ) : null}

          {/* Indicaciones que planificación cargó en el viaje (también salen
              en la hoja de ruta impresa). */}
          {selected?.trip?.observacionChofer ? (
            <View style={styles.indicacionesCard}>
              <Text style={styles.indicacionesTitulo}>📝 Indicaciones de planificación</Text>
              <Text style={styles.indicacionesTxt}>{selected.trip.observacionChofer}</Text>
            </View>
          ) : null}

          {/* Panel de estadísticas del día */}
          {todayStats && todayStats.total > 0 ? (
            <View style={styles.statsPanel}>
              <View style={styles.statsPanelRow}>
                <View style={styles.statsPanelItem}>
                  <Text style={styles.statsPanelVal}>{nTotal}</Text>
                  <Text style={styles.statsPanelLbl}>Total</Text>
                </View>
                <View style={[styles.statsPanelItem, styles.statsPanelItemGreen]}>
                  <Text style={[styles.statsPanelVal, { color: colors.success }]}>{nHechas}</Text>
                  <Text style={styles.statsPanelLbl}>✓ Entregadas</Text>
                </View>
                {todayStats.undeliverable > 0 ? (
                  <View style={[styles.statsPanelItem, styles.statsPanelItemRed]}>
                    <Text style={[styles.statsPanelVal, { color: colors.error }]}>{nFallidas}</Text>
                    <Text style={styles.statsPanelLbl}>✗ No entregadas</Text>
                  </View>
                ) : null}
                <View style={styles.statsPanelItem}>
                  <Text style={[styles.statsPanelVal, { color: colors.accent }]}>{nPendientes}</Text>
                  <Text style={styles.statsPanelLbl}>Pendientes</Text>
                </View>
                {todayStats.avgMin !== null ? (
                  <View style={styles.statsPanelItem}>
                    <Text style={styles.statsPanelVal}>{todayStats.avgMin}m</Text>
                    <Text style={styles.statsPanelLbl}>Prom</Text>
                  </View>
                ) : null}
              </View>
              {/* Barra de progreso: crece hasta el valor nuevo */}
              <BarraProgreso
                porcentaje={Math.round((todayStats.completed / todayStats.total) * 100)}
                alto={5}
                color={colors.primary}
                fondo={colors.border}
                style={{ borderRadius: 3 }}
              />
            </View>
          ) : null}

          {!tracking ? (
            <BotonToque style={styles.ficharEntrada} onPress={() => startTracking()}>
              <Text style={styles.ficharEntradaTxt}>Fichar entrada</Text>
            </BotonToque>
          ) : (
            <BotonToque style={styles.ficharSalida} onPress={confirmarFicharSalida}>
              <Text style={styles.ficharSalidaTxt}>Fichar salida</Text>
            </BotonToque>
          )}
          <BotonToque style={styles.prepararLink} onPress={() => abrirPreparar(null)}>
            <Text style={styles.prepararLinkTxt}>Preparar el celular</Text>
          </BotonToque>

          {/* FINALIZAR VIAJE: siempre a la vista, no depende de ninguna parada.
              Antes el viaje solo se cerraba marcando el deposito: si el chofer
              no pasaba por ahi, quedaba abierto para siempre. */}
          {selected && !selConcluded ? (
            <BotonToque style={styles.finalizarViajeBtn} onPress={onFinalizarViaje}>
              <Text style={styles.finalizarViajeTxt}>FINALIZAR VIAJE</Text>
              <Text style={styles.finalizarViajeSub}>Donde estes, sin pasar por el deposito</Text>
            </BotonToque>
          ) : null}
          {selected && selConcluded ? (
            <Golpe style={styles.viajeFinalizadoCard}>
              <Text style={styles.viajeFinalizadoTxt}>VIAJE FINALIZADO</Text>
              {sinMarcarAlCerrar > 0 ? (
                <Text style={styles.viajeFinalizadoAviso}>
                  {`La oficina cerró este viaje con ${sinMarcarAlCerrar} parada${sinMarcarAlCerrar === 1 ? '' : 's'} sin marcar. Si las hiciste, avisale a la oficina para que las cargue.`}
                </Text>
              ) : null}
            </Golpe>
          ) : null}

          {/* Botón incidencia */}
          <BotonToque style={styles.incidentBtn} onPress={() => setIncidentModalOpen(true)}>
            <Text style={styles.incidentBtnTxt}>⚠️  Reportar incidencia</Text>
          </BotonToque>

          {err ? (
            errIsOffline ? (
              <View style={styles.loadFailCard}>
                <Text style={styles.loadFailTitle}>📵 No pude bajar tus rutas</Text>
                <Text style={styles.loadFailTxt}>
                  No hay conexión con el sistema. Reintentando solo cada 8 segundos.
                  {'\n'}Si tenés viajes asignados, van a aparecer apenas vuelva la señal.
                </Text>
                <BotonToque style={styles.loadFailBtn} onPress={() => void loadRoutes()}>
                  <Text style={styles.loadFailBtnTxt}>Reintentar ahora</Text>
                </BotonToque>
              </View>
            ) : (
              <Text style={styles.err}>{err}</Text>
            )
          ) : null}
          {firstPendingClient ? (
            <View>
              <BotonToque style={styles.nextBox} onPress={openFirstDeliveryInMaps}>
                <Text style={styles.nextLabel}>Próxima entrega</Text>
                <Text style={styles.nextAddr} numberOfLines={2}>
                  {firstPendingClient.name}
                  {firstPendingClient.address ? `\n${firstPendingClient.address}` : ''}
                </Text>
                <Text style={styles.nextTap}>Abrir en Maps</Text>
                <Text style={styles.nextTapHint}>
                  Te lleva desde donde estás al destino.
                </Text>
              </BotonToque>
            </View>
          ) : null}
          {loading ? (
            <ActivityIndicator color={colors.primary} style={{ marginVertical: 8 }} />
          ) : routes.length === 0 ? (
            // Solo cuando el server respondió OK con lista vacía. Si no pudimos
            // conectar, arriba ya se muestra la tarjeta "No pude bajar tus rutas".
            errIsOffline ? null : <Text style={styles.hint}>No tenés rutas asignadas para hoy.</Text>
          ) : (
            <View style={styles.routeCards}>
              {routes.map((r) => {
                const bu = r.trip?.businessUnit || r.trip?.reparto || `Ruta #${r.id}`;
                const isOn = selId === r.id;
                const concluded = isConcluded(r);
                return (
                  <BotonToque
                    key={r.id}
                    onPress={() => onChangeRoute(r.id)}
                    style={[styles.routeCard, isOn && styles.routeCardOn]}
                  >
                    <Text style={[styles.routeCardTitle, isOn && styles.routeCardTitleOn]} numberOfLines={2}>
                      {bu}
                    </Text>
                    {concluded ? (
                      <Text style={[styles.routeCardBadge, isOn && { color: 'rgba(255,255,255,0.9)' }]}>
                        Viaje concluido
                      </Text>
                    ) : null}
                  </BotonToque>
                );
              })}
            </View>
          )}
          {selected && routeStopsSorted.length > 0 ? (
            <View style={styles.stopsSection}>
              <View style={styles.stopsSectionHeader}>
                <Text style={styles.stopsSectionTitle}>Paradas del recorrido</Text>
              </View>
              {selConcluded ? (
                <View style={styles.concludedBanner}>
                  <Text style={styles.concludedBannerTxt}>
                    ✓ Viaje concluido — solo consulta. Tus entregas del día quedan a la vista hasta mañana. Si volvés a buscar cajones con seña, cargalos con el botón 📦 de esa parada.
                  </Text>
                </View>
              ) : null}
              {/* Recordatorio: terminó todo menos la vuelta al depósito. Sin
                  esto el chofer entrega la última parada, se va, y el viaje
                  queda abierto — nadie está acostumbrado a marcar la base. */}
              {basePendingReminder && !selConcluded ? (
                <View style={styles.basePendingBanner}>
                  <Text style={styles.basePendingTitle}>🏠 Te falta la vuelta al depósito</Text>
                  <Text style={styles.basePendingTxt}>
                    Ya entregaste todas las paradas. Cuando llegues a Real de Catorce, marcala abajo
                    y el viaje se cierra solo con esa hora.
                  </Text>
                </View>
              ) : null}
              {hasPendingStops && !selConcluded ? (
                <BotonToque style={styles.reorderBtn} onPress={() => setReorderModalOpen(true)}>
                  <Text style={styles.reorderBtnTxt}>↕ Reordenar paradas</Text>
                </BotonToque>
              ) : null}
              <Text style={styles.stopsSectionHint}>
                Llegada y salida con horario; al finalizar entrega podés cargar observaciones, foto y marcar si fue
                sin inconvenientes.
              </Text>
              {selected.reorderReason ? (
                <View style={styles.reorderBanner}>
                  <Text style={styles.reorderBannerTxt}>
                    🔀 Orden modificado: {selected.reorderReason}
                  </Text>
                </View>
              ) : null}
              {filteredStops.map((st, idx) => {
                const isLast = idx === filteredStops.length - 1;
                // Con varias rutas, las paradas se ven agrupadas: encabezado al
                // empezar cada una y boton de cerrar al terminarla. Con una sola
                // ruta no aparece nada de esto.
                const miTramo = isBaseStop(st) ? TRAMO_VUELTA : String(st.ruta || '').trim();
                const anterior = idx > 0 ? filteredStops[idx - 1] : null;
                const tramoAnterior = anterior
                  ? (isBaseStop(anterior) ? TRAMO_VUELTA : String(anterior.ruta || '').trim())
                  : null;
                const siguiente = idx + 1 < filteredStops.length ? filteredStops[idx + 1] : null;
                const tramoSiguiente = siguiente
                  ? (isBaseStop(siguiente) ? TRAMO_VUELTA : String(siguiente.ruta || '').trim())
                  : null;
                const abreTramo = tieneVariasRutas && !!miTramo && miTramo !== tramoAnterior;
                const cierraTramo = tieneVariasRutas && !!miTramo && miTramo !== tramoSiguiente;
                const yaCerrado = tramosCerrados.has(miTramo);
                const unidadDelTramo = String(st.unidad || '').trim();
                const isActive = st.status === 'ARRIVED';
                const isDone = st.status === 'COMPLETED';
                const isFailed = st.status === 'UNDELIVERABLE';
                // Pospuesta: sigue pendiente, la va a reintentar en este lugar.
                const isRetry = st.status === 'RETRY';
                // Parada de vuelta al depósito: al marcarla se CIERRA el viaje
                // con esa hora, así que se avisa claramente antes de tocarla.
                const isBase = isBaseStop(st);
                return (
                <Aparece key={st.id} retraso={Math.min(idx, 8) * 35}>
                {abreTramo ? (
                  <View style={styles.tramoHead}>
                    <Text style={styles.tramoHeadTxt}>
                      {miTramo === TRAMO_VUELTA ? 'VUELTA AL DEPÓSITO' : miTramo}
                    </Text>
                    {/* La unidad de negocio de este bloque. Un viaje puede
                        repartir para dos (R16 es SAE LANUS y SAM 1 LUNES R16
                        es SAM) y el chofer tiene que ver donde termina una y
                        empieza la otra. */}
                    {unidadDelTramo && miTramo !== TRAMO_VUELTA ? (
                      <Text style={styles.tramoHeadUnidad}>{unidadDelTramo}</Text>
                    ) : null}
                    {yaCerrado ? <Text style={styles.tramoHeadOk}>✓ terminada</Text> : null}
                  </View>
                ) : null}
                <View style={styles.tlRow}>
                  {/* Timeline left: dot + line */}
                  <View style={styles.tlLeft}>
                    {/* La parada en la que esta parado late: se encuentra sin
                        leer toda la lista, que es lo que pasa manejando. */}
                    <Late activo={isActive} style={[
                      styles.tlDot,
                      isDone && styles.tlDotDone,
                      isActive && styles.tlDotActive,
                      isFailed && styles.tlDotFailed,
                    ]}>
                      {isDone ? <Text style={styles.tlDotIcon}>✓</Text>
                        : isFailed ? <Text style={styles.tlDotIcon}>✗</Text>
                        : isRetry ? <Text style={styles.tlDotIcon}>↻</Text>
                        : <Text style={styles.tlDotNum}>{st.sequence}</Text>}
                    </Late>
                    {!isLast && <View style={[
                      styles.tlLine,
                      isDone && styles.tlLineDone,
                    ]} />}
                  </View>
                  {/* Timeline right: content.
                      El destello verde es el unico festejo que tiene el chofer
                      cuando entrega: antes la fila cambiaba de color y listo. */}
                  <Destello prendido={isDone} radio={radius.md} style={[styles.tlContent, isActive && styles.tlContentActive, isBase && styles.tlContentBase]}>
                    <View style={styles.tlHeader}>
                      <Text style={styles.tlName} numberOfLines={1}>
                        {isBase ? '🏠 ' : ''}{st.client?.name || 'Cliente'}
                      </Text>
                      <View style={[
                        styles.tlBadge,
                        st.status === 'PENDING' && styles.tlBadgePending,
                        isActive && styles.tlBadgeActive,
                        isDone && styles.tlBadgeDone,
                        isFailed && styles.tlBadgeFailed,
                        isRetry && styles.tlBadgeRetry,
                      ]}>
                        <Text style={[
                          styles.tlBadgeTxt,
                          st.status === 'PENDING' && styles.tlBadgePendingTxt,
                          isActive && styles.tlBadgeActiveTxt,
                          isDone && styles.tlBadgeDoneTxt,
                          isFailed && styles.tlBadgeFailedTxt,
                          isRetry && styles.tlBadgeRetryTxt,
                        ]}>
                          {st.status === 'PENDING' ? 'Pendiente'
                            : isActive ? 'En destino'
                            : isDone ? 'Entregado'
                            : isFailed ? 'No entregado'
                            : isRetry ? `Reintento${(st.retryCount || 0) > 1 ? ` (${st.retryCount}º)` : ''}`
                            : st.status}
                        </Text>
                      </View>
                    </View>
                    {st.client?.address ? (
                      <Text style={styles.tlAddr} numberOfLines={2}>{st.client.address}</Text>
                    ) : null}
                    {(st.client?.barrio || st.client?.zone) ? (
                      <Text style={styles.tlZone}>
                        {[st.client.barrio, st.client.zone].filter(Boolean).join(' · ')}
                      </Text>
                    ) : null}
                    {(st.client?.timeWindowStart || st.client?.timeWindowEnd) ? (
                      <Text style={styles.tlHorario}>
                        🕐 {st.client.timeWindowStart ?? '--'} – {st.client.timeWindowEnd ?? '--'}
                      </Text>
                    ) : null}
                    <Text style={styles.tlMeta}>
                      {fmtStopTime(st.actualArrival)} → {fmtStopTime(st.actualDeparture)}
                    </Text>
                    {isDone ? (
                      <View style={styles.tlDoneInfo}>
                        {st.deliveryWithoutIssues ? (
                          <Text style={styles.tlDoneOk}>✓ Sin problemas</Text>
                        ) : null}
                        {(st.cratesDelivered != null || st.cratesRecovered != null) ? (
                          <Text style={styles.tlCrates}>
                            📦 {[st.cratesDelivered != null ? `Bajó ${st.cratesDelivered}` : null,
                              st.cratesRecovered != null ? `Recuperó ${st.cratesRecovered}` : null].filter(Boolean).join(' · ')}
                            {resumenPorTipo(st) ? `\n${resumenPorTipo(st)}` : ''}
                          </Text>
                        ) : null}
                        {st.observations ? (
                          <Text style={styles.tlObs} numberOfLines={2}>{st.observations}</Text>
                        ) : null}
                        {st.proofPhotoUrl ? (
                          <Text style={styles.tlPhotoHint}>📷 Foto cargada</Text>
                        ) : null}
                      </View>
                    ) : null}
                    {isFailed ? (
                      <View style={styles.tlDoneInfo}>
                        {st.reasonCode ? (
                          <Text style={styles.tlFailReason}>✗ {st.reasonCode.replace(/_/g, ' ')}</Text>
                        ) : null}
                        {st.observations ? (
                          <Text style={styles.tlObs} numberOfLines={2}>{st.observations}</Text>
                        ) : null}
                      </View>
                    ) : null}
                    {(isDone || isFailed) && !isBase ? (
                      <BotonToque style={styles.tlBtnCrates} onPress={() => setCratesModalStop(st)}>
                        <Text style={styles.tlBtnCratesTxt}>
                          📦 {(st.cratesDelivered != null || st.cratesRecovered != null) ? 'Corregir cajones' : 'Cargar cajones'}
                        </Text>
                        <Text style={styles.tlBtnCratesSub}>Podés cargarlos aunque el viaje ya esté cerrado</Text>
                      </BotonToque>
                    ) : null}
                    {isBase && !isDone && !isFailed ? (
                      <Text style={styles.tlBaseHint}>
                        Última parada. Al marcarla se cierra el viaje con esta hora.
                      </Text>
                    ) : null}
                    {isRetry && st.retryReason ? (
                      <Text style={styles.tlRetryReason}>
                        ↻ Quedó para reintentar — {st.retryReason.replace(/_/g, ' ')}
                      </Text>
                    ) : null}
                    {(st.status === 'PENDING' || isRetry) && !selConcluded ? (
                      <BotonToque style={styles.tlBtnArr} onPress={() => onMarkArrival(st)}>
                        <Text style={styles.tlBtnArrTxt}>
                          {isBase ? 'Llegué al depósito' : isRetry ? 'Volví — registrar llegada' : 'Registrar llegada'}
                        </Text>
                      </BotonToque>
                    ) : null}
                    {isActive && !selConcluded ? (
                      <BotonToque
                        style={[styles.tlBtnOut, isBase && styles.tlBtnBase]}
                        onPress={() => setDeliveryModalStop(st)}
                      >
                        <Text style={styles.tlBtnOutTxt}>
                          {isBase ? 'Finalizar viaje' : 'Finalizar entrega'}
                        </Text>
                        <Text style={styles.tlBtnOutSub}>
                          {isBase ? 'Cierra el recorrido con la hora de ahora' : 'Entregado · No entregado · Obs · Foto'}
                        </Text>
                      </BotonToque>
                    ) : null}
                  </Destello>
                </View>
                {cierraTramo && miTramo !== TRAMO_VUELTA && !yaCerrado && !selConcluded ? (
                  <BotonToque
                    style={[styles.cerrarTramoBtn, tramoAbierto !== miTramo && styles.cerrarTramoBtnOff]}
                    disabled={tramoAbierto !== miTramo}
                    onPress={() => onCerrarRuta(miTramo)}
                  >
                    <Text style={styles.cerrarTramoTxt}>
                      {tramoAbierto === miTramo ? `TERMINE ${miTramo}` : `Primero termina ${tramoAbierto}`}
                    </Text>
                    {tramoAbierto === miTramo ? (
                      <Text style={styles.cerrarTramoSub}>El viaje sigue abierto</Text>
                    ) : null}
                  </BotonToque>
                ) : null}
                </Aparece>
                );
              })}
            </View>
          ) : null}
          <BotonToque style={styles.refreshFull} onPress={() => loadRoutes({ silent: false })}>
            <Text style={styles.refreshTxt}>Actualizar rutas</Text>
          </BotonToque>
          {tracking ? (
            <View style={styles.liveRow}>
              <View
                style={[
                  styles.connectionDot,
                  signalState === 'ok' && styles.connectionDotOk,
                  signalState === 'queued' && styles.connectionDotWarn,
                  signalState === 'error' && styles.connectionDotErr,
                ]}
              />
              <Text
                style={[
                  styles.live,
                  signalState === 'queued' && { color: colors.warning },
                  signalState === 'error' && { color: colors.error },
                ]}
              >
                {signalState === 'ok'
                  ? 'Enviando ubicación en tiempo real (cada 5 s).'
                  : signalState === 'queued'
                  ? `Sin señal — ${pendingLoc} ubicación${pendingLoc === 1 ? '' : 'es'} en cola. Se enviarán al recuperarla.`
                  : 'Sin conexión al servidor. Reintentando…'}
              </Text>
            </View>
          ) : null}
        </ScrollView>
        </View>
      </View>

      <MotivoModal
        visible={!!pedirMotivo}
        titulo={`Te quedan ${pedirMotivo?.pendientes ?? 0} parada(s) sin marcar`}
        detalle={
          pedirMotivo?.tipo === 'ruta'
            ? `¿Por qué cerrás ${pedirMotivo?.ruta} así? Queda anotado y lo ve la oficina.`
            : '¿Por qué finalizás el viaje así? Queda anotado y lo ve la oficina.'
        }
        textoBoton={pedirMotivo?.tipo === 'ruta' ? 'Cerrar igual' : 'Finalizar igual'}
        onCancelar={() => setPedirMotivo(null)}
        onConfirmar={(motivo) => {
          const p = pedirMotivo;
          setPedirMotivo(null);
          if (!p) return;
          if (p.tipo === 'ruta' && p.ruta) cerrarRutaAhora(p.ruta, motivo);
          else finalizarViajeAhora(motivo);
        }}
      />
      <StopDeliveryModal
        visible={deliveryModalStop != null}
        stop={deliveryModalStop}
        // Las que le quedan por hacer: son las opciones de "después de cuál"
        // cuando pospone una entrega.
        remainingStops={(selected?.stops || []).filter((s) => {
          const st = String(s.status || '').toUpperCase();
          return st !== 'COMPLETED' && st !== 'UNDELIVERABLE';
        })}
        onClose={() => setDeliveryModalStop(null)}
        onSaved={(estado) => {
          const completedStop = deliveryModalStop;
          // OPTIMISTIC UPDATE: actualizar el state local del stop ANTES del refresh.
          // Antes el chofer veia "Finalizar entrega" persistir hasta que llegara el
          // refresh del server (que a veces no actualizaba bien por el cache).
          // Ahora marcamos el stop como COMPLETED al instante y despues confirmamos
          // con el server.
          // Solo con el estado que se guardo: "No entregado" no es una entrega
          // (antes las tres opciones se mostraban como ENTREGADA hasta que
          // contestaba el servidor, y sin señal quedaba asi). "Vuelvo mas tarde"
          // no cierra la parada: la reubica, y eso lo trae el refresco.
          if (completedStop && selId != null && estado !== 'RETRY') {
            setRoutes((prev) => prev.map((r) => {
              if (r.id !== selId) return r;
              return {
                ...r,
                stops: r.stops.map((s) =>
                  s.id === completedStop.id
                    ? { ...s, status: estado, actualDeparture: new Date().toISOString() }
                    : s
                )
              };
            }));
          }
          setDeliveryModalStop(null);
          // Refrescar del server. El cartel "Siguiente parada" fue removido a pedido del usuario.
          (async () => {
            try {
              const fullFresh = await fetchRoutesToday(session.id);
              const lista = visibleRoutes(fullFresh);
              setRoutes(lista);
              void asegurarGpsRef.current?.(lista);
            } catch {
              // Si la red falla, mantenemos el optimistic update
              loadRoutes({ silent: true }).catch(() => {});
            }
          })();
        }}
      />

      <CratesModal
        visible={cratesModalStop != null}
        stop={cratesModalStop}
        onClose={() => setCratesModalStop(null)}
        onSaved={(stopId, cambios) => {
          // Actualizacion inmediata en pantalla; el refresh del server confirma.
          if (selId != null) {
            setRoutes((prev) => prev.map((rt) => rt.id !== selId ? rt : {
              ...rt,
              stops: rt.stops.map((s) => s.id === stopId ? { ...s, ...cambios } : s),
            }));
          }
          loadRoutes({ silent: true }).catch(() => {});
        }}
      />

      {/* Los 3 ajustes para que el GPS no se corte con el celular guardado */}
      <PrepararCelular
        visible={prepararAbierto}
        paraFichar={prepararPara.current === 'fichar'}
        telefonoOficina={telefonoOficina}
        onCerrar={() => {
          const para = prepararPara.current;
          prepararPara.current = null;
          prepararCerrado.current = Date.now();
          setPrepararAbierto(false);
          // Cerrarla sin terminar no deja al chofer sin fichar ni sin GPS
          if (para === 'fichar') startTracking(true);
          else if (para === 'auto') void asegurarGpsRef.current(routes);
        }}
        onListo={() => {
          const para = prepararPara.current;
          prepararPara.current = null;
          if (para === 'fichar') startTracking();
          else void asegurarGpsRef.current(routes);
        }}
      />

      {/* Modal incidencias */}
      <IncidentModal
        visible={incidentModalOpen}
        session={session}
        tripId={null}
        onClose={() => setIncidentModalOpen(false)}
        onSent={() => { /* notificado */ }}
      />

      {/* Modal reordenamiento de paradas */}
      {selected && selId !== null ? (
        <ReorderModal
          visible={reorderModalOpen}
          routeId={selId}
          stops={selected.stops}
          driverName={session.fullName}
          onClose={() => setReorderModalOpen(false)}
          onSaved={() => {
            setReorderModalOpen(false);
            loadRoutes({ silent: true });
          }}
        />
      ) : null}

    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },

  /* ── Tab bar (dark header) ─────────────────────── */
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#1a0a3e',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.sm + 2,
    gap: spacing.sm,
  },
  tab: {
    flex: 1,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    backgroundColor: 'rgba(255,255,255,0.06)',
    alignItems: 'center',
  },
  tabActive: { backgroundColor: colors.primary },
  tabTxt: { fontSize: font.md, fontWeight: font.bold, color: 'rgba(255,255,255,0.45)' },
  tabTxtActive: { color: colors.textInverse, fontWeight: font.black },
  tabContent: { flex: 1, overflow: 'hidden' },
  tabPage: { flex: 1, backgroundColor: colors.bg },
  tabPageAbsolute: { ...StyleSheet.absoluteFillObject },

  /* ── Recorrido content ─────────────────────────── */
  recorridoContent: { paddingHorizontal: spacing.lg, paddingTop: spacing.md + 2 },
  panelHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.sm + 2 },
  panelTitle: { fontSize: font['2xl'], fontWeight: font.black, color: colors.textPrimary },
  panelSub: { fontSize: font.sm, color: colors.textSecondary, marginTop: 2 },
  outBtn: { paddingVertical: 6, paddingHorizontal: 12 },
  outBtnTxt: { color: colors.textSecondary, fontWeight: font.bold, fontSize: font.md },
  err: { color: colors.error, fontSize: font.sm, marginTop: 6 },

  /* ── Next delivery card ────────────────────────── */
  nextBox: {
    marginTop: spacing.sm + 2,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.secondaryLight,
    borderWidth: 0,
  },
  nextLabel: { fontSize: font.xs, fontWeight: font.black, color: colors.success, letterSpacing: 0.5 },
  nextAddr: { fontSize: font.base, fontWeight: font.bold, color: colors.secondary, marginTop: spacing.xs },
  nextTap: { fontSize: font.sm, fontWeight: font.extrabold, color: colors.success, marginTop: spacing.sm },
  nextTapHint: { fontSize: font.xs, color: colors.secondary, marginTop: spacing.xs, lineHeight: 14, opacity: 0.9 },

  /* ── Embed nav ─────────────────────────────────── */
  embedNavBtn: {
    marginTop: spacing.sm + 2,
    padding: spacing.md + 2,
    borderRadius: radius.md,
    backgroundColor: colors.primaryLight,
    borderWidth: 0,
  },
  embedNavBtnTxt: { fontSize: font.md, fontWeight: font.black, color: colors.primary },
  embedNavBtnSub: { fontSize: font.xs, color: colors.primary, marginTop: spacing.sm, lineHeight: 14 },

  /* ── Stops section ─────────────────────────────── */
  stopsSection: { marginTop: spacing.md + 2 },
  stopsSectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  stopsSectionTitle: { fontSize: font.sm, fontWeight: font.black, color: colors.textPrimary, letterSpacing: 0.3 },
  stopsSectionHint: { fontSize: font.xs, color: colors.textSecondary, marginTop: spacing.xs, lineHeight: 14, marginBottom: spacing.sm },
  reorderBtn: {
    backgroundColor: colors.accent,
    paddingVertical: spacing.md + 2,
    borderRadius: radius.full,
    alignItems: 'center' as const,
    marginBottom: spacing.md,
  },
  reorderBtnTxt: { fontSize: font.lg - 1, fontWeight: font.black, color: colors.textInverse, letterSpacing: 0.3 },
  reorderBanner: { backgroundColor: colors.infoBg, borderRadius: radius.sm, padding: spacing.sm, marginBottom: spacing.sm, borderWidth: 0 },
  reorderBannerTxt: { fontSize: font.xs, color: colors.primary, fontWeight: font.bold, lineHeight: 14 },
  concludedBanner: { backgroundColor: '#ecfdf5', borderRadius: radius.sm, padding: spacing.sm, marginBottom: spacing.sm },
  concludedBannerTxt: { fontSize: font.xs, color: '#006d43', fontWeight: font.bold, lineHeight: 15 },

  /* ── Timeline ──────────────────────────────────── */
  tlRow: {
    flexDirection: 'row',
    marginBottom: 0,
  },
  tlLeft: {
    width: 32,
    alignItems: 'center',
  },
  tlDot: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: colors.timelineDotPending,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
    borderWidth: 3,
    borderColor: colors.card,
    ...shadow.sm,
  },
  tlDotDone: { backgroundColor: colors.timelineDotDone },
  tlDotActive: { backgroundColor: colors.timelineDotActive },
  tlDotFailed: { backgroundColor: colors.error },
  tlDotNum: { color: colors.textInverse, fontSize: font.xs, fontWeight: font.black },
  tlDotIcon: { color: colors.textInverse, fontSize: font.sm, fontWeight: font.black },
  tlLine: {
    width: 2.5,
    flex: 1,
    backgroundColor: colors.timelineLine,
    marginVertical: -2,
  },
  tlLineDone: { backgroundColor: colors.timelineDotDone },
  tlContent: {
    flex: 1,
    marginLeft: spacing.sm,
    marginBottom: spacing.md,
    backgroundColor: colors.surfaceContainerLowest,
    borderRadius: radius.md,
    borderWidth: 0,
    padding: spacing.md,
  },
  tlContentActive: {
    borderColor: colors.primary,
    borderWidth: 2,
    backgroundColor: colors.primaryLight,
  },
  tlHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  tlName: { flex: 1, fontSize: font.xl, fontWeight: font.black, color: colors.textPrimary, letterSpacing: 0.2 },
  tlBadge: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 2,
    borderRadius: radius.full,
    marginLeft: spacing.sm,
  },
  tlBadgePending: { backgroundColor: colors.warningBg },
  tlBadgeActive: { backgroundColor: colors.infoBg },
  tlBadgeDone: { backgroundColor: colors.successBg },
  tlBadgeFailed: { backgroundColor: colors.errorBg },
  tlBadgeTxt: { fontSize: font.xs, fontWeight: font.extrabold },
  tlBadgePendingTxt: { color: colors.warning },
  tlBadgeActiveTxt: { color: colors.primary },
  tlBadgeDoneTxt: { color: colors.success },
  tlBadgeFailedTxt: { color: colors.error },
  tlAddr: { fontSize: font.md, color: colors.textSecondary, lineHeight: 20, marginTop: 4 },
  tlZone: { fontSize: font.sm, color: colors.textMuted, marginTop: 3 },
  tlHorario: { fontSize: font.sm, color: colors.primaryContainer, fontWeight: font.bold, marginTop: 4 },
  tlMeta: { fontSize: font.sm, color: colors.textMuted, marginTop: spacing.xs },
  tlDoneInfo: { marginTop: spacing.sm, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.borderLight },
  tlDoneOk: { fontSize: font.sm, fontWeight: font.extrabold, color: colors.success },
  tlObs: { fontSize: font.sm, color: colors.textSecondary, marginTop: 3 },
  tlPhotoHint: { fontSize: font.xs, color: colors.primary, marginTop: 3, fontWeight: font.bold },
  tlFailReason: { fontSize: font.sm, fontWeight: font.extrabold, color: colors.error },
  tlBtnArr: {
    marginTop: spacing.sm + 2,
    backgroundColor: colors.success,
    paddingVertical: spacing.md + 2,
    borderRadius: radius.full,
    alignItems: 'center',
  },
  tlBtnArrTxt: { color: colors.textInverse, fontWeight: font.black, fontSize: font.md },
  tlBtnOut: {
    marginTop: spacing.sm + 2,
    backgroundColor: colors.primary,
    paddingVertical: spacing.md + 2,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.full,
    alignItems: 'center',
  },
  tlBtnOutTxt: { color: colors.textInverse, fontWeight: font.black, fontSize: font.md },
  tlBtnCrates: { marginTop: 10, borderRadius: 14, borderWidth: 1.5, borderColor: '#451ebb', paddingVertical: 10, paddingHorizontal: 12, alignItems: 'center' },
  tlBtnCratesTxt: { fontSize: 14, fontWeight: '900', color: '#451ebb' },
  tlBtnCratesSub: { fontSize: 11, color: '#74777b', marginTop: 2, textAlign: 'center' },
  tlBtnOutSub: { color: 'rgba(255,255,255,0.8)', fontSize: 9, marginTop: 3, textAlign: 'center' },
  /* Parada pospuesta ("vuelvo más tarde") */
  tlBadgeRetry: { backgroundColor: colors.warningBg },
  tlBadgeRetryTxt: { color: colors.warning },
  tlCrates: { fontSize: font.sm, color: colors.textSecondary, fontWeight: font.bold, marginTop: spacing.xs },
  tlRetryReason: { fontSize: font.sm, color: colors.warning, fontWeight: font.bold, marginTop: spacing.xs },
  /* Parada de retorno a base (Real de Catorce) */
  basePendingBanner: {
    backgroundColor: colors.secondaryLight,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  basePendingTitle: { fontSize: font.md, fontWeight: font.extrabold, color: colors.success },
  basePendingTxt: { fontSize: font.sm, color: colors.textSecondary, marginTop: spacing.xs, lineHeight: 16 },
  tlContentBase: { backgroundColor: colors.secondaryLight },
  tlBtnBase: { backgroundColor: colors.success },
  tlBaseHint: {
    fontSize: font.sm,
    color: colors.success,
    fontWeight: font.bold,
    marginTop: spacing.xs,
  },

  /* ── Toast / offline / misc ────────────────────── */
  toastBanner: { backgroundColor: colors.infoBg, borderRadius: radius.sm, padding: spacing.sm, marginBottom: spacing.sm, borderWidth: 0 },
  toastTxt: { fontSize: font.sm, color: colors.primary, fontWeight: font.extrabold, textAlign: 'center' },
  iconBtn: { padding: spacing.sm, marginLeft: 2 },
  iconBtnTxt: { fontSize: 20 },

  /* ── Stats panel ───────────────────────────────── */
  statsPanel: {
    backgroundColor: colors.surfaceContainerLowest,
    borderRadius: radius.md,
    borderWidth: 0,
    padding: spacing.sm + 2,
    marginBottom: spacing.sm + 2,
    ...shadow.sm,
  },
  statsPanelRow: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap', marginBottom: spacing.sm },
  statsPanelItem: { backgroundColor: colors.bg, borderRadius: radius.sm, paddingHorizontal: spacing.sm, paddingVertical: 5, alignItems: 'center', minWidth: 50 },
  statsPanelItemGreen: { backgroundColor: colors.successBg },
  statsPanelItemRed: { backgroundColor: colors.errorBg },
  statsPanelVal: { fontSize: font.lg - 1, fontWeight: font.black, color: colors.textPrimary },
  statsPanelLbl: { fontSize: 8, color: colors.textMuted, fontWeight: font.bold, marginTop: 1 },
  statsPanelBar: { height: 5, backgroundColor: colors.border, borderRadius: 3, overflow: 'hidden' },
  statsPanelBarFill: { height: 5, backgroundColor: colors.primary, borderRadius: 3 },
  stopSearchInput: {
    backgroundColor: colors.surface,
    borderRadius: radius.sm + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    fontSize: font.sm,
    color: colors.textPrimary,
    marginBottom: spacing.sm,
    borderWidth: 0,
  },

  /* ── Misc controls ─────────────────────────────── */
  hint: { color: colors.textSecondary, fontSize: font.base, marginVertical: 6 },
  routeCards: { marginTop: spacing.sm + 2, gap: spacing.sm },
  routeCard: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceContainerLowest,
    ...shadow.sm,
  },
  routeCardOn: {
    backgroundColor: colors.primary,
  },
  routeCardTitle: {
    fontWeight: font.black,
    color: colors.textPrimary,
    fontSize: font.xl,
    letterSpacing: 0.2,
  },
  routeCardTitleOn: { color: colors.textInverse },
  routeCardBadge: {
    marginTop: 6,
    fontSize: font.xs,
    fontWeight: font.extrabold,
    color: colors.textMuted,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  mini: { fontSize: font.sm, color: colors.textMuted, marginTop: 6 },

  /* ── Fichar entrada/salida ─────────────────────── */
  ficharEntrada: {
    marginTop: spacing.md,
    backgroundColor: colors.primary,
    paddingVertical: spacing.xl + 4,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.full,
    alignItems: 'center',
    ...shadow.md,
  },
  ficharEntradaTxt: { fontWeight: font.black, color: colors.textInverse, fontSize: font['2xl'] + 2, letterSpacing: 0.5 },
  ficharSalida: {
    marginTop: spacing.md,
    backgroundColor: '#991b1b',
    paddingVertical: spacing.xl + 4,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.full,
    alignItems: 'center',
    ...shadow.md,
  },
  prepararLink: { alignSelf: 'center', marginTop: spacing.xs, paddingVertical: spacing.sm, paddingHorizontal: spacing.lg },
  prepararLinkTxt: { fontSize: font.md, fontWeight: font.bold, color: colors.primary, textDecorationLine: 'underline' },
  ficharSalidaTxt: { fontWeight: font.black, color: colors.textInverse, fontSize: font['2xl'] + 2, letterSpacing: 0.5 },

  // ── Rutas del viaje y cierre ─────────────────────────────────────
  // Solo aparecen cuando el viaje hace mas de una ruta.
  tramoHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.primaryLight,
    borderRadius: radius.md,
  },
  tramoHeadTxt: { fontWeight: font.black, color: colors.primary, fontSize: font.lg, letterSpacing: 0.5 },
  tramoHeadUnidad: {
    fontSize: font.xs,
    fontWeight: font.black,
    color: colors.primary,
    backgroundColor: colors.primaryLight,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.full,
    overflow: 'hidden',
    letterSpacing: 0.4,
  },
  tramoHeadOk: { fontWeight: font.black, color: colors.success, fontSize: font.sm },
  cerrarTramoBtn: {
    marginTop: spacing.sm,
    marginBottom: spacing.md,
    backgroundColor: colors.primary,
    paddingVertical: spacing.lg,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.full,
    alignItems: 'center',
    ...shadow.md,
  },
  cerrarTramoBtnOff: { backgroundColor: colors.border },
  cerrarTramoTxt: { fontWeight: font.black, color: colors.textInverse, fontSize: font.xl, letterSpacing: 0.5 },
  cerrarTramoSub: { color: colors.textInverse, opacity: 0.85, fontSize: font.sm, marginTop: 2 },

  finalizarViajeBtn: {
    marginTop: spacing.md,
    backgroundColor: '#065f46',
    paddingVertical: spacing.xl + 4,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.full,
    alignItems: 'center',
    ...shadow.md,
  },
  finalizarViajeTxt: { fontWeight: font.black, color: colors.textInverse, fontSize: font['2xl'], letterSpacing: 0.5 },
  finalizarViajeSub: { color: colors.textInverse, opacity: 0.85, fontSize: font.sm, marginTop: 2 },
  viajeFinalizadoCard: {
    marginTop: spacing.md,
    backgroundColor: colors.successBg,
    borderWidth: 2,
    borderColor: colors.successBorder,
    paddingVertical: spacing.xl,
    borderRadius: radius.full,
    alignItems: 'center',
  },
  viajeFinalizadoTxt: { fontWeight: font.black, color: colors.success, fontSize: font['2xl'], letterSpacing: 1 },
  viajeFinalizadoAviso: { color: colors.textSecondary, fontSize: font.sm, marginTop: spacing.sm, textAlign: 'center' },

  /* ── Offline / incident ────────────────────────── */
  offlineBanner: {
    backgroundColor: colors.warningBg,
    borderRadius: radius.sm + 2,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm + 2,
    borderWidth: 0,
  },
  offlineTxt: { fontSize: font.sm, fontWeight: font.bold, color: colors.warning, textAlign: 'center' },
  // Banner "sin señal": más fuerte que el de sincronización, porque el mensaje
  // importante es "seguí trabajando, no perdés nada".
  indicacionesCard: {
    backgroundColor: colors.warningBg,
    borderRadius: radius.sm + 2,
    borderLeftWidth: 4,
    borderLeftColor: colors.warning,
    paddingVertical: spacing.sm + 2,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm + 2,
  },
  indicacionesTitulo: { fontSize: font.sm, fontWeight: font.extrabold, color: colors.warning, marginBottom: 4 },
  indicacionesTxt: { fontSize: font.md, color: colors.textPrimary, lineHeight: 21 },
  noSignalBanner: {
    backgroundColor: colors.errorBg,
    borderRadius: radius.sm + 2,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm + 2,
  },
  noSignalTxt: { fontSize: font.md, fontWeight: font.extrabold, color: colors.error, textAlign: 'center' },
  noSignalSub: {
    fontSize: font.sm,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
    lineHeight: 15,
  },
  // Tarjeta "no pude bajar tus rutas" — distinta del vacío legítimo
  loadFailCard: {
    backgroundColor: colors.errorBg,
    borderRadius: radius.md,
    padding: spacing.lg,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
  },
  loadFailTitle: { fontSize: font.lg, fontWeight: font.extrabold, color: colors.error, textAlign: 'center' },
  loadFailTxt: {
    fontSize: font.base,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.sm,
    lineHeight: 18,
  },
  loadFailBtn: {
    marginTop: spacing.md,
    backgroundColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  loadFailBtnTxt: { fontSize: font.md, fontWeight: font.extrabold, color: colors.onPrimary },
  incidentBtn: {
    marginTop: spacing.sm,
    backgroundColor: colors.accentLight,
    borderWidth: 0,
    borderRadius: radius.md,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  incidentBtnTxt: { fontSize: font.md, fontWeight: font.extrabold, color: colors.accentHover },

  /* ── Refresh / live ────────────────────────────── */
  refreshFull: {
    marginTop: spacing.md,
    backgroundColor: colors.surface,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    alignItems: 'center',
  },
  refreshTxt: { fontWeight: font.extrabold, color: colors.textSecondary },
  live: {
    fontSize: font.sm,
    fontWeight: font.bold,
    color: colors.success,
    flex: 1,
  },

  /* ── Navigation box ────────────────────────────── */
  navBox: {
    marginTop: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceContainerLow,
    borderWidth: 0,
  },
  navTitle: { fontSize: font.sm, fontWeight: font.black, color: colors.textSecondary, letterSpacing: 0.4 },
  navBtn: {
    marginTop: spacing.sm,
    backgroundColor: colors.primary,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md + 2,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
  },
  navBtnDisabled: { opacity: 0.75 },
  navBtnTxt: { fontWeight: font.extrabold, color: colors.textInverse, fontSize: font.base, textAlign: 'center' },
  navErr: { color: colors.error, fontSize: font.sm, marginTop: spacing.sm },
  navMini: { fontSize: font.sm, color: colors.textSecondary, marginTop: spacing.sm },
  navSummary: { fontSize: font.base, fontWeight: font.extrabold, color: colors.textPrimary, marginTop: spacing.sm },
  navSteps: { marginTop: spacing.sm },
  navStep: { flexDirection: 'row', alignItems: 'flex-start', marginTop: spacing.sm + 2, gap: spacing.sm + 2 },
  navStepNum: {
    width: 22,
    height: 22,
    borderRadius: 11,
    overflow: 'hidden',
    backgroundColor: colors.primaryLight,
    color: colors.primary,
    fontSize: font.sm,
    fontWeight: font.black,
    textAlign: 'center',
    lineHeight: 22,
  },
  navStepBody: { flex: 1 },
  navStepInstr: { fontSize: font.base, fontWeight: font.semibold, color: colors.textPrimary, lineHeight: 18 },
  navStepMeta: { fontSize: font.sm, color: colors.textMuted, marginTop: 2 },
  navHint: { fontSize: font.xs, color: colors.textMuted, marginTop: spacing.sm + 2, lineHeight: 14 },

  /* ── Live row ──────────────────────────────────── */
  liveRow: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.sm + 2, gap: 6 },
  connectionDot: { width: 10, height: 10, borderRadius: 5 },
  connectionDotOk: { backgroundColor: colors.success },
  connectionDotWarn: { backgroundColor: colors.warning },
  connectionDotErr: { backgroundColor: colors.error },
});
