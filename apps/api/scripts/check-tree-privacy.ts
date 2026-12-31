import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../src/db/schema.js";
import { hasMixedPrivacy } from "../src/domain/treePrivacy.js";

const path = process.argv[2];
if (!path) throw new Error("Supply the path to an existing Machbar SQLite database.");
const sqlite = new Database(path, { readonly: true, fileMustExist: true });
try {
  const db = drizzle(sqlite, { schema });
  if (sqlite.transaction(() => hasMixedPrivacy(db))()) {
    console.error("Tree privacy check failed.");
    process.exitCode = 1;
  } else {
    console.log("Tree privacy check passed.");
  }
} finally {
  sqlite.close();
}
