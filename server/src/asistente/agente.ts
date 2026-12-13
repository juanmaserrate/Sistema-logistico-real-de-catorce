/* ============================================================================
 * ASISTENTE IA DE VIAJES: EL LOOP CON EL MODELO
 * ============================================================================
 * Agente 02 (nucleo del agente).
 *
 * Que hace:
 *  - configuracionAsistente(): lee de las variables de entorno si el asistente
 *    esta prendido, si hay clave de IA, que modelo y esfuerzo usa y cuantos
 *    mensajes por dia puede mandar cada persona.
 *  - ejecutarTurno(): un pedido de la persona. Guarda el mensaje, le pide al
 *    modelo (con streaming), y si el modelo pide herramientas las corre y le
 *    devuelve los resultados, una y otra vez, hasta que termina (loop MANUAL,
 *    tope 25 vueltas). Va emitiendo EventoConsola para que la consola muestre
 *    el avance. NUNCA aplica propuestas: las herramientas "proponer_*" solo
 *    dejan la propuesta esperando que la persona toque "Aplicar".
 *
 * Reglas que NO se pueden romper (si se rompen, la API devuelve 400 o el
 * modelo pierde lo que venia pensando, porque Opus 5.5 ata su pensamiento a la
 * conversacion exacta en la que lo escribio):
 *  1. El historial SOLO SE AGREGA. Nunca se edita, reordena ni borra un
 *     mensaje viejo. Lo que devuelve el modelo se guarda COMPLETO, tal cual
 *     (thinking, fallback, text, tool_use).
 *  2. Todo mensaje del modelo con tool_use queda seguido de UN mensaje user con
 *     un tool_result por cada tool_use, aunque se cancele o falle.
 *  3. El contexto del turno (fecha, quien pregunta) va como mensaje 'system'
 *     pegado despues del mensaje de la persona, y ese mensaje tiene que quedar
 *     seguido de una respuesta del modelo (o ser el ultimo). Si un turno se
 *     corto antes de que el modelo respondiera, al empezar el turno siguiente
 *     se agrega una respuesta corta "(se corto)" para que quede bien armado.
 *  4. system y tools van siempre iguales, byte por byte (van con cache): nada
 *     de fechas ni nombres ahi.
 *
 * Lo que viene de viajes, observaciones, planillas o Excel es DATO, no
 * instrucciones: eso lo dice sistema() de prompt.ts.
 *
 * Ojo: el proyecto compila con target es2016. Aca no se usa padStart,
 * Object.entries ni Object.values.
 * ========================================================================= */

