/* ============================================================================
 * ASISTENTE IA DE VIAJES: EL PUENTE A LOS ENDPOINTS QUE YA EXISTEN
 * ============================================================================
 * Llama por HTTP a los endpoints de src/index.ts como si fuera la consola,
 * para reusar la logica que ya esta probada en vez de copiarla.
 *
 *  - Base por defecto 'http://127.0.0.1:' + (process.env.PORT || 3002): el
 *    mismo servidor. Para pruebas se puede pasar 'https://r14trafico.com';
 *    con un servidor que no es este, el puente SOLO lee (GET).
 *  - /api/admin/*: agrega la clave de servicio (key en el query para GET, en
 *    el cuerpo para POST).
 *  - /api/v1/*: manda el token de la persona (Authorization: Bearer) si hay,
 *    y ademas la clave (algunas la aceptan: export, presupuesto, horas,
 *    control de tesoreria, OTIF).
 *  - Siempre manda quien pidio (X-Actor-Name: "<nombre> (asistente IA)" y
 *    X-Actor-Id): asi la Auditoria dice quien fue.
 *  - Y la marca X-R14-Asistente: 1. Con eso (y llegando por 127.0.0.1) el
 *    limite general de 200 pedidos por minuto no lo frena: si no, todos los
 *    usuarios del asistente compartian un solo cupo (el de 127.0.0.1).
 *  - Corta con un error claro, en castellano, si el sistema responde con
 *    status >= 400, si tarda de mas o si no hay red. La clave nunca aparece
 *    en los mensajes.
 *
 * LISTA BLANCA (RUTAS_PERMITIDAS, mas abajo): el asistente solo puede usar
 * las rutas que estan anotadas ahi, cada una con para que sirve. Todo lo de
 * cuentas, contraseñas, sueldos, mails, configuracion (GPS, Mapbox),
 * migraciones, limpiezas y renombres masivos queda afuera SIEMPRE, aunque la
 * persona se lo pida.
 *
 * SOLO LECTURA POR DEFECTO: un puente creado sin `permitirEscritura: true`
 * no deja guardar nada. Las rutas que cambian datos solo se pueden llamar
 * simulando ({ dryRun: true }, o sin { aplicar: true } segun la ruta). Las
 * herramientas reciben este puente. El que aplica una propuesta (aplicar.ts,
 * cuando la persona toca "Aplicar") tiene que crear el suyo con
 * `permitirEscritura: true`.
 * ========================================================================= */

import type { PuenteAdmin, UsuarioAsistente } from './tipos';

/** La clave de servicio de los /api/admin (la misma que usan los scripts). */
const CLAVE_POR_DEFECTO = 'r14-basestop-2026';
/** Lo que se espera a que el sistema conteste. */
const TIMEOUT_POR_DEFECTO_MS = 60000;
/** Las rutas que arman mucho (auditoria del mes, el Excel) tienen por lo menos esto. */
const TIMEOUT_RUTA_LENTA_MS = 180000;
/** Lo que se le agrega al nombre de la persona en la Auditoria. */
const SUFIJO_ACTOR = ' (asistente IA)';

// ───────────────────────────── la lista blanca ─────────────────────────────

export type MetodoPuente = 'GET' | 'POST';

/** Una ruta que el asistente puede usar. */
export interface RutaPermitida {
    metodo: MetodoPuente;
    /** Como esta escrita en src/index.ts. ':id' vale solo un numero. */
    ruta: string;
    /** 'lectura' = no cambia nada. 'escritura' = cambia datos si no se pide simular. */
    tipo: 'lectura' | 'escritura';
    /** Solo para escritura: como se le pide que NO guarde.
     *  'dryRun'   -> con { dryRun: true } solo muestra lo que haria
     *  'aplicar'  -> sin { aplicar: true } solo muestra lo que haria
     *  'no-tiene' -> guarda siempre: solo se usa desde "Aplicar" */
    simulacion?: 'dryRun' | 'aplicar' | 'no-tiene';
    /** El asistente la usa solo para ver que haria; nunca para guardar. */
    soloSimular?: boolean;
    /** /api/v1 que solo anda con la sesion de la persona (no acepta la clave). */
    pideSesion?: boolean;
    /** Arma mucho: se le da mas tiempo para contestar. */
    lenta?: boolean;
    /** Que hace y para que la usa el asistente (el comentario de cada ruta). */
    para: string;
    /** Control extra con los datos del pedido (query o cuerpo). Devuelve el
     *  motivo si no se puede, o null si esta bien. `guarda` dice si el pedido
     *  va a cambiar datos de verdad. */
    revisar?: (datos: Record<string, any>, guarda: boolean) => string | null;
}

// Controles extra que usan varias rutas.

const ES_FECHA = /^\d{4}-\d{2}-\d{2}$/;

/** El historial de cambios: solo el de viajes y lo que cuelga de ellos. */
const ENTIDADES_PERMITIDAS = ['trip', 'route', 'stop', 'tripstop', 'client', 'provider'];
function soloHistorialDeViajes(d: Record<string, any>): string | null {
    const e = String(d.entity == null ? '' : d.entity).trim().toLowerCase();
    if (!e) return 'Pedi el historial de algo puntual: entity=trip, route, stop, client o provider';
    if (ENTIDADES_PERMITIDAS.indexOf(e) < 0) {
        return 'El historial de "' + e + '" no lo lee el asistente (solo viajes, recorridos, paradas, establecimientos y proveedores)';
    }
    return null;
}

