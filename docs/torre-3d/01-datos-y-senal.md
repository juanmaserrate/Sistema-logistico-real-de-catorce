# Torre de Control 3D — 01. Datos y señal

Documento de planificación. No cambia código. Lo que sigue es lo que se encontró
leyendo el sistema (con archivo:línea) y el plan de datos para la Torre nueva.

Rutas relativas a `Sistema-logistico-real-de-catorce/`. `index.ts` = `server/src/index.ts`.
`plan.html` = `server/public/planificacion.html`.

---

## 0. Lo que se decide acá (resumen)

1. **Una sola lectura para toda la pantalla:** `GET /api/v1/torre/en-vivo` (con sesión). Devuelve
   por cada celular: quién es, dónde está, qué tan buena es su señal, sus viajes de hoy, las
   paradas en orden con su estado, cuál es la actual, cuál sigue, cuántas faltan y un rastro
   corto de puntitos. Hoy eso sale de 4 endpoints con reglas distintas.
2. **La unidad del mapa es el celular = el usuario de la app** (`driverId`). El nombre que se
   muestra es el reparto del viaje que está haciendo.
3. **Módulo nuevo** `server/src/torreEnVivo.ts` (funciones puras + registro de rutas). En
   `index.ts` solo van 4 toques chicos.
4. **Un evento de socket nuevo** para la posición (`torre:posicion`, con precisión, velocidad,
   rumbo y hora) y otro para saber si la app está conectada (`torre:app`). Para las paradas se
   reusan los que ya existen (`stop:updated`, `route:updated`, `trip:updated`).
5. **Calidad de señal en 4 niveles** (Excelente / Buena / Débil / Sin señal) calculada en el
   servidor con una función pura. La clave: hoy un camión **parado** no manda puntos (la app
   solo manda si se movió 5 m) y la Torre lo pinta gris a los 30 s como si no tuviera señal.
   La regla nueva separa "detenido" de "se cortó".
6. **Nada de pegar a la calle en vivo.** El pegado actual (cada 45 s) mezcla todos los camiones
   en un solo pedido a Mapbox y mueve el camión a un punto que no es el del GPS. Se saca: la
   posición es la del GPS, filtrada por precisión. De paso deja de gastar cuota de Mapbox.
7. **La hora la pone el servidor.** Hoy "hace 3 s" se calcula con el reloj de la PC contra el
   reloj del celular. La respuesta nueva trae la antigüedad ya calculada.
8. **App (etapa aparte, opcional):** lo que más mejora es un "latido" cada 60 s cuando el camión
   está parado y un aviso de estado (GPS apagado, permiso quitado, puntos en cola). Las dos
   cosas salen por OTA. `BestForNavigation` no sirve: en Android es lo mismo que `High`.

---

## 1. Qué hay hoy

### 1.1 El camino de un punto, del celular a la pantalla

**En el celular**

| Paso | Dónde | Qué hace |
|---|---|---|
| Toma el punto | `mobile/src/screens/TrackScreen.tsx:854-864` | `Location.startLocationUpdatesAsync` con `Accuracy.High`, `timeInterval` y `distanceInterval` que dicta el servidor (hoy 2 s / 5 m), `pausesUpdatesAutomatically:false`, con servicio en primer plano (notificación "R14 · Seguimiento activo"). |
| En Android eso es | `mobile/node_modules/expo-location/android/.../LocationHelpers.kt:49-52` | `LocationRequest.Builder(intervalo).setMinUpdateIntervalMillis(intervalo).setMaxUpdateDelayMillis(intervalo).setMinUpdateDistanceMeters(distancia)`. **Con distancia 5 m, parado no entrega puntos.** |
| Config | `mobile/src/api.ts:480` (`cargarConfigGps`) | `GET /api/v1/tracking/config?driverId=&deviceId=` → `{ lotes, intervaloMs, distanciaM, autoInicio, destrabar }`. Se guarda en `r14_gps_config`. Se pide al fichar entrada, al abrir la app y al destrabar. |
| Tarea de fondo | `mobile/src/locationTask.ts:175` | Recibe `locations[]`. Si `lotes` está prendido (línea 213) los pasa TODOS a `enviarEnLotes`. Si no, camino viejo: solo el último punto a `POST /tracking/location`. |
| Arma el punto | `mobile/src/gpsLote.ts:207` (`aPuntoLote`) | `{ lat, lng, acc, spd, hdg, t (hora del GPS, ISO), r (ruta activa) }`. |
| Manda | `mobile/src/gpsLote.ts:153` (`enviarEnLotes`) | Cola en memoria (se guarda cada 10 s), **un solo envío a la vez**, lo más nuevo primero, hasta 200 puntos por pedido, un pedido por ruta, tope de espera 10 s (línea 58), pausa de 15 s después de un fallo (línea 97), cola máxima 6.000 puntos, se descarta lo de más de 24 h. Manda también `enviadoEn` (reloj del celular al enviar, línea 68). |
| Identidad | `mobile/src/sessionStorage.ts:37-44` | `deviceId` = `r14_` + 10 letras al azar, se crea una vez y queda guardado en el celular (se pierde si reinstalan). `deviceLabel` = nombre de la sesión. `driverId` = `User.id` de quien inició sesión. |

**En el servidor**

| Paso | Dónde | Qué hace |
|---|---|---|
| Recibe el lote | `index.ts:2766` `POST /api/v1/tracking/lote` | Sin sesión. Límite 600/min por celular (`index.ts:200`). Máx. 500 puntos. |
| Corrige el reloj | `index.ts:2778-2785` | Si `enviadoEn` difiere más de 30 s del reloj del servidor, corre la hora de todos los puntos. Menos de 30 s no se corrige. |
| Limpia | `index.ts:2801` → `server/src/gpsLotes.ts:74` (`limpiarLote`) | Ordena por hora del GPS; descarta precisión > 100 m, coordenadas inválidas, más de un punto cada 0,9 s y saltos (> 300 m a más de 150 km/h, salvo 3 seguidos coherentes). |
| Saca repetidos | `index.ts:2807-2823` | Un lote reenviado no se guarda dos veces. |
| Le pone el viaje | `index.ts:2830` → `server/src/gpsDeViaje.ts:64` (`rutasDeLosPuntos`) | Cada punto va al viaje que ESE chofer tenía en curso a ESA hora (no al que dice el celular). Cache 60 s por chofer. Cada 30 min un repaso (`index.ts:3974`) acomoda los que quedaron mal. |
| Guarda | `index.ts:2832-2844` | `DeviceLocation`: `timestamp` = hora del GPS, `capturedAt` = lo mismo (o null si se usó la del servidor), `createdAt` = hora de llegada al servidor (default `now()`). |
| Avisa en vivo | `index.ts:2848` → `avisarPosicionEnVivo` (`index.ts:2677-2689`) | Emite **solo el punto más nuevo del lote** a la sala `torre` como `location:update`, si no es más viejo que el último avisado de ese celular. |
| Desvío | `index.ts:2851-2861` | En segundo plano calcula `offRouteMeters` del último punto contra la línea planificada. |

Camino viejo (`POST /api/v1/tracking/location`, `index.ts:2611`): un punto por pedido, `timestamp` =
hora del servidor, `capturedAt` = hora del celular si es razonable. Lo sigue usando el "ping" que
manda la app al fichar (`TrackScreen.tsx:674`).

**En la pantalla (Torre actual)**

- Socket: `plan.html:4023` escucha `location:update` → `onLiveLocationUpdate` (`plan.html:4053-4114`):
  descarta precisión > 50 m, mueve el camión `gps-<deviceId>` con una animación lineal, y si el
  camión no existe pide todo de nuevo.
- Consulta: `loadControlLiveData` (`plan.html:9963`) → `GET /api/v1/fleet/locations` (`index.ts:17170`).

### 1.2 Qué se guarda de cada punto y qué se pierde

| Dato | La app lo manda | Se guarda (`DeviceLocation`, `schema.prisma:592`) | Llega a la pantalla por `/fleet/locations` | Llega por socket `location:update` |
|---|---|---|---|---|
| lat / lng | sí | `latitude`, `longitude` | sí | sí |
| precisión (m) | `acc` | `accuracy` | **no** | sí (solo se usa para descartar > 50 m) |
| velocidad (m/s) | `spd` | `speed` | **no** | sí, pero la pantalla **no la usa** |
| rumbo (grados) | `hdg` | `heading` | **no** | sí, pero **no se usa**: el camión se gira comparando dos posiciones (`plan.html:4077-4087`, `9742-9753`) |
| hora del GPS | `t` | `timestamp` y `capturedAt` | `timestamp` | sí |
| hora de llegada al servidor | — | `createdAt` | **no** | **no** |
| reloj del celular al enviar | `enviadoEn` | **no se guarda** (se usa y se tira) | no | no |
| viaje activo | `routeId` / `r` | `routeId` (corregido por el servidor) | como `plannedRouteId` | sí |
| desvío de la ruta | — | `offRouteMeters` (solo último punto del lote) | sí | casi nunca (se calcula después de emitir) |
| activo | — | `isActive` (false al fichar salida o cerrar el viaje) | filtra `isActive=true` | — |
| cuántos puntos descartó el servidor | — | **no** (se le contesta a la app y nada más) | no | no |
| altitud, `mocked` (GPS falso) | **no** (expo los entrega, la app no los manda) | no | no | no |
| batería, tipo de red, permiso, GPS prendido, puntos en cola, versión de la app | **no** (la app no los lee) | no | no | no |

Conclusión: precisión, velocidad y rumbo **ya llegan al servidor y se guardan**. Se pierden en el
último tramo: `/fleet/locations` no los devuelve y la pantalla no los usa. La hora de llegada
(`createdAt`) también existe y permite medir demora de red sin tocar la app.

### 1.3 Cómo se une un celular con su reparto, su viaje y sus paradas

```
celular (deviceId)  ──manda──>  driverId = User.id (cuenta de la app con la que inició sesión)
User.id  <── Route.driverId        (schema.prisma:141)   una Route por viaje
Route.tripId (único) ──> Trip      (schema.prisma:142)   Trip.reparto = "R6", Trip.driver = nombre del chofer,
                                                         Trip.vehicle = patente, Trip.vuelta = 1/2/3, Trip.rutas = ["R8","R12"]
Route.stops ──> Stop               (schema.prisma:165)   Stop.sequence = orden, Stop.clientId ──> Client (nombre, dirección, lat/lng)
```

- Qué cuenta recibe un viaje: `resolveRepartoUserForTrip` (`index.ts:595`): primero
  `Trip.assignedMobileUser`, después una cuenta con el nombre del reparto, después `Trip.driver`.
- No hay tabla de celulares. El `deviceId` solo existe dentro de `DeviceLocation`.
- "Viajes de hoy": `Route.date` / `Trip.date` se guardan a las 15:00Z (mediodía de Buenos Aires) o a
  las 00:00Z en cargas viejas (`server/src/guardasDeViaje.ts:110-126`). La ventana correcta es
  `[AAAA-MM-DDT00:00Z, AAAA-MM-DDT23:59:59.999Z]` con el día **de Buenos Aires**
  (`buenosAiresYmd` + `utcDayRange`, `index.ts:3416-3426`). Así lo hace `driver-status`.
  `/fleet/locations` y `/control/active-routes` usan el día del servidor (`new Date()` local,
  `index.ts:17172-17174`, `3451-3454`): en Railway (UTC) **a las 21:00 de acá ya muestran mañana**.
- Estados del viaje: `Route.status` PLANNED → IN_PROGRESS (al iniciar, `index.ts:5128`, `16901`) →
  COMPLETED. `Trip.status` PENDING → OUT_OF_PLANT → COMPLETED / RETURNED. En curso de verdad =
  `Route.actualStartTime != null && Route.actualEndTime == null`.
- Varios viajes por día: un chofer puede tener 2 o 3 `Route` el mismo día (R22: su reparto, los CDI,
  un LIBRE). El segundo y el tercero muchas veces **no se inician** (59 de 347 en noviembre,
  `server/src/salidaReal.ts:1-10`): tienen paradas marcadas con `actualStartTime` vacío.
- Viajes con varias rutas: `Stop.ruta` dice de cuál es cada parada y `TripLeg` guarda las horas de
  cada tramo (`schema.prisma:423`).
