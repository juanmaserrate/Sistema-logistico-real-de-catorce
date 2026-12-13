/* ============================================================================
 * ASISTENTE IA DE VIAJES: EL CONTRATO COMUN
 * ============================================================================
 * Fase Base (agente 1). Todos los archivos de src/asistente/ usan estos tipos.
 * NO se cambian: si una pieza necesita algo mas, lo agrega en su propio archivo.
 *
 * La idea general: una consola en la web donde la persona pide en castellano
 * cosas sobre los viajes. El modelo LEE el sistema con herramientas y, cuando
 * hay que cambiar algo, arma una PROPUESTA ("antes -> despues"). La propuesta
 * se aplica solo cuando la persona toca "Aplicar"; el modelo nunca la aplica.
 * ========================================================================= */

import type { PrismaClient } from '@prisma/client';

/** JSON Schema del input de una herramienta (lo que ve el modelo). */
export type EsquemaJson = {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
    additionalProperties?: boolean;
};

/** Quien esta usando la consola. */
export interface UsuarioAsistente {
    id: string | null;
    nombre: string;
    rol: string | null;
}

/** Acceso a los endpoints que ya existen en src/index.ts.
 *  Agrega la clave de servicio y el actor; tira un Error claro si la respuesta
 *  viene con status >= 400. */
export interface PuenteAdmin {
    get(ruta: string, query?: Record<string, string | number | boolean | null | undefined>): Promise<any>;
    post(ruta: string, cuerpo?: any): Promise<any>;
    /** Para endpoints que devuelven un archivo, p. ej. el Excel de /api/v1/trips/export-xlsx */
    postArchivo(ruta: string, cuerpo?: any): Promise<Buffer>;
}

/** Un archivo que la persona subio a la consola (Excel, planilla, etc.). */
export interface ArchivoSubido {
    id: string;
    nombre: string;
    bytes: Buffer;
    subidoPor: string;
    subidoEn: Date;
}

/** Un cambio puntual, campo por campo: lo que hay y lo que quedaria. */
export interface CambioPropuesto {
    viaje?: number | null;
    parada?: string | null;
    campo: string;
    antes: any;
    despues: any;
}

/** Un paso de lo que se corre al aplicar.
 *  Al aplicar: POST ruta con { ...cuerpo, key, dryRun: false } si conDryRun,
 *  o { ...cuerpo, key } si no. */
export interface PasoDelPlan {
    ruta: string;
    cuerpo: any;
    conDryRun: boolean;
    descripcion: string;
}

/** Lo que arma una herramienta "proponer_*" antes de guardarla. */
export interface BorradorPropuesta {
    titulo: string;
    resumen: string;
    viajes: number[];
    cambios: CambioPropuesto[];
    efectoPlata?: number | null;
    riesgo: 'bajo' | 'medio' | 'alto';
    /** p. ej. 'BORRAR #10623': hay que escribirlo exacto para aplicar */
    requiereTexto?: string | null;
    plan: PasoDelPlan[];
    simulacion?: any;
}

export type EstadoPropuesta = 'pendiente' | 'aplicada' | 'descartada' | 'vencida' | 'fallida';

/** Lo que se le muestra a la consola de una propuesta (sin el plan interno). */
export interface PropuestaPublica {
    id: string;
    titulo: string;
    resumen: string;
    viajes: number[];
    cambios: CambioPropuesto[];
    efectoPlata: number | null;
    riesgo: 'bajo' | 'medio' | 'alto';
    requiereTexto: string | null;
    estado: EstadoPropuesta;
    creadaEn: string;
    venceEn: string;
    resultado: string | null;
}

/** La propuesta completa, como se guarda. */
export interface Propuesta extends PropuestaPublica {
    sesionId: string;
    creadaPor: string;
    plan: PasoDelPlan[];
    /** foto de como estaban los viajes al proponer */
    huella: string;
    simulacion: any;
    aplicadaPor: string | null;
    aplicadaEn: string | null;
}

/** Lo que recibe cada herramienta al ejecutarse. */
export interface ContextoAsistente {
    prisma: PrismaClient;
    usuario: UsuarioAsistente;
    sesionId: string;
    puente: PuenteAdmin;
    /** YYYY-MM-DD en Buenos Aires */
    hoy: string;
    obtenerArchivo(id: string): ArchivoSubido | null;
    /** guarda la propuesta y avisa a la consola; NO la aplica */
    proponer(borrador: BorradorPropuesta): Promise<PropuestaPublica>;
    /** linea de progreso en la consola */
    avisar(texto: string): void;
}

export interface ResultadoHerramienta {
    ok: boolean;
    datos?: any;
    error?: string;
}

