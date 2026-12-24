import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AL_DIA, Canal, type Socket } from "./canal";

/** Un servidor de mentira: guarda lo que le mandan y habla cuando se le dice. */
class SocketFalso implements Socket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly mandado: Record<string, unknown>[] = [];
  cerrado = false;
  /** Con la conexión rota: ni contesta ni avisa. */
  mudo = false;
  send(texto: string): void {
    const m = JSON.parse(texto) as Record<string, unknown>;
    this.mandado.push(m);
    if (m["type"] === "ping" && !this.mudo) queueMicrotask(() => { this.dice({ type: "pong" }); });
  }
  close(): void { this.cerrado = true; }

  listo(): void { this.onopen?.(); this.dice({ type: "ready" }); }
  dice(m: object): void { this.onmessage?.({ data: JSON.stringify(m) }); }
  evento(event: string, data: object = {}, lineId = "l1"): void { this.dice({ type: "event", event, data, lineId }); }
  get suscrito(): unknown { return this.mandado.filter((m) => m["type"] === "subscribe").at(-1)?.["filters"]; }
}

const MENSAJES = { events: ["message.received", "poll.*"], lines: ["l1"] };
const CAIDAS = { events: ["session.*"], lines: [] };

let sockets: SocketFalso[];
let sinServidor = false;
const canal = (): Canal => new Canal({
  pedirUrl: async () => { if (sinServidor) throw new Error("sin billete"); return "ws://x"; },
  abrir: () => { const s = new SocketFalso(); sockets.push(s); return s; },
});
const pasan = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => { vi.useFakeTimers(); sockets = []; sinServidor = false; });
afterEach(() => { vi.useRealTimers(); });

describe("un socket para toda la pestaña", () => {
  it("todos comparten uno, y se pide la suma de lo que quiere cada uno", async () => {
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    c.escuchar(CAIDAS, () => {});
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    expect(sockets).toHaveLength(1);
    sockets[0]!.listo();
    // Lo repetido una vez: pedir lo mismo dos veces no trae más.
    expect(sockets[0]!.suscrito).toHaveLength(2);
    expect(sockets[0]!.suscrito).toEqual(expect.arrayContaining([
      { events: ["message.received", "poll.*"], lines: ["l1"] }, { events: ["session.*"], lines: [] },
    ]));
  });

  it("a cada uno le llega lo suyo", async () => {
    const c = canal();
    const mensajes: string[] = [];
    const caidas: string[] = [];
    c.escuchar(MENSAJES, (e) => { mensajes.push(e); });
    c.escuchar(CAIDAS, (e) => { caidas.push(e); });
    await pasan(0);
    const s = sockets[0]!;
    s.listo();
    s.evento("message.received");
    s.evento("poll.vote");
    s.evento("message.received", {}, "otra-linea");
    s.evento("session.disconnected", {}, "otra-linea");
    expect(mensajes).toEqual([AL_DIA, "message.received", "poll.vote"]);
    expect(caidas).toEqual([AL_DIA, "session.disconnected"]);
  });

  it("cambiar de pantalla no lo cierra; irse del todo, sí", async () => {
    const c = canal();
    const dejar = c.escuchar(MENSAJES, () => {});
    await pasan(0);
    sockets[0]!.listo();
    dejar();
    await pasan(1000);
    const dejarOtra = c.escuchar(CAIDAS, () => {});
    await pasan(60_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.cerrado).toBe(false);
    expect(sockets[0]!.suscrito).toEqual([{ events: ["session.*"], lines: [] }]);
    dejarOtra();
    await pasan(6000);
    expect(sockets[0]!.cerrado).toBe(true);
    expect(c.conectado).toBe(false);
  });

  it("quien llega tarde puede recibir lo de los últimos segundos", async () => {
    // Lo que entró mientras el servidor preparaba la conversación que se abre.
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    sockets[0]!.listo();
    sockets[0]!.evento("message.received", { n: 1 });
    await pasan(20_000);
    sockets[0]!.evento("message.received", { n: 2 });
    const vistos: unknown[] = [];
    c.escuchar(MENSAJES, (_e, d) => { vistos.push(d["n"]); }, { recientes: true });
    expect(vistos).toEqual([2]);
    // Y quien no lo pide, no: un aviso sonaría dos veces.
    const avisos: unknown[] = [];
    c.escuchar(MENSAJES, (_e, d) => { avisos.push(d["n"]); });
    expect(avisos).toEqual([]);
  });
});