- Viajes manuales (`Trip.isManual`): no van a ningún celular (`index.ts:4866-4868`).
- Cuentas de prueba: `esCuentaDePrueba` (`server/src/reporteTorre.ts:93`), hoy `['juan']`.

### 1.4 Paradas: orden, estados y "la que sigue"

- **Orden:** `Stop.sequence` (1..N). `Stop.plannedSequence` guarda el orden original si el chofer
  reordenó (`POST /api/v1/routes/:id/stops/reorder`, `index.ts:14074`; queda `Route.reorderedAt`).
- **Estados** (`Stop.status`, texto libre; los que usa la app):

| `Stop.status` | Qué pasó | Quién lo pone |
|---|---|---|
| `PENDING` | Todavía no fue | valor inicial |
| `ARRIVED` | Llegó y está ahí (con `actualArrival`) | app, `TrackScreen.tsx:381-400` → `PATCH /api/v1/stops/:id` |
| `COMPLETED` | Entregada (con `actualDeparture`) | app (modal de entrega) o la web |
| `UNDELIVERABLE` | No se pudo entregar (con `reasonCode`) | app o la web |
| `RETRY` | "Vuelvo más tarde": sigue pendiente, **se mueve de lugar** y se le borra `actualArrival` | `POST /api/v1/stops/:id/retry-later`, `index.ts:14189` |

- **Vuelta al depósito:** `Stop.isReturnToBase = true`, siempre última. Al marcarla se cierra el
  viaje (`tryCloseRouteIfComplete`, `index.ts:5875`).
- **La que sigue**, según la app: primera por `sequence` con estado `PENDING` o `RETRY`
  (`TrackScreen.tsx:161-171`). Según `/fleet/locations` (`index.ts:17331-17336`): primera que no sea
  `COMPLETED` **y tenga coordenadas** → cuenta como "próxima" una `UNDELIVERABLE` (ya resuelta) y
  saltea las que no tienen ubicación. **Las dos reglas no coinciden.**
- **Dónde se marcó:** `Stop.llegadaLat/Lng/Precision`, `salidaLat/Lng/Precision`, `ubicacionOrigen`
  ("celular" o "recorrido") (`schema.prisma:218-229`, se llenan en `index.ts:13725-13734` y
  `13671-13699`). La distancia a la escuela la calcula `distanciaDeMarca` (`index.ts:13702`).
- **Coordenadas de la parada:** `Client.latitude/longitude`. Pueden faltar (quedan unos 60
  establecimientos sin ubicar).

### 1.5 Eventos de socket que existen

Servidor: `io.on('connection')` en `index.ts:18538-18563`. **Sin autenticación.** Todo socket entra
a la sala `torre`; el celular sale de ahí al mandar `join:driver` y entra a `driver:<id>`.

| Evento | A quién | Datos | Dónde se emite |
|---|---|---|---|
| `location:update` | sala `torre` | fila entera de `DeviceLocation` + `tripKey: "gps-<deviceId>"` | `index.ts:2687` |
| `location:own` | `driver:<id>` | lo mismo | `index.ts:2688` |
| `stop:updated` | todos | `{ stop }` = parada completa + `client.name` + `route{id,tripId,driverId,date,actualStartTime,actualEndTime}` (desde retry-later viene sin `route`, pero siempre trae `stop.routeId`) | `index.ts:13840`, `14259` |
| `route:updated` | todos (y a veces `driver:<id>`) | `{ routeId, tripId?, type }` con `type`: `driver_started`, `operator_started`, `operator_finished`, `driver_finished`, `closed_at_base`, `auto_finished`, `stop_status`, `stop_postponed`, `stops_reordered`, `reorder`, `reassigned`, `horarios_editados`, `driver_punch_out_attempt`… | `index.ts:5146`, `5163`, `5968`, `13843`, `14164`, `14260`, `15616`, `16624`, `16912`, `16963`… |
| `trip:updated` | todos | `{ tripId }` o `{ tripIds }` o `{ trip:{id} }`, a veces `hint` (`tramo_cerrado`, `finalizado`, `cerrado_por_arranque_siguiente`…) | muchos lugares |
| `trip:created`, `trip:deleted`, `trips:bulkDeleted` | todos | `{ trip }`, `{ id }`, `{ ids, total }` | `index.ts:7625`, `17010`, `17063` |
| `app:destrabar`, `cache:invalidate` | `driver:<id>` y todos | `{ driverId, at }` | `index.ts:3108-3117` |
| `incident:created` | todos | `{ incident }` | `index.ts:18267` |

Dato útil que hoy no se aprovecha: la app mantiene un socket abierto y manda
`join:driver` con su `driverId` al conectar (`TrackScreen.tsx:536-546`, reconexión infinita). O sea:
**el servidor ya puede saber, sin tocar la app, si la app de cada chofer está conectada**
(`io.sockets.adapter.rooms.get('driver:' + id)`). Nadie más entra a esas salas.

### 1.6 Qué pide hoy la Torre y cada cuánto

| Pedido | Cada cuánto | Para qué | Dónde |
|---|---|---|---|
| `GET /fleet/locations` | cada 8 s ("liviano") y cada 45 s ("completo"), y **completo en cada** `stop:updated` / `route:updated` / `trip:*` | camiones, chips, tabla | `plan.html:10154-10155`, `3964-3999` |
| `POST /control/snap-to-roads` | en cada "completo" | pegar cada camión a la calle | `plan.html:9924-9961` → `index.ts:3219` |
| `GET /control/active-routes` | cada 30 s y en cada "completo" si faltaba | paradas del mapa y panel de viajes | `plan.html:10322`, `9332` → `index.ts:3449` |
| `GET /tracking/recorrido-vivo/:id` | cada 2 min por reparto enfocado | la línea del recorrido | `plan.html:10362-10373` → `index.ts:4073` |
| `GET /routes/:id/live-summary` | a pedido | detalle de un reparto | `plan.html:10498` → `index.ts:2916` |
| `GET /control/driver-status` | cada 15 s, en la otra pantalla "Estado de Choferes" | quién reporta y quién no | `plan.html:5814` → `index.ts:3601` |
| reloj de frescura | cada 1 s, en el navegador | "hace 3 s" y poner gris el camión | `plan.html:9636-9656` |

### 1.7 Por qué el resultado confunde (con evidencia)

1. **Parado parece sin señal.** La app solo manda un punto si se movió 5 m. En cada escuela el
   camión deja de mandar y a los 30 s la Torre lo pone gris (`plan.html:9651`,
   `planificacion.css:1420`). El gris quiere decir "viejo", pero lo normal es que esté descargando.
2. **La antigüedad mezcla tres relojes.** `plan.html:9638-9643` resta `Date.now()` de la PC contra
   la hora del GPS del celular. El servidor solo corrige desfases de más de 30 s. Una PC o un
   celular 20 s corridos dan "hace 22 s" en un punto recién llegado.
3. **El pegado a la calle mueve el camión a un lugar que no es.** `mapboxSnapPoints`
   (`index.ts:3147-3185`) manda **los puntos de todos los camiones juntos en un solo pedido** de Map
   Matching, como si fueran un solo recorrido, con un punto por camión (sin de dónde venía) y radio
   25 m. Además hay un cache por cuadrícula de 10 m compartido entre camiones por 5 min
   (`index.ts:3137-3141`). Después la pantalla **pisa la posición real** con la pegada
   (`plan.html:9949-9956`) y el siguiente punto en vivo lo devuelve a la real: va y viene. Si Mapbox
   no resuelve cae a Google Roads (`index.ts:3270-3280`), que está cortado.
4. **Ese pegado gasta cuota.** Un pedido por refresco completo por pantalla abierta: cada 45 s
   (~80 por hora) más uno por cada parada marcada o viaje tocado. Una pantalla abierta 8 h × 22
   días ronda 14.000 pedidos al mes, del tope interno de 90.000 (`server/src/mapboxCuota.ts:16-20`).
5. **Tres filtros distintos para el mismo punto:** se guarda hasta 100 m de precisión
   (`gpsLotes.ts:36`), el socket descarta > 50 m (`plan.html:4061-4063`) y la consulta cada 8 s no
   filtra nada (`/fleet/locations` ni devuelve la precisión). Un punto de 80 m no mueve el camión
   por el socket, pero sí 8 s después por la consulta.
6. **Celulares que desaparecen.** `/fleet/locations` solo trae celulares con un punto en la última
   hora y `isActive = true` (`index.ts:17199-17208`). El que tiene el GPS muerto —el que hay que
   mirar— no está. Por eso existe aparte "Estado de Choferes".
7. **Dos listas mezcladas.** La respuesta junta filas `source:'trip'` (viajes PENDING/OUT_OF_PLANT
   con `TripLocation`, una tabla que ya nadie escribe: quedan sin ubicación) con filas
   `source:'device'` (`index.ts:17176-17197`, `17289-17306`). El mismo reparto sale dos veces en la
   tabla: una "Sin señal" y otra con posición. Además los viajes están cortados en 50.
8. **El viaje de cada celular se elige mal cuando hay 2 o 3 en el día.** Toma la ruta de **mayor
   id** sin cerrar (`index.ts:17248-17255`), no la que está en curso; y si el punto trae `routeId`,
   ese manda (`index.ts:17285-17288`).
9. **"La próxima parada" puede ser una ya resuelta** (ver 1.4) y las paradas sin coordenadas no
   existen para el mapa.
10. **Los contadores no coinciden entre paneles:** `/fleet/locations` cuenta hechas = `COMPLETED`
    y cuenta el depósito en el total (`index.ts:17350-17352`); `driver-status` cuenta hechas =
    `COMPLETED` + `UNDELIVERABLE` (`index.ts:3676-3679`); el panel de la Torre vuelve a contar a su
    manera (`plan.html:10270-10275`).
11. **El estado de las paradas en el mapa llega hasta 30 s tarde.** Al marcar una parada se recarga
    `/fleet/locations`, pero las paradas del mapa salen de `/control/active-routes`, que se pide
    cada 30 s (`plan.html:10322-10327`).
12. **El día cambia a las 21:00** en `/fleet/locations` y `/control/active-routes` (ver 1.3).
    `driver-status` usa el día de Buenos Aires: a esa hora los paneles muestran días distintos.
13. **El camión se identifica por el celular** (`gps-<deviceId>`). Si el chofer entra con otro
    teléfono aparece un camión nuevo y el viejo queda hasta una hora.
14. **El rumbo se inventa.** Se calcula con dos posiciones seguidas (con dos umbrales distintos:
    12 m y ~15 m) en vez de usar el `heading` del GPS: parado o lento, el camión gira solo.
15. **Demasiado pedido para lo mismo:** cada parada marcada dispara un refresco completo (flota +
    pegado + rutas), encima de los tres ciclos fijos.
16. **Líneas.** Aunque la línea planificada está apagada (`MOSTRAR_LINEA_RUTA_PLANIFICADA = false`,
    `plan.html:4576`), se sigue dibujando la traza del reparto enfocado
    (`controlPintarTraza`, `plan.html:10388`). En el mapa nuevo no va ninguna.

---

## 2. Contrato nuevo

### 2.1 Decisiones

- **Un endpoint de lectura:** `GET /api/v1/torre/en-vivo`. Pide sesión (`requireAuth`,
  `index.ts:165`) y corta cuentas de la app (roles `DRIVER`, `CHOFER`, `AUXILIAR`, `BLOCKED` → 403),
  igual que `soloOficina` en `server/src/asistente/rutas.ts:117-123`.
  Es **GET** a propósito: la página muestra un cartel "Operación guardada" en todo POST/PUT/PATCH
  (`server/public/js/r14-notifications.js:150-170`).
- **Módulo nuevo `server/src/torreEnVivo.ts`**, con el mismo molde que el Asistente
  (`registrarRutasAsistente`, `index.ts:313`): funciones puras que se prueban sin base + una función
  que registra las rutas. `index.ts` ya tiene 19.000 líneas; no se le suma lógica.
- **La unidad es el usuario de la app** (`driverId`). Clave: `u-<driverId>`. Un chofer con dos
  teléfonos es una sola unidad (se usa el celular con el punto más nuevo). El mismo reparto hecho
  por dos choferes distintos en el día son dos unidades.
