import { defineConfig } from 'tsup';

// Workspace-Pakete (@heatrush/*) liegen nur als TypeScript-Quelltext vor. Node kann sie zur
// Laufzeit nicht laden, deshalb gehören sie ins Bundle. Fremdpakete wie fastify bleiben extern.
export default defineConfig({ noExternal: [/^@heatrush\//] });
