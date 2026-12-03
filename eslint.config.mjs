import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/out/**',
      'reference/**',
      'design-preview/**',
      'design-inspirations/**',
      'tests/unit/fixtures/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
    },
  },
  // Layer boundary lint rules (also enforced by scripts/check-boundaries.mjs)
  {
    files: ['apps/desktop/renderer/**/*.{ts,tsx,js,jsx,mjs}'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'electron',
                'electron/*',
                'fs',
                'fs/*',
                'child_process',
                'node:*',
                'better-sqlite3',
                'sqlite3',
                '@sanctum/core',
                '@sanctum/core/*',
                '@sanctum/daemon',
                '@sanctum/daemon/*',
                '**/packages/core/**',
                '**/apps/daemon/**',
              ],
              message:
                'Renderer may only import @sanctum/contracts (and UI libs). Never import Electron, Node APIs, SQLite, packages/core, or apps/daemon.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/core/**/*.{ts,tsx,js,jsx,mjs}', 'apps/daemon/**/*.{ts,tsx,js,jsx,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['react', 'react/*', 'react-dom', 'react-dom/*', '*.css', '**/*.css', '*.scss', '**/*.scss'],
              message: 'Backend packages/core and apps/daemon must never import React, JSX, or CSS.',
            },
          ],
        },
      ],
    },
  },
);
