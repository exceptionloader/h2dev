import js from '@eslint/js';
import tseslint from 'typescript-eslint';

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
