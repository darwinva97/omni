import { describe, it, expect } from "vitest";
import { BlobAuthStore } from "./auth-store.js";

describe("almacén de credenciales de Baileys", () => {
  it("crea un estado nuevo cuando no hay blob", () => {
    const store = BlobAuthStore.from(null, () => {});
    expect(store.creds.registered).toBe(false);
    expect(store.creds.noiseKey).toBeDefined();
  });

  it("sobrevive a una vuelta completa por serialización", () => {
    // Es lo único que importa de esta pieza: si la vuelta pierde algo, la
    // sesión no falla al guardarse, falla al reconectar días después.
    const original = BlobAuthStore.from(null, () => {});
    const blob = original.serialize();
    const restaurado = BlobAuthStore.from(blob, () => {});

    expect(Buffer.from(restaurado.creds.noiseKey.private))
      .toEqual(Buffer.from(original.creds.noiseKey.private));
    expect(restaurado.creds.registrationId).toBe(original.creds.registrationId);
  });

  it("conserva los Buffer como Buffer y no como objetos", () => {
    // `JSON.stringify` a secas convierte un Buffer en {type:"Buffer",data:[...]}
    // y la clave deja de servir. De ahí que haga falta BufferJSON.
    const store = BlobAuthStore.from(null, () => {});
    const restaurado = BlobAuthStore.from(store.serialize(), () => {});
    expect(Buffer.isBuffer(restaurado.creds.noiseKey.private)).toBe(true);
  });

  it("guarda y recupera claves de sesión", async () => {
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ "pre-key": { "1": { public: Buffer.from([1, 2]) } } } as never);
    const got = await store.state().keys.get("pre-key", ["1"]);
    expect(got["1"]).toBeDefined();
  });

  it("un valor nulo BORRA la clave en vez de guardarse", async () => {
    // Dejar el nulo dentro corrompe el estado en la siguiente reconexión.
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ "pre-key": { "1": { public: Buffer.from([1]) } } } as never);
    await store.state().keys.set({ "pre-key": { "1": null } } as never);
    expect(await store.state().keys.get("pre-key", ["1"])).toEqual({});
  });

  it("avisa de cada cambio para que el motor lo persista", async () => {
    let cambios = 0;
    const store = BlobAuthStore.from(null, () => { cambios++; });
    await store.state().keys.set({ "pre-key": { "2": { public: Buffer.from([1]) } } } as never);
    store.markCredsUpdated();
    expect(cambios).toBe(2);
  });

  it("rechaza un formato de versión desconocida en vez de fallar raro", () => {
    const raro = new TextEncoder().encode(JSON.stringify({ version: 99, creds: {}, keys: {} }));
    expect(() => BlobAuthStore.from(raro, () => {})).toThrow(/versión 99/);
  });
});

