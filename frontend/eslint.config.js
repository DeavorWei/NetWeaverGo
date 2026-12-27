import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import vue from 'eslint-plugin-vue'
import vueParser from 'vue-eslint-parser'

const architectureFiles = ['src/shared/**/*.{ts,js,vue}']
const legacyAppFiles = ['src/{views,components,stores,services,composables}/**/*.{ts,js,vue}']
const runtimeRestriction = {
  group: ['@wailsio/runtime', '@wailsio/runtime/**'],
  message: 'Use src/shared/api instead of importing the Wails runtime directly.',
}

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'src/bindings/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...vue.configs['flat/recommended'],
  {
    files: ['src/**/*.{js,ts,vue}'],
    languageOptions: {
      globals: Object.fromEntries([
        'window', 'document', 'navigator', 'console', 'localStorage', 'sessionStorage',
        'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
        'cancelAnimationFrame', 'fetch', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader',
        'FormData', 'HTMLElement', 'HTMLInputElement', 'HTMLDivElement', 'Element', 'Node',
        'Event', 'MouseEvent', 'KeyboardEvent', 'ResizeObserver', 'IntersectionObserver',
        'performance', 'crypto', 'alert', 'confirm', 'TextDecoder', 'TextEncoder',
        'DOMParser', 'CSS', 'XMLSerializer', 'PointerEvent', 'KeyboardEvent',
      ].map((name) => [name, 'readonly'])),
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' },
    },
  },
  {
    // Phase 0: surface legacy debt without blocking migration or rewriting old code.
    files: ['src/{views,components,stores,services,composables,utils,types,router}/**/*.{js,ts,vue}', 'src/*.{js,ts,vue}'],
    rules: {
      ...Object.fromEntries(Object.keys(js.configs.recommended.rules).map((rule) => [rule, 'warn'])),
      ...Object.fromEntries(tseslint.configs.recommended.flatMap((config) => Object.keys(config.rules ?? {})).map((rule) => [rule, 'warn'])),
      ...Object.fromEntries(vue.configs['flat/recommended'].flatMap((config) => Object.keys(config.rules ?? {})).map((rule) => [rule, 'warn'])),
      'no-undef': 'off',
      'no-unused-vars': 'off',
    },
  },
  {
    files: ['**/*.vue'],
    rules: {
      // Prettier owns template formatting; disable noisy Vue stylistic layout rules.
      'vue/max-attributes-per-line': 'off',
      'vue/singleline-html-element-content-newline': 'off',
      'vue/multiline-html-element-content-newline': 'off',
      'vue/html-indent': 'off',
      'vue/html-self-closing': 'off',
      'vue/html-closing-bracket-newline': 'off',
      'vue/attributes-order': 'off',
      'vue/first-attribute-linebreak': 'off',
    },
  },
  {
    files: ['src/shared/components/ui/**/*.vue', 'src/pages/**/*.vue'],
    rules: {
      'vue/multi-word-component-names': 'off',
    },
  },
  {
    files: ['src/features/**/*.{ts,js,vue}'],
    rules: {
      // Doc HTML is sanitized through the strict allowlist sanitizer
      // (features/packet-decoder/utils/sanitizeDocHtml.ts) before it is bound.
      'vue/no-v-html': 'off',
    },
  },
  {
    files: architectureFiles,
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-imports': ['error', { patterns: [runtimeRestriction] }],
    },
  },
  {
    files: legacyAppFiles,
    rules: {
      'no-restricted-imports': ['warn', { patterns: [runtimeRestriction] }],
    },
  },
  {
    files: ['src/shared/**/*.{ts,js,vue}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [runtimeRestriction, {
          group: ['@/features', '@/features/**', '**/features', '**/features/**'],
          message: 'Shared code must not depend on features.',
        }],
      }],
    },
  },
  {
    files: ['src/shared/api/**/*.{ts,js,vue}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{
        group: ['@/features', '@/features/**', '**/features', '**/features/**'],
        message: 'Shared code must not depend on features.',
      }] }],
    },
  },
)
