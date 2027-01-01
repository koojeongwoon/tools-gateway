import {defineTheme} from '@astryxdesign/core/theme';
import {neutralTheme} from '@astryxdesign/theme-neutral/built';

const system =
  '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif';
export const gatewayTheme = defineTheme({
  name: 'gateway',
  extends: neutralTheme,
  typography: {
    body: {family: 'system-ui', fallbacks: system},
    heading: {family: 'system-ui', fallbacks: system},
  },
  tokens: {
    '--font-family-body': system,
    '--font-family-heading': system,
    '--color-accent': ['rgb(34 88 205)', 'rgb(138 181 255)'],
    '--color-accent-muted': ['rgb(225 236 255)', 'rgb(33 57 96)'],
    '--color-on-accent': ['rgb(255 255 255)', 'rgb(12 30 58)'],
    '--color-text-accent': ['rgb(23 74 174)', 'rgb(158 194 255)'],
    '--color-icon-accent': 'var(--color-text-accent)',
    '--color-background-body': ['rgb(244 247 252)', 'rgb(17 22 30)'],
    '--color-background-surface': ['rgb(255 255 255)', 'rgb(26 32 43)'],
    '--color-text-primary': ['rgb(24 36 56)', 'rgb(241 246 255)'],
    '--color-text-secondary': ['rgb(77 96 120)', 'rgb(177 192 215)'],
    '--size-element-md': '2.25rem',
    '--size-element-sm': '2rem',
  },
  components: {
    'collapsible-trigger': {
      base: {
        backgroundColor: 'var(--color-background-body)',
        borderRadius: 'var(--radius-element)',
        paddingInline: 'var(--spacing-3)',
        minHeight: 'var(--size-element-lg)',
      },
    },
    'segmented-control-item': {selected: {color: 'var(--color-text-accent)'}},
    layout: {base: {backgroundColor: 'var(--color-background-surface)'}},
    'app-shell': {base: {backgroundColor: 'var(--color-background-surface)'}},
    'app-shell-sidenav': {base: {backgroundColor: 'var(--color-background-body)'}},
    'side-nav': {base: {backgroundColor: 'var(--color-background-body)', width: '14rem'}},
    'side-nav-item': {
      selected: {backgroundColor: 'var(--color-accent-muted)', color: 'var(--color-text-accent)'},
    },
    'app-shell-header': {base: {backgroundColor: 'var(--color-background-surface)'}},
    button: {
      'variant:primary': {backgroundColor: 'var(--color-accent)', color: 'var(--color-on-accent)'},
    },
  },
  adaptations: {
    rules: [
      {
        when: {pointer: 'coarse'},
        value: {
          tokens: {
            '--font-family-body': system,
            '--font-family-heading': system,
            '--size-element-sm': '2.75rem',
            '--size-element-md': '2.75rem',
            '--size-element-lg': '2.75rem',
          },
        },
      },
    ],
  },
});