describe("guardar solo lo que cambia", () => {
  const texto = (b: Uint8Array | null) => (b ? Buffer.from(b).toString("utf8") : null);
  const sesion = (n: number) => Buffer.alloc(64, n);

  it("una sesión recién creada no tiene nada que guardar: nadie ha escaneado el QR", () => {
    expect(BlobAuthStore.from(null, () => {}).pendiente).toBe(false);
  });

  it("la primera vez van también las credenciales, aunque solo cambiara una clave", async () => {
    // Unas claves sin sus credenciales son de nadie: al releer se descartarían.
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ session: { "51900111222.0": sesion(1) } });
    const { creds, keys } = store.tomarCambios();
    expect(creds).not.toBeNull();
    expect(keys.map((k) => `${k.type}/${k.id}`)).toEqual(["session/51900111222.0"]);
    // Y lo que se guarda aparte no va otra vez dentro del blob.
    expect(texto(creds)).not.toContain("session");
  });

  it("después, un mensaje es UNA clave y no el almacén entero", async () => {
    const store = BlobAuthStore.from(null, () => {});
    const { keys } = store.state();
    await keys.set({ session: Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`c${i}.0`, sesion(i)])) });
    store.tomarCambios();

    await keys.set({ session: { "c7.0": sesion(200) } });
    const cambios = store.tomarCambios();
    expect(cambios.creds).toBeNull();
    expect(cambios.keys).toHaveLength(1);
    expect(cambios.keys[0]).toMatchObject({ type: "session", id: "c7.0" });
    expect(store.pendiente).toBe(false);
  });

  it("poner lo que ya había no es un cambio", async () => {
    let avisos = 0;
    const store = BlobAuthStore.from(null, () => { avisos++; });
    const { keys } = store.state();
    await keys.set({ session: { a: sesion(1) } });
    await keys.set({ session: { a: Buffer.from(sesion(1)) } });
    await keys.set({ session: { "no-existe": null } });
    expect(avisos).toBe(1);

    // Y Baileys avisa de credenciales que no han cambiado: no se reescriben.
    store.tomarCambios();
    store.markCredsUpdated();
    expect(store.tomarCambios()).toEqual({ creds: null, keys: [] });
  });

  it("lo guardado clave a clave vuelve entero, con cada cosa de su tipo", async () => {
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({
      session: { a: sesion(3), b: sesion(4) },
      "pre-key": { "1": { public: Buffer.from([1, 2]), private: Buffer.from([3, 4]) } },
      "lid-mapping": { "51900111222": "200000000000001" },
    } as never);
    const { creds, keys } = store.tomarCambios();

    const vuelta = BlobAuthStore.from(creds, () => {}, keys);
    expect(vuelta.pendiente).toBe(false);
    const { get } = vuelta.state().keys;
    expect(Buffer.compare((await get("session", ["a"]))["a"]!, sesion(3))).toBe(0);
    expect((await get("pre-key", ["1"]))["1"]!.private).toEqual(Buffer.from([3, 4]));
    expect((await get("lid-mapping" as never, ["51900111222"]))["51900111222"]).toBe("200000000000001");
    expect(vuelta.creds.registrationId).toBe(store.creds.registrationId);
  });

  it("borrar una clave se guarda como borrada", async () => {
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ "pre-key": { "1": { public: Buffer.from([1]) } } } as never);
    store.tomarCambios();
    await store.state().keys.set({ "pre-key": { "1": null } } as never);
    expect(store.tomarCambios().keys).toEqual([{ type: "pre-key", id: "1", value: null }]);
  });

  it("si no se pudo guardar, vuelve a estar pendiente con lo que haya entonces", async () => {
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ session: { a: sesion(1) } });
    const perdidos = store.tomarCambios();
    store.reponer(perdidos);
    // Cambió mientras tanto: se guarda lo último, no lo que falló.
    await store.state().keys.set({ session: { a: sesion(2) } });

    const { creds, keys } = store.tomarCambios();
    expect(creds).not.toBeNull();
    expect(Buffer.from(keys[0]!.value!).subarray(1).equals(sesion(2))).toBe(true);
  });

  it("un blob de antes pasa sus claves a su sitio en el primer guardado", async () => {
    const vieja = BlobAuthStore.from(null, () => {});
    await vieja.state().keys.set({ session: { a: sesion(1), b: sesion(2) } });
    const blobEntero = vieja.serialize();

    const store = BlobAuthStore.from(blobEntero, () => {});
    expect(store.pendiente).toBe(true);
    const { creds, keys } = store.tomarCambios();
    expect(keys.map((k) => k.id).sort()).toEqual(["a", "b"]);
    expect(creds!.byteLength).toBeLessThan(blobEntero.byteLength);

    // A partir de ahí es una sesión como las demás, y la misma.
    const otra = BlobAuthStore.from(creds, () => {}, keys);
    expect(otra.pendiente).toBe(false);
    expect(Buffer.compare((await otra.state().keys.get("session", ["b"]))["b"]!, sesion(2))).toBe(0);
  });

  it("el secreto de cada mensaje no se guarda aquí: ya va con el mensaje", async () => {
    // Uno por mensaje y para siempre: la sesión crecería sin fin.
    const store = BlobAuthStore.from(null, () => {});
    await store.state().keys.set({ "message-secret": { "chat_autor_ID": { secret: "x" } } } as never);
    expect(store.pendiente).toBe(false);
  });

  it("claves sueltas sin credenciales no son una sesión", async () => {
    const store = BlobAuthStore.from(null, () => {}, [{ type: "session", id: "a", value: Buffer.from([0, 1]) }]);
    expect(await store.state().keys.get("session", ["a"])).toEqual({});
  });
});
