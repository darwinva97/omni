import { BufferJSON, initAuthCreds, proto } from "baileys";
import type { AuthenticationCreds, AuthenticationState, SignalDataTypeMap } from "baileys";
import type { CredentialChange } from "../port.js";

/**
 * Estado de autenticación de Baileys, en memoria y respaldado por la base.
 *
 * Baileys trae `useMultiFileAuthState`, que escribe decenas de ficheros en
 * disco. No sirve aquí: el disco de un contenedor desaparece en el siguiente
 * despliegue, y con él la sesión. Esta versión lo mantiene todo en memoria y
 * lleva la cuenta de qué ha cambiado, para que el motor guarde SOLO eso.
 *
 * Antes se serializaba entero en un blob en cada cambio. WhatsApp toca una o
 * dos claves por mensaje y el blob son unos tres megas: con dos líneas, unos
 * cinco gigas al día escritos en disco para guardar unos kilos.
 *
 * `BufferJSON` es obligatorio: las credenciales contienen `Buffer`s y claves
 * de curva que `JSON.stringify` a secas convierte en objetos inservibles. Una
 * sesión guardada mal no falla al guardarse, falla al reconectar.
 */

type KeyStore = Record<string, Record<string, unknown>>;

/** La versión 1 llevaba todo dentro; en la 2 las claves van aparte, una a una. */
type Serialized =
  | { readonly version: 1; readonly creds: unknown; readonly keys: KeyStore }
  | { readonly version: 2; readonly creds: unknown };

/** Lo que hay que guardar: `creds` solo si cambió, y cada clave tocada. */
export interface CambiosDeCredenciales {
  readonly creds: Uint8Array | null;
  readonly keys: readonly CredentialChange[];
}

/**
 * Las que no se guardan.
 *
 * Desde la 7.2 Baileys apunta aquí el secreto de CADA mensaje, uno por fila y
 * para siempre. Ya lo tenemos: va en el mensaje original, en su tabla, y a
 * Baileys se lo damos por `getMessage`. Los recientes los tiene él en memoria.
 */
const DERIVADAS: ReadonlySet<string> = new Set(["message-secret"]);

const BYTES = 0;
const JSON_ = 1;

/** Una clave en bytes. Las sesiones ya lo son: en JSON ocuparían un tercio más. */
function codificar(valor: unknown): Uint8Array {
  if (valor instanceof Uint8Array) return Buffer.concat([Buffer.from([BYTES]), valor]);
  return Buffer.concat([Buffer.from([JSON_]), Buffer.from(JSON.stringify(valor, BufferJSON.replacer))]);
}

function descodificar(bytes: Uint8Array): unknown {
  const cuerpo = Buffer.from(bytes).subarray(1);
  return bytes[0] === BYTES ? cuerpo : JSON.parse(cuerpo.toString("utf8"), BufferJSON.reviver);
}

/** Si guardar `b` donde había `a` no cambia nada. Solo lo que se compara barato. */
function igual(a: unknown, b: unknown): boolean {
  if (a === b) return typeof a !== "object";
  return a instanceof Uint8Array && b instanceof Uint8Array && Buffer.compare(a, b) === 0;
}

const texto = (b: Uint8Array): string => Buffer.from(b).toString("utf8");

export class BlobAuthStore {
  #creds: AuthenticationCreds;
  readonly #keys: KeyStore;
  #alCambiar: () => void;
  #alFaltar: (id: string) => void = () => {};

  /** Claves tocadas desde el último guardado, por tipo. */
  readonly #tocadas = new Map<string, Set<string>>();
  #credsTocadas = false;
  /** Lo último guardado de `creds`: Baileys avisa a menudo de cambios que no lo son. */
  #credsGuardadas: string | null = null;

  private constructor(creds: AuthenticationCreds, keys: KeyStore, onChange: () => void) {
    this.#creds = creds;
    this.#keys = keys;
    this.#alCambiar = onChange;
  }

