/* R14 · Torre de Control 3D · Panel (paquete D, PLAN.md 9.D).
 *
 * Arma todo el HTML de la pantalla menos el contenido del mapa: barra con contadores que filtran,
 * lista "Atención primero", detalle del reparto con su señal y la línea de tiempo de paradas,
 * novedades, avisos emergentes, carteles de estado y error, barra de la demo y ayuda.
 *
 * Reglas (PLAN.md 6.1): al cargarse no toca document; todo dato va con textContent (los únicos
 * innerHTML son textos fijos o T.icono(...)); no recrea nodos en cada refresco (misma clave o
 * mismo id = mismo nodo); no llama a mapboxgl ni toca el contenido de .r14t-mapa; no deja
 * escuchas en document ni window.
 *
 *   R14TorrePanel = { __version: 1, montar(elRaiz, T) → { elMapa, desmontar() } }
 */
(function () {
    'use strict';

    const G = (typeof window !== 'undefined') ? window : globalThis;
    if (G.R14TorrePanel && G.R14TorrePanel.__version) return;

    // ─────────────────────────────── Textos fijos ───────────────────────────────

    const CONTADORES = [
        { filtro: 'todos', clave: 'todos', texto: 'Todos' },
        { filtro: 'en_viaje', clave: 'enViaje', texto: 'En viaje' },
        { filtro: 'con_aviso', clave: 'conAviso', texto: 'Con aviso', tono: 'aviso' },
        { filtro: 'sin_senal', clave: 'sinSenal', texto: 'Sin señal', tono: 'mal' },
        { filtro: 'sin_salir', clave: 'sinSalir', texto: 'Sin salir' },
        { filtro: 'terminaron', clave: 'terminaron', texto: 'Terminaron' },
    ];
    const ORDENES = [['atencion', 'Atención primero'], ['numero', 'Por número'], ['atraso', 'Por atraso'], ['senal', 'Por señal']];
    const TEXTO_SENAL = { excelente: 'Excelente', buena: 'Buena', debil: 'Débil', sin_senal: 'Sin datos', no_aplica: '—' };
    const ESTADO_CORTO = { pendiente: 'pendiente', en_parada: 'está acá', entregada: 'entregada', no_entregada: 'no entregada', pospuesta: 'vuelve más tarde' };
    const MOTIVO_SIN_CELULAR = { manual: 'Viaje manual: no se sigue por celular', sin_paradas: 'Sin paradas cargadas', sin_usuario: 'Sin usuario de la app asignado' };
    const AHORA_CORTO = {
        andando: 'en camino', quieto: 'en camino', detenido: 'detenido', parece_parada: 'parece estar en la que sigue, sin marcar',
        gps_apagado: 'sin señal', sin_senal: 'sin señal', nunca: 'sin señal', en_deposito: 'en el depósito',
    };
    const ATAJOS = [
        ['↑ ↓', 'Reparto anterior / siguiente'], ['← →', 'Parada anterior / siguiente'], ['Enter', 'Centrar en el celular'],
        ['S', 'Seguir'], ['F', 'Toda la flota'], ['D', '2D / 3D'], ['P', 'Modo pared', 'pared'], ['/', 'Buscar'], ['Esc', 'Volver un paso'],
    ];
    const COLUMNAS_CEL = [
        ['Reparto', ''], ['Chofer', ''], ['Ahora', ''], ['Con GPS hoy', 'n', 'De lo que anduvo hoy, qué parte tuvo GPS'],
        ['Con GPS 7 días', 'n', 'De lo que anduvo en los últimos 7 días, qué parte tuvo GPS'],
        ['Minutos sin GPS', 'n', 'Minutos de hoy que anduvo sin mandar ubicación'], ['Versión de la app', ''],
    ];
    const AVISO_MS = 6000;
    const MAX_AVISOS = 3;
    const MAX_NOVEDADES = 200;

    // ─────────────────────────────── Utilidades ───────────────────────────────

    function arr(v) { return Array.isArray(v) ? v : []; }
    function num(v, def) { const n = Number(v); return (v === null || v === undefined || v === '' || !isFinite(n)) ? def : n; }
    function miles(n) { return String(Math.round(num(n, 0))).replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
    function plural(n, uno, varios) { return n + ' ' + (n === 1 ? uno : varios); }
    function idDe(prefijo, clave) { return 'r14t-' + prefijo + '-' + String(clave).replace(/[^a-zA-Z0-9_-]/g, '_'); }
    function msDe(iso) { if (iso == null || iso === '') return NaN; const t = Date.parse(iso); return isFinite(t) ? t : NaN; }

    function montar(elRaiz, T) {
        const doc = G.document;
        const S = {
            vivo: true,
            quitar: [],              // desuscripciones de T.en
            timers: new Set(),       // timeouts propios
            prog: null,              // pintado programado
            filas: new Map(),        // clave -> fila (lista principal)
            filasTerm: new Map(), filasSV: new Map(), filasSC: new Map(),
            nov: new Map(),          // id -> nodo de novedad
            vistas: new Set(),       // ids de novedades ya vistas
            novPrimera: true,
            congelada: false,        // puntero o foco sobre la lista: no se reordena
            grupos: { terminaron: false, sinViaje: false, sinCelular: false },
            det: { clave: null, viajes: new Map(), abiertos: new Set(), focoAntes: null, desplazar: false },
            previaTimer: null,
            unidadesSel: '',
            avisos: [],
            alertas: new Map(), alertasPrimera: true, alertasCerradas: false,
            celus: new Map(),        // driverId -> fila de la pestaña Celulares
            ultimoElegido: null,
            ticN: 0,
        };

        // ─────────── DOM: ayudas ───────────
        function el(tag, clase, texto) {
            const n = doc.createElement(tag);
            if (clase) n.className = clase;
            if (texto != null) n.textContent = texto;
            return n;
        }
        function boton(clase, texto, titulo) {
            const b = el('button', 'r14t-b' + (clase ? ' ' + clase : ''));
            b.type = 'button';
            if (texto != null) b.appendChild(el('span', 'r14t-b-txt', texto));
            if (titulo) { b.title = titulo; b.setAttribute('aria-label', titulo); }
            return b;
        }
        function botonIcono(clase, nombreIcono, texto, titulo) {
            const b = el('button', 'r14t-b' + (clase ? ' ' + clase : ''));
            b.type = 'button';
            const ic = el('span', 'r14t-ic');
            ic.innerHTML = T.icono(nombreIcono, 16);
            ic._ic = nombreIcono;
            b.appendChild(ic);
            const t = el('span', 'r14t-b-txt', texto == null ? '' : texto);
            if (texto == null) t.hidden = true;
            b.appendChild(t);
            if (titulo) b.title = titulo;
            return b;
        }
        function texto(n, t) { const v = t == null ? '' : String(t); if (n.textContent !== v) n.textContent = v; }
        function attr(n, a, v) { if (v == null) { if (n.hasAttribute(a)) n.removeAttribute(a); return; } const s = String(v); if (n.getAttribute(a) !== s) n.setAttribute(a, s); }
        function clase(n, c, si) { if (n.classList.contains(c) !== !!si) n.classList.toggle(c, !!si); }
        function ver(n, si) { if (n.hidden === !!si) n.hidden = !si; }
        /** Pone un icono (solo nombres fijos: el HTML sale de T.icono). */
        function ponerIcono(n, nombre, px) {
            const k = nombre + '@' + (px || 16);
            if (n._ic === k) return;
            n._ic = k;
            n.innerHTML = T.icono(nombre, px || 16);
        }
        function txtBoton(b, t) { const s = b.querySelector('.r14t-b-txt'); if (s) { texto(s, t); s.hidden = !t; } }
        function tras(fn, ms) {
            const id = setTimeout(() => { S.timers.delete(id); if (S.vivo) fn(); }, ms || 0);
            S.timers.add(id);
            return id;
        }
        function cancelar(id) { if (id != null) { clearTimeout(id); S.timers.delete(id); } }
        function E() { return T.estado; }

        // ─────────── Armazón ───────────
        elRaiz.textContent = '';
        const barra = el('header', 'r14t-barra');
        const cuerpo = el('div', 'r14t-cuerpo');
        const lado = el('aside', 'r14t-lado');
        lado.setAttribute('aria-label', 'Repartos');
        const escena = el('div', 'r14t-escena');
        const elMapa = el('div', 'r14t-mapa');
        const sobre = el('div', 'r14t-sobre');
        escena.appendChild(elMapa);
        escena.appendChild(sobre);
        cuerpo.appendChild(lado);
        cuerpo.appendChild(escena);
        elRaiz.appendChild(barra);
        elRaiz.appendChild(cuerpo);

        // ─────────── Barra ───────────
        const D = {};
        if (E() && E().demo) {
            const tira = el('div', 'r14t-demob');
            const franja = el('div', 'r14t-franja');
            const fIc = el('span', 'r14t-ic'); ponerIcono(fIc, 'play', 14);
            franja.appendChild(fIc);
            franja.appendChild(el('span', '', 'DEMOSTRACIÓN — datos simulados'));
            tira.appendChild(franja);
            const mandos = el('div', 'r14t-demo-mandos');
            mandos.setAttribute('role', 'group');
            mandos.setAttribute('aria-label', 'Mandos de la demostración');
            D.vel = new Map();
            const grupoVel = el('div', 'r14t-demo-vel');
            for (const v of [1, 5, 20]) {
                const b = boton('r14t-demo-b', '×' + v, 'Velocidad ×' + v);
                b.addEventListener('click', () => { if (T.demo) { T.demo.velocidad(v); pintarDemo(); } });
                D.vel.set(v, b);
                grupoVel.appendChild(b);
            }
            mandos.appendChild(grupoVel);
            D.pausa = botonIcono('r14t-demo-b r14t-demo-pausa', 'pause', 'Pausar');
            D.pausa.addEventListener('click', () => {
                if (!T.demo) return;
                const st = T.demo.estado();
                T.demo.pausar(!st.enPausa);
                pintarDemo(); pintarBarra();
            });
            mandos.appendChild(D.pausa);
            D.reiniciar = botonIcono('r14t-demo-b', 'rotate-ccw', 'Reiniciar');
            D.reiniciar.addEventListener('click', () => { if (T.demo) { T.demo.reiniciar(); pintarDemo(); } });
            mandos.appendChild(D.reiniciar);
            D.reloj = el('span', 'r14t-demo-reloj');
            D.reloj.title = 'Hora de la demostración';
            mandos.appendChild(D.reloj);
            tira.appendChild(mandos);
            barra.appendChild(tira);
        }
        const fila = el('div', 'r14t-barra-fila');
        const titulo = el('h1', 'r14t-titulo', 'Torre de Control');
        const con = el('span', 'r14t-con');
        con.setAttribute('role', 'status');
        const conPunto = el('span', 'r14t-con-punto');
        const conTxt = el('span', 'r14t-con-txt', 'Cargando…');
        con.appendChild(conPunto); con.appendChild(conTxt);
        const reloj = el('span', 'r14t-reloj');
        reloj.title = 'Hora de Buenos Aires';
        const indic = el('span', 'r14t-indic');
        indic.hidden = true;
        indic.title = 'Al día = el celular está reportando bien. Se cuentan solo los repartos en viaje.';
        const indicN = el('b', ''), indicT = el('span', '', ' de flota al día');
        indic.appendChild(indicN); indic.appendChild(indicT);
        const conts = el('div', 'r14t-conts');
        conts.setAttribute('role', 'group');
        conts.setAttribute('aria-label', 'Filtrar por estado');
        const contBtn = new Map();
        for (const c of CONTADORES) {
            const b = el('button', 'r14t-b r14t-cont');
            b.type = 'button';
            b.setAttribute('data-contador', c.filtro);
            b.setAttribute('aria-pressed', 'false');
            const n = el('span', 'r14t-cont-n', '0');
            const t = el('span', 'r14t-cont-t', c.texto);
            b.appendChild(n); b.appendChild(t);
            b.addEventListener('click', () => {
                const e = E(); if (!e) return;
                const activo = e.filtro.contador;
                T.fijarFiltro({ contador: (activo === c.filtro && c.filtro !== 'todos') ? 'todos' : c.filtro });
            });
            contBtn.set(c.filtro, { b, n, c, t });
            conts.appendChild(b);
        }
        const paradasTot = el('span', 'r14t-paradas');
        const parN = el('b', '', '0'), parM = el('b', '', '0');
        paradasTot.appendChild(el('span', '', 'Paradas '));
        paradasTot.appendChild(parN);
        paradasTot.appendChild(el('span', '', ' hechas · faltan '));
        paradasTot.appendChild(parM);
        conts.appendChild(paradasTot);
        const der = el('div', 'r14t-barra-der');
        const bAyuda = botonIcono('r14t-bi', 'circle-help', null, 'Atajos y leyenda (?)');
        bAyuda.setAttribute('aria-label', 'Atajos y leyenda');
        bAyuda.setAttribute('aria-expanded', 'false');
        bAyuda.addEventListener('click', () => { const e = E(); if (e) T.fijarAyuda(!e.ayuda); });
        const bPared = botonIcono('r14t-bi r14t-pared-b', 'maximize', null, 'Modo pared: pantalla completa (P)');
        bPared.setAttribute('aria-label', 'Modo pared');
        bPared.addEventListener('click', () => { const e = E(); if (e) T.fijarPared(!e.pared); });
        der.appendChild(bAyuda); der.appendChild(bPared);
        fila.appendChild(titulo); fila.appendChild(con); fila.appendChild(reloj); fila.appendChild(indic); fila.appendChild(conts); fila.appendChild(der);
        barra.appendChild(fila);

        // ─────────── Pestañas ───────────
        const pestanas = el('div', 'r14t-pestanas');
        pestanas.setAttribute('role', 'tablist');
        const pest = new Map();
        for (const [nombre, txt, ic] of [['repartos', 'Repartos', 'list'], ['mapa', 'Mapa', 'map'], ['novedades', 'Novedades', 'bell'], ['celulares', 'Celulares', 'smartphone']]) {
            const b = botonIcono('r14t-pest r14t-pest-' + nombre, ic, txt);
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', 'false');
            b.addEventListener('click', () => T.fijarPestana(nombre));
            if (nombre === 'novedades') {
                const g = el('span', 'r14t-globito');
                g.hidden = true;
                b.appendChild(g);
                pest.set('globito', g);
            }
            pest.set(nombre, b);
            pestanas.appendChild(b);
        }

        // ─────────── Lado: buscador, selectores, lista, novedades ───────────
        const cab = el('div', 'r14t-cab');
        const busca = el('label', 'r14t-busca');
        const bIc = el('span', 'r14t-ic'); ponerIcono(bIc, 'search', 16);
        const input = el('input', 'r14t-in');
        input.type = 'search';
        input.placeholder = 'Buscar reparto, chofer, patente o parada';
        input.setAttribute('aria-label', 'Buscar reparto, chofer, patente o parada');
        input.autocomplete = 'off';
        input.spellcheck = false;
        const bBorrar = botonIcono('r14t-bi r14t-busca-x', 'x', null, 'Borrar la búsqueda');
        bBorrar.hidden = true;
        busca.appendChild(bIc); busca.appendChild(input); busca.appendChild(bBorrar);
        input.addEventListener('input', () => T.fijarFiltro({ texto: input.value }));
        bBorrar.addEventListener('click', (ev) => { ev.preventDefault(); input.value = ''; T.fijarFiltro({ texto: '' }); input.focus(); });
        const sels = el('div', 'r14t-sels');
        const selOrden = el('select', 'r14t-sel');
        selOrden.setAttribute('aria-label', 'Orden de la lista');
        for (const [v, t] of ORDENES) { const o = el('option', '', t); o.value = v; selOrden.appendChild(o); }
        selOrden.addEventListener('change', () => T.fijarOrden(selOrden.value));
        const selUnidad = el('select', 'r14t-sel');
        selUnidad.setAttribute('aria-label', 'Unidad de negocio');
        const oTodas = el('option', '', 'Todas las unidades'); oTodas.value = '';
        selUnidad.appendChild(oTodas);
        selUnidad.addEventListener('change', () => T.fijarFiltro({ unidad: selUnidad.value }));
        sels.appendChild(selOrden); sels.appendChild(selUnidad);
        cab.appendChild(busca); cab.appendChild(sels);

        const col = el('div', 'r14t-col');
        const lista = el('div', 'r14t-lista');
        lista.setAttribute('role', 'listbox');
        lista.setAttribute('aria-label', 'Repartos de hoy');
        lista.tabIndex = 0;
        const vacioLista = el('div', 'r14t-vacio');
        vacioLista.hidden = true;
        const vTit = el('div', 'r14t-vacio-tit'), vTxt = el('div', 'r14t-vacio-txt');
        const vBtn = boton('r14t-boton', '');
        vacioLista.appendChild(vTit); vacioLista.appendChild(vTxt); vacioLista.appendChild(vBtn);
        vBtn.addEventListener('click', () => {
            if (vBtn._accion === 'demo') { try { G.open('/torre.html?demo=1', '_blank', 'noopener'); } catch (_) { /* nada */ } }
            else { input.value = ''; T.fijarFiltro({ texto: '', contador: 'todos', unidad: '' }); }
        });
        const grupos = {};
        function crearGrupo(nombre) {
            const g = el('div', 'r14t-grupo');
            g.hidden = true;
            const b = el('button', 'r14t-b r14t-grupo-cab');
            b.type = 'button';
            b.setAttribute('aria-expanded', 'false');
            const ic = el('span', 'r14t-ic r14t-grupo-ic'); ponerIcono(ic, 'chevron-down', 16);
            const t = el('span', 'r14t-grupo-tit');
            b.appendChild(ic); b.appendChild(t);
            const cont = el('div', 'r14t-grupo-lista');
            if (nombre !== 'sinCelular') { cont.setAttribute('role', 'listbox'); cont.setAttribute('aria-label', nombre === 'terminaron' ? 'Terminaron' : 'Celulares sin viaje'); }
            cont.hidden = true;
            b.addEventListener('click', () => { S.grupos[nombre] = !abierto(nombre); pintarLista(); });
            g.appendChild(b); g.appendChild(cont);
            grupos[nombre] = { g, b, t, cont };
            return g;
        }
        col.appendChild(lista);
        col.appendChild(vacioLista);
        col.appendChild(crearGrupo('terminaron'));
        col.appendChild(crearGrupo('sinViaje'));
        col.appendChild(crearGrupo('sinCelular'));
        // fantasmas de la primera carga
        const fantasmas = [];
        for (let i = 0; i < 6; i++) {
            const f = el('div', 'r14t-fila r14t-fila--fantasma');
            f.setAttribute('aria-hidden', 'true');
            f.appendChild(el('span', 'r14t-ficha'));
            const c = el('div', 'r14t-fila-cuerpo');
            c.appendChild(el('span', 'r14t-fantasma-l'));
            c.appendChild(el('span', 'r14t-fantasma-l r14t-fantasma-l2'));
            c.appendChild(el('span', 'r14t-fantasma-l r14t-fantasma-l3'));
            f.appendChild(c);
            fantasmas.push(f);
            lista.appendChild(f);
        }
        const congelar = (si) => { if (S.congelada === si) return; S.congelada = si; if (!si) programar(); };
        col.addEventListener('pointerenter', () => congelar(true));
        col.addEventListener('pointerleave', () => congelar(col.contains(doc.activeElement) && doc.activeElement !== doc.body));
        col.addEventListener('focusin', () => congelar(true));
        col.addEventListener('focusout', (ev) => { if (!col.contains(ev.relatedTarget)) congelar(false); });

        const nov = el('div', 'r14t-nov');
        const novLista = el('div', 'r14t-nov-lista');
        novLista.setAttribute('role', 'list');
        novLista.setAttribute('aria-label', 'Novedades de hoy');
        const novVacio = el('div', 'r14t-vacio r14t-vacio--chico');
        novVacio.appendChild(el('div', 'r14t-vacio-txt', 'Todavía no pasó nada hoy.'));
        nov.appendChild(novVacio);
        nov.appendChild(novLista);

        // Alertas: pocas, cada una con lo que hay que hacer
        const alertas = el('section', 'r14t-alertas');
        alertas.setAttribute('aria-label', 'Alertas');
        const alCab = el('button', 'r14t-b r14t-alertas-cab');
        alCab.type = 'button';
        const alIc = el('span', 'r14t-ic r14t-grupo-ic'); ponerIcono(alIc, 'chevron-down', 16);
        const alTit = el('span', 'r14t-alertas-tit');
        alCab.appendChild(alIc); alCab.appendChild(alTit);
        alCab.addEventListener('click', () => { S.alertasCerradas = !S.alertasCerradas; pintarAlertas(); });
        const alVacio = el('div', 'r14t-alertas-vacio');
        const alLista = el('div', 'r14t-alertas-lista');
        alertas.appendChild(alCab); alertas.appendChild(alVacio); alertas.appendChild(alLista);

        // Pestaña Celulares: ocupa el lugar del mapa
        const celus = el('section', 'r14t-celus');
        celus.setAttribute('aria-label', 'Celulares');
        const ceCab = el('div', 'r14t-celus-cab');
        const ceNom = el('div', 'r14t-celus-nom');
        const ceSub = el('div', 'r14t-celus-sub');
        ceNom.appendChild(el('h2', 'r14t-celus-tit', 'Celulares')); ceNom.appendChild(ceSub);
        const ceExcel = boton('r14t-boton', 'Bajar Excel');
        ceExcel.addEventListener('click', () => {
            ceExcel.disabled = true;
            const listo = () => { S.bajando = false; pintarCelulares(); };
            S.bajando = true;
            T.bajarCalidad().then(listo, listo);
        });
        const ceCerrar = botonIcono('r14t-bi', 'x', null, 'Volver al mapa (Esc)');
        ceCerrar.setAttribute('aria-label', 'Volver al mapa');
        ceCerrar.addEventListener('click', () => T.fijarPestana(E() && E().tamano === 'c' ? 'mapa' : 'repartos'));
        ceCab.appendChild(ceNom); ceCab.appendChild(ceExcel); ceCab.appendChild(ceCerrar);
        const ceVacio = el('div', 'r14t-vacio');
        const ceVacioTxt = el('div', 'r14t-vacio-txt'); ceVacio.appendChild(ceVacioTxt);
        const ceCaja = el('div', 'r14t-celus-caja');
        const ceTabla = el('table', 'r14t-tabla');
        const ceHead = el('thead', ''), ceTr = el('tr', ''), ceBody = el('tbody', '');
        for (const [t, tipo, ayudaCol] of COLUMNAS_CEL) {
            const th = el('th', tipo === 'n' ? 'r14t-num' : '', t);
            th.setAttribute('scope', 'col');
            if (ayudaCol) th.title = ayudaCol;
            ceTr.appendChild(th);
        }
        ceHead.appendChild(ceTr); ceTabla.appendChild(ceHead); ceTabla.appendChild(ceBody); ceCaja.appendChild(ceTabla);
        celus.appendChild(ceCab); celus.appendChild(ceVacio); celus.appendChild(ceCaja);
        cuerpo.appendChild(celus);

        lado.appendChild(pestanas);
        lado.appendChild(alertas);
        lado.appendChild(cab);
        lado.appendChild(col);
        lado.appendChild(nov);

        // ─────────── Detalle ───────────
        const det = el('section', 'r14t-det');
        det.setAttribute('aria-label', 'Detalle del reparto');
        det.hidden = true;
        const dVolver = botonIcono('r14t-det-volver', 'chevron-left', 'Repartos');
        dVolver.addEventListener('click', () => T.deseleccionar('boton'));
        const dCab = el('div', 'r14t-det-cab');
        const dFicha = el('span', 'r14t-ficha r14t-ficha--grande');
        const dNom = el('div', 'r14t-det-nom');
        const dChofer = el('div', 'r14t-det-chofer');
        const dSub = el('div', 'r14t-det-sub');
        dNom.appendChild(dChofer); dNom.appendChild(dSub);
        const dCerrar = botonIcono('r14t-bi r14t-det-x', 'x', null, 'Cerrar (Esc)');
        dCerrar.setAttribute('aria-label', 'Cerrar');
        dCerrar.addEventListener('click', () => T.deseleccionar('boton'));
        dCab.appendChild(dFicha); dCab.appendChild(dNom); dCab.appendChild(dCerrar);
        const dScroll = el('div', 'r14t-det-scroll');
        const dEstado = el('div', 'r14t-det-estado');
        const dAvanceFila = el('div', 'r14t-det-avance');
        const dAvance = el('span', 'r14t-avance');
        const dAvanceTxt = el('span', 'r14t-det-avance-txt');
        dAvanceFila.appendChild(dAvance); dAvanceFila.appendChild(dAvanceTxt);
        const dDatos = el('div', 'r14t-datos');
        function dato(rotulo) {
            const c = el('div', 'r14t-dato');
            c.appendChild(el('div', 'r14t-dato-rot', rotulo));
            const v = el('div', 'r14t-dato-val');
            c.appendChild(v);
            dDatos.appendChild(c);
            return v;
        }
        const vSenal = dato('SEÑAL');
        const vSenalIc = el('span', 'r14t-senal'), vSenalTxt = el('span', '');
        vSenal.appendChild(vSenalIc); vSenal.appendChild(vSenalTxt);
        const vUlt = dato('ÚLTIMO PUNTO');
        const vPrec = dato('PRECISIÓN');
        const vVel = dato('VELOCIDAD');
        // Qué le pasa al celular y qué hacer (salud.detalle y salud.accion)
        const dSalud = el('div', 'r14t-salud');
        const dSaludTit = el('div', 'r14t-salud-tit'), dSaludDet = el('div', 'r14t-salud-det'), dSaludAcc = el('div', 'r14t-salud-acc');
        dSalud.appendChild(dSaludTit); dSalud.appendChild(dSaludDet); dSalud.appendChild(dSaludAcc);
        const dSenalDet = el('div', 'r14t-det-senal');
        const dApp = el('div', 'r14t-det-app');
        const dAcc = el('div', 'r14t-det-acc');
        const bCentrar = botonIcono('r14t-boton', 'locate-fixed', 'Centrar');
        const bSeguir = botonIcono('r14t-boton', 'navigation', 'Seguir');
        const bSuMapa = botonIcono('r14t-boton', 'map', 'Seguir en su mapa', 'Abre el recorrido de este reparto en una pestaña nueva');
        bSuMapa.addEventListener('click', () => { const u = elegida(); if (u) T.abrirSuMapa(u.clave); });
        const bAbrir = botonIcono('r14t-boton', 'external-link', 'Abrir viaje');
        bCentrar.addEventListener('click', () => { T.camara('centrar'); if (E() && E().tamano === 'c') T.fijarPestana('mapa'); });
        bSeguir.addEventListener('click', () => { const e = E(); if (!e) return; const si = !e.siguiendo; T.seguir(si, 'boton'); if (si && e.tamano === 'c') T.fijarPestana('mapa'); });
        bAbrir.addEventListener('click', () => { const u = elegida(); const v = u && T.viajeEnFoco(u); if (v && v.tripId) T.abrirViaje(v.tripId); });
        dAcc.appendChild(bCentrar); dAcc.appendChild(bSeguir); dAcc.appendChild(bSuMapa); dAcc.appendChild(bAbrir);
        const dAvisos = el('ul', 'r14t-det-avisos');
        dAvisos.setAttribute('aria-label', 'Avisos');
        const dLinea = el('div', 'r14t-det-linea');
        const dAhora = el('div', 'r14t-ahora');
        dAhora.setAttribute('role', 'listitem');
        const dAhoraIc = el('span', 'r14t-ahora-ic'); ponerIcono(dAhoraIc, 'chevron-down', 14);
        const dAhoraTxt = el('span', 'r14t-ahora-txt');
        const dAhoraEdad = el('span', 'r14t-ahora-edad');
        dAhora.appendChild(dAhoraIc); dAhora.appendChild(dAhoraTxt); dAhora.appendChild(dAhoraEdad);
        const dSinViaje = el('div', 'r14t-det-senal', 'Este celular manda ubicación pero hoy no tiene un viaje asignado.');
        const dArriba = el('div', 'r14t-det-arriba');
        // Los botones van arriba de los datos: con el recuadro de la causa quedaban fuera de la vista
        dArriba.appendChild(dEstado); dArriba.appendChild(dSalud); dArriba.appendChild(dAvanceFila); dArriba.appendChild(dAcc);
        dArriba.appendChild(dDatos); dArriba.appendChild(dSenalDet); dArriba.appendChild(dApp); dArriba.appendChild(dSinViaje);
        dArriba.appendChild(dAvisos);
        dScroll.appendChild(dLinea);
        det.appendChild(dVolver); det.appendChild(dCab); det.appendChild(dArriba); det.appendChild(dScroll);

        // ─────────── Sobre el mapa ───────────
        const tira = el('div', 'r14t-tira');
        tira.hidden = true;
        const tFlota = botonIcono('r14t-tira-b r14t-tira-flota', 'chevron-left', 'Toda la flota', 'Ver toda la flota (F)');
        tFlota.addEventListener('click', () => T.camara('flota'));
        const tNom = el('span', 'r14t-tira-nom');
        // "Siguiendo a R3" parece un botón: tocarlo también deja de seguir
        tNom.addEventListener('click', () => { const e = E(); if (e && e.siguiendo) T.seguir(false, 'boton'); });
        const tSeguir = botonIcono('r14t-tira-b', 'navigation', 'Seguir');
        tSeguir.addEventListener('click', () => { const e = E(); if (e) T.seguir(!e.siguiendo, 'boton'); });
        const tDet = botonIcono('r14t-tira-b r14t-tira-det', 'list', 'Detalle');
        tDet.addEventListener('click', () => T.fijarPestana('repartos'));
        tira.appendChild(tFlota); tira.appendChild(tNom); tira.appendChild(tSeguir); tira.appendChild(tDet);
        const carteles = el('div', 'r14t-carteles');
        carteles.setAttribute('role', 'status');
        const cargando = el('div', 'r14t-cargando', 'Cargando la flota…');
        const avisos = el('div', 'r14t-avisos');
        avisos.setAttribute('aria-live', 'polite');
        avisos.setAttribute('aria-label', 'Avisos');
        sobre.appendChild(tira); sobre.appendChild(carteles); sobre.appendChild(cargando); sobre.appendChild(det); sobre.appendChild(avisos);

        // ─────────── Ayuda ───────────
        const ayuda = el('div', 'r14t-ayuda');
        ayuda.setAttribute('role', 'dialog');
        ayuda.setAttribute('aria-label', 'Atajos de teclado');
        ayuda.hidden = true;
        const aCab = el('div', 'r14t-ayuda-cab');
        aCab.appendChild(el('h2', 'r14t-ayuda-tit', 'Atajos de teclado'));
        const aCerrar = botonIcono('r14t-bi', 'x', null, 'Cerrar (Esc)');
        aCerrar.setAttribute('aria-label', 'Cerrar');
        aCerrar.addEventListener('click', () => T.fijarAyuda(false));
        aCab.appendChild(aCerrar);
        ayuda.appendChild(aCab);
        const aLista = el('dl', 'r14t-atajos');
        for (const [k, t, extra] of ATAJOS) {
            const f = el('div', 'r14t-atajo' + (extra ? ' r14t-atajo--' + extra : ''));
            const dt = el('dt', ''); dt.appendChild(el('kbd', '', k));
            f.appendChild(dt); f.appendChild(el('dd', '', t));
            aLista.appendChild(f);
        }
        ayuda.appendChild(aLista);
        ayuda.appendChild(el('p', 'r14t-ayuda-txt', 'La leyenda del mapa está abajo a la izquierda del mapa.'));
        const aLeyenda = botonIcono('r14t-boton', 'layers', 'Mostrar la leyenda del mapa');
        aLeyenda.addEventListener('click', () => { T.fijarLeyenda(true); T.fijarAyuda(false); });
        ayuda.appendChild(aLeyenda);
        const aVolver = botonIcono('r14t-boton', 'chevron-left', 'Volver a la Torre anterior');
        aVolver.hidden = true;
        aVolver.addEventListener('click', () => { if (typeof T.volverAnterior === 'function') T.volverAnterior(); });
        ayuda.appendChild(aVolver);
        cuerpo.appendChild(ayuda);

        // ─────────── Estado de toda la raíz (sin sesión, sin permiso) ───────────
        const total = el('div', 'r14t-total');
        total.hidden = true;
        total.setAttribute('role', 'alert');
        const totCaja = el('div', 'r14t-total-caja');
        const totTit = el('h2', 'r14t-total-tit'), totTxt = el('p', 'r14t-total-txt');
        const totBtn = boton('r14t-boton r14t-boton--pri', 'Iniciar sesión');
        totBtn.addEventListener('click', () => {
            if (typeof G.showSection === 'function') G.location.reload();
            else G.location.href = '/planificacion.html#control';
        });
        totCaja.appendChild(totTit); totCaja.appendChild(totTxt); totCaja.appendChild(totBtn);
        total.appendChild(totCaja);
        elRaiz.appendChild(total);

        // ─────────── Lo que se calcula ───────────
        function elegida() { const e = E(); return e && e.elegido ? T.unidad(e.elegido) : null; }
        function viajeActual(u) {
            const vs = arr(u && u.viajes);
            if (!vs.length) return null;
            if (u.viajeActual != null) for (const v of vs) if (v.routeId === u.viajeActual) return v;
            for (const v of vs) if (v.estado === 'en_curso') return v;
            for (const v of vs) if (v.estado === 'sin_iniciar') return v;
            return vs[vs.length - 1];
        }
        function edadTexto(u) {
            const s = T.edadDato(u);
            return s == null ? (u && u.salud ? 'sin datos' : 'sin ubicación') : T.texto.hace(s);
        }
        function puntoTexto(u) { const s = T.edadPos(u); return s == null ? 'sin ubicación' : T.texto.hace(s); }
        function nivelDe(u) { return (u && u._nivel) || (u && u.senal && u.senal.nivel) || 'no_aplica'; }
        function nombreDe(u) { return u._sinViaje ? (u.etiqueta || u.usuarioApp || 'Celular sin viaje') : (u.chofer || u.usuarioApp || u.reparto || ''); }
        function avanceTexto(u, v) {
            if (!v || !v.conteo) return '';
            let t = v.conteo.hechas + ' de ' + v.conteo.total;
            const vs = arr(u.viajes);
            if (vs.length > 1) t += ' · viaje ' + (vs.indexOf(v) + 1) + ' de ' + vs.length;
            return t;
        }
        function estadoFila(u) {
            const ev = u._ev || { texto: '' };
            let t = ev.texto || '';
            const sit = u.situacion || {};
            if ((ev.codigo === 'en_parada' || ev.codigo === 'detenido' || ev.codigo === 'en_deposito') && u.proxima && u.proxima.nombre && u.proxima.paradaId !== sit.paradaId) {
                t += ' · después: ' + u.proxima.nombre;
            }
            // Que la lista diga quién está en el depósito (antes solo se veía en el alfiler del mapa)
            if (ev.codigo === 'sin_salir' && sit.codigo === 'en_deposito') t += ' · En el depósito';
            return t;
        }
        function abierto(nombre) {
            const e = E();
            if (nombre === 'terminaron' && e && e.filtro.contador === 'terminaron') return true;
            return !!S.grupos[nombre];
        }

        function pintarFicha(n, u) {
            texto(n, u._corto || '?');
            const color = T.color(u._ci);
            if (n._color !== color) { n._color = color; n.style.setProperty('--c', color); }
            const sinViaje = !!u._sinViaje;
            clase(n, 'r14t-ficha--sinviaje', sinViaje);
            clase(n, 'r14t-ficha--sinsenal', !sinViaje && nivelDe(u) === 'sin_senal');
            clase(n, 'r14t-ficha--sinsalir', !sinViaje && u.estado === 'sin_iniciar');
            clase(n, 'r14t-ficha--termino', !sinViaje && u.estado === 'terminado');
        }

        /** Iconos que en chico no se entienden: se cambian por uno más claro. */
        function iconoClaro(nombre) { return nombre === 'signal-zero' ? 'wifi-off' : nombre === 'signal-low' ? 'triangle-alert' : nombre; }
        function pintarSenal(n, nivel) {
            ponerIcono(n, 'senal-' + nivel, 16);
            for (const k of ['excelente', 'buena', 'debil', 'sin_senal', 'no_aplica']) clase(n, 'r14t-senal--' + k, k === nivel);
            attr(n, 'title', 'Señal: ' + (TEXTO_SENAL[nivel] || '—'));
        }

        /** Barra de avance por tramos (Doc 02 §4.2). Solo rehace los tramos si cambió algo. */
        function pintarAvance(n, u, v) {
            const ps = arr(v && v.paradas).filter(p => p && !p.esDeposito);
            let firma;
            if (ps.length > 30) firma = 'c' + (v.conteo ? v.conteo.hechas + '/' + v.conteo.total : '');
            else firma = ps.map(p => p.estado + (v.actualId === p.id ? '*' : '')).join(',');
            const color = T.color(u._ci);
            if (n._color !== color) { n._color = color; n.style.setProperty('--c', color); }
            if (n._firma === firma) return;
            n._firma = firma;
            n.textContent = '';
            if (!ps.length) { n.appendChild(el('span', 'r14t-tramo')); return; }
            if (ps.length > 30) {
                const total = Math.max(1, num(v.conteo && v.conteo.total, ps.length));
                const lleno = el('span', 'r14t-avance-lleno');
                lleno.style.width = Math.round(100 * num(v.conteo && v.conteo.hechas, 0) / total) + '%';
                n.appendChild(lleno);
                clase(n, 'r14t-avance--continuo', true);
                return;
            }
            clase(n, 'r14t-avance--continuo', false);
            for (const p of ps) n.appendChild(el('span', 'r14t-tramo r14t-tramo--' + p.estado));
        }

        // ─────────── Barra ───────────
        function pintarBarra() {
            const e = E(); if (!e) return;
            const c = T.contadores();
            for (const [filtro, x] of contBtn) {
                const v = num(c[x.c.clave], 0);
                texto(x.n, v);
                attr(x.b, 'aria-pressed', e.filtro.contador === filtro ? 'true' : 'false');
                clase(x.b, 'r14t-cont--aviso', x.c.tono === 'aviso' && v > 0);
                clase(x.b, 'r14t-cont--mal', x.c.tono === 'mal' && v > 0);
                const nombre = filtro === 'sin_senal' ? (e.respuesta && e.respuesta.frescura ? 'Sin datos' : 'Sin señal') : x.c.texto;
                texto(x.t, nombre);
                attr(x.b, 'aria-label', nombre + ': ' + v);
            }
            texto(parN, miles(c.paradasHechas)); texto(parM, miles(Math.max(0, c.paradasTotal - c.paradasHechas)));
            attr(paradasTot, 'aria-label', 'Paradas: ' + c.paradasHechas + ' hechas, faltan ' + Math.max(0, c.paradasTotal - c.paradasHechas));
            const fr = e.respuesta && e.respuesta.frescura;
            const pct = fr && fr.pctAlDia != null ? Math.round(fr.pctAlDia) : null;
            ver(indic, !!fr);
            texto(indicN, pct == null ? '—' : pct + ' %');
            texto(indicT, pct == null ? ' de flota al día' : ' de flota al día (' + fr.al_dia + ' de ' + (fr.al_dia + fr.atrasado + fr.sin_datos) + ')');
            clase(indic, 'r14t-t-mal', pct != null && pct < 70);
            clase(indic, 'r14t-t-aviso', pct != null && pct >= 70 && pct < 90);
            // conexión
            const ce = e.conexion ? e.conexion.estado : 'cargando';
            let tono = 'gris', t = 'Cargando…';
            if (ce === 'ok') {
                tono = 'ok'; t = 'En vivo';
                if (T.demo) { try { if (T.demo.estado().enPausa) { tono = 'gris'; t = 'En pausa'; } } catch (_) { /* nada */ } }
                else if (e.datosDe != null) {
                    const seg = (T.ahora() - e.datosDe) / 1000;
                    if (seg > 45) { tono = 'aviso'; t = 'Datos de ' + T.texto.hace(seg); }
                }
            } else if (ce === 'reconectando') { tono = 'aviso'; t = 'Reconectando…'; }
            else if (ce === 'sin_conexion' || ce === 'error' || ce === 'sin_sesion' || ce === 'sin_permiso') { tono = 'mal'; t = 'Sin conexión'; }
            texto(conTxt, t);
            for (const k of ['ok', 'aviso', 'mal', 'gris']) clase(con, 'r14t-con--' + k, k === tono);
            texto(reloj, e.respuesta ? T.texto.reloj(T.ahora()) : '');
            // ayuda y pared
            attr(bAyuda, 'aria-expanded', e.ayuda ? 'true' : 'false');
            ponerIcono(bPared.querySelector('.r14t-ic'), e.pared ? 'minimize' : 'maximize', 16);
            txtBoton(bPared, e.pared ? 'Salir' : '');
            attr(bPared, 'title', e.pared ? 'Salir del modo pared (Esc)' : 'Modo pared: pantalla completa (P)');
            attr(bPared, 'aria-label', e.pared ? 'Salir del modo pared' : 'Modo pared');
            pintarDemo();
        }

        function pintarDemo() {
            if (!D.pausa || !T.demo) return;
            let st;
            try { st = T.demo.estado(); } catch (_) { return; }
            for (const [v, b] of D.vel) attr(b, 'aria-pressed', st.velocidad === v ? 'true' : 'false');
            ponerIcono(D.pausa.querySelector('.r14t-ic'), st.enPausa ? 'play' : 'pause', 16);
            txtBoton(D.pausa, st.enPausa ? 'Reanudar' : 'Pausar');
            attr(D.pausa, 'aria-pressed', st.enPausa ? 'true' : 'false');
            texto(D.reloj, st.hora || '');
        }

        // ─────────── Lista ───────────
        function crearFila(clave, tipo) {
            const f = el('div', 'r14t-fila');
            f.id = idDe(tipo === 'sv' ? 'sv' : 'f', clave);
            f.setAttribute('role', 'option');
            f.setAttribute('aria-selected', 'false');
            f.setAttribute('data-clave', clave);
            f.tabIndex = -1;
            const ficha = el('span', 'r14t-ficha');
            const c = el('div', 'r14t-fila-cuerpo');
            const r1 = el('div', 'r14t-fila-r1');
            const chofer = el('span', 'r14t-fila-chofer');
            const senal = el('span', 'r14t-senal');
            const edad = el('span', 'r14t-edad');
            edad.setAttribute('data-edad', clave);
            r1.appendChild(chofer); r1.appendChild(senal); r1.appendChild(edad);
            const r2 = el('div', 'r14t-fila-r2');
            const avance = el('span', 'r14t-avance');
            const n = el('span', 'r14t-fila-n');
            r2.appendChild(avance); r2.appendChild(n);
            const r3 = el('div', 'r14t-fila-r3');
            const est = el('span', 'r14t-fila-est');
            const av = el('span', 'r14t-fila-aviso');
            const avIc = el('span', 'r14t-ic'), avN = el('span', 'r14t-fila-aviso-n');
            av.appendChild(avIc); av.appendChild(avN);
            r3.appendChild(est); r3.appendChild(av);
            const coin = el('button', 'r14t-b r14t-fila-coin');
            coin.type = 'button';
            coin.hidden = true;
            c.appendChild(r1); c.appendChild(r2); c.appendChild(r3); c.appendChild(coin);
            f.appendChild(ficha); f.appendChild(c);
            f.addEventListener('click', (ev) => {
                if (ev.target && ev.target.closest && ev.target.closest('.r14t-fila-coin')) return;
                T.elegir(clave, 'lista');
                if (E() && E().tamano === 'c') T.fijarPestana('repartos');
            });
            coin.addEventListener('click', () => {
                const u = T.unidad(clave);
                const co = u && u._coincide;
                T.elegir(clave, 'buscador');
                if (co && co.por === 'parada' && co.parada) T.abrirParada(co.parada.id, 'buscador');
            });
            f.addEventListener('pointerenter', () => {
                cancelar(S.previaTimer);
                S.previaTimer = tras(() => { const e = E(); if (e && e.elegido !== clave) T.previsualizar(clave); }, 150);
            });
            f.addEventListener('pointerleave', () => { cancelar(S.previaTimer); S.previaTimer = null; const e = E(); if (e && e.previa === clave) T.previsualizar(null); });
            return { f, ficha, chofer, senal, edad, r2, avance, n, est, av, avIc, avN, coin, tipo };
        }

        function pintarFila(x, u) {
            const e = E();
            pintarFicha(x.ficha, u);
            const nombre = nombreDe(u);
            texto(x.chofer, nombre);
            const sinViaje = !!u._sinViaje;
            const nivel = nivelDe(u);
            ver(x.senal, !sinViaje);
            if (!sinViaje) pintarSenal(x.senal, nivel);
            const edad = edadTexto(u);
            texto(x.edad, edad);
            const fr = u._fr && u._fr.enViaje ? u._fr.frescura : '';
            clase(x.edad, 'r14t-t-mal', fr === 'sin_datos');
            clase(x.edad, 'r14t-t-aviso', fr === 'atrasado');
            const v = sinViaje ? null : viajeActual(u);
            ver(x.r2, !!v);
            if (v) { pintarAvance(x.avance, u, v); texto(x.n, avanceTexto(u, v)); }
            const est = estadoFila(u);
            texto(x.est, est);
            attr(x.est, 'title', est);
            const avs = arr(u._avisos);
            const grave = avs.find(a => a.tono === 'mal' || a.tono === 'aviso') || avs[0];
            ver(x.av, !!grave);
            if (grave) {
                ponerIcono(x.avIc, iconoClaro(grave.icono), 16);
                texto(x.avN, avs.length > 1 ? String(avs.length) : '');
                for (const k of ['mal', 'aviso', 'neutro']) clase(x.av, 'r14t-fila-aviso--' + k, grave.tono === k);
                attr(x.av, 'title', avs.map(a => a.texto).join(' · '));
                attr(x.av, 'aria-label', avs.map(a => a.texto).join(', '));
            }
            const tonoEst = (u._ev && u._ev.tono) || 'neutro';
            clase(x.est, 'r14t-t-mal', tonoEst === 'mal');
            clase(x.est, 'r14t-t-aviso', tonoEst === 'aviso');
            // coincidencia por parada
            const co = u._coincide;
            const porParada = !!(co && co.por === 'parada' && co.parada);
            ver(x.coin, porParada);
            if (porParada) texto(x.coin, 'Parada ' + co.parada.orden + ': ' + co.parada.nombre + ' — ' + (ESTADO_CORTO[co.parada.estado] || 'pendiente'));
            const sel = e && e.elegido === u.clave;
            clase(x.f, 'r14t-fila--elegida', sel);
            attr(x.f, 'aria-selected', sel ? 'true' : 'false');
            if (x.f._color !== T.color(u._ci)) { x.f._color = T.color(u._ci); x.f.style.setProperty('--c', x.f._color); }
            clase(x.f, 'r14t-fila--previa', !!(e && e.previa === u.clave && !sel));
            // etiqueta para lectores de pantalla
            const partes = [u._corto, nombre];
            if (!sinViaje) partes.push('señal ' + String(TEXTO_SENAL[nivel] || 'no aplica').toLowerCase().replace('—', 'no aplica'));
            partes.push(T.edadDato(u) == null ? 'sin ubicación hoy' : 'último dato ' + edad);
            if (v && v.conteo) partes.push(v.conteo.hechas + ' de ' + v.conteo.total + ' paradas');
            partes.push(est);
            attr(x.f, 'aria-label', partes.join(', '));
        }

        function reconciliar(cont, mapa, items, tipo, ordenar) {
            const vivas = new Set();
            const orden = [];
            for (const u of items) {
                let x = mapa.get(u.clave);
                if (!x) { x = crearFila(u.clave, tipo); mapa.set(u.clave, x); }
                pintarFila(x, u);
                vivas.add(u.clave);
                orden.push(x.f);
            }
            for (const [k, x] of mapa) if (!vivas.has(k)) { if (x.f.parentNode) x.f.parentNode.removeChild(x.f); mapa.delete(k); }
            if (ordenar) {
                let i = 0;
                for (const f of orden) {
                    const actual = cont.children[i];
                    if (actual !== f) cont.insertBefore(f, actual || null);
                    i++;
                }
            } else {
                for (const f of orden) if (f.parentNode !== cont) cont.appendChild(f);
            }
        }

        function pintarLista() {
            const e = E(); if (!e) return;
            const hayDatos = !!e.respuesta;
            for (const f of fantasmas) { if (hayDatos && f.parentNode) f.parentNode.removeChild(f); }
            if (!hayDatos) { vacioLista.hidden = true; return; }
            const L = T.lista();
            reconciliar(lista, S.filas, L.filas, 'f', !S.congelada);
            // grupos
            const defs = [['terminaron', L.terminaron, 'Terminaron', S.filasTerm, 'f'], ['sinViaje', L.sinViaje, 'Celulares sin viaje', S.filasSV, 'sv']];
            for (const [nombre, items, tit, mapa, tipo] of defs) {
                const g = grupos[nombre];
                ver(g.g, items.length > 0);
                texto(g.t, tit + ' (' + items.length + ')');
                const ab = abierto(nombre);
                attr(g.b, 'aria-expanded', ab ? 'true' : 'false');
                ver(g.cont, ab);
                reconciliar(g.cont, mapa, items, tipo, true);
            }
            // viajes sin celular
            const gsc = grupos.sinCelular;
            ver(gsc.g, L.sinCelular.length > 0);
            texto(gsc.t, 'Viajes sin celular (' + L.sinCelular.length + ')');
            const abSC = abierto('sinCelular');
            attr(gsc.b, 'aria-expanded', abSC ? 'true' : 'false');
            ver(gsc.cont, abSC);
            const vivas = new Set();
            for (const v of L.sinCelular) {
                const k = String(v.tripId);
                vivas.add(k);
                let x = S.filasSC.get(k);
                if (!x) {
                    const f = el('div', 'r14t-fila r14t-fila--sincel');
                    const ficha = el('span', 'r14t-ficha r14t-ficha--sinviaje');
                    const c = el('div', 'r14t-fila-cuerpo');
                    const r1 = el('div', 'r14t-fila-r1'); const nom = el('span', 'r14t-fila-chofer'); r1.appendChild(nom);
                    const r3 = el('div', 'r14t-fila-r3'); const mot = el('span', 'r14t-fila-est'); r3.appendChild(mot);
                    c.appendChild(r1); c.appendChild(r3);
                    f.appendChild(ficha); f.appendChild(c);
                    x = { f, ficha, nom, mot };
                    S.filasSC.set(k, x);
                }
                const corto = (G.R14Torre && G.R14Torre.puras && G.R14Torre.puras.nombreCorto) ? G.R14Torre.puras.nombreCorto(v.reparto) : String(v.reparto || '').slice(0, 5);
                texto(x.ficha, corto);
                texto(x.nom, [v.reparto, v.chofer].filter(Boolean).join(' · '));
                texto(x.mot, MOTIVO_SIN_CELULAR[v.motivo] || 'Sin seguimiento por celular');
                if (x.f.parentNode !== gsc.cont) gsc.cont.appendChild(x.f);
            }
            for (const [k, x] of S.filasSC) if (!vivas.has(k)) { if (x.f.parentNode) x.f.parentNode.removeChild(x.f); S.filasSC.delete(k); }
            // vacíos
            const nada = !arr(e.unidades).length && !arr(e.sinViaje).length && !arr(e.sinCelular).length;
            const sinResultados = !nada && !L.filas.length && !L.terminaron.length && !L.sinViaje.length && !L.sinCelular.length;
            ver(vacioLista, nada || sinResultados);
            if (nada) {
                texto(vTit, 'Hoy no hay repartos cargados');
                texto(vTxt, 'Cuando se carguen viajes para hoy, aparecen acá solos.');
                txtBoton(vBtn, 'Ver una demostración'); vBtn._accion = 'demo';
                ver(vBtn, !e.demo);
            } else if (sinResultados) {
                texto(vTit, 'Ningún reparto coincide');
                texto(vTxt, 'Probá con otro nombre o borrá la búsqueda.');
                txtBoton(vBtn, 'Borrar la búsqueda'); vBtn._accion = 'borrar';
                ver(vBtn, true);
            }
            // lista: activo
            const fe = e.elegido ? S.filas.get(e.elegido) : null;
            attr(lista, 'aria-activedescendant', fe ? fe.f.id : null);
        }

        function llevarALaVista(clave) {
            const x = S.filas.get(clave) || S.filasTerm.get(clave) || S.filasSV.get(clave);
            if (!x || !x.f.offsetParent) return;
            const top = posEn(x.f, col), alto = x.f.offsetHeight;
            if (top < col.scrollTop) col.scrollTop = top - 8;
            else if (top + alto > col.scrollTop + col.clientHeight) col.scrollTop = top + alto - col.clientHeight + 8;
        }
        /** offsetTop de n medido dentro de cont (aunque haya contenedores en el medio). */
        function posEn(n, cont) {
            let y = 0, x = n;
            while (x && x !== cont) { y += x.offsetTop; x = x.offsetParent; }
            return y;
        }

        // ─────────── Detalle ───────────
        function pintarDetalle() {
            const e = E(); if (!e) return;
            const u = elegida();
            ver(det, !!u);
            attr(elRaiz, 'data-elegido', u ? '1' : '0');
            if (!u) {
                if (S.det.clave != null) { S.det.clave = null; S.det.viajes.clear(); S.det.abiertos.clear(); dLinea.textContent = ''; }
                return;
            }
            if (S.det.clave !== u.clave) {
                const venia = S.det.clave != null;
                S.det.clave = u.clave;
                S.det.viajes.clear();
                S.det.abiertos.clear();
                S.det.focoAntes = null;
                dLinea.textContent = '';
                dScroll.scrollTop = 0; dArriba.scrollTop = 0; det.scrollTop = 0;
                S.det.desplazar = true;
                if (!venia) { clase(det, 'r14t-det--entra', false); void det.offsetWidth; clase(det, 'r14t-det--entra', true); }
            }
            const sinViaje = !!u._sinViaje;
            pintarFicha(dFicha, u);
            texto(dChofer, nombreDe(u));
            const sub = [];
            if (sinViaje) sub.push('Celular sin viaje');
            else {
                if (u.reparto) sub.push(u.reparto);
                if (u.vehiculo) sub.push(u.vehiculo);
                if (u.unidad) sub.push(u.unidad);
                if (arr(u.auxiliares).length) sub.push('aux. ' + u.auxiliares.join(', '));
            }
            texto(dSub, sub.join(' · '));
            const ev = u._ev || { texto: '', tono: 'neutro' };
            texto(dEstado, ev.texto);
            clase(dEstado, 'r14t-t-mal', ev.tono === 'mal');
            clase(dEstado, 'r14t-t-aviso', ev.tono === 'aviso');
            const f = u._fr || null;
            ver(dSalud, !!f && (f.enViaje || !!f.detalle));
            if (f) {
                const tonoF = !f.enViaje ? '' : f.frescura === 'sin_datos' ? 'mal' : (f.frescura === 'atrasado' || f.grave) ? 'aviso' : '';
                clase(dSalud, 'r14t-salud--mal', tonoF === 'mal');
                clase(dSalud, 'r14t-salud--aviso', tonoF === 'aviso');
                clase(dSalud, 'r14t-salud--linea', !f.detalle && !tonoF);     // todo bien: un renglón, sin recuadro
                const seg = T.edadDato(u);
                texto(dSaludTit, f.enViaje ? f.texto + (f.frescura === 'al_dia' && seg != null ? ' · ' + T.texto.hace(seg) : '') : 'Antes de salir');
                ver(dSaludTit, !f.enViaje || f.frescura === 'al_dia');     // si no está al día, ya lo dice el estado, arriba
                texto(dSaludDet, f.detalle); ver(dSaludDet, !!f.detalle);
                texto(dSaludAcc, f.accion || ''); ver(dSaludAcc, !!f.accion);
            }
            const v = sinViaje ? null : T.viajeEnFoco(u);
            ver(dAvanceFila, !!(v && v.conteo));
            if (v && v.conteo) {
                pintarAvance(dAvance, u, v);
                let t = v.conteo.hechas + ' de ' + v.conteo.total + ' · faltan ' + v.conteo.faltan;
                const vs = arr(u.viajes);
                if (vs.length > 1) t += ' · viaje ' + (vs.indexOf(v) + 1) + ' de ' + vs.length;
                texto(dAvanceTxt, t);
            }
            // señal
            const s = u.senal || null;
            const nivel = nivelDe(u);
            pintarSenal(vSenalIc, nivel);
            const mismoNivel = !s || nivel === s.nivel;     // si la escala nueva dice otra cosa, manda ella
            texto(vSenalTxt, !s ? '—' : mismoNivel && nivel !== 'sin_senal' ? (s.texto || TEXTO_SENAL[nivel]) : TEXTO_SENAL[nivel]);
            if (f && f.enViaje && f.frescura !== 'al_dia') texto(vSenalTxt, f.frescura === 'sin_datos' ? 'Sin datos' : 'Atrasado');
            for (const k of ['ok', 'aviso', 'mal']) clase(vSenal, 'r14t-t-' + k, false);
            clase(vSenal, 'r14t-t-mal', nivel === 'sin_senal');
            clase(vSenal, 'r14t-t-aviso', nivel === 'debil');
            texto(vUlt, puntoTexto(u));
            const prec = s && s.precisionM != null ? s.precisionM : (u.posicion && u.posicion.precisionM != null ? u.posicion.precisionM : null);
            texto(vPrec, prec == null ? '—' : '± ' + Math.round(prec) + ' m');
            const vel = u.posicion && u.posicion.velocidadKmh != null ? Math.round(u.posicion.velocidadKmh) + ' km/h' : '—';
            texto(vVel, vel);
            ver(dSenalDet, !!(s && s.detalle) && mismoNivel && !(f && (f.detalle || (f.enViaje && f.frescura !== 'al_dia'))));
            if (s && s.detalle) texto(dSenalDet, s.detalle);
            ver(dSinViaje, sinViaje);
            ver(dApp, !sinViaje && !!u.celular);
            if (!sinViaje && u.celular) {
                let t = u.celular.appConectada ? 'App conectada' : 'App sin conexión';
                const dd = s && s.delDia;
                if (dd) t += ' · Hoy: ' + miles(dd.puntos) + ' puntos, ' + plural(num(dd.cortes, 0), 'corte', 'cortes') + ', ' + num(dd.minSinDatos, 0) + ' min sin datos';
                texto(dApp, t);
                clase(dApp, 'r14t-t-aviso', !u.celular.appConectada && !u.salud);     // con la escala nueva, manda el recuadro
            }
            // acciones
            const conPos = !!u._pos;
            bCentrar.disabled = !conPos;
            attr(bCentrar, 'title', conPos ? 'Centrar en el celular (Enter)' : 'Todavía no hay ubicación');
            bSeguir.disabled = !conPos;
            txtBoton(bSeguir, e.siguiendo ? 'Dejar de seguir' : 'Seguir');
            attr(bSeguir, 'aria-pressed', e.siguiendo ? 'true' : 'false');
            attr(bSeguir, 'title', conPos ? 'Seguir con la cámara (S)' : 'Todavía no hay ubicación');
            const puedeAbrir = typeof G.openEditTripModal === 'function' && !e.pared && e.tamano !== 'c' && !!(v && v.tripId);
            ver(bAbrir, puedeAbrir);
            ver(bSuMapa, !sinViaje && !!u.driverId);
            // avisos
            pintarAvisosDet(arr(u._avisos).filter(a => !a.celular));
            // línea de tiempo
            if (sinViaje) { dLinea.textContent = ''; S.det.viajes.clear(); }
            else pintarLinea(u, v);
            if (S.det.desplazar) { S.det.desplazar = false; tras(desplazarAlAhora, 0); }
        }

        function pintarAvisosDet(avs) {
            const firma = avs.map(a => a.tono + a.icono + a.texto).join('|');
            if (dAvisos._firma === firma) return;
            dAvisos._firma = firma;
            dAvisos.textContent = '';
            ver(dAvisos, avs.length > 0);
            for (const a of avs) {
                const li = el('li', 'r14t-det-aviso r14t-det-aviso--' + a.tono);
                const ic = el('span', 'r14t-ic'); ponerIcono(ic, iconoClaro(a.icono), 16);
                li.appendChild(ic);
                li.appendChild(el('span', '', a.texto));
                dAvisos.appendChild(li);
            }
        }

        function encabezadoViaje(u, v, i) {
            let est;
            if (v.estado === 'terminado') est = v.fin ? 'terminó ' + T.texto.hora(v.fin) : 'terminado';
            else if (v.estado === 'en_curso') est = (v.inicio && !v.sinFichar) ? 'salió ' + T.texto.hora(v.inicio) : 'en curso';
            else est = 'sin salir';
            return 'VIAJE ' + (i + 1) + ' · ' + (v.reparto || u.reparto || '') + ' · ' + est;
        }

        function pintarLinea(u, foco) {
            const e = E();
            const vs = arr(u.viajes);
            if (foco && S.det.focoAntes !== foco.routeId) { S.det.focoAntes = foco.routeId; S.det.abiertos.add(foco.routeId); S.det.desplazar = true; }
            const vivos = new Set();
            let anterior = null;
            vs.forEach((v, i) => {
                vivos.add(v.routeId);
                let sec = S.det.viajes.get(v.routeId);
                if (!sec) {
                    const s = el('div', 'r14t-viaje');
                    s.setAttribute('data-route', String(v.routeId));
                    const b = el('button', 'r14t-b r14t-viaje-cab');
                    b.type = 'button';
                    const ic = el('span', 'r14t-ic r14t-viaje-ic'); ponerIcono(ic, 'chevron-down', 16);
                    const tit = el('span', 'r14t-viaje-tit'), n = el('span', 'r14t-viaje-n');
                    b.appendChild(ic); b.appendChild(tit); b.appendChild(n);
                    const rid = v.routeId;
                    b.addEventListener('click', () => {
                        const uu = elegida(); if (!uu) return;
                        const f = T.viajeEnFoco(uu);
                        if (!f || f.routeId !== rid) { S.det.abiertos.add(rid); T.enfocarViaje(rid); }
                        else { if (S.det.abiertos.has(rid)) S.det.abiertos.delete(rid); else S.det.abiertos.add(rid); }
                        programar();
                    });
                    const filas = el('div', 'r14t-linea');
                    filas.setAttribute('role', 'list');
                    s.appendChild(b); s.appendChild(filas);
                    sec = { s, b, tit, n, filas, pars: new Map(), firma: '' };
                    S.det.viajes.set(v.routeId, sec);
                }
                const enFoco = !!(foco && foco.routeId === v.routeId);
                texto(sec.tit, encabezadoViaje(u, v, i));
                texto(sec.n, v.conteo ? v.conteo.hechas + ' de ' + v.conteo.total : '');
                clase(sec.s, 'r14t-viaje--foco', enFoco && vs.length > 1);
                const ab = S.det.abiertos.has(v.routeId);
                attr(sec.b, 'aria-expanded', ab ? 'true' : 'false');
                attr(sec.b, 'title', enFoco ? (ab ? 'Plegar' : 'Desplegar') : 'Ver este viaje en el mapa');
                ver(sec.filas, ab);
                pintarParadas(u, v, sec, enFoco);
                const despues = anterior ? anterior.nextSibling : dLinea.firstChild;
                if (sec.s !== despues) dLinea.insertBefore(sec.s, despues || null);
                anterior = sec.s;
            });
            for (const [k, sec] of S.det.viajes) if (!vivos.has(k)) { if (sec.s.parentNode) sec.s.parentNode.removeChild(sec.s); S.det.viajes.delete(k); }
            void e;
        }

        function pintarParadas(u, v, sec, enFoco) {
            const e = E();
            const ps = arr(v.paradas);
            const variasRutas = arr(v.rutas).length > 1;
            const firma = ps.map(p => p.id + ':' + (variasRutas ? (p.ruta || '') : '')).join(',');
            if (sec.firma !== firma) {
                sec.firma = firma;
                sec.filas.textContent = '';
                sec.pars.clear();
                let rutaAnt = null;
                for (const p of ps) {
                    if (variasRutas && !p.esDeposito && (p.ruta || '') !== rutaAnt) {
                        rutaAnt = p.ruta || '';
                        sec.filas.appendChild(el('div', 'r14t-ruta-sub', rutaAnt ? 'Ruta ' + rutaAnt : 'Sin ruta'));
                    }
                    const x = crearParada(p.id);
                    sec.pars.set(p.id, x);
                    sec.filas.appendChild(x.f);
                }
            }
            const esActual = enFoco && v.estado === 'en_curso' && (u.viajeActual == null || u.viajeActual === v.routeId);
            const sit = u.situacion || {};
            for (const p of ps) {
                const x = sec.pars.get(p.id);
                if (x) pintarParada(x, u, v, p, sit);
            }
            // marca AHORA: antes de la que sigue, si no está en una parada
            const ponerAhora = esActual && v.actualId == null && v.siguienteId != null && sec.pars.has(v.siguienteId) && S.det.abiertos.has(v.routeId);
            if (ponerAhora) {
                const destino = sec.pars.get(v.siguienteId).f;
                if (dAhora.nextSibling !== destino || dAhora.parentNode !== sec.filas) sec.filas.insertBefore(dAhora, destino);
                const ev = u._ev || {};
                texto(dAhoraTxt, 'AHORA · ' + (u.salud && ev.codigo === 'sin_senal' ? 'sin datos' : (AHORA_CORTO[ev.codigo] || 'en camino')));
                attr(dAhoraEdad, 'data-edad', u.clave);
                texto(dAhoraEdad, T.edadDato(u) == null ? '' : ' · ' + edadTexto(u));
                dAhora.style.setProperty('--c', T.color(u._ci));
            } else if (dAhora.parentNode === sec.filas) {
                sec.filas.removeChild(dAhora);
            }
            void e;
        }

        function crearParada(id) {
            const f = el('div', 'r14t-lp');
            f.setAttribute('data-parada', String(id));
            f.setAttribute('role', 'listitem');
            f.tabIndex = -1;
            const dib = el('span', 'r14t-dib');
            const dNum = el('span', 'r14t-dib-num');
            const dIns = el('span', 'r14t-dib-ins');
            dib.appendChild(dNum); dib.appendChild(dIns);
            const txt = el('div', 'r14t-lp-txt');
            const nom = el('div', 'r14t-lp-nom'), dir = el('div', 'r14t-lp-dir');
            txt.appendChild(nom); txt.appendChild(dir);
            const derecha = el('div', 'r14t-lp-der');
            const d1 = el('div', 'r14t-lp-d1'), d2 = el('div', 'r14t-lp-d2');
            derecha.appendChild(d1); derecha.appendChild(d2);
            f.appendChild(dib); f.appendChild(txt); f.appendChild(derecha);
            f.addEventListener('click', () => {
                const e = E();
                if (e && e.paradaAbierta === id) { T.cerrarParada(); return; }
                T.abrirParada(id, 'lista');
                if (e && e.tamano === 'c' && e.paradaAbierta === id) T.fijarPestana('mapa');
            });
            f.addEventListener('pointerenter', () => T.resaltarParada(id));
            f.addEventListener('pointerleave', () => { const e = E(); if (e && e.resaltada === id) T.resaltarParada(null); });
            return { f, dib, dNum, dIns, nom, dir, d1, d2 };
        }

        function pintarParada(x, u, v, p, sit) {
            const e = E();
            const sigue = v.estado === 'en_curso' && v.siguienteId === p.id && v.actualId == null;
            const aca = p.estado === 'en_parada';
            let forma = p.estado;
            if (p.esDeposito) forma = 'deposito';
            else if (sigue && p.estado === 'pendiente') forma = 'sigue';
            for (const k of ['pendiente', 'sigue', 'en_parada', 'entregada', 'no_entregada', 'pospuesta', 'deposito']) clase(x.dib, 'r14t-dib--' + k, k === forma);
            if (x.dib._color !== T.color(u._ci)) { x.dib._color = T.color(u._ci); x.dib.style.setProperty('--c', x.dib._color); }
            if (p.esDeposito) { texto(x.dNum, ''); ponerIcono(x.dNum, 'warehouse', 14); }
            else { if (x.dNum._ic) { x.dNum._ic = null; x.dNum.textContent = ''; } texto(x.dNum, p.orden); }
            const ins = p.estado === 'entregada' ? 'check' : p.estado === 'no_entregada' ? 'x' : p.estado === 'pospuesta' ? 'rotate-ccw' : '';
            ver(x.dIns, !!ins && !p.esDeposito);
            if (ins) ponerIcono(x.dIns, ins, 10);
            texto(x.nom, p.esDeposito ? 'Vuelta al depósito' : p.nombre);
            const sinUb = p.lat == null || p.lng == null;
            if (p.esDeposito) texto(x.dir, p.direccion || '');
            else texto(x.dir, sinUb ? 'Sin ubicación en el mapa' : (p.direccion || ''));
            clase(x.dir, 'r14t-lp-dir--sin', sinUb && !p.esDeposito);
            ver(x.dir, !!x.dir.textContent);
            // derecha arriba
            let d1 = 'Pendiente', tono1 = '';
            if (p.estado === 'entregada') {
                const a = T.texto.hora(p.llegada), b = T.texto.hora(p.salida);
                const dur = (isFinite(msDe(p.llegada)) && isFinite(msDe(p.salida))) ? Math.max(0, Math.round((msDe(p.salida) - msDe(p.llegada)) / 60000)) : null;
                d1 = (a && b) ? a + ' – ' + b + (dur != null ? ' · ' + dur + ' min' : '') : (b || a || 'Entregada');
                if (!(a || b)) d1 = 'Entregada';
                tono1 = 'ok';
            } else if (p.estado === 'no_entregada') {
                const h = T.texto.hora(p.llegada || p.salida);
                d1 = (h ? h + ' · ' : '') + 'No entregada'; tono1 = 'mal';
            } else if (aca) {
                const t0 = msDe(p.llegada);
                d1 = isFinite(t0) ? 'Está acá ' + T.texto.hace((T.ahora() - t0) / 1000) : 'Está acá';
                tono1 = 'pri';
            } else if (p.estado === 'pospuesta') {
                const n = Math.max(1, num(p.intentos, 1));
                d1 = 'Vuelve más tarde (' + (n === 1 ? '1 vez' : n + ' veces') + ')'; tono1 = 'aviso';
            } else if (sigue) {
                d1 = 'Sigue';
                const pr = u.proxima;
                if (pr && pr.paradaId === p.id) {
                    if (pr.distanciaM != null) d1 += ' · ' + T.texto.distancia(pr.distanciaM);
                    if (pr.etaMin != null) d1 += ' · ' + (pr.etaMin <= 1 ? '1 min' : 'unos ' + Math.round(pr.etaMin) + ' min');
                }
                tono1 = 'pri';
            } else if (p.esDeposito && p.estado !== 'pendiente') {
                d1 = p.llegada ? 'Llegó ' + T.texto.hora(p.llegada) : 'Llegó';
            }
            texto(x.d1, d1);
            for (const k of ['ok', 'mal', 'aviso', 'pri']) clase(x.d1, 'r14t-t-' + k, tono1 === k);
            // derecha abajo
            const abajo = [];
            if (p.motivo && (p.estado === 'no_entregada' || p.estado === 'pospuesta')) abajo.push(p.motivo);
            if (p.marcadaLejos && p.marcadaAM != null) abajo.push('Marcó a ' + Math.round(p.marcadaAM) + ' m de la escuela');
            if (sit && sit.codigo === 'en_parada_sin_marcar' && sit.paradaId === p.id) abajo.push('Parece estar acá y no marcó');
            if (!p.esDeposito && p.ordenPlan != null && p.ordenPlan !== p.orden) abajo.push('antes era la ' + p.ordenPlan + '.ª');
            texto(x.d2, abajo.join(' · '));
            ver(x.d2, abajo.length > 0);
            clase(x.d2, 'r14t-t-aviso', !!p.marcadaLejos || (sit && sit.codigo === 'en_parada_sin_marcar' && sit.paradaId === p.id));
            clase(x.f, 'r14t-lp--hecha', p.estado === 'entregada' || p.estado === 'no_entregada');
            clase(x.f, 'r14t-lp--aca', aca);
            clase(x.f, 'r14t-lp--sigue', sigue);
            clase(x.f, 'r14t-lp--abierta', !!(e && e.paradaAbierta === p.id));
            clase(x.f, 'r14t-lp--resaltada', !!(e && e.resaltada === p.id));
            const etq = (p.esDeposito ? 'Vuelta al depósito' : 'Parada ' + p.orden + ', ' + p.nombre) + ', ' + d1 + (abajo.length ? ', ' + abajo.join(', ') : '') + (sinUb && !p.esDeposito ? ', sin ubicación en el mapa' : '');
            attr(x.f, 'aria-label', etq);
        }

        function desplazarAlAhora() {
            const u = elegida(); if (!u) return;
            const v = T.viajeEnFoco(u); if (!v) return;
            const sec = S.det.viajes.get(v.routeId); if (!sec) return;
            let blanco = null;
            if (dAhora.parentNode === sec.filas) blanco = dAhora;
            else if (v.actualId != null && sec.pars.has(v.actualId)) blanco = sec.pars.get(v.actualId).f;
            else if (v.siguienteId != null && sec.pars.has(v.siguienteId)) blanco = sec.pars.get(v.siguienteId).f;
            if (!blanco || !blanco.offsetParent) return;
            if (E() && E().tamano === 'c') return;     // en chico se desliza todo el detalle: queda arriba, con el nombre a la vista
            const caja = dScroll;
            const y = posEn(blanco, caja);
            const objetivo = Math.max(0, y - caja.clientHeight / 3);
            if (objetivo > caja.scrollTop + 4 || y < caja.scrollTop) caja.scrollTop = objetivo;
        }

        // ─────────── Tira, carteles, pestañas ───────────
        function pintarTira() {
            const e = E(); if (!e) return;
            const u = elegida();
            ver(tira, !!u);
            if (!u) return;
            texto(tNom, e.siguiendo ? 'Siguiendo a ' + u._corto : (e.tamano === 'c' ? u._corto : u._corto + ' · ' + nombreDe(u)));
            clase(tNom, 'r14t-tira-nom--sigue', !!e.siguiendo);
            attr(tNom, 'title', e.siguiendo ? 'Tocá para dejar de seguir (S)' : null);
            txtBoton(tSeguir, e.siguiendo ? 'Dejar de seguir' : 'Seguir');
            attr(tSeguir, 'aria-pressed', e.siguiendo ? 'true' : 'false');
            tSeguir.disabled = !u._pos;
            attr(tSeguir, 'title', u._pos ? 'Seguir con la cámara (S)' : 'Todavía no hay ubicación');
            ver(tDet, e.tamano === 'c');
        }

        function pintarCarteles() {
            const e = E(); if (!e) return;
            const lista = [];
            const ce = e.conexion ? e.conexion.estado : 'cargando';
            if (ce === 'sin_conexion' || ce === 'reconectando') {
                let t = 'Se cortó la conexión con el servidor. ';
                if (e.datosDe != null) {
                    const seg = Math.max(0, (T.ahora() - e.datosDe) / 1000);
                    t += seg < 5 ? 'Lo que ves es de recién. ' : 'Lo que ves es de ' + T.texto.hace(seg) + '. ';
                }
                lista.push({ k: 'con', tono: 'mal', t: t + 'Reintentando…' });
            } else if (ce === 'error') {
                lista.push({ k: 'error', tono: 'mal', t: 'El servidor no pudo armar la flota. Reintentando…' });
            }
            if (e.respuesta) {
                const unis = arr(e.unidades).filter(u => !u._oculta);
                if (unis.length && !unis.some(u => u.posicion) && !arr(e.sinViaje).some(u => u.posicion)) lista.push({ k: 'nadie', tono: 'neutro', t: 'Todavía ningún celular mandó ubicación hoy.' });
                const u = elegida();
                if (u && !u.posicion && !u._sinViaje) lista.push({ k: 'sinpos', tono: 'neutro', t: u._corto + (u.salud ? ' no mandó ubicación hoy.' : ' está sin señal.') + ' Estas son sus paradas.' });
            }
            const firma = lista.map(c => c.k).join(',');
            if (carteles._firma !== firma) {
                carteles._firma = firma;
                carteles.textContent = '';
                carteles._n = new Map();
                for (const c of lista) {
                    const d = el('div', 'r14t-cartel r14t-cartel--' + c.tono);
                    const ic = el('span', 'r14t-ic'); ponerIcono(ic, c.tono === 'mal' ? 'wifi-off' : 'map-pin-off', 16);
                    const t = el('span', '');
                    d.appendChild(ic); d.appendChild(t);
                    carteles.appendChild(d);
                    carteles._n.set(c.k, t);
                }
            }
            for (const c of lista) texto(carteles._n.get(c.k), c.t);
            ver(cargando, !e.respuesta && ce !== 'sin_sesion' && ce !== 'sin_permiso');
        }

        function pintarPestanas() {
            const e = E(); if (!e) return;
            const p = e.pestana || 'repartos';
            attr(elRaiz, 'data-pestana', p);
            for (const n of ['repartos', 'mapa', 'novedades', 'celulares']) {
                const b = pest.get(n);
                attr(b, 'aria-selected', p === n ? 'true' : 'false');
                clase(b, 'r14t-pest--activa', p === n);
            }
            ver(pest.get('mapa'), e.tamano === 'c');
            if (p === 'novedades') for (const n of e.novedades) S.vistas.add(n.id);
            let sinVer = 0;
            for (const n of e.novedades) if (!S.vistas.has(n.id)) sinVer++;
            const g = pest.get('globito');
            ver(g, sinVer > 0);
            texto(g, sinVer > 99 ? '99+' : sinVer);
            attr(pest.get('novedades'), 'aria-label', sinVer ? 'Novedades, ' + sinVer + ' sin ver' : 'Novedades');
        }

        function pintarTotal() {
            const e = E(); if (!e) return;
            const ce = e.conexion ? e.conexion.estado : '';
            const mostrar = ce === 'sin_sesion' || ce === 'sin_permiso';
            ver(total, mostrar);
            if (!mostrar) return;
            if (ce === 'sin_sesion') {
                texto(totTit, 'Se venció la sesión');
                texto(totTxt, 'Volvé a iniciar sesión para seguir viendo la flota.');
                ver(totBtn, true);
            } else {
                texto(totTit, 'No tenés permiso');
                texto(totTxt, 'Tu usuario no puede ver la Torre de Control.');
                ver(totBtn, false);
            }
        }

        function pintarControles() {
            const e = E(); if (!e) return;
            if (selOrden.value !== e.orden) selOrden.value = e.orden;
            if (doc.activeElement !== input && input.value !== e.filtro.texto) input.value = e.filtro.texto;
            ver(bBorrar, !!e.filtro.texto);
            const us = T.unidadesDeNegocio();
            const firma = us.join('\u0001');
            if (S.unidadesSel !== firma) {
                S.unidadesSel = firma;
                while (selUnidad.options.length > 1) selUnidad.remove(1);
                for (const u of us) { const o = el('option', '', u); o.value = u; selUnidad.appendChild(o); }
            }
            if (e.filtro.unidad && us.indexOf(e.filtro.unidad) < 0) {
                const o = el('option', '', e.filtro.unidad); o.value = e.filtro.unidad; selUnidad.appendChild(o); S.unidadesSel = '';
            }
            if (selUnidad.value !== e.filtro.unidad) selUnidad.value = e.filtro.unidad;
            ver(sels, us.length > 1 || !!e.filtro.unidad || true);
            ver(selUnidad, us.length > 1 || !!e.filtro.unidad);
            // ayuda
            ver(ayuda, !!e.ayuda);
            ver(aVolver, typeof T.volverAnterior === 'function');
            ver(bPared, e.tamano !== 'c');
        }

        // ─────────── Novedades ───────────
        function pintarNovedades() {
            const e = E(); if (!e) return;
            const ns = arr(e.novedades).slice(0, MAX_NOVEDADES);
            if (S.novPrimera && e.respuesta) {           // lo que ya había al abrir no cuenta como "sin ver"
                S.novPrimera = false;
                for (const n of ns) S.vistas.add(n.id);
            }
            const vivas = new Set();
            let i = 0;
            for (const n of ns) {
                vivas.add(n.id);
                let x = S.nov.get(n.id);
                if (!x) { x = crearNovedad(n); S.nov.set(n.id, x); }
                const actual = novLista.children[i];
                if (actual !== x) novLista.insertBefore(x, actual || null);
                i++;
            }
            for (const [k, x] of S.nov) if (!vivas.has(k)) { if (x.parentNode) x.parentNode.removeChild(x); S.nov.delete(k); }
            if (S.vistas.size > 2000) { const v = new Set(); for (const n of ns) if (S.vistas.has(n.id)) v.add(n.id); S.vistas = v; }
            ver(novVacio, ns.length === 0);
        }

        function crearNovedad(n) {
            const b = el('button', 'r14t-b r14t-nov-item r14t-nov-item--' + (n.tono || 'neutro'));
            b.type = 'button';
            b.setAttribute('role', 'listitem');
            b.appendChild(el('span', 'r14t-nov-hora', n.t != null ? T.texto.hora(n.t) : ''));
            const u = T.unidad(n.clave);
            const ficha = el('span', 'r14t-ficha r14t-ficha--chica');
            if (u) pintarFicha(ficha, u); else texto(ficha, '?');
            b.appendChild(ficha);
            const ic = el('span', 'r14t-ic r14t-nov-ic'); ponerIcono(ic, iconoClaro(n.icono || 'circle'), 16);
            b.appendChild(ic);
            b.appendChild(el('span', 'r14t-nov-txt', n.texto));
            const clave = n.clave, pid = n.paradaId;
            b.addEventListener('click', () => {
                T.elegir(clave, 'novedad');
                const x = pid != null ? T.parada(pid) : null;
                if (x && x.unidad && x.unidad.clave === clave && x.parada.lat != null && x.parada.lng != null) T.abrirParada(pid, 'novedad');
                const e = E();
                if (e && e.tamano !== 'g') T.fijarPestana('repartos');
            });
            return b;
        }

        // ─────────── Alertas ───────────
        function pintarAlertas() {
            const e = E(); if (!e || !e.alertas) return;
            const A = e.alertas, lista = arr(A.lista);
            const altas = lista.filter(a => a.prioridad === 'alta').length;
            texto(alTit, lista.length ? 'Alertas (' + lista.length + ')' : 'Alertas');
            clase(alTit, 'r14t-t-mal', altas > 0);
            alCab.disabled = !lista.length;
            attr(alCab, 'aria-expanded', lista.length ? (S.alertasCerradas ? 'false' : 'true') : null);
            ver(alIc, lista.length > 0);
            ver(alVacio, !lista.length || A.estado === 'error');
            texto(alVacio, A.estado === 'ok' ? 'Todo en orden' : A.estado === 'no_disponible' ? 'Todavía no están disponibles'
                : A.estado === 'error' ? 'No se pudieron cargar las alertas. Se vuelve a probar en unos segundos.' : 'Cargando…');
            ver(alLista, lista.length > 0 && !S.alertasCerradas);
            const vivas = new Set();
            lista.forEach((a, i) => {
                vivas.add(a.id);
                let x = S.alertas.get(a.id);
                if (!x) {
                    x = crearAlerta(a.id);
                    S.alertas.set(a.id, x);
                    if (!S.alertasPrimera) clase(x.b, 'r14t-alerta--entra', true);     // se anima la que llega, no el redibujo
                }
                x.a = a;
                for (const p of ['alta', 'media', 'baja']) clase(x.b, 'r14t-alerta--' + p, p === a.prioridad);
                texto(x.tit, a.titulo);
                const t0 = msDe(a.desde);
                texto(x.hace, isFinite(t0) ? T.texto.hace((T.ahora() - t0) / 1000) : '');
                texto(x.det, a.detalle); ver(x.det, !!a.detalle);
                texto(x.acc, a.accion || ''); ver(x.acc, !!a.accion);
                ver(x.rei, !!a.reinicioPedido);
                if (alLista.children[i] !== x.b) alLista.insertBefore(x.b, alLista.children[i] || null);
            });
            for (const [k, x] of S.alertas) if (!vivas.has(k)) { if (x.b.parentNode) x.b.parentNode.removeChild(x.b); S.alertas.delete(k); }
            if (A.estado !== 'cargando') S.alertasPrimera = false;
        }

        function crearAlerta() {
            const b = el('button', 'r14t-b r14t-alerta');
            b.type = 'button';
            const r1 = el('span', 'r14t-alerta-r1');
            const tit = el('span', 'r14t-alerta-tit'), hace = el('span', 'r14t-alerta-hace');
            r1.appendChild(tit); r1.appendChild(hace);
            const det = el('span', 'r14t-alerta-det'), acc = el('span', 'r14t-alerta-acc');
            const rei = el('span', 'r14t-alerta-det', 'Ya se le mandó la orden de reiniciar el GPS.');
            b.appendChild(r1); b.appendChild(det); b.appendChild(rei); b.appendChild(acc);
            const x = { b, tit, hace, det, acc, rei, a: null };
            b.addEventListener('click', () => {
                const clave = 'u-' + x.a.driverId;
                if (!T.unidad(clave)) { T.avisar({ tono: 'neutro', texto: 'Ese reparto ya no está en la Torre de hoy.' }); return; }
                T.elegir(clave, 'alerta');
                const e = E();
                if (e && e.pestana !== 'repartos') T.fijarPestana('repartos');
            });
            return x;
        }

        // ─────────── Celulares ───────────
        function porciento(v) { return v == null ? '—' : Math.round(v) + ' %'; }
        function pintarPct(n, v, umbral) {
            texto(n, porciento(v));
            clase(n, 'r14t-t-mal', v != null && v < 70);
            clase(n, 'r14t-t-aviso', v != null && v >= 70 && v < umbral);
        }
        function diaCorto(d) { const p = String(d || '').split('-'); return p.length === 3 ? Number(p[2]) + '/' + Number(p[1]) : ''; }

        function pintarCelulares() {
            const e = E(); if (!e || !e.calidad || e.pestana !== 'celulares') return;
            const Q = e.calidad, d = Q.datos, filas = d ? arr(d.celulares) : [];
            const umbral = d ? num(d.umbralPct, 90) : 90;
            ceExcel.disabled = !filas.length || !!S.bajando;
            txtBoton(ceExcel, S.bajando ? 'Bajando…' : 'Bajar Excel');
            texto(ceSub, d ? 'Del ' + diaCorto(d.desde) + ' al ' + diaCorto(d.hasta) + ' · los peores primero · lo esperado es ' + umbral + ' % o más' + (d.servidorAhora ? ' · actualizado a las ' + T.texto.hora(d.servidorAhora) : '') : '');
            ver(ceVacio, !filas.length);
            ver(ceCaja, filas.length > 0);
            texto(ceVacioTxt, Q.estado === 'ok' ? 'Todavía no hay datos de los celulares.'
                : Q.estado === 'no_disponible' ? 'Este informe todavía no está disponible en el servidor.'
                    : Q.estado === 'error' ? 'No se pudo cargar el informe. Se vuelve a intentar en un minuto.' : 'Cargando…');
            const vivas = new Set();
            filas.forEach((c, i) => {
                const k = String(c.driverId);
                vivas.add(k);
                let x = S.celus.get(k);
                if (!x) { x = crearCelu(k); S.celus.set(k, x); }
                const u = T.unidad('u-' + k);
                clase(x.tr, 'r14t-celu--toca', !!u);
                attr(x.nom, 'title', u ? 'Ver en el mapa' : null);
                texto(x.nom, c.reparto || c.usuarioApp || '—');
                x.nom.disabled = !u;
                texto(x.usu, c.reparto ? c.usuarioApp : ''); ver(x.usu, !!c.reparto && !!c.usuarioApp);
                texto(x.cho, c.chofer || '—');
                const f = (u && u._fr) || null, s = c.ahora;
                const enViaje = f ? f.enViaje : !!s;
                const edad = enViaje && f && f.frescura === 'al_dia' ? T.edadDato(u) : null;     // atrasado y sin datos ya dicen hace cuánto
                texto(x.est, enViaje ? (f ? f.texto : s.texto) + (edad != null ? ' · ' + T.texto.hace(edad) : '') : 'Sin viaje ahora');
                const fr = !enViaje ? '' : (f ? f.frescura : s.frescura);
                clase(x.est, 'r14t-t-mal', fr === 'sin_datos');
                clase(x.est, 'r14t-t-aviso', fr === 'atrasado' || (fr === 'al_dia' && !!f && f.grave));
                const causa = f ? f.detalle : (s && s.causa !== 'ok' ? s.detalle : '');
                texto(x.cau, causa || ''); ver(x.cau, !!causa);
                pintarPct(x.hoy, c.hoy ? c.hoy.pctConGps : null, umbral);
                pintarPct(x.sem, c.ult7 ? c.ult7.pctConGps : null, umbral);
                texto(x.min, c.hoy ? miles(c.hoy.minSinGps) : '—');
                texto(x.ver, c.appVersion ? String(c.appVersion).split('+')[0] : 'no informa');
                attr(x.ver, 'title', c.appVersion || null);     // el código completo, para soporte
                clase(x.ver, 'r14t-celu-gris', !c.appVersion);
                if (ceBody.children[i] !== x.tr) ceBody.insertBefore(x.tr, ceBody.children[i] || null);
            });
            for (const [k, x] of S.celus) if (!vivas.has(k)) { if (x.tr.parentNode) x.tr.parentNode.removeChild(x.tr); S.celus.delete(k); }
        }

        function crearCelu(k) {
            const tr = el('tr', 'r14t-celu');
            const celda = (c) => { const td = el('td', c || ''); tr.appendChild(td); return td; };
            const t1 = celda();
            const nom = el('button', 'r14t-b r14t-celu-nom'); nom.type = 'button';
            const usu = el('div', 'r14t-celu-gris');
            t1.appendChild(nom); t1.appendChild(usu);
            const cho = celda(), t3 = celda('r14t-celu-ahora');
            const est = el('div', 'r14t-celu-est'), cau = el('div', 'r14t-celu-gris');
            t3.appendChild(est); t3.appendChild(cau);
            const hoy = celda('r14t-num'), sem = celda('r14t-num'), min = celda('r14t-num'), vers = celda('r14t-celu-ver');
            tr.addEventListener('click', () => { if (T.unidad('u-' + k)) { T.elegir('u-' + k, 'celulares'); T.fijarPestana('repartos'); } });
            return { tr, nom, usu, cho, est, cau, hoy, sem, min, ver: vers };
        }

        // ─────────── Avisos emergentes ───────────
        function mostrarAviso(a) {
            if (!a || !a.texto) return;
            while (S.avisos.length >= MAX_AVISOS) quitarAviso(S.avisos[0], true);
            const b = el('button', 'r14t-b r14t-aviso r14t-aviso--' + (a.tono || 'neutro'));
            b.type = 'button';
            const u = a.clave ? T.unidad(a.clave) : null;
            if (u) { const f = el('span', 'r14t-ficha r14t-ficha--chica'); pintarFicha(f, u); b.appendChild(f); }
            else { const ic = el('span', 'r14t-ic'); ponerIcono(ic, a.tono === 'ok' ? 'check' : a.tono === 'mal' ? 'triangle-alert' : 'bell', 16); b.appendChild(ic); }
            b.appendChild(el('span', 'r14t-aviso-txt', a.texto));
            if (a.clave) b.addEventListener('click', () => { T.elegir(a.clave, 'novedad'); quitarAviso(item, false); });
            else b.addEventListener('click', () => quitarAviso(item, false));
            const item = { b, timer: null };
            item.timer = tras(() => quitarAviso(item, false), AVISO_MS);
            S.avisos.push(item);
            avisos.appendChild(b);
        }
        function quitarAviso(item, ya) {
            const i = S.avisos.indexOf(item);
            if (i < 0) return;
            S.avisos.splice(i, 1);
            cancelar(item.timer);
            if (ya || (E() && E().menosMovimiento)) { if (item.b.parentNode) item.b.parentNode.removeChild(item.b); return; }
            clase(item.b, 'r14t-aviso--sale', true);
            tras(() => { if (item.b.parentNode) item.b.parentNode.removeChild(item.b); }, 170);
        }

        // ─────────── Ubicación según tamaño ───────────
        function ubicar() {
            const e = E(); if (!e) return;
            const t = e.tamano;
            if (t === 'c') { if (cuerpo.firstChild !== pestanas) cuerpo.insertBefore(pestanas, cuerpo.firstChild); }
            else if (lado.firstChild !== pestanas) lado.insertBefore(pestanas, lado.firstChild);
            if (t === 'g') { if (det.parentNode !== sobre) sobre.insertBefore(det, avisos.parentNode === sobre ? avisos : null); }
            else if (det.parentNode !== lado) lado.appendChild(det);
            if (t === 'c') { if (avisos.parentNode !== cuerpo) cuerpo.appendChild(avisos); if (carteles.parentNode !== cuerpo) cuerpo.appendChild(carteles); }
            else {
                if (carteles.parentNode !== sobre) sobre.insertBefore(carteles, cargando);
                if (avisos.parentNode !== sobre) sobre.appendChild(avisos);
            }
        }

        // ─────────── Edades que corren solas ───────────
        function pintarEdades() {
            const ns = elRaiz.querySelectorAll('[data-edad]');
            for (const n of ns) {
                const u = T.unidad(n.getAttribute('data-edad'));
                if (!u) continue;
                if (n === dAhoraEdad) texto(n, T.edadDato(u) == null ? '' : ' · ' + edadTexto(u));
                else texto(n, edadTexto(u));
            }
        }

        // ─────────── Pintar todo ───────────
        function pintar() {
            if (!S.vivo || !E()) return;
            ubicar();
            pintarBarra();
            pintarControles();
            pintarNovedades();
            pintarPestanas();
            pintarAlertas();
            pintarCelulares();
            pintarLista();
            pintarDetalle();
            pintarTira();
            pintarCarteles();
            pintarTotal();
        }
        function programar() {
            if (S.prog != null || !S.vivo) return;
            S.prog = tras(() => { S.prog = null; pintar(); }, 0);
        }

        // ─────────── Suscripciones ───────────
        const on = (ev, fn) => S.quitar.push(T.en(ev, fn));
        for (const ev of ['datos', 'posicion', 'parada', 'app', 'foco', 'paradaAbierta', 'resalte', 'previa', 'seguir', 'filtro', 'orden', 'capas', 'pestana', 'conexion', 'novedad', 'tema', 'pared', 'ayuda', 'leyenda', 'rastro', 'alertas', 'calidad']) on(ev, programar);
        on('tamano', () => { ubicar(); programar(); });
        on('seleccion', (d) => {
            const e = E();
            if (e && e.pestana === 'celulares' && d && d.clave && d.origen !== 'datos') T.fijarPestana('repartos');     // eligió uno: vuelve el mapa
            if (e && e.tamano === 'c' && d && d.clave && d.origen !== 'mapa' && d.origen !== 'datos' && e.pestana === 'novedades') T.fijarPestana('repartos');
            pintar();
            if (d && d.clave && d.origen !== 'lista') llevarALaVista(d.clave);
        });
        on('aviso', mostrarAviso);
        on('buscador', () => {
            const e = E();
            if (e && e.elegido && e.tamano !== 'g') T.deseleccionar('boton');
            if (e && e.pestana !== 'repartos') T.fijarPestana('repartos');
            tras(() => { try { input.focus(); input.select(); } catch (_) { /* nada */ } }, 0);
        });
        on('tic', () => {
            S.ticN++;
            pintarEdades();
            pintar();
        });
        on('ayuda', () => { const e = E(); if (e && e.ayuda) tras(() => { try { aCerrar.focus(); } catch (_) { /* nada */ } }, 0); });

        pintar();

        function desmontar() {
            if (!S.vivo) return;
            S.vivo = false;
            for (const q of S.quitar.splice(0)) { try { q(); } catch (_) { /* nada */ } }
            for (const id of S.timers) clearTimeout(id);
            S.timers.clear();
            S.prog = null;
            S.filas.clear(); S.filasTerm.clear(); S.filasSV.clear(); S.filasSC.clear(); S.nov.clear(); S.alertas.clear(); S.celus.clear();
            S.det.viajes.clear();
            elRaiz.textContent = '';
            for (const a of ['data-pestana', 'data-elegido']) elRaiz.removeAttribute(a);
        }

        return { elMapa, desmontar };
    }

    G.R14TorrePanel = { __version: 1, montar };
})();
