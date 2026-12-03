/**
 * Öffentliche Typen des Ledgers (docs/design/M4.md 4.1 und 5.4): Buchungen des Shards
 * (`ShardOp`, `ShardOutcome`), die Schnittstellen `LedgerClient` (Shard) und `LedgerApi` (API)
 * und ihre Ergebnisse.
 *
 * Die Definitionen stehen in contract.ts, gleich neben PgLedger und MemoryLedger, die sie
 * umsetzen. Diese Datei ist der feste Name, unter dem Shard und API sie einbinden: So kann die
 * Umsetzung wachsen, ohne dass sich ein Import ändert.
 *
 * NUR SERVERSEITIG. Kein Client-Paket darf @heatrush/ledger einbinden (ESLint-Regel,
 * Vite-Plugin, check:bundle).
 */
export type * from './contract';
