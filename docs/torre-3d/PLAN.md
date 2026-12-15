# Torre de Control 3D — PLAN de ejecución

Plan único para quienes ejecutan (Opus), revisan (Sonnet) y prueban como usuario (Haiku).
Fecha: 14-dic-2026. Estado: cerrado, listo para ejecutar.

Rutas relativas a `Sistema-logistico-real-de-catorce/`. `index.ts` = `server/src/index.ts`.
`plan.html` = `server/public/planificacion.html`. `plan.css` = `server/public/css/planificacion.css`.
"Doc 01" = `docs/torre-3d/01-datos-y-senal.md`. "Doc 02" = `docs/torre-3d/02-diseno.md`.

---

## 0. Cómo se usa este documento

- Son tres documentos. **Este manda.** El Doc 01 tiene el detalle de datos y señal (consultas,
  reglas, 61 pruebas). El Doc 02 tiene el detalle de la pantalla (medidas, colores, textos).
- Si algo de acá no coincide con el Doc 01 o el Doc 02, **vale lo de acá**. Las diferencias están
  listadas en la sección 4 para que nadie las descubra a mitad de camino.
- Cada paquete (sección 9) dice qué leer. Nadie necesita volver a investigar el código: las
  referencias `archivo:línea` de los tres documentos se verificaron contra el código el 14-dic-2026.

**Índice:** 1 Objetivo · 2 Decisiones · 3 Lo verificado · 4 Diferencias con los Doc 01 y 02 ·
5 Contrato de datos · 6 La web por dentro · 7 Qué se ve · 8 Demo · 9 Paquetes (A, B, E, C, D, F, G) ·
10 Criterios de aceptación · 11 Guion del usuario de prueba · 12 Riesgos y vuelta atrás ·
13 Lo que decide juanma.

**Reglas duras (valen para todos los paquetes)**

1. `server/.env` apunta a la base de PRODUCCIÓN. **Nunca** correr `prisma db push`, `migrate`,
   `db execute`, `npm run dev`, `npm start` ni `ts-node src/index.ts`. No leer `.env`. Ningún script
   de prueba importa `../src/index`.
2. No iniciar sesión en ningún lado. No tocar contraseñas ni claves.
3. En el mapa nuevo **no hay líneas**: ni recorrido planificado ni traza. Solo puntos.
4. Mapbox GL JS 3.7.0 (ya está en la página). Nada de Leaflet ni Google en esta pantalla.
5. TypeScript del servidor (`target es2016`, sin `lib`): no usar `Object.entries`, `Object.values`,
   `Object.fromEntries`, `padStart`, `padEnd`, `Array.flat`, `flatMap`, `at()`, `replaceAll`. Usar
   `Map`, `for...of` y `Object.keys`.
6. Movimiento en la web: se animan llegadas, nunca re-dibujos; nunca el `transform` del elemento de
   un marcador o popup de Mapbox (se anima un hijo); nunca un `transform` en `#view-*`; menos de
   300 ms salvo lo "de ambiente"; se respeta `prefers-reduced-motion` y `html[data-r14-motion="off"]`.
7. La pantalla nueva solo hace pedidos `GET`.
8. Cada archivo tiene **un solo dueño** (sección 9). Nadie edita un archivo que no es suyo. Si a un
   paquete le falta algo de otro, lo anota en su cierre; no lo arregla.
9. Los paquetes **no hacen commit ni push**. Se publica al final, cuando la revisión y la prueba de
   usuario estén bien.
10. La app del celular **no se toca** en la etapa 1. No se cambia el GPS de 2 s / 5 m.

---

## 1. Objetivo y lo que queda fuera

**El pedido de juanma:** un mapa en 3D donde se vea fácil dónde está cada celular (reparto), qué
paradas tiene en el día, por cuál va, cuántas le faltan y en qué orden; con la mejor señal posible,
en vivo, preciso, fácil de analizar, **sin líneas**: solo los puntos del reparto.

**Lo que se entrega (etapa 1, servidor + web):**

1. Una pantalla nueva en `#control` (la Torre de Control de siempre), que entra entera en la
   ventana: lista de repartos a la izquierda, mapa 3D a la derecha.
2. Cada celular es un alfiler con el nombre del reparto y el avance ("R6 · 7/12"), clavado en el
   punto exacto del GPS. Parado en una escuela se ve a color y dice dónde está; ya no se pone gris.
3. Al elegir un reparto: sus paradas numeradas en orden en el mapa, cuál sigue, cuántas faltan, y
   la misma lista al costado con horas.
4. Señal en 4 niveles (Excelente, Buena, Débil, Sin señal) con el porqué, la precisión en metros,
   hace cuánto llegó el último punto y la velocidad.
5. Cero líneas. Solo puntos: el celular, sus paradas y, si se quiere, un rastro de puntitos de los
   últimos 6 minutos.
6. Una página suelta `torre.html` (para un televisor) con modo demostración `?demo=1`, que funciona
   sin base y sin iniciar sesión.
7. Un botón para volver a la Torre anterior en un clic, por si algo falla.

**Etapa 2 (aparte, opcional, la decide juanma):** dos mejoras en la app del celular que llegan por
actualización (OTA): un "latido" de un punto por minuto cuando el camión está parado y un aviso de
estado (GPS apagado, permiso quitado, puntos en cola). Detalle en 9.G.

**Queda fuera (no se hace en este trabajo):**

- Cambios en la base de datos (no hay ninguno).
- Tocar `/tracking/lote`, `/tracking/location`, `/tracking/config`, `/fleet/locations`,
  `/control/active-routes`, `/control/driver-status`, `/tracking/recorrido-vivo`, `/history/*`.
- La pantalla "Estado de Choferes" y el HDR (historial de rutas). El HDR sigue dibujando el
  recorrido de viajes cerrados con línea: es otra pantalla (ver sección 13).
- Borrar el código de la Torre vieja (queda dormido; se borra en una limpieza aparte).
- Tiempo a la próxima parada por calles (gastaría cuota de Mapbox): es una estimación.
- Cerrar con contraseña los avisos de socket viejos (`location:update`, `stop:updated`): toca la app.
- Batería y tipo de red del celular (piden instalar un APK nuevo).
- Sonido al perder señal. Horario planificado por parada ("atraso" contra un horario).

---

## 2. Decisiones cerradas

| # | Decisión | Por qué |
|---|---|---|
| D1 | **La unidad del mapa es el celular = el usuario de la app** (`driverId`, clave `u-<driverId>`). Se muestra con el nombre del reparto del viaje que está haciendo. | Es lo que pidió juanma ("dónde está cada celular") y termina con los camiones duplicados cuando cambian de teléfono. |
| D2 | **Una sola lectura:** `GET /api/v1/torre/en-vivo`, con sesión y solo para cuentas de oficina. | Hoy la pantalla arma lo mismo con 4 pedidos que usan reglas distintas y no coinciden. |
| D3 | **Módulo nuevo `server/src/torreEnVivo.ts`** (funciones puras + registro). En `index.ts` van **3 toques**: un import, un registro y una línea en `avisarPosicionEnVivo`. Los sockets los engancha el módulo con su propio `io.on('connection')`. | `index.ts` tiene 19.000 líneas; no se le suma lógica. El bloque de sockets de `index.ts:18538` no se toca. |
| D4 | **Sin cambios de esquema** ni `prisma db push`. | Todo lo que hace falta ya se guarda (`DeviceLocation` tiene precisión, velocidad, rumbo, hora del GPS y hora de llegada). |
| D5 | **La antigüedad la calcula el servidor.** La web tiene un solo reloj: `servidorAhora` + tiempo transcurrido (`performance.now()`). Nunca resta contra `Date.now()`. | Hoy se mezclan el reloj de la PC, el del celular y el del servidor: un punto recién llegado decía "hace 22 s". |
| D6 | **Señal en 4 niveles + "no aplica"**, con la tabla de 5.4. Antes de salir, un reparto nunca es alarma. | Hoy el camión parado se pone gris a los 30 s. La regla nueva separa "detenido" de "se cortó". |
| D7 | **Sin pegado a la calle en vivo.** La posición es la del GPS, filtrada por precisión (≤ 50 m). La Torre nueva no hace ningún pedido a Mapbox desde el servidor. | El pegado actual mezcla todos los camiones en un pedido y mueve el camión a donde no está. Además gasta cuota. |
| D8 | **Cero líneas.** El mapa tiene 5 capas propias, todas de tipo `circle`. | Pedido expreso. |
| D9 | **Sockets nuevos `torre:posicion` y `torre:app`**, solo a la sala `torre3d`. Se entra con `torre:mirar` y **un token válido de oficina**. Para las paradas se reusan `stop:updated`, `route:updated`, `trip:*`. | Las posiciones nuevas no le llegan a cualquiera que conecte, ni a todas las pestañas del sistema. |
| D10 | **La web son 4 archivos JS + 2 CSS + una página suelta**, cada uno de un dueño: núcleo (`r14-torre.js`), panel (`r14-torre-panel.js` + `r14-torre.css`), mapa (`r14-torre-mapa.js` + `r14-torre-mapa.css`), demo (`r14-torre-demo.js` + `torre.html`). En `plan.html` solo va un bloque mínimo. | `plan.html` tiene 34.000 líneas; no se engorda. Archivos separados = paquetes que no se pisan. El molde es `r14-asistente.js`. |
| D11 | **La Torre nueva reemplaza a la vieja en `#control`.** La vieja queda **dormida, no se borra**: no crea su mapa, no pide nada. Interruptor `R14_TORRE_NUEVA` en `plan.html` (por defecto `true`) y un botón "Volver a la Torre anterior" que vale para ese navegador (guarda `localStorage['r14.torre.nueva'] = '0'` y recarga). | La pantalla nueva solo se puede probar con datos reales en producción. Si falla en plena operación, Tráfico vuelve a la anterior en un clic, sin esperar una publicación. |
| D12 | **El código viejo se borra en una tarea aparte**, dos semanas después de usar la nueva sin problemas. No se borran `getMapboxToken`, `ensureMapboxLoaded`, `MAPBOX_STYLE`, `checkExpiryAlerts`, `loadGoogleMapsScript` ni `loadVrpClustererModule` (los usan HDR, Clientes, Flota y VRP). | Borrar 1.800 líneas entrelazadas el mismo día que se estrena la pantalla suma riesgo y quita la vuelta atrás. |
| D13 | **Los endpoints y avisos viejos no se tocan** (los usan "Estado de Choferes", HDR, la app y el panel React). | No romper nada. |
| D14 | **Mapa base Mapbox Standard**, de día en tema claro y de noche en oscuro, inclinado 50°, norte arriba, con botón 2D. Respaldo `light-v11` / `dark-v11` si Standard no carga en 12 s. | Verificado en la vista previa: Standard carga con 3.7.0 y acepta `lightPreset`, `theme`, `show3dObjects` y los cuatro `show…Labels`. |
| D15 | **Las paradas numeradas se ven solo del reparto elegido.** Hay un interruptor "Paradas de todos" que las muestra como puntos chicos. | Con 25 repartos no existen 25 colores distinguibles ni se pueden leer 600 números. Lo que separa un reparto de otro es elegirlo. |
| D16 | **El 3D significa algo: lo que está parado es lo que falta.** Celular = alfiler alto. Parada pendiente = alfiler bajo. Parada resuelta = disco acostado que conserva el número. En el piso, medidas reales: halo de precisión del GPS y disco de llegada de 150 m. | Que el 3D ayude a leer, no que adorne. |
| D17 | **8 colores de reparto**, sin rojo, verde ni ámbar, estables por número de reparto (`número % 8`). El nombre siempre está escrito. | Rojo, verde y ámbar son de estado. El color acompaña; el nombre manda. |
| D18 | **Modo demo = `torre.html?demo=1`** (no se crea `torre-demo.html`). El escenario es una función pura del segundo simulado; `&pausa=1` lo congela en el segundo 0. | Una sola página sirve para la tele y para la demo. Con el escenario fijo, las respuestas de la prueba de usuario se saben de antemano. |
| D19 | **En la demo local el mapa usa la clave pública de Mapbox de producción** (se lee de `https://r14trafico.com/api/v1/settings/mapbox_access_token_public`, solo en modo demo y solo si el host es `localhost` o `127.0.0.1`). | Verificado el 14-dic: desde `localhost:3003` el pedido funciona (CORS abierto) y el mapa Standard carga. Es la clave que el sitio ya le da a cualquier navegador. |
| D20 | **El depósito y los umbrales que usa la pantalla viajan en la respuesta** (`deposito`, `reglas`). Los motivos de no entrega vienen ya en castellano. | La web no repite números del servidor: si se ajusta un umbral, se ajusta en un solo lugar. |
| D21 | **"Atraso" = tiempo sin novedad** (minutos desde la última parada marcada). | Las paradas no tienen horario planificado (`Stop.plannedEta` existe pero no se carga). |
| D22 | **No se muestra batería** (no existe el dato) **ni hay sonido.** | No inventar datos. El sonido no fue pedido (sección 13). |
| D23 | **Qué se ve por defecto:** los que terminaron, fuera del mapa (sí en la lista, plegados); los celulares sin viaje, en gris; las cuentas de prueba, ocultas. Se cambia en el menú Capas y queda guardado en ese navegador. | Que la vista general muestre lo que está en la calle. |
| D24 | **App del celular: etapa 2, opcional.** No hace falta para cumplir el pedido. `BestForNavigation` no se usa (en Android es lo mismo que `High`). No se toca 2 s / 5 m. | El 20-nov, 1 s / 0 m colgó apps 3 horas. Lo que mejora de verdad es saber si un camión parado sigue vivo, y eso es el "latido". |
| D25 | **Se publica fuera del horario de reparto** (después de las 16 h) y se hace una prueba de humo de 2 minutos con datos reales (12.3). | Publicar reinicia el servidor; la pantalla con datos reales solo se puede ver en producción. |

---

## 3. Lo que se verificó (14-dic-2026)

**Contra el código**

- Las líneas que citan el Doc 01 y el Doc 02 coinciden con el código actual: `requireAuth`
  (`index.ts:165`), registro del Asistente (`313`), `avisarPosicionEnVivo` (`2677-2689`),
  `leerConfigGps` (`2695`), `cortesDeGps` (`3561`), sockets (`18538-18563`), `showSection`
  (`plan.html:5615`), su envoltorio (`23877-23893`), `_socket` (`3944`), `#view-control`
  (`2888-2987`), bloque viejo de la Torre (`8770-10583`), `<head>` (`24`, `25`, `35-36`, `41`, `46`).
- `/api/v1/torre` **no** está en `PROTECTED_PREFIXES` (`index.ts:226-244`): la ruta nueva tiene que
  poner `requireAuth` ella misma, como hace el Asistente.
- El token trae `{ userId, username, role, fullName }` (`index.ts:131-137`). Roles de la app:
  `DRIVER`, `CHOFER`, `AUXILIAR`, `BLOCKED` (`server/src/asistente/rutas.ts:68`).
- Solo la app manda `join:driver` (`mobile/src/screens/TrackScreen.tsx:546`), con su `User.id`.
- Los motivos que carga la app están en `mobile/src/components/StopDeliveryModal.tsx:43-61`.
- `retry-later` cambia el orden de las paradas pero no toca `plannedSequence`; el reordenamiento
  del chofer sí lo guarda en todas (`index.ts:14139-14143`).
- `r14-notifications.js:150-170` reemplaza `window.fetch` y le agrega el token a **todo** pedido
  cuya dirección tenga `/api/`, aunque sea a otro dominio. Por eso la lectura de la clave del mapa
  desde producción (D19) se hace solo en modo demo, con `credentials: 'omit'` y sin cabeceras, y
  `torre.html` no carga ese script.
- `r14-motion.js:253-294` mira todo lo que se agrega dentro de `#main-view`. A un `div`, `p` o
  `span` sin hijos cuyo texto empieza con "Cargando" le pone un brillo. No molesta, pero la Torre
  no tiene que recrear nodos en cada refresco (actualizar con `textContent`), ni usar `<tbody>`,
  `data-r14-cascada` ni `data-r14-num`.
- Línea de base: `cd server && npx tsc --noEmit -p .` termina sin errores (11 s).
  `probar_gps_lotes.ts` y `probar_recorrido_real.ts` dan "TODO OK".
  `probar_gps_de_viaje.ts` **pide una base local**: no se corre.
- `npm start` del servidor corre `prisma db push` al arrancar en Railway. Como no hay cambios de
  esquema, no pasa nada.

**En la vista previa estática (`static-r14`, puerto 3003)**

- El panel del navegador de prueba tiene WebGL2 y `mapboxgl.supported()` da `true`.
- Arranca con una ventana angosta (278 px). Para probar como en una PC hay que emular
  1440 × 900 (funciona).
- Mapbox Standard carga desde `localhost:3003` con la clave pública de producción (4,5 s en frío).
  Acepta `setConfigProperty('basemap', …)` para `lightPreset`, `theme`, `show3dObjects`,
  `showPointOfInterestLabels`, `showTransitLabels`, `showPlaceLabels`, `showRoadLabels`.
- Una capa `circle` con `slot: 'middle'`, `circle-pitch-alignment: 'map'`, `circle-pitch-scale: 'map'`
  y `circle-emissive-strength: 1` se agrega sin error. `mapa.getStyle().layers` devuelve **solo las
  capas propias** (las de Standard van adentro del import): sirve para comprobar que no hay líneas.
- `requestFullscreen` y `navigator.wakeLock` existen. En `localhost:3003` no hay API: todo pedido a
  `/api/...` da 404.

---

## 4. Diferencias con el Doc 01 y el Doc 02 (vale lo de acá)

