import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import type { Kysely, Selectable } from 'kysely';
import type { AuthUser } from '../auth.js';
import type { AnalyticsHandle, ModelSource, SourceDefinition } from '../analytics.js';
import type { AppConfig } from '../config.js';
import { findRepoRoot } from '../config.js';
import type { ModelSourceUploadRequest } from '../contracts.js';
import { forbidden, unprocessable } from '../errors.js';
import { slugify } from '../http.js';
import { writeAudit } from '../audit.js';
import type { Database, ModelSourceTable } from '../schema.js';
import { duckdbExtensionDirectory } from '../db.js';
import type { RequestContext } from './common.js';

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_COLUMNS = 100;
const SAFE_COLUMN = /^[a-z_][a-z0-9_]{0,63}$/;
const CSV_READER = (csvPath: string) =>
  `read_csv(${sqlString(csvPath)}, header = true, auto_detect = true, sample_size = -1)`;

interface CsvColumn {
  raw: string;
  safe: string;
  type: string;
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function titleLabel(value: string): string {
  return value.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function safeColumnName(raw: string, used: Set<string>): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = normalized.length > 0 ? normalized : 'column';
  const prefixed = /^[a-z_]/.test(base) ? base.slice(0, 60) : `c_${base}`.slice(0, 60);
  let candidate = prefixed;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = `_${suffix++}`;
    candidate = `${prefixed.slice(0, 64 - tail.length)}${tail}`;
  }
  used.add(candidate);
  if (!SAFE_COLUMN.test(candidate)) {
    throw unprocessable(`CSV column ${JSON.stringify(raw)} cannot be represented as a model field`);
  }
  return candidate;
}

function storedPath(absolutePath: string): string {
  const repoRoot = findRepoRoot();
  const relative = path.relative(repoRoot, absolutePath);
  return relative.startsWith('..') || path.isAbsolute(relative) ? absolutePath : relative;
}

function sourcePath(row: Selectable<ModelSourceTable>): string {
  return path.isAbsolute(row.parquet_path)
    ? row.parquet_path
    : path.resolve(findRepoRoot(), row.parquet_path);
}

/**
 * Reusable CSV sources are registered in OLTP but their rows live in a Parquet
 * file. This keeps the analytical DuckDB file under Cube's single-writer lock
 * while still giving the preview and the semantic validators real data.
 */
function parseGrainKeys(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

export function sourceDefinitionFromRow(row: Selectable<ModelSourceTable>): SourceDefinition {
  return {
    source_id: row.source_id,
    name: row.name,
    description: row.description ?? `Uploaded CSV source ${row.source_id}`,
    grain: 'One row per uploaded CSV row',
    grain_keys: parseGrainKeys(row.grain_keys),
    relationships: [],
    relation: { kind: 'parquet', path: sourcePath(row) },
    kind: 'csv',
    publish_supported: false,
  };
}

export async function resolveRegisteredSource(
  db: Kysely<Database>,
  sourceId: string,
  user: AuthUser | null
): Promise<SourceDefinition | null> {
  const row = await db
    .selectFrom('model_source')
    .selectAll()
    .where('source_id', '=', sourceId)
    .executeTakeFirst();
  if (!row) return null;
  if (user && !user.isSteward && row.owner_department_code !== user.departmentCode) {
    throw forbidden('This CSV source belongs to another department');
  }
  return sourceDefinitionFromRow(row);
}

export async function listRegisteredSources(
  db: Kysely<Database>,
  user: AuthUser
): Promise<Array<Selectable<ModelSourceTable>>> {
  let query = db.selectFrom('model_source').selectAll();
  if (!user.isSteward) {
    query = query.where('owner_department_code', '=', user.departmentCode ?? '');
  }
  return query.orderBy('created_at', 'desc').execute();
}

export async function listModelSources(
  db: Kysely<Database>,
  analytics: AnalyticsHandle,
  user: AuthUser
): Promise<ModelSource[]> {
  const [governed, registered] = await Promise.all([
    analytics.listGovernedSources(),
    listRegisteredSources(db, user),
  ]);
  const csv = await Promise.all(
    registered.map((row) => analytics.profileSource(sourceDefinitionFromRow(row)))
  );
  return [...governed, ...csv];
}

async function describeCsv(
  connection: DuckDBConnection,
  csvPath: string
): Promise<CsvColumn[]> {
  let rows;
  try {
    const reader = await connection.runAndReadAll(
      `DESCRIBE SELECT * FROM ${CSV_READER(csvPath)}`
    );
    rows = reader.getRowObjects();
  } catch (error) {
    throw unprocessable(`The CSV could not be read: ${(error as Error).message}`);
  }
  if (rows.length === 0) throw unprocessable('The CSV has no header row');
  if (rows.length > MAX_COLUMNS) {
    throw unprocessable(`The CSV has ${rows.length} columns; the limit is ${MAX_COLUMNS}`);
  }
  const used = new Set<string>();
  return rows.map((row) => {
    const raw = String(row.column_name);
    return {
      raw,
      safe: safeColumnName(raw, used),
      type: String(row.column_type),
    };
  });
}

function isMoneyName(name: string): boolean {
  return /(amount|budget|actual|cost|price|spend|revenue|salary|balance|total|variance)/.test(name);
}

function isFloatingType(type: string): boolean {
  return /^(DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)/i.test(type.trim());
}

function isNumericType(type: string): boolean {
  return /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT|DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL)/i.test(
    type.trim()
  );
}

