/** Kleiner Schlüssel-Wert-Speicher. Beide Methoden dürfen scheitern, ohne dass es jemand merkt. */
export interface KeyValueStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * Speicher, der nie wirft. Im Discord-iframe, im privaten Modus oder mit gesperrten Cookies
 * wirft schon der Zugriff auf `window.localStorage`, deshalb kommt der Speicher über eine
 * Funktion und jeder Zugriff steht in try/catch. Ohne Speicher gelten die Standardwerte, und
 * Einstellungen halten nur bis zum Neuladen.
 */
export function safeStore(access: () => StorageLike): KeyValueStore {
  return {
    get(key) {
      try {
        const value = access().getItem(key);
        return typeof value === 'string' ? value : null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        access().setItem(key, value);
      } catch {
        // Voll, gesperrt oder nicht vorhanden: Das Spiel läuft ohne Speicher weiter.
      }
    },
  };
}

export function browserStore(): KeyValueStore {
  return safeStore(() => window.localStorage);
}
