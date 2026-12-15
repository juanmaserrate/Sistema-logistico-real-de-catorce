# Torre de Control 3D — 02. Diseño de la pantalla

Documento de diseño. No cambia código. Dice cómo se ve y cómo se usa la Torre nueva, con el
detalle que necesita quien la construya.

Rutas relativas a `Sistema-logistico-real-de-catorce/`. `plan.html` = `server/public/planificacion.html`.
`plan.css` = `server/public/css/planificacion.css`. "Doc 01" = `docs/torre-3d/01-datos-y-senal.md`.

**De dónde salen los datos:** del contrato del Doc 01: `GET /api/v1/torre/en-vivo` (§2.2) y los
eventos `torre:posicion`, `torre:app`, `stop:updated` (§2.6). Este documento **no inventa campos**:
usa los del Doc 01 con el mismo nombre (`repartos[]`, `posicion`, `senal`, `situacion`, `viajes[]`,
`paradas[]`, `rastro[]`, `celularesSinViaje[]`, `viajesSinCelular[]`). Si un nombre de acá no
coincide con el Doc 01, manda el Doc 01.

**Reglas que no se negocian**

- En el mapa **no hay líneas**. Ni recorrido planificado ni traza. Solo puntos. Ninguna capa de
  tipo `line`.
- Mapbox GL JS **3.7.0** (el que ya carga la página, `plan.html:35-36`). Nada de Leaflet ni Google.
- No se anima el `transform` del elemento de un marcador ni de un popup de Mapbox (Mapbox lo usa
  para ubicarlo). Se anima **un hijo**. Tampoco se pone `transform` en `#view-*`.
- Nada dura más de 600 ms, salvo lo "de ambiente" (el pulso de la parada que sigue, el deslizado
  del celular). Se respeta `prefers-reduced-motion` y `html[data-r14-motion="off"]`.
- El módulo **no usa clases de Tailwind ni `card-dark`**: todo su estilo va con prefijo `.r14t-`,
  porque también corre en una página suelta que no carga `plan.css`.
- La pantalla solo hace pedidos `GET` (la página muestra "Operación guardada" en todo
  POST/PUT/PATCH, `server/public/js/r14-notifications.js:150-170`).

---

## 0. Las decisiones, en una página

1. **Una sola pantalla de monitoreo** que entra entera en la ventana, sin scroll de página. Hoy
   son tres tarjetas apiladas que miden 1.350 px en una pantalla de 900.
2. **Dos niveles, nada más:** *Toda la flota* (dónde está cada celular) y *Un reparto* (sus
   paradas en orden). Se pasa de uno a otro con un clic y se vuelve con `Esc`.
3. **El celular es un alfiler parado** sobre el mapa inclinado: cabeza con el nombre del reparto y
   el avance ("R6 · 7/12"), un tallo, y el pie clavado en el punto exacto del GPS.
4. **Las paradas con número aparecen solo para el reparto elegido.** Con 25 repartos no existen
   25 colores que se distingan; lo que separa un reparto de otro es **elegirlo**, no el color.
   Los demás quedan atenuados. Hay un interruptor "Paradas de todos" que las muestra como puntos
   chicos en el piso.
5. **El 3D significa algo: "lo que queda parado es lo que falta".** Celular = alfiler alto.
   Parada pendiente = alfiler bajo. Parada resuelta = disco apoyado en el piso, sin tallo.
6. **En el piso, medidas reales:** el halo de precisión del GPS y el disco de 150 m de "llegó a la
   parada" se dibujan en metros de verdad. Si el pie del celular está adentro del disco, llegó.
7. **Parado no es "sin señal".** El estado sale del Doc 01 (`senal`, `movimiento`, `situacion`).
   Un camión descargando en una escuela se ve a color, con el cartel "en EP 24 · 6 min".
8. **Cada estado se reconoce por forma + texto, no solo por color** (relleno liso, borde
   punteado, rayado gris, contorno; redondo vs. cuadrado; tilde vs. cruz).
9. **Render mixto para que vuele:** hasta ~90 marcadores HTML (celulares + paradas del reparto
   elegido) y todo lo demás en 5 capas GeoJSON de círculos. Las ~600 paradas de la flota nunca
   son marcadores HTML.
10. **Mapa base Mapbox Standard**, de día en tema claro y de noche en tema oscuro, inclinado 50°,
    norte arriba, con edificios 3D como contexto. Botón 2D para quien lo prefiera.
11. **Panel a la izquierda** (lista de repartos, "Atención primero") y **detalle flotante sobre el
    mapa** a la derecha: el mapa nunca cambia de tamaño.