function isIdentifierName(name: string): boolean {
  return /(^|_)(id|code|key|no|number)$/.test(name);
}

function isTemporalName(name: string): boolean {
  return /(^|_)(period|year|quarter|month|week|day|date)$/.test(name);
}

/**
 * A grain candidate is a dimension-like column, not a measure. Numeric columns
 * are only candidates when their name says they are an identifier or a
 * temporal part; otherwise a coincidentally unique amount would be mistaken
 * for the grain.
 */
function isGrainCandidate(column: CsvColumn): boolean {
  if (isNumericType(column.type)) {
    return isIdentifierName(column.safe) || isTemporalName(column.safe);
  }
  return true;
}

function grainPreference(column: CsvColumn): number {
  if (isIdentifierName(column.safe)) return 0;
  if (isTemporalName(column.safe)) return 1;
  return 2;
}

async function distinctKeyCount(
  connection: DuckDBConnection,
  parquetPath: string,
  keys: string[]
): Promise<number> {
  if (keys.length === 0) return 0;
  const keySql = keys.map(quoteIdentifier).join(', ');
  const reader = await connection.runAndReadAll(
    `SELECT count(*) AS n FROM (SELECT DISTINCT ${keySql} FROM read_parquet(${sqlString(parquetPath)}))`
  );
  return Number(reader.getRowObjects()[0]?.n ?? 0);
}

async function chooseGrainKeys(
  connection: DuckDBConnection,
  parquetPath: string,
  columns: CsvColumn[],
  requested: string[] | undefined,
  rowCount: number
): Promise<string[]> {
  if (requested && requested.length > 0) {
    const keys: string[] = [];
    for (const raw of requested) {
      const normalized = raw.trim().toLowerCase();
      const column = columns.find(
        (candidate) => candidate.safe === normalized || candidate.safe === raw || candidate.raw === raw
      );
      if (!column) throw unprocessable(`Grain key ${JSON.stringify(raw)} is not a CSV column`);
      if (!keys.includes(column.safe)) keys.push(column.safe);
    }
    return keys;
  }

  if (columns.length === 1) return [columns[0]!.safe];
  if (rowCount === 0) {
    const first = columns.find((column) => column.safe !== 'department_code') ?? columns[0]!;
    return [first.safe];
  }

  const names = columns.map((column) => column.safe);
  const stats = await connection.runAndReadAll(
    `SELECT ${names
      .map((name) => `count(DISTINCT ${quoteIdentifier(name)}) AS ${quoteIdentifier(name)}`)
      .join(', ')}
     FROM read_parquet(${sqlString(parquetPath)})`
  );
  const statsRow = stats.getRowObjects()[0] ?? {};
  const distinct = new Map(names.map((name) => [name, Number(statsRow[name] ?? 0)]));

  const candidates = columns.filter(
    (column) => isGrainCandidate(column) && (distinct.get(column.safe) ?? 0) > 1
  );
  const fallback = (): string[] => {
    const ordered = [...candidates].sort((a, b) => {
      const byPreference = grainPreference(a) - grainPreference(b);
      if (byPreference !== 0) return byPreference;
      return (distinct.get(b.safe) ?? 0) - (distinct.get(a.safe) ?? 0);
    });
    const chosen =
      ordered[0] ?? columns.find((column) => column.safe !== 'department_code') ?? columns[0]!;
    return [chosen.safe];
  };
  if (candidates.length === 0) return fallback();

  // If every dimension-like column together is not unique, the file has
  // duplicate records at that level. Return the best single candidate and let
  // the profile mark the grain as not unique.
  const candidateKeys = candidates.map((column) => column.safe);
  if ((await distinctKeyCount(connection, parquetPath, candidateKeys)) !== rowCount) {
    return fallback();
  }

  // Greedy minimisation: remove the least grain-like columns while the
  // remaining combination still identifies every row. This preserves
  // identifiers over descriptions and avoids a wide, redundant grain.
  const removalOrder = [...candidates].sort((a, b) => {
    const byPreference = grainPreference(b) - grainPreference(a);
    if (byPreference !== 0) return byPreference;
    return columns.indexOf(b) - columns.indexOf(a);
  });
  let keys = candidateKeys;
  for (const candidate of removalOrder) {
    const next = keys.filter((key) => key !== candidate.safe);
    if (next.length === 0) continue;
    if ((await distinctKeyCount(connection, parquetPath, next)) === rowCount) keys = next;
  }

  const order = new Map(columns.map((column, index) => [column.safe, index]));
  return [...keys].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
}

