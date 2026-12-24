import { randomBytes } from "node:crypto";
import { describe, it, expect } from "vitest";
import { cleanMessage, messageSecretCrypto, proto, type WAMessage } from "baileys";
import {
  abrirCifrado, esCifrado, fotoDe, huellaDeOpcion, leerALaVista, opcionesDeHuellas, type ParaAbrir,
} from "./anexos.js";

/*
 * Los mensajes que hablan de otro mensaje, contra el cifrado REAL de WhatsApp:
 * se construyen con las mismas primitivas que usa un teléfono y pasan por la
 * misma limpieza que hace Baileys al recibirlos. Contra un doble no dirían
 * nada: lo que falla aquí es de quién es cada dirección, y eso solo se ve
 * cifrando de verdad.
 */

const YO = { id: "51999888777:4@s.whatsapp.net", lid: "300000000000009:4@lid" };
const MI_PN = "51999888777@s.whatsapp.net";
const MI_LID = "300000000000009@lid";
const GRUPO = "120363405888628569@g.us";
const ANA = { lid: "200000000000001@lid", pn: "51900111222@s.whatsapp.net" };
const LUIS = { lid: "200000000000002@lid", pn: "51911222333@s.whatsapp.net" };
const AHORA_S = 1_800_000_000;

/** Un sobre como lo entrega Baileys: con las claves de dentro vistas desde aquí. */
function sobre(key: Partial<WAMessage["key"]>, message: proto.IMessage, enSegundos = AHORA_S): WAMessage {
  const m = {
    key: { id: "SOBRE", fromMe: false, ...key }, message, messageTimestamp: enSegundos,
  } as WAMessage;
  cleanMessage(m, YO.id, YO.lid);
  return m;
}
const deLuis = { remoteJid: GRUPO, participant: LUIS.lid, participantAlt: LUIS.pn };

describe("reacciones a la vista", () => {
  it("quien reacciona es quien manda el sobre, NO quien escribió el mensaje", () => {
    /*
     * Es el fallo que atribuía 3.345 de 3.546 reacciones a quien había escrito
     * el mensaje. Luis reacciona a un mensaje de Ana: la reacción es de Luis.
     */
    const h = leerALaVista(sobre(deLuis, {
      reactionMessage: {
        key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
        text: "👍", senderTimestampMs: AHORA_S * 1000 - 500,
      },
    }), YO);
    expect(h).toEqual({
      event: "message.reaction",
      data: {
        key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
        emoji: "👍", reactor: LUIS.lid, reactorAlt: LUIS.pn, fromMe: false,
        at: AHORA_S * 1000 - 500,
      },
    });
  });

  it("en un chat de dos, el otro reacciona a algo nuestro", () => {
    const h = leerALaVista(sobre({ remoteJid: ANA.lid, remoteJidAlt: ANA.pn }, {
      // En su teléfono el chat somos nosotros, y el mensaje no es suyo.
      reactionMessage: { key: { id: "M2", remoteJid: MI_LID, fromMe: false }, text: "❤️" },
    }), YO);
    expect(h).toMatchObject({ data: {
      key: { id: "M2", remoteJid: ANA.lid, fromMe: true },
      reactor: ANA.lid, reactorAlt: ANA.pn, fromMe: false, emoji: "❤️",
    } });
  });

  it("la que ponemos desde el teléfono es nuestra, sea de quien sea el mensaje", () => {
    const h = leerALaVista(sobre({ remoteJid: ANA.lid, fromMe: true }, {
      reactionMessage: { key: { id: "M3", remoteJid: ANA.lid, fromMe: false }, text: "😂" },
    }), YO);
    expect(h).toMatchObject({ data: { key: { id: "M3", fromMe: false }, reactor: MI_PN, reactorAlt: MI_LID, fromMe: true } });
  });

  it("quitarla llega como un texto vacío, no como que no hay nada", () => {
    expect(leerALaVista(sobre(deLuis, {
      reactionMessage: { key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid }, text: "" },
    }), YO)).toMatchObject({ data: { emoji: "", reactor: LUIS.lid } });
  });

  it("un reloj adelantado no gana a lo que venga después: manda la hora del servidor", () => {
    const h = leerALaVista(sobre(deLuis, {
      reactionMessage: {
        key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid }, text: "👍",
        senderTimestampMs: (AHORA_S + 3600) * 1000,
      },
    }), YO);
    expect((h as { data: { at: number } }).data.at).toBe(AHORA_S * 1000 + 999);
  });

  it("releída de la base —la hora como texto— dice lo mismo", () => {
    const m = sobre(deLuis, {
      reactionMessage: {
        key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid }, text: "👍",
        senderTimestampMs: AHORA_S * 1000,
      },
    });
    expect(leerALaVista(JSON.parse(JSON.stringify(m)) as WAMessage, YO)).toEqual(leerALaVista(m, YO));
  });

  it("dentro de un chat con mensajes temporales viene envuelta", () => {
    expect(leerALaVista(sobre(deLuis, {
      ephemeralMessage: { message: {
        reactionMessage: { key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid }, text: "👍" },
      } },
    }), YO)).toMatchObject({ event: "message.reaction", data: { emoji: "👍" } });
  });
});

