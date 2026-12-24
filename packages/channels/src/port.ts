import type {
  Address, Capability, ChannelDescriptor, ChannelKind,
  DeliveryState, EventEnvelope, EventName, LineId, MessageKind, SendMessageInput,
} from "@omni/shared";
import { CapabilityError } from "@omni/shared";

/**
 * EL PUERTO.
 *
 * Todo el sistema habla con los canales a través de esta interfaz. Sin ella,
 * "tres transportes de WhatsApp más seis canales" son nueve casos especiales
 * enredados por todo el código; con ella son nueve implementaciones de un
 * contrato, y el resto del sistema no sabe —ni necesita saber— cuál hay debajo.
 */

export type LineStatus =
  | { state: "disconnected" }
  | { state: "connecting" }
  | { state: "awaiting-link"; qr?: string; pairingCode?: string }
  | { state: "connected"; self: Address; pushName?: string }
  | { state: "logged-out"; reason: string };

/** Una clave de sesión que cambió. `value` nulo la borra. */
export interface CredentialChange {
  readonly type: string;
  readonly id: string;
  readonly value: Uint8Array | null;
}

/**
 * Credenciales guardadas clave a clave.
 *
 * Para un driver cuya sesión es grande y cambia a trocitos: la de WhatsApp son
 * unos megas y cada mensaje toca una o dos claves. Con esto se escribe lo que
 * cambia y nada más. Quien tenga una credencial pequeña usa `saveCredentials`
 * y no necesita saber que esto existe.
 */
export interface CredentialKeys {
  /** Las guardadas en un enlace anterior. */
  readonly saved: readonly CredentialChange[];
  /** Guarda todo o nada. `credentials` nulo = esa parte no ha cambiado. */
  save(changes: {
    readonly credentials: Uint8Array | null;
    readonly keys: readonly CredentialChange[];
  }): Promise<void>;
}

/** Qué mensaje guardado se busca. */
export interface StoredMessageRef {
  /** El identificador que le puso la red. */
  readonly id: string;
  /** La conversación en la que tiene que estar. */
  readonly chat: string;
  /** Si tiene que ser nuestro, o de otro. Sin decirlo, cualquiera de los dos. */
  readonly fromMe?: boolean;
}

/**
 * Un mensaje del historial, como está de verdad: qué dice, sus reacciones y sus
 * votos.
 *
 * No es un aviso de algo que acaba de pasar: es la foto completa que da la red
 * al sincronizar. Sirve para corregir lo que se perdió mientras la línea no
 * estaba, y para rellenar lo que falta.
 */
export interface MessageSnapshot {
  readonly id: string;
  readonly chat: string;
  /** El mensaje entero, con la forma de `message.received`. Si no lo hay, solo sirve para corregir. */
  readonly message?: unknown;
  readonly reactions?: readonly {
    readonly reactor: string; readonly reactorAlt?: string; readonly fromMe: boolean;
    readonly emoji: string; readonly at: number;
  }[];
  readonly votes?: readonly {
    readonly voter: string; readonly voterAlt?: string; readonly fromMe: boolean;
    readonly huellas: readonly string[]; readonly at: number;
  }[];
}

export interface ConnectRequest {
  readonly lineId: LineId;
  /** Credenciales persistidas de un enlace anterior. Ausentes en el primer enlace. */
  readonly credentials: Uint8Array | null;
  /** Se llama cada vez que el driver produce credenciales nuevas; debe persistirlas. */
  readonly saveCredentials: (blob: Uint8Array) => Promise<void>;
  /** Alternativa a `saveCredentials` para guardar solo lo que cambia. */
  readonly credentialKeys?: CredentialKeys;
  /**
   * Un mensaje ya guardado, tal como lo dio el transporte, o `null`.
   *
   * El driver no tiene los mensajes, y a veces le hacen falta: para abrir un
   * voto o una reacción cifrados con el secreto del original, y para volver a
   * mandar uno nuestro a un dispositivo que no lo pudo descifrar.
   */
  readonly loadMessage?: (ref: StoredMessageRef) => Promise<unknown | null>;
  /**
   * Recibe la foto completa de mensajes viejos. Ver `MessageSnapshot`. Con
   * `requested`, los ha pedido alguien (`fetchHistory`).
   */
  readonly reconcile?: (
    snapshots: readonly MessageSnapshot[], opts?: { readonly requested?: boolean },
  ) => Promise<void>;
  /** Configuración propia del driver (proxy, token de Cloud API, servidor SMTP…). */
  readonly config: Readonly<Record<string, unknown>>;
}

