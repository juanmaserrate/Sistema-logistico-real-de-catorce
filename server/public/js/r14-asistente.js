/* ============================================================================
 * R14 — ASISTENTE IA DE VIAJES: LA CONSOLA
 * ============================================================================
 * Agente 13 (consola web). JavaScript de navegador, sin build ni librerias.
 *
 * Que hace:
 *  - Arma una consola tipo terminal adentro de #asistente-root (la vista
 *    "asistente" de planificacion.html). Expone window.R14Asistente = { abrir }.
 *  - Manda cada pedido a POST /api/v1/asistente/mensaje y va leyendo la
 *    respuesta en vivo (SSE): el texto, las herramientas que corre y las
 *    propuestas de cambio.
 *  - Una propuesta se muestra como tarjeta con el "antes -> despues". El
 *    cambio SOLO se hace cuando la persona toca "Aplicar" (el modelo nunca).
 *  - Comandos: /ayuda /nueva /sesiones /detener /limpiar /viaje /auditar
 *    /tesoreria /exportable. Arrastrar y soltar un Excel lo sube.
 *
 * Seguridad: todo lo que viene del servidor (respuestas del modelo, nombres,
 * observaciones, planillas) se ESCAPA antes de armar HTML. Nunca innerHTML con
 * texto sin escapar. Los "#1234" se vuelven botones con data-viaje (nada de
 * onclick armado con texto).
 *
 * Usa de la pagina: getActorHeaders(), getServerOrigin(), openEditTripModal(id).
 * Si estan, tambien invalidateWeeklyCache() y loadWeeklyData() (para que la
 * planilla no quede vieja despues de aplicar un cambio).
 * ========================================================================= */