- **Sin estado en memoria para los datos.** Todo sale de la base en 4 consultas; la respuesta se
  guarda 2 s para que varias pantallas abiertas no multipliquen el trabajo (mismo truco que
  `_recorridoVivo`, `index.ts:4072`). Si el servidor se reinicia no se pierde nada.
- **La hora y la antigüedad las calcula el servidor.** La pantalla nunca resta contra su reloj.
- **Textos listos.** El servidor manda el nivel de señal y una frase corta en castellano. La
  pantalla puede reescribirla, pero la regla vive en un solo lugar.
- **No se toca nada de lo viejo:** `/fleet/locations`, `/control/active-routes`,
  `/control/driver-status`, `/tracking/recorrido-vivo/:id`, `/history/*` y `location:update`
  quedan como están.

### 2.2 El endpoint

```
GET /api/v1/torre/en-vivo            → 200 RespuestaTorre
GET /api/v1/torre/en-vivo?fresco=1   → igual, pero sin usar lo guardado de los últimos 2 s
                                       (lo usa la pantalla justo después de un evento de socket)
401 { error }  sin sesión        403 { error }  cuenta de la app        500 { error }
```

Ejemplo completo (3 celulares; son las 10:05:20 en Buenos Aires = 13:05:20Z). Sirve tal cual como
dato de prueba y como maqueta para la vista previa sin API.

```json
{
  "version": 1,
  "servidorAhora": "2026-12-14T13:05:20.412Z",
  "dia": "2026-12-14",
  "gps": { "intervaloSeg": 2, "distanciaM": 5 },
  "resumen": {
    "repartos": 3,
    "enViaje": 3,
    "sinIniciar": 0,
    "terminados": 0,
    "senal": { "excelente": 1, "buena": 1, "debil": 0, "sin_senal": 1, "no_aplica": 0 },
    "paradas": { "total": 12, "hechas": 5, "faltan": 7 }
  },
  "repartos": [
    {
      "clave": "u-0b6f6a52-3c1e-4d0a-9a51-2f1d7c3e8a10",
      "driverId": "0b6f6a52-3c1e-4d0a-9a51-2f1d7c3e8a10",
      "reparto": "R6",
      "chofer": "GOMEZ CARLOS",
      "usuarioApp": "reparto6",
      "vehiculo": "AB123CD",
      "unidad": "SAE BROWN",
      "auxiliares": ["PEREZ LUIS"],
      "dePrueba": false,
      "estado": "en_viaje",
      "celular": {
        "deviceId": "r14_k3j9x0q2ab",
        "etiqueta": "GOMEZ CARLOS",
        "appConectada": true,
        "celularesHoy": 1,
        "seguimientoCerrado": false
      },
      "posicion": {
        "lat": -34.81234,
        "lng": -58.39121,
        "precisionM": 8,
        "velocidadKmh": 32,
        "rumbo": 147,
        "hora": "2026-12-14T13:05:18.000Z",
        "recibido": "2026-12-14T13:05:19.120Z",
        "edadSeg": 1,
        "routeId": 9123
      },
      "movimiento": { "estado": "en_movimiento", "venia": "andando", "desde": null },
      "situacion": {
        "codigo": "en_camino",
        "texto": "En camino a EP 61 · 595 m · unos 2 min",
        "paradaId": 55017,
        "desde": null
      },
      "senal": {
        "nivel": "excelente",
        "causa": "ok",
        "texto": "Excelente",
        "detalle": "Llega un punto cada 2 s · precisión 8 m",
        "sinDatosSeg": 1,
        "ritmoSeg": 2,
        "puntosUltMin": 29,
        "esperadosUltMin": 30,
        "precisionM": 8,
        "demoraSeg": 1,
        "cortes": 0,
        "delDia": { "puntos": 5120, "cortes": 1, "minSinDatos": 4 }
      },
      "viajeActual": 9123,
      "proxima": {
        "paradaId": 55017,
        "routeId": 9123,
        "orden": 4,
        "nombre": "EP 61",
        "lat": -34.8071,
        "lng": -58.3899,
        "distanciaM": 595,
        "etaMin": 2
      },
      "viajes": [
        {
          "routeId": 9123,
          "tripId": 15234,
          "reparto": "R6",
          "unidad": "SAE BROWN",
          "vuelta": 1,
          "rutas": ["R6"],
          "estado": "en_curso",
          "sinFichar": false,
          "reordenado": true,
          "inicio": "2026-12-14T09:40:12.000Z",
          "fin": null,
          "conteo": {
            "total": 6, "entregadas": 2, "noEntregadas": 1, "pospuestas": 1,
            "enParada": 0, "hechas": 3, "faltan": 3, "sinUbicar": 1
          },
          "actualId": null,
          "siguienteId": 55017,
          "paradas": [
            {
              "id": 55014, "orden": 1, "ordenPlan": 1, "nombre": "JI 912",
              "direccion": "Av. Espora 1500, Burzaco", "lat": -34.8265, "lng": -58.4011,
              "estado": "entregada",
              "llegada": "2026-12-14T10:31:05.000Z", "salida": "2026-12-14T10:38:40.000Z",
              "esDeposito": false, "ruta": null,
              "marcadaAM": 33, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55015, "orden": 2, "ordenPlan": 2, "nombre": "EP 24",
              "direccion": "Alsina 820, Adrogué", "lat": -34.82105, "lng": -58.3976,
              "estado": "entregada",
              "llegada": "2026-12-14T10:52:10.000Z", "salida": "2026-12-14T11:03:30.000Z",
              "esDeposito": false, "ruta": null,
              "marcadaAM": 408, "marcadaLejos": true, "intentos": 0, "motivo": null
            },
            {
              "id": 55016, "orden": 3, "ordenPlan": 3, "nombre": "ES 5",
              "direccion": "Mitre 455, Adrogué", "lat": -34.8152, "lng": -58.3941,
              "estado": "no_entregada",
              "llegada": "2026-12-14T11:20:00.000Z", "salida": "2026-12-14T11:22:15.000Z",
              "esDeposito": false, "ruta": null,
              "marcadaAM": 40, "marcadaLejos": false, "intentos": 0, "motivo": "CERRADO"
            },
            {
              "id": 55017, "orden": 4, "ordenPlan": 5, "nombre": "EP 61",
              "direccion": "Cerretti 1020, Adrogué", "lat": -34.8071, "lng": -58.3899,
              "estado": "pendiente", "llegada": null, "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55018, "orden": 5, "ordenPlan": 6, "nombre": "CEC 801",
              "direccion": null, "lat": null, "lng": null,
              "estado": "pendiente", "llegada": null, "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55019, "orden": 6, "ordenPlan": 4, "nombre": "JI 905",
              "direccion": "Somellera 300, Adrogué", "lat": -34.8102, "lng": -58.3925,
              "estado": "pospuesta", "llegada": null, "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 1, "motivo": "sin_personal"
            },
            {
              "id": 55020, "orden": 7, "ordenPlan": 7, "nombre": "REAL DE CATORCE",
              "direccion": "Ombú 1269, Burzaco", "lat": -34.8353338, "lng": -58.4233261,
              "estado": "pendiente", "llegada": null, "salida": null,
              "esDeposito": true, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            }
          ]
        }
      ],
      "rastro": [
        { "lat": -34.81114, "lng": -58.39209, "t": 1797253502000 },
        { "lat": -34.81144, "lng": -58.39187, "t": 1797253506000 },
        { "lat": -34.81174, "lng": -58.39165, "t": 1797253510000 },
        { "lat": -34.81204, "lng": -58.39143, "t": 1797253514000 },
        { "lat": -34.81234, "lng": -58.39121, "t": 1797253518000 }
      ]
    },
    {
      "clave": "u-7d2c9e11-88aa-4b7f-b0c3-51e6a9f4d2c7",
      "driverId": "7d2c9e11-88aa-4b7f-b0c3-51e6a9f4d2c7",
      "reparto": "CDI",
      "chofer": "LOPEZ MARTIN",
      "usuarioApp": "martin_lopez",
      "vehiculo": "AE456FG",
      "unidad": "CDI",
      "auxiliares": [],
      "dePrueba": false,
      "estado": "en_viaje",
      "celular": {
        "deviceId": "r14_p0m2n8v5cd",
        "etiqueta": "LOPEZ MARTIN",
        "appConectada": true,
        "celularesHoy": 1,
        "seguimientoCerrado": false
      },
      "posicion": {
        "lat": -34.79336,
        "lng": -58.37495,
        "precisionM": 12,
        "velocidadKmh": 0,
        "rumbo": null,
        "hora": "2026-12-14T12:58:40.000Z",
        "recibido": "2026-12-14T12:58:41.300Z",
        "edadSeg": 399,
        "routeId": 9140
      },
      "movimiento": { "estado": "detenido", "venia": "quieto", "desde": "2026-12-14T12:58:40.000Z" },
      "situacion": {
        "codigo": "en_parada",
        "texto": "En CDI ARCO IRIS hace 7 min",
        "paradaId": 55101,
        "desde": "2026-12-14T12:58:40.000Z"
      },
      "senal": {
        "nivel": "buena",
        "causa": "detenido",
        "texto": "Buena",
        "detalle": "Detenido hace 7 min · la app está conectada · precisión 12 m",
        "sinDatosSeg": 399,
        "ritmoSeg": null,
        "puntosUltMin": 0,
        "esperadosUltMin": 0,
        "precisionM": 12,
        "demoraSeg": 1,
        "cortes": 0,
        "delDia": { "puntos": 6480, "cortes": 0, "minSinDatos": 0 }
      },
      "viajeActual": 9140,
      "proxima": {
        "paradaId": 55102,
        "routeId": 9140,
        "orden": 2,
        "nombre": "CDI SOL NACIENTE",
        "lat": -34.7881,
        "lng": -58.3702,
        "distanciaM": 728,
        "etaMin": 3
      },
      "viajes": [
        {
          "routeId": 9125,
          "tripId": 15236,
          "reparto": "R22",
          "unidad": "SAE BROWN",
          "vuelta": 1,
          "rutas": ["R22"],
          "estado": "terminado",
          "sinFichar": false,
          "reordenado": false,
          "inicio": "2026-12-14T09:10:00.000Z",
          "fin": "2026-12-14T12:20:30.000Z",
          "conteo": {
            "total": 2, "entregadas": 2, "noEntregadas": 0, "pospuestas": 0,
            "enParada": 0, "hechas": 2, "faltan": 0, "sinUbicar": 0
          },
          "actualId": null,
          "siguienteId": null,
          "paradas": [
            {
              "id": 55060, "orden": 1, "ordenPlan": 1, "nombre": "EP 12",
              "direccion": "Rosales 100, Adrogué", "lat": -34.8001, "lng": -58.3889,
              "estado": "entregada",
              "llegada": "2026-12-14T10:02:00.000Z", "salida": "2026-12-14T10:15:00.000Z",
              "esDeposito": false, "ruta": null,
              "marcadaAM": 18, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55061, "orden": 2, "ordenPlan": 2, "nombre": "JI 930",
              "direccion": "Bynnon 2100, J. Mármol", "lat": -34.7822, "lng": -58.3655,
              "estado": "entregada",
              "llegada": "2026-12-14T10:40:00.000Z", "salida": "2026-12-14T10:55:00.000Z",
              "esDeposito": false, "ruta": null,
              "marcadaAM": 25, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55062, "orden": 3, "ordenPlan": 3, "nombre": "REAL DE CATORCE",
              "direccion": "Ombú 1269, Burzaco", "lat": -34.8353338, "lng": -58.4233261,
              "estado": "entregada",
              "llegada": "2026-12-14T12:20:30.000Z", "salida": "2026-12-14T12:20:30.000Z",
              "esDeposito": true, "ruta": null,
              "marcadaAM": 60, "marcadaLejos": false, "intentos": 0, "motivo": null
            }
          ]
        },
        {
          "routeId": 9140,
          "tripId": 15251,
          "reparto": "CDI",
          "unidad": "CDI",
          "vuelta": 2,
          "rutas": ["CDI"],
          "estado": "en_curso",
          "sinFichar": true,
          "reordenado": false,
          "inicio": null,
          "fin": null,
          "conteo": {
            "total": 2, "entregadas": 0, "noEntregadas": 0, "pospuestas": 0,
            "enParada": 1, "hechas": 0, "faltan": 2, "sinUbicar": 0
          },
          "actualId": 55101,
          "siguienteId": 55102,
          "paradas": [
            {
              "id": 55101, "orden": 1, "ordenPlan": 1, "nombre": "CDI ARCO IRIS",
              "direccion": "Ituzaingó 640, J. Mármol", "lat": -34.7932, "lng": -58.3748,
              "estado": "en_parada",
              "llegada": "2026-12-14T12:59:10.000Z", "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": 22, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55102, "orden": 2, "ordenPlan": 2, "nombre": "CDI SOL NACIENTE",
              "direccion": "Frías 950, J. Mármol", "lat": -34.7881, "lng": -58.3702,
              "estado": "pendiente", "llegada": null, "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            }
          ]
        }
      ],
      "rastro": [
        { "lat": -34.79336, "lng": -58.37495, "t": 1797253120000 }
      ]
    },
    {
      "clave": "u-c41a7b90-5f3d-4e21-8d6a-0a9b3c2d1e4f",
      "driverId": "c41a7b90-5f3d-4e21-8d6a-0a9b3c2d1e4f",
      "reparto": "R14",
      "chofer": "DIAZ RAUL",
      "usuarioApp": "reparto14",
      "vehiculo": "AD789HI",
      "unidad": "SAE LOMAS",
      "auxiliares": [],
      "dePrueba": false,
      "estado": "en_viaje",
      "celular": {
        "deviceId": null,
        "etiqueta": null,
        "appConectada": false,
        "celularesHoy": 0,
        "seguimientoCerrado": false
      },
      "posicion": null,
      "movimiento": { "estado": "sin_datos", "venia": null, "desde": null },
      "situacion": { "codigo": "sin_posicion", "texto": "Sin ubicación hoy", "paradaId": null, "desde": null },
      "senal": {
        "nivel": "sin_senal",
        "causa": "sin_gps",
        "texto": "Sin señal",
        "detalle": "Marcó una parada hace 12 min pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería",
        "sinDatosSeg": null,
        "ritmoSeg": null,
        "puntosUltMin": 0,
        "esperadosUltMin": 0,
        "precisionM": null,
        "demoraSeg": null,
        "cortes": 0,
        "delDia": { "puntos": 0, "cortes": 0, "minSinDatos": 0 }
      },
      "viajeActual": 9131,
      "proxima": {
        "paradaId": 55202,
        "routeId": 9131,
        "orden": 2,
        "nombre": "EP 40",
        "lat": -34.7655,
        "lng": -58.4012,
        "distanciaM": null,
        "etaMin": null
      },
      "viajes": [
        {
          "routeId": 9131,
          "tripId": 15242,
          "reparto": "R14",
          "unidad": "SAE LOMAS",
          "vuelta": 1,
          "rutas": ["R14"],
          "estado": "en_curso",
          "sinFichar": false,
          "reordenado": false,
          "inicio": "2026-12-14T09:55:00.000Z",
          "fin": null,
          "conteo": {
            "total": 2, "entregadas": 0, "noEntregadas": 0, "pospuestas": 0,
            "enParada": 1, "hechas": 0, "faltan": 2, "sinUbicar": 0
          },
          "actualId": 55201,
          "siguienteId": 55202,
          "paradas": [
            {
              "id": 55201, "orden": 1, "ordenPlan": 1, "nombre": "JI 915",
              "direccion": "Oliden 1800, Lomas de Zamora", "lat": -34.7702, "lng": -58.4051,
              "estado": "en_parada",
              "llegada": "2026-12-14T12:53:00.000Z", "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            },
            {
              "id": 55202, "orden": 2, "ordenPlan": 2, "nombre": "EP 40",
              "direccion": "Garibaldi 600, Lomas de Zamora", "lat": -34.7655, "lng": -58.4012,
              "estado": "pendiente", "llegada": null, "salida": null,
              "esDeposito": false, "ruta": null,
              "marcadaAM": null, "marcadaLejos": false, "intentos": 0, "motivo": null
            }
          ]
        }
      ],
      "rastro": []
    }
  ],
  "celularesSinViaje": [
    {
      "clave": "d-r14_zz91kq00aa",
      "deviceId": "r14_zz91kq00aa",
      "driverId": "e9f0a1b2-0000-4c3d-9e8f-777766665555",
      "etiqueta": "Reparto 31",
      "usuarioApp": "reparto31",
      "dePrueba": false,
      "posicion": {
        "lat": -34.83541, "lng": -58.42301, "precisionM": 14, "velocidadKmh": 0, "rumbo": null,
        "hora": "2026-12-14T13:04:50.000Z", "recibido": "2026-12-14T13:04:51.000Z",
        "edadSeg": 29, "routeId": null
      },
      "situacion": { "codigo": "en_deposito", "texto": "En el depósito", "paradaId": null, "desde": null }
    }
  ],
  "viajesSinCelular": [
    {
      "tripId": 15260, "reparto": "LIBRE", "chofer": "RUIZ PEDRO", "vehiculo": "AC555XY",
      "unidad": "DESARROLLO", "estadoViaje": "PENDING", "motivo": "manual"
    }
  ]
}
```

