/**
 * CONTRATO DE DATOS — Torre profesional, ronda 1 (dic 2026).
 *
 * Un solo lugar con las formas de los datos que comparten la app de choferes,
 * el servidor y las pantallas de la Torre. Si algo de aca cambia, cambia para
 * todos: no inventar campos por fuera de este archivo.
 *
 * Que cubre:
 *   1. Lo que manda el celular (estado + latido) y lo que recibe (config, orden de reinicio).
 *   2. La escala de la Torre: frescura del dato y causa en palabras.
 *   3. Alertas en vivo.
 *   4. Vista dedicada de un reparto (recorrido del dia).
 *   5. Calidad del GPS por celular y por dia.
 *
 * Este archivo no abre la base ni depende de index.ts: solo tipos, numeros y
 * dos funciones puras. Las pantallas (JS) lo usan como referencia de forma.
 */
import type { EstadoParada, EstadoUnidad, RespuestaTorre, UnidadTorre } from './torreEnVivo';

// ═══════════════════════ 1. Lo que manda y recibe el celular ═══════════════════════

export type PermisoUbicacion = 'siempre' | 'en_uso' | 'no';

/** El estado del celular. Va en CADA lote (campo `estado`) y en cada latido. */
export interface EstadoCelularApp {
    permiso: PermisoUbicacion;      // 'siempre' = "Permitir todo el tiempo"
    ubicacionPrendida: boolean;     // la ubicacion (GPS) del telefono esta prendida
    gpsCorriendo: boolean;          // la tarea de GPS de fondo de la app esta andando
    enPantalla: boolean;            // la app esta abierta en pantalla
    appVersion: string;             // version de la app + id de la actualizacion si se conoce
    preparado?: boolean;            // el chofer termino "Preparar el celular" (la bateria es declarada)
    // Los cuatro siguientes llegan recien con el APK nuevo (expo-battery). Hoy no se mandan.
    bateria?: number;               // 0-100
    cargando?: boolean;
    ahorroBateria?: boolean;
    optimizada?: boolean;           // true = Android le restringe la bateria a la app
}

/** Latido: "estoy vivo" cada 60 s aunque el camion no se mueva. NO es un punto de recorrido. */
export interface LatidoApp { lat: number; lng: number; acc?: number | null; t: string /* ISO */ }

/** Cuerpo de POST /api/v1/tracking/lote. Lo nuevo: `estado`, `latido` y que `points` puede venir vacio. */
export interface CuerpoLote {
    deviceId: string; deviceLabel?: string; driverId?: string; routeId?: number | null;
    enviadoEn?: string;             // ISO, reloj del celular al mandar
    points: { lat: number; lng: number; acc?: number | null; spd?: number | null; hdg?: number | null; t: string }[];
    estado?: EstadoCelularApp;
    latido?: LatidoApp;
}

/** Respuesta de GET /api/v1/tracking/config?driverId=&deviceId= (lo nuevo marcado). */
export interface ConfigGpsApp {
    lotes: boolean; intervaloMs: number; distanciaM: number; autoInicio: boolean;
    destrabar: unknown | null;
    latido: boolean;                // NUEVO. false por defecto: sin esto la app no manda latidos
    latidoCadaMs: number;           // NUEVO. 60000
    exigirSiempre: boolean;         // NUEVO. false por defecto. Prendido: la app insiste con «Preparar el celular» antes de salir, pero deja fichar igual
    reparar: boolean;               // NUEVO. false por defecto. Prendido: con la app abierta, reinicia el GPS que figura prendido pero no entrega
    telefonoOficina: string | null; // NUEVO. para el boton "Llamar a la oficina"
    reiniciarGps: string | null;    // NUEVO. ISO de la ultima orden de reinicio, por si el socket no llego
}
/** gps_config en AppSettings: `latido`, `exigirSiempre` y `reparar` son listas como `lotes` ('todos' | 'ninguno' | [driverId...]). */

/** Orden de reiniciar el GPS. Socket, sala `driver:<driverId>`, evento 'app:reiniciar-gps'. */
export interface OrdenReiniciarGps { driverId: string; at: string /* ISO */ }
export const EVENTO_REINICIAR_GPS = 'app:reiniciar-gps';

// ═══════════════════════ 2. La escala de la Torre ═══════════════════════