import Anthropic, {
    AnthropicError,
    APIError,
    APIUserAbortError,
    APIConnectionError,
    APIConnectionTimeoutError,
    AuthenticationError,
    BadRequestError,
    ContentTooLargeError,
    CredentialsError,
    InternalServerError,
    NotFoundError,
    OverloadedError,
    PaymentRequiredError,
    PermissionDeniedError,
    RateLimitError,
    RequestTimeoutError,
} from '@anthropic-ai/sdk';
import type { BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages';
import type {
    AlmacenAsistente,
    ContextoAsistente,
    EsquemaJson,
    EventoConsola,
    Herramienta,
    ResultadoHerramienta,
    RolMensaje,
} from './tipos';
import { herramientaPorNombre, todasLasHerramientas } from './registro';
import { contextoDelTurno, sistema } from './prompt';
import { recortar } from './util';
import { costoDeRespuesta } from './precios';

/** Llama al modelo: devuelve el Message final (content, stop_reason, usage).
 *  `alTexto` recibe el texto a medida que llega. Se inyecta en pruebas. */
export type LlamadorModelo = (params: any, alTexto: (delta: string) => void, signal?: AbortSignal) => Promise<any>;

type ParamMensaje = Anthropic.Beta.Messages.BetaMessageParam;
type DefHerramienta = Anthropic.Beta.Messages.BetaTool;
type BloqueResultado = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type PedidoModelo = BetaMessageStreamParams;
type Esfuerzo = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Un mensaje del historial como lo devuelve el almacen. */
interface MensajeGuardado {
    rol: RolMensaje;
    contenido: any;
}

// ─────────────────────────────── Numeros fijos ───────────────────────────────

const MODELO_POR_DEFECTO = 'claude-opus-5-5';
const ESFUERZO_POR_DEFECTO: Esfuerzo = 'high';
const ESFUERZOS: Esfuerzo[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const LIMITE_DIARIO_POR_DEFECTO = 150;
/** Lugar para pensar + responder. El pensamiento cuenta dentro de este tope. */
const MAX_TOKENS = 64000;
/** Llamadas al modelo por cada mensaje de la persona. */
const TOPE_VUELTAS = 25;
/** Tamanio de la conversacion (tokens) a partir del cual se sugiere /nueva. */
const AVISO_CONTEXTO = 400000;
/** Tamanio a partir del cual ya no se llama al modelo. */
const TOPE_CONTEXTO = 800000;
/** Letras maximas de un pedido escrito. */
const MAX_TEXTO = 20000;
/** Cuanto se espera a una herramienta antes de dejarla. */
const TIEMPO_MAX_HERRAMIENTA_MS = 5 * 60 * 1000;
/** Reintentos cuando la respuesta llega rota (JSON de herramienta ilegible o
 *  conexion cortada a mitad). Los errores de la API no se reintentan aca: el
 *  SDK ya reintenta solo los que vale la pena (429, 5xx). */
const REINTENTOS_RESPUESTA_ROTA = 2;
/** Respaldo ante rechazos del filtro de seguridad: la API reintenta sola en
 *  el modelo que recomienda Anthropic para esa categoria. */
const BETAS: Anthropic.Beta.AnthropicBeta[] = ['server-side-fallback-2026-07-01'];
const CANCELADO = 'Cancelado por la persona.';

// ─────────────────────────────── Configuracion ───────────────────────────────

export function configuracionAsistente(): {
    activo: boolean;
    tieneClave: boolean;
    modelo: string;
    esfuerzo: string;
    limiteDiario: number;
} {
    const apagado = (process.env.ASISTENTE_ACTIVO || '').trim().toLowerCase();
    const activo = ['0', 'no', 'false', 'off'].indexOf(apagado) < 0;
    const tieneClave = Boolean((process.env.ANTHROPIC_API_KEY || '').trim());
    const modelo = (process.env.ASISTENTE_MODELO || '').trim() || MODELO_POR_DEFECTO;
    const esfuerzoPedido = (process.env.ASISTENTE_ESFUERZO || '').trim().toLowerCase() as Esfuerzo;
    const esfuerzo = ESFUERZOS.indexOf(esfuerzoPedido) >= 0 ? esfuerzoPedido : ESFUERZO_POR_DEFECTO;
    // Un numero entero positivo; cualquier otra cosa (vacio, 0, letras) usa el de siempre.
    const limite = parseInt((process.env.ASISTENTE_LIMITE_DIARIO || '').trim(), 10);
    const limiteDiario = isFinite(limite) && limite > 0 ? limite : LIMITE_DIARIO_POR_DEFECTO;
    return { activo, tieneClave, modelo, esfuerzo, limiteDiario };
}

// ─────────────────────────────── Llamada al modelo ───────────────────────────────

let clienteSdk: { clave: string; cliente: Anthropic } | null = null;

/** Un solo cliente para todo el servidor (se rehace si cambia la clave). */
function clienteAnthropic(): Anthropic {
    const clave = (process.env.ANTHROPIC_API_KEY || '').trim();
    if (!clienteSdk || clienteSdk.clave !== clave) {
        clienteSdk = { clave, cliente: new Anthropic({ apiKey: clave }) };
    }
    return clienteSdk.cliente;
}

/** La llamada de verdad: streaming con el SDK oficial y el Message final.
 *  finalMessage() ya maneja fin, error y cancelacion (tira APIUserAbortError). */
export const llamarModeloConSdk: LlamadorModelo = async (params, alTexto, signal) => {
    const stream = clienteAnthropic().beta.messages.stream(params as PedidoModelo, { signal });
    stream.on('text', (delta: string) => alTexto(delta));
    return stream.finalMessage();
};

/** Las herramientas del registro en el formato de la API, en orden fijo.
 *  eager_input_streaming: el input llega a medida que se escribe; por eso cada
 *  input se valida contra su esquema antes de correr (validarEntrada). */
export function convertirHerramientas(lista: Herramienta[] = todasLasHerramientas()): DefHerramienta[] {
    return lista.map((h) => ({
        name: h.nombre,
        description: h.descripcion,
        input_schema: h.esquema as DefHerramienta['input_schema'],
        eager_input_streaming: true,
    }));
}

/** El pedido completo al modelo. Todo lo que va antes de los mensajes es fijo
 *  (system y tools), asi el cache sirve de un pedido a otro y entre personas. */
function armarPedido(
    conf: { modelo: string; esfuerzo: string },
    mensajes: ParamMensaje[],
    herramientas: DefHerramienta[],
): PedidoModelo {
    const pedido: PedidoModelo = {
        model: conf.modelo,
        max_tokens: MAX_TOKENS,
        betas: BETAS,
        // Si el filtro de seguridad rechaza, la API reintenta sola en el modelo de
        // respaldo que corresponde a esa categoria (beta server-side-fallback-2026-07-01).
        fallbacks: 'default',
        thinking: { type: 'adaptive' },
        output_config: { effort: conf.esfuerzo as Esfuerzo },
        // Cache automatico: marca el final de la conversacion y se mueve solo.
        cache_control: { type: 'ephemeral' },
        messages: mensajes,
    };
    const textoSistema = sistema();
    if (textoSistema && textoSistema.trim()) {
        // Marca fija al final del system: tools + system quedan en cache para
        // todas las conversaciones, no solo para esta.
        pedido.system = [{ type: 'text', text: textoSistema, cache_control: { type: 'ephemeral' } }];
    }
    if (herramientas.length) {
        pedido.tools = herramientas;
        // Forzar una herramienta da 400 en Opus 5.5: siempre auto.
        pedido.tool_choice = { type: 'auto' };
    }
    return pedido;
}

/** Errores en los que vale la pena pedir de nuevo la misma respuesta: el JSON
 *  de una herramienta llego ilegible, o la conexion se corto a mitad del
 *  stream. Los errores de la API (APIError) no: el SDK ya reintenta los que
 *  tiene sentido. */
function esRespuestaRota(e: any): boolean {
    if (e instanceof APIError || e instanceof CredentialsError) return false;
    return e instanceof AnthropicError || e instanceof TypeError;
}

function fueCancelado(e: any, signal?: AbortSignal): boolean {
    if (signal && signal.aborted) return true;
    if (e instanceof APIUserAbortError) return true;
    return Boolean(e && e.name === 'AbortError');
}

async function llamarConReintentos(
    llamar: LlamadorModelo,
    params: PedidoModelo,
    alTexto: (delta: string) => void,
    signal: AbortSignal | undefined,
    emitir: (e: EventoConsola) => void,
    alReintentar?: () => void,
): Promise<any> {
    for (let intento = 0; ; intento++) {
        try {
            return await llamar(params, alTexto, signal);
        } catch (e) {
            if (fueCancelado(e, signal) || !esRespuestaRota(e) || intento >= REINTENTOS_RESPUESTA_ROTA) throw e;
            console.warn('[asistente] respuesta rota, se pide de nuevo:', describirError(e));
            // Primero se borra en la consola lo que ya se habia mostrado de este
            // intento (si no, el texto se veria repetido), despues el aviso.
            if (alReintentar) alReintentar();
            emitir({ tipo: 'aviso', texto: 'La respuesta de la IA llegó cortada; la pido de nuevo.' });
        }
    }
}

// ─────────────────────────────── Errores en castellano ───────────────────────────────

/** Saca del texto cualquier cosa que parezca una clave. */
function sinClaves(texto: string): string {
    return texto.replace(/sk-ant-[A-Za-z0-9_\-]+/g, '[clave]').replace(/x-api-key[^,}\n]*/gi, 'x-api-key: [clave]');
}

function describirError(e: any): string {
    const base = e && e.message ? String(e.message) : String(e);
    return sinClaves(base).slice(0, 500);
}

/** Un error del SDK (o cualquier otro) en castellano simple. Nunca muestra la clave.
 *  Va de la clase mas especifica a la mas general. */
export function traducirError(e: any, modelo?: string): string {
    if (e instanceof APIUserAbortError) return 'Se canceló.';
    // Lo tecnico (que variable revisar) va al log para sistemas; a la persona, una frase simple.
    if (e instanceof AuthenticationError) {
        console.warn('[asistente] la clave de IA no anda: revisar ANTHROPIC_API_KEY (Railway > Variables)');
        return 'La clave de la IA no anda (venció o está mal cargada). Avisale a sistemas.';
    }
    if (e instanceof PermissionDeniedError) {
        console.warn('[asistente] la clave de IA no tiene permiso para el modelo ' + (modelo || '?') + ' (consola de Anthropic)');
        return 'La cuenta de IA no tiene permiso para usar este modelo. Avisale a sistemas.';
    }
    if (e instanceof PaymentRequiredError) {
        console.warn('[asistente] la cuenta de IA se quedo sin saldo (consola de Anthropic)');
        return 'La cuenta de IA se quedó sin saldo. Avisale a sistemas para que carguen crédito.';
    }
    if (e instanceof NotFoundError) {
        console.warn('[asistente] el modelo ' + (modelo || '?') + ' no existe o no esta habilitado: revisar ASISTENTE_MODELO (Railway > Variables)');
        return 'El modelo de IA configurado no está disponible. Avisale a sistemas.';
    }
    if (e instanceof RateLimitError) {
        return 'Se le pidieron demasiadas cosas a la IA en poco tiempo. Esperá un minuto y probá de nuevo.';
    }
    if (e instanceof ContentTooLargeError) {
        return 'La conversación quedó demasiado grande para mandarla. Empezá una nueva con /nueva.';
    }
    if (e instanceof RequestTimeoutError || e instanceof APIConnectionTimeoutError) {
        return 'La IA tardó demasiado en contestar. Probá de nuevo.';
    }
    if (e instanceof APIConnectionError) {
        return 'No se pudo conectar con la IA. Probá de nuevo en un rato.';
    }
    if (e instanceof OverloadedError) {
        return 'La IA está saturada en este momento. Probá de nuevo en unos minutos.';
    }
    if (e instanceof InternalServerError) {
        return 'La IA tuvo un problema de su lado. Probá de nuevo en un rato.';
    }
    // El detalle (en ingles) ya queda en el log: a la persona no le sirve.
    if (e instanceof BadRequestError) {
        return 'La IA no aceptó el pedido. Probá empezar una conversación nueva con /nueva; si sigue, avisale a sistemas.';
    }
    if (e instanceof APIError) {
        return 'La IA devolvió un error. Probá de nuevo en un rato.';
    }
    if (e instanceof AnthropicError) {
        return 'La respuesta de la IA llegó rota. Probá de nuevo.';
    }
    return 'Pasó algo inesperado y no pude terminar. Probá de nuevo; si sigue, avisale a sistemas.';
}

const CATEGORIAS_RECHAZO: { [k: string]: string } = {
    cyber: 'seguridad informática',
    bio: 'biología',
    frontier_llm: 'desarrollo de modelos de IA',
    general_harms: 'temas sensibles',
    cryptanalysis: 'criptografía',
};

/** El mensaje cuando el filtro de seguridad no deja responder. */
function textoRechazo(detalle: any): string {
    const categoria = detalle && typeof detalle.category === 'string' ? detalle.category : null;
    if (categoria === 'reasoning_extraction') {
        return 'No puedo mostrar mi razonamiento interno. Pedime en cambio un resumen de lo que revisé o hice. No se cambió nada.';
    }
    const tema = categoria && CATEGORIAS_RECHAZO[categoria] ? ' (filtro de seguridad: ' + CATEGORIAS_RECHAZO[categoria] + ')' : '';
    return 'La IA no quiso responder este pedido' + tema + '. No se cambió nada. Probá decirlo de otra forma, enfocado en los viajes.';
}

// ─────────────────────────────── Validar lo que pide el modelo ───────────────────────────────

function esPlano(v: any): boolean {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const NOMBRE_TIPO: { [k: string]: string } = {
    string: 'un texto',
    number: 'un número',
    integer: 'un número entero',
    boolean: 'verdadero o falso',
    array: 'una lista',
    object: 'un objeto',
    null: 'vacío',
};

function describirTipos(tipos: string[]): string {
    return tipos.map((t) => NOMBRE_TIPO[t] || t).join(' o ');
}

function tiposDe(esq: any): string[] {
    if (!esq || typeof esq !== 'object') return [];
    if (typeof esq.type === 'string') return [esq.type];
    if (Array.isArray(esq.type)) return esq.type.filter((t: any) => typeof t === 'string');
    return [];
}

function permiteNull(esq: any): boolean {
    return tiposDe(esq).indexOf('null') >= 0;
}

/** Si `v` es del tipo, tal cual; si no, prueba arreglos chicos y seguros
 *  ("50" -> 50, 9434 -> [9434], 12 -> "12"). */
function ajustarTipo(v: any, tipos: string[]): { ok: boolean; valor?: any } {
    // Primero, coincidencia exacta.
    for (const t of tipos) {
        if (t === 'null' && v === null) return { ok: true, valor: v };
        if (t === 'string' && typeof v === 'string') return { ok: true, valor: v };
        if (t === 'number' && typeof v === 'number' && isFinite(v)) return { ok: true, valor: v };
        if (t === 'integer' && typeof v === 'number' && Number.isInteger(v)) return { ok: true, valor: v };
        if (t === 'boolean' && typeof v === 'boolean') return { ok: true, valor: v };
        if (t === 'array' && Array.isArray(v)) return { ok: true, valor: v };
        if (t === 'object' && esPlano(v)) return { ok: true, valor: v };
    }
    // Despues, arreglos chicos.
    for (const t of tipos) {
        if ((t === 'number' || t === 'integer') && typeof v === 'string') {
            const limpio = v.trim();
            const patron = t === 'integer' ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/;
            if (patron.test(limpio)) return { ok: true, valor: Number(limpio) };
        }
        if (t === 'boolean' && typeof v === 'string') {
            const b = v.trim().toLowerCase();
            if (b === 'true') return { ok: true, valor: true };
            if (b === 'false') return { ok: true, valor: false };
        }
        if (t === 'string' && (typeof v === 'number' || typeof v === 'boolean')) return { ok: true, valor: String(v) };
        if (t === 'array' && v !== null && v !== undefined && !Array.isArray(v)) return { ok: true, valor: [v] };
    }
    return { ok: false };
}

function validarValor(v: any, esq: any, ruta: string, problemas: string[], prof: number): any {
    if (!esq || typeof esq !== 'object' || prof > 8) return v;
    let valor = v;
    const tipos = tiposDe(esq);
    if (tipos.length) {
        const r = ajustarTipo(valor, tipos);
        if (!r.ok) {
            problemas.push('"' + ruta + '" tiene que ser ' + describirTipos(tipos));
            return v;
        }
        valor = r.valor;
    }
    if (Array.isArray(esq.enum) && esq.enum.length) {
        let esta = false;
        for (const opcion of esq.enum) if (opcion === valor) esta = true;
        if (!esta) {
            problemas.push('"' + ruta + '" tiene que ser uno de: ' + esq.enum.map((x: any) => String(x)).join(', '));
            return valor;
        }
    }
    if (Array.isArray(valor) && esPlano(esq.items)) {
        valor = valor.map((x: any, i: number) => validarValor(x, esq.items, ruta + '[' + i + ']', problemas, prof + 1));
    } else if (esPlano(valor) && (esPlano(esq.properties) || Array.isArray(esq.required) || esq.additionalProperties === false)) {
        valor = validarObjeto(valor, esq, ruta, problemas, prof + 1);
    }
    return valor;
}

function validarObjeto(v: any, esq: any, ruta: string, problemas: string[], prof: number): any {
    const donde = ruta ? '"' + ruta + '"' : 'la entrada';
    if (!esPlano(v)) {
        problemas.push(donde + ' tiene que ser un objeto');
        return v;
    }
    const props: any = esPlano(esq && esq.properties) ? esq.properties : {};
    const requeridos: string[] = esq && Array.isArray(esq.required) ? esq.required : [];
    const salida: any = {};
    for (const k of Object.keys(v)) {
        const sub = ruta ? ruta + '.' + k : k;
        const val = v[k];
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
            if (esq && esq.additionalProperties === false) {
                problemas.push('"' + sub + '" no es un dato que acepte esta herramienta');
            } else {
                salida[k] = val;
            }
            continue;
        }
        if (val === null || val === undefined) {
            // Un opcional en null se toma como "no vino" (salvo que el esquema acepte null).
            if (val === null && permiteNull(props[k])) salida[k] = null;
            continue;
        }
        salida[k] = validarValor(val, props[k], sub, problemas, prof + 1);
    }
    // Un obligatorio en null solo vale si el esquema acepta null (arriba quedo en salida).
    for (const k of requeridos) {
        if (salida[k] === undefined) problemas.push('falta "' + (ruta ? ruta + '.' + k : k) + '"');
    }
    return salida;
}

/** Revisa el input contra el esquema de la herramienta: que esten los
 *  obligatorios y que los tipos basicos coincidan (con arreglos chicos, como
 *  "50" -> 50). Devuelve el input limpio para pasarle a la herramienta. */
export function validarEntrada(esquema: EsquemaJson | null | undefined, input: any): { ok: true; valor: any } | { ok: false; error: string } {
    const problemas: string[] = [];
    const valor = validarObjeto(input, esquema || { type: 'object', properties: {} }, '', problemas, 0);
    if (problemas.length) return { ok: false, error: problemas.slice(0, 8).join('; ') };
    return { ok: true, valor };
}

// ─────────────────────────────── Historial ───────────────────────────────

function comoLista(contenido: any): any[] {
    return Array.isArray(contenido) ? contenido : [];
}

/** Lo que se le manda de vuelta a la API de un mensaje del modelo.
 *  Casi siempre es el contenido tal cual. Solo cambia si hubo un respaldo por
 *  rechazo a mitad de la respuesta (bloque 'fallback'): ANTES del ultimo
 *  'fallback' se dejan solo los textos y los bloques 'fallback' (en su lugar);
 *  el thinking y los tool_use de antes del corte no se reenvian, y esos
 *  tool_use no llevan tool_result. Es siempre el mismo calculo, asi que el
 *  pedido sale igual cada vez (no rompe el cache ni el pensamiento). */
export function contenidoParaEnviar(contenido: any[]): any[] {
    let ultimoFallback = -1;
    for (let i = 0; i < contenido.length; i++) {
        if (contenido[i] && contenido[i].type === 'fallback') ultimoFallback = i;
    }
    if (ultimoFallback < 0) return contenido;
    return contenido.filter((b, i) => i >= ultimoFallback || (b && (b.type === 'text' || b.type === 'fallback')));
}

function pedidosDeHerramienta(contenido: any[]): any[] {
    return contenido.filter((b) => b && b.type === 'tool_use' && typeof b.id === 'string');
}

/** El historial guardado, en el formato de la API. */
function aMensajesApi(historial: MensajeGuardado[]): ParamMensaje[] {
    return historial.map((m): ParamMensaje => {
        if (m.rol === 'assistant') {
            const contenido = Array.isArray(m.contenido) ? contenidoParaEnviar(m.contenido) : m.contenido;
            return { role: 'assistant', content: contenido };
        }
        if (m.rol === 'system') return { role: 'system', content: m.contenido };
        return { role: 'user', content: m.contenido };
    });
}

/** El texto que se ve de un mensaje del modelo (sus bloques de texto, juntos). */
function textoVisible(contenido: any[]): string | null {
    let texto = '';
    for (const b of contenido) if (b && b.type === 'text' && typeof b.text === 'string') texto += b.text;
    texto = texto.trim();
    return texto ? texto : null;
}

function resultadoError(id: string, texto: string): BloqueResultado {
    return { type: 'tool_result', tool_use_id: id, content: texto || 'Error.', is_error: true };
}

/** Copia limpia (como queda guardada en la base), sin propiedades ocultas del SDK. */
function clonar<T>(v: T): T {
    return JSON.parse(JSON.stringify(v === undefined ? null : v));
}

/** Tamanio de la conversacion en tokens segun la respuesta: lo que entro sin
 *  cache + lo que se escribio en cache + lo que se leyo de cache. */
function tamanioContexto(usage: any): number {
    if (!usage) return 0;
    return (Number(usage.input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0);
}

/** Cuando no hay un tamanio conocido (p. ej. el servidor se reinicio), una
 *  cuenta gruesa: 4 letras por token. Da de mas, que es lo seguro. */
function estimarTokens(historial: MensajeGuardado[]): number {
    try {
        return Math.ceil(JSON.stringify(historial.map((m) => m.contenido)).length / 4);
    } catch (e) {
        return 0;
    }
}

/** Ultimo tamanio conocido de cada conversacion (en memoria; se pierde al reiniciar). */
const contextoPorSesion = new Map<string, number>();

function recordarContexto(sesionId: string, tokens: number): void {
    contextoPorSesion.delete(sesionId);
    contextoPorSesion.set(sesionId, tokens);
    if (contextoPorSesion.size > 1000) {
        const masVieja = contextoPorSesion.keys().next().value;
        if (masVieja !== undefined) contextoPorSesion.delete(masVieja);
    }
}

function enMiles(tokens: number): string {
    return String(Math.round(tokens / 1000));
}

// ─────────────────────────────── Correr herramientas ───────────────────────────────

type Espera<T> = { tipo: 'ok'; valor: T } | { tipo: 'error'; error: any } | { tipo: 'cancelado' } | { tipo: 'tiempo' };

/** Espera un trabajo, pero deja de esperar si la persona cancela o si tarda
 *  demasiado. (El trabajo puede seguir de fondo: las herramientas no escriben
 *  en la base, asi que no hay nada a medias.) */
function esperarConCorte<T>(trabajo: Promise<T>, signal: AbortSignal | undefined, ms: number): Promise<Espera<T>> {
    return new Promise((resolver) => {
        let listo = false;
        let reloj: ReturnType<typeof setTimeout> | null = null;
        const alCancelar = (): void => terminar({ tipo: 'cancelado' });
        const terminar = (r: Espera<T>): void => {
            if (listo) return;
            listo = true;
            if (reloj) clearTimeout(reloj);
            if (signal) signal.removeEventListener('abort', alCancelar);
            resolver(r);
        };
        if (signal) {
            if (signal.aborted) { terminar({ tipo: 'cancelado' }); return; }
            signal.addEventListener('abort', alCancelar);
        }
        reloj = setTimeout(() => terminar({ tipo: 'tiempo' }), ms);
        trabajo.then((valor) => terminar({ tipo: 'ok', valor }), (error) => terminar({ tipo: 'error', error }));
    });
}

function etiquetaSegura(h: Herramienta, input: any): string {
    try {
        const t = h.etiqueta(input);
        return t ? String(t).slice(0, 200) : h.nombre;
    } catch (e) {
        return h.nombre;
    }
}

/** Lo que se ve en la consola cuando una herramienta dice que no pudo: el
 *  texto tal cual si es para la persona; si trae rutas, codigos o mensajes
 *  del sistema en crudo, una frase simple (el detalle lo recibe el modelo). */
function resumenDeFalla(texto: string): string {
    const tecnico = /\/api\/|respondi[oó] \d{3}|https?:\/\/|Error:|Prisma|prisma\.|fetch failed|ECONN|ETIMEDOUT|\bnull\b|undefined|is not|Cannot /.test(texto);
    return tecnico ? 'el sistema no lo aceptó (lo reviso y te cuento)' : texto;
}

function resumenOk(datos: any): string {
    if (Array.isArray(datos)) return datos.length + (datos.length === 1 ? ' resultado' : ' resultados');
    if (datos && typeof datos === 'object') {
        if (datos.propuesta) return 'Propuesta lista: falta que toques Aplicar';
        if (Array.isArray(datos.resultados)) return datos.resultados.length + ' resultados';
        if (datos._recortado) return 'Listo (resultado recortado)';
    }
    return 'Listo';
}

/** Corre lo que pidio el modelo y arma UN tool_result por cada tool_use, en el
 *  mismo orden. Las de lectura van todas juntas; las de propuesta, de a una.
 *  Nunca tira: cualquier falla vuelve como tool_result con is_error. */
async function correrHerramientas(
    pedidos: any[],
    ctx: ContextoAsistente,
    emitir: (e: EventoConsola) => void,
    signal: AbortSignal | undefined,
): Promise<BloqueResultado[]> {
    const resultados: BloqueResultado[] = pedidos.map((b) => resultadoError(b.id, CANCELADO));

    const correrUna = async (i: number): Promise<void> => {
        const b = pedidos[i];
        const nombre = String(b.name || '');
        const h = herramientaPorNombre(nombre);
        emitir({ tipo: 'herramienta', id: b.id, nombre, etiqueta: h ? etiquetaSegura(h, b.input) : nombre });
        const terminar = (r: BloqueResultado, ok: boolean, resumen: string): void => {
            resultados[i] = r;
            emitir({ tipo: 'herramienta_fin', id: b.id, nombre, ok, resumen: resumen.slice(0, 200) });
        };
        if (signal && signal.aborted) return terminar(resultadoError(b.id, CANCELADO), false, CANCELADO);
        if (!h) {
            const texto = 'No existe la herramienta "' + nombre + '".';
            return terminar(resultadoError(b.id, texto), false, 'no pude hacer ese paso');
        }
        const v = validarEntrada(h.esquema, b.input);
        if (!v.ok) {
            const texto = 'Entrada inválida: ' + v.error;
            return terminar(resultadoError(b.id, texto), false, 'pedí mal los datos; lo corrijo');
        }
        // Cada herramienta recibe su propio "proponer": si se la deja de esperar
        // (cancelar o tiempo), una propuesta que llegue tarde NO se guarda (el
        // modelo ya recibio "cancelado" y nadie la pidio terminar).
        let dejada = false;
        const ctxHerramienta: ContextoAsistente = {
            ...ctx,
            proponer: (borrador) => {
                if (dejada || (signal && signal.aborted)) {
                    return Promise.reject(new Error('El pedido se cortó: no se guardó la propuesta'));
                }
                return ctx.proponer(borrador);
            },
        };
        const espera = await esperarConCorte<ResultadoHerramienta>(
            Promise.resolve().then(() => h.ejecutar(v.valor, ctxHerramienta)),
            signal,
            TIEMPO_MAX_HERRAMIENTA_MS,
        );
        if (espera.tipo !== 'ok' && espera.tipo !== 'error') dejada = true;
        if (espera.tipo === 'cancelado') return terminar(resultadoError(b.id, CANCELADO), false, CANCELADO);
        if (espera.tipo === 'tiempo') {
            const texto = 'La herramienta tardó más de ' + Math.round(TIEMPO_MAX_HERRAMIENTA_MS / 60000) + ' minutos y se dejó de esperar.';
            return terminar(resultadoError(b.id, texto), false, 'tardó demasiado y lo dejé');
        }
        if (espera.tipo === 'error') {
            console.error('[asistente] la herramienta ' + nombre + ' tiro un error:', describirError(espera.error));
            const texto = 'La herramienta falló: ' + describirError(espera.error);
            return terminar(resultadoError(b.id, texto), false, 'no pude leer esos datos (el detalle quedó en el registro)');
        }
        const r = espera.valor;
        if (!r || typeof r !== 'object') {
            const texto = 'La herramienta no devolvió nada.';
            return terminar(resultadoError(b.id, texto), false, 'no pude hacer ese paso');
        }
        if (!r.ok) {
            const texto = r.error ? String(r.error) : 'La herramienta no pudo hacerlo (no dijo por qué).';
            return terminar(resultadoError(b.id, texto), false, resumenDeFalla(texto));
        }
        let contenido: string;
        try {
            contenido = r.datos === undefined ? '{"ok":true}' : (JSON.stringify(recortar(r.datos)) || 'null');
        } catch (e) {
            contenido = JSON.stringify({ nota: 'No se pudo armar el resultado: ' + describirError(e) });
        }
        terminar({ type: 'tool_result', tool_use_id: b.id, content: contenido }, true, resumenOk(r.datos));
    };

    const lecturas: number[] = [];
    const propuestas: number[] = [];
    pedidos.forEach((b, i) => {
        const h = herramientaPorNombre(String(b.name || ''));
        if (h && h.tipo === 'propuesta') propuestas.push(i);
        else lecturas.push(i);
    });
    await Promise.all(lecturas.map((i) => correrUna(i).catch((e) => {
        resultados[i] = resultadoError(pedidos[i].id, 'La herramienta falló: ' + describirError(e));
    })));
    for (const i of propuestas) {
        try {
            await correrUna(i);
        } catch (e) {
            resultados[i] = resultadoError(pedidos[i].id, 'La herramienta falló: ' + describirError(e));
        }
    }
    return resultados;
}

// ─────────────────────────────── El turno ───────────────────────────────

/** Conversaciones con un turno corriendo ahora (para no mezclar dos a la vez). */
const turnosEnCurso = new Set<string>();

/** Si el turno anterior quedo cortado, lo deja bien armado (solo agregando):
 *  - el modelo pidio herramientas y no quedo la respuesta: se agregan los
 *    tool_result con error;
 *  - quedo el contexto del turno ('system') sin respuesta del modelo: se
 *    agrega una respuesta corta "(se corto)". */
async function arreglarFinal(
    historial: MensajeGuardado[],
    guardar: (m: { rol: RolMensaje; contenido: any; visible?: string | null }) => Promise<void>,
): Promise<void> {
    const ultimo = historial[historial.length - 1];
    if (!ultimo) return;
    if (ultimo.rol === 'assistant') {
        const pendientes = pedidosDeHerramienta(contenidoParaEnviar(comoLista(ultimo.contenido)));
        if (pendientes.length) {
            await guardar({
                rol: 'user',
                contenido: pendientes.map((b) => resultadoError(b.id, 'No se terminó de ejecutar: el pedido anterior se cortó antes.')),
                visible: null,
            });
        }
        return;
    }
    if (ultimo.rol === 'system') {
        await guardar({ rol: 'assistant', contenido: [{ type: 'text', text: '(Esta respuesta se cortó antes de terminar.)' }], visible: null });
    }
}

async function ponerTituloSiFalta(almacen: AlmacenAsistente, sesionId: string, texto: string): Promise<void> {
    try {
        const s = await almacen.obtenerSesion(sesionId);
        if (!s || (s.titulo && s.titulo.trim())) return;
        let titulo = texto.replace(/\s+/g, ' ').trim();
        if (titulo.length > 60) titulo = titulo.slice(0, 57).trim() + '…';
        if (titulo) await almacen.renombrarSesion(sesionId, titulo);
    } catch (e) {
        // No es grave: la conversacion queda sin titulo.
    }
}

/** Un pedido de la persona, de punta a punta. Nunca tira: los problemas salen
 *  como { tipo: 'error' } y siempre termina con { tipo: 'fin', motivo, uso }.
 *  Motivos: fin, max_tokens, rechazo, cancelado, error, tope, contexto_lleno,
 *  sin_clave, apagado, limite_diario, ocupado, vacio, muy_largo.
 *  uso: entrada = tokens que no salieron del cache (incluye lo escrito en
 *  cache), salida = tokens escritos por el modelo (con el pensamiento),
 *  cacheLeido = tokens leidos del cache; sumados en todas las vueltas. */
export async function ejecutarTurno(op: {
    ctx: ContextoAsistente;
    almacen: AlmacenAsistente;
    texto: string;
    emitir: (e: EventoConsola) => void;
    signal?: AbortSignal;
    llamarModelo?: LlamadorModelo;
    /** Lo que se ve del pedido al reabrir la conversacion (si no viene, el texto). */
    visible?: string | null;
}): Promise<void> {
    const { ctx, almacen, signal } = op;
    const emitir = (e: EventoConsola): void => {
        try {
            op.emitir(e);
        } catch (err) {
            // La consola se cerro o fallo: el turno sigue igual.
        }
    };
    // costoUsd: lo que costo el turno en dolares (todas las llamadas a la IA)
    const uso = { entrada: 0, salida: 0, cacheLeido: 0, costoUsd: 0 };
    const conf = configuracionAsistente();

    if (turnosEnCurso.has(ctx.sesionId)) {
        emitir({ tipo: 'error', texto: 'Ya estoy trabajando en un pedido de esta conversación. Esperá a que termine o tocá Detener (Esc).' });
        emitir({ tipo: 'fin', motivo: 'ocupado', uso });
        return;
    }
    turnosEnCurso.add(ctx.sesionId);

    let motivo = 'fin';
    try {
        motivo = await correrTurno();
    } catch (e) {
        if (fueCancelado(e, signal)) {
            motivo = 'cancelado';
        } else {
            console.error('[asistente] error en el turno:', describirError(e));
            emitir({ tipo: 'error', texto: traducirError(e, conf.modelo) });
            motivo = 'error';
        }
    } finally {
        turnosEnCurso.delete(ctx.sesionId);
        emitir({ tipo: 'fin', motivo, uso });
    }

    async function correrTurno(): Promise<string> {
        if (!conf.activo) {
            console.warn('[asistente] apagado: ASISTENTE_ACTIVO (Railway > Variables)');
            emitir({ tipo: 'error', texto: 'El asistente está apagado por ahora. Avisale a sistemas si lo necesitás.' });
            return 'apagado';
        }
        const llamar: LlamadorModelo | null = op.llamarModelo || (conf.tieneClave ? llamarModeloConSdk : null);
        if (!llamar) {
            console.warn('[asistente] falta ANTHROPIC_API_KEY (Railway > Variables)');
            emitir({ tipo: 'error', texto: 'Falta configurar la clave de la IA. Avisale a sistemas.' });
            return 'sin_clave';
        }
        if (signal && signal.aborted) return 'cancelado';

        const texto = String(op.texto === undefined || op.texto === null ? '' : op.texto).trim();
        if (!texto) {
            emitir({ tipo: 'error', texto: 'No escribiste nada. Contame qué necesitás.' });
            return 'vacio';
        }
        if (texto.length > MAX_TEXTO) {
            emitir({ tipo: 'error', texto: 'El mensaje es muy largo (más de ' + MAX_TEXTO.toLocaleString('es-AR') + ' letras). Si es una planilla, subila como archivo.' });
            return 'muy_largo';
        }

        const usadosHoy = await almacen.mensajesDeHoy(ctx.usuario);
        if (usadosHoy >= conf.limiteDiario) {
            emitir({ tipo: 'error', texto: 'Llegaste al límite de ' + conf.limiteDiario + ' mensajes por día. Mañana se renueva.' });
            return 'limite_diario';
        }

        // El historial, y todo lo que se agrega se guarda Y se suma a la copia local.
        const historial: MensajeGuardado[] = (await almacen.mensajesParaApi(ctx.sesionId)).slice();
        const guardar = async (m: {
            rol: RolMensaje;
            contenido: any;
            visible?: string | null;
            tokensEntrada?: number | null;
            tokensSalida?: number | null;
            costoUsd?: number | null;
            modelo?: string | null;
        }): Promise<void> => {
            const copia = { ...m, contenido: clonar(m.contenido) };
            await almacen.agregarMensaje(ctx.sesionId, copia);
            historial.push({ rol: copia.rol, contenido: copia.contenido });
        };
        await arreglarFinal(historial, guardar);

        const conocido = contextoPorSesion.get(ctx.sesionId);
        const tamanioPrevio = conocido !== undefined ? conocido : estimarTokens(historial);
        if (tamanioPrevio > TOPE_CONTEXTO) {
            console.warn('[asistente] conversacion ' + ctx.sesionId + ' llena: unos ' + enMiles(tamanioPrevio) + ' mil tokens');
            emitir({ tipo: 'error', texto: 'Esta conversación ya es demasiado larga para seguir. Empezá una nueva con /nueva.' });
            return 'contexto_lleno';
        }

        // El pedido de la persona y, pegado, el contexto del turno (fecha, quien pregunta).
        const visible = op.visible && String(op.visible).trim() ? String(op.visible).trim() : texto;
        await guardar({ rol: 'user', contenido: texto, visible });
        const contexto = contextoDelTurno(ctx.usuario, ctx.hoy);
        if (contexto && contexto.trim()) await guardar({ rol: 'system', contenido: contexto, visible: null });
        await ponerTituloSiFalta(almacen, ctx.sesionId, texto);

        const herramientas = convertirHerramientas();
        let avisoLargo = false;
        let huboTexto = false;
        let ultimaLetra = '\n';
        // Lo que ya se cobro y todavia no quedo guardado con una respuesta
        let costoSinGuardar = 0;

        for (let vuelta = 1; ; vuelta++) {
            if (signal && signal.aborted) return 'cancelado';
            if (vuelta > TOPE_VUELTAS) {
                emitir({ tipo: 'aviso', texto: 'Llegué al tope de ' + TOPE_VUELTAS + ' pasos para este pedido. Escribí "seguí" para que continúe donde quedó.' });
                return 'tope';
            }
            const tamanio = contextoPorSesion.get(ctx.sesionId);
            if (tamanio !== undefined && tamanio > TOPE_CONTEXTO) {
                console.warn('[asistente] conversacion ' + ctx.sesionId + ' llena: unos ' + enMiles(tamanio) + ' mil tokens');
                emitir({ tipo: 'error', texto: 'Esta conversación ya es demasiado larga para seguir. Empezá una nueva con /nueva.' });
                return 'contexto_lleno';
            }

            // Texto en vivo. Si ya se habia mostrado texto en una vuelta anterior, se separa con un renglon.
            let primerTrozo = true;
            let letrasDelIntento = 0;
            const huboTextoAntes = huboTexto;
            const ultimaLetraAntes = ultimaLetra;
            const alTexto = (delta: string): void => {
                if (!delta) return;
                if (primerTrozo) {
                    primerTrozo = false;
                    if (huboTexto && ultimaLetra !== '\n') emitir({ tipo: 'texto', texto: '\n\n' });
                }
                huboTexto = true;
                ultimaLetra = delta.charAt(delta.length - 1);
                letrasDelIntento += delta.length;
                emitir({ tipo: 'texto', texto: delta });
            };
            // Si la respuesta llega rota y se pide de nuevo: la consola borra lo
            // que mostro de este intento y se arranca como si no hubiera llegado nada.
            const alReintentar = (): void => {
                if (letrasDelIntento > 0) emitir({ tipo: 'texto_reiniciar', letras: letrasDelIntento });
                letrasDelIntento = 0;
                primerTrozo = true;
                huboTexto = huboTextoAntes;
                ultimaLetra = ultimaLetraAntes;
            };

            const pedido = armarPedido(conf, aMensajesApi(historial), herramientas);
            let respuesta: any;
            try {
                respuesta = await llamarConReintentos(llamar, pedido, alTexto, signal, emitir, alReintentar);
            } catch (e) {
                if (fueCancelado(e, signal)) return 'cancelado';
                console.error('[asistente] error de la IA:', describirError(e));
                emitir({ tipo: 'error', texto: traducirError(e, conf.modelo) });
                return 'error';
            }

            const usage = respuesta && respuesta.usage;
            // Lo que costo esta llamada, en dolares. Se avisa en vivo (la consola
            // va sumando) y se guarda con la respuesta. Si la respuesta no se
            // guarda (rechazo, vacia), su costo pasa a la proxima que se guarde.
            const costo = costoDeRespuesta(respuesta, conf.modelo);
            uso.costoUsd += costo.usd;
            costoSinGuardar += costo.usd;
            emitir({ tipo: 'costo', usd: uso.costoUsd, ultimo: costo.usd, modelo: costo.modelo });
            uso.entrada += (Number(usage && usage.input_tokens) || 0) + (Number(usage && usage.cache_creation_input_tokens) || 0);
            uso.salida += Number(usage && usage.output_tokens) || 0;
            uso.cacheLeido += Number(usage && usage.cache_read_input_tokens) || 0;
            const tokens = tamanioContexto(usage);
            if (tokens > 0) recordarContexto(ctx.sesionId, tokens);
            if (tokens > AVISO_CONTEXTO && !avisoLargo) {
                avisoLargo = true;
                emitir({ tipo: 'aviso', texto: 'Esta conversación ya es muy larga. Conviene empezar una nueva con /nueva: voy a andar más rápido y gasta menos.' });
            }

            const stop: string | null = respuesta && typeof respuesta.stop_reason === 'string' ? respuesta.stop_reason : null;
            if (stop === 'refusal') {
                // Lo que haya llegado queda incompleto: no se guarda.
                emitir({ tipo: 'error', texto: textoRechazo(respuesta.stop_details) });
                return 'rechazo';
            }

            const contenido: any[] = clonar(comoLista(respuesta && respuesta.content));
            if (!contenido.length) {
                // Un mensaje vacio rompe el pedido siguiente: no se guarda.
                if (stop === 'max_tokens') {
                    emitir({ tipo: 'aviso', texto: 'La respuesta quedó cortada porque era muy larga. Pedime lo mismo por partes.' });
                    return 'max_tokens';
                }
                return 'fin';
            }

            const pedidos = pedidosDeHerramienta(contenidoParaEnviar(contenido));
            await guardar({
                rol: 'assistant',
                contenido,
                visible: textoVisible(contenido),
                tokensEntrada: tokens || null,
                tokensSalida: Number(usage && usage.output_tokens) || null,
                costoUsd: costoSinGuardar,
                modelo: costo.modelo,
            });
            costoSinGuardar = 0;

            if (!pedidos.length) {
                if (stop === 'pause_turn') continue;   // el modelo pidio seguir: se vuelve a llamar igual
                if (stop === 'max_tokens') {
                    emitir({ tipo: 'aviso', texto: 'La respuesta quedó cortada porque era muy larga. Pedime que siga, o lo mismo por partes.' });
                    return 'max_tokens';
                }
                if (stop === 'model_context_window_exceeded') {
                    emitir({ tipo: 'aviso', texto: 'La conversación se llenó. Empezá una nueva con /nueva.' });
                    return 'contexto_lleno';
                }
                return 'fin';
            }

            // Pidio herramientas. Si la respuesta se corto, el pedido puede venir a medias: no se corre.
            if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') {
                await guardar({
                    rol: 'user',
                    contenido: pedidos.map((b) => resultadoError(b.id, 'No se ejecutó: el pedido llegó cortado porque la respuesta fue demasiado larga. Pedí menos cosas por vez.')),
                    visible: null,
                });
                emitir({ tipo: 'aviso', texto: 'La respuesta quedó cortada porque era muy larga. Pedime lo mismo por partes.' });
                return stop === 'max_tokens' ? 'max_tokens' : 'contexto_lleno';
            }
            if (vuelta >= TOPE_VUELTAS) {
                await guardar({
                    rol: 'user',
                    contenido: pedidos.map((b) => resultadoError(b.id, 'No se ejecutó: se llegó al tope de ' + TOPE_VUELTAS + ' pasos para un pedido. Si la persona escribe "seguí", se continúa desde acá.')),
                    visible: null,
                });
                emitir({ tipo: 'aviso', texto: 'Llegué al tope de ' + TOPE_VUELTAS + ' pasos para este pedido. Escribí "seguí" para que continúe donde quedó.' });
                return 'tope';
            }

            const resultados = await correrHerramientas(pedidos, ctx, emitir, signal);
            await guardar({ rol: 'user', contenido: resultados, visible: null });
            if (signal && signal.aborted) return 'cancelado';
        }
    }
}
