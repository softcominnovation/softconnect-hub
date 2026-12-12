import { Logger } from '@nestjs/common';
import { createHmac, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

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
      if (this.quiet && level === 'log') return;
      const values: Fields = { ...this.ids, ...data };
      if (this.createdAt instanceof Date)
        values.ageMs = Math.max(0, Date.now() - this.createdAt.getTime());
      const clean: Fields = {};
      for (const field of fields) {
        const value = safeValue(field, values[field] ?? this.ids[field]);
        if (value !== undefined) clean[field] = value;
      }
      logger[level](
        JSON.stringify({
          scope: 'instance_create',
          event,
          timestamp: new Date().toISOString(),
          level: level === 'log' ? 'INFO' : level.toUpperCase(),
          service: 'softconnect',
          replica,
          version: safeValue('code', process.env.npm_package_version),
          origin: this.origin,
          traceId: this.traceId,
          elapsedMs: Math.round(performance.now() - this.started),
          ...clean,
        }),
      );
    } catch {
      // Observability must never change the request, transaction or recovery.
    }
  }
}