export interface ConnectResult {
  readonly status: LineStatus;
}

/**
 * A qué mensaje se refiere una acción: una reacción, una cita, un «leído».
 *
 * El identificador solo no basta. WhatsApp nombra un mensaje también por si es
 * nuestro y, en un grupo, por quién lo escribió: sin eso la acción sale, nadie
 * se queja, y en los demás teléfonos no pasa nada.
 */
export interface MessageTarget {
  /** El identificador que le puso la red. */
  readonly id: string;
  readonly fromMe: boolean;
  /** Quién lo escribió, si no fuimos nosotros. */
  readonly author?: string;
  /** El nodo original, si se conserva. Trae su clave exacta y su contenido. */
  readonly raw?: unknown;
}

/** Orden de envío ya validada y resuelta: el driver no vuelve a validar. */
export interface OutboundCommand {
  readonly lineId: LineId;
  readonly to: Address;
  /** Idempotencia de extremo a extremo. Dos órdenes con el mismo valor son una. */
  readonly clientMessageId: string;
  readonly kind: MessageKind;
  readonly input: SendMessageInput;
  /** Bytes ya resueltos cuando el contenido es un medio; el driver no descarga nada. */
  readonly media?: { readonly bytes: Uint8Array; readonly mimeType: string; readonly fileName?: string };
  /** El mensaje al que responde, resuelto, cuando `input.replyTo` apunta a uno que tenemos. */
  readonly quoted?: MessageTarget;
}

export interface SendReceipt {
  /** El identificador que asigna la red remota. */
  readonly providerMessageId: string;
  readonly state: DeliveryState;
  readonly timestamp: number;
}

export type EventHandler = (envelope: EventEnvelope) => void | Promise<void>;
export type Unsubscribe = () => void;