describe("retiradas y ediciones a la vista", () => {
  const { REVOKE, MESSAGE_EDIT, EPHEMERAL_SETTING } = proto.Message.ProtocolMessage.Type;

  it("quien retira lo suyo", () => {
    expect(leerALaVista(sobre(deLuis, {
      protocolMessage: { type: REVOKE, key: { id: "M1", remoteJid: GRUPO, fromMe: true } },
    }), YO)).toMatchObject({
      event: "message.deleted",
      data: { key: { id: "M1", fromMe: false, participant: LUIS.lid }, ajeno: false, by: { address: LUIS.lid, fromMe: false } },
    });
  });

  it("retirar lo de OTRO se dice: solo vale si administra el grupo", () => {
    expect(leerALaVista(sobre(deLuis, {
      protocolMessage: { type: REVOKE, key: { id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid } },
    }), YO)).toMatchObject({ data: { ajeno: true, key: { id: "M1", fromMe: false, participant: ANA.lid }, by: { address: LUIS.lid } } });
    // Y cuando lo que se retira es nuestro, se reconoce por el LID.
    expect(leerALaVista(sobre(deLuis, {
      protocolMessage: { type: REVOKE, key: { id: "M9", remoteJid: GRUPO, fromMe: false, participant: MI_LID } },
    }), YO)).toMatchObject({ data: { ajeno: true, key: { id: "M9", fromMe: true } } });
  });

  it("una edición trae el texto nuevo y quién la hizo", () => {
    expect(leerALaVista(sobre(deLuis, {
      protocolMessage: {
        type: MESSAGE_EDIT, key: { id: "M1", remoteJid: GRUPO, fromMe: true },
        timestampMs: AHORA_S * 1000, editedMessage: { conversation: "corregido" },
      },
    }), YO)).toMatchObject({
      event: "message.updated",
      data: { key: { id: "M1" }, text: "corregido", by: { address: LUIS.lid, fromMe: false }, at: AHORA_S * 1000 },
    });
  });

  it("las órdenes internas no son mensajes ni cambios: no hay nada que hacer", () => {
    expect(leerALaVista(sobre(deLuis, {
      protocolMessage: { type: EPHEMERAL_SETTING, key: { id: "X", remoteJid: GRUPO }, ephemeralExpiration: 86400 },
    }), YO)).toBeNull();
  });

  it("un mensaje normal no es ninguna de estas cosas", () => {
    expect(leerALaVista(sobre(deLuis, { conversation: "hola" }), YO)).toBeUndefined();
    expect(esCifrado(sobre(deLuis, { conversation: "hola" }))).toBe(false);
  });
});

