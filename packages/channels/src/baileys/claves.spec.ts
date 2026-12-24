import { describe, it, expect } from "vitest";
import { generateMessageIDV2 } from "baileys";
import { parseAddress } from "@omni/shared";
import { autorDe, claveDe, deterministicMessageId, esYo, mensajeGuardado } from "./claves.js";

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

const YO = { id: "51999888777:4@s.whatsapp.net", lid: "300000000000009:4@lid" };
const GRUPO = "120363405888628569@g.us";
const ANA = { lid: "200000000000001@lid", pn: "51900111222@s.whatsapp.net" };

describe("quién mandó un sobre", () => {
  it("en un grupo es el participante, con sus dos direcciones", () => {
    expect(autorDe({ remoteJid: GRUPO, participant: ANA.lid, participantAlt: ANA.pn, id: "X" }, YO))
      .toEqual({ address: ANA.lid, alt: ANA.pn, fromMe: false });
  });

  it("en un chat de dos es el otro lado", () => {
    expect(autorDe({ remoteJid: ANA.lid, remoteJidAlt: ANA.pn, fromMe: false, id: "X" }, YO))
      .toEqual({ address: ANA.lid, alt: ANA.pn, fromMe: false });
  });

  it("lo nuestro es nuestro venga como venga: por la clave, por el teléfono o por el LID", () => {
    const yo = { address: "51999888777@s.whatsapp.net", alt: "300000000000009@lid", fromMe: true };
    expect(autorDe({ remoteJid: ANA.lid, fromMe: true, id: "X" }, YO)).toEqual(yo);
    expect(autorDe({ remoteJid: GRUPO, participant: "300000000000009@lid", fromMe: false, id: "X" }, YO)).toEqual(yo);
    expect(esYo("51999888777:22@s.whatsapp.net", YO)).toBe(true);
    expect(esYo(ANA.pn, YO)).toBe(false);
    expect(esYo(null, YO)).toBe(false);
  });
});

describe("cómo se nombra un mensaje ante WhatsApp", () => {
  it("en un grupo, lo ajeno lleva quién lo escribió; con la dirección con la que llegó", () => {
    // La de la clave guardada y no la que resolvió el motor: en un grupo por
    // LID, el teléfono de esa persona no señala ningún mensaje.
    expect(claveDe(parseAddress(GRUPO), {
      id: "M1", fromMe: false, author: ANA.pn,
      raw: { raw: { key: { id: "M1", remoteJid: GRUPO, participant: ANA.lid, participantAlt: ANA.pn } } },
    })).toEqual({ id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.lid, participantAlt: ANA.pn });
  });

  it("sin el original vale el autor que se guardó", () => {
    expect(claveDe(parseAddress(GRUPO), { id: "M1", fromMe: false, author: ANA.pn }))
      .toEqual({ id: "M1", remoteJid: GRUPO, fromMe: false, participant: ANA.pn });
  });

  it("lo nuestro va como nuestro y sin participante", () => {
    // Iba siempre `fromMe: false`: reaccionar a un mensaje propio señalaba uno
    // que no existe. Aquí se veía y en los demás teléfonos no.
    expect(claveDe(parseAddress(GRUPO), { id: "M2", fromMe: true, author: "x@lid" }))
      .toEqual({ id: "M2", remoteJid: GRUPO, fromMe: true });
  });

  it("en un chat de dos no hay participante", () => {
    expect(claveDe(parseAddress(ANA.pn), { id: "M3", fromMe: false, author: ANA.pn }))
      .toEqual({ id: "M3", remoteJid: ANA.pn, fromMe: false });
  });

  it("en un canal conserva el número del servidor, que es como los nombra", () => {
    expect(claveDe(parseAddress("120363000000000000@newsletter"), {
      id: "N1", fromMe: false, raw: { raw: { key: { id: "N1", server_id: "345" } } },
    })).toMatchObject({ id: "N1", server_id: "345" });
  });
});

describe("el mensaje dentro de lo guardado", () => {
  it("abre el sobre del evento, acepta el mensaje suelto y dice que no al resto", () => {
    const m = { key: { id: "A" }, message: { conversation: "hola" } };
    expect(mensajeGuardado({ key: {}, kind: "text", raw: m })).toBe(m);
    expect(mensajeGuardado(m)).toBe(m);
    expect(mensajeGuardado({ raw: { key: { id: "A" } } })).toBeNull();
    expect(mensajeGuardado(null)).toBeNull();
  });
});