(function () {
    'use strict';

    if (window.R14Asistente && window.R14Asistente.__version) return;   // ya cargado

    const API = '/api/v1/asistente';
    const LS_HISTORIAL = 'r14.asistente.historial';
    const MAX_HISTORIAL = 100;
    const TZ = 'America/Argentina/Buenos_Aires';
    const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    const SIN_CLAVE = 'Falta configurar la clave de la IA. Avisale a sistemas.';

    // ─────────────────────────────── Estado ───────────────────────────────

    const est = {
        montado: false,
        iniciado: false,
        config: null,            // lo que devuelve /estado (null = no se sabe)
        sesionId: null,
        sesionTitulo: null,
        tituloPendiente: null,   // primer pedido de una conversacion nueva
        trabajando: false,
        control: null,           // AbortController del pedido en curso
        deteniendo: false,       // ya se pidio /detener para este pedido
        finRecibido: false,
        yaDijoDetenido: false,
        bloque: null,            // { el, texto, pendiente } texto del asistente que se esta escribiendo
        herramientas: new Map(), // id -> linea de la herramienta
        tarjetas: new Map(),     // id de propuesta -> { el, p }
        historial: [],           // comandos escritos (flechas)
        posHistorial: -1,
        borrador: '',
        sesiones: [],            // la ultima lista que se mostro con /sesiones
        reloj: null,
        inicioTurno: 0,
        etiquetaPensando: 'pensando…',
        arrastres: 0,
        gasto: null,             // lo que devuelve /gasto (dolares), null = no se sabe
        costoTurno: 0,           // dolares del pedido en curso (llega en vivo)
        avatarPuesto: false,     // el orbe ya se mostro en este turno
    };
    const ui = {};

    // ─────────────────────────────── Utilidades ───────────────────────────────

    /** Escapa texto para meterlo en HTML. TODO lo que viene de afuera pasa por aca. */
    function esc(v) {
        return String(v == null ? '' : v)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function sinAcentos(s) {
        return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    }

    function origen() {
        try {
            if (typeof getServerOrigin === 'function') return String(getServerOrigin() || '').replace(/\/$/, '');
        } catch (_) { /* sigue con el de la pagina */ }
        return window.location.origin;
    }

    /** Headers de la pagina (token y actor). conJson=false los deja sin
     *  Content-Type, para mandar FormData (el navegador pone el suyo). */
    function cabeceras(conJson) {
        let h = {};
        try {
            if (typeof getActorHeaders === 'function') h = Object.assign({}, getActorHeaders());
        } catch (_) { h = {}; }
        if (!h.Authorization && !h.authorization) {
            const token = localStorage.getItem('r14.authToken') || '';
            if (token) h.Authorization = 'Bearer ' + token;
        }
        if (conJson) h['Content-Type'] = 'application/json';
        else { delete h['Content-Type']; delete h['content-type']; }
        return h;
    }

    function fechaHora(iso) {
        const d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        try {
            return d.toLocaleString('es-AR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
        } catch (_) {
            return d.toLocaleString();
        }
    }

    /** Mes (0-11) y anio de hoy en Buenos Aires. */
    function hoyBA() {
        try {
            const partes = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit' }).formatToParts(new Date());
            const anio = Number(partes.find(p => p.type === 'year').value);
            const mes = Number(partes.find(p => p.type === 'month').value) - 1;
            return { anio, mes };
        } catch (_) {
            const d = new Date();
            return { anio: d.getFullYear(), mes: d.getMonth() };
        }
    }

    function miles(n) {
        return Math.round(Math.abs(Number(n) || 0)).toLocaleString('es-AR');
    }

    /** El texto de confirmacion se compara como en el servidor: sin espacios
     *  de mas y sin importar mayusculas ("borrar  #10623" = "BORRAR #10623"). */
    function igualConfirmacion(a, b) {
        const n = function (s) { return String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toUpperCase(); };
        return n(a) === n(b);
    }

    /** 12000 -> "+$12.000", -500 -> "−$500", 0 -> "$0". */
    function plataConSigno(n) {
        const v = Math.round(Number(n) || 0);
        if (v > 0) return '+$' + miles(v);
        if (v < 0) return '−$' + miles(v);
        return '$0';
    }

    function tamanio(bytes) {
        const n = Number(bytes) || 0;
        if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1).replace('.', ',') + ' MB';
        return Math.max(1, Math.round(n / 1024)) + ' KB';
    }

    function textoDeError(e) {
        const m = String((e && e.message) || e || '');
        if (/Failed to fetch|NetworkError|Load failed|network/i.test(m)) return 'No me pude conectar con el servidor. Revisá la conexión y probá de nuevo.';
        return m || 'Algo falló. Probá de nuevo.';
    }

    /** Mensaje claro segun el status y lo que haya mandado el servidor. */
    function mensajeDeError(status, datos) {
        const delServidor = datos && typeof datos === 'object'
            ? (datos.error || datos.mensaje || datos.message || '')
            : '';
        if (delServidor) return String(delServidor);
        if (status === 401) return 'Tu sesión venció. Recargá la página (F5) y volvé a entrar.';
        if (status === 403) return 'No tenés permiso para usar el asistente.';
        if (status === 404) return 'El servidor todavía no tiene el asistente. Avisale a sistemas.';
        if (status === 413) return 'El archivo es demasiado grande (máximo 15 MB).';
        if (status === 429) return 'Hay demasiados pedidos seguidos. Esperá un momento y probá de nuevo.';
        if (status >= 500) return 'El servidor tuvo un problema. Probá de nuevo en un rato.';
        return 'El servidor no pudo atender el pedido. Probá de nuevo; si sigue, avisale a sistemas.';
    }

    /** Lee la respuesta como JSON si se puede; si no, { error: texto }. */
    async function leerJson(res) {
        const tipo = res.headers.get('content-type') || '';
        try {
            if (tipo.indexOf('json') >= 0) return await res.json();
            const t = await res.text();
            if (!t) return null;
            try { return JSON.parse(t); } catch (_) { /* no era JSON */ }
            // Una pagina de error en HTML no le sirve a nadie: solo el texto corto.
            if (/^\s*</.test(t)) return null;
            return { error: t.slice(0, 300) };
        } catch (_) {
            return null;
        }
    }

    /** fetch que devuelve { res, datos } sin tirar por status. */
    async function pedirCrudo(metodo, ruta, cuerpo) {
        const op = { method: metodo, headers: cabeceras(true), cache: 'no-store' };
        if (cuerpo !== undefined && metodo !== 'GET') op.body = JSON.stringify(cuerpo);
        const res = await fetch(origen() + ruta, op);
        const datos = await leerJson(res);
        return { res, datos };
    }

    /** fetch que tira un Error claro si el status no es 2xx. */
    async function pedirJson(metodo, ruta, cuerpo) {
        const r = await pedirCrudo(metodo, ruta, cuerpo);
        if (!r.res.ok) {
            const err = new Error(mensajeDeError(r.res.status, r.datos));
            err.status = r.res.status;
            throw err;
        }
        return r.datos;
    }

    // ─────────────────────────────── Markdown minimo ───────────────────────────────
    // Siempre: primero se escapa, despues se agregan las marcas. Asi nada de lo
    // que escribio el modelo (o venia en un viaje) llega como HTML.

    function botonViaje(n) {
        const id = Number(n);
        if (!Number.isInteger(id) || id <= 0) return esc('#' + n);
        // (el title va sin "#": asi enlazarViajes nunca lo toca)
        return '<button type="button" class="r14a-viaje" data-viaje="' + id + '" title="Abrir el viaje ' + id + '">#' + id + '</button>';
    }

    /** En HTML YA escapado: cada "#1234" (3 a 6 cifras) pasa a ser un boton que abre el viaje.
     *  No toca "&#39;" (lo que deja esc) ni cosas pegadas a letras. */
    function enlazarViajes(html) {
        return html.replace(/(^|[^&\w#/])#(\d{3,6})(?![\w])/g, function (_, antes, nro) {
            return antes + botonViaje(nro);
        });
    }

    /** Una linea: `codigo`, **negrita** y los #viajes. Recibe texto crudo. */
    function enLinea(crudo) {
        const partes = String(crudo == null ? '' : crudo).split(/(`[^`\n]+`)/g);
        return partes.map(function (p, i) {
            if (i % 2 === 1) return '<code>' + enlazarViajes(esc(p.slice(1, -1))) + '</code>';
            let h = esc(p);
            h = h.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
            h = h.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
            return enlazarViajes(h);
        }).join('');
    }

    const RX_ITEM = /^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/;
    const RX_SEPARADOR_TABLA = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

    function esFilaTabla(l) {
        return /^\s*\|.*\|\s*$/.test(l);
    }

    function celdas(l) {
        let s = String(l).trim();
        if (s.charAt(0) === '|') s = s.slice(1);
        if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
        return s.split('|').map(c => c.trim());
    }

    function tablaHtml(cab, alineacion, filas) {
        const n = cab.length;
        const estilo = (i) => alineacion[i] ? ' style="text-align:' + alineacion[i] + '"' : '';
        let h = '<div class="r14a-tabla-caja"><table class="r14a-tabla"><thead><tr>';
        for (let i = 0; i < n; i++) h += '<th' + estilo(i) + '>' + enLinea(cab[i]) + '</th>';
        h += '</tr></thead><tbody>';
        for (const f of filas) {
            h += '<tr>';
            for (let i = 0; i < n; i++) h += '<td' + estilo(i) + '>' + enLinea(f[i] == null ? '' : f[i]) + '</td>';
            h += '</tr>';
        }
        return h + '</tbody></table></div>';
    }

    /** Markdown chico: titulos, listas, tablas, bloques de codigo, negrita,
     *  codigo en linea, separadores y los #viajes. Devuelve HTML seguro. */
    function markdown(texto) {
        const lineas = String(texto == null ? '' : texto).replace(/\r\n?/g, '\n').split('\n');
        const out = [];
        let parrafo = [];
        const cerrarParrafo = () => {
            if (parrafo.length) out.push('<p>' + parrafo.map(enLinea).join('<br>') + '</p>');
            parrafo = [];
        };
        let i = 0;
        while (i < lineas.length) {
            const l = lineas[i];

            // Bloque de codigo ``` ... ``` (si todavia no cerro, es que se esta escribiendo)
            if (/^\s*```/.test(l)) {
                cerrarParrafo();
                const cod = [];
                i++;
                while (i < lineas.length && !/^\s*```/.test(lineas[i])) { cod.push(lineas[i]); i++; }
                i++;
                out.push('<pre class="r14a-pre">' + enlazarViajes(esc(cod.join('\n'))) + '</pre>');
                continue;
            }

            // Tabla: | a | b | seguida de |---|---|
            if (esFilaTabla(l) && i + 1 < lineas.length && RX_SEPARADOR_TABLA.test(lineas[i + 1])) {
                cerrarParrafo();
                const cab = celdas(l);
                const alineacion = celdas(lineas[i + 1]).map(function (c) {
                    if (/^:-+:$/.test(c)) return 'center';
                    if (/-+:$/.test(c)) return 'right';
                    return '';
                });
                i += 2;
                const filas = [];
                while (i < lineas.length && esFilaTabla(lineas[i])) { filas.push(celdas(lineas[i])); i++; }
                out.push(tablaHtml(cab, alineacion, filas));
                continue;
            }

            // Titulo: "# ", "## ", ... (con espacio: "#9434" NO es titulo)
            const tit = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
            if (tit) {
                cerrarParrafo();
                out.push('<div class="r14a-h r14a-h' + Math.min(tit[1].length, 3) + '">' + enLinea(tit[2]) + '</div>');
                i++;
                continue;
            }

            // Separador --- / ***
            if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
                cerrarParrafo();
                out.push('<hr class="r14a-hr">');
                i++;
                continue;
            }

            // Lista (con viñetas o numerada); las sangrias quedan como sub-items
            const primero = RX_ITEM.exec(l);
            if (primero) {
                cerrarParrafo();
                const ordenada = /\d/.test(primero[2]);
                const items = [];
                while (i < lineas.length) {
                    const m = RX_ITEM.exec(lineas[i]);
                    if (!m || /\d/.test(m[2]) !== ordenada) break;
                    const item = { html: enLinea(m[3]), sub: m[1].replace(/\t/g, '  ').length >= 2 };
                    items.push(item);
                    i++;
                    // Renglones que siguen al item con sangria y sin viñeta: son del mismo item
                    while (i < lineas.length && /^\s{2,}\S/.test(lineas[i]) && !RX_ITEM.test(lineas[i])) {
                        item.html += '<br>' + enLinea(lineas[i].trim());
                        i++;
                    }
                }
                const lis = items.map(it => '<li' + (it.sub ? ' class="r14a-sub"' : '') + '>' + it.html + '</li>').join('');
                if (ordenada) {
                    const desde = parseInt(primero[2], 10);
                    out.push('<ol' + (desde > 1 ? ' start="' + desde + '"' : '') + '>' + lis + '</ol>');
                } else {
                    out.push('<ul>' + lis + '</ul>');
                }
                continue;
            }

            if (!l.trim()) { cerrarParrafo(); i++; continue; }
            parrafo.push(l);
            i++;
        }
        cerrarParrafo();
        return out.join('');
    }

    // ─────────────────────────────── Estilos ───────────────────────────────
    // Con los colores y letras de la pagina (sus variables de planificacion.css):
    // asi tambien queda bien en modo oscuro. Todo lo que se mueve usa transform
    // y opacidad, dura menos de 300 ms (salvo el orbe, que es ambiente) y se
    // apaga si el sistema pide menos movimiento.

    function inyectarCss() {
        if (document.getElementById('r14a-estilos')) return;
        const css = `
.r14a{--a-pri:var(--primary,#451ebb);--a-pri2:var(--primary-container,#5d3fd3);--a-suave:var(--primary-soft,rgba(69,30,187,.08));--a-tinte:var(--primary-tint,#ede8fc);
 --a-fondo:var(--surface,#f8f9fc);--a-tarjeta:var(--surface-container-lowest,#fff);--a-gris:var(--surface-container-low,#f2f3f6);--a-gris2:var(--surface-container,#ecedf0);
 --a-texto:var(--on-surface,#191c1e);--a-texto2:var(--on-surface-variant,#43474e);--a-tenue:var(--on-surface-muted,#6b7280);--a-titulo:#1B2559;--a-rotulo:#A3AED0;
 --a-ok:var(--success,#059669);--a-ambar:var(--warning,#d97706);--a-rojo:var(--danger,#e11d48);--a-sombra:var(--whisper,0 8px 24px rgba(25,28,30,.06));
 --a-curva:cubic-bezier(.23,1,.32,1);--a-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
 box-sizing:border-box;position:relative;display:flex;flex-direction:column;height:calc(100vh - 170px);height:calc(100dvh - 170px);min-height:420px;
 background:var(--a-tarjeta);color:var(--a-texto);border-radius:var(--radius-card,1.5rem);box-shadow:var(--a-sombra);overflow:hidden;
 font-family:Inter,system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6;text-align:left}
[data-theme="dark"] .r14a{--a-titulo:var(--on-surface,#e2e5e9);--a-rotulo:var(--on-surface-variant,#8b8f96)}
.r14a.r14a-llena{height:100%;min-height:0}
.r14a *{box-sizing:border-box}
.r14a button{font-family:inherit}
/* ── Cabecera ── */
.r14a-cab{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--a-gris2)}
.r14a-cab-txt{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;line-height:1.25}
.r14a-marca{font-family:Manrope,Inter,sans-serif;font-weight:800;font-size:15px;color:var(--a-titulo);display:flex;align-items:center;gap:8px;white-space:nowrap}
.r14a-modelo{font-family:Inter,sans-serif;font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--a-pri);background:var(--a-suave);border-radius:999px;padding:2px 8px}
.r14a-titulo{font-size:12px;font-weight:600;color:var(--a-rotulo);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:opacity .18s}
.r14a-acciones{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.r14a-btn{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;line-height:1;color:var(--a-titulo);background:var(--a-gris);border:0;border-radius:999px;padding:8px 13px;cursor:pointer;white-space:nowrap;transition:background-color .16s,color .16s,transform .16s var(--a-curva)}
.r14a-btn svg{width:14px;height:14px;flex:none}
@media (hover:hover){.r14a-btn:hover:not(:disabled){background:var(--a-tinte);color:var(--a-pri)}}
.r14a-btn:active:not(:disabled){transform:scale(.97)}
.r14a-btn:disabled{opacity:.45;cursor:not-allowed}
.r14a-btn:focus-visible,.r14a-viaje:focus-visible,.r14a-item:focus-visible,.r14a-ejemplo:focus-visible,.r14a-enviar:focus-visible{outline:2px solid var(--a-pri);outline-offset:2px}
/* ── El orbe (avatar del asistente) ── */
.r14a-orbe{position:relative;flex:none;width:34px;height:34px;border-radius:50%;overflow:hidden;box-shadow:0 6px 16px rgba(69,30,187,.28);isolation:isolate}
.r14a-orbe::before{content:"";position:absolute;inset:-30%;background:conic-gradient(from 0deg,#451ebb,#7c3aed,#22d3ee,#5d3fd3,#c026d3,#451ebb);animation:r14a-gira 14s linear infinite;will-change:transform}
.r14a-orbe::after{content:"";position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 32% 28%,rgba(255,255,255,.85),rgba(255,255,255,0) 45%),radial-gradient(circle at 70% 80%,rgba(0,0,0,.18),rgba(0,0,0,0) 55%)}
.r14a-trabajando .r14a-orbe::before{animation-duration:2.2s}
.r14a-trabajando .r14a-cab .r14a-orbe{animation:r14a-respira 1.6s ease-in-out infinite}
.r14a-orbe-chico{width:28px;height:28px;box-shadow:0 4px 10px rgba(69,30,187,.22)}
.r14a-orbe-chico::before{animation-duration:9s}
.r14a-orbe-grande{width:72px;height:72px;box-shadow:0 18px 40px rgba(69,30,187,.30)}
@keyframes r14a-gira{to{transform:rotate(360deg)}}
@keyframes r14a-respira{0%,100%{transform:scale(1)}50%{transform:scale(1.07)}}
/* ── Lo gastado ── */
.r14a-gasto{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;padding:10px 18px 12px;border-bottom:1px solid var(--a-gris2)}
.r14a-stat{position:relative;background:var(--a-gris);border-radius:14px;padding:8px 12px 9px;min-width:0}
.r14a-stat-rot{display:block;font-size:10px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--a-rotulo);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.r14a-stat-val{display:block;font-family:Manrope,Inter,sans-serif;font-size:18px;font-weight:800;color:var(--a-titulo);font-variant-numeric:tabular-nums;white-space:nowrap;line-height:1.3}
.r14a-stat-sub{display:block;font-size:10.5px;color:var(--a-rotulo);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.r14a-stat-vivo{background:linear-gradient(135deg,var(--a-tinte),var(--a-gris))}
.r14a-stat-vivo .r14a-stat-val{color:var(--a-pri)}
.r14a-pop{animation:r14a-pop .32s var(--a-curva)}
@keyframes r14a-pop{0%{transform:scale(1)}35%{transform:scale(1.06)}100%{transform:scale(1)}}
.r14a-stat-val{transform-origin:left center}
.r14a-delta{position:absolute;right:10px;top:7px;font-size:11px;font-weight:800;color:var(--a-pri);background:var(--a-tarjeta);border-radius:999px;padding:1px 7px;box-shadow:0 4px 10px rgba(69,30,187,.15);pointer-events:none;animation:r14a-sube 1.15s var(--a-curva) forwards;font-variant-numeric:tabular-nums}
@keyframes r14a-sube{0%{opacity:0;transform:translateY(8px) scale(.9)}18%{opacity:1;transform:translateY(0) scale(1)}70%{opacity:1}100%{opacity:0;transform:translateY(-14px) scale(.98)}}
.r14a-gasto-off .r14a-stat-val{color:var(--a-rotulo)}
/* ── La conversacion ── */
.r14a-pantalla{flex:1;overflow-y:auto;padding:18px 20px 12px;background:var(--a-fondo);overflow-wrap:anywhere;scrollbar-width:thin;scrollbar-color:var(--a-gris2) transparent}
.r14a ::-webkit-scrollbar{width:8px;height:8px}.r14a ::-webkit-scrollbar-track{background:transparent}.r14a ::-webkit-scrollbar-thumb{background:var(--a-gris2);border-radius:8px}
.r14a-entra{animation:r14a-entra .26s var(--a-curva) both}
.r14a-fila-ia,.r14a-pantalla>.r14a-linea,.r14a-pantalla>.r14a-resp{animation:r14a-entra .26s var(--a-curva) both}
@keyframes r14a-entra{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.r14a-linea{white-space:pre-wrap;margin:2px 0}
.r14a-pantalla>.r14a-linea{margin:4px 0 4px 40px;font-size:13px}
.r14a-tenue{color:var(--a-tenue)}
.r14a-ok{color:var(--a-ok);font-weight:600}
.r14a-mal{color:var(--a-rojo);font-weight:600}
/* Lo que escribe la persona */
.r14a-yo{display:flex;justify-content:flex-end;margin:18px 0 8px}
.r14a-burbuja-yo{max-width:min(720px,82%);background:linear-gradient(135deg,var(--a-pri),var(--a-pri2));color:#fff;padding:10px 15px;border-radius:18px 18px 6px 18px;box-shadow:0 8px 20px rgba(69,30,187,.20);white-space:pre-wrap;animation:r14a-yo-entra .24s var(--a-curva) both;transform-origin:bottom right}
.r14a-burbuja-yo code{background:rgba(255,255,255,.18);color:#fff;border-radius:5px;padding:0 4px}
.r14a-burbuja-yo .r14a-viaje{color:#fff;background:rgba(255,255,255,.18)}
@keyframes r14a-yo-entra{from{opacity:0;transform:translateY(6px) scale(.97)}to{opacity:1;transform:none}}
/* Lo que contesta el asistente */
.r14a-fila-ia{display:grid;grid-template-columns:28px minmax(0,1fr);gap:12px;margin:10px 0 6px;align-items:start}
.r14a-fila-ia.r14a-sigue .r14a-orbe{visibility:hidden}
.r14a-resp{background:var(--a-tarjeta);border-radius:6px 18px 18px 18px;padding:12px 16px;box-shadow:var(--a-sombra);max-width:920px;min-width:0}
.r14a-pantalla>.r14a-resp{margin:10px 0 6px 40px}
/* Pasos (herramientas) */
.r14a-herr{display:flex;align-items:flex-start;gap:9px;margin:3px 0 3px 40px;font-size:12.5px;color:var(--a-texto2);line-height:1.45;animation:r14a-entra .22s var(--a-curva) both}
.r14a-herr .r14a-resumen{color:var(--a-tenue)}
.r14a-ico{flex:none;width:18px;height:18px;border-radius:50%;display:grid;place-items:center;margin-top:-1px}
.r14a-giro{width:14px;height:14px;border-radius:50%;border:2px solid var(--a-tinte);border-top-color:var(--a-pri);animation:r14a-gira .75s linear infinite}
.r14a-ico-ok{background:rgba(5,150,105,.12);color:var(--a-ok)}
.r14a-ico-mal{background:rgba(225,29,72,.10);color:var(--a-rojo);animation:r14a-tiembla .32s ease-out}
.r14a-ico svg{width:12px;height:12px}
.r14a-ico-ok path{stroke-dasharray:16;stroke-dashoffset:16;animation:r14a-traza .3s var(--a-curva) .05s forwards}
@keyframes r14a-traza{to{stroke-dashoffset:0}}
@keyframes r14a-tiembla{0%,100%{transform:translateX(0)}25%{transform:translateX(-2px)}75%{transform:translateX(2px)}}
.r14a-paso-txt{min-width:0}
/* Avisos y errores */
.r14a-aviso{margin:8px 0 8px 40px;background:rgba(217,119,6,.09);color:#92400E;border-radius:12px;padding:8px 12px;font-size:13px;white-space:pre-wrap;animation:r14a-entra .24s var(--a-curva) both}
[data-theme="dark"] .r14a-aviso{color:var(--a-ambar)}
.r14a-error{margin:8px 0 8px 40px;background:rgba(225,29,72,.08);color:#9F1239;border-radius:12px;padding:8px 12px;font-size:13px;white-space:pre-wrap;animation:r14a-entra .24s var(--a-curva) both,r14a-tiembla .3s ease-out .1s}
[data-theme="dark"] .r14a-error{color:var(--a-rojo)}
.r14a-separador{border-top:1px dashed var(--a-gris2);margin:12px 0 8px;padding-top:6px;color:var(--a-tenue);font-size:12px}
/* Lo que costo cada respuesta */
.r14a-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:2px 0 14px 40px;font-size:11.5px;color:var(--a-tenue);font-variant-numeric:tabular-nums;animation:r14a-entra .3s var(--a-curva) both}
.r14a-meta-plata{font-weight:800;color:var(--a-pri);background:var(--a-suave);border-radius:999px;padding:1px 8px}
/* Pensando */
.r14a-pensando{display:flex;align-items:center;gap:10px;margin:10px 0 4px;font-size:12.5px;color:var(--a-tenue);white-space:nowrap}
.r14a-pensando .r14a-orbe::before{animation-duration:1.6s}
.r14a-puntos{display:inline-flex;gap:4px}
.r14a-puntos i{width:6px;height:6px;border-radius:50%;background:var(--a-pri);opacity:.35;animation:r14a-punto 1.1s ease-in-out infinite}
.r14a-puntos i:nth-child(2){animation-delay:.15s}.r14a-puntos i:nth-child(3){animation-delay:.3s}
@keyframes r14a-punto{0%,60%,100%{transform:translateY(0);opacity:.35}30%{transform:translateY(-4px);opacity:1}}
.r14a-pensando-txt{background:linear-gradient(90deg,var(--a-tenue) 0%,var(--a-tenue) 35%,var(--a-pri) 50%,var(--a-tenue) 65%,var(--a-tenue) 100%);background-size:220% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:r14a-brillo 1.8s linear infinite}
@keyframes r14a-brillo{from{background-position:110% 0}to{background-position:-110% 0}}
/* Texto con formato */
.r14a-md p{margin:0 0 8px}.r14a-md p:last-child{margin-bottom:0}
.r14a-md strong{color:var(--a-titulo);font-weight:700}
.r14a-md code,.r14a-pide code{background:var(--a-gris);color:var(--a-pri);padding:1px 5px;border-radius:6px;font-family:var(--a-mono);font-size:.88em}
.r14a-md ul{list-style:disc;margin:0 0 8px;padding-left:22px}
.r14a-md ol{list-style:decimal;margin:0 0 8px;padding-left:26px}
.r14a-md li{margin:2px 0}
.r14a-md li.r14a-sub{margin-left:18px;list-style:circle}
.r14a-pre{background:var(--a-gris);border-radius:12px;padding:10px 12px;overflow-x:auto;white-space:pre;margin:6px 0 10px;font-family:var(--a-mono);font-size:12.5px}
.r14a-h{font-family:Manrope,Inter,sans-serif;color:var(--a-titulo);font-weight:800;margin:12px 0 4px}
.r14a-h:first-child{margin-top:0}
.r14a-h1{font-size:17px}.r14a-h2{font-size:15px}.r14a-h3{font-size:14px}
.r14a-hr{border:0;border-top:1px solid var(--a-gris2);margin:10px 0}
.r14a-tabla-caja{overflow-x:auto;margin:8px 0 10px;max-width:100%;border:1px solid var(--a-gris2);border-radius:12px}
.r14a-tabla{border-collapse:collapse;font-size:12.5px;width:100%}
.r14a-tabla th,.r14a-tabla td{padding:6px 10px;text-align:left;vertical-align:top;overflow-wrap:normal;word-break:normal;font-family:inherit;line-height:1.45;color:inherit;letter-spacing:normal;text-transform:none;font-variant-numeric:tabular-nums}
.r14a-tabla td{border-top:1px solid var(--a-gris2)}
.r14a-tabla th{color:var(--a-rotulo);background:var(--a-gris);font-weight:800;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}
.r14a-viaje{font:inherit;font-weight:700;color:var(--a-pri);background:var(--a-suave);border:0;border-radius:6px;padding:0 5px;margin:0;cursor:pointer;transition:background-color .16s}
@media (hover:hover){.r14a-viaje:hover{background:var(--a-tinte)}}
.r14a-ejemplo,.r14a-item{font:inherit;color:var(--a-pri);background:none;border:0;padding:1px 6px;margin:0;cursor:pointer;text-align:left;border-radius:8px;font-weight:600;transition:background-color .16s}
@media (hover:hover){.r14a-ejemplo:hover,.r14a-item:hover{background:var(--a-suave)}}
.r14a-item{display:flex;gap:12px;width:100%;max-width:760px;padding:8px 10px;color:var(--a-texto)}
.r14a-item .r14a-item-tit{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.r14a-item .r14a-item-fecha{color:var(--a-tenue);white-space:nowrap;font-weight:500;font-variant-numeric:tabular-nums}
.r14a-actual{color:var(--a-pri)}
/* Bienvenida */
.r14a-hola{text-align:center;padding:26px 12px 6px;animation:r14a-entra .3s var(--a-curva) both}
.r14a-hola .r14a-orbe{margin:0 auto 14px}
.r14a-hola-tit{font-family:Manrope,Inter,sans-serif;font-size:22px;font-weight:800;color:var(--a-titulo);margin:0 0 6px}
.r14a-hola-txt{color:var(--a-tenue);max-width:560px;margin:0 auto 18px;font-size:13.5px}
.r14a-hola-txt strong{color:var(--a-titulo)}
.r14a-ejemplos{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;max-width:780px;margin:0 auto 10px}
.r14a-tarjeta-ej{font:inherit;text-align:left;background:var(--a-tarjeta);border:1px solid var(--a-gris2);border-radius:16px;padding:12px 14px;cursor:pointer;color:var(--a-titulo);font-weight:600;font-size:13px;line-height:1.45;box-shadow:var(--a-sombra);transition:transform .2s var(--a-curva),border-color .2s,box-shadow .2s;animation:r14a-entra .32s var(--a-curva) both;animation-delay:calc(var(--i,0) * 55ms + 80ms)}
.r14a-tarjeta-ej small{display:block;font-weight:500;color:var(--a-tenue);font-size:11.5px;margin-top:3px}
@media (hover:hover){.r14a-tarjeta-ej:hover{transform:translateY(-2px);border-color:var(--a-tinte);box-shadow:0 12px 28px rgba(69,30,187,.12)}}
.r14a-tarjeta-ej:active{transform:scale(.98)}
.r14a-hola-pie{color:var(--a-tenue);font-size:12px;margin-top:8px}
/* Propuestas */
.r14a-prop{position:relative;background:var(--a-tarjeta);border:1px solid var(--a-gris2);border-radius:18px;box-shadow:var(--a-sombra);padding:14px 16px 14px 20px;margin:10px 0 10px 40px;max-width:1000px;overflow:hidden;animation:r14a-prop-entra .3s var(--a-curva) both}
.r14a-prop::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:linear-gradient(180deg,var(--a-pri),var(--a-pri2));transition:background .3s}
.r14a-prop.r14a-est-aplicada::before{background:var(--a-ok)}
.r14a-prop.r14a-est-descartada{opacity:.7}.r14a-prop.r14a-est-descartada::before{background:var(--a-rotulo)}
.r14a-prop.r14a-est-vencida::before{background:var(--a-ambar)}
.r14a-prop.r14a-est-fallida::before{background:var(--a-rojo)}
.r14a-prop.r14a-pulso-ok{animation:r14a-pulso-ok .7s var(--a-curva)}
@keyframes r14a-prop-entra{from{opacity:0;transform:translateY(8px) scale(.99)}to{opacity:1;transform:none}}
@keyframes r14a-pulso-ok{from{box-shadow:0 0 0 0 rgba(5,150,105,.35),var(--a-sombra)}to{box-shadow:0 0 0 14px rgba(5,150,105,0),var(--a-sombra)}}
.r14a-prop-cab{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.07em;color:var(--a-rotulo)}
.r14a-chip{border-radius:999px;padding:2px 9px;line-height:1.6}
.r14a-riesgo-bajo{color:var(--a-ok);background:rgba(5,150,105,.1)}.r14a-riesgo-medio{color:#B45309;background:rgba(217,119,6,.12)}.r14a-riesgo-alto{color:var(--a-rojo);background:rgba(225,29,72,.1)}
.r14a-estado-aplicada{color:var(--a-ok);background:rgba(5,150,105,.1)}.r14a-estado-descartada{color:var(--a-tenue);background:var(--a-gris)}.r14a-estado-vencida{color:#B45309;background:rgba(217,119,6,.12)}.r14a-estado-fallida{color:var(--a-rojo);background:rgba(225,29,72,.1)}.r14a-estado-pendiente{color:var(--a-pri);background:var(--a-suave)}
.r14a-prop-tit{font-family:Manrope,Inter,sans-serif;color:var(--a-titulo);font-weight:800;margin:8px 0 4px;font-size:15px}
.r14a-prop-res{margin:2px 0 8px;color:var(--a-texto2)}
.r14a-prop-dato{margin:3px 0;color:var(--a-tenue);font-size:13px}
.r14a-prop-dato b{color:var(--a-titulo)}
.r14a-tabla .r14a-antes{color:var(--a-tenue);text-decoration:line-through;text-decoration-color:rgba(107,114,128,.5)}
.r14a-tabla .r14a-despues{color:var(--a-ok);font-weight:700}
.r14a-tabla .r14a-flecha{color:var(--a-rotulo);text-align:center}
.r14a-prop-pie{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px}
.r14a-aplicar{background:linear-gradient(135deg,var(--a-pri),var(--a-pri2));color:#fff;box-shadow:0 8px 18px rgba(69,30,187,.22)}
@media (hover:hover){.r14a-aplicar:hover:not(:disabled){background:linear-gradient(135deg,var(--a-pri),var(--a-pri2));color:#fff;filter:brightness(1.08)}}
.r14a-confirmar{font:inherit;font-size:13px;background:var(--a-gris);border:1px solid transparent;color:var(--a-texto);border-radius:10px;padding:7px 10px;min-width:220px;outline:none;transition:border-color .16s,box-shadow .16s}
.r14a-confirmar:focus{border-color:var(--a-pri);box-shadow:0 0 0 3px var(--a-suave)}
.r14a-pide{width:100%;color:#92400E;font-size:12.5px}
[data-theme="dark"] .r14a-pide{color:var(--a-ambar)}
.r14a-resultado{margin-top:8px;white-space:pre-wrap;font-size:13px}
.r14a-resultado:empty{display:none}
/* Donde se escribe */
.r14a-entrada{padding:12px 16px 4px;background:var(--a-tarjeta);border-top:1px solid var(--a-gris2)}
.r14a-caja-texto{display:flex;align-items:flex-end;gap:8px;background:var(--a-gris);border:1px solid transparent;border-radius:20px;padding:6px 6px 6px 16px;transition:border-color .16s,box-shadow .16s,background-color .16s}
.r14a-caja-texto:focus-within{border-color:var(--a-pri);box-shadow:0 0 0 4px var(--a-suave);background:var(--a-tarjeta)}
.r14a-texto{flex:1;min-width:0;resize:none;overflow-y:hidden;background:transparent;border:0;outline:none;box-shadow:none;color:var(--a-texto);font:inherit;font-size:14px;line-height:1.5;max-height:180px;min-height:21px;padding:7px 0;margin:0;caret-color:var(--a-pri)}
.r14a-texto::placeholder{color:var(--a-rotulo)}
.r14a-enviar{position:relative;flex:none;width:38px;height:38px;border-radius:50%;border:0;cursor:pointer;color:#fff;background:linear-gradient(135deg,var(--a-pri),var(--a-pri2));box-shadow:0 6px 14px rgba(69,30,187,.28);transition:transform .16s var(--a-curva),filter .16s}
.r14a-enviar:active{transform:scale(.92)}
@media (hover:hover){.r14a-enviar:hover{filter:brightness(1.1)}}
.r14a-enviar svg{position:absolute;left:50%;top:50%;width:17px;height:17px;margin:-8.5px 0 0 -8.5px;transition:opacity .18s,transform .22s var(--a-curva),filter .18s}
.r14a-ico-det{opacity:0;transform:scale(.6);filter:blur(2px)}
.r14a-trabajando .r14a-enviar{background:linear-gradient(135deg,#1B2559,#3b4a86)}
.r14a-trabajando .r14a-ico-env{opacity:0;transform:scale(.6) translateY(-4px);filter:blur(2px)}
.r14a-trabajando .r14a-ico-det{opacity:1;transform:none;filter:none}
.r14a-pie{padding:6px 18px 10px;color:var(--a-rotulo);font-size:11px;background:var(--a-tarjeta);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.r14a-corto{display:none}
/* Soltar un Excel */
.r14a-soltar{position:absolute;inset:10px;display:none;flex-direction:column;gap:6px;align-items:center;justify-content:center;text-align:center;padding:20px;background:rgba(255,255,255,.86);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border:2px dashed var(--a-pri);border-radius:22px;color:var(--a-pri);font-weight:800;z-index:5;pointer-events:none}
[data-theme="dark"] .r14a-soltar{background:rgba(20,23,29,.86)}
.r14a-soltar svg{width:34px;height:34px;animation:r14a-flota 1.4s ease-in-out infinite}
@keyframes r14a-flota{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}
.r14a.r14a-arrastrando .r14a-soltar{display:flex;animation:r14a-entra .18s var(--a-curva) both}
/* La pagina tiene reglas globales (modo oscuro con !important, botones que se
   achican al tocar): adentro de la consola mandan estas. */
.r14a .r14a-viaje:active,.r14a .r14a-ejemplo:active,.r14a .r14a-item:active{transform:none}
.r14a textarea.r14a-texto,.r14a textarea.r14a-texto:focus,.r14a textarea.r14a-texto:focus-visible{background:transparent!important;color:var(--a-texto)!important;border-color:transparent!important;box-shadow:none!important;outline:none!important}
.r14a textarea.r14a-texto::placeholder{color:var(--a-rotulo)!important}
.r14a .r14a-prop input.r14a-confirmar[type="text"]{background:var(--a-gris)!important;color:var(--a-texto)!important;border-color:transparent!important}
.r14a .r14a-prop input.r14a-confirmar[type="text"]:focus{border-color:var(--a-pri)!important;box-shadow:0 0 0 3px var(--a-suave)!important}
.r14a .r14a-tabla thead tr,.r14a .r14a-tabla thead tr th{background:var(--a-gris)!important;color:var(--a-rotulo)!important}
.r14a .r14a-tabla tbody tr,.r14a .r14a-tabla tbody tr:nth-child(even),.r14a .r14a-tabla tbody tr:hover{background:transparent!important;color:inherit!important}
@media (max-width:760px){.r14a-ejemplos{grid-template-columns:1fr}.r14a-gasto{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:640px){
 .r14a{font-size:13.5px;border-radius:16px;height:calc(100vh - 130px);height:calc(100dvh - 130px);min-height:360px}
 .r14a-cab{padding:10px 12px;gap:8px}
 .r14a-gasto{padding:8px 12px 10px;gap:6px}
 .r14a-stat{padding:6px 10px}
 .r14a-stat-val{font-size:15px}
 .r14a-pantalla{padding:12px 12px 8px}
 .r14a-pie{display:none}
 .r14a-titulo,.r14a-modelo{display:none}
 .r14a-largo{display:none}
 .r14a-corto{display:inline}
 .r14a-btn{padding:7px 10px}
 .r14a-confirmar{min-width:0;width:100%}
 .r14a-fila-ia{grid-template-columns:0 minmax(0,1fr);gap:0}
 .r14a-fila-ia .r14a-orbe{display:none}
 .r14a-herr,.r14a-aviso,.r14a-error,.r14a-meta,.r14a-prop,.r14a-pantalla>.r14a-linea,.r14a-pantalla>.r14a-resp{margin-left:0}
 .r14a-burbuja-yo{max-width:92%}
}
@media (prefers-reduced-motion:reduce){
 .r14a *,.r14a *::before,.r14a *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
 .r14a-ico-ok path{stroke-dashoffset:0}
}`;
        const st = document.createElement('style');
        st.id = 'r14a-estilos';
        st.textContent = css;
        document.head.appendChild(st);
    }

    // ─────────────────────────────── Iconos ───────────────────────────────
    // Trazos simples (estilo Lucide, el mismo de la pagina), en linea.
    const ICONO = {
        nueva: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
        anteriores: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
        excel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 13l6 5M15 13l-6 5"/></svg>',
        ayuda: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01"/></svg>',
        enviar: '<svg class="r14a-ico-env" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
        detener: '<svg class="r14a-ico-det" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.5"/></svg>',
        ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
        mal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>',
        subir: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>',
    };

    function orbe(clase) {
        return '<span class="r14a-orbe' + (clase ? ' ' + clase : '') + '" aria-hidden="true"></span>';
    }

    // ─────────────────────────────── Lo gastado (dolares) ───────────────────────────────

    function menosMovimiento() {
        try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) { return false; }
    }

    /** Decimales segun el tamanio: US$ 12,40 · US$ 0,042 · US$ 0,0035 */
    function decimalesUsd(n) {
        const a = Math.abs(Number(n) || 0);
        if (a === 0) return 2;
        if (a >= 100) return 0;
        if (a >= 0.1) return 2;
        if (a >= 0.01) return 3;
        return 4;
    }

    function usd(n, decimales) {
        const x = Number(n) || 0;
        const d = decimales == null ? decimalesUsd(x) : decimales;
        return 'US$ ' + x.toLocaleString('es-AR', { minimumFractionDigits: d, maximumFractionDigits: d });
    }

    /** Lleva un numero de donde esta a `hasta`, contando (650 ms, frena al final). */
    function animarPlata(el, hasta) {
        if (!el) return;
        const desde = Number(el.getAttribute('data-valor')) || 0;
        const fin = Number(hasta) || 0;
        el.setAttribute('data-valor', String(fin));
        const d = decimalesUsd(Math.max(Math.abs(desde), Math.abs(fin)));
        if (el.__r14aCuadro) cancelAnimationFrame(el.__r14aCuadro);
        if (menosMovimiento() || document.hidden || Math.abs(fin - desde) < 1e-9) { el.textContent = usd(fin, decimalesUsd(fin)); return; }
        const t0 = performance.now();
        const dur = 650;
        const paso = function (t) {
            const k = Math.min(1, (t - t0) / dur);
            const e = 1 - Math.pow(1 - k, 3);
            el.textContent = usd(desde + (fin - desde) * e, d);
            if (k < 1) el.__r14aCuadro = requestAnimationFrame(paso);
            else { el.textContent = usd(fin, decimalesUsd(fin)); el.__r14aCuadro = null; }
        };
        el.__r14aCuadro = requestAnimationFrame(paso);
        if (fin > desde) latido(el);
    }

    /** Un pulso chico para que se note que el numero cambio. */
    function latido(el) {
        if (!el || menosMovimiento()) return;
        el.classList.remove('r14a-pop');
        void el.offsetWidth;   // reinicia la animacion
        el.classList.add('r14a-pop');
    }

    /** "+US$ 0,012" que sube y se desvanece sobre la tarjeta de la consulta. */
    function deltaFlotante(monto) {
        if (!ui.statConsulta || !(monto > 0) || menosMovimiento()) return;
        const viejo = ui.statConsulta.querySelector('.r14a-delta');
        if (viejo) viejo.remove();
        const el = document.createElement('span');
        el.className = 'r14a-delta';
        el.textContent = '+' + usd(monto);
        ui.statConsulta.appendChild(el);
        const sacar = function () { if (el.parentNode) el.parentNode.removeChild(el); };
        el.addEventListener('animationend', sacar);
        setTimeout(sacar, 1600);
    }

    function pintarGasto() {
        const g = est.gasto;
        if (!ui.gasto) return;
        ui.gasto.classList.toggle('r14a-gasto-off', !g);
        if (!g) return;
        animarPlata(ui.valConsulta, est.costoTurno);
        animarPlata(ui.valConversacion, g.conversacion || 0);
        animarPlata(ui.valHoy, g.hoyVos || 0);
        animarPlata(ui.valMes, g.mesTodos || 0);
        if (ui.subHoy) ui.subHoy.textContent = 'todos: ' + usd(g.hoyTodos || 0);
        if (ui.subMes) ui.subMes.textContent = 'vos: ' + usd(g.mesVos || 0);
    }

    /** Lo gastado segun el servidor (es lo que vale: suma lo de todas las pestanias). */
    async function cargarGasto() {
        try {
            const d = await pedirJson('GET', API + '/gasto' + (est.sesionId ? '?sesionId=' + encodeURIComponent(est.sesionId) : ''));
            est.gasto = {
                hoyVos: Number(d.hoyVos) || 0, mesVos: Number(d.mesVos) || 0,
                hoyTodos: Number(d.hoyTodos) || 0, mesTodos: Number(d.mesTodos) || 0,
                conversacion: est.sesionId ? (Number(d.conversacion) || 0) : 0,
            };
        } catch (_) {
            if (!est.gasto) est.gasto = null;   // servidor viejo o sin red: se deja como estaba
        }
        pintarGasto();
    }

    /** Llega mientras trabaja: lo que va costando el turno. Se suma en vivo y,
     *  al terminar, se confirma con lo que dice el servidor. */
    function costoEnVivo(e) {
        const total = Number(e.usd) || 0;
        const delta = Math.max(0, total - est.costoTurno);
        est.costoTurno = total;
        if (est.gasto) {
            est.gasto.conversacion = (est.gasto.conversacion || 0) + delta;
            est.gasto.hoyVos += delta; est.gasto.hoyTodos += delta;
            est.gasto.mesVos += delta; est.gasto.mesTodos += delta;
        }
        if (e.modelo) ponerModelo(e.modelo);
        pintarGasto();
        deltaFlotante(delta);
    }

    /** "Opus 5.5" a partir de "claude-opus-5-5". */
    function nombreModelo(m) {
        const x = /claude-([a-z]+)-(\d+)(?:-(\d+))?/i.exec(String(m || ''));
        if (!x) return '';
        return x[1].charAt(0).toUpperCase() + x[1].slice(1) + ' ' + x[2] + (x[3] && x[3].length <= 2 ? '.' + x[3] : '');
    }

    function ponerModelo(m) {
        if (!ui.modelo) return;
        const n = nombreModelo(m);
        ui.modelo.textContent = n;
        ui.modelo.hidden = !n;
    }

    // ─────────────────────────────── Armado de la consola ───────────────────────────────

    function montar(root) {
        root.innerHTML = '';
        const caja = document.createElement('div');
        caja.className = 'r14a';
        // Si la pagina ya le dio un alto a #asistente-root, la consola lo llena;
        // si no, usa su propio alto (casi toda la pantalla).
        if (root.style.height || root.clientHeight > 0) caja.classList.add('r14a-llena');
        const stat = function (clave, rotulo, extra) {
            return '<div class="r14a-stat' + (extra || '') + '" data-r14a-stat="' + clave + '">' +
                '<span class="r14a-stat-rot">' + rotulo + '</span>' +
                '<span class="r14a-stat-val" data-r14a-val="' + clave + '" data-valor="0">' + usd(0) + '</span>' +
                '<span class="r14a-stat-sub" data-r14a-sub="' + clave + '"></span>' +
            '</div>';
        };
        caja.innerHTML =
            '<div class="r14a-cab">' +
                orbe() +
                '<div class="r14a-cab-txt">' +
                    '<span class="r14a-marca">Asistente IA <span class="r14a-modelo" data-r14a="modelo" hidden></span></span>' +
                    '<span class="r14a-titulo" data-r14a="titulo">Conversación nueva</span>' +
                '</div>' +
                '<div class="r14a-acciones">' +
                    '<button type="button" class="r14a-btn" data-r14a-accion="nueva" title="Empezar una conversación nueva">' + ICONO.nueva + '<span class="r14a-largo">Nueva</span></button>' +
                    '<button type="button" class="r14a-btn" data-r14a-accion="sesiones" title="Ver tus conversaciones anteriores">' + ICONO.anteriores + '<span class="r14a-largo">Anteriores</span></button>' +
                    '<button type="button" class="r14a-btn" data-r14a-accion="excel" title="Subir un Excel para comparar">' + ICONO.excel + '<span class="r14a-largo">Excel</span></button>' +
                    '<button type="button" class="r14a-btn" data-r14a-accion="ayuda" title="Ver qué le podés pedir" aria-label="Ayuda">' + ICONO.ayuda + '</button>' +
                '</div>' +
            '</div>' +
            '<div class="r14a-gasto" data-r14a="gasto" aria-label="Lo que se gastó en la IA, en dólares">' +
                stat('consulta', 'Esta consulta', ' r14a-stat-vivo') +
                stat('conversacion', 'Esta conversación') +
                stat('hoy', 'Hoy (vos)') +
                stat('mes', 'Este mes (todos)') +
            '</div>' +
            '<div class="r14a-pantalla" data-r14a="pantalla" role="log" aria-label="Conversación con el asistente"></div>' +
            '<div class="r14a-entrada">' +
                '<div class="r14a-caja-texto">' +
                    '<textarea class="r14a-texto" data-r14a="texto" rows="1" spellcheck="false" autocomplete="off" aria-label="Escribí tu pedido" placeholder="Preguntale algo sobre los viajes… (o /ayuda)"></textarea>' +
                    '<button type="button" class="r14a-enviar" data-r14a-accion="enviar" data-r14a="boton" aria-label="Enviar" title="Enviar (Enter)">' + ICONO.enviar + ICONO.detener + '</button>' +
                '</div>' +
            '</div>' +
            '<div class="r14a-pie">Enter manda · Shift+Enter renglón nuevo · ↑ ↓ pedidos anteriores · Esc detiene · los montos son en dólares, a precio de lista de la IA</div>' +
            '<input type="file" data-r14a="archivo" accept=".xlsx,.xls,.csv" hidden>' +
            '<div class="r14a-soltar">' + ICONO.subir + '<span>Soltá el Excel acá para compararlo con el sistema</span></div>';
        root.appendChild(caja);

        ui.root = root;
        ui.caja = caja;
        ui.titulo = caja.querySelector('[data-r14a="titulo"]');
        ui.modelo = caja.querySelector('[data-r14a="modelo"]');
        ui.pantalla = caja.querySelector('[data-r14a="pantalla"]');
        ui.texto = caja.querySelector('[data-r14a="texto"]');
        ui.boton = caja.querySelector('[data-r14a="boton"]');
        ui.archivo = caja.querySelector('[data-r14a="archivo"]');
        ui.gasto = caja.querySelector('[data-r14a="gasto"]');
        ui.statConsulta = caja.querySelector('[data-r14a-stat="consulta"]');
        ui.valConsulta = caja.querySelector('[data-r14a-val="consulta"]');
        ui.valConversacion = caja.querySelector('[data-r14a-val="conversacion"]');
        ui.valHoy = caja.querySelector('[data-r14a-val="hoy"]');
        ui.valMes = caja.querySelector('[data-r14a-val="mes"]');
        ui.subHoy = caja.querySelector('[data-r14a-sub="hoy"]');
        ui.subMes = caja.querySelector('[data-r14a-sub="mes"]');
        const subConsulta = caja.querySelector('[data-r14a-sub="consulta"]');
        if (subConsulta) subConsulta.textContent = 'en vivo';
        const subConv = caja.querySelector('[data-r14a-sub="conversacion"]');
        if (subConv) subConv.textContent = 'desde que empezó';

        ui.pensando = document.createElement('div');
        ui.pensando.className = 'r14a-pensando';
        ui.pensando.innerHTML = orbe('r14a-orbe-chico') + '<span class="r14a-puntos" aria-hidden="true"><i></i><i></i><i></i></span><span class="r14a-pensando-txt" data-r14a="pensando"></span>';
        ui.pensandoTexto = ui.pensando.querySelector('[data-r14a="pensando"]');

        caja.addEventListener('click', alClick);
        caja.addEventListener('input', alEscribirEnTarjeta);
        caja.addEventListener('keydown', alTeclaEnTarjeta);
        ui.texto.addEventListener('keydown', alTecla);
        ui.texto.addEventListener('input', ajustarAlto);
        ui.archivo.addEventListener('change', function () {
            const f = ui.archivo.files && ui.archivo.files[0];
            ui.archivo.value = '';
            if (f) flujoExcel(f);
        });

        // Arrastrar y soltar un Excel
        caja.addEventListener('dragenter', function (e) {
            if (!traeArchivos(e)) return;
            e.preventDefault();
            est.arrastres++;
            caja.classList.add('r14a-arrastrando');
        });
        caja.addEventListener('dragover', function (e) {
            if (!traeArchivos(e)) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });
        caja.addEventListener('dragleave', function (e) {
            if (!traeArchivos(e)) return;
            est.arrastres = Math.max(0, est.arrastres - 1);
            if (!est.arrastres) caja.classList.remove('r14a-arrastrando');
        });
        caja.addEventListener('drop', function (e) {
            if (!traeArchivos(e)) return;
            e.preventDefault();
            est.arrastres = 0;
            caja.classList.remove('r14a-arrastrando');
            const f = e.dataTransfer.files && e.dataTransfer.files[0];
            if (f) flujoExcel(f);
        });

        est.historial = leerHistorial();
        est.montado = true;
        pintarGasto();
    }

    function traeArchivos(e) {
        const tipos = e.dataTransfer && e.dataTransfer.types;
        if (!tipos) return false;
        for (let i = 0; i < tipos.length; i++) if (tipos[i] === 'Files') return true;
        return false;
    }

    function ajustarAlto() {
        const t = ui.texto;
        t.style.height = 'auto';
        t.style.height = Math.min(t.scrollHeight, 180) + 'px';
        t.style.overflowY = t.scrollHeight > 180 ? 'auto' : 'hidden';
    }

    // ─────────────────────────────── Pintar en la pantalla ───────────────────────────────

    function pegadoAbajo() {
        const p = ui.pantalla;
        return p.scrollHeight - p.scrollTop - p.clientHeight < 60;
    }

    function bajar() {
        ui.pantalla.scrollTop = ui.pantalla.scrollHeight;
    }

    /** Agrega un elemento al final (antes del "pensando…" si esta). */
    function agregar(el) {
        const abajo = pegadoAbajo();
        const ref = ui.pensando.parentNode === ui.pantalla ? ui.pensando : null;
        ui.pantalla.insertBefore(el, ref);
        if (abajo) bajar();
        return el;
    }

    /** Una linea de texto plano. clase: tenue | aviso | ok | mal | linea */
    function linea(clase, texto) {
        const el = document.createElement('div');
        el.className = clase === 'aviso' ? 'r14a-aviso' : ('r14a-linea' + (clase && clase !== 'linea' ? ' r14a-' + clase : ''));
        el.textContent = texto;
        return agregar(el);
    }

    /** Una linea con HTML ya armado (solo con texto escapado adentro). */
    function lineaHtml(clase, html) {
        const el = document.createElement('div');
        el.className = clase;
        el.innerHTML = html;
        return agregar(el);
    }

    function lineaError(texto) {
        const el = document.createElement('div');
        el.className = 'r14a-error';
        el.textContent = texto;
        return agregar(el);
    }

    function lineaYo(texto) {
        cerrarBloque();
        return lineaHtml('r14a-yo', '<div class="r14a-burbuja-yo">' + enLinea(texto).replace(/\n/g, '<br>') + '</div>');
    }

    /** Una respuesta del asistente: el orbe a la izquierda y la tarjeta con el
     *  texto. En un mismo turno el orbe va solo en la primera. Devuelve
     *  { fila, cuerpo }: el texto se escribe en `cuerpo`. */
    function filaIa() {
        const fila = document.createElement('div');
        fila.className = 'r14a-fila-ia' + (est.trabajando && est.avatarPuesto ? ' r14a-sigue' : '');
        if (est.trabajando) est.avatarPuesto = true;
        fila.innerHTML = orbe('r14a-orbe-chico');
        const cuerpo = document.createElement('div');
        cuerpo.className = 'r14a-resp r14a-md';
        fila.appendChild(cuerpo);
        return { fila: fila, cuerpo: cuerpo };
    }

    function bloqueRespuesta(texto) {
        const f = filaIa();
        f.cuerpo.innerHTML = markdown(texto);
        return agregar(f.fila);
    }

    function limpiarPantalla() {
        cerrarBloque();
        ui.pantalla.innerHTML = '';
        est.herramientas.clear();
        est.tarjetas.clear();
        if (est.trabajando) ui.pantalla.appendChild(ui.pensando);
    }

    // Texto del asistente que llega de a pedacitos: se junta y se vuelve a
    // pintar el bloque entero (una vez por cuadro, no por cada pedacito).
    function agregarTexto(delta) {
        if (!delta) return;
        if (!est.bloque) {
            if (!String(delta).trim()) return;   // renglones sueltos entre vueltas
            const f = filaIa();
            agregar(f.fila);
            est.bloque = { el: f.cuerpo, fila: f.fila, texto: '', pendiente: false };
        }
        est.bloque.texto += delta;
        est.etiquetaPensando = '';
        actualizarPensando();
        programarPintado(est.bloque);
    }

    /** Saca las ultimas `letras` del bloque que se esta escribiendo (el intento
     *  que llego cortado). Si no queda nada, saca el bloque entero. */
    function quitarTexto(letras) {
        const b = est.bloque;
        if (!b || letras <= 0) return;
        b.texto = b.texto.slice(0, Math.max(0, b.texto.length - letras));
        if (!b.texto.trim()) {
            est.bloque = null;
            b.pendiente = false;
            const sacar = b.fila || b.el;
            if (sacar && sacar.parentNode) sacar.parentNode.removeChild(sacar);
            return;
        }
        programarPintado(b);
    }

    function programarPintado(b) {
        if (b.pendiente) return;
        b.pendiente = true;
        const pintar = function () {
            if (!b.pendiente) return;
            b.pendiente = false;
            const abajo = pegadoAbajo();
            b.el.innerHTML = markdown(b.texto.replace(/^\n+/, ''));
            if (abajo) bajar();
        };
        if (document.hidden) setTimeout(pintar, 120);
        else requestAnimationFrame(pintar);
    }

    function cerrarBloque() {
        const b = est.bloque;
        if (!b) return;
        est.bloque = null;
        b.pendiente = false;
        const abajo = pegadoAbajo();
        b.el.innerHTML = markdown(b.texto.replace(/^\n+/, ''));
        if (abajo) bajar();
    }

    // Un paso: "Leyendo el viaje #9434…" con un circulo que gira; al terminar,
    // un tilde que se dibuja (o una cruz) y el resumen.
    function lineaHerramienta(id, etiqueta) {
        const el = document.createElement('div');
        el.className = 'r14a-herr';
        el.innerHTML = '<span class="r14a-ico" data-r14a="ico"><span class="r14a-giro" data-r14a="puntos" aria-label="trabajando"></span></span>' +
            '<span class="r14a-paso-txt">' + enlazarViajes(esc(etiqueta)) + '<span data-r14a="fin"></span></span>';
        if (id) est.herramientas.set(id, el);
        return agregar(el);
    }

    function marcarLinea(el, ok, resumen) {
        if (!el) return;
        const puntos = el.querySelector('[data-r14a="puntos"]');
        if (puntos) puntos.remove();
        const ico = el.querySelector('[data-r14a="ico"]');
        if (ico) {
            ico.className = 'r14a-ico ' + (ok ? 'r14a-ico-ok' : 'r14a-ico-mal');
            ico.innerHTML = ok ? ICONO.ok : ICONO.mal;
        }
        const fin = el.querySelector('[data-r14a="fin"]');
        if (!fin) return;
        const r = String(resumen || '').trim();
        const mostrar = r && !(ok && /^listo\.?$/i.test(r));
        fin.innerHTML = mostrar ? ' <span class="r14a-resumen">· ' + enlazarViajes(esc(r)) + '</span>' : '';
    }

    // "pensando…" discreto al final mientras se trabaja
    function actualizarPensando() {
        if (!est.trabajando) return;
        let t = est.etiquetaPensando || '';
        const seg = Math.floor((Date.now() - est.inicioTurno) / 1000);
        if (t && seg >= 5) t += ' ' + seg + ' s';
        ui.pensandoTexto.textContent = t;
    }

    function ponerPensando(etiqueta) {
        est.etiquetaPensando = etiqueta;
        actualizarPensando();
    }

    // ─────────────────────────────── Propuestas ───────────────────────────────

    const NOMBRE_ESTADO = {
        pendiente: 'esperando que la apliques',
        aplicada: 'aplicada',
        descartada: 'descartada',
        vencida: 'vencida',
        fallida: 'falló',
    };

    function pareceMonto(campo) {
        return /valor|tarifa|monto|precio|plata|importe|pago|costo|total|\$/i.test(String(campo || ''));
    }

    /** Un valor de "antes" o "despues" en texto: listas y objetos con espacios
     *  ("hora: 08:10, parada: CPII 6") para que se puedan leer y cortar. */
    function valorTexto(v, campo, nivel) {
        if (v === null || v === undefined || v === '') return '—';
        if (typeof v === 'boolean') return v ? 'sí' : 'no';
        if (typeof v === 'number') return pareceMonto(campo) ? '$' + Math.round(v).toLocaleString('es-AR') : String(v);
        if (typeof v === 'string') return v;
        if ((nivel || 0) > 1) {
            try { return JSON.stringify(v); } catch (_) { return String(v); }
        }
        if (Array.isArray(v)) return v.map(x => valorTexto(x, campo, (nivel || 0) + 1)).join(', ');
        if (typeof v === 'object') {
            return Object.keys(v).map(k => k + ': ' + valorTexto(v[k], k, (nivel || 0) + 1)).join(', ');
        }
        return String(v);
    }

    function valorHtml(v, campo) {
        if (v === null || v === undefined || v === '') return '<span class="r14a-tenue">—</span>';
        let s = valorTexto(v, campo, 0);
        if (s.length > 300) s = s.slice(0, 297) + '…';
        return enlazarViajes(esc(s));
    }

    function htmlCambios(cambios) {
        if (!Array.isArray(cambios) || !cambios.length) return '';
        const MAX = 150;
        const conParada = cambios.some(c => c && c.parada);
        const conViaje = cambios.some(c => c && c.viaje);
        let h = '<div class="r14a-tabla-caja"><table class="r14a-tabla"><thead><tr>' +
            (conViaje ? '<th>Viaje</th>' : '') + (conParada ? '<th>Parada</th>' : '') +
            '<th>Qué</th><th>Antes</th><th></th><th>Después</th></tr></thead><tbody>';
        cambios.slice(0, MAX).forEach(function (c) {
            if (!c) return;
            h += '<tr>' +
                (conViaje ? '<td>' + (c.viaje ? botonViaje(c.viaje) : '') + '</td>' : '') +
                (conParada ? '<td>' + esc(c.parada || '') + '</td>' : '') +
                '<td>' + esc(c.campo || '') + '</td>' +
                '<td class="r14a-antes">' + valorHtml(c.antes, c.campo) + '</td>' +
                '<td class="r14a-flecha">→</td>' +
                '<td class="r14a-despues">' + valorHtml(c.despues, c.campo) + '</td>' +
                '</tr>';
        });
        h += '</tbody></table></div>';
        if (cambios.length > MAX) h += '<div class="r14a-prop-dato">… y ' + (cambios.length - MAX) + ' cambios más.</div>';
        return h;
    }

    function htmlPropuesta(p) {
        const estado = NOMBRE_ESTADO[p.estado] ? p.estado : 'pendiente';
        const riesgo = ['bajo', 'medio', 'alto'].indexOf(p.riesgo) >= 0 ? p.riesgo : 'medio';
        let h = '<div class="r14a-prop-cab">' +
            '<span>Propuesta</span>' +
            '<span class="r14a-chip r14a-riesgo-' + riesgo + '">riesgo ' + riesgo + '</span>' +
            '<span class="r14a-chip r14a-estado-' + estado + '">' + esc(NOMBRE_ESTADO[estado]) + '</span>' +
            (estado === 'pendiente' && p.venceEn ? '<span>vence ' + esc(fechaHora(p.venceEn)) + '</span>' : '') +
            '</div>';
        h += '<div class="r14a-prop-tit">' + enLinea(p.titulo || 'Cambio propuesto') + '</div>';
        if (p.resumen) h += '<div class="r14a-prop-res r14a-md">' + markdown(p.resumen) + '</div>';

        const viajes = Array.isArray(p.viajes) ? p.viajes : [];
        if (viajes.length) {
            h += '<div class="r14a-prop-dato">' + (viajes.length === 1 ? 'Viaje: ' : 'Viajes (' + viajes.length + '): ') +
                viajes.slice(0, 40).map(botonViaje).join(' ') + (viajes.length > 40 ? ' …' : '') + '</div>';
        }
        h += htmlCambios(p.cambios);
        if (p.efectoPlata !== null && p.efectoPlata !== undefined && p.efectoPlata !== '') {
            const n = Number(p.efectoPlata) || 0;
            const txt = n > 0 ? 'se paga $' + miles(n) + ' más'
                : n < 0 ? 'se paga $' + miles(n) + ' menos'
                    : 'no cambia lo que se paga';
            h += '<div class="r14a-prop-dato">Efecto en la plata: <b>' + esc(txt) + '</b></div>';
        }

        if (estado === 'pendiente') {
            h += '<div class="r14a-prop-pie">';
            if (p.requiereTexto) {
                h += '<div class="r14a-pide">Para aplicar escribí: <code>' + esc(p.requiereTexto) + '</code> (mayúsculas o minúsculas da igual)</div>' +
                    '<input type="text" class="r14a-confirmar" data-r14a-confirmar="' + esc(p.id) + '" autocomplete="off" spellcheck="false" placeholder="' + esc(p.requiereTexto) + '">';
            }
            h += '<button type="button" class="r14a-btn r14a-aplicar" data-r14a-accion="aplicar" data-r14a-prop="' + esc(p.id) + '"' + (p.requiereTexto ? ' disabled' : '') + '>Aplicar</button>' +
                '<button type="button" class="r14a-btn" data-r14a-accion="descartar" data-r14a-prop="' + esc(p.id) + '">Descartar</button>' +
                '</div>';
        }
        h += '<div class="r14a-resultado" data-r14a="resultado">' + htmlResultado(p) + '</div>';
        return h;
    }

    function htmlResultado(p) {
        // Las propuestas viejas traen al final una copia en JSON de los viajes borrados: no se muestra.
        const r = p.resultado ? String(p.resultado).split('---- copia para restaurar')[0].trim() : '';
        if (p.estado === 'aplicada') return '<span class="r14a-ok">✓ ' + (r ? enlazarViajes(esc(r)) : 'Aplicada.') + '</span>';
        if (p.estado === 'fallida') return '<span class="r14a-mal">✗ ' + (r ? enlazarViajes(esc(r)) : 'No se pudo aplicar.') + '</span>';
        if (p.estado === 'vencida') return '<span class="r14a-tenue">' + (r ? esc(r) : 'Se venció sin aplicar. Si todavía hace falta, pedímela de nuevo y la armo con los datos de ahora.') + '</span>';
        if (p.estado === 'descartada') return '<span class="r14a-tenue">' + (r ? esc(r) : 'Descartada: no se cambió nada.') + '</span>';
        return r ? '<span class="r14a-tenue">' + esc(r) + '</span>' : '';
    }

    function pintarPropuesta(p) {
        if (!p || !p.id) return null;
        const ya = est.tarjetas.get(String(p.id));
        const el = ya ? ya.el : document.createElement('div');
        const estado = NOMBRE_ESTADO[p.estado] ? p.estado : 'pendiente';
        const recienAplicada = !!ya && ya.p && ya.p.estado !== 'aplicada' && estado === 'aplicada';
        el.className = 'r14a-prop r14a-est-' + estado + (recienAplicada ? ' r14a-pulso-ok' : '');
        el.innerHTML = htmlPropuesta(p);
        est.tarjetas.set(String(p.id), { el: el, p: p });
        if (!ya) {
            cerrarBloque();
            agregar(el);
        }
        return el;
    }

    function mensajeEnTarjeta(t, clase, texto) {
        const r = t.el.querySelector('[data-r14a="resultado"]');
        if (r) r.innerHTML = '<span class="r14a-' + clase + '">' + esc(texto) + '</span>';
    }

    function botonesTarjeta(t, habilitar) {
        t.el.querySelectorAll('[data-r14a-accion="aplicar"],[data-r14a-accion="descartar"],[data-r14a-confirmar]').forEach(function (b) {
            b.disabled = !habilitar;
        });
        if (habilitar) revisarConfirmacion(t);
    }

    function revisarConfirmacion(t) {
        if (!t.p.requiereTexto) return;
        const inp = t.el.querySelector('[data-r14a-confirmar]');
        const btn = t.el.querySelector('[data-r14a-accion="aplicar"]');
        if (inp && btn) btn.disabled = !igualConfirmacion(inp.value, t.p.requiereTexto);
    }

    /** Lo que devuelve aplicar/descartar puede venir como { propuesta } o la propuesta sola. */
    function propuestaDe(datos) {
        if (!datos || typeof datos !== 'object') return null;
        if (datos.propuesta && typeof datos.propuesta === 'object') return datos.propuesta;
        if (datos.id && datos.estado) return datos;
        return null;
    }

    async function aplicar(id) {
        const t = est.tarjetas.get(String(id));
        if (!t || t.ocupada) return;
        const p = t.p;
        let confirmacion = null;
        if (p.requiereTexto) {
            const inp = t.el.querySelector('[data-r14a-confirmar]');
            confirmacion = inp ? inp.value.trim() : '';
            if (!igualConfirmacion(confirmacion, p.requiereTexto)) {
                mensajeEnTarjeta(t, 'mal', 'Escribí: ' + p.requiereTexto);
                return;
            }
        }
        t.ocupada = true;
        botonesTarjeta(t, false);
        mensajeEnTarjeta(t, 'tenue', 'Aplicando…');
        try {
            const r = await pedirCrudo('POST', API + '/propuestas/' + encodeURIComponent(id) + '/aplicar', { confirmacion: confirmacion });
            const d = r.datos;
            const nueva = propuestaDe(d);
            const exito = r.res.ok && !(d && d.ok === false);
            const mensaje = (d && (d.mensaje || d.error)) || (exito ? '' : mensajeDeError(r.res.status, d));
            if (nueva) {
                const junta = Object.assign({}, p, nueva);
                if (mensaje && !junta.resultado) junta.resultado = mensaje;
                pintarPropuesta(junta);
                if (junta.estado === 'pendiente') {
                    // Sigue pendiente (p. ej. faltaba confirmar): se puede volver a intentar
                    const t2 = est.tarjetas.get(String(id));
                    if (t2 && mensaje) mensajeEnTarjeta(t2, exito ? 'tenue' : 'mal', mensaje);
                }
            } else if (exito) {
                pintarPropuesta(Object.assign({}, p, { estado: 'aplicada', resultado: mensaje || p.resultado || 'Aplicada.' }));
            } else {
                t.ocupada = false;
                botonesTarjeta(t, true);
                mensajeEnTarjeta(t, 'mal', mensaje || 'No se pudo aplicar.');
                lineaError('No se aplicó «' + (p.titulo || 'la propuesta') + '»: ' + (mensaje || 'no se pudo aplicar.'));
                return;
            }
            const final = est.tarjetas.get(String(id));
            const estadoFinal = final ? final.p.estado : '';
            if (estadoFinal === 'aplicada') {
                // El mensaje del servidor ya dice 'Listo: se aplicó "..."' con los avisos
                linea('ok', '✓ ' + (mensaje || ('Aplicado: ' + (p.titulo || 'la propuesta'))));
                refrescarPlanilla();
            } else if (estadoFinal === 'vencida') {
                linea('aviso', 'La propuesta «' + (p.titulo || '') + '» se venció o los viajes cambiaron. Pedímela de nuevo y la armo con los datos de ahora.');
            } else if (estadoFinal === 'fallida') {
                lineaError('No se pudo aplicar «' + (p.titulo || 'la propuesta') + '»' + (mensaje ? ': ' + mensaje : '.'));
            }
        } catch (e) {
            t.ocupada = false;
            botonesTarjeta(t, true);
            mensajeEnTarjeta(t, 'mal', textoDeError(e));
        }
    }

    async function descartar(id) {
        const t = est.tarjetas.get(String(id));
        if (!t || t.ocupada) return;
        t.ocupada = true;
        botonesTarjeta(t, false);
        mensajeEnTarjeta(t, 'tenue', 'Descartando…');
        try {
            const r = await pedirCrudo('POST', API + '/propuestas/' + encodeURIComponent(id) + '/descartar', {});
            const nueva = propuestaDe(r.datos);
            if (nueva) {
                pintarPropuesta(Object.assign({}, t.p, nueva));
                // No se pudo (p. ej. ya estaba aplicada): se dice por que
                const t2 = est.tarjetas.get(String(id));
                if (t2 && r.datos && r.datos.ok === false && r.datos.mensaje) mensajeEnTarjeta(t2, 'mal', r.datos.mensaje);
            } else if (r.res.ok && !(r.datos && r.datos.ok === false)) {
                pintarPropuesta(Object.assign({}, t.p, { estado: 'descartada' }));
            } else {
                t.ocupada = false;
                botonesTarjeta(t, true);
                mensajeEnTarjeta(t, 'mal', (r.datos && (r.datos.mensaje || r.datos.error)) || mensajeDeError(r.res.status, r.datos));
            }
        } catch (e) {
            t.ocupada = false;
            botonesTarjeta(t, true);
            mensajeEnTarjeta(t, 'mal', textoDeError(e));
        }
    }

    /** Despues de aplicar, la planilla de la pagina tiene datos viejos: se
     *  vuelve a traer en silencio (si no, editar ese viaje pisaria el cambio). */
    function refrescarPlanilla() {
        try {
            if (typeof invalidateWeeklyCache === 'function') invalidateWeeklyCache();
            if (typeof loadWeeklyData === 'function') {
                const r = loadWeeklyData({ silencioso: true });
                if (r && typeof r.catch === 'function') r.catch(function () { /* no es grave */ });
            }
        } catch (_) { /* no es grave: se ve al recargar */ }
    }

    // ─────────────────────────────── Abrir un viaje ───────────────────────────────

    /** Trae el viaje fresco del servidor y lo deja en la planilla de la pagina,
     *  asi el formulario muestra lo que hay ahora (el asistente pudo cambiarlo). */
    async function traerViajeFresco(id) {
        try {
            const res = await fetch(origen() + '/api/v1/trips?id=' + encodeURIComponent(id), { headers: cabeceras(true), cache: 'no-store' });
            if (!res.ok) return false;
            const data = await res.json();
            const t = (Array.isArray(data) ? data : []).find(x => x && Number(x.id) === id);
            if (!t) return false;
            // __weeklyTripsById y planningData son variables de la pagina (script
            // clasico: se ven por nombre). Si la pagina cambia, no se rompe nada.
            try {
                if (typeof __weeklyTripsById !== 'undefined' && __weeklyTripsById && typeof __weeklyTripsById.set === 'function') {
                    __weeklyTripsById.set(t.id, t);
                    if (typeof _weeklyRebuildPlanningData === 'function') _weeklyRebuildPlanningData();
                    return true;
                }
            } catch (_) { /* sigue con planningData */ }
            try {
                if (typeof planningData !== 'undefined' && Array.isArray(planningData)) {
                    const i = planningData.findIndex(x => x && x.id === t.id);
                    if (i >= 0) planningData[i] = t; else planningData.push(t);
                    return true;
                }
            } catch (_) { /* nada */ }
            return false;
        } catch (_) {
            return false;
        }
    }

    async function abrirViaje(id) {
        const n = Number(id);
        if (!Number.isInteger(n) || n <= 0) return;
        if (typeof openEditTripModal !== 'function') {
            linea('aviso', 'Desde esta pantalla no puedo abrir el viaje #' + n + '. Buscalo en la planilla.');
            return;
        }
        await traerViajeFresco(n);
        try {
            await openEditTripModal(n);
        } catch (e) {
            lineaError('No pude abrir el viaje #' + n + ': ' + textoDeError(e));
            return;
        }
        const abierto = document.getElementById('new-trip-id');
        if (abierto && String(abierto.value || '') !== String(n)) {
            linea('aviso', 'No encontré el viaje #' + n + ' (puede estar borrado). Preguntame por él y lo busco.');
        }
    }

    // ─────────────────────────────── Clicks y teclas ───────────────────────────────

    function alClick(e) {
        const t = e.target;
        if (!t || !t.closest) return;

        const v = t.closest('[data-viaje]');
        if (v) { e.preventDefault(); abrirViaje(v.getAttribute('data-viaje')); return; }

        const ej = t.closest('[data-r14a-poner]');
        if (ej) {
            e.preventDefault();
            ui.texto.value = ej.getAttribute('data-r14a-poner') || '';
            ajustarAlto();
            ui.texto.focus();
            return;
        }

        const s = t.closest('[data-r14a-sesion]');
        if (s) { e.preventDefault(); elegirSesion(s.getAttribute('data-r14a-sesion')); return; }

        const b = t.closest('[data-r14a-accion]');
        if (!b || b.disabled) return;
        const accion = b.getAttribute('data-r14a-accion');
        const prop = b.getAttribute('data-r14a-prop');
        if (accion === 'aplicar') aplicar(prop);
        else if (accion === 'descartar') descartar(prop);
        else if (accion === 'enviar') { if (est.trabajando) detener(); else mandarLoEscrito(); }
        else if (accion === 'nueva') ejecutarLinea('/nueva', true);
        else if (accion === 'sesiones') ejecutarLinea('/sesiones', true);
        else if (accion === 'excel') ejecutarLinea('/exportable', true);
        else if (accion === 'ayuda') ejecutarLinea('/ayuda', true);
    }

    function alEscribirEnTarjeta(e) {
        const inp = e.target && e.target.closest ? e.target.closest('[data-r14a-confirmar]') : null;
        if (!inp) return;
        const t = est.tarjetas.get(String(inp.getAttribute('data-r14a-confirmar')));
        if (t && !t.ocupada) revisarConfirmacion(t);
    }

    function alTeclaEnTarjeta(e) {
        const inp = e.target && e.target.closest ? e.target.closest('[data-r14a-confirmar]') : null;
        if (!inp || e.key !== 'Enter') return;
        e.preventDefault();
        const id = inp.getAttribute('data-r14a-confirmar');
        const t = est.tarjetas.get(String(id));
        if (t && !t.ocupada && igualConfirmacion(inp.value, t.p.requiereTexto)) aplicar(id);
    }

    function alTecla(e) {
        if (e.isComposing) return;
        const t = ui.texto;
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            mandarLoEscrito();
            return;
        }
        if (e.key === 'Escape') {
            if (est.trabajando) {
                e.preventDefault();
                e.stopPropagation();
                detener();
            }
            return;
        }
        if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey) {
            // Solo si el cursor esta en el primer renglon (si no, es moverse adentro del texto)
            if (t.value.lastIndexOf('\n', t.selectionStart - 1) >= 0 || t.selectionStart !== t.selectionEnd) return;
            if (!est.historial.length) return;
            e.preventDefault();
            if (est.posHistorial === -1) { est.borrador = t.value; est.posHistorial = est.historial.length; }
            if (est.posHistorial > 0) est.posHistorial--;
            ponerEnEntrada(est.historial[est.posHistorial]);
            return;
        }
        if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey) {
            if (est.posHistorial === -1) return;
            if (t.value.indexOf('\n', t.selectionEnd) >= 0 || t.selectionStart !== t.selectionEnd) return;
            e.preventDefault();
            est.posHistorial++;
            if (est.posHistorial >= est.historial.length) {
                est.posHistorial = -1;
                ponerEnEntrada(est.borrador);
            } else {
                ponerEnEntrada(est.historial[est.posHistorial]);
            }
        }
    }

    function ponerEnEntrada(v) {
        ui.texto.value = v || '';
        ajustarAlto();
        const fin = ui.texto.value.length;
        try { ui.texto.setSelectionRange(fin, fin); } catch (_) { /* nada */ }
    }

    function leerHistorial() {
        try {
            const h = JSON.parse(localStorage.getItem(LS_HISTORIAL) || '[]');
            return Array.isArray(h) ? h.filter(x => typeof x === 'string').slice(-MAX_HISTORIAL) : [];
        } catch (_) {
            return [];
        }
    }

    function recordarComando(texto) {
        const h = est.historial;
        if (h[h.length - 1] !== texto) h.push(texto);
        while (h.length > MAX_HISTORIAL) h.shift();
        est.posHistorial = -1;
        est.borrador = '';
        try { localStorage.setItem(LS_HISTORIAL, JSON.stringify(h)); } catch (_) { /* lleno: no importa */ }
    }

    function mandarLoEscrito() {
        const texto = ui.texto.value.replace(/\s+$/, '');
        if (!texto.trim()) return;
        // Mientras trabaja solo andan los comandos que no mandan nada (el texto queda escrito)
        const cmd = /^\/(\S+)/.exec(texto.trim());
        const local = cmd && ['ayuda', 'help', '?', 'limpiar', 'clear', 'cls', 'detener', 'parar', 'stop'].indexOf(sinAcentos(cmd[1])) >= 0;
        if (est.trabajando && !local) {
            linea('aviso', 'Todavía estoy con el pedido anterior. Esperá a que termine o tocá Esc para detenerlo.');
            return;
        }
        recordarComando(texto.trim());
        ui.texto.value = '';
        ajustarAlto();
        ejecutarLinea(texto.trim(), false);
    }

    // ─────────────────────────────── Comandos ───────────────────────────────

    function numeroDeMes(s) {
        const t = sinAcentos(s).replace(/[^a-z0-9]/g, '');
        if (!t) return -1;
        if (/^\d{1,2}$/.test(t)) {
            const n = Number(t);
            return n >= 1 && n <= 12 ? n - 1 : -1;
        }
        if (t === 'setiembre' || t === 'set') return 8;
        if (t.length < 3) return -1;
        return MESES.findIndex(m => m.indexOf(t) === 0);
    }

    function fechaCorta(s) {
        const m = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/.exec(String(s || '').trim());
        if (!m) return null;
        const d = Number(m[1]);
        const mes = Number(m[2]);
        if (d < 1 || d > 31 || mes < 1 || mes > 12) return null;
        const dd = (d < 10 ? '0' : '') + d;
        const mm = (mes < 10 ? '0' : '') + mes;
        if (!m[3]) return dd + '/' + mm;
        const a = m[3].length === 2 ? '20' + m[3] : m[3];
        return dd + '/' + mm + '/' + a;
    }

    /** Ejecuta una linea: comando local o pedido para el asistente.
     *  desdeBoton = vino de un boton de la barra (no se repite en pantalla). */
    function ejecutarLinea(texto, desdeBoton) {
        if (texto.charAt(0) !== '/') { enviar(texto, null); return; }
        const partes = texto.slice(1).trim().split(/\s+/);
        const cmd = sinAcentos(partes.shift() || '');
        const args = partes.filter(Boolean);
        // Los que arman un pedido se muestran como el pedido armado; el resto, tal cual
        const eco = function () {
            if (!desdeBoton) lineaHtml('r14a-yo', '<div class="r14a-burbuja-yo">' + esc(texto) + '</div>');
        };
        const armaPedido = ['viaje', 'viajes', 'auditar', 'auditoria', 'tesoreria'].indexOf(cmd) >= 0;
        if (!armaPedido) eco();

        switch (cmd) {
            case 'ayuda':
            case 'help':
            case '?':
                ayuda();
                return;
            case 'limpiar':
            case 'clear':
            case 'cls':
                limpiarPantalla();
                return;
            case 'detener':
            case 'parar':
            case 'stop':
                detener();
                return;
            case 'nueva':
            case 'nuevo':
                nuevaConversacion();
                return;
            case 'sesiones':
            case 'conversaciones':
            case 'historial':
                if (args[0] && /^\d+$/.test(args[0])) elegirSesionPorNumero(Number(args[0]));
                else mostrarSesiones();
                return;
            case 'viaje':
            case 'viajes': {
                const ids = args.join(' ').match(/\d{3,6}/g) || [];
                if (!ids.length) { eco(); lineaError('Usá: /viaje 9434'); return; }
                const unicos = ids.filter((x, i) => ids.indexOf(x) === i);
                if (unicos.length === 1) enviar('Mostrame el viaje #' + unicos[0] + ' y decime si tiene algún problema', null);
                else enviar('Mostrame los viajes ' + unicos.map(x => '#' + x).join(', ') + ' y decime si tienen algún problema', null);
                return;
            }
            case 'auditar':
            case 'auditoria': {
                // "noviembre", "nov", "11", "noviembre 2026" o "11/2026"
                let a0 = args[0] || '';
                let a1 = args[1] || '';
                const junto = /^(\d{1,2})[/-](\d{4})$/.exec(a0);
                if (junto) { a0 = junto[1]; a1 = junto[2]; }
                const mes = numeroDeMes(a0);
                if (mes < 0 || (a1 && !/^\d{4}$/.test(a1))) { eco(); lineaError('Usá: /auditar noviembre [2026]'); return; }
                const hoy = hoyBA();
                let anio = a1 ? Number(a1) : hoy.anio;
                if (!a1 && mes > hoy.mes) anio = hoy.anio - 1;   // un mes que todavia no llego es del anio pasado
                enviar('Auditá los viajes de ' + MESES[mes] + ' ' + anio + ' y resumime los problemas por tipo, con los más graves primero', null);
                return;
            }
            case 'tesoreria': {
                const desde = fechaCorta(args[0]);
                const hasta = fechaCorta(args[1] || args[0]);
                if (!desde || !hasta) { eco(); lineaError('Usá: /tesoreria 01/12 07/12 (desde y hasta, día/mes)'); return; }
                enviar('Compará con la planilla de Tesorería del ' + desde + ' al ' + hasta + ' y explicame cada diferencia', null);
                return;
            }
            case 'exportable':
            case 'excel':
            case 'subir':
                if (est.trabajando) { linea('aviso', 'Esperá a que termine (o tocá Esc) y después subí el Excel.'); return; }
                if (!puedeMandar()) return;
                ui.archivo.click();
                return;
            default:
                lineaError('No conozco el comando /' + cmd + '. Escribí /ayuda para ver los que hay.');
        }
    }

    function ayuda() {
        const c = function (cmd, que, poner) {
            return '<div class="r14a-linea"><button type="button" class="r14a-ejemplo" data-r14a-poner="' + esc(poner || cmd) + '">' + esc(cmd) + '</button>' +
                '<span class="r14a-tenue"> — ' + esc(que) + '</span></div>';
        };
        lineaHtml('r14a-resp',
            '<div class="r14a-h">Qué me podés pedir (tocá un ejemplo)</div>' +
            c('¿Por qué el #9434 dice 4:35?', 'te explico de dónde salen las horas de un viaje') +
            c('Auditá noviembre', 'reviso todos los viajes del mes; primero lo que mueve plata') +
            c('¿Qué no coincide con Tesorería del 1/12 al 7/12?', 'comparo la planilla de Tesorería con el sistema') +
            c('/exportable', 'subís un Excel (o lo arrastrás acá) y te digo qué cambió contra el sistema') +
            c('Pasá el #10232 a $100.000', 'te muestro el antes → después; se cambia cuando tocás Aplicar') +
            c('El #10240 se paga aparte', 'le tildo Paga aparte y te muestro cómo queda la tarifa del día del chofer') +
            c('¿A qué hora pasó el camión del #9434 por la primera escuela?', 'lo miro con el GPS') +
            c('¿Quién le cambió el valor al #10205?', 'te digo quién tocó qué y cuándo') +
            '<div class="r14a-h">Comandos</div>' +
            c('/viaje 9434', 'reviso un viaje y te digo si tiene algún problema') +
            c('/auditar noviembre 2026', 'audito un mes entero (el año es opcional)') +
            c('/tesoreria 01/12 07/12', 'comparo con la planilla de Tesorería entre esas fechas') +
            c('/exportable', 'subís un Excel del sistema y lo comparo con lo de ahora (también podés arrastrarlo acá)') +
            c('/nueva', 'empiezo una conversación nueva') +
            c('/sesiones', 'tus conversaciones anteriores (/sesiones 2 abre la segunda)') +
            c('/detener', 'corto lo que estoy haciendo (también con Esc)') +
            c('/limpiar', 'limpio la pantalla (no se borra nada)') +
            c('/ayuda', 'esta ayuda') +
            '<div class="r14a-h">Teclas</div>' +
            '<div class="r14a-linea r14a-tenue">Enter manda · Shift+Enter renglón nuevo · ↑ ↓ pedidos anteriores · Esc detiene</div>' +
            '<div class="r14a-h">Cómo trabajo</div>' +
            '<div class="r14a-linea r14a-tenue">Leo los viajes, las paradas, el GPS, las tarifas, el exportable y la planilla de Tesorería. Si hay algo para corregir, te muestro una tarjeta con el antes → después y cuánta plata mueve. Nada se cambia hasta que vos tocás Aplicar. Tocá cualquier #número para abrir ese viaje.</div>'
        );
        if (est.config && est.config.tieneClave === false) linea('aviso', SIN_CLAVE);
    }

    function bienvenida() {
        const ej = function (t, que, i) {
            return '<button type="button" class="r14a-tarjeta-ej" style="--i:' + i + '" data-r14a-poner="' + esc(t) + '">' + esc(t) +
                '<small>' + esc(que) + '</small></button>';
        };
        lineaHtml('r14a-hola',
            orbe('r14a-orbe-grande') +
            '<div class="r14a-hola-tit">¿Qué revisamos hoy?</div>' +
            '<div class="r14a-hola-txt">Pedime en castellano lo que necesites sobre los viajes. Leo el sistema y, si hay algo para cambiar, te muestro el antes → después: nada se cambia hasta que toques <strong>Aplicar</strong>.</div>' +
            '<div class="r14a-ejemplos">' +
                ej('¿Por qué el #9434 dice 4:35?', 'De dónde salen las horas de un viaje', 0) +
                ej('Auditá noviembre', 'Todos los viajes del mes, primero lo que mueve plata', 1) +
                ej('¿Qué no coincide con Tesorería del 1/12 al 7/12?', 'La planilla de Tesorería contra el sistema', 2) +
            '</div>' +
            '<div class="r14a-hola-pie">Escribí /ayuda para ver todo lo que puedo hacer · arrastrá un Excel acá para compararlo</div>'
        );
    }

    function avisoSinClave() {
        if (!est.config) return false;
        if (est.config.activo === false) {
            linea('aviso', 'El asistente está apagado por ahora. Avisale a sistemas si lo necesitás.');
            return true;
        }
        if (est.config.tieneClave === false) {
            linea('aviso', SIN_CLAVE);
            return true;
        }
        return false;
    }

    /** ¿Se le puede mandar algo al modelo? Si no, dice por que. */
    function puedeMandar() {
        if (!est.config) return true;   // no se supo el estado: se intenta igual
        if (est.config.activo === false) {
            lineaError('El asistente está apagado por ahora. Avisale a sistemas si lo necesitás.');
            return false;
        }
        if (est.config.tieneClave === false) {
            lineaError(SIN_CLAVE);
            return false;
        }
        return true;
    }

    // ─────────────────────────────── Conversaciones ───────────────────────────────

    function ponerSesion(id, titulo) {
        const cambio = (id || null) !== est.sesionId;
        est.sesionId = id || null;
        est.sesionTitulo = titulo || null;
        ui.titulo.textContent = titulo || (id ? 'Conversación sin título' : 'Conversación nueva');
        ui.titulo.title = ui.titulo.textContent;
        // Otra conversacion: su total. Una nueva arranca en cero.
        if (cambio && !est.trabajando) {
            if (!id && est.gasto) { est.gasto.conversacion = 0; pintarGasto(); }
            else if (id) cargarGasto();
        }
    }

    function nuevaConversacion() {
        if (est.trabajando) { linea('aviso', 'Esperá a que termine (o tocá Esc) antes de empezar otra conversación.'); return; }
        limpiarPantalla();
        ponerSesion(null, null);
        est.costoTurno = 0;
        if (est.gasto) est.gasto.conversacion = 0;
        pintarGasto();
        bienvenida();
        avisoSinClave();
        enfocar();
    }

    function listaDeSesiones(d) {
        const l = Array.isArray(d) ? d : (d && Array.isArray(d.sesiones) ? d.sesiones : []);
        return l.filter(s => s && s.id);
    }

    async function mostrarSesiones() {
        const cargando = linea('tenue', 'Buscando tus conversaciones…');
        let lista;
        try {
            lista = listaDeSesiones(await pedirJson('GET', API + '/sesiones?limite=20'));
        } catch (e) {
            cargando.remove();
            lineaError('No pude traer tus conversaciones: ' + textoDeError(e));
            return;
        }
        cargando.remove();
        est.sesiones = lista;
        if (!lista.length) { linea('tenue', 'Todavía no tenés conversaciones guardadas.'); return; }
        let h = '<div class="r14a-h">Tus conversaciones</div>';
        lista.forEach(function (s, i) {
            const actual = s.id === est.sesionId;
            h += '<button type="button" class="r14a-item" data-r14a-sesion="' + esc(s.id) + '">' +
                '<span class="r14a-tenue">' + (i + 1) + '.</span>' +
                '<span class="r14a-item-tit' + (actual ? ' r14a-actual' : '') + '">' + esc(s.titulo || 'Sin título') + (actual ? ' (esta)' : '') + '</span>' +
                '<span class="r14a-item-fecha">' + esc(fechaHora(s.actualizadaEn || s.creadaEn)) + '</span>' +
                '</button>';
        });
        h += '<div class="r14a-linea r14a-tenue">Tocá una para abrirla, o escribí /sesiones 2.</div>';
        lineaHtml('r14a-resp', h);
    }

    async function elegirSesionPorNumero(n) {
        if (!est.sesiones.length) {
            try { est.sesiones = listaDeSesiones(await pedirJson('GET', API + '/sesiones?limite=20')); } catch (e) {
                lineaError('No pude traer tus conversaciones: ' + textoDeError(e));
                return;
            }
        }
        const s = est.sesiones[n - 1];
        if (!s) { lineaError('No hay una conversación número ' + n + '. Escribí /sesiones para ver la lista.'); return; }
        elegirSesion(s.id);
    }

    function elegirSesion(id) {
        if (!id) return;
        if (est.trabajando) { linea('aviso', 'Esperá a que termine (o tocá Esc) antes de cambiar de conversación.'); return; }
        const s = est.sesiones.find(x => x.id === id);
        abrirSesion(id, s ? s.titulo : null);
    }

    /** Pinta una conversación guardada: mensajes visibles y propuestas (con su
     *  estado de ahora), en el orden en que pasaron. */
    async function abrirSesion(id, titulo) {
        limpiarPantalla();
        ponerSesion(id, titulo);
        const cargando = linea('tenue', 'Cargando la conversación…');
        let d;
        try {
            d = await pedirJson('GET', API + '/sesiones/' + encodeURIComponent(id));
        } catch (e) {
            cargando.remove();
            lineaError('No pude abrir la conversación: ' + textoDeError(e));
            if (e && e.status === 404) { ponerSesion(null, null); bienvenida(); }
            return;
        }
        cargando.remove();
        if (est.sesionId !== id) return;   // eligieron otra mientras cargaba

        // El servidor devuelve { sesion, mensajes, propuestas, trabajando }
        const mensajes = (d && Array.isArray(d.mensajes)) ? d.mensajes : [];
        const propuestas = (d && Array.isArray(d.propuestas)) ? d.propuestas : [];
        const sesion = d && d.sesion;
        if (sesion && sesion.titulo) ponerSesion(id, sesion.titulo);

        const items = [];
        mensajes.forEach(function (m, i) { if (m) items.push({ t: Date.parse(m.creadoEn) || 0, orden: i, m: m }); });
        propuestas.forEach(function (p, i) { if (p) items.push({ t: Date.parse(p.creadaEn) || 0, orden: 100000 + i, p: p }); });
        items.sort((a, b) => (a.t - b.t) || (a.orden - b.orden));

        if (!items.length) {
            bienvenida();
        } else {
            linea('tenue', 'Conversación: ' + (est.sesionTitulo || 'sin título') + ' · /nueva para empezar otra');
            items.forEach(function (it) {
                if (it.p) { pintarPropuesta(it.p); return; }
                const texto = String(it.m.texto == null ? (it.m.visible || '') : it.m.texto);
                if (!texto.trim()) return;
                if (it.m.rol === 'user') lineaYo(texto);
                else if (it.m.rol === 'assistant') bloqueRespuesta(texto);
            });
        }
        if (d && d.trabajando && !est.trabajando) {
            linea('aviso', 'En esta conversación hay un pedido que todavía se está procesando (quizás desde otra pestaña). Cuando termine, volvé a abrirla con /sesiones para ver la respuesta.');
        }
        avisoSinClave();
        bajar();
    }

    // ─────────────────────────────── Excel ───────────────────────────────

    /** "2 hojas: Viajes (1.234 filas), Resumen (12 filas)". Acepta la lista
     *  con detalle ({ nombre, filas }) o solo los nombres. */
    function describirHojas(hojas) {
        if (!Array.isArray(hojas) || !hojas.length) return '';
        const partes = hojas.slice(0, 3).map(function (h) {
            if (typeof h === 'string') return h;
            const filas = h && h.filas != null ? ' (' + Number(h.filas).toLocaleString('es-AR') + ' filas)' : '';
            return String((h && h.nombre) || 'hoja') + filas;
        });
        return (hojas.length === 1 ? '1 hoja: ' : hojas.length + ' hojas: ') + partes.join(', ') + (hojas.length > 3 ? '…' : '');
    }

    // Lo mismo que acepta el servidor (rutas.ts): .xlsx .xls .csv, hasta 15 MB
    const RX_PLANILLA = /\.(xlsx|xls|csv)$/i;
    const MAX_ARCHIVO = 15 * 1024 * 1024;

    async function subirArchivo(f) {
        if (!RX_PLANILLA.test(f.name || '')) {
            lineaError('«' + (f.name || 'Ese archivo') + '» no es una planilla. Subí un Excel (.xlsx, .xls) o un .csv.');
            return null;
        }
        if (f.size > MAX_ARCHIVO) {
            lineaError('«' + f.name + '» pesa ' + tamanio(f.size) + ' y el máximo es 15 MB. Dejá solo las hojas que hacen falta y probá de nuevo.');
            return null;
        }
        const l = lineaHerramienta(null, 'Subiendo «' + f.name + '» (' + tamanio(f.size) + ')');
        const fd = new FormData();
        fd.append('archivo', f, f.name);
        try {
            const res = await fetch(origen() + API + '/archivo', { method: 'POST', headers: cabeceras(false), body: fd, cache: 'no-store' });
            const d = await leerJson(res);
            if (!res.ok || (d && d.ok === false)) throw new Error(mensajeDeError(res.status, d));
            // El servidor devuelve { archivoId, nombre, hojas, detalleHojas, bytes, venceEn }
            const id = d && (d.archivoId || d.id || (d.archivo && d.archivo.id));
            if (!id) throw new Error('El servidor no devolvió el archivo.');
            marcarLinea(l, true, describirHojas(d.detalleHojas || d.hojas));
            return { id: String(id), nombre: String(d.nombre || (d.archivo && d.archivo.nombre) || f.name) };
        } catch (e) {
            marcarLinea(l, false, textoDeError(e));
            return null;
        }
    }

    async function flujoExcel(f) {
        if (est.trabajando) { linea('aviso', 'Esperá a que termine (o tocá Esc) y después subí el Excel.'); return; }
        if (!puedeMandar()) return;
        const a = await subirArchivo(f);
        if (!a) return;
        if (est.trabajando) { linea('tenue', 'El Excel quedó subido, pero estoy con otro pedido. Cuando termine, volvé a subirlo.'); return; }
        // El servidor le agrega al texto "[Excel adjunto: nombre (archivoId ...)]"
        // para que el asistente sepa que archivo abrir.
        enviar('Compará el Excel «' + a.nombre + '» con lo que dice el sistema ahora', { archivoId: a.id });
    }

    // ─────────────────────────────── El pedido (SSE) ───────────────────────────────

    function empezarTurno() {
        est.trabajando = true;
        est.deteniendo = false;
        est.finRecibido = false;
        est.yaDijoDetenido = false;
        est.inicioTurno = Date.now();
        est.herramientas.clear();
        est.avatarPuesto = false;
        est.costoTurno = 0;
        if (ui.valConsulta) { ui.valConsulta.setAttribute('data-valor', '0'); ui.valConsulta.textContent = usd(0); }
        ponerPensando('Pensando…');
        ui.pantalla.appendChild(ui.pensando);
        ui.caja.classList.add('r14a-trabajando');
        ui.boton.setAttribute('aria-label', 'Detener');
        ui.boton.title = 'Cortar lo que estoy haciendo (Esc)';
        clearInterval(est.reloj);
        est.reloj = setInterval(actualizarPensando, 1000);
        bajar();
    }

    function terminarTurno() {
        cerrarBloque();
        est.trabajando = false;
        est.deteniendo = false;
        est.control = null;
        clearInterval(est.reloj);
        est.reloj = null;
        // Las herramientas que quedaron sin terminar (se corto): se marcan
        est.herramientas.forEach(function (el) {
            if (el.querySelector('[data-r14a="puntos"]')) marcarLinea(el, false, 'sin terminar');
        });
        if (ui.pensando.parentNode) ui.pensando.parentNode.removeChild(ui.pensando);
        ui.caja.classList.remove('r14a-trabajando');
        ui.boton.setAttribute('aria-label', 'Enviar');
        ui.boton.title = 'Enviar (Enter)';
        const activo = document.activeElement;
        if (!activo || activo === document.body || ui.caja.contains(activo)) enfocar();
    }

    /** Pone el cursor en la entrada, salvo en celulares (abriria el teclado
     *  solo) o si la consola no se ve. */
    function enfocar() {
        if (!ui.texto || !ui.caja || ui.caja.offsetParent === null) return;
        try {
            if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
        } catch (_) { /* sigue */ }
        ui.texto.focus();
    }

    function decirDetenido() {
        if (est.yaDijoDetenido) return;
        est.yaDijoDetenido = true;
        cerrarBloque();
        linea('tenue', '■ Detenido.');
    }

    /** Corta el pedido en curso. Primero le avisa al servidor (POST /detener):
     *  asi el turno cierra prolijo y llega el "fin". Si en 3 s no termino, o si
     *  se vuelve a pedir, se corta la conexion de este lado. */
    function detener() {
        if (!est.trabajando || !est.control) { linea('tenue', 'No estoy haciendo nada ahora.'); return; }
        const control = est.control;
        const cortarYa = function () {
            if (est.control === control) {
                try { control.abort(); } catch (_) { /* nada */ }
            }
        };
        if (est.deteniendo || !est.sesionId) { cortarYa(); return; }
        est.deteniendo = true;
        ponerPensando('Deteniendo…');
        pedirCrudo('POST', API + '/detener', { sesionId: est.sesionId }).catch(function () { cortarYa(); });
        setTimeout(cortarYa, 3000);
    }

    function manejarEvento(e) {
        if (!e || typeof e !== 'object') return;
        switch (e.tipo) {
            case 'sesion':
                if (e.sesionId && e.sesionId !== est.sesionId) {
                    ponerSesion(e.sesionId, est.sesionId ? null : est.tituloPendiente);
                }
                break;
            case 'texto':
                agregarTexto(typeof e.texto === 'string' ? e.texto : '');
                break;
            case 'texto_reiniciar':
                // La respuesta llego cortada y se pide de nuevo: se borra lo que
                // ya se habia mostrado de ese intento (si no, se veria repetido).
                quitarTexto(Number(e.letras) || 0);
                break;
            case 'herramienta':
                cerrarBloque();
                lineaHerramienta(e.id ? String(e.id) : null, e.etiqueta || e.nombre || 'Trabajando');
                ponerPensando('Trabajando…');
                break;
            case 'herramienta_fin': {
                let el = e.id ? est.herramientas.get(String(e.id)) : null;
                if (!el) el = lineaHerramienta(e.id ? String(e.id) : null, e.nombre || 'Herramienta');
                marcarLinea(el, !!e.ok, e.resumen);
                ponerPensando('Pensando…');
                break;
            }
            case 'propuesta':
                cerrarBloque();
                pintarPropuesta(e.propuesta);
                ponerPensando('Pensando…');
                break;
            case 'aviso': {
                cerrarBloque();
                const t = String(e.texto || '');
                // "› ..." = avance de una herramienta ("Simulando el cambio..."): linea tenue, no alerta.
                if (/^› /.test(t)) lineaHtml('r14a-herr', '<span class="r14a-ico r14a-ico-ok">' + ICONO.ok + '</span><span class="r14a-paso-txt">' + enlazarViajes(esc(t.slice(2))) + '</span>');
                else linea('aviso', t);
                break;
            }
            case 'error':
                cerrarBloque();
                lineaError(String(e.texto || 'Algo falló.'));
                break;
            case 'costo':
                costoEnVivo(e);
                break;
            case 'fin':
                est.finRecibido = true;
                cerrarBloque();
                metaDelTurno(e.uso);
                if (e.motivo === 'cancelado') decirDetenido();
                // La conversacion ya no existe (o es de otro): el proximo pedido arranca una nueva
                if (e.motivo === 'sin_sesion') ponerSesion(null, null);
                break;
            default:
                break;
        }
    }

    /** Debajo de la respuesta: cuanto costo, cuanto tardo y cuantos tokens. */
    function metaDelTurno(uso) {
        const u = uso && typeof uso === 'object' ? uso : {};
        const costo = Number(u.costoUsd != null ? u.costoUsd : est.costoTurno) || 0;
        const tokens = (Number(u.entrada) || 0) + (Number(u.salida) || 0) + (Number(u.cacheLeido) || 0);
        if (!(costo > 0) && !(tokens > 0)) return;
        const seg = Math.max(1, Math.round((Date.now() - est.inicioTurno) / 1000));
        const tiempo = seg >= 60 ? Math.floor(seg / 60) + ' min ' + (seg % 60) + ' s' : seg + ' s';
        const miles = tokens >= 1000 ? (tokens / 1000).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + ' mil tokens' : tokens + ' tokens';
        lineaHtml('r14a-meta', '<span class="r14a-meta-plata">' + esc(usd(costo)) + '</span><span>' + esc(tiempo) + '</span><span>·</span><span>' + esc(miles) + '</span>');
        // Lo que dice el servidor manda (suma lo de otras pestanias y personas)
        setTimeout(cargarGasto, 400);
    }

    /** Un bloque SSE ("event: x\ndata: {...}") -> evento. */
    function procesarBloqueSse(bloque) {
        let datos = [];
        let nombre = '';
        bloque.split('\n').forEach(function (l) {
            if (!l || l.charAt(0) === ':') return;   // comentario / latido
            const dos = l.indexOf(':');
            const campo = dos < 0 ? l : l.slice(0, dos);
            let valor = dos < 0 ? '' : l.slice(dos + 1);
            if (valor.charAt(0) === ' ') valor = valor.slice(1);
            if (campo === 'data') datos.push(valor);
            else if (campo === 'event') nombre = valor.trim();
        });
        if (!datos.length) return null;
        const crudo = datos.join('\n');
        let ev;
        try { ev = JSON.parse(crudo); } catch (_) { return null; }
        if (ev && typeof ev === 'object' && !ev.tipo && nombre) ev.tipo = nombre;
        return ev;
    }

    /** Lee el stream hasta el final (o hasta el evento "fin"). */
    async function leerSse(lector) {
        const dec = new TextDecoder('utf-8');
        let buf = '';
        for (;;) {
            const r = await lector.read();
            if (r.done) break;
            buf += dec.decode(r.value, { stream: true }).replace(/\r\n/g, '\n');
            let corte;
            while ((corte = buf.indexOf('\n\n')) >= 0) {
                const bloque = buf.slice(0, corte);
                buf = buf.slice(corte + 2);
                const ev = procesarBloqueSse(bloque);
                if (ev) {
                    manejarEvento(ev);
                    if (ev.tipo === 'fin') {
                        try { await lector.cancel(); } catch (_) { /* ya estaba cerrado */ }
                        return;
                    }
                }
            }
        }
        buf += dec.decode();
        if (buf.trim()) {
            const ev = procesarBloqueSse(buf.replace(/\r\n/g, '\n'));
            if (ev) manejarEvento(ev);
        }
    }

    /** Por si el servidor contesta todo junto en vez de en vivo. */
    function procesarRespuestaEntera(texto) {
        let d = null;
        try { d = JSON.parse(texto); } catch (_) { d = null; }
        if (d === null) {
            texto.replace(/\r\n/g, '\n').split('\n\n').forEach(function (b) {
                const ev = procesarBloqueSse(b);
                if (ev) manejarEvento(ev);
            });
            return;
        }
        if (Array.isArray(d)) { d.forEach(manejarEvento); return; }
        if (d && Array.isArray(d.eventos)) { d.eventos.forEach(manejarEvento); return; }
        if (d && d.tipo) { manejarEvento(d); return; }
        if (d && (d.error || d.mensaje)) lineaError(String(d.error || d.mensaje));
    }

    async function enviar(texto, extra) {
        if (est.trabajando) {
            linea('aviso', 'Todavía estoy con el pedido anterior. Esperá a que termine o tocá Esc para detenerlo.');
            return;
        }
        lineaYo(texto);
        if (!puedeMandar()) return;
        if (!est.sesionId) {
            let t = texto.replace(/\s+/g, ' ').trim();
            if (t.length > 60) t = t.slice(0, 57).trim() + '…';
            est.tituloPendiente = t;
        }
        empezarTurno();
        const control = new AbortController();
        est.control = control;
        const cuerpo = { sesionId: est.sesionId, texto: texto };
        if (extra && extra.archivoId) cuerpo.archivoId = extra.archivoId;
        try {
            const res = await fetch(origen() + API + '/mensaje', {
                method: 'POST',
                headers: Object.assign(cabeceras(true), { Accept: 'text/event-stream' }),
                body: JSON.stringify(cuerpo),
                signal: control.signal,
                cache: 'no-store',
            });
            if (!res.ok) {
                const d = await leerJson(res);
                throw Object.assign(new Error(mensajeDeError(res.status, d)), { status: res.status });
            }
            const tipo = res.headers.get('content-type') || '';
            if (res.body && typeof res.body.getReader === 'function' && tipo.indexOf('text/event-stream') >= 0) {
                const lector = res.body.getReader();
                // Por las dudas: si al cortar el stream no se cierra solo, se suelta aca
                control.signal.addEventListener('abort', function () {
                    try { lector.cancel(); } catch (_) { /* ya estaba cerrado */ }
                });
                await leerSse(lector);
            } else {
                procesarRespuestaEntera(await res.text());
                est.finRecibido = true;
            }
            if (!est.finRecibido) {
                if (control.signal.aborted) decirDetenido();
                else lineaError('Se cortó la conexión antes de terminar. Si quedó a medias, escribí "seguí".');
            }
        } catch (err) {
            if (control.signal.aborted || (err && err.name === 'AbortError')) {
                decirDetenido();
            } else {
                lineaError(textoDeError(err));
                if (err && err.status === 401) linea('tenue', 'Tu pedido no se perdió: está en ↑ para mandarlo de nuevo después de entrar.');
            }
        } finally {
            terminarTurno();
        }
    }

    // ─────────────────────────────── Arranque ───────────────────────────────

    async function iniciar() {
        est.iniciado = true;
        const cargando = linea('tenue', 'Conectando…');
        try {
            const d = await pedirJson('GET', API + '/estado');
            const c = (d && (d.configuracion || d.config || d.estado)) || d || {};
            const usados = d ? (d.usadosHoy != null ? d.usadosHoy : (c.usadosHoy != null ? c.usadosHoy : d.mensajesDeHoy)) : null;
            est.config = {
                activo: c.activo !== false,
                tieneClave: c.tieneClave !== false,
                modelo: c.modelo || null,
                limiteDiario: Number(c.limiteDiario) || null,
                usadosHoy: usados != null && isFinite(Number(usados)) ? Number(usados) : null,
                __aviso: d && d.aviso ? String(d.aviso) : null,   // p. ej. faltan las tablas en la base
            };
        } catch (e) {
            est.config = null;
            cargando.remove();
            lineaError('No pude ver si el asistente está listo: ' + textoDeError(e));
            if (e && e.status === 401) return;
            bienvenida();
            return;
        }
        cargando.remove();
        if (est.config.__aviso) linea('aviso', est.config.__aviso);
        ponerModelo(est.config.modelo);
        cargarGasto();

        // La ultima conversacion de la persona, si tiene
        let ultima = null;
        try {
            const lista = listaDeSesiones(await pedirJson('GET', API + '/sesiones?limite=20'));
            est.sesiones = lista;
            ultima = lista[0] || null;
        } catch (_) {
            ultima = null;
        }
        if (ultima) {
            await abrirSesion(ultima.id, ultima.titulo || null);
        } else {
            bienvenida();
            avisoSinClave();
        }
        if (est.config && est.config.limiteDiario && est.config.usadosHoy != null && est.config.usadosHoy >= est.config.limiteDiario) {
            linea('aviso', 'Hoy ya usaste los ' + est.config.limiteDiario + ' mensajes del día. Mañana se renueva.');
        }
    }

    function abrir() {
        const root = document.getElementById('asistente-root');
        if (!root) return;
        inyectarCss();
        if (!est.montado || !ui.caja || !root.contains(ui.caja)) {
            est.iniciado = false;
            montar(root);
        }
        if (!est.iniciado) iniciar();
        setTimeout(function () {
            enfocar();
            if (ui.pantalla) bajar();
        }, 0);
    }

    window.R14Asistente = { abrir: abrir, __version: 1 };

    // Si la pagina arranca ya en la vista del asistente (recarga con #asistente)
    function abrirSiSeVe() {
        const vista = document.getElementById('view-asistente');
        if (vista && !vista.classList.contains('hidden') && document.getElementById('asistente-root')) abrir();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', abrirSiSeVe);
    else setTimeout(abrirSiSeVe, 0);
})();
