// Host suite: drives the real microsandbox on the msb host (Linux, KVM); never part of `test`.
// Run as the user that owns the microsandbox home, with the gateway service's environment and umask (UMask=0077):
//   umask 077; MSB_HOME=<microsandbox home> MSB_SECRET_STORE=file MSB_HOST_TEST_IMAGE=<loaded TrueForge sandbox image> \
//     corepack pnpm --filter msb-gateway test:host
// BoxLite run: MSB_E2E_BACKEND=boxlite MSB_GATEWAY_BOXLITE_HOME=<boxlite home> MSB_HOST_TEST_IMAGE=<TrueForge sandbox image
//   in the host's docker>; the suite builds it into the BoxLite store first.
// Stop a gateway service that shares that MSB_HOME first: its reaper removes the suite's sandboxes as orphans.
// Transform and resolver come from jest.config.cjs (single owner).
import base from './jest.config.cjs';

/** @type {import('jest').Config} */
export default {
  ...base,
  roots: ['<rootDir>/tests/host'],
  testMatch: ['**/tests/host/**/*.host.test.ts'],
  testPathIgnorePatterns: [],
  transform: {
    '@boxlite-ai/boxlite/native/boxlite\\.js$': '<rootDir>/tests/host/boxliteNativeTransform.mjs',
    ...base.transform,
  },
  testTimeout: 300_000,
  maxWorkers: 1,
};
