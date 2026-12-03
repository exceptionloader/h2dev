import { defineConfig } from 'tsup';

export default defineConfig({
  // Zwei Dateien: der Server und der Sichtbarkeits-Worker. Der Worker ist ein eigener Thread
  // mit eigenem Einstiegspunkt, WorkerVisibility lädt ihn als Nachbardatei von main.js.
  entry: {
    main: 'src/main.ts',
    'visibility-worker': 'src/visibility/worker-main.ts',
  },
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
