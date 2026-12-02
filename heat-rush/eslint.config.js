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
              ],
              message: 'Serverseitiger Code darf nicht im Client-Bundle landen.',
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