function selectList(columns: CsvColumn[], departmentCode: string): string {
  const project = columns.map((column) => {
    // Invariant I11: never carry CSV money through floating point. DuckDB
    // infers unannotated decimals as DOUBLE, so pin them to fixed-point here.
    if (isFloatingType(column.type)) {
      const scale = isMoneyName(column.safe) ? 2 : 6;
      return `CAST(${quoteIdentifier(column.raw)} AS DECIMAL(38, ${scale})) AS ${quoteIdentifier(column.safe)}`;
    }
    return `${quoteIdentifier(column.raw)} AS ${quoteIdentifier(column.safe)}`;
  });
  const department = columns.find((column) => column.safe === 'department_code');
  if (department) {
    project[columns.indexOf(department)] =
      `CAST(${quoteIdentifier(department.raw)} AS VARCHAR) AS ${quoteIdentifier('department_code')}`;
  } else {
    project.push(`${sqlString(departmentCode)} AS ${quoteIdentifier('department_code')}`);
  }
  return project.join(', ');
}

function csvFails(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  throw unprocessable(`The CSV could not be imported: ${message}`);
}

async function describeParquet(
  connection: DuckDBConnection,
  parquetPath: string
): Promise<CsvColumn[]> {
  const reader = await connection.runAndReadAll(
    `DESCRIBE SELECT * FROM read_parquet(${sqlString(parquetPath)})`
  );
  return reader.getRowObjects().map((row) => {
    const name = String(row.column_name);
    return { raw: name, safe: name, type: String(row.column_type) };
  });
}

/**
 * Re-infers the grain for an already registered CSV source. Used after the
 * single-key catalogue is migrated and by the maintenance script so existing
 * uploads benefit from composite-key inference.
 */
