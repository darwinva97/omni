import { describe, it, expect } from "vitest";
import { asLineId, parseAddress, type EventEnvelope } from "@omni/shared";
import {
  BaileysDriver, ackToState, cifrarVoto, descifrarVoto, deterministicMessageId, encuestaDe, esVacio,
  citadoDe, descifrarEdicion, detallesDeMedio, extractMentions, extractSecretEdit, hostDeMedio, HOST_DE_MEDIOS, extractPollVote, extractReply, extractText,
  messageKind, toNewsletterMetadata,
} from "./driver.js";
import { createFakeSocket, type FakeSocketControl } from "./fake-socket.js";
import { generateMessageIDV2 } from "baileys";

const LINE = asLineId("l1");

async function conectado(
  user?: Parameters<typeof createFakeSocket>[0],
): Promise<{ driver: BaileysDriver; fake: FakeSocketControl; eventos: EventEnvelope[] }> {
  const fake = createFakeSocket(user);
  const driver = new BaileysDriver({
    makeSocket: () => fake.socket,
    fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
    reconnectBaseMs: 10,
  });
  const eventos: EventEnvelope[] = [];
  driver.subscribe((e) => void eventos.push(e));
  await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: { orgId: "org1" } });
  fake.emitConnection({ connection: "open" });
  await new Promise((r) => setTimeout(r, 20));
  return { driver, fake, eventos };
}

describe("acuses de WhatsApp", () => {
  it("traduce cada código a su estado", () => {
    expect(ackToState(1)).toBe("sent");
    expect(ackToState(2)).toBe("delivered");
    expect(ackToState(3)).toBe("read");
    expect(ackToState(4)).toBe("played");
    expect(ackToState(0)).toBe("failed");
  });

  it("un código desconocido no inventa un estado", () => {
    expect(ackToState(99)).toBeNull();
    expect(ackToState(null)).toBeNull();
    expect(ackToState(undefined)).toBeNull();
  });
});

describe("extracción de texto", () => {
  it("lee el texto simple", () => {
    expect(extractText({ conversation: "hola" })).toBe("hola");
  });

  it("lee el texto con formato, que va en otro campo", () => {
    // Asumir sólo `conversation` es el fallo más común al integrar: cualquier
    // mensaje con enlace o con formato llega por `extendedTextMessage`.
    expect(extractText({ extendedTextMessage: { text: "con *formato*" } })).toBe("con *formato*");
  });

  it("lee el pie de una imagen o un vídeo", () => {
    expect(extractText({ imageMessage: { caption: "mira esto" } })).toBe("mira esto");
    expect(extractText({ videoMessage: { caption: "vídeo" } })).toBe("vídeo");
  });

  it("un mensaje sin texto devuelve null, no cadena vacía", () => {
    expect(extractText({ stickerMessage: {} })).toBeNull();
    expect(extractText(null)).toBeNull();
  });

  it("desenvuelve el mensaje efímero, el de una vez y el documento con pie", () => {
    // Sin desenvolver, un PDF con texto o una foto de una sola vez llegaban
    // como «mensaje no compatible»: arriba solo estaba la caja.
    expect(extractText({ ephemeralMessage: { message: { conversation: "efímero" } } }))
      .toBe("efímero");
    expect(extractText({ viewOnceMessageV2: { message: { imageMessage: { caption: "una vez" } } } }))
      .toBe("una vez");
    expect(extractText({
      documentWithCaptionMessage: { message: { documentMessage: { caption: "el informe" } } },
    })).toBe("el informe");
  });

  it("lee el texto de una plantilla de empresa", () => {
    // Las manda cualquier negocio y el texto va varios niveles adentro: se
    // veían como mensajes vacíos.
    expect(extractText({
      templateMessage: { interactiveMessageTemplate: { body: { text: "Hola 👋" } } },
    })).toBe("Hola 👋");
    expect(extractText({
      templateMessage: { hydratedTemplate: { hydratedContentText: "tu pedido llegó" } },
    })).toBe("tu pedido llegó");
  });

  it("lee lo que contestó quien pulsó un botón", () => {
    expect(extractText({ buttonsResponseMessage: { selectedDisplayText: "Sí, continuar" } }))
      .toBe("Sí, continuar");
  });
});

describe("a qué responde un mensaje", () => {
  const cita = (message: unknown) => extractReply({ message } as never);

  it("lee el identificador, el autor y una copia del citado", () => {
    /*
     * WhatsApp manda la cita COMPLETA dentro del mensaje que responde. Es lo
     * que permite enseñarla cuando el original nunca pasó por aquí —de antes
     * de enlazar la línea— y por eso se guarda la copia, no solo el id.
     */
    expect(cita({
      extendedTextMessage: {
        text: "sí, eso",
        contextInfo: {
          stanzaId: "ABC123",
          participant: "51988777666@s.whatsapp.net",
          quotedMessage: { conversation: "¿lo tienes?" },
        },
      },
    })).toEqual({
      id: "ABC123",
      author: "51988777666@s.whatsapp.net",
      kind: "text",
      text: "¿lo tienes?",
    });
  });

  it("el contextInfo NO está arriba: vive dentro del nodo del contenido", () => {
    // Buscarlo en la raíz es el fallo evidente, y deja sin cita a todas las
    // respuestas a una foto o a un audio, que es la mitad de ellas.
    const c = cita({
      imageMessage: {
        caption: "mira",
        contextInfo: { stanzaId: "FOTO1", quotedMessage: { audioMessage: {} } },
      },
    });
    expect(c?.id).toBe("FOTO1");
    expect(c?.kind).toBe("audio");
    // Un audio no tiene texto, y eso NO es una cita vacía: el panel pone su
    // etiqueta. Por eso se devuelve `null` y no cadena vacía.
    expect(c?.text).toBeNull();
  });

  it("también dentro de un envoltorio", () => {
    expect(cita({
      ephemeralMessage: {
        message: {
          extendedTextMessage: {
            text: "ya va",
            contextInfo: { stanzaId: "EFI1", quotedMessage: { conversation: "¿y eso?" } },
          },
        },
      },
    })?.id).toBe("EFI1");
  });

  it("un mensaje que no responde a nada devuelve null", () => {
    expect(cita({ conversation: "hola" })).toBeNull();
    // Un `contextInfo` sin `stanzaId` no es una cita: lo llevan los mensajes
    // reenviados y los que mencionan a alguien.
    expect(cita({
      extendedTextMessage: { text: "@alguien", contextInfo: { mentionedJid: ["x@lid"] } },
    })).toBeNull();
    expect(cita(null)).toBeNull();
  });
});

