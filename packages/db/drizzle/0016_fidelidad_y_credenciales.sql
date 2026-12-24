-- Dos cosas: las credenciales dejan de reescribirse enteras, y lo que se guardó
-- mal de reacciones, acuses y duplicados se corrige.

-- ── Credenciales, clave a clave ──────────────────────────────────────────────
--
-- La sesión de WhatsApp eran unos tres megas en UNA fila, y WhatsApp cambia una
-- o dos claves por cada mensaje que se descifra: se reescribía el bloque entero
-- cada vez. Con dos líneas eran unos cinco gigas al día de escritura para
-- guardar unos megas de cambios. Aquí cada clave es una fila y solo se escribe
-- la que cambia. `auth_state` se queda con lo que cambia poco.
--
-- Va cifrado como antes, ahora en binario: en base64 ocupa un tercio más.
CREATE TABLE "auth_key" (
  "line_id" text NOT NULL REFERENCES "line"("id") ON DELETE CASCADE,
  "type" text NOT NULL,
  "key_id" text NOT NULL,
  "sealed" bytea NOT NULL,
  CONSTRAINT "auth_key_pk" PRIMARY KEY ("line_id", "type", "key_id")
);
--> statement-breakpoint
-- Lo cifrado no se comprime: intentarlo es gastar CPU para nada.
ALTER TABLE "auth_key" ALTER COLUMN "sealed" SET STORAGE EXTERNAL;
--> statement-breakpoint
-- Las mismas filas se reescriben sin parar: con hueco en la página, el cambio
-- cabe al lado del anterior y no toca el índice. Y una sesión de tres o cuatro
-- kilos se queda en la fila en vez de irse a otra tabla.
ALTER TABLE "auth_key" SET (fillfactor = 60, toast_tuple_target = 4080, autovacuum_vacuum_scale_factor = 0.05);
--> statement-breakpoint

-- ── Reacciones: quién reaccionó ──────────────────────────────────────────────
--
-- En las líneas de Baileys se apuntaban a nombre de quien ESCRIBIÓ el mensaje,
-- no de quien reaccionó. En un chat de dos solo puede haber sido el otro, así
-- que se da la vuelta. En un grupo no hay forma de saberlo: el emoji se
-- conserva sin autor (`?`) y se retira en cuanto llegue una reacción fiable de
-- ese mensaje.
CREATE TEMP TABLE reaccion_corregida ON COMMIT DROP AS
SELECT r.line_id, r.provider_message_id, r.emoji, r.at,
       CASE
         WHEN m.chat_id LIKE '%@lid' OR m.chat_id LIKE '%@s.whatsapp.net'
           THEN CASE WHEN m.from_me THEN m.chat_id ELSE 'yo' END
         ELSE '?' || r.reactor
       END AS reactor
FROM reaction r
JOIN line l ON l.id = r.line_id AND l.channel_kind = 'whatsapp.baileys'
LEFT JOIN LATERAL (
  SELECT chat_id, from_me FROM message
  WHERE line_id = r.line_id AND provider_message_id = r.provider_message_id
  LIMIT 1
) m ON true;
--> statement-breakpoint
DELETE FROM reaction r USING line l
WHERE l.id = r.line_id AND l.channel_kind = 'whatsapp.baileys';
--> statement-breakpoint
INSERT INTO reaction (line_id, provider_message_id, reactor, emoji, at)
SELECT line_id, provider_message_id, reactor, emoji, at FROM reaccion_corregida
ORDER BY at DESC
ON CONFLICT DO NOTHING;
--> statement-breakpoint

-- ── Encuestas: con fotos, anónimas y con plazo ───────────────────────────────
--
-- Un voto no dice «Martes»: dice la huella de la opción. Suele ser la del texto,
-- pero en una encuesta con fotos la trae la propia encuesta. Y quien la crea
-- puede pedir que no se vea quién vota, o ponerle una hora de cierre.
ALTER TABLE "poll"
  ADD COLUMN "option_hashes" jsonb,
  ADD COLUMN "anonymous" boolean NOT NULL DEFAULT false,
  ADD COLUMN "closes_at" timestamptz;
--> statement-breakpoint

-- ── Acuses: un puesto corridos ───────────────────────────────────────────────
--
-- WhatsApp numera 2 = lo tiene el servidor, 3 = entregado, 4 = leído, y se leía
-- con la escala de otra librería, que empieza uno antes. En los chats de dos,
-- «entregado» se guardaba como leído y «leído» como reproducido: había miles de
-- mensajes de TEXTO reproducidos. Los grupos iban por otro camino y están bien.
UPDATE message m
SET state = CASE m.state
  WHEN 'played' THEN 'read' WHEN 'read' THEN 'delivered' WHEN 'delivered' THEN 'sent' END
FROM line l
WHERE l.id = m.line_id AND l.channel_kind = 'whatsapp.baileys'
  AND m.from_me AND m.chat_id NOT LIKE '%@g.us'
  AND m.state IN ('delivered', 'read', 'played');
--> statement-breakpoint

-- ── El mismo mensaje, guardado dos veces ─────────────────────────────────────
--
-- WhatsApp puede reentregar un mensaje con otra hora, y la clave primaria lleva
-- la hora: entraba como si fuera otro. Se queda el que tenga su fichero, y si
-- no el primero.
DELETE FROM message m
USING (
  SELECT id, "timestamp", row_number() OVER (
    PARTITION BY line_id, chat_id, provider_message_id
    ORDER BY (media_key IS NULL), "timestamp"
  ) AS n
  FROM message WHERE provider_message_id IS NOT NULL
) d
WHERE d.n > 1 AND m.id = d.id AND m."timestamp" = d."timestamp";