/** Operaciones opcionales. Cada una está ligada a la capacidad que la habilita. */
export interface ChannelDriverOptional {
  /**
   * Deja de recibir y guarda YA lo que quede a medias: mensajes por ingerir y
   * credenciales. Se llama al apagar el proceso, antes de cerrar la base. No es
   * una desconexión —la línea vuelve sola al arrancar— y no se avisa a nadie.
   */
  flush?(): Promise<void>;
  editMessage?(lineId: LineId, chat: Address, providerMessageId: string, text: string): Promise<void>;
  deleteMessage?(lineId: LineId, chat: Address, providerMessageId: string): Promise<void>;
  /** Pone NUESTRA reacción a un mensaje. Un emoji vacío la retira. */
  react?(lineId: LineId, chat: Address, target: MessageTarget, emoji: string): Promise<void>;
  /**
   * Vota en una encuesta. `selected` es el voto ENTERO, no lo que cambia: un
   * voto sustituye al anterior, y una lista vacía lo retira.
   *
   * `poll.raw` hace falta: en WhatsApp el voto va cifrado con un secreto que
   * solo está en el nodo original. Qué sacar de él es cosa del driver, que es
   * quien conoce el protocolo.
   */
  votePoll?(
    lineId: LineId, chat: Address, poll: MessageTarget, selected: readonly string[],
  ): Promise<void>;
  /** Manda el «leído» de esos mensajes. En un grupo le llega a quien escribió cada uno. */
  markRead?(lineId: LineId, chat: Address, targets: readonly MessageTarget[]): Promise<void>;
  setPresence?(lineId: LineId, chat: Address, presence: "composing" | "recording" | "paused"): Promise<void>;
  /**
   * Ponerse en línea un rato y seguir la presencia de una conversación.
   *
   * Es un ALQUILER, no un interruptor: dura `PRESENCIA_ALQUILER_MS` desde la
   * última llamada y luego la cuenta vuelve a no estar en línea sola. Quien
   * mira la pantalla lo renueva; si se cierra la pestaña sin avisar, el
   * teléfono vuelve a recibir notificaciones al poco igualmente.
   */
  watchPresence?(lineId: LineId, chat: Address | null): Promise<void>;
  checkContact?(lineId: LineId, address: Address): Promise<{ exists: boolean; address: Address | null }>;
  groupMetadata?(lineId: LineId, group: Address): Promise<GroupMetadata>;
  createGroup?(lineId: LineId, subject: string, participants: readonly Address[]): Promise<GroupMetadata>;
  /** Cambia asunto y/o descripción EN LA RED, no en nuestro espejo. */
  updateGroup?(lineId: LineId, group: Address, patch: GroupPatch): Promise<void>;
  leaveGroup?(lineId: LineId, group: Address): Promise<void>;
  /** Código de invitación vigente; lo devuelve, no lo rota. */
  groupInviteCode?(lineId: LineId, group: Address): Promise<string>;
  /** Rota el código: el anterior deja de servir. Devuelve el nuevo. */
  revokeGroupInvite?(lineId: LineId, group: Address): Promise<string>;
  joinGroupWithCode?(lineId: LineId, code: string): Promise<Address>;
  listGroups?(lineId: LineId): Promise<readonly GroupMetadata[]>;
  updateParticipants?(
    lineId: LineId, group: Address, participants: readonly Address[],
    action: "add" | "remove" | "promote" | "demote",
  ): Promise<readonly { address: Address; ok: boolean; reason?: string }[]>;
  /** Archiva o desarchiva EN LA RED, no en nuestro espejo. */
  archiveChat?(lineId: LineId, chat: Address, archivar: boolean, anchor: readonly ChatAnchorMessage[]): Promise<void>;
  /** Silencia hasta un instante dado; `null` la desilencia. */
  muteChat?(lineId: LineId, chat: Address, hasta: number | null): Promise<void>;
  /**
   * Mensajes efímeros. `segundos` a 0 los desactiva.
   *
   * WhatsApp solo admite unos pocos valores (24 h, 7 días, 90 días); mandar
   * otro no falla, se ignora, que es peor. El driver lo valida.
   */
  setEphemeral?(lineId: LineId, chat: Address, segundos: number): Promise<void>;
  blockContact?(lineId: LineId, address: Address, bloquear: boolean): Promise<void>;
  contactProfile?(lineId: LineId, address: Address): Promise<ContactProfile>;
  /**
   * URL de la foto de perfil, o `null` si no tiene o no se puede ver.
   *
   * Sirve igual para una persona y para un grupo. Caduca, así que quien la
   * reciba debe descargarla, no guardarla: una URL de WhatsApp guardada es una
   * foto rota a los pocos días.
   */
  profilePictureUrl?(lineId: LineId, address: Address): Promise<string | null>;
  /**
   * Vuelve a pedir la agenda a la red.
   *
   * Los nombres que TÚ guardaste no llegan en los mensajes: viajan en la
   * sincronización de estado, que ocurre al enlazar y no se repite al
   * reconectar. Sin esto, una línea enlazada antes de que existiera esta
   * función se queda sin un solo nombre de agenda para siempre.
   */
  resyncContacts?(lineId: LineId): Promise<void>;
  /** Reenvía un mensaje ya existente a otra conversación. */
  forwardMessage?(lineId: LineId, origen: ForwardSource, hacia: Address): Promise<SendReceipt>;
  /** Etiquetas de WhatsApp Business, las de la propia red. */
  listNetworkLabels?(lineId: LineId): Promise<readonly NetworkLabel[]>;
  /** Publica en un canal del que se es dueño o administrador. */
  createNewsletter?(lineId: LineId, name: string, description?: string): Promise<NewsletterMetadata>;

  /**
   * Vacía una conversación en la red.
   *
   * `anchor` son los últimos mensajes conocidos. Suena a detalle ajeno, pero no
   * lo es: WhatsApp no borra "hasta ahora", borra hasta un punto concreto del
   * historial, y sin ese punto la operación no se puede expresar. Un driver que
   * no lo necesite simplemente lo ignora.
   */
  clearChat?(lineId: LineId, chat: Address, anchor: readonly ChatAnchorMessage[]): Promise<void>;
  /**
   * Borra la conversación ENTERA de la red, no solo su contenido.
   *
   * Vaciar deja el chat en la lista, vacío; esto lo quita. Son dos cosas
   * distintas y la gente quiere la segunda cuando dice «eliminar»: que no
   * aparezca. Como vaciar, necesita el ancla del historial.
   */
  deleteChat?(lineId: LineId, chat: Address, anchor: readonly ChatAnchorMessage[]): Promise<void>;

  /**
   * Descarga y descifra el medio de un mensaje entrante.
   *
   * WhatsApp NO manda el fichero: manda una referencia cifrada que solo el
   * cliente enlazado puede resolver, y que caduca. Sin esto, una foto que
   * llega es una fila en la base sin ninguna forma de ver la foto.
   *
   * Devuelve `null` cuando el mensaje sencillamente no lleva medio; los fallos
   * de descarga se lanzan, para que el reintento los vea.
   */
  downloadMedia?(lineId: LineId, raw: unknown): Promise<DownloadedMedia | null>;