describe("encuestas", () => {
  it("lee la pregunta, las opciones y el secreto que abre los votos", () => {
    const e = encuestaDe({
      message: {
        pollCreationMessageV3: {
          name: "¿Qué día?",
          options: [{ optionName: "Martes 20" }, { optionName: "Martes 27" }],
          selectableOptionsCount: 1,
        },
        messageContextInfo: { messageSecret: new Uint8Array(32).fill(7) },
      },
    } as never);
    expect(e?.question).toBe("¿Qué día?");
    expect(e?.options).toEqual(["Martes 20", "Martes 27"]);
    expect(e?.secret).toBe(Buffer.alloc(32, 7).toString("base64"));
    expect(e?.multiple).toBe(false);
  });

  it("cero opciones seleccionables significa VARIAS, no ninguna", () => {
    /*
     * Es lo que WhatsApp pone en una encuesta de opción múltiple. Leerlo como
     * «ninguna» enseñaría «una respuesta» justo donde se pueden marcar varias.
     */
    const e = encuestaDe({
      message: {
        pollCreationMessage: {
          name: "¿Qué prefieres?",
          options: [{ optionName: "A" }, { optionName: "B" }],
          selectableOptionsCount: 0,
        },
      },
    } as never);
    expect(e?.multiple).toBe(true);
  });

  it("un voto NO es un mensaje: sale por su propio camino", () => {
    /*
     * Es lo que llenó un grupo real de 143 burbujas de «mensaje no
     * compatible»: una encuesta y todo el equipo votando.
     */
    const v = extractPollVote({
      key: { id: "VOTO1", remoteJid: "120@g.us", participant: "51988777666@s.whatsapp.net" },
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: {
            id: "ENCUESTA1", fromMe: false, remoteJid: "120@g.us",
            participant: "51900111222@s.whatsapp.net",
          },
          vote: { encPayload: new Uint8Array([1, 2, 3]), encIv: new Uint8Array([4, 5]) },
          senderTimestampMs: 1700000000000,
        },
      },
    } as never);
    expect(v?.poll.id).toBe("ENCUESTA1");
    // Las DOS direcciones: la clave de descifrado se deriva de ambas, y
    // confundirlas no da un error, da un voto que no abre.
    expect(v?.poll.author).toBe("51900111222@s.whatsapp.net");
    expect(v?.voter).toBe("51988777666@s.whatsapp.net");
    expect(v?.at).toBe(1700000000000);
  });

  it("un mensaje normal no es un voto", () => {
    expect(extractPollVote({ key: { id: "X" }, message: { conversation: "hola" } } as never))
      .toBeNull();
  });

  it("lee el secreto Y la copia releída de la base, que ya no son bytes", () => {
    /*
     * Esta prueba existe por un fallo real y caro.
     *
     * El nodo original se guarda tal cual, y al releerlo de JSON los bytes ya
     * son una cadena en base64. Codificarla otra vez daba una clave distinta y
     * un voto que no abría —sin ningún error que lo dijera—, y el motor lee el
     * secreto justamente de ahí.
     */
    const secreto = Buffer.alloc(32, 7).toString("base64");
    const releida = encuestaDe({
      message: {
        pollCreationMessageV3: { name: "¿Qué día?", options: [{ optionName: "A" }] },
        messageContextInfo: { messageSecret: secreto },
      },
    } as never);
    expect(releida?.secret).toBe(secreto);

    const voto = extractPollVote({
      key: { id: "V", remoteJid: "120@g.us", participant: "51988777666@s.whatsapp.net" },
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: { id: "E", participant: "51900111222@s.whatsapp.net" },
          vote: { encPayload: "AQID", encIv: "BAU=" },
        },
      },
    } as never);
    expect(voto?.vote.encPayload).toBe("AQID");
    expect(voto?.vote.encIv).toBe("BAU=");
  });

  it("descifrar un voto devuelve las opciones que se marcaron", async () => {
    /*
     * Ida y vuelta con el cifrado REAL de WhatsApp: se construye el voto con
     * las mismas primitivas que usa el teléfono y se comprueba que vuelve.
     * Una prueba contra un doble no diría nada: lo que falla aquí es la
     * derivación de la clave, y eso solo se ve cifrando de verdad.
     */
    const { createHash, createCipheriv, createHmac } = await import("node:crypto");
    const { proto } = await import("baileys");

    const pollId = "ENCUESTA1";
    const autor = "51900111222@s.whatsapp.net";
    const votante = "51988777666@s.whatsapp.net";
    const secreto = Buffer.alloc(32, 9);
    const opciones = ["Martes 20", "Martes 27", "Sede san Isidro"];
    const elegida = "Martes 27";

    const firma = Buffer.concat([
      Buffer.from(pollId), Buffer.from(autor), Buffer.from(votante),
      Buffer.from("Poll Vote"), Buffer.from([1]),
    ]);
    const key0 = createHmac("sha256", Buffer.alloc(32)).update(secreto).digest();
    const clave = createHmac("sha256", key0).update(firma).digest();

    const payload = proto.Message.PollVoteMessage.encode({
      selectedOptions: [createHash("sha256").update(elegida).digest()],
    }).finish();

    const iv = Buffer.alloc(12, 3);
    const cifrador = createCipheriv("aes-256-gcm", clave, iv);
    cifrador.setAAD(Buffer.from(`${pollId} ${votante}`));
    const cuerpo = Buffer.concat([
      cifrador.update(payload), cifrador.final(), cifrador.getAuthTag(),
    ]);

    /*
     * El voto y la encuesta pasan por JSON antes de abrirse, que es por donde
     * pasan de verdad: el motor los lee de la base. Si el ida y vuelta solo se
     * probara con los bytes en memoria, el fallo del doble codificado no
     * saldría aquí nunca.
     */
    const nodoEncuesta = JSON.parse(JSON.stringify({
      message: {
        pollCreationMessageV3: {
          name: "¿Qué día?", options: opciones.map((o) => ({ optionName: o })),
        },
        messageContextInfo: { messageSecret: secreto.toString("base64") },
      },
    }));
    const nodoVoto = JSON.parse(JSON.stringify({
      key: { id: "V", remoteJid: "120@g.us", participant: votante },
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: { id: pollId, participant: autor },
          vote: { encPayload: cuerpo.toString("base64"), encIv: iv.toString("base64") },
        },
      },
    }));

    const e = encuestaDe(nodoEncuesta as never)!;
    const v = extractPollVote(nodoVoto as never)!;
    expect(descifrarVoto(
      v.vote,
      { pollId: v.poll.id, pollAuthor: v.poll.author, voter: v.voter, secret: e.secret! },
      e.options,
    )).toEqual([elegida]);
  });
});

