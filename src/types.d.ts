// @koishijs/plugin-database-sqlite 的 package.json 没有 exports 字段，
// Node ESM 下 import 包名解析到 CJS 的 lib/index.js；它的 ESM 入口是 lib/index.mjs。
declare module "@koishijs/plugin-database-sqlite/lib/index.mjs" {
  const driver: unknown;
  export default driver;
}