  /**
   * Comunidades: grupos de grupos.
   *
   * Enlazar un grupo a una comunidad NO es añadir un participante, y por eso
   * no se cuelga de `group.*`: son dos pertenencias distintas que se pueden
   * cambiar por separado.
   */
  communityMetadata?(lineId: LineId, community: Address): Promise<CommunityMetadata>;
  listCommunities?(lineId: LineId): Promise<readonly CommunityMetadata[]>;
  createCommunity?(lineId: LineId, subject: string, description: string): Promise<CommunityMetadata>;
  linkGroupToCommunity?(lineId: LineId, group: Address, community: Address): Promise<void>;
  unlinkGroupFromCommunity?(lineId: LineId, group: Address, community: Address): Promise<void>;
  leaveCommunity?(lineId: LineId, community: Address): Promise<void>;

  /**
   * Catálogo de WhatsApp Business.
   *
   * Solo existe en cuentas de empresa. Leerlo de OTRA cuenta es legítimo —es
   * público—, así que las lecturas admiten de quién.
   */
  listProducts?(lineId: LineId, de: Address | null, limite: number): Promise<readonly Product[]>;
  listCollections?(lineId: LineId, de: Address | null, limite: number): Promise<readonly Collection[]>;
  createProduct?(lineId: LineId, input: ProductInput): Promise<Product>;
  updateProduct?(lineId: LineId, productId: string, input: ProductInput): Promise<Product>;
  deleteProducts?(lineId: LineId, productIds: readonly string[]): Promise<number>;
  /** Un pedido llega dentro de un mensaje, con un testigo de un solo uso. */
  orderDetails?(lineId: LineId, orderId: string, token: string): Promise<OrderDetails>;

  /**
   * Canales (newsletters). Son de UNA dirección: el dueño publica y el resto
   * lee, así que leer y publicar son capacidades distintas —`newsletter.read`
   * y `newsletter.send`— y casi ningún transporte tiene la segunda.
   */
  newsletterMetadata?(lineId: LineId, newsletter: Address): Promise<NewsletterMetadata>;
  /** Por enlace de invitación, que es como circulan de verdad. */
  newsletterByInvite?(lineId: LineId, code: string): Promise<NewsletterMetadata>;
  followNewsletter?(lineId: LineId, newsletter: Address): Promise<void>;
  unfollowNewsletter?(lineId: LineId, newsletter: Address): Promise<void>;
  rejectCall?(lineId: LineId, callId: string, from: Address): Promise<void>;
  /** Pide mensajes anteriores a `before`. `from` es el más antiguo que se tiene desde ahí. */
  fetchHistory?(
    lineId: LineId, chat: Address, before: number, count: number, from?: MessageTarget,
  ): Promise<void>;
}

export interface DownloadedMedia {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly fileName?: string;
  /**
   * El sonido de un sticker con audio: un segundo fichero que va dentro del
   * mismo mensaje. Solo lo trae un sticker que suena.
   */
  readonly audio?: {
    readonly bytes: Uint8Array;
    readonly mimeType: string;
    readonly seconds?: number;
  };
}

export interface CommunityMetadata {
  readonly address: Address;
  readonly subject: string;
  readonly description?: string;
  readonly owner?: Address;
  /**
   * Los grupos que cuelgan de ella.
   *
   * Vacío significa "ninguno", no "no lo sabemos": quien no pueda enumerarlos
   * no debe declarar `community.read`.
   */
  readonly linkedGroups: readonly { address: Address; subject: string; size?: number }[];
  readonly size?: number;
}

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** En la unidad menor de la moneda: céntimos, no euros. */
  readonly price: number;
  readonly currency: string;
  readonly retailerId?: string;
  readonly url?: string;
  readonly imageUrls: readonly string[];
  readonly hidden?: boolean;
  readonly availability?: string;
  /** WhatsApp revisa cada producto; hasta que lo aprueba no se ve. */
  readonly reviewStatus?: string;
}

export interface ProductInput {
  readonly name: string;
  readonly description: string;
  readonly price: number;
  readonly currency: string;
  readonly imageUrls: readonly string[];
  readonly retailerId?: string;
  readonly url?: string;
  readonly hidden?: boolean;
  /** Código ISO del país de origen. Ausente = sin país. */
  readonly originCountryCode?: string;
}

export interface Collection {
  readonly id: string;
  readonly name: string;
  readonly products: readonly Product[];
  readonly status?: string;
}