describe("votar en una encuesta", () => {
  const secreto = Buffer.alloc(32, 7).toString("base64");
  const opciones = ["Lunes", "Martes", "Miércoles"];
  /** Una encuesta ajena en un grupo por LID, como la guarda el motor. */
  const original = {
    key: {
      id: "ENC1", remoteJid: "120363405888628569@g.us", fromMe: false,
      participant: "200000000000001@lid", participantAlt: "51900111222@s.whatsapp.net",
    },
    message: {
      pollCreationMessageV3: {
        name: "¿Qué día?", options: opciones.map((o) => ({ optionName: o })),
        selectableOptionsCount: 0,
      },
      messageContextInfo: { messageSecret: secreto },
    },
  };

  it("cifrar y descifrar dan las mismas opciones, también varias o ninguna", () => {
    const ctx = { pollId: "P", pollAuthor: "a@lid", voter: "b@lid", secret: secreto };
    for (const elegidas of [["Martes"], ["Lunes", "Miércoles"], []]) {
      expect(descifrarVoto(cifrarVoto(elegidas, ctx), ctx, opciones)).toEqual(elegidas);
    }
  });

  it("en un grupo por LID cifra con los dos LID, no con los teléfonos", async () => {
    /*
     * Es lo que decide si alguien más puede leer el voto: quien lo recibe
     * deriva la clave con las direcciones del sobre, y en este grupo el sobre
     * trae LID. Con el teléfono de cualquiera de los dos, no abre.
     */
    const { driver, fake } = await conectado({
      id: "51999888777:4@s.whatsapp.net", lid: "300000000000009:4@lid", name: "Línea",
    });
    const grupo = parseAddress("120363405888628569@g.us");
    await driver.votePoll(LINE, grupo, { messageId: "ENC1", raw: original }, ["Martes"]);

    expect(fake.relayed).toHaveLength(1);
    const { jid, message } = fake.relayed[0]! as {
      jid: string;
      message: { pollUpdateMessage: {
        pollCreationMessageKey: Record<string, unknown>;
        vote: { encPayload: Uint8Array; encIv: Uint8Array };
      } };
    };
    expect(jid).toBe(grupo.value);
    // Sin `polltype="vote"` el servidor lo acepta y no llega a ningún teléfono.
    expect(fake.relayed[0]!.options).toMatchObject({
      additionalNodes: [{ tag: "meta", attrs: { polltype: "vote" } }],
    });
    const nodo = message.pollUpdateMessage;
    expect(nodo.pollCreationMessageKey).toMatchObject({
      id: "ENC1", fromMe: false, participant: "200000000000001@lid",
    });
    const voto = {
      encPayload: Buffer.from(nodo.vote.encPayload).toString("base64"),
      encIv: Buffer.from(nodo.vote.encIv).toString("base64"),
    };
    const abrir = (pollAuthor: string, voter: string) =>
      descifrarVoto(voto, { pollId: "ENC1", pollAuthor, voter, secret: secreto }, opciones);
    expect(abrir("200000000000001@lid", "300000000000009@lid")).toEqual(["Martes"]);
    expect(() => abrir("51900111222@s.whatsapp.net", "51999888777@s.whatsapp.net")).toThrow();
  });

  it("sin el original no hay secreto, y lo dice en vez de mandar un voto ilegible", async () => {
    const { driver, fake } = await conectado();
    const err = await driver.votePoll(
      LINE, parseAddress("120@g.us"), { messageId: "X", raw: null }, ["Lunes"],
    ).catch((e: unknown) => e as { code?: string });
    expect(err).toMatchObject({ code: "validation_failed" });
    expect(fake.relayed).toHaveLength(0);
  });

  it("al recibir un voto, ofrece de reserva las direcciones tal como vienen", () => {
    // `getKeyAuthor` elige el teléfono; en un grupo por LID se cifró con el LID.
    const v = extractPollVote({
      key: {
        id: "V", remoteJid: "120@g.us",
        participant: "200000000000002@lid", participantAlt: "51911222333@s.whatsapp.net",
      },
      message: {
        pollUpdateMessage: {
          pollCreationMessageKey: {
            id: "ENC1", participant: "200000000000001@lid",
            participantAlt: "51900111222@s.whatsapp.net",
          },
          vote: { encPayload: "AQID", encIv: "BAU=" },
        },
      },
    } as never)!;
    expect(v.voter).toBe("51911222333@s.whatsapp.net");
    expect(v.alternativas.voters).toContain("200000000000002@lid");
    expect(v.alternativas.authors).toContain("200000000000001@lid");
  });
});

describe("sobres vacíos", () => {
  it("un sobre que solo lleva datos de cifrado o de contexto no es un mensaje", () => {
    /*
     * Son la mitad de los que aparecían en el hilo como «mensaje no
     * compatible». No ha pasado nada que contar: ni se publican.
     */
    const v = (message: unknown) => esVacio({ message } as never);
    expect(v({ messageContextInfo: {} })).toBe(true);
    expect(v({ senderKeyDistributionMessage: {} })).toBe(true);
    expect(v({ messageContextInfo: {}, senderKeyDistributionMessage: {} })).toBe(true);
    expect(v(null)).toBe(true);
    // La cabecera de un álbum y el registro de una llamada tampoco: lo que
    // cuentan llega por su lado —las fotos sueltas, el evento de llamada—.
    expect(v({ albumMessage: { expectedImageCount: 3 } })).toBe(true);
    expect(v({ call: { callKey: "x" } })).toBe(true);
  });

  it("pero uno con contenido al lado de esos datos sí lo es", () => {
    const v = (message: unknown) => esVacio({ message } as never);
    expect(v({ messageContextInfo: {}, conversation: "hola" })).toBe(false);
    expect(v({ ephemeralMessage: { message: { conversation: "hola" } } })).toBe(false);
  });
});

describe("tipo de mensaje", () => {
  it("reconoce los tipos habituales", () => {
    const k = (message: unknown) => messageKind({ message } as never);
    expect(k({ conversation: "x" })).toBe("text");
    expect(k({ extendedTextMessage: { text: "x" } })).toBe("text");
    expect(k({ imageMessage: {} })).toBe("image");
    expect(k({ audioMessage: {} })).toBe("audio");
    expect(k({ pollCreationMessageV3: {} })).toBe("poll");
    expect(k({ protocolMessage: {} })).toBe("system");
    expect(k(null)).toBe("unknown");
    expect(k({ algoNuevo: {} })).toBe("unknown");
  });

  it("clasifica lo que manda una empresa, en vez de darlo por ilegible", () => {
    const k = (message: unknown) => messageKind({ message } as never);
    expect(k({ templateMessage: {} })).toBe("template");
    expect(k({ interactiveMessage: {} })).toBe("template");
    expect(k({ buttonsMessage: {} })).toBe("buttons");
    expect(k({ listMessage: {} })).toBe("list");
    // Pulsar un botón es contestar: para el hilo, eso es texto.
    expect(k({ buttonsResponseMessage: {} })).toBe("text");
  });

  it("mira DENTRO del envoltorio, no la caja", () => {
    const k = (message: unknown) => messageKind({ message } as never);
    expect(k({ viewOnceMessageV2: { message: { imageMessage: {} } } })).toBe("image");
    expect(k({ documentWithCaptionMessage: { message: { documentMessage: {} } } }))
      .toBe("document");
    expect(k({ ephemeralMessage: { message: { audioMessage: {} } } })).toBe("audio");
  });
});

describe("identificador derivado", () => {
  it("la misma orden produce siempre el mismo identificador", () => {
    expect(deterministicMessageId("pedido-42")).toBe(deterministicMessageId("pedido-42"));
    expect(deterministicMessageId("pedido-42")).not.toBe(deterministicMessageId("pedido-43"));
  });

  it("tiene la MISMA forma que el que genera Baileys", () => {
    /*
     * Se compara contra el generador DE BAILEYS, no contra una longitud
     * escrita aquí a mano.
     *
     * La versión anterior de esta prueba afirmaba 28 dígitos hexadecimales
     * porque es lo que ponía el código, y el código estaba mal: Baileys usa
     * 18. Con la longitud equivocada el servidor de WhatsApp acepta el envío,
     * devuelve identificador y hasta manda acuses de lectura, y el mensaje no
     * aparece en NINGÚN cliente —ni en el teléfono de quien lo envía—. Una
     * prueba que repite lo que dice el código no comprueba nada.
     */
    const nuestro = deterministicMessageId("x");
    const deBaileys = generateMessageIDV2("51999888777@s.whatsapp.net");

    expect(nuestro).toHaveLength(deBaileys.length);
    expect(nuestro).toMatch(/^3EB0[0-9A-F]+$/);
    expect(deBaileys).toMatch(/^3EB0[0-9A-F]+$/);
  });
});