export const AL_DIA_SEG = 120;              // dato de hace menos de 2 min: al dia (verde)
export const ATRASADO_SEG = 300;            // de 2 a 5 min: atrasado (amarillo). Mas de 5: sin datos (rojo)
export const DETENIDO_DESDE_MIN = 3;        // quieto 3 min o mas = "Detenido"
export const LATIDO_CADA_SEG = 60;
export const HUECO_SEG = 30;                // entre dos puntos seguidos, mas que esto es un hueco
export const HUECO_ANDANDO_M = 150;         // ...y si se movio mas que esto, el hueco fue ANDANDO (falta GPS)
export const CORTE_LARGO_SEG = 300;         // hueco andando de mas de 5 min = "corte"

/** Cuan nuevo es el ultimo dato (punto GPS o latido, lo mas nuevo de los dos). */
export type Frescura = 'al_dia' | 'atrasado' | 'sin_datos';
export function frescuraDe(datoHaceSeg: number | null): Frescura {
    if (datoHaceSeg == null) return 'sin_datos';
    if (datoHaceSeg <= AL_DIA_SEG) return 'al_dia';
    return datoHaceSeg <= ATRASADO_SEG ? 'atrasado' : 'sin_datos';
}

/** Por que un celular no reporta (o corre riesgo de dejar de reportar). */
export type CausaCelular =
    | 'ok'
    | 'sin_informar'            // app vieja: todavia no manda su estado
    | 'sin_permiso'             // la app no tiene permiso de ubicacion
    | 'ubicacion_apagada'       // la ubicacion del telefono esta apagada
    | 'sin_permiso_siempre'     // tiene "mientras se usa": se corta al guardar el celular
    | 'gps_cortado'             // el celular esta vivo (late) pero el GPS de la app no anda
    | 'no_responde';            // ni puntos ni latidos: apagado, sin datos o app cerrada

export interface DiagnosticoCelular { causa: CausaCelular; detalle: string; accion: string | null }

/**
 * La causa en palabras. Es la UNICA fuente de estos textos: servidor, mail y
 * pantallas usan esta funcion (o su copia exacta en el demo).
 * Devuelve la causa aunque el dato este al dia: 'sin_permiso_siempre' con datos
 * frescos es un aviso preventivo; la pantalla decide cuanto resaltarlo.
 */
export function diagnosticoCelular(e: {
    informado: boolean;                     // el celular alguna vez mando `estado`
    permiso: PermisoUbicacion | null;
    ubicacionPrendida: boolean | null;
    gpsCorriendo: boolean | null;
    datoHaceSeg: number | null;             // ultimo punto o latido
    puntoHaceSeg: number | null;            // ultimo punto GPS
    latidoHaceSeg: number | null;           // ultimo latido
    seMovioSinPuntos?: boolean;             // el latido esta a mas de 150 m del ultimo punto
}): DiagnosticoCelular {
    const abrir = 'Pedile que abra la app R14 y toque «Preparar el celular».';
    if (!e.informado) {
        return e.datoHaceSeg != null && e.datoHaceSeg <= ATRASADO_SEG
            ? { causa: 'sin_informar', detalle: 'Este celular todavía no informa su estado (falta actualizar la app).', accion: null }
            : { causa: 'no_responde', detalle: 'El celular no responde: puede estar apagado, sin datos o con la app cerrada.', accion: 'Llamalo y pedile que abra la app R14.' };
    }
    if (e.permiso === 'no') return { causa: 'sin_permiso', detalle: 'La app no tiene permiso de ubicación.', accion: abrir };
    if (e.ubicacionPrendida === false) return { causa: 'ubicacion_apagada', detalle: 'Tiene apagada la ubicación del celular.', accion: 'Pedile que prenda la ubicación (GPS) del celular.' };
    if (e.permiso === 'en_uso') return { causa: 'sin_permiso_siempre', detalle: 'Le falta el permiso «Permitir todo el tiempo»: el GPS se corta cuando guarda el celular.', accion: abrir };
    if (e.datoHaceSeg == null || e.datoHaceSeg > ATRASADO_SEG) {
        return { causa: 'no_responde', detalle: 'El celular no responde: puede estar apagado, sin datos o con la app cerrada.', accion: 'Llamalo y pedile que abra la app R14.' };
    }
    const lateSinPuntos = e.latidoHaceSeg != null && e.latidoHaceSeg <= ATRASADO_SEG
        && (e.puntoHaceSeg == null || e.puntoHaceSeg > ATRASADO_SEG);
    if (lateSinPuntos && (e.gpsCorriendo === false || e.seMovioSinPuntos)) {
        return { causa: 'gps_cortado', detalle: 'El celular está prendido, pero el GPS de la app se cortó.', accion: 'Pedile que abra la app R14: se repara sola.' };
    }
    return { causa: 'ok', detalle: 'El celular reporta bien.', accion: null };
}

