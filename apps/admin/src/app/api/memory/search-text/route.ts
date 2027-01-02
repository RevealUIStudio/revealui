/**
 * Text-based Vector Memory Search API
 *
 * POST /api/memory/search-text - Search memories using natural language text
 *
 * This endpoint generates embeddings from the query text and performs
 * vector similarity search against the memory database.
 */

import { getSession } from '@revealui/auth/server';
import { logger } from '@revealui/utils/logger';
import { type NextRequest, NextResponse } from 'next/server';
import {
  embeddingNotConfiguredResponse,
  resolveRequestEmbeddingClient,
} from '@/lib/ai/request-embedding';
import { resolveMemoryReadScope } from '@/lib/memory/memory-read-scope';
import { checkAIMemoryFeatureGate } from '@/lib/middleware/ai-feature-gate';
import { createErrorResponse, createValidationErrorResponse } from '@/lib/utils/error-response';
import { extractRequestContext } from '@/lib/utils/request-context';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface SearchTextBody {
  query?: unknown;
  options?: {
    userId?: string;
    siteId?: string;
    agentId?: string;
    type?: string;
    limit?: number;
    threshold?: number;
  };
}

/**
 * POST /api/memory/search-text
 * Search for similar memories using natural language text.
 *
 * Request body:
 * {
 *   query: string (the search text),
 *   options?: {
 *     siteId?: string,
 *     agentId?: string,
 *     type?: string,
 *     limit?: number,
 *     threshold?: number (0-1, default 0.5)
 *   }
 * }
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const authSession = await getSession(request.headers, extractRequestContext(request));
    if (!authSession) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const aiGate = await checkAIMemoryFeatureGate(authSession.user.id);
    if (aiGate) return aiGate;

    let body: SearchTextBody;
    try {
      body = (await request.json()) as SearchTextBody;
    } catch (jsonError) {
      return createValidationErrorResponse('Invalid JSON in request body', 'body', null, {
        parseError: jsonError instanceof Error ? jsonError.message : 'Malformed JSON',
      });
    }

    if (!body || typeof body !== 'object') {
      return createValidationErrorResponse('Request body must be an object', 'body', body);
    }

    const { query, options = {} } = body;

    // Validate query
    if (typeof query !== 'string') {
      return createValidationErrorResponse('query must be a string', 'query', query);
    }

    if (query.trim().length === 0) {
      return createValidationErrorResponse('query cannot be empty', 'query', query);
    }

    if (query.length > 8000) {
      return createValidationErrorResponse(
        'query is too long (max 8000 characters)',
        'query',
        query.length,
        { maxLength: 8000, actualLength: query.length },
      );
    }

    // Dynamic import  -  @revealui/ai is an optional Pro dependency
    const embeddingsMod = await import('@revealui/ai/embeddings').catch(() => null);
    const vectorMod = await import('@revealui/ai/memory/vector').catch(() => null);
    if (!(embeddingsMod && vectorMod)) {
      return NextResponse.json(
        { error: 'AI features require @revealui/ai (Pro)' },
        { status: 503 },
      );
    }

    // Customer key on hosted, deployment env on forge. Never an env model key on hosted.
    let embeddingClient: Awaited<ReturnType<typeof resolveRequestEmbeddingClient>>;
    try {
      const siteId = typeof options.siteId === 'string' ? options.siteId : undefined;
      embeddingClient = await resolveRequestEmbeddingClient(authSession.user.id, siteId);
    } catch (err) {
      const notConfigured = embeddingNotConfiguredResponse(err);
      if (notConfigured) return notConfigured;
      throw err;
    }
    if (!embeddingClient) {
      return NextResponse.json(
        { error: 'AI features require @revealui/ai (Pro)' },
        { status: 503 },
      );
    }

    const embedding = await embeddingsMod.generateEmbedding(query, { client: embeddingClient });

    const service = new vectorMod.VectorMemoryService();
    const memoryScope = await resolveMemoryReadScope({
      userId: authSession.user.id,
      user: authSession.user,
      requestedSiteId: options.siteId,
    });
    if (!memoryScope) {
      return NextResponse.json({
        success: true,
        results: [],
        count: 0,
        query: query.substring(0, 100),
      });
    }
    // Keep the per-user filter for non-admins (owner decision, Dec 11).
    const isAdmin = authSession.user.role === 'admin';
    const safeOptions = {
      siteIds: memoryScope.siteIds,
      ...(isAdmin
        ? typeof options.userId === 'string'
          ? { userId: options.userId }
          : {}
        : { userId: authSession.user.id }),
      agentId: options.agentId,
      type: options.type,
      limit: options.limit ?? 10,
      threshold: options.threshold ?? 0.5,
    };
    const results = await service.searchSimilar(embedding.vector, safeOptions);

    return NextResponse.json({
      success: true,
      results,
      count: results.length,
      query: query.substring(0, 100), // Return truncated query for debugging
    });
  } catch (error) {
    const notConfigured = embeddingNotConfiguredResponse(error);
    if (notConfigured) return notConfigured;
    logger.error('Error in text-based memory search', error instanceof Error ? error : undefined);
    return createErrorResponse(error, {
      endpoint: '/api/memory/search-text',
      operation: 'memory_search_text',
    });
  }
}