| # | Dónde | Decía | Queda |
|---|---|---|---|
| C1 | Doc 01 §2.7 | 4 toques en `index.ts`, uno en el bloque de sockets | **3 toques.** Los sockets los registra el módulo (9.A). `index.ts:18538-18563` no se toca. |
| C2 | Doc 01 §2.6 | `torre:mirar` con `true` / `false` | `torre:mirar` con `{ ver: true, token }` o `{ ver: false }`. Sin token válido de oficina no entra a `torre3d` y recibe `torre:rechazo`. |
| C3 | Doc 01 §2.6 | `conectados` se lee de las salas `driver:<id>` | Lo lleva el módulo en un mapa propio (`crearPresenciaApp`), porque su manejador de `join:driver` corre antes que el de `index.ts`. |
| C4 | Doc 01 §2.2 | La raíz no trae depósito ni umbrales | Se agregan `deposito` y `reglas` (5.2). |
| C5 | Doc 01 §2.3 | `motivo` = código crudo (`"CERRADO"`, `"sin_personal"`) | `motivo` viene en castellano (`textoDeMotivo`, 5.5). |
| C6 | Doc 01 §2.2 | `situacion.desde` de `en_parada` = desde que está quieto | `en_parada`: `desde` = `llegada` de esa parada. `detenido` y `en_parada_sin_marcar`: `desde` = `movimiento.desde`. El resto: `null`. |
| C7 | Doc 01 §3a fila 1 | `sin_iniciar` que hoy mandó puntos se evalúa como cualquiera | Regla propia para `sin_iniciar` (5.4 fila 2): nunca da `sin_senal` ni `debil`. |
| C8 | Doc 01 §3a filas 6-8 | "detenido más de N min" sin mirar si siguen llegando puntos | Las filas de detenido valen solo si `sinDatosSeg > 20`. Si siguen llegando puntos, está en vivo. |
| C9 | Doc 01 §2.2 | `senal.delDia` siempre presente, de las rutas en curso | `delDia` suma **todas** las rutas de hoy de esa unidad que se iniciaron. Puede ser `null` (constante `CON_CORTES_DEL_DIA`); la web entonces no muestra ese renglón. |
| C10 | Doc 01 §2.2 | `?fresco=1` saltea lo guardado | `?fresco=1` acepta lo guardado hasta 500 ms (en vez de 2 s). |
| C11 | Doc 01 §5 prueba 59 | Correr `probar_gps_de_viaje.ts` | No se corre (pide base local). Se corren `probar_gps_lotes.ts`, `probar_recorrido_real.ts` y `probar_asistente.ts`. |
| C12 | Doc 01 §2.5 | `situacion.texto`: "unos 2 min" siempre | Con 1 minuto dice "1 min"; con 2 o más, "unos N min" (5.5). |
| C13 | Doc 02 §10.1 | Un solo `r14-torre.js` + `r14-torre.css` | 4 JS + 2 CSS (D10, sección 6). |
| C14 | Doc 02 §10.2 | Callbacks de la fuente y `_dib`, `_t0` en la unidad | La forma exacta de la fuente y de lo que el núcleo le da a las vistas es la de la sección 6. La posición dibujada es cosa interna del mapa. |
| C15 | Doc 02 §10.3 | Constante `R14_TORRE_NUEVA = true` | Se calcula al cargar: `localStorage['r14.torre.nueva'] !== '0'` y valor por defecto `true`. Botones para ir y volver (9.F). |
| C16 | Doc 02 §3.1 | Respaldo de estilo a los 8 s | 12 s (en frío midió 4,5 s en una máquina buena). |
| C17 | Doc 02 §3.9 | Coordenadas del depósito escritas en la web | Salen de `respuesta.deposito`. |
| C18 | Doc 02 §8 | Casos de la demo descritos en general | Escenario fijo con números exactos (sección 8). Parámetros nuevos `&pausa=1` y `&t=N`. |
| C19 | Doc 02 §8.2 | Lee la clave de producción si el host es local | Igual, pero **solo en modo demo** (D19). |
| C20 | Doc 02 §4.4 | 11 avisos | Se agrega el 12: "El celular dejó de seguir (fichó la salida)" si `celular.seguimientoCerrado` y la unidad está `en_viaje`. Tono neutro. |
| C21 | Doc 02 §2.7, §4.5, §3.9 | Todo es obligatorio | Hay prioridades P1 / P2 (sección 7.3). El modo pared, "Abrir viaje", agrupar paradas del mismo lugar y la vista previa al pasar el mouse son P2. |
| C22 | Doc 02 §2.6 | Botón Ayuda abre atajos y leyenda | Ayuda muestra los atajos y abre la leyenda del mapa (la leyenda la dibuja el mapa). En Ayuda va también "Volver a la Torre anterior" cuando la página lo ofrece. |

---

## 5. Contrato de datos definitivo (versión 1)

Es la **única interfaz** entre el servidor (paquete A), la web (B, C, D) y la demo (E). El ejemplo
completo de 3 celulares está en el Doc 01 §2.2 y sigue valiendo con los cambios C4, C5 y C6.

### 5.1 El endpoint

```
GET /api/v1/torre/en-vivo            → 200 RespuestaTorre   (se guarda 2 s)
GET /api/v1/torre/en-vivo?fresco=1   → igual                (acepta lo guardado hasta 500 ms)
Cabecera: Authorization: Bearer <token>
401 { error }  sin token o token inválido
403 { error }  cuenta de la app (rol DRIVER, CHOFER, AUXILIAR o BLOCKED)
500 { error }  falló una consulta (el pedido siguiente tiene que funcionar)
Respuesta con Cache-Control: no-store
```

- Un solo armado a la vez: si llega otro pedido mientras se arma, espera ese mismo resultado.
- No manda fotos, firmas, observaciones, cajones, teléfonos, contraseñas ni tokens.

### 5.2 Los tipos (se escriben así en `server/src/torreEnVivo.ts` y se exportan)

```ts
export type NivelSenal = 'excelente' | 'buena' | 'debil' | 'sin_senal' | 'no_aplica';
export type CausaSenal =
    | 'ok' | 'ritmo_bajo' | 'impreciso' | 'atrasado' | 'cortes'      // en vivo
    | 'detenido' | 'detenido_largo'                                  // quieto y callado
    | 'demorado' | 'cortado' | 'sin_gps' | 'nunca'                   // dejó de llegar
    | 'terminado' | 'sin_arrancar';                                  // no aplica
export type EstadoUnidad = 'en_viaje' | 'sin_iniciar' | 'terminado';
export type EstadoViaje = 'en_curso' | 'sin_iniciar' | 'terminado';
export type EstadoParada = 'pendiente' | 'en_parada' | 'entregada' | 'no_entregada' | 'pospuesta';
export type CodigoSituacion = 'sin_posicion' | 'en_parada' | 'en_parada_sin_marcar'
    | 'en_deposito' | 'en_camino' | 'detenido' | 'terminado';

export interface PosicionTorre {
    lat: number; lng: number;
    precisionM: number | null;      // metros, redondeado
    velocidadKmh: number | null;    // redondeado
    rumbo: number | null;           // 0-359; null si va a menos de 2 m/s
    hora: string;                   // ISO, hora del GPS
    recibido: string;               // ISO, llegada al servidor
    edadSeg: number;                // ya calculada por el servidor, nunca negativa
    routeId: number | null;
}
export interface MovimientoTorre {
    estado: 'en_movimiento' | 'detenido' | 'sin_datos';
    venia: 'andando' | 'quieto' | null;
    desde: string | null;           // ISO: desde cuándo está quieto
}
export interface SituacionTorre {
    codigo: CodigoSituacion;
    texto: string;                  // frase lista (5.5)
    paradaId: number | null;
    desde: string | null;           // ISO (ver C6)
}
export interface SenalTorre {
    nivel: NivelSenal; causa: CausaSenal;
    texto: string;                  // "Excelente" | "Buena" | "Débil" | "Sin señal" | "—"
    detalle: string;                // frase lista (5.4)
    sinDatosSeg: number | null;     // desde la última señal de cualquier precisión
    ritmoSeg: number | null;
    puntosUltMin: number; esperadosUltMin: number;
    precisionM: number | null;      // mediana de los últimos 2 min
    demoraSeg: number | null;
    cortes: number;                 // en los últimos 6 min
    delDia: { puntos: number; cortes: number; minSinDatos: number } | null;
}
export interface CelularTorre {
    deviceId: string | null; etiqueta: string | null;
    appConectada: boolean; celularesHoy: number; seguimientoCerrado: boolean;
}
export interface ProximaTorre {
    paradaId: number; routeId: number; orden: number; nombre: string;
    lat: number | null; lng: number | null;
    distanciaM: number | null; etaMin: number | null;
}
export interface ParadaTorre {
    id: number; orden: number; ordenPlan: number;
    nombre: string; direccion: string | null;
    lat: number | null; lng: number | null;
    estado: EstadoParada;
    llegada: string | null; salida: string | null;      // ISO
    esDeposito: boolean; ruta: string | null;
    marcadaAM: number | null; marcadaLejos: boolean;
    intentos: number; motivo: string | null;            // texto en castellano
}
export interface ConteoTorre {
    total: number; entregadas: number; noEntregadas: number; pospuestas: number;
    enParada: number; hechas: number; faltan: number; sinUbicar: number;
}
export interface ViajeTorre {
    routeId: number; tripId: number | null;
    reparto: string; unidad: string | null; vuelta: number | null; rutas: string[];
    estado: EstadoViaje; sinFichar: boolean; reordenado: boolean;
    inicio: string | null; fin: string | null;          // ISO
    conteo: ConteoTorre;
    actualId: number | null; siguienteId: number | null;
    paradas: ParadaTorre[];                             // en orden, con el depósito al final
}
export interface UnidadTorre {
    clave: string;                  // 'u-' + driverId
    driverId: string;
    reparto: string; chofer: string; usuarioApp: string;
    vehiculo: string | null; unidad: string | null; auxiliares: string[];
    dePrueba: boolean;
    estado: EstadoUnidad;
    celular: CelularTorre;
    posicion: PosicionTorre | null;
    movimiento: MovimientoTorre;
    situacion: SituacionTorre;
    senal: SenalTorre;
    viajeActual: number | null;     // routeId
    proxima: ProximaTorre | null;
    viajes: ViajeTorre[];
    rastro: { lat: number; lng: number; t: number }[];  // t en milisegundos, del más viejo al más nuevo
}
export interface CelularSinViaje {
    clave: string;                  // 'd-' + deviceId
    deviceId: string; driverId: string | null;
    etiqueta: string | null; usuarioApp: string | null; dePrueba: boolean;
    posicion: PosicionTorre;
    situacion: SituacionTorre;      // 'en_deposito' | 'detenido' | 'en_camino' (sin parada)
}
export interface ViajeSinCelular {
    tripId: number; reparto: string; chofer: string | null; vehiculo: string | null;
    unidad: string | null; estadoViaje: string;
    motivo: 'manual' | 'sin_paradas' | 'sin_usuario';
}
export interface RespuestaTorre {
    version: 1;
    servidorAhora: string;          // ISO
    dia: string;                    // 'AAAA-MM-DD' de Buenos Aires
    gps: { intervaloSeg: number; distanciaM: number };
    deposito: { lat: number; lng: number; radioM: number };
    reglas: {
        radioParadaM: number;       // 150: disco de llegada
        vivoSeg: number;            // 20
        demoradoSeg: number;        // 90
        quietoM: number;            // 15: parado, un punto más cerca que esto no mueve el alfiler
        saltoM: number;             // 300: más lejos que esto, el alfiler salta en vez de deslizarse
        rastroMin: number;          // 6
        rastroEspacioM: number;     // 30
        rastroMax: number;          // 50
    };
    resumen: {
        repartos: number; enViaje: number; sinIniciar: number; terminados: number;
        senal: { excelente: number; buena: number; debil: number; sin_senal: number; no_aplica: number };
        paradas: { total: number; hechas: number; faltan: number };
    };
    repartos: UnidadTorre[];
    celularesSinViaje: CelularSinViaje[];
    viajesSinCelular: ViajeSinCelular[];
}

/** Lo que viaja por socket en cada punto nuevo. */
export interface AvisoPosicion {
    driverId: string | null; deviceId: string; routeId: number | null;
    lat: number; lng: number;
    precisionM: number | null; velocidadKmh: number | null; rumbo: number | null;
    hora: string; recibido: string; edadSeg: number;
    mostrable: boolean;             // false = precisión 51-100 m: no mueve el alfiler
}
export interface AvisoApp { driverId: string; conectada: boolean; en: string }
```

`resumen` cuenta **todo** lo que hay en `repartos[]` (con las cuentas de prueba). Sirve de control
(`enViaje + sinIniciar + terminados = repartos`). La pantalla muestra sus propios contadores,
calculados sobre lo que está a la vista.

### 5.3 De dónde sale cada campo

Vale la tabla del Doc 01 §2.3 y las reglas de §2.4 (consultas C1 a C4) y §2.5 (funciones puras),
con estos agregados:

| Campo | Regla |
|---|---|
| `deposito` | `DEPOSITO` y `RADIO_DEPOSITO_M` de `server/src/salidaReal.ts:17-18` |
| `reglas` | las constantes del Doc 01 §2.5: `RADIO_PARADA_M`, `VIVO_SEG`, `DEMORADO_SEG`, `RASTRO_MIN`, `RASTRO_ESPACIO_M`, `RASTRO_MAX`, `quietoM = 15` y `saltoM = 300` |
| `paradas[].motivo` | `textoDeMotivo(Stop.reasonCode)` si `no_entregada`; `textoDeMotivo(último retryLog[].reason)` si `pospuesta`; si no, `null` |
| `situacion.desde`, `situacion.paradaId` | ver C6. `paradaId`: `en_parada` = `actualId`; `en_parada_sin_marcar` = esa parada; `en_camino` = `siguienteId`; el resto `null` |
| `senal.delDia` | suma de `cortesDeGps(ids)` sobre todas las rutas de hoy de la unidad con `actualStartTime`; `minSinDatos = redondeo(seg / 60)`. Una sola llamada a `cortesDeGps` con los ids de todas las unidades |
| `estado` de la unidad | `en_viaje` si el viaje actual está `en_curso`; `terminado` si todos los viajes terminaron; si no, `sin_iniciar` |
| `celularesSinViaje[]` | celulares que mandaron un punto mostrable en los últimos 6 min y cuyo `driverId` no tiene ruta hoy (o no tienen `driverId` ni etiqueta que coincida) |

Orden de `repartos[]`: por número del nombre del reparto (R1, R2, R10…) y después alfabético. El
orden que se ve lo decide la pantalla.

### 5.4 Calidad de señal: la tabla definitiva

Constantes (exportadas): `PRECISION_MOSTRABLE_M = 50`, `PRECISION_EXCELENTE_M = 15`,
`PRECISION_BUENA_M = 35`, `VIVO_SEG = 20`, `DEMORADO_SEG = 90`, `QUIETO_MS = 2`,
`DETENIDO_NORMAL_MIN = 15`, `DETENIDO_MAXIMO_MIN = 40`, `DEMORA_BUENA_SEG = 10`,
`DEMORA_DEBIL_SEG = 30`, `CORTE_SEG = 30`, `CORTE_M = 150`, `LLEGO_TARDE_SEG = 60`,
`SIN_GPS_TRAS_MARCA_MIN = 10`, `RADIO_PARADA_M = 150`, `MARCA_LEJOS_M = 300`.

Palabras: **en vivo** = `sinDatosSeg ≤ 20`. **venía** = `movimiento.venia`. **detenido N** = minutos
desde `movimiento.desde`. **nivel en vivo** = el que dan las filas 10 a 12 con las medidas que haya.

Gana la primera fila que se cumple:

| # | Condición | `nivel` | `causa` | `detalle` |
|---|---|---|---|---|
| 1 | Unidad `terminado` | `no_aplica` | `terminado` | "Terminó a las 12:20" |
| 2a | Unidad `sin_iniciar` y en vivo | nivel en vivo | la de la fila 10-12 | la de la fila 10-12 |
| 2b | Unidad `sin_iniciar`, venía quieto y la app está conectada | `buena` | `detenido` | "Detenido hace 52 min · la app está conectada" |
| 2c | Unidad `sin_iniciar`, cualquier otro caso | `no_aplica` | `sin_arrancar` | "Todavía no arrancó" |
| 3 | En viaje y hoy no mandó ningún punto | `sin_senal` | `sin_gps` si hoy marcó alguna parada; si no `nunca` | "Marcó una parada hace 12 min pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería" / "Hoy no mandó ubicación" |
| 4 | La última parada marcada es más de 10 min posterior a la última señal | `sin_senal` | `sin_gps` | "Marcó una parada hace 3 min pero no manda ubicación desde hace 25 min: GPS apagado, permiso quitado o ahorro de batería" |
| 5 | Venía andando y `sinDatosSeg > 90` | `sin_senal` | `sin_gps` si la app está conectada; si no `cortado` | "Venía andando y hace 4 min que no llega nada" (+ " · la app sigue conectada") |
| 6 | Venía andando y `sinDatosSeg` entre 21 y 90 | `debil` | `demorado` | "Hace 45 s que no llega un punto" |
| 7 | Venía quieto, `sinDatosSeg > 20` y detenido más de 40 min | `debil` si la app está conectada; si no `sin_senal` | `detenido_largo` | "Detenido hace 52 min, sin novedades" |
| 8 | Venía quieto, `sinDatosSeg > 20` y detenido entre 15 y 40 min | `buena` si la app está conectada; si no `debil` | `detenido_largo` | "Detenido hace 22 min" |
| 9 | Venía quieto, `sinDatosSeg > 20` y detenido hasta 15 min | nivel en vivo con la última precisión; sin la app conectada, como mucho `buena` | `detenido` | "Detenido hace 7 min · la app está conectada · precisión 12 m" |
| 10 | En vivo, precisión ≤ 15 m, demora ≤ 10 s, 0 cortes y ritmo ≤ 3 × intervalo (si hay ritmo) | `excelente` | `ok` | "Llega un punto cada 2 s · precisión 8 m" |
| 11 | En vivo, precisión ≤ 35 m, demora ≤ 30 s y hasta 1 corte | `buena` | `impreciso` si precisión > 15; `ritmo_bajo` si el ritmo es lento; si no `ok` | "Precisión 28 m" |
| 12 | En vivo, cualquier otro caso | `debil` | `impreciso` si precisión > 35; `atrasado` si demora > 30 s; si no `cortes` | "Los puntos llegan con 40 s de atraso" |

- `senal.texto`: "Excelente", "Buena", "Débil", "Sin señal", "—".
- Un camión parado en una escuela cae en la fila 9: **sigue en Buena o Excelente**. Es el arreglo
  del gris de hoy y tiene su prueba (Doc 01 §5, prueba 16).
- Los umbrales son un punto de partida razonado, no medido. Están en constantes para ajustarlos
  después de mirar dos o tres días reales (sección 12, riesgo 1).

### 5.5 Las frases que arma el servidor

La demo las arma **igual**, letra por letra.

| Campo | Plantilla |
|---|---|
| `situacion.texto` `sin_posicion` | "Sin ubicación hoy" |
| `en_parada` | "En {nombre} hace {N} min" · con menos de 1 min: "En {nombre} recién" |
| `en_parada_sin_marcar` | "Parece estar en {nombre} (sin marcar)" |
| `en_deposito` | "En el depósito" |
| `en_camino` | "En camino a {nombre} · {distancia} · {tiempo}" · sin posición o sin coordenadas: "En camino a {nombre}" |
| `detenido` | "Detenido hace {N} min" · con menos de 1 min: "Detenido recién" |
| `terminado` | "Terminó a las {HH:MM}" (hora de Buenos Aires, 24 h) |
| {distancia} | menos de 1.000 m: "595 m" · desde 1.000 m: "1,2 km" (coma decimal) |
| {tiempo} | `etaMin = 1`: "1 min" · 2 o más: "unos {N} min" |
| {N} min | minutos enteros hacia abajo · desde 60: "{H} h {MM} min" |

`textoDeMotivo(codigo)`:

| Código | Texto |
|---|---|
| `no_habia_nadie` | "No había nadie" |
| `local_cerrado` | "Local cerrado" |
| `direccion_incorrecta` | "Dirección incorrecta" |
| `rechaza_recepcion` | "Rechazó la recepción" |
| `sin_lugar_descarga` | "No pudo estacionar o descargar" |
| `calle_cortada` | "Calle cortada" |
| `pidio_mas_tarde` | "Pidieron volver más tarde" |
| `otro` | "Otro motivo" |
| `sin_motivo`, vacío | "Sin motivo cargado" |
| cualquier otro | el código con `_` cambiado por espacio y la primera letra en mayúscula |

### 5.6 Sockets