export interface OrderDetails {
  readonly currency: string;
  readonly total: number;
  readonly products: readonly {
    id: string; name: string; quantity: number; price: number; currency: string; imageUrl?: string;
  }[];
}

export interface ForwardSource {
  readonly chat: Address;
  readonly providerMessageId: string;
  /**
   * El mensaje original tal cual llegó, cuando lo conservamos.
   *
   * Baileys no reenvía por identificador: necesita el objeto entero. Guardamos
   * el de los mensajes entrantes; de los que enviamos nosotros, no, y ahí el
   * driver dice que no en vez de reenviar algo distinto de lo que se pidió.
   */
  readonly raw?: unknown;
}

export interface ContactProfile {
  readonly address: Address;
  readonly name?: string;
  /** URL de la foto. Puede caducar: no se guarda como si fuera permanente. */
  readonly pictureUrl?: string;
  readonly about?: string;
  readonly isBusiness?: boolean;
}

export interface NetworkLabel {
  readonly id: string;
  readonly name: string;
  readonly color?: string;
}

export interface ChatAnchorMessage {
  readonly providerMessageId: string;
  readonly fromMe: boolean;
  /** En milisegundos, como todo lo demás del sistema. */
  readonly timestamp: number;
}

export interface NewsletterMetadata {
  readonly address: Address;
  readonly name: string;
  readonly description?: string;
  /** Código del enlace `whatsapp.com/channel/...`, cuando la red lo da. */
  readonly inviteCode?: string;
  readonly subscribers?: number;
  readonly verified?: boolean;
  /** Qué somos nosotros en ese canal. Decide si publicar es siquiera posible. */
  readonly role?: "owner" | "admin" | "subscriber" | "guest";
  readonly createdAt?: number;
}

export interface GroupPatch {
  readonly subject?: string;
  readonly description?: string;
}

export interface GroupMetadata {
  readonly address: Address;
  readonly subject: string;
  readonly description?: string;
  readonly owner?: Address;
  readonly participants: readonly { address: Address; role: "member" | "admin" | "superadmin" }[];
  /**
   * Cuántos miembros tiene, cuando la red lo dice sin dar la lista. Telegram
   * da el número pero solo enumera a los administradores, así que `participants`
   * vacío con `size` puesto es un estado legítimo, no un fallo.
   */
  readonly size?: number;
  readonly createdAt?: number;
}

export interface ChannelDriver extends ChannelDriverOptional {
  readonly descriptor: ChannelDescriptor;
  connect(req: ConnectRequest): Promise<ConnectResult>;
  disconnect(lineId: LineId): Promise<void>;
  status(lineId: LineId): LineStatus;
  send(cmd: OutboundCommand): Promise<SendReceipt>;
  subscribe(handler: EventHandler): Unsubscribe;
}

/**
 * Cuánto dura estar en línea tras la última renovación.
 *
 * Corto a propósito: mientras la cuenta está en línea, WhatsApp no manda avisos
 * al teléfono. Si se cierra el panel sin despedirse, en minuto y medio el
 * teléfono vuelve a sonar.
 */
export const PRESENCIA_ALQUILER_MS = 90_000;

export const supports = (d: ChannelDriver, c: Capability): boolean => d.descriptor.capabilities.has(c);

/**
 * Comprueba una capacidad antes de actuar. Falla con 422 explicando qué
 * transporte sí la tiene, en vez de dar un 500 o —peor— no hacer nada en silencio.
 */
export function assertCapability(
  driver: ChannelDriver,
  capability: Capability,
  alternatives: readonly ChannelKind[] = [],
): void {
  if (!driver.descriptor.capabilities.has(capability)) {
    throw new CapabilityError(capability, driver.descriptor.kind, alternatives);
  }
}

/** Emisor de eventos compartido por los drivers, para no repetir el mismo bucle. */
export class EventEmitterBase {
  readonly #handlers = new Set<EventHandler>();

  subscribe(handler: EventHandler): Unsubscribe {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  protected async emit<T>(
    event: EventName, orgId: string, lineId: string, data: T,
  ): Promise<void> {
    const envelope: EventEnvelope<T> = {
      id: crypto.randomUUID(),
      event, orgId, lineId,
      timestamp: Date.now(),
      data,
    };
    // Un manejador que revienta no puede tumbar al resto ni a la ingesta.
    await Promise.all(
      [...this.#handlers].map(async (h) => {
        try {
          await h(envelope as EventEnvelope);
        } catch {
          /* el transporte de eventos registra; aquí solo aislamos */
        }
      }),
    );
  }
}