describe("abrir otra línea con el socket ya puesto", () => {
  /** El servidor confirma el último pedido, repitiéndolo. */
  const confirma = (s: SocketFalso): void => { s.dice({ type: "subscribed", filters: s.suscrito }); };
  const anotar = (vistos: unknown[]) => (e: string, d: Record<string, unknown>): void => {
    if (e === AL_DIA) vistos.push(d["primera"]);
  };

  it("se pone al día cuando el servidor empieza a mandarle lo suyo, no antes", async () => {
    // Lo que entrara entre preparar la página y ese momento no llegaba nunca.
    const c = canal();
    const deSiempre: unknown[] = [];
    c.escuchar(CAIDAS, anotar(deSiempre));
    await pasan(0);
    const s = sockets[0]!;
    s.listo();
    confirma(s);
    const nueva: unknown[] = [];
    c.escuchar(MENSAJES, anotar(nueva));
    expect(nueva).toEqual([]);
    confirma(s);
    expect(nueva).toEqual([true]);
    // A quien ya escuchaba no se le molesta, y repetirlo no cambia nada.
    confirma(s);
    expect([deSiempre, nueva]).toEqual([[true], [true]]);
  });

  it("si otro ya escuchaba lo mismo, no le falta nada", async () => {
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    sockets[0]!.listo();
    confirma(sockets[0]!);
    const vistos: unknown[] = [];
    c.escuchar(MENSAJES, anotar(vistos));
    confirma(sockets[0]!);
    expect(vistos).toEqual([]);
  });

  it("la confirmación de un pedido anterior no vale, ni la que llega antes de estar listo", async () => {
    const c = canal();
    const vistos: unknown[] = [];
    c.escuchar(CAIDAS, () => {});
    await pasan(0);
    const s = sockets[0]!;
    s.onopen?.();
    const viejo = s.suscrito;
    c.escuchar(MENSAJES, anotar(vistos));
    s.dice({ type: "subscribed", filters: viejo });
    confirma(s);
    expect(vistos).toEqual([]);
    s.dice({ type: "ready" });
    expect(vistos).toEqual([true]);
  });
});

describe("cuando se cae", () => {
  it("vuelve solo, esperando cada vez más, y avisa para ponerse al día", async () => {
    const c = canal();
    const veces: unknown[] = [];
    c.escuchar(MENSAJES, (e, d) => { if (e === AL_DIA) veces.push(d["primera"]); });
    await pasan(0);
    sockets[0]!.listo();
    expect(c.conectado).toBe(true);

    sinServidor = true;
    sockets[0]!.onclose?.();
    expect(c.conectado).toBe(false);
    await pasan(10_000);
    expect(sockets).toHaveLength(1);
    sinServidor = false;
    await pasan(40_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.listo();
    expect(c.conectado).toBe(true);
    // La segunda no es la primera: hay un hueco que rellenar.
    expect(veces).toEqual([true, false]);
    // Y se vuelve a pedir lo mismo, sin que nadie tenga que acordarse.
    expect(sockets[1]!.suscrito).toEqual([{ events: ["message.received", "poll.*"], lines: ["l1"] }]);
  });

  it("un socket muerto que parece vivo se descubre con el latido", async () => {
    // Un cambio de red: ni cierre ni error, y el panel decía «en vivo».
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    sockets[0]!.listo();
    sockets[0]!.mudo = true;
    await pasan(26_000);
    expect(sockets[0]!.mandado.at(-1)).toEqual({ type: "ping" });
    expect(c.conectado).toBe(true);
    await pasan(9_000);
    expect(c.conectado).toBe(false);
    await pasan(3_000);
    expect(sockets).toHaveLength(2);
  });

  it("si contesta, sigue; y mientras haya movimiento no hace falta preguntar", async () => {
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    const s = sockets[0]!;
    s.listo();
    for (let i = 0; i < 6; i++) { await pasan(10_000); s.evento("message.received"); }
    expect(s.mandado.filter((m) => m["type"] === "ping")).toEqual([]);
    await pasan(120_000);
    expect(s.mandado.filter((m) => m["type"] === "ping").length).toBeGreaterThan(1);
    expect(c.conectado).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it("al volver a la pestaña se comprueba en el acto", async () => {
    const c = canal();
    c.escuchar(MENSAJES, () => {});
    await pasan(0);
    sockets[0]!.listo();
    c.despertar();
    expect(sockets[0]!.mandado.at(-1)).toEqual({ type: "ping" });
    // Y si estaba esperando para reintentar, no espera más.
    sinServidor = true;
    sockets[0]!.onclose?.();
    await pasan(20_000);
    sinServidor = false;
    c.despertar();
    await pasan(0);
    expect(sockets).toHaveLength(2);
  });

  it("lo que diga un socket ya soltado no cuenta", async () => {
    const c = canal();
    const vistos: string[] = [];
    c.escuchar(MENSAJES, (e) => { vistos.push(e); });
    await pasan(0);
    const viejo = sockets[0]!;
    viejo.listo();
    viejo.onclose?.();
    vistos.length = 0;
    viejo.evento("message.received");
    viejo.onclose?.();
    expect(vistos).toEqual([]);
    await pasan(2_000);
    // Un solo reintento, no uno por cada cierre.
    expect(sockets).toHaveLength(2);
  });
});
