import tseslint from 'typescript-eslint';

const bannedInCore = [
  { selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']", message: 'Inject a Clock; Date.now is forbidden in src/core (TD-18).' },
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: 'Inject a Clock; new Date() is forbidden in src/core (TD-18).' },
  { selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']", message: 'Inject an Rng; Math.random is forbidden in src/core (TD-18).' },
  { selector: "CallExpression[callee.object.name='crypto'][callee.property.name='randomUUID']", message: 'Inject an IdGen; crypto.randomUUID is forbidden in src/core (TD-18).' },
];

export default tseslint.config(
  ...tseslint.configs.recommended,
  { ignores: ['dist/**', 'node_modules/**'] },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-globals': ['error', 'chrome', 'window', 'document', 'self', 'navigator', 'indexedDB', 'localStorage', 'fetch', 'setTimeout', 'setInterval'],
      'no-restricted-syntax': ['error', ...bannedInCore],
    },
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
);