| Evento | Sentido | Datos | Quién lo recibe |
|---|---|---|---|
| `torre:mirar` | web → servidor | `{ ver: true, token: '<JWT>' }` o `{ ver: false }` | — |
| `torre:ok` | servidor → esa web | `{ en: ISO }` | quien lo pidió |
| `torre:rechazo` | servidor → esa web | `{ motivo: 'sin_sesion' \| 'sin_permiso' }` | quien lo pidió |
| `torre:posicion` | servidor → web | `AvisoPosicion` | sala `torre3d` |
| `torre:app` | servidor → web | `AvisoApp` | sala `torre3d` |
| `stop:updated` (ya existe) | servidor → todos | `{ stop }` = fila cruda de `Stop` (`id`, `routeId`, `status`, `actualArrival`, `actualDeparture`…) | todos |
| `route:updated`, `trip:updated`, `trip:created`, `trip:deleted`, `trips:bulkDeleted` (ya existen) | servidor → todos | como hoy | todos |

- `torre:mirar` con `ver: true` y token válido de oficina: `socket.join('torre3d')`,
  `socket.leave('torre')`, contesta `torre:ok`. Con `ver: false`: `socket.leave('torre3d')`,
  `socket.join('torre')` (queda como estaba antes de mirar).
- La web manda `torre:mirar` al abrir y **en cada `connect`** (al reconectar el servidor no se acuerda).
- `torre:posicion`: uno por lote (el punto más nuevo), nunca uno más viejo que el último avisado de
  ese celular. Va en el mismo lugar que `location:update`, que no cambia.
- `torre:app`: sale cuando el primer socket de un chofer manda `join:driver` (`conectada: true`) y
  cuando se va su último socket (`conectada: false`).
- A qué unidad le corresponde un `torre:posicion`, en este orden: (1) `'u-' + driverId`; (2) la
  unidad cuyo `celular.deviceId` es ese `deviceId`; (3) `'d-' + deviceId` en `celularesSinViaje`;
  (4) si no se conoce, la web pide `en-vivo` con 600 ms de espera.

### 5.7 El ritmo de la pantalla

- Al abrir: `en-vivo`. Después **cada 15 s** con la pestaña a la vista. Con la pestaña oculta no
  pide; al volver, pide en el acto.
- Entre pedidos: `torre:posicion`, `torre:app` y `stop:updated` cambian la pantalla en el momento.
- Después de `stop:updated`: `en-vivo?fresco=1` con 500 ms de espera (junta varios). Lo mismo con
  `route:updated` y `trip:*`.
- Si una unidad estaba en `sin_senal` o `debil` y le llega un punto: `en-vivo?fresco=1` con 600 ms.
- Un `torre:posicion` con `hora` más vieja que la que ya tiene la unidad se ignora.
- Si `servidorAhora` de una respuesta es más de 5 s **anterior** a la de la respuesta de antes, la
  pantalla toma eso como un reinicio: no compara, no genera novedades y vacía la lista de novedades.

---

## 6. La web por dentro (interfaz entre los paquetes B, C, D y E)

### 6.1 Archivos y reglas comunes

| Archivo | Global | Dueño | Qué hace |
|---|---|---|---|
| `server/public/js/r14-torre.js` | `window.R14Torre` | B | **Núcleo.** Estado, reglas, fuente real, reloj, teclado, novedades. Decide; no dibuja |
| `server/public/js/r14-torre-panel.js` | `window.R14TorrePanel` | D | **Panel.** Arma todo el HTML de la pantalla menos el mapa |
| `server/public/css/r14-torre.css` | — | D | Variables `.r14t { --t-… }`, armazón, barra, lista, detalle, novedades, avisos, carteles |
| `server/public/js/r14-torre-mapa.js` | `window.R14TorreMapa` | C | **Mapa.** Alfileres, capas del piso, cámara, controles, leyenda, tarjetitas |
| `server/public/css/r14-torre-mapa.css` | — | C | Estilo de lo que vive dentro de `.r14t-mapa` |
| `server/public/js/r14-torre-demo.js` | `window.R14TorreDemo` | E | Fuente simulada |
| `server/public/torre.html` | — | E | Página suelta (tele y demo) |

Reglas para los cuatro JS:

- Una función que se llama sola, `'use strict'`, con guardia
  `if (G.R14Torre && G.R14Torre.__version) return;` donde
  `G = (typeof window !== 'undefined') ? window : globalThis` (cada archivo con su propio global).
- **Al cargarse no tocan `document`.** Así `r14-torre.js` y `r14-torre-demo.js` se pueden cargar
  con `require()` en Node para probar las funciones puras.
- Sin Tailwind, sin `lucide.createIcons()`, sin librerías nuevas. Clases propias con prefijo `r14t-`.
- Todo texto que venga de los datos se escribe con `textContent` o escapado. Nunca `innerHTML`
  con datos sin escapar.
- No recrear nodos en cada refresco: se actualiza por diferencia (misma `clave` o mismo `id` = mismo nodo).
- Nada de `<table>`, `data-r14-cascada` ni `data-r14-num` dentro de `.r14t`.
- Ningún `setInterval`, `requestAnimationFrame`, `ResizeObserver`, `MutationObserver` ni escucha
  de `document` o `window` queda vivo después de `cerrar()`.
- Orden de carga: `r14-torre.js`, `r14-torre-panel.js`, `r14-torre-mapa.js` (y en `torre.html`,
  después, `r14-torre-demo.js`), todos con `defer`. El núcleo busca `window.R14TorrePanel` y
  `window.R14TorreMapa` **recién al abrir**. Si falta el panel, arma un armazón mínimo y muestra
  solo el mapa. Si falta el mapa, el panel funciona y el área del mapa lo dice. Si faltan los
  dos, escribe en la raíz "No se pudo cargar la pantalla. Recargá la página."

### 6.2 Lo que expone cada archivo

```js
// r14-torre.js  (B)
R14Torre = {
    __version: 1,
    abrir(opciones),   // { raiz?, fuente?, pared?, demo?, solo?, alVolverAnterior? }  Llamarla dos veces no duplica nada
    cerrar(),          // frena todo y avisa al servidor; NO borra el HTML ni destruye el mapa
    destruir(),        // cerrar() + desmontar panel y mapa + vaciar la raíz
    __diagnostico(),   // ver 6.6
    puras              // funciones sin navegador, ver 9.B
};
// r14-torre-panel.js  (D)
R14TorrePanel = { __version: 1, montar(elRaiz, T) /* → { elMapa, desmontar() } */ };
// r14-torre-mapa.js  (C)
R14TorreMapa = { __version: 1, montar(elMapa, T) /* → { desmontar(), ajustar(), diagnostico() } */ };
// r14-torre-demo.js  (E)
R14TorreDemo = { __version: 1, crearFuente(opciones), escenarioEn(t, opciones), DURACION_SEG: 180 };
```

- `abrir()` sin `raiz` usa `document.getElementById('torre-root')`. Sin `fuente`, la real.
- `alVolverAnterior`: función que da la página. Si viene, en Ayuda aparece "Volver a la Torre anterior".
- `solo: 'mapa'` monta solo el mapa (armazón mínimo, sin panel); `solo: 'panel'` no monta el
  mapa. Es para desarrollar y revisar cada mitad por separado (`torre.html?…&solo=mapa`).
- `elRaiz` es el `div.r14t` que crea el núcleo dentro de `raiz`. El núcleo le pone y le saca las
  clases `r14t-g` / `r14t-m` / `r14t-c` (ancho de la raíz: 1320 o más / 1024 a 1319 / menos de
  1024), `r14t-oscuro`, `r14t-pared`, `r14t-demo`, `r14t-menos-mov`.
- Tema oscuro: `document.documentElement.getAttribute('data-theme') === 'dark'` (así lo hace
  `plan.html:3922`). El núcleo lo mira con un `MutationObserver` sobre ese atributo.
- Menos movimiento: `matchMedia('(prefers-reduced-motion: reduce)')` o
  `document.documentElement.getAttribute('data-r14-motion') === 'off'`.

### 6.3 La fuente de datos (la real la hace B; la simulada, E)

```js
fuente = {
    nombre: 'real' | 'demo',
    iniciar({ alDatos, alPosicion, alApp, alParada, alConexion }),
    //   alDatos(respuesta: RespuestaTorre)
    //   alPosicion(aviso: AvisoPosicion)
    //   alApp(aviso: AvisoApp)
    //   alParada(stop)   el .stop de un stop:updated:
    //                    { id, routeId, status, actualArrival, actualDeparture, reasonCode }
    //   alConexion(estado, info)
    //                    'ok' | 'reconectando' | 'sin_conexion' | 'sin_sesion' | 'sin_permiso' | 'error'
    pedirYa(esperaMs),     // pide en-vivo?fresco=1, juntando los pedidos que caigan en esa espera
    detener(),             // se puede volver a iniciar() después
    reloj,                 // opcional: función que devuelve la hora en ms. Si existe, el núcleo usa esa hora
    demo                   // opcional: { estado(), velocidad(n), pausar(si), reiniciar(), ir(seg) }
};
```

**La fuente real**

- Pide `GET <origen>/api/v1/torre/en-vivo` con `Authorization: 'Bearer ' + localStorage['r14.authToken']`
  (y `getActorHeaders()` si la página la tiene). `<origen>` = `getServerOrigin()` si existe; si
  no, `location.origin`. Con `AbortController` y 12 s de tope.
- Sin token guardado: `alConexion('sin_sesion')` sin pedir nada.
- Nunca más de un pedido en vuelo. Entre dos pedidos `fresco` pasan al menos 2 s.
- 401 → `alConexion('sin_sesion')` y deja de pedir. 403 → `'sin_permiso'` y deja de pedir.
  500 o corte → `'error'` o `'sin_conexion'`, y reintenta a los 5 s, 10 s, 20 s y después cada 30 s.
- Socket: usa el de la página si existe (`typeof _socket !== 'undefined' && _socket`). La página
  grande lo crea 1,5 s después de cargar (`plan.html:23941`) y al crearlo le saca todos los
  manejadores una vez (`plan.html:3954`): por eso, si existe `initSocketIO` y `_socket` todavía
  es `null`, la fuente **espera** (mira cada 250 ms, hasta 5 s) y recién ahí se engancha. Los
  pedidos `GET` arrancan sin esperar. Si no hay socket de la página (caso `torre.html`), abre uno
  propio con `io(origen, { transports: ['websocket', 'polling'] })` y lo cierra en `detener()`.
  Manejadores con nombre, que se sacan con `socket.off(evento, fn)` en `detener()`.
- Manda `torre:mirar { ver: true, token }` al iniciar y en cada `connect`; `{ ver: false }` al detener.
- Con `torre:rechazo` → `alConexion` con ese motivo.
- Sigue el ritmo de 5.7 (15 s; con la pestaña oculta no pide).

**El reloj único** (lo tiene el núcleo): `T.ahora()` = `fuente.reloj()` si existe; si no,
`Date.parse(servidorAhora) + (performance.now() − momento en que llegó esa respuesta)`.
Cada unidad guarda `_tPos` y `_tSenal` en esa misma hora: al llegar una respuesta,
`_tPos = T.ahora() − posicion.edadSeg × 1000` y `_tSenal = T.ahora() − senal.sinDatosSeg × 1000`;
al llegar un aviso, lo mismo con `aviso.edadSeg` (`_tPos` solo si es mostrable).
`T.edadPos(u) = (T.ahora() − u._tPos) / 1000`.

### 6.4 `T`: lo que el núcleo le da al panel y al mapa

```js
T = {
    // ---- leer ----
    estado,                 // objeto vivo. Las vistas lo leen; solo el núcleo lo cambia
    ahora(),                // ms del reloj único
    edadPos(u),             // segundos desde el último punto mostrable (null sin posición)
    edadSenal(u),           // segundos desde la última señal de cualquier precisión (null si nunca)
    unidad(clave),          // UnidadTorre | CelularSinViaje | null
    viajeEnFoco(u),         // ViajeTorre | null (el elegido a mano; si no, el actual)
    parada(id),             // { parada, viaje, unidad } | null
    lista(),                // { filas, terminaron, sinViaje, sinCelular }  ya ordenadas y filtradas
    contadores(),           // { todos, enViaje, conAviso, sinSenal, sinSalir, terminaron, paradasHechas, paradasTotal }
    unidadesDeNegocio(),    // string[] para el selector
    color(ci),              // '#2563eb' …
    icono(nombre, px),      // texto con un <svg> (trazo currentColor). Nombres: los de lucide que cita el Doc 02
    texto,                  // { hace(seg), hora(iso), distancia(m), minutos(seg) }
    demo,                   // null, o los mandos de la demo: { estado(), velocidad(n), pausar(si), reiniciar(), ir(seg) }
                            //   estado() → { t, velocidad, enPausa, hora }   (hora = 'HH:MM:SS' simulada)
    en(evento, fn),         // se suscribe; devuelve la función que desuscribe
    // ---- hacer ----
    elegir(clave, origen),  // origen: 'lista' | 'mapa' | 'teclado' | 'buscador' | 'novedad' | 'deposito'
    deseleccionar(),
    enfocarViaje(routeId),
    abrirParada(id, origen), cerrarParada(),
    resaltarParada(idONull),        // mouse encima de una parada (lista o mapa)
    previsualizar(claveONull),      // mouse encima de una fila (P2)
    seguir(si, motivo),             // motivo: 'boton' | 'tecla' | 'arrastre' | 'cambio'
    camara(orden, dato),            // 'flota' | 'centrar' | 'parada' | 'vista3d'
    fijarFiltro(cambios),           // { contador?, unidad?, texto? }
    fijarOrden(orden), fijarCapa(nombre, valor), fijarPestana(nombre),
    fijarPared(si), fijarAyuda(si), fijarLeyenda(si),
    abrirViaje(tripId),             // P2
    avisar(aviso),                  // { tono, texto, clave? } → aviso emergente
    reintentar(),
    volverAnterior                  // función o null
};

T.estado = {
    respuesta,              // última RespuestaTorre o null
    unidades,               // UnidadTorre[] + campos propios (abajo)
    sinViaje, sinCelular,   // los otros dos grupos de la respuesta
    deposito, reglas,       // copiados de la respuesta
    elegido,                // clave o null
    viajeEnFoco,            // routeId o null
    paradaAbierta, resaltada, previa,
    siguiendo,              // true | false
    filtro: { contador: 'todos', unidad: '', texto: '' },
    //        contador: 'todos' | 'en_viaje' | 'con_aviso' | 'sin_senal' | 'sin_salir' | 'terminaron'
    orden: 'atencion',      // 'atencion' | 'numero' | 'atraso' | 'senal'
    capas: { paradasDeTodos: false, rastro: true, precision: true, edificios: true,
             sinViaje: true, terminados: false, dePrueba: false },
    vista3d: true,
    pestana: 'repartos',    // 'repartos' | 'novedades' | 'mapa' (esta solo en pantalla chica)
    conexion: { estado: 'cargando', desde: 0 },   // + los estados de alConexion
    novedades: [],          // { id, t, tono, icono, texto, clave, paradaId }  la más nueva primero, hasta 200
    rastro: [],             // puntitos del elegido: { lat, lng, t }
    pared, ayuda, leyenda,  // true | false
    tamano,                 // 'g' | 'm' | 'c'
    oscuro, demo, menosMovimiento
};
```

Campos propios que el núcleo agrega a cada unidad (y a cada celular sin viaje, los que apliquen):

| Campo | Qué es |
|---|---|
| `_ci` | índice de color 0..7 (`indiceDeColor(reparto)`) |
| `_corto` | nombre corto (`nombreCorto(reparto)`): "R6", "CDI" |
| `_ev` | `{ codigo, tono, texto }` de `estadoVisible` |
| `_avisos` | `[{ n, tono, icono, texto }]` de `avisosDe` |
| `_pos` | `{ lat, lng }` a donde tiene que estar el alfiler (último punto mostrable) o `null` |
| `_tPos`, `_tSenal` | ver 6.3 |
| `_oculta` | `true` = no va ni en la lista ni en el mapa (cuenta de prueba con la capa apagada) |
| `_atenuada` | `true` = la lista la filtró; el mapa la dibuja al 25 % |
| `_enDeposito` | `true` = va dentro del alfiler del depósito (`situacion.codigo = 'en_deposito'` y no es la elegida) |
| `_enMapa` | `true` = le toca alfiler propio (tiene `_pos`, no está oculta, no está en el depósito, y si terminó o no tiene viaje, su capa está prendida) |

Eventos de `T.en(evento, fn)`:

| Evento | Dato | Cuándo |
|---|---|---|
| `datos` | `{ primera, reinicio }` | se aplicó una respuesta completa |
| `posicion` | `{ clave, mover, durMs }` con `mover`: `'no'` / `'deslizar'` / `'saltar'` | llegó un punto (6.5) |
| `parada` | `{ clave, routeId, id }` | una parada cambió de estado por `stop:updated` |
| `app` | `{ clave }` | cambió `celular.appConectada` |
| `seleccion` | `{ clave, antes, origen }` | cambió el reparto elegido |
| `foco` | `{ routeId }` | cambió el viaje en foco |
| `paradaAbierta` | `{ id, origen }` | se abrió o cerró (`id: null`) la tarjeta de una parada |
| `resalte`, `previa` | `{ id }`, `{ clave }` | mouse encima |
| `seguir` | `{ si, motivo }` | — |
| `camara` | `{ orden, dato }` | lo escucha el mapa |
| `filtro`, `orden`, `capas`, `pestana` | lo que cambió | — |
| `conexion` | `{ estado, antes }` | — |
| `novedad` | la novedad | hecho nuevo |
| `aviso` | `{ tono, texto, clave }` | hay que mostrar un aviso emergente |
| `rastro` | — | cambió `estado.rastro` |
| `tic` | — | cada 1 s mientras está abierta |
| `tema`, `tamano`, `pared`, `ayuda`, `leyenda` | — | — |
| `buscador` | — | tecla `/`: el panel pone el foco en el buscador |

### 6.5 Quién hace qué

| Tema | Núcleo (B) | Panel (D) | Mapa (C) |
|---|---|---|---|
| HTML | crea `div.r14t` y sus clases de estado | todo lo de adentro, menos el contenido de `.r14t-mapa` | solo dentro de `.r14t-mapa` |
| Teclado | todo (Doc 02 §5.3) | pone `tabindex` y roles | — |
| Punto nuevo | reglas 1, 2, 3, 4, 6, 9 y 10 del Doc 02 §5.4; decide `mover` y `durMs` | actualiza "hace X" con `tic` | desliza o salta el alfiler; late el pie; gira la flecha |
| Parada marcada | cambia el estado de la parada, recalcula conteo, `actualId` y `siguienteId` provisorios, genera la novedad, pide `fresco` | barra de avance, renglón, "AHORA" | acuesta el alfiler, muda el disco de llegada |
| Cámara | recibe las órdenes y las reparte por el evento `camara` | botones Centrar, Seguir y "Toda la flota" de la tira | ejecuta (tabla `CAM`, Doc 02 §3.2). Si el usuario arrastra el mapa mientras sigue: `T.seguir(false, 'arrastre')` |
| Rastro | lo mantiene en `estado.rastro` (Doc 02 §3.8) | — | lo pinta |
| Avisos emergentes y novedades | los genera (`hechosEntre`) | los muestra | — |
| Tarjeta de una parada | `paradaAbierta` | la resalta en la línea de tiempo | la tarjetita sobre el mapa |
| Leyenda, menú Capas, botón 2D / 3D | guarda el estado (`localStorage`) | botón Ayuda | los dibuja (son controles del mapa) |
| Modo pared, pantalla completa, `wakeLock` (P2) | todo | botón | `ajustar()` cuando cambia el tamaño |

