/// <reference types="vite/client" />

// Nur Variablen mit dem Präfix VITE_ gelangen in den Client. Sie sind öffentlich, keine Geheimnisse.
interface ImportMetaEnv {
  readonly VITE_DISCORD_CLIENT_ID?: string;
  readonly VITE_PROXY_PREFIX?: string;
}
