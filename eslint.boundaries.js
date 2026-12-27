// Which workspace packages each layer may import. See docs/architecture.md.
// Layers that do not exist yet are listed so the rule is ready before the code.
const engine = ['application', 'domain', 'contracts', 'persistence', 'config', 'telemetry'];

export const allowedImports = {
  'packages/domain': [],
  'packages/contracts': [],
  'packages/config': [],
  'packages/telemetry': [],
  'packages/task-sdk': ['contracts'],
  'packages/application': ['domain', 'contracts'],
  'packages/persistence': ['application', 'domain', 'contracts', 'config', 'telemetry'],
  'packages/test-support': [
    'application',
    'domain',
    'contracts',
    'config',
    'persistence',
    'telemetry',
  ],
  'apps/api': engine,
  'apps/scheduler': engine,
  'apps/worker': [...engine, 'task-sdk'],
  'apps/web': ['contracts'],
};

/** @param {string[]} allowed */
function workspaceRule(allowed) {
  const exceptions = allowed.join('|');
  return {
    regex: exceptions === '' ? '^@relay/' : `^@relay/(?!(?:${exceptions})$)`,
    message: 'This layer may not import that package. See eslint.boundaries.js.',
  };
}

const crossPackagePaths = {
  regex: '^(?:\\.\\./)+(?:apps|packages)/|/(?:src|dist)/',
  message: 'Import another package by its name, not by its file path.',
};

const pureOnly = {
  regex: '^(?!\\.|@relay/)',
  message: 'The domain package is pure: no Node modules or third-party packages.',
};

const ambientInputs = [
  'process',
  'console',
  'fetch',
  'setTimeout',
  'setInterval',
  'performance',
  'crypto',
];

/** @type {import("eslint").Linter.Config[]} */
export const boundaryConfigs = Object.entries(allowedImports).map(([directory, allowed]) => ({
  name: `relay/boundaries/${directory}`,
  files: [`${directory}/src/**/*.ts`, `${directory}/src/**/*.tsx`],
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          workspaceRule(allowed),
          crossPackagePaths,
          ...(directory === 'packages/domain' ? [pureOnly] : []),
        ],
      },
    ],
    ...(directory === 'packages/domain'
      ? {
          'no-restricted-globals': ['error', ...ambientInputs],
          'no-restricted-properties': [
            'error',
            { object: 'Date', property: 'now', message: 'Inject the clock.' },
            { object: 'Math', property: 'random', message: 'Inject the random source.' },
          ],
          'no-restricted-syntax': [
            'error',
            {
              selector: "NewExpression[callee.name='Date'][arguments.length=0]",
              message: 'Inject the clock.',
            },
          ],
        }
      : {}),
  },
}));