describe("driver de Baileys: conexión", () => {
  it("emite el QR y no se da por conectado hasta que abre", async () => {
    const fake = createFakeSocket();
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });

    fake.emitConnection({ qr: "QR-DE-PRUEBA" });
    await new Promise((r) => setTimeout(r, 10));
    expect(driver.status(LINE).state).toBe("awaiting-link");
    expect(eventos.some((e) => e.event === "session.qr")).toBe(true);

    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));
    expect(driver.status(LINE).state).toBe("connected");
  });

  it("ante una desvinculación NO reintenta: las credenciales ya no valen", async () => {
    const fake = createFakeSocket();
    let sockets = 0;
    const driver = new BaileysDriver({
      makeSocket: () => { sockets++; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
      reconnectBaseMs: 5,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });

    const boom = Object.assign(new Error("logged out"), { output: { statusCode: 401 } });
    fake.emitConnection({ connection: "close", lastDisconnect: { error: boom as Error } });
    await new Promise((r) => setTimeout(r, 60));

    expect(driver.status(LINE).state).toBe("logged-out");
    expect(eventos.some((e) => e.event === "session.logged_out")).toBe(true);
    expect(sockets, "reintentó pese a estar desvinculado").toBe(1);
  });

  it("ante una caída normal sí reintenta, con retardo creciente", async () => {
    const fake = createFakeSocket();
    let sockets = 0;
    const driver = new BaileysDriver({
      makeSocket: () => { sockets++; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
    linkWaitMs: 0,
      reconnectBaseMs: 5, maxReconnectAttempts: 2,
    });
    await driver.connect({ lineId: LINE, credentials: null, saveCredentials: async () => {}, config: {} });
    const boom = Object.assign(new Error("caída"), { output: { statusCode: 500 } });
    fake.emitConnection({ connection: "close", lastDisconnect: { error: boom as Error } });
    await new Promise((r) => setTimeout(r, 80));
    expect(sockets).toBeGreaterThan(1);
  });
});

