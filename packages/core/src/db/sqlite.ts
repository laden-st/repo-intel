// Node 26 exports this class as both `Database` and `DatabaseSync`, but @types/node 26.6 only
// declares the latter. This is the only file that imports it from `node:sqlite`.
export { DatabaseSync as Database } from "node:sqlite";
