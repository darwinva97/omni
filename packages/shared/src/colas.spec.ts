import { describe, it, expect } from "vitest";
import { ColasPorClave, MapaAcotado, Memoria } from "./colas.js";

describe("una cola por conversación", () => {
  const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("lo de una misma conversación va en orden, aunque lo primero tarde más", async () => {
    const colas = new ColasPorClave(4);
    const orden: string[] = [];
    colas.encolar("grupo", async () => { await esperar(20); orden.push("la encuesta"); });
    colas.encolar("grupo", async () => { orden.push("su voto"); });
    await colas.vacia();
    expect(orden).toEqual(["la encuesta", "su voto"]);
  });

  it("una conversación atascada no hace esperar a las demás", async () => {
    const colas = new ColasPorClave(2);
    const orden: string[] = [];
    colas.encolar("lenta", async () => { await esperar(40); orden.push("lenta"); });
    for (let i = 0; i < 3; i++) colas.encolar(`chat-${i}`, async () => { orden.push(`chat-${i}`); });
    await colas.vacia();
    expect(orden).toEqual(["chat-0", "chat-1", "chat-2", "lenta"]);
  });

  it("nunca hay más de `maximo` a la vez, y ninguna acapara", async () => {
    const colas = new ColasPorClave(3);
    let enVuelo = 0;
    let maxEnVuelo = 0;
    const orden: string[] = [];
    const tarea = (nombre: string) => async () => {
      enVuelo++;
      maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
      await esperar(1);
      orden.push(nombre);
      enVuelo--;
    };
    // Una con cincuenta pendientes y diez con uno: las diez no esperan a las cincuenta.
    for (let i = 0; i < 50; i++) colas.encolar("cargada", tarea("cargada"));
    for (let i = 0; i < 10; i++) colas.encolar(`suelta-${i}`, tarea("suelta"));
    await colas.vacia();
    expect(maxEnVuelo).toBe(3);
    expect(orden).toHaveLength(60);
    expect(orden.lastIndexOf("suelta")).toBeLessThan(30);
  });

  it("una tarea que falla no atasca a las siguientes de su conversación", async () => {
    const colas = new ColasPorClave();
    const orden: string[] = [];
    colas.encolar("a", async () => { throw new Error("rota"); });
    colas.encolar("a", async () => { orden.push("siguiente"); });
    await colas.vacia();
    expect(orden).toEqual(["siguiente"]);
    // Y vacía no espera a nadie.
    await colas.vacia();
  });
});

describe("mapa acotado", () => {
  it("al pasar del tope olvida lo que más lleva sin tocarse", () => {
    const m = new MapaAcotado<string, number>(2);
    m.set("a", 1).set("b", 2).set("a", 10).set("c", 3);
    expect([...m]).toEqual([["a", 10], ["c", 3]]);
  });
});

describe("memoria", () => {
  it("calcula una vez mientras dure, también si preguntan muchos a la vez", async () => {
    let ahora = 0;
    let veces = 0;
    const m = new Memoria<number>({ maximo: 10, vidaMs: 100, ahora: () => ahora });
    const calcular = async () => ++veces;
    expect(await Promise.all([m.de("a", calcular), m.de("a", calcular), m.de("a", calcular)])).toEqual([1, 1, 1]);
    ahora = 99;
    expect(await m.de("a", calcular)).toBe(1);
    ahora = 100;
    expect(await m.de("a", calcular)).toBe(2);
    m.olvidar("a");
    expect(await m.de("a", calcular)).toBe(3);
  });

  it("un fallo no se recuerda: el siguiente lo vuelve a intentar", async () => {
    const m = new Memoria<string>({ maximo: 10, vidaMs: 1000 });
    await expect(m.de("a", async () => { throw new Error("la base no responde"); })).rejects.toThrow();
    expect(await m.de("a", async () => "bien")).toBe("bien");
  });
});