/** Lo que la Torre muestra del celular de cada reparto. Va en `UnidadTorre.salud`. */
export interface SaludCelularTorre extends DiagnosticoCelular {
    frescura: Frescura;
    texto: string;                  // corto: "Al día" | "Detenido · al día" | "Atrasado 3 min" | "Sin datos hace 7 min"
    datoHaceSeg: number | null;     // lo mas nuevo entre punto y latido
    puntoHaceSeg: number | null;
    latidoHaceSeg: number | null;
    late: boolean;                  // este celular manda latidos
    informado: boolean;
    permiso: PermisoUbicacion | null;
    ubicacionPrendida: boolean | null;
    gpsCorriendo: boolean | null;
    enPantalla: boolean | null;
    appVersion: string | null;
    bateria: number | null; cargando: boolean | null;
}

/** La ficha de la Torre con lo nuevo. torreEnVivo.ts debe hacer que UnidadTorre lo cumpla. */
export type UnidadTorreR1 = UnidadTorre & { salud: SaludCelularTorre };
export type RespuestaTorreR1 = Omit<RespuestaTorre, 'repartos'> & {
    repartos: UnidadTorreR1[];
    frescura: { al_dia: number; atrasado: number; sin_datos: number; pctAlDia: number | null }; // solo repartos en viaje
};
/** Lo que entrega registrarRutasTorre() para que otros modulos lean la Torre ya armada (con su guardado de 2 s). */
export type LeerTorre = () => Promise<RespuestaTorreR1>;

// ═══════════════════════ 3. Alertas en vivo ═══════════════════════

export type PrioridadAlerta = 'alta' | 'media' | 'baja';
export type TipoAlerta = 'sin_datos' | 'detenido_fuera_de_parada';

export interface AlertaTorre {
    id: string;                     // tipo + ':' + driverId. Una por chofer y tipo.
    tipo: TipoAlerta;
    prioridad: PrioridadAlerta;     // sin_datos = alta; detenido_fuera_de_parada = baja
    driverId: string; reparto: string; chofer: string; usuarioApp: string;
    titulo: string;                 // "R8 · sin datos hace 7 min"
    detalle: string;                // la causa en palabras
    accion: string | null;          // que hacer: toda alerta pide una accion
    desde: string;                  // ISO: cuando empezo
    minutos: number;
    causa: CausaCelular | null;
    reinicioPedido: boolean;        // el servidor ya le mando la orden de reiniciar el GPS
}
/** GET /api/v1/torre/alertas y socket sala 'torre3d' (la que pide sesion de oficina), evento 'torre:alertas'.
 *  Alta primero; dentro, la mas vieja primero. Un GPS cortado con el celular vivo sale como 'sin_datos'. */
export interface RespuestaAlertas { servidorAhora: string; alertas: AlertaTorre[] }
export const EVENTO_ALERTAS = 'torre:alertas';

/** AppSettings clave 'gps_avisos'. Todo lo que sale de la Torre arranca APAGADO. */
export interface ConfigAvisosGps {
    alertas: boolean;               // lista de alertas en la Torre. Por defecto true.
    autoReinicio: boolean;          // mandar sola la orden de reiniciar el GPS. Por defecto false.
    mail: boolean;                  // mail diario "Celulares del dia". Por defecto false.
    excel: boolean;                 // Excel semanal a SharePoint. Por defecto false.
    minutosAlerta: number;          // 5
    minutosDetenido: number;        // 15
    umbralDiario: number;           // 90 (% minimo de GPS andando)
    hora: string;                   // '15:00'
    destinatarios: string[];        // vacio = los del mail de viajes sin cerrar (mail_avisos)
}
export const AVISOS_GPS_POR_DEFECTO: ConfigAvisosGps = {
    alertas: true, autoReinicio: false, mail: false, excel: false,
    minutosAlerta: 5, minutosDetenido: 15, umbralDiario: 90, hora: '15:00', destinatarios: [],
};

// ═══════════════════════ 4. Vista dedicada de un reparto ═══════════════════════