export interface Herramienta {
    /** snake_case ascii, unico */
    nombre: string;
    /** para el modelo: que hace, cuando usarla, que devuelve (castellano) */
    descripcion: string;
    /** JSON Schema del input */
    esquema: EsquemaJson;
    tipo: 'lectura' | 'propuesta';
    /** frase corta para la consola: "Leyendo el viaje #9434" */
    etiqueta(input: any): string;
    ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta>;
}

/** Lo que el servidor le manda a la consola mientras trabaja. */
export type EventoConsola =
    | { tipo: 'sesion'; sesionId: string }
    | { tipo: 'texto'; texto: string }
    /** la respuesta que venia llegando se corto y se pide de nuevo: la consola
     *  borra las ultimas `letras` que mostro de ese intento (si no, se veria repetido) */
    | { tipo: 'texto_reiniciar'; letras: number }
    | { tipo: 'herramienta'; id: string; nombre: string; etiqueta: string }
    | { tipo: 'herramienta_fin'; id: string; nombre: string; ok: boolean; resumen?: string }
    | { tipo: 'propuesta'; propuesta: PropuestaPublica }
    | { tipo: 'aviso'; texto: string }
    | { tipo: 'error'; texto: string }
    /** Lo que va costando el turno en dolares (usd = acumulado, ultimo = la llamada recien hecha) */
    | { tipo: 'costo'; usd: number; ultimo: number; modelo: string | null }
    | { tipo: 'fin'; motivo: string; uso?: { entrada: number; salida: number; cacheLeido: number; costoUsd?: number } };

export type RolMensaje = 'user' | 'assistant' | 'system';

export interface SesionResumen {
    id: string;
    titulo: string | null;
    usuario: string;
    creadaEn: string;
    actualizadaEn: string;
    /** Cuando se fijo arriba (null = no esta fijada) */
    fijadaEn?: string | null;
    usuarioId?: string | null;
}

/** Lo gastado en la IA, en dolares. */
export interface GastoAsistente {
    hoyVos: number;
    mesVos: number;
    hoyTodos: number;
    mesTodos: number;
    /** Todo lo gastado desde que existe el asistente, de todos */
    total: number;
    /** De la conversacion pedida (null si no se pidio) */
    conversacion: number | null;
}

/** Donde se guardan sesiones, mensajes y propuestas (Prisma en produccion,
 *  memoria en las pruebas). */
export interface AlmacenAsistente {
    crearSesion(usuario: UsuarioAsistente, titulo?: string | null): Promise<SesionResumen>;
    listarSesiones(usuario: UsuarioAsistente, limite?: number): Promise<SesionResumen[]>;
    obtenerSesion(id: string): Promise<(SesionResumen & { usuarioId: string | null }) | null>;
    /** Las conversaciones de TODOS (Claudio las muestra a todos): las fijadas
     *  primero, despues la ultima tocada. */
    listarTodas(limite?: number): Promise<SesionResumen[]>;
    renombrarSesion(id: string, titulo: string): Promise<void>;
    /** Fija o desfija. No cambia la fecha de actualizacion (no la mueve en la lista). */
    fijarSesion(id: string, fijada: boolean): Promise<void>;
    /** en orden, contenido tal cual se guardo */
    mensajesParaApi(sesionId: string): Promise<Array<{ rol: RolMensaje; contenido: any }>>;
    mensajesVisibles(sesionId: string): Promise<Array<{ rol: RolMensaje; texto: string; creadoEn: string }>>;
    agregarMensaje(sesionId: string, m: {
        rol: RolMensaje;
        contenido: any;
        visible?: string | null;
        tokensEntrada?: number | null;
        tokensSalida?: number | null;
        costoUsd?: number | null;
        modelo?: string | null;
    }): Promise<void>;
    /** mensajes rol user de hoy (Buenos Aires), para el limite diario */
    mensajesDeHoy(usuario: UsuarioAsistente): Promise<number>;
    /** Lo gastado en dolares: de la persona hoy y en el mes, de todos hoy y
     *  en el mes, y de una conversacion si se pasa su id. */
    gasto(usuario: UsuarioAsistente, sesionId?: string | null): Promise<GastoAsistente>;
    guardarPropuesta(p: Propuesta): Promise<void>;
    obtenerPropuesta(id: string): Promise<Propuesta | null>;
    actualizarPropuesta(id: string, cambios: {
        estado?: EstadoPropuesta;
        resultado?: string | null;
        aplicadaPor?: string | null;
        aplicadaEn?: string | null;
    }): Promise<void>;
    /** La toma para aplicarla: si sigue 'pendiente' la pasa a 'fallida' con
     *  `resultado` (un aviso de "se estaba aplicando"), en UNA sola operacion
     *  que gana una sola vez aunque haya dos clics o dos servidores. true = la
     *  tomo este pedido; false = ya la habia tomado otro (o no estaba pendiente). */
    tomarParaAplicar(id: string, resultado: string): Promise<boolean>;
    propuestasDeSesion(sesionId: string): Promise<PropuestaPublica[]>;
}
