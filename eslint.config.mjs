import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import pluginSecurity from 'eslint-plugin-security';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  // 1. Global ignores + base presets
  {
    ignores: ['dist/**', 'node_modules/**', '**/*.d.ts'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  pluginSecurity.configs.recommended,

  // 2. Custom typed, security, and boundary rules
  {
    files: ['src/**/*.ts', 'web/**/*.ts', 'test/**/*.ts', '*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-unused-expressions': ['error', { allowTaggedTemplates: true }],
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            {
              from: 'package',
              name: [
                'test',
                'describe',
                'it',
                'suite',
                'before',
                'after',
                'beforeEach',
                'afterEach',
              ],
              package: 'node:test',
            },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      eqeqeq: ['error', 'always'],
      'no-else-return': ['error', { allowElseIf: false }],
      'max-depth': ['error', 4],
      'security/detect-object-injection': 'off',
      'security/detect-eval-with-expression': 'error',
      'security/detect-bidi-characters': 'error',
      'security/detect-invisible-characters': 'error',
      'security/detect-buffer-noassert': 'error',
      'security/detect-new-buffer': 'error',
      'security/detect-pseudoRandomBytes': 'error',
    },
  },
  // Enforce api/src -> api/web layering boundary.
  {
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../web/**', '**/web/**'],
              message: 'api/src/** must not import from api/web/**.',
            },
          ],
        },
      ],
    },
  },
  // Keep transports below gate-cache and the family registry (static and dynamic imports).
  {
    files: ['src/transports/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../web/**', '**/web/**'],
              message: 'api/src/** must not import from api/web/**.',
            },
            {
              group: [
                '../gate-cache.ts',
                '**/gate-cache.ts',
                '../families/index.ts',
                '**/families/index.ts',
              ],
              message:
                'api/src/transports/** must not import gate-cache.ts or families/index.ts; inject callbacks instead.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ImportExpression[source.value=/(?:^|\\/)(?:gate-cache|families\\/index)\\.ts$/]',
          message:
            'api/src/transports/** must not dynamically import gate-cache.ts or families/index.ts; inject callbacks instead.',
        },
      ],
    },
  },
  // Use LogTape in runtime code so secrets and tokens stay redacted.
  {
    files: ['src/**/*.ts', 'web/**/*.ts'],
    ignores: ['src/logging.ts', 'web/server.ts'],
    rules: {
      'no-console': 'error',
    },
  },

  // 3. Test tsconfig override + narrow test-only security heuristics
  {
    files: ['test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.test.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/require-await': 'off',
      'security/detect-non-literal-fs-filename': 'off',
      'security/detect-child-process': 'off',
      'security/detect-non-literal-regexp': 'off',
      'security/detect-possible-timing-attacks': 'off',
    },
  },

  // 4. Disable type-checked rules for JS/config files (must follow custom typed rules)
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    ...tseslint.configs.disableTypeChecked,
  },

  // 4b. Byte-parity firmware bridge fixtures run under Node; keep files identical to firmware copies.
  {
    files: ['test/fixtures/bridge/*.mjs'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        queueMicrotask: 'readonly',
      },
    },
    rules: {
      'security/detect-object-injection': 'off',
      'security/detect-unsafe-regex': 'off',
    },
  },

  // 4c. Standalone Docs7/Context7 validator walks caller-supplied repo paths.
  {
    files: ['scripts/validate-docs7.mjs'],
    rules: {
      // Validator traverses explicit repo roots (--docs-dir / --repo-root) with symlink rejection.
      'security/detect-non-literal-fs-filename': 'off',
    },
  },

  // 5. Prettier compatibility (must be last)
  eslintConfigPrettier,
);
