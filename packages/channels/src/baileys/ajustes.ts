/**
 * Los ajustes de los chats, al día con el teléfono: archivado, silenciado,
 * fijado, eliminado para mí.
 *
 * WhatsApp los guarda cifrados en su servidor y cada dispositivo se trae los
 * cambios. La clave la hace el teléfono, la reparte en un mensaje y la cambia
 * de vez en cuando. Si ese mensaje no se puede abrir, Baileys le contesta que
 * LO HA RECIBIDO, así que el teléfono no lo repite; y sin la clave deja esos
 * ajustes bloqueados, esperando a que llegue sola.
 *
 * Así quedó una línea el 24 de diciembre de 2026, al volver tras catorce días:
 * archivar o silenciar desde aquí daba error y lo hecho en el teléfono no se
 * veía. Solo lo arreglaba volver a escanear el QR.
 *
 * WhatsApp Web pide la clave en cuanto la echa en falta, y se trae los cambios
 * cada vez que se abre. Aquí, igual.
 */

import { ALL_WA_PATCH_NAMES, jidNormalizedUser, proto, type WASocket } from "baileys";

/** Lo poco del socket de Baileys que hace falta. */
export type SocketConAjustes = Pick<WASocket, "user" | "authState" | "relayMessage" | "resyncAppState">;

export interface OpcionesAjustes {
  /** Si esa clave está guardada. */
  readonly tengo: (id: string) => boolean;
  /** Margen para que la clave llegue sola: recién vinculada, viene de camino. */
  readonly esperaMs?: number;
  /** Cuándo se vuelve a pedir la misma. Al teléfono le llega aunque ahora esté apagado. */
  readonly repetirMs?: number;
  readonly avisar?: (detalle: Record<string, unknown>, msg: string) => void;
}

export class Ajustes {
  readonly #tengo: (id: string) => boolean;
  readonly #esperaMs: number;
  readonly #repetirMs: number;
  readonly #avisar: NonNullable<OpcionesAjustes["avisar"]>;

  /** Solo mientras la conexión está abierta. */
  #socket: SocketConAjustes | null = null;
  /** Si ya se han traído los cambios, desde que arrancó o desde que llegó una clave. */
  #alDia = false;
  readonly #faltan = new Set<string>();
  /** Las que se han pedido y aún no llegan, con cuándo. */
  readonly #pedidas = new Map<string, number>();
  #temporizador: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: OpcionesAjustes) {
    this.#tengo = opts.tengo;
    this.#esperaMs = opts.esperaMs ?? 10_000;
    this.#repetirMs = opts.repetirMs ?? 24 * 3600_000;
    this.#avisar = opts.avisar ?? (() => {});
  }

  abierta(socket: SocketConAjustes): void {
    this.#socket = socket;
    this.#programar();
  }

  cerrada(): void {
    this.#socket = null;
    if (this.#temporizador) clearTimeout(this.#temporizador);
    this.#temporizador = null;
  }

  /** Baileys ha buscado una clave y no está. */
  falta(id: string): void {
    const pedida = this.#pedidas.get(id);
    if (pedida !== undefined && Date.now() - pedida < this.#repetirMs) return;
    this.#faltan.add(id);
    this.#programar();
  }

  /** Han cambiado las credenciales: puede haber llegado una de las pedidas. */
  revisar(): void {
    const llegadas = [...this.#pedidas.keys()].filter(this.#tengo);
    if (llegadas.length === 0) return;
    for (const id of llegadas) this.#pedidas.delete(id);
    this.#avisar({ claves: llegadas.length }, "ha llegado la clave de los ajustes que se pidió");
    // Baileys retoma lo que dejó bloqueado, pero lo olvida en cada reconexión.
    this.#alDia = false;
    this.#programar();
  }

  /**
   * Recién vinculada, los ajustes los trae Baileys junto con el historial.
   * Adelantarse le estropea esa primera carga, que trata de otra manera.
   */
  #tocaTraer(socket: SocketConAjustes): boolean {
    return !this.#alDia && (socket.authState.creds.accountSyncCounter ?? 0) > 0;
  }

  #programar(): void {
    const socket = this.#socket;
    if (!socket || this.#temporizador) return;
    if (this.#faltan.size === 0 && !this.#tocaTraer(socket)) return;
    this.#temporizador = setTimeout(() => {
      this.#temporizador = null;
      // Lo que falle aquí es que se cortó: queda apuntado para cuando vuelva.
      this.#ponerAlDia(socket).catch((err: unknown) => {
        this.#avisar({ err: (err as Error)?.message ?? String(err) }, "no se pudieron poner al día los ajustes");
      });
    }, this.#esperaMs);
    this.#temporizador.unref?.();
  }

  async #ponerAlDia(socket: SocketConAjustes): Promise<void> {
    await this.#pedir(socket);
    if (this.#socket !== socket || !this.#tocaTraer(socket)) return;
    await socket.resyncAppState(ALL_WA_PATCH_NAMES, false);
    // Si se cayó a medias no falla, y no se ha traído todo.
    if (this.#socket === socket) this.#alDia = true;
  }

  async #pedir(socket: SocketConAjustes): Promise<void> {
    const ids = [...this.#faltan].filter((id) => !this.#tengo(id));
    this.#faltan.clear();
    if (ids.length === 0 || !socket.user) return;
    for (const id of ids) this.#pedidas.set(id, Date.now());
    try {
      await socket.relayMessage(jidNormalizedUser(socket.user.id), {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
          appStateSyncKeyRequest: { keyIds: ids.map((id) => ({ keyId: Buffer.from(id, "base64") })) },
        },
      }, { additionalAttributes: { category: "peer", push_priority: "high" } });
      this.#avisar({ claves: ids.length }, "falta la clave de los ajustes: se le pide al teléfono");
    } catch (err) {
      for (const id of ids) { this.#pedidas.delete(id); this.#faltan.add(id); }
      throw err;
    }
  }
}
