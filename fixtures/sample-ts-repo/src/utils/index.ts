// Barrel: every re-export form the resolver has to see through.
export * from "./math";
export * as strings from "./strings";
export { add as sum } from "./math";
export { default as capitalizeDefault } from "./strings";
