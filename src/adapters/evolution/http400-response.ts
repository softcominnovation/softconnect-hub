import type { AxiosResponse } from 'axios';
import type { Http400TransportIssue } from '../../common/create-http400';

const directHeaders = new Set([
  'connection',
  'keep-alive',
  'date',
  'server',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'content-type',
  'content-language',
  'etag',
  'last-modified',
  'vary',
  'accept-ranges',
  'x-powered-by',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-expose-headers',
  'access-control-max-age',
  'content-security-policy',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'origin-agent-cluster',
  'referrer-policy',
  'strict-transport-security',
  'permissions-policy',
  'x-content-type-options',
  'x-dns-prefetch-control',
  'x-download-options',
  'x-frame-options',
  'x-permitted-cross-domain-policies',
  'x-xss-protection',
  'x-request-id',
  'x-correlation-id',
  'traceparent',
]);

function headerIssue(
  name: string,
  value: unknown,
): Http400TransportIssue | undefined {
  const lower = name.toLowerCase();
  if (directHeaders.has(lower)) return;
  if (
    lower === 'cache-control' &&
    typeof value === 'string' &&
    value
      .split(',')
      .every((item) =>
        /^(no-store|no-cache|private|must-revalidate|max-age=0)$/i.test(
          item.trim(),
        ),
      )
  )
    return;
  if (lower === 'pragma' && value === 'no-cache') return;
  if (lower === 'age' || lower.includes('cache') || lower === 'expires')
    return 'cached_response';
  if (
    /page|pagin|range|cursor|offset|limit|next|total|more|link|continuation/.test(
      lower,
    )
  )
    return 'partial_response';
  return 'unverified_response';
}

export function http400ResponseIssue(
  response: AxiosResponse,
  method: 'get' | 'post',
  url: string,
  redirected: boolean,
): Http400TransportIssue | undefined {
  try {
    if (redirected) return 'redirected_response';
    const request = response.request as
      | {
          method?: string;
          path?: string;
          res?: {
            complete?: boolean;
            responseUrl?: string;
            trailers?: Record<string, unknown>;
          };
        }
      | undefined;
    const expected = new URL(url);
    const received = request?.res;
    if (
      !request ||
      received?.complete !== true ||
      !received.responseUrl ||
      expected.search ||
      expected.hash ||
      expected.username ||
      expected.password
    )
      return 'unverified_response';
    if (
      request.method !== method.toUpperCase() ||
      request.path !== expected.pathname ||
      new URL(received.responseUrl).href !== expected.href
    )
      return 'redirected_response';
    if (Object.keys(received.trailers ?? {}).length)
      return 'unverified_response';
    const type: unknown = response.headers['content-type'];
    if (typeof type !== 'string' || !/^application\/json(?:\s*;|$)/i.test(type))
      return 'unverified_response';
    for (const [key, value] of Object.entries(response.headers)) {
      const issue = headerIssue(key, value);
      if (issue) return issue;
    }
  } catch {
    return 'unverified_response';
  }
}