Estructura del HTML (la arma D; C solo escribe dentro de `.r14t-mapa`):

```
div.r14t  (.r14t-g | .r14t-m | .r14t-c) (.r14t-oscuro) (.r14t-pared) (.r14t-demo)
├─ header.r14t-barra        contadores · "Paradas N de M" · conexión · pared · ayuda · franja y barra de la demo
└─ div.r14t-cuerpo
   ├─ aside.r14t-lado       pestañas · buscador · selectores · lista · novedades
   └─ div.r14t-escena
      ├─ div.r14t-mapa      ← elMapa (C)
      └─ div.r14t-sobre     tira de contexto · detalle flotante · avisos emergentes · carteles
```

Marcas para encontrar las cosas (las usan los revisores, quien prueba y el propio código):
cada fila de la lista y cada alfiler de celular llevan `data-clave="<clave>"`; cada renglón de
parada y cada alfiler de parada, `data-parada="<id>"`; cada contador, `data-contador="<nombre>"`;
cada texto de antigüedad que corre solo, `data-edad="<clave>"`.

`.r14t-sobre` no recibe clics (`pointer-events: none`); sus hijos sí. En tamaño `g`, con un reparto
elegido, el detalle flotante ocupa 380 px a la derecha: por eso la cámara deja 404 px de margen
derecho (lo calcula el mapa con `estado.tamano === 'g' && estado.elegido`).

Guardado en el navegador (solo el núcleo lee y escribe):
`localStorage['r14.torre.orden']`, `['r14.torre.capas']` (JSON), `['r14.torre.leyenda']`,
`['r14.torre.vista3d']`; `sessionStorage['r14.torre.elegido']`. El módulo **no toca el hash** de la
dirección. `localStorage['r14.torre.nueva']` es de la página (9.F), no del módulo.

### 6.6 `R14Torre.__diagnostico()`

Lo usan los revisores y el usuario de prueba. Devuelve:

```js
{
    version: 1, abierta: true, fuente: 'demo', conexion: 'ok',
    elegido: 'u-demo-foxtrot', viajeEnFoco: 9005, paradaAbierta: null, siguiendo: false,
    pared: false, tamano: 'g', oscuro: false,
    unidades: 10, visibles: 10,
    contadores: { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1,
                  paradasHechas: 31, paradasTotal: 90 },
    orden: ['u-demo-juliet', 'u-demo-eco' /* … claves en el orden de la lista */],
    relojes: { tic: true, sondeo: true },     // los dos en false después de cerrar()
    escuchas: 14,                             // suscripciones vivas a T.en; 0 después de destruir()
    mapa: null | {                            // lo que devuelve R14TorreMapa.diagnostico()
        cargado: true, estilo: 'standard',    // 'standard' | 'respaldo' | 'sin_token' | 'sin_webgl'
        marcadores: 15,                       // marcadores HTML vivos
        capas: [{ id: 'r14t-llegada', type: 'circle' } /* … las 5 */],
        fuentes: 4, lineas: 0,                // lineas = capas propias que no son 'circle'
        pitch: 55, zoom: 14.2, animando: false
    }
}
```

---

## 7. Qué se ve y cómo

El detalle (medidas, colores, variantes, textos) está en el Doc 02. Acá va lo que no se negocia.

### 7.1 La pantalla

- **Una sola vista que entra en la ventana** (sin scroll de página en 1440 × 900 ni en 1366 × 768):
  barra de 52 px arriba, lista de 340 px a la izquierda, mapa en el resto. Doc 02 §2.
- **Dos niveles.** *Flota:* todos los celulares, ninguna parada numerada. *Un reparto:* se elige
  de la lista o del mapa; aparecen sus paradas numeradas, el disco de llegada, su rastro y el
  detalle; los demás celulares se atenúan. Doc 02 §2.1 y §5.1.
- **Barra:** 6 contadores que filtran (Todos, En viaje, Con aviso, Sin señal, Sin salir,
  Terminaron) + "Paradas N de M" + estado de la conexión. Doc 02 §4.1.
- **Fila de la lista:** ficha con el nombre corto y el color, chofer, barritas de señal, "hace 2 s",
  barra de avance por tramos, "7 de 12", una frase de estado y el aviso más grave. Doc 02 §4.2.
- **Detalle:** estado, avance "7 de 12 · faltan 5", cuatro datos de señal (nivel, último punto,
  precisión, velocidad), el porqué de la señal, botones Centrar y Seguir, todos los avisos y la
  línea de tiempo de paradas en orden, con horas. Doc 02 §4.5 y §4.6.
- **Novedades:** lo que fue pasando (entregó, no entregó, salió, sin señal, volvió). Doc 02 §4.7.
- **Orden por defecto "Atención primero":** sin señal arriba, después con avisos, después el
  resto, y al final los que no salieron. Los que terminaron van en un grupo plegado. Doc 02 §4.3.

### 7.2 El mapa

| Cosa | Cómo se dibuja | Detalle |
|---|---|---|
| Celular | Marcador HTML, alfiler alto: cabeza con "R6 · 7/12" del color del reparto, tallo y pie. **El pie está en el punto exacto del GPS** (`anchor: 'bottom'`). Flecha de rumbo si anda | Doc 02 §3.5 |
| Celular detenido en una parada | El mismo alfiler, a color, con un cartel "en EP 61 · 6 min". **Nunca gris** | Doc 02 §3.5 |
| Celular sin señal | Cabeza rayada gris, pie hueco, cartel "sin señal 12 min". No se mueve ni se borra | Doc 02 §5.6 |
| Señal débil | Borde punteado ámbar en la cabeza + halo de precisión grande | Doc 02 §3.5 |
| Parada pendiente (solo del elegido) | Marcador HTML, alfiler bajo con su número | Doc 02 §3.6 |
| Parada que sigue | Más grande, late, con el disco de llegada de 150 m en el piso | Doc 02 §3.6 |
| Parada resuelta | Disco acostado **con su número**: verde con tilde (entregada), cuadrado rojo con cruz (no entregada), ámbar con flecha de vuelta (pospuesta) | Doc 02 §3.6 |
| Precisión del GPS | Círculo en el piso con el radio real en metros | capa `r14t-precision` |
| Sombra del alfiler | Círculo chico difuso | capa `r14t-sombra` |
| Rastro del elegido | Puntitos sueltos que se apagan en 6 min. **No se unen** | capa `r14t-rastro` |
| Paradas de los demás | Puntos chicos, solo con el interruptor "Paradas de todos" | capa `r14t-paradas` |
| Depósito | Un alfiler propio con la cantidad de celulares que hay adentro | Doc 02 §3.9 |

- **4 fuentes GeoJSON y 5 capas, todas `circle`:** `r14t-llegada`, `r14t-precision`,
  `r14t-sombra`, `r14t-rastro`, `r14t-paradas`. Ninguna `line`, `symbol`, `fill` ni
  `fill-extrusion` propia. Pintura exacta en el Doc 02 §3.7.
- **Tope: 90 marcadores HTML.** Con más de 60 paradas en un viaje, las resueltas pasan a puntos.
- **Estilo:** `mapbox://styles/mapbox/standard`; `lightPreset` `'day'` (claro) o `'night'`
  (oscuro); `showPointOfInterestLabels: false`, `showTransitLabels: false`. Respaldo a los 12 s:
  `light-v11` / `dark-v11`, sin `slot`. Doc 02 §3.1.
- **Cámara:** inclinación 50°, norte arriba, centro en el depósito, límites
  `[[-59.60, -35.60], [-57.40, -34.00]]`. Ninguna animación con `essential: true`. Doc 02 §3.2.
- **Controles a la izquierda:** Toda la flota, 2D / 3D, Capas, zoom y brújula, Leyenda. Doc 02 §3.3.
- **Un mapa por página.** Se crea una vez y se reusa (`resize()` al volver). No se destruye en `cerrar()`.
- **Clave del mapa**, en este orden: (1) `getMapboxToken()` si la página la tiene; (2)
  `GET /api/v1/settings/mapbox_access_token_public` en el mismo origen; (3) **solo si
  `T.estado.demo` y el host es `localhost` o `127.0.0.1`:**
  `fetch('https://r14trafico.com/api/v1/settings/mapbox_access_token_public', { credentials: 'omit' })`
  sin cabeceras. Si no hay clave: cartel "No se pudo cargar el mapa" y el resto funciona.
- **La clave no se escribe en ningún archivo** ni se muestra en pantalla ni en la consola.

### 7.3 Prioridades

**P1 (obligatorio):** todo lo de 7.1 y 7.2, los criterios de la sección 10 y lo que necesita el
guion de la sección 11. Incluye pantalla chica usable (pestañas Lista / Mapa) y tema oscuro.

**P2 (se hace si no pone en riesgo lo anterior; si no se hace, se anota en el cierre del paquete
y el botón no se muestra):**

1. Modo pared (Doc 02 §2.7), con pantalla completa y `wakeLock`.
2. Botón "Abrir viaje" (Doc 02 §4.5).
3. Juntar paradas del mismo lugar en una pastilla "5+1" (Doc 02 §3.9).
4. Vista previa al dejar el mouse sobre una fila (Doc 02 §5.1).

### 7.4 Textos

- Los textos de la pantalla son los del Doc 02 §7 y §4.8, tal cual, con estos cambios:
  los botones de la barra de la demo son **"Pausar" / "Reanudar"** (no "Seguir": ese nombre es
  del botón que sigue a un reparto con la cámara) y el tiempo a la próxima parada sigue 5.5.
- Castellano de acá, sin tecnicismos, sin texto de 10 px o menos.
- Nunca se muestra `driverId`, `deviceId`, `routeId` ni un código crudo.

---

## 8. Modo demostración

### 8.1 Cómo se abre

- `http://localhost:3003/torre.html?demo=1` en la vista previa estática. En producción,
  `/torre.html?demo=1`. **No pide sesión, no hace pedidos al servidor (salvo la clave del mapa),
  no abre socket.**
- Franja fija, que no se puede cerrar: **"DEMOSTRACIÓN — datos simulados"**.
- Barra de la demo: velocidad **×1 ×5 ×20** · **Pausar / Reanudar** · **Reiniciar** · reloj simulado.

| Parámetro | Qué hace |
|---|---|
| `demo=1` | usa la fuente simulada. Sin esto, `torre.html` usa la real y necesita sesión |
| `pausa=1` | arranca en pausa |
| `t=N` | arranca en el segundo simulado N (0 a 179) |
| `velocidad=1` / `5` / `20` | velocidad inicial |
| `flota=25` | suma 15 repartos (8.4) |
| `tema=oscuro` | pone `data-theme="dark"` en `<html>` |
| `sinmapa=1` | no busca la clave del mapa (para probar la pantalla sin mapa) |
| `solo=mapa` / `solo=panel` | monta una sola mitad (para desarrollar y revisar) |
| `pared=1` | modo pared (P2) |

### 8.2 Cómo funciona

- `R14TorreDemo.escenarioEn(t, opciones)` es una **función pura**: para el segundo simulado `t`
  (0 a 180, con decimales) devuelve la `RespuestaTorre` completa. Misma `t` = mismo resultado, siempre.
- Hora base: `2031-03-12T13:05:20.000Z` (10:05:20 de Buenos Aires). `servidorAhora` = base + `t`.
  `dia` = `'2031-03-12'`.
- La fuente tiene `reloj()` = base + `t` actual. En pausa el reloj no corre: los "hace X" quedan quietos.
- Entrega, en tiempo real: la respuesta completa cada 5 s y cuando le piden `pedirYa`; un
  `alPosicion` por unidad que anda cada `2 s ÷ velocidad` (mínimo 250 ms); un `alParada` en el
  momento de cada marca; un `alApp` cuando cambia. En pausa solo responde a `pedirYa`.
- A los 180 s vuelve a 0: `servidorAhora` retrocede y la pantalla lo toma como reinicio (5.7).
- Posiciones: paradas repartidas alrededor del depósito (Burzaco, Adrogué, Longchamps, Lomas) con
  azar de semilla fija (`mulberry32(14)`). Los que andan van en línea recta entre paradas, con un
  temblor de ±4 m. **Nadie llega a otra parada antes del segundo 180, salvo lo que dice el guion (8.5).**
- Las frases (`situacion.texto`, `senal.detalle`, `motivo`) se arman con las plantillas de 5.4 y 5.5.
- Todos los nombres son inventados y se nota: choferes "DEMO ALFA"…, patentes "DEMO 03"…,
  unidad "SAE DEMO". Ningún dato real.

### 8.3 El escenario en el segundo 0

Nombre de cada parada según su número global `g`: resto de `g ÷ 3` = 1 → "ESCUELA DEMO g";
= 2 → "JARDIN DEMO g"; = 0 → "CENTRO DEMO g".

| Reparto · chofer (`clave`) | Paradas (g) | Estado | Señal | Avance | Qué dice |
|---|---|---|---|---|---|
| **R3** · DEMO ALFA (`u-demo-alfa`) | 12 (1-12) | en viaje, andando a 30 km/h | Excelente · ± 8 m · hace 2 s | 4 de 12, faltan 8 | "En camino a JARDIN DEMO 5 · …" |
| **R7** · DEMO BRAVO (`u-demo-bravo`) | 10 (13-22) + vuelta al depósito | en viaje, **en una parada** hace 6 min | Buena · ± 18 m · app conectada | 3 de 10, faltan 7 | "En ESCUELA DEMO 16 hace 6 min" · después: JARDIN DEMO 17 |
| **R12** · DEMO CHARLIE (`u-demo-charlie`) | 9 (23-31) | en viaje, andando a 12 km/h, un punto cada 8 a 10 s | **Débil** · ± 42 m | 2 de 9, faltan 7 | "En camino a ESCUELA DEMO 25 · …" |
| **R15** · DEMO DELTA (`u-demo-delta`) | 10 (32-41) | en viaje, venía andando, app sin conexión | **Sin señal** hace 12 min (`cortado`) | 4 de 10, faltan 6 | "Sin señal hace 12 min" |
| **R9** · DEMO ECO (`u-demo-eco`) | 8 (42-49) | en viaje, marcó una parada hace 3 min, app conectada | **Sin señal** (`sin_gps`), último punto hace 25 min | 3 de 8, faltan 5 | "GPS apagado hace 25 min" |
| **R5** · DEMO FOXTROT (`u-demo-foxtrot`) | 8 (50-57) | en viaje, quieto hace 4 min junto a una parada que no marcó | Buena · ± 22 m | 3 de 8, faltan 5 | "Parece estar en JARDIN DEMO 53 (sin marcar)" |
| **R18** · DEMO GOLF (`u-demo-golf`) | 11 (58-68) | **sin salir**, en el depósito, app conectada | Buena (`detenido`) | 0 de 11 | "Todavía no salió" |
| **R22** · DEMO HOTEL (`u-demo-hotel`) | 6 (69-74) | **terminó** a las 09:40 | — | 6 de 6 | "Terminó a las 09:40" |
| **CDI** · DEMO INDIA (`u-demo-india`) | viaje 1 "R20": 4 (75-78) · viaje 2 "CDI": 5 (79-83) | viaje 1 terminado (07:10 a 09:15); viaje 2 en curso **sin fichar**, andando a 25 km/h | Excelente · ± 6 m | viaje 2: 1 de 5, faltan 4 | "En camino a JARDIN DEMO 80 · …" |
| **R14** · DEMO JULIET (`u-demo-juliet`) | 7 (84-90) | en viaje, marcó una parada hace 40 min, **sin posición** | **Sin señal** (`sin_gps`) | 1 de 7, faltan 6 | "Hoy no mandó ubicación" |

Además: un **celular sin viaje**, etiqueta "Reparto 31" (`d-demo-31`), en el depósito; y un
**viaje sin celular**: reparto "LIBRE", chofer "DEMO KILO", motivo `manual`.

La "vuelta al depósito" de R7 es una parada con `esDeposito: true`: va al final de la lista, sin
número, y no cuenta en el avance.

**Las paradas de R5** (es el reparto que tiene todos los casos):

| Orden | Parada | Estado | Detalle |
|---|---|---|---|
| 1 | JARDIN DEMO 50 | entregada | 08:52 a 08:59 |
| 2 | CENTRO DEMO 51 | **no entregada** | 09:10 · motivo "Local cerrado" |
| 3 | ESCUELA DEMO 52 | entregada | 09:31 a 09:40 · **marcó a 408 m de la escuela** |
| 4 | JARDIN DEMO 53 | pendiente · **es la que sigue** | el celular está parado ahí y no marcó |
| 5 | CENTRO DEMO 54 | pendiente | **sin ubicación en el mapa** (`lat` y `lng` en `null`) |
| 6 | ESCUELA DEMO 55 | pendiente | antes era la 7.ª |
| 7 | JARDIN DEMO 56 | pendiente | antes era la 6.ª |
| 8 | CENTRO DEMO 57 | **pospuesta** | motivo "No había nadie" · 1 intento |

R5: `reordenado: true`; conteo `{ total: 8, entregadas: 2, noEntregadas: 1, pospuestas: 1,
enParada: 0, hechas: 3, faltan: 5, sinUbicar: 1 }`.

**Lo que tiene que dar la pantalla en el segundo 0** (con `&pausa=1`):

| Qué | Valor |
|---|---|
| Contadores | Todos **10** · En viaje **8** · Con aviso **5** · Sin señal **3** · Sin salir **1** · Terminaron **1** |
| Paradas | **31 de 90** |
| Con aviso | R14, R9, R15, R5, R12 |
| Sin señal | R14 (hoy no mandó), R9 (GPS apagado hace 25 min), R15 (hace 12 min) |
| Orden "Atención primero" | R14, R9, R15, R5, R12, R3, R7, CDI, R18 · grupo "Terminaron (1)": R22 |
| `resumen.senal` | excelente 2 (R3, CDI) · buena 3 (R7, R5, R18) · débil 1 (R12) · sin señal 3 · no aplica 1 (R22) |
| En el alfiler del depósito | **2** (R18 y "Reparto 31") |
| Alfileres de celular sueltos | 7 (R3, R7, R12, R15, R9, R5, CDI). R14 no tiene; R22 no está en el mapa |
| Marcadores HTML en vista de flota | 8 (7 celulares + depósito) |
| Marcadores HTML con R5 elegido | 15 (los 8 de antes + 7 paradas; la 5 no tiene ubicación) |
| Grupos al pie de la lista | "Terminaron (1)" · "Celulares sin viaje (1)" · "Viajes sin celular (1)" |

### 8.4 Con `&flota=25`

Se suman 15 repartos que andan, con señal excelente: R1, R2, R4, R6, R8, R10, R11, R13, R16, R17,
R19, R21, R23, R24, R25 (choferes "DEMO EXTRA 1"…), 24 paradas cada uno (g desde 91). Paradas
hechas de cada uno = `(número % 10) + 5`. No marcan paradas durante el guion.

En el segundo 0: Todos **25** · En viaje **23** · Con aviso **5** · Sin señal **3** · Sin salir
**1** · Terminaron **1** · Paradas **166 de 450**.

### 8.5 El guion (segundos simulados)

