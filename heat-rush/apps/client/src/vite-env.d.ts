/// <reference types="vite/client" />

// Nur Variablen mit dem Präfix VITE_ gelangen in den Client. Sie sind öffentlich.
interface ImportMetaEnv {
  readonly VITE_DISCORD_CLIENT_ID?: string;
  readonly VITE_PROXY_PREFIX?: string;
  /** Nummer des Levels, das dieser Build lädt (muss zum Server passen). Standard: Graybox. */
  readonly VITE_LEVEL_ID?: string;
}
