import globals from 'globals';
import shared from './scripts/web-lint-globals.json' with { type: 'json' };

export default [
  { ignores: ['apps/web/vendor/**'] },
  {
    files: ['apps/web/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: {
        ...globals.browser,
        ...shared,
        ...Object.fromEntries(
          ['dlg', 'view', 'nodes', 'wires', 'tags', 'palette', 'bottom'].map(
            (id) => [id, 'readonly'],
          ),
        ),
      },
    },
    rules: {
      'no-undef': ['error', { typeof: true }],
      'no-unused-vars': [
        'error',
        { vars: 'local', args: 'after-used', caughtErrors: 'none' },
      ],
    },
  },
];