### 2.3 De dónde sale cada campo

**Raíz**

| Campo | De dónde |
|---|---|
| `servidorAhora` | `new Date()` del servidor al armar la respuesta |
| `dia` | `diaBuenosAires(ahora)` (`guardasDeViaje.ts:110`) |
| `gps` | `leerConfigGps()` (`index.ts:2695`): `intervaloMs/1000`, `distanciaM` |
| `resumen` | se cuenta sobre `repartos` (no es otra consulta) |

**Unidad (`repartos[]`)**

| Campo | De dónde |
|---|---|
| `clave`, `driverId` | `Route.driverId` |
| `reparto`, `unidad`, `vehiculo`, `chofer`, `auxiliares` | del **viaje actual**: `Trip.reparto` (o `Trip.businessUnit`, o `"Ruta #id"`, igual que `index.ts:3515`), `Trip.businessUnit`, `Vehicle.plate` o `Trip.vehicle`, `Trip.driver` o `User.fullName`, `Trip.auxiliar/2/3` no vacíos |
| `usuarioApp` | `User.username` |
| `dePrueba` | `esCuentaDePrueba(User.username)` o `esCuentaDePrueba(Trip.driver)` (`reporteTorre.ts:93`) |
| `estado` | `en_viaje` si el viaje actual está `en_curso`; `sin_iniciar` si ninguno arrancó o el actual todavía no; `terminado` si todos cerraron |
| `celular.deviceId`, `etiqueta` | `deviceId` y `deviceLabel` del punto más nuevo de ese `driverId` |
| `celular.appConectada` | hay algún socket en la sala `driver:<driverId>` (ver 2.6) |
| `celular.celularesHoy` | cuántos `deviceId` distintos mandaron con ese `driverId` en la ventana reciente |
| `celular.seguimientoCerrado` | `isActive = false` en el último punto (fichó salida o el viaje se cerró) |
| `posicion.lat/lng/precisionM` | último punto **con precisión ≤ 50 m (o sin dato)**: `latitude`, `longitude`, `accuracy` |
| `posicion.velocidadKmh` | `speed × 3,6` redondeado; si viene vacío o negativo, distancia/tiempo contra el punto anterior; si no hay, `null` |
| `posicion.rumbo` | `heading` **solo si** la velocidad es ≥ 2 m/s; si no, `null` (Android manda 0 cuando no sabe) |
| `posicion.hora` | `DeviceLocation.timestamp` (hora del GPS, ya corregida por el servidor si el reloj estaba mal) |
| `posicion.recibido` | `DeviceLocation.createdAt` (hora del servidor al guardar) |
| `posicion.edadSeg` | `edadDelPunto(ahora, timestamp, createdAt)` (ver 2.5) |
| `posicion.routeId` | `DeviceLocation.routeId` |
| `movimiento`, `situacion`, `senal` | funciones puras de 2.5 y 3 |
| `senal.delDia` | `cortesDeGps([routeId])` (`index.ts:3561`, guardado 60 s): `puntos`, `cortes`, `seg/60` |
| `viajeActual` | `routeId` que devuelve `elegirViajeActual` |
| `proxima` | la parada `siguienteId` del viaje actual + `distanciaYEta` desde `posicion` |
| `viajes[]` | todas las `Route` de hoy de ese `driverId`, ordenadas |
| `rastro[]` | puntos de los últimos 6 min, uno cada 30 m o más, máximo 50, del más viejo al más nuevo; `t` en milisegundos |

**Viaje (`viajes[]`)**

| Campo | De dónde |
|---|---|
| `routeId`, `tripId` | `Route.id`, `Route.tripId` |
| `reparto`, `unidad`, `vuelta` | `Trip.reparto`, `Trip.businessUnit`, `Trip.vuelta` |
| `rutas` | `Trip.rutas` si es una lista; si no, `[Trip.reparto]` |
| `estado` | `terminado` si `Route.actualEndTime` o `Route.status = COMPLETED` o `Trip.status` ∈ `COMPLETED`/`RETURNED`; `en_curso` si `actualStartTime` o si alguna parada no está `PENDING`; si no `sin_iniciar` |
| `sinFichar` | `en_curso` pero `actualStartTime` vacío (nadie lo inició y ya hay paradas marcadas) |
| `reordenado` | `Route.reorderedAt != null` |
| `inicio`, `fin` | `Route.actualStartTime`, `Route.actualEndTime` |
| `conteo`, `actualId`, `siguienteId` | `resumenDeParadas(paradas)` (ver 2.5) |

**Parada (`paradas[]`)**

| Campo | De dónde |
|---|---|
| `id` | `Stop.id` |
| `orden`, `ordenPlan` | `Stop.sequence`, `Stop.plannedSequence ?? Stop.sequence` |
| `nombre`, `direccion`, `lat`, `lng` | `Client.name` (o `"Parada N"`), `Client.address`, `Client.latitude`, `Client.longitude` (pueden ser `null`) |
| `estado` | `estadoDeParada(Stop.status)`: `PENDING`→`pendiente`, `ARRIVED`→`en_parada`, `COMPLETED`→`entregada`, `UNDELIVERABLE`→`no_entregada`, `RETRY`→`pospuesta`; cualquier otro → `pendiente` |
| `llegada`, `salida` | `Stop.actualArrival`, `Stop.actualDeparture` |
| `esDeposito` | `Stop.isReturnToBase` |
| `ruta` | `Stop.ruta` |
| `marcadaAM` | metros entre `Stop.llegadaLat/Lng` y el cliente (`distanciaMetros`, `gpsLotes.ts:47`); `null` si falta algo |
| `marcadaLejos` | `marcadaAM > 300` |
| `intentos` | `Stop.retryCount` |
| `motivo` | `Stop.reasonCode` si `no_entregada`; último `retryLog[].reason` si `pospuesta`; si no `null` |

No se mandan fotos, firmas, observaciones ni cajones: son del detalle del viaje, no del mapa.

### 2.4 Las consultas (4, sin N+1)

Ventanas, todas calculadas en el servidor a partir de `ahora = new Date()`:

```ts
const ymd = diaBuenosAires(ahora);                            // '2026-12-14'
const dia = { start: new Date(ymd + 'T00:00:00.000Z'), end: new Date(ymd + 'T23:59:59.999Z') };
const desdeJornada = new Date(ahora.getTime() - 18 * 3600 * 1000);   // "hoy" para el GPS
const desdeReciente = new Date(ahora.getTime() - 6 * 60 * 1000);     // rastro y calidad
```

**C1 — Rutas de hoy con todo lo que cuelga** (Prisma lo resuelve en ~5 consultas fijas, no una por ruta):