12. **El "feed" se queda, pero útil:** pestaña *Novedades* con hechos en castellano ("R6 entregó
    en EP 61"), no una tabla de latitudes.
13. **Modo pared** (pantalla completa, letra más grande, 25 repartos sin scroll) y página suelta
    `torre.html` para un televisor.
14. **Modo demostración** (`torre.html?demo=1`): flota simulada que funciona en la vista previa
    estática, sin base de datos y sin iniciar sesión.

---

## 1. Diagnóstico

### 1.1 Qué hay hoy (medido en la vista previa, ventana de 1440 × 900)

`#view-control` (`plan.html:2888-2987`) son **tres tarjetas apiladas**:

| Tarjeta | Qué tiene | Alto medido |
|---|---|---|
| "Mapa de Flota en Vivo" | botones, casilla "Tráfico Google", chips de repartos, leyenda de 6 ítems (`plan.html:2922`), mapa `#control-live-map` (`height: calc(100vh - 320px)`) | 742 px (el mapa: 580) |
| "Recorrido real (app móvil)" | selector de ruta, una tabla desplegable por cada ruta | 215 px o más |
| "Feed de Actividad Logística" | tabla: hora, unidad, chofer, estado, lat/lng, "Desvío (m)" | 329 px |

Total: **1.350 px** en una pantalla donde entran 790. Para saber por cuál parada va un reparto
hay que bajar, y al bajar se deja de ver el mapa.

### 1.2 Por qué cuesta leerla

1. **Mapa y lista no se ven juntos.** El mapa dice dónde, la tabla de abajo dice qué. Nunca las
   dos cosas a la vez.
2. **Gris quiere decir dos cosas.** El camión se pone gris a los 30 s sin punto
   (`plan.html:9651`, `plan.css:1420`). Como la app no manda puntos parado, todo camión
   descargando se ve "muerto". Detalle en Doc 01 §1.7.1.
3. **La parada hecha pierde el número.** Al completarse se cambia el número por un tilde
   (`appendControlPlannedStopMarkers`, `plan.html:9213`): se deja de ver el orden.
4. **No se ve el avance sin hacer clic.** "7 de 12" no está ni en el camión ni en el chip.
5. **El camión es un dibujo plano de 72 × 36** (`makeTruckIconSvg`, `plan.html:9578`) que gira
   comparando dos puntos: parado gira solo, y no dice nada de la calidad de la ubicación.
6. **La posición va y viene** por el pegado a la calle (Doc 01 §1.7.3).
7. **El mismo reparto sale dos veces** en la tabla (Doc 01 §1.7.7) y el que tiene el GPS muerto
   directamente no aparece (§1.7.6). Justo el que hay que mirar.
8. **Hay una línea.** La traza del reparto enfocado se dibuja como línea
   (`controlPintarTraza`, `plan.html:10388`).
9. **El feed muestra datos de máquina:** latitud, longitud, "Desvío (m)" (que depende de una ruta
   de Google que ya no existe). No muestra hechos ("entregó", "se quedó sin señal").
10. **Controles que no sirven:** "Tráfico Google" (cambia el estilo entero del mapa,
    `toggleControlTraffic`, `plan.html:8788`), "Live cada 20s" (texto fijo que no es verdad).
11. **El mapa está mal centrado y muy encerrado:** centra en `[-58.3930, -34.8279]`
    (`plan.html:8883`), que está a 3 km del depósito real (`DEPOSITO`,
    `server/src/salidaReal.ts:17`), y `CONTROL_BA_BOUNDS` no deja inclinar la cámara.
12. **8 colores que se repiten sin aviso** (`CONTROL_COLORES_REPARTO`, `plan.html:8978`), con
    rojo, verde y ámbar adentro: se confunden con los colores de estado.

### 1.3 Qué se elimina, qué se queda y qué se reemplaza

| Hoy | En la Torre nueva |
|---|---|
| Tres tarjetas apiladas | **Se reemplaza** por una sola pantalla (sección 2) |
| Camión PNG que gira | **Se reemplaza** por el alfiler del celular (3.5) |
| Marcadores HTML de todas las paradas | **Se reemplaza:** alfileres solo del reparto elegido + capa de puntos (3.6, 3.7) |
| Línea de la traza y línea planificada | **Se elimina.** Queda un rastro de puntitos, opcional (3.8) |
| Pegado a la calle cada 45 s | **Se elimina** (Doc 01 §0.6) |
| Chips de repartos arriba del mapa | **Se reemplaza** por la lista del panel (4.2) |
| Leyenda fija de 6 ítems | **Se queda**, corta y plegable (3.3, textos en 7.6) |
| Selector "Recorrido real" + tablas por ruta | **Se reemplaza** por el detalle del reparto con su línea de tiempo (4.5, 4.6) |
| Feed de Actividad (tabla lat/lng) | **Se queda como "Novedades"**, con hechos en castellano (4.7) |
| Columna "Desvío (m)" | **Se elimina** |
| Casilla "Tráfico Google" y "Live cada 20s" | **Se eliminan.** En su lugar hay un indicador de conexión real |
| Botón "Actualizar ahora" | **Se elimina.** La pantalla se actualiza sola; si se corta, lo dice |
| Botón "Ver toda la flota" | **Se queda** (botón y tecla `F`) |
| Pantalla "Estado de Choferes" | **No se toca.** La Torre nueva muestra la misma información de señal, mejor ubicada |

---

## 2. Estructura de la pantalla

### 2.1 Una vista, dos niveles

```
   TODA LA FLOTA  ── clic en una fila o en un alfiler ──▶  UN REPARTO
   (dónde está cada celular)                               (sus paradas en orden, su señal)
          ▲                                                      │
          └────────────── Esc · "Toda la flota" · tecla F ◀──────┘
```

No hay más pantallas, pestañas de mapa ni modales propios. Lo único que se abre encima es el
formulario del viaje que ya existe ("Abrir viaje").

### 2.2 Dónde se monta y cuánto mide

- Vive en la misma dirección de siempre: `#control` (no se crea un id de vista nuevo: los
  permisos por perfil dependen de `'control'`, `plan.html:5178`, `5179`, `5238`, `5486`).
- Dentro de `#view-control` va un contenedor nuevo `<div id="torre-root"></div>`. El módulo dibuja
  adentro un único elemento raíz `.r14t`. (Qué pasa con lo viejo: sección 10.3.)
- Al entrar a la Torre se le agrega a `#main-view` la clase `torre-main` (mismo truco que
  `compact-main`, `plan.html:5703` y `plan.css:196-201`) que deja el relleno en 12 px. Al salir se
  quita.
- **Alto:** la raíz ocupa todo lo que queda de la ventana. Se mide al abrir y en cada `resize`:
  `--r14t-alto = window.innerHeight − raiz.getBoundingClientRect().top − 12` (px), con mínimo 520.
  En 1440 × 900 da unos **767 px** (el encabezado de la app mide 109).
- **Ancho:** todo el ancho de `#main-view`. La raíz mira **su propio ancho** con un
  `ResizeObserver` y se pone una de tres clases: `r14t-g` (≥ 1320 px), `r14t-m` (1024–1319),
  `r14t-c` (< 1024). No se usan media queries de ventana: la misma raíz tiene que andar adentro
  de la página y en la página suelta.
- Aspecto de la raíz: fondo `--t-fondo`, radio 24 px, sombra `--t-sombra`, `overflow: hidden`.

Rejilla de la raíz: `grid-template-rows: 52px minmax(0, 1fr)`.

### 2.3 Pantalla grande (`r14t-g`, 1320 px o más)

```
┌─────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Torre de Control  (o) En vivo 10:05:20 │ Todos 25  En viaje 18  Con aviso 3  Sin señal 2  …  [?] [Pared] │ 52
├──────────────────────────┬──────────────────────────────────────────────────────────────────────┤
│ [Repartos] [Novedades 3] │ [Flota]          < Toda la flota | R6 · GOMEZ CARLOS | Seguir          │
│ (lupa) Buscar reparto…   │ [3D]                                            ┌─────────────────────┐│
│ Atención primero v  Todas│ [Capas]                                         │ [R6] GOMEZ CARLOS  X││
│ ┌──────────────────────┐ │ [+][-][N]         ┌R12·3/9┐                     │ AB123CD · SAE BROWN ││
│ │[R15] DIAZ RAUL  ---- │ │                   └──┬────┘        (4)          │ En camino a EP 61   ││
│ │ ▓▓▓▓░░░░░░  4 de 10  │ │                      o        (5)   |           │ Señal  Último  ±  km││
│ │ Sin señal hace 12 min│ │                                |    o   [6]     │ Exc.   2 s    8 m 32││
│ └──────────────────────┘ │       ┌─R6·7/12─┐              o      Sigue·EP61│ [Centrar][Seguir]   ││
│ ┌──────────────────────┐ │       └────┬────┘   (2v) (1v)                   │ [Abrir viaje]       ││
│ │[R6] GOMEZ C.  ||||   │ │            |                 [3x]               │ ─────────────────── ││
│ │ ▓▓▓▓▓▓▓░░░░░ 7 de 12 │ │           (o)  <- pie en el punto exacto        │ (1) JI 912   10:31 v││
│ │ En camino a EP 61 ·… │ │                                                 │ (2) EP 24    10:52 v││
│ └──────────────────────┘ │                                                 │ [3] ES 5     11:20 x││
│  …                       │ [Leyenda >]  |-- 200 m --|  (c) Mapbox          │ (4) EP 61   Sigue   ││
│                          │                                                 └─────────────────────┘│
└──────────────────────────┴──────────────────────────────────────────────────────────────────────┘
   columna 340 px                         mapa = todo el resto              tarjeta flotante 380 px
```

- Cuerpo: `grid-template-columns: 340px minmax(0, 1fr)`.
- **El detalle es una tarjeta flotante encima del mapa** (380 px, a 12 px de arriba, derecha y
  abajo; radio 16; fondo `--t-vidrio` con `backdrop-filter: blur(20px)`; sombra `--t-sombra-2`).
  El mapa **no cambia de tamaño** al abrirla (redimensionar un mapa WebGL parpadea y descentra).
  La cámara compensa con `padding.right = 404`.
- Por eso **todos los controles del mapa van a la izquierda** (3.3): a la derecha los taparía la
  tarjeta.

### 2.4 Pantalla mediana (`r14t-m`, 1024 a 1319 px)

- Cuerpo: `grid-template-columns: 320px minmax(0, 1fr)`.
- No hay tarjeta flotante: **el detalle reemplaza a la lista** dentro de la columna izquierda, con
  un botón "< Repartos" arriba para volver. El mapa queda entero.

### 2.5 Pantalla chica y celular (`r14t-c`, menos de 1024 px)

```
┌──────────────────────────────┐
│ (o) En vivo  18 · 3 · 2  …   │ 44   contadores en una fila que se desliza
├──────────────────────────────┤
│                              │
│           MAPA               │ 46 % del alto (mín. 280 px)
│   [Flota][3D][Capas]   [^v]  │ [^v] = Agrandar / Achicar mapa (46 % <-> 72 %)
├──────────────────────────────┤
│ [Repartos] [Novedades]       │
│ (lupa) Buscar…               │
│ [R15] DIAZ RAUL      ----    │   la lista (o el detalle, que la reemplaza)
│ …                            │
└──────────────────────────────┘
```

- Cuerpo en una columna: mapa arriba, panel abajo. Sin paneles que se arrastren.
- Con un reparto elegido el mapa baja a 38 % y el detalle ocupa el resto.
- Botones y filas con zona táctil de 44 px como mínimo. Sin `NavigationControl` (se usa pellizco).
- No se ofrece "Modo pared" ni "Abrir viaje" (el formulario del viaje no entra bien en un celular).
- Debajo de 640 px: la fila del reparto muestra las mismas tres líneas; la barra de arriba pierde
  el título y el reloj.

### 2.6 La barra de arriba (52 px)

De izquierda a derecha:

1. Título "Torre de Control" (Manrope 800, 15 px). Se oculta en `r14t-c`.
2. **Indicador de conexión** (pastilla): punto + texto. Estados y textos en 7.1.
3. **Reloj** `HH:MM:SS` de Buenos Aires, calculado con `servidorAhora` + tiempo transcurrido
   (`performance.now()`), no con el reloj de la PC.
4. **Contadores** (4.1). Son botones: filtran la lista.
5. A la derecha: en demo, la barra de demostración (8.3); botón **Ayuda** `[?]` (abre atajos de
   teclado y la leyenda); botón **Modo pared**.

### 2.7 Modo pared (pantalla completa)

Para un monitor o tele colgado en Tráfico.

- **Entrar:** botón "Modo pared" o tecla `P`. Hace `raiz.requestFullscreen()` y agrega la clase
  `r14t-pared`. **Salir:** `Esc`, el botón "Salir" o el evento `fullscreenchange`.
- Todo lo que se abre (avisos, menús, tarjetas) vive **dentro** de `.r14t`: lo que queda afuera
  del elemento en pantalla completa no se ve. Por eso en modo pared **no hay "Abrir viaje"**.
- **Escala:** `--t-escala: 1.25`. Todas las medidas de letra y de alfileres usan
  `calc(N * var(--t-escala))`.
- **Lista compacta en dos columnas** (columna izquierda de 440 px): cada reparto es una ficha de
  210 × 56 px con: nombre, avance "7/12", barra, barritas de señal y "hace 4 s". La ficha lleva una
  banda a la izquierda del color del aviso más grave. **25 fichas entran sin scroll en 1920 × 1080**
  (13 filas × 56 = 728 px, más 6 px entre filas). En modo pared no se muestran las pestañas, el
  buscador ni los selectores: la lista va siempre en "Atención primero".
- Barra de arriba de 64 px, reloj grande (Manrope 800, 28 px), contadores de 20 px.
- **Sola:** si pasan 60 s sin tocar nada, deselecciona y vuelve a "Toda la flota". Después
  reencuadra la flota cada 60 s. No hace zoom sola a los problemas (marea): la ficha con problema
  late (pulso de ambiente, 1,6 s).
- Pide `navigator.wakeLock.request('screen')` si existe (dentro de `try/catch`; se vuelve a pedir
  en `visibilitychange`). El cursor se oculta a los 5 s sin moverlo.

```
┌───────────────────────────────────────────────────────────────────────────────────────────────┐
│ (o) En vivo   10:05:20      En viaje 18   Con aviso 3   Sin señal 2   Paradas 212 de 480  [Salir] │
├───────────────────────────┬───────────────────────────────────────────────────────────────────┤
│ ▌R15 4/10 ▓▓░░  ---- 12min│                                                                   │
│  R6  7/12 ▓▓▓░  |||| 2 s  │                              MAPA                                 │
│  R3  2/9  ▓░░░  |||. 5 s  │                                                                   │
│  …  (2 columnas, 25 fichas)│                                                                  │
└───────────────────────────┴───────────────────────────────────────────────────────────────────┘
```

### 2.8 Página suelta `torre.html`

`server/public/torre.html`: una página que solo tiene la Torre, a ventana completa (la raíz mide
`100vw × 100vh`, sin radio). Sirve para la tele y para la demostración.

- Carga: las fuentes (misma línea que `plan.html:25`), Mapbox 3.7.0 (`plan.html:35-36`),
  socket.io 4.7.5 (`plan.html:24`), `/css/r14-torre.css`, `/js/r14-torre.js`,
  `/js/r14-torre-demo.js`. **No** carga Tailwind, lucide ni `plan.css`.
- Parámetros: `?demo=1` (flota simulada, sección 8), `?pared=1` (arranca con el aspecto de modo
  pared; la pantalla completa la pone el navegador con F11), `?tema=oscuro` (pone
  `data-theme="dark"` en `<html>`).
- **Sin `?demo=1` usa la sesión que ya existe:** lee `localStorage['r14.authToken']` (lo guarda el
  inicio de sesión, `plan.html:5350`; mismo origen, mismo `localStorage`). Si no hay token, o el
  servidor contesta 401, muestra el estado "sin sesión" (4.8) con un enlace a
  `/planificacion.html#control`. **No tiene formulario de inicio de sesión.**
- No tiene "Abrir viaje".

---

## 3. El mapa 3D

### 3.1 El mapa base

```js
const mapa = new mapboxgl.Map({
    container: elMapa,
    style: 'mapbox://styles/mapbox/standard',
    center: [-58.4233261, -34.8353338],        // depósito real (server/src/salidaReal.ts:17)
    zoom: 11.3, pitch: 50, bearing: 0,
    minZoom: 8.5, maxZoom: 19, maxPitch: 70,
    maxBounds: [[-59.60, -35.60], [-57.40, -34.00]],   // AMBA sur con aire para inclinar
    projection: 'mercator',
    antialias: false,
    attributionControl: false
});
```

En cada `style.load` (cada llamada dentro de su propio `try/catch`):

```js
mapa.setConfigProperty('basemap', 'lightPreset', esOscuro ? 'night' : 'day');
mapa.setConfigProperty('basemap', 'theme', 'faded');                 // base apagada: resaltan los alfileres
mapa.setConfigProperty('basemap', 'show3dObjects', capas.edificios); // edificios 3D
mapa.setConfigProperty('basemap', 'showPointOfInterestLabels', false);
mapa.setConfigProperty('basemap', 'showTransitLabels', false);
mapa.setConfigProperty('basemap', 'showPlaceLabels', true);
mapa.setConfigProperty('basemap', 'showRoadLabels', true);
```

- **Claro / oscuro:** `esOscuro = document.documentElement.getAttribute('data-theme') === 'dark'`.
  Un `MutationObserver` sobre ese atributo de `<html>` cambia **solo** `lightPreset` (no se llama a
  `setStyle`: recargaría todo). El botón de tema de la página es `toggleDarkMode`
  (`plan.html:3922`).
- **Solo se usan opciones que existen en 3.7:** `lightPreset`, `theme`, `show3dObjects` y los
  cuatro `show…Labels`. No usar `show3dBuildings`, `colorX`, `font`, altura de `Marker`,
  `symbol-z-offset`, `circle-elevation-reference` ni `map.project` con altura: son de versiones
  posteriores o experimentales.
- **Si Standard no carga** (evento `error` antes del primer `load`, o 8 s sin `load`): se crea el
  mapa con `mapbox://styles/mapbox/light-v11` (claro) o `dark-v11` (oscuro) y se avisa una vez:
  "Se cargó el mapa simple (sin edificios 3D)." Las capas propias se agregan igual, sin `slot`.
- **Las capas propias se vuelven a agregar en cada `style.load`**, con una función que primero
  pregunta `mapa.getSource(id)` / `mapa.getLayer(id)` (que se pueda llamar dos veces sin romper).
- **Sin relieve** (`setTerrain` no se usa: el AMBA es plano y complica la altura de los marcadores).
- **Token:** dentro de `plan.html` se usa `getMapboxToken()` (`plan.html:8732`) y
  `ensureMapboxLoaded()` (`plan.html:8748`), que ya existen y no se tocan. En `torre.html`: ver 8.2.

### 3.2 La cámara

Valores fijos (constante `CAM` del módulo):

| Momento | Qué hace | Valores |
|---|---|---|
| Al abrir | Encuadra todos los celulares con posición + el depósito | `fitBounds`, `pitch 45`, `bearing 0`, `maxZoom 14`, `padding {top:72, right:56, bottom:56, left:72}`, sin animación |
| "Toda la flota" (`F`) | Lo mismo, animado | `duration 600` |
| Elegir un reparto | Encuadra su celular + todas las paradas con ubicación del viaje en foco | `fitBounds`, `pitch 55`, `maxZoom 16`, `duration 600`, `padding {top:88, bottom:48, left:72, right: detalleFlotante ? 404 : 56}`. No cambia el `bearing` que tenga el usuario |
| "Centrar" (`Enter`) | Va al celular | `flyTo`, `zoom 16`, `pitch 55`, `duration 500` |
| "Seguir" (`S`) | La cámara acompaña al celular | arranca con `zoom 16.5`, `pitch 60`; después solo mueve el centro |
| Ir a una parada | Encuadra el celular + esa parada | `fitBounds`, `maxZoom 16.5`, `duration 500` |
| Botón 2D / 3D (`D`) | Acuesta o levanta la cámara | `easeTo`, `pitch 0` o `pitch 50`, `bearing 0`, `duration 400` |

- **Ninguna animación de cámara lleva `essential: true`.** Así Mapbox las hace de un salto cuando
  la persona pidió menos movimiento. (El código de hoy lo pone, `plan.html:9119`: es un error.)
- Norte arriba por defecto. El usuario puede girar (clic derecho + arrastrar, o Ctrl + arrastrar);
  la brújula lo devuelve al norte. **No hay modo "rumbo arriba"** ni giro automático.
- **Elegir desde el mapa no sacude la cámara:** si el usuario hizo clic en un alfiler, solo se
  reencuadra si alguna parada que falta quedó fuera de `mapa.getBounds()`. Si hizo clic en la
  lista, se reencuadra siempre.

### 3.3 Los controles del mapa (todos a la izquierda)

Arriba a la izquierda, en columna, botones de 36 × 36 px (44 en `r14t-c`), fondo `--t-vidrio`,
radio 10:

| Botón | Icono (lucide) | Qué hace | Tecla |
|---|---|---|---|
| Toda la flota | `scan` | Deselecciona, deja de seguir y encuadra la flota | `F` |
| 2D / 3D | `box` | Acuesta o levanta la cámara. El botón queda marcado en 3D | `D` |
| Capas | `layers` | Abre un menú con interruptores (abajo) | — |

Los tres van juntos en un control propio (un objeto con `onAdd(mapa)` y `onRemove()`), agregado con
`mapa.addControl(control, 'top-left')` **antes** que el de navegación: así Mapbox los apila solo.
Debajo, `new mapboxgl.NavigationControl({ visualizePitch: true })` en `'top-left'` (zoom y
brújula). Abajo a la izquierda: botón **Leyenda** (plegable; abierta la primera vez, después
recuerda cómo quedó en `localStorage['r14.torre.leyenda']`), `ScaleControl({ unit: 'metric',
maxWidth: 120 })` y `AttributionControl({ compact: true })`, los dos en `'bottom-left'`.

Arriba al centro del mapa, **solo con un reparto elegido**, la tira de contexto:

```
[ < Toda la flota ]  R6 · GOMEZ CARLOS  [ Seguir ]
```

Abajo al centro: los avisos que aparecen y se van (4.7), como máximo 3.

**Menú Capas** (casillas; se guardan en `localStorage['r14.torre.capas']` como JSON):

| Interruptor | Por defecto | Qué prende |
|---|---|---|
| Paradas de todos los repartos | apagado | capa `r14t-paradas` para todos |
| Rastro del reparto elegido | prendido | capa `r14t-rastro` |
| Precisión del GPS | prendido | capa `r14t-precision` |
| Edificios 3D | prendido | `show3dObjects` |
| Celulares sin viaje | prendido | alfileres de `celularesSinViaje` |
| Repartos que terminaron | apagado | alfileres de las unidades `estado: 'terminado'` |
| Cuentas de prueba | apagado | unidades con `dePrueba: true` (lista y mapa) |

### 3.4 El 3D con sentido: tres alturas

```
   alto      ┌─R6·7/12─┐          el CELULAR: lo más alto de la escena
             └────┬────┘
   medio          │      (4)      (5)    las paradas que FALTAN: alfiler bajo
                  │       |        |
   piso  ════════(o)══════o════════o═════(2v)══(1v)══[3x]══   las RESUELTAS: disco apoyado, sin tallo
              halo de           disco de 150 m
              precisión         de la parada que sigue
```

Qué aporta el 3D acá, y por qué no es adorno:

1. **La altura dice qué falta.** De un vistazo: lo que está parado es trabajo pendiente; lo que
   está acostado ya pasó. El celular es siempre lo más alto: se encuentra primero.
2. **El pie marca el punto exacto.** La cabeza puede ser grande y legible sin tapar el lugar: el
   lugar es el pie. Dos alfileres vecinos se separan solos por la perspectiva.
3. **El piso tiene medidas reales.** El halo de precisión (metros que informa el GPS) y el disco
   de llegada (150 m, `RADIO_PARADA_M` del Doc 01) están pintados en el suelo, en escala. "¿Ya
   llegó?" se contesta mirando si el pie está dentro del disco.
4. **La vista inclinada muestra cerca y lejos a la vez:** el reparto elegido en primer plano con
   detalle, el resto de la flota al fondo.
5. **Los edificios ubican.** Al acercarse (zoom 15 en adelante) aparecen las manzanas en volumen:
   se reconoce la cuadra de la escuela.

Lo que **no** se hace: relieve, camioncitos 3D, columnas extruidas para las paradas (tapan y no
dejan leer el número), cámara que gira sola.

**En 2D los alfileres pierden el tallo.** Dos variables CSS en el contenedor del mapa, puestas en
cada evento `pitch` (con `requestAnimationFrame`, una vez por cuadro):

```js
const p = mapa.getPitch() * Math.PI / 180;
elMapa.style.setProperty('--r14t-3d',  String(Math.min(1, Math.sin(p) / Math.sin(Math.PI / 4))));  // 0 en 2D, 1 desde 45°
elMapa.style.setProperty('--r14t-cos', String(Math.cos(p)));                                       // aplasta lo que está en el piso
```

Y en cada evento `rotate`: `--r14t-giro` = `mapa.getBearing()` (número, en grados).

### 3.5 El celular de cada reparto

Es un `mapboxgl.Marker({ element, anchor: 'bottom' })`. El borde de abajo del elemento es el punto
del GPS.

```html
<button class="r14t-cel" type="button" tabindex="-1"
        data-clave="u-…" data-estado="andando" data-senal="excelente" aria-label="…">   <!-- Mapbox lo mueve: NO animar esto -->
  <span class="r14t-cel-caja">                    <!-- el hijo que sí se anima (aparecer, elegir, atenuar) -->
    <span class="r14t-cel-cabeza" style="--c:#2563eb">
      <span class="r14t-cel-nombre">R6</span>
      <span class="r14t-cel-avance">7/12</span>
      <span class="r14t-cel-marca"></span>        <!-- qué está haciendo: ‖  [4]  ?  ✓ -->
    </span>
    <span class="r14t-cel-cartel">en EP 24 · 6 min</span>   <!-- solo cuando hace falta -->
    <span class="r14t-cel-tallo"></span>
    <span class="r14t-cel-pie">
      <i class="r14t-cel-anillo"></i>             <!-- late una vez cuando llega un punto -->
      <i class="r14t-cel-flecha"></i>             <!-- hacia dónde va, solo en movimiento -->
    </span>
  </span>
</button>
```

**Medidas** (todas × `--t-escala`):

| Parte | Normal | Elegido |
|---|---|---|
| Cabeza | pastilla de 26 px de alto, ancho mínimo 44, relleno lateral 8, radio 13, borde blanco 2 px, sombra `0 2px 6px rgba(15,23,42,.35)` | 32 px de alto, borde blanco 3 px |
| Nombre | Manrope 800, 13 px, blanco | 15 px |
| Avance | Manrope 700, 11 px, blanco al 85 %. Texto: `hechas/total` del viaje actual | 12 px |
| Tallo | 2 px de ancho, alto `calc(20px * var(--r14t-3d))`, color `--c`, con contorno blanco de 1 px (`box-shadow`) | alto `calc(34px * var(--r14t-3d))` |
| Pie | disco de 10 px, color `--c`, borde blanco 2 px. `transform: translateY(50%) scaleY(var(--r14t-cos))` (queda centrado en el punto y aplastado como algo apoyado en el piso) | 12 px |
| Flecha | triángulo de 9 px a 11 px del centro del pie, color `--c`. `transform: scaleY(var(--r14t-cos)) rotate(calc((var(--rumbo) - var(--r14t-giro)) * 1deg))` | igual |
| Cartel | debajo de la cabeza, Inter 600, 11 px, fondo `rgba(15,23,42,.88)`, texto blanco, radio 6, relleno 2 × 6 | igual + nombre del chofer |

- `--c` = color del reparto (6.1). `--rumbo` = `posicion.rumbo` (se conserva el último si viene `null`).
- El nombre corto sale de `nombreCorto(reparto)` (10.4): "R6", "CDI", "#9123".
- Sin viaje en curso el avance no se muestra.

**Los estados.** Tres variables visuales, cada una con un significado, para que se lean sin
depender del color:

- **El relleno de la cabeza** dice cómo está la señal.
- **La marca** (circulito de 14 px arriba a la derecha de la cabeza) dice qué está haciendo.
- **El cartel** aparece solo cuando hay algo que decir.

`data-estado` sale de `estadoVisible(u).codigo` (función en 10.4).

| Estado (`data-estado`) | Cuándo (campos del Doc 01) | Cabeza | Marca | Pie y piso | Cartel |
|---|---|---|---|---|---|
| `andando` | `movimiento.estado = 'en_movimiento'` | Lisa, color del reparto | — | Pie lleno. Flecha de rumbo. El anillo late una vez por punto recibido. Halo de precisión | — |
| `quieto` | detenido hace poco, en camino (semáforo) | Lisa | — | Pie lleno, sin flecha, sin latido | — |
| `detenido` | `situacion.codigo = 'detenido'` | Lisa | `‖` (dos barritas) | Pie lleno | "detenido 4 min" |
| `en_parada` | `situacion.codigo = 'en_parada'` | Lisa | cuadradito con el número de la parada | Pie dentro del disco de llegada | "en EP 24 · 6 min" |
| `parece_parada` | `situacion.codigo = 'en_parada_sin_marcar'` | Lisa | `?` sobre ámbar | Pie lleno | "¿en EP 24? sin marcar" |
| `en_deposito` | `situacion.codigo = 'en_deposito'` | No se dibuja suelto: va dentro del alfiler del depósito (3.9) | | | |
| señal débil (`data-senal="debil"`, se suma a cualquiera de los de arriba) | `senal.nivel = 'debil'` | Lisa, con **borde punteado ámbar** (2 px `dashed #b45309`) en lugar del blanco | la que corresponda | Halo de precisión ámbar | "señal débil" (si no hay otro cartel) |
| `sin_senal` | `senal.nivel = 'sin_senal'`, causa `cortado` o `detenido_largo` | **Rayada gris** (rayas a 45° `#64748b` / `#94a3b8`), con una banda de 4 px a la izquierda del color del reparto. Nombre en blanco | — | Pie **hueco** (aro gris). Sin halo. Queda en el último lugar conocido | "sin señal 12 min" (siempre a la vista) |
| `gps_apagado` | `senal.causa = 'sin_gps'` y hay una posición vieja | Rayada gris, igual | icono `map-pin-off` | Pie hueco | "GPS apagado 12 min" |
| `nunca` | `posicion = null` | **No hay alfiler** (no hay dónde ponerlo). Está en la lista. Al elegirlo se ven sus paradas y un cartel en el mapa (7.4) | | | |
| `sin_salir` | `estado = 'sin_iniciar'` con posición | **Contorno:** fondo blanco, borde y texto del color del reparto | — | Pie lleno chico (8 px) | — |
| `termino` | `estado = 'terminado'` | Chica (20 px), lisa al 60 % | `✓` | Pie chico | "terminó 12:20" al pasar el mouse |
| `sin_viaje` | viene en `celularesSinViaje[]` | Chica (20 px), fondo blanco, **borde punteado gris**, icono `smartphone` + etiqueta corta | — | Pie hueco gris | "sin viaje" al pasar el mouse |

Reglas:

- **Elegido:** la caja crece (escala 1,15 con origen abajo al centro), el cartel muestra además el
  chofer, y los demás alfileres bajan a 45 % de opacidad y esconden el avance. Nunca desaparecen.
- **Al pasar el mouse:** el alfiler pasa al frente y sale una tarjetita con 4 renglones (7.3).
- **Orden de apilado** (`style.zIndex` del elemento del marcador): elegido 3000; sin señal o GPS
  apagado 2000; el resto 1000; paradas 500; terminados y sin viaje 100. Dentro de cada grupo se
  suma `Math.round(mapa.project(lngLat).y)` para que **el de adelante tape al de atrás**. Se
  recalcula en `moveend` y cuando cambian los datos, no en cada cuadro.
- **Los edificios nunca tapan un alfiler** (los marcadores HTML van por encima del mapa). Es a
  propósito: un celular no se puede perder detrás de una pared.

### 3.6 Las paradas

**Decisión: con 25 repartos, las paradas numeradas se muestran solo para el reparto elegido.**

Por qué:

- No hay 25 colores que el ojo separe. El límite práctico son unos 8 (6.1). Con 25 repartos
  cada color se repite tres veces: distinguir por color es imposible.
- 600 números en el mapa no se pueden leer. 12 a 30 sí.
- La pregunta del operador siempre es sobre **un** reparto ("¿por cuál va el R7?"). Elegirlo es un
  clic o dos teclas.
- Entonces: **el color ayuda, el nombre manda, y la selección separa.** El color une al celular
  con sus paradas y con su fila de la lista. El nombre ("R6") está siempre escrito.

Para la mirada general queda el interruptor "Paradas de todos" (puntos chicos en el piso, 3.7) y
la **vista previa al pasar el mouse**: dejar el mouse 150 ms sobre una fila de la lista muestra las
paradas de ese reparto como puntos en el piso, sin mover la cámara y sin elegirlo.

**Qué paradas se dibujan como alfiler:** las del **viaje en foco** del reparto elegido. El viaje
en foco es `viajeActual`; se cambia haciendo clic en el encabezado de otro viaje en la línea de
tiempo. Las paradas de los otros viajes del día de ese reparto van como puntos de la capa
`r14t-paradas`. Las paradas sin `lat`/`lng` no van al mapa (están en la línea de tiempo).

Cada parada es un `mapboxgl.Marker`. Con tallo: `anchor: 'bottom'`. Sin tallo: `anchor: 'center'`.
Estructura igual a la del celular (`.r14t-par` > `.r14t-par-caja` > `.r14t-par-disco`,
`.r14t-par-tallo`, `.r14t-par-pie`, `.r14t-par-insignia`, `.r14t-par-nombre`). El número es
`orden`. **El número no se pierde nunca**, en ningún estado.

| Estado (`paradas[].estado`) | Forma | Tamaño | Relleno y borde | Insignia | Tallo | Etiqueta |
|---|---|---|---|---|---|---|
| `pendiente` | círculo | 24 px | fondo blanco, borde 2 px del color del reparto, número del color del reparto (Manrope 800, 12) | — | 10 px | — |
| **la que sigue** (`id = siguienteId` y no hay `actualId`) | círculo | 30 px | relleno del color del reparto, borde blanco 2 px, número blanco (14) | — | 16 px | "Sigue · EP 61". Aro de ambiente latiendo alrededor del pie (1,6 s) |
| la que sigue, cuando hay una actual | círculo | 24 px | como pendiente pero con borde de 3 px | — | 10 px | "Sigue" |
| `en_parada` (**está acá**, `id = actualId`) | círculo | 30 px | relleno del color del reparto, **doble borde** (blanco 2 px + aro del color 2 px), número blanco | — | 16 px | "Está acá · EP 24 · 6 min". Sin latido. Debajo, el disco de llegada |
| `entregada` | círculo | 20 px | relleno verde `#047857`, borde blanco 2 px, número blanco (11) | `✓` (circulito blanco de 10 px con tilde verde, arriba a la derecha) | **sin tallo** | — |
| `no_entregada` | **cuadrado** de puntas redondeadas (radio 4) | 20 px | relleno rojo `#be123c`, borde blanco 2 px, número blanco | `✕` | **sin tallo** | — |
| `pospuesta` (vuelve más tarde) | círculo | 24 px | fondo blanco, borde **punteado** 2 px ámbar `#b45309`, número ámbar | `↻` | 10 px (todavía falta) | — |
| depósito (`esDeposito`) | cuadrado redondeado | 24 px | relleno `#334155`, icono `warehouse` blanco | — | sin tallo | "Vuelta al depósito" (al pasar el mouse) |
| marcada lejos (`marcadaLejos`, se suma a entregada / no entregada) | — | — | — | `!` ámbar abajo a la izquierda | — | — |

Tallos × `--r14t-3d`; tamaños × `--t-escala`. Todos los discos llevan sombra
`0 1px 4px rgba(15,23,42,.35)`.

- **Clic en una parada:** abre su tarjeta (`mapboxgl.Popup`, `closeButton: false`, `offset: 26`,
  `maxWidth: '280px'`, `className: 'r14t-popup'`; el contenido va en un hijo `.r14t-popup-caja`,
  que es lo que se anima). Textos en 7.3. Además resalta su renglón en la línea de tiempo.
- **Pasar el mouse** por una parada resalta su renglón; pasar por un renglón agranda el disco
  (escala 1,2 del hijo).

### 3.7 El piso: capas GeoJSON

Cuatro fuentes GeoJSON y **cinco capas, todas `type: 'circle'`**. Ninguna `line`, ninguna
`symbol`, ninguna `fill-extrusion`.

**De metros a píxeles** (para que un círculo mida metros reales a la latitud del AMBA; a zoom 22
un metro son 65,26 px a −34,8°):

```js
const radioEnMetros = (campo) =>
    ['interpolate', ['exponential', 2], ['zoom'], 0, 0, 22, ['*', ['get', campo], 65.26]];
```

**Color por índice** (`ci` = 0..7, ver 6.1):

```js
const colorDeReparto = ['match', ['get', 'ci'],
    0, '#2563eb', 1, '#164e63', 2, '#c026d3', 3, '#1e3a8a',
    4, '#7c3aed', 5, '#0369a1', 6, '#4c1d95', 7, '#0f172a', '#64748b'];
```

Fuentes:

| Fuente | Qué tiene (un `Point` por cosa) | Propiedades | Cuándo se actualiza (`setData`) |
|---|---|---|---|
| `r14t-f-piso` | un punto por unidad con posición, en la posición **dibujada** | `clave`, `ci`, `acc` (= `senal.precisionM` o `posicion.precisionM`), `debil` (0/1), `sel` (0/1), `ver` (0/1: 0 si no hay señal) | en el mismo cuadro en que se mueve un alfiler (solo mientras alguno se desliza) |
| `r14t-f-paradas` | todas las paradas con ubicación de todas las unidades | `clave`, `routeId`, `id`, `n` (orden), `est` (estado), `ci` | cuando llegan datos nuevos o un `stop:updated` |
| `r14t-f-rastro` | puntitos del rastro del reparto elegido | `ci`, `edad` (segundos) | cuando llega un punto del elegido y cada 5 s |
| `r14t-f-llegada` | un punto: la parada en foco del elegido (`actualId` o, si no hay, `siguienteId`) | `ci`, `r` = 150 | al elegir y cuando cambia la parada en foco |

Capas, de abajo hacia arriba:

| Capa | Fuente | `slot` (solo con Standard) | Filtro | Pintura |
|---|---|---|---|---|
| `r14t-llegada` | `r14t-f-llegada` | `'middle'` | — | `circle-radius: radioEnMetros('r')`, `circle-color: colorDeReparto`, `circle-opacity: 0.10`, `circle-stroke-color: colorDeReparto`, `circle-stroke-width: 1.5`, `circle-stroke-opacity: 0.35` |
| `r14t-precision` | `r14t-f-piso` | `'middle'` | `['all', ['==', ['get','ver'], 1], ['has','acc']]` | `circle-radius: radioEnMetros('acc')`, `circle-color: ['case', ['==',['get','debil'],1], '#b45309', colorDeReparto]`, `circle-opacity: ['case', ['==',['get','sel'],1], 0.22, 0.12]`, `circle-stroke-width: 1`, `circle-stroke-color:` el mismo color, `circle-stroke-opacity: 0.45` |
| `r14t-sombra` | `r14t-f-piso` | `'middle'` | — | `circle-radius: 7`, `circle-color: '#0f172a'`, `circle-opacity: 0.25`, `circle-blur: 0.6` (la sombra de contacto: hace que el alfiler "pise") |
| `r14t-rastro` | `r14t-f-rastro` | sin `slot` | — | `circle-radius: ['interpolate',['linear'],['zoom'], 12, 2.5, 16, 4]`, `circle-color: colorDeReparto`, `circle-opacity: ['interpolate',['linear'],['get','edad'], 0, 0.8, 360, 0.08]`, `circle-stroke-width: 1`, `circle-stroke-color: '#ffffff'`, `circle-stroke-opacity:` la misma expresión |
| `r14t-paradas` | `r14t-f-paradas` | sin `slot` | ver abajo | `circle-radius: ['interpolate',['linear'],['zoom'], 10, 2.5, 14, 5, 17, 8]`, `circle-color: ['match',['get','est'], 'entregada','#047857', 'no_entregada','#be123c', '#ffffff']`, `circle-stroke-color: ['match',['get','est'], 'entregada','#ffffff', 'no_entregada','#ffffff', 'pospuesta','#b45309', colorDeReparto]`, `circle-stroke-width: ['interpolate',['linear'],['zoom'], 10, 1, 14, 2]`, `circle-opacity` y `circle-stroke-opacity: 0.9` (0.35 para las que no son del elegido cuando hay uno) |

En **todas**: `'circle-pitch-alignment': 'map'`, `'circle-pitch-scale': 'map'` (quedan acostadas
en el piso y se achican con la distancia) y `'circle-emissive-strength': 1` (no se oscurecen con
el mapa de noche).

- **`slot`:** las tres de `'middle'` quedan pintadas en el suelo y los edificios 3D las pueden
  tapar (es lo correcto). Las dos sin `slot` van por encima de todo: una parada cuya coordenada
  cae sobre el edificio de la escuela se tiene que ver igual. La propiedad `slot` se pone **solo
  si el estilo cargado es Standard** (con `light-v11` / `dark-v11` no se pone).
- **Filtro de `r14t-paradas`** (se arma con `setFilter` según el momento):
  - Interruptor "Paradas de todos" prendido: todas, menos las del viaje en foco del elegido (esas
    ya son alfileres): `['!=', ['get','routeId'], routeIdEnFoco]`.
  - Apagado y hay elegido: solo los **otros** viajes del día del elegido:
    `['all', ['==',['get','clave'], claveElegida], ['!=',['get','routeId'], routeIdEnFoco]]`.
  - Apagado y el mouse está sobre una fila: `['==', ['get','clave'], claveBajoElMouse]`.
  - Si nada de eso: `['==', ['get','clave'], '']` (no muestra nada).
- **Mouse sobre `r14t-paradas`** (`mousemove` / `mouseleave` de la capa): cursor de mano y una
  tarjetita "R6 · parada 4 · EP 61 · Pendiente". **Clic:** elige ese reparto y abre esa parada.

### 3.8 El rastro reciente (puntitos, nunca línea)

- Solo del **reparto elegido**. Interruptor "Rastro del reparto elegido", prendido por defecto.
- Arranca con `rastro[]` del Doc 01 (últimos 6 min, un punto cada 30 m o más, hasta 50).
- La pantalla lo va completando: cada `torre:posicion` mostrable del elegido que esté a 30 m o más
  del último puntito agrega uno. Se sacan los de más de 360 s y se dejan como mucho 60.
- `edad` = segundos desde `t`. Se recalcula y se vuelve a cargar la fuente cada 5 s.
- Los puntitos se apagan con la edad (de 0,8 a 0,08 de opacidad en 6 minutos). No se unen. Parado
  queda un solo puntito, debajo del pie.

### 3.9 Amontonados: el depósito y la misma dirección

- **El depósito es un alfiler propio.** Todas las unidades con `situacion.codigo = 'en_deposito'`
  (y los `celularesSinViaje` con esa situación) **no se dibujan sueltas**: se cuentan en un
  alfiler en `DEPOSITO` (`[-58.4233261, -34.8353338]`): cuadrado redondeado de 32 px, `#334155`,
  icono `warehouse`, y un globito con la cantidad ("9"). El aro del globito es ámbar si alguna de
  adentro tiene un aviso. **Clic:** abre una lista con esas unidades; elegir una la saca del grupo
  y la dibuja como alfiler normal mientras esté elegida. Así a las 7 de la mañana no hay 25
  alfileres encimados.
- **Paradas en el mismo lugar** (dos paradas del viaje en foco a menos de 15 m): un solo disco con
  forma de pastilla y el texto `primerNúmero+cantidadExtra` ("5+1"). Toma el estado "más
  pendiente" del grupo (prioridad: está acá, sigue, pospuesta, pendiente, no entregada,
  entregada). Su tarjeta lista todas.
