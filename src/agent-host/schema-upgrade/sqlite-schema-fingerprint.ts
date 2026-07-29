import { createHash } from "node:crypto";

import type Database from "better-sqlite3";

interface SchemaObjectRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string;
}

interface TableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
  hidden: number;
}

interface ForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  on_update: string;
  on_delete: string;
  match: string;
}

interface IndexListRow {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

interface IndexInfoRow {
  seqno: number;
  cid: number;
  name: string | null;
  desc: number;
  coll: string;
  key: number;
}

/**
 * Hashes the complete application schema, not table contents. sqlite_master
 * SQL pins CHECK/PK/FK/trigger/partial-index definitions while pragma metadata
 * pins column, implicit-index, collation and FK semantics.
 */
export function sqliteApplicationSchemaFingerprint(
  database: Database.Database,
): string {
  const objects = database
    .prepare(
      `SELECT type, name, tbl_name, sql
       FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY type, name`,
    )
    .all() as SchemaObjectRow[];
  const tables = objects
    .filter((object) => object.type === "table")
    .map((object) => object.name)
    .sort();
  const tableMetadata = tables.map((tableName) => ({
    name: tableName,
    columns: (
      database.pragma(
        `table_xinfo(${quoteIdentifier(tableName)})`,
      ) as TableInfoRow[]
    ).map((row) => ({
      cid: row.cid,
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dfltValue: row.dflt_value,
      pk: row.pk,
      hidden: row.hidden,
    })),
    foreignKeys: (
      database.pragma(
        `foreign_key_list(${quoteIdentifier(tableName)})`,
      ) as ForeignKeyRow[]
    )
      .map((row) => ({
        id: row.id,
        seq: row.seq,
        table: row.table,
        from: row.from,
        to: row.to,
        onUpdate: row.on_update,
        onDelete: row.on_delete,
        match: row.match,
      }))
      .sort((left, right) => left.id - right.id || left.seq - right.seq),
    indices: (
      database.pragma(
        `index_list(${quoteIdentifier(tableName)})`,
      ) as IndexListRow[]
    )
      .map((row) => ({
        name: row.name,
        unique: row.unique,
        origin: row.origin,
        partial: row.partial,
        columns: (
          database.pragma(
            `index_xinfo(${quoteIdentifier(row.name)})`,
          ) as IndexInfoRow[]
        ).map((column) => ({
          seqno: column.seqno,
          cid: column.cid,
          name: column.name,
          desc: column.desc,
          coll: column.coll,
          key: column.key,
        })),
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  }));
  const canonical = JSON.stringify({
    schemaVersion: 1,
    objects: objects.map((object) => ({
      type: object.type,
      name: object.name,
      table: object.tbl_name,
      sql: normalizeSql(object.sql),
    })),
    tables: tableMetadata,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function normalizeSql(sql: string): string {
  return sql.trim();
}

function quoteIdentifier(identifier: string): string {
  return `'${identifier.replaceAll("'", "''")}'`;
}