```ts
const rutas = await prisma.route.findMany({
    where: { date: { gte: dia.start, lte: dia.end }, driverId: { not: null } },
    orderBy: { id: 'asc' },
    select: {
        id: true, tripId: true, status: true, driverId: true,
        actualStartTime: true, actualEndTime: true, reorderedAt: true,
        driver: { select: { id: true, username: true, fullName: true, role: true } },
        vehicle: { select: { plate: true } },
        trip: { select: {
            id: true, reparto: true, businessUnit: true, driver: true, vehicle: true,
            auxiliar: true, auxiliar2: true, auxiliar3: true,
            status: true, vuelta: true, rutas: true, isManual: true } },
        stops: {
            orderBy: { sequence: 'asc' },
            select: {
                id: true, sequence: true, plannedSequence: true, status: true,
                actualArrival: true, actualDeparture: true, isReturnToBase: true, ruta: true,
                reasonCode: true, retryCount: true, retryLog: true,
                llegadaLat: true, llegadaLng: true,
                client: { select: { name: true, address: true, latitude: true, longitude: true } }
            }
        }
    }
});
```

Las de `trip.isManual === true` se sacan en memoria y van a `viajesSinCelular`.

**C2 — Último punto de hoy de cada chofer** (un salto de índice por chofer, usa `@@index([driverId, timestamp])`):

```ts
const ultimos = await prisma.$queryRaw<any[]>`
    SELECT c.id AS "driverId",
           p."deviceId", p."deviceLabel", p."routeId", p.latitude, p.longitude,
           p.accuracy, p.speed, p.heading, p.timestamp, p."createdAt", p."isActive",
           u.timestamp AS "ultimaSenal", u."createdAt" AS "ultimaLlegada", u.accuracy AS "ultimaPrecision"
    FROM unnest(${driverIds}::text[]) AS c(id)
    LEFT JOIN LATERAL (
        SELECT x."deviceId", x."deviceLabel", x."routeId", x.latitude, x.longitude,
               x.accuracy, x.speed, x.heading, x.timestamp, x."createdAt", x."isActive"
        FROM "DeviceLocation" x
        WHERE x."driverId" = c.id
          AND x.timestamp >= (${desdeJornada}::timestamptz AT TIME ZONE 'UTC')
          AND (x.accuracy IS NULL OR x.accuracy <= 50)
        ORDER BY x.timestamp DESC
        LIMIT 1
    ) p ON true
    LEFT JOIN LATERAL (
        SELECT y.timestamp, y."createdAt", y.accuracy
        FROM "DeviceLocation" y
        WHERE y."driverId" = c.id
          AND y.timestamp >= (${desdeJornada}::timestamptz AT TIME ZONE 'UTC')
        ORDER BY y.timestamp DESC
        LIMIT 1
    ) u ON true
`;
```

`p` = dónde mostrarlo (último punto preciso). `u` = cuándo fue la última señal de cualquier
precisión. Si `driverIds` está vacío no se corre.

**C3 — Lo reciente de TODOS los celulares** (usa `@@index([timestamp])`; con 25 celulares a un punto
cada 2 s son como mucho ~4.500 filas):

```ts
const recientes = await prisma.$queryRaw<any[]>`
    SELECT "deviceId", "deviceLabel", "driverId", "routeId", latitude, longitude,
           accuracy, speed, heading, timestamp, "createdAt", "isActive"
    FROM "DeviceLocation"
    WHERE timestamp >= (${desdeReciente}::timestamptz AT TIME ZONE 'UTC')
    ORDER BY timestamp DESC
    LIMIT 20000
`;
```

De acá salen, en memoria: el rastro, el ritmo, la precisión mediana, la demora, los cortes, cuántos
celulares usa cada chofer, y los **celulares sin viaje** (los que tienen un `driverId` que no está
en C1, o `driverId` vacío).

**C4 — Viajes de hoy que no van a ningún celular:**

```ts
const sueltos = await prisma.trip.findMany({
    where: { date: { gte: dia.start, lte: dia.end },
             OR: [{ isManual: true }, { linkedRoute: null }, { linkedRoute: { driverId: null } }] },
    select: { id: true, reparto: true, driver: true, vehicle: true, businessUnit: true,
              status: true, isManual: true }
});
```

`motivo`: `manual` (es manual), `sin_paradas` (no tiene `Route`), `sin_usuario` (`Route` sin chofer).

**Solo si hace falta** (hay celulares sin viaje con `driverId`): una consulta más para sus nombres,
`prisma.user.findMany({ where: { id: { in: [...] } }, select: { id, username, fullName } })`.
Si un punto viene sin `driverId`, se intenta por etiqueta (`deviceLabel` igual al `username` o al
`fullName` de un chofer de C1, sin distinguir mayúsculas), como hace `index.ts:17214-17234`.

`cortesDeGps(routeIds)` ya existe y se guarda 60 s; se llama con las rutas en curso. La última marca
de parada de cada chofer **no necesita consulta**: sale de las paradas de C1.

Notas para quien lo escriba:
- Fechas en SQL crudo: siempre `(${fecha}::timestamptz AT TIME ZONE 'UTC')`. Nunca `NOW()` ni una
  fecha con zona contra estas columnas (explicado en `index.ts:3567-3570`).
- `$queryRaw` devuelve `timestamp` y `createdAt` como `Date` en UTC. `accuracy`/`speed`/`heading`
  pueden venir `null`.
- Las 4 consultas van juntas con `Promise.all`.
- Guardado de 2 s con "un solo armado a la vez" (si llega otro pedido mientras se arma, espera el
  mismo resultado), igual que `index.ts:4072-4097`. Con `?fresco=1` no se lee lo guardado, pero sí
  se respeta el armado en curso.
- TypeScript del servidor: no usar `Object.entries`, `Object.values`, `padStart`, `flat`,
  `flatMap`, `Object.fromEntries`, `at()`, `replaceAll`. Usar `Map`, `for...of` sobre arrays y
  `Object.keys`.

### 2.5 Las reglas, como funciones puras (`server/src/torreEnVivo.ts`)

Constantes exportadas (para que las pruebas y la pantalla usen las mismas):

```ts
export const PRECISION_MOSTRABLE_M = 50;   // con peor precisión el punto no mueve el marcador
export const PRECISION_EXCELENTE_M = 15;
export const PRECISION_BUENA_M = 35;
export const VIVO_SEG = 20;                // con un dato más nuevo que esto está "en vivo"
export const DEMORADO_SEG = 90;            // venía andando y lleva hasta 90 s callado
export const QUIETO_MS = 2;                // m/s (~7 km/h): por debajo, venía frenando o parado
export const DETENIDO_NORMAL_MIN = 15;
export const DETENIDO_MAXIMO_MIN = 40;
export const DEMORA_BUENA_SEG = 10;        // llegada al servidor − hora del GPS
export const DEMORA_DEBIL_SEG = 30;
export const CORTE_SEG = 30;               // hueco entre dos puntos seguidos...
export const CORTE_M = 150;                // ...en el que se movió más que esto
export const LLEGO_TARDE_SEG = 60;
export const RADIO_PARADA_M = 150;
export const MARCA_LEJOS_M = 300;
export const RASTRO_MIN = 6;
export const RASTRO_ESPACIO_M = 30;
export const RASTRO_MAX = 50;
export const FACTOR_CALLES = 1.35;         // la calle es más larga que la línea recta
export const VELOCIDAD_CIUDAD_KMH = 22;
```

Firmas:

```ts
export interface PuntoVivo {
    deviceId: string; deviceLabel: string | null; driverId: string | null; routeId: number | null;
    lat: number; lng: number; acc: number | null; spd: number | null; hdg: number | null;
    t: Date;            // hora del GPS (DeviceLocation.timestamp)
    recibido: Date;     // llegada al servidor (DeviceLocation.createdAt)
    activo: boolean;    // DeviceLocation.isActive
}

/** Segundos desde el punto. Si llegó al toque vale el reloj del servidor; si llegó tarde, la hora del GPS. */
export function edadDelPunto(ahora: Date, t: Date, recibido: Date): number;

/** true = sirve para mover el marcador (coordenadas válidas y precisión ≤ 50 m o sin dato). */
export function puntoMostrable(p: { lat: number; lng: number; acc: number | null }): boolean;

export type EstadoMovimiento = 'en_movimiento' | 'detenido' | 'sin_datos';
export interface Movimiento { estado: EstadoMovimiento; venia: 'andando' | 'quieto' | null; desde: Date | null }
/** `recientes`: puntos de ese celular, del más viejo al más nuevo. `ultimo`: el de C2 si no hay recientes. */
export function estadoDeMovimiento(recientes: PuntoVivo[], ultimo: PuntoVivo | null, ahora: Date): Movimiento;

/** Huecos de más de CORTE_SEG en los que el camión se movió más de CORTE_M. */
export function contarCortes(puntos: PuntoVivo[]): number;

/** Puntitos del rastro: uno cada 30 m o más, los 50 más nuevos, del más viejo al más nuevo. */
export function ralearRastro(puntos: PuntoVivo[]): { lat: number; lng: number; t: number }[];

export type EstadoParada = 'pendiente' | 'en_parada' | 'entregada' | 'no_entregada' | 'pospuesta';
export function estadoDeParada(status: any): EstadoParada;

export interface Conteo { total: number; entregadas: number; noEntregadas: number; pospuestas: number;
                          enParada: number; hechas: number; faltan: number; sinUbicar: number }
export function resumenDeParadas(paradas: ParadaTorre[]): { conteo: Conteo; actualId: number | null; siguienteId: number | null };

/** El routeId del viaje que hay que mostrar. */
export function elegirViajeActual(viajes: ViajeTorre[]): number | null;

/** Línea recta al destino y minutos aproximados. null si falta un extremo. */
export function distanciaYEta(pos: { lat: number; lng: number } | null,
                              destino: { lat: number | null; lng: number | null } | null): { distanciaM: number | null; etaMin: number | null };

export function situacionDe(u: { posicion: any; movimiento: Movimiento; viaje: ViajeTorre | null }, ahora: Date): Situacion;
export function calidadDeSenal(e: EntradaCalidad): Senal;            // ver sección 3

/** Lo que se emite por socket por cada punto nuevo. */
export function avisoDePosicion(record: any, ahora: Date): AvisoPosicion;

/** TODO el armado. Recibe lo que devolvieron las consultas y devuelve la respuesta. Sin base, sin reloj propio. */
export function armarEnVivo(entrada: {
    rutas: any[]; ultimos: any[]; recientes: any[]; sueltos: any[]; usuariosExtra: any[];
    conectados: string[];                                   // driverIds con la app conectada
    cortesDelDia: Record<number, { puntos: number; cortes: number; seg: number }>;
    gps: { intervaloMs: number; distanciaM: number };
}, ahora: Date): RespuestaTorre;

export function registrarRutasTorre(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    io: any;
    leerConfigGps: () => Promise<{ intervaloMs: number; distanciaM: number }>;
    cortesDeGps: (routeIds: number[]) => Promise<Record<number, { puntos: number; cortes: number; seg: number }>>;
}): void;
```

Reglas, una por una:

**`edadDelPunto`**
```
demora = recibido − t
si demora > 60 s  → edad = ahora − t          (llegó tarde: vale la hora del GPS)
si no             → edad = ahora − recibido   (llegó al toque: vale el reloj del servidor)
nunca menos que 0
```
Así un celular con el reloj 20 s corrido no muestra "hace 22 s" en un punto recién llegado.

**`estadoDeParada` y `resumenDeParadas`**
- El depósito (`esDeposito`) **no entra** en `total`, `hechas` ni `faltan`.
- `hechas` = `entregadas` + `noEntregadas`. `faltan` = `total` − `hechas` (incluye `en_parada` y `pospuesta`).
- `sinUbicar` = paradas sin `lat`/`lng` que todavía faltan.
- `actualId` = la parada `en_parada`; si hay más de una, la de `llegada` más nueva.
- `siguienteId` = la primera por `orden` en `pendiente` o `pospuesta` (misma regla que la app,
  `TrackScreen.tsx:161-171`). Incluye el depósito cuando ya es lo único que queda. **No** saltea las
  que no tienen coordenadas: la lista tiene que decir la verdad aunque el mapa no pueda mostrarla.

**`elegirViajeActual`** (para 2 o 3 viajes en el día)
1. Entre los viajes `en_curso`: el de actividad más reciente (la más nueva entre `inicio` y las
   horas de sus paradas). Cubre el viaje que nadie inició pero ya tiene paradas marcadas.
2. Si no hay ninguno en curso: el primero `sin_iniciar` (por `vuelta` y después por `routeId`).
3. Si todos terminaron: el que terminó último.

Orden de `viajes[]`: terminados por `fin`, después el en curso, después los sin iniciar por `vuelta`.

