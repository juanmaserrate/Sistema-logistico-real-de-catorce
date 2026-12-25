/* ============================================================================
 * R14 — TORRE DE CONTROL: LA VISTA DE UN REPARTO (torre-reparto.html)
 * ============================================================================
 * Se abre con /torre-reparto.html?chofer=<driverId>&fecha=AAAA-MM-DD
 * (sin fecha = hoy). Con ?demo=1 usa datos inventados: &caso=bueno|rafagas|vacio.
 * Con &sinmapa=1 no carga el mapa.
 *
 * Datos: GET /api/v1/torre/reparto/:driverId?fecha=  (RespuestaReparto, en
 * server/src/contratosTorre.ts). Si el dia es hoy, ademas el mismo socket y los
 * mismos eventos de la Torre general.
 *
 * Partes: 1) funciones puras  2) datos inventados  3) la pantalla.
 * Al cargarse en Node no toca document: 1 y 2 se prueban con
 * server/scripts/probar_torre_reparto_demo.js
 *
 * El reloj es uno solo: servidorAhora + tiempo transcurrido (nunca la hora de
 * esta computadora para decir cuan viejo es un dato).
 * ========================================================================= */
(function () {
    'use strict';

    const G = (typeof window !== 'undefined') ? window : globalThis;
    if (G.R14TorreReparto) return;

    // Los mismos numeros que contratosTorre.ts
    const AL_DIA_SEG = 120, ATRASADO_SEG = 300, DETENIDO_DESDE_MIN = 3;
    const HUECO_SEG = 30, HUECO_ANDANDO_M = 150;
    // Propios de la linea de tiempo
    const QUIETO_RADIO_M = 40;          // sin salir de este circulo durante 3 min = detenido
    const CASI_QUIETO_MS = 0.5;         // 3 min o mas a menos de esto = detenido con un corrimiento
    const RUMBO_M = 15;
    const MIN = 60000;

    // ═══════════════════════ 1. Funciones puras ═══════════════════════

    function metros(a, b) {
        const R = 6371000, r = Math.PI / 180;
        const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
        const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
    }

    /** 0 = norte, 90 = este. */
    function rumboEntre(a, b) {
        const r = Math.PI / 180;
        const y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
        const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
        return (Math.atan2(y, x) / r + 360) % 360;
    }

    /** ISO -> milisegundos, o null. */
    function ms(iso) {
        if (!iso) return null;
        const t = Date.parse(iso);
        return isFinite(t) ? t : null;
    }

    const dos = n => (n < 10 ? '0' : '') + n;
    /** Hora de Buenos Aires (UTC-3 fijo, como el servidor). */
    function hora(t, conSegundos) {
        const d = new Date(t - 3 * 3600000);
        return dos(d.getUTCHours()) + ':' + dos(d.getUTCMinutes()) + (conSegundos ? ':' + dos(d.getUTCSeconds()) : '');
    }
    function diaDe(t) { return new Date(t - 3 * 3600000).toISOString().slice(0, 10); }
    function sumarDias(dia, n) { return new Date(Date.parse(dia + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }

    /** "7 min", "1 h 05 min". */
    function minutos(min) {
        const m = Math.max(0, Math.floor(Number(min) || 0));
        return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + dos(m % 60) + ' min';
    }
    function hace(seg) {
        const s = Math.max(0, Math.floor(seg));
        return 'hace ' + (s < 60 ? s + ' s' : minutos(s / 60));
    }

    /** La frescura que se muestra. Parado y sin latido no es una falla (igual que en r14-torre.js); y con el
     *  GPS cortado, la posicion no es de ahora aunque el celular responda. */
    const TEXTO_SIN_POSICION = { gps_cortado: 'GPS cortado', sin_permiso: 'Sin permiso de ubicación', ubicacion_apagada: 'Ubicación apagada' };
    const SIN_POSICION_DE_AHORA = Object.keys(TEXTO_SIN_POSICION);
    function frescuraVisible(vivo, seg) {
        const salud = (vivo && vivo.salud) || {}, n = vivo && vivo.senal && vivo.senal.nivel;
        let f = frescuraDe(seg);
        if (f !== 'al_dia' && seg != null && salud.late === false && n && n !== 'sin_senal' && n !== 'no_aplica') f = n === 'debil' ? 'atrasado' : 'al_dia';
        return f === 'al_dia' && SIN_POSICION_DE_AHORA.includes(salud.causa) ? 'atrasado' : f;
    }

    /** Copia de frescuraDe() de contratosTorre.ts. */
    function frescuraDe(seg) {
        if (seg == null) return 'sin_datos';
        if (seg <= AL_DIA_SEG) return 'al_dia';
        return seg <= ATRASADO_SEG ? 'atrasado' : 'sin_datos';
    }

    /**
     * Los tramos en una sola lista de puntos en orden de hora:
     * { lat, lng, t, kmh, hueco }. `hueco` = para llegar a este punto hubo un tramo sin GPS.
     */
    function aplanar(recorrido) {
        const l = [];
        for (const tr of recorrido || []) {
            (tr.puntos || []).forEach((p, i) => {
                const hueco = tr.tipo === 'hueco' && i > 0;
                const ult = l[l.length - 1];
                if (ult && p[2] <= ult.t) return;          // el extremo repetido entre dos tramos
                l.push({ lat: p[0], lng: p[1], t: p[2], kmh: p[3] == null ? null : p[3], hueco });
            });
        }
        return l;
    }

    /**
     * La linea de tiempo del dia: { desde, hasta, tramos: [{ tipo, desde, hasta }] }
     * con tipo 'andando' | 'detenido' | 'sin_gps', seguidos y sin superponerse.
     * Devuelve null si no hay ninguna hora de donde agarrarse.
     */
    function armarLinea(r, puntos, ahora) {
        const pts = puntos || aplanar(r.recorrido);
        const tramos = [];
        const poner = (tipo, desde, hasta) => {
            if (!(hasta > desde)) return;
            const u = tramos[tramos.length - 1];
            if (u && u.tipo === tipo && u.hasta === desde) u.hasta = hasta;
            else tramos.push({ tipo, desde, hasta });
        };

        const inicios = [], fines = [];
        for (const v of r.viajes || []) {
            if (ms(v.inicio) != null) inicios.push(ms(v.inicio));
            if (ms(v.fin) != null) fines.push(ms(v.fin));
        }
        for (const p of r.paradas || []) for (const t of [ms(p.llegada), ms(p.salida)]) if (t != null) { inicios.push(t); fines.push(t); }
        const pri = pts[0], ult = pts[pts.length - 1];
        if (pri) { inicios.push(pri.t); fines.push(ult.t); }
        const enCurso = !!r.esHoy && r.estado === 'en_viaje' && ahora != null;
        if (enCurso) fines.push(ahora);
        if (!inicios.length) return null;
        const desde = Math.min.apply(null, inicios);
        const hasta = Math.max.apply(null, fines.concat(desde));
        if (!(hasta > desde)) return null;
        if (!pri) return { desde, hasta, tramos: [{ tipo: 'sin_gps', desde, hasta }] };

        // antes del primer punto
        poner(pri.t - desde > MIN ? 'sin_gps' : 'andando', desde, pri.t);

        // entre punto y punto
        const min3 = DETENIDO_DESDE_MIN * MIN;
        let i = 0;
        while (i < pts.length - 1) {
            let j = i;
            while (j + 1 < pts.length && !pts[j + 1].hueco && metros(pts[i], pts[j + 1]) <= QUIETO_RADIO_M) j++;
            if (pts[j].t - pts[i].t >= min3) { poner('detenido', pts[i].t, pts[j].t); i = j; continue; }
            const a = pts[i], b = pts[i + 1], dt = b.t - a.t;
            const quieto = dt >= min3 && metros(a, b) / (dt / 1000) < CASI_QUIETO_MS;
            poner(b.hueco ? 'sin_gps' : quieto ? 'detenido' : 'andando', a.t, b.t);
            i++;
        }

        // despues del ultimo punto
        const cola = hasta - ult.t;
        if (cola > 0) {
            const salud = r.enVivo && r.enVivo.salud;
            const previo = tramos.length ? tramos[tramos.length - 1].tipo : 'detenido';
            let tipo;
            if (enCurso) {
                // El celular puede estar quieto y vivo (late): eso no es falta de GPS.
                const vivo = salud && salud.frescura !== 'sin_datos' && salud.causa !== 'gps_cortado';
                tipo = cola > min3 ? (vivo ? 'detenido' : 'sin_gps') : (previo === 'sin_gps' ? 'andando' : previo);
            } else tipo = cola > ATRASADO_SEG * 1000 ? 'sin_gps' : 'detenido';
            poner(tipo, ult.t, hasta);
        }
        return { desde, hasta, tramos };
    }

    /** El tramo de la linea de tiempo a esa hora (o null). */
    function tramoEn(linea, t) {
        if (!linea) return null;
        for (const x of linea.tramos) if (t >= x.desde && t <= x.hasta) return x;
        return null;
    }

    /**
     * Donde estaba el camion a tal hora. Devuelve
     * { lat, lng, rumbo, kmh, i, aprox } o null si no hay puntos.
     * i = ultimo punto ya pasado; aprox = true si es una estimacion (en medio de
     * un hueco, o antes del primer punto / despues del ultimo).
     */
    function dondeEstaba(pts, t) {
        if (!pts || !pts.length) return null;
        const n = pts.length;
        let a = 0, b = n - 1;
        while (a < b) { const m = (a + b + 1) >> 1; if (pts[m].t <= t) a = m; else b = m - 1; }
        const p = pts[a], q = pts[a + 1];
        // Hacia donde mira: desde el ultimo lugar a mas de 15 m. Parado, el GPS baila unos metros y no debe girar.
        const rumbo = aca => {
            if (q && q.hueco && t > p.t) return rumboEntre(p, q);
            for (let k = a; k >= 0; k--) if (metros(pts[k], aca) > RUMBO_M) return rumboEntre(pts[k], aca);
            return null;
        };
        if (t <= p.t || !q) {
            return { lat: p.lat, lng: p.lng, rumbo: rumbo(p), kmh: t === p.t ? p.kmh : null, i: a, aprox: t < p.t || t > p.t };
        }
        const f = (t - p.t) / (q.t - p.t);
        const aca = { lat: p.lat + (q.lat - p.lat) * f, lng: p.lng + (q.lng - p.lng) * f };
        return {
            lat: aca.lat, lng: aca.lng, rumbo: rumbo(aca), kmh: q.hueco ? null : p.kmh, i: a, aprox: !!q.hueco,
        };
    }

    /** A que hora se resolvio la parada: la salida, la llegada o el evento. null = no se sabe. */
    function horaDeParada(p, eventos) {
        const t = ms(p.salida) != null ? ms(p.salida) : ms(p.llegada);
        if (t != null) return t;
        for (const e of eventos || []) {
            if (e.paradaId === p.id && (e.tipo === 'entrega' || e.tipo === 'no_entrega' || e.tipo === 'pospuesta')) return ms(e.t);
        }
        return null;
    }

    /** Como estaba la parada a tal hora (para la reproduccion). t = null: como esta ahora. */
    function estadoParadaEn(p, t, eventos) {
        if (t == null || p.estado === 'pendiente') return p.estado;
        const fin = p.estado === 'en_parada' ? null : horaDeParada(p, eventos);
        if (fin != null && t >= fin) return p.estado;
        const lle = ms(p.llegada);
        if (lle != null) return t >= lle ? 'en_parada' : 'pendiente';
        return fin == null ? p.estado : 'pendiente';
    }

    /**
     * Las paradas que se hicieron fuera de orden (Set de id). Mover UNA parada corre
     * el numero de todas las que siguen: por eso no alcanza con comparar numeros. Se
     * busca la fila mas larga que si respeto el plan; las que quedan afuera son las movidas.
     */
    function fueraDeOrden(paradas) {
        const fuera = new Set(), porViaje = new Map();
        for (const p of paradas || []) {
            if (p.esDeposito || p.estado === 'pendiente' || p.estado === 'pospuesta') continue;
            if (!porViaje.has(p.routeId)) porViaje.set(p.routeId, []);
            porViaje.get(p.routeId).push(p);
        }
        for (const lista of porViaje.values()) {
            const l = lista.slice().sort((a, b) => a.orden - b.orden);
            const largo = [], previo = [];
            let mejor = -1;
            for (let i = 0; i < l.length; i++) {
                largo[i] = 1; previo[i] = -1;
                for (let j = 0; j < i; j++) if (l[j].ordenPlan <= l[i].ordenPlan && largo[j] + 1 > largo[i]) { largo[i] = largo[j] + 1; previo[i] = j; }
                if (mejor < 0 || largo[i] > largo[mejor]) mejor = i;
            }
            const bien = new Set();
            for (let k = mejor; k >= 0; k = previo[k]) bien.add(k);
            l.forEach((p, i) => { if (!bien.has(i)) fuera.add(p.id); });
        }
        return fuera;
    }

    /** Las marcas de hora de la barra: cada 15 min, 30 min, 1 h o 2 h segun el largo. */
    function marcasDeHora(desde, hasta) {
        const largo = hasta - desde;
        const paso = [5, 15, 30, 60, 120, 240].map(m => m * MIN).find(p => largo / p <= 12) || 240 * MIN;
        const l = [];
        for (let t = Math.ceil(desde / paso) * paso; t <= hasta; t += paso) l.push(t);
        return l;
    }

    // ═══════════════════════ 2. Datos inventados (?demo=1) ═══════════════════════

    const DEPOSITO_DEF = { lat: -34.8353338, lng: -58.4233261, radioM: 200 };

    function azar(semilla) {
        let s = semilla >>> 0;
        return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    }

    /**
     * Un dia inventado con la forma exacta de RespuestaReparto.
     * caso: 'bueno' (hoy, al dia) | 'rafagas' (hoy, con muchos huecos y callado
     * hace 7 min) | 'vacio' (dia cerrado con tres puntos). `cerrado` = el dia ya termino.
     * `corrido` = milisegundos que pasaron desde que se abrio la demo (el camion sigue viaje).
     */
    function crearDemo(caso, dia, cerrado, corrido) {
        const rnd = azar(caso === 'rafagas' ? 77 : caso === 'vacio' ? 5 : 21);
        const base = Date.parse(dia + 'T10:10:00.000Z');     // 07:10 de Buenos Aires
        const iso = t => (t == null ? null : new Date(t).toISOString());
        const dep = Object.assign({}, DEPOSITO_DEF);
        const reparto = caso === 'rafagas' ? 'R14' : caso === 'vacio' ? 'R3' : 'R8';
        const quien = caso === 'rafagas' ? 'Chofer Demo Dos' : caso === 'vacio' ? 'Chofer Demo Tres' : 'Chofer Demo Uno';
        const driverId = 'demo-' + caso, routeId = 9001, tripId = 8001;

        const LUGARES = [[-34.821, -58.411], [-34.812, -58.399], [-34.803, -58.404], [-34.795, -58.392], [-34.786, -58.398], [-34.779, -58.385],
            [-34.771, -58.393], [-34.764, -58.404], [-34.772, -58.416], [-34.783, -58.421], [-34.797, -58.425], [-34.811, -58.432]];
        const PLAN = [1, 2, 3, 6, 4, 5, 7, 8, 9, 10, 11, 12];       // la 6 se hizo antes
        const TIPO = ['EP', 'JARDIN', 'EES'];

        // --- el dia completo, punto por punto (cada 8 s andando, cada 40 s quieto) ---
        const crudo = [];
        let t = base, pos = { lat: dep.lat, lng: dep.lng };
        const punto = kmh => crudo.push([+(pos.lat + (rnd() - .5) * 4e-5).toFixed(6), +(pos.lng + (rnd() - .5) * 4e-5).toFixed(6), t, kmh]);
        const quieto = min => { for (let s = 0; s < min * 60; s += 40) { punto(0); t += 40000; } };
        const ir = destino => {
            // por la cuadricula: primero de norte a sur, despues de este a oeste, en dos escalones
            const o = pos, esquinas = [];
            const mLat = (o.lat + destino.lat) / 2;
            esquinas.push({ lat: mLat, lng: o.lng }, { lat: mLat, lng: destino.lng }, destino);
            for (const e of esquinas) {
                for (;;) {
                    const falta = metros(pos, e), v = 22 + rnd() * 16, paso = v / 3.6 * 8;
                    if (falta <= paso) { pos = { lat: e.lat, lng: e.lng }; t += Math.max(1000, Math.round(falta / v * 3.6) * 1000); punto(Math.round(v)); break; }
                    pos = { lat: pos.lat + (e.lat - pos.lat) * paso / falta, lng: pos.lng + (e.lng - pos.lng) * paso / falta };
                    t += 8000;
                    punto(Math.round(v));
                }
            }
        };
        quieto(4);
        const horas = [];
        LUGARES.forEach((l, i) => {
            ir({ lat: l[0], lng: l[1] });
            const llegada = t;
            quieto(4 + Math.floor(rnd() * 8));
            horas.push({ llegada, salida: t });
            if (i === 7) { quieto(6); }
        });
        ir(dep);
        const finDia = t;

        // --- hasta donde llego ---
        const enCurso = !cerrado && caso !== 'vacio';
        const ahora = enCurso ? Math.min(horas[6].salida - 20000 + (corrido || 0), finDia) : Date.parse(dia + 'T21:00:00.000Z');
        let puntos = crudo.filter(p => p[2] <= ahora);
        if (caso === 'bueno' && enCurso) puntos = puntos.filter(p => p[2] <= ahora - 1000);
        if (caso === 'rafagas') puntos = puntos.filter(p => { const m = (p[2] - base) / MIN; return m % 13 < 5.5 && (!enCurso || p[2] < ahora - 7 * MIN); });
        if (caso === 'vacio') puntos = [crudo[2], crudo[Math.floor(crudo.length * .45)], crudo[Math.floor(crudo.length * .8)]];

        // --- tramos: la misma regla del contrato (mas de 30 s y mas de 150 m = hueco) ---
        const recorrido = [];
        let abierto = null;
        puntos.forEach((p, i) => {
            const q = puntos[i - 1];
            const m = q ? metros({ lat: q[0], lng: q[1] }, { lat: p[0], lng: p[1] }) : 0;
            if (q && p[2] - q[2] > HUECO_SEG * 1000 && m > HUECO_ANDANDO_M) {
                const mins = Math.round((p[2] - q[2]) / MIN);
                recorrido.push({
                    tipo: 'hueco', desde: iso(q[2]), hasta: iso(p[2]), puntos: [q, p], minutos: mins, metros: Math.round(m),
                    texto: 'Sin GPS ' + minutos(mins) + ' (' + (m / 1000).toFixed(1).replace('.', ',') + ' km)',
                });
                abierto = null;
            }
            if (!abierto) { abierto = { tipo: 'gps', desde: iso(p[2]), hasta: iso(p[2]), puntos: [] }; recorrido.push(abierto); }
            abierto.puntos.push(p); abierto.hasta = iso(p[2]);
        });

        // --- paradas ---
        const paradas = LUGARES.map((l, i) => {
            const h = horas[i], llego = h.llegada <= ahora, salio = h.salida <= ahora;
            const mal = i === 4;
            const eta = llego || !enCurso ? null : Math.round((h.llegada - ahora) / MIN);
            return {
                id: 7001 + i, routeId, orden: i + 1, ordenPlan: PLAN[i],
                nombre: TIPO[i % 3] + ' DEMO ' + (i + 1), direccion: 'Calle Demo ' + (100 + i * 37),
                lat: l[0], lng: l[1],
                estado: salio ? (mal ? 'no_entregada' : 'entregada') : llego ? 'en_parada' : 'pendiente',
                llegada: llego ? iso(h.llegada) : null, salida: salio ? iso(h.salida) : null,
                minutosEnParada: llego ? Math.round((Math.min(h.salida, ahora) - h.llegada) / MIN) : null,
                esDeposito: false, ruta: 'RUTA DEMO', unidad: i % 4 === 3 ? 'SAE LOMAS' : 'SAE BROWN', marcadaLejos: i === 1,
                etaMin: eta, etaHora: eta == null ? null : hora(h.llegada),
            };
        });
        const etaDep = enCurso ? Math.round((finDia - ahora) / MIN) : null;
        paradas.push({
            id: 7100, routeId, orden: 13, ordenPlan: 13, nombre: 'Depósito', direccion: null, lat: dep.lat, lng: dep.lng,
            estado: enCurso ? 'pendiente' : 'entregada', llegada: enCurso ? null : iso(finDia), salida: null, minutosEnParada: null,
            esDeposito: true, ruta: null, unidad: null, marcadaLejos: false,
            etaMin: etaDep, etaHora: etaDep == null ? null : hora(finDia),
        });
        const hechas = paradas.filter(p => !p.esDeposito && (p.estado === 'entregada' || p.estado === 'no_entregada')).length;

        // --- eventos ---
        const eventos = [{ t: iso(base), tipo: 'inicio', texto: 'Salió a repartir', paradaId: null }];
        for (const p of paradas) {
            if (p.esDeposito) { if (p.llegada) eventos.push({ t: p.llegada, tipo: 'fin', texto: 'Volvió al depósito', paradaId: p.id }); continue; }
            if (p.llegada) eventos.push({ t: p.llegada, tipo: 'llegada', texto: 'Llegó a ' + p.nombre, paradaId: p.id });
            if (p.salida) eventos.push(p.estado === 'entregada'
                ? { t: p.salida, tipo: 'entrega', texto: 'Entregó en ' + p.nombre, paradaId: p.id }
                : { t: p.salida, tipo: 'no_entrega', texto: 'No entregó en ' + p.nombre, paradaId: p.id });
        }
        for (const h of recorrido) if (h.tipo === 'hueco' && h.minutos >= 5) {
            eventos.push({ t: h.desde, tipo: 'corte_gps', texto: 'Se cortó el GPS', paradaId: null });
            eventos.push({ t: h.hasta, tipo: 'vuelve_gps', texto: 'Volvió el GPS después de ' + minutos(h.minutos), paradaId: null });
        }
        eventos.sort((a, b) => ms(a.t) - ms(b.t));

        const viaje = {
            routeId, tripId, reparto, estado: enCurso ? 'en_curso' : 'terminado',
            inicio: iso(base), fin: enCurso ? null : iso(finDia), hechas, total: LUGARES.length,
        };
        const r = {
            version: 1, servidorAhora: iso(ahora), dia, esHoy: enCurso, driverId, reparto, chofer: quien, usuarioApp: 'demo ' + reparto.toLowerCase(),
            vehiculo: 'AA 000 AA', unidad: 'SAE BROWN', estado: enCurso ? 'en_viaje' : 'terminado',
            enVivo: null, viajes: [viaje], recorrido, paradas, eventos, resumen: null, deposito: dep,
        };
        if (enCurso) r.enVivo = fichaDemo(r, puntos, ahora, caso === 'rafagas');

        // --- resumen ---
        const linea = armarLinea(r, null, ahora), suma = { andando: 0, detenido: 0, sin_gps: 0 };
        for (const x of linea.tramos) suma[x.tipo] += (x.hasta - x.desde) / MIN;
        let km = 0;
        puntos.forEach((p, i) => { if (i) km += metros({ lat: puntos[i - 1][0], lng: puntos[i - 1][1] }, { lat: p[0], lng: p[1] }) / 1000; });
        r.resumen = {
            km: Math.round(km * 10) / 10,
            minEnViaje: Math.round((linea.hasta - linea.desde) / MIN), minAndando: Math.round(suma.andando),
            minDetenido: Math.round(suma.detenido), minSinGps: Math.round(suma.sin_gps),
            pctConGps: Math.round(100 * suma.andando / Math.max(1, suma.andando + suma.sin_gps)),
            puntos: puntos.length, cortes: recorrido.filter(x => x.tipo === 'hueco').length,
            paradasHechas: hechas, paradasTotal: LUGARES.length,
            velocidadMaxKmh: puntos.reduce((m, p) => Math.max(m, p[3] || 0), 0),
        };
        return r;
    }

    /** La ficha de la Torre general (UnidadTorreR1) del reparto inventado. */
    function fichaDemo(r, puntos, ahora, mal) {
        const u = puntos[puntos.length - 1], edad = Math.round((ahora - u[2]) / 1000), v = r.viajes[0];
        const sig = r.paradas.find(p => p.estado === 'pendiente'), act = r.paradas.find(p => p.estado === 'en_parada');
        const cuenta = e => r.paradas.filter(p => !p.esDeposito && p.estado === e).length;
        const iso = t => new Date(t).toISOString();
        return {
            clave: 'u-' + r.driverId, driverId: r.driverId, reparto: r.reparto, chofer: r.chofer, usuarioApp: r.usuarioApp,
            vehiculo: r.vehiculo, unidad: r.unidad, auxiliares: [], dePrueba: true, estado: 'en_viaje',
            celular: { deviceId: 'demo-cel', etiqueta: 'Celular demo', appConectada: !mal, celularesHoy: 1, seguimientoCerrado: false },
            posicion: { lat: u[0], lng: u[1], precisionM: 8, velocidadKmh: u[3], rumbo: null, hora: iso(u[2]), recibido: iso(u[2] + 1000), edadSeg: edad, routeId: v.routeId },
            movimiento: { estado: mal ? 'sin_datos' : act ? 'detenido' : 'en_movimiento', venia: mal ? 'quieto' : null, desde: act ? act.llegada : null },
            situacion: { codigo: act ? 'en_parada' : 'en_camino', texto: act ? 'En ' + act.nombre : 'En camino', paradaId: act ? act.id : null, desde: act ? act.llegada : null },
            senal: {
                nivel: mal ? 'sin_senal' : 'excelente', causa: mal ? 'cortado' : 'ok', texto: mal ? 'Sin señal' : 'Excelente', detalle: '',
                sinDatosSeg: edad, ritmoSeg: 8, puntosUltMin: mal ? 0 : 7, esperadosUltMin: 7, precisionM: 8, demoraSeg: 1, cortes: mal ? 3 : 0, delDia: null,
            },
            viajeActual: v.routeId,
            proxima: sig ? { paradaId: sig.id, routeId: v.routeId, orden: sig.orden, nombre: sig.nombre, lat: sig.lat, lng: sig.lng, distanciaM: null, etaMin: sig.etaMin } : null,
            viajes: [{
                routeId: v.routeId, tripId: v.tripId, reparto: v.reparto, unidad: r.unidad, vuelta: 1, rutas: ['RUTA DEMO'], estado: 'en_curso',
                sinFichar: false, reordenado: true, inicio: v.inicio, fin: null,
                conteo: { total: v.total, entregadas: cuenta('entregada'), noEntregadas: cuenta('no_entregada'), pospuestas: 0, enParada: cuenta('en_parada'), hechas: v.hechas, faltan: v.total - v.hechas, sinUbicar: 0 },
                actualId: act ? act.id : null, siguienteId: sig ? sig.id : null,
                paradas: r.paradas.map(p => ({
                    id: p.id, orden: p.orden, ordenPlan: p.ordenPlan, nombre: p.nombre, direccion: p.direccion, lat: p.lat, lng: p.lng, estado: p.estado,
                    llegada: p.llegada, salida: p.salida, esDeposito: p.esDeposito, ruta: p.ruta, marcadaAM: null, marcadaLejos: p.marcadaLejos, intentos: 0, motivo: null,
                })),
            }],
            rastro: puntos.slice(-20).map(p => ({ lat: p[0], lng: p[1], t: p[2] })),
            salud: {
                causa: mal ? 'no_responde' : 'ok',
                detalle: mal ? 'El celular no responde: puede estar apagado, sin datos o con la app cerrada.' : 'El celular reporta bien.',
                accion: mal ? 'Llamalo y pedile que abra la app R14.' : null,
                frescura: frescuraDe(edad), texto: mal ? 'Sin datos ' + hace(edad) : 'Al día',
                datoHaceSeg: edad, puntoHaceSeg: edad, latidoHaceSeg: edad, late: true, informado: true,
                permiso: 'siempre', ubicacionPrendida: true, gpsCorriendo: true, enPantalla: false, appVersion: 'demo', bateria: null, cargando: null,
            },
        };
    }

    const puras = { metros, rumboEntre, hora, diaDe, sumarDias, minutos, hace, frescuraDe, frescuraVisible, aplanar, armarLinea, tramoEn, dondeEstaba, estadoParadaEn, horaDeParada, fueraDeOrden, marcasDeHora };
    G.R14TorreReparto = { __version: '20261225a', puras, crearDemo };
    if (typeof document === 'undefined') return;

    // ═══════════════════════ 3. La pantalla ═══════════════════════

    const API = '/api/v1/torre/reparto/';
    const SONDEO_MS = 30000, TOPE_PEDIDO_MS = 20000, ENTRE_PEDIDOS_MS = 5000;
    const URL_CLAVE = '/api/v1/settings/mapbox_access_token_public';
    const URL_CLAVE_PROD = 'https://r14trafico.com' + URL_CLAVE;
    const ESTILO_STANDARD = 'mapbox://styles/mapbox/standard';
    const ESTILO_CLARO = 'mapbox://styles/mapbox/light-v11', ESTILO_OSCURO = 'mapbox://styles/mapbox/dark-v11';
    const LIMITES = [[-59.60, -35.60], [-57.40, -34.00]];
    const oscuro = document.documentElement.getAttribute('data-theme') === 'dark';
    const TEXTO_UNIDAD = { en_viaje: 'En viaje', sin_iniciar: 'Todavía no salió', terminado: 'Terminó' };
    const TEXTO_PARADA = { pendiente: 'Pendiente', en_parada: 'Está acá', entregada: 'Entregada', no_entregada: 'No entregada', pospuesta: 'Vuelve más tarde' };
    const TEXTO_TRAMO = { andando: 'Andando', detenido: 'Detenido', sin_gps: 'Sin GPS' };
    const SVG_DEPOSITO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21V9l9-5 9 5v12"/><path d="M8 21v-8h8v8"/></svg>';
    const SVG_CAMION = '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="13" fill="var(--c,#0f172a)" stroke="#fff" stroke-width="2.5"/>';
    const SVG_FLECHA = '<path d="M20 11.5 26 26.5 20 23.2 14 26.5Z" fill="#fff"/></svg>', SVG_PUNTO = '<circle cx="20" cy="20" r="4.5" fill="#fff"/></svg>';

    const q = new URLSearchParams(location.search);
    const demo = q.get('demo') === '1';
    const $ = id => document.getElementById(id);

    const S = {
        abierta: performance.now(), vivo: null,
        chofer: q.get('chofer') || '',
        fecha: /^\d{4}-\d{2}-\d{2}$/.test(q.get('fecha') || '') ? q.get('fecha') : null,   // null = hoy
        caso: ['bueno', 'rafagas', 'vacio'].indexOf(q.get('caso')) >= 0 ? q.get('caso') : 'bueno',
        r: null, pts: [], linea: null, fuera: new Set(),
        base: null,                 // { servidor, perf }: el reloj
        datoMs: null,               // hora del ultimo dato del celular (punto o latido)
        conexion: 'ok',
        pedido: 0, ctrl: null, tSig: null, tPronto: null, ultimoPedido: -1e9,
        t: null,                    // hora mirada (ms); null = el presente / el dia entero
        andando: false, vel: 30, cuadro: null, ultCuadro: 0,
        elegida: null, firmaDatos: '', firmaLista: '', firmaMapa: '',
        socket: null,
    };
    const M = { mapa: null, listo: false, pines: new Map(), camion: null, dib: null, anim: null, popup: null, encuadrado: false, ultHecho: 0, respaldo: false, cargo: false };

    function el(tag, clase, texto) {
        const n = document.createElement(tag);
        if (clase) n.className = clase;
        if (texto != null) n.textContent = texto;
        return n;
    }
    const perf = () => performance.now();
    const ahora = () => (S.base ? S.base.servidor + (perf() - S.base.perf) : Date.now());
    const token = () => { try { return localStorage.getItem('r14.authToken') || ''; } catch (_) { return ''; } };
    const sinMovimiento = () => { try { return document.documentElement.getAttribute('data-r14-motion') === 'off' || matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; } };
    /** El dia que se esta mirando. */
    const diaMirado = () => S.fecha || (S.r && S.r.dia) || diaDe(ahora());
    const esHoy = () => !!(S.r && S.r.esHoy);

    // ---- carteles ----

    function cartel(titulo, texto, botones, chico) {
        const c = $('rr-cartel'), caja = el('div', 'r14r-caja');
        c.textContent = '';
        caja.appendChild(el('h2', null, titulo));
        if (texto) caja.appendChild(el('p', null, texto));
        if (botones && botones.length) {
            const fila = el('div');
            for (const b of botones) {
                const n = el(b.href ? 'a' : 'button', 'r14r-b', b.texto);
                if (b.href) n.href = b.href; else { n.type = 'button'; n.addEventListener('click', b.al); }
                fila.appendChild(n);
            }
            caja.appendChild(fila);
        }
        c.appendChild(caja);
        c.dataset.chico = chico ? '1' : '0';     // chico = deja la cabecera a mano (para cambiar de dia)
        c.hidden = false;
    }
    const quitarCartel = () => { $('rr-cartel').hidden = true; };

    function avisoArriba(texto) { const a = $('rr-aviso'); a.hidden = !texto; if (a.textContent !== (texto || '')) a.textContent = texto || ''; }

    // ---- pedir los datos ----

    function programar(espera) {
        clearTimeout(S.tSig);
        if (demo || S.conexion === 'frenado') return;
        S.tSig = setTimeout(() => { if (document.hidden) { programar(SONDEO_MS); return; } pedir(false); }, espera);
    }

    /** Un cambio avisado por el socket: se junta con otros y no pide mas de una vez cada 5 s. */
    function pedirPronto() {
        if (S.tPronto || demo || S.conexion === 'frenado') return;
        S.tPronto = setTimeout(() => { S.tPronto = null; pedir(false); }, Math.max(600, S.ultimoPedido + ENTRE_PEDIDOS_MS - perf()));
    }

    function pedir(deCero) {
        const n = ++S.pedido;
        clearTimeout(S.tSig);
        if (S.ctrl) S.ctrl.abort();
        S.ultimoPedido = perf();
        if (deCero) cartel('Cargando el reparto…', null, null, !!S.r);
        if (demo) {
            const hoy = diaDe(Date.now()), dia = S.fecha || (S.caso === 'vacio' ? sumarDias(hoy, -1) : hoy);
            const domingo = new Date(dia + 'T12:00:00Z').getUTCDay() === 0;
            llegaron(S.fecha && domingo ? null : crearDemo(S.caso, dia, dia !== hoy, perf() - S.abierta));
            return;
        }
        if (!token()) { sinSesion(); return; }
        const ctrl = S.ctrl = new AbortController();
        const tope = setTimeout(() => ctrl.abort(), TOPE_PEDIDO_MS);
        const url = location.origin + API + encodeURIComponent(S.chofer) + (S.fecha ? '?fecha=' + S.fecha : '');
        fetch(url, { headers: { Authorization: 'Bearer ' + token() }, cache: 'no-store', signal: ctrl.signal })
            .then(res => {
                const json = /json/.test(res.headers.get('content-type') || '');
                if (res.status === 401) return { mal: 'sesion' };
                if (res.status === 403) return { mal: 'permiso' };
                if (res.status === 404 && json) return { r: null };       // sin viaje ese dia
                if (!res.ok || !json) return { mal: 'error' };
                return res.json().then(r => ({ r }));
            })
            .catch(() => ({ mal: 'error' }))
            .then(x => {
                clearTimeout(tope);
                if (n !== S.pedido) return;                 // ya se pidio otra cosa (otro dia)
                S.ctrl = null;
                if (x.mal === 'sesion') { sinSesion(); return; }
                if (x.mal === 'permiso') { frenar(); cartel('Tu usuario no puede ver esta pantalla', 'Pedile acceso a un administrador.', [{ texto: 'Volver a la Torre', href: '/torre.html' }]); return; }
                if (x.mal) { fallo(); return; }
                S.conexion = 'ok';
                llegaron(x.r);
                if (!S.fecha || esHoy()) programar(SONDEO_MS);       // un dia cerrado ya no cambia
            });
    }

    function frenar() { S.conexion = 'frenado'; clearTimeout(S.tSig); }
    function sinSesion() {
        frenar();
        cartel('Hace falta iniciar sesión', 'Entrá al sistema en este navegador y volvé a abrir esta página.',
            [{ texto: 'Ir al sistema', href: '/planificacion.html#control' }, { texto: 'Ver una demostración', href: '/torre-reparto.html?demo=1' }]);
    }
    function fallo() {
        S.conexion = 'mal';
        if (!$('rr-cartel').hidden) cartel('No se pudo cargar', 'Revisá la conexión y probá de nuevo.', [{ texto: 'Reintentar', al: () => pedir(true) }], !!S.r);
        else { avisoArriba('Sin conexión con el servidor: lo que ves puede estar viejo. Reintentando…'); pintarFrescura(); }
        programar(10000);
    }

    function llegaron(r) {
        avisoArriba('');
        if (!r || (!(r.viajes || []).length && !(r.paradas || []).length && !(r.recorrido || []).length)) {
            S.r = r || (S.r ? Object.assign({}, S.r, { dia: S.fecha || S.r.dia, esHoy: false, enVivo: null, estado: 'terminado', viajes: [], recorrido: [], paradas: [], eventos: [], resumen: null }) : null);
            S.pts = []; S.linea = null; S.firmaDatos = ''; S.datoMs = null;
            soltarMomento();
            pintarTodo();
            $('rr-estado').hidden = true;
            cartel('Este chofer no tuvo viaje ese día', 'Elegí otro día arriba, o volvé a la Torre.', null, true);
            return;
        }
        S.r = r;
        const serv = ms(r.servidorAhora);
        S.base = { servidor: serv == null ? Date.now() : serv, perf: perf() };
        const salud = r.enVivo && r.enVivo.salud;
        const dato = salud && salud.datoHaceSeg != null ? S.base.servidor - salud.datoHaceSeg * 1000 : null;
        S.datoMs = dato;
        S.pts = aplanar(r.recorrido);
        S.fuera = fueraDeOrden(r.paradas);
        S.firmaDatos = JSON.stringify([r.paradas, r.viajes]);
        quitarCartel();
        pintarTodo();
    }

    // ---- pintar ----

    function pintarTodo() {
        document.title = (S.r ? S.r.reparto + ' · ' + S.r.chofer : 'Reparto') + ' — Torre de Control';
        recalcularLinea();
        pintarCabecera(); pintarFrescura(); pintarResumen(); pintarLista(); pintarHistorial(); pintarLinea(); pintarMomento();
        sincronizarMapa();
    }

    function recalcularLinea() { S.linea = S.r ? armarLinea(S.r, S.pts, esHoy() ? ahora() : null) : null; }

    function pintarCabecera() {
        const r = S.r;
        const hoy = esHoy() ? r.dia : diaDe(Date.now());
        const f = $('rr-fecha');
        f.max = hoy;
        if (document.activeElement !== f) f.value = diaMirado();
        $('rr-dia-despues').disabled = diaMirado() >= hoy;
        $('rr-hoy').disabled = diaMirado() >= hoy;
        if (!r) return;
        $('rr-reparto').textContent = r.reparto || 'Reparto';
        const sub = $('rr-chofer');
        sub.textContent = [r.chofer, r.vehiculo, r.unidad].filter(Boolean).join(' · ');
        sub.title = sub.textContent;
        const e = $('rr-estado');
        e.hidden = false;
        e.textContent = TEXTO_UNIDAD[r.estado] || '';
    }

    /** Corre cada segundo: solo toca textos. */
    function pintarFrescura() {
        const r = S.r, caja = $('rr-frescura'), vivo = r && r.esHoy && r.enVivo;
        caja.hidden = !vivo;
        if (!vivo) return;
        const salud = vivo.salud || {};
        const seg = S.datoMs == null ? null : Math.max(0, (ahora() - S.datoMs) / 1000);
        const enViaje = r.estado === 'en_viaje', f = enViaje ? frescuraVisible(vivo, seg) : frescuraDe(seg);
        const conDato = SIN_POSICION_DE_AHORA.includes(salud.causa) && frescuraDe(seg) === 'al_dia';
        let texto, causa = '';
        if (S.conexion !== 'ok') { texto = 'Sin confirmar'; causa = 'Esta pantalla perdió la conexión.'; }
        else if (!enViaje) texto = r.estado === 'terminado' ? 'Ya terminó' : 'Todavía no salió';
        else {
            texto = f === 'al_dia' ? (salud.frescura === 'al_dia' && salud.texto ? salud.texto : 'Al día') : f === 'atrasado' ? (conDato ? TEXTO_SIN_POSICION[salud.causa] : 'Atrasado') : 'Sin datos';
            const hayCausa = salud.causa && salud.causa !== 'ok' && salud.detalle;
            if (f !== 'al_dia') causa = hayCausa ? salud.detalle + (salud.accion ? ' ' + salud.accion : '') : 'Esperando el próximo dato del celular.';
            else if (hayCausa && salud.causa !== 'sin_informar') causa = salud.detalle + (salud.accion ? ' ' + salud.accion : '');     // aviso antes de que se corte
        }
        caja.dataset.f = enViaje && S.conexion === 'ok' ? f : 'al_dia';
        poner($('rr-hace'), seg == null ? 'Sin datos hoy' : hace(seg));
        poner($('rr-fresca-texto'), texto);
        poner($('rr-fresca-causa'), causa);
        if (M.camion) M.camion.el.dataset.f = S.t == null && enViaje && S.conexion === 'ok' ? f : 'al_dia';
    }
    function poner(n, texto) { if (n.textContent !== texto) n.textContent = texto; }

    function pintarResumen() {
        const c = $('rr-resumen'), s = S.r && S.r.resumen;
        c.textContent = '';
        if (!s) return;
        const dato = (rotulo, valor, atencion, ayuda) => { const d = el('div', atencion ? 'r14r-aten' : ''); if (ayuda) d.title = ayuda; d.append(el('dt', null, rotulo), el('dd', null, valor)); c.appendChild(d); };
        dato('Paradas', s.paradasHechas + ' de ' + s.paradasTotal);
        dato('Recorrido', s.km == null ? '—' : String(s.km).replace('.', ',') + ' km');
        dato('Andando', minutos(s.minAndando));
        dato('Detenido', minutos(s.minDetenido));
        dato('Sin GPS', minutos(s.minSinGps), s.minSinGps >= 5, 'Tiempo en que el camión se movió y el celular no mandó su ubicación');
        dato('Con GPS', s.pctConGps == null ? '—' : Math.round(s.pctConGps) + ' %', s.pctConGps != null && s.pctConGps < 90, 'Del tiempo que anduvo el camión, cuánto tuvo GPS. Lo esperado es 90 % o más.');      // el umbral por defecto: la respuesta del reparto no trae el configurado
    }

    function numeroDeParada(p, estado) {
        const n = el('span', 'r14r-num');
        n.dataset.e = p.esDeposito ? 'deposito' : estado;
        if (p.esDeposito) n.innerHTML = SVG_DEPOSITO; else n.textContent = p.orden;
        return n;
    }

    function pintarLista() {
        const cont = $('rr-paradas'), r = S.r, paradas = (r && r.paradas) || [];
        const estados = paradas.map(p => estadoParadaEn(p, S.t, r.eventos));
        const firma = S.firmaDatos + estados + '|' + S.elegida;
        if (firma === S.firmaLista) return;                      // nada cambio: no se redibuja
        S.firmaLista = firma;
        const scroll = cont.scrollTop, foco = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.parada : null;
        cont.textContent = '';
        if (!paradas.length) { cont.appendChild(el('p', 'r14r-vacio', 'Este reparto no tiene paradas cargadas.')); return; }
        const viajes = r.viajes || [];
        let rutaPrevia = null;
        paradas.forEach((p, i) => {
            if (viajes.length > 1 && p.routeId !== rutaPrevia) {
                rutaPrevia = p.routeId;
                const k = viajes.findIndex(v => v.routeId === p.routeId), v = viajes[k];
                if (v) cont.appendChild(el('div', 'r14r-viaje', 'Viaje ' + (k + 1) + ' · ' + v.reparto + ' · ' + v.hechas + ' de ' + v.total));
            }
            const e = estados[i], b = el('button', 'r14r-par');
            b.type = 'button'; b.dataset.parada = p.id;
            if (p.id === S.elegida) b.setAttribute('aria-current', 'true');
            b.appendChild(numeroDeParada(p, e));
            const medio = el('span');
            medio.appendChild(el('span', 'r14r-par-nombre', p.nombre));
            const sub = [];
            if (!p.esDeposito && e !== 'entregada' && e !== 'no_entregada') sub.push(TEXTO_PARADA[e]);
            if (p.unidad) sub.push(p.unidad);
            if (!p.esDeposito && p.ordenPlan !== p.orden) sub.push('en el plan era la ' + p.ordenPlan + 'ª');
            if (sub.length) medio.append(el('br'), el('span', 'r14r-par-sub', sub.join(' · ')));
            const tags = el('span');
            if (e === 'no_entregada') tags.appendChild(el('span', 'r14r-tag r14r-mal', 'No entregada'));
            if (S.fuera.has(p.id) && e !== 'pendiente') tags.appendChild(el('span', 'r14r-tag', 'Fuera de orden'));
            if (p.marcadaLejos && e !== 'pendiente') tags.appendChild(el('span', 'r14r-tag r14r-ojo', 'Marcada lejos'));
            if (p.lat == null || p.lng == null) tags.appendChild(el('span', 'r14r-tag r14r-ojo', 'Sin ubicación en el mapa'));
            if (tags.childNodes.length) medio.append(el('br'), tags);
            b.appendChild(medio);

            const h = el('span', 'r14r-par-hora'), lle = ms(p.llegada), sal = ms(p.salida);
            if (e !== 'pendiente' && (lle != null || sal != null)) {
                const verSalida = sal != null && (S.t == null || S.t >= sal);
                h.append(lle != null ? hora(lle) + (verSalida ? ' – ' + hora(sal) : '') : 'salió ' + hora(sal));
                if (p.minutosEnParada != null && (verSalida || S.t == null) && !p.esDeposito) h.appendChild(el('small', null, minutos(p.minutosEnParada) + ' en la parada'));
            } else if (S.t == null && p.etaHora) {
                h.append('≈ ' + p.etaHora);
                h.appendChild(el('small', null, p.etaMin != null ? 'en ' + minutos(p.etaMin) : 'estimada'));
            } else h.append('—');
            b.appendChild(h);
            b.addEventListener('click', () => elegirParada(p.id, 'lista'));
            cont.appendChild(b);
        });
        cont.scrollTop = scroll;
        if (foco) { const n = cont.querySelector('[data-parada="' + foco + '"]'); if (n) n.focus({ preventScroll: true }); }
    }

    function pintarHistorial() {
        const cont = $('rr-historial'), ev = (S.r && S.r.eventos) || [], firma = JSON.stringify(ev);
        if (cont.dataset.n === firma) return;
        cont.dataset.n = firma;
        const scroll = cont.scrollTop;
        cont.textContent = '';
        if (!ev.length) cont.appendChild(el('p', 'r14r-vacio', 'Todavía no pasó nada en este reparto.'));
        for (const e of ev) {
            const b = el('button', 'r14r-ev'), t = ms(e.t);
            b.type = 'button'; b.dataset.tipo = e.tipo; b.title = 'Ver dónde estaba a esa hora';
            b.append(el('time', null, t == null ? '—' : hora(t)), el('span', null, e.texto));
            b.addEventListener('click', () => { if (t != null) { pausar(); irA(t, true); } });
            cont.appendChild(b);
        }
        cont.scrollTop = scroll;
    }

    const pct = t => Math.max(0, Math.min(100, 100 * (t - S.linea.desde) / (S.linea.hasta - S.linea.desde)));

    function pintarLinea() {
        const barra = $('rr-barra'), marcas = $('rr-marcas'), horas = $('rr-horas'), l = S.linea, caja = $('rr-linea');
        barra.textContent = marcas.textContent = horas.textContent = '';
        caja.setAttribute('aria-disabled', String(!l));
        $('rr-play').disabled = !l || !S.pts.length;
        if (!l) { horas.appendChild(el('span', null, 'Sin horas para mostrar')).style.left = '50%'; pintarCursor(); return; }
        for (const x of l.tramos) {
            const i = el('i', 'r14r-m-' + x.tipo);
            i.style.left = pct(x.desde) + '%'; i.style.width = (pct(x.hasta) - pct(x.desde)) + '%';
            barra.appendChild(i);
        }
        for (const p of S.r.paradas || []) {
            if (p.esDeposito || (p.estado !== 'entregada' && p.estado !== 'no_entregada')) continue;
            const t = horaDeParada(p, S.r.eventos);
            if (t == null) continue;
            const i = el('i'); i.dataset.e = p.estado; i.style.left = pct(t) + '%'; marcas.appendChild(i);
        }
        for (const t of marcasDeHora(l.desde, l.hasta)) {
            const x = pct(t);
            if (x < 1.5 || x > 98.5) continue;                   // que no se corte en los bordes
            const s = el('span', null, hora(t)); s.style.left = x + '%'; horas.appendChild(s);
        }
        caja.setAttribute('aria-valuemin', '0');
        caja.setAttribute('aria-valuemax', String(Math.round((l.hasta - l.desde) / MIN)));
        pintarCursor();
    }

    function textoDeHora(t, corto) {
        const x = tramoEn(S.linea, t), d = dondeEstaba(S.pts, t);
        let s = hora(t, !corto) + (x ? ' · ' + TEXTO_TRAMO[x.tipo] : '');
        if (x && x.tipo === 'andando' && d && d.kmh) s += ' a ' + Math.round(d.kmh) + ' km/h';
        if (x && x.tipo === 'sin_gps') s += d ? ' (lugar aproximado)' : ' (no se sabe dónde estaba)';
        return s;
    }

    function pintarCursor() {
        const c = $('rr-cursor'), l = S.linea, t = S.t != null ? S.t : (esHoy() && l ? l.hasta : null);
        c.hidden = !l || t == null;
        if (c.hidden) return;
        c.style.left = pct(t) + '%';
        $('rr-linea').setAttribute('aria-valuenow', String(Math.round((t - l.desde) / MIN)));
        $('rr-linea').setAttribute('aria-valuetext', textoDeHora(t, true));
    }

    function pintarMomento() {
        const b = $('rr-soltar');
        poner($('rr-play'), S.andando ? 'Pausar' : 'Reproducir');
        poner($('rr-momento'), S.t != null ? textoDeHora(S.t) : !S.linea ? '' : esHoy() && S.r.estado === 'en_viaje' ? 'En vivo' : 'El día entero');
        b.hidden = S.t == null;
        poner(b, esHoy() && S.r.estado === 'en_viaje' ? 'Volver al vivo' : 'Ver el día entero');
    }

    // ---- mirar una hora y reproducir ----

    function irA(t, mover) {
        if (!S.linea) return;
        S.t = Math.max(S.linea.desde, Math.min(S.linea.hasta, t));
        pintarCursor(); pintarMomento(); pintarLista(); pintarCamion(true); pintarPines(); pintarHecho(false);
        if (mover) seguirCamion();
    }
    function pausar() { S.andando = false; cancelAnimationFrame(S.cuadro); pintarMomento(); if (S.t != null) pintarHecho(true); }
    function soltarMomento() {
        pausar();
        S.t = null;
        pintarCursor(); pintarMomento(); pintarLista(); pintarCamion(true); pintarPines(); pintarHecho(true); pintarFrescura();
    }
    function reproducir() {
        if (!S.linea || !S.pts.length) return;
        if (S.t == null || S.t >= S.linea.hasta) irA(S.linea.desde, true);
        S.andando = true; S.ultCuadro = perf();
        pintarMomento();
        const paso = () => {
            if (!S.andando) return;
            const p = perf(), dt = Math.min(250, p - S.ultCuadro);        // si la pestaña estuvo oculta, no salta
            S.ultCuadro = p;
            const t = S.t + dt * S.vel;
            if (t >= S.linea.hasta) {
                if (esHoy() && S.r.estado === 'en_viaje') soltarMomento(); else { irA(S.linea.hasta, true); pausar(); }
                return;
            }
            irA(t, true);
            S.cuadro = requestAnimationFrame(paso);
        };
        S.cuadro = requestAnimationFrame(paso);
    }

    function elegirParada(id, origen) {
        S.elegida = id;
        pintarLista(); pintarPines();
        const p = S.r.paradas.find(x => x.id === id);
        if (!p) return;
        if (origen === 'mapa') {
            verPestana('paradas');
            const n = $('rr-paradas').querySelector('[data-parada="' + id + '"]');
            if (n) n.scrollIntoView({ block: 'nearest' });
        }
        if (M.mapa && p.lat != null && p.lng != null) {
            if (origen !== 'mapa') M.mapa.easeTo({ center: [p.lng, p.lat], zoom: Math.max(M.mapa.getZoom(), 14.5), duration: 500 });
            const lle = ms(p.llegada), sal = ms(p.salida);
            globoMapa([p.lng, p.lat], (p.esDeposito ? '' : p.orden + '. ') + p.nombre, [p.direccion, p.esDeposito ? null : TEXTO_PARADA[p.estado],
                lle != null ? 'Llegó ' + hora(lle) + (sal != null ? ', salió ' + hora(sal) : '') : p.etaHora ? 'Llegaría a las ' + p.etaHora : null]);
        }
    }

    function verPestana(cual) {
        for (const x of ['paradas', 'historial']) { $('rr-' + x).hidden = x !== cual; $('rr-tab-' + x).setAttribute('aria-selected', String(x === cual)); }
    }

    // ---- el mapa ----

    function cartelMapa(titulo, texto) {
        const c = $('rr-mapa-cartel');
        c.textContent = '';
        c.append(el('strong', null, titulo), el('span', null, texto));
        c.hidden = false;
    }

    /** La clave, igual que la Torre general: del propio servidor; en la demo local, de la pagina publicada. */
    function buscarClave() {
        const leer = res => (res && res.ok ? res.json().then(d => (typeof d === 'string' && d.trim()) ? d.trim() : null) : null);
        return fetch(location.origin + URL_CLAVE, { cache: 'no-store' }).then(leer).catch(() => null).then(c => {
            if (c || !demo || (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1')) return c;
            return fetch(URL_CLAVE_PROD, { credentials: 'omit', cache: 'no-store' }).then(leer).catch(() => null);
        });
    }

    function iniciarMapa() {
        const igual = 'Las paradas, el historial y la línea de tiempo funcionan igual.';
        if (q.get('sinmapa') === '1') { cartelMapa('Mapa apagado', igual); return; }
        const gl = G.mapboxgl;
        if (!gl || !gl.Map) { cartelMapa('No se pudo cargar el mapa', igual); return; }
        if (gl.supported && !gl.supported()) { cartelMapa('Este navegador no puede mostrar el mapa', 'Probá con Chrome o Edge actualizados. ' + igual); return; }
        buscarClave().then(clave => {
            if (!clave) { cartelMapa('No se pudo cargar el mapa', 'Falta la clave del mapa. ' + igual); return; }
            const mapa = new gl.Map({
                container: $('rr-mapa'), accessToken: clave, style: ESTILO_STANDARD,
                center: [DEPOSITO_DEF.lng, DEPOSITO_DEF.lat], zoom: 11.5, minZoom: 8.5, maxZoom: 19, maxBounds: LIMITES,
                pitch: 0, projection: 'mercator', dragRotate: false, attributionControl: false,
            });
            M.mapa = mapa;
            mapa.addControl(new gl.AttributionControl({ compact: true }));
            mapa.addControl(new gl.NavigationControl({ showCompass: false }), 'top-right');
            const simple = () => {
                if (M.cargo || M.respaldo) return;
                M.respaldo = true;
                try { mapa.setStyle(oscuro ? ESTILO_OSCURO : ESTILO_CLARO, { diff: false }); } catch (_) { /* nada */ }
            };
            // Con una escucha de 'error', Mapbox no escribe el error (puede traer la direccion con la clave).
            mapa.on('error', () => {
                if (M.cargo) return;
                if (M.respaldo) cartelMapa('No se pudo cargar el mapa', igual); else simple();
            });
            setTimeout(() => { if (!document.hidden) simple(); }, 12000);
            mapa.on('style.load', () => {
                M.cargo = true;
                $('rr-mapa-cartel').hidden = true;
                if (!M.respaldo) {
                    const conf = { lightPreset: oscuro ? 'night' : 'day', theme: 'faded', show3dObjects: false, showPointOfInterestLabels: false, showTransitLabels: false };
                    for (const k of Object.keys(conf)) { try { mapa.setConfigProperty('basemap', k, conf[k]); } catch (_) { /* nada */ } }
                }
                agregarCapas();
                M.listo = true; S.firmaMapa = '';
                sincronizarMapa();
            });
            mapa.on('click', ev => {
                const f = mapa.getLayer('rr-hueco-toque') ? mapa.queryRenderedFeatures(ev.point, { layers: ['rr-hueco-toque'] })[0] : null;
                if (f) globoMapa(ev.lngLat, f.properties.texto, ['De ' + f.properties.desde + ' a ' + f.properties.hasta]);
            });
            mapa.on('mousemove', 'rr-hueco-toque', () => { mapa.getCanvas().style.cursor = 'pointer'; });
            mapa.on('mouseleave', 'rr-hueco-toque', () => { mapa.getCanvas().style.cursor = ''; });
            $('rr-ver-todo').hidden = false;
            sincronizarMapa();
        }).catch(() => cartelMapa('No se pudo cargar el mapa', igual));
    }

    const VACIO = { type: 'FeatureCollection', features: [] };
    const linea = (coords, props) => ({ type: 'Feature', properties: props || {}, geometry: { type: 'LineString', coordinates: coords } });

    function agregarCapas() {
        const m = M.mapa, junta = { 'line-cap': 'round', 'line-join': 'round' };
        for (const id of ['rr-gps', 'rr-hueco', 'rr-hecho']) if (!m.getSource(id)) m.addSource(id, { type: 'geojson', data: VACIO });
        const capa = (id, source, paint, layout) => { if (!m.getLayer(id)) m.addLayer({ id, type: 'line', source, layout: layout || junta, paint: Object.assign({ 'line-emissive-strength': 1 }, paint) }); };
        capa('rr-hueco-linea', 'rr-hueco', { 'line-color': oscuro ? '#cbd5e1' : '#64748b', 'line-width': 3, 'line-dasharray': [1.5, 1.8] }, { 'line-cap': 'butt', 'line-join': 'round' });
        capa('rr-gps-borde', 'rr-gps', { 'line-color': oscuro ? '#0f172a' : '#ffffff', 'line-width': 7 });
        capa('rr-gps-linea', 'rr-gps', { 'line-color': oscuro ? '#cbd5e1' : '#475569', 'line-width': 4 });
        capa('rr-hecho-linea', 'rr-hecho', { 'line-color': oscuro ? '#ffffff' : '#0f172a', 'line-width': 5 });
        capa('rr-hueco-toque', 'rr-hueco', { 'line-color': '#000000', 'line-opacity': 0.01, 'line-width': 20 });
    }

    function sincronizarMapa() {
        if (!M.mapa || !S.r) return;
        const r = S.r, ult = S.pts[S.pts.length - 1];
        const firma = r.driverId + r.dia + S.pts.length + '/' + (ult ? ult.t : 0) + '/' + r.recorrido.length;
        if (M.listo && firma !== S.firmaMapa) {
            S.firmaMapa = firma;
            const gps = [], huecos = [];
            for (const tr of r.recorrido) {
                const c = tr.puntos.map(p => [p[1], p[0]]);
                if (c.length < 2) continue;
                if (tr.tipo === 'hueco') huecos.push(linea(c, { texto: tr.texto || 'Sin GPS', desde: hora(ms(tr.desde)), hasta: hora(ms(tr.hasta)) }));
                else gps.push(linea(c));
            }
            M.mapa.getSource('rr-gps').setData({ type: 'FeatureCollection', features: gps });
            M.mapa.getSource('rr-hueco').setData({ type: 'FeatureCollection', features: huecos });
            pintarHecho(true);
        }
        pintarPines(); pintarCamion(false);
        if (!M.encuadrado) encuadrar(false);
    }

    /** Lo ya recorrido en la reproduccion, mas oscuro. Como mucho 5 veces por segundo. */
    function pintarHecho(yaMismo) {
        if (!M.listo) return;
        const p = perf();
        if (!yaMismo && S.andando && p - M.ultHecho < 200) return;
        M.ultHecho = p;
        const f = [];
        const d = S.t == null ? null : dondeEstaba(S.pts, S.t);
        if (d) {
            let c = [];
            const cerrar = () => { if (c.length > 1) f.push(linea(c)); c = []; };
            for (let i = 0; i <= d.i; i++) { if (S.pts[i].hueco) cerrar(); c.push([S.pts[i].lng, S.pts[i].lat]); }
            if (!d.aprox) c.push([d.lng, d.lat]);
            cerrar();
        }
        M.mapa.getSource('rr-hecho').setData({ type: 'FeatureCollection', features: f });
    }

    function pintarPines() {
        if (!M.mapa || !S.r) return;
        const vale = new Set(), mismoLugar = new Map();
        const lista = S.r.paradas.filter(p => p.lat != null && p.lng != null);
        if (!lista.some(p => p.esDeposito) && S.r.deposito) lista.push({ id: 'dep', esDeposito: true, estado: 'pendiente', lat: S.r.deposito.lat, lng: S.r.deposito.lng, nombre: 'Depósito' });
        for (const p of lista) {
            const lugar = p.lat.toFixed(4) + ',' + p.lng.toFixed(4);
            const veces = mismoLugar.get(lugar) || 0;
            if (p.esDeposito && veces) continue;
            mismoLugar.set(lugar, veces + 1);
            const e = estadoParadaEn(p, S.t, S.r.eventos), clave = String(p.id);
            const firma = [e, p.orden, p.lat, p.lng, veces, p.id === S.elegida].join('|');
            vale.add(clave);
            let m = M.pines.get(clave);
            if (m && m.firma === firma) continue;
            if (!m) {
                const n = el('button', 'r14r-pin');
                n.type = 'button';
                n.addEventListener('click', ev => { ev.stopPropagation(); if (p.id !== 'dep') elegirParada(p.id, 'mapa'); });
                m = { n, marker: new G.mapboxgl.Marker({ element: n }).setLngLat([p.lng, p.lat]).addTo(M.mapa) };
                M.pines.set(clave, m);
            }
            m.firma = firma;
            m.n.textContent = '';
            m.n.appendChild(numeroDeParada(p, e));
            m.n.title = p.nombre;
            m.n.setAttribute('aria-label', (p.esDeposito ? '' : 'Parada ' + p.orden + ', ') + p.nombre);
            m.n.classList.toggle('r14r-sel', p.id === S.elegida);
            m.n.style.zIndex = p.id === S.elegida ? 6 : e === 'en_parada' ? 5 : e === 'no_entregada' ? 4 : 3;
            m.marker.setLngLat([p.lng, p.lat]).setOffset([veces * 20, 0]);      // dos escuelas en la misma direccion: una al lado de la otra
        }
        for (const [k, m] of M.pines) if (!vale.has(k)) { m.marker.remove(); M.pines.delete(k); }
    }

    /** Donde va el camion: a la hora mirada, o en vivo. null = no se muestra. */
    function lugarDelCamion() {
        if (!S.r) return null;
        if (S.t != null) return dondeEstaba(S.pts, S.t);
        if (!esHoy()) return null;
        const v = S.vivo, ult = S.pts[S.pts.length - 1], pos = S.r.enVivo && S.r.enVivo.posicion;
        const op = [];
        if (v) op.push(v);
        if (pos) op.push({ lat: pos.lat, lng: pos.lng, rumbo: pos.rumbo, t: ms(pos.hora) || 0 });
        if (ult) op.push({ lat: ult.lat, lng: ult.lng, rumbo: null, t: ult.t });
        if (!op.length) return null;
        const m = op.reduce((a, b) => (b.t > a.t ? b : a));
        if (m.rumbo == null) { const d = dondeEstaba(S.pts, m.t); m.rumbo = d && d.rumbo; }
        return m;
    }

    function pintarCamion(deUna) {
        if (!M.mapa) return;
        const d = lugarDelCamion();
        if (!d) { if (M.camion) { M.camion.marker.remove(); M.camion = null; } cancelAnimationFrame(M.anim); return; }
        if (!M.camion) {
            const n = el('div', 'r14r-camion'), caja = el('div');
            n.appendChild(caja);
            n.style.zIndex = 10;
            M.camion = { el: n, caja, forma: '', marker: new G.mapboxgl.Marker({ element: n }).setLngLat([d.lng, d.lat]).addTo(M.mapa) };
            M.dib = { lat: d.lat, lng: d.lng };
            deUna = true;
            pintarFrescura();
        }
        const forma = d.rumbo == null ? 'punto' : 'flecha';
        if (M.camion.forma !== forma) { M.camion.forma = forma; M.camion.caja.innerHTML = SVG_CAMION + (forma === 'flecha' ? SVG_FLECHA : SVG_PUNTO); }
        M.camion.caja.style.transform = 'rotate(' + Math.round(d.rumbo || 0) + 'deg)';       // el hijo, nunca el marcador
        M.camion.el.dataset.aprox = d.aprox && S.t != null ? '1' : '0';
        cancelAnimationFrame(M.anim);
        const mover = (lat, lng) => { M.dib = { lat, lng }; M.camion.marker.setLngLat([lng, lat]); };
        const o = M.dib, lejos = metros(o, d);
        if (deUna || lejos < 1 || lejos > 1000 || sinMovimiento() || document.hidden) { mover(d.lat, d.lng); return; }
        const ini = perf(), dura = 1500;                         // llega un punto: el camion avanza hasta ahi
        const paso = () => {
            const f = Math.min(1, (perf() - ini) / dura);
            if (!M.camion) return;
            mover(o.lat + (d.lat - o.lat) * f, o.lng + (d.lng - o.lng) * f);
            if (f < 1) M.anim = requestAnimationFrame(paso);
        };
        M.anim = requestAnimationFrame(paso);
    }

    /** Si el camion se sale de la vista, el mapa lo acompaña. */
    function seguirCamion() {
        if (!M.mapa || !M.dib || !M.camion || M.mapa.isMoving()) return;
        const p = M.mapa.project([M.dib.lng, M.dib.lat]), c = $('rr-mapa');
        if (p.x < 50 || p.y < 50 || p.x > c.clientWidth - 50 || p.y > c.clientHeight - 50) M.mapa.easeTo({ center: [M.dib.lng, M.dib.lat], duration: 400 });
    }

    function encuadrar(conAnimacion) {
        if (!M.mapa || !S.r) return;
        const b = new G.mapboxgl.LngLatBounds();
        let n = 0;
        const suma = p => { if (p && p.lat != null && p.lng != null) { b.extend([p.lng, p.lat]); n++; } };
        S.r.paradas.forEach(suma); S.pts.forEach(suma);
        if (!n) return;
        suma(S.r.deposito);
        M.encuadrado = true;
        M.mapa.fitBounds(b, { padding: 50, maxZoom: 15, duration: conAnimacion ? 500 : 0 });
    }

    function globoMapa(lngLat, titulo, renglones) {
        if (M.popup) M.popup.remove();
        const c = el('div', 'r14r-pop');
        c.appendChild(el('strong', null, titulo));
        for (const x of renglones) if (x) c.appendChild(el('div', null, x));
        M.popup = new G.mapboxgl.Popup({ offset: 18, maxWidth: '280px', closeButton: false }).setLngLat(lngLat).setDOMContent(c).addTo(M.mapa);
    }

    // ---- en vivo: el mismo socket y los mismos eventos de la Torre general ----

    const esMiViaje = (routeId, tripId) => !!(S.r && (S.r.viajes || []).some(v => (routeId != null && v.routeId === Number(routeId)) || (tripId != null && v.tripId === Number(tripId))));

    function llegoPosicion(a) {
        if (!a || !esHoy() || String(a.driverId) !== S.chofer) return;
        const t = ms(a.hora);
        if (t == null) return;
        if (S.datoMs == null || t > S.datoMs) S.datoMs = t;
        pintarFrescura();
        if (a.mostrable === false) return;                       // mala precision: no mueve el camion
        const ult = S.pts[S.pts.length - 1];
        if (S.vivo && t <= S.vivo.t) return;
        S.vivo = { lat: a.lat, lng: a.lng, rumbo: a.rumbo, t };
        if (!ult || t > ult.t) {
            const lejos = ult ? metros(ult, a) : Infinity;
            // Puede faltar lo del medio (los celulares mandan de a tandas): lo completa el servidor.
            if (!ult || (t - ult.t > HUECO_SEG * 1000 && lejos > HUECO_ANDANDO_M)) pedirPronto();
            else {
                const p = [a.lat, a.lng, t, a.velocidadKmh == null ? null : a.velocidadKmh], rec = S.r.recorrido, tr = rec[rec.length - 1];
                if (tr && tr.tipo === 'gps') { tr.puntos.push(p); tr.hasta = a.hora; }
                else { const u = [ult.lat, ult.lng, ult.t, ult.kmh]; rec.push({ tipo: 'gps', desde: new Date(ult.t).toISOString(), hasta: a.hora, puntos: [u, p] }); }
                S.pts.push({ lat: a.lat, lng: a.lng, t, kmh: p[3], hueco: false });
            }
        }
        sincronizarMapa();
    }

    function conectar() {
        if (demo || S.socket || !token() || typeof G.io !== 'function') return;
        let s;
        try { s = S.socket = G.io(location.origin, { transports: ['websocket', 'polling'] }); } catch (_) { return; }
        s.on('connect', () => { s.emit('torre:mirar', { ver: true, token: token() }); if (S.conexion === 'mal') pedirPronto(); });
        s.on('torre:posicion', llegoPosicion);
        s.on('stop:updated', d => {
            const x = d && (d.stop || d);
            if (!x || !esHoy()) return;
            if (S.r.paradas.some(p => p.id === x.id) || esMiViaje(x.routeId || (x.route && x.route.id), null)) pedirPronto();
        });
        s.on('route:updated', d => { if (d && esHoy() && esMiViaje(d.routeId, null)) pedirPronto(); });
        s.on('trip:updated', d => {
            if (!d || !esHoy()) return;
            const ids = d.tripIds || [d.tripId != null ? d.tripId : d.trip && d.trip.id];
            if (ids.some(i => esMiViaje(null, i))) pedirPronto();
        });
        s.on('torre:rechazo', d => { if (d && d.motivo === 'sin_permiso') return; if (!token()) sinSesion(); });
    }

    // ---- controles ----

    function cambiarDia(dia) {
        const hoy = esHoy() ? S.r.dia : diaDe(Date.now());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dia || '') || dia > hoy) return;
        S.fecha = dia === hoy ? null : dia;
        const u = new URL(location.href);
        if (S.fecha) u.searchParams.set('fecha', S.fecha); else u.searchParams.delete('fecha');
        history.pushState(null, '', u);
        otroDia();
    }
    function otroDia() {
        S.vivo = null; S.elegida = null; M.encuadrado = false;
        if (M.popup) { M.popup.remove(); M.popup = null; }
        soltarMomento();
        pedir(true);
        pintarCabecera();
    }

    function engancharControles() {
        $('rr-dia-antes').addEventListener('click', () => cambiarDia(sumarDias(diaMirado(), -1)));
        $('rr-dia-despues').addEventListener('click', () => cambiarDia(sumarDias(diaMirado(), 1)));
        $('rr-hoy').addEventListener('click', () => cambiarDia(diaDe(Date.now())));
        $('rr-fecha').addEventListener('change', ev => cambiarDia(ev.target.value));
        G.addEventListener('popstate', () => { const f = new URLSearchParams(location.search).get('fecha'); S.fecha = /^\d{4}-\d{2}-\d{2}$/.test(f || '') ? f : null; otroDia(); });
        for (const x of ['paradas', 'historial']) $('rr-tab-' + x).addEventListener('click', () => verPestana(x));
        $('rr-play').addEventListener('click', () => (S.andando ? pausar() : reproducir()));
        $('rr-soltar').addEventListener('click', soltarMomento);
        $('rr-ver-todo').addEventListener('click', () => encuadrar(true));
        for (const b of document.querySelectorAll('[data-vel]')) b.addEventListener('click', () => {
            S.vel = Number(b.dataset.vel);
            for (const o of document.querySelectorAll('[data-vel]')) o.setAttribute('aria-pressed', String(o === b));
        });

        const caja = $('rr-linea'), globo = $('rr-globo');
        let arrastra = false;
        const horaDe = ev => { const c = caja.getBoundingClientRect(); return S.linea.desde + Math.max(0, Math.min(1, (ev.clientX - c.left) / c.width)) * (S.linea.hasta - S.linea.desde); };
        const mostrarGlobo = ev => {
            const c = caja.getBoundingClientRect();
            globo.hidden = false; globo.textContent = textoDeHora(horaDe(ev), true);
            const mitad = globo.offsetWidth / 2;
            globo.style.left = Math.max(mitad, Math.min(c.width - mitad, ev.clientX - c.left)) + 'px';
        };
        caja.addEventListener('pointerdown', ev => { if (!S.linea || ev.button) return; arrastra = true; try { caja.setPointerCapture(ev.pointerId); } catch (_) { /* nada */ } pausar(); irA(horaDe(ev), true); });
        caja.addEventListener('pointermove', ev => { if (!S.linea) return; mostrarGlobo(ev); if (arrastra) irA(horaDe(ev), true); });
        for (const f of ['pointerup', 'pointercancel']) caja.addEventListener(f, () => { arrastra = false; });
        caja.addEventListener('pointerleave', () => { globo.hidden = true; });
        caja.addEventListener('keydown', ev => {
            if (!S.linea) return;
            const paso = (ev.shiftKey ? 10 : 1) * MIN, t = S.t != null ? S.t : S.linea.hasta;
            const a = { ArrowLeft: t - paso, ArrowDown: t - paso, ArrowRight: t + paso, ArrowUp: t + paso, Home: S.linea.desde, End: S.linea.hasta }[ev.key];
            if (a == null) return;
            ev.preventDefault(); pausar(); irA(a, true);
        });
        document.addEventListener('visibilitychange', () => { if (!document.hidden && !demo && esHoy() && S.conexion !== 'frenado') pedirPronto(); });
    }

    function arrancar() {
        engancharControles();
        if (demo) {
            $('rr-demo').hidden = false;
            $('rr-volver').href = '/torre.html?demo=1';
            const marcar = () => { for (const b of document.querySelectorAll('[data-caso]')) b.setAttribute('aria-pressed', String(b.dataset.caso === S.caso)); };
            for (const b of document.querySelectorAll('[data-caso]')) b.addEventListener('click', () => { S.caso = b.dataset.caso; S.fecha = null; marcar(); otroDia(); });
            marcar();
        } else if (!S.chofer) {
            cartel('Falta elegir el reparto', 'Abrí esta pantalla desde la Torre, tocando un reparto.', [{ texto: 'Volver a la Torre', href: '/torre.html' }]);
            return;
        }
        pedir(true);
        iniciarMapa();
        conectar();
        let n = 0;
        setInterval(() => {
            if (document.hidden) return;
            if (demo && S.caso === 'bueno' && !S.fecha && n % 8 === 7) pedir(false);      // en la demo el dia sigue andando
            pintarFrescura();
            // la barra crece con el dia: cada 15 s, y no mientras se mira otra hora
            if (++n % 15 === 0 && esHoy() && S.r.estado === 'en_viaje' && S.t == null) { recalcularLinea(); pintarLinea(); }
        }, 1000);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arrancar);
    else arrancar();
})();