| Segundo | Qué pasa | Qué cambia en la pantalla |
|---|---|---|
| 12 | R3 llega a JARDIN DEMO 5 | "En JARDIN DEMO 5 recién" · novedad "R3 llegó a JARDIN DEMO 5" |
| 20 | R3 entrega y sale hacia CENTRO DEMO 6 | R3 **5 de 12** · Paradas 32 de 90 · aviso "R3 entregó en JARDIN DEMO 5" |
| 45 | R7 entrega ESCUELA DEMO 16 y sale hacia JARDIN DEMO 17 | R7 **4 de 10** · Paradas 33 de 90 · aviso "R7 entregó en ESCUELA DEMO 16" |
| 70 | A R15 le vuelve la señal (excelente), 900 m más adelante | salta al lugar nuevo · Sin señal **2** · Con aviso **4** · aviso "R15 volvió a mandar ubicación" |
| 100 | R9 entrega CENTRO DEMO 45 sin moverse en el mapa | R9 **4 de 8** · Paradas 34 de 90 · sigue "GPS apagado" |
| 120 | R18 sale del depósito hacia ESCUELA DEMO 58 | En viaje **9** · Sin salir **0** · depósito **1** · novedad "R18 salió a repartir" |
| 150 | R15 deja de mandar | desde el 171: Débil, "Hace 21 s que no llega un punto" · Con aviso **5** |
| 180 | vuelve a empezar | todo como en el segundo 0 |

Valores para comprobar con `&t=N&pausa=1`:

| `t` | Todos | En viaje | Con aviso | Sin señal | Sin salir | Terminaron | Paradas |
|---|---|---|---|---|---|---|---|
| 0 | 10 | 8 | 5 | 3 | 1 | 1 | 31 de 90 |
| 30 | 10 | 8 | 5 | 3 | 1 | 1 | 32 de 90 |
| 75 | 10 | 8 | 4 | 2 | 1 | 1 | 33 de 90 |
| 130 | 10 | 9 | 4 | 2 | 0 | 1 | 34 de 90 |
| 175 | 10 | 9 | 5 | 2 | 0 | 1 | 34 de 90 |

---

## 9. Paquetes de ejecución

### 9.0 El mapa de paquetes

| Ola | Paquete | Archivos propios (nadie más los toca) | Depende de |
|---|---|---|---|
| 1 | **A · Servidor** | `server/src/torreEnVivo.ts` (nuevo) · `server/scripts/probar_torre_en_vivo.ts` (nuevo) · `server/src/index.ts` (3 toques) | — |
| 1 | **B · Núcleo web** | `server/public/js/r14-torre.js` (nuevo) · `server/scripts/probar_torre_web.js` (nuevo) | — |
| 1 | **E · Demo y página suelta** | `server/public/js/r14-torre-demo.js` (nuevo) · `server/public/torre.html` (nuevo) · `server/scripts/probar_torre_demo.js` (nuevo) | — |
| 2 | **C · Mapa 3D** | `server/public/js/r14-torre-mapa.js` (nuevo) · `server/public/css/r14-torre-mapa.css` (nuevo) | B, E |
| 2 | **D · Panel** | `server/public/js/r14-torre-panel.js` (nuevo) · `server/public/css/r14-torre.css` (nuevo) | B, E |
| 3 | **F · Integración** | `server/public/planificacion.html` · `server/public/css/planificacion.css` · `server/scripts/probar_torre_integracion.ts` (nuevo) | A, B, C, D, E |
| Etapa 2 | **G · App del celular** (opcional) | `mobile/src/*` que se indican en 9.G · `mobile/scripts/probar_latido.js` (nuevo) | etapa 1 en producción + OK de juanma |

- **Ola 1:** A, B y E a la vez. Sus únicas interfaces son la sección 5 (datos) y la sección 6 (web).
- **Ola 2:** C y D a la vez, cuando B y E cerraron. Trabajan sobre `torre.html?demo=1`.
  Para probar sin esperar al otro: `&solo=mapa` y `&solo=panel` (9.E).
- **Ola 3:** F, cuando todo lo anterior cerró.
- Ningún archivo está en dos paquetes. `index.ts` es de A. `planificacion.html` es de F.
- **Cierre de cada paquete** (lo escribe quien lo ejecuta, en su respuesta, no en un archivo):
  qué archivos tocó, la salida de cada verificación, qué P2 dejó sin hacer, y qué le falta de
  otro paquete.
- **Arreglos de encastre:** con las olas 1 y 2 cerradas, F puede hacer cambios mínimos en los
  archivos web de B, C, D y E si algo no encaja al juntar todo. Anota cada uno (archivo y motivo).
  F no toca `torreEnVivo.ts` ni `index.ts`.

Comandos de verificación (para copiar):

```bash
cd server && npx tsc --noEmit -p .                       # 0 errores (hoy tarda ~11 s y pasa)
cd server && npx ts-node scripts/probar_torre_en_vivo.ts  # termina en "TODO OK"
cd server && npx ts-node scripts/probar_gps_lotes.ts      # "TODO OK" (no se rompió lo de antes)
cd server && npx ts-node scripts/probar_recorrido_real.ts # "TODO OK"
cd server && npx ts-node scripts/probar_asistente.ts      # "203 OK, 0 FALLA" (no usa la base)
node --check server/public/js/r14-torre.js                # y lo mismo cada .js nuevo
node server/scripts/probar_torre_web.js                   # "TODO OK"
node server/scripts/probar_torre_demo.js                  # "TODO OK"
cd server && npx ts-node scripts/probar_torre_integracion.ts  # "TODO OK"
```

Vista previa: `preview_start` con el nombre `static-r14` (sirve `server/public` en el puerto 3003,
sin API). **Nunca** las configuraciones `server` ni `backend` de `.claude/launch.json`: arrancan el
servidor contra la base de producción.

---

### 9.A · Servidor

**Leer:** sección 5 entera; Doc 01 §2.3, §2.4, §2.5, §2.6, §3a, §4 y §5.

**Archivos:** `server/src/torreEnVivo.ts`, `server/scripts/probar_torre_en_vivo.ts`, `server/src/index.ts`.

**Pasos**

1. `torreEnVivo.ts`: constantes (5.4 + Doc 01 §2.5), tipos (5.2, exportados), funciones puras
   (Doc 01 §2.5 con los cambios de la sección 4), `textoDeMotivo` (5.5), `calidadDeSenal` (5.4),
   `armarEnVivo`, `crearPresenciaApp`, las 4 consultas (Doc 01 §2.4) y `registrarRutasTorre`.
2. Lo único que el módulo importa del proyecto: `distanciaMetros` de `./gpsLotes`; `DEPOSITO` y
   `RADIO_DEPOSITO_M` de `./salidaReal`; `esCuentaDePrueba` de `./reporteTorre`; `diaBuenosAires`
   de `./guardasDeViaje`. **No importa `@prisma/client` ni `./index`.** La base le llega por `deps.prisma`.
3. `registrarRutasTorre` registra:
   - `GET /api/v1/torre/en-vivo` con `deps.requireAuth` y después un `soloOficina` propio
     (rol en mayúsculas dentro de `['DRIVER', 'CHOFER', 'AUXILIAR', 'BLOCKED']` → 403
     `{ error: 'Tu usuario no puede ver la Torre de Control.' }`). Guardado de 2 s (500 ms con
     `?fresco=1`), un solo armado a la vez, `Cache-Control: no-store`. Si falla, 500 con
     `{ error: 'No se pudo armar la flota.' }`, se anota en la consola sin datos personales y **no
     se guarda el error**.
   - Su propio `deps.io.on('connection', socket => …)` con: `torre:mirar` (5.6), `join:driver`,
     `leave:driver` y `disconnect` (solo para llevar la presencia y emitir `torre:app`). No
     reemplaza ni cambia lo que hace `index.ts:18538-18563`.
   - `torre:mirar`: acepta solo un objeto. `ver === true` → `await deps.verificarToken(token)`;
     `null` → `torre:rechazo { motivo: 'sin_sesion' }`; rol de la app → `torre:rechazo { motivo:
     'sin_permiso' }`; si no → `join('torre3d')`, `leave('torre')`, `torre:ok { en }`.
     `ver === false` → `leave('torre3d')`, `join('torre')`. Cualquier otra cosa se ignora.
4. `index.ts`, **solo estos 3 toques**:
   - **Import** (junto a los de la línea 36-58):
     `import { registrarRutasTorre, avisoDePosicion } from './torreEnVivo';`
   - **Registro**, en la línea siguiente a `registrarRutasAsistente(app, { prisma, requireAuth });`
     (`index.ts:313`):
     ```ts
     registrarRutasTorre(app, {
         prisma, requireAuth, io,
         leerConfigGps: () => leerConfigGps(),
         cortesDeGps: (ids: number[]) => cortesDeGps(ids),
         verificarToken: async (token: string) => {
             try {
                 const p: any = jwt.verify(String(token || ''), JWT_SECRET);
                 const uid = p && p.userId ? String(p.userId) : '';
                 if (!uid || !(await _tokenUserActive(uid))) return null;
                 return { userId: uid, role: String(p.role || '') };
             } catch { return null; }
         },
     });
     ```
     (`leerConfigGps`, `cortesDeGps` y `_tokenUserActive` son `function`: se pueden nombrar ahí
     aunque estén más abajo, porque recién se llaman al atender un pedido.)
   - **Aviso**, dentro de `avisarPosicionEnVivo` (`index.ts:2677-2689`), después de la línea
     `io.to('torre').emit('location:update', aviso);`:
     `io.to('torre3d').emit('torre:posicion', avisoDePosicion(record, new Date()));`
