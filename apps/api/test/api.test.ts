import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DuckDBInstance } from '@duckdb/node-api';
import { buildApp } from '../src/app.js';
import { signToken } from '../src/auth.js';
import { applyMigrations, applySeeds } from '../src/migrate.js';

const jwtSecret = 'test-secret-for-cpm-lite-api';
const serviceToken = 'test-service-token';

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

function idempotent(token: string, key: string, extra: Record<string, string> = {}) {
  return { ...auth(token), 'idempotency-key': key, ...extra };
}

test('Thin Orchestrator API end-to-end', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'cpm-api-test-'));
  const dbPath = path.join(tempDir, 'oltp.duckdb');
  const analyticsPath = path.join(tempDir, 'analytics.duckdb');
  await applyMigrations(dbPath);
  await applySeeds(dbPath);

  const analyticsInstance = await DuckDBInstance.create(analyticsPath);
  const analyticsConnection = await analyticsInstance.connect();
  await analyticsConnection.run(`
    CREATE SCHEMA gold;
    CREATE TABLE gold.fact_financials (
      financial_id VARCHAR PRIMARY KEY,
      transaction_id VARCHAR,
      transaction_date DATE NOT NULL,
      department_code VARCHAR NOT NULL,
      category_code VARCHAR NOT NULL,
      region_code VARCHAR NOT NULL,
      payment_method VARCHAR NOT NULL,
      budget_amount DECIMAL(18, 2) NOT NULL,
      actual_amount DECIMAL(18, 2) NOT NULL,
      variance_amount DECIMAL(18, 2) NOT NULL,
      currency_code VARCHAR NOT NULL
    );
    INSERT INTO gold.fact_financials VALUES
      ('f1', 't1', DATE '2026-01-15', 'finance', 'software', 'north', 'card', 100.00, 120.00, 20.00, 'USD'),
      ('f2', 't2', DATE '2026-02-15', 'finance', 'software', 'north', 'card', 200.00, 180.00, -20.00, 'USD'),
      ('h1', 't3', DATE '2026-01-20', 'hr', 'payroll', 'west', 'transfer', 300.00, 310.00, 10.00, 'USD');
    CREATE TABLE gold.dim_department (
      department_code VARCHAR NOT NULL,
      department_name VARCHAR NOT NULL
    );
    INSERT INTO gold.dim_department VALUES
      ('finance', 'Finance'),
      ('hr', 'Human Resources');
  `);
  analyticsConnection.closeSync();
  analyticsInstance.closeSync();

  const { app } = await buildApp({
    dbPath,
    analyticsDbPath: analyticsPath,
    modelSourcesDir: path.join(tempDir, 'model-sources'),
    jwtSecret,
    serviceToken,
    jwtIssuer: null,
    logLevel: 'silent',
    engineVersion: 'test-engine',
    datasetSnapshot: 'test-snapshot',
    maxJobAttempts: 3,
    idempotencyTtlHours: 1,
    corsOrigins: [],
    cubeRefreshEnabled: false,
    cubeSchemaStore: 'file',
    valkeyUrl: null,
  });
  await app.ready();

  const finance = signToken(jwtSecret, {
    subject: 'finance-user',
    role: 'business_user',
    departmentCode: 'finance',
    costCentreCodes: ['cc_finance'],
  });
  const hr = signToken(jwtSecret, {
    subject: 'hr-user',
    role: 'business_user',
    departmentCode: 'hr',
    costCentreCodes: ['cc_hr'],
  });
  const steward = signToken(jwtSecret, {
    subject: 'steward-user',
    role: 'steward',
    departmentCode: 'finance',
  });

  try {
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(health.statusCode, 200);

    const docs = await app.inject({ method: 'GET', url: '/docs' });
    assert.equal(docs.statusCode, 200);
    assert.match(docs.body, /swagger/i);

    const openapi = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    assert.equal(openapi.statusCode, 200);
    assert.equal(openapi.json().openapi, '3.1.0');

    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(finance) });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().department_code, 'finance');

    const modelSources = await app.inject({
      method: 'GET',
      url: '/api/v1/model-sources',
      headers: auth(finance),
    });
    assert.equal(modelSources.statusCode, 200, modelSources.body);
    const source = modelSources.json().data[0];
    assert.equal(source.source_id, 'gold.fact_financials');
    assert.equal(source.row_count, 3);
    assert.equal(source.grain_unique, true);
    assert.ok(source.columns.some((column: { name: string; suggested_role: string }) => column.name === 'budget_amount' && column.suggested_role === 'measure'));

    const previewDefinition = {
      schema_version: '1.0',
      source: { source_id: 'gold.fact_financials' },
      access: { row_level_field: 'department_code' },
      dimensions: [
        { code: 'department', name: 'Department', data_type: 'string', expression: 'department_code' },
      ],
      measures: [
        {
          code: 'budget',
          name: 'Budget',
          aggregation: 'sum',
          expression: 'budget_amount',
          format: 'currency',
          currency_code: 'USD',
        },
      ],
    };

    const financePreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(finance),
      payload: { definition: previewDefinition, group_by: ['department'], measures: ['budget'], limit: 10 },
    });
    assert.equal(financePreview.statusCode, 200, financePreview.body);
    assert.equal(financePreview.json().row_count, 2);
    assert.equal(String(financePreview.json().totals.budget), '300.00');
    assert.equal(financePreview.json().rows[0].department, 'finance');
    assert.equal(financePreview.json().scope.applied, true);

    const crossDepartmentPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(finance),
      payload: {
        definition: previewDefinition,
        group_by: ['department'],
        measures: ['budget'],
        preview_department_code: 'hr',
      },
    });
    assert.equal(crossDepartmentPreview.statusCode, 403);

    const stewardScopedPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(steward),
      payload: {
        definition: previewDefinition,
        group_by: ['department'],
        measures: ['budget'],
        preview_department_code: 'finance',
      },
    });
    assert.equal(stewardScopedPreview.statusCode, 200, stewardScopedPreview.body);
    assert.equal(String(stewardScopedPreview.json().totals.budget), '300.00');
    assert.equal(stewardScopedPreview.json().scope.preview_as, true);

    const stewardAllPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(steward),
      payload: { definition: previewDefinition, group_by: ['department'], measures: ['budget'] },
    });
    assert.equal(stewardAllPreview.statusCode, 200, stewardAllPreview.body);
    assert.equal(String(stewardAllPreview.json().totals.budget), '600.00');
    assert.equal(stewardAllPreview.json().scope.applied, false);

    // ADR 0012: a sample CSV becomes a reusable, department-scoped source that
    // the model studio can profile and preview. It is not publishable.
    const csvUpload = await app.inject({
      method: 'POST',
      url: '/api/v1/model-sources',
      headers: auth(finance),
      payload: {
        name: 'Sample spend',
        filename: 'sample_spend.csv',
        csv: [
          'Financial ID,Transaction Date,Category,Plan Amount,Actual Amount',
          's1,2026-01-15,software,10.50,11.25',
          's2,2026-02-15,software,20.00,19.00',
        ].join('\n'),
      },
    });
    assert.equal(csvUpload.statusCode, 201, csvUpload.body);
    const csvSource = csvUpload.json();
    assert.match(csvSource.source_id, /^csv\./);
    assert.equal(csvSource.kind, 'csv');
    assert.equal(csvSource.publish_supported, false);
    assert.equal(csvSource.row_count, 2);
    assert.deepEqual(csvSource.grain_keys, ['financial_id']);
    assert.equal(csvSource.grain_unique, true);
    assert.equal(csvSource.grain_distinct_count, 2);
    assert.ok(csvSource.columns.some((column: { name: string }) => column.name === 'department_code'));
    assert.ok(
      csvSource.columns.some(
        (column: { name: string; suggested_role: string }) =>
          column.name === 'plan_amount' && column.suggested_role === 'measure'
      )
    );

    const financeSources = await app.inject({
      method: 'GET',
      url: '/api/v1/model-sources',
      headers: auth(finance),
    });
    assert.equal(financeSources.statusCode, 200, financeSources.body);
    assert.ok(
      financeSources.json().data.some(
        (source: { source_id: string }) => source.source_id === csvSource.source_id
      )
    );

    const hrSources = await app.inject({
      method: 'GET',
      url: '/api/v1/model-sources',
      headers: auth(hr),
    });
    assert.equal(hrSources.statusCode, 200, hrSources.body);
    assert.ok(
      hrSources.json().data.every(
        (source: { source_id: string }) => source.source_id !== csvSource.source_id
      )
    );

    // A coincidentally unique measure must not be chosen as the grain. This
    // file is unique only at (leg_id, travel_class); period is constant and
    // sector is functionally dependent on leg_id.
    const compositeUpload = await app.inject({
      method: 'POST',
      url: '/api/v1/model-sources',
      headers: auth(finance),
      payload: {
        name: 'Lounge actuals',
        filename: 'lounge_actuals.csv',
        csv: [
          'period,leg_id,sector,travel_class,passengers_flown_actual',
          '2026-01,L100,DXB-LHR,Business,101',
          '2026-01,L100,DXB-LHR,Economy,102',
          '2026-01,L100,DXB-LHR,First,103',
          '2026-01,L200,DXB-SIN,Business,104',
          '2026-01,L200,DXB-SIN,Economy,105',
          '2026-01,L200,DXB-SIN,First,106',
          '2026-01,L300,LHR-JFK,Business,107',
          '2026-01,L300,LHR-JFK,Economy,108',
          '2026-01,L300,LHR-JFK,First,109',
          '2026-01,L400,LHR-DXB,Economy,110',
        ].join('\n'),
      },
    });
    assert.equal(compositeUpload.statusCode, 201, compositeUpload.body);
    const compositeSource = compositeUpload.json();
    assert.deepEqual(compositeSource.grain_keys, ['leg_id', 'travel_class']);
    assert.equal(compositeSource.grain_unique, true);
    assert.equal(compositeSource.grain_distinct_count, 10);
    assert.equal(compositeSource.row_count, 10);
    assert.ok(
      !compositeSource.grain_keys.includes('passengers_flown_actual'),
      'A measure must not be inferred as the grain'
    );

    const compositeDefinition = {
      schema_version: '1.0',
      source: { source_id: compositeSource.source_id },
      access: { row_level_field: 'department_code' },
      grain: compositeSource.grain_keys,
      dimensions: [
        { code: 'department_code', name: 'Department', data_type: 'string', expression: 'department_code' },
        { code: 'leg_id', name: 'Leg', data_type: 'string', expression: 'leg_id' },
        { code: 'travel_class', name: 'Travel class', data_type: 'string', expression: 'travel_class' },
      ],
      measures: [
        {
          code: 'passengers',
          name: 'Passengers flown',
          aggregation: 'sum',
          expression: 'passengers_flown_actual',
          format: 'number',
        },
      ],
    };
    const compositeModel = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: auth(finance),
      payload: {
        name: 'Lounge actuals model',
        code: 'lounge_actuals_model',
        visibility: 'department',
        definition: compositeDefinition,
      },
    });
    assert.equal(compositeModel.statusCode, 201, compositeModel.body);
    const compositeVersionId = compositeModel.json().latest_version.model_version_id;
    const compositeVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/model-versions/${compositeVersionId}`,
      headers: auth(finance),
    });
    assert.equal(compositeVersion.statusCode, 200, compositeVersion.body);
    assert.deepEqual(compositeVersion.json().definition.grain, ['leg_id', 'travel_class']);
    const compositeValidated = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${compositeVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(compositeValidated.statusCode, 200, compositeValidated.body);
    assert.equal(compositeValidated.json().valid, true);

    const csvDefinition = {
      schema_version: '1.0',
      source: { source_id: csvSource.source_id },
      access: { row_level_field: 'department_code' },
      dimensions: [
        { code: 'department_code', name: 'Department', data_type: 'string', expression: 'department_code' },
        { code: 'category', name: 'Category', data_type: 'string', expression: 'category' },
      ],
      measures: [
        {
          code: 'plan',
          name: 'Plan',
          aggregation: 'sum',
          expression: 'plan_amount',
          format: 'currency',
          currency_code: 'USD',
        },
      ],
    };

    const csvPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(finance),
      payload: { definition: csvDefinition, group_by: ['category'], measures: ['plan'] },
    });
    assert.equal(csvPreview.statusCode, 200, csvPreview.body);
    assert.equal(csvPreview.json().row_count, 2);
    assert.equal(String(csvPreview.json().totals.plan), '30.50');

    const csvPreviewDenied = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(hr),
      payload: { definition: csvDefinition, group_by: ['category'], measures: ['plan'] },
    });
    assert.equal(csvPreviewDenied.statusCode, 403, csvPreviewDenied.body);

    const csvModel = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: auth(finance),
      payload: {
        name: 'Sample spend model',
        code: 'sample_spend_model',
        visibility: 'department',
        definition: csvDefinition,
      },
    });
    assert.equal(csvModel.statusCode, 201, csvModel.body);
    const csvVersionId = csvModel.json().latest_version.model_version_id;
    const csvValidated = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${csvVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(csvValidated.statusCode, 200, csvValidated.body);
    assert.equal(csvValidated.json().valid, true);

    const csvVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/model-versions/${csvVersionId}`,
      headers: auth(finance),
    });
    assert.equal(csvVersion.statusCode, 200, csvVersion.body);
    const csvPublish = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${csvVersionId}/publish`,
      headers: {
        ...auth(finance),
        'if-match': csvVersion.headers.etag as string,
        'idempotency-key': 'csv-publish-denied',
      },
    });
    assert.equal(csvPublish.statusCode, 422, csvPublish.body);
    assert.match(csvPublish.json().detail, /CSV-backed model sources/i);

    const unsafePreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(finance),
      payload: {
        definition: {
          ...previewDefinition,
          dimensions: [
            {
              code: 'department',
              name: 'Department',
              data_type: 'string',
              expression: 'department_code; DROP TABLE gold.fact_financials',
            },
          ],
        },
        group_by: ['department'],
        measures: ['budget'],
      },
    });
    assert.equal(unsafePreview.statusCode, 422);

    const joinedDefinition = {
      schema_version: '1.1',
      source: { source_id: 'gold.fact_financials' },
      access: { row_level_field: 'department_code' },
      grain: ['department'],
      datasets: [
        {
          name: 'dim_department',
          source: 'gold.dim_department',
          primary_key: ['department_code'],
          fields: [
            { code: 'department_code', name: 'Department code', data_type: 'string', expression: 'department_code' },
            { code: 'department_name', name: 'Department name', data_type: 'string', expression: 'department_name' },
          ],
        },
      ],
      dimensions: [
        { code: 'department', name: 'Department', data_type: 'string', expression: 'department_code' },
        { code: 'department_name', name: 'Department name', data_type: 'string', expression: 'department_name', dataset: 'dim_department' },
      ],
      measures: [
        { code: 'budget', name: 'Budget', aggregation: 'sum', expression: 'budget_amount', format: 'currency', currency_code: 'USD' },
      ],
      joins: [
        {
          name: 'department',
          relationship: 'many_to_one',
          source_dataset: 'fact_financials',
          target_dataset: 'dim_department',
          on: [{ source_member: 'department', target_member: 'department_code' }],
        },
      ],
    };

    const joinedPreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(steward),
      payload: { definition: joinedDefinition, group_by: ['department_name'], measures: ['budget'], limit: 10 },
    });
    assert.equal(joinedPreview.statusCode, 200, joinedPreview.body);
    assert.equal(String(joinedPreview.json().totals.budget), '600.00');
    assert.equal(joinedPreview.json().rows.length, 2);
    assert.equal(
      joinedPreview.json().rows.find((row: { department_name: string }) => row.department_name === 'Finance')?.budget,
      '300.00'
    );

    const joinedFinancePreview = await app.inject({
      method: 'POST',
      url: '/api/v1/model-preview',
      headers: auth(finance),
      payload: { definition: joinedDefinition, group_by: ['department_name'], measures: ['budget'], limit: 10 },
    });
    assert.equal(joinedFinancePreview.statusCode, 200, joinedFinancePreview.body);
    assert.equal(String(joinedFinancePreview.json().totals.budget), '300.00');
    assert.deepEqual(joinedFinancePreview.json().rows, [
      { department_name: 'Finance', budget: '300.00' },
    ]);

    const joinedModel = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: auth(finance),
      payload: {
        name: 'Joined Budget Model',
        visibility: 'department',
        definition: joinedDefinition,
      },
    });
    assert.equal(joinedModel.statusCode, 201, joinedModel.body);
    const joinedVersionId = joinedModel.json().latest_version.model_version_id;
    const joinedValidation = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${joinedVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(joinedValidation.statusCode, 200, joinedValidation.body);
    assert.equal(joinedValidation.json().valid, true, joinedValidation.body);

    const unauthenticated = await app.inject({ method: 'GET', url: '/api/v1/models' });
    assert.equal(unauthenticated.statusCode, 401);

    const createModel = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: auth(finance),
      payload: {
        name: 'Finance Budget Model',
        visibility: 'department',
        definition: {
          schema_version: '1.0',
          dimensions: [{ code: 'department', name: 'Department', data_type: 'string', expression: 'department_code' }],
          measures: [{ code: 'budget', name: 'Budget', aggregation: 'sum', expression: 'budget_amount', format: 'currency', currency_code: 'USD' }],
        },
      },
    });
    assert.equal(createModel.statusCode, 201, createModel.body);
    const model = createModel.json();
    const modelId = model.model_id as string;
    const modelVersionId = model.latest_version.model_version_id as string;

    const validateModel = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${modelVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(validateModel.statusCode, 200, validateModel.body);
    assert.equal(validateModel.json().valid, true);

    const currentModelVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/model-versions/${modelVersionId}`,
      headers: auth(finance),
    });
    assert.equal(currentModelVersion.statusCode, 200);
    const modelVersionEtag = currentModelVersion.headers.etag as string;

    const publishModel = await app.inject({
      method: 'POST',
      url: `/api/v1/model-versions/${modelVersionId}/publish`,
      headers: idempotent(finance, 'publish-model-key', { 'if-match': modelVersionEtag }),
    });
    assert.equal(publishModel.statusCode, 202, publishModel.body);
    assert.equal(publishModel.json().model_version.status, 'published');
    assert.equal(publishModel.json().cube_refresh.status, 'pending');

    const crossDepartmentModel = await app.inject({
      method: 'GET',
      url: `/api/v1/models/${modelId}`,
      headers: auth(hr),
    });
    assert.equal(crossDepartmentModel.statusCode, 404);

    const calculationPlan = {
      format: 'cpm-calculation-plan/0',
      grain: ['department_code'],
      pins: {
        model_version_id: modelVersionId,
        semantic_hash: 'sha256:test',
        rule_version_ids: [],
      },
      drivers: {
        growth_pct: { value: '0.05', type: 'decimal', applies_to: 'budget_amount' },
      },
      stages: [
        {
          op: 'scan',
          source: 'gold.fact_financials',
          columns: ['department_code', 'budget_amount'],
        },
        {
          op: 'derive',
          name: 'adjusted_budget',
          type: 'decimal(18,2)',
          expression: {
            op: 'multiply',
            args: [
              { column: 'budget_amount' },
              {
                op: 'add',
                args: [{ value: '1', type: 'integer' }, { param: 'growth_pct' }],
              },
            ],
          },
        },
        {
          op: 'write',
          format: 'parquet',
          measures: ['adjusted_budget'],
          summary: { budget_measure: 'adjusted_budget', currency_code: 'USD' },
        },
      ],
    };

    const createScenario = await app.inject({
      method: 'POST',
      url: '/api/v1/scenarios',
      headers: auth(finance),
      payload: {
        name: 'FY2026 Finance Budget',
        scenario_type: 'budget',
        cost_centre_code: 'cc_finance',
        model_version_id: modelVersionId,
        base: { base_type: 'actuals' },
        period_start: '2026-01-01',
        period_end: '2026-12-31',
        currency_code: 'USD',
        drivers: [{ driver_code: 'growth_pct', name: 'Growth', value: '0.05', unit: 'percent' }],
        calculation_plan: calculationPlan,
      },
    });
    assert.equal(createScenario.statusCode, 201, createScenario.body);
    const scenario = createScenario.json();
    const scenarioId = scenario.scenario_id as string;
    const scenarioVersionId = scenario.latest_version.scenario_version_id as string;

    const validateScenario = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${scenarioVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(validateScenario.statusCode, 200, validateScenario.body);
    assert.equal(validateScenario.json().report.valid, true);
    assert.equal(validateScenario.json().report.calculation_plan.valid, true);
    assert.equal(validateScenario.json().report.calculation_plan.compiler_version, 'calculation-compiler/0');
    assert.ok(validateScenario.json().report.calculation_plan.plan_hash);

    const currentScenarioVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/scenario-versions/${scenarioVersionId}`,
      headers: auth(finance),
    });
    assert.equal(currentScenarioVersion.statusCode, 200);
    const currentScenarioVersionBody = currentScenarioVersion.json();
    assert.equal(currentScenarioVersionBody.calculation_plan.format, 'cpm-calculation-plan/0');
    assert.equal(
      currentScenarioVersionBody.calculation_plan_hash,
      validateScenario.json().report.calculation_plan.plan_hash
    );
    assert.equal(currentScenarioVersionBody.calculation_compiler_version, 'calculation-compiler/0');
    const scenarioVersionEtag = currentScenarioVersion.headers.etag as string;

    const submitJob = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${scenarioVersionId}/jobs`,
      headers: idempotent(finance, 'job-submit-key', { 'if-match': scenarioVersionEtag }),
    });
    assert.equal(submitJob.statusCode, 202, submitJob.body);
    const job = submitJob.json();
    const jobId = job.job_id as string;
    assert.equal(job.status, 'queued');
    assert.equal(job.inputs.dataset_snapshot, 'test-snapshot');
    assert.equal(job.inputs.calculation_plan_hash, currentScenarioVersionBody.calculation_plan_hash);
    assert.equal(job.inputs.calculation_compiler_version, 'calculation-compiler/0');
    assert.equal(job.inputs.allocation_strategy, null);

    const replayJob = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${scenarioVersionId}/jobs`,
      headers: idempotent(finance, 'job-submit-key', { 'if-match': scenarioVersionEtag }),
    });
    assert.equal(replayJob.statusCode, 202);
    assert.equal(replayJob.json().job_id, jobId);

    const unauthorisedClaim = await app.inject({
      method: 'POST',
      url: '/internal/v1/jobs/claim',
    });
    assert.equal(unauthorisedClaim.statusCode, 403);

    const claim = await app.inject({
      method: 'POST',
      url: '/internal/v1/jobs/claim',
      headers: { 'x-cpm-service-token': serviceToken },
    });
    assert.equal(claim.statusCode, 200, claim.body);
    const claimed = claim.json().job;
    assert.equal(claimed.job_id, jobId);
    assert.equal(claimed.status, 'running');
    assert.equal(claimed.payload.scenario.calculation_plan.format, 'cpm-calculation-plan/0');
    assert.equal(
      claimed.payload.inputs.calculation_plan_hash,
      currentScenarioVersionBody.calculation_plan_hash
    );

    const noQueuedJob = await app.inject({
      method: 'POST',
      url: '/internal/v1/jobs/claim',
      headers: { 'x-cpm-service-token': serviceToken },
    });
    assert.equal(noQueuedJob.statusCode, 204);

    const unauthorisedWorker = await app.inject({
      method: 'POST',
      url: `/internal/v1/jobs/${jobId}/status`,
      payload: { status: 'running' },
    });
    assert.equal(unauthorisedWorker.statusCode, 403);

    const completeJob = await app.inject({
      method: 'POST',
      url: `/internal/v1/jobs/${jobId}/status`,
      headers: { 'x-cpm-service-token': serviceToken },
      payload: {
        status: 'completed',
        result: {
          result_uri: 'test://results/finance-budget',
          totals: {
            budget_amount: '1000.00',
            actual_amount: '1100.00',
            variance_amount: '100.00',
            currency_code: 'USD',
          },
          allocation_summary: {
            pool_total: '1000.00',
            allocated_total: '1000.00',
            residual: '0.00',
            tolerance: '0.01',
            within_tolerance: true,
            strategy: 'headcount',
            driver_basis: 'headcount',
          },
          rule_outcomes: [],
          completed_at: new Date().toISOString(),
        },
      },
    });
    assert.equal(completeJob.statusCode, 200, completeJob.body);
    assert.equal(completeJob.json().status, 'completed');

    const completedVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/scenario-versions/${scenarioVersionId}`,
      headers: auth(finance),
    });
    assert.equal(completedVersion.statusCode, 200);
    assert.equal(completedVersion.json().status, 'completed');
    assert.equal(completedVersion.json().result.result_uri, 'test://results/finance-budget');

    const results = await app.inject({
      method: 'GET',
      url: `/api/v1/scenario-versions/${scenarioVersionId}/results`,
      headers: auth(finance),
    });
    assert.equal(results.statusCode, 200);
    assert.equal(results.json().totals.variance_amount, '100.00');

    const createSubmission = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${scenarioVersionId}/submissions`,
      headers: idempotent(finance, 'submission-key'),
      payload: { note: 'please review' },
    });
    assert.equal(createSubmission.statusCode, 201, createSubmission.body);
    const submission = createSubmission.json();
    const submissionId = submission.submission_id as string;
    assert.equal(submission.status, 'submitted');

    const crossDepartmentSubmission = await app.inject({
      method: 'GET',
      url: `/api/v1/submissions/${submissionId}`,
      headers: auth(hr),
    });
    assert.equal(crossDepartmentSubmission.statusCode, 404);

    const businessDecision = await app.inject({
      method: 'POST',
      url: `/api/v1/submissions/${submissionId}/decisions`,
      headers: idempotent(finance, 'forbidden-decision', { 'if-match': submission.etag }),
      payload: { decision: 'approve' },
    });
    assert.equal(businessDecision.statusCode, 403);

    const approve = await app.inject({
      method: 'POST',
      url: `/api/v1/submissions/${submissionId}/decisions`,
      headers: { ...auth(steward), 'if-match': submission.etag },
      payload: { decision: 'approve', comment: 'looks good' },
    });
    assert.equal(approve.statusCode, 200, approve.body);
    assert.equal(approve.json().status, 'approved');
    const approvedEtag = approve.headers.etag as string;

    const createPlan = await app.inject({
      method: 'POST',
      url: '/api/v1/plans',
      headers: auth(steward),
      payload: { name: 'FY2026 Finance Plan', fiscal_year: 2026 },
    });
    assert.equal(createPlan.statusCode, 201, createPlan.body);
    const planId = createPlan.json().plan_id as string;

    const promote = await app.inject({
      method: 'POST',
      url: `/api/v1/submissions/${submissionId}/promotion`,
      headers: idempotent(steward, 'promotion-key', { 'if-match': approvedEtag }),
      payload: { plan_id: planId, effective_from: '2026-01-01' },
    });
    assert.equal(promote.statusCode, 202, promote.body);
    assert.equal(promote.json().status, 'succeeded');
    assert.ok(promote.json().plan_version_id);

    const planVersions = await app.inject({
      method: 'GET',
      url: `/api/v1/plans/${planId}/versions`,
      headers: auth(steward),
    });
    assert.equal(planVersions.statusCode, 200);
    assert.equal(planVersions.json().data.length, 1);

    const audit = await app.inject({
      method: 'GET',
      url: '/api/v1/audit-events',
      headers: auth(steward),
    });
    assert.equal(audit.statusCode, 200);
    assert.ok(audit.json().data.length > 0);

    // Rule-driven pre-submit validation: a new version without growth_pct must fail.
    const createRule = await app.inject({
      method: 'POST',
      url: '/api/v1/rules',
      headers: auth(steward),
      payload: { name: 'Require growth driver' },
    });
    assert.equal(createRule.statusCode, 201, createRule.body);
    const ruleId = createRule.json().rule_id as string;

    const createRuleVersion = await app.inject({
      method: 'POST',
      url: `/api/v1/rules/${ruleId}/versions`,
      headers: auth(steward),
      payload: {
        evaluation_point: 'pre_submit',
        priority: 10,
        effective_from: '2026-01-01',
        scopes: [{ scope_type: 'global' }],
        definition: {
          schema_version: '1.0',
          kind: 'validation',
          parameters: { required_driver_codes: ['growth_pct'] },
        },
      },
    });
    assert.equal(createRuleVersion.statusCode, 201, createRuleVersion.body);
    const ruleVersion = createRuleVersion.json();
    const ruleVersionId = ruleVersion.rule_version_id as string;

    const validateRule = await app.inject({
      method: 'POST',
      url: `/api/v1/rule-versions/${ruleVersionId}/validate`,
      headers: auth(steward),
    });
    assert.equal(validateRule.statusCode, 200, validateRule.body);
    assert.equal(validateRule.json().valid, true);

    const currentRuleVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/rule-versions/${ruleVersionId}`,
      headers: auth(steward),
    });
    const ruleVersionEtag = currentRuleVersion.headers.etag as string;

    const publishRule = await app.inject({
      method: 'POST',
      url: `/api/v1/rule-versions/${ruleVersionId}/publish`,
      headers: { ...auth(steward), 'if-match': ruleVersionEtag },
    });
    assert.equal(publishRule.statusCode, 200, publishRule.body);
    assert.equal(publishRule.json().status, 'active');

    const invalidCalculationPlan = await app.inject({
      method: 'POST',
      url: `/api/v1/scenarios/${scenarioId}/versions`,
      headers: auth(finance),
      payload: {
        model_version_id: modelVersionId,
        base: { base_type: 'actuals' },
        period_start: '2026-01-01',
        period_end: '2026-12-31',
        currency_code: 'USD',
        drivers: [],
        calculation_plan: {
          ...calculationPlan,
          stages: [
            {
              op: 'scan',
              source: 'gold.fact_financials',
              columns: ['budget_amount; DROP TABLE gold.fact_financials'],
            },
          ],
        },
      },
    });
    assert.equal(invalidCalculationPlan.statusCode, 422, invalidCalculationPlan.body);
    assert.ok(
      invalidCalculationPlan
        .json()
        .errors.some((issue: { code: string }) => issue.code === 'invalid_identifier')
    );

    const mismatchedCalculationPlan = await app.inject({
      method: 'POST',
      url: `/api/v1/scenarios/${scenarioId}/versions`,
      headers: auth(finance),
      payload: {
        model_version_id: modelVersionId,
        base: { base_type: 'actuals' },
        period_start: '2026-01-01',
        period_end: '2026-12-31',
        currency_code: 'USD',
        drivers: [],
        calculation_plan: {
          ...calculationPlan,
          pins: {
            ...calculationPlan.pins,
            model_version_id: '00000000-0000-0000-0000-000000000000',
          },
        },
      },
    });
    assert.equal(mismatchedCalculationPlan.statusCode, 422, mismatchedCalculationPlan.body);
    assert.ok(
      mismatchedCalculationPlan
        .json()
        .errors.some(
          (issue: { code: string }) => issue.code === 'calculation_plan_model_version_mismatch'
        )
    );

    const createSecondVersion = await app.inject({
      method: 'POST',
      url: `/api/v1/scenarios/${scenarioId}/versions`,
      headers: auth(finance),
      payload: {
        model_version_id: modelVersionId,
        base: { base_type: 'actuals' },
        period_start: '2026-01-01',
        period_end: '2026-12-31',
        currency_code: 'USD',
        drivers: [],
      },
    });
    assert.equal(createSecondVersion.statusCode, 201, createSecondVersion.body);
    const secondVersionId = createSecondVersion.json().scenario_version_id as string;

    const failedValidation = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${secondVersionId}/validate`,
      headers: auth(finance),
    });
    assert.equal(failedValidation.statusCode, 200);
    assert.equal(failedValidation.json().report.valid, false);
    assert.ok(failedValidation.json().report.issues.some((issue: { code: string }) => issue.code === 'require_growth_driver'));

    const calculationSource = {
      format: 'cpm-calculation-source/0',
      source: 'gold.fact_financials',
      columns: ['department_code', 'budget_amount', 'actual_amount'],
      prql: `from gold.fact_financials
