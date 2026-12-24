# ADR-0005 · Al disco va lo que cambia, y una vez

**Estado**: aceptada · **Fecha**: 2026-12-24

## Contexto

Recibir **un** mensaje costaba unos dos megas de escritura en Postgres y trece
esperas al disco. En una máquina con disco lento, dos líneas bastaban para
molestar a todo lo demás.

Casi todo era escribir otra vez lo que ya estaba. La sesión de WhatsApp es un
bloque de unos tres megas y cada mensaje cambia una o dos claves: se guardaba
entera. El nombre de quien escribe, su pareja LID ↔ teléfono y la conversación se
reescribían con cada mensaje para dejarlos igual.

## Decisión

- **Credenciales clave a clave** (`auth_key`), cifradas una a una, con el sitio
  de cada una dentro del sello: una fila copiada en el lugar de otra no abre. Se
  guardan sin esperar al disco: ya se agrupa un segundo en memoria, y si se
  pierde esa pizca WhatsApp la vuelve a negociar.
- **El mensaje y su conversación, en una sentencia**: o están los dos o ninguno,
  y es una espera al disco en vez de dos.
- **Lo que se sabe se recuerda.** Quién es quién, cómo se llama y qué webhooks
  hay se tienen en memoria con caducidad corta. Vale porque **una línea la lleva
  un solo proceso**, que es como escala el motor.
- **Los eventos en vivo no pasan por la base** salvo que haya otro proceso
  escuchando (`EVENT_BUS=postgres`). Cada `NOTIFY` es una escritura.
- **Lo terminado se borra** de la cola de trabajos.

## Lo medido

Mismo banco sobre las dos versiones: un socket falso que emite lo que emite
Baileys por cada mensaje, y una sesión de tamaño real.

| Por mensaje recibido | Antes | Ahora |
|---|---|---|
| Escrito al disco, en ráfaga | 92–98 KB | 4–5 KB |
| Escrito al disco, a ritmo normal | 1.953 KB | 5–28 KB |
| Lo mismo, justo tras un punto de control | 3.738 KB | 76 KB |
| Transacciones que escriben | 13 | 2–4 |
| Consultas | 29–36 | 6–10 |
| CPU del proceso, en ráfaga | 42–54 ms | 22–28 ms |

De las que escriben, una no espera al disco.

Lo que queda a ritmo normal son sobre todo páginas enteras: tras cada punto de
control, Postgres copia entera cada página la primera vez que la toca. Con
`wal_compression = on` bajan a unos 12 KB, y a 31 en el peor caso. Es un ajuste
del servidor de Postgres, no de Omni.

## Consecuencias

- Los oyentes de la ingesta —automatizaciones, plugins— ya no la frenan: cada
  conversación tiene su cola y se respeta el orden dentro de ella.
- Borrar algo de la base a mano con el proceso en marcha puede tardar en notarse
  lo que dure lo recordado: segundos, o una hora para los nombres.
