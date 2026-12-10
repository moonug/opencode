import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

// The search index is a virtual table family the app creates on demand, not part of the schema.
const derived = (name: string) => name.startsWith("session_search")
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"'

/**
 * Logical schema identity of a database: tables and columns, indexes, views and triggers,
 * plus the applied migration journal. Column order and raw SQL formatting are ignored, and the
 * read-only connection lets a live WAL database be inspected while sessions keep writing.
 */
export function fingerprint(file: string) {
  const database = new Database(file, { readonly: true })
  try {
    const tables = database
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name)
      .filter((name) => !derived(name))
    const columns = tables.map((name) => ({
      name,
      columns: database
        .query<
          { name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number },
          []
        >("PRAGMA table_xinfo(" + quote(name) + ")")
        .all()
        .map((column) => ({
          name: column.name,
          type: column.type,
          notnull: column.notnull,
          dflt: column.dflt_value,
          pk: column.pk,
          hidden: column.hidden,
        }))
        .sort((left, right) => (left.name < right.name ? -1 : 1)),
    }))
    const indexes = tables
      .flatMap((name) =>
        database
          .query<{ name: string; unique: number; origin: string; partial: number }, []>(
            "PRAGMA index_list(" + quote(name) + ")",
          )
          .all()
          .filter((index) => !derived(index.name))
          .map((index) => ({
            table: name,
            name: index.name,
            unique: index.unique,
            origin: index.origin,
            partial: index.partial,
            columns: database
              .query<{ name: string | null }, []>("PRAGMA index_info(" + quote(index.name) + ")")
              .all()
              .map((column) => column.name),
          })),
      )
      .sort((left, right) => (left.name < right.name ? -1 : 1))
    const objects = database
      .query<{ type: string; name: string }, []>(
        "SELECT type,name FROM sqlite_master WHERE type IN ('trigger','view') AND name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )
      .all()
      .filter((object) => !derived(object.name))
    const journal = database
      .query<{ id: string }, []>("SELECT id FROM migration ORDER BY id")
      .all()
      .map((row) => row.id)
    return createHash("sha256").update(JSON.stringify({ columns, indexes, objects, journal })).digest("hex")
  } finally {
    database.close()
  }
}
