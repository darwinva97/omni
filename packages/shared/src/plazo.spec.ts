import { describe, expect, it, vi } from "vitest";
import { conPlazo } from "./plazo.js";

describe("esperar, pero no para siempre", () => {
  it("lo que llega a tiempo se entrega, y lo que falla, falla con lo suyo", async () => {
    await expect(conPlazo(Promise.resolve(7), 1000, "tarde")).resolves.toBe(7);
    await expect(conPlazo(Promise.reject(new Error("suyo")), 1000, "tarde")).rejects.toThrow("suyo");
  });

  it("lo que no llega se deja de esperar, y no queda ningún temporizador", async () => {
    vi.useFakeTimers();
    const esperado = expect(conPlazo(new Promise(() => {}), 500, "tarde")).rejects.toThrow("tarde");
    await vi.advanceTimersByTimeAsync(500);
    await esperado;
    await conPlazo(Promise.resolve(), 60_000, "tarde");
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});
