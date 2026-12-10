import js from '@eslint/js';
import globals from 'globals';
import prettier from 'eslint-config-prettier';

// Code the Worker loads must run on Web APIs only, so it may not import Node built-ins or pg.
const NODE_ONLY = {
  patterns: [
    {
      group: ['node:*'],
      message:
        'Portable code uses Web APIs only; Node built-ins belong in apps/server or packages/storage Node adapters.',
    },
  ],
  paths: [
    {
      name: 'pg',
      message:
        'Portable code may not import pg; use packages/storage/src/postgres.js from Node code.',
    },
  ],
};

export default [
  {
    ignores: [
      '**/node_modules/',
      'apps/dashboard/public/vendor/',
      '.wrangler/',
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: {
      // Destructuring to drop a field (`{ secret, ...rest }`) and `_`-prefixed names are deliberate.
      'no-unused-vars': [
        'error',
        {
          ignoreRestSiblings: true,
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
        },
      ],
      // Input checks reject control characters on purpose.
      'no-control-regex': 'off',
      // A wrapped error's cause could carry a provider body or secret to a client; errors are rethrown without it on purpose.
      'preserve-caught-error': 'off',
    },
  },
  {
    files: ['apps/dashboard/public/js/**/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: [
      'packages/core/src/**/*.js',
      'packages/integrations/src/**/*.js',
      'packages/storage/src/{index,crypto,d1,admin}.js',
      'apps/worker/src/**/*.js',
      'gori.config.js',
    ],
    rules: { 'no-restricted-imports': ['error', NODE_ONLY] },
  },
  prettier,
];
