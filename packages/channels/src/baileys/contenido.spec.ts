import { describe, it, expect } from "vitest";
import {
  citadoDe, detallesDeMedio, encuestaDe, esVacio, extractMentions, extractReply, extractText,
  HOST_DE_MEDIOS, hostDeMedio, messageKind,
} from "./contenido.js";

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
    });
    expect(e?.question).toBe("¿Qué día?");
    expect(e?.options).toEqual(["Martes 20", "Martes 27"]);
    expect(e?.secret).toBe(Buffer.alloc(32, 7).toString("base64"));
    expect(e?.multiple).toBe(false);
    expect(e?.huellas).toBeNull();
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
    });
    expect(e?.multiple).toBe(true);
  });

  it("el secreto releído de la base, que ya no son bytes, es el mismo", () => {
    /*
     * El nodo original se guarda tal cual, y al releerlo de JSON los bytes ya
     * son una cadena en base64. Codificarla otra vez daba una clave distinta y
     * un voto que no abría, sin ningún error que lo dijera.
     */
    const secreto = Buffer.alloc(32, 7).toString("base64");
    expect(encuestaDe({
      message: {
        pollCreationMessageV3: { name: "¿Qué día?", options: [{ optionName: "A" }] },
        messageContextInfo: { messageSecret: secreto },
      },
    })?.secret).toBe(secreto);
  });

  it("en un chat con mensajes temporales el secreto se queda fuera de la caja", () => {
    // Mirando solo dentro, los votos de esas encuestas no se abrían nunca.
    const secreto = Buffer.alloc(32, 5);
    const e = encuestaDe({
      message: {
        messageContextInfo: { messageSecret: secreto },
        ephemeralMessage: {
          message: { pollCreationMessageV3: { name: "¿Vamos?", options: [{ optionName: "Sí" }] } },
        },
      },
    });
    expect(e?.question).toBe("¿Vamos?");
    expect(e?.secret).toBe(secreto.toString("base64"));
  });

  it("todas las versiones del nodo son la misma encuesta, también la envuelta", () => {
    const nodo = { name: "¿Sí?", options: [{ optionName: "sí" }, { optionName: "no" }], selectableOptionsCount: 1 };
    for (const message of [
      { pollCreationMessage: nodo }, { pollCreationMessageV2: nodo }, { pollCreationMessageV3: nodo },
      { pollCreationMessageV4: { message: { pollCreationMessageV3: nodo } } },
      { pollCreationMessageV5: nodo }, { pollCreationMessageV6: nodo },
    ]) {
      const version = Object.keys(message)[0]!;
      expect(encuestaDe({ message }), version).toMatchObject({ question: "¿Sí?", options: ["sí", "no"] });
      expect(messageKind({ message } as never), version).toBe("poll");
      // La pregunta es lo que se enseña en la lista de chats y al citarla.
      expect(extractText(message), version).toBe("¿Sí?");
    }
  });

  it("en una con fotos cada opción trae su huella, que no es la del nombre", () => {
    expect(encuestaDe({
      message: { pollCreationMessageV5: {
        name: "¿Cuál?", options: [{ optionName: "Rojo", optionHash: "aa11" }, { optionName: "Azul" }],
      } },
    })?.huellas).toEqual(["aa11", null]);
  });

  it("si es anónima y hasta cuándo se vota, recién llegada o releída de la base", () => {
    const leer = (extra: object) => {
      const e = encuestaDe({ message: { pollCreationMessageV3: { name: "¿Sí?", options: [{ optionName: "sí" }], ...extra } } })!;
      return [e.anonima, e.cierra?.toISOString() ?? null];
    };
    expect(leer({})).toEqual([false, null]);
    expect(leer({ endTime: 0 })).toEqual([false, null]);
    const fin = Date.parse("2026-12-31T20:00:00Z");
    expect(leer({ hideParticipantName: true, endTime: fin / 1000 })).toEqual([true, new Date(fin).toISOString()]);
    // Al pasar por JSON, un entero de 64 bits vuelve como texto.
    expect(leer({ endTime: String(fin) })).toEqual([false, new Date(fin).toISOString()]);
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

describe("avisos y tarjetas", () => {
  const k = (message: unknown) => messageKind({ message } as never);

  it("fijar un mensaje y compartir el historial son avisos con su texto", () => {
    expect(k({ pinInChatMessage: { type: "PIN_FOR_ALL" } })).toBe("notice");
    expect(extractText({ pinInChatMessage: { type: "PIN_FOR_ALL" } })).toBe("fijó un mensaje");
    expect(extractText({ pinInChatMessage: { type: 2 } })).toBe("dejó de fijar un mensaje");
    expect(k({ messageHistoryNotice: {} })).toBe("notice");
    expect(esVacio({ message: { messageContextInfo: {}, messageHistoryBundle: {} } } as never)).toBe(true);
  });

  it("una invitación a un grupo y un evento dicen de qué son", () => {
    // Salían como «mensaje no compatible»: su título no está donde se miraba.
    const invitacion = { groupInviteMessage: { groupName: "Vecinos", caption: "Únete" } };
    expect(k(invitacion)).toBe("text");
    expect(extractText(invitacion)).toBe("Invitación al grupo «Vecinos»\nÚnete");
    expect(k({ eventMessage: { name: "Asamblea" } })).toBe("text");
    expect(extractText({ eventMessage: { name: "Asamblea" } })).toBe("Evento: Asamblea");
  });
});