/** [lat, lng, hora en milisegundos, km/h o null] */
export type PuntoRecorrido = [number, number, number, number | null];

export interface TramoRecorrido {
    tipo: 'gps' | 'hueco';          // 'hueco' = se movio mas de 150 m sin mandar puntos (se dibuja punteado y gris)
    desde: string; hasta: string;   // ISO
    puntos: PuntoRecorrido[];       // 'gps': todos (raleados). 'hueco': solo los dos extremos.
    minutos?: number;               // solo 'hueco'
    metros?: number;                // solo 'hueco': linea recta entre los extremos
    texto?: string;                 // solo 'hueco': "Sin GPS 12 min (3,4 km)"
}

export interface ParadaReparto {
    id: number; routeId: number;
    orden: number; ordenPlan: number;                   // real contra planificado
    nombre: string; direccion: string | null;
    lat: number | null; lng: number | null;
    estado: EstadoParada;
    llegada: string | null; salida: string | null;      // ISO
    minutosEnParada: number | null;
    esDeposito: boolean; ruta: string | null; unidad: string | null;
    marcadaLejos: boolean;
    etaMin: number | null; etaHora: string | null;      // solo pendientes y solo si el dia es hoy ('HH:MM')
}

export interface EventoReparto {
    t: string;                      // ISO
    tipo: 'inicio' | 'llegada' | 'entrega' | 'no_entrega' | 'pospuesta'
        | 'corte_gps' | 'vuelve_gps' | 'detenido' | 'fin' | 'cambio_oficina';
    texto: string;                  // frase lista: "Entregó en EP 12"
    paradaId: number | null;
}

/** GET /api/v1/torre/reparto/:driverId?fecha=AAAA-MM-DD (sin fecha = hoy). Con sesion de oficina. */
export interface RespuestaReparto {
    version: 1;
    servidorAhora: string; dia: string; esHoy: boolean;
    driverId: string; reparto: string; chofer: string; usuarioApp: string;
    vehiculo: string | null; unidad: string | null;
    estado: EstadoUnidad;
    enVivo: UnidadTorreR1 | null;   // la misma ficha de la Torre general; null si el dia no es hoy
    viajes: { routeId: number; tripId: number | null; reparto: string; estado: string;
              inicio: string | null; fin: string | null; hechas: number; total: number }[];
    recorrido: TramoRecorrido[];    // en orden de hora
    paradas: ParadaReparto[];       // en orden real, con el deposito al final
    eventos: EventoReparto[];       // en orden de hora
    resumen: {
        km: number | null;
        minEnViaje: number; minAndando: number; minDetenido: number; minSinGps: number;
        pctConGps: number | null;   // de lo andado, cuanto tuvo GPS
        puntos: number; cortes: number;
        paradasHechas: number; paradasTotal: number;
        velocidadMaxKmh: number | null;
    };
    deposito: { lat: number; lng: number; radioM: number };
}

// ═══════════════════════ 5. Calidad del GPS por celular y dia ═══════════════════════

export interface CalidadDia {
    dia: string;                    // 'AAAA-MM-DD'
    pctConGps: number | null;       // de lo andado, cuanto tuvo GPS
    minAndando: number; minSinGps: number; cortes: number; puntos: number;
    causaPrincipal: string | null;  // frase
    cerrado: boolean;               // false = el dia sigue en curso
}
export type NivelCalidad = 'bien' | 'regular' | 'mal' | 'sin_datos';   // bien >= umbral; regular >= 70; mal < 70

export interface CalidadCelular {
    driverId: string; usuarioApp: string; chofer: string; reparto: string | null;
    deviceId: string | null; appVersion: string | null;
    ahora: SaludCelularTorre | null;    // null si hoy no tiene viaje
    hoy: CalidadDia | null;
    ult7: { pctConGps: number | null; dias: number; minSinGps: number };
    dias: CalidadDia[];                 // del mas nuevo al mas viejo
    nivel: NivelCalidad;                // sobre los ultimos 7 dias con reparto
}
/** GET /api/v1/torre/calidad-gps?desde=&hasta= (por defecto, los ultimos 7 dias). Peores primero.
 *  GET /api/v1/torre/calidad-gps.xlsx con los mismos parametros baja el Excel. */
export interface RespuestaCalidad {
    servidorAhora: string; desde: string; hasta: string; umbralPct: number;
    celulares: CalidadCelular[];
}
