import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  splitting: false,
  // Die Workspace-Pakete (@heatrush/*) liegen nur als TypeScript-Quelltext vor und müssen
  // deshalb in das Bundle. Echte npm-Pakete (ws, Rapier) bleiben externe Abhängigkeiten.
  noExternal: [/^@heatrush\//],
  // Ein gebauter Server ist immer ein Produktionsserver: Ersetzt process.env.NODE_ENV beim
  // Bauen. Ohne das schaltete ein vergessenes NODE_ENV still alle Schutzmaßnahmen ab.
  env: { NODE_ENV: 'production' },
});