**`estadoDeMovimiento`**
```
sin ningún punto                                    → sin_datos, venia null
v = velocidad del último punto (spd; si falta, distancia/tiempo contra el anterior)
venia = v < 2 m/s ? 'quieto' : 'andando'
edad ≤ 20 s y v ≥ 1,5 m/s                           → en_movimiento
edad ≤ 20 s y v < 1,5 m/s                           → detenido   (semáforo, maniobra)
edad > 20 s y venia = 'quieto'                      → detenido   (callado porque no se mueve)
edad > 20 s y venia = 'andando'                     → sin_datos  (venía andando y dejó de llegar)
desde = hora del primer punto de la tanda final que quedó a menos de 30 m del último;
        si no hay recientes, la hora del último punto
```
Por qué funciona: con el filtro de 5 m, el último punto antes de frenar casi siempre es lento. Un
camión que venía a 40 km/h y de golpe no manda más es un corte, no una parada.

**`situacionDe`** (una sola frase para saber qué está haciendo)

| `codigo` | Cuándo | `texto` |
|---|---|---|
| `sin_posicion` | no hay posición hoy | "Sin ubicación hoy" |
| `en_parada` | el viaje actual tiene una parada `en_parada` (la marcó el chofer) | "En EP 24 hace 6 min" |
| `en_parada_sin_marcar` | detenido hace 60 s o más, a menos de 150 m de una parada que falta | "Parece estar en EP 24 (sin marcar)" |
| `en_deposito` | a menos de 300 m del depósito (`DEPOSITO` y `RADIO_DEPOSITO_M`, `salidaReal.ts:17-18`) | "En el depósito" |
| `en_camino` | hay `siguiente` y no aplica nada de lo anterior | "En camino a EP 61 · 595 m · unos 2 min" |
| `detenido` | detenido, lejos de sus paradas y del depósito | "Detenido hace 4 min" |
| `terminado` | todos sus viajes cerraron | "Terminó a las 12:20" |

`en_parada` gana aunque el GPS diga otra cosa (lo dijo el chofer). Si la posición está a más de
300 m de esa parada, igual se muestra `en_parada` y la distancia queda a la vista en `proxima`.