- **Dos celulares en la misma escuela:** se enciman en parte. El de adelante tapa al de atrás, el
  mouse trae al frente, y la lista siempre los tiene separados. No se agrupan.

### 3.10 Rendimiento

| Cosa | Cuántas | Cómo |
|---|---|---|
| Celulares | hasta ~30 | marcador HTML |
| Depósito | 1 | marcador HTML |
| Paradas del viaje en foco | hasta ~60 | marcador HTML |
| Paradas de toda la flota | ~600 | **una capa de círculos** |
| Halos, sombras, rastro, disco de llegada | — | capas de círculos |

- **Tope duro: nunca más de 90 marcadores HTML.** Si un viaje tuviera más de 60 paradas, las
  resueltas pasan a la capa de puntos y quedan como alfiler solo las que faltan.
- **Un solo `requestAnimationFrame` para todos los deslizados.** Corre solo mientras algún
  celular se está moviendo; cada cuadro llama a `setLngLat` de los que se mueven y una vez a
  `setData` de `r14t-f-piso`. Parado, no corre nada.
- **Un solo `setInterval` de 1 s** para los "hace 4 s": cambia el `textContent` de los elementos
  con `data-edad="clave"`. No redibuja filas.
- Los marcadores se crean una vez y se **actualizan por diferencia** (mismo `clave` o mismo `id`
  de parada = mismo elemento). No se borra y recrea en cada refresco.