5. `probar_torre_en_vivo.ts`, con el molde de `probar_gps_lotes.ts` (`esperar(que, ok, detalle)`,
   termina en "TODO OK" o sale con código 1). **Primera línea útil:**
   `process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';`
   y nunca importa `../src/index`. Casos: los 61 del Doc 01 §5 (el 59 se cambia por C11) más:
   - 5.4 fila por fila, incluidas 2a, 2b, 2c y "parado con puntos que siguen llegando = en vivo";
   - `textoDeMotivo` con los 9 códigos y uno desconocido; las plantillas de 5.5 ("1 min", "unos 3
     min", "1,2 km", "En … recién", "1 h 05 min");
   - `situacion.desde` según C6; `delDia` sumando dos rutas y en `null`;
   - `deposito` y `reglas` en la respuesta;
   - `crearPresenciaApp`: dos sockets del mismo chofer, sale uno (sigue conectado), sale el otro;
   - `torre:mirar` con un `io` de mentira: sin token, token inválido, rol `DRIVER`, rol de oficina,
     `ver: false`, y basura (`true`, `null`, texto);
   - el endpoint con un Express de mentira en `127.0.0.1` y un `prisma` de mentira (como la parte 7
     de `probar_asistente.ts`): 401 sin token, 403 con rol `CHOFER`, 200 con forma completa, dos
     pedidos juntos = un solo armado, `?fresco=1`, y un `prisma` que falla → 500 y el siguiente 200;
   - la respuesta **no contiene** las claves `password`, `token`, `phone`, `telefono`, `photo`,
     `signature`, `observations` (se busca en el JSON entero);
   - 25 repartos × 25 paradas + 4.500 puntos: `armarEnVivo` en menos de 50 ms (promedio de 20 vueltas).

**Firmas que expone** (además de los tipos de 5.2 y las puras del Doc 01 §2.5):

```ts
export function textoDeMotivo(codigo: any): string;
export function calidadDeSenal(e: EntradaCalidad): SenalTorre;
export interface EntradaCalidad {
    estadoUnidad: EstadoUnidad; ahora: Date;
    hayPuntosHoy: boolean; sinDatosSeg: number | null;
    movimiento: MovimientoTorre; appConectada: boolean;
    ultimaMarca: Date | null;            // última parada marcada hoy
    ultimaSenal: Date | null;            // última señal de cualquier precisión
    precisionM: number | null; ritmoSeg: number | null; demoraSeg: number | null;
    puntosUltMin: number; cortes: number; intervaloSeg: number;
    finDelDia: Date | null;              // para "Terminó a las …"
    delDia: { puntos: number; cortes: number; minSinDatos: number } | null;
}
export function avisoDePosicion(record: any, ahora: Date): AvisoPosicion;
export function armarEnVivo(entrada: {
    rutas: any[]; ultimos: any[]; recientes: any[]; sueltos: any[]; usuariosExtra: any[];
    conectados: string[];
    cortesDelDia: Record<number, { puntos: number; cortes: number; seg: number }> | null;
    gps: { intervaloMs: number; distanciaM: number };
}, ahora: Date): RespuestaTorre;
export function crearPresenciaApp(): {
    entrar(driverId: string, socketId: string): boolean;   // true = pasó a conectado
    salir(driverId: string, socketId: string): boolean;    // true = pasó a desconectado
    salirDeTodo(socketId: string): string[];               // driverIds que quedaron desconectados
    conectados(): string[];
};
export function registrarRutasTorre(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    io: any;
    leerConfigGps: () => Promise<{ intervaloMs: number; distanciaM: number }>;
    cortesDeGps: (routeIds: number[]) => Promise<Record<number, { puntos: number; cortes: number; seg: number }>>;
    verificarToken: (token: string) => Promise<{ userId: string; role: string } | null>;
}): void;
```

**Cuidados**

- `es2016` sin `lib` (regla 5 de la sección 0). Para recorrer un `Map`: `forEach`.
- Las consultas usan `$queryRaw` con plantilla (parámetros), nunca texto armado a mano. `LIMIT 20000` en C3.
- `cortesDeGps` se llama **una vez** por armado con todos los ids, y solo si
  `CON_CORTES_DEL_DIA` es `true`. Si tira error, `delDia` va en `null` y la respuesta sale igual.
- No se guarda nada en la base. No hay `create`, `update`, `delete` ni `upsert` en el módulo.
- No se toca `/tracking/*`, `/fleet/*`, `/control/*`, `/history/*` ni el bloque de sockets.

**Verificación:** `tsc` sin errores · `probar_torre_en_vivo.ts` "TODO OK" · `probar_gps_lotes.ts`,
`probar_recorrido_real.ts` y `probar_asistente.ts` siguen bien · `git diff --stat server/src/index.ts`
muestra una decena de líneas agregadas y ninguna borrada.

---

### 9.B · Núcleo web

**Leer:** secciones 5, 6 y 7; Doc 02 §4.1, §4.3, §4.4, §4.7, §5 entero y §10.4.

**Archivos:** `server/public/js/r14-torre.js`, `server/scripts/probar_torre_web.js`.

**Pasos**

1. Armazón del archivo (6.1) y `R14Torre` (6.2).
2. Funciones puras en `R14Torre.puras` (firmas abajo). `indiceDeColor`, `nombreCorto`, `hace` y
   `estadoVisible` se copian del Doc 02 §10.4.
3. El estado y `T` (6.4), con sus eventos.
4. La fuente real (6.3) y el reloj único.
5. `abrir`: crea `div.r14t` si no está, pone las clases, monta el panel
   (`R14TorrePanel.montar`) y después el mapa (`R14TorreMapa.montar(elMapa, T)`), arranca la
   fuente, el `tic` de 1 s, el teclado, el `ResizeObserver` y el observador del tema.
   Segunda llamada con todo montado: solo reanuda (fuente, `tic`, `mapa.ajustar()`).
   - Sin panel, o con `opciones.solo === 'mapa'`: arma un armazón mínimo
     (`div.r14t-cuerpo > div.r14t-escena > div.r14t-mapa`) y monta solo el mapa.
   - Con `opciones.solo === 'panel'`: no monta el mapa.
6. `cerrar`: `fuente.detener()`, corta `tic`, sondeo, teclado y observadores, suelta el
   `wakeLock`. Deja el HTML y el mapa. `destruir`: además desmonta y vacía.
7. Teclado (Doc 02 §5.3): un solo `keydown` en `div.r14t`; no actúa si el foco está en un campo
   de texto. `Esc` deshace de a un paso.
8. Punto nuevo (Doc 02 §5.4): `decidirMovimiento` y evento `posicion`.
9. Parada marcada (Doc 02 §5.5): `aplicarStop`, evento `parada`, novedad, `fuente.pedirYa(500)`.
10. Novedades (Doc 02 §4.7): `hechosIniciales` en la primera respuesta, `hechosEntre` en las
    siguientes. Con `reinicio` no se generan hechos y se vacía la lista.
11. Lo elegido se guarda en `sessionStorage`; si al llegar datos esa clave ya no existe, se deselecciona.
12. `T.icono`: tabla propia de dibujos SVG (los nombres de lucide que usa el Doc 02 §4.4, §3.3 y
    §6.5). Nombre desconocido → un círculo y un `console.warn` (una vez por nombre).
13. `__diagnostico()` (6.6).
14. P2: modo pared y `abrirViaje`.

**Firmas de `R14Torre.puras`**

```js
COLORES                                   // los 8 del Doc 02 §6.1
indiceDeColor(reparto)                    // → 0..7
nombreCorto(reparto)                      // → 'R6' | 'CDI' | '#9123'
hace(seg)                                 // → 'ahora' | 'hace 12 s' | 'hace 12 min' | 'hace 2 h 05 min'
horaCorta(iso)                            // → '10:31' (hora de Buenos Aires, fija UTC−3)
textoDistancia(m)                         // → '595 m' | '1,2 km'
tamanoPorAncho(px)                        // → 'g' | 'm' | 'c'
estadoDeStop(status)                      // PENDING→pendiente, ARRIVED→en_parada, COMPLETED→entregada,
                                          // UNDELIVERABLE→no_entregada, RETRY→pospuesta, otro→pendiente
estadoVisible(u, edadSenalSeg, minDetenido)   // → { codigo, tono, texto }
avisosDe(u, minDetenido)                  // → [{ n, tono, icono, texto }]  tabla del Doc 02 §4.4 + el 12 (C20)
contar(unidades)                          // → contadores de 6.4 (ignora las _oculta)
ordenar(unidades, criterio, ahoraMs)      // → copia ordenada (Doc 02 §4.3)
coincide(u, texto)                        // → null | { por: 'unidad' } | { por: 'parada', parada }
filtrar(unidades, filtro)                 // → marca _atenuada y devuelve las que pasan
paradaEnFoco(viaje)                       // → id | null  (actualId; si no hay, siguienteId)
aplicarStop(unidades, stop)               // → null | { unidad, viaje, parada, antes, ahora }
decidirMovimiento(u, aviso, ahoraMs, reglas)
        // → { ignorar, mover: 'no' | 'deslizar' | 'saltar', durMs, pedirFresco }
hechosIniciales(respuesta)                // → novedades[]
hechosEntre(antes, ahora)                 // → novedades[]   (dos RespuestaTorre)
agregarAlRastro(rastro, punto, ahoraMs, reglas)   // → rastro nuevo (Doc 02 §3.8)
distanciaM(a, b)                          // metros entre { lat, lng }
```

**`probar_torre_web.js`** (Node puro, sin dependencias, `require('../public/js/r14-torre.js')` y
usa `globalThis.R14Torre.puras`; mismo estilo `esperar(...)`, termina en "TODO OK"). Como mínimo:

- `indiceDeColor`: "R6"→6, "R 14"→6, "R22"→6, "CDI" estable entre corridas; `nombreCorto`: "R 06"→"R6", "Ruta #9123"→"#9123", "CDI NORTE"→"CDI".
- `hace`: 0, 4, 5, 59, 60, 3599, 3600, 7500.
- `estadoVisible`: un caso por cada salida (11) y **el caso clave**: en una parada hace 6 min con
  señal buena → tono `ok`, nunca `mal`.
- `avisosDe`: cada uno de los 12 y una unidad con 6 a la vez, en orden.
- `contar` y `ordenar` con 10 unidades armadas a mano que reproducen la tabla de 8.3: tienen que
  dar 10 / 8 / 5 / 3 / 1 / 1, 31 de 90, y el orden R14, R9, R15, R5, R12, R3, R7, CDI, R18.
- `ordenar` por número (R1, R2, R10, CDI), por atraso y por señal.
- `coincide`: sin acentos ni mayúsculas; por parada devuelve la parada; "7" pone primero a R7.
- `aplicarStop`: `COMPLETED` sube `hechas`, mueve `siguienteId`; `ARRIVED` pone `actualId`;
  `RETRY`; un `stop` de una ruta que no está → `null`.
- `decidirMovimiento`: aviso más viejo → `ignorar`; `mostrable: false` → `'no'`; detenido y a
  menos de `max(precisionM, 15)` m → `'no'`; normal → `'deslizar'` con `durMs` entre 800 y 3000;
  más de 20 s o más de 300 m → `'saltar'`; estaba en `sin_senal` → `pedirFresco`.
- `hechosEntre`: entregó, no entregó (con el motivo), llegó, pospuso, salió, terminó, sin señal,
  volvió, débil, cambió el orden; dos respuestas iguales → ninguno.
- `agregarAlRastro`: no agrega a menos de 30 m; saca los de más de 360 s; tope 60.

**Cuidados**

- Nunca `Date.now()` para una antigüedad. `performance.now()` solo dentro de `T.ahora()`.
- El núcleo no llama a `mapboxgl` ni arma HTML fuera de `div.r14t` y el armazón mínimo.
- No escribe el hash. No toca `_socket.removeAllListeners`. No hace `POST`.

**Verificación:** `node --check` · `probar_torre_web.js` "TODO OK" · en la vista previa, cuando E
haya cerrado: `torre.html?demo=1&pausa=1` y en la consola
`R14Torre.__diagnostico().contadores` da los valores de 8.3 (aunque todavía no haya panel ni mapa).

---

### 9.E · Demo y página suelta

**Leer:** secciones 5, 6.2, 6.3 y 8; Doc 02 §2.8 y §8.

**Archivos:** `server/public/js/r14-torre-demo.js`, `server/public/torre.html`, `server/scripts/probar_torre_demo.js`.

**Pasos**

1. `escenarioEn(t, opciones)`: función pura (8.2) que devuelve la `RespuestaTorre` de 8.3, 8.4 y
   8.5. `opciones`: `{ flota?: 25 }`. Los valores de `resumen`, `conteo`, `actualId`,
   `siguienteId`, `situacion`, `senal` y `proxima` salen **calculados** de las paradas y posiciones
   del escenario, no escritos a mano uno por uno.
2. `crearFuente(opciones)`: `{ flota?, velocidad?, pausa?, t? }` → una fuente (6.3) con
   `nombre: 'demo'`, `reloj()` y `demo`:
   `estado()` → `{ t, velocidad, enPausa, hora }` · `velocidad(n)` · `pausar(si)` ·
   `reiniciar()` · `ir(seg)`. `detener()` corta todos sus relojes.
3. `torre.html`: página mínima, en castellano, sin Tailwind y **sin** `r14-notifications.js`,
   `r14-motion.js` ni `r14-utils.js`. En `<head>`: el mismo guion de tema de `plan.html:7-16` (y
   `tema=oscuro`), la letra (`plan.html:25`), Mapbox 3.7.0 (`plan.html:35-36`), socket.io 4.7.5
   (`plan.html:24`), los 2 CSS y los 4 JS con `defer` y `?v=`. En `<body>`:
   `<div id="torre-root"></div>` a toda la ventana (`height: 100dvh`, sin scroll de página).
   Un guion corto al final lee los parámetros (8.1) y llama a
   `R14Torre.abrir({ raiz, fuente, demo, pared, solo })`.
   - Con `demo=1`: `fuente = R14TorreDemo.crearFuente(...)`, `demo: true`.
   - Sin `demo`: fuente real. Si no hay `localStorage['r14.authToken']`, no llama a `abrir`:
     muestra "Hace falta iniciar sesión" con los botones "Ir al sistema" (`/planificacion.html#control`)
     y "Ver una demostración" (`/torre.html?demo=1`). **No tiene formulario de ingreso.**
   - `solo=mapa` / `solo=panel` se pasan tal cual (para desarrollo y revisión).
   - `sinmapa=1`: define `window.R14_TORRE_SIN_MAPA = true` antes de abrir (el mapa lo respeta).
   - `<title>Torre de Control — Real de Catorce</title>`, `<meta name="robots" content="noindex">`.
4. `probar_torre_demo.js` (Node puro): carga `r14-torre-demo.js` y comprueba:
   - la forma de la respuesta contra la sección 5.2 (un validador escrito en el script: cada campo
     obligatorio, cada unión de valores);
   - cada fila de 8.3 (estado, nivel y causa de señal, conteo, frase, próxima);
   - las paradas de R5 una por una;
   - `resumen` en `t` = 0, 30, 75, 130, 175 (tabla de 8.5) y con `flota: 25` (8.4);
   - que `escenarioEn(42.5)` dos veces da el mismo JSON;
   - que nadie marca una parada fuera del guion entre 0 y 180;
   - que ningún texto contiene "undefined", "null" ni "NaN";
   - la fuente: con `pausa`, `reloj()` no avanza; a ×20 entrega los `alParada` del guion; después
     de `detener()` no llama a nada más (se espera 300 ms y se cuenta).

**Cuidados**

- La demo no hace `fetch` ni abre socket. La clave del mapa la busca el mapa (7.2), no la demo.
- Nombres inventados y evidentes. Ninguna escuela, chofer ni patente real.
- `torre.html` queda pública (es un archivo estático): no puede tener ningún dato real adentro.

**Verificación:** `node --check` de los dos JS · `probar_torre_demo.js` "TODO OK" · la página abre
en `http://localhost:3003/torre.html?demo=1&pausa=1` sin errores en la consola (con B cerrado).

---

### 9.C · Mapa 3D

**Leer:** secciones 6 y 7.2; Doc 02 §3 entero, §5.1, §5.2, §5.4, §5.5, §5.6, §6.1, §6.2, §6.5,
§6.6, §7.3, §7.6 y §10.5.

**Archivos:** `server/public/js/r14-torre-mapa.js`, `server/public/css/r14-torre-mapa.css`.

**Pasos**

1. `montar(elMapa, T)`: busca la clave (7.2). Si `window.R14_TORRE_SIN_MAPA`, sin clave o sin
   WebGL (`!mapboxgl.supported()`): cartel del Doc 02 §4.8 dentro de `elMapa`, y `diagnostico()`
   lo dice. No tira error.
2. Crea **un** mapa: estilo, cámara, límites (7.2), `attributionControl: false` + el compacto,
   `NavigationControl`, `ScaleControl`, el control propio (Toda la flota, 2D / 3D, Capas) y la Leyenda.
3. En cada `style.load`: configura Standard (`lightPreset`, etiquetas) y **vuelve a agregar** las
   4 fuentes y las 5 capas (Doc 02 §3.7). `slot` solo con Standard. Respaldo a los 12 s.
4. Marcadores por diferencia: celulares (`T.estado.unidades` con `_enMapa`), depósito, y paradas
   del viaje en foco del elegido. Clases del Doc 02 §3.5 y §3.6 (`.r14t-cel` > `.r14t-cel-caja` …).
   Se anima siempre el hijo, nunca el elemento del marcador.
5. Escucha `T.en(...)`: `datos`, `posicion`, `parada`, `app`, `seleccion`, `foco`,
   `paradaAbierta`, `resalte`, `previa`, `seguir`, `camara`, `filtro`, `capas`, `rastro`, `tic`,
   `tema`, `tamano`, `pared`, `leyenda`. Guarda cada desuscripción y las llama en `desmontar()`.
6. Deslizado: un solo `requestAnimationFrame` para todos; corre solo si algo se mueve. Cada cuadro:
   `setLngLat` de los que se mueven y un `setData` de `r14t-f-piso`. Con `menosMovimiento`, salta.
7. Cámara: tabla `CAM` (Doc 02 §3.2), sin `essential`. Seguir: `jumpTo` en cada cuadro del
   deslizado; `dragstart` con `originalEvent` → `T.seguir(false, 'arrastre')`.
8. Clics: alfiler de celular → `T.elegir(clave, 'mapa')`; depósito → lista de los que están
   adentro (`T.elegir(clave, 'deposito')`); parada → `T.abrirParada(id, 'mapa')`; punto de
   `r14t-paradas` → elegir y abrir; mapa vacío → `T.cerrarParada()`.
9. `ajustar()` = `mapa.resize()`. `desmontar()`: desuscribe todo, corta el cuadro de animación,
   saca los marcadores y hace `mapa.remove()`.
10. `diagnostico()` (6.6): `lineas` = cantidad de capas de `mapa.getStyle().layers` cuyo `id`
    empieza con `r14t-` y cuyo `type` no es `circle`. Tiene que dar 0 siempre.
11. P2: pastilla "5+1" y vista previa (`previa`).

**Cuidados**

- **Ni una capa `line`.** Tampoco `symbol`, `fill` ni `fill-extrusion` propias.
- No llama a ningún servicio de Mapbox fuera del mapa mismo (ni Directions, ni Map Matching, ni Geocoding).
- La clave no se escribe en la consola ni en el HTML.
- No lee ni escribe `localStorage`: usa `T.estado` y `T.fijar…`.
- Los alfileres son `button` con `tabindex="-1"` y `aria-label` completo ("R6, GOMEZ CARLOS, 7 de 12, en camino").
- Tema oscuro: `lightPreset: 'night'` y las capas siguen legibles (`circle-emissive-strength: 1`).

**Verificación** (vista previa, 1440 × 900): `node --check` ·
`torre.html?demo=1&pausa=1&solo=mapa` carga el mapa sin errores en la consola ·
`R14Torre.__diagnostico().mapa` da `lineas: 0`, `fuentes: 4`, 5 capas `circle`, `marcadores: 8` ·
con `&flota=25` y un reparto elegido, `marcadores <= 90` · a ×1 los alfileres se deslizan y a los
70 s R15 salta · `&tema=oscuro` · con "menos movimiento" emulado no hay deslizados ·
`&sinmapa=1` muestra el cartel · abrir y `R14Torre.destruir()` 5 veces: `document.querySelectorAll('.mapboxgl-map').length` vuelve a 0.

---

### 9.D · Panel

**Leer:** secciones 6, 7.1, 7.3 y 7.4; Doc 02 §2, §4 entero, §5.1, §5.3, §6 entero, §7 entero y §10.5.

**Archivos:** `server/public/js/r14-torre-panel.js`, `server/public/css/r14-torre.css`.

**Pasos**

1. `r14-torre.css`: el bloque de variables `.r14t { --t-… }` del Doc 02 §6.3 (claro y
   `.r14t-oscuro`), el armazón de 6.5 para `g`, `m` y `c`, y un reinicio propio para `button`,
   `input` y `select` dentro de `.r14t` (la página grande trae estilos globales y Tailwind;
   `torre.html` no trae nada: tiene que verse igual en las dos).
2. `montar(elRaiz, T)`: arma la barra, el lado y la escena; devuelve `{ elMapa, desmontar }`.
3. Barra: contadores (`T.contadores()`, `aria-pressed`), "Paradas N de M", pastilla de conexión,
   botón Ayuda, botón de pared (P2). Con `T.estado.demo`: la franja "DEMOSTRACIÓN — datos
   simulados" y la barra de la demo (×1 ×5 ×20, Pausar / Reanudar, Reiniciar, reloj), usando `T.demo`.
4. Lista (Doc 02 §4.2): filas por diferencia, grupos plegables al pie, buscador, selector de
   orden y de unidad de negocio. No se reordena debajo del mouse.
5. Detalle (Doc 02 §4.5 y §4.6): flotante en `g`; reemplaza la lista en `m` y `c`. Línea de tiempo
   con un encabezado por viaje; clic en el encabezado → `T.enfocarViaje(routeId)`.
6. Novedades (Doc 02 §4.7) y avisos emergentes (máximo 3, 6 s, `aria-live="polite"`).
7. Carteles y estados (Doc 02 §4.8), incluidos "Se venció la sesión", "No tenés permiso", sin
   repartos, sin resultados y conexión cortada. Botón "Iniciar sesión": si existe
   `window.showSection` (página grande) hace `location.reload()`; si no, va a
   `/planificacion.html#control`. "Ver una demostración" abre `/torre.html?demo=1` en otra pestaña.
8. Tira de contexto sobre el mapa: "< Toda la flota" · nombre · "Seguir" / "Dejar de seguir".
9. Ayuda: atajos (Doc 02 §7.7), abre la leyenda (`T.fijarLeyenda(true)`) y, si
   `T.volverAnterior`, el botón "Volver a la Torre anterior".
10. `tic`: actualiza por `textContent` los elementos con `data-edad="<clave>"` y los "hace N min"
    de carteles. No redibuja filas.
11. Pantalla chica (`c`): pestañas Lista / Mapa / Novedades; el detalle ocupa toda la pantalla.
12. `desmontar()`: desuscribe todo y vacía `elRaiz`.

**Cuidados**

- Todo dato va con `textContent`. Los únicos `innerHTML` son con textos fijos o con `T.icono(...)`.
- Colores de reparto solo por `T.color(u._ci)`. Estado nunca solo por color: siempre con forma,
  icono o texto (Doc 02 §6.7).
- Tamaños mínimos: texto de 11 px o más; botones de 32 px o más (44 en `c`).
- Roles: lista `role="listbox"` con `aria-activedescendant`; filas `role="option"`; contadores
  `aria-pressed`; foco visible.
- El panel no llama a `mapboxgl` ni toca `.r14t-mapa`.

**Verificación** (vista previa): `node --check` · `torre.html?demo=1&pausa=1&solo=panel` en
1440 × 900 y 1366 × 768: sin scroll de página
(`document.documentElement.scrollHeight <= innerHeight`), contadores y orden de 8.3 ·
elegir R5: las 8 paradas en orden con sus textos de 8.3 · buscar "DEMO 16" → R7 ·
`&t=75&pausa=1` → Sin señal 2 · 1100 × 800 (`m`) y 375 × 812 (`c`) usables ·
`&tema=oscuro` legible · sin errores en la consola · abrir y `destruir()` 5 veces: la raíz queda vacía.

---

### 9.F · Integración

**Leer:** secciones 2 (D11, D12), 6.2, 10, 11 y 12; Doc 02 §10.3; Doc 01 §4 (tabla "No romper").

**Archivos:** `server/public/planificacion.html`, `server/public/css/planificacion.css`,
`server/scripts/probar_torre_integracion.ts`.

**Pasos en `planificacion.html`**

1. `<head>`: después de la línea 41, `<link rel="stylesheet" href="/css/r14-torre.css?v=AAAAMMDD">`
   y `<link rel="stylesheet" href="/css/r14-torre-mapa.css?v=AAAAMMDD">`. Después de la línea 46,
   los tres guiones con `defer`, en este orden: `r14-torre.js`, `r14-torre-panel.js`,
   `r14-torre-mapa.js`, con `?v=AAAAMMDD`. **No se carga `r14-torre-demo.js` en esta página.**
2. `#view-control` (`plan.html:2888-2987`): se le saca `space-y-8`; adentro, primero
   `<div id="torre-root" class="min-w-0"></div>`; después las tres tarjetas actuales, sin cambiar
   nada de ellas, envueltas en `<div id="control-viejo" class="hidden space-y-8"> … </div>`.
   Dentro de `#control-viejo`, arriba, una franja con el botón **"Probar la Torre nueva"**.
3. Junto a `let controlMap = null;` (`plan.html:4557`):
   ```js
   const R14_TORRE_NUEVA_POR_DEFECTO = true;
   const R14_TORRE_NUEVA = (function () {
       try { const v = localStorage.getItem('r14.torre.nueva'); if (v === '0') return false; if (v === '1') return true; } catch (_) {}
       return R14_TORRE_NUEVA_POR_DEFECTO;
   })();
   function r14TorreElegir(nueva) {       // 'Volver a la Torre anterior' y 'Probar la Torre nueva'
       try { localStorage.setItem('r14.torre.nueva', nueva ? '1' : '0'); } catch (_) {}
       location.reload();
   }
   ```
4. Guardia `if (R14_TORRE_NUEVA) return;` como **primera línea** de estas 8 funciones:
   `onLiveLocationUpdate` (`4053`), `initControlMap` (`8839`), `loadControlLiveData` (`9963`),
   `startControlAutoRefresh` (`10143`), `loadAllActiveRoutesPanel` (`10239`),
   `startAllActiveRoutesPolling` (`10319`), `loadControlTrailAllActive` (`10408`),
   `loadControlTrailAndSummary` (`10484`). Los números de línea se corren con los pasos 1 a 3:
   buscar por nombre de función.
5. `showSection` (`plan.html:5615`), en el bloque `if(id === 'control') { … } else { … }`
   (`5713-5724`):
   ```js
   // al entrar a control
   if (R14_TORRE_NUEVA) {
       document.getElementById('main-view')?.classList.add('torre-main');
       document.getElementById('control-viejo')?.classList.add('hidden');
       const abrirTorre = () => {
           const v = document.getElementById('view-control');
           if (!v || v.classList.contains('hidden') || !window.R14Torre) return;
           window.R14Torre.abrir({ raiz: document.getElementById('torre-root'),
                                   alVolverAnterior: () => r14TorreElegir(false) });
       };
       if (window.R14Torre) abrirTorre();
       else document.addEventListener('DOMContentLoaded', abrirTorre, { once: true });
   } else {
       document.getElementById('control-viejo')?.classList.remove('hidden');
       document.getElementById('torre-root')?.classList.add('hidden');
   }
   // al ir a cualquier otra vista
   document.getElementById('main-view')?.classList.remove('torre-main');
   if (window.R14Torre) window.R14Torre.cerrar();
   ```
   `checkExpiryAlerts()` se sigue llamando igual. Lo que ya está en ese bloque no se borra (las
   guardias del paso 4 lo dejan sin efecto).
6. Cierre de sesión (`handleLogout`, cerca de `plan.html:5371`): agregar
   `if (window.R14Torre) window.R14Torre.destruir();`.
7. No se tocan: `ACCESS_PROFILES`, el título de la vista, `getMapboxToken`, `ensureMapboxLoaded`,
   `MAPBOX_STYLE`, `checkExpiryAlerts`, `initSocketIO`, ni nada fuera de lo listado.

**En `planificacion.css`:** junto a `#main-view.compact-main` (`plan.css:196-201`):
`#main-view.torre-main { padding: 12px !important; overflow: hidden; }` y, para que la raíz ocupe
el alto: `#main-view.torre-main > #view-control { height: 100%; }` y
`#main-view.torre-main #torre-root { height: 100%; }`. Subir el `?v=` de `planificacion.css` en `plan.html:37`.

**`probar_torre_integracion.ts`** (se corre con `cd server && npx ts-node scripts/probar_torre_integracion.ts`;
primera línea útil: la `DATABASE_URL` de mentira de 9.A; nunca importa `../src/index`). Cuatro controles:

- **Servidor ↔ demo:** arma una respuesta chica con `armarEnVivo` (3 unidades hechas a mano, una
  con todo: posición, próxima, dos viajes, parada pospuesta) y compara **los nombres de los campos**
  de cada objeto (raíz, unidad, viaje, parada, posición, movimiento, situación, señal, celular,
  próxima, `celularesSinViaje[]`, `viajesSinCelular[]`) con los de `escenarioEn(0)`. Tienen que ser
  los mismos.
- **Servidor ↔ núcleo:** pasa esa respuesta por `contar`, `ordenar`, `estadoVisible`, `avisosDe`
  y `hechosIniciales`: no tiran error y `contar().todos === resumen.repartos`.
- **Demo ↔ núcleo:** carga `r14-torre.js` y `r14-torre-demo.js` con `require` y comprueba,
  pasando `escenarioEn(t)` por las puras del núcleo: contadores y orden de 8.3; la tabla de `t`
  de 8.5; `flota: 25` (8.4); `hechosEntre(escenarioEn(19), escenarioEn(21))` da "R3 entregó en
  JARDIN DEMO 5"; `hechosEntre(escenarioEn(69), escenarioEn(71))` da "R15 volvió a mandar ubicación".
- **La página:** lee `planificacion.html` como texto: `id="torre-root"` e `id="control-viejo"`
  aparecen una sola vez; las 8 funciones tienen la guardia como primera línea; no se carga
  `r14-torre-demo.js`; siguen definidas `getMapboxToken`, `ensureMapboxLoaded` y `checkExpiryAlerts`.

**Verificación**

- Sintaxis de los guiones de la página (hoy da "bloques revisados: 6" sin errores):
  ```bash
  node -e "const fs=require('fs'),vm=require('vm');const h=fs.readFileSync('server/public/planificacion.html','utf8');const re=/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;let m,n=0;while((m=re.exec(h))){n++;try{new vm.Script(m[1],{filename:'bloque'+n})}catch(e){console.log('MAL bloque',n,e.message);process.exitCode=1}}console.log('bloques revisados:',n)"
  ```
- `probar_torre_integracion.ts` "TODO OK" y todos los comandos de 9.0.
- Vista previa, `http://localhost:3003/planificacion.html`, **sin iniciar sesión** (la página
  tiene una pantalla de ingreso encima: no se usa; todo se hace desde la consola de la vista previa):
  1. `document.getElementById('login-gate').style.display = 'none'; showSection('control');`
  2. Se ve la Torre nueva dentro de la página con el cartel de sesión o de conexión (en la vista
     previa no hay API: es lo esperado). No hay errores de JavaScript en la consola (los 404 de
     `/api/...` son esperados).
  3. Pedidos de red: **ninguno** a `/fleet/locations`, `/control/active-routes`,
     `/control/snap-to-roads` ni `/tracking/recorrido-vivo`. `document.querySelectorAll('.mapboxgl-map').length <= 1`.
  4. Con la demo adentro de la página (solo para mirar el encastre; el guion se carga a mano):
     ```js
     R14Torre.destruir();
     await new Promise(r => { const s = document.createElement('script'); s.src = '/js/r14-torre-demo.js'; s.onload = r; document.head.appendChild(s); });
     R14Torre.abrir({ raiz: document.getElementById('torre-root'), demo: true, fuente: R14TorreDemo.crearFuente({ pausa: true }) });
     ```
     En 1440 × 900 y 1366 × 768: sin scroll de página, la barra lateral del sistema no tapa nada,
     el tema oscuro del sistema (`toggleDarkMode()`) cambia la Torre, y ningún estilo de la página
     grande deforma botones ni campos.
  5. `showSection('weekly')` y después `R14Torre.__diagnostico().relojes` → los dos en `false`.
     Ir y volver 10 veces entre `control` y `weekly`: sigue habiendo un solo `.mapboxgl-map` y la
     cantidad de `escuchas` no crece.
  6. `localStorage.setItem('r14.torre.nueva','0'); location.reload();` y repetir el paso 1: se ve
     la Torre anterior con su botón "Probar la Torre nueva", y la nueva no se abre. Volver a dejar
     `'1'` (o borrar la clave) al terminar.
  7. HDR, Clientes y Flota siguen abriendo (`showSection('hdr')`, `showSection('schools')`,
     `showSection('fleet-costs')`) sin errores de JavaScript nuevos.
- Correr el guion de la sección 11 una vez, completo, antes de dar por cerrado.

---

### 9.G · App del celular (etapa 2, opcional, **no se ejecuta sin el OK de juanma**)

**Cuándo:** con la etapa 1 en producción y mirada al menos dos días. Se publica por OTA
(`eas update`), sin APK nuevo. Los celulares usan el canal `preview`.

**Qué se hace** (Doc 01 §3b):

| Orden | Mejora | Archivos |
|---|---|---|
| 1 | **B4** El semáforo de la app mira la cola de lotes (`puntosEnCola`) y no la vieja | `mobile/src/screens/TrackScreen.tsx` (cerca de la línea 654), `mobile/src/api.ts` |
| 1 | **B2** Aviso de estado (permiso, ubicación prendida, puntos en cola), como mucho una vez por minuto, dentro del lote y por el socket | `mobile/src/gpsLote.ts`, `mobile/src/locationTask.ts`, `mobile/src/screens/TrackScreen.tsx` |
| 2 | **B1** Latido: un punto por minuto aunque esté parado (segunda tarea de ubicación, `Accuracy.Balanced`, 60 s). **Apagado por defecto**; se prende desde el servidor para 2 choferes de prueba | `mobile/src/locationTask.ts`, `mobile/src/screens/TrackScreen.tsx`, `mobile/src/api.ts` |

Del lado del servidor (en ese momento `index.ts` y `torreEnVivo.ts` ya no tienen dueño de etapa 1):
aceptar `estado` en `/tracking/lote` sin romper las apps viejas; `gps_config.latido` (lista de
choferes) en `/tracking/config`; `gps.latidoSeg` y `celular.estadoApp` en la respuesta (versión 2
del contrato, campos nuevos opcionales); y con latido prendido, la regla de señal pasa a ser
directa: parado y sin latido por más de 150 s = sin señal.

**Riesgo:** medio. Una segunda tarea de ubicación es justo la zona del incidente del 20-nov.
Por eso: primero B4 + B2 (no cambian cómo se toma el GPS), B1 solo para 2 choferes, y vuelta
atrás inmediata apagando `gps_config.latido` desde el servidor (sin publicar nada).

**No se hace:** `BestForNavigation` (B6), mandar el punto también por socket (B7), cambiar
2 s / 5 m (B11). Batería y tipo de red (B8, B9) necesitan un APK nuevo: quedan para el próximo.

**Verificación:** `mobile/scripts/probar_gps_lote.js` y `probar_gps_auto.js` siguen bien ·
`probar_latido.js` nuevo · prueba en 2 teléfonos un día entero antes de prenderlo para más ·
después de cada OTA, `eas channel:view preview`.

---

## 10. Criterios de aceptación (revisión de Sonnet)

Cada criterio tiene un código para citarlo en el informe. **Un solo criterio "bloquea" sin cumplir
= no se publica.** Los marcados (aviso) se informan y no bloquean.

Reparto sugerido: revisor 1 = servidor (10.1, 10.2, 10.3 hasta R5); revisor 2 = web (10.3 desde
R6, 10.4, 10.5, 10.6, 10.7); revisor 3 = integración y contrato (10.8 y el cruce de 10.1 C7-C9).
Los revisores **no arreglan**: informan con archivo, línea, qué falla y cómo reproducirlo.
Valen las mismas reglas duras de la sección 0 (no arrancar el servidor, no tocar la base, no iniciar sesión).

### 10.1 Que haga lo correcto

| # | Criterio | Cómo se comprueba |
|---|---|---|
| C1 | Todos los comandos de 9.0 terminan bien | correrlos |
| C2 | `calidadDeSenal` cumple la tabla 5.4 fila por fila; **un camión parado en una parada nunca da `sin_senal` ni `debil` antes de los 15 min** | leer la función contra la tabla + casos del script |
| C3 | La antigüedad sale del reloj del servidor (`edadDelPunto`); la web no usa `Date.now()` para ninguna edad | `grep -n "Date.now" server/public/js/r14-torre*.js` y revisar cada uso |
| C4 | Conteos: `hechas = entregadas + noEntregadas`; `faltan = total − hechas`; el depósito no cuenta; la que sigue es la primera `pendiente` o `pospuesta` por orden, aunque no tenga ubicación | script + lectura |
| C5 | Con 2 o 3 viajes en el día hay **una** unidad con todos sus viajes; el viaje actual se elige por actividad real | script (Doc 01 §5) |
| C6 | Un aviso de posición más viejo que el que ya se tiene no mueve nada; uno con precisión de 51 a 100 m no mueve el alfiler pero sí renueva "hace X" | script de B + demo |
| C7 | **Mismo contrato en los tres lados:** las claves de los objetos que arma `armarEnVivo` son las mismas que las de `escenarioEn(0)` y las de la sección 5.2 | `probar_torre_integracion.ts` |
| C8 | Todo campo que la web lee existe en 5.2 (no hay `u.algo` inventado) | buscar en los JS los accesos a campos de unidad, viaje, parada, señal y posición |
| C9 | Los números de 8.3, 8.4 y 8.5 salen iguales en la demo, en el núcleo y en la pantalla | scripts + mirar `torre.html?demo=1&pausa=1` y `&t=75`, `&t=130` |
| C10 | Lista, detalle, alfiler y contadores dicen **lo mismo** del mismo reparto (mismo "N de M", mismo estado) | mirar R3, R5, R7 y R15 en la demo |
| C11 | Parada marcada (`stop:updated`): cambia en lista, detalle y mapa en menos de 2 s, sin recargar | demo a ×1, segundo 20 y 45 |
| C12 | Sin mapa (`&sinmapa=1`) la lista, el detalle y las novedades funcionan | mirar |
| C13 | Estados de error con su texto: sin sesión, sin permiso, conexión cortada, sin repartos, sin resultados | `torre.html` sin `demo` (sin sesión) y lectura del panel |
| C14 | El orden "Atención primero" no se rehace debajo del mouse | mirar a ×5 con el puntero sobre la lista |

### 10.2 Seguridad

| # | Criterio | Cómo se comprueba |
|---|---|---|
| S1 | `GET /api/v1/torre/en-vivo` sin token → 401; con rol `DRIVER`, `CHOFER`, `AUXILIAR` o `BLOCKED` → 403. La ruta lleva `requireAuth` puesto a mano (el prefijo no está en `PROTECTED_PREFIXES`) | script de A + leer `registrarRutasTorre` |
| S2 | La respuesta no trae teléfonos, contraseñas, tokens, fotos, firmas, observaciones, cajones ni datos de contacto del cliente. Solo lo de 5.2 | script (búsqueda de claves) + leer los `select` de las consultas |
| S3 | `torre:posicion` y `torre:app` salen **solo** a la sala `torre3d`. Para entrar hace falta `torre:mirar` con un token válido de oficina | script con `io` de mentira + leer |
| S4 | El módulo no escribe en la base: ningún `create`, `update`, `delete`, `upsert`, `$executeRaw` | `grep -nE "\.(create|update|delete|upsert)|executeRaw" server/src/torreEnVivo.ts` → nada |
| S5 | Consultas crudas con parámetros (`$queryRaw` con plantilla). Ningún `$queryRawUnsafe` con texto pegado | leer |
| S6 | La web no mete datos en `innerHTML` sin escapar | `grep -n "innerHTML\|insertAdjacentHTML\|outerHTML" server/public/js/r14-torre*.js` y revisar cada uno |
| S7 | La clave de Mapbox no está escrita en ningún archivo, ni sale por consola. El pedido a `r14trafico.com` se hace solo en demo + `localhost`, con `credentials: 'omit'` y sin cabeceras | `grep -rn "pk\.ey" server/public/js/r14-torre* server/public/torre.html` → nada; leer |
| S8 | El token de sesión nunca va en una dirección (ni `?token=`); solo en la cabecera y en el mensaje `torre:mirar` | leer la fuente real |
| S9 | `torre.html` no tiene datos reales, no tiene formulario de ingreso, no carga `r14-notifications.js` y lleva `noindex` | leer |
| S10 | Los errores del servidor no devuelven trazas ni consultas al navegador | leer el `catch` del endpoint |
| S11 | No se tocaron `server/.env`, `server/prisma/`, `package.json`, `package-lock.json`, `mobile/`, `client/` | `git status --short` y `git diff --stat` |
| S12 (aviso) | Cualquier cuenta de oficina puede pedir `en-vivo` aunque no tenga el módulo "control" en su perfil (los permisos por módulo son del navegador en todo el sistema). Se informa; no se arregla acá | — |

### 10.3 Rendimiento

| # | Criterio | Cómo se comprueba |
|---|---|---|
| R1 | Cantidad fija de consultas por armado (las 4 del Doc 01 §2.4 + `cortesDeGps` + config): **no crece con la cantidad de repartos** (sin N+1) | script: el `prisma` de mentira cuenta llamadas con 3 y con 25 repartos → mismo número |
| R2 | Guardado de 2 s y un solo armado a la vez: 5 pedidos juntos = 1 armado | script |
| R3 | `armarEnVivo` con 25 × 25 paradas y 4.500 puntos tarda menos de 50 ms | script |
| R4 | Respuesta de 25 × 25: menos de 300 KB sin comprimir | script (`JSON.stringify(...).length`) |
| R5 | El servidor no hace ningún pedido a Mapbox por la Torre nueva | `grep -n "mapbox\|fetch(" server/src/torreEnVivo.ts` → nada |
| R6 | **Cuota de Mapbox:** un solo mapa por página; `cerrar()` no lo destruye; la Torre vieja dormida no crea el suyo; la web no llama a Directions, Map Matching ni Geocoding | `document.querySelectorAll('.mapboxgl-map').length` · pedidos de red: solo estilo, teselas, letras y sprites |
| R7 | Nunca más de 90 marcadores HTML | `&flota=25`, elegir R1 → `__diagnostico().mapa.marcadores <= 90` |
| R8 | Un solo `requestAnimationFrame` de deslizado y solo mientras algo se mueve; un solo reloj de 1 s | en pausa: `__diagnostico().mapa.animando === false` · leer |
| R9 | No se recrean nodos en cada refresco | guardar `const f = document.querySelector('[data-clave="u-demo-alfa"]')`, esperar 2 refrescos (10 s) y comparar: es el mismo nodo. Igual con un alfiler |
| R10 | **Sin fugas al entrar y salir:** 20 veces `cerrar()` + `abrir()` (y en `plan.html`, ir y volver de la vista): un solo mapa, `escuchas` no crece, `relojes` en `false` al cerrar, y `_socket.listeners('torre:posicion').length <= 1` | consola de la vista previa |
| R11 | Con la pestaña oculta no pide; al volver pide en el acto | leer (`visibilitychange`) |
| R12 | En régimen normal: 4 pedidos por minuto a `en-vivo`; nunca más de un pedido en vuelo; al menos 2 s entre dos `fresco` | leer la fuente real + contar en la demo las llamadas a `pedirYa` |
| R13 | Mover el mapa con `&flota=25` y "Paradas de todos" prendido se ve fluido (30 cuadros por segundo o más en la vista previa) | contar cuadros 5 s con `requestAnimationFrame` mientras se arrastra |
| R14 (aviso) | `cortesDeGps` puede tardar al final del día. Medir en la prueba de humo (12.3); si `en-vivo` pasa de 1,5 s, apagar `CON_CORTES_DEL_DIA` | — |

### 10.4 Sin líneas

| # | Criterio | Cómo se comprueba |
|---|---|---|
| L1 | `R14Torre.__diagnostico().mapa.lineas === 0` en: flota, reparto elegido, siguiendo, con rastro, con "Paradas de todos", tema oscuro y estilo de respaldo | consola, en cada estado |
| L2 | En `r14-torre-mapa.js` no hay `type: 'line'`, `'line-`, `LineString`, `'symbol'`, `'fill'`, `fill-extrusion`. Hay exactamente 5 `addLayer` | `grep -nE "line|LineString|symbol|fill" server/public/js/r14-torre-mapa.js` y revisar cada resultado |
| L3 | No hay un SVG ni un lienzo encima del mapa que una puntos (`<line`, `<polyline`, `<path` entre paradas) | `grep` en JS y CSS del mapa + mirar |
| L4 | La Torre nueva no pide `/tracking/recorrido-vivo`, `/control/snap-to-roads` ni `/control/map-matching-batch` | `grep -rn "recorrido-vivo\|snap-to-roads\|map-matching" server/public/js/r14-torre*` → nada |
| L5 | El rastro son puntitos sueltos; parado queda uno solo | demo: elegir R3 a ×1; elegir R7 |

(El tallo de un alfiler y el hilo vertical de la línea de tiempo del panel no son líneas de recorrido: están permitidos.)

### 10.5 Movimiento

| # | Criterio | Cómo se comprueba |
|---|---|---|
| M1 | Nada anima ni transiciona el `transform` del elemento de un marcador (`.mapboxgl-marker`, `.r14t-cel`, `.r14t-par`) ni de un `.mapboxgl-popup`. Se anima un hijo | leer los CSS: ninguna regla de `transition`, `animation` o `transform` sobre esos selectores |
| M2 | Ningún `transform` en `#view-control`, `#torre-root` ni `div.r14t` | leer CSS + `getComputedStyle(...).transform === 'none'` |
| M3 | Entradas de menos de 300 ms. Solo pasan de eso el deslizado del alfiler, el latido del pie (600 ms, una vez por punto), el latido de la parada que sigue y los vuelos de cámara | leer la tabla del Doc 02 §6.6 contra el CSS |
| M4 | Con `prefers-reduced-motion` o `html[data-r14-motion="off"]`: sin deslizados, sin latidos, sin vuelos (salta) y todo funciona | emular y mirar |
| M5 | Se animan llegadas, no re-dibujos: el refresco de cada 15 s (5 s en la demo) no vuelve a animar filas ni alfileres | mirar 30 s en pausa y a ×1 |
| M6 | Ninguna llamada de cámara lleva `essential: true` | `grep -n "essential" server/public/js/r14-torre-mapa.js` → nada |
| M7 | Curvas: las de la página (`--r14-mov-entra`, `--r14-mov-suave`) o las mismas copiadas en `--t-entra`, `--t-suave` | leer CSS |

### 10.6 Tema oscuro y que se pueda usar

| # | Criterio | Cómo se comprueba |
|---|---|---|
| O1 | `&tema=oscuro`: mapa de noche, todo texto se lee (contraste 4,5 a 1 o más en 6 textos tomados al azar), los alfileres y las paradas resaltan | mirar + medir |
| O2 | Cambiar el tema con la pantalla abierta la cambia sin recargar | en `plan.html`: `toggleDarkMode()` |
| O3 | Ningún estado depende solo del color: sin señal = rayado + texto; no entregada = cuadrado + cruz; débil = punteado + texto | mirar en escala de grises |
| O4 | Teclado completo (Doc 02 §5.3), foco visible, `Esc` de a un paso | probar |
| O5 | Sin scroll de página en 1440 × 900 y 1366 × 768; usable en 1100 × 800 y 375 × 812 | `document.documentElement.scrollHeight <= innerHeight` |
| O6 | Se ve igual dentro de `plan.html` (con Tailwind y los estilos de la página) que en `torre.html` | comparar los dos |

### 10.7 Textos

| # | Criterio | Cómo se comprueba |
|---|---|---|
| T1 | Los textos son los del Doc 02 §7 y §4.8 y los de 5.4, 5.5 y 7.4 de este plan | leer |
| T2 | No aparece "undefined", "null", "NaN", un `id` técnico ni un código crudo (`no_habia_nadie`, `sin_gps`, `u-…`) | `document.querySelector('.r14t').innerText` y buscar |
| T3 | Castellano de acá ("Probá", "Recargá", "Iniciá"), sin tecnicismos, sin emojis | leer |
| T4 | Ningún texto de menos de 11 px | `[...document.querySelectorAll('.r14t *')].filter(e => !e.children.length && e.textContent.trim() && parseFloat(getComputedStyle(e).fontSize) < 11).length === 0` |
| T5 | "Seguir" es solo seguir a un reparto. La demo dice "Pausar" y "Reanudar" | mirar |
| T6 | La franja "DEMOSTRACIÓN — datos simulados" está siempre a la vista en la demo y no se puede cerrar | mirar |

### 10.8 No romper lo demás

| # | Criterio | Cómo se comprueba |
|---|---|---|
| N1 | Archivos nuevos o cambiados: solo los de la tabla 9.0 | `git status --short` |
| N2 | `index.ts`: solo los 3 toques, ninguna línea borrada | `git diff server/src/index.ts` |
| N3 | `planificacion.html`: solo lo de 9.F. Las 8 funciones viejas ganaron una línea y nada más. `getMapboxToken`, `ensureMapboxLoaded`, `MAPBOX_STYLE`, `checkExpiryAlerts` intactas | `git diff server/public/planificacion.html` |
| N4 | El interruptor funciona en los dos sentidos (9.F, verificación 6) | vista previa |
| N5 | HDR, Clientes, Flota, Planificación semanal y Estado de Choferes abren sin errores nuevos | vista previa (9.F, verificación 7) |
| N6 | Los endpoints y avisos viejos están igual (`/fleet/locations`, `/control/*`, `/tracking/*`, `location:update`) | `git diff` |
| N7 | Nadie corrió `prisma db push`, `migrate`, `npm run dev` ni `npm start`; nadie inició sesión | los cierres de los paquetes |

---

## 11. Guion del usuario de prueba (Haiku)

### 11.1 Cómo se abre (para quien prueba)

Sos una persona de Tráfico que **nunca vio esta pantalla**. Nadie te la explica. Usás el panel
"Navegador" de la aplicación.

1. Arrancá la vista previa: `preview_start` con el nombre **`static-r14`**. (Si ya está andando, la
   reusa.) No arranques ninguna otra configuración.
2. Poné la ventana en 1440 × 900: `resize_window` con `width: 1440`, `height: 900`.
3. Abrí: **`http://localhost:3003/torre.html?demo=1&pausa=1`**
4. Esperá hasta 10 segundos a que cargue el mapa. Arriba tiene que decir "DEMOSTRACIÓN — datos
   simulados". La demostración arranca **en pausa**: nada se mueve hasta que aprietes "Reanudar".

Reglas:

- **No inicies sesión en ningún lado.** No abras `planificacion.html` (tiene una pantalla de
  ingreso). La demostración no pide usuario ni contraseña.
- Respondé **mirando la pantalla** (capturas, leer la página, buscar un texto, hacer clic, escribir).
  No leas el código. No uses la consola, salvo en la tarea 14, que lo pide.
- No leas la sección 11.3 de este documento.
- Si el mapa no aparece (cartel "No se pudo cargar el mapa"), anotalo y seguí con la lista: casi
  todas las tareas se pueden hacer igual.
- Por cada tarea anotá: **tu respuesta**, **cómo llegaste** (qué miraste, cuántos clics), **si
  dudaste** y de qué, y **qué te confundió**.

### 11.2 Las tareas

Tareas 1 a 11: con la demostración **en pausa**, en `…?demo=1&pausa=1`.

1. Sin hacer clic en nada: ¿cuántos repartos hay hoy? ¿Cuántos están en viaje, cuántos todavía no
   salieron y cuántos terminaron? ¿Cuántas paradas se hicieron en total?
2. Sin hacer clic en nada: ¿qué repartos están sin señal, y hace cuánto cada uno?
3. ¿Dónde está el **R3** ahora? ¿Cuántas paradas hizo, cuántas le faltan y cuál es la que sigue?
4. El **R7** no se mueve. ¿Se quedó sin señal o está trabajando? ¿Dónde está y hace cuánto?
5. Decí **en orden** las paradas del **R5**: cuáles ya resolvió, cuál sigue y cuáles le faltan.
6. ¿Hay alguna parada que **no se pudo entregar**? ¿De qué reparto es, cuál es y por qué?
7. ¿Cómo es la señal del **R12** y con cuántos metros de precisión está ubicado?
8. ¿Qué reparto tiene la parada **"ESCUELA DEMO 16"**? Encontralo con el buscador.
9. Hay un reparto que hoy hizo **dos viajes**. ¿Cuál es y cómo va cada viaje?
10. ¿Cuántos celulares hay **en el depósito** y cuáles son? ¿Hay algún celular prendido que no
    tenga viaje? ¿Y algún viaje que no tenga celular?
11. Elegí el **R3** y hacé que el mapa lo **siga**. Después dejá de seguirlo. Después volvé a ver
    **toda la flota**. Contá cuántos clics o teclas te llevó cada cosa.
12. Apretá **"Reanudar"** y mirá un minuto sin tocar nada (esperá de a 10 segundos). Después
    apretá **"Pausar"**. ¿Qué novedades hubo? ¿Cómo te diste cuenta?
13. Abrí **`http://localhost:3003/torre.html?demo=1&t=75&pausa=1`**. ¿Cuántos repartos sin señal
    hay ahora? ¿Qué pasó con el **R15**?
14. Volvé a `…?demo=1&pausa=1`. ¿Ves alguna **línea** dibujada en el mapa (un recorrido, una
    traza)? Elegí el R5 y fijate otra vez. Después, y solo para esta tarea, corré en la consola
    `R14Torre.__diagnostico().mapa` y anotá los valores de `lineas`, `marcadores` y `estilo`.
15. Tres miradas rápidas, anotando si **se entiende** y si algo se ve mal o cortado:
    a) `…?demo=1&flota=25&pausa=1` con la ventana en 1920 × 1080: ¿cuántos repartos hay y cuántas paradas se hicieron?
    b) `…?demo=1&pausa=1&tema=oscuro` (1440 × 900): ¿se lee todo? ¿Se distingue el R7 del R15?
    c) `…?demo=1&pausa=1` con `resize_window` en `preset: "mobile"` y la página recargada: repetí las tareas 1 y 3.