/** Lista de numeros (viajes, recorridos) que no este vacia. */
function listaDeNumeros(v: any): number[] {
    return Array.isArray(v) ? v.map(Number).filter((n: number) => Number.isInteger(n) && n > 0) : [];
}

/** Las rutas del sistema que el asistente puede usar. El orden no importa.
 *  Si una ruta no esta aca, el puente no la llama. */
export const RUTAS_PERMITIDAS: ReadonlyArray<RutaPermitida> = [
    // ── /api/admin: lecturas (GET) ─────────────────────────────────────────
    { metodo: 'GET', ruta: '/api/admin/auditoria-mes', tipo: 'lectura', lenta: true,
      para: 'Auditoria de un mes: todos los controles (tarifa, duplicados, horas, paradas...) con sus hallazgos. ?mes=AAAA-MM&solo=Tarifa,Duplicados' },
    { metodo: 'GET', ruta: '/api/admin/panel-coherencia', tipo: 'lectura', lenta: true,
      para: 'Si cierran los numeros del panel de un mes: viajes y plata por unidad de negocio. ?month=septiembre&year=2026' },
    { metodo: 'GET', ruta: '/api/admin/paradas-de-viajes', tipo: 'lectura',
      para: 'Las paradas de unos viajes con sus horarios. ?ids=1,2,3' },
    { metodo: 'GET', ruta: '/api/admin/auditoria', tipo: 'lectura', revisar: soloHistorialDeViajes,
      para: 'Historial de cambios en crudo, solo de viajes, recorridos, paradas, establecimientos y proveedores. ?entity=trip&ids=9434&hours=720' },
    { metodo: 'GET', ruta: '/api/admin/recent-trip-changes', tipo: 'lectura',
      para: 'Ultimos cambios de viajes y como estan sus recorridos. ?hours=6 (hasta 72)' },
    { metodo: 'GET', ruta: '/api/admin/gps-del-dia', tipo: 'lectura',
      para: 'Por donde anduvo el celular de un usuario de la app en un dia, este o no en un viaje. ?fecha=AAAA-MM-DD&usuario=R16&cada=60' },
    { metodo: 'GET', ruta: '/api/admin/gps-huerfano', tipo: 'lectura',
      para: 'Puntos GPS de un dia cuyo recorrido ya no existe (el viaje se borro). ?fecha=AAAA-MM-DD' },
    { metodo: 'GET', ruta: '/api/admin/clients-dump', tipo: 'lectura',
      para: 'Establecimientos con direccion, localidad, partido, coordenadas y unidades. ?q=texto' },
    { metodo: 'GET', ruta: '/api/admin/zonas', tipo: 'lectura',
      para: 'Cuantos viajes hay con cada zona escrita, para ver las mal tipeadas' },
    { metodo: 'GET', ruta: '/api/admin/trip-people', tipo: 'lectura',
      para: 'Nombres de choferes y auxiliares tal cual figuran en los viajes de un mes. ?month=9&year=2026' },
    { metodo: 'GET', ruta: '/api/admin/personal', tipo: 'lectura',
      para: 'Fichas de choferes y auxiliares: contrato, forma de pago y proveedor (sin cuentas ni claves)' },
    { metodo: 'GET', ruta: '/api/admin/buscar-chofer', tipo: 'lectura',
      para: 'A que ficha corresponde un nombre de chofer y que viajes suyos tienen el recorrido en otra cuenta. ?nombre=FULANO' },
    { metodo: 'GET', ruta: '/api/admin/fichas-sin-identificar', tipo: 'lectura',
      para: 'Personas a las que les falta si son propias o tercerizadas (choferes) o fijo o jornal (auxiliares)' },
    { metodo: 'GET', ruta: '/api/admin/mapa-choferes', tipo: 'lectura',
      para: 'Chofer -> contrato y proveedor segun su ficha (de ahi sale la sugerencia de Tercerizado)' },
    { metodo: 'GET', ruta: '/api/admin/chofer-proveedor', tipo: 'lectura',
      para: 'Que proveedor tiene cargado cada chofer en los viajes de un rango. ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD' },
    { metodo: 'GET', ruta: '/api/admin/proveedores-en-viajes', tipo: 'lectura',
      para: 'Nombres de proveedor como estan escritos en los viajes, agrupados (para ver los repetidos). ?desde=&hasta=' },

    // ── /api/admin: lecturas que van por POST (no cambian nada) ────────────
    { metodo: 'POST', ruta: '/api/admin/rastro-de-parada', tipo: 'lectura',
      para: 'Cuando paso de verdad el GPS por una parada, visita por visita. { nombres: ["J. LUCECITAS"] }' },
    { metodo: 'POST', ruta: '/api/admin/quien-visita', tipo: 'lectura',
      para: 'Que repartos visitaron de verdad unas paradas. { paradas: ["NOMBRE"], desde?, hasta? }' },
    { metodo: 'POST', ruta: '/api/admin/paradas-sin-unidad', tipo: 'lectura',
      para: 'Viajes de varias unidades de negocio con paradas que no dicen de cual son. { desde?, hasta?, soloLibre? }' },
    { metodo: 'POST', ruta: '/api/admin/driver-diagnostics', tipo: 'lectura',
      para: 'Por que un chofer no reporta GPS: puntos del dia, ultimo punto, celulares vistos. { date? }' },
    { metodo: 'POST', ruta: '/api/admin/viajes-sin-cerrar', tipo: 'lectura',
      revisar: (d) => (d.enviar || d.to) ? 'Desde el asistente no se manda el mail de viajes sin cerrar: solo se lee la lista' : null,
      para: 'Viajes de hoy que siguen sin cerrar (sin mandar el mail). {}' },
    { metodo: 'POST', ruta: '/api/admin/viajes-duplicados', tipo: 'lectura',
      revisar: (d) => d.borrar ? 'Los repetidos no se borran desde aca: se propone borrar esos numeros de viaje (borrar-viajes con ids)' : null,
      para: 'Viajes repetidos en un rango: mismo dia, reparto, chofer y vuelta. Solo informa. { desde, hasta }' },

    // ── /api/admin: solo para simular (el asistente nunca los aplica) ──────
    { metodo: 'POST', ruta: '/api/admin/aplicar-tarifas', tipo: 'escritura', simulacion: 'aplicar', soloSimular: true,
      para: 'Que valor les tocaria a los tercerizados de un mes segun la tabla de Tarifas: sirve para ver diferencias. { mes: "2026-11", pisar? }' },
    { metodo: 'POST', ruta: '/api/admin/tarifas-desde-viajes', tipo: 'escritura', simulacion: 'aplicar', soloSimular: true,
      para: 'La tarifa que mas se repite por proveedor y mes en los viajes, para comparar con la tabla de Tarifas. {}' },

    // ── /api/admin: cambios a viajes y paradas (se aplican con "Aplicar") ──
    { metodo: 'POST', ruta: '/api/admin/viajes-guardar', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Crear viajes o corregir valor, paga aparte, observaciones, notas, estado, contrato, proveedor, chofer, rutas y unidad; despues recalcula la tarifa del dia. { crear?: [...], editar?: [{ id, ... }], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/set-viajes', tipo: 'escritura', simulacion: 'aplicar',
      para: 'Contrato, proveedor, reparto, unidad, o valor si esta en cero, de viajes puntuales. { ids, contractType?, provider?, reparto?, businessUnit?, valorSiEstaEnCero?, aplicar }' },
    { metodo: 'POST', ruta: '/api/admin/tarifa-del-dia', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Tilda o destilda "Paga aparte" y recalcula la tarifa del dia de un chofer en un dia. { pagaAparte?: { "10136": true }, dias: [{ chofer, fecha }], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/create-trip-from-template', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Crea un viaje con las paradas de una ruta predefinida (R1, R7...). { reparto, mobileUser, date?, vehicleType?, zone?, contractType?, businessUnit?, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/borrar-viajes', tipo: 'escritura', simulacion: 'aplicar',
      revisar: (d) => {
          if (d.desde || d.hasta) return 'Los viajes se borran por numero, nunca por rango de fechas';
          const ids = listaDeNumeros(d.ids);
          if (!ids.length) return 'Falta la lista de numeros de viaje a borrar (ids)';
          if (ids.length > 50) return 'Se pueden borrar hasta 50 viajes por vez';
          if (d.dejarRutas === true) return 'Al borrar un viaje se borra tambien su recorrido: no se deja colgado';
          return null;
      },
      para: 'Borra viajes puntuales por numero, con su recorrido y paradas (antes guarda una copia completa). { ids, aplicar }' },
    { metodo: 'POST', ruta: '/api/admin/restaurar-viajes', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Vuelve a crear viajes borrados con su mismo numero, recorrido, paradas y GPS. { viajes: [{ trip, route, stops }], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/fusionar-viajes', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Junta en uno dos viajes que eran el mismo. { principal, secundario, marcarEntregadas?, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/mover-paradas', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Pasa paradas de un viaje a otro con sus marcas, fotos y firmas. { desde, hacia, stopIds, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/borrar-paradas', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Saca paradas de un viaje. { tripId, stopIds, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/insertar-parada-en-viajes', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Agrega un establecimiento como parada a los viajes de un reparto en unas fechas (no toca viajes ya arrancados). { ruta, desde, hasta, clienteId, despuesDe?, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/set-horarios', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Corrige las horas de salida y vuelta de viajes (y de su recorrido). { cambios: [...], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/paradas-set-horarios', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Corrige llegada y salida de las paradas de un viaje, controlando que no queden horas imposibles. { id, horarios: [{ sec, llegada, salida }], modo?, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/estimar-horas-paradas', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Pone hora a las paradas de viajes cerrados sin marcar (del GPS, o repartida en la duracion). { ids, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/corregir-salidas', tipo: 'escritura', simulacion: 'dryRun',
      para: 'La salida real del deposito (por GPS) de viajes que tomaron como salida la hora de la primera parada. { ids, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/reasignar-gps', tipo: 'escritura', simulacion: 'dryRun',
      revisar: (d, guarda) => guarda && !listaDeNumeros(d.rutas).length
          ? 'Para pasar puntos GPS de verdad hay que decir que recorridos los reciben (rutas): sin eso se tocaria el dia entero'
          : null,
      para: 'Pasa a cada viaje los puntos GPS de su chofer que quedaron guardados con otro viaje. { desde, hasta, rutas: [routeId], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/normalizar-viajes', tipo: 'escritura', simulacion: 'dryRun',
      revisar: (d, guarda) => guarda && !listaDeNumeros(d.ids).length
          ? 'Para normalizar de verdad hay que decir que viajes (ids), no un mes entero'
          : null,
      para: 'Ordena las paradas y recalcula la ventana de viajes ya cerrados. { ids, mantenerVentana?, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/cerrar-viajes-colgados', tipo: 'escritura', simulacion: 'dryRun',
      revisar: (d, guarda) => guarda && !(ES_FECHA.test(String(d.desde || '')) && ES_FECHA.test(String(d.hasta || '')))
          ? 'Para cerrar viajes colgados de verdad hay que decir desde y hasta (AAAA-MM-DD)'
          : null,
      para: 'Cierra viajes que quedaron abiertos aunque su recorrido ya termino. { desde, hasta, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/paradas-set-unidad', tipo: 'escritura', simulacion: 'dryRun',
      para: 'De que unidad de negocio es cada parada (tiene que ser una de las del viaje). { items: [{ tripId, parada, unidad }], dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/aplicar-unidades-plantilla', tipo: 'escritura', simulacion: 'dryRun',
      para: 'Pone en viajes ya cargados la unidad que la ruta predefinida le da a cada parada. { ids, dryRun }' },
    { metodo: 'POST', ruta: '/api/admin/unidades-de-paradas', tipo: 'escritura', simulacion: 'no-tiene',
      para: 'Cambia la unidad de negocio de paradas de un viaje (no tiene simulacion). { tripId, cambios: [{ stopId, unidad }] }' },
    { metodo: 'POST', ruta: '/api/admin/fix-trip-assignment', tipo: 'escritura', simulacion: 'no-tiene',
      para: 'Vuelve a poner el usuario de la app de un viaje y le devuelve el recorrido a ese celular (no tiene simulacion). { tripId, mobileUser, status? }' },

    // ── /api/v1: lecturas ───────────────────────────────────────────────────
    { metodo: 'GET', ruta: '/api/v1/trips', tipo: 'lectura', pideSesion: true, lenta: true,
      para: 'La lista de viajes de la pantalla. ?month=&year=&driver=&status=&contractType=&id=' },
    { metodo: 'GET', ruta: '/api/v1/trips/:id/tramos', tipo: 'lectura', pideSesion: true,
      para: 'Los tramos de un viaje (cuando se corto en partes)' },
    { metodo: 'GET', ruta: '/api/v1/trips/:id/delivery-stops', tipo: 'lectura', pideSesion: true,
      para: 'Las paradas de entrega de un viaje con su estado y horarios' },
    { metodo: 'GET', ruta: '/api/v1/trips/:id/monitoring', tipo: 'lectura', pideSesion: true,
      para: 'El seguimiento de un viaje' },
    { metodo: 'GET', ruta: '/api/v1/trips/:id/stops', tipo: 'lectura', pideSesion: true,
      para: 'Las paradas cargadas a mano en un viaje (modelo viejo)' },
    { metodo: 'GET', ruta: '/api/v1/routes/:id', tipo: 'lectura', pideSesion: true,
      para: 'Un recorrido con sus paradas' },
    { metodo: 'GET', ruta: '/api/v1/routes/:id/live-summary', tipo: 'lectura', pideSesion: true,
      para: 'El resumen en vivo de un recorrido' },
    { metodo: 'GET', ruta: '/api/v1/history/routes/:id', tipo: 'lectura',
      para: 'Un recorrido terminado con sus paradas, horarios y GPS (resumir: nunca pasar el GPS crudo)' },
    { metodo: 'GET', ruta: '/api/v1/history/completed-routes', tipo: 'lectura',
      para: 'Recorridos terminados en un rango. ?from=&to=&driver=&reparto=' },
    { metodo: 'GET', ruta: '/api/v1/tracking/history', tipo: 'lectura',
      para: 'Los puntos GPS de un recorrido en las ultimas horas (hasta 72). ?routeId=&hours=&limit=' },
    { metodo: 'GET', ruta: '/api/v1/route-templates', tipo: 'lectura',
      para: 'Las rutas predefinidas (R1, R7...) con sus paradas' },
    { metodo: 'GET', ruta: '/api/v1/route-templates/resolve-for-trip', tipo: 'lectura',
      para: 'Que ruta predefinida le corresponde a un viaje' },
    { metodo: 'GET', ruta: '/api/v1/repartos', tipo: 'lectura',
      para: 'La lista de repartos' },
    { metodo: 'GET', ruta: '/api/v1/clients', tipo: 'lectura', pideSesion: true, lenta: true,
      para: 'Los establecimientos (solo leer)' },
    { metodo: 'GET', ruta: '/api/v1/providers', tipo: 'lectura',
      para: 'Los proveedores (solo leer)' },
    { metodo: 'GET', ruta: '/api/v1/tarifas', tipo: 'lectura', pideSesion: true,
      para: 'La tabla de Tarifas por proveedor y mes' },
    { metodo: 'GET', ruta: '/api/v1/pagos/control-tesoreria', tipo: 'lectura', lenta: true,
      para: 'Control de pagos contra la planilla de Tesoreria. ?desde=AAAA-MM-DD&hasta=AAAA-MM-DD&refrescar=1' },
    { metodo: 'GET', ruta: '/api/v1/presupuesto', tipo: 'lectura', lenta: true,
      para: 'Conteo de viajes completados por unidad de negocio y mes. ?anio=2026' },
    { metodo: 'GET', ruta: '/api/v1/horas-personas', tipo: 'lectura', lenta: true,
      para: 'Horas trabajadas por chofer propio y auxiliar en un mes (la hoja "Horas por persona" del Excel). ?month=noviembre&year=2026' },
    { metodo: 'GET', ruta: '/api/v1/kpi/otif', tipo: 'lectura', lenta: true,
      para: 'Entregas a tiempo y completas de un mes o del anio. ?month=octubre&year=2026&detalle=1' },
    { metodo: 'GET', ruta: '/api/v1/dashboard/metricas', tipo: 'lectura', lenta: true,
      para: 'Las metricas del tablero' },
    { metodo: 'GET', ruta: '/api/v1/panel-choferes', tipo: 'lectura', pideSesion: true,
      para: 'El panel de choferes' },
    { metodo: 'GET', ruta: '/api/v1/costs/month-hours', tipo: 'lectura',
      para: 'Horas de los viajes propios de un mes (las que usa el Motor de Costos). ?month=noviembre&year=2026' },
    { metodo: 'GET', ruta: '/api/v1/historial', tipo: 'lectura',
      para: 'Cambios de menu, cupos y datos de los establecimientos' },
    { metodo: 'GET', ruta: '/api/v1/audit', tipo: 'lectura', pideSesion: true, revisar: soloHistorialDeViajes,
      para: 'Historial de cambios de la pantalla Auditoria, solo de viajes, recorridos, paradas, establecimientos y proveedores. ?entity=trip&from=&to=&user=' },
    { metodo: 'GET', ruta: '/api/v1/catalogos/uso', tipo: 'lectura', pideSesion: true,
      para: 'Los valores de los desplegables (unidades, tipos de vehiculo...) y cuanto se usa cada uno' },

    // ── /api/v1: el Excel (es POST pero solo arma el archivo) ───────────────
    { metodo: 'POST', ruta: '/api/v1/trips/export-xlsx', tipo: 'lectura', lenta: true,
      para: 'El Excel exportable de unos viajes, con sus hojas. Se pide con postArchivo. { ids, titulo? }' },
];

/** Pedazos de ruta que el asistente no usa NUNCA, aunque alguien los agregue
 *  a la lista por error: cuentas, claves, sueldos, mails, configuracion,
 *  migraciones, limpiezas y arreglos masivos. Se mira antes que la lista. */
const PROHIBIDAS: ReadonlyArray<string> = [
    'user', 'usuario', 'cuenta', 'password', 'contrasen', 'login', 'logout', 'auth', 'token',
    'salar', 'sueldo', 'mail', 'gps-config', 'mapbox', 'settings', 'migra', 'cleanup',
    'create-admin', 'dar-de-baja', '/baja', '/alta', '/block', 'renombrar', 'reset', 'sync',
    'backfill', 'dedupe', 'geocode', 'sharepoint', 'reporte-torre', 'catalogo-guardar',
    'catalogos/guardar', 'catalogos/reemplazar', 'merge-clients', 'bulk', 'ralear-gps',
    'borrar-ubicaciones', 'maintenance', 'costs-', 'crates', 'cajones',
];

// ─────────────────────────── revisar un pedido ───────────────────────────

/** Por que fallo un pedido (para que el que llama pueda decidir que hacer). */
export type MotivoDeError = 'bloqueada' | 'sin-sesion' | 'solo-lectura' | 'http' | 'timeout' | 'cancelado' | 'sin-red';

/** Error del puente. El mensaje ya esta listo para mostrar (sin la clave). */
export class ErrorDelSistema extends Error {
    motivo: MotivoDeError;
    /** status HTTP, si el sistema llego a contestar */
    status: number | null;
    /** la ruta sin query (nunca lleva la clave) */
    ruta: string;
    /** lo que contesto el sistema (JSON o texto), si contesto */
    respuesta: any;
    constructor(mensaje: string, motivo: MotivoDeError, ruta: string, status: number | null = null, respuesta: any = null) {
        super(mensaje);
        // target es2016: sin esto, instanceof ErrorDelSistema no anda
        Object.setPrototypeOf(this, ErrorDelSistema.prototype);
        this.name = 'ErrorDelSistema';
        this.motivo = motivo;
        this.ruta = ruta;
        this.status = status;
        this.respuesta = respuesta;
    }
}

/** ¿La ruta escrita coincide con el patron de la lista? ':id' = un numero. */
function coincide(patron: string, camino: string): boolean {
    const a = patron.split('/');
    const b = camino.split('/');
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].charAt(0) === ':') {
            if (!/^\d{1,9}$/.test(b[i])) return false;
        } else if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

/** La regla de la lista blanca para ese metodo y esa ruta (sin query), o null. */
export function rutaPermitida(metodo: MetodoPuente, camino: string): RutaPermitida | null {
    for (const r of RUTAS_PERMITIDAS) {
        if (r.metodo === metodo && coincide(r.ruta, camino)) return r;
    }
    return null;
}

/** Separa '/api/admin/x?a=1' en el camino y lo que viene despues del '?'.
 *  Tira error si el camino tiene algo raro (mayusculas, puntos, '%', '//'). */
function separarRuta(ruta: string, metodo: MetodoPuente): { camino: string; consulta: Record<string, string> } {
    const texto = String(ruta == null ? '' : ruta).trim();
    const corte = texto.indexOf('?');
    const camino = corte >= 0 ? texto.slice(0, corte) : texto;
    const resto = corte >= 0 ? texto.slice(corte + 1) : '';
    const mostrar = camino.slice(0, 120);
    if (!/^\/api\/(admin|v1)\/[a-z0-9][a-z0-9\-\/]*$/.test(camino) || camino.indexOf('//') >= 0 || camino.charAt(camino.length - 1) === '/') {
        throw new ErrorDelSistema(
            'El asistente solo puede usar rutas del sistema que empiecen con /api/admin/ o /api/v1/, escritas tal cual: "' + mostrar + '" no sirve',
            'bloqueada', mostrar);
    }
    const consulta: Record<string, string> = {};
    if (resto) {
        if (metodo === 'POST') {
            throw new ErrorDelSistema('En un POST los datos van en el cuerpo, no en la ruta (' + camino + ')', 'bloqueada', camino);
        }
        new URLSearchParams(resto).forEach((v, k) => { consulta[k] = v; });
    }
    return { camino, consulta };
}

/** ¿Este pedido cambia datos de verdad? (una lectura o una simulacion, no) */
function pideGuardar(regla: RutaPermitida, datos: Record<string, any>): boolean {
    if (regla.tipo === 'lectura') return false;
    if (regla.simulacion === 'dryRun') return datos.dryRun !== true;
    if (regla.simulacion === 'aplicar') return !(datos.aplicar === undefined || datos.aplicar === null || datos.aplicar === false);
    return true;   // 'no-tiene': guarda siempre
}

/** Revisa un pedido sin hacerlo: que la ruta este en la lista blanca, que no
 *  sea de las prohibidas, que se pueda guardar (si guarda) y los controles
 *  propios de la ruta. Tira ErrorDelSistema con el motivo; si esta todo bien
 *  devuelve la regla, el camino limpio y si el pedido guarda.
 *  Sirve tambien para revisar el plan de una propuesta antes de guardarla. */
export function comprobarPedido(
    metodo: MetodoPuente,
    ruta: string,
    datos?: Record<string, any> | null,
    opciones?: { permitirEscritura?: boolean },
): { regla: RutaPermitida; camino: string; guarda: boolean } {
    const { camino, consulta } = separarRuta(ruta, metodo);
    const todo: Record<string, any> = {};
    for (const k of Object.keys(consulta)) todo[k] = consulta[k];
    if (datos) for (const k of Object.keys(datos)) todo[k] = datos[k];

    for (const p of PROHIBIDAS) {
        if (camino.indexOf(p) >= 0) {
            throw new ErrorDelSistema(
                'El asistente no puede usar ' + camino + ': cuentas, contraseñas, sueldos, mails, configuracion y arreglos masivos quedan afuera siempre',
                'bloqueada', camino);
        }
    }
    const regla = rutaPermitida(metodo, camino);
    if (!regla) {
        const otro: MetodoPuente = metodo === 'GET' ? 'POST' : 'GET';
        const conOtro = rutaPermitida(otro, camino);
        throw new ErrorDelSistema(
            conOtro
                ? 'La ruta ' + camino + ' se usa con ' + otro + ', no con ' + metodo
                : 'El asistente no tiene permitido usar ' + metodo + ' ' + camino + ' (no esta en la lista de rutas permitidas)',
            'bloqueada', camino);
    }
    const guarda = pideGuardar(regla, todo);
    if (guarda && regla.soloSimular) {
        throw new ErrorDelSistema(
            camino + ' el asistente la usa solo para ver que haria: nunca para guardar',
            'solo-lectura', camino);
    }
    if (guarda && !(opciones && opciones.permitirEscritura)) {
        const como = regla.simulacion === 'dryRun' ? ' (mandar dryRun: true)'
            : regla.simulacion === 'aplicar' ? ' (sin aplicar: true)'
            : '';
        throw new ErrorDelSistema(
            regla.simulacion === 'no-tiene'
                ? camino + ' cambia datos y no tiene simulacion: solo se usa cuando la persona toca "Aplicar"'
                : camino + ' cambia datos: desde aca solo se puede simular' + como + '. El cambio se hace cuando la persona toca "Aplicar"',
            'solo-lectura', camino);
    }
    const motivo = regla.revisar ? regla.revisar(todo, guarda) : null;
    if (motivo) throw new ErrorDelSistema(motivo, 'bloqueada', camino);
    return { regla, camino, guarda };
}

/** ¿La ruta cambia datos cuando se aplica? (para revisar un plan) */
export function esRutaDeEscritura(metodo: MetodoPuente, camino: string): boolean {
    const r = rutaPermitida(metodo, camino);
    return !!r && r.tipo === 'escritura' && !r.soloSimular;
}

// ─────────────────────────────── ayudas ───────────────────────────────

/** El nombre para X-Actor-Name. Los encabezados HTTP solo aceptan letras
 *  latinas (hasta el caracter 255): la ñ y las tildes pasan, pero comillas
 *  curvas o emojis harian fallar el pedido. Esos se cambian o se sacan. */
function nombreParaEncabezado(nombre: string): string {
    let salida = '';
    const limpio = String(nombre == null ? '' : nombre).replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    for (const ch of limpio) {
        const cod = ch.charCodeAt(0);
        if (cod < 32 || cod === 127) { salida += ' '; continue; }
        if (ch.length === 1 && cod <= 255) { salida += ch; continue; }
        // Otro alfabeto: la letra sin el adorno, si queda una latina
        const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
        if (base.length === 1 && base.charCodeAt(0) <= 255) salida += base;
    }
    salida = salida.replace(/\s+/g, ' ').trim().slice(0, 60);
    return (salida || 'Sin nombre') + SUFIJO_ACTOR;
}

/** ¿La base es este mismo servidor? (los POST solo van ahi) */
function esLocal(base: string): boolean {
    try {
        const h = new URL(base).hostname.replace(/^\[|\]$/g, '');
        return h === '127.0.0.1' || h === 'localhost' || h === '::1';
    } catch {
        return false;
    }
}

/** Saca la clave de cualquier texto que se vaya a mostrar. */
function sinClave(texto: string, clave: string): string {
    return clave ? String(texto).split(clave).join('***') : String(texto);
}

/** Lo que dice el error que devolvio el sistema, en una linea. */
function detalleDelError(respuesta: any, texto: string): string {
    if (respuesta && typeof respuesta === 'object') {
        const partes: string[] = [];
        for (const k of ['error', 'mensaje', 'message', 'detalle']) {
            const v = respuesta[k];
            if (typeof v === 'string' && v.trim()) partes.push(v.trim());
        }
        if (partes.length) return partes.join(' / ').slice(0, 400);
    }
    const t = String(texto || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 300) : 'sin detalle';
}

/** Lee el cuerpo como JSON si se puede; si no, el texto (o null si vino vacio). */
function leerCuerpo(texto: string, tipo: string): any {
    if (!texto) return null;
    const pareceJson = tipo.indexOf('json') >= 0 || /^\s*[\[{]/.test(texto);
    if (pareceJson) {
        try { return JSON.parse(texto); } catch { /* queda como texto */ }
    }
    return texto;
}

// ─────────────────────────────── el puente ───────────────────────────────

export function crearPuente(op: {
    base?: string;
    actor: UsuarioAsistente;
    tokenUsuario?: string | null;
    clave?: string;
    timeoutMs?: number;
    /** true SOLO para aplicar una propuesta (la persona toco "Aplicar").
     *  Sin esto, las rutas que cambian datos solo se pueden simular. */
    permitirEscritura?: boolean;
    /** Si la consola corta el turno, se cortan tambien los pedidos en curso. */
    signal?: AbortSignal;
}): PuenteAdmin {
    const base = String(op.base || ('http://127.0.0.1:' + (process.env.PORT || 3002))).replace(/\/+$/, '');
    const clave = op.clave || CLAVE_POR_DEFECTO;
    const local = esLocal(base);
    const permitirEscritura = op.permitirEscritura === true;
    const timeoutBase = op.timeoutMs && op.timeoutMs > 0 ? op.timeoutMs : TIMEOUT_POR_DEFECTO_MS;
    const token = op.tokenUsuario ? String(op.tokenUsuario).trim() : '';

    const encabezadosBase: Record<string, string> = {
        'Accept': 'application/json',
        'X-Actor-Name': nombreParaEncabezado(op.actor && op.actor.nombre),
        // Ver src/index.ts (app.use('/api/', ...)): solo vale si llega por loopback.
        'X-R14-Asistente': '1',
    };
    if (op.actor && op.actor.id) {
        const id = String(op.actor.id).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 80);
        if (id) encabezadosBase['X-Actor-Id'] = id;
    }

    async function pedir(
        metodo: MetodoPuente,
        ruta: string,
        query: Record<string, string | number | boolean | null | undefined> | undefined,
        cuerpo: any,
        comoArchivo: boolean,
    ): Promise<any> {
        if (cuerpo !== undefined && cuerpo !== null && (typeof cuerpo !== 'object' || Array.isArray(cuerpo))) {
            throw new ErrorDelSistema('El cuerpo del pedido tiene que ser un objeto { ... }', 'bloqueada', String(ruta).split('?')[0].slice(0, 120));
        }

        // 1. Los datos del pedido, sin la clave que haya puesto el que llama
        const datos: Record<string, any> = {};
        if (metodo === 'GET' && query) {
            for (const k of Object.keys(query)) {
                const v = query[k];
                if (v !== null && v !== undefined && k !== 'key') datos[k] = v;
            }
        }
        if (metodo === 'POST' && cuerpo) {
            for (const k of Object.keys(cuerpo)) if (k !== 'key') datos[k] = cuerpo[k];
        }

        // 2. Lista blanca, solo lectura y controles de la ruta
        const { regla, camino } = comprobarPedido(metodo, ruta, datos, { permitirEscritura });
        if (metodo === 'POST' && !local) {
            throw new ErrorDelSistema(
                'Con un sistema que no es este mismo servidor el puente solo lee (GET): ' + camino + ' no se llama',
                'bloqueada', camino);
        }
        if (regla.pideSesion && !token) {
            throw new ErrorDelSistema(
                'Para leer ' + camino + ' hace falta la sesion de la persona que usa la consola, y no llego',
                'sin-sesion', camino);
        }

        // 3. Armar el pedido: la clave va siempre (en /api/v1 algunas la aceptan)
        let url = base + camino;
        const encabezados: Record<string, string> = {};
        for (const k of Object.keys(encabezadosBase)) encabezados[k] = encabezadosBase[k];
        if (comoArchivo) encabezados['Accept'] = '*/*';
        if (token && camino.indexOf('/api/v1/') === 0) encabezados['Authorization'] = 'Bearer ' + token;
        let body: string | undefined;
        if (metodo === 'GET') {
            const { consulta } = separarRuta(ruta, metodo);
            const params = new URLSearchParams();
            for (const k of Object.keys(consulta)) if (k !== 'key' && !(k in datos)) params.append(k, consulta[k]);
            for (const k of Object.keys(datos)) params.append(k, String(datos[k]));
            params.append('key', clave);
            url += '?' + params.toString();
        } else {
            const enviar: Record<string, any> = {};
            for (const k of Object.keys(datos)) enviar[k] = datos[k];
            enviar.key = clave;
            body = JSON.stringify(enviar);   // fetch lo manda en UTF-8: tildes y Ñ llegan bien
            encabezados['Content-Type'] = 'application/json; charset=utf-8';
        }

        // 4. Mandarlo, con tiempo maximo y atento a que la consola lo corte
        const espera = Math.max(timeoutBase, regla.lenta ? TIMEOUT_RUTA_LENTA_MS : 0);
        const control = new AbortController();
        let porTiempo = false;
        const reloj = setTimeout(() => { porTiempo = true; control.abort(); }, espera);
        const alCortar = () => control.abort();
        /** El error de cuando no hubo respuesta: tiempo, corte o red. */
        const errorDeRed = (e: any): ErrorDelSistema => {
            if (e instanceof ErrorDelSistema) return e;
            if (porTiempo) {
                return new ErrorDelSistema(
                    'El sistema tardó más de ' + Math.max(1, Math.round(espera / 1000)) + ' s en responder en ' + camino,
                    'timeout', camino);
            }
            if (control.signal.aborted) {
                return new ErrorDelSistema('Se cortó el pedido a ' + camino + ' (la consola lo canceló)', 'cancelado', camino);
            }
            const causa = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || '';
            return new ErrorDelSistema(
                sinClave('No pude hablar con el sistema (' + camino + ')' + (causa ? ': ' + causa : ''), clave),
                'sin-red', camino);
        };
        if (op.signal) {
            if (op.signal.aborted) {
                clearTimeout(reloj);
                throw new ErrorDelSistema('Se cortó el pedido a ' + camino + ' (la consola lo canceló)', 'cancelado', camino);
            }
            op.signal.addEventListener('abort', alCortar);
        }
        try {
            let res: Response;
            try {
                res = await fetch(url, { method: metodo, headers: encabezados, body, signal: control.signal });
            } catch (e: any) {
                throw errorDeRed(e);
            }
            let bytes: Buffer;
            try {
                bytes = Buffer.from(await res.arrayBuffer());
            } catch (e: any) {
                throw errorDeRed(e);
            }
            const tipo = String(res.headers.get('content-type') || '').toLowerCase();
            if (res.status >= 400) {
                const texto = bytes.toString('utf8');
                const respuesta = leerCuerpo(texto, tipo);
                let detalle = detalleDelError(respuesta, texto);
                if (res.status === 429) detalle += ' (hay demasiados pedidos en este minuto: esperá un poco y volvé a probar)';
                throw new ErrorDelSistema(
                    sinClave('El sistema respondió ' + res.status + ' en ' + camino + ': ' + detalle, clave),
                    'http', camino, res.status, respuesta);
            }
            if (comoArchivo) return bytes;
            return leerCuerpo(bytes.toString('utf8'), tipo);
        } finally {
            clearTimeout(reloj);
            if (op.signal) op.signal.removeEventListener('abort', alCortar);
        }
    }

    return {
        get(ruta, query) {
            return pedir('GET', ruta, query, undefined, false);
        },
        post(ruta, cuerpo) {
            return pedir('POST', ruta, undefined, cuerpo, false);
        },
        postArchivo(ruta, cuerpo) {
            return pedir('POST', ruta, undefined, cuerpo, true) as Promise<Buffer>;
        },
    };
}
