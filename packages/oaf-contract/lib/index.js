/**
 * OAF 对外契约纯函数（无 IO）。每一项都对应 AF（agent-framework）的一处源码，
 * 注释里标出出处——契约单测（test/contract/）以同一出处为规范钉行为。
 *
 * @module @oaf/oaf-contract
 */
export * from './identity.js';
export * from './errors.js';
export * from './time.js';
export * from './external-url.js';
export * from './monitor.js';
export * from './file-download.js';
export * from './zip-writer.js';
export * from './structured-output.js';
