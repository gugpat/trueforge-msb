// The microsandbox packages export only an `import` condition; Jest resolves CommonJS conditions.
// Opt in for exactly those packages so every other dependency keeps its CommonJS build.
const MICROSANDBOX = /^(microsandbox|@microsandbox\/)/;

/** @type {(path: string, options: { defaultResolver: (path: string, options: object) => string; conditions?: string[] }) => string} */
module.exports = (path, options) =>
  options.defaultResolver(
    path,
    MICROSANDBOX.test(path) ? { ...options, conditions: ['import', 'node', 'default'] } : options,
  );
