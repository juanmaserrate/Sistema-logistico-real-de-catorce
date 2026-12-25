/* ============================================================================
 * R14 — TORRE DE CONTROL 3D: LA DEMOSTRACIÓN (fuente simulada)
 * ============================================================================
 * Paquete E del plan (docs/torre-3d/PLAN.md, secciones 5, 6.3 y 8).
 *
 * Expone window.R14TorreDemo = {
 *     __version: 1,
 *     escenarioEn(t, opciones),  // función pura: la RespuestaTorre del segundo simulado t (0 a 180)
 *     crearFuente(opciones),     // una fuente (6.3) con nombre 'demo', reloj() y los mandos de la demo
 *     DURACION_SEG: 180,
 *     GUION                      // las marcas del guion (8.5), para las pruebas
 * }
 *
 * - Todo es inventado y se nota: "DEMO ALFA", "ESCUELA DEMO 5", "DEMO 03"...
 * - No hace fetch ni abre socket. Al cargarse no toca document (se puede
 *   cargar con require() en Node: server/scripts/probar_torre_demo.js).
 * - Con { salud: true } trae además lo de la ronda 1 (server/src/contratosTorre.ts):
 *   salud, frescura, alertas y calidad, más cuatro repartos (R26 a R29) con los casos que
 *   faltaban. Sin eso, la respuesta es la de siempre (sirve para probar un servidor viejo).
 * - Los números del escenario (8.3, 8.4, 8.5) son las respuestas correctas de
 *   la prueba de usuario (11.3). Los conteos, la señal, la situación y la
 *   próxima parada se CALCULAN con las reglas de 5.4 y 5.5 a partir de las
 *   paradas y de los puntos de GPS simulados; no están escritos a mano.
 * ========================================================================= */