**`distanciaYEta`**: `distanciaM` = línea recta (`distanciaMetros`). `etaMin` =
`max(1, redondeo(distanciaM × 1,35 ÷ (22 km/h)))`. Es una estimación y la pantalla lo dice ("unos
2 min"). No gasta cuota de Mapbox.

**`ralearRastro`**: solo puntos mostrables; se camina del más nuevo al más viejo y se guarda uno cada
vez que se aleja 30 m o más del último guardado; se corta en 50; se devuelve del más viejo al más
nuevo. Parado da un solo puntito (no una nube).

### 2.6 Sockets: cómo se actualiza sin pedir todo de nuevo

**Nuevo 1 — `torre:posicion`** (servidor → pantallas que están mirando la Torre)

Se emite en `avisarPosicionEnVivo` (`index.ts:2677`), en el mismo lugar que `location:update`, que
queda igual. Uno por lote (el punto más nuevo), nunca uno más viejo que el último avisado.

```json
{
  "driverId": "0b6f6a52-3c1e-4d0a-9a51-2f1d7c3e8a10",
  "deviceId": "r14_k3j9x0q2ab",
  "routeId": 9123,
  "lat": -34.81234,
  "lng": -58.39121,
  "precisionM": 8,
  "velocidadKmh": 32,
  "rumbo": 147,
  "hora": "2026-12-14T13:05:18.000Z",
  "recibido": "2026-12-14T13:05:19.120Z",
  "edadSeg": 1,
  "mostrable": true
}
```

- `mostrable: false` (precisión 51–100 m): la pantalla **no mueve** el marcador, pero sí anota que
  hubo señal (el contador "hace X s" vuelve a cero).
- La pantalla cuenta la antigüedad desde que **le llegó** el evento: `edadSeg + segundos pasados
  desde que lo recibió`, con su propio cronómetro (`performance.now()`), sin comparar relojes.

**Nuevo 2 — `torre:app`** (servidor → pantallas): `{ "driverId": "...", "conectada": true, "en": "ISO" }`

Se emite cuando la app de un chofer conecta su socket (`join:driver`, `index.ts:18549`) y cuando
el último socket de ese chofer se desconecta (`disconnect`, `index.ts:18562`). No hay que tocar la
app: ya manda `join:driver`. Guardar el `driverId` en `socket.data.driverId` al unirse.
Lectura para el endpoint: `conectados` = los `driverId` cuya sala `driver:<id>` tiene al menos un
socket (`io.sockets.adapter.rooms.get('driver:' + id)`).

Cómo leerlo: **conectada = la app está viva y tiene internet** (seguro). No conectada = no se sabe
(sin red, o Android durmió la app): por sí solo no baja la calidad.

**Nuevo 3 — sala `torre3d`** (pantalla → servidor): `socket.emit('torre:mirar', true | false)`

`true` → `socket.join('torre3d')` y `socket.leave('torre')`. `false` → al revés. `torre:posicion` y
`torre:app` van solo a `torre3d`. Así las posiciones no les llegan a todas las pestañas del
sistema, que es lo que pasa hoy con `location:update` (toda pestaña entra a `torre`,
`index.ts:18545`). La pantalla tiene que volver a mandar `torre:mirar` en cada `connect`
(al reconectar el servidor no se acuerda).

**Se reusan como están**

| Evento | Qué hace la pantalla nueva |
|---|---|
| `stop:updated` `{ stop }` | Busca la parada por `stop.id` dentro del viaje `stop.routeId` y le cambia `estado` (con la misma tabla de `estadoDeParada`), `llegada` y `salida` **en el momento**. Después pide `en-vivo?fresco=1` (con 500 ms de espera para juntar varios) para que contadores, actual y siguiente los recalcule el servidor. |
| `route:updated`, `trip:updated`, `trip:created`, `trip:deleted`, `trips:bulkDeleted` | Pide `en-vivo?fresco=1` (misma espera de 500 ms). |
| `connect` (reconexión) | `torre:mirar` + pedir `en-vivo`. |

**Ritmo de la pantalla**
- Al abrir: `en-vivo` completo.
- Cada **15 s** mientras la pestaña está a la vista: `en-vivo` (pone al día niveles de señal, rastro
  y lo que se haya escapado). Con la pestaña oculta (`document.visibilityState`) no pide; al volver,
  pide en el acto.
- Entre pedido y pedido: posiciones por `torre:posicion`, paradas por `stop:updated`.
- Una posición de un `driverId` que la pantalla no conoce → pedir `en-vivo` (espera de 600 ms).
- Un `torre:posicion` con `hora` más vieja que la que ya tiene esa unidad se ignora.

Cuenta de carga: una pantalla = 4 pedidos por minuto + los de eventos. El límite general es 200 por
minuto por IP (`index.ts:184`); sobra.

### 2.7 Lo único que cambia en `index.ts`

1. Importar: `import { registrarRutasTorre, avisoDePosicion } from './torreEnVivo';`
2. Registrar, al lado del Asistente (`index.ts:313`), pasando funciones flecha para que no importe
   el orden en que están definidas más abajo:
   ```ts
   registrarRutasTorre(app, {
       prisma, requireAuth, io,
       leerConfigGps: () => leerConfigGps(),
       cortesDeGps: (ids: number[]) => cortesDeGps(ids)
   });
   ```
3. En `avisarPosicionEnVivo` (`index.ts:2687`), una línea más:
   `io.to('torre3d').emit('torre:posicion', avisoDePosicion(record, new Date()));`
4. En `io.on('connection')` (`index.ts:18538-18563`): guardar `socket.data.driverId` en
   `join:driver` y emitir `torre:app`; emitir `torre:app` con `conectada:false` en `disconnect` si
   la sala del chofer quedó vacía; y el manejador de `torre:mirar`.

No se cambia el esquema de la base. No hace falta `prisma db push`.

---

## 3. Calidad de señal

### 3a. Con servidor + web, sin tocar la app

**Qué se mide** (todo sale de `DeviceLocation` y de los sockets que ya existen):

| Medida | Cómo | Campo |
|---|---|---|
| Hace cuánto no llega nada | `edadDelPunto` sobre la última señal de cualquier precisión (`u` de C2) | `sinDatosSeg` |
| Precisión | mediana de `accuracy` de los puntos de los últimos 2 min; si no hay, la del último punto | `precisionM` |
| Ritmo en movimiento | mediana de segundos entre puntos seguidos de los últimos 2 min, solo tramos a ≥ 2 m/s | `ritmoSeg` |
| Puntos del último minuto | cantidad con `t` en los últimos 60 s; esperados = `60 ÷ intervaloSeg` si está en movimiento, 0 si está detenido | `puntosUltMin`, `esperadosUltMin` |
| Demora de red | mediana de `createdAt − timestamp` de los últimos 2 min (negativos = 0) | `demoraSeg` |
| Cortes recientes | `contarCortes` sobre los últimos 6 min | `cortes` |
| Cortes del día | `cortesDeGps` (ya existe) | `delDia` |
| App conectada | sala `driver:<id>` | `celular.appConectada` |
| Marcó paradas sin GPS | última marca de parada del chofer hoy (sale de C1) vs. última señal | `causa: 'sin_gps'` |

**Tabla de decisión de `calidadDeSenal`** (gana la primera fila que se cumple):

| # | Condición | `nivel` | `causa` | `detalle` (ejemplo) |
|---|---|---|---|---|
| 1 | Unidad `terminado`, o `sin_iniciar` que hoy no mandó nada | `no_aplica` | `terminado` / `sin_arrancar` | "Terminó a las 12:20" / "Todavía no arrancó" |
| 2 | Hoy no mandó ningún punto y el viaje está en curso | `sin_senal` | `nunca` (o `sin_gps` si marcó paradas) | "Hoy no mandó ubicación" |
| 3 | Marcó una parada más de 10 min **después** de la última señal | `sin_senal` | `sin_gps` | "Marcó una parada hace 12 min pero no manda ubicación: GPS apagado, permiso quitado o ahorro de batería" |
| 4 | `venia = andando` y `sinDatosSeg > 90` | `sin_senal` | `sin_gps` si `appConectada`, si no `cortado` | "Venía andando y hace 4 min que no llega nada" |
| 5 | `venia = andando` y `sinDatosSeg` entre 21 y 90 | `debil` | `demorado` | "Hace 45 s que no llega un punto" |
| 6 | `venia = quieto` y detenido más de 40 min | `debil` si `appConectada`, si no `sin_senal` | `detenido_largo` | "Detenido hace 52 min, sin novedades" |
| 7 | `venia = quieto` y detenido entre 15 y 40 min | `buena` si `appConectada`, si no `debil` | `detenido_largo` | "Detenido hace 22 min" |
| 8 | `venia = quieto` y detenido entre 21 s y 15 min | la de la fila 9-11 si `appConectada`; si no, como mucho `buena` | `detenido` | "Detenido hace 7 min · la app está conectada" |
| 9 | En vivo, precisión ≤ 15 m, demora ≤ 10 s, 0 cortes, ritmo ≤ 3 × intervalo | `excelente` | `ok` | "Llega un punto cada 2 s · precisión 8 m" |
| 10 | En vivo, precisión ≤ 35 m, demora ≤ 30 s, hasta 1 corte | `buena` | `ok`, `ritmo_bajo` o `impreciso` | "Precisión 28 m" |
| 11 | En vivo, cualquier otro caso | `debil` | `impreciso`, `atrasado` o `cortes` | "Los puntos llegan con 40 s de atraso" |

Aclaraciones:
- "En vivo" = `sinDatosSeg ≤ 20`.
- La fila 8 es la que arregla el gris de hoy: **un camión parado en una escuela sigue en Buena o
  Excelente**, con la palabra "Detenido" y el tiempo. No se pone gris.
- Los umbrales son un punto de partida. Están en constantes para poder ajustarlos después de mirar
  dos o tres días de operación real.
- `texto`: "Excelente", "Buena", "Débil", "Sin señal", "—" (para `no_aplica`).

**Filtros para no mostrar puntos malos**
- Al guardar (ya existe, no se toca): precisión > 100 m, saltos imposibles, repetidos
  (`gpsLotes.ts`).
- Para mostrar (nuevo, uno solo para consulta y socket): precisión > 50 m no mueve el marcador
  (`puntoMostrable` / `mostrable`). Se termina la diferencia entre el socket y la consulta.
- Parado no tiembla: si la unidad está `detenido` y llega un punto a menos de
  `max(precisionM, 15 m)` de donde está dibujada, la pantalla no la mueve (solo actualiza la hora).
- El círculo de precisión se puede dibujar con `precisionM`: es la forma honesta de mostrar un
  punto de 40 m.

**Suavizado y pegado a calle**
- **Pegado a calle en vivo: no.** Con un punto suelto por camión Mapbox no sabe de dónde venía;
  hoy además van todos los camiones en el mismo pedido (ver 1.7 punto 3). Confunde y gasta cuota.
  La Torre nueva no llama a `/control/snap-to-roads`, ni a `/control/map-matching-batch`, ni a
  `/tracking/recorrido-vivo` (no hay líneas). Cuota de Map Matching que queda en uso: solo el
  recorrido de viajes cerrados (HDR), que es un pedido cada 100 puntos una sola vez por viaje.
- **Suavizado que no miente:** la pantalla desliza el marcador del punto anterior al nuevo en el
  tiempo real que hubo entre los dos (como hoy, `plan.html:4093-4097`). Son puntos reales separados
  2 s. No se adivina hacia adelante.
- **Rumbo:** el del GPS (`rumbo`), que solo viene cuando hay velocidad. Parado se conserva el último.

**Detenido en parada vs. en camino**: `situacion` (2.5). Combina lo que marcó el chofer con lo que
dice el GPS, y avisa cuando el camión parece estar en una escuela que no marcó.

**Distancia y tiempo a la próxima**: `proxima.distanciaM` y `proxima.etaMin` (2.5), sin cuota.

### 3b. En la app (etapa separada, opcional, la decide juanma)

Punto de partida, verificado en el código: la app ya usa servicio en primer plano
(`TrackScreen.tsx:860-863`, permisos en `mobile/app.config.ts:51-57`, plugin en `82-89`), ya manda
todos los puntos con su hora, ya guarda hasta 6.000 sin señal, ya manda lo más nuevo primero y ya
tiene un solo envío a la vez (`gpsLote.ts`). Las actualizaciones por OTA entran mientras la versión
siga en `1.0.0` (`app.config.ts:12`, `runtimeVersion: appVersion`, línea 19) y no se agregue ninguna
librería nativa. Hoy **no** están instaladas `expo-battery`, `expo-network`, `expo-device` ni
NetInfo (`mobile/package.json`).

| # | Mejora | Beneficio | Riesgo | ¿APK nuevo? | Recomendación |
|---|---|---|---|---|---|
| B1 | **Latido cuando está parado:** una segunda tarea de ubicación (`startLocationUpdatesAsync` con otro nombre, `Accuracy.Balanced`, `timeInterval: 60000`, `distanceInterval: 0`) que entrega un punto por minuto aunque no se mueva, y lo mete en la misma cola de lotes | Termina la duda "detenido o muerto": parado, llega un punto por minuto. Con eso, 3 min callado + app conectada = problema de GPS seguro | Medio-bajo. Es una tarea de fondo nueva. Suma ~60 puntos por hora parado (nada comparado con 1.800 por hora andando). No toca la tarea principal ni su intervalo | No (usa `expo-location` y `expo-task-manager` que ya están) | **Sí, con piloto en 2 celulares una semana.** Prendido desde el servidor (`gps_config.latido: 'ninguno' \| 'todos' \| [driverId]`, igual que `lotes` y `autoInicio`, `index.ts:2695-2711`) para poder apagarlo sin otra OTA |
| B2 | **Aviso de estado** dentro del mismo lote (`estado: { permiso, permisoFondo, ubicacionPrendida, gps, red, enCola, appEnPrimerPlano, actualizacion }`, como mucho una vez por minuto) y por el socket que ya tiene (`socket.emit('app:estado', …)`) al conectar, al volver a primer plano y al marcar una parada | La Torre puede decir **por qué** no hay señal: "GPS apagado", "sin permiso de ubicación todo el tiempo", "180 puntos esperando para salir" | Bajo. Solo lectura de `Location.getProviderStatusAsync`, `getForegroundPermissionsAsync`, `getBackgroundPermissionsAsync`, `AppState`, largo de la cola y `Updates.updateId`. Todo en `try/catch`. El servidor de hoy ignora campos que no conoce | No | **Sí**, junto con B1. Del lado del servidor: un mapa en memoria por celular, sin tocar la base |
| B3 | Mandar `mocked` (GPS falso) en cada punto | Detecta apps de ubicación falsa | Bajo | No | Opcional, barato |
| B4 | Arreglar el semáforo de la app: hoy "hay cola" mira la cola vieja (`getPendingLocationCount`, `api.ts:265`), no la de lotes (`puntosEnCola`, `gpsLote.ts:190`) | El chofer ve si su ubicación está saliendo | Bajo | No | Sí, es una línea |
| B5 | Acortar la pausa después de un fallo (hoy 15 s, `gpsLote.ts:97`) a 5 s cuando la cola es corta | Recupera antes tras un microcorte | Bajo-medio: es justo la zona del incidente del 20-nov (envíos apilados). Mantener SIEMPRE un solo envío a la vez | No | Solo después de ver B1 y B2 andando |
| B6 | `Accuracy.BestForNavigation` en vez de `High` | **Ninguno en Android:** las dos piden lo mismo (`PRIORITY_HIGH_ACCURACY`, `LocationHelpers.kt:125`) | En iPhone gasta más batería | No | **No hacerlo** |
| B7 | Mandar el último punto también por socket, además del lote | Medio segundo menos con buena señal; con mala señal el socket sufre igual | Medio: la tarea de fondo puede correr sin la pantalla montada (sin socket), y un punto por dos caminos pide cuidado para no duplicar | No | **No por ahora** |
| B8 | Nivel de batería, si está cargando, modo ahorro y **si la app está bajo optimización de batería** (`expo-battery`) | Explica las muertes de GPS de Xiaomi/Samsung/Motorola, que hoy solo se le piden al chofer a ciegas (`TrackScreen.tsx:931`) | Bajo en código, pero es librería nativa | **Sí** | Anotarlo para el próximo APK |
| B9 | Tipo de red (wifi / datos / sin red) (`expo-network` o NetInfo) | Separa "sin datos móviles" de "GPS apagado" | Bajo | **Sí** | Próximo APK |
| B10 | Servicio en primer plano | Ya está | — | — | Nada que hacer |
| B11 | Cambiar intervalo o distancia | — | Alto | No (es config del servidor) | **No tocar: queda 2 s / 5 m.** El 20-nov, 1 s / 0 m colgó apps 3 horas |

Orden sugerido para la OTA: B2 + B4 primero (no cambian cómo se toma el GPS), y B1 después, prendido
solo para 2 choferes desde el servidor.

Qué gana la Torre con cada etapa:

| Pregunta del operador | Solo servidor + web | Con B1 + B2 |
|---|---|---|
| ¿Dónde está? | Sí, con precisión y hora reales | Igual |
| ¿Está parado o se cortó? | Se deduce (casi siempre bien) | Se sabe |
| ¿Por qué no manda? | "La app está conectada pero no manda ubicación" / "marca paradas sin GPS" | "GPS apagado" / "permiso quitado" / "en cola" |
| ¿La app está viva? | Sí, por el socket | Sí |

---

## 4. Riesgos y casos borde

| Caso | Qué pasa hoy | Qué hace el contrato nuevo |
|---|---|---|
| **Celular sin viaje** (reporta pero su usuario no tiene ruta hoy) | Aparece como "GPS · sin viaje" mezclado con los demás | Va aparte en `celularesSinViaje` (solo los que mandaron en los últimos 6 min). La pantalla decide si los muestra apagados o los esconde |
| **Viaje con celular que no reporta** | Desaparece del mapa | Está en `repartos` con `posicion: null` o con la última posición y `senal.nivel = 'sin_senal'`. Sus paradas se ven igual |
| **Viaje manual o sin paradas cargadas** | No aparece | `viajesSinCelular`, con el motivo |
| **2 o 3 viajes en el día** | Toma la ruta de mayor id | Una sola unidad, `viajes[]` con todos, `viajeActual` por actividad real. El nombre del reparto cambia con el viaje |
| **Viaje que nadie inició pero tiene paradas marcadas** | Figura sin iniciar | `estado: 'en_curso'`, `sinFichar: true` |
| **Mismo reparto con dos choferes** (vuelta 1 y 2 con cuentas distintas) | Dos camiones "R6" sin explicación | Dos unidades, cada una con su chofer y su vuelta |
| **Un chofer con dos teléfonos** | Dos camiones | Una unidad; `celularesHoy: 2`; se usa el punto más nuevo |
| **Otro chofer usa el mismo teléfono** | El camión cambia de dueño sin aviso | La unidad es el usuario: cada uno tiene la suya |
| **Parada sin coordenadas** | No existe para el mapa ni para "la próxima" | En la lista con `lat: null`; cuenta en `sinUbicar`; puede ser la `siguiente` (con `distanciaM: null`) |
| **Parada marcada lejos (> 300 m)** | Solo se ve en el historial | `marcadaAM` y `marcadaLejos: true` |
| **Parada pospuesta** | Se ve como pendiente común | `estado: 'pospuesta'`, `intentos`, `motivo`, y `ordenPlan` distinto de `orden` |
| **El chofer reordenó** | Aviso suelto | `reordenado: true` y `ordenPlan` por parada |
| **Reloj del celular corrido** | "hace 42 días" o "hace 22 s" falsos | La antigüedad usa la hora de llegada al servidor cuando el punto llegó al toque |
| **Reloj de la PC corrido** | Afecta "hace X s" | No afecta: la pantalla solo cuenta tiempo transcurrido |
| **Puntos viejos que llegan juntos** (el celular recuperó señal) | Ya resuelto: no mueven el camión para atrás (`index.ts:2681-2683`) | Igual. El rastro se completa en el siguiente `en-vivo` (≤ 15 s) |
| **Después de las 21:00** | `/fleet/locations` pasa a mañana | Día de Buenos Aires |
| **Viaje de ayer que quedó abierto** | Depende del panel | No entra (no es de hoy). Su celular, si reporta, sale en `celularesSinViaje` |
| **Cuentas de prueba** | Mezcladas | `dePrueba: true`; la pantalla las esconde por defecto |
| **Servidor recién reiniciado** | — | Nada se pierde: los datos salen de la base. `appConectada` vuelve sola cuando las apps reconectan (segundos) |
| **Socket sin autenticación** | Cualquiera que conecte recibe posiciones | No empeora, y mejora un poco: `torre:posicion` va solo a quien pidió `torre:mirar`. Cerrarlo del todo (token al conectar) es otra tarea |
| **`driverId` vacío en puntos de apps viejas** | Se intenta por etiqueta | Igual (por etiqueta); si no, `celularesSinViaje` |

**Rendimiento (25 repartos × 25 paradas)**
- Respuesta: ~625 paradas × ~230 bytes + 25 × 50 puntitos ≈ 200 KB sin comprimir. El servidor ya
  comprime (`compression`, `index.ts:105`): viajan unos 30 KB. Cada 15 s por pantalla.
- Base: C1 son ~5 consultas fijas; C2 son 50 saltos de índice; C3 lee como mucho ~4.500 filas por
  índice de hora; C4 es chica. Con el guardado de 2 s, tres pantallas abiertas cuestan lo mismo que
  una.
- Armado en memoria: unos miles de puntos y 625 paradas; tiene que tardar menos de 50 ms (se prueba).
- Socket: como mucho un `torre:posicion` por lote por celular (~12 por segundo con todos andando),
  solo a las pantallas con la Torre abierta. Hoy van a todas las pestañas.
- Mapbox: la Torre nueva no hace ningún pedido a Mapbox desde el servidor. Solo carga el mapa en el
  navegador.

**No romper lo que usan otras pantallas** (lo que hoy vive en el bloque de la Torre, `plan.html` ~8729-10560):

| Qué | Quién más lo usa | Regla |
|---|---|---|
| `getMapboxToken`, `ensureMapboxLoaded` (`plan.html:8732`, `8748`) | HDR (`plan.html:33776-33778`), ficha de cliente, buscador de direcciones (`13118`, `13151`, `13410`, `15877`, `15918`, `16645`, `16672`) | **No mover ni borrar** |
| `checkExpiryAlerts`, `loadGoogleMapsScript`, `loadVrpClustererModule` | Flota, VRP (`plan.html:5712`, `11782`, `23697`, `23730`, `24340`) | No tocar |
| `loadControlLiveData`, `loadControlTrailAndSummary` | Al iniciar un viaje desde la planilla (`plan.html:30595-30601`), el refresco general (`27536`), los sockets (`3969-3999`, `4112`) | Si se retira la Torre vieja, dejar estas funciones (aunque sea vacías) o ajustar esos llamados. Todos preguntan antes si `#view-control` está a la vista |
| `startControlAutoRefresh` / `stopControlAutoRefresh` | `showSection` (`plan.html:23878-23884`) | Ídem |
| `startAllActiveRoutesPolling` / `stopAllActiveRoutesPolling` | `showSection` (`plan.html:5720-5723`), cierre de sesión (`5375`) | Ídem |
| `GET /control/driver-status` | Pantalla "Estado de Choferes" (`plan.html:5814`), aviso al finalizar un viaje (`30502`, `30537`) | No tocar el endpoint |
| `GET /history/*`, `POST /history/routes/:id/recorrido` | HDR (`plan.html:33597`, `33655`, `33853`) | No tocar |
| `GET /tracking/locations` | `client/src/components/TrackingManager.tsx:146` | No tocar |
| `location:update`, `location:own` | Torre vieja; la app (`location:own`) | No tocar |
| `POST /tracking/lote`, `/tracking/location`, `/tracking/config` | Todos los celulares | **No tocar en la etapa de servidor + web** |

---

## 5. Pruebas que se corren sin base de datos

Archivo nuevo `server/scripts/probar_torre_en_vivo.ts`, con el mismo molde que
`server/scripts/probar_gps_lotes.ts` (`esperar(que, ok, detalle)`, termina en "TODO OK" o sale con
código 1). Se corre con `cd server && npx ts-node scripts/probar_torre_en_vivo.ts`. No abre la base
ni la red. Usa una hora fija: `const ahora = new Date('2026-12-14T13:05:20.412Z')`.

**Antigüedad y filtros**
1. `edadDelPunto`: punto con hora del GPS 25 s atrás pero llegado hace 1 s → 1 (no 25).
2. `edadDelPunto`: punto de hace 5 min llegado recién → 300.
3. `edadDelPunto`: hora del GPS 20 s en el futuro → nunca negativo.
4. `puntoMostrable`: precisión 8 → sí; 50 → sí; 51 → no; `null` → sí; (0, 0) → no; latitud 95 → no.

**Movimiento**
5. Puntos cada 2 s a 30 km/h, último hace 2 s → `en_movimiento`, `venia: 'andando'`.
6. Frena (últimos puntos a 0,5 m/s) y 4 min de silencio → `detenido`, `venia: 'quieto'`, `desde` ≈ hora del último tramo quieto.
7. Venía a 40 km/h y 45 s de silencio → `sin_datos`, `venia: 'andando'`.
8. Sin velocidad en los puntos (`spd: null`): se calcula con distancia y tiempo y da lo mismo que 5 y 6.
9. Sin recientes y con `ultimo` de hace 30 min a 0 m/s → `detenido`, `desde` = hora de ese punto.
10. Sin ningún punto → `sin_datos`, `venia: null`.

**Calidad de señal** (una prueba por fila de la tabla de 3a)
11. Terminado → `no_aplica`.
12. En curso y hoy nunca mandó → `sin_senal` / `nunca`.
13. Marcó una parada 12 min después de la última señal → `sin_senal` / `sin_gps`.
14. Venía andando, 4 min callado, app conectada → `sin_senal` / `sin_gps`; app no conectada → `cortado`.
15. Venía andando, 45 s callado → `debil` / `demorado`.
16. Detenido 7 min, app conectada, precisión 12 m → `buena` o `excelente`, `causa: 'detenido'` (**no** `sin_senal`: es la regresión del gris).
17. Detenido 7 min, app no conectada → como mucho `buena`.
18. Detenido 22 min sin app → `debil`; con app → `buena`.
19. Detenido 52 min sin app → `sin_senal`; con app → `debil`.
20. En vivo, precisión 8 m, demora 1 s, sin cortes, ritmo 2 s → `excelente`.
21. En vivo, precisión 28 m → `buena`.
22. En vivo, precisión 45 m → `debil` / `impreciso`.
23. En vivo, puntos que llegan con 40 s de atraso → `debil` / `atrasado`.
24. En vivo con 2 cortes en 6 min → `debil` / `cortes`.
25. `contarCortes`: un hueco de 40 s con 400 m recorridos cuenta 1; un hueco de 5 min sin moverse cuenta 0.

**Paradas**
26. `estadoDeParada`: los 5 estados, en minúsculas también, y uno desconocido → `pendiente`.
27. `resumenDeParadas` con el viaje R6 del ejemplo → `total 6, entregadas 2, noEntregadas 1, pospuestas 1, hechas 3, faltan 3, sinUbicar 1`, `siguienteId 55017`.
28. La siguiente **no** es una `no_entregada` aunque esté antes en el orden (regresión de `/fleet/locations`).
29. La siguiente puede ser una parada sin coordenadas.
30. Con una `en_parada`: `actualId` es esa y la siguiente es la primera pendiente.
31. Todas resueltas menos el depósito → la siguiente es el depósito; con el depósito también resuelto → `null`.
32. El depósito no suma en `total`, `hechas` ni `faltan`.

**Viajes**
33. `elegirViajeActual`: [terminado, sin iniciar con paradas marcadas, sin iniciar] → el del medio, y sale `sinFichar: true`.
34. Dos en curso → el de actividad más nueva.
35. Ninguno arrancó → el de menor `vuelta`.
36. Todos terminados → el que cerró último; la unidad queda `terminado`.

**Distancia, situación y rastro**
37. `distanciaYEta` de (-34.81234, -58.39121) a (-34.8071, -58.3899) → 595 m (±2) y 2 min.
38. `distanciaYEta` con destino sin coordenadas → los dos `null`.
39. `situacionDe`: a 100 m del depósito → `en_deposito`; con parada marcada → `en_parada`; detenido 2 min a 80 m de una pendiente → `en_parada_sin_marcar`; andando → `en_camino`; detenido lejos de todo → `detenido`.
40. `ralearRastro`: 180 puntos cada 2 s a 30 km/h → como mucho 50, separados 30 m o más, del más viejo al más nuevo, el último es el más nuevo.
41. `ralearRastro`: 60 puntos temblando en 8 m → 1 puntito.
42. `ralearRastro`: ignora los de precisión 80 m.

**Armado completo (`armarEnVivo`)**
43. Con los datos del ejemplo de 2.2 → 3 unidades, y `resumen` cierra: `enViaje + sinIniciar + terminados = repartos`; la suma de `senal` = `repartos`; `hechas + faltan = total`.
44. El día: con `ahora = 2026-12-15T01:30:00Z` (22:30 del 14 en Buenos Aires) → `dia = '2026-12-14'`.
45. Dos `deviceId` con el mismo `driverId` → una unidad, `celularesHoy: 2`, posición del más nuevo.
46. Un celular con `driverId` que no tiene ruta → en `celularesSinViaje`, no en `repartos`.
47. Punto sin `driverId` con `deviceLabel` igual al `username` de un chofer con ruta → se le asigna.
48. Viaje manual → en `viajesSinCelular` con `motivo: 'manual'`, no en `repartos`.
49. Cuenta `juan` → `dePrueba: true`.
50. La salida pasa por `JSON.stringify` sin `NaN` ni `undefined` en campos numéricos, y toda fecha es ISO o `null`.
51. Rendimiento: 25 unidades × 25 paradas × 180 puntos → `armarEnVivo` en menos de 50 ms y el JSON en menos de 400 KB.

**Evento de socket**
52. `avisoDePosicion`: fila con `speed: 8.9` → `velocidadKmh: 32`; `heading: 147` → `rumbo: 147`.
53. `avisoDePosicion`: `speed: 0.4`, `heading: 0` → `rumbo: null`.
54. `avisoDePosicion`: `accuracy: 80` → `mostrable: false`.

**El endpoint, con una base de mentira** (como la parte 7 de `scripts/probar_asistente.ts`: Express en
`127.0.0.1` con puerto libre, un `prisma` falso con `route.findMany`, `trip.findMany`,
`user.findMany` y `$queryRaw` que devuelven listas fijas, un `io` falso)
55. Sin token → 401. Con token de rol `DRIVER` → 403. Con token de oficina → 200 y `version: 1`.
56. Dos pedidos seguidos → las consultas se corren una sola vez; con `?fresco=1` se vuelven a correr.
57. Si una consulta falla → 500 con `{ error }` y el pedido siguiente funciona (no queda trabado).

**Que no se rompió nada**
58. `cd server && npx tsc --noEmit` compila (no toca la base).
59. Siguen pasando `probar_gps_lotes.ts`, `probar_gps_de_viaje.ts`, `probar_recorrido_real.ts` y `probar_asistente.ts`.
60. Búsqueda de texto: `index.ts` sigue teniendo `/api/v1/fleet/locations`, `/api/v1/control/active-routes`, `/api/v1/control/driver-status`, `/api/v1/tracking/recorrido-vivo/:id`, `/api/v1/history/routes/:id` y el `emit('location:update'`; `planificacion.html` sigue definiendo `getMapboxToken` y `ensureMapboxLoaded`.
61. Búsqueda de texto: el código nuevo de la Torre no llama a `snap-to-roads`, `map-matching-batch` ni `recorrido-vivo`, y no agrega ninguna capa de tipo `line` al mapa.

Para el agente que hace de usuario: el JSON de 2.2 sirve de maqueta. Guardado como archivo de
ejemplo, la pantalla se puede ver completa en la vista previa estática (`static-r14`, puerto 3003),
que no tiene API.

---

## 6. Dudas abiertas

1. **Umbrales de calidad** (15 / 35 / 50 m; 20 / 90 s; 15 / 40 min): son un punto de partida
   razonado, no medido. No se leyó la base (regla de la etapa). Conviene revisarlos con dos o tres
   días reales.
2. **Valor real de `gps_config` en producción:** se toma 2 s / 5 m y modo lotes para todos, como
   está informado. No se verificó en la base. Si algún celular sigue en el camino viejo (un punto
   cada 5 s / 15 m), `esperadosUltMin` y `ritmoSeg` se calculan con la config general y le van a
   marcar ritmo bajo.
3. **¿La unidad es el celular o el reparto?** Se eligió el celular (usuario de la app), que es lo que
   pidió juanma ("dónde está cada celular"). Si un reparto lo hacen dos choferes con dos cuentas el
   mismo día, salen dos unidades.
4. **Terminados y sin iniciar:** el contrato los trae siempre. Si se dibujan, se atenúan o van solo
   en la lista, es decisión de diseño.
5. **Tiempo a la próxima parada:** es línea recta × 1,35 a 22 km/h. Si se quiere tiempo por calles
   hay que usar Mapbox (gasta cuota de Directions o Matrix). No está propuesto.
6. **Rastro:** 6 min y hasta 50 puntitos por reparto. Si se quiere más largo, cambia `RASTRO_MIN`
   y `RASTRO_MAX` (más filas en C3).
7. **Torre vieja:** ¿se reemplaza o conviven un tiempo? Si se retira, se puede apagar el pegado a
   calle cada 45 s y bajar el gasto de Map Matching. Mientras conviva, sigue gastando.
8. **Socket abierto:** hoy cualquiera que conecte al socket recibe las posiciones. Pedir token al
   conectar es un cambio aparte que toca también la app.
9. **Etapa de la app (B1, B2, B4):** necesita publicar OTA y un piloto. La decide juanma. Todo lo de
   las secciones 2 y 3a funciona sin eso.
10. **Celulares con la app sin actualizar:** si alguno no manda `driverId`, se lo une por la etiqueta;
    no se sabe cuántos hay sin mirar la base.
