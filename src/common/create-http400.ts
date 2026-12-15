import { z } from 'zod';

export const HTTP400_POLICY_VERSION = 2;

const transportIssue = z.enum([
  'redirected_response',
  'cached_response',
  'partial_response',
  'unverified_response',
]);
export type Http400TransportIssue = z.infer<typeof transportIssue>;

const schemaFields = {
  number: 'string',
  businessId: 'string',
  rejectCall: 'boolean',
  msgCall: 'string',
  groupsIgnore: 'boolean',
  alwaysOnline: 'boolean',
  readMessages: 'boolean',
  readStatus: 'boolean',
  syncFullHistory: 'boolean',
  proxyHost: 'string',
  proxyPort: 'string',
  proxyProtocol: 'string',
  webhookUrl: 'string',
  webhookByEvents: 'boolean',
  webhookBase64: 'boolean',
  webhookEvents: 'array',
} as const;

const diagnosticSchema = z
  .object({
    reason: z.enum([
      'invalid_parameter',
      'invalid_integration',
      'name_conflict',
      'configuration_rejected',
      'validation_error',
      'unknown',
    ]),
    field: z
      .enum([
        ...Object.keys(schemaFields),
        'instanceName',
        'integration',
        'proxy',
        'chatwoot',
      ])
      .optional(),
    signature: z.literal('evolution_237_schema_type').optional(),
    createIssue: transportIssue.optional(),
    shape: z.enum(['empty', 'native', 'validation', 'other']),
  })
  .strict();

export type Http400Diagnostic = z.infer<typeof diagnosticSchema>;

export const http400Schema = z
  .object({
    version: z.literal(1),
    policyVersion: z.union([z.literal(1), z.literal(HTTP400_POLICY_VERSION)]),
    mode: z.enum(['observe', 'release']),
    generation: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    target: z.string().regex(/^[a-f0-9]{64}$/),
    configurationRevision: z.number().int(),
    allocationRevision: z.number().int(),
    ...diagnosticSchema.partial().shape,
    observedAt: z.string().datetime().optional(),
    presence: z.enum(['absent', 'present', 'indeterminate']).optional(),
    checkedAt: z.string().datetime().optional(),
    seenBefore: z.boolean(),
    decision: z.enum(['keep_reserved', 'reconciled', 'released']).optional(),
    blocker: z
      .enum([
        ...transportIssue.options,
        'unknown_rejection',
        'partial_inventory',
        'identity_conflict',
        'pending_webhook',
        'relay_unconfirmed',
        'admin_inspection',
        'admin_resolution',
        'recovery_failed',
        'policy_changed',
        'destination_changed',
        'observe_only',
        'before_deadline',
        'local_conflict',
        'delivery_conflict',
        'snapshot_changed',
        'verification_interrupted',
        'awaiting_check',
      ])
      .optional(),
  })
  .strict();

export type Http400Evidence = z.infer<typeof http400Schema>;
export type Http400Blocker = NonNullable<Http400Evidence['blocker']>;

const message = z.string().min(1).max(256);
const envelope = z
  .object({
    status: z.literal(400),
    error: z.literal('Bad Request'),
    response: z
      .object({
        message: z.union([z.tuple([message]), z.tuple([z.tuple([message])])]),
      })
      .strict(),
  })
  .strict();

export function mismatchedType(field: string | undefined, request: unknown) {
  if (
    !field ||
    !Object.hasOwn(schemaFields, field) ||
    !request ||
    typeof request !== 'object' ||
    !Object.hasOwn(request, field)
  )
    return false;
  const expected = schemaFields[field as keyof typeof schemaFields];
  const value = (request as Record<string, unknown>)[field];
  return (
    value !== undefined &&
    (expected === 'array' ? !Array.isArray(value) : typeof value !== expected)
  );
}

export function diagnoseHttp400(
  body: unknown,
  request: unknown,
): Http400Diagnostic {
  try {
    if (body == null || body === '')
      return { shape: 'empty', reason: 'unknown' };
    const parsed = envelope.safeParse(body);
    if (!parsed.success) return { shape: 'other', reason: 'unknown' };
    const [value] = parsed.data.response.message;
    if (Array.isArray(value)) {
      const [issue] = value;
      for (const [field, type] of Object.entries(schemaFields)) {
        if (issue === field + ' is not of a type(s) ' + type) {
          return {
            shape: 'validation',
            reason: 'invalid_parameter',
            field,
            ...(mismatchedType(field, request)
              ? { signature: 'evolution_237_schema_type' as const }
              : {}),
          };
        }
      }
      return { shape: 'validation', reason: 'validation_error' };
    }
    if (value === 'Invalid integration')
      return {
        shape: 'native',
        reason: 'invalid_integration',
        field: 'integration',
      };
    if (value === 'Invalid proxy')
      return {
        shape: 'native',
        reason: 'configuration_rejected',
        field: 'proxy',
      };
    if (
      value === 'Chatwoot is not enabled' ||
      value === 'Invalid "url" property in chatwoot'
    )
      return {
        shape: 'native',
        reason: 'configuration_rejected',
        field: 'chatwoot',
      };
    if (value === 'number is required')
      return { shape: 'native', reason: 'invalid_parameter', field: 'number' };
    if (/^This name "[^"\r\n]+" is already in use\.$/.test(value))
      return {
        shape: 'native',
        reason: 'name_conflict',
        field: 'instanceName',
      };
    return { shape: 'native', reason: 'unknown' };
  } catch {
    return { shape: 'other', reason: 'unknown' };
  }
}
