# ADR-0004 · Reacciones, votos y ediciones: se guarda el estado, no la suma

**Estado**: aceptada · **Fecha**: 2026-12-24

## Contexto

Lo que se veía en el panel no coincidía con WhatsApp. En los datos de una línea
real, el 94 % de las reacciones que se podían comprobar estaban a nombre de quien
había **escrito** el mensaje y no de quien reaccionó, y en vivo los contadores
subían con cada aviso y no bajaban hasta recargar.

Detrás había una sola idea equivocada: tratar cada aviso como «algo más que ha
pasado». WhatsApp no lo garantiza. Los avisos llegan repetidos (uno por
dispositivo, y otra vez al reconectar), desordenados, y a nombre de dos
direcciones distintas de la misma persona.

## Decisión

Una reacción, un voto, una edición o una retirada **no son mensajes**: son un
cambio en uno que ya existe, y lo que se guarda es cómo queda.

- **De cada persona, una**: la última que puso. Cambiar sustituye; quitarla deja
  una fila vacía, para que un aviso viejo que llegue tarde no la resucite.
- **Manda la hora de quien lo hizo**, no la de llegada, con el tope de la hora
  del servidor por si su reloj va adelantado.
- **Una persona es una persona**, la nombre WhatsApp por su teléfono o por su
  LID. Se junta al **leer**, así vale también para quien se descubre después.
- **Los eventos llevan el estado completo** en que queda el mensaje. Quien los
  recibe sustituye y no hace cuentas.
- **Lo que no cambia nada no se escribe ni se anuncia.**

## Quién hace qué

- El **driver** traduce: a qué mensaje, quién, qué y cuándo. También abre lo
  cifrado (votos, reacciones de grupos de avisos, ediciones por LID), que es
  protocolo. Lee del propio mensaje y no de los eventos derivados de Baileys,
  que al ponerse al día junta la reacción con su mensaje y no la anuncia.
- El **motor** guarda y decide: qué es lo último, y si quien edita o retira tiene
  derecho. WhatsApp no lo comprueba por nosotros: el sobre dice «edita el mensaje
  X» y cada cliente mira de quién es.
- La **cuenta** está en un solo sitio (`packages/db/src/hilo.ts`) y la usan la API
  al cargar y el motor en vivo. Recargar no puede cambiar lo que se estaba viendo.

## Consecuencias

- Aplicar dos veces lo mismo da lo mismo. Por eso el panel puede volver a recibir
  lo de los últimos segundos, o pedir la página entera al reconectar, sin miedo.
- `message.reaction` y `poll.vote` cambian de forma: traen `reacciones` y `poll`
  completos, y `reactor` / `voter` es quien lo hizo.
- `apps/engine/src/session/fidelidad.int.spec.ts` es la prueba de todo esto: el
  driver de verdad, Postgres de verdad y un teléfono falso que cifra como
  WhatsApp y escribe las claves desde **su** lado, que es donde fallaba.
