# ADR 0012 — Reusable CSV model sources for authoring and preview

- **Status:** Accepted (implemented)
- **Date:** 2026-12-02
- **Deciders:** CPM Lite engineering
- **Related:** PRD §5.1, §5.3; ADR 0003; ADR 0008; `docs/ui/model-studio.md`; `docs/api/thin-orchestrator-api.md`

## Context

Model Studio originally exposed one governed Gold source
(`gold.fact_financials`) plus a few reference tables. A planner who has a sample
spreadsheet could not create a model without a data engineer first landing the
file in the Gold layer. The product needs a low-friction way to define a model
from a sample CSV, using the first row as the column names.

The existing constraints still apply:

- Cube owns the primary analytical DuckDB file, so the API must not write to it
  while Cube is running.
- Preview is a real authorized query, not a client-side fixture.
- Department scope is enforced server-side and must remain deny-by-default.
- Money must not pass through floating point.

## Decision

1. **Parquet-backed CSV sources.** An upload is parsed with DuckDB's CSV reader,
   type-inferred, and materialised as a Parquet file under
   `data/model-sources/`. Metadata is registered in the new
   `orchestrator.model_source` table. The analytical DuckDB file is untouched.
2. **Reusable catalog entries.** A registered CSV becomes a normal entry in
   `GET /api/v1/model-sources`, selectable by later models. It is scoped to the
   uploader's department; stewards see all entries.
3. **Header-driven definition.** The first CSV row supplies column names.
   Names are normalised to model identifiers, collisions are suffixed, and
   DuckDB infers types from the sample. Floating columns are cast to
   `DECIMAL(38,2)` for money-like names and `DECIMAL(38,6)` otherwise so
   preview/measure arithmetic stays deterministic.
4. **Department scope is always present.** When the CSV has no
   `department_code`, the importer adds one populated with the uploader's
   department. Existing department values are preserved. The existing API and
   Cube access policy therefore continue to filter rows by token scope.
5. **Grain is inferred, then confirmed.** `POST /api/v1/model-sources` accepts
   an optional `grain_keys` array. When absent, it excludes numeric measures
   from the candidates; if no single dimension-like column is unique, it
   greedily reduces the full dimension-like set while the combination still
   identifies every row. Identifiers (`*_id`, `*_code`, `*_key`) are kept over
   descriptions and temporal parts. The profile reports the composite distinct
   count and whether `grain_keys` is unique; the Studio still asks the user to
   confirm the grain. The deprecated single `grain_key` field is accepted as a
   one-element array. Confirming the grain writes it into the model definition's
   `grain` array, which the API stores as the principal dataset's `primary_key`.
6. **Authoring and preview only.** CSV-backed models can be created, validated
   and previewed. `POST /model-versions/{id}/publish` and manual Cube refresh
   return `422` for any model version that reads a registered CSV source.
   Scenario creation already requires a published version, so it is blocked by
   the same guard. Publishing CSV sources needs the scenario/Cube storage work
   in a later slice.
7. **No new parser dependency.** DuckDB is already the analytical engine and
   parses RFC-style CSV with quoting, BOMs and type inference. A bespoke parser
   or a new package would duplicate that responsibility.

The upload limit is 5 MB. The API also sets a 6 MB request body limit so a
malformed client receives a normal error rather than an unbounded read.

## Alternatives considered

- **Write uploaded tables into `data/cpm_lite.duckdb`:** rejected; Cube holds
  the single-writer lock.
- **Write into the read-only preview snapshot:** rejected; the snapshot must stay
  immutable and reproducible from `make data`.
- **Create views in the analytical file:** rejected for the same lock reason.
- **Parse CSV in the browser and send only headers/sample rows:** rejected; it
  would make preview a fixture and hide real data problems.
- **Require `department_code` in every upload:** rejected for the MVP; sample
  spreadsheets rarely carry the governed scope column, and rejecting them would
  defeat the feature. The synthetic column keeps deny-by-default behaviour.
- **Add `csv-parse` and build the model in TypeScript:** rejected; DuckDB's
  inference is the same engine preview uses, and it avoids another dependency
  whose advisories would need auditing.

## Consequences

- The OLTP audit vocabulary gains `model_source`; migration `0005` rebuilds the
  append-only audit table because DuckDB cannot add a CHECK constraint in place.
- Migration `0006` rebuilds `model_source` with `grain_keys` JSON. Existing
  uploads keep their old key as a one-element array; `make reprofile-grains`
  re-infers composite keys from the Parquet files. It is a maintenance command
  and requires the API to be stopped because DuckDB is single-writer.
- Uploaded Parquet files are generated data and gitignored. Restoring the OLTP
  registry on another host requires the files; the source is metadata-only.
- CSV sources are department-scoped and reusable but cannot be published or run
  in scenarios in this slice. The UI states this before the user starts the
  recipe.
- The source profile is computed from Parquet on each listing, so a missing file
  surfaces as a service error rather than silently stale metadata.
- A future publish path will need to make Parquet available to Cube and the
  scenario worker, or import the data into the Gold layer through a governed
  pipeline. That is deliberately out of scope here.

## Verification

- `npm --prefix apps/api test` covers upload, identifier/type inference,
  composite-grain inference (a coincidentally unique measure is not a key),
  synthetic `department_code`, department-scoped listing, authorized preview
  totals, cross-department denial, validation and the `422` publish guard.
- `make lint-api` validates the new `POST /api/v1/model-sources` operation and
  schemas.
- `make build-web` typechecks and builds the Model Studio source list and upload
  control.
- The changed screens were reviewed at 1440 px and 390 px; the page has no
  horizontal overflow at 390 px.