filter actual_amount >= 0
derive adjusted_budget = budget_amount * (1 + growth_pct)
select {department_code, adjusted_budget}`,
      types: { adjusted_budget: 'decimal(18,2)' },
      grain: ['department_code'],
      pins: {
        model_version_id: modelVersionId,
        semantic_hash: 'sha256:test',
        rule_version_ids: [],
      },
      drivers: {
        growth_pct: { value: '0.05', type: 'decimal', applies_to: 'budget_amount' },
      },
      stages: [
        {
          op: 'write',
          format: 'parquet',
          summary: { budget_measure: 'adjusted_budget', currency_code: 'USD' },
        },
      ],
    };

    const compiledSource = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${secondVersionId}/algorithm/compile`,
      headers: auth(finance),
      payload: { calculation_source: calculationSource },
    });
    assert.equal(compiledSource.statusCode, 200, compiledSource.body);
    const compiledSourceBody = compiledSource.json();
    assert.equal(compiledSourceBody.calculation_plan.format, 'cpm-calculation-plan/0');
    assert.ok(compiledSourceBody.calculation_plan_hash);
    assert.ok(compiledSourceBody.calculation_source_hash);
    assert.equal(compiledSourceBody.calculation_authoring_version, 'prql-authoring/0+prqlc-0.12.1');
    assert.deepEqual(compiledSourceBody.calculation_plan.stages[0].columns, calculationSource.columns);

    const deniedCompile = await app.inject({
      method: 'POST',
      url: `/api/v1/scenario-versions/${secondVersionId}/algorithm/compile`,
      headers: auth(hr),
      payload: { calculation_source: calculationSource },
    });
    assert.equal(deniedCompile.statusCode, 404, deniedCompile.body);

    const secondVersion = await app.inject({
      method: 'GET',
      url: `/api/v1/scenario-versions/${secondVersionId}`,
      headers: auth(finance),
    });
    assert.equal(secondVersion.statusCode, 200, secondVersion.body);
    const secondVersionEtag = secondVersion.headers.etag as string;

    const bothAlgorithms = await app.inject({
      method: 'PATCH',
      url: `/api/v1/scenario-versions/${secondVersionId}`,
      headers: { ...auth(finance), 'if-match': secondVersionEtag },
      payload: {
        calculation_plan: calculationPlan,
        calculation_source: calculationSource,
      },
    });
    assert.equal(bothAlgorithms.statusCode, 422, bothAlgorithms.body);

    const savedSource = await app.inject({
      method: 'PATCH',
      url: `/api/v1/scenario-versions/${secondVersionId}`,
      headers: { ...auth(finance), 'if-match': secondVersionEtag },
      payload: { calculation_source: calculationSource },
    });
    assert.equal(savedSource.statusCode, 200, savedSource.body);
    const savedSourceBody = savedSource.json();
    assert.equal(savedSourceBody.calculation_source.format, 'cpm-calculation-source/0');
    assert.equal(savedSourceBody.calculation_source_hash, compiledSourceBody.calculation_source_hash);
    assert.equal(savedSourceBody.calculation_plan.format, 'cpm-calculation-plan/0');
    assert.equal(savedSourceBody.calculation_authoring_version, 'prql-authoring/0+prqlc-0.12.1');
  } finally {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
