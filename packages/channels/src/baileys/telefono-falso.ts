import { createHash, randomBytes } from "node:crypto";
import { cleanMessage, messageSecretCrypto, proto, type WAMessage, type WAMessageKey } from "baileys";
import type { Yo } from "./claves.js";

type Cifrado = Parameters<typeof messageSecretCrypto.encryptAddon>[5];

/** Una encuesta, con lo que hace falta para votar en ella. */
export interface EncuestaFalsa {
  readonly id: string;
  readonly autor: TelefonoFalso;
  readonly secreto: Uint8Array;
}

/**
 * El teléfono de otra persona, para las pruebas.
 *
 * Arma los mensajes como los manda WhatsApp —con el cifrado de verdad y las
 * claves escritas desde SU punto de vista— y los pasa por la misma limpieza que
 * hace Baileys al recibirlos. Lo que falla en las reacciones y los votos es de
 * quién es cada dirección, y eso no se ve con mensajes escritos a mano desde
 * nuestro lado: ahí las direcciones ya están bien puestas.
 */
export class TelefonoFalso {
  constructor(readonly lid: string, readonly pn: string, readonly nombre: string) {}

  /** Un mensaje suyo, tal como lo entrega Baileys a la cuenta `yo`. */
  mensaje(
    yo: Yo, chat: string, id: string, message: proto.IMessage,
    { segundos = Math.floor(Date.now() / 1000), clave = {} }: { segundos?: number; clave?: Partial<WAMessageKey> } = {},
  ): WAMessage {
    const enGrupo = chat.endsWith("@g.us");
    const m = {
      key: {
        id, fromMe: false, remoteJid: chat,
        ...(enGrupo ? { participant: this.lid, participantAlt: this.pn } : { remoteJidAlt: this.pn }),
        ...clave,
      },
      message, messageTimestamp: segundos, pushName: this.nombre,
    } as WAMessage;
    cleanMessage(m, yo.id, yo.lid ?? "");
    return m;
  }

  /** La clave de un mensaje, como la ve este teléfono. */
  #apunta(chat: string, id: string, autor: TelefonoFalso | null): WAMessageKey {
    return {
      id, remoteJid: chat, fromMe: autor === this,
      ...(chat.endsWith("@g.us") && autor && autor !== this ? { participant: autor.lid } : {}),
    };
  }

  /** Reacciona a un mensaje. Vacío, la retira. `autor` es quien lo escribió. */
  reaccion(yo: Yo, chat: string, id: string, a: { id: string; autor: TelefonoFalso | null }, emoji: string, at: number): WAMessage {
    return this.mensaje(yo, chat, id, {
      reactionMessage: { key: this.#apunta(chat, a.id, a.autor), text: emoji, senderTimestampMs: at },
    }, { segundos: Math.floor(at / 1000) });
  }

  encuesta(yo: Yo, chat: string, id: string, pregunta: string, opciones: readonly string[], opts: {
    segundos?: number; varias?: boolean;
  } = {}): { mensaje: WAMessage; encuesta: EncuestaFalsa } {
    const secreto = randomBytes(32);
    return {
      mensaje: this.mensaje(yo, chat, id, {
        pollCreationMessageV3: {
          name: pregunta, options: opciones.map((optionName) => ({ optionName })),
          selectableOptionsCount: opts.varias ? 0 : 1,
        },
        messageContextInfo: { messageSecret: secreto },
      }, opts.segundos ? { segundos: opts.segundos } : {}),
      encuesta: { id, autor: this, secreto },
    };
  }

  /** Vota. Las opciones, enteras; ninguna es retirar el voto. */
  voto(yo: Yo, chat: string, id: string, en: EncuestaFalsa, elegidas: readonly string[], at: number): WAMessage {
    const plano = proto.Message.PollVoteMessage.encode({
      selectedOptions: elegidas.map((o) => createHash("sha256").update(o).digest()),
    }).finish();
    return this.mensaje(yo, chat, id, {
      pollUpdateMessage: {
        pollCreationMessageKey: this.#apunta(chat, en.id, en.autor),
        vote: this.#cifrar(plano, en, "Poll Vote"),
        senderTimestampMs: at,
      },
    }, { segundos: Math.floor(at / 1000) });
  }

  #cifrar(plano: Uint8Array, de: { id: string; autor: TelefonoFalso; secreto: Uint8Array }, uso: Cifrado) {
    const encIv = randomBytes(12);
    return {
      encIv,
      encPayload: messageSecretCrypto.encryptAddon(
        plano, de.secreto, encIv, de.id, { originalSender: de.autor.lid, addonSender: this.lid }, uso),
    };
  }

  /**
   * Una reacción en el grupo de avisos de una comunidad: cifrada con el secreto
   * del mensaje, para que el resto no vea quién reacciona.
   */
  reaccionCifrada(
    yo: Yo, chat: string, id: string,
    a: { id: string; autor: TelefonoFalso; secreto: Uint8Array }, emoji: string, at: number,
  ): WAMessage {
    const plano = proto.Message.ReactionMessage.encode({ text: emoji, senderTimestampMs: at }).finish();
    return this.mensaje(yo, chat, id, {
      encReactionMessage: { targetMessageKey: this.#apunta(chat, a.id, a.autor), ...this.#cifrar(plano, a, "Enc Reaction") },
    }, { segundos: Math.floor(at / 1000) });
  }

  edicion(yo: Yo, chat: string, id: string, de: string, texto: string, at: number): WAMessage {
    return this.mensaje(yo, chat, id, {
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
        key: { id: de, remoteJid: chat, fromMe: true }, editedMessage: { conversation: texto }, timestampMs: at,
      },
    }, { segundos: Math.floor(at / 1000) });
  }

  /** Retira un mensaje para todos: suyo, o de otro si administra el grupo. */
  retirada(yo: Yo, chat: string, id: string, de: { id: string; autor: TelefonoFalso }): WAMessage {
    return this.mensaje(yo, chat, id, {
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.REVOKE,
        key: this.#apunta(chat, de.id, de.autor),
      },
    });
  }
}

/** Un mensaje como queda en la base: pasado por JSON, con los bytes en base64. */
export const aComoSeGuarda = (m: WAMessage): unknown =>
  JSON.parse(JSON.stringify({ ...m, message: proto.Message.fromObject(m.message ?? {}) }));