describe("lo que va cifrado con el secreto de otro mensaje", () => {
  const secreto = Buffer.alloc(32, 9);
  const opciones = ["Martes 20", "Martes 27", "Sede San Isidro"];
  /** La encuesta de Ana en el grupo, como está guardada: pasada por JSON. */
  const encuesta = JSON.parse(JSON.stringify({
    key: { id: "ENC1", remoteJid: GRUPO, participant: ANA.lid },
    messageTimestamp: AHORA_S - 60,
    message: {
      pollCreationMessageV3: { name: "¿Qué día?", options: opciones.map((optionName) => ({ optionName })) },
      messageContextInfo: { messageSecret: secreto.toString("base64") },
    },
  })) as WAMessage;

  const guardados = (...ms: WAMessage[]): ParaAbrir["original"] =>
    async (key) => ms.find((m) => m.key.id === key.id) ?? null;

  /** Cifra como el teléfono de quien lo manda, con la pareja de direcciones que él usa. */
  function cifrar(
    plano: Uint8Array, id: string, originalSender: string, addonSender: string,
    uso: Parameters<typeof messageSecretCrypto.encryptAddon>[5],
  ) {
    const encIv = randomBytes(12);
    return {
      encIv,
      encPayload: messageSecretCrypto.encryptAddon(plano, secreto, encIv, id, { originalSender, addonSender }, uso),
    };
  }
  const voto = (elegidas: string[], autor: string, votante: string) => ({
    pollUpdateMessage: {
      pollCreationMessageKey: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      vote: cifrar(
        proto.Message.PollVoteMessage.encode({
          selectedOptions: elegidas.map((o) => Buffer.from(huellaDeOpcion(o), "hex")),
        }).finish(), "ENC1", autor, votante, "Poll Vote",
      ),
      senderTimestampMs: AHORA_S * 1000,
    },
  });

  it("un voto dice qué se marcó, quién votó y en qué encuesta", async () => {
    const r = await abrirCifrado(
      sobre(deLuis, voto(["Martes 27"], ANA.lid, LUIS.lid)), { yo: YO, original: guardados(encuesta) },
    );
    expect(r).toEqual({ hecho: { event: "poll.vote", data: {
      key: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
      poll: { id: "ENC1" }, voter: LUIS.lid, voterAlt: LUIS.pn, fromMe: false,
      huellas: [huellaDeOpcion("Martes 27")], at: AHORA_S * 1000,
    } } });
  });

  it("abre aunque se cifrara con los teléfonos y el sobre traiga los LID", async () => {
    /*
     * WhatsApp no dice con qué direcciones se cifró, y confundirlas no da un
     * error: da un voto que no abre. Quien votó trae su teléfono en el sobre;
     * el de quien creó la encuesta solo lo sabe el mapa de la sesión.
     */
    const lidMapping = {
      getPNForLID: async (lid: string) => (lid === ANA.lid ? ANA.pn : null),
      getLIDForPN: async () => null,
    } as unknown as NonNullable<ParaAbrir["lidMapping"]>;
    const m = sobre(deLuis, voto(["Martes 20"], ANA.pn, LUIS.pn));
    expect(await abrirCifrado(m, { yo: YO, original: guardados(encuesta), lidMapping }))
      .toMatchObject({ hecho: { data: { huellas: [huellaDeOpcion("Martes 20")] } } });
    // Sin el mapa no hay forma, y se dice: no se inventa un voto vacío.
    expect(await abrirCifrado(m, { yo: YO, original: guardados(encuesta) })).toEqual({ nada: "decrypt-failed" });
  });

  it("varias marcadas, y ninguna es haberlo retirado", async () => {
    const leer = async (elegidas: string[]) => {
      const r = await abrirCifrado(
        sobre(deLuis, voto(elegidas, ANA.lid, LUIS.lid)), { yo: YO, original: guardados(encuesta) },
      );
      return ("hecho" in r && r.hecho.event === "poll.vote") ? r.hecho.data.huellas : null;
    };
    expect(await leer(["Martes 20", "Sede San Isidro"]))
      .toEqual([huellaDeOpcion("Martes 20"), huellaDeOpcion("Sede San Isidro")]);
    expect(await leer([])).toEqual([]);
  });

  it("releído de la base —los bytes en base64— se abre igual", async () => {
    const m = sobre(deLuis, voto(["Martes 27"], ANA.lid, LUIS.lid));
    const releido = JSON.parse(JSON.stringify({ ...m, message: proto.Message.fromObject(m.message!) })) as WAMessage;
    expect(typeof releido.message?.pollUpdateMessage?.vote?.encPayload).toBe("string");
    expect(await abrirCifrado(releido, { yo: YO, original: guardados(encuesta) }))
      .toMatchObject({ hecho: { data: { huellas: [huellaDeOpcion("Martes 27")] } } });
  });

  it("de quién es la encuesta lo dice la encuesta guardada, no la clave que viene dentro", async () => {
    /*
     * Lo de dentro está escrito desde el lado de quien vota, y hasta diciembre
     * de 2026 no siempre se giraba al recibirlo: una guardada entonces dice que
     * la encuesta es «mía» cuando es de Ana.
     */
    const m = sobre(deLuis, voto(["Martes 27"], ANA.lid, LUIS.lid));
    Object.assign(m.message!.pollUpdateMessage!.pollCreationMessageKey!, { fromMe: true, participant: undefined });
    expect(await abrirCifrado(m, { yo: YO, original: guardados(encuesta) })).toMatchObject({ hecho: { data: {
      key: { id: "ENC1", fromMe: false, participant: ANA.lid }, huellas: [huellaDeOpcion("Martes 27")],
    } } });
  });

  it("sin la encuesta dice cuál falta: puede llegar después", async () => {
    const m = sobre(deLuis, voto(["Martes 27"], ANA.lid, LUIS.lid));
    expect(await abrirCifrado(m, { yo: YO, original: async () => null })).toEqual({ falta: "ENC1" });
    // Y si está pero sin su secreto, lo mismo: no hay con qué abrirlo.
    expect(await abrirCifrado(m, {
      yo: YO, original: guardados({ ...encuesta, message: { pollCreationMessageV3: { name: "?" } } } as WAMessage),
    })).toEqual({ falta: "ENC1" });
  });

  it("una reacción en el grupo de avisos de una comunidad va cifrada", async () => {
    // Eran 99 de los 107 «mensaje no compatible» que había en el hilo.
    const aviso = {
      key: { id: "AV1", remoteJid: GRUPO, participant: ANA.lid }, messageTimestamp: AHORA_S - 60,
      message: { conversation: "Corte de agua", messageContextInfo: { messageSecret: secreto } },
    } as WAMessage;
    const m = sobre(deLuis, {
      encReactionMessage: {
        targetMessageKey: { id: "AV1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
        ...cifrar(
          proto.Message.ReactionMessage.encode({ text: "🙏", senderTimestampMs: AHORA_S * 1000 }).finish(),
          "AV1", ANA.lid, LUIS.lid, "Enc Reaction",
        ),
      },
    });
    expect(esCifrado(m)).toBe(true);
    expect(await abrirCifrado(m, { yo: YO, original: guardados(aviso) })).toEqual({ hecho: {
      event: "message.reaction",
      data: {
        key: { id: "AV1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
        emoji: "🙏", reactor: LUIS.lid, reactorAlt: LUIS.pn, fromMe: false, at: AHORA_S * 1000,
      },
    } });
  });

  it("una opción que alguien añade a la encuesta", async () => {
    const m = sobre(deLuis, {
      secretEncryptedMessage: {
        targetMessageKey: { id: "ENC1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid },
        secretEncType: 5 as never,
        ...cifrar(
          proto.Message.encode({ pollAddOptionMessage: { addOption: { optionName: "Otro día" } } } as never).finish(),
          "ENC1", ANA.lid, LUIS.lid, "Poll Add Option",
        ),
      },
    });
    expect(await abrirCifrado(m, { yo: YO, original: guardados(encuesta) }))
      .toMatchObject({ hecho: { event: "message.updated", data: { key: { id: "ENC1" }, poll: { add: "Otro día" } } } });
  });
});

describe("ediciones cifradas", () => {
  /*
   * Una edición REAL, sacada de un grupo, con el secreto de su mensaje
   * original. Si la receta cambiara, esta prueba es la que lo diría: el GCM no
   * abre con una clave casi buena.
   */
  const REAL = {
    id: "3EB01DDC7B8BD21BAACE51", author: "13061666689054@lid",
    secret: "lGoYh9lNLOd82l33ZR+b2CCCHrbrMqqePxigZIgBTPQ=",
    encPayload: "KlRxAT2oYUrX1GWa7iyw/Akw46K2T5jNttsqu7FxbH1DGS8qHGfMv9aM1J2n1MHxYHd1dCbI1YAhZ/UMbrpCnNdIK29HERjvAG3hfegllrXjegm76N5SpUm/ViiRiwauZgEbgiH+n/9btHyhQV8+jbN9uphCD5p3wpnITmS3Ice1TtsO8MLc3aKzD3pw71EHPNB+UqbnRYCZLDsL490b9Z12Yn9DBJaCNvo=",
    encIv: "ZkRYE4iWgYoXkLhh",
  };
  const original = {
    key: { id: REAL.id, remoteJid: GRUPO, participant: REAL.author }, messageTimestamp: AHORA_S - 60,
    message: { conversation: "antes", messageContextInfo: { messageSecret: REAL.secret } },
  } as unknown as WAMessage;
  const edicion = (participant: string, enSegundos = AHORA_S) => sobre(
    { remoteJid: GRUPO, participant, participantAlt: "51926611850@s.whatsapp.net" },
    {
      secretEncryptedMessage: {
        // Como lo manda quien edita: para él, el mensaje es suyo.
        targetMessageKey: { id: REAL.id, fromMe: true, remoteJid: GRUPO },
        encPayload: REAL.encPayload, encIv: REAL.encIv, secretEncType: "MESSAGE_EDIT",
      },
    } as never, enSegundos,
  );

  it("abre la edición y devuelve el texto nuevo, con quién la hizo", async () => {
    const r = await abrirCifrado(edicion(REAL.author), { yo: YO, original: async () => original });
    expect(r).toMatchObject({ hecho: { event: "message.updated", data: {
      key: { id: REAL.id, fromMe: false },
      text: "ya tuvimos un vecino regidor q al mes presumia su camioneta",
      by: { address: REAL.author, fromMe: false },
    } } });
    // La hora de la edición, como número de verdad: venía como `Long` de
    // protobuf y salía NaN, que hacía fallar el guardado de toda edición real.
    const { at } = (r as { hecho: { data: { at: number } } }).hecho.data;
    expect(Number.isFinite(at)).toBe(true);
    expect(at).toBeGreaterThan(1_700_000_000_000);
  });

  it("la de quien no escribió el mensaje no vale, aunque diga que es suyo", async () => {
    expect(await abrirCifrado(edicion("51900000000@s.whatsapp.net"), { yo: YO, original: async () => original }))
      .toEqual({ nada: "sender-mismatch" });
  });

  it("fuera de plazo se descarta, como hace WhatsApp", async () => {
    expect(await abrirCifrado(edicion(REAL.author, AHORA_S + 3600), { yo: YO, original: async () => original }))
      .toEqual({ nada: "outside-edit-window" });
  });
});

describe("de huellas a opciones", () => {
  const opciones = ["Rojo", "Azul", "Verde"];

  it("encuentra cada opción por la huella de su texto", () => {
    expect(opcionesDeHuellas([huellaDeOpcion("Verde"), huellaDeOpcion("Rojo")], opciones)).toEqual([0, 2]);
    expect(opcionesDeHuellas([], opciones)).toEqual([]);
  });

  it("en una con fotos, por la huella que trae la encuesta", () => {
    expect(opcionesDeHuellas(["aa11"], opciones, [null, "aa11", null])).toEqual([1]);
  });

  it("si no reconoce ninguna lo dice: no es lo mismo que retirar el voto", () => {
    expect(opcionesDeHuellas(["ffff"], opciones)).toBeNull();
    // Reconocer una sí es un voto, aunque la otra sea una opción que no tenemos.
    expect(opcionesDeHuellas(["ffff", huellaDeOpcion("Azul")], opciones)).toEqual([1]);
  });
});

describe("la foto de un mensaje del historial", () => {
  it("trae sus reacciones y sus votos ya resueltos, con quién es cada cual", () => {
    expect(fotoDe({
      key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid }, messageTimestamp: AHORA_S,
      reactions: [
        { key: { fromMe: false, participant: LUIS.lid }, text: "👍", senderTimestampMs: AHORA_S * 1000 },
        { key: { fromMe: true, id: "R2" }, text: "😂", senderTimestampMs: String(AHORA_S * 1000 + 5) },
      ],
      pollUpdates: [{
        pollUpdateMessageKey: { fromMe: false, participant: LUIS.lid },
        vote: { selectedOptions: [Buffer.from(huellaDeOpcion("Rojo"), "hex")] },
        senderTimestampMs: AHORA_S * 1000,
      }],
    } as unknown as WAMessage, YO)).toEqual({
      id: "M1", chat: GRUPO,
      reactions: [
        { reactor: LUIS.lid, fromMe: false, emoji: "👍", at: AHORA_S * 1000 },
        { reactor: MI_PN, reactorAlt: MI_LID, fromMe: true, emoji: "😂", at: AHORA_S * 1000 + 5 },
      ],
      votes: [{ voter: LUIS.lid, fromMe: false, huellas: [huellaDeOpcion("Rojo")], at: AHORA_S * 1000 }],
    });
  });

  it("sin nada colgado no hay foto: que no venga no asegura que no lo haya", () => {
    expect(fotoDe({ key: { id: "M1", remoteJid: GRUPO } } as WAMessage, YO)).toBeNull();
  });
});