describe("driver de Baileys: ingesta", () => {
  it("un mensaje entrante sale como message.received con su texto y tipo", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: "ABC", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { extendedTextMessage: { text: "hola con formato" } },
        pushName: "Ada", messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const recibido = eventos.find((e) => e.event === "message.received")!;
    const data = recibido.data as { text: string; kind: string; pushName: string };
    expect(data.text).toBe("hola con formato");
    expect(data.kind).toBe("text");
    expect(data.pushName).toBe("Ada");
  });

  it("un mensaje propio sale como message.sent, no como recibido", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{ key: { id: "X", remoteJid: "51988777666@s.whatsapp.net", fromMe: true }, message: { conversation: "mío" } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "message.sent")).toBe(true);
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("ignora los mensajes que no son notificaciones nuevas", async () => {
    // `append` es historial que llega al sincronizar: tratarlo como entrante
    // dispararía respuestas automáticas a conversaciones de hace meses.
    // Una vez puesto al día el socket: lo PENDIENTE también llega como
    // `append`, y eso sí se guarda (ver `pendientes.spec.ts`).
    const { fake, eventos } = await conectado();
    fake.emitNodo("CB:ib,,offline");
    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{ key: { id: "VIEJO", remoteJid: "x@s.whatsapp.net", fromMe: false }, message: { conversation: "antiguo" } }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });

  it("traduce los acuses a recibos", async () => {
    const { fake, eventos } = await conectado();
    fake.emitRaw("messages.update", [
      { key: { id: "ABC", remoteJid: "x@s.whatsapp.net", fromMe: true }, update: { status: 3 } },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    const recibo = eventos.find((e) => e.event === "message.receipt")!;
    expect((recibo.data as { state: string }).state).toBe("read");
  });

  it("una llamada entrante se publica y se puede rechazar", async () => {
    const { driver, fake, eventos } = await conectado();
    fake.emitRaw("call", [{ id: "CALL1", from: "51988777666@s.whatsapp.net", status: "offer" }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(eventos.some((e) => e.event === "call.received")).toBe(true);
    await expect(driver.rejectCall(LINE, "CALL1", { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" }))
      .resolves.not.toThrow();
  });
});

describe("driver de Baileys: acciones", () => {
  it("el retardo de escritura anuncia y luego pausa", async () => {
    const { driver, fake } = await conectado();
    await driver.send({
      lineId: LINE, to: { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" },
      clientMessageId: "t1", kind: "text",
      input: { to: "51988777666", text: "hola", typingMs: 10 },
    });
    expect(fake.presence.map((p) => p.presence)).toEqual(["composing", "paused"]);
  });

  it("comprueba si un número existe", async () => {
    const { driver } = await conectado();
    const si = await driver.checkContact(LINE, { kind: "pn", local: "51999000111", value: "51999000111@s.whatsapp.net" });
    expect(si.exists).toBe(true);
    const no = await driver.checkContact(LINE, { kind: "pn", local: "10000000", value: "10000000@s.whatsapp.net" });
    expect(no.exists).toBe(false);
  });

  it("informa por participante al gestionar un grupo", async () => {
    const { driver } = await conectado();
    const res = await driver.updateParticipants(
      LINE, { kind: "group", local: "120", value: "120@g.us" },
      [
        { kind: "pn", local: "51988777666", value: "51988777666@s.whatsapp.net" },
        { kind: "pn", local: "51900000000", value: "51900000000@s.whatsapp.net" },
      ],
      "add",
    );
    expect(res[0]!.ok).toBe(true);
    expect(res[1]!.ok).toBe(false);
    expect(res[1]!.reason).toContain("403");
  });

  it("lee los datos de un grupo con sus roles", async () => {
    const { driver } = await conectado();
    const meta = await driver.groupMetadata(LINE, { kind: "group", local: "120", value: "120@g.us" });
    expect(meta.subject).toBe("Grupo falso");
    expect(meta.participants[0]!.role).toBe("superadmin");
    expect(meta.participants[1]!.role).toBe("member");
  });
});

describe("capacidades declaradas", () => {
  it("NO declara lo que el núcleo oficial no sabe hacer", async () => {
    // Declararlas haría que la API aceptara peticiones que no llegan a ninguna
    // parte. Es preferible un 422 honesto.
    const { driver } = await conectado();
    expect(driver.descriptor.capabilities.has("send.buttons")).toBe(false);
    expect(driver.descriptor.capabilities.has("send.list")).toBe(false);
    expect(driver.descriptor.capabilities.has("label.manage")).toBe(false);
  });

  it("se declara como transporte NO oficial", () => {
    const driver = new BaileysDriver();
    expect(driver.descriptor.risk).toBe("unofficial");
  });
});

describe("reintentos que pide el destinatario", () => {
  it("conserva lo enviado para poder servir el reintento", async () => {
    /*
     * Cuando un dispositivo no consigue descifrar un mensaje pide un
     * REINTENTO, y Baileys nos lo reclama por `getMessage`. Devolver
     * `undefined` —lo que se hacía— significa «no lo tengo»: ese dispositivo
     * se queda sin el mensaje y no hay ningún error por nuestra parte.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    let opciones: Record<string, unknown> = {};
    const driver = new BaileysDriver({
      makeSocket: (o) => { opciones = o as Record<string, unknown>; return fake.socket; },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      // Sin espera: el enlace lo simula `emitConnection` justo después.
      linkWaitMs: 0,
    });
    const line = asLineId("l-retry");
    await driver.connect({
      lineId: line, credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    const receipt = await driver.send({
      lineId: line, to: parseAddress("51988777666"), clientMessageId: "r-1",
      kind: "text", input: { to: "51988777666", text: "hola" },
    });

    const getMessage = opciones["getMessage"] as (k: { id: string }) => Promise<unknown>;
    expect(typeof getMessage).toBe("function");
    expect(await getMessage({ id: receipt.providerMessageId })).toBeDefined();
    // Y de uno que no es nuestro, no se inventa nada.
    expect(await getMessage({ id: "NO-ES-NUESTRO" })).toBeUndefined();
  });
});

describe("reconocer el mensaje propio cuando vuelve", () => {
  it("el eco y el acuse llevan el identificador que pusimos nosotros", async () => {
    /*
     * WhatsApp devuelve SU identificador, y lo que vuelve por los eventos solo
     * lleva ese. Sin este puente, quien envió no reconoce su propio mensaje al
     * volver: el panel dejaba las notas de voz en «queued» para siempre,
     * porque emparejaba por el texto y un audio no tiene.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    const line = asLineId("l-eco");
    await driver.connect({
      lineId: line, credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    const receipt = await driver.send({
      lineId: line, to: parseAddress("51988777666"), clientMessageId: "mio-1",
      kind: "audio", input: { to: "51988777666", audio: { url: "https://x.test/a.ogg" }, ptt: true },
      // El motor resuelve los bytes antes de llegar al driver.
      media: { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/ogg" },
    });

    // El eco que manda WhatsApp de nuestro propio mensaje.
    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: receipt.providerMessageId, remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
        message: { audioMessage: {} }, messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const eco = eventos.find((e) => e.event === "message.sent");
    expect(eco).toBeDefined();
    expect((eco!.data as { clientMessageId?: string }).clientMessageId).toBe("mio-1");

    // Y el acuse, que es lo que saca el mensaje de «queued».
    fake.emitRaw("message-receipt.update", [{
      key: { id: receipt.providerMessageId, remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
      receipt: { readTimestamp: 1_800_000_050 },
    }]);
    await new Promise((r) => setTimeout(r, 20));

    const acuse = eventos.find((e) => e.event === "message.receipt");
    expect((acuse!.data as { clientMessageId?: string }).clientMessageId).toBe("mio-1");
  });

  it("de un mensaje AJENO no se inventa un identificador propio", async () => {
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-ajeno"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "notify",
      messages: [{
        key: { id: "AJENO1", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { conversation: "hola" }, messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const recibido = eventos.find((e) => e.event === "message.received")!;
    expect((recibido.data as { clientMessageId?: string }).clientMessageId).toBeUndefined();
  });
});

describe("lo escrito desde otro dispositivo", () => {
  it("un mensaje propio con type `append` SÍ se ingiere", async () => {
    /*
     * Es lo que uno escribe desde el teléfono con el panel abierto: para el
     * servidor no es una notificación, es un mensaje que se añade a una
     * conversación que ya tienes. Descartarlo dejaba el panel sin la mitad de
     * la conversación, y se descartaba.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-append"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{
        key: { id: "DESDE-EL-MOVIL", remoteJid: "51988777666@s.whatsapp.net", fromMe: true },
        message: { conversation: "escrito desde el teléfono" },
        messageTimestamp: 1_800_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    const enviado = eventos.find((e) => e.event === "message.sent");
    expect(enviado).toBeDefined();
    expect((enviado!.data as { text: string }).text).toBe("escrito desde el teléfono");
  });

  it("pero un mensaje AJENO con `append` no: es relleno de historial", async () => {
    /*
     * WhatsApp usa ese tipo también para rellenar huecos. Tragarlo entero
     * reingeriría conversaciones viejas como si acabaran de llegar: subirían
     * en la lista y se marcarían sin leer.
     */
    const fake = createFakeSocket({ id: "51999888777:1@s.whatsapp.net" });
    const driver = new BaileysDriver({
      makeSocket: () => fake.socket,
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    await driver.connect({
      lineId: asLineId("l-append-2"), credentials: null, saveCredentials: async () => {},
      config: { orgId: "org1" },
    });
    fake.emitConnection({ connection: "open" });
    // Ya puesto al día: lo pendiente, que también es `append`, va aparte.
    fake.emitNodo("CB:ib,,offline");
    await new Promise((r) => setTimeout(r, 10));

    fake.emitRaw("messages.upsert", {
      type: "append",
      messages: [{
        key: { id: "VIEJO", remoteJid: "51988777666@s.whatsapp.net", fromMe: false },
        message: { conversation: "de hace meses" },
        messageTimestamp: 1_700_000_000,
      }],
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(eventos.some((e) => e.event === "message.received")).toBe(false);
  });
});

describe("metadatos de un canal", () => {
  it("lee la respuesta CRUDA que da Baileys al consultar un canal existente", () => {
    /*
     * Es la forma real de `newsletterMetadata`, copiada de lo que devuelve el
     * servidor. Solo se leía la forma plana —la de CREAR un canal— y todo
     * canal existente salía con el nombre vacío.
     */
    const m = toNewsletterMetadata({
      id: "120363233417321714@newsletter",
      thread_metadata: {
        name: { text: "Noticias del barrio" },
        description: { text: "Lo que pasa cerca" },
        invite: "0029VaAbCd",
        subscribers_count: "1532",
        verification: "VERIFIED",
        creation_time: "1700000000",
      },
      viewer_metadata: { role: "SUBSCRIBER" },
    } as never);
    expect(m.name).toBe("Noticias del barrio");
    expect(m.description).toBe("Lo que pasa cerca");
    expect(m.inviteCode).toBe("0029VaAbCd");
    expect(m.subscribers).toBe(1532);
    expect(m.verified).toBe(true);
    expect(m.role).toBe("subscriber");
    expect(m.createdAt).toBe(1700000000 * 1000);
  });

  it("y sigue leyendo la plana, la de crear un canal", () => {
    const m = toNewsletterMetadata({
      id: "1@newsletter", name: "Nuevo", subscribers: 0, creation_time: 1700000000,
    });
    expect(m.name).toBe("Nuevo");
    expect(m.subscribers).toBe(0);
  });

  it("acepta el nombre como cadena, que es lo que dicen los tipos de Baileys", () => {
    expect(toNewsletterMetadata({
      id: "2@newsletter", thread_metadata: { name: "Como cadena" },
    } as never).name).toBe("Como cadena");
  });
});

describe("a quién menciona un mensaje", () => {
  const de = (message: unknown) => extractMentions({ message } as never);

  it("lee las direcciones mencionadas del nodo del contenido", () => {
    /*
     * El texto solo trae `@120238196658384`; quién es ese número viene aquí.
     * Nunca se había leído: 110 mensajes con menciones y ninguna guardada.
     */
    expect(de({
      extendedTextMessage: {
        text: "@120238196658384 porfa",
        contextInfo: { mentionedJid: ["120238196658384@lid"] },
      },
    })).toEqual(["120238196658384@lid"]);
  });

  it("también en el pie de una foto y dentro de un envoltorio", () => {
    expect(de({
      ephemeralMessage: {
        message: {
          imageMessage: {
            caption: "mira @51952631806",
            contextInfo: { mentionedJid: ["51952631806@s.whatsapp.net"] },
          },
        },
      },
    })).toEqual(["51952631806@s.whatsapp.net"]);
  });

  it("sin menciones, lista vacía; y no repite ni acepta basura", () => {
    expect(de({ conversation: "hola" })).toEqual([]);
    expect(de({
      extendedTextMessage: {
        text: "x", contextInfo: { mentionedJid: ["1@lid", "1@lid", 42, "sin-arroba"] },
      },
    })).toEqual(["1@lid"]);
  });
});

describe("lo que hace falta para citar un fichero", () => {
  it("un audio: duración, sin imagen", () => {
    expect(detallesDeMedio({ audioMessage: { seconds: 15, ptt: false, mimetype: "audio/ogg" } }))
      .toEqual({ thumb: null, seconds: 15, ptt: false, fileName: null });
  });

  it("una nota de voz se distingue de un fichero de audio", () => {
    expect(detallesDeMedio({ audioMessage: { seconds: 4, ptt: true } }).ptt).toBe(true);
  });

  it("una foto trae su miniatura, en bytes o ya en base64 al releerla", () => {
    expect(detallesDeMedio({ imageMessage: { jpegThumbnail: new Uint8Array([1, 2, 3]) } }).thumb)
      .toBe("AQID");
    expect(detallesDeMedio({ imageMessage: { jpegThumbnail: "AQID" } }).thumb).toBe("AQID");
  });

  it("un documento, su nombre; y dentro de un envoltorio también", () => {
    expect(detallesDeMedio({
      documentWithCaptionMessage: { message: { documentMessage: { fileName: "Constancia.pdf" } } },
    }).fileName).toBe("Constancia.pdf");
  });

  it("la copia del citado que viaja dentro de la respuesta", () => {
    const citado = citadoDe({
      extendedTextMessage: {
        text: "XDDDD",
        contextInfo: { stanzaId: "A", quotedMessage: { audioMessage: { seconds: 15 } } },
      },
    });
    expect(detallesDeMedio(citado).seconds).toBe(15);
  });
});

describe("de qué servidor bajar un fichero", () => {
  it("un servidor de relleno sin ruta NO se usa: es lo que dejaba 106 stickers sin bajar", () => {
    expect(hostDeMedio("https://a.whatsapp.net")).toBe(HOST_DE_MEDIOS);
    expect(hostDeMedio("https://a.whatsapp.net/")).toBe(HOST_DE_MEDIOS);
  });

  it("una URL completa de WhatsApp sí, con su servidor", () => {
    expect(hostDeMedio("https://mmg.whatsapp.net/v/t62.15575-24/1_n.enc?ccb=11-4"))
      .toBe("mmg.whatsapp.net");
    expect(hostDeMedio("https://media-lim1-1.cdn.whatsapp.net/v/t62/1_n.enc"))
      .toBe("media-lim1-1.cdn.whatsapp.net");
  });

  it("nada que no sea de WhatsApp, ni sin https, ni basura", () => {
    expect(hostDeMedio("https://evil.example/v/t62/1_n.enc")).toBe(HOST_DE_MEDIOS);
    expect(hostDeMedio("https://whatsapp.net.evil.example/v/1")).toBe(HOST_DE_MEDIOS);
    expect(hostDeMedio("http://mmg.whatsapp.net/v/1")).toBe(HOST_DE_MEDIOS);
    expect(hostDeMedio("no es una url")).toBe(HOST_DE_MEDIOS);
    expect(hostDeMedio(null)).toBe(HOST_DE_MEDIOS);
  });
});

describe("ediciones cifradas", () => {
  /*
   * Una edición REAL, sacada de un grupo, con el secreto de su mensaje
   * original. La receta se dedujo de 50 ediciones reales: si cambiara, esta
   * prueba es la que lo diría —el GCM no abre con una clave casi buena—.
   */
  const REAL = {"id": "3EB01DDC7B8BD21BAACE51", "author": "13061666689054@lid", "secret": "lGoYh9lNLOd82l33ZR+b2CCCHrbrMqqePxigZIgBTPQ=", "encPayload": "KlRxAT2oYUrX1GWa7iyw/Akw46K2T5jNttsqu7FxbH1DGS8qHGfMv9aM1J2n1MHxYHd1dCbI1YAhZ/UMbrpCnNdIK29HERjvAG3hfegllrXjegm76N5SpUm/ViiRiwauZgEbgiH+n/9btHyhQV8+jbN9uphCD5p3wpnITmS3Ice1TtsO8MLc3aKzD3pw71EHPNB+UqbnRYCZLDsL490b9Z12Yn9DBJaCNvo=", "encIv": "ZkRYE4iWgYoXkLhh"};

  it("abre la edición y devuelve el texto nuevo", () => {
    const r = descifrarEdicion(
      { encPayload: REAL.encPayload, encIv: REAL.encIv },
      { messageId: REAL.id, author: REAL.author, secret: REAL.secret },
    );
    expect(r.text).toBe("ya tuvimos un vecino regidor q al mes presumia su camioneta");
    // La fecha de la edición, como número de verdad: venía como `Long` de
    // protobuf y salía NaN, que hacía fallar el guardado de toda edición real.
    expect(Number.isFinite(r.editedAt)).toBe(true);
    expect(r.editedAt).toBeGreaterThan(1_700_000_000_000);
  });

  it("con otra dirección no abre: lanza, no inventa", () => {
    expect(() => descifrarEdicion(
      { encPayload: REAL.encPayload, encIv: REAL.encIv },
      { messageId: REAL.id, author: "51900000000@s.whatsapp.net", secret: REAL.secret },
    )).toThrow();
  });

  it("una edición no es un mensaje: sale como cambio del original", () => {
    const e = extractSecretEdit({
      key: { id: "EDIT1", remoteJid: "120@g.us", participant: REAL.author, fromMe: false },
      messageTimestamp: 1700000000,
      message: {
        messageContextInfo: {},
        secretEncryptedMessage: {
          targetMessageKey: { id: REAL.id, fromMe: true, remoteJid: "120@g.us" },
          encPayload: REAL.encPayload, encIv: REAL.encIv, secretEncType: "MESSAGE_EDIT",
        },
      },
    } as never);
    expect(e?.key).toMatchObject({ id: REAL.id, remoteJid: "120@g.us" });
    expect(e?.author).toBe(REAL.author);
    expect(e?.cifrado.tipo).toBe("MESSAGE_EDIT");
  });

  it("la dirección del sobre TAL CUAL va primero, aunque traiga el teléfono", () => {
    // Con el teléfono primero —lo que hace `getKeyAuthor`— 23 de 50 ediciones
    // reales no abrían.
    const e = extractSecretEdit({
      key: { id: "E", remoteJid: "120@g.us", participant: "43276124028961@lid",
        participantAlt: "51926611850@s.whatsapp.net", fromMe: false },
      message: { secretEncryptedMessage: {
        targetMessageKey: { id: "O" }, encPayload: "AA==", encIv: "AA==", secretEncType: 2,
      } },
    } as never);
    expect(e?.author).toBe("43276124028961@lid");
    expect(e?.alternativas).toContain("51926611850@s.whatsapp.net");
  });

  it("lo editado desde el propio teléfono: nuestro participante, sin dispositivo", () => {
    const e = extractSecretEdit({
      key: { id: "E", remoteJid: "120@g.us", participant: "137237811437725@lid", fromMe: true },
      message: { secretEncryptedMessage: {
        targetMessageKey: { id: "O", fromMe: true }, encPayload: "AA==", encIv: "AA==",
        secretEncType: "MESSAGE_EDIT",
      } },
    } as never, "51936854713:25@s.whatsapp.net");
    expect(e?.author).toBe("137237811437725@lid");
    expect(e?.alternativas).toContain("51936854713@s.whatsapp.net");
  });

  it("un mensaje normal no es una edición", () => {
    expect(extractSecretEdit({ key: { id: "X", remoteJid: "a@lid" }, message: { conversation: "hola" } } as never))
      .toBeNull();
  });

  it("fijar un mensaje y compartir el historial son avisos con su texto", () => {
    const k = (message: unknown) => messageKind({ message } as never);
    expect(k({ pinInChatMessage: { type: "PIN_FOR_ALL" } })).toBe("notice");
    expect(extractText({ pinInChatMessage: { type: "PIN_FOR_ALL" } })).toBe("fijó un mensaje");
    expect(extractText({ pinInChatMessage: { type: 2 } })).toBe("dejó de fijar un mensaje");
    expect(k({ messageHistoryNotice: {} })).toBe("notice");
    expect(esVacio({ message: { messageContextInfo: {}, messageHistoryBundle: {} } } as never)).toBe(true);
  });
});

describe("reenviar", () => {
  it("abre el sobre guardado y reenvía el mensaje de Baileys que va dentro", async () => {
    const { driver, fake } = await conectado();
    // Así está en `message.raw`: el sobre del evento, con el mensaje dentro.
    const original = {
      key: { remoteJid: "51988777666@s.whatsapp.net", fromMe: false, id: "ORIG1" },
      message: { conversation: "el catálogo" },
    };
    await driver.forwardMessage(
      LINE,
      {
        chat: parseAddress("51988777666@s.whatsapp.net"), providerMessageId: "ORIG1",
        raw: { key: original.key, kind: "text", text: "el catálogo", raw: original },
      },
      parseAddress("51977666555@s.whatsapp.net"),
    );
    const ultimo = fake.sent.at(-1)!;
    expect(ultimo.jid).toBe("51977666555@s.whatsapp.net");
    expect((ultimo.content as { forward: unknown }).forward).toEqual(original);
  });

  it("sin el original lo dice, y nombra quién sí sabe reenviarlo", async () => {
    const { driver } = await conectado();
    await expect(driver.forwardMessage(
      LINE,
      { chat: parseAddress("51988777666@s.whatsapp.net"), providerMessageId: "MIO1" },
      parseAddress("51977666555@s.whatsapp.net"),
    )).rejects.toThrow(/whatsapp\.web/);
  });
});

describe("volcado del historial", () => {
  const pn = (i: number): string => `5197${String(i).padStart(7, "0")}@s.whatsapp.net`;
  const lid = (i: number): string => `${8000000 + i}@lid`;

  /** El volcado tal como lo arma Baileys: miles de chats con sus mensajes. */
  function volcado(contactos: number, mensajesPorChat = 5): Record<string, unknown> {
    const contacts = [];
    const lidPnMappings = [];
    const messages = [];
    for (let c = 0; c < contactos; c++) {
      contacts.push({ id: pn(c), name: `Contacto ${c}`, lid: lid(c), phoneNumber: pn(c) });
      // La misma pareja que ya trae el contacto, dos veces: así llega.
      lidPnMappings.push({ lid: lid(c), pn: pn(c) }, { lid: lid(c), pn: pn(c) });
      for (let m = 0; m < mensajesPorChat; m++) {
        messages.push({
          key: { remoteJid: pn(c), fromMe: m % 2 === 0, id: `V${c}-${m}` },
          messageTimestamp: 1_700_000_000 + m,
          message: { conversation: `viejo ${m}` },
        });
      }
    }
    // Y parejas que solo vienen sueltas, sin contacto que las traiga.
    for (let c = contactos; c < contactos + 500; c++) lidPnMappings.push({ lid: lid(c), pn: pn(c) });
    return { chats: [], contacts, messages, lidPnMappings, syncType: 2, progress: 100, isLatest: true };
  }

  async function hasta(cond: () => boolean, ms = 20_000): Promise<void> {
    const limite = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > limite) throw new Error("no terminó a tiempo");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("se ingiere por lotes, cediendo el turno, sin perder ni repetir nada", async () => {
    const { driver, fake } = await conectado();
    const CONTACTOS = 20_000;
    const payload = volcado(CONTACTOS);

    /*
     * Un suscriptor que no espera a nada es el peor caso: sin lotes, los
     * cuarenta mil eventos correrían de un tirón. Cuenta cuántos llegan entre
     * dos turnos del event loop y cuántos están en vuelo a la vez.
     */
    const porDireccion = new Map<string, number>();
    let enVuelo = 0;
    let maxEnVuelo = 0;
    let desdeElTurno = 0;
    let maxEntreTurnos = 0;
    let mensajes = 0;
    driver.subscribe(async (e) => {
      if (e.event.startsWith("message.")) mensajes++;
      if (e.event !== "contact.updated") return;
      enVuelo++;
      maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
      desdeElTurno++;
      const d = e.data as { address: string; lid?: string };
      const clave = `${d.address}|${d.lid ?? ""}`;
      porDireccion.set(clave, (porDireccion.get(clave) ?? 0) + 1);
      await Promise.resolve();
      enVuelo--;
    });
    let midiendo = true;
    const turno = (): void => {
      maxEntreTurnos = Math.max(maxEntreTurnos, desdeElTurno);
      desdeElTurno = 0;
      if (midiendo) setImmediate(turno);
    };
    setImmediate(turno);

    const t0 = performance.now();
    fake.emitRaw("messaging-history.set", payload);
    const sincrono = performance.now() - t0;
    // El oyente de Baileys solo encola: nada se ingiere dentro del `emit`.
    expect(porDireccion.size).toBe(0);
    expect(sincrono).toBeLessThan(100);

    const esperados = CONTACTOS + 500;
    await hasta(() => porDireccion.size >= esperados);
    await new Promise((r) => setTimeout(r, 50));
    midiendo = false;

    // Cada contacto y cada pareja suelta, una vez; las repetidas, ninguna más.
    expect(porDireccion.size).toBe(esperados);
    expect([...porDireccion.values()].every((n) => n === 1)).toBe(true);
    expect(porDireccion.get(`${pn(CONTACTOS + 10)}|${lid(CONTACTOS + 10)}`)).toBe(1);
    // Los mensajes del volcado siguen sin ingerirse como si fueran nuevos.
    expect(mensajes).toBe(0);
    expect(maxEnVuelo).toBeLessThanOrEqual(4);
    expect(maxEntreTurnos).toBeLessThanOrEqual(100);
  });

  it("un cambio que llega durante el volcado no se adelanta a él", async () => {
    const { driver, fake } = await conectado();
    const nombres: string[] = [];
    driver.subscribe((e) => {
      const d = e.data as { address?: string; savedName?: string | null };
      if (e.event === "contact.updated" && d.address === pn(4999) && d.savedName) nombres.push(d.savedName);
    });

    fake.emitRaw("messaging-history.set", volcado(5000, 0));
    fake.emitRaw("contacts.update", [{ id: pn(4999), name: "Nombre nuevo" }]);

    await hasta(() => nombres.length >= 2);
    // El del volcado es más viejo: si llegara el último, pisaría al nuevo.
    expect(nombres).toEqual(["Contacto 4999", "Nombre nuevo"]);
  });

  it("los cambios de chat en bloque también van por lotes, uno por chat", async () => {
    const { driver, fake } = await conectado();
    const porChat = new Map<string, Record<string, unknown>[]>();
    driver.subscribe((e) => {
      if (e.event !== "chat.updated") return;
      const d = e.data as { chat: string };
      porChat.set(d.chat, [...(porChat.get(d.chat) ?? []), d]);
    });

    const cambios = Array.from({ length: 3000 }, (_, i) => ({ id: pn(i), archived: true }));
    // El mismo chat dos veces en el mismo bloque: se funde, el último gana.
    cambios.push({ id: pn(0), muteEndTime: 0 } as never);
    fake.emitRaw("chats.update", cambios);
    expect(porChat.size).toBe(0);

    await hasta(() => porChat.size >= 3000);
    await new Promise((r) => setTimeout(r, 20));
    expect(porChat.get(pn(0))).toEqual([{ chat: pn(0), archived: true, mutedUntil: null }]);
    expect([...porChat.values()].every((v) => v.length === 1)).toBe(true);
  });
});

describe("guardado de credenciales", () => {
  /**
   * Conecta con un socket falso y devuelve el almacén de claves que recibió
   * Baileys, para tocarlo como lo toca él al descifrar.
   */
  async function conAlmacen(credsDebounceMs: number) {
    const fake = createFakeSocket();
    let auth: { keys: { set(d: Record<string, Record<string, unknown>>): Promise<void> } } | null = null;
    const guardados: Uint8Array[] = [];
    let enVuelo = 0;
    let maxEnVuelo = 0;
    const driver = new BaileysDriver({
      makeSocket: (opts) => {
        auth = opts.auth as never;
        return fake.socket;
      },
      fetchVersion: (async () => ({ version: [2, 3000, 1] })) as never,
      linkWaitMs: 0,
      credsDebounceMs,
    });
    await driver.connect({
      lineId: LINE, credentials: null, config: { orgId: "org1" },
      saveCredentials: async (blob) => {
        enVuelo++;
        maxEnVuelo = Math.max(maxEnVuelo, enVuelo);
        await new Promise((r) => setTimeout(r, 5)); // la base tarda
        enVuelo--;
        guardados.push(blob);
      },
    });
    fake.emitConnection({ connection: "open" });
    const leer = (b: Uint8Array) =>
      JSON.parse(Buffer.from(b).toString("utf8")) as { keys: { session?: Record<string, unknown> } };
    return { driver, auth: auth!, guardados, leer, maxEnVuelo: () => maxEnVuelo };
  }

  it("una ráfaga de cambios de claves NO es una escritura por cambio", async () => {
    // Lo que pasa al descifrar de golpe los mensajes de un grupo grande: antes
    // eran cientos de copias del almacén en vuelo y el proceso moría (OOM).
    const { auth, guardados, leer, maxEnVuelo } = await conAlmacen(20);

    for (let i = 0; i < 300; i++) {
      await auth.keys.set({ session: { [`contacto-${i}`]: { n: i } } });
    }
    await new Promise((r) => setTimeout(r, 100));

    expect(guardados.length).toBeGreaterThan(0);
    expect(guardados.length).toBeLessThanOrEqual(2);
    expect(maxEnVuelo()).toBe(1);
    // Lo último guardado lo tiene TODO.
    expect(Object.keys(leer(guardados.at(-1)!).keys.session ?? {})).toHaveLength(300);
  });

  it("desconectar guarda lo pendiente sin esperar al plazo", async () => {
    const { driver, auth, guardados, leer } = await conAlmacen(60_000);
    await auth.keys.set({ session: { ultimo: { n: 1 } } });
    expect(guardados).toHaveLength(0);

    await driver.disconnect(LINE);

    expect(guardados).toHaveLength(1);
    expect(leer(guardados[0]!).keys.session).toEqual({ ultimo: { n: 1 } });
  });

  it("flush guarda lo pendiente de todas las líneas sin desconectarlas", async () => {
    const { driver, auth, guardados } = await conAlmacen(60_000);
    await auth.keys.set({ session: { a: { n: 1 } } });

    await driver.flush();

    expect(guardados).toHaveLength(1);
    expect(driver.status(LINE).state).not.toBe("disconnected");
  });
});

describe("reconexión", () => {
  const cierre = (statusCode: number) => ({
    connection: "close",
    lastDisconnect: { error: Object.assign(new Error("Stream Errored"), { output: { statusCode } }) },
  });

  /** Un socket falso NUEVO por apertura, como hace Baileys. */
  function conSockets(opts: { maxReconnectAttempts?: number } = {}) {
    const sockets: FakeSocketControl[] = [];
    let versiones = 0;
    const driver = new BaileysDriver({
      makeSocket: () => {
        const f = createFakeSocket();
        sockets.push(f);
        return f.socket;
      },
      fetchVersion: (async () => { versiones++; return { version: [2, 3000, 1] }; }) as never,
      linkWaitMs: 0,
      reconnectBaseMs: 1,
      reconnectMaxMs: 5,
      ...opts,
    });
    const eventos: EventEnvelope[] = [];
    driver.subscribe((e) => void eventos.push(e));
    const conectar = () => driver.connect({
      lineId: LINE, credentials: null, saveCredentials: async () => {}, config: { orgId: "org1" },
    });
    return { driver, sockets, eventos, conectar, versiones: () => versiones };
  }

  const hasta = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  };

  it("no se rinde: sigue reintentando pasado el límite y avisa una sola vez", async () => {
    // Antes, tras 5 intentos la línea se quedaba caída hasta reconectarla a mano.
    const { sockets, eventos, conectar } = conSockets({ maxReconnectAttempts: 2 });
    await conectar();

    for (let i = 0; i < 6; i++) {
      const n = sockets.length;
      sockets.at(-1)!.emitConnection(cierre(503));
      await hasta(() => sockets.length > n);
    }
    expect(sockets.length).toBe(7);
    expect(eventos.filter((e) => e.event === "session.error")).toHaveLength(1);

    // Y cuando vuelve, vuelve de verdad.
    sockets.at(-1)!.emitConnection({ connection: "open" });
    await hasta(() => eventos.some((e) => e.event === "session.connected"));
    expect(eventos.some((e) => e.event === "session.connected")).toBe(true);
  });

  it("desvinculada no reintenta", async () => {
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(401));
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(1);
  });

  it("desconectar cancela el reintento pendiente", async () => {
    const { driver, sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(503));
    await driver.disconnect(LINE);
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(1);
  });

  it("pedir conectar una línea que ya enseña su QR no abre otra sesión", async () => {
    // Dos sockets con las mismas credenciales se pisan en WhatsApp.
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection({ qr: "QR-1" });
    await new Promise((r) => setTimeout(r, 5));

    const r = await conectar();

    expect(sockets).toHaveLength(1);
    expect(r.status.state).toBe("awaiting-link");
  });

  it("reconectar a mano una línea caída retira la anterior: sin reintentos huérfanos", async () => {
    const { sockets, conectar } = conSockets();
    await conectar();
    sockets[0]!.emitConnection(cierre(503)); // queda un reintento programado

    await conectar(); // la persona pulsa «reconectar»
    const tras = sockets.length;
    await new Promise((r) => setTimeout(r, 40));

    // Solo la nueva: el reintento de la vieja no abrió otro socket.
    expect(tras).toBe(2);
    expect(sockets).toHaveLength(2);
  });

  it("la versión de WhatsApp Web no se pide en cada reconexión", async () => {
    const { sockets, conectar, versiones } = conSockets();
    await conectar();
    for (let i = 0; i < 3; i++) {
      const n = sockets.length;
      sockets.at(-1)!.emitConnection(cierre(503));
      await hasta(() => sockets.length > n);
    }
    expect(sockets.length).toBe(4);
    expect(versiones()).toBe(1);
  });
});
