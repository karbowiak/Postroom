// @ts-check
import prettier from 'eslint-config-prettier'
import unusedImports from 'eslint-plugin-unused-imports'
import sonarjs from 'eslint-plugin-sonarjs'
import withNuxt from './.nuxt/eslint.config.mjs'

export default withNuxt(
  {
    plugins: { 'unused-imports': unusedImports },
    rules: {
      'vue/multi-word-component-names': 'off',
      'one-var': ['error', 'never'],
      '@typescript-eslint/no-explicit-any': 'error',
      'vue/require-default-prop': 'error',
      // unused-imports reports unused variables too, and can delete unused imports on --fix.
      '@typescript-eslint/no-unused-vars': 'off',
      'unused-imports/no-unused-imports': 'error',
      'unused-imports/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: [
      'app/**/*.{ts,vue}',
      'server/**/*.ts',
      'shared/**/*.ts',
      'scripts/**/*.{ts,mjs}',
      'packages/**/*.{ts,vue}',
    ],
    plugins: { sonarjs },
    rules: {
      'sonarjs/cognitive-complexity': ['error', 20],
      'sonarjs/no-identical-functions': 'error',
      'sonarjs/no-duplicated-branches': 'error',
    },
  },
  prettier,
  // Prettier-compatible: braces only where a body spans several lines.
  { rules: { curly: ['error', 'multi-line', 'consistent'] } },
)
