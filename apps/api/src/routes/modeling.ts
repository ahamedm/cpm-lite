import type { FastifyInstance } from 'fastify';
import type { ModelPreviewRequest, ModelSourceUploadRequest } from '../contracts.js';
import { listModelSources, importCsvModelSource } from '../services/model-sources.js';
import { requestContext, sendPayload, type RouteDeps } from './helpers.js';

export function registerModelingRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/v1/model-sources', async (request, reply) => {
    const sources = await listModelSources(deps.db, deps.analytics, request.user);
    return sendPayload(reply, {
      data: sources,
      page_info: { has_more: false, next_cursor: null },
    });
  });

  app.post(
    '/api/v1/model-sources',
    {
      bodyLimit: 6 * 1024 * 1024,
      config: { bodySchema: 'ModelSourceUploadRequest' },
    },
    async (request, reply) => {
      const source = await importCsvModelSource(
        deps.db,
        deps.analytics,
        deps.config,
        request.user,
        request.body as ModelSourceUploadRequest,
        requestContext(request)
      );
      return sendPayload(reply, source, {
        status: 201,
        location: `/api/v1/model-sources/${source.source_id}`,
      });
    }
  );

  app.post(
    '/api/v1/model-preview',
    { config: { bodySchema: 'ModelPreviewRequest' } },
    async (request, reply) => {
      const preview = await deps.analytics.preview(request.user, request.body as ModelPreviewRequest);
      return sendPayload(reply, preview);
    }
  );
}
