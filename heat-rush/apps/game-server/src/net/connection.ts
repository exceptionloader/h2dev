/** Was der Shard von einer Netzwerkverbindung braucht. Die Transportschicht implementiert das. */
export interface Connection {
  send(bytes: Uint8Array): void;
  close(): void;
  /** Bytes, die noch im Sendepuffer warten. */
  bufferedAmount(): number;
}