- La lista se redibuja **por fila** cuando esa fila cambió.
- Meta: en `torre.html?demo=1&flota=25` con "Paradas de todos" prendido, mover el mapa se ve
  fluido (50 cuadros por segundo o más en una PC de oficina) y no hay más de 90 marcadores HTML.

---

## 4. El panel

### 4.1 Resumen: contadores que filtran

En la barra de arriba. Cada uno es un botón (`aria-pressed`); uno activo por vez; "Todos" limpia.
Se calculan **en el navegador sobre lo que se muestra** (sin cuentas de prueba, salvo que estén
prendidas), no se copian de `resumen`.

| Contador | Cuenta | Tono |
|---|---|---|
| Todos | unidades de `repartos[]` | neutro |
| En viaje | `estado = 'en_viaje'` | neutro |
| Con aviso | unidades con al menos un aviso de tono "mal" o "aviso" (4.4) | ámbar si > 0 |
| Sin señal | `senal.nivel = 'sin_senal'` | rojo si > 0 |
| Sin salir | `estado = 'sin_iniciar'` | neutro |
| Terminaron | `estado = 'terminado'` | neutro |

A la derecha de los contadores, sin ser botón: **"Paradas 212 de 480"** (suma de
`conteo.hechas` y `conteo.total` de todos los viajes que se muestran).

Número en Manrope 800 de 15 px, etiqueta de 11 px. En `r14t-c` van en una fila que se desliza.

### 4.2 La lista de repartos

Encabezado de la columna (96 px):

