import { Logger } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { writeConsoleEvent } from './console-event';

type Level = 'log' | 'warn' | 'error';
type Identity = {
  productId: string;
  id: string;
  instanceName: string;
  vpsProviderId: string;
  instanceId?: string | null;
  providerInstanceId?: string | null;
  createdAt?: Date;
};

// No payload, header, exception, arbitrary metadata or free-form reason here.
const fields = [
  'requestId',
  'productId',
  'providerId',
  'provisioningId',
  'instanceId',
  'providerInstanceId',
  'instanceRef',
  'operation',
  'stage',
  'reason',
  'code',
  'result',
  'source',
  'action',
  'decision',
  'recoveryCode',
  'remotePresence',
  'fromState',
  'toState',
  'deliveryState',
  'revision',
  'eligible',
  'allocationMode',
  'durationMs',
  'ageMs',
  'timeoutMs',
  'waitMs',
  'reads',
  'statusCode',
  'upstreamStatusCode',
  'responseType',
  'clientDisconnected',
  'dispatched',
  'profile',
  'providerTimeoutMs',
  'lastOperation',
  'callTimeoutMs',
  'calls',
  'count',
  'nextCheckAt',
  'attempt',
  'productName',
  'providerLabel',
  'route',
] as const;
type Fields = Partial<
  Record<(typeof fields)[number], string | number | boolean | null>
>;
const logger = new Logger('InstanceCreate');
const replica = hostname().slice(0, 80);
const outcomes = new Set([
  'qr_request_finished',
  'instance_request_finished',
  'qr_create_joined',
  'qr_create_replay_delivered',
  'qr_abandon_repair_finished',
  'instance_cleanup_finished',
  'instance_provisioning_state',
  'instance_reconciled',
  'instance_delete_confirmed',
  'provisioning_inspected',
  'provisioning_resolution',
]);

const summaryFields = [
  'statusCode',
  'durationMs',
  'productName',
  'providerLabel',
  'provisioningId',
] as const;

function safeValue(field: (typeof fields)[number], value: unknown) {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return;
  if (field === 'route')
    return /^\/[\w/-]{1,96}$/.test(value) ? value : undefined;
  if (field === 'productName' || field === 'providerLabel')
    return /^[\p{L}\d ._-]{1,64}$/u.test(value) && !/\d{8,}/.test(value)
      ? value
      : undefined;
  if (
    field === 'providerInstanceId' &&
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
  )
    return;
  return /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) ? value : undefined;
}

export class CreateTrace {
  private readonly traceId = randomUUID();
  private readonly started = performance.now();
  private readonly ids: Fields;
  private createdAt?: Date;
  quiet = false;

  constructor(
    private readonly origin:
      | 'client'
      | 'recovery'
      | 'admin'
      | 'delete'
      | 'purge',
    ids: Fields = {},
  ) {
    this.ids = { ...ids };
  }

  identify(productId: string, name: string, key: string) {
    this.ids.productId = productId;
    if (typeof name !== 'string' || !key) return;
    this.ids.instanceRef = createHmac('sha256', Buffer.from(key, 'hex'))
      .update('instance-log-v1\n')
      .update(JSON.stringify([productId, name]))
      .digest('hex')
      .slice(0, 32);
  }

  provider(id: string, label?: string) {
    this.ids.providerId = id;
    this.ids.providerLabel = label;
  }

  product(name: string) {
    this.ids.productName = name;
  }

  bind(row: Identity) {
    this.ids.provisioningId = row.id;
    this.ids.productId = row.productId;
    if (this.ids.providerId !== row.vpsProviderId)
      this.provider(row.vpsProviderId);
    this.ids.instanceId = row.instanceId;
    this.ids.providerInstanceId = row.providerInstanceId;
    this.createdAt = row.createdAt;
  }

  endAttempt() {
    delete this.ids.provisioningId;
    delete this.ids.instanceId;
    delete this.ids.providerInstanceId;
    delete this.ids.providerId;
    delete this.ids.providerLabel;
    this.createdAt = undefined;
  }

  instance(id: string, remoteId?: string | null) {
    this.ids.instanceId = id;
    this.ids.providerInstanceId = remoteId;
  }

  emit(event: string, data: Fields = {}, level: Level = 'log') {
    try {
      if (level === 'log') {
        if (this.quiet) return;
        const late =
          (event === 'instance_committed' &&
            (data.clientDisconnected || data.reason === 'deadline')) ||
          (event === 'provider_call_finished' && data.clientDisconnected);
        if (!late && !outcomes.has(event)) return;
      }
      const summary =
        level === 'log' &&
        (event === 'qr_request_finished' ||
          event === 'instance_request_finished');
      const clean: Fields = {};
      for (const field of summary ? summaryFields : fields) {
        const value = safeValue(field, data[field] ?? this.ids[field]);
        if (value !== undefined) clean[field] = value;
      }
      if (summary) {
        if (!clean.productName)
          clean.productId = safeValue(
            'productId',
            data.productId ?? this.ids.productId,
          );
        if (!clean.providerLabel)
          clean.providerId = safeValue(
            'providerId',
            data.providerId ?? this.ids.providerId,
          );
      } else if (this.createdAt instanceof Date) {
        clean.ageMs = Math.max(0, Date.now() - this.createdAt.getTime());
      }
      writeConsoleEvent(logger, level, {
        scope: 'instance_create',
        event,
        ...clean,
        traceId: this.traceId,
        ...(!summary && {
          origin: this.origin,
          replica,
          elapsedMs: Math.round(performance.now() - this.started),
        }),
      });
    } catch {
      // Observability must never change the request, transaction or recovery.
    }
  }
}
