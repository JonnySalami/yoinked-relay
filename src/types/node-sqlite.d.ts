import type {} from "node:sqlite";

declare module "node:sqlite" {
  export {
    DatabaseSync as Database,
    StatementSync as Statement,
  };
}
