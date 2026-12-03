import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Math.random ist vorhersagbar: Aus beobachteten Werten lässt sich der Zustand zurückrechnen,
// ein Cheat wüsste die nächste Streuung oder Beute im Voraus. In der Simulation wäre es
// außerdem auf Client und Server verschieden. Die Regel steht in zwei Blöcken, weil ESLint die
// Optionen von no-restricted-properties nicht zusammenführt: Der letzte passende Block gewinnt.
const NO_MATH_RANDOM = {
  object: 'Math',
  property: 'random',
  message:
    'Math.random ist vorhersagbar und nicht reproduzierbar. Im Game-Server world.random benutzen, sonst node:crypto (randomInt, randomBytes).',
};

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // Der Client darf niemals serverseitige Pakete importieren (Anti-Cheat, Session-Geheimnisse).
    files: ['apps/client/**/*.ts', 'packages/client-core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@heatrush/session',
                '@heatrush/session/*',
                '@heatrush/anticheat',
                '@heatrush/anticheat/*',
                '@heatrush/game-server',
                '@heatrush/api',
                // Werkzeuge des Servers (M3): Sie binden die Sichtbarkeits-Tabellen und die
                // Server-Daten der Level über relative Pfade ein.
                '@heatrush/pvs-bake',
                '@heatrush/pvs-bake/*',
                '@heatrush/fogcheck',
                '@heatrush/fogcheck/*',
                // Ledger (M4): Preise, Formeln, Datenbank-Treiber und Rollen kennt nur der Server.
                '@heatrush/ledger',
                '@heatrush/ledger/*',
                '@heatrush/pgtest',
                '@heatrush/pgtest/*',
              ],
              message: 'Serverseitiger Code darf nicht im Client-Bundle landen.',
            },
            {
              // Fog-of-War (M3): Sichtbarkeits-Tabellen, ihre Berechnung und die Server-Daten der
              // Level (Container, Beute-Tabellen) kennt nur der Server. Auch nicht über einen
              // relativen Pfad am Paketnamen vorbei.
              group: [
                '**/game-server/src/visibility/**',
                '**/game-server/src/content/**',
                '**/game-server/data/**',
                '**/tools/pvs-bake/**',
                '**/tools/fogcheck/**',
                // M4: Ledger und Warteschlange, auch nicht über einen relativen Pfad.
                '**/packages/ledger/**',
                '**/game-server/src/ledger/**',
                '**/tools/pgtest/**',
                // M5: Server-Inhalt von Port Solano (Fahrspuren, Fahrpläne, Stellen), Karten-
                // und Bot-Werkzeuge.
                '**/*.server',
                '**/*.server.ts',
                '**/tools/mapgen/**',
                '**/tools/bots/**',
                '**/*.pvs',
                '**/*.pvs?*',
              ],
              message:
                'Sichtbarkeits-Tabellen (PVS) und Server-Daten der Level dürfen nicht in den Client gelangen.',
            },
          ],
        },
      ],
    },
  },
  {
    // Die Simulation muss auf jeder JavaScript-Engine bitgleich rechnen. Diese Funktionen liefern
    // je nach Engine minimal andere Ergebnisse und sind dort verboten. Erlaubt bleiben
    // + - * / sowie Math.sqrt, fround, abs, min, max, floor, ceil, round, trunc und sign.
    files: ['packages/sim/src/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...[
          'sin',
          'cos',
          'tan',
          'asin',
          'acos',
          'atan',
          'atan2',
          'pow',
          'exp',
          'log',
          'hypot',
          'cbrt',
        ].map((property) => ({
          object: 'Math',
          property,
          message: 'Nicht auf allen Engines bitgleich. Siehe packages/sim/src/trig.ts.',
        })),
        NO_MATH_RANDOM,
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "BinaryExpression[operator='**']",
          message: 'Der Operator ** ist nicht auf allen Engines bitgleich. Ausmultiplizieren.',
        },
        {
          selector: "AssignmentExpression[operator='**=']",
          message: 'Der Operator **= ist nicht auf allen Engines bitgleich. Ausmultiplizieren.',
        },
      ],
    },
  },
  {
    // Zufall im Server kommt nur aus world.random (Game-Server) oder node:crypto (API, Anti-Cheat).
    files: [
      'apps/game-server/src/**/*.ts',
      'apps/api/src/**/*.ts',
      'packages/anticheat/src/**/*.ts',
      // M5: Karte und Kacheln müssen auf jeder Maschine dieselben Bytes ergeben (Manifest-Hash).
      'packages/content/src/**/*.ts',
      'tools/mapgen/src/**/*.ts',
    ],
    rules: {
      'no-restricted-properties': ['error', NO_MATH_RANDOM],
    },
  },
  {
    files: ['**/*.mjs', '**/*.config.js', '**/*.config.ts'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        performance: 'readonly',
        requestAnimationFrame: 'readonly',
        // Der Rauchtest führt Funktionen im Browser aus (page.evaluate).
        window: 'readonly',
      },
    },
  },
);
