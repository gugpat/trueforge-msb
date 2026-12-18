// The BoxLite SDK's generated native binding loader (ESM) declares `const __dirname`, which collides with the
// CommonJS wrapper jest compiles it into; rename it before the shared swc transform runs.
import { createTransformer } from '@swc/jest';

const swc = createTransformer({
  jsc: { parser: { syntax: 'ecmascript' }, target: 'es2022' },
  module: { type: 'commonjs' },
});

export default {
  process(source, path, options) {
    return swc.process(source.replaceAll('__dirname', '__sdkDir'), path, options);
  },
};
