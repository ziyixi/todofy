import { worker, globals, tseslint } from '../../tools/config/eslint.mjs';

// The workerd suite never reads the wall clock (test/runtime/flows.ts): ticks run at the instants a test passes, owner
// requests at the pinned DEV_NOW. Parsing and formatting fixed instants stays allowed.
const CLOCK = 'Runtime tests choose their instants (tick(at), DEV_NOW): use NOW from flows.ts or a fixed timestamp.';

export default worker(
  import.meta.dirname,
  {
    files: ['test/stubs/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: { ...globals.worker, __APPS__: 'readonly' } },
  },
  {
    files: ['test/runtime/**/*.ts'],
    rules: {
      'no-restricted-properties': ['error', { object: 'Date', property: 'now', message: CLOCK }],
      'no-restricted-syntax': [
        'error',
        { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: CLOCK },
      ],
    },
  },
);