export async function reprofileModelSourceGrain(
  db: Kysely<Database>,
  sourceId: string
): Promise<string[]> {
  const row = await db
    .selectFrom('model_source')
    .selectAll()
    .where('source_id', '=', sourceId)
    .executeTakeFirst();
  if (!row) throw unprocessable(`CSV source ${sourceId} is not registered`);

  const instance = await DuckDBInstance.create(':memory:', { extension_directory: duckdbExtensionDirectory() });
  const connection = await instance.connect();
  try {
    const parquetPath = sourcePath(row);
    const columns = await describeParquet(connection, parquetPath);
    const rowCount = Number(
      (
        await connection.runAndReadAll(
          `SELECT count(*) AS n FROM read_parquet(${sqlString(parquetPath)})`
        )
      ).getRowObjects()[0]?.n ?? 0
    );
    const grainKeys = await chooseGrainKeys(connection, parquetPath, columns, undefined, rowCount);
    await db
      .updateTable('model_source')
      .set({ grain_keys: JSON.stringify(grainKeys) })
      .where('source_id', '=', sourceId)
      .execute();
    return grainKeys;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

export async function importCsvModelSource(
  db: Kysely<Database>,
  analytics: AnalyticsHandle,
  config: AppConfig,
  user: AuthUser,
  input: ModelSourceUploadRequest,
  context: RequestContext
): Promise<ModelSource> {
  const departmentCode = user.departmentCode;
  if (!departmentCode) throw forbidden('department scope is required to upload a CSV source');
  if (typeof input.csv !== 'string' || input.csv.trim().length === 0) {
    throw unprocessable('CSV content is required');
  }
  if (Buffer.byteLength(input.csv, 'utf8') > MAX_CSV_BYTES) {
    throw unprocessable('The CSV is larger than the 5 MB limit');
  }

  const fallbackName = input.filename?.replace(/\.csv$/i, '').trim() || 'Sample CSV';
  const name = input.name?.trim() || titleLabel(slugify(fallbackName));
  const description =
    input.description?.trim() || `Uploaded CSV source from ${input.filename?.trim() || 'a sample file'}.`;

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cpm-csv-'));
  const csvPath = path.join(tempDir, 'upload.csv');
  await writeFile(csvPath, input.csv, 'utf8');
  const instance = await DuckDBInstance.create(':memory:', { extension_directory: duckdbExtensionDirectory() });
  const connection = await instance.connect();
  let parquetPath: string | null = null;

  try {
    const columns = await describeCsv(connection, csvPath);
    await mkdir(config.modelSourcesDir, { recursive: true });
    parquetPath = path.join(config.modelSourcesDir, `${randomUUID()}.parquet`);

    await connection.run(
      `COPY (SELECT ${selectList(columns, departmentCode)} FROM ${CSV_READER(csvPath)})
       TO ${sqlString(parquetPath)} (FORMAT PARQUET)`
    );

    const rowCount = Number(
      (
        await connection.runAndReadAll(
          `SELECT count(*) AS n FROM read_parquet(${sqlString(parquetPath)})`
        )
      ).getRowObjects()[0]?.n ?? 0
    );
    const requestedKeys = input.grain_keys?.length
      ? input.grain_keys
      : input.grain_key
        ? [input.grain_key]
        : undefined;
    const grainKeys = await chooseGrainKeys(
      connection,
      parquetPath,
      columns,
      requestedKeys,
      rowCount
    );

    const slug = slugify(input.name?.trim() || fallbackName);
    let sourceId = `csv.${slug}`;
    let suffix = 2;
    while (
      await db.selectFrom('model_source').select('source_id').where('source_id', '=', sourceId).executeTakeFirst()
    ) {
      sourceId = `csv.${slug.slice(0, 55)}_${suffix++}`;
    }

    const now = new Date();
    await db
      .insertInto('model_source')
      .values({
        source_id: sourceId,
        name,
        description,
        grain_keys: JSON.stringify(grainKeys),
        parquet_path: storedPath(parquetPath),
        row_count: rowCount,
        owner_department_code: departmentCode,
        created_by: user.subject,
        created_at: now,
        refreshed_at: now,
      })
      .execute();

    await writeAudit(db, {
      actorSubject: user.subject,
      actorDepartmentCode: user.departmentCode,
      action: 'model_source.csv_uploaded',
      entityType: 'model_source',
      entityId: sourceId,
      correlationId: context.correlationId,
      requestId: context.requestId,
      after: {
        source_id: sourceId,
        name,
        row_count: rowCount,
        grain_keys: grainKeys,
        owner_department_code: departmentCode,
        filename: input.filename ?? null,
      },
    });

    return analytics.profileSource(sourceDefinitionFromRow({
      source_id: sourceId,
      name,
      description,
      grain_keys: JSON.stringify(grainKeys),
      parquet_path: storedPath(parquetPath),
      row_count: rowCount,
      owner_department_code: departmentCode,
      created_by: user.subject,
      created_at: now,
      refreshed_at: now,
    }));
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error) throw error;
    csvFails(error);
  } finally {
    connection.closeSync();
    instance.closeSync();
    await rm(tempDir, { recursive: true, force: true });
  }
}
