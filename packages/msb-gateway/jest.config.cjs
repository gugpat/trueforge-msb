// jest.host.config.mjs spreads this config; transform/resolver live only here.
const swcTypeScript = [
  '@swc/jest',
  {
    jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
    module: { type: 'commonjs' },
  },
];

/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  transform: {
    '^.+\\.ts$': swcTypeScript,
    // The microsandbox and BoxLite SDKs ship ESM only; compile it to CommonJS like the sources.
    '^.+\\.js$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'ecmascript' }, target: 'es2022' },
        module: { type: 'commonjs' },
      },
    ],
  },
  transformIgnorePatterns: ['/node_modules/(?!(\\.pnpm/[^/]+/node_modules/)?(microsandbox|@microsandbox|@boxlite-ai)/)'],
  resolver: '<rootDir>/jest.resolver.cjs',
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  roots: ['<rootDir>/tests'],
  testMatch: ['**/tests/**/*.test.ts'],
  // Host tests drive a real microsandbox; they run only via `test:host` (jest.host.config.mjs).
  testPathIgnorePatterns: ['\\.host\\.test\\.ts$'],
};
