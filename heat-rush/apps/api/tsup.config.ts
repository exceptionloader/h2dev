import { defineConfig } from 'tsup';

// Workspace-Pakete (@heatrush/*) liegen nur als TypeScript-Quelltext vor. Node kann sie zur
// Laufzeit nicht laden, deshalb gehören sie ins Bundle. Fremdpakete wie fastify bleiben extern.
// Ein gebauter Server ist immer ein Produktionsserver: tsup ersetzt process.env.NODE_ENV beim
// Bauen. Ohne das schaltete ein vergessenes NODE_ENV still alle Schutzmaßnahmen ab.
export default defineConfig({ noExternal: [/^@heatrush\//], env: { NODE_ENV: 'production' } });