Para cerrar, en dos o tres renglones cada una: ¿qué fue lo más difícil de encontrar? ¿Qué palabra
o dibujo no entendiste? ¿Qué le cambiarías?

Al terminar: `resize_window` con `preset: "desktop"`.

### 11.3 Respuestas correctas (para quien corrige; no se le muestra a quien prueba)

| # | Respuesta correcta | Pasa si |
|---|---|---|
| 1 | 10 repartos · 8 en viaje · 1 sin salir · 1 terminó · paradas 31 de 90 | los 5 números, sin clics |
| 2 | **R14**: hoy no mandó ubicación · **R9**: GPS apagado hace 25 min · **R15**: sin señal hace 12 min | los 3, sin clics (contador "Sin señal" = 3 y los tres primeros de la lista) |
| 3 | Va en camino a **JARDIN DEMO 5**. Hizo **4 de 12**, le faltan **8**, sigue **JARDIN DEMO 5**. Señal Excelente | 1 clic en la fila (o buscar "3"); lo ve en el mapa |
| 4 | **Está trabajando**: en **ESCUELA DEMO 16** hace **6 min**. Señal **Buena**. No está sin señal (alfiler a color, no gris) | dice "trabajando / en una parada" sin dudar |
| 5 | Hechas: 1 JARDIN DEMO 50 (entregada), 2 CENTRO DEMO 51 (no entregada), 3 ESCUELA DEMO 52 (entregada). **Sigue: 4 JARDIN DEMO 53** (parece estar ahí y no marcó). Faltan: 5 CENTRO DEMO 54 (sin ubicación en el mapa), 6 ESCUELA DEMO 55, 7 JARDIN DEMO 56, 8 CENTRO DEMO 57 (vuelve más tarde). "3 de 8 · faltan 5" | las 8 en orden y la que sigue |
| 6 | Sí: **R5**, parada 2 **CENTRO DEMO 51**, motivo **"Local cerrado"** | reparto, parada y motivo. (La 8, CENTRO DEMO 57, es "vuelve más tarde", no "no entregada": si las confunde, anotarlo) |
| 7 | Señal **Débil**, precisión **± 42 m** | los 2 datos |
| 8 | **R7** (es su parada 4) | usó el buscador y llegó a R7 |
| 9 | **CDI** (chofer DEMO INDIA). Viaje 1 (R20): terminado, 4 de 4. Viaje 2 (CDI): en curso, 1 de 5, no fichó la salida | reparto y los dos avances |
| 10 | En el depósito hay **2**: **R18** (todavía no salió) y **"Reparto 31"**. Celular sin viaje: **"Reparto 31"**. Viaje sin celular: **LIBRE · DEMO KILO** | los 3 datos |
| 11 | Elegir: 1 clic. Seguir: 1 clic ("Seguir") o tecla `S`. Dejar de seguir: 1 clic, `S`, `Esc` o arrastrar el mapa. Toda la flota: 1 clic o `F` | cada cosa en 2 acciones o menos |
| 12 | Según cuánto esperó: a los 12 s "R3 llegó a JARDIN DEMO 5"; a los 20 s **"R3 entregó en JARDIN DEMO 5"** (R3 pasa a 5 de 12); a los 45 s **"R7 entregó en ESCUELA DEMO 16"** (R7 pasa a 4 de 10 y empieza a moverse); a los 70 s "R15 volvió a mandar ubicación" | nombra al menos las dos entregas y las vio en avisos o en Novedades |
| 13 | **2** sin señal (R14 y R9). Al **R15 le volvió la señal**: está en viaje, señal Excelente | el número y lo del R15 |
| 14 | **No hay líneas**, tampoco con R5 elegido: solo alfileres y puntos. Consola: `lineas: 0`; `marcadores: 15` con R5 elegido (8 sin elegir); `estilo: 'standard'` (o `'respaldo'`) | dice que no hay líneas y `lineas` es 0 |
| 15a | **25** repartos · paradas **166 de 450** | los 2 números; el mapa no es un amontonamiento ilegible |
| 15b | Se lee todo; R7 a color y R15 rayado gris con "sin señal" | sin textos ilegibles |
| 15c | Mismas respuestas que 1 y 3 | las encuentra sin ayuda |

