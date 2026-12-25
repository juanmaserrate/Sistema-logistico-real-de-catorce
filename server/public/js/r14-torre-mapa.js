/* ============================================================================
 * R14 — TORRE DE CONTROL 3D: EL MAPA
 * ============================================================================
 * Paquete C del plan (docs/torre-3d/PLAN.md 6, 7.2 y 9.C; Doc 02 §3).
 * Expone window.R14TorreMapa = { __version, montar(elMapa, T) }.
 *
 * Reglas que no se negocian:
 *  - SOLO PUNTOS. 4 fuentes GeoJSON y 5 capas propias, todas de tipo circle.
 *    El celular y las paradas del reparto elegido son marcadores HTML.
 *  - Nunca se anima el elemento de un marcador ni de un popup de Mapbox:
 *    se anima su hijo (-caja). Las camaras no piden ser obligatorias: con
 *    "menos movimiento" saltan.
 *  - Tope: 90 marcadores HTML.
 *  - No lee ni escribe localStorage (usa T.estado y T.fijar...). No escribe la
 *    clave del mapa en ningun lado. No llama a servicios de Mapbox fuera del
 *    mapa mismo.
 *  - Al cargarse no toca document.
 * ========================================================================= */
(function () {
    'use strict';

    const G = (typeof window !== 'undefined') ? window : globalThis;
    if (G.R14TorreMapa && G.R14TorreMapa.__version) return;

    // ─────────────────────────────── Constantes ───────────────────────────────

    const ESTILO_STANDARD = 'mapbox://styles/mapbox/standard';
    const ESTILO_CLARO = 'mapbox://styles/mapbox/light-v11';
    const ESTILO_OSCURO = 'mapbox://styles/mapbox/dark-v11';
    const DEPOSITO_DEF = { lat: -34.8353338, lng: -58.4233261 };
    const LIMITES = [[-59.60, -35.60], [-57.40, -34.00]];
    const RESPALDO_MS = 12000;
    const TOPE_MARCADORES = 90;
    const MAX_PARADAS_ALFILER = 60;
    const URL_CLAVE = '/api/v1/settings/mapbox_access_token_public';
    const URL_CLAVE_PROD = 'https://r14trafico.com/api/v1/settings/mapbox_access_token_public';

    /** Doc 02 §3.2. */
    const CAM = {
        abrir:   { pitch: 55, maxZoom: 14, padding: { top: 96, right: 150, bottom: 64, left: 120 } },
        flota:   { pitch: 55, maxZoom: 14, duration: 600 },
        reparto: { pitch: 60, maxZoom: 16.5, duration: 700, zoomMinimo: 13.8, proximas: 3 },
        centrar: { zoom: 16.5, pitch: 60, duration: 500 },
        seguir:  { zoom: 16.8, pitch: 62, duration: 500 },
        parada:  { maxZoom: 16.5, duration: 500 },
        vista3d: { pitch: 55, duration: 400 },
    };

    const COLORES = ['#2563eb', '#164e63', '#c026d3', '#1e3a8a', '#7c3aed', '#0369a1', '#4c1d95', '#0f172a'];

    /** De metros a pixeles en el piso (Doc 02 §3.7): a zoom 22 un metro son 65,26 px a -34,8. */
    function radioEnMetros(campo) {
        return ['interpolate', ['exponential', 2], ['zoom'], 0, 0, 22, ['*', ['get', campo], 65.26]];
    }
    const COLOR_DE_REPARTO = ['match', ['get', 'ci'],
        0, COLORES[0], 1, COLORES[1], 2, COLORES[2], 3, COLORES[3],
        4, COLORES[4], 5, COLORES[5], 6, COLORES[6], 7, COLORES[7], '#64748b'];

    const TEXTO_PARADA = {
        pendiente: 'Pendiente', en_parada: 'Está acá', entregada: 'Entregada',
        no_entregada: 'No entregada', pospuesta: 'Vuelve más tarde',
    };

    // ─────────────────────────────── Utilidades ───────────────────────────────

    function num(v, def) { const n = Number(v); return (v === null || v === undefined || v === '' || !isFinite(n)) ? def : n; }
    function ms(iso) { if (iso == null || iso === '') return NaN; if (typeof iso === 'number') return iso; const t = Date.parse(iso); return isFinite(t) ? t : NaN; }
    function arr(v) { return Array.isArray(v) ? v : []; }
    function conPos(p) { return !!p && isFinite(num(p.lat, NaN)) && isFinite(num(p.lng, NaN)); }
    function perf() { try { return G.performance.now(); } catch (_) { return 0; } }

    function crear(tag, clase, texto) {
        const n = G.document.createElement(tag);
        if (clase) n.className = clase;
        if (texto != null) n.textContent = texto;
        return n;
    }
    function ponerTexto(el, t) { const s = t == null ? '' : String(t); if (el.textContent !== s) el.textContent = s; }
    function ponerAttr(el, a, v) {
        if (v == null || v === false) { if (el.hasAttribute(a)) el.removeAttribute(a); return; }
        const s = String(v);
        if (el.getAttribute(a) !== s) el.setAttribute(a, s);
    }
    function ponerClase(el, c, si) { if (!!si !== el.classList.contains(c)) el.classList.toggle(c, !!si); }
    function ponerVar(el, v, valor) { const s = String(valor); if (el.style.getPropertyValue(v) !== s) el.style.setProperty(v, s); }
    function oculto(el, si) { if (el.hidden !== !!si) el.hidden = !!si; }

    function puras() { return (G.R14Torre && G.R14Torre.puras) || {}; }
    function viajeActual(u) {
        const f = puras().viajeActualDe;
        if (typeof f === 'function') return f(u);
        const vs = arr(u && u.viajes);
        return vs.find(v => v.routeId === u.viajeActual) || vs.find(v => v.estado === 'en_curso') || vs[0] || null;
    }
    function distancia(a, b) {
        const f = puras().distanciaM;
        if (typeof f === 'function') return f(a, b);
        const R = 6371000, rad = Math.PI / 180;
        const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
        const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(s));
    }
    function tiempoTexto(etaMin) {
        const n = Math.round(num(etaMin, NaN));
        if (!isFinite(n)) return '';
        return n <= 1 ? '1 min' : 'unos ' + n + ' min';
    }
    function plural(n, uno, varios) { return n + ' ' + (n === 1 ? uno : varios); }

    // ─────────────────────────────── montar ───────────────────────────────

    function montar(elMapa, T) {
        if (!elMapa || !T) return { desmontar() {}, ajustar() {}, diagnostico() { return null; } };

        const V = {
            vivo: true,
            mapa: null, lienzo: null,
            estilo: 'cargando',          // 'cargando' | 'standard' | 'respaldo' | 'sin_token' | 'sin_webgl'
            esStandard: false,
            estiloListo: false,          // hay estilo cargado (fuentes y capas puestas)
            cargoAlguna: false,          // hubo un style.load alguna vez
            timerRespaldo: null,
            avisoRespaldo: false,
            cels: new Map(),             // clave -> marcador de celular
            pars: new Map(),             // id -> marcador de parada
            dep: null,                   // marcador del deposito
            paradasComoPunto: [],        // ids de paradas del elegido que van como punto (tope)
            raf: null,                   // el unico cuadro de deslizado
            rafVars: null,               // cuadro de las variables --r14t-3d / --r14t-cos / --r14t-giro
            timerTeclado: null,
            encuadroInicial: false,
            tics: 0,
            desuscribir: [],
            cartel: null, cargando: null,
            popParada: null, popParadaId: null,
            popTip: null, tipClave: null,
            popDep: null,
            menuCapas: null, ctrlCapas: null, botonVista: null,
            ley: null, leyPanel: null, leyBoton: null,
            hoverParadas: false,
        };

        const E = () => T.estado;
        const menosMov = () => !!(E() && E().menosMovimiento);

        // ---- carteles dentro del area del mapa ----

        function quitarCartel() { if (V.cartel && V.cartel.parentNode) V.cartel.parentNode.removeChild(V.cartel); V.cartel = null; }
        function mostrarCartel(titulo, texto, conReintentar) {
            quitarCartel();
            const c = crear('div', 'r14t-mapa-cartel');
            c.setAttribute('role', 'status');
            const caja = crear('div', 'r14t-mapa-cartel-caja');
            caja.appendChild(crear('p', 'r14t-mapa-cartel-titulo', titulo));
            caja.appendChild(crear('p', 'r14t-mapa-cartel-texto', texto));
            if (conReintentar) {
                const b = crear('button', 'r14t-mapa-boton', 'Reintentar');
                b.type = 'button';
                b.addEventListener('click', () => { quitarCartel(); iniciar(); });
                caja.appendChild(b);
            }
            c.appendChild(caja);
            elMapa.appendChild(c);
            V.cartel = c;
            mostrarCargando(false);
        }
        function mostrarCargando(si, texto) {
            if (si && !V.cargando) {
                V.cargando = crear('div', 'r14t-mapa-cargando', texto || 'Cargando la flota…');
                elMapa.appendChild(V.cargando);
            } else if (si && texto && V.cargando.textContent !== texto) {
                V.cargando.textContent = texto;
            } else if (!si && V.cargando) {
                if (V.cargando.parentNode) V.cargando.parentNode.removeChild(V.cargando);
                V.cargando = null;
            }
        }
        /** Sin datos: "Cargando la flota…". Con datos y el mapa todavia sin dibujar: "Cargando el mapa…"
         *  (antes quedaba gris unos segundos sin decir nada). Con cartel o mapa listo: nada. */
        function refrescarCargando() {
            const conDatos = !!(E() && E().respuesta);
            const mapaPendiente = !V.cartel && !V.estiloListo && V.estilo !== 'sin_token' && V.estilo !== 'sin_webgl';
            if (!conDatos) mostrarCargando(true, 'Cargando la flota…');
            else if (mapaPendiente) mostrarCargando(true, 'Cargando el mapa…');
            else mostrarCargando(false);
        }

        // ---- la clave del mapa (7.2): nunca se escribe ni se muestra ----

        function leerClave(res) {
            if (!res || !res.ok) return null;
            return res.json().then(d => (typeof d === 'string' && d.trim()) ? d.trim() : null).catch(() => null);
        }
        function buscarClave() {
            const pasos = [];
            pasos.push(() => {
                if (typeof G.getMapboxToken !== 'function') return null;
                try { return Promise.resolve(G.getMapboxToken()).catch(() => null); } catch (_) { return null; }
            });
            pasos.push(() => {
                if (typeof G.fetch !== 'function') return null;
                let origen = '';
                try { origen = (typeof G.getServerOrigin === 'function' && G.getServerOrigin()) || G.location.origin; } catch (_) { origen = ''; }
                return G.fetch(origen + URL_CLAVE, { cache: 'no-store' }).then(leerClave).catch(() => null);
            });
            pasos.push(() => {
                const host = (G.location && G.location.hostname) || '';
                if (!(E() && E().demo) || (host !== 'localhost' && host !== '127.0.0.1')) return null;
                if (typeof G.fetch !== 'function') return null;
                return G.fetch(URL_CLAVE_PROD, { credentials: 'omit', cache: 'no-store' }).then(leerClave).catch(() => null);
            });
            let i = 0;
            const siguiente = () => {
                if (i >= pasos.length) return Promise.resolve(null);
                const r = pasos[i++]();
                return Promise.resolve(r).then(c => (typeof c === 'string' && c.trim()) ? c.trim() : siguiente());
            };
            return siguiente().catch(() => null);
        }

        function libreria() {
            if (typeof G.mapboxgl !== 'undefined' && G.mapboxgl && G.mapboxgl.Map) return Promise.resolve(G.mapboxgl);
            if (typeof G.ensureMapboxLoaded === 'function') {
                try {
                    return Promise.resolve(G.ensureMapboxLoaded()).then(() => (G.mapboxgl && G.mapboxgl.Map) ? G.mapboxgl : null).catch(() => null);
                } catch (_) { return Promise.resolve(null); }
            }
            return Promise.resolve(null);
        }

        function iniciar() {
            if (!V.vivo || V.mapa) return;
            if (G.R14_TORRE_SIN_MAPA) {
                V.estilo = 'sin_token';
                mostrarCartel('No se pudo cargar el mapa', 'El mapa está apagado en esta página. La lista de repartos funciona igual.', false);
                return;
            }
            V.estilo = 'cargando';
            refrescarCargando();
            libreria().then(gl => {
                if (!V.vivo || V.mapa) return null;
                if (!gl) {
                    V.estilo = 'sin_token';
                    mostrarCartel('No se pudo cargar el mapa', 'No se pudo bajar el programa del mapa. La lista de repartos funciona igual.', true);
                    return null;
                }
                let soporta = true;
                try { soporta = typeof gl.supported === 'function' ? !!gl.supported() : true; } catch (_) { soporta = false; }
                if (!soporta) {
                    V.estilo = 'sin_webgl';
                    mostrarCartel('Este navegador no puede mostrar el mapa 3D', 'Probá con Chrome o Edge actualizados. La lista de repartos funciona igual.', false);
                    return null;
                }
                return buscarClave().then(clave => {
                    if (!V.vivo || V.mapa) return;
                    if (!clave) {
                        V.estilo = 'sin_token';
                        mostrarCartel('No se pudo cargar el mapa', 'Falta la clave de Mapbox. La lista de repartos funciona igual.', true);
                        return;
                    }
                    crearMapa(gl, clave);
                });
            }).catch(e => {
                console.error('[R14TorreMapa] no se pudo iniciar el mapa', e && e.message);
                if (V.vivo && !V.mapa) { V.estilo = 'sin_token'; mostrarCartel('No se pudo cargar el mapa', 'Falta la clave de Mapbox. La lista de repartos funciona igual.', true); }
            });
        }

        // ─────────────────────────────── el mapa ───────────────────────────────

        function crearMapa(gl, clave) {
            quitarCartel();
            const e = E();
            const dep = (e && e.deposito && conPos(e.deposito)) ? e.deposito : DEPOSITO_DEF;
            V.lienzo = crear('div', 'r14t-mapa-lienzo');
            elMapa.insertBefore(V.lienzo, elMapa.firstChild);
            let mapa;
            try {
                mapa = new gl.Map({
                    container: V.lienzo,
                    accessToken: clave,
                    style: ESTILO_STANDARD,
                    center: [dep.lng, dep.lat],
                    zoom: 11.3, pitch: (e && e.vista3d === false) ? 0 : 55, bearing: 0,
                    minZoom: 8.5, maxZoom: 19, maxPitch: 70,
                    maxBounds: LIMITES,
                    projection: 'mercator',
                    antialias: false,
                    attributionControl: false,
                });
            } catch (err) {
                console.error('[R14TorreMapa] el mapa no se pudo crear', err && err.message);
                if (V.lienzo && V.lienzo.parentNode) V.lienzo.parentNode.removeChild(V.lienzo);
                V.lienzo = null;
                V.estilo = 'sin_webgl';
                mostrarCartel('Este navegador no puede mostrar el mapa 3D', 'Probá con Chrome o Edge actualizados. La lista de repartos funciona igual.', false);
                return;
            }
            V.mapa = mapa;
            V.estilo = 'standard';
            V.esStandard = true;

            // Con una escucha de 'error', Mapbox no escribe el error (que puede traer la direccion con la clave).
            mapa.on('error', alError);
            mapa.on('style.load', alEstilo);
            mapa.on('pitch', programarVars);
            mapa.on('rotate', programarVars);
            mapa.on('moveend', ordenarZ);
            mapa.on('dragstart', ev => {
                const es = E();
                if (ev && ev.originalEvent && es && es.siguiendo) T.seguir(false, 'arrastre');
            });
            mapa.on('click', alClicMapa);
            mapa.on('mousemove', alMouseMapa);
            mapa.on('mouseout', () => { if (V.hoverParadas) quitarTip(); });

            agregarControles(gl);
            programarVars();
            // 12 s a la vista sin cargar: mapa simple. Con la pestaña oculta el mapa no avanza: se vuelve a esperar.
            const esperar = () => {
                V.timerRespaldo = setTimeout(() => {
                    V.timerRespaldo = null;
                    if (V.cargoAlguna || !V.mapa) return;
                    if (G.document && G.document.hidden) { esperar(); return; }
                    pasarARespaldo();
                }, RESPALDO_MS);
            };
            esperar();

            sincronizarTodo();
            encuadreInicial();
        }

        function alError(ev) {
            if (!V.vivo || !V.mapa) return;
            if (!V.cargoAlguna) {
                if (V.estilo === 'standard') { pasarARespaldo(); return; }
                if (V.estilo === 'respaldo') {
                    V.estilo = 'sin_token';
                    mostrarCartel('No se pudo cargar el mapa', 'Falta la clave de Mapbox. La lista de repartos funciona igual.', true);
                    desarmarMapa();
                }
                return;
            }
            // despues de cargar: teselas o letras que fallan; no se escribe la direccion
            const m = ev && ev.error && ev.error.status;
            if (m) console.warn('[R14TorreMapa] el mapa no pudo bajar algo (' + m + ')');
        }

        function pasarARespaldo() {
            if (!V.mapa || V.estilo === 'respaldo') return;
            clearTimeout(V.timerRespaldo); V.timerRespaldo = null;
            V.estilo = 'respaldo';
            V.esStandard = false;
            V.estiloListo = false;
            try { V.mapa.setStyle((E() && E().oscuro) ? ESTILO_OSCURO : ESTILO_CLARO, { diff: false }); } catch (_) { /* nada */ }
            if (!V.avisoRespaldo) { V.avisoRespaldo = true; T.avisar({ tono: 'neutro', texto: 'Se cargó el mapa simple (sin edificios 3D).' }); }
        }

        function alEstilo() {
            if (!V.vivo || !V.mapa) return;
            V.cargoAlguna = true;
            clearTimeout(V.timerRespaldo); V.timerRespaldo = null;
            if (V.esStandard) configurarStandard();
            agregarCapas();
            V.estiloListo = true;
            refrescarCargando();
            actualizarFuentes();
            aplicarFiltros();
        }

        function configurarStandard() {
            const e = E() || {};
            const capas = e.capas || {};
            const poner = (k, v) => { try { V.mapa.setConfigProperty('basemap', k, v); } catch (_) { /* nada */ } };
            poner('lightPreset', e.oscuro ? 'night' : 'day');
            poner('theme', 'faded');
            poner('show3dObjects', capas.edificios !== false);
            poner('showPointOfInterestLabels', false);
            poner('showTransitLabels', false);
            poner('showPlaceLabels', true);
            poner('showRoadLabels', true);
        }

        /** 4 fuentes y 5 capas, todas circle (Doc 02 §3.7). Se puede llamar dos veces. */
        function agregarCapas() {
            const m = V.mapa;
            const vacio = { type: 'FeatureCollection', features: [] };
            for (const id of ['r14t-f-llegada', 'r14t-f-piso', 'r14t-f-paradas', 'r14t-f-rastro']) {
                if (!m.getSource(id)) m.addSource(id, { type: 'geojson', data: vacio });
            }
            const base = { 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'map', 'circle-emissive-strength': 1 };
            const slot = V.esStandard ? { slot: 'middle' } : {};
            const capas = (E() && E().capas) || {};
            if (!m.getLayer('r14t-llegada')) m.addLayer(Object.assign({
                id: 'r14t-llegada', type: 'circle', source: 'r14t-f-llegada',
                paint: Object.assign({
                    'circle-radius': radioEnMetros('r'),
                    'circle-color': COLOR_DE_REPARTO,
                    'circle-opacity': 0.10,
                    'circle-stroke-color': COLOR_DE_REPARTO,
                    'circle-stroke-width': 1.5,
                    'circle-stroke-opacity': 0.35,
                }, base),
            }, slot));
            const colorPrecision = ['case', ['==', ['get', 'debil'], 1], '#b45309', COLOR_DE_REPARTO];
            if (!m.getLayer('r14t-precision')) m.addLayer(Object.assign({
                id: 'r14t-precision', type: 'circle', source: 'r14t-f-piso',
                filter: ['all', ['==', ['get', 'ver'], 1], ['has', 'acc']],
                layout: { visibility: capas.precision === false ? 'none' : 'visible' },
                paint: Object.assign({
                    'circle-radius': radioEnMetros('acc'),
                    'circle-color': colorPrecision,
                    'circle-opacity': ['case', ['==', ['get', 'sel'], 1], 0.22, 0.12],
                    'circle-stroke-width': 1,
                    'circle-stroke-color': colorPrecision,
                    'circle-stroke-opacity': 0.45,
                }, base),
            }, slot));
            if (!m.getLayer('r14t-sombra')) m.addLayer(Object.assign({
                id: 'r14t-sombra', type: 'circle', source: 'r14t-f-piso',
                paint: Object.assign({
                    'circle-radius': 7,
                    'circle-color': '#0f172a',
                    'circle-opacity': 0.25,
                    'circle-blur': 0.6,
                }, base),
            }, slot));
            const opRastro = ['interpolate', ['linear'], ['get', 'edad'], 0, 0.8, 360, 0.08];
            if (!m.getLayer('r14t-rastro')) m.addLayer({
                id: 'r14t-rastro', type: 'circle', source: 'r14t-f-rastro',
                layout: { visibility: capas.rastro === false ? 'none' : 'visible' },
                paint: Object.assign({
                    'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 2.5, 16, 4],
                    'circle-color': COLOR_DE_REPARTO,
                    'circle-opacity': opRastro,
                    'circle-stroke-width': 1,
                    'circle-stroke-color': '#ffffff',
                    'circle-stroke-opacity': opRastro,
                }, base),
            });
            if (!m.getLayer('r14t-paradas')) m.addLayer({
                id: 'r14t-paradas', type: 'circle', source: 'r14t-f-paradas',
                filter: ['==', ['get', 'clave'], ''],
                paint: Object.assign({
                    'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 14, 5, 17, 8],
                    'circle-color': ['match', ['get', 'est'], 'entregada', '#64748b', 'no_entregada', '#be123c', '#ffffff'],
                    'circle-stroke-color': ['match', ['get', 'est'], 'entregada', '#ffffff', 'no_entregada', '#ffffff', 'pospuesta', '#b45309', COLOR_DE_REPARTO],
                    'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 2],
                    'circle-opacity': 0.9,
                    'circle-stroke-opacity': 0.9,
                }, base),
            });
        }

        function fuente(id) { return (V.mapa && V.estiloListo) ? V.mapa.getSource(id) : null; }
        function punto(lng, lat, props) { return { type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: props }; }
        function coleccion(fs) { return { type: 'FeatureCollection', features: fs }; }

        /** El nivel que decide el nucleo (la escala nueva, si el servidor la manda). */
        function nivelDe(u) { return u._nivel || (u.senal && u.senal.nivel) || 'no_aplica'; }

        function datosPiso() {
            const e = E();
            const fs = [];
            if (!e) return coleccion(fs);
            for (const [clave, m] of V.cels) {
                const u = T.unidad(clave);
                if (!u || !m.dib) continue;
                const s = u.senal || {};
                const acc = num(s.precisionM, num(u.posicion && u.posicion.precisionM, NaN));
                const props = {
                    clave, ci: num(u._ci, 0),
                    debil: nivelDe(u) === 'debil' ? 1 : 0,
                    sel: clave === e.elegido ? 1 : 0,
                    ver: (nivelDe(u) === 'sin_senal' || u._sinViaje) ? 0 : 1,
                };
                if (isFinite(acc) && acc > 0) props.acc = acc;
                fs.push(punto(m.dib.lng, m.dib.lat, props));
            }
            return coleccion(fs);
        }
        function actualizarPiso() { const f = fuente('r14t-f-piso'); if (f) f.setData(datosPiso()); }

        function datosParadas() {
            const e = E();
            const fs = [];
            if (!e) return coleccion(fs);
            for (const u of e.unidades) {
                if (u._oculta) continue;
                for (const v of arr(u.viajes)) {
                    for (const p of arr(v.paradas)) {
                        if (p.esDeposito || !conPos(p)) continue;
                        fs.push(punto(Number(p.lng), Number(p.lat), { clave: u.clave, routeId: v.routeId, id: p.id, n: p.orden, est: p.estado, ci: num(u._ci, 0) }));
                    }
                }
            }
            return coleccion(fs);
        }
        function datosRastro() {
            const e = E();
            if (!e || !e.elegido) return coleccion([]);
            const u = T.unidad(e.elegido);
            const ci = u ? num(u._ci, 0) : 0;
            const ahora = T.ahora();
            return coleccion(arr(e.rastro).filter(conPos).map(p => punto(Number(p.lng), Number(p.lat), { ci, edad: Math.max(0, (ahora - num(p.t, ahora)) / 1000) })));
        }
        function datosLlegada() {
            const e = E();
            const x = enFoco();
            if (!x || !x.viaje) return coleccion([]);
            const id = x.viaje.actualId != null ? x.viaje.actualId : x.viaje.siguienteId;
            const p = arr(x.viaje.paradas).find(q => q.id === id);
            if (!p || !conPos(p) || p.esDeposito) return coleccion([]);
            return coleccion([punto(Number(p.lng), Number(p.lat), { ci: num(x.unidad._ci, 0), r: num(e.reglas && e.reglas.radioParadaM, 150) })]);
        }

        function actualizarFuentes() {
            if (!V.estiloListo) return;
            actualizarPiso();
            const fp = fuente('r14t-f-paradas'); if (fp) fp.setData(datosParadas());
            const fr = fuente('r14t-f-rastro'); if (fr) fr.setData(datosRastro());
            const fl = fuente('r14t-f-llegada'); if (fl) fl.setData(datosLlegada());
        }

        function aplicarFiltros() {
            if (!V.estiloListo || !V.mapa) return;
            const e = E();
            if (!e) return;
            const m = V.mapa;
            const capas = e.capas || {};
            const x = enFoco();
            const foco = (x && x.viaje) ? x.viaje.routeId : -1;
            const el = e.elegido || '';
            let f;
            if (capas.paradasDeTodos) f = ['!=', ['get', 'routeId'], foco];
            else if (el) {
                f = ['all', ['==', ['get', 'clave'], el], ['!=', ['get', 'routeId'], foco]];
                if (e.previa && e.previa !== el) f = ['any', f, ['==', ['get', 'clave'], e.previa]];
            } else if (e.previa) f = ['==', ['get', 'clave'], e.previa];
            else f = ['==', ['get', 'clave'], ''];
            if (V.paradasComoPunto.length) f = ['any', f, ['in', ['get', 'id'], ['literal', V.paradasComoPunto.slice()]]];
            V.hoverParadas = !!(capas.paradasDeTodos || el || e.previa);
            try {
                m.setFilter('r14t-paradas', f);
                const op = el ? ['case', ['==', ['get', 'clave'], el], 0.9, 0.35] : 0.9;
                m.setPaintProperty('r14t-paradas', 'circle-opacity', op);
                m.setPaintProperty('r14t-paradas', 'circle-stroke-opacity', op);
                m.setLayoutProperty('r14t-precision', 'visibility', capas.precision === false ? 'none' : 'visible');
                m.setLayoutProperty('r14t-rastro', 'visibility', capas.rastro === false ? 'none' : 'visible');
            } catch (err) { console.warn('[R14TorreMapa] filtros', err && err.message); }
        }

        // ─────────────────────────────── controles ───────────────────────────────

        function boton(clase, icono, titulo) {
            const b = crear('button', clase);
            b.type = 'button';
            b.title = titulo;
            b.setAttribute('aria-label', titulo);
            if (icono) b.innerHTML = T.icono(icono, 18);   // dibujo propio del nucleo, sin datos
            return b;
        }

        function agregarControles(gl) {
            const m = V.mapa;
            // Toda la flota, 2D / 3D, Capas
            const ctrl = {
                onAdd() {
                    const c = crear('div', 'mapboxgl-ctrl mapboxgl-ctrl-group r14t-ctrl');
                    const bFlota = boton('r14t-ctrl-boton', 'scan', 'Ver toda la flota (F)');
                    bFlota.addEventListener('click', () => T.camara('flota'));
                    const bVista = boton('r14t-ctrl-boton', 'box', 'Vista 2D / 3D (D)');
                    bVista.addEventListener('click', () => T.camara('vista3d'));
                    const bCapas = boton('r14t-ctrl-boton', 'layers', 'Capas');
                    bCapas.setAttribute('aria-expanded', 'false');
                    bCapas.addEventListener('click', () => abrirMenuCapas(!V.menuCapas || V.menuCapas.hidden));
                    c.appendChild(bFlota); c.appendChild(bVista); c.appendChild(bCapas);
                    V.botonVista = bVista; V.ctrlCapas = bCapas;
                    V.menuCapas = armarMenuCapas();
                    c.appendChild(V.menuCapas);
                    marcarVista();
                    this._c = c;
                    return c;
                },
                onRemove() { if (this._c && this._c.parentNode) this._c.parentNode.removeChild(this._c); },
            };
            m.addControl(ctrl, 'top-left');
            m.addControl(new gl.NavigationControl({ visualizePitch: true }), 'top-left');
            // Leyenda, escala y creditos, abajo a la izquierda
            const ley = {
                onAdd() { V.ley = armarLeyenda(); return V.ley; },
                onRemove() { if (V.ley && V.ley.parentNode) V.ley.parentNode.removeChild(V.ley); },
            };
            m.addControl(ley, 'bottom-left');
            m.addControl(new gl.ScaleControl({ unit: 'metric', maxWidth: 120 }), 'bottom-left');
            m.addControl(new gl.AttributionControl({ compact: true }), 'bottom-left');
        }

        const CAPAS_MENU = [
            ['paradasDeTodos', 'Paradas de todos los repartos'],
            ['rastro', 'Rastro del reparto elegido'],
            ['precision', 'Precisión del GPS'],
            ['edificios', 'Edificios 3D'],
            ['sinViaje', 'Celulares sin viaje'],
            ['terminados', 'Repartos que terminaron'],
            ['dePrueba', 'Cuentas de prueba'],
        ];
        function armarMenuCapas() {
            const menu = crear('div', 'r14t-capas');
            menu.hidden = true;
            menu.setAttribute('role', 'group');
            menu.setAttribute('aria-label', 'Capas');
            menu.appendChild(crear('p', 'r14t-capas-titulo', 'Capas'));
            for (const [nombre, texto] of CAPAS_MENU) {
                const l = crear('label', 'r14t-capas-fila');
                const ch = crear('input');
                ch.type = 'checkbox';
                ch.dataset.capa = nombre;
                ch.addEventListener('change', () => T.fijarCapa(nombre, ch.checked));
                l.appendChild(ch);
                l.appendChild(crear('span', null, texto));
                menu.appendChild(l);
            }
            marcarCapas(menu);
            return menu;
        }
        function marcarCapas(menu) {
            const mm = menu || V.menuCapas;
            const capas = (E() && E().capas) || {};
            if (!mm) return;
            for (const ch of mm.querySelectorAll('input[data-capa]')) ch.checked = !!capas[ch.dataset.capa];
        }
        function abrirMenuCapas(si) {
            if (!V.menuCapas) return;
            oculto(V.menuCapas, !si);
            if (V.ctrlCapas) { V.ctrlCapas.setAttribute('aria-expanded', si ? 'true' : 'false'); ponerClase(V.ctrlCapas, 'r14t-activo', si); }
            if (si) marcarCapas();
        }
        function marcarVista() {
            if (!V.botonVista) return;
            const v3 = !(E() && E().vista3d === false);
            V.botonVista.setAttribute('aria-pressed', v3 ? 'true' : 'false');
            ponerClase(V.botonVista, 'r14t-activo', v3);
        }

        const LEYENDA = [
            ['pin', 'Celular del reparto y paradas hechas'],
            ['flecha', 'En movimiento (la flecha dice hacia dónde)'],
            ['debil', 'Atrasado o señal débil'],
            ['sinsenal', 'Sin datos (más de 5 minutos)'],
            ['pendiente', 'Parada pendiente'],
            ['sigue', 'La que sigue'],
            ['hechas', 'Entregada / No entregada'],
            ['pospuesta', 'Vuelve más tarde'],
        ];
        function dibujoLeyenda(tipo) {
            const d = crear('span', 'r14t-ley-dib r14t-ley-' + tipo);
            if (tipo === 'pin' || tipo === 'debil' || tipo === 'sinsenal') {
                const c = crear('span', 'r14t-ley-cabeza', tipo === 'pin' ? 'R6 · 7/12' : 'R6');
                d.appendChild(c);
            } else if (tipo === 'flecha') {
                d.appendChild(crear('span', 'r14t-ley-pie'));
            } else if (tipo === 'pendiente' || tipo === 'sigue' || tipo === 'pospuesta') {
                d.appendChild(crear('span', 'r14t-ley-disco', tipo === 'sigue' ? '4' : (tipo === 'pospuesta' ? '8' : '5')));
            } else if (tipo === 'hechas') {
                d.appendChild(crear('span', 'r14t-ley-disco r14t-ley-ok', '1'));
                d.appendChild(crear('span', 'r14t-ley-disco r14t-ley-mal', '2'));
            }
            return d;
        }
        function armarLeyenda() {
            const c = crear('div', 'mapboxgl-ctrl r14t-ley');
            const b = crear('button', 'r14t-ley-boton');
            b.type = 'button';
            const ico = crear('span', 'r14t-ley-ico');
            ico.innerHTML = T.icono('circle-help', 16);   // dibujo propio del nucleo
            b.appendChild(ico);
            b.appendChild(crear('span', null, 'Leyenda'));
            b.addEventListener('click', () => T.fijarLeyenda(!(E() && E().leyenda)));
            const p = crear('div', 'r14t-ley-panel');
            p.id = 'r14t-ley-panel-' + Math.round(perf() * 1000);
            b.setAttribute('aria-controls', p.id);
            for (const [tipo, texto] of LEYENDA) {
                const f = crear('div', 'r14t-ley-fila');
                f.appendChild(dibujoLeyenda(tipo));
                f.appendChild(crear('span', 'r14t-ley-texto', texto));
                p.appendChild(f);
            }
            p.appendChild(crear('p', 'r14t-ley-pie-texto', 'Parado es lo que falta. Acostado es lo que ya pasó.'));
            c.appendChild(b);
            c.appendChild(p);
            V.leyPanel = p; V.leyBoton = b;
            marcarLeyenda();
            return c;
        }
        function marcarLeyenda() {
            if (!V.leyPanel) return;
            const si = !!(E() && E().leyenda);
            oculto(V.leyPanel, !si);
            V.leyBoton.setAttribute('aria-expanded', si ? 'true' : 'false');
        }

        // ─────────────────────────────── variables del 3D ───────────────────────────────

        function programarVars() {
            if (V.rafVars != null || !V.mapa) return;
            V.rafVars = G.requestAnimationFrame(() => {
                V.rafVars = null;
                if (!V.mapa) return;
                const p = V.mapa.getPitch() * Math.PI / 180;
                ponerVar(elMapa, '--r14t-3d', String(Math.round(Math.min(1, Math.sin(p) / Math.sin(Math.PI / 4)) * 1000) / 1000));
                ponerVar(elMapa, '--r14t-cos', String(Math.round(Math.cos(p) * 1000) / 1000));
                ponerVar(elMapa, '--r14t-giro', String(Math.round(V.mapa.getBearing() * 10) / 10));
            });
        }

        // ─────────────────────────────── celulares ───────────────────────────────

        function crearCel(u) {
            const el = crear('button', 'r14t-cel');
            el.type = 'button';
            el.tabIndex = -1;
            el.dataset.clave = u.clave;
            const caja = crear('span', 'r14t-cel-caja r14t-entra');
            const cabeza = crear('span', 'r14t-cel-cabeza');
            const ico = crear('span', 'r14t-cel-ico');
            const nombre = crear('span', 'r14t-cel-nombre');
            const avance = crear('span', 'r14t-cel-avance');
            const marca = crear('span', 'r14t-cel-marca');
            cabeza.appendChild(ico); cabeza.appendChild(nombre); cabeza.appendChild(avance); cabeza.appendChild(marca);
            const cartel = crear('span', 'r14t-cel-cartel');
            const tallo = crear('span', 'r14t-cel-tallo');
            const pie = crear('span', 'r14t-cel-pie');
            const anillo = crear('i', 'r14t-cel-anillo');
            const flecha = crear('i', 'r14t-cel-flecha');
            pie.appendChild(anillo); pie.appendChild(flecha);
            caja.appendChild(cabeza); caja.appendChild(cartel); caja.appendChild(tallo); caja.appendChild(pie);
            el.appendChild(caja);
            caja.addEventListener('animationend', ev => { if (ev.target === caja) caja.classList.remove('r14t-entra'); });
            anillo.addEventListener('animationend', () => anillo.classList.remove('r14t-late'));
            const m = {
                clave: u.clave, el, caja, cabeza, ico, nombre, avance, marca, cartel, tallo, pie, anillo, flecha,
                marker: null, dib: { lat: u._pos.lat, lng: u._pos.lng }, anim: null, icoMarca: '', icoCab: '',
            };
            el.addEventListener('click', ev => { ev.stopPropagation(); T.elegir(m.clave, 'mapa'); });
            el.addEventListener('mouseenter', () => { mostrarTipCel(m.clave); });
            el.addEventListener('mouseleave', () => { if (V.tipClave === m.clave) quitarTip(); ordenarZ(); });
            m.marker = new G.mapboxgl.Marker({ element: el, anchor: 'bottom' }).setLngLat([m.dib.lng, m.dib.lat]).addTo(V.mapa);
            return m;
        }

        function minutosDesde(iso) {
            const t = ms(iso);
            if (!isFinite(t)) return null;
            return Math.max(0, (T.ahora() - t) / 1000);
        }
        function nombreParada(u, id) {
            for (const v of arr(u.viajes)) for (const p of arr(v.paradas)) if (p.id === id) return p;
            return null;
        }

        /** Lo que dice el cartel del alfiler (Doc 02 §3.5 y §7.3). */
        function cartelDe(u, ev) {
            const sit = u.situacion || {};
            const cod = ev.codigo;
            const f = u._fr && u._fr.enViaje ? u._fr : null;
            if (f && f.frescura !== 'al_dia') return f.texto.charAt(0).toLowerCase() + f.texto.slice(1);
            if (f && f.grave) return u._ev.texto.split(' · ')[0];
            if (cod === 'sin_senal') return 'sin señal ' + T.texto.minutos(num(T.edadSenal(u), 0));
            if (cod === 'gps_apagado') return 'sin señal ' + T.texto.minutos(num(T.edadSenal(u), 0));
            if (cod === 'en_parada') {
                const p = nombreParada(u, sit.paradaId);
                const seg = minutosDesde(sit.desde || (p && p.llegada));
                return 'en ' + (p ? p.nombre : 'la parada') + (seg != null ? ' · ' + T.texto.minutos(seg) : '');
            }
            if (cod === 'parece_parada') {
                const p = nombreParada(u, sit.paradaId);
                return '¿en ' + (p ? p.nombre : 'una parada') + '? sin marcar';
            }
            if (cod === 'detenido') {
                const seg = minutosDesde(sit.desde || (u.movimiento && u.movimiento.desde));
                return 'detenido' + (seg != null ? ' ' + T.texto.minutos(seg) : '');
            }
            if (nivelDe(u) === 'debil') return 'señal débil';
            return '';
        }
        function cartelAlPasar(u, ev) {
            if (ev.codigo === 'termino') {
                const v = arr(u.viajes).slice().reverse().find(x => x.fin);
                return 'terminó ' + (v ? T.texto.hora(v.fin) : '');
            }
            if (ev.codigo === 'sin_viaje') return 'sin viaje';
            return '';
        }

        function pintarCel(m, u) {
            const e = E();
            const ev = u._ev || { codigo: 'quieto', texto: '' };
            const sel = e.elegido === u.clave;
            const v = u._sinViaje ? null : viajeActual(u);
            const conViaje = !!(v && v.estado === 'en_curso');
            const c = v ? v.conteo || {} : {};
            ponerAttr(m.el, 'data-estado', ev.codigo);
            ponerAttr(m.el, 'data-senal', u._sinViaje ? 'no_aplica' : nivelDe(u));
            const f = u._fr && u._fr.enViaje ? u._fr : null;
            const fresco = !f ? null : (f.frescura === 'al_dia' && f.grave ? 'atrasado' : f.frescura);     // vivo pero sin GPS: la posición no es de ahora
            ponerAttr(m.el, 'data-fresco', fresco);
            ponerAttr(m.el, 'data-anda', (u.movimiento && u.movimiento.estado === 'en_movimiento' && ev.codigo === 'andando') ? '1' : null);
            ponerClase(m.el, 'r14t-cel-elegido', sel);
            ponerClase(m.el, 'r14t-tenue', !!e.elegido && !sel && e.previa !== u.clave);
            ponerClase(m.el, 'r14t-filtrada', !!u._atenuada && !sel);
            ponerVar(m.el, '--c', T.color(u._ci));
            const rumbo = u.posicion && u.posicion.rumbo != null ? u.posicion.rumbo : null;
            if (rumbo != null) ponerVar(m.el, '--rumbo', String(Math.round(rumbo)));
            ponerTexto(m.nombre, u._corto || '?');
            const avance = conViaje ? (num(c.hechas, 0) + '/' + num(c.total, 0)) : '';
            ponerTexto(m.avance, avance);
            oculto(m.avance, !avance);
            // icono propio de la cabeza: solo el celular sin viaje
            const icoCab = u._sinViaje ? 'smartphone' : '';
            if (icoCab !== m.icoCab) { m.icoCab = icoCab; m.ico.innerHTML = icoCab ? T.icono(icoCab, 12) : ''; oculto(m.ico, !icoCab); }
            if (!icoCab) oculto(m.ico, true);
            // marca: que esta haciendo
            let marca = '', marcaTexto = '';
            if (fresco === 'sin_datos') marcaTexto = '!';
            else if (fresco === 'atrasado') marca = 'clock';
            else if (ev.codigo === 'detenido') marca = 'pause';
            else if (ev.codigo === 'en_parada') { const p = nombreParada(u, (u.situacion || {}).paradaId); marcaTexto = p ? String(p.orden) : '•'; }
            else if (ev.codigo === 'parece_parada') marcaTexto = '?';
            else if (ev.codigo === 'gps_apagado') marca = 'map-pin-off';
            else if (ev.codigo === 'termino') marca = 'check';
            if (marca !== m.icoMarca) { m.icoMarca = marca; m.marca.innerHTML = marca ? T.icono(marca, 10) : ''; }
            if (!marca) ponerTexto(m.marca, marcaTexto);
            oculto(m.marca, !marca && !marcaTexto);
            ponerAttr(m.marca, 'data-tipo', fresco && fresco !== 'al_dia' ? fresco : ev.codigo);
            // cartel
            let cartel = cartelDe(u, ev);
            if (sel) cartel = [u.chofer || u.etiqueta || '', cartel].filter(Boolean).join(' · ');
            const alPasar = cartel ? '' : cartelAlPasar(u, ev);
            ponerTexto(m.cartel, cartel || alPasar);
            oculto(m.cartel, !cartel && !alPasar);
            ponerClase(m.cartel, 'r14t-al-pasar', !cartel && !!alPasar);
            // lo que se lee en voz alta
            const partes = [u._corto || '', u.chofer || u.etiqueta || ''];
            if (conViaje) partes.push(num(c.hechas, 0) + ' de ' + num(c.total, 0));
            partes.push(String(ev.texto || '').toLowerCase());
            ponerAttr(m.el, 'aria-label', partes.filter(Boolean).join(', '));
        }

        function latir(m) {
            if (menosMov()) return;
            m.anillo.classList.remove('r14t-late');
            void m.anillo.offsetWidth;            // reinicia la animacion del hijo
            m.anillo.classList.add('r14t-late');
        }

        function ubicarCel(m, u) {
            const p = u._pos;
            if (!p) return;
            if (m.anim) {
                if (m.anim.hasta.lat === p.lat && m.anim.hasta.lng === p.lng) return;
                m.anim = null;
            }
            if (m.dib.lat !== p.lat || m.dib.lng !== p.lng) {
                m.dib = { lat: p.lat, lng: p.lng };
                m.marker.setLngLat([p.lng, p.lat]);
            }
        }

        function quitarCel(clave) {
            const m = V.cels.get(clave);
            if (!m) return;
            try { m.marker.remove(); } catch (_) { /* nada */ }
            V.cels.delete(clave);
            if (V.tipClave === clave) quitarTip();
        }

        function sincronizarCels() {
            const e = E();
            if (!V.mapa || !e) return;
            const quiero = [];
            for (const u of e.unidades) if (u._enMapa && u._pos) quiero.push(u);
            for (const u of e.sinViaje) if (u._enMapa && u._pos) quiero.push(u);
            // el elegido primero: si hubiera que recortar, nunca se pierde
            quiero.sort((a, b) => (b.clave === e.elegido) - (a.clave === e.elegido));
            const tope = TOPE_MARCADORES - 1;
            const vale = new Set(quiero.slice(0, tope).map(u => u.clave));
            for (const clave of Array.from(V.cels.keys())) if (!vale.has(clave)) quitarCel(clave);
            for (const u of quiero.slice(0, tope)) {
                let m = V.cels.get(u.clave);
                if (!m) { m = crearCel(u); V.cels.set(u.clave, m); }
                else ubicarCel(m, u);
                pintarCel(m, u);
            }
        }

        // ─────────────────────────────── el deposito ───────────────────────────────

        function adentroDelDeposito() {
            const e = E();
            if (!e) return [];
            const capas = e.capas || {};
            const out = [];
            for (const u of e.unidades) {
                if (!u._enDeposito || u._oculta) continue;
                if (u.estado === 'terminado' && !capas.terminados) continue;
                out.push(u);
            }
            for (const u of e.sinViaje) {
                if (!u._enDeposito || u._oculta || capas.sinViaje === false) continue;
                out.push(u);
            }
            return out;
        }

        function sincronizarDeposito() {
            const e = E();
            if (!V.mapa || !e) return;
            const dep = (e.deposito && conPos(e.deposito)) ? e.deposito : DEPOSITO_DEF;
            if (!V.dep) {
                const el = crear('button', 'r14t-dep');
                el.type = 'button';
                el.tabIndex = -1;
                const caja = crear('span', 'r14t-dep-caja r14t-entra');
                const ico = crear('span', 'r14t-dep-ico');
                ico.innerHTML = T.icono('warehouse', 18);   // dibujo propio del nucleo
                const globo = crear('span', 'r14t-dep-globo');
                caja.appendChild(ico); caja.appendChild(globo);
                el.appendChild(caja);
                caja.addEventListener('animationend', ev => { if (ev.target === caja) caja.classList.remove('r14t-entra'); });
                el.addEventListener('click', ev => { ev.stopPropagation(); abrirDeposito(); });
                V.dep = { el, caja, globo, marker: new G.mapboxgl.Marker({ element: el, anchor: 'center' }).setLngLat([dep.lng, dep.lat]).addTo(V.mapa), lat: dep.lat, lng: dep.lng };
            } else if (V.dep.lat !== dep.lat || V.dep.lng !== dep.lng) {
                V.dep.lat = dep.lat; V.dep.lng = dep.lng;
                V.dep.marker.setLngLat([dep.lng, dep.lat]);
            }
            const adentro = adentroDelDeposito();
            const n = adentro.length;
            ponerTexto(V.dep.globo, n ? String(n) : '');
            oculto(V.dep.globo, !n);
            const conAviso = adentro.some(u => arr(u._avisos).some(a => a.tono === 'mal' || a.tono === 'aviso'));
            ponerClase(V.dep.el, 'r14t-dep-aviso', conAviso);
            ponerAttr(V.dep.el, 'aria-label', 'Depósito, ' + plural(n, 'celular', 'celulares') + ' acá');
            ponerAttr(V.dep.el, 'title', 'Depósito · ' + plural(n, 'celular', 'celulares') + ' acá');
            V.dep.el.style.zIndex = '900';
            if (V.popDep && V.popDep.isOpen()) llenarDeposito();
        }

        function abrirDeposito() {
            const e = E();
            if (!V.mapa || !e) return;
            cerrarPopDeposito();
            const dep = (e.deposito && conPos(e.deposito)) ? e.deposito : DEPOSITO_DEF;
            V.popDep = new G.mapboxgl.Popup({ closeButton: false, closeOnClick: false, offset: 22, maxWidth: '300px', className: 'r14t-popup' })
                .setLngLat([dep.lng, dep.lat]);
            llenarDeposito();
            V.popDep.addTo(V.mapa);
        }
        function llenarDeposito() {
            const adentro = adentroDelDeposito();
            const caja = crear('div', 'r14t-popup-caja');
            caja.appendChild(crear('p', 'r14t-popup-titulo', 'Depósito · ' + plural(adentro.length, 'celular', 'celulares') + ' acá'));
            if (!adentro.length) caja.appendChild(crear('p', 'r14t-popup-renglon', 'No hay celulares en el depósito.'));
            const lista = crear('div', 'r14t-dep-lista');
            for (const u of adentro) {
                const b = crear('button', 'r14t-dep-fila');
                b.type = 'button';
                const ficha = crear('span', 'r14t-dep-ficha', u._corto || '?');
                ficha.style.setProperty('--c', T.color(u._ci));
                b.appendChild(ficha);
                const t = crear('span', 'r14t-dep-texto');
                t.appendChild(crear('span', 'r14t-dep-nombre', u.chofer || u.etiqueta || ''));
                t.appendChild(crear('span', 'r14t-dep-estado', (u._ev && u._ev.texto) || ''));
                b.appendChild(t);
                b.addEventListener('click', ev => { ev.stopPropagation(); cerrarPopDeposito(); T.elegir(u.clave, 'deposito'); });
                lista.appendChild(b);
            }
            caja.appendChild(lista);
            V.popDep.setDOMContent(caja);
        }
        function cerrarPopDeposito() { if (V.popDep) { try { V.popDep.remove(); } catch (_) { /* nada */ } V.popDep = null; } }

        // ─────────────────────────────── paradas del elegido ───────────────────────────────

        /** { unidad, viaje } del reparto elegido (viaje en foco) o null. */
        function enFoco() {
            const e = E();
            if (!e || !e.elegido) return null;
            const u = T.unidad(e.elegido);
            if (!u || u._sinViaje) return null;
            const v = T.viajeEnFoco(u);
            return v ? { unidad: u, viaje: v } : null;
        }

        function crearPar(p) {
            const el = crear('button', 'r14t-par');
            el.type = 'button';
            el.tabIndex = -1;
            el.dataset.parada = String(p.id);
            const caja = crear('span', 'r14t-par-caja r14t-entra');
            const nombre = crear('span', 'r14t-par-nombre');
            const disco = crear('span', 'r14t-par-disco');
            const numero = crear('span', 'r14t-par-num');
            const insignia = crear('span', 'r14t-par-insignia');
            const lejos = crear('span', 'r14t-par-lejos', '!');
            disco.appendChild(numero); disco.appendChild(insignia); disco.appendChild(lejos);
            const tallo = crear('span', 'r14t-par-tallo');
            const pie = crear('span', 'r14t-par-pie');
            pie.appendChild(crear('i', 'r14t-par-aro'));
            caja.appendChild(nombre); caja.appendChild(disco); caja.appendChild(tallo); caja.appendChild(pie);
            el.appendChild(caja);
            caja.addEventListener('animationend', ev => { if (ev.target === caja) caja.classList.remove('r14t-entra'); });
            const m = { id: p.id, el, caja, nombre, disco, numero, insignia, lejos, tallo, pie, marker: null, icoIns: null, icoNum: null };
            el.addEventListener('click', ev => { ev.stopPropagation(); T.abrirParada(m.id, 'mapa'); });
            el.addEventListener('mouseenter', () => T.resaltarParada(m.id));
            el.addEventListener('mouseleave', () => { if (E() && E().resaltada === m.id) T.resaltarParada(null); });
            m.marker = new G.mapboxgl.Marker({ element: el, anchor: 'bottom' }).setLngLat([Number(p.lng), Number(p.lat)]).addTo(V.mapa);
            m.lat = Number(p.lat); m.lng = Number(p.lng);
            return m;
        }

        function claseDeParada(p, v) {
            if (p.esDeposito) return 'deposito';
            if (p.id === v.actualId || p.estado === 'en_parada') return 'aca';
            if (p.id === v.siguienteId) return v.actualId == null ? 'sigue' : 'sigue2';
            return p.estado;
        }

        function pintarPar(m, p, v, u) {
            const e = E();
            const clase = claseDeParada(p, v);
            m.orden = Number(p.orden) || 0;
            ponerAttr(m.el, 'data-est', clase);
            ponerVar(m.el, '--c', T.color(u._ci));
            ponerClase(m.el, 'r14t-resaltada', e.resaltada === p.id);
            ponerClase(m.el, 'r14t-abierta', e.paradaAbierta === p.id);
            ponerClase(m.el, 'r14t-par-marcada-lejos', !!p.marcadaLejos && (p.estado === 'entregada' || p.estado === 'no_entregada'));
            // numero (el deposito lleva su dibujo)
            const icoNum = clase === 'deposito' ? 'warehouse' : '';
            if (icoNum !== m.icoNum) { m.icoNum = icoNum; m.numero.innerHTML = icoNum ? T.icono(icoNum, 14) : ''; }
            if (!icoNum) ponerTexto(m.numero, String(p.orden));
            // insignia
            const ico = p.estado === 'entregada' ? 'check' : (p.estado === 'no_entregada' ? 'x' : (p.estado === 'pospuesta' ? 'rotate-ccw' : ''));
            if (ico !== m.icoIns) { m.icoIns = ico; m.insignia.innerHTML = ico ? T.icono(ico, 9) : ''; }
            oculto(m.insignia, !ico);
            // etiqueta
            let etiqueta = '';
            if (clase === 'sigue') etiqueta = 'Sigue · ' + p.nombre;
            else if (clase === 'sigue2') etiqueta = 'Sigue';
            else if (clase === 'aca') {
                const seg = minutosDesde(p.llegada);
                etiqueta = 'Está acá · ' + p.nombre + (seg != null ? ' · ' + T.texto.minutos(seg) : '');
            } else if (clase === 'deposito') etiqueta = 'Vuelta al depósito';
            ponerTexto(m.nombre, etiqueta);
            oculto(m.nombre, !etiqueta);
            ponerClase(m.nombre, 'r14t-al-pasar', clase === 'deposito');
            const estadoTxt = clase === 'deposito' ? 'Vuelta al depósito'
                : (clase === 'sigue' || clase === 'sigue2') ? 'Sigue' : (TEXTO_PARADA[p.estado] || '');
            ponerAttr(m.el, 'aria-label', clase === 'deposito' ? 'Vuelta al depósito' : ('Parada ' + p.orden + ', ' + p.nombre + ', ' + estadoTxt));
            if (m.lat !== Number(p.lat) || m.lng !== Number(p.lng)) { m.lat = Number(p.lat); m.lng = Number(p.lng); m.marker.setLngLat([m.lng, m.lat]); }
        }

        function quitarPar(id) {
            const m = V.pars.get(id);
            if (!m) return;
            try { m.marker.remove(); } catch (_) { /* nada */ }
            V.pars.delete(id);
        }

        function sincronizarParadas() {
            if (!V.mapa) return;
            const x = enFoco();
            let lista = x ? arr(x.viaje.paradas).filter(conPos) : [];
            const comoPunto = [];
            if (lista.filter(p => !p.esDeposito).length > MAX_PARADAS_ALFILER) {
                for (const p of lista) if (p.estado === 'entregada' || p.estado === 'no_entregada') comoPunto.push(p.id);
                lista = lista.filter(p => comoPunto.indexOf(p.id) < 0);
            }
            const libres = Math.max(0, TOPE_MARCADORES - V.cels.size - (V.dep ? 1 : 0));
            if (lista.length > libres) {
                // quedan como alfiler las que faltan, en orden
                const orden = lista.slice().sort((a, b) => {
                    const ra = (a.estado === 'entregada' || a.estado === 'no_entregada') ? 1 : 0;
                    const rb = (b.estado === 'entregada' || b.estado === 'no_entregada') ? 1 : 0;
                    return (ra - rb) || (a.orden - b.orden);
                });
                const quedan = new Set(orden.slice(0, libres).map(p => p.id));
                for (const p of lista) if (!quedan.has(p.id) && !p.esDeposito) comoPunto.push(p.id);
                lista = lista.filter(p => quedan.has(p.id));
            }
            V.paradasComoPunto = comoPunto;
            const vale = new Set(lista.map(p => p.id));
            for (const id of Array.from(V.pars.keys())) if (!vale.has(id)) quitarPar(id);
            for (const p of lista) {
                let m = V.pars.get(p.id);
                if (!m) { m = crearPar(p); V.pars.set(p.id, m); }
                pintarPar(m, p, x.viaje, x.unidad);
            }
            apilarParadas();
        }

        // ─────────────────────────────── orden de apilado ───────────────────────────────

        function ordenarZ() {
            if (!V.mapa) return;
            const e = E();
            if (!e) return;
            const y = (lng, lat) => { try { return Math.max(0, Math.min(999, Math.round(V.mapa.project([lng, lat]).y))); } catch (_) { return 0; } };
            for (const [clave, m] of V.cels) {
                const u = T.unidad(clave);
                if (!u) continue;
                let base = 1000;
                if (clave === e.elegido) base = 3000;
                else if (u._ev && (u._ev.codigo === 'sin_senal' || u._ev.codigo === 'gps_apagado')) base = 2000;
                else if (u.estado === 'terminado' || u._sinViaje) base = 100;
                if (V.tipClave === clave) base = 5000;
                m.el.style.zIndex = String(base + y(m.dib.lng, m.dib.lat));
            }
            for (const m of V.pars.values()) m.el.style.zIndex = String((m.el.classList.contains('r14t-abierta') ? 2900 : 500) + Math.round(y(m.lng, m.lat) / 3));
            apilarParadas();
        }

        /** Paradas que caen casi en el mismo lugar de la pantalla: en vez de
         *  taparse, se apilan en columna (la de numero mas bajo abajo). El pie
         *  de cada una sigue marcando su lugar real. */
        function apilarParadas() {
            if (!V.mapa || !V.pars.size) return;
            const cerca = 22, paso = 26;
            const pies = [];
            const lista = Array.from(V.pars.values()).sort((a, b) => (a.orden || 0) - (b.orden || 0));
            for (const m of lista) {
                let q;
                try { q = V.mapa.project([m.lng, m.lat]); } catch (_) { continue; }
                let g = null;
                for (const x of pies) if (Math.abs(x.x - q.x) < cerca && Math.abs(x.y - q.y) < cerca) { g = x; break; }
                let nivel = 0;
                if (g) nivel = g.n++;
                else pies.push({ x: q.x, y: q.y, n: 1 });
                ponerVar(m.el, '--sube', nivel ? 'calc(' + (nivel * paso) + 'px * var(--e, 1))' : '0px');
                ponerClase(m.el, 'r14t-par-apilada', nivel > 0);
            }
        }

        // ─────────────────────────────── tarjetitas ───────────────────────────────

        function quitarTip() {
            if (V.popTip) { try { V.popTip.remove(); } catch (_) { /* nada */ } }
            V.popTip = null;
            V.tipClave = null;
            if (V.mapa && V.hoverParadas) V.mapa.getCanvas().style.cursor = '';
        }
        function tip(lngLat, renglones, offset) {
            if (!V.mapa) return;
            const caja = crear('div', 'r14t-popup-caja r14t-tip-caja');
            renglones.filter(Boolean).forEach((r, i) => caja.appendChild(crear('p', i === 0 ? 'r14t-popup-titulo' : 'r14t-popup-renglon', r)));
            if (!V.popTip) {
                V.popTip = new G.mapboxgl.Popup({ closeButton: false, closeOnClick: false, offset, maxWidth: '300px', className: 'r14t-popup r14t-tip' });
                V.popTip.setLngLat(lngLat).setDOMContent(caja).addTo(V.mapa);
            } else {
                V.popTip.setOffset(offset);
                V.popTip.setLngLat(lngLat).setDOMContent(caja);
            }
        }
        function renglonesCel(u) {
            const titulo = (u._corto || '') + ' · ' + (u._sinViaje ? 'Celular sin viaje' : (u.chofer || ''));
            const sit = (u.situacion && u.situacion.texto) || (u._ev && u._ev.texto) || '';
            if (u._sinViaje) return [titulo, sit];
            const s = u.senal || {};
            const p = u.posicion || {};
            const partes = [];
            const f = u._fr && u._fr.enViaje ? u._fr : null;
            if (f) partes.push(f.texto);
            else if (s.texto && s.texto !== '—') partes.push('Señal ' + String(s.texto).toLowerCase());
            const eS = f && f.frescura !== 'al_dia' ? null : T.edadDato(u);
            if (eS != null) partes.push(T.texto.hace(eS));
            if (p.precisionM != null) partes.push('± ' + Math.round(p.precisionM) + ' m');
            if (p.velocidadKmh != null && u.movimiento && u.movimiento.estado === 'en_movimiento') partes.push(Math.round(p.velocidadKmh) + ' km/h');
            const v = viajeActual(u);
            const c = v ? v.conteo || {} : null;
            const avance = c ? (num(c.hechas, 0) + ' de ' + num(c.total, 0) + ' · faltan ' + num(c.faltan, 0)) : '';
            return [titulo, sit, partes.join(' · '), f ? f.detalle : '', avance];
        }
        function mostrarTipCel(clave) {
            const u = T.unidad(clave);
            const m = V.cels.get(clave);
            if (!u || !m) return;
            V.tipClave = clave;
            const alto = Math.round(m.el.getBoundingClientRect().height || 50);
            tip([m.dib.lng, m.dib.lat], renglonesCel(u), [0, -alto - 4]);
            m.el.style.zIndex = String(5000);
        }

        // ---- tarjeta de una parada ----

        function cerrarPopParada() {
            if (V.popParada) { try { V.popParada.remove(); } catch (_) { /* nada */ } }
            V.popParada = null; V.popParadaId = null;
        }
        function renglonesParada(x) {
            const p = x.parada, v = x.viaje, u = x.unidad;
            const out = [];
            const clase = claseDeParada(p, v);
            let estado = TEXTO_PARADA[p.estado] || '';
            if (clase === 'sigue' || clase === 'sigue2') estado = 'Sigue';
            if (clase === 'aca') { const seg = minutosDesde(p.llegada); estado = seg != null ? 'Está acá hace ' + T.texto.minutos(seg) : 'Está acá'; }
            if (clase === 'deposito') estado = 'Vuelta al depósito';
            out.push({ t: p.esDeposito ? 'Vuelta al depósito' : (p.orden + ' · ' + p.nombre), c: 'r14t-popup-titulo' });
            if (!p.esDeposito) out.push({ t: estado, c: 'r14t-popup-estado', tono: p.estado });
            if (p.direccion) out.push({ t: p.direccion });
            const prox = u.proxima;
            if (prox && prox.paradaId === p.id && (prox.distanciaM != null || prox.etaMin != null)) {
                out.push({ t: 'A ' + [T.texto.distancia(prox.distanciaM), tiempoTexto(prox.etaMin)].filter(Boolean).join(' · ') });
            }
            if (p.llegada) {
                let r = 'Llegó ' + T.texto.hora(p.llegada);
                if (p.salida) {
                    const min = Math.max(0, Math.round((ms(p.salida) - ms(p.llegada)) / 60000));
                    r += ' · salió ' + T.texto.hora(p.salida) + (isFinite(min) ? ' (' + min + ' min)' : '');
                }
                out.push({ t: r });
            }
            if (p.motivo) out.push({ t: 'Motivo: ' + p.motivo });
            if (p.marcadaLejos && p.marcadaAM != null) out.push({ t: 'Marcó a ' + Math.round(p.marcadaAM) + ' m de la escuela', c: 'r14t-popup-aviso' });
            if (!p.esDeposito && p.ordenPlan != null && p.ordenPlan !== p.orden) out.push({ t: 'Antes era la ' + p.ordenPlan + '.ª' });
            out.push({ t: 'Reparto ' + (u._corto || u.reparto || '') });
            return out;
        }
        function abrirPopParada(id) {
            const x = T.parada(id);
            if (!V.mapa || !x || !conPos(x.parada)) { cerrarPopParada(); return; }
            const caja = crear('div', 'r14t-popup-caja');
            for (const r of renglonesParada(x)) {
                const n = crear('p', r.c || 'r14t-popup-renglon', r.t);
                if (r.tono) n.dataset.tono = r.tono;
                caja.appendChild(n);
            }
            const ll = [Number(x.parada.lng), Number(x.parada.lat)];
            const sinTallo = x.parada.estado === 'entregada' || x.parada.estado === 'no_entregada' || x.parada.esDeposito;
            const offset = sinTallo ? 18 : 40;
            if (V.popParada && V.popParadaId === id) { V.popParada.setLngLat(ll).setDOMContent(caja); V.popParada.setOffset(offset); return; }
            cerrarPopParada();
            V.popParada = new G.mapboxgl.Popup({ closeButton: false, closeOnClick: false, offset, maxWidth: '280px', className: 'r14t-popup' })
                .setLngLat(ll).setDOMContent(caja).addTo(V.mapa);
            V.popParadaId = id;
        }

        // ─────────────────────────────── clics y mouse sobre el mapa ───────────────────────────────

        function capaParadasViva() { return !!(V.mapa && V.estiloListo && V.mapa.getLayer('r14t-paradas')); }
        function puntoDeParada(ev) {
            if (!V.hoverParadas || !capaParadasViva()) return null;
            try {
                const f = V.mapa.queryRenderedFeatures(ev.point, { layers: ['r14t-paradas'] });
                return f && f.length ? f[0] : null;
            } catch (_) { return null; }
        }
        function alClicMapa(ev) {
            const t = ev && ev.originalEvent && ev.originalEvent.target;
            if (t && t.closest && t.closest('.r14t-cel, .r14t-par, .r14t-dep, .r14t-popup, .r14t-ctrl, .r14t-ley')) return;
            abrirMenuCapas(false);
            const f = puntoDeParada(ev);
            if (f && f.properties) {
                const id = Number(f.properties.id);
                cerrarPopDeposito();
                T.abrirParada(id, 'mapa');
                return;
            }
            cerrarPopDeposito();
            T.cerrarParada();
        }
        function alMouseMapa(ev) {
            if (!V.hoverParadas) return;
            if (V.tipClave && V.tipClave.indexOf('p:') !== 0) return;
            const f = puntoDeParada(ev);
            if (!f) { if (V.tipClave) quitarTip(); return; }
            const pr = f.properties || {};
            const u = T.unidad(pr.clave);
            const x = T.parada(Number(pr.id));
            if (!u || !x) return;
            V.mapa.getCanvas().style.cursor = 'pointer';
            const estado = TEXTO_PARADA[x.parada.estado] || '';
            V.tipClave = 'p:' + pr.id;
            tip([Number(x.parada.lng), Number(x.parada.lat)], [[u._corto, 'parada ' + x.parada.orden, x.parada.nombre, estado].join(' · ')], 10);
        }

        // ─────────────────────────────── camara ───────────────────────────────

        function dur(n) { return menosMov() ? 0 : n; }
        function margenDerecho() { const e = E(); return (e && e.tamano === 'g' && e.elegido) ? 404 : 56; }
        function relleno() { return { top: 88, bottom: 48, left: 72, right: margenDerecho() }; }
        function pitch3d(p) { return (E() && E().vista3d === false) ? 0 : p; }
        /** Margen para encuadrar la flota: deja lugar a los carteles de los costados
         *  (si no, el del celular de la punta se corta). En pantallas chicas, menos. */
        function margenFlota() {
            const pad = CAM.abrir.padding;
            const c = V.mapa && V.mapa.getContainer();
            const w = c ? c.clientWidth : 1200, h = c ? c.clientHeight : 800;
            const fx = Math.min(1, w / 1100), fy = Math.min(1, h / 700);
            return { top: Math.round(pad.top * fy), bottom: Math.round(pad.bottom * fy), left: Math.round(pad.left * fx), right: Math.round(pad.right * fx) };
        }

        function encuadrarFlota(animar) {
            const e = E();
            if (!V.mapa || !e) return;
            const gl = G.mapboxgl;
            const b = new gl.LngLatBounds();
            let n = 0;
            for (const m of V.cels.values()) { b.extend([m.dib.lng, m.dib.lat]); n++; }
            const dep = (e.deposito && conPos(e.deposito)) ? e.deposito : DEPOSITO_DEF;
            b.extend([dep.lng, dep.lat]);
            const op = {
                padding: margenFlota(), pitch: pitch3d(CAM.flota.pitch), bearing: 0, maxZoom: CAM.flota.maxZoom,
                duration: animar ? dur(CAM.flota.duration) : 0,
            };
            try {
                if (!n) V.mapa.easeTo({ center: [dep.lng, dep.lat], zoom: 12.5, pitch: op.pitch, bearing: 0, duration: op.duration, padding: op.padding });
                else V.mapa.fitBounds(b, op);
            } catch (err) { console.warn('[R14TorreMapa] encuadrar flota', err && err.message); }
        }

        function puntosDelReparto(soloFaltan) {
            const e = E();
            if (!e || !e.elegido) return [];
            const out = [];
            const m = V.cels.get(e.elegido);
            const u = T.unidad(e.elegido);
            if (m) out.push([m.dib.lng, m.dib.lat]);
            else if (u && u._pos) out.push([u._pos.lng, u._pos.lat]);
            const x = enFoco();
            if (x) for (const p of arr(x.viaje.paradas)) {
                if (!conPos(p)) continue;
                if (soloFaltan && (p.estado === 'entregada' || p.estado === 'no_entregada')) continue;
                out.push([Number(p.lng), Number(p.lat)]);
            }
            return out;
        }

        /** ¿Se ven todos estos puntos, sin contar lo que tapa el detalle flotante y los bordes? */
        function todosALaVista(pts) {
            if (!V.mapa || !pts.length) return true;
            const c = V.mapa.getContainer();
            const w = c.clientWidth, h = c.clientHeight;
            const r = relleno();
            return pts.every(p => {
                let q;
                try { q = V.mapa.project(p); } catch (_) { return false; }
                return q.x >= r.left && q.x <= w - r.right && q.y >= r.top && q.y <= h - r.bottom;
            });
        }

        /** El celular y sus proximas paradas sin hacer, en orden. */
        function puntosProximos(cuantas) {
            const e = E();
            if (!e || !e.elegido) return [];
            const out = [];
            const c = posicionDe(e.elegido);
            if (c) out.push(c);
            const x = enFoco();
            if (x) {
                const faltan = arr(x.viaje.paradas)
                    .filter(p => conPos(p) && !p.esDeposito && p.estado !== 'entregada' && p.estado !== 'no_entregada')
                    .sort((a, b) => (Number(a.orden) || 0) - (Number(b.orden) || 0));
                for (const p of faltan.slice(0, cuantas)) out.push([Number(p.lng), Number(p.lat)]);
            }
            return out;
        }

        function encuadrarReparto(animar, soloSiHaceFalta) {
            if (!V.mapa) return;
            // Primero lo que le falta (mas el celular). Si eso queda muy lejos para
            // verlo en 3D, la camara se acerca al celular y sus proximas paradas.
            let pts = puntosDelReparto(true);
            // Sin nada pendiente en el mapa (termino): se ve el recorrido del dia entero, sin zoom minimo
            const todoHecho = pts.length < 2;
            if (todoHecho) pts = puntosDelReparto(false);
            if (!pts.length) return;
            if (soloSiHaceFalta && todosALaVista(pts)) return;
            const op = {
                padding: relleno(), pitch: pitch3d(CAM.reparto.pitch), bearing: V.mapa.getBearing(),
                maxZoom: CAM.reparto.maxZoom, duration: animar ? dur(CAM.reparto.duration) : 0,
            };
            const caja = (lista) => { const b = new G.mapboxgl.LngLatBounds(); for (const p of lista) b.extend(p); return b; };
            let b = caja(pts);
            const min = CAM.reparto.zoomMinimo;
            const zoomPara = (bb) => { const c = V.mapa.cameraForBounds(bb, { padding: op.padding, maxZoom: op.maxZoom, pitch: op.pitch, bearing: op.bearing }); return c ? c.zoom : -1; };
            try {
                if (!todoHecho && zoomPara(b) < min) {
                    // El celular y las proximas paradas que entren (3, 2 o 1) sin bajar del zoom minimo
                    const cerca = puntosProximos(CAM.reparto.proximas);
                    let entra = null;
                    for (let k = cerca.length; k >= 2 && !entra; k--) {
                        const bb = caja(cerca.slice(0, k));
                        if (zoomPara(bb) >= min) entra = bb;
                    }
                    if (entra) b = entra;
                    else {
                        // Ni la proxima entra (o solo queda el celular): zoom minimo centrado en el celular
                        const centro = cerca.length ? cerca[0] : pts[0];
                        V.mapa.easeTo({ center: centro, zoom: min, pitch: op.pitch, bearing: op.bearing, padding: op.padding, duration: op.duration });
                        return;
                    }
                }
                V.mapa.fitBounds(b, op);
            } catch (err) { console.warn('[R14TorreMapa] encuadrar reparto', err && err.message); }
        }

        function posicionDe(clave) {
            const m = V.cels.get(clave);
            if (m) return [m.dib.lng, m.dib.lat];
            const u = T.unidad(clave);
            return (u && u._pos) ? [u._pos.lng, u._pos.lat] : null;
        }

        function centrar(clave) {
            const c = posicionDe(clave);
            if (!V.mapa || !c) return;
            V.mapa.flyTo({ center: c, zoom: CAM.centrar.zoom, pitch: pitch3d(CAM.centrar.pitch), padding: relleno(), duration: dur(CAM.centrar.duration) });
        }

        function irAParada(id) {
            const x = T.parada(id);
            if (!V.mapa || !x || !conPos(x.parada)) return;
            const b = new G.mapboxgl.LngLatBounds();
            b.extend([Number(x.parada.lng), Number(x.parada.lat)]);
            const c = posicionDe(x.unidad.clave);
            if (c) b.extend(c);
            try { V.mapa.fitBounds(b, { padding: relleno(), maxZoom: CAM.parada.maxZoom, bearing: V.mapa.getBearing(), duration: dur(CAM.parada.duration) }); } catch (_) { /* nada */ }
        }

        function seguirAhora(primera) {
            const e = E();
            if (!V.mapa || !e || !e.siguiendo || !e.elegido) return;
            const c = posicionDe(e.elegido);
            if (!c) return;
            if (primera) V.mapa.easeTo({ center: c, zoom: CAM.seguir.zoom, pitch: pitch3d(CAM.seguir.pitch), padding: relleno(), duration: dur(CAM.seguir.duration) });
            else if (!V.mapa.isEasing()) V.mapa.jumpTo({ center: c });
        }

        function encuadreInicial() {
            const e = E();
            if (V.encuadroInicial || !V.mapa || !e || !e.respuesta) return;
            V.encuadroInicial = true;
            if (e.elegido) encuadrarReparto(false, false);
            else encuadrarFlota(false);
        }

        // ─────────────────────────────── deslizado ───────────────────────────────

        function cuadro(ahora) {
            V.raf = null;
            if (!V.vivo || !V.mapa) return;
            let alguno = false;
            for (const m of V.cels.values()) {
                const a = m.anim;
                if (!a) continue;
                const p = Math.min(1, Math.max(0, (ahora - a.t0) / a.dur));
                const lat = a.desde.lat + (a.hasta.lat - a.desde.lat) * p;
                const lng = a.desde.lng + (a.hasta.lng - a.desde.lng) * p;
                m.dib = { lat, lng };
                m.marker.setLngLat([lng, lat]);
                if (p >= 1) { m.dib = { lat: a.hasta.lat, lng: a.hasta.lng }; m.anim = null; }
                else alguno = true;
            }
            actualizarPiso();
            seguirAhora(false);
            if (V.tipClave && V.cels.has(V.tipClave) && V.popTip) { const m = V.cels.get(V.tipClave); V.popTip.setLngLat([m.dib.lng, m.dib.lat]); }
            if (alguno) V.raf = G.requestAnimationFrame(cuadro);
            else ordenarZ();
        }
        function arrancarCuadro() { if (V.raf == null && V.vivo) V.raf = G.requestAnimationFrame(cuadro); }
        function frenarDeslizados() {
            if (V.raf != null) { G.cancelAnimationFrame(V.raf); V.raf = null; }
            for (const m of V.cels.values()) {
                if (!m.anim) continue;
                m.dib = { lat: m.anim.hasta.lat, lng: m.anim.hasta.lng };
                m.anim = null;
                m.marker.setLngLat([m.dib.lng, m.dib.lat]);
            }
        }

        // ─────────────────────────────── eventos del nucleo ───────────────────────────────

        function sincronizarTodo() {
            if (!V.mapa || !E()) return;
            sincronizarCels();
            sincronizarDeposito();
            sincronizarParadas();
            actualizarFuentes();
            aplicarFiltros();
            ordenarZ();
            if (V.popParadaId != null) abrirPopParada(V.popParadaId);
        }

        function alDatos(d) {
            refrescarCargando();
            if (d && d.reinicio) frenarDeslizados();
            if (!V.mapa) return;
            sincronizarTodo();
            encuadreInicial();
        }

        function alPosicion(d) {
            const e = E();
            if (!e || !V.mapa || !d) return;
            const u = T.unidad(d.clave);
            if (!u) return;
            let m = V.cels.get(d.clave);
            if (!m || !u._enMapa) { sincronizarCels(); sincronizarDeposito(); m = V.cels.get(d.clave); if (!m) { actualizarPiso(); return; } pintarCel(m, u); actualizarPiso(); return; }
            const p = u._pos;
            if (p && d.mover === 'deslizar' && !menosMov() && d.durMs > 0) {
                m.anim = { desde: { lat: m.dib.lat, lng: m.dib.lng }, hasta: { lat: p.lat, lng: p.lng }, t0: perf(), dur: Math.max(1, d.durMs) };
                latir(m);
                arrancarCuadro();
            } else if (p && d.mover !== 'no') {
                m.anim = null;
                m.dib = { lat: p.lat, lng: p.lng };
                m.marker.setLngLat([p.lng, p.lat]);
                latir(m);
                actualizarPiso();
                seguirAhora(false);
                ordenarZ();
            }
            pintarCel(m, u);
            if (d.mover === 'no') actualizarPiso();
            if (V.tipClave === d.clave) mostrarTipCel(d.clave);
        }

        function alParada() {
            if (!V.mapa) return;
            sincronizarCels();
            sincronizarDeposito();
            sincronizarParadas();
            actualizarFuentes();
            aplicarFiltros();
            if (V.popParadaId != null) abrirPopParada(V.popParadaId);
        }

        function alSeleccion(d) {
            const e = E();
            if (!V.mapa || !e) return;
            clearTimeout(V.timerTeclado); V.timerTeclado = null;
            quitarTip();
            cerrarPopDeposito();
            sincronizarTodo();
            if (!d || d.clave == null) { encuadrarFlota(true); return; }
            const origen = d.origen;
            if (origen === 'mapa') encuadrarReparto(true, true);
            else if (origen === 'teclado') V.timerTeclado = setTimeout(() => { V.timerTeclado = null; encuadrarReparto(true, false); }, 250);
            else if (origen === 'datos') encuadrarReparto(false, false);
            else encuadrarReparto(true, false);
        }

        function alFoco(d) {
            if (!V.mapa) return;
            sincronizarParadas();
            actualizarFuentes();
            aplicarFiltros();
            ordenarZ();
            if (d && d.routeId != null) encuadrarReparto(true, false);
        }

        function alParadaAbierta(d) {
            if (!V.mapa) return;
            const id = d ? d.id : null;
            for (const m of V.pars.values()) ponerClase(m.el, 'r14t-abierta', m.id === id);
            if (id == null) { cerrarPopParada(); ordenarZ(); return; }
            abrirPopParada(id);
            ordenarZ();
            if (d.origen === 'mapa') {
                const x = T.parada(id);
                const c = x ? posicionDe(x.unidad.clave) : null;
                const pts = x ? [[Number(x.parada.lng), Number(x.parada.lat)]] : [];
                if (c) pts.push(c);
                if (!todosALaVista(pts)) irAParada(id);
            } else irAParada(id);
        }

        function alResalte(d) {
            const id = d ? d.id : null;
            for (const m of V.pars.values()) ponerClase(m.el, 'r14t-resaltada', m.id === id);
        }

        function alPrevia() {
            if (!V.mapa) return;
            sincronizarCels();
            aplicarFiltros();
            const e = E();
            ordenarZ();
            if (e && e.previa && V.cels.has(e.previa)) V.cels.get(e.previa).el.style.zIndex = '4500';
        }

        function alSeguir(d) {
            if (!V.mapa) return;
            if (d && d.si) seguirAhora(true);
        }

        function alCamara(d) {
            if (!V.mapa || !d) return;
            if (d.orden === 'flota') encuadrarFlota(true);
            else if (d.orden === 'centrar') centrar(d.dato);
            else if (d.orden === 'parada') irAParada(d.dato);
            else if (d.orden === 'vista3d') {
                marcarVista();
                V.mapa.easeTo({ pitch: d.dato ? CAM.vista3d.pitch : 0, bearing: 0, duration: dur(CAM.vista3d.duration) });
            }
        }

        function alCapas(d) {
            marcarCapas();
            if (!V.mapa) return;
            if (d && d.nombre === 'edificios' && V.esStandard && V.estiloListo) {
                try { V.mapa.setConfigProperty('basemap', 'show3dObjects', !!d.valor); } catch (_) { /* nada */ }
            }
            sincronizarTodo();
        }

        function alTema(d) {
            if (d && d.menosMovimiento) frenarDeslizados();
            if (!V.mapa || !d || d.oscuro === undefined) return;
            if (V.esStandard) {
                if (V.estiloListo) { try { V.mapa.setConfigProperty('basemap', 'lightPreset', d.oscuro ? 'night' : 'day'); } catch (_) { /* nada */ } }
            } else if (V.estilo === 'respaldo') {
                V.estiloListo = false;
                try { V.mapa.setStyle(d.oscuro ? ESTILO_OSCURO : ESTILO_CLARO, { diff: false }); } catch (_) { /* nada */ }
            }
        }

        function alTic() {
            if (!V.mapa) return;
            V.tics++;
            const e = E();
            if (!e) return;
            for (const [clave, m] of V.cels) { const u = T.unidad(clave); if (u) pintarCel(m, u); }
            const x = enFoco();
            if (x) for (const p of arr(x.viaje.paradas)) { const m = V.pars.get(p.id); if (m && p.estado === 'en_parada') pintarPar(m, p, x.viaje, x.unidad); }
            if (V.dep) sincronizarDeposito();
            if (V.raf == null) actualizarPiso();
            if (V.tics % 5 === 0) { const f = fuente('r14t-f-rastro'); if (f) f.setData(datosRastro()); }
            if (V.tipClave && V.tipClave.indexOf('p:') !== 0) mostrarTipCel(V.tipClave);
        }

        function alRastro() { const f = fuente('r14t-f-rastro'); if (f) f.setData(datosRastro()); }

        function ajustar() {
            if (!V.mapa) return;
            try { V.mapa.resize(); } catch (_) { /* nada */ }
        }

        function alFiltro() { if (V.mapa) { sincronizarCels(); } }
        function alApp(d) { if (!V.mapa || !d) return; const m = V.cels.get(d.clave); const u = T.unidad(d.clave); if (m && u) pintarCel(m, u); }

        const suscribir = (ev, fn) => V.desuscribir.push(T.en(ev, d => { if (V.vivo) fn(d); }));
        suscribir('datos', alDatos);
        suscribir('posicion', alPosicion);
        suscribir('parada', alParada);
        suscribir('app', alApp);
        suscribir('seleccion', alSeleccion);
        suscribir('foco', alFoco);
        suscribir('paradaAbierta', alParadaAbierta);
        suscribir('resalte', alResalte);
        suscribir('previa', alPrevia);
        suscribir('seguir', alSeguir);
        suscribir('camara', alCamara);
        suscribir('filtro', alFiltro);
        suscribir('capas', alCapas);
        suscribir('rastro', alRastro);
        suscribir('tic', alTic);
        suscribir('tema', alTema);
        suscribir('tamano', ajustar);
        suscribir('pared', ajustar);
        suscribir('pestana', ajustar);
        suscribir('leyenda', marcarLeyenda);

        // ─────────────────────────────── desmontar / diagnostico ───────────────────────────────

        function desarmarMapa() {
            if (V.raf != null) { G.cancelAnimationFrame(V.raf); V.raf = null; }
            if (V.rafVars != null) { G.cancelAnimationFrame(V.rafVars); V.rafVars = null; }
            clearTimeout(V.timerRespaldo); V.timerRespaldo = null;
            clearTimeout(V.timerTeclado); V.timerTeclado = null;
            quitarTip(); cerrarPopParada(); cerrarPopDeposito();
            for (const clave of Array.from(V.cels.keys())) quitarCel(clave);
            for (const id of Array.from(V.pars.keys())) quitarPar(id);
            if (V.dep) { try { V.dep.marker.remove(); } catch (_) { /* nada */ } V.dep = null; }
            if (V.mapa) { try { V.mapa.remove(); } catch (_) { /* nada */ } }
            V.mapa = null;
            V.estiloListo = false;
            if (V.lienzo && V.lienzo.parentNode) V.lienzo.parentNode.removeChild(V.lienzo);
            V.lienzo = null;
            V.menuCapas = V.ctrlCapas = V.botonVista = V.ley = V.leyPanel = V.leyBoton = null;
        }

        function desmontar() {
            if (!V.vivo) return;
            V.vivo = false;
            for (const q of V.desuscribir.splice(0)) { try { q(); } catch (_) { /* nada */ } }
            desarmarMapa();
            quitarCartel();
            mostrarCargando(false);
            for (const v of ['--r14t-3d', '--r14t-cos', '--r14t-giro']) elMapa.style.removeProperty(v);
        }

        function diagnostico() {
            const m = V.mapa;
            let capas = [], fuentes = 0, lineas = 0, pitch = null, zoom = null;
            if (m) {
                try {
                    const st = m.getStyle();
                    capas = arr(st && st.layers).filter(l => String(l.id).indexOf('r14t-') === 0).map(l => ({ id: l.id, type: l.type }));
                    fuentes = Object.keys((st && st.sources) || {}).filter(k => k.indexOf('r14t-') === 0).length;
                    lineas = capas.filter(l => l.type !== 'circle').length;
                } catch (_) { /* estilo cargando */ }
                pitch = Math.round(m.getPitch() * 10) / 10;
                zoom = Math.round(m.getZoom() * 100) / 100;
            }
            return {
                cargado: !!(m && V.estiloListo),
                estilo: V.estilo,
                marcadores: V.cels.size + V.pars.size + (V.dep ? 1 : 0),
                capas, fuentes, lineas, pitch, zoom,
                animando: V.raf != null,
            };
        }

        refrescarCargando();
        iniciar();

        return { desmontar, ajustar, diagnostico };
    }

    G.R14TorreMapa = { __version: 1, montar };
})();