(function () {
    'use strict';

    var G = (typeof window !== 'undefined') ? window : globalThis;
    if (G.R14TorreDemo && G.R14TorreDemo.__version) return;   // ya cargado

    // ─────────────────────────────── Constantes ───────────────────────────────

    var BASE_MS = Date.parse('2031-03-12T13:05:20.000Z');   // 10:05:20 de Buenos Aires
    var DIA = '2031-03-12';
    var DURACION_SEG = 180;
    var BA_MS = 3 * 3600 * 1000;                            // Buenos Aires = UTC−3 fijo
    var INICIO_DIA_SEG = 10 * 3600 + 5 * 60 + 20;           // 10:05:20 en segundos del día

    var GPS = { intervaloSeg: 2, distanciaM: 5 };
    var DEPOSITO = { lat: -34.8353338, lng: -58.4233261, radioM: 300 };
    var REGLAS = {
        radioParadaM: 150, vivoSeg: 20, demoradoSeg: 90, quietoM: 15, saltoM: 300,
        rastroMin: 6, rastroEspacioM: 30, rastroMax: 50
    };
    // Los de 5.4 (mismos nombres que server/src/torreEnVivo.ts)
    var PRECISION_EXCELENTE_M = 15;
    var PRECISION_BUENA_M = 35;
    var VIVO_SEG = 20;
    var DEMORADO_SEG = 90;
    var QUIETO_MS = 2;
    var DETENIDO_NORMAL_MIN = 15;
    var DETENIDO_MAXIMO_MIN = 40;
    var DEMORA_BUENA_SEG = 10;
    var DEMORA_DEBIL_SEG = 30;
    var CORTE_SEG = 30;
    var CORTE_M = 150;
    var SIN_GPS_TRAS_MARCA_MIN = 10;
    var RADIO_PARADA_M = 150;
    var MARCA_LEJOS_M = 300;
    var FACTOR_CALLES = 1.35;
    var VELOCIDAD_CIUDAD_KMH = 22;

    var MUCHO = 1e7;                                        // "para siempre" en segundos simulados
    var KMH = 1 / 3.6;

    // ─────────────────────────────── Utilidades ───────────────────────────────

    /** Azar con semilla fija (8.2): misma semilla = mismos números, siempre. */
    function mulberry32(a) {
        return function () {
            a |= 0; a = a + 0x6D2B79F5 | 0;
            var t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    function rad(x) { return x * Math.PI / 180; }

    function distanciaM(a, b) {
        var dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
        var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(s)));
    }

    function rumboDe(a, b) {
        var y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
        var x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
            Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }

    function desplazar(p, rumbo, m) {
        var b = rad(rumbo);
        return {
            lat: p.lat + m * Math.cos(b) / 111320,
            lng: p.lng + m * Math.sin(b) / (111320 * Math.cos(rad(p.lat)))
        };
    }

    /** El punto que está a `m` metros de `a`, yendo hacia `b`. */
    function haciaA(a, b, m) {
        var L = distanciaM(a, b);
        if (L <= 0) return { lat: a.lat, lng: a.lng };
        var f = m / L;
        return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
    }

    /** Distancia de p al segmento a-b (en metros, plano local: alcanza para unos km). */
    function distanciaASegmento(p, a, b) {
        var kx = 111320 * Math.cos(rad(p.lat)), ky = 111320;
        var ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky;
        var bx = (b.lng - p.lng) * kx, by = (b.lat - p.lat) * ky;
        var dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
        var f = L2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
        var x = ax + dx * f, y = ay + dy * f;
        return Math.sqrt(x * x + y * y);
    }

    function redondear(n, dec) { var k = Math.pow(10, dec); return Math.round(n * k) / k; }
    function dos(n) { return (n < 10 ? '0' : '') + n; }
    function iso(seg) { return new Date(BASE_MS + Math.round(seg * 1000)).toISOString(); }
    function segDeIso(s) { return (Date.parse(s) - BASE_MS) / 1000; }

    /** Segundos simulados de una hora "HH:MM" de Buenos Aires de ese día. */
    function seg(hhmm) {
        var p = hhmm.split(':');
        return Number(p[0]) * 3600 + Number(p[1]) * 60 - INICIO_DIA_SEG;
    }

    function horaCorta(segSim) {
        var d = new Date(BASE_MS + Math.round(segSim * 1000) - BA_MS);
        return dos(d.getUTCHours()) + ':' + dos(d.getUTCMinutes());
    }

    function horaLarga(segSim) {
        var d = new Date(BASE_MS + Math.floor(segSim * 1000) - BA_MS);
        return dos(d.getUTCHours()) + ':' + dos(d.getUTCMinutes()) + ':' + dos(d.getUTCSeconds());
    }

    /** {N} min de 5.5: minutos enteros hacia abajo; desde 60, "{H} h {MM} min". */
    function minutosTxt(s) {
        var n = Math.floor(Math.max(0, s) / 60);
        if (n < 60) return n + ' min';
        return Math.floor(n / 60) + ' h ' + dos(n % 60) + ' min';
    }
    function haceTxt(s) { return s < 60 ? 'recién' : 'hace ' + minutosTxt(s); }
    function detenidoTxt(s) { return s < 60 ? 'Detenido recién' : 'Detenido hace ' + minutosTxt(s); }

    function distanciaTxt(m) {
        if (m < 1000) return Math.round(m) + ' m';
        return (Math.round(m / 100) / 10).toFixed(1).replace('.', ',') + ' km';
    }
    function tiempoTxt(etaMin) { return etaMin === 1 ? '1 min' : 'unos ' + etaMin + ' min'; }

    function textoDeMotivo(codigo) {
        var c = String(codigo || '').trim();
        var t = {
            no_habia_nadie: 'No había nadie', local_cerrado: 'Local cerrado',
            direccion_incorrecta: 'Dirección incorrecta', rechaza_recepcion: 'Rechazó la recepción',
            sin_lugar_descarga: 'No pudo estacionar o descargar', calle_cortada: 'Calle cortada',
            pidio_mas_tarde: 'Pidieron volver más tarde', otro: 'Otro motivo', sin_motivo: 'Sin motivo cargado'
        };
        if (!c) return 'Sin motivo cargado';
        if (t[c]) return t[c];
        var s = c.split('_').join(' ');
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    function nombreParada(g) {
        var r = g % 3;
        return (r === 1 ? 'ESCUELA DEMO ' : r === 2 ? 'JARDIN DEMO ' : 'CENTRO DEMO ') + g;
    }

    function localidad(p) {
        var b = rumboDe(DEPOSITO, p);
        if (b >= 315 || b < 30) return 'Lomas de Zamora';
        if (b < 120) return 'Adrogué';
        if (b < 240) return 'Longchamps';
        return 'Burzaco';
    }

    function mediana(xs) {
        if (!xs.length) return null;
        var a = xs.slice().sort(function (x, y) { return x - y; });
        var m = Math.floor(a.length / 2);
        return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
    }

    // ─────────────────────────────── El modelo fijo ───────────────────────────────
    // Se arma una sola vez (mulberry32(14)). Tiempos en segundos simulados: 0 = 10:05:20.

    var MODELO = null;
    function modelo() { if (!MODELO) MODELO = armarModelo(); return MODELO; }

    function armarModelo() {
        var rng = mulberry32(14);

        /** n paradas en caminata desde el depósito: tramos de 2,2 a 3,2 km, entre 1,5 y 9,5 km del
         *  depósito y (salvo el primer tramo) sin pasar a menos de 800 m del depósito. */
        function caminata(n) {
            var pts = [], prev = { lat: DEPOSITO.lat, lng: DEPOSITO.lng };
            for (var i = 0; i < n; i++) {
                var p = null;
                for (var k = 0; k < 80; k++) {
                    p = desplazar(prev, rng() * 360, 2200 + rng() * 1000);
                    var d = distanciaM(DEPOSITO, p);
                    if (d < 1500 || d > 9500) continue;
                    if (i > 0 && distanciaASegmento(DEPOSITO, prev, p) < 800) continue;
                    break;
                }
                pts.push(p);
                prev = p;
            }
            return pts;
        }

        function armarViaje(routeId, reparto, unidad, vuelta, gDesde, n) {
            var pts = caminata(n), paradas = [];
            for (var i = 0; i < n; i++) {
                var g = gDesde + i, p = pts[i];
                paradas.push({
                    id: 50000 + g, g: g, orden: i + 1, ordenPlan: i + 1,
                    nombre: nombreParada(g),
                    direccion: 'Calle Demo ' + (100 + g * 7) + ', ' + localidad(p),
                    lat: redondear(p.lat, 6), lng: redondear(p.lng, 6),
                    _p: p,                               // dónde está de verdad (aunque no se publique)
                    esDeposito: false, ruta: null,
                    base: { estado: 'pendiente', llegada: null, salida: null, motivo: null, intentos: 0, marcadaAM: null }
                });
            }
            return {
                routeId: routeId, tripId: routeId + 6000, reparto: reparto, unidad: unidad, vuelta: vuelta,
                rutas: [reparto], reordenado: false, inicio: null, fin: null, paradas: paradas
            };
        }

        function paradaDeposito(id, orden) {
            return {
                id: id, g: null, orden: orden, ordenPlan: orden, nombre: 'DEPÓSITO DEMO',
                direccion: 'Calle Demo 1, Burzaco', lat: DEPOSITO.lat, lng: DEPOSITO.lng,
                _p: { lat: DEPOSITO.lat, lng: DEPOSITO.lng }, esDeposito: true, ruta: null,
                base: { estado: 'pendiente', llegada: null, salida: null, motivo: null, intentos: 0, marcadaAM: null }
            };
        }

        /** Marca entregadas las paradas [0, n) con horas hacia atrás desde `ultimaSalida`. */
        function historial(viaje, n, ultimaSalida, espaciadoMin) {
            for (var i = 0; i < n; i++) {
                var b = viaje.paradas[i].base;
                b.estado = 'entregada';
                b.salida = Math.round(ultimaSalida - (n - 1 - i) * espaciadoMin * 60);
                b.llegada = b.salida - 7 * 60;
                b.marcadaAM = 12 + (viaje.paradas[i].g * 7) % 40;
            }
            if (n > 0) viaje.inicio = viaje.paradas[0].base.llegada - 20 * 60;
        }

        /** Primer múltiplo de la fase que cae en `desde` o después. */
        function fase(desde, ref, cada) { return ref + cada * Math.ceil((desde - ref) / cada); }

        function unidad(o) {
            var nombre = o.nombre;   // 'alfa'
            var u = {
                clave: 'u-demo-' + nombre, driverId: 'demo-' + nombre,
                chofer: o.chofer, usuarioApp: 'demo.' + nombre, vehiculo: o.vehiculo,
                auxiliares: o.auxiliares || [], dePrueba: false,
                deviceId: o.sinCelular ? null : 'demo-cel-' + nombre,
                etiqueta: o.sinCelular ? null : o.chofer,
                celularesHoy: o.sinCelular ? 0 : 1,
                seguimientoCerrado: !!o.seguimientoCerrado,
                appBase: !!o.app,
                acc: o.acc == null ? 10 : o.acc, demora: o.demora == null ? 1 : o.demora,
                semilla: o.semilla,
                viajes: o.viajes, tray: o.tray || [], emis: o.emis || [],
                delDia: o.delDia || null, extra: !!o.extra,
                caso: !!o.caso, cel: o.cel || {}
            };
            return u;
        }

        var V30 = 30 * KMH, unidades = [], L, P, t0;

        // R3 · DEMO ALFA — andando a 30 km/h; llega a JARDIN DEMO 5 a los 12 s
        var vA = armarViaje(9001, 'R3', 'SAE DEMO', 1, 1, 12); P = vA.paradas;
        L = distanciaM(P[3]._p, P[4]._p); t0 = 12 - L / V30;
        historial(vA, 4, t0, 25);
        unidades.push(unidad({
            nombre: 'alfa', chofer: 'DEMO ALFA', vehiculo: 'DEMO 03', app: true, acc: 8, semilla: 1,
            viajes: [vA],
            tray: [
                { ta: t0, tb: 12, de: P[3]._p, a: P[4]._p },
                { ta: 12, tb: 20, de: P[4]._p, a: P[4]._p },
                { ta: 20, tb: 20 + distanciaM(P[4]._p, P[5]._p) / V30, de: P[4]._p, a: P[5]._p }
            ],
            emis: [{ desde: fase(t0, -2.5, 2), hasta: 11.5, cada: 2 }, { desde: 20.5, hasta: MUCHO, cada: 2 }],
            delDia: { puntos: 4310, cortes: 0, minSinDatos: 0 }
        }));

        // R7 · DEMO BRAVO — en ESCUELA DEMO 16 desde hace 6 min; entrega a los 45 s
        var vB = armarViaje(9002, 'R7', 'SAE DEMO', 1, 13, 10); P = vB.paradas;
        vB.paradas.push(paradaDeposito(59002, 11));
        L = distanciaM(P[2]._p, P[3]._p); t0 = -360 - L / V30;
        historial(vB, 3, t0, 25);
        P[3].base.estado = 'en_parada'; P[3].base.llegada = -360; P[3].base.marcadaAM = 15;
        unidades.push(unidad({
            nombre: 'bravo', chofer: 'DEMO BRAVO', vehiculo: 'DEMO 07', app: true, acc: 18, semilla: 2,
            auxiliares: ['DEMO AUXILIAR UNO'], viajes: [vB],
            tray: [
                { ta: t0, tb: -360, de: P[2]._p, a: P[3]._p },
                { ta: -360, tb: 45, de: P[3]._p, a: P[3]._p },
                { ta: 45, tb: 45 + distanciaM(P[3]._p, P[4]._p) / V30, de: P[3]._p, a: P[4]._p }
            ],
            emis: [
                { desde: fase(t0, -361.5, 2), hasta: -361.5, cada: 2 },
                { desde: -341, hasta: -341, cada: 1 },
                { desde: 45, hasta: MUCHO, cada: 2 }
            ],
            delDia: { puntos: 3890, cortes: 0, minSinDatos: 1 }
        }));

        // R12 · DEMO CHARLIE — andando a 12 km/h, un punto cada 9 s, precisión 42 m
        var V12 = 12 * KMH;
        var vC = armarViaje(9003, 'R12', 'SAE DEMO', 1, 23, 9); P = vC.paradas;
        L = distanciaM(P[1]._p, P[2]._p); t0 = -(L - 1500) / V12;
        historial(vC, 2, t0, 30);
        unidades.push(unidad({
            nombre: 'charlie', chofer: 'DEMO CHARLIE', vehiculo: 'DEMO 12', app: true, acc: 42, demora: 2, semilla: 3,
            viajes: [vC],
            tray: [{ ta: t0, tb: t0 + L / V12, de: P[1]._p, a: P[2]._p }],
            emis: [{ desde: fase(t0, -7, 9), hasta: MUCHO, cada: 9 }],
            delDia: { puntos: 1210, cortes: 2, minSinDatos: 3 }
        }));

        // R15 · DEMO DELTA — sin señal hace 12 min (cortado); vuelve a los 70 s, 900 m más adelante;
        // deja de mandar a los 150 s
        var vD = armarViaje(9004, 'R15', 'SAE DEMO', 1, 32, 10); P = vD.paradas;
        L = distanciaM(P[3]._p, P[4]._p);
        var corte = haciaA(P[4]._p, P[3]._p, 2100), vuelve = haciaA(P[4]._p, P[3]._p, 1200);
        t0 = -720 - (L - 2100) / V30;
        historial(vD, 4, t0, 25);
        unidades.push(unidad({
            nombre: 'delta', chofer: 'DEMO DELTA', vehiculo: 'DEMO 15', app: false, acc: 7, semilla: 4,
            viajes: [vD],
            tray: [
                { ta: t0, tb: -720, de: P[3]._p, a: corte },        // el último punto (-721) va andando
                { ta: -720, tb: 69, de: corte, a: corte },
                { ta: 69, tb: 69 + 1200 / V30, de: vuelve, a: P[4]._p }
            ],
            emis: [{ desde: fase(t0, -721, 2), hasta: -721, cada: 2 }, { desde: 69, hasta: 149, cada: 2 }],
            delDia: { puntos: 2950, cortes: 1, minSinDatos: 12 }
        }));

        // R5 · DEMO FOXTROT — el de todos los casos; quieto hace 4 min junto a JARDIN DEMO 53
        var vF = armarViaje(9005, 'R5', 'SAE DEMO', 1, 50, 8); P = vF.paradas;
        vF.reordenado = true;
        P[5].ordenPlan = 7; P[6].ordenPlan = 6;
        P[0].base = { estado: 'entregada', llegada: seg('08:52'), salida: seg('08:59'), motivo: null, intentos: 0, marcadaAM: 24 };
        P[1].base = { estado: 'no_entregada', llegada: seg('09:10'), salida: seg('09:13'), motivo: 'local_cerrado', intentos: 0, marcadaAM: 31 };
        P[2].base = { estado: 'entregada', llegada: seg('09:31'), salida: seg('09:40'), motivo: null, intentos: 0, marcadaAM: 408 };
        P[7].base = { estado: 'pospuesta', llegada: null, salida: null, motivo: 'no_habia_nadie', intentos: 1, marcadaAM: null };
        P[4].lat = null; P[4].lng = null; P[4].direccion = null;     // CENTRO DEMO 54: sin ubicación
        vF.inicio = seg('08:30');
        var cerca = haciaA(P[3]._p, P[2]._p, 40);
        L = distanciaM(P[2]._p, cerca); t0 = -240 - L / V30;
        unidades.push(unidad({
            nombre: 'foxtrot', chofer: 'DEMO FOXTROT', vehiculo: 'DEMO 05', app: true, acc: 22, semilla: 5,
            viajes: [vF],
            tray: [
                { ta: seg('09:40'), tb: t0, de: P[2]._p, a: P[2]._p },
                { ta: t0, tb: -240, de: P[2]._p, a: cerca },
                { ta: -240, tb: MUCHO, de: cerca, a: cerca }
            ],
            emis: [{ desde: fase(t0, -241, 2), hasta: -241, cada: 2 }, { desde: -231, hasta: -231, cada: 1 }],
            delDia: { puntos: 3302, cortes: 0, minSinDatos: 2 }
        }));

        // R9 · DEMO ECO — GPS apagado hace 25 min; marcó una parada hace 3 min; entrega a los 100 s
        var vE = armarViaje(9006, 'R9', 'SAE DEMO', 1, 42, 8); P = vE.paradas;
        L = distanciaM(P[1]._p, P[2]._p); t0 = -1501 - (L - 800) / V30;
        historial(vE, 2, t0, 25);
        P[2].base = { estado: 'entregada', llegada: -600, salida: -180, motivo: null, intentos: 0, marcadaAM: 20 };
        unidades.push(unidad({
            nombre: 'eco', chofer: 'DEMO ECO', vehiculo: 'DEMO 09', app: true, acc: 11, semilla: 6,
            viajes: [vE],
            tray: [{ ta: t0, tb: t0 + L / V30, de: P[1]._p, a: P[2]._p }],
            emis: [{ desde: fase(t0, -1501, 2), hasta: -1501, cada: 2 }],
            delDia: { puntos: 1544, cortes: 1, minSinDatos: 25 }
        }));

        // R18 · DEMO GOLF — sin salir, en el depósito; sale a los 120 s hacia ESCUELA DEMO 58
        var vG = armarViaje(9007, 'R18', 'SAE DEMO', 1, 58, 11); P = vG.paradas;
        var enDep = haciaA(DEPOSITO, P[0]._p, 295);
        unidades.push(unidad({
            nombre: 'golf', chofer: 'DEMO GOLF', vehiculo: 'DEMO 18', app: true, acc: 9, semilla: 7,
            viajes: [vG],
            tray: [
                { ta: -MUCHO, tb: 120, de: enDep, a: enDep },
                { ta: 120, tb: 120 + distanciaM(enDep, P[0]._p) / V30, de: enDep, a: P[0]._p }
            ],
            emis: [{ desde: -3121, hasta: -3121, cada: 1 }, { desde: 119, hasta: MUCHO, cada: 2 }],
            delDia: { puntos: 0, cortes: 0, minSinDatos: 0 }
        }));

        // R22 · DEMO HOTEL — terminó a las 09:40
        var vH = armarViaje(9008, 'R22', 'SAE DEMO', 1, 69, 6); P = vH.paradas;
        historial(vH, 6, seg('09:40'), 25);
        vH.fin = seg('09:40');
        unidades.push(unidad({
            nombre: 'hotel', chofer: 'DEMO HOTEL', vehiculo: 'DEMO 22', app: false, acc: 12, semilla: 8,
            seguimientoCerrado: true, viajes: [vH],
            tray: [{ ta: -MUCHO, tb: MUCHO, de: P[5]._p, a: P[5]._p }],
            emis: [{ desde: seg('09:40') - 1, hasta: seg('09:40') - 1, cada: 1 }],
            delDia: { puntos: 3605, cortes: 0, minSinDatos: 0 }
        }));

        // CDI · DEMO INDIA — viaje 1 "R20" terminado (07:10 a 09:15); viaje 2 "CDI" en curso sin fichar
        var V25 = 25 * KMH;
        var vI1 = armarViaje(9009, 'R20', 'SAE DEMO', 1, 75, 4);
        var horasR20 = ['07:30', '07:55', '08:25', '08:50'];
        for (var h = 0; h < 4; h++) {
            vI1.paradas[h].base = {
                estado: 'entregada', llegada: seg(horasR20[h]), salida: seg(horasR20[h]) + 8 * 60,
                motivo: null, intentos: 0, marcadaAM: 15 + h * 6
            };
        }
        vI1.inicio = seg('07:10'); vI1.fin = seg('09:15');
        var vI2 = armarViaje(9010, 'CDI', 'CDI DEMO', 2, 79, 5); P = vI2.paradas;
        L = distanciaM(P[0]._p, P[1]._p); t0 = -(L - 1800) / V25;
        P[0].base = { estado: 'entregada', llegada: Math.round(t0) - 8 * 60, salida: Math.round(t0), motivo: null, intentos: 0, marcadaAM: 17 };
        unidades.push(unidad({
            nombre: 'india', chofer: 'DEMO INDIA', vehiculo: 'DEMO 20', app: true, acc: 6, semilla: 9,
            viajes: [vI1, vI2],
            tray: [{ ta: t0, tb: t0 + L / V25, de: P[0]._p, a: P[1]._p }],
            emis: [{ desde: fase(t0, -1.5, 2), hasta: MUCHO, cada: 2 }],
            delDia: { puntos: 5980, cortes: 0, minSinDatos: 0 }
        }));

        // R14 · DEMO JULIET — marcó una parada hace 40 min; hoy no mandó ubicación
        var vJ = armarViaje(9011, 'R14', 'SAE DEMO', 1, 84, 7); P = vJ.paradas;
        P[0].base = { estado: 'entregada', llegada: -2880, salida: -2400, motivo: null, intentos: 0, marcadaAM: 26 };
        vJ.inicio = -2880 - 20 * 60;
        unidades.push(unidad({
            nombre: 'juliet', chofer: 'DEMO JULIET', vehiculo: 'DEMO 14', app: false, sinCelular: true, semilla: 10,
            viajes: [vJ], tray: [], emis: [],
            delDia: { puntos: 0, cortes: 0, minSinDatos: 0 }
        }));

        // Con &flota=25: 15 repartos más, andando, señal excelente (8.4)
        var EXTRAS = [1, 2, 4, 6, 8, 10, 11, 13, 16, 17, 19, 21, 23, 24, 25];
        for (var i = 0; i < EXTRAS.length; i++) {
            var n = EXTRAS[i], hechas = (n % 10) + 5;
            var vX = armarViaje(9101 + i, 'R' + n, 'SAE DEMO', 1, 91 + i * 24, 24); P = vX.paradas;
            L = distanciaM(P[hechas - 1]._p, P[hechas]._p); t0 = -(L - 2000) / V30;
            historial(vX, hechas, t0, Math.min(25, Math.floor(150 / hechas)));
            var ux = unidad({
                nombre: 'extra-' + n, chofer: 'DEMO EXTRA ' + (i + 1), vehiculo: 'DEMO ' + dos(n),
                app: true, acc: 5 + (n % 5), semilla: 100 + n, extra: true, viajes: [vX],
                tray: [{ ta: t0, tb: t0 + L / V30, de: P[hechas - 1]._p, a: P[hechas]._p }],
                emis: [{ desde: fase(t0, -1 - (i % 2), 2), hasta: MUCHO, cada: 2 }],
                delDia: { puntos: 2000 + n * 97, cortes: 0, minSinDatos: 0 }
            });
            unidades.push(ux);
        }

        // Con { salud: true }: los casos del celular que no estaban arriba
        /** Anda hasta `hasta` y ahí queda (quieto o sin mandar más). */
        function casoCelular(o) {
            var v = armarViaje(o.routeId, o.reparto, 'SAE DEMO', 1, o.g, 8), Q = v.paradas;
            var lugar = haciaA(Q[2]._p, Q[1]._p, 1100), largo = distanciaM(Q[1]._p, lugar), t1 = o.hasta - largo / V30;
            historial(v, 2, t1, 25);
            unidades.push(unidad({
                nombre: o.nombre, chofer: 'DEMO ' + o.nombre.toUpperCase(), vehiculo: 'DEMO ' + o.reparto.slice(1),
                app: o.app, acc: 9, semilla: o.g, caso: true, cel: o.cel, viajes: [v],
                tray: [{ ta: t1, tb: o.hasta, de: Q[1]._p, a: lugar }, { ta: o.hasta, tb: MUCHO, de: lugar, a: lugar }],
                emis: [{ desde: fase(t1, o.hasta - 1, 2), hasta: o.hasta - 1, cada: 2 }].concat(o.quieto ? [{ desde: o.hasta + 1, hasta: o.hasta + 1, cada: 1 }] : []),
                delDia: { puntos: 1800, cortes: 0, minSinDatos: 0 }
            }));
        }
        casoCelular({ nombre: 'lima', reparto: 'R26', routeId: 9201, g: 500, hasta: -360, quieto: true, app: true });
        casoCelular({ nombre: 'mike', reparto: 'R27', routeId: 9202, g: 510, hasta: -121, app: false, cel: { sinLatido: true } });
        casoCelular({ nombre: 'noviembre', reparto: 'R28', routeId: 9203, g: 520, hasta: -480, app: true, cel: { gps: false, seMovio: true } });
        casoCelular({ nombre: 'papa', reparto: 'R29', routeId: 9204, g: 530, hasta: -1020, quieto: true, app: true });
        // El estado del celular de los de siempre (los que no están: todo bien)
        var CELULARES = {
            charlie: { permiso: 'en_uso' }, delta: { sinLatido: true }, eco: { ubicacion: false, sinLatido: true },
            india: { viejo: true }, juliet: { permiso: 'no', sinLatido: true }, hotel: { sinLatido: true }
        };
        unidades.forEach(function (u) { var c = CELULARES[u.clave.slice(7)]; if (c) u.cel = c; });

        // Celular sin viaje "Reparto 31", en el depósito
        var sinViaje = {
            clave: 'd-demo-31', deviceId: 'demo-31', driverId: 'demo-reparto31',
            etiqueta: 'Reparto 31', usuarioApp: 'demo.reparto31', dePrueba: false,
            lugar: desplazar(DEPOSITO, 200, 60), hora: -30, demora: 1, acc: 14
        };

        var sinCelular = {
            tripId: 15999, reparto: 'LIBRE', chofer: 'DEMO KILO', vehiculo: 'DEMO 11',
            unidad: 'SAE DEMO', estadoViaje: 'PENDING', motivo: 'manual'
        };

        var porClave = {};
        for (var j = 0; j < unidades.length; j++) porClave[unidades[j].clave] = unidades[j];
        return { unidades: unidades, porClave: porClave, sinViaje: sinViaje, sinCelular: sinCelular };
    }

    // ─────────────────────────────── El guion (8.5) ───────────────────────────────

    var GUION = [
        { t: 12, tipo: 'parada', clave: 'u-demo-alfa', paradaId: 50005, status: 'ARRIVED' },
        { t: 20, tipo: 'parada', clave: 'u-demo-alfa', paradaId: 50005, status: 'COMPLETED' },
        { t: 45, tipo: 'parada', clave: 'u-demo-bravo', paradaId: 50016, status: 'COMPLETED' },
        { t: 70, tipo: 'app', clave: 'u-demo-delta', conectada: true },
        { t: 100, tipo: 'parada', clave: 'u-demo-eco', paradaId: 50045, status: 'COMPLETED' },
        { t: 120, tipo: 'salida', clave: 'u-demo-golf', routeId: 9007 }
    ];

    /** Estado de una parada en el segundo t (lo de base + las marcas del guion hasta t). */
    function paradaEn(p, t) {
        var b = p.base;
        var r = { estado: b.estado, llegada: b.llegada, salida: b.salida, motivo: b.motivo, intentos: b.intentos, marcadaAM: b.marcadaAM };
        for (var i = 0; i < GUION.length; i++) {
            var e = GUION[i];
            if (e.tipo !== 'parada' || e.paradaId !== p.id || e.t > t) continue;
            if (e.status === 'ARRIVED') { r.estado = 'en_parada'; r.llegada = e.t; r.marcadaAM = 18; }
            else if (e.status === 'COMPLETED') {
                r.estado = 'entregada'; r.salida = e.t;
                if (r.llegada == null) r.llegada = e.t;
                if (r.marcadaAM == null) r.marcadaAM = 22;
            }
        }
        return r;
    }

    function appEn(u, t) {
        var si = u.appBase;
        for (var i = 0; i < GUION.length; i++) {
            var e = GUION[i];
            if (e.tipo === 'app' && e.clave === u.clave && e.t <= t) si = e.conectada;
        }
        return si;
    }

    function inicioEn(u, viaje, t) {
        var ini = viaje.inicio;
        for (var i = 0; i < GUION.length; i++) {
            var e = GUION[i];
            if (e.tipo === 'salida' && e.routeId === viaje.routeId && e.t <= t) ini = e.t;
        }
        return (ini != null && ini <= t) ? ini : null;
    }

    // ─────────────────────────────── GPS simulado ───────────────────────────────

    function tramoEn(u, h) {
        // El tramo que contiene h (ta ≤ h < tb); en el borde final, el último que termina ahí.
        var tr = u.tray, elegido = null, i;
        for (i = 0; i < tr.length && !elegido; i++) if (tr[i].ta <= h && h < tr[i].tb) elegido = tr[i];
        for (i = 0; i < tr.length && !elegido; i++) if (tr[i].ta <= h && h <= tr[i].tb) elegido = tr[i];
        if (!elegido) {
            if (!tr.length) return null;
            elegido = h < tr[0].ta ? { ta: h, tb: h, de: tr[0].de, a: tr[0].de } : { ta: h, tb: h, de: tr[tr.length - 1].a, a: tr[tr.length - 1].a };
        }
        return elegido;
    }

    /** El punto de GPS de la hora h: lugar (con temblor de ±4 m), velocidad en m/s y rumbo. */
    function puntoEn(u, h) {
        var tr = tramoEn(u, h);
        var L = distanciaM(tr.de, tr.a), dur = tr.tb - tr.ta;
        var f = dur > 0 ? Math.max(0, Math.min(1, (h - tr.ta) / dur)) : 1;
        var p = { lat: tr.de.lat + (tr.a.lat - tr.de.lat) * f, lng: tr.de.lng + (tr.a.lng - tr.de.lng) * f };
        var r = mulberry32((u.semilla * 100003 + Math.round(h * 2)) | 0);
        p = desplazar(p, r() * 360, r() * 4);
        var v = (dur > 0 && L > 1) ? L / dur : 0;
        return { h: h, lat: p.lat, lng: p.lng, v: v, rumbo: v >= QUIETO_MS ? Math.round(rumboDe(tr.de, tr.a)) % 360 : null, tramo: tr };
    }

    /** Horas de los puntos que ya llegaron al servidor en el segundo t, con hora entre h0 y t. */
    function horasConocidas(u, h0, t) {
        var hs = [], tope = t - u.demora;
        for (var i = 0; i < u.emis.length; i++) {
            var w = u.emis[i];
            var desde = Math.max(w.desde, h0), hasta = Math.min(w.hasta, tope);
            if (hasta < desde) continue;
            var k0 = Math.ceil((desde - w.desde) / w.cada - 1e-9), k1 = Math.floor((hasta - w.desde) / w.cada + 1e-9);
            for (var k = k0; k <= k1; k++) hs.push(w.desde + k * w.cada);
        }
        hs.sort(function (a, b) { return a - b; });
        return hs;
    }

    function ultimaHora(u, t) {
        var tope = t - u.demora, mejor = null;
        for (var i = 0; i < u.emis.length; i++) {
            var w = u.emis[i];
            if (w.desde > tope) continue;
            var k = Math.floor((Math.min(w.hasta, tope) - w.desde) / w.cada + 1e-9);
            var h = w.desde + k * w.cada;
            if (mejor == null || h > mejor) mejor = h;
        }
        return mejor;
    }

    function posicionDe(u, t, routeId) {
        var h = ultimaHora(u, t);
        if (h == null) return null;
        var p = puntoEn(u, h);
        return {
            punto: p,
            posicion: {
                lat: redondear(p.lat, 6), lng: redondear(p.lng, 6),
                precisionM: u.acc, velocidadKmh: Math.round(p.v * 3.6), rumbo: p.rumbo,
                hora: iso(h), recibido: iso(h + u.demora),
                edadSeg: Math.max(0, Math.round(t - (h + u.demora))),
                routeId: routeId
            }
        };
    }

    function movimientoDe(u, t, pp) {
        if (!pp) return { estado: 'sin_datos', venia: null, desde: null, _desdeSeg: null };
        var p = pp.punto, edad = t - (p.h + u.demora);
        var venia = p.v < QUIETO_MS ? 'quieto' : 'andando';
        var estado;
        if (edad <= VIVO_SEG) estado = p.v >= 1.5 ? 'en_movimiento' : 'detenido';
        else estado = venia === 'quieto' ? 'detenido' : 'sin_datos';
        // desde: si el último punto cae en un tramo quieto, desde que empezó ese tramo; si no, la hora del punto.
        var desde = null;
        if (estado === 'detenido') {
            var tr = p.tramo, quieto = tr.de.lat === tr.a.lat && tr.de.lng === tr.a.lng;
            desde = (quieto && tr.ta > -MUCHO / 2) ? tr.ta : p.h;
        }
        return { estado: estado, venia: venia, desde: desde == null ? null : iso(desde), _desdeSeg: desde };
    }

    function rastroDe(u, t) {
        var hs = horasConocidas(u, t - REGLAS.rastroMin * 60, t), out = [], ult = null;
        for (var i = hs.length - 1; i >= 0 && out.length < REGLAS.rastroMax; i--) {
            var p = puntoEn(u, hs[i]);
            if (ult && distanciaM(ult, p) < REGLAS.rastroEspacioM) continue;
            out.push({ lat: redondear(p.lat, 6), lng: redondear(p.lng, 6), t: BASE_MS + Math.round(hs[i] * 1000) });
            ult = p;
        }
        return out.reverse();
    }

    function medidasDe(u, t, mov) {
        var hs2 = horasConocidas(u, t - 120, t), ritmos = [], prev = null;
        for (var i = 0; i < hs2.length; i++) {
            var p = puntoEn(u, hs2[i]);
            if (p.v >= QUIETO_MS) { if (prev != null) ritmos.push(hs2[i] - prev); prev = hs2[i]; }
            else prev = null;
        }
        var hs6 = horasConocidas(u, t - 360, t), cortes = 0;
        for (var k = 1; k < hs6.length; k++) {
            if (hs6[k] - hs6[k - 1] > CORTE_SEG && distanciaM(puntoEn(u, hs6[k - 1]), puntoEn(u, hs6[k])) > CORTE_M) cortes++;
        }
        var hs1 = horasConocidas(u, t - 60, t);
        var r = mediana(ritmos);
        return {
            ritmoSeg: r == null ? null : Math.round(r),
            puntosUltMin: hs1.length,
            esperadosUltMin: mov.estado === 'en_movimiento' ? Math.round(60 / GPS.intervaloSeg) : 0,
            cortes: cortes
        };
    }

    // ─────────────────────────────── Reglas (5.4 y 5.5) ───────────────────────────────

    function resumenDeParadas(paradas) {
        var c = { total: 0, entregadas: 0, noEntregadas: 0, pospuestas: 0, enParada: 0, hechas: 0, faltan: 0, sinUbicar: 0 };
        var actual = null, siguiente = null;
        for (var i = 0; i < paradas.length; i++) {
            var p = paradas[i];
            if (p.estado === 'en_parada' && (!actual || Date.parse(p.llegada || 0) > Date.parse(actual.llegada || 0))) actual = p;
            if (!siguiente && (p.estado === 'pendiente' || p.estado === 'pospuesta')) siguiente = p;
            if (p.esDeposito) continue;
            c.total++;
            if (p.estado === 'entregada') c.entregadas++;
            else if (p.estado === 'no_entregada') c.noEntregadas++;
            else if (p.estado === 'pospuesta') c.pospuestas++;
            else if (p.estado === 'en_parada') c.enParada++;
            if ((p.lat == null || p.lng == null) && p.estado !== 'entregada' && p.estado !== 'no_entregada') c.sinUbicar++;
        }
        c.hechas = c.entregadas + c.noEntregadas;
        c.faltan = c.total - c.hechas;
        return { conteo: c, actualId: actual ? actual.id : null, siguienteId: siguiente ? siguiente.id : null };
    }

    function actividad(v) {
        var m = v.inicio ? Date.parse(v.inicio) : -Infinity;
        for (var i = 0; i < v.paradas.length; i++) {
            var p = v.paradas[i];
            if (p.llegada) m = Math.max(m, Date.parse(p.llegada));
            if (p.salida) m = Math.max(m, Date.parse(p.salida));
        }
        return m;
    }

    function elegirViajeActual(viajes) {
        var mejor = null, i;
        for (i = 0; i < viajes.length; i++) {
            if (viajes[i].estado === 'en_curso' && (!mejor || actividad(viajes[i]) > actividad(mejor))) mejor = viajes[i];
        }
        if (mejor) return mejor;
        for (i = 0; i < viajes.length; i++) if (viajes[i].estado === 'sin_iniciar') return viajes[i];
        for (i = 0; i < viajes.length; i++) {
            if (!mejor || Date.parse(viajes[i].fin || 0) > Date.parse(mejor.fin || 0)) mejor = viajes[i];
        }
        return mejor;
    }

    function distanciaYEta(pos, destino) {
        if (!pos || !destino || destino.lat == null || destino.lng == null) return { distanciaM: null, etaMin: null };
        var d = distanciaM(pos, destino);
        var eta = Math.max(1, Math.round(d * FACTOR_CALLES / (VELOCIDAD_CIUDAD_KMH * KMH) / 60));
        return { distanciaM: Math.round(d), etaMin: eta };
    }

    /** Fila 10 a 12 de 5.4 con las medidas que haya. */
    function nivelEnVivo(m) {
        var p = m.precisionM, d = m.demoraSeg, k = m.cortes, r = m.ritmoSeg, lento = r != null && r > 3 * GPS.intervaloSeg;
        if (p != null && p <= PRECISION_EXCELENTE_M && (d == null || d <= DEMORA_BUENA_SEG) && k === 0 && !lento) {
            return { nivel: 'excelente', causa: 'ok', detalle: r != null ? 'Llega un punto cada ' + r + ' s · precisión ' + p + ' m' : 'Precisión ' + p + ' m' };
        }
        var ritmoTxt = lento ? ' · llega un punto cada ' + r + ' s' : '';
        if ((p == null || p <= PRECISION_BUENA_M) && (d == null || d <= DEMORA_DEBIL_SEG) && k <= 1) {
            var causa = (p != null && p > PRECISION_EXCELENTE_M) ? 'impreciso' : lento ? 'ritmo_bajo' : 'ok';
            return { nivel: 'buena', causa: causa, detalle: (p != null ? 'Precisión ' + p + ' m' : 'Señal buena') + ritmoTxt };
        }
        if (p != null && p > PRECISION_BUENA_M) return { nivel: 'debil', causa: 'impreciso', detalle: 'Precisión ' + p + ' m' + ritmoTxt };
        if (d != null && d > DEMORA_DEBIL_SEG) return { nivel: 'debil', causa: 'atrasado', detalle: 'Los puntos llegan con ' + d + ' s de atraso' };
        return { nivel: 'debil', causa: 'cortes', detalle: 'Se cortó ' + k + (k === 1 ? ' vez' : ' veces') + ' en los últimos 6 min' };
    }

    var TEXTO_NIVEL = { excelente: 'Excelente', buena: 'Buena', debil: 'Débil', sin_senal: 'Sin señal', no_aplica: '—' };

    /** La tabla 5.4. Gana la primera fila que se cumple. */
    function calidadDeSenal(e) {
        var m = e.medidas;
        function r(nivel, causa, detalle) {
            return {
                nivel: nivel, causa: causa, texto: TEXTO_NIVEL[nivel], detalle: detalle,
                sinDatosSeg: m.sinDatosSeg, ritmoSeg: m.ritmoSeg,
                puntosUltMin: m.puntosUltMin, esperadosUltMin: m.esperadosUltMin,
                precisionM: m.precisionM, demoraSeg: m.demoraSeg, cortes: m.cortes, delDia: e.delDia
            };
        }
        var sd = m.sinDatosSeg, enVivo = sd != null && sd <= VIVO_SEG, app = e.app, n;
        var det = e.detenidoSeg == null ? 0 : e.detenidoSeg;
        // 1
        if (e.estado === 'terminado') return r('no_aplica', 'terminado', 'Terminó a las ' + horaCorta(e.finSeg));
        // 2a, 2b, 2c
        if (e.estado === 'sin_iniciar') {
            if (enVivo) { n = nivelEnVivo(m); return r(n.nivel, n.causa, n.detalle); }
            if (e.venia === 'quieto' && app) return r('buena', 'detenido', detenidoTxt(det) + ' · la app está conectada');
            return r('no_aplica', 'sin_arrancar', 'Todavía no arrancó');
        }
        // 3
        if (sd == null) {
            if (e.ultMarcaSeg != null) {
                return r('sin_senal', 'sin_gps', 'Marcó una parada ' + haceTxt(e.t - e.ultMarcaSeg) +
                    ' pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería');
            }
            return r('sin_senal', 'nunca', 'Hoy no mandó ubicación');
        }
        // 4
        if (e.ultMarcaSeg != null && e.ultMarcaSeg - e.ultSenalSeg > SIN_GPS_TRAS_MARCA_MIN * 60) {
            return r('sin_senal', 'sin_gps', 'Marcó una parada ' + haceTxt(e.t - e.ultMarcaSeg) +
                ' pero no manda ubicación desde ' + haceTxt(sd) + ': GPS apagado, permiso quitado o ahorro de batería');
        }
        // 5 y 6
        if (e.venia === 'andando' && sd > DEMORADO_SEG) {
            return r('sin_senal', app ? 'sin_gps' : 'cortado', 'Venía andando y hace ' + minutosTxt(sd) + ' que no llega nada' + (app ? ' · la app sigue conectada' : ''));
        }
        if (e.venia === 'andando' && sd > VIVO_SEG) return r('debil', 'demorado', 'Hace ' + Math.floor(sd) + ' s que no llega un punto');
        // 7, 8 y 9
        if (e.venia === 'quieto' && sd > VIVO_SEG) {
            if (det > DETENIDO_MAXIMO_MIN * 60) return r(app ? 'debil' : 'sin_senal', 'detenido_largo', detenidoTxt(det) + ', sin novedades');
            if (det > DETENIDO_NORMAL_MIN * 60) return r(app ? 'buena' : 'debil', 'detenido_largo', detenidoTxt(det));
            n = nivelEnVivo(m);
            // C2: parado hasta 15 min nunca baja de Buena
            var nivel = (n.nivel === 'debil' || (!app && n.nivel === 'excelente')) ? 'buena' : n.nivel;
            return r(nivel, 'detenido', detenidoTxt(det) + (app ? ' · la app está conectada' : '') +
                (m.precisionM != null ? ' · precisión ' + m.precisionM + ' m' : ''));
        }
        // 10, 11 y 12
        n = nivelEnVivo(m);
        return r(n.nivel, n.causa, n.detalle);
    }

    /** Doc 01 §2.5 con C6 (desde) y las plantillas de 5.5. */
    function situacionDe(e) {
        var v = e.viaje, pos = e.punto, i, p;
        if (e.estado === 'terminado') return { codigo: 'terminado', texto: 'Terminó a las ' + horaCorta(e.finSeg), paradaId: null, desde: null };
        if (!pos) return { codigo: 'sin_posicion', texto: 'Sin ubicación hoy', paradaId: null, desde: null };
        if (v && v.actualId != null) {
            var act = buscarParada(v, v.actualId);
            var hace = e.t - segDeIso(act.llegada);
            return {
                codigo: 'en_parada',
                texto: hace < 60 ? 'En ' + act.nombre + ' recién' : 'En ' + act.nombre + ' hace ' + minutosTxt(hace),
                paradaId: act.id, desde: act.llegada
            };
        }
        var mov = e.movimiento;
        if (mov.estado === 'detenido' && mov._desdeSeg != null && e.t - mov._desdeSeg >= 60 && v) {
            var cerca = null, dc = Infinity;
            for (i = 0; i < v.paradas.length; i++) {
                p = v.paradas[i];
                if (p.esDeposito || p.lat == null || (p.estado !== 'pendiente' && p.estado !== 'pospuesta')) continue;
                var d = distanciaM(pos, p);
                if (d < RADIO_PARADA_M && d < dc) { cerca = p; dc = d; }
            }
            if (cerca) return { codigo: 'en_parada_sin_marcar', texto: 'Parece estar en ' + cerca.nombre + ' (sin marcar)', paradaId: cerca.id, desde: mov.desde };
        }
        if (distanciaM(pos, DEPOSITO) < DEPOSITO.radioM) return { codigo: 'en_deposito', texto: 'En el depósito', paradaId: null, desde: null };
        // Detenido va antes que "en camino": si no, "detenido" nunca saldría con una parada por hacer.
        if (mov.estado === 'detenido') {
            var q = mov._desdeSeg == null ? 0 : e.t - mov._desdeSeg;
            return { codigo: 'detenido', texto: detenidoTxt(q), paradaId: null, desde: mov.desde };
        }
        var sig = v && v.siguienteId != null ? buscarParada(v, v.siguienteId) : null;
        if (sig) {
            var de = distanciaYEta(pos, sig);
            var txt = 'En camino a ' + sig.nombre + (de.distanciaM != null ? ' · ' + distanciaTxt(de.distanciaM) + ' · ' + tiempoTxt(de.etaMin) : '');
            return { codigo: 'en_camino', texto: txt, paradaId: sig.id, desde: null };
        }
        return { codigo: 'detenido', texto: 'Detenido recién', paradaId: null, desde: mov.desde };
    }

    function buscarParada(v, id) {
        for (var i = 0; i < v.paradas.length; i++) if (v.paradas[i].id === id) return v.paradas[i];
        return null;
    }

    // ─────────────────────────────── El armado ───────────────────────────────

    function viajeEn(u, mv, t) {
        var paradas = [], ultMarca = null;
        for (var i = 0; i < mv.paradas.length; i++) {
            var mp = mv.paradas[i], s = paradaEn(mp, t);
            if (s.llegada != null) ultMarca = Math.max(ultMarca == null ? -Infinity : ultMarca, s.llegada);
            if (s.salida != null) ultMarca = Math.max(ultMarca == null ? -Infinity : ultMarca, s.salida);
            var motivo = (s.estado === 'no_entregada' || s.estado === 'pospuesta') ? textoDeMotivo(s.motivo) : null;
            paradas.push({
                id: mp.id, orden: mp.orden, ordenPlan: mp.ordenPlan,
                nombre: mp.nombre, direccion: mp.direccion, lat: mp.lat, lng: mp.lng,
                estado: s.estado,
                llegada: s.llegada == null ? null : iso(s.llegada),
                salida: s.salida == null ? null : iso(s.salida),
                esDeposito: mp.esDeposito, ruta: mp.ruta,
                marcadaAM: s.marcadaAM, marcadaLejos: s.marcadaAM != null && s.marcadaAM > MARCA_LEJOS_M,
                intentos: s.intentos, motivo: motivo
            });
        }
        var inicio = inicioEn(u, mv, t);
        var fin = (mv.fin != null && mv.fin <= t) ? mv.fin : null;
        var algunaMarcada = false;
        for (var k = 0; k < paradas.length; k++) if (paradas[k].estado !== 'pendiente') algunaMarcada = true;
        var estado = fin != null ? 'terminado' : (inicio != null || algunaMarcada) ? 'en_curso' : 'sin_iniciar';
        var rs = resumenDeParadas(paradas);
        return {
            viaje: {
                routeId: mv.routeId, tripId: mv.tripId,
                reparto: mv.reparto, unidad: mv.unidad, vuelta: mv.vuelta, rutas: mv.rutas.slice(),
                estado: estado, sinFichar: estado === 'en_curso' && inicio == null, reordenado: mv.reordenado,
                inicio: inicio == null ? null : iso(inicio), fin: fin == null ? null : iso(fin),
                conteo: rs.conteo, actualId: rs.actualId, siguienteId: rs.siguienteId,
                paradas: paradas
            },
            ultMarca: ultMarca, finSeg: fin, iniciado: inicio != null
        };
    }

    function ordenViajes(a, b) {
        var r = { terminado: 0, en_curso: 1, sin_iniciar: 2 };
        if (r[a.estado] !== r[b.estado]) return r[a.estado] - r[b.estado];
        if (a.estado === 'terminado') return Date.parse(a.fin) - Date.parse(b.fin);
        return (a.vuelta || 0) - (b.vuelta || 0) || a.routeId - b.routeId;
    }

    function unidadEn(u, t) {
        var vs = [], ultMarca = null, finSeg = null, iniciado = false, i;
        for (i = 0; i < u.viajes.length; i++) {
            var r = viajeEn(u, u.viajes[i], t);
            vs.push(r.viaje);
            if (r.ultMarca != null) ultMarca = ultMarca == null ? r.ultMarca : Math.max(ultMarca, r.ultMarca);
            if (r.finSeg != null) finSeg = finSeg == null ? r.finSeg : Math.max(finSeg, r.finSeg);
            if (r.iniciado) iniciado = true;
        }
        vs.sort(ordenViajes);
        var actual = elegirViajeActual(vs);
        var todosTerminados = true;
        for (i = 0; i < vs.length; i++) if (vs[i].estado !== 'terminado') todosTerminados = false;
        var estado = (actual && actual.estado === 'en_curso') ? 'en_viaje' : todosTerminados ? 'terminado' : 'sin_iniciar';

        var pp = posicionDe(u, t, actual && actual.estado === 'en_curso' ? actual.routeId : null);
        var mov = movimientoDe(u, t, pp);
        var app = appEn(u, t);
        var med = pp ? medidasDe(u, t, mov) : { ritmoSeg: null, puntosUltMin: 0, esperadosUltMin: 0, cortes: 0 };
        var medidas = {
            sinDatosSeg: pp ? pp.posicion.edadSeg : null,
            ritmoSeg: med.ritmoSeg, puntosUltMin: med.puntosUltMin, esperadosUltMin: med.esperadosUltMin,
            precisionM: pp ? u.acc : null, demoraSeg: pp ? u.demora : null, cortes: med.cortes
        };
        var senal = calidadDeSenal({
            t: t, estado: estado, venia: mov.venia, app: app, medidas: medidas,
            detenidoSeg: mov._desdeSeg == null ? null : t - mov._desdeSeg,
            ultMarcaSeg: ultMarca, ultSenalSeg: pp ? pp.punto.h : null, finSeg: finSeg,
            delDia: iniciado ? { puntos: u.delDia.puntos, cortes: u.delDia.cortes, minSinDatos: u.delDia.minSinDatos } : null
        });
        var situacion = situacionDe({ t: t, estado: estado, viaje: actual, punto: pp ? pp.posicion : null, movimiento: mov, finSeg: finSeg });

        var proxima = null;
        if (actual && actual.siguienteId != null && estado !== 'terminado') {
            var sig = buscarParada(actual, actual.siguienteId);
            var de = distanciaYEta(pp ? pp.posicion : null, sig);
            proxima = {
                paradaId: sig.id, routeId: actual.routeId, orden: sig.orden, nombre: sig.nombre,
                lat: sig.lat, lng: sig.lng, distanciaM: de.distanciaM, etaMin: de.etaMin
            };
        }
        var de0 = actual || vs[0];
        return {
            clave: u.clave, driverId: u.driverId,
            reparto: de0.reparto, chofer: u.chofer, usuarioApp: u.usuarioApp,
            vehiculo: u.vehiculo, unidad: de0.unidad, auxiliares: u.auxiliares.slice(),
            dePrueba: u.dePrueba, estado: estado,
            celular: {
                deviceId: u.deviceId, etiqueta: u.etiqueta, appConectada: app,
                celularesHoy: u.celularesHoy, seguimientoCerrado: u.seguimientoCerrado
            },
            posicion: pp ? pp.posicion : null,
            movimiento: { estado: mov.estado, venia: mov.venia, desde: mov.desde },
            situacion: situacion,
            senal: senal,
            viajeActual: actual ? actual.routeId : null,
            proxima: proxima,
            viajes: vs,
            rastro: pp ? rastroDe(u, t) : []
        };
    }

    function numeroDe(reparto) { var m = /(\d+)/.exec(String(reparto)); return m ? Number(m[1]) : null; }

    function ordenRepartos(a, b) {
        var na = numeroDe(a.reparto), nb = numeroDe(b.reparto);
        if (na != null && nb != null && na !== nb) return na - nb;
        if (na != null && nb == null) return -1;
        if (na == null && nb != null) return 1;
        return a.reparto < b.reparto ? -1 : a.reparto > b.reparto ? 1 : 0;
    }

    function celularSinViajeEn(sv, t) {
        var h = sv.hora;
        return {
            clave: sv.clave, deviceId: sv.deviceId, driverId: sv.driverId,
            etiqueta: sv.etiqueta, usuarioApp: sv.usuarioApp, dePrueba: sv.dePrueba,
            posicion: {
                lat: redondear(sv.lugar.lat, 6), lng: redondear(sv.lugar.lng, 6),
                precisionM: sv.acc, velocidadKmh: 0, rumbo: null,
                hora: iso(h), recibido: iso(h + sv.demora),
                edadSeg: Math.max(0, Math.round(t - (h + sv.demora))), routeId: null
            },
            situacion: distanciaM(sv.lugar, DEPOSITO) < DEPOSITO.radioM
                ? { codigo: 'en_deposito', texto: 'En el depósito', paradaId: null, desde: null }
                : { codigo: 'detenido', texto: 'Detenido hace ' + minutosTxt(t - h), paradaId: null, desde: iso(h) }
        };
    }

    // ─────────────────────────────── Lo nuevo: salud, alertas y calidad (contratosTorre.ts) ───────────────────────────────

    var AL_DIA_SEG = 120, ATRASADO_SEG = 300, DETENIDO_DESDE_MIN = 3, LATIDO_CADA_SEG = 60;
    var MINUTOS_DETENIDO = 15, UMBRAL_PCT = 90, VERSION_APP = '2.4.0';

    function frescuraDe(s) {
        if (s == null) return 'sin_datos';
        return s <= AL_DIA_SEG ? 'al_dia' : s <= ATRASADO_SEG ? 'atrasado' : 'sin_datos';
    }

    /** Copia exacta de diagnosticoCelular (server/src/contratosTorre.ts). Si cambia allá, cambia acá. */
    function diagnosticoCelular(e) {
        var abrir = 'Pedile que abra la app R14 y toque «Preparar el celular».';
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
        var lateSinPuntos = e.latidoHaceSeg != null && e.latidoHaceSeg <= ATRASADO_SEG && (e.puntoHaceSeg == null || e.puntoHaceSeg > ATRASADO_SEG);
        if (lateSinPuntos && (e.gpsCorriendo === false || e.seMovioSinPuntos)) {
            return { causa: 'gps_cortado', detalle: 'El celular está prendido, pero el GPS de la app se cortó.', accion: 'Pedile que abra la app R14: se repara sola.' };
        }
        return { causa: 'ok', detalle: 'El celular reporta bien.', accion: null };
    }

    /** SaludCelularTorre del segundo t. */
    function saludEn(u, r, t) {
        var c = u.cel || {}, punto = r.posicion ? r.posicion.edadSeg : null;
        var latido = (c.sinLatido || c.viejo) ? null : Math.round((t + u.semilla * 7) % LATIDO_CADA_SEG);
        var dato = punto == null ? latido : latido == null ? punto : Math.min(punto, latido);
        var e = {
            informado: !c.viejo, permiso: c.viejo ? null : (c.permiso || 'siempre'),
            ubicacionPrendida: c.viejo ? null : c.ubicacion !== false, gpsCorriendo: c.viejo ? null : c.gps !== false && c.permiso !== 'no',
            datoHaceSeg: dato, puntoHaceSeg: punto, latidoHaceSeg: latido, seMovioSinPuntos: !!c.seMovio
        };
        var fr = frescuraDe(dato), nivel = r.senal && r.senal.nivel;
        // Parado y sin latido: igual que ajustarSinLatido (server/src/saludCelular.ts)
        if (latido == null && dato != null && fr !== 'al_dia' && r.estado === 'en_viaje' && nivel && nivel !== 'sin_senal' && nivel !== 'no_aplica') {
            fr = nivel === 'debil' ? 'atrasado' : 'al_dia';
            e.datoHaceSeg = Math.min(dato, ATRASADO_SEG);
        }
        var d = diagnosticoCelular(e);
        var quieto = r.movimiento.estado === 'detenido' && r.movimiento.desde && t - segDeIso(r.movimiento.desde) >= DETENIDO_DESDE_MIN * 60;
        return {
            causa: d.causa, detalle: d.detalle, accion: d.accion, frescura: fr,
            texto: fr === 'al_dia' ? (quieto ? 'Detenido · al día' : 'Al día')
                : fr === 'atrasado' ? 'Atrasado ' + minutosTxt(dato) : dato == null ? 'Sin datos hoy' : 'Sin datos hace ' + minutosTxt(dato),
            datoHaceSeg: dato, puntoHaceSeg: punto, latidoHaceSeg: latido, late: latido != null,
            informado: e.informado, permiso: e.permiso, ubicacionPrendida: e.ubicacionPrendida, gpsCorriendo: e.gpsCorriendo,
            enPantalla: c.viejo ? null : false, appVersion: c.viejo ? null : VERSION_APP, bateria: null, cargando: null
        };
    }

    function frescuraDeFlota(repartos) {
        var f = { al_dia: 0, atrasado: 0, sin_datos: 0, pctAlDia: null }, n = 0;
        repartos.forEach(function (u) { if (u.estado === 'en_viaje') { f[u.salud.frescura]++; n++; } });
        if (n) f.pctAlDia = Math.round(100 * f.al_dia / n);
        return f;
    }

    /** RespuestaAlertas del segundo t. */
    function alertasEn(t, opciones) {
        var r = escenarioEn(t, { flota: opciones && opciones.flota, salud: true }), ahora = segDeIso(r.servidorAhora), out = [];
        r.repartos.forEach(function (u) {
            if (u.estado !== 'en_viaje') return;
            var s = u.salud, sit = u.situacion, tipo = null, desde = null;
            var sinGps = s.causa === 'gps_cortado' && s.puntoHaceSeg != null && s.puntoHaceSeg > ATRASADO_SEG;
            if (sinGps) {
                tipo = 'sin_datos';
                desde = ahora - s.puntoHaceSeg;
            } else if (s.frescura === 'sin_datos') {
                var v = u.viajes.filter(function (x) { return x.routeId === u.viajeActual; })[0];
                tipo = 'sin_datos';
                desde = s.datoHaceSeg != null ? ahora - s.datoHaceSeg : (v && v.inicio ? segDeIso(v.inicio) : ahora);
            } else if (sit.codigo === 'detenido' && sit.desde && ahora - segDeIso(sit.desde) >= MINUTOS_DETENIDO * 60) {
                tipo = 'detenido_fuera_de_parada';
                desde = segDeIso(sit.desde);
            }
            if (!tipo) return;
            var min = Math.floor((ahora - desde) / 60), alta = tipo === 'sin_datos';
            out.push({
                id: tipo + ':' + u.driverId, tipo: tipo, prioridad: alta ? 'alta' : 'baja',
                driverId: u.driverId, reparto: u.reparto, chofer: u.chofer, usuarioApp: u.usuarioApp,
                titulo: u.reparto + ' · ' + (!alta ? 'detenido hace ' : sinGps ? 'sin GPS hace ' : s.datoHaceSeg != null ? 'sin datos hace ' : 'no mandó ningún dato en ') + minutosTxt(ahora - desde),
                detalle: alta ? s.detalle : 'El celular reporta bien, pero el camión está parado fuera de una parada y del depósito.',
                accion: alta ? s.accion : 'Llamalo para saber si tuvo un problema.',
                desde: iso(desde), minutos: min, causa: alta ? s.causa : null,
                reinicioPedido: u.reparto === 'R15'
            });
        });
        out.sort(function (a, b) { return (a.prioridad === 'alta' ? 0 : 1) - (b.prioridad === 'alta' ? 0 : 1) || Date.parse(a.desde) - Date.parse(b.desde); });
        return { servidorAhora: r.servidorAhora, alertas: out };
    }

    /** RespuestaCalidad: 7 días por celular, con los peores primero. */
    function calidadEn(t, opciones) {
        var r = escenarioEn(t, { flota: opciones && opciones.flota, salud: true });
        // cuánto GPS suele tener cada uno; los que no están: 97
        var BASE = { 'demo-juliet': 0, 'demo-eco': 58, 'demo-delta': 74, 'demo-charlie': 81, 'demo-noviembre': 86, 'demo-mike': 91 };
        var dias = [], i;
        for (i = 0; i < 7; i++) dias.push(new Date(Date.parse(DIA + 'T12:00:00Z') - i * 86400000).toISOString().slice(0, 10));
        var cels = r.repartos.map(function (u, k) {
            var base = BASE[u.driverId] == null ? 97 : BASE[u.driverId], azar = mulberry32(700 + k);
            var ds = dias.map(function (dia, j) {
                var andando = (j === 0 ? 95 : 210) + Math.floor(azar() * 30);
                var pct = base === 0 ? 0 : Math.max(0, Math.min(100, Math.round(base + azar() * 6 - 3)));
                var sin = Math.round(andando * (100 - pct) / 100);
                return {
                    dia: dia, pctConGps: pct, minAndando: andando, minSinGps: sin, cortes: Math.floor(sin / 12), puntos: (andando - sin) * 30,
                    causaPrincipal: pct >= UMBRAL_PCT || u.salud.causa === 'ok' ? null : u.salud.detalle, cerrado: j > 0
                };
            });
            var anda = 0, falta = 0;
            ds.forEach(function (d) { anda += d.minAndando; falta += d.minSinGps; });
            var p7 = Math.round(100 * (anda - falta) / anda);
            return {
                driverId: u.driverId, usuarioApp: u.usuarioApp, chofer: u.chofer, reparto: u.reparto,
                deviceId: u.celular.deviceId, appVersion: u.salud.appVersion, ahora: u.salud, hoy: ds[0],
                ult7: { pctConGps: p7, dias: 7, minSinGps: falta }, dias: ds,
                nivel: p7 >= UMBRAL_PCT ? 'bien' : p7 >= 70 ? 'regular' : 'mal'
            };
        });
        cels.sort(function (a, b) { return a.ult7.pctConGps - b.ult7.pctConGps; });
        return { servidorAhora: r.servidorAhora, desde: dias[6], hasta: dias[0], umbralPct: UMBRAL_PCT, celulares: cels };
    }

    /**
     * La RespuestaTorre (5.2) del segundo simulado t (0 a 180, con decimales).
     * Función pura: misma t y mismas opciones = mismo resultado, siempre.
     * opciones: { flota?: 25, salud?: true }
     */
    function escenarioEn(t, opciones) {
        t = Number(t);
        if (!isFinite(t)) t = 0;
        t = Math.max(0, Math.min(DURACION_SEG, t));
        var flota = opciones && Number(opciones.flota) === 25;
        var conSalud = !!(opciones && opciones.salud);
        var M = modelo(), repartos = [], i;
        for (i = 0; i < M.unidades.length; i++) {
            if (M.unidades[i].extra && !flota) continue;
            if (M.unidades[i].caso && !conSalud) continue;
            var ficha = unidadEn(M.unidades[i], t);
            if (conSalud) ficha.salud = saludEn(M.unidades[i], ficha, t);
            repartos.push(ficha);
        }
        repartos.sort(ordenRepartos);

        var res = {
            repartos: repartos.length, enViaje: 0, sinIniciar: 0, terminados: 0,
            senal: { excelente: 0, buena: 0, debil: 0, sin_senal: 0, no_aplica: 0 },
            paradas: { total: 0, hechas: 0, faltan: 0 }
        };
        for (i = 0; i < repartos.length; i++) {
            var u = repartos[i];
            if (u.estado === 'en_viaje') res.enViaje++;
            else if (u.estado === 'sin_iniciar') res.sinIniciar++;
            else res.terminados++;
            res.senal[u.senal.nivel]++;
            for (var k = 0; k < u.viajes.length; k++) {
                var c = u.viajes[k].conteo;
                res.paradas.total += c.total; res.paradas.hechas += c.hechas; res.paradas.faltan += c.faltan;
            }
        }

        var respuesta = {
            version: 1,
            servidorAhora: iso(t),
            dia: DIA,
            gps: { intervaloSeg: GPS.intervaloSeg, distanciaM: GPS.distanciaM },
            deposito: { lat: DEPOSITO.lat, lng: DEPOSITO.lng, radioM: DEPOSITO.radioM },
            reglas: {
                radioParadaM: REGLAS.radioParadaM, vivoSeg: REGLAS.vivoSeg, demoradoSeg: REGLAS.demoradoSeg,
                quietoM: REGLAS.quietoM, saltoM: REGLAS.saltoM, rastroMin: REGLAS.rastroMin,
                rastroEspacioM: REGLAS.rastroEspacioM, rastroMax: REGLAS.rastroMax
            },
            resumen: res,
            repartos: repartos,
            celularesSinViaje: [celularSinViajeEn(M.sinViaje, t)],
            viajesSinCelular: [{
                tripId: M.sinCelular.tripId, reparto: M.sinCelular.reparto, chofer: M.sinCelular.chofer,
                vehiculo: M.sinCelular.vehiculo, unidad: M.sinCelular.unidad,
                estadoViaje: M.sinCelular.estadoViaje, motivo: M.sinCelular.motivo
            }]
        };
        if (conSalud) {
            respuesta.frescura = frescuraDeFlota(repartos);
            // Las dos reglas nuevas que manda el servidor junto con la salud
            respuesta.reglas.alDiaSeg = AL_DIA_SEG;
            respuesta.reglas.atrasadoSeg = ATRASADO_SEG;
        }
        return respuesta;
    }

    // ─────────────────────────────── La fuente simulada (6.3) ───────────────────────────────

    var VELOCIDADES = [1, 5, 20];

    function ahoraReal() {
        return (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance.now() : Date.now();
    }

    function limpiarT(x) {
        x = Number(x);
        if (!isFinite(x) || x < 0) return 0;
        return Math.min(x, DURACION_SEG - 1);
    }

    /**
     * opciones: { flota?: 25, salud?: true, velocidad?: 1 | 5 | 20, pausa?: boolean, t?: 0..179 }
     */
    function crearFuente(opciones) {
        var op = opciones || {};
        var flota = Number(op.flota) === 25 ? 25 : 0;
        var salud = !!op.salud;
        var vel = VELOCIDADES.indexOf(Number(op.velocidad)) >= 0 ? Number(op.velocidad) : 1;
        var enPausa = !!op.pausa;
        var tAncla = limpiarT(op.t), realAncla = ahoraReal();
        var cbs = null, relojDatos = null, relojPuntos = null, arranque = null, pedido = null;
        var ultimoT = tAncla, ultHora = {};

        function tSim() {
            if (enPausa || !cbs) return tAncla;
            var x = tAncla + (ahoraReal() - realAncla) / 1000 * vel;
            return x % DURACION_SEG;
        }

        function anclar() { tAncla = tSim(); realAncla = ahoraReal(); }

        function llamar(nombre, dato) {
            if (!cbs || typeof cbs[nombre] !== 'function') return;
            try { cbs[nombre](dato); } catch (err) { if (typeof console !== 'undefined') console.error('[R14TorreDemo]', err); }
        }

        function entregarDatos() {
            if (!cbs) return;
            var t = tSim(), r = escenarioEn(t, { flota: flota, salud: salud });
            for (var i = 0; i < r.repartos.length; i++) {
                var u = r.repartos[i];
                if (u.posicion) ultHora[u.clave] = Date.parse(u.posicion.hora);
            }
            // ultimoT no se toca acá: lo mueve latido(), así ninguna marca del guion se saltea.
            llamar('alDatos', r);
            llamar('alAlertas', salud ? alertasEn(t, { flota: flota }) : null);
        }

        function stopDe(r, e) {
            for (var i = 0; i < r.repartos.length; i++) {
                var u = r.repartos[i];
                if (u.clave !== e.clave) continue;
                for (var k = 0; k < u.viajes.length; k++) {
                    var v = u.viajes[k];
                    for (var j = 0; j < v.paradas.length; j++) {
                        var p = v.paradas[j];
                        if (p.id !== e.paradaId) continue;
                        return {
                            id: p.id, routeId: v.routeId, status: e.status,
                            actualArrival: p.llegada, actualDeparture: p.salida, reasonCode: null
                        };
                    }
                }
            }
            return null;
        }

        function latido() {
            if (!cbs || enPausa) return;
            var t = tSim(), i;
            if (t < ultimoT - 1e-6) {            // dio la vuelta: 180 → 0. La pantalla lo toma como reinicio.
                ultHora = {};
                ultimoT = t;
                entregarDatos();
                return;
            }
            var hubo = false;
            for (i = 0; i < GUION.length; i++) {
                var e = GUION[i];
                if (!(e.t > ultimoT && e.t <= t)) continue;
                if (e.tipo === 'parada') {
                    var st = stopDe(escenarioEn(e.t, { flota: flota, salud: salud }), e);
                    if (st) llamar('alParada', st);
                } else if (e.tipo === 'app') {
                    llamar('alApp', { driverId: e.clave.slice(2), conectada: e.conectada, en: iso(e.t) });
                } else if (e.tipo === 'salida') {
                    hubo = true;
                }
                if (!cbs) return;
            }
            ultimoT = t;
            var r = escenarioEn(t, { flota: flota, salud: salud });
            for (i = 0; i < r.repartos.length && cbs; i++) {
                var u = r.repartos[i];
                if (!u.posicion) continue;
                var h = Date.parse(u.posicion.hora);
                if (ultHora[u.clave] != null && h <= ultHora[u.clave]) continue;
                ultHora[u.clave] = h;
                llamar('alPosicion', {
                    driverId: u.driverId, deviceId: u.celular.deviceId, routeId: u.posicion.routeId,
                    lat: u.posicion.lat, lng: u.posicion.lng,
                    precisionM: u.posicion.precisionM, velocidadKmh: u.posicion.velocidadKmh, rumbo: u.posicion.rumbo,
                    hora: u.posicion.hora, recibido: u.posicion.recibido, edadSeg: u.posicion.edadSeg,
                    mostrable: u.posicion.precisionM == null || u.posicion.precisionM <= 50
                });
            }
            if (hubo) entregarDatos();           // salió un viaje: como un route:updated
        }

        function pararRelojes() {
            if (relojDatos) clearInterval(relojDatos);
            if (relojPuntos) clearInterval(relojPuntos);
            if (arranque) clearTimeout(arranque);
            if (pedido) clearTimeout(pedido);
            relojDatos = relojPuntos = arranque = pedido = null;
        }

        function arrancarRelojes() {
            if (relojDatos) clearInterval(relojDatos);
            if (relojPuntos) clearInterval(relojPuntos);
            // a ×20, 5 s son 100 s simulados: con salud se entrega más seguido, si no los latidos parecen viejos
            relojDatos = setInterval(function () { if (!enPausa) entregarDatos(); }, salud && vel > 5 ? 1500 : 5000);
            relojPuntos = setInterval(latido, Math.max(250, Math.round(2000 / vel)));
        }

        var fuente = {
            nombre: 'demo',
            iniciar: function (callbacks) {
                if (cbs) fuente.detener();
                cbs = callbacks || {};
                realAncla = ahoraReal();
                ultimoT = tAncla;
                ultHora = {};
                arrancarRelojes();
                arranque = setTimeout(function () {
                    arranque = null;
                    llamar('alConexion', 'ok');
                    entregarDatos();
                }, 0);
            },
            pedirYa: function (esperaMs) {
                if (!cbs || pedido) return;      // junta los pedidos que caen en la espera
                pedido = setTimeout(function () { pedido = null; entregarDatos(); }, Math.max(0, Number(esperaMs) || 0));
            },
            detener: function () {
                if (cbs) anclar();
                pararRelojes();
                cbs = null;
            },
            pedirCalidad: function () {
                return Promise.resolve(salud ? { estado: 'ok', datos: calidadEn(tSim(), { flota: flota }) } : { estado: 'no_disponible', datos: null });
            },
            reloj: function () { return BASE_MS + tSim() * 1000; },
            demo: {
                estado: function () {
                    var t = tSim();
                    return { t: Math.round(t * 10) / 10, velocidad: vel, enPausa: enPausa, hora: horaLarga(t) };
                },
                velocidad: function (n) {
                    n = Number(n);
                    if (VELOCIDADES.indexOf(n) < 0 || n === vel) return;
                    anclar();
                    vel = n;
                    if (cbs) arrancarRelojes();
                },
                pausar: function (si) {
                    si = !!si;
                    if (si === enPausa) return;
                    if (si) { anclar(); enPausa = true; }
                    else { realAncla = ahoraReal(); enPausa = false; }
                },
                reiniciar: function () { fuente.demo.ir(0); },
                ir: function (s) {
                    tAncla = limpiarT(s);
                    realAncla = ahoraReal();
                    ultimoT = tAncla;
                    ultHora = {};
                    entregarDatos();
                }
            }
        };
        return fuente;
    }

    // ─────────────────────────────── Exportar ───────────────────────────────

    var copiaGuion = [];
    for (var gi = 0; gi < GUION.length; gi++) {
        var ge = {}, gk;
        for (gk in GUION[gi]) if (Object.prototype.hasOwnProperty.call(GUION[gi], gk)) ge[gk] = GUION[gi][gk];
        copiaGuion.push(ge);
    }

    G.R14TorreDemo = {
        __version: 1,
        DURACION_SEG: DURACION_SEG,
        BASE_MS: BASE_MS,
        GUION: copiaGuion,
        escenarioEn: escenarioEn,
        alertasEn: alertasEn,
        calidadEn: calidadEn,
        diagnosticoCelular: diagnosticoCelular,
        crearFuente: crearFuente
    };
})();