- Pestañas **Repartos** | **Novedades** (con un globito con las no vistas).
- Buscador: "Buscar reparto, chofer, patente o parada" (tecla `/`).
- Dos selectores chicos: **orden** ("Atención primero") y **unidad de negocio** ("Todas las
  unidades"; opciones: los valores distintos de `unidad`).

**La fila** (76 px de alto; `role="option"` dentro de un `role="listbox"`):

```
┌────────────────────────────────────────────────────────┐
│ ┌────┐  GOMEZ CARLOS                      ||||  hace 2 s │  renglón 1
│ │ R6 │  ▓▓▓▓▓▓▓░░░░░   7 de 12                           │  renglón 2
│ └────┘  En camino a EP 61 · 595 m · unos 2 min      [1]  │  renglón 3
└────────────────────────────────────────────────────────┘
```

| Parte | Contenido | De dónde sale |
|---|---|---|
| Ficha | cuadrado redondeado de 40 × 40, fondo del color del reparto, nombre corto en blanco (Manrope 800, 14). Las mismas variantes que la cabeza del alfiler: rayada gris si no hay señal, contorno si no salió, punteada gris si no tiene viaje | `reparto`, 6.1 |
| Renglón 1, izquierda | chofer (Inter 600, 13). Si no hay, `usuarioApp` | `chofer` |
| Renglón 1, derecha | **barritas de señal** (6.5) + "hace 2 s" (12 px, números de ancho fijo). El texto lleva `data-edad="clave"` y lo actualiza el reloj de 1 s | `senal.nivel`, `posicion.edadSeg` |
| Renglón 2 | **barra de avance por tramos**: un tramo por parada del viaje actual, en orden (sin el depósito). Entregada = verde; no entregada = rojo con una muesca; está acá = color del reparto, latiendo; pospuesta = ámbar rayado; pendiente = gris claro. Con más de 30 paradas, barra continua. Al lado: "7 de 12" (Manrope 700, 12). Con dos o más viajes en el día, además "viaje 2 de 3" | `viajes[viajeActual].paradas`, `conteo.hechas`, `conteo.total` |
| Renglón 3, izquierda | el **estado visible** (una frase, 12 px, se corta con "…" y lleva el texto completo en `title`) | `estadoVisible(u).texto` (10.4). Si está en una parada, detenido o en el depósito y hay `proxima` distinta, se agrega " · después: EP 61" |
| Renglón 3, derecha | el aviso más grave como icono + cantidad si hay más de uno | 4.4 |

- **Elegida:** fondo `--t-pri-suave` y una barra de 3 px a la izquierda del color del reparto.
- **Con aviso "mal":** el renglón 3 va en `--t-mal`; con "aviso", en `--t-aviso`.
- **No se reordena debajo del mouse:** mientras el puntero esté sobre la lista (o el foco del
  teclado adentro) las filas se actualizan en su lugar; el orden se rehace cuando el puntero sale.
- **Grupos al final de la lista**, plegables, con su cantidad:
  "Terminaron (3)" (plegado), "Celulares sin viaje (1)" (plegado), "Viajes sin celular (1)"
  (plegado). Con el contador "Terminaron" activo, ese grupo se abre.
  - Fila de celular sin viaje: ficha punteada gris + `etiqueta` + "Sin viaje · En el depósito".
  - Fila de viaje sin celular: `reparto` · `chofer` + el motivo (7.2). No se puede elegir.

### 4.3 Orden, búsqueda y filtros

**Orden** (se recuerda en `localStorage['r14.torre.orden']`):

| Opción | Regla |
|---|---|
| **Atención primero** (por defecto) | Grupo 1: en viaje con aviso "mal" (más tiempo sin señal primero). Grupo 2: en viaje con aviso "aviso". Grupo 3: en viaje sin avisos. Grupo 4: sin salir. Dentro de cada grupo, por número |
| Por número | Orden natural del nombre: R1, R2, R10…; después los que no tienen número, alfabético |
| Por atraso | Más tiempo **sin novedad** primero: minutos desde la última parada marcada del viaje actual (la más nueva entre `llegada` y `salida`; si no hay, `inicio`). Solo en viaje con paradas por hacer; el resto al final |
| Por señal | Sin señal, débil, buena, excelente, y al final los que no aplican |

"Atraso" está definido así porque hoy los viajes **no tienen horario planificado por parada**
(duda abierta 11.2).

**Búsqueda.** Sin distinguir mayúsculas ni acentos. Busca en `reparto`, `chofer`, `usuarioApp`,
`vehiculo`, `unidad`, `auxiliares` y en el `nombre` de las paradas. Si coincide por una parada, la
fila agrega un renglón: "Parada 4: EP 61 — pendiente"; al hacer clic se elige el reparto y se abre
esa parada. Escribir solo un número ("7") pone primero al reparto con ese número exacto.

**Filtros que se combinan:** contador activo + unidad de negocio + texto. Lo que la lista filtra,
**el mapa lo atenúa** (alfileres al 25 %), no lo borra.

### 4.4 Avisos

Cada unidad tiene una lista de avisos, calculada por `avisosDe(u)`. En la fila se ve el primero;
en el detalle, todos.

| # | Aviso | Cuándo | Tono | Icono (lucide) |
|---|---|---|---|---|
| 1 | Sin señal / GPS apagado / Hoy no mandó ubicación | `senal.nivel = 'sin_senal'` (el texto según `senal.causa`) y `estado = 'en_viaje'` | mal | `signal-zero` / `map-pin-off` |
| 2 | Parece estar en una parada sin marcar | `situacion.codigo = 'en_parada_sin_marcar'` | aviso | `circle-help` |
| 3 | Detenido hace N min | `situacion.codigo = 'detenido'` y pasaron 10 min o más desde `situacion.desde` | aviso | `pause` |
| 4 | Señal débil | `senal.nivel = 'debil'` | aviso | `signal-low` |
| 5 | N sin entregar | `conteo.noEntregadas > 0` (viaje actual) | mal | `x` |
| 6 | N para volver más tarde | `conteo.pospuestas > 0` | aviso | `rotate-ccw` |
| 7 | Marcó lejos de la escuela | alguna parada con `marcadaLejos` | aviso | `triangle-alert` |
| 8 | Cambió el orden de las paradas | `reordenado` | neutro | `arrow-up-down` |
| 9 | No fichó la salida | `sinFichar` | neutro | `clock` |
| 10 | N paradas sin ubicación en el mapa | `conteo.sinUbicar > 0` | neutro | `map-pin-off` |
| 11 | Usa 2 celulares | `celular.celularesHoy > 1` | neutro | `smartphone` |

### 4.5 El detalle del reparto elegido

Tarjeta flotante (`r14t-g`) o reemplazo de la lista (`r14t-m`, `r14t-c`). De arriba a abajo:

```
┌──────────────────────────────────────────────┐
│ [R6]  GOMEZ CARLOS                        [X] │  encabezado
│       AB123CD · SAE BROWN · aux. PEREZ LUIS   │
│ En camino a EP 61 · 595 m · unos 2 min        │  estado visible (15 px)
│ ▓▓▓▓▓▓▓░░░░░  7 de 12 · faltan 5              │  avance
├──────────────────────────────────────────────┤
│  SEÑAL       ÚLTIMO PUNTO   PRECISIÓN  VELOC. │  cuatro datos
│  |||| Exc.   hace 2 s       ± 8 m      32 km/h│
│  Llega un punto cada 2 s · precisión 8 m      │  senal.detalle
│  App conectada · Hoy: 5.120 puntos, 1 corte,  │
│  4 min sin datos                              │
├──────────────────────────────────────────────┤
│ [ Centrar ]  [ Seguir ]  [ Abrir viaje ]      │  acciones
├──────────────────────────────────────────────┤
│ (!) Cambió el orden de las paradas            │  avisos (todos)
├──────────────────────────────────────────────┤
│ línea de tiempo de paradas (4.6)  ↕ se desliza│
└──────────────────────────────────────────────┘
```

**Los cuatro datos de señal:**

| Dato | Valor | De dónde |
|---|---|---|
| Señal | barritas + "Excelente" / "Buena" / "Débil" / "Sin señal" / "—" | `senal.nivel`, `senal.texto` |
| Último punto | "hace 2 s" (vivo, `data-edad`) | `posicion.edadSeg` + tiempo transcurrido |
| Precisión | "± 8 m"; "—" si no hay | `senal.precisionM` (si es `null`, `posicion.precisionM`) |
| Velocidad | "32 km/h"; "0 km/h" detenido; "—" si no hay | `posicion.velocidadKmh` |

Debajo: `senal.detalle` tal cual lo manda el servidor. Después un renglón:
"App conectada" o "App sin conexión" (`celular.appConectada`) + "Hoy: N puntos, N cortes, N min sin
datos" (`senal.delDia`).

**Batería:** hoy no existe el dato (la app no lo lee; Doc 01 §3b, mejora B8). **No se muestra ni
el renglón ni un guion.** El día que el contrato traiga `celular.bateria` (0–100), se agrega como
quinto dato: "Batería 64 %".

**Las tres acciones:**

| Botón | Qué hace |
|---|---|
| **Centrar** | Lleva la cámara al celular (3.2). Deshabilitado, con el texto de ayuda "Hoy no mandó ubicación", si `posicion = null` |
| **Seguir** / **Dejar de seguir** | Prende o apaga el seguimiento (5.2) |
| **Abrir viaje** | Abre el formulario del viaje `viajes[enFoco].tripId` con `openEditTripModal` (`plan.html:31330`), igual que lo hace el Asistente (`abrirViaje` y `traerViajeFresco`, `server/public/js/r14-asistente.js:1700-1748`): primero pide `GET /api/v1/trips?id=<tripId>`, lo deja en `__weeklyTripsById` o `planningData`, y después llama a `openEditTripModal(tripId)`. **No se muestra** si `typeof openEditTripModal !== 'function'` (página suelta), en modo pared ni en `r14t-c`. Si después de llamar `#new-trip-id` no tiene ese número, avisa: "No pude abrir el viaje. Buscalo en la planilla." |

### 4.6 La línea de tiempo de paradas

Una lista vertical, en el orden real (`orden`). A la izquierda de cada renglón va **el mismo
dibujo que en el mapa** (mismo color, forma, número e insignia), unido al siguiente por un hilo
vertical fino. (El hilo está en el panel, no en el mapa.)

```
  VIAJE 1 · R6 · salió 06:40                              7 de 12
  │
 (1v) JI 912                                   10:31 – 10:38 · 7 min
  │   Av. Espora 1500, Burzaco
 (2v) EP 24                                    10:52 – 11:03 · 11 min
  │   Alsina 820, Adrogué          (!) Marcó a 408 m de la escuela
 [3x] ES 5                                     11:20 · No entregada
  │   Mitre 455, Adrogué                                  Cerrado
  ▼   AHORA · en camino · hace 2 s
 (4)  EP 61                                Sigue · 595 m · unos 2 min
  │   Cerretti 1020, Adrogué                    antes era la 5.ª
 (5)  CEC 801                                           Pendiente
  │   Sin ubicación en el mapa
 (6↻) JI 905                                  Vuelve más tarde (1 vez)
  │   Somellera 300, Adrogué                         Sin personal
 [D]  Vuelta al depósito                                Pendiente
```

Cada renglón (mínimo 48 px):

| Parte | Contenido |
|---|---|
| Dibujo | el de 3.6, a tamaño 22 px |
| Nombre | `nombre` (Inter 600, 13) |
| Dirección | `direccion` (12 px, `--t-texto-2`). Si no hay `lat`/`lng`: "Sin ubicación en el mapa" en cursiva |
| Derecha, arriba | según estado: entregada → "10:31 – 10:38 · 7 min" (`llegada`, `salida`); no entregada → "11:20 · No entregada"; está acá → "Está acá hace 6 min"; sigue → "Sigue · 595 m · unos 2 min" (`proxima`); pospuesta → "Vuelve más tarde (N veces)" (`intentos`); pendiente → "Pendiente" |
| Derecha, abajo | `motivo` si hay; "Marcó a 408 m de la escuela" si `marcadaLejos` (`marcadaAM`); "antes era la 5.ª" si `ordenPlan` es distinto de `orden` |

- **Marca "AHORA":** un renglón angosto entre la última resuelta y la que sigue, con el estado
  visible y la edad del último punto. Si está en una parada, no va: ese renglón queda resaltado.
- Al abrir el detalle, la lista se desliza sola hasta dejar la marca "AHORA" (o la parada actual)
  a la vista.
- **Varios viajes en el día:** un encabezado por viaje ("VIAJE 2 · CDI · en curso · 0 de 2").
  Los terminados van plegados; el actual, abierto; los sin iniciar, plegados. **Clic en un
  encabezado** lo abre y lo pone **en foco en el mapa** (sus paradas pasan a ser los alfileres).
- **Viaje con varias rutas** (`rutas.length > 1`): dentro del viaje, un subtítulo por cada valor
  de `paradas[].ruta`.
- **Clic en un renglón:** va a esa parada en el mapa y abre su tarjeta. Si no tiene ubicación, no
  hace nada y muestra "Esta parada no tiene ubicación cargada."
- Flechas izquierda y derecha recorren las paradas (5.3).

### 4.7 Novedades (lo que queda del feed)

Pestaña al lado de "Repartos". Lista de hechos, el más nuevo arriba, hasta 200. Cada uno: hora
`HH:MM`, ficha del reparto, una frase. **Clic:** elige ese reparto (y abre la parada, si el hecho
es de una parada).

Se arma **en el navegador**, sin pedidos extra:

- Al abrir: se cargan los hechos de hoy que ya se conocen por los datos (cada `inicio` y `fin` de
  viaje; cada `llegada` y `salida` de parada).
- En vivo: comparando cada respuesta con la anterior, y con cada `stop:updated`.

| Hecho | Se detecta cuando | Texto | Tono | ¿Aviso emergente? |
|---|---|---|---|---|
| Entregó | parada pasa a `entregada` | "R6 entregó en EP 61" | ok | sí |
| No entregó | parada pasa a `no_entregada` | "R6 no pudo entregar en ES 5 (Cerrado)" | mal | sí |
| Llegó | parada pasa a `en_parada` | "R6 llegó a EP 24" | neutro | no |
| Vuelve más tarde | parada pasa a `pospuesta` | "R6 deja JI 905 para más tarde (Sin personal)" | aviso | sí |
| Salió | viaje pasa a `en_curso` | "R6 salió a repartir" | neutro | no |
| Terminó | unidad pasa a `terminado` | "R6 terminó el reparto" | ok | sí |
| Sin señal | `senal.nivel` pasa a `sin_senal` | "R15 se quedó sin señal" / "R9: GPS apagado" | mal | sí |
| Volvió la señal | `senal.nivel` sale de `sin_senal` | "R15 volvió a mandar ubicación" | ok | sí |
| Señal débil | `senal.nivel` pasa a `debil` | "R12 tiene señal débil" | aviso | no |
| Detenido | aparece el aviso 3 | "R5 lleva 10 min detenido" | aviso | sí |
| Sin marcar | aparece el aviso 2 | "R5 parece estar en EP 40 y no marcó" | aviso | sí |
| Cambió el orden | `reordenado` pasa a `true` | "R6 cambió el orden de las paradas" | neutro | no |

**Avisos emergentes:** abajo al centro del mapa, como máximo 3 apilados, 6 s cada uno, con la
ficha del reparto. Clic = elegir ese reparto. Están en una región `aria-live="polite"`. No hay
sonido (duda abierta 11.6).

### 4.8 Estados vacíos y de error (textos exactos)

| Situación | Dónde se ve | Título | Texto | Botón |
|---|---|---|---|---|
| Primera carga | lista: 6 filas fantasma. Mapa: cartel al centro | — | "Cargando la flota…" | — |
| No hay nada hoy (`repartos`, `celularesSinViaje` y `viajesSinCelular` vacíos) | lista | "Hoy no hay repartos cargados" | "Cuando se carguen viajes para hoy, aparecen acá solos." | "Ver una demostración" (abre `/torre.html?demo=1` en otra pestaña) |
| Hay repartos y ninguno manda ubicación | cartel arriba del mapa | — | "Todavía ningún celular mandó ubicación hoy." | — |
| El filtro no encuentra nada | lista | "Ningún reparto coincide" | "Probá con otro nombre o borrá la búsqueda." | "Borrar la búsqueda" |
| Se cortó la conexión (falla el pedido o el socket) | pastilla de la barra + cartel arriba del mapa | — | "Se cortó la conexión con el servidor. Lo que ves es de hace 40 s. Reintentando…" (el tiempo corre) | — |
| Volvió la conexión | aviso emergente | — | "Volvió la conexión." | — |
| Sesión vencida (401) | toda la raíz | "Se venció la sesión" | "Volvé a iniciar sesión para seguir viendo la flota." | "Iniciar sesión" (en `plan.html`: `location.reload()`; en `torre.html`: va a `/planificacion.html#control`) |
| Sin sesión en la página suelta | toda la raíz | "Hace falta iniciar sesión" | "Entrá al sistema en este navegador y volvé a abrir esta página." | "Ir al sistema" · "Ver una demostración" |
| Sin permiso (403) | toda la raíz | "No tenés permiso" | "Tu usuario no puede ver la Torre de Control." | — |
| Error del servidor (500) | cartel arriba del mapa | — | "El servidor no pudo armar la flota. Reintentando…" | — |
| Falta el token de Mapbox | área del mapa | "No se pudo cargar el mapa" | "Falta la clave de Mapbox. La lista de repartos funciona igual." | "Reintentar" |
| El navegador no tiene WebGL (`!mapboxgl.supported()`) | área del mapa | "Este navegador no puede mostrar el mapa 3D" | "Probá con Chrome o Edge actualizados. La lista de repartos funciona igual." | — |
| Mapa simple de respaldo | aviso emergente, una vez | — | "Se cargó el mapa simple (sin edificios 3D)." | — |
| Reparto sin ubicación hoy (elegido) | cartel arriba del mapa | — | "R14 hoy no mandó ubicación. Estas son sus paradas." | — |
| Datos viejos (pasaron más de 45 s sin respuesta) | pastilla de la barra | — | "Datos de hace 1 min" | — |

**Sin mapa, la pantalla sigue sirviendo:** la lista, el detalle y las novedades funcionan igual.

---

## 5. Interacciones

### 5.1 Elegir y volver

| Acción | Qué pasa |
|---|---|
| Clic en una fila de la lista | Se elige el reparto. Se abre el detalle. La cámara encuadra su celular y sus paradas. Aparecen sus alfileres de parada, el disco de llegada y su rastro. Los demás celulares se atenúan |
| Clic en un alfiler de celular | Lo mismo, pero la cámara solo se mueve si alguna parada que falta quedó fuera de la vista. La lista se desliza hasta su fila |
| Clic en el alfiler del depósito | Abre la lista de los que están ahí |
| Clic en un punto de "Paradas de todos" | Elige ese reparto y abre esa parada |
| Clic en una parada (mapa o línea de tiempo) | Abre su tarjeta, resalta su renglón, encuadra celular + parada |
| Clic en el mapa vacío | Cierra la tarjeta de parada abierta. No deselecciona |
| Mouse 150 ms sobre una fila no elegida | Vista previa: sus paradas como puntos en el piso y su alfiler al frente. Sin mover la cámara |
| `X` del detalle, "< Toda la flota", `F`, `Esc` | Deselecciona y vuelve a encuadrar la flota (`Esc` deshace de a un paso, 5.3) |
| Elegir otro reparto con uno elegido | Cambia directo, sin pasar por la vista general |

Lo elegido se guarda en `sessionStorage['r14.torre.elegido']` (la `clave`), así un F5 vuelve al
mismo reparto. **El módulo no toca el hash de la dirección:** la página lo usa para saber qué
vista abrir (`showSection`, `plan.html:5632-5634`, y `hashchange`, `plan.html:23910`) y un
`#control?…` la confundiría.

### 5.2 Seguir

- Al prender: la cámara va al celular (`zoom 16.5`, `pitch 60`) y el botón queda marcado. La tira
  de contexto dice "Siguiendo a R6".
- Mientras sigue: en cada cuadro del deslizado, `mapa.jumpTo({ center: posicionDibujada,
  padding })`. El alfiler queda quieto en pantalla y el mapa pasa por debajo. El zoom y el giro
  que elija el usuario se respetan.
- **Se apaga solo** si el usuario arrastra el mapa (`dragstart` con `originalEvent`), con el aviso
  "Dejaste de seguir a R6". La rueda del mouse (zoom) no lo apaga.
- Se apaga también con `Esc`, con `S`, al elegir otro reparto o al volver a toda la flota.
- Si el reparto se queda sin señal mientras se lo sigue, la cámara se queda donde está y el
  cartel del alfiler lo dice. No se apaga.

### 5.3 Teclado

Vale cuando el foco está dentro de `.r14t` y no en un campo de texto.

| Tecla | Hace |
|---|---|
| `↑` `↓` | Reparto anterior / siguiente de la lista (lo elige; la cámara espera 250 ms por si se sigue apretando) |
| `←` `→` | Parada anterior / siguiente del reparto elegido (abre su tarjeta) |
| `Enter` | Centrar en el celular del elegido |
| `S` | Seguir / dejar de seguir |
| `F` | Toda la flota |
| `D` | 2D / 3D |
| `P` | Modo pared |
| `/` | Ir al buscador |
| `?` | Ayuda (atajos y leyenda) |
| `Esc` | Deshace **un paso**, en este orden: tarjeta de parada abierta → texto del buscador → seguir → reparto elegido → modo pared |

Lista con `role="listbox"` y `aria-activedescendant`. Los alfileres del mapa son `button` con
`tabindex="-1"` (se llega por la lista; así no hay 90 paradas de tabulador).

### 5.4 Cuando llega un punto nuevo (`torre:posicion`)

Reglas (coinciden con el Doc 01 §2.6 y §3a):

1. Si `hora` es más vieja que la que ya tiene esa unidad: se ignora.
2. Se anota que hubo señal: `posicion.edadSeg = edadSeg`, `senal.sinDatosSeg = edadSeg`, y la
   marca de tiempo local (`performance.now()`). El "hace X s" vuelve a empezar.
3. Si `mostrable = false`: **no se mueve** el alfiler. Fin.
4. Si la unidad está detenida y el punto nuevo cae a menos de `max(precisionM, 15)` metros de
   donde está dibujada: **no se mueve** (parado no tiembla). Fin.
5. Si no: el alfiler **se desliza en línea recta** de donde está dibujado al punto nuevo.
   Duración = milisegundos entre la llegada de este aviso y la del anterior de esa unidad,
   limitada entre 800 y 3000 (1000 si es el primero). Sin curvas de aceleración (lineal): es
   movimiento continuo, no una entrada.
6. **Salto:** si pasaron más de 20 s desde el anterior o está a más de 300 m, no se desliza:
   aparece en el lugar nuevo y el anillo del pie late una vez.
7. Se actualizan `velocidadKmh`, `precisionM` y `rumbo` (si viene `null` se conserva el último).
   El anillo del pie late una vez (600 ms). La flecha gira al rumbo nuevo.
8. Si es el elegido y está a 30 m o más del último puntito del rastro: se agrega un puntito.
9. Si la unidad estaba en "sin señal" o "débil": se pide `en-vivo?fresco=1` (con 600 ms de
   espera) para que el servidor recalcule el nivel.
10. Si el `driverId` no se conoce: se pide `en-vivo` (600 ms de espera).

Con `prefers-reduced-motion` o `data-r14-motion="off"`: no hay deslizado (salta) ni latidos.

### 5.5 Cuando se marca una parada (`stop:updated`)

En el momento, sin esperar al servidor (Doc 01 §2.6):

1. La parada cambia de estado en los datos (misma tabla que `estadoDeParada`).
2. **En el mapa:** el tallo baja a cero (200 ms), el disco cambia de color y forma, y la insignia
   (`✓` o `✕`) aparece creciendo de 0,25 a 1 (180 ms, curva `--t-entra`). El alfiler "se acuesta".
3. **En la lista:** se pinta el tramo de la barra y cambia "7 de 12" a "8 de 12".
4. **En el detalle:** el renglón pasa a resuelto con sus horas y la marca "AHORA" baja un lugar.
5. La siguiente parada pasa a ser "Sigue": crece, toma el latido y el disco de llegada se muda.
6. Entra en Novedades y, si corresponde, sale el aviso emergente.
7. Se pide `en-vivo?fresco=1` (500 ms de espera) para que contadores, actual y siguiente los
   confirme el servidor.

### 5.6 Cuando un celular pierde la señal, y cuando vuelve

Lo decide el servidor (`senal.nivel`), que llega cada 15 s. Entre medio, la pantalla solo avisa
suave: si la unidad venía andando (`movimiento.venia = 'andando'`) y el "hace X s" pasa de 20, ese
texto se pone ámbar.

Al pasar a `sin_senal`:

1. La cabeza del alfiler cambia a rayado gris en 300 ms (transición de opacidad entre dos capas
   de fondo del hijo), el pie queda hueco, se apagan la flecha y el halo de precisión.
2. Aparece el cartel fijo "sin señal 2 min" (el tiempo corre).
3. **El alfiler no se mueve ni se borra:** queda en el último lugar conocido.
4. En la lista, la ficha se raya, el renglón 3 dice "Sin señal hace 2 min" en rojo, y sube al
   tope cuando se rehace el orden. Sube el contador "Sin señal".
5. Novedad + aviso emergente "R15 se quedó sin señal".

Al volver: todo al revés, el alfiler salta al lugar nuevo (regla 6 de 5.4) con un latido, y sale
"R15 volvió a mandar ubicación".

### 5.7 Cómo se mantiene al día (resumen del Doc 01 §2.6)

- Al abrir: `GET /api/v1/torre/en-vivo`. Después cada 15 s con la pestaña a la vista.
- `socket.emit('torre:mirar', true)` al abrir y en cada `connect`; `false` al cerrar.
- Entre pedidos: `torre:posicion`, `torre:app`, `stop:updated`. `route:updated`, `trip:updated`,
  `trip:created`, `trip:deleted`, `trips:bulkDeleted` → pedir `en-vivo?fresco=1` (500 ms).
- Con la pestaña oculta no pide; al volver, pide en el acto.

---

## 6. Sistema visual

### 6.1 Colores de reparto

Ocho colores. Ninguno es rojo, verde, ámbar ni gris (esos son de estado). Todos dan 4,5:1 o más
con texto blanco. Se eligieron por búsqueda entre los tonos de Tailwind que cumplen eso: es el
conjunto de 8 con mayor diferencia mínima entre sí (ΔE 23,8).

| Índice | Nombre | Color | Contraste con blanco |
|---|---|---|---|
| 0 | azul | `#2563eb` | 5,2 |
| 1 | petróleo | `#164e63` | 9,1 |
| 2 | fucsia | `#c026d3` | 4,7 |
| 3 | marino | `#1e3a8a` | 10,4 |
| 4 | violeta | `#7c3aed` | 5,7 |
| 5 | celeste | `#0369a1` | 5,9 |
| 6 | uva | `#4c1d95` | 10,9 |
| 7 | tinta | `#0f172a` | 17,9 |

- **Qué color le toca a cada reparto:** `indiceDeColor(reparto)` (10.4) = el número del nombre,
  módulo 8 ("R6" → 6, "R14" → 6, "R7" → 7). Sin número: una suma de las letras, módulo 8. **Es el
  mismo todos los días.**
- **El orden de la tabla no es casual:** dos repartos de número seguido (R6 y R7, que suelen
  andar por la misma zona) quedan con colores muy distintos (diferencia mínima entre vecinos:
  ΔE 57).
- **Se repiten** (R6, R14 y R22 comparten color). Por eso el nombre siempre está escrito y las
  paradas se ven de a un reparto.
- **El color de reparto nunca se usa como color de letra.** Siempre es un relleno con texto
  blanco encima (o un borde, en las paradas pendientes).
- En el mapa, todo lo que lleva color de reparto tiene **borde blanco y sombra**: se ve igual
  sobre el mapa de día y el de noche. En el panel con tema oscuro, las fichas llevan además un
  aro de 1 px `rgba(255,255,255,.35)` (tinta, uva, marino y petróleo se pierden sobre fondo oscuro).

### 6.2 Colores de estado

| Significado | En el mapa (fijo, claro y oscuro) | En el panel, tema claro | En el panel, tema oscuro |
|---|---|---|---|
| Bien / entregada | `#047857` | `#047857` | `var(--success)` = `#34d399` |
| Mal / no entregada / sin señal (texto) | `#be123c` | `#be123c` | `var(--danger)` = `#fb7185` |
| Aviso / señal débil / pospuesta | `#b45309` | `#b45309` | `var(--warning)` = `#fbbf24` |
| Sin señal (relleno rayado), sin viaje | `#64748b` y `#94a3b8` | `#64748b` | `#94a3b8` |
| Depósito | `#334155` | — | — |

Por qué no se usan `--success`, `--warning` y `--danger` de la página en tema claro: sobre blanco
dan 3,8, 3,2 y 4,7 de contraste. Los de la tabla dan 5,5, 5,0 y 6,3.

### 6.3 Variables CSS (`server/public/css/r14-torre.css`)

Toman los valores de la página (`plan.css:7-61` y `705-747`) y traen un valor de respaldo para la
página suelta, que no carga `plan.css`.

```css
.r14t {
    --t-fondo:     var(--surface-container-lowest, #ffffff);
    --t-fondo-2:   var(--surface-container-low, #f2f3f6);
    --t-fondo-3:   var(--surface-container, #ecedf0);
    --t-borde:     var(--surface-container-high, #e6e7ea);
    --t-texto:     var(--on-surface, #191c1e);
    --t-texto-2:   var(--on-surface-variant, #43474e);
    --t-texto-3:   #6b7280;                 /* solo sobre --t-fondo (4,8:1) */
    --t-pri:       var(--primary, #451ebb);
    --t-pri-suave: var(--primary-soft, rgba(69, 30, 187, 0.08));
    --t-vidrio:    var(--glass-bg, rgba(255, 255, 255, 0.80));
    --t-sombra:    var(--whisper, 0px 8px 24px rgba(25, 28, 30, 0.06));
    --t-sombra-2:  var(--elevation-2, 0px 12px 32px rgba(25, 28, 30, 0.08));

    --t-ok: #047857;     --t-ok-suave:    rgba(4, 120, 87, 0.10);
    --t-aviso: #b45309;  --t-aviso-suave: rgba(180, 83, 9, 0.10);
    --t-mal: #be123c;    --t-mal-suave:   rgba(190, 18, 60, 0.10);
    --t-gris: #64748b;   --t-gris-suave:  rgba(100, 116, 139, 0.12);

    --t-m-ok: #047857; --t-m-mal: #be123c; --t-m-aviso: #b45309;   /* mapa: no cambian con el tema */
    --t-m-gris: #64748b; --t-m-gris-2: #94a3b8; --t-m-deposito: #334155;

    --t-radio: 16px; --t-radio-chico: 10px; --t-escala: 1;
    --t-fuente: 'Inter', system-ui, sans-serif;
    --t-fuente-num: 'Manrope', 'Inter', system-ui, sans-serif;

    --t-entra: var(--r14-mov-entra, cubic-bezier(0.23, 1, 0.32, 1));   /* r14-motion.css:17 */
    --t-suave: var(--r14-mov-suave, cubic-bezier(0.4, 0, 0.2, 1));     /* r14-motion.css:18 */
    --t-dur-chico: 0.16s; --t-dur: 0.2s;

    font-family: var(--t-fuente); color: var(--t-texto); background: var(--t-fondo);
}
[data-theme="dark"] .r14t {
    --t-fondo:     var(--surface-container-lowest, #0f1114);
    --t-fondo-2:   var(--surface-container-low, #1a1d24);
    --t-fondo-3:   var(--surface-container, #1f2228);
    --t-borde:     var(--surface-container-high, #282b32);
    --t-texto:     var(--on-surface, #e2e5e9);
    --t-texto-2:   var(--on-surface-variant, #8b8f96);
    --t-texto-3:   #8b8f96;
    --t-pri:       var(--primary, #b4a0f0);
    --t-pri-suave: var(--primary-soft, rgba(180, 160, 240, 0.12));
    --t-vidrio:    var(--glass-bg, rgba(26, 29, 36, 0.85));
    --t-sombra:    var(--whisper, 0px 8px 24px rgba(0, 0, 0, 0.30));
    --t-sombra-2:  var(--elevation-2, 0px 12px 32px rgba(0, 0, 0, 0.40));
    --t-ok: var(--success, #34d399);     --t-ok-suave:    rgba(52, 211, 153, 0.14);
    --t-aviso: var(--warning, #fbbf24);  --t-aviso-suave: rgba(251, 191, 36, 0.14);
    --t-mal: var(--danger, #fb7185);     --t-mal-suave:   rgba(251, 113, 133, 0.14);
    --t-gris: #94a3b8;                   --t-gris-suave:  rgba(148, 163, 184, 0.16);
}
.r14t.r14t-pared { --t-escala: 1.25; }
```

Además, en el contenedor del mapa (las pone el código, 3.4): `--r14t-3d`, `--r14t-cos`, `--r14t-giro`.

Nombres de clase: todos con `r14t-`. Bloques: `r14t-barra`, `r14t-cont` (contador), `r14t-col`
(columna izquierda), `r14t-fila`, `r14t-ficha`, `r14t-avance`, `r14t-senal`, `r14t-det`
(detalle), `r14t-linea` (línea de tiempo), `r14t-nov` (novedades), `r14t-mapa`, `r14t-ctrl`
(botones del mapa), `r14t-tira` (tira de contexto), `r14t-aviso` (emergente), `r14t-ley`
(leyenda; ojo: `plan.css:1417-1443` ya usa `.r14-ley` sin la "t", no es la misma), `r14t-cel`,
`r14t-par`, `r14t-dep`, `r14t-popup`, `r14t-vacio`.

### 6.4 Letra y tamaños

- **Inter** para todo el texto. **Manrope** para números, nombres de reparto y títulos. Las dos
  ya las carga la página (`plan.html:25`). Números siempre con `font-variant-numeric: tabular-nums`.
- Tamaños (× `--t-escala`): 11 px (rótulos en mayúscula, con `letter-spacing: .04em`; es el
  mínimo), 12 (texto secundario), 13 (filas), 15 (títulos, estado en el detalle), 18 (nombre en el
  encabezado del detalle), 28 (reloj en modo pared).
- Zona de clic: 36 px como mínimo; 44 en `r14t-c`.
- Radios: raíz 24; tarjetas 16; botones y fichas 10; pastillas 999.

### 6.5 Iconos

Como en el Asistente (`ICONO` en `r14-asistente.js`), **el módulo trae sus iconos como SVG en
línea** (copiando el dibujo de lucide), porque la página suelta no carga lucide y porque llamar a
`lucide.createIcons()` en cada refresco hace parpadear. Trazo 2 px, `currentColor`, 16 px.

| Uso | Icono lucide |
|---|---|
| Toda la flota | `scan` |
| 2D / 3D | `box` |
| Capas | `layers` |
| Leyenda / ayuda | `circle-help` |
| Modo pared / salir | `maximize` / `minimize` |
| Buscar / borrar | `search` / `x` |
| Centrar | `locate-fixed` |
| Seguir | `navigation` |
| Abrir viaje | `external-link` |
| Volver | `chevron-left` |
| Plegar / desplegar | `chevron-down` |
| Orden | `arrow-up-down` |
| Depósito | `warehouse` |
| Celular sin viaje | `smartphone` |
| GPS apagado / sin ubicación | `map-pin-off` |
| Detenido | `pause` |
| Vuelve más tarde | `rotate-ccw` |
| Entregada / no entregada | `check` / `x` |
| Aviso | `triangle-alert` |
| No fichó | `clock` |
| Demo | `play`, `pause`, `rotate-ccw` |

**Barritas de señal** (dibujo propio, no es de lucide): SVG `viewBox="0 0 16 12"`, cuatro
rectángulos de 2,5 de ancho con radio 1, en x = 0, 4,5, 9 y 13,5, de alto 3, 6, 9 y 12, apoyados
abajo. Llenas = `currentColor`; vacías = `currentColor` al 25 %.

| `senal.nivel` | Barritas llenas | Color | Texto |
|---|---|---|---|
| `excelente` | 4 | `--t-ok` | "Excelente" |
| `buena` | 3 | `--t-ok` | "Buena" |
| `debil` | 1 | `--t-aviso` | "Débil" |
| `sin_senal` | 0 + una raya en diagonal de (1,11) a (15,1) | `--t-mal` | "Sin señal" |
| `no_aplica` | un guion | `--t-texto-3` | "—" |

### 6.6 Movimiento

| Qué | Qué se anima | Duración y curva |
|---|---|---|
| Aparece un alfiler | el hijo `-caja`: opacidad 0 → 1 y escala 0,9 → 1 (origen abajo al centro) | 180 ms, `--t-entra` |
| Llega un punto | deslizado lineal con `setLngLat` en un `requestAnimationFrame` compartido | 0,8 a 3 s (de ambiente) |
| Latido al llegar un punto | `-anillo`: escala 1 → 2,2 y opacidad 0,5 → 0 | 600 ms, una vez |
| Parada resuelta | alto del tallo → 0; insignia escala 0,25 → 1 | 200 ms / 180 ms, `--t-entra` |
| "Sigue" | aro alrededor del pie: escala 1 → 1,8, opacidad 0,5 → 0 | 1,6 s, infinito (de ambiente) |
| Elegir | `-caja` del elegido a escala 1,15; los demás a opacidad 0,45 | 160 ms, `--t-suave` |
| Pasa a sin señal | cruce de fondos de la cabeza | 300 ms |
| Entra el detalle | opacidad 0 → 1 y 8 px desde la derecha (en `r14t-m`/`c`: desde abajo) | 200 ms, `--t-entra` |
| Tarjeta de parada | `.r14t-popup-caja`: opacidad y escala 0,97 → 1 | 160 ms |
| Aviso emergente | opacidad + 6 px desde abajo; sale con opacidad | 200 ms / 160 ms |
| Cámara | `fitBounds` / `flyTo` / `easeTo` sin `essential` | 400 a 600 ms |
| Filas de la lista | **no se animan** al refrescar; los números cambian sin efecto | — |

- Curvas sin rebote. Nada "entra" con `ease-in`.
- **Se animan llegadas, no redibujos:** refrescar datos cada 15 s no dispara ninguna animación.
- Bloque final del CSS:
  `@media (prefers-reduced-motion: reduce) { .r14t *, .r14t-cel *, .r14t-par * { animation: none !important; transition-duration: 0.01ms !important; } }`
  y lo mismo bajo `[data-r14-motion="off"]`. En JS, `sinMovimiento()` = esa media query o ese
  atributo: con eso el deslizado es un salto.

### 6.7 Que se entienda sin depender del color

| Cosa | Color | Forma | Texto |
|---|---|---|---|
| Qué reparto es | color del reparto | — | nombre escrito siempre ("R6") |
| Parada pendiente | borde del reparto | círculo hueco, **con tallo** | número |
| Parada entregada | verde | círculo lleno, **sin tallo**, insignia `✓` | número; "Entregada" en la lista |
| Parada no entregada | rojo | **cuadrado**, sin tallo, insignia `✕` | número; "No entregada" |
| Vuelve más tarde | ámbar | borde **punteado**, insignia `↻` | número; "Vuelve más tarde" |
| La que sigue | relleno del reparto | la más grande, late | "Sigue · nombre" |
| Señal | verde / ámbar / rojo | cantidad de barritas; raya si no hay | "Excelente" … "Sin señal" |
| Sin señal | gris | cabeza **rayada**, pie hueco | "sin señal 12 min" |
| Señal débil | ámbar | borde **punteado** | "señal débil" |
| Sin salir | — | cabeza en **contorno** | "Todavía no salió" |

- Texto: contraste 4,5:1 o más. Formas y bordes: 3:1 o más contra lo que tienen detrás (el borde
  blanco y la sombra lo aseguran sobre cualquier mapa).
- Foco de teclado: aro de 2 px `--t-pri` con 2 px de separación, en todo lo que se puede enfocar.
- Cada fila tiene un `aria-label` completo: "R6, Gómez Carlos, señal excelente, último punto hace
  2 segundos, 7 de 12 paradas, en camino a EP 61".
- Letra mínima 11 px; en modo pared todo crece 25 %.

---

## 7. Textos

Castellano rioplatense, de vos, frases cortas. Los nombres de reparto, chofer y parada van como
vienen. Distancias: "595 m"; desde 1.000 m, "1,2 km" (coma decimal). Tiempos: "hace 4 s", "hace
12 min", "hace 2 h 05 min"; menos de 5 s: "ahora". Horas: `HH:MM` de Buenos Aires
(`timeZone: 'America/Argentina/Buenos_Aires'`, 24 h).

### 7.1 Barra de arriba

| Elemento | Texto |
|---|---|
| Título | Torre de Control |
| Conexión bien | En vivo |
| Reconectando | Reconectando… |
| Sin conexión | Sin conexión |
| Datos viejos | Datos de hace 1 min |
| Contadores | Todos · En viaje · Con aviso · Sin señal · Sin salir · Terminaron |
| Total de paradas | Paradas 212 de 480 |
| Botón ayuda (title) | Atajos y leyenda (?) |
| Botón pared (title) | Modo pared: pantalla completa (P) |
| Salir de pared | Salir |

### 7.2 Lista

| Elemento | Texto |
|---|---|
| Pestañas | Repartos · Novedades |
| Buscador | Buscar reparto, chofer, patente o parada |
| Orden | Atención primero · Por número · Por atraso · Por señal |
| Unidad | Todas las unidades |
| Avance | 7 de 12 |
| Varios viajes | viaje 2 de 3 |
| Estado: andando | (el de `situacion.texto`) En camino a EP 61 · 595 m · unos 2 min |
| Estado: en parada | En EP 24 hace 6 min |
| Estado: sin marcar | Parece estar en EP 24 (sin marcar) |
| Estado: detenido | Detenido hace 4 min |
| Estado: en el depósito | En el depósito |
| Estado: sin señal | Sin señal hace 12 min |
| Estado: GPS apagado | GPS apagado hace 12 min |
| Estado: nunca | Hoy no mandó ubicación |
| Estado: sin salir | Todavía no salió |
| Estado: terminó | Terminó a las 12:20 |
| Agregado | · después: EP 61 |
| Grupos | Terminaron (3) · Celulares sin viaje (1) · Viajes sin celular (1) |
| Celular sin viaje | Sin viaje · En el depósito |
| Viaje sin celular, `manual` | Viaje manual: no se sigue por celular |
| Viaje sin celular, `sin_paradas` | Sin paradas cargadas |
| Viaje sin celular, `sin_usuario` | Sin usuario de la app asignado |
| Coincidencia por parada | Parada 4: EP 61 — pendiente |

### 7.3 Mapa

| Elemento | Texto |
|---|---|
| Botones (title) | Ver toda la flota (F) · Vista 2D / 3D (D) · Capas |
| Menú Capas | Paradas de todos los repartos · Rastro del reparto elegido · Precisión del GPS · Edificios 3D · Celulares sin viaje · Repartos que terminaron · Cuentas de prueba |
| Tira de contexto | < Toda la flota · R6 · GOMEZ CARLOS · Seguir / Dejar de seguir / Siguiendo a R6 |
| Cartel del alfiler | detenido 4 min · en EP 24 · 6 min · ¿en EP 24? sin marcar · señal débil · sin señal 12 min · GPS apagado 12 min · terminó 12:20 · sin viaje |
| Tarjetita del celular (mouse), 4 renglones | R6 · GOMEZ CARLOS / En camino a EP 61 · 595 m · unos 2 min / Señal excelente · hace 2 s · ± 8 m · 32 km/h / 7 de 12 · faltan 5 |
| Etiqueta de parada | Sigue · EP 61 — Está acá · EP 24 · 6 min — Vuelta al depósito |
| Tarjeta de parada, título | 4 · EP 61 |
| Tarjeta de parada, estado | Pendiente · Sigue · Está acá hace 6 min · Entregada · No entregada · Vuelve más tarde |
| Tarjeta, renglones | Cerretti 1020, Adrogué / A 595 m · unos 2 min / Llegó 10:31 · salió 10:38 (7 min) / Motivo: Cerrado / Marcó a 408 m de la escuela / Antes era la 5.ª / Reparto R6 |
| Punto de "Paradas de todos" (mouse) | R6 · parada 4 · EP 61 · Pendiente |
| Depósito | Depósito · 9 celulares acá |

### 7.4 Detalle

| Elemento | Texto |
|---|---|
| Rótulos de señal | SEÑAL · ÚLTIMO PUNTO · PRECISIÓN · VELOCIDAD |
| Valores | Excelente / Buena / Débil / Sin señal / — · hace 2 s · ± 8 m · 32 km/h |
| App | App conectada / App sin conexión |
| Del día | Hoy: 5.120 puntos, 1 corte, 4 min sin datos |
| Botones | Centrar · Seguir / Dejar de seguir · Abrir viaje |
| Centrar deshabilitado (title) | Hoy no mandó ubicación |
| Volver (mediana y chica) | < Repartos |
| Cerrar (title) | Cerrar (Esc) |
| Encabezado de viaje | VIAJE 1 · R6 · salió 06:40 — VIAJE 2 · CDI · en curso — VIAJE 1 · R22 · terminó 12:20 — VIAJE 3 · LIBRE · sin salir |
| Marca | AHORA · en camino · hace 2 s |
| Parada | Pendiente · Sigue · 595 m · unos 2 min · Está acá hace 6 min · 10:31 – 10:38 · 7 min · 11:20 · No entregada · Vuelve más tarde (1 vez) |
| Sin ubicación | Sin ubicación en el mapa |
| Clic en parada sin ubicación | Esta parada no tiene ubicación cargada. |
| Marcó lejos | Marcó a 408 m de la escuela |
| Reordenada | antes era la 5.ª |
| Depósito | Vuelta al depósito |
| Sin ubicación (cartel del mapa) | R14 hoy no mandó ubicación. Estas son sus paradas. |
| Avisos | Sin señal hace 12 min · GPS apagado · Hoy no mandó ubicación · Parece estar en una parada y no marcó · Detenido hace 14 min · Señal débil · 1 sin entregar · 1 para volver más tarde · Marcó lejos de la escuela · Cambió el orden de las paradas · No fichó la salida · 1 parada sin ubicación en el mapa · Usa 2 celulares |
| No pudo abrir el viaje | No pude abrir el viaje. Buscalo en la planilla. |

### 7.5 Novedades y avisos emergentes

Los de la tabla de 4.7, más: "Dejaste de seguir a R6" · "Volvió la conexión." · "Se cargó el mapa
simple (sin edificios 3D)." · Novedades vacías: "Todavía no pasó nada hoy."

### 7.6 Leyenda corta (8 renglones, cada uno con su dibujo)

| Dibujo | Texto |
|---|---|
| alfiler con "R6 · 7/12" | Celular del reparto y paradas hechas |
| pie con flecha | En movimiento (la flecha dice hacia dónde) |
| cabeza con borde punteado | Señal débil |
| cabeza rayada gris | Sin señal o GPS apagado |
| círculo hueco con número y tallo | Parada pendiente |
| círculo grande lleno | La que sigue |
| círculo verde con tilde / cuadrado rojo con cruz | Entregada / No entregada |
| círculo punteado ámbar | Vuelve más tarde |

Al pie de la leyenda: "Parado es lo que falta. Acostado es lo que ya pasó."

### 7.7 Ayuda (atajos)

Título "Atajos de teclado" y la tabla de 5.3 con estos textos: "Reparto anterior / siguiente" ·
"Parada anterior / siguiente" · "Centrar en el celular" · "Seguir" · "Toda la flota" · "2D / 3D"
· "Modo pared" · "Buscar" · "Volver un paso".

---

## 8. Modo demostración

### 8.1 Para qué y cómo se abre

Para ver y probar la pantalla **sin base de datos, sin servidor y sin iniciar sesión**: sirve en
la vista previa estática (`static-r14`, puerto 3003) y para mostrarle la pantalla a alguien.

- Dirección: **`http://localhost:3003/torre.html?demo=1`** (en producción, `/torre.html?demo=1`).
- Parámetros extra: `&flota=25` (25 repartos y unas 600 paradas, para probar rendimiento),
  `&velocidad=5` (arranca a ×5), `&pared=1`, `&tema=oscuro`.
- También se llega desde el estado vacío de la pantalla real ("Ver una demostración").
- **Siempre a la vista**, en la barra de arriba, una franja ámbar: **"DEMOSTRACIÓN — datos
  simulados"**. No se puede cerrar. Así nadie la confunde con la flota real.
- La demo **no hace ningún pedido al servidor** salvo la clave del mapa (8.2). No abre socket.

### 8.2 La clave del mapa en la demo

Mapbox no dibuja nada sin token. Orden en que `torre.html` lo busca:

1. `GET /api/v1/settings/mapbox_access_token_public` en el mismo origen (anda en producción).
2. Si falla y el host es `localhost` o `127.0.0.1`: el mismo pedido a
   `https://r14trafico.com/api/v1/settings/mapbox_access_token_public` (es la clave pública que el
   sitio ya le da a cualquier navegador; no manda ningún dato).
3. Si falla: estado "Falta el token de Mapbox" (4.8). La lista, el detalle y las novedades de la
   demo funcionan igual.

(Si el segundo paso falla por CORS o porque el token está limitado a ciertos dominios, es la duda
abierta 11.4.)

### 8.3 Qué muestra

La demo arma **el mismo JSON del Doc 01 §2.2** y los mismos avisos de §2.6, y se los pasa a la
pantalla por la misma puerta que los datos reales (10.2). La pantalla no sabe que es una demo.

- Nombres claramente inventados: choferes "DEMO ALFA", "DEMO BRAVO", "DEMO CHARLIE"…; paradas
  "ESCUELA DEMO 1", "JARDIN DEMO 2"…; patentes "DEMO 01"… Ningún nombre real.
- Paradas repartidas alrededor del depósito (Burzaco, Adrogué, Longchamps, Lomas), generadas con
  un azar con semilla fija (`mulberry32`, semilla 14): **siempre sale igual**, para poder probar.
- Los celulares que andan se mueven en línea recta de una parada a la otra a unos 30 km/h, un
  punto cada 2 s con un temblor de ±4 m, se quedan 60 a 90 s en cada parada y la marcan.
- El guion dura 180 s (a ×1) y **vuelve a empezar solo**.

**Los casos** (cada uno es una unidad con un papel fijo):

| Unidad | Caso | Cómo se ve | Qué le pasa durante el guion |
|---|---|---|---|
| R3 · DEMO ALFA | **Andando**, señal excelente | Alfiler liso con flecha, se desliza, late con cada punto | A los 20 s entrega una parada: el alfiler de la parada se acuesta, "4 de 12" pasa a "5 de 12" |
| R7 · DEMO BRAVO | **Detenido en una parada** (marcó la llegada hace 6 min) | Marca con el número, cartel "en ESCUELA DEMO 9 · 6 min", pie dentro del disco de llegada. Señal buena, no gris | A los 45 s entrega y sale hacia la siguiente |
| R12 · DEMO CHARLIE | **Señal débil** (precisión 42 m, puntos cada 8 a 10 s) | Borde punteado ámbar, halo de precisión grande, 1 barrita | Sigue así todo el guion |
| R15 · DEMO DELTA | **Sin señal hace 12 min** (venía andando, app sin conexión) | Cabeza rayada gris, pie hueco, cartel "sin señal 12 min", primero en la lista | A los 70 s vuelve la señal: salta al lugar nuevo y avisa. A los 150 s la vuelve a perder |
| R9 · DEMO ECO | **GPS apagado** (marca paradas pero no manda ubicación; app conectada) | Rayada gris con `map-pin-off`, último lugar de hace 25 min | A los 100 s marca otra parada sin moverse del mapa |
| R5 · DEMO FOXTROT | **Parece estar en una parada sin marcar** | Marca `?`, cartel "¿en JARDIN DEMO 4? sin marcar" | Tiene además una no entregada, una para volver más tarde, una parada sin ubicación y el orden cambiado |
| R18 · DEMO GOLF | **Sin salir** (en el depósito, app conectada) | Dentro del alfiler del depósito; ficha en contorno; "Todavía no salió" | A los 120 s sale |
| R22 · DEMO HOTEL | **Terminó** (todas hechas, cerró 12:20) | En el grupo "Terminaron"; fuera del mapa salvo que se prenda la capa | — |
| CDI · DEMO INDIA | **Segundo viaje del día** (el primero terminado, el segundo en curso y sin fichar) | Detalle con dos viajes; aviso "No fichó la salida" | Anda normal |
| R14 · DEMO JULIET | **Hoy no mandó ubicación** (`posicion: null`) | Sin alfiler; en la lista con "Hoy no mandó ubicación"; al elegirlo se ven sus paradas | — |
| "Reparto 31" | **Celular sin viaje** | Alfiler chico punteado gris en el depósito; grupo "Celulares sin viaje" | — |
| LIBRE · DEMO KILO | **Viaje sin celular** (manual) | Solo en el grupo "Viajes sin celular" | — |

Con `&flota=25` se suman 15 unidades "andando" (R1, R2, R4, R6…) con 24 paradas cada una.

**Barra de la demo** (dentro de la barra de arriba): franja "DEMOSTRACIÓN — datos simulados" ·
botones de velocidad **×1 ×5 ×20** · **Pausa / Seguir** · **Reiniciar** · reloj simulado. A ×20 el
guion entero pasa en 9 s: sirve para ver todos los cambios de estado rápido.

Cada cuánto entrega datos (en tiempo real, no simulado): el JSON completo cada 5 s; un aviso de
posición por unidad en movimiento cada `2 s ÷ velocidad` (con un mínimo de 250 ms); y un
`stop:updated` simulado en el momento de cada marca.

---

## 9. Criterios de aceptación

Se prueban en `torre.html?demo=1` (y después con datos reales). Una persona de Tráfico que nunca
vio la pantalla tiene que poder, **sin que nadie le explique**:

| # | Tarea | Tiene que poder en | Cómo se comprueba |
|---|---|---|---|
| 1 | Decir dónde está el R3 ahora | 5 s | Lo busca ("3" + clic, o clic en la fila) y el alfiler queda encuadrado |
| 2 | Decir cuántas paradas le faltan al R3 y cuál sigue | 3 s después de elegirlo | Lee "N de 12 · faltan M" y "Sigue · …" en el detalle, y ve la parada que sigue resaltada en el mapa |
| 3 | Decir qué repartos están sin señal y hace cuánto | 3 s, sin hacer clic | Contador "Sin señal" y los primeros de la lista: R15 "Sin señal hace 12 min", R9 "GPS apagado" |
| 4 | Decir si el R7 está parado trabajando o se quedó sin señal | 5 s | Ve el alfiler a color con "en ESCUELA DEMO 9 · 6 min" y "Buena"; no está gris |
| 5 | Decir, en orden, qué paradas ya hizo el R5 y cuáles le faltan | 10 s | Números en el mapa (acostadas / paradas) y línea de tiempo |
| 6 | Encontrar una parada no entregada y de quién es | 10 s | Contador "Con aviso" → R5 → cuadrado rojo con cruz y "No entregada" |
| 7 | Decir qué tan precisa es la ubicación del R12 | 5 s | "± 42 m" en el detalle y el halo grande en el piso |
| 8 | Seguir al R3 mientras anda y después soltarlo | 2 clics / 2 teclas | "Seguir" (o `S`): el mapa lo acompaña. `Esc` o arrastrar: deja de seguir y lo avisa |
| 9 | Volver a ver toda la flota | 1 clic o 1 tecla | "Toda la flota" o `F` |
| 10 | Encontrar qué reparto tiene la parada "ESCUELA DEMO 9" | 10 s | La escribe en el buscador: aparece R7 con "Parada N: ESCUELA DEMO 9" |
| 11 | Decir quién ya terminó y quién no salió | 5 s | Contadores "Terminaron" y "Sin salir" |
| 12 | Darse cuenta de que el R3 entregó una parada | sin hacer nada | A los 20 s: aviso "R3 entregó en …", el alfiler se acuesta y el avance sube, en menos de 2 s |
| 13 | Darse cuenta de que al R15 le volvió la señal | sin hacer nada | A los 70 s: aviso, el alfiler vuelve a color y baja en la lista |
| 14 | Ver los 25 repartos de un vistazo en una tele | sin scroll | `?demo=1&flota=25&pared=1` en 1920 × 1080: las 25 fichas entran |
| 15 | Hacer las tareas 1, 2 y 3 desde un celular | mismos tiempos | Ventana de 375 × 812 |

Y estas comprobaciones, que no dependen de la persona:

- **A. Cero líneas.** En ningún estado hay una línea en el mapa. Control:
  `mapa.getStyle().layers.filter(l => l.id.indexOf('r14t-') === 0 && l.type !== 'circle').length === 0`.
- **B. Tope de marcadores.** Con `&flota=25` y un reparto elegido:
  `document.querySelectorAll('.r14t .mapboxgl-marker').length <= 90`.
- **C. Entra en la ventana.** En 1440 × 900 y en 1366 × 768 la página no tiene scroll vertical.
- **D. Parado no es gris.** R7 (detenido 6 min en una parada) nunca muestra la cabeza rayada.
- **E. El número no se pierde.** Toda parada resuelta sigue mostrando su número.
- **F. Tema oscuro.** Con `&tema=oscuro` el mapa es de noche y todo texto se lee.
- **G. Menos movimiento.** Con `prefers-reduced-motion` no hay deslizados, latidos ni vuelos de
  cámara, y todo sigue funcionando.
- **H. Sin mapa.** Sin token, la lista, el detalle y las novedades funcionan y el área del mapa
  dice por qué no hay mapa.
- **I. No rompe lo demás.** `plan.html` sigue definiendo `getMapboxToken` y `ensureMapboxLoaded`;
  HDR, clientes y el buscador de direcciones abren su mapa como siempre.
- **J. Diagnóstico.** `R14Torre.__diagnostico()` devuelve
  `{ version, fuente, elegido, siguiendo, unidades, marcadores, capas, estilo }` (lo usa quien pruebe).

---

## 10. Notas para quien lo construya

### 10.1 Archivos

| Archivo | Qué es |
|---|---|
| `server/public/js/r14-torre.js` | El módulo. Una función que se llama sola (como `r14-asistente.js`), con el guardia `if (window.R14Torre && window.R14Torre.__version) return;`. Expone `window.R14Torre = { abrir, cerrar, __diagnostico, __version: 1 }` |
| `server/public/css/r14-torre.css` | Todo el estilo, con prefijo `.r14t` |
| `server/public/js/r14-torre-demo.js` | `window.R14TorreDemo = { crearFuente(opciones) }` (sección 8). Solo lo carga `torre.html` |
| `server/public/torre.html` | La página suelta (2.8) |
| `server/public/planificacion.html` | Solo los toques de 10.3 |

### 10.2 La puerta de los datos

La pantalla no sabe de dónde vienen los datos. Recibe una **fuente** con esta forma:

```js
fuente.iniciar({
    alDatos(respuesta),      // el JSON completo de GET /api/v1/torre/en-vivo (Doc 01 §2.2)
    alPosicion(aviso),       // un torre:posicion (Doc 01 §2.6)
    alApp(aviso),            // un torre:app
    alParada(stop),          // el .stop de un stop:updated
    alConexion(estado, info) // 'ok' | 'reconectando' | 'sin_conexion' | 'sin_sesion' | 'sin_permiso' | 'error'
});
fuente.pedirYa(esperaMs);    // pide en-vivo?fresco=1 juntando los pedidos que caigan en esa espera
fuente.detener();
```

- `R14Torre.abrir({ raiz, fuente, pared })`. Sin `fuente`, usa la real. Sin `raiz`, usa
  `document.getElementById('torre-root')`.
- **Fuente real:** pide con `fetch` y las cabeceras de la página (igual que `cabeceras()` del
  Asistente, `r14-asistente.js:101-113`: `getActorHeaders()` si existe y, si no,
  `Authorization: 'Bearer ' + localStorage['r14.authToken']`). El origen sale de
  `getServerOrigin()` si existe; si no, `window.location.origin`. **Socket:** usa el de la página
  si existe (`typeof _socket !== 'undefined' && _socket`; es una variable de script clásico,
  `plan.html:3944`, se ve por nombre); si no, abre uno propio con
  `io(origen, { transports: ['websocket', 'polling'] })`. Sus manejadores se registran con
  funciones con nombre y se sacan con `socket.off(evento, funcion)` en `cerrar()` (la página llama
  a `_socket.removeAllListeners()` una sola vez, al crearlo: no afecta).
- La pantalla guarda al lado de cada unidad, con guion bajo, lo que es solo suyo: `_ci` (índice de
  color), `_corto` (nombre corto), `_t0` (`performance.now()` del último dato de posición),
  `_dib` (`{ lng, lat }` donde está dibujada), `_avisos`, `_visible`.
- **Edad en vivo:** `edad(u) = u.posicion.edadSeg + (performance.now() − u._t0) / 1000`. Nunca se
  resta contra `Date.now()`.

### 10.3 Los toques en `planificacion.html` (todo lo viejo queda dormido, nada se borra)

1. En `<head>`: `<link rel="stylesheet" href="/css/r14-torre.css?v=…">` después de la línea 41 y
   `<script src="/js/r14-torre.js?v=…" defer></script>` después de la línea 46.
2. En `#view-control` (`plan.html:2888`): se envuelven las tres tarjetas actuales en
   `<div id="control-viejo" class="hidden space-y-8"> … </div>` y antes se agrega
   `<div id="torre-root" class="min-w-0"></div>`. A `#view-control` se le quita `space-y-8`.
3. Una constante nueva junto a las variables de la Torre (`plan.html:4557`):
   `const R14_TORRE_NUEVA = true;`. Es el interruptor: en `false` vuelve la Torre anterior (se
   muestra `#control-viejo`, se oculta `#torre-root`). No depende de que el módulo ya haya cargado.
4. En `showSection` (`plan.html:5713-5724`): si `id === 'control'` y `R14_TORRE_NUEVA` →
   agregar `torre-main` a `#main-view` y abrir el módulo; al ir a otra vista → quitar la clase y
   `window.R14Torre && window.R14Torre.cerrar()`. Como el script va con `defer`, abrir igual que
   el Asistente (`plan.html:5761-5764`): `if (window.R14Torre) R14Torre.abrir(); else
   document.addEventListener('DOMContentLoaded', …, { once: true })`, y en ese segundo caso abrir
   solo si `#view-control` sigue a la vista.
5. **Que lo viejo no corra debajo.** Varias funciones viejas arrancan solas cuando
   `#view-control` está a la vista (Doc 01 §4, tabla "No romper"). A cada una se le agrega una
   sola línea al principio, `if (R14_TORRE_NUEVA) return;` — en `onLiveLocationUpdate`
   (`plan.html:4053`), `initControlMap` (`8839`), `loadControlLiveData` (`9963`), `startControlAutoRefresh` (`10143`, la
   llama el envoltorio de `showSection`, `plan.html:23878-23884`), `loadAllActiveRoutesPanel`
   (`10239`), `startAllActiveRoutesPolling` (`10319`), `loadControlTrailAllActive` (`10408`) y
   `loadControlTrailAndSummary` (`10484`). Con eso la Torre vieja no crea su mapa
   (cada mapa creado es una carga que Mapbox cuenta), deja de pedir
   `/fleet/locations`, `/control/snap-to-roads` y `/control/active-routes`, y deja de gastar
   cuota de Mapbox.
6. `plan.css`: la regla `#main-view.torre-main { padding: 12px !important; }` (al lado de
   `compact-main`, `plan.css:196-201`).

**No se toca:** `getMapboxToken`, `ensureMapboxLoaded`, `MAPBOX_STYLE` (los usan HDR, clientes y
el buscador de direcciones), las listas de permisos, el título de la vista, ni ningún endpoint
viejo. El código de la Torre vieja (`plan.html:8770-10583`) se borra en una limpieza aparte,
cuando juanma diga (duda 11.1); qué partes de ese bloque usan otras pantallas y no se pueden
borrar está en el Doc 01 §4.

### 10.4 Funciones puras de la pantalla (se prueban sin navegador)

```js
const COLORES = ['#2563eb', '#164e63', '#c026d3', '#1e3a8a', '#7c3aed', '#0369a1', '#4c1d95', '#0f172a'];

function indiceDeColor(reparto) {
    const s = String(reparto || '');
    const m = /(\d+)/.exec(s);
    if (m) return Number(m[1]) % 8;
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 9973;
    return h % 8;
}

function nombreCorto(reparto) {
    const s = String(reparto || '').trim().toUpperCase();
    let m = /^R\s*0*(\d{1,3})$/.exec(s);              // "R6", "R 06"
    if (m) return 'R' + m[1];
    m = /#\s*(\d+)\s*$/.exec(s);                      // "Ruta #9123"
    if (m) return '#' + m[1].slice(-4);
    return s.split(/\s+/)[0].slice(0, 5) || '?';      // "CDI", "LIBRE"
}

function hace(seg) {                                   // "ahora", "hace 12 s", "hace 12 min", "hace 2 h 05 min"
    const s = Math.max(0, Math.floor(seg));
    if (s < 5) return 'ahora';
    if (s < 60) return 'hace ' + s + ' s';
    if (s < 3600) return 'hace ' + Math.floor(s / 60) + ' min';
    const m = Math.floor((s % 3600) / 60);
    return 'hace ' + Math.floor(s / 3600) + ' h ' + (m < 10 ? '0' : '') + m + ' min';
}

/** La frase y el tono que se muestran. Gana la primera que se cumple. */
function estadoVisible(u, edadSenalSeg, minDetenido) {
    const s = u.senal || {}, sit = u.situacion || {};
    const cuanto = (edadSenalSeg == null) ? '' : ' ' + hace(edadSenalSeg);
    if (u.estado === 'terminado')   return { codigo: 'termino',     tono: 'neutro', texto: sit.texto || 'Terminó' };
    if (s.nivel === 'sin_senal') {
        if (!u.posicion)            return { codigo: 'nunca',       tono: 'mal',    texto: 'Hoy no mandó ubicación' };
        if (s.causa === 'sin_gps')  return { codigo: 'gps_apagado', tono: 'mal',    texto: 'GPS apagado' + cuanto };
        return                             { codigo: 'sin_senal',   tono: 'mal',    texto: 'Sin señal' + cuanto };
    }
    if (u.estado === 'sin_iniciar') return { codigo: 'sin_salir',   tono: 'neutro', texto: 'Todavía no salió' };
    if (!u.posicion)                return { codigo: 'nunca',       tono: 'mal',    texto: 'Hoy no mandó ubicación' };
    if (sit.codigo === 'en_parada')            return { codigo: 'en_parada',     tono: 'ok',     texto: sit.texto };
    if (sit.codigo === 'en_parada_sin_marcar') return { codigo: 'parece_parada', tono: 'aviso',  texto: sit.texto };
    if (sit.codigo === 'en_deposito')          return { codigo: 'en_deposito',   tono: 'neutro', texto: sit.texto };
    if (sit.codigo === 'detenido')             return { codigo: 'detenido',      tono: minDetenido >= 10 ? 'aviso' : 'neutro', texto: sit.texto };
    const anda = u.movimiento && u.movimiento.estado === 'en_movimiento';
    return { codigo: anda ? 'andando' : 'quieto', tono: 'ok', texto: sit.texto || 'En camino' };
}
```

"Señal débil" no es un estado aparte: es `u.senal.nivel === 'debil'` y se **suma** al que salga
(borde punteado en el alfiler, aviso 4 en la fila).

Otras, con la misma idea: `avisosDe(u)` (tabla 4.4), `ordenar(unidades, criterio)` (tabla 4.3),
`coincide(u, texto)` (búsqueda), `paradaEnFoco(viaje)` (`actualId` o, si no hay, `siguienteId`),
`agruparCercanas(paradas, 15)` (3.9), `hechosEntre(antes, ahora)` (tabla 4.7).

### 10.5 Cosas fáciles de hacer mal

- Animar `.r14t-cel` o `.mapboxgl-popup` en vez del hijo: el marcador sale volando.
- Volver a crear los marcadores en cada refresco: parpadean y se pierde el deslizado.
- Olvidarse de volver a agregar fuentes y capas después de un `style.load`.
- Poner `slot` con el estilo de respaldo.
- Usar `Date.now()` para "hace X s".
- Dejar un `setInterval` o el `requestAnimationFrame` corriendo al salir de la vista: `cerrar()`
  frena todo, saca los manejadores del socket, manda `torre:mirar false` y suelta el `wakeLock`.
  **El mapa no se destruye al cerrar** (se reusa al volver, con `mapa.resize()`): cada mapa creado
  es una carga que Mapbox cuenta.
- Dejar texto de 10 px o menos (hoy la pantalla vieja tiene varios).

---

## 11. Dudas abiertas

1. **La Torre anterior:** el diseño la deja dormida (no se ve, no pide nada) y no la borra.
   ¿Se borra el código viejo de una, o se espera un par de semanas de uso de la nueva?
2. **"Atraso":** hoy las paradas no tienen horario planificado. El orden "Por atraso" significa
   "más tiempo sin novedad". Un atraso de verdad (contra un horario) necesita que cada parada
   tenga su hora prevista: es otro trabajo.
3. **Unidad = celular** (decisión del Doc 01): si un reparto lo hacen dos choferes con dos cuentas,
   salen dos alfileres con el mismo nombre. El diseño lo soporta (el chofer va en el cartel), pero
   conviene confirmarlo con un día real.
4. **Clave de Mapbox en la demo local:** si el token público está limitado por dominio, o el
   servidor no deja leerlo desde `localhost:3003` (CORS), la demo local queda sin mapa (la lista
   sí anda). Solución sin tocar claves: que juanma agregue `http://localhost:3003` a los dominios
   permitidos del token en su cuenta de Mapbox. No se verificó: hay que probarlo al construir.
5. **Mapbox Standard pesa más** que el estilo de hoy (`streets-v12`). En una PC vieja puede ir
   lento: están el botón 2D, el interruptor de edificios y el estilo de respaldo. Si igual va
   lento en las PC de Tráfico, se cambia el estilo por defecto a `light-v11` (una constante).
6. **Sonido** al perder señal un reparto, sobre todo en modo pared: no está. ¿Lo querés?
7. **Qué se ve por defecto:** los que terminaron no están en el mapa (sí en la lista); los
   celulares sin viaje sí están, en gris; las cuentas de prueba, ocultas. Se cambia con un
   interruptor y queda guardado en cada navegador. ¿Está bien así?
8. **La tele:** `torre.html` necesita que en ese navegador alguien haya iniciado sesión una vez en
   el sistema. No tiene acceso sin sesión (el Doc 01 hace que los datos pidan sesión).
9. **Batería del celular:** no existe el dato. Aparece recién con una versión nueva de la app
   (Doc 01 §3b, B8). El diseño ya le tiene el lugar.
10. **Colores por reparto o por unidad de negocio:** se eligió por número de reparto, porque
    separa a los vecinos de zona. Con 8 unidades de negocio también se podría pintar por unidad
    (todos los de SAE BROWN del mismo color). Es cambiar una función (`indiceDeColor`).
11. **Umbrales** (20 s, 90 s, 10 min detenido, 150 m de llegada, 50 m de precisión): salen del
    Doc 01 y son un punto de partida; se ajustan mirando dos o tres días reales.