**Cómo se corrige**

- Aprobado: las tareas 1 a 10, 13 y 14 con la respuesta correcta, y 11, 12 y 15 hechas sin ayuda.
- Si una respuesta está mal porque **la pantalla muestra otra cosa** que 8.3 → es un error del
  programa: vuelve al paquete dueño (datos → E; cuenta u orden → B; dibujo → C o D).
- Si la pantalla muestra lo correcto y **quien prueba no lo encontró o dudó** → es un problema de
  diseño: se anota con la tarea, lo que buscó y dónde lo buscó, y lo resuelve D (panel) o C (mapa).
- Si necesitó la consola fuera de la tarea 14, esa tarea no pasa.
- Todo lo que anote como confuso se le pasa a juanma en el informe final, aunque la tarea haya pasado.

---

## 12. Riesgos y plan de vuelta atrás

### 12.1 Riesgos

| # | Riesgo | Qué se hace |
|---|---|---|
| 1 | **Los umbrales de señal son razonados, no medidos.** Con datos reales puede haber "Sin señal" o "Débil" de más o de menos | Están todos en constantes de `torreEnVivo.ts`. Mirar 2 o 3 días reales y ajustar. La regla más delicada (parado = no es alarma) tiene prueba propia |
| 2 | **La pantalla con datos reales solo se ve en producción** (acá no se puede arrancar el servidor) | Contrato probado en los tres lados (C7), demo con todos los casos, prueba de humo (12.3) y botón de vuelta atrás |
| 3 | `cortesDeGps` puede ser lenta al final del día (lee todos los puntos del día de cada ruta; guarda 60 s) | `CON_CORTES_DEL_DIA = false` la apaga; la respuesta sale igual con `delDia: null` |
| 4 | Mapbox Standard pesa más que el mapa de hoy; en una PC vieja puede ir lento | Botón 2D, interruptor de edificios, estilo de respaldo. Si igual va lento en Tráfico: cambiar el estilo por defecto (una constante en `r14-torre-mapa.js`) |
| 5 | Cuota de Mapbox | Baja respecto de hoy: un mapa por página, la Torre vieja no crea el suyo, cero Map Matching en vivo |
| 6 | Los avisos de socket viejos siguen sin pedir sesión (`location:update`, `stop:updated`) | No empeora. Los nuevos sí piden token. Cerrar los viejos toca la app: tarea aparte |
| 7 | Cualquier cuenta de oficina puede pedir `en-vivo` (S12) | Igual que el resto del sistema. Se informa |
| 8 | Editar un archivo de 34.000 líneas (`planificacion.html`) | Un solo dueño (F), cambios mínimos, guardias por nombre de función, control de sintaxis y `git diff` revisado |
| 9 | Los estilos de la página grande deforman la Torre | Reinicio propio en `.r14t` y comparación `plan.html` contra `torre.html` (O6) |
| 10 | El socket compartido de la página sale de la sala `torre` mientras la Torre nueva está abierta | Solo deja de recibir `location:update`, que con la Torre nueva nadie usa. `cerrar()` lo devuelve. Recargar lo arregla siempre |
| 11 | Publicar reinicia el servidor (cerca de un minuto) | Fuera del horario de reparto. Las apps guardan los puntos y los mandan al volver |
| 12 | `npm start` corre `prisma db push` en cada publicación | No hay cambios de esquema: no hace nada. Los revisores confirman que `server/prisma/` no cambió (S11) |
| 13 | Un reparto hecho con dos cuentas muestra dos alfileres con el mismo nombre | El chofer va escrito en el cartel y en la lista. Decisión de juanma (13.1) |
| 14 | `torre.html?demo=1` queda pública | Solo datos inventados, franja fija de demostración, `noindex` |
| 15 | Etapa 2 (app): una segunda tarea de ubicación es la zona del incidente del 20-nov | Piloto en 2 teléfonos, apagado desde el servidor, y solo con el OK de juanma |

### 12.2 Vuelta atrás

No hay cambios en la base: **nunca hay nada que deshacer en los datos.**

| Nivel | Cuándo | Cómo | Cuánto tarda |
|---|---|---|---|
| 0 | A una persona le falla o no le sirve | En la Torre: Ayuda → **"Volver a la Torre anterior"**. Vale para ese navegador. Para volver a la nueva: botón "Probar la Torre nueva" | 1 clic |
| 1 | Falla para todos | En `planificacion.html`: `R14_TORRE_NUEVA_POR_DEFECTO = false` y publicar. Todos ven la anterior (quien eligió la nueva a mano la sigue viendo) | una publicación |
| 2 | Hay que sacar todo | `git revert` de los commits de la Torre 3D y publicar. El endpoint y los avisos nuevos desaparecen; nada más los usaba | una publicación |
| App | Falla el latido (etapa 2) | Vaciar `gps_config.latido` desde el servidor (sin publicar). Si falla la actualización entera: volver a publicar la OTA anterior en el canal `preview` | minutos |

La Torre anterior queda completa y funcionando detrás del interruptor hasta que juanma diga de
borrarla (13.2).

### 12.3 Publicación y prueba de humo

Los paquetes **no publican**. Publica quien conduce el trabajo, cuando Sonnet aprobó (sección 10)
y Haiku aprobó (sección 11), como se publica siempre este sistema (push a `main`).

- **Cuándo:** después de las 16 h o antes de las 6 h. No en pleno reparto.
- **Prueba de humo** (2 minutos, juanma o alguien de Tráfico, con su sesión, en el sitio real,
  con repartos en la calle; si se publicó de tarde, a la mañana siguiente):
  1. Abrir Torre de Control: carga la pantalla nueva. Los contadores coinciden con la planilla del día.
  2. Elegir un reparto en viaje: las paradas están en orden y "N de M" coincide con lo que marcó el chofer.
  3. Mirar un camión que anda: el alfiler se desliza y dice "hace 2 s". Mirar uno parado en una
     escuela: está a color y dice dónde está.
  4. Abrir Estado de Choferes, HDR y Planificación semanal: andan como siempre.
  5. Si algo no cierra: Ayuda → "Volver a la Torre anterior", y avisar qué se vio.
- **Los primeros dos o tres días:** anotar cada "Sin señal" o "Débil" que no era cierto, y cada
  camión sin señal que la pantalla no avisó. Con eso se ajustan los umbrales (riesgo 1).

---

## 13. Lo que tiene que decidir juanma

Nada de esto frena la etapa 1: cada punto tiene un valor tomado y se puede cambiar después.

1. **Un alfiler por celular (por usuario de la app).** Si un mismo reparto lo hacen dos choferes
   con dos cuentas, se van a ver dos alfileres con el mismo nombre de reparto (cada uno con su
   chofer). *Tomado: sí, así.* ¿Está bien, o preferís un alfiler por reparto?
2. **La Torre anterior.** Queda guardada, con un botón para volver. *Tomado: se borra en dos
   semanas, en una tarea aparte, cuando avises.*
3. **La app del celular (etapa 2).** Dos mejoras por actualización automática (sin instalar
   nada): que el celular mande un punto por minuto aunque esté parado, y que avise si le
   apagaron el GPS o le quitaron el permiso. Sirve para saber con certeza si un camión parado
   sigue vivo. *Tomado: no se hace hasta que digas; primero en 2 teléfonos de prueba.*
4. **El historial (HDR)** sigue dibujando con línea el recorrido de los viajes ya cerrados. Es
   otra pantalla y no se tocó. ¿También la querés sin líneas?
5. **Sonido** cuando un reparto se queda sin señal. *Tomado: sin sonido.*
6. **Qué se ve al abrir:** los que terminaron no están en el mapa (sí en la lista); los celulares
   sin viaje se ven en gris; las cuentas de prueba, ocultas. Se cambia con un interruptor.
   *Tomado: así.*
7. **Cuándo se publica** (tiene que ser fuera del horario de reparto) y **quién hace la prueba de
   2 minutos** con repartos reales en la calle.
8. **Los avisos de señal** ("Sin señal" desde 90 segundos sin datos si venía andando, "Débil"
   desde 20 segundos, "parece estar en una parada" a menos de 150 metros). Son un punto de
   partida: después de dos o tres días de uso hay que decir cuáles avisaron de más o de menos.
9. **La pantalla para un televisor** (`torre.html`): necesita un navegador donde alguien haya
   iniciado sesión una vez. El modo "pared" (letras grandes, pantalla completa) es de segunda
   prioridad. ¿Hay un televisor pensado para esto?