  /**
   * Crea un estado nuevo o restaura uno guardado.
   *
   * `keys` son las claves guardadas una a una. Con un blob de antes —que las
   * trae dentro— se marcan todas por guardar: el primer guardado las pasa a su
   * sitio y encoge el blob, en una sola transacción.
   */
  static from(
    blob: Uint8Array | null, onChange: () => void, keys: readonly CredentialChange[] = [],
  ): BlobAuthStore {
    const vacio = !blob || blob.byteLength === 0;
    const guardado = vacio ? null : JSON.parse(texto(blob), BufferJSON.reviver) as Serialized;
    if (guardado && guardado.version !== 1 && guardado.version !== 2) {
      throw new Error(`formato de credenciales desconocido (versión ${String((guardado as Serialized).version)})`);
    }

    /*
     * Sin credenciales no hay sesión: unas claves sueltas serían de otra. Y
     * recién creada no hay nada que guardar todavía: enseñar un QR que nadie
     * escanea no debe dejar una sesión en la base.
     */
    if (!guardado) return new BlobAuthStore(initAuthCreds(), {}, onChange);
    const delBlob = guardado.version === 1 ? guardado.keys ?? {} : {};
    const store = new BlobAuthStore(guardado.creds as AuthenticationCreds, delBlob, onChange);
    if (guardado.version === 1) {
      store.#credsTocadas = true;
      for (const [tipo, valores] of Object.entries(delBlob)) {
        if (DERIVADAS.has(tipo)) { delete delBlob[tipo]; continue; }
        store.#tocadas.set(tipo, new Set(Object.keys(valores)));
      }
    } else {
      store.#credsGuardadas = texto(blob!);
    }
    for (const k of keys) {
      if (k.value === null) continue;
      (store.#keys[k.type] ??= {})[k.id] = descodificar(k.value);
    }
    return store;
  }

  get creds(): AuthenticationCreds {
    return this.#creds;
  }

  /** Si hay algo sin guardar. */
  get pendiente(): boolean {
    return this.#credsTocadas || this.#tocadas.size > 0;
  }

  /** A quién avisar de un cambio. Lo cambia una reconexión, que hereda el almacén. */
  avisarA(onChange: () => void): void {
    this.#alCambiar = onChange;
  }

  /** A quién avisar de cada clave de los ajustes que Baileys busca y no está. Ver `ajustes.ts`. */
  siFaltaClave(avisar: (id: string) => void): void {
    this.#alFaltar = avisar;
  }

  tieneClaveDeAjustes(id: string): boolean {
    return this.#keys["app-state-sync-key"]?.[id] !== undefined;
  }

  /** El estado ENTERO en un blob. Para quien no sepa guardar clave a clave. */
  serialize(): Uint8Array {
    const payload: Serialized = { version: 1, creds: this.#creds, keys: this.#keys };
    return new TextEncoder().encode(JSON.stringify(payload, BufferJSON.replacer));
  }

  /**
   * Lo que cambió desde la última vez, y lo da por guardado.
   *
   * Quien lo reciba y no pueda guardarlo tiene que devolverlo con `reponer`.
   */
  tomarCambios(): CambiosDeCredenciales {
    let creds: Uint8Array | null = null;
    // Unas claves sin sus credenciales no sirven: la primera vez van las dos.
    if (this.#credsTocadas || this.#credsGuardadas === null) {
      const json = JSON.stringify({ version: 2, creds: this.#creds } satisfies Serialized, BufferJSON.replacer);
      if (json !== this.#credsGuardadas) {
        creds = new TextEncoder().encode(json);
        this.#credsGuardadas = json;
      }
    }
    const keys: CredentialChange[] = [];
    for (const [type, ids] of this.#tocadas) {
      for (const id of ids) {
        const valor = this.#keys[type]?.[id];
        keys.push({ type, id, value: valor === undefined ? null : codificar(valor) });
      }
    }
    this.#credsTocadas = false;
    this.#tocadas.clear();
    return { creds, keys };
  }

  /** Un guardado que falló: vuelve a estar pendiente, con el valor que tenga entonces. */
  reponer(cambios: CambiosDeCredenciales): void {
    if (cambios.creds) {
      this.#credsTocadas = true;
      this.#credsGuardadas = null;
    }
    for (const k of cambios.keys) this.#tocar(k.type, k.id);
  }

  #tocar(type: string, id: string): void {
    const ids = this.#tocadas.get(type);
    if (ids) ids.add(id); else this.#tocadas.set(type, new Set([id]));
  }

  /** El estado tal y como lo espera `makeWASocket`. */
  state(): AuthenticationState {
    return {
      creds: this.#creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const bucket = this.#keys[type] ?? {};
          const out: Record<string, SignalDataTypeMap[T]> = {};
          for (const id of ids) {
            let value = bucket[id];
            // Baileys espera este tipo ya deserializado; los demás van tal cual.
            if (type === "app-state-sync-key" && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value as object);
            }
            if (value !== undefined) out[id] = value as SignalDataTypeMap[T];
            // `id.1`, `id.2`… son versiones anteriores de la misma: lo normal es que no estén.
            else if (type === "app-state-sync-key" && !id.includes(".")) this.#alFaltar(id);
          }
          return out;
        },
        set: async (data) => {
          let cambio = false;
          for (const [type, values] of Object.entries(data)) {
            if (DERIVADAS.has(type)) continue;
            const bucket = (this.#keys[type] ??= {});
            for (const [id, value] of Object.entries(values as Record<string, unknown>)) {
              // `null` significa BORRAR la clave, no guardar un nulo: dejarlo
              // dentro corrompe el estado de sesión en la siguiente reconexión.
              if (value === null || value === undefined) {
                if (!(id in bucket)) continue;
                delete bucket[id];
              } else {
                if (igual(bucket[id], value)) continue;
                bucket[id] = value;
              }
              this.#tocar(type, id);
              cambio = true;
            }
          }
          if (cambio) this.#alCambiar();
        },
      },
    };
  }

  /** Se llama desde `creds.update`. */
  markCredsUpdated(creds?: AuthenticationCreds): void {
    if (creds) this.#creds = creds;
    this.#credsTocadas = true;
    this.#alCambiar();
  }
}
