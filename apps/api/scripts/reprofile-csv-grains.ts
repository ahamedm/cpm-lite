import 'dotenv/config';
import { resolveDbPath } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import { reprofileModelSourceGrain } from '../src/services/model-sources.js';

/**
 * Maintenance-only: re-infers composite grain keys for registered CSV sources.
 * Stop the API first; DuckDB allows a single writer. This is not runtime DDL.
 */
async function main() {
  const handle = await createDatabase(resolveDbPath());
  try {
    const rows = await handle.db.selectFrom('model_source').select('source_id').execute();
    for (const row of rows) {
      const grainKeys = await reprofileModelSourceGrain(handle.db, row.source_id);
      console.log(JSON.stringify({ source_id: row.source_id, grain_keys: grainKeys }));
    }
  } finally {
    await handle.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
