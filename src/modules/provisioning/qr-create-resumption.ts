import { BadGatewayException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  InstanceProvisioning,
  Prisma,
  QrCreateDelivery,
} from '@prisma/client';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { decryptAES256GCM, encryptAES256GCM } from '../../common/crypto.util';
import type {
  QrCreateChannel,
  QrRequestContext,
} from '../../common/qr-request-context';
import {
  eligibleHttp500,
  http500Enabled,
  markedHttp500,
} from './http500-release';
import { PrismaService } from '../../prisma/prisma.service';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import type {
  CreateInstanceDto,
  InstanceCreatedDto,
} from '../../providers/whatsapp-provider.interface';

export type CreateResult = InstanceCreatedDto & { hubId: string } & Record<
    string,
    unknown
  >;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(obj[key]))
      .join(',') +
    '}'
  );
}

export function qrRequestHash(dto: CreateInstanceDto, key: string) {
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update('create-qr-v1\n')
    .update(canonical(dto))
    .digest('hex');
}

type Candidate = Pick<
  InstanceProvisioning,
  | 'id'
  | 'productId'
  | 'vpsProviderId'
  | 'instanceName'
  | 'instanceId'
  | 'providerInstanceId'
  | 'state'
  | 'requestHash'
>;
type Snapshot = { result: CreateResult; providerRevision: number };

export class QrCreateResumption {
  constructor(
    private readonly db: PrismaService,
    private readonly adapters: AdapterResolverService,
    private readonly config: ConfigService,
  ) {}

  private get key() {
    return this.config.getOrThrow<string>('ENCRYPTION_KEY');
  }

  private report(event: string, row: Candidate, channel: QrCreateChannel) {
    channel.trace?.emit(
      event,
      { provisioningId: row.id },
      event.endsWith('ambiguous') || event === 'qr_create_abandoned'
        ? 'warn'
        : 'log',
    );
  }

  private failed(row: Candidate, channel: QrCreateChannel) {
    channel.trace?.emit(
      'qr_delivery_record_failed',
      { provisioningId: row.id },
      'error',
    );
  }

  observe(row: Candidate, channel: QrCreateChannel) {
    channel.onAbandon = () => {
      this.report('qr_create_abandoned', row, channel);
      const abandonedAt = new Date();
      channel.abandonWrite = this.db.qrCreateDelivery
        .updateMany({
          where: { provisioningId: row.id, state: 'pending' },
          data: { state: 'abandoned', abandonedAt },
        })
        .then(() => undefined)
        .catch(() => {
          this.failed(row, channel);
          return abandonedAt;
        });
    };
  }

  private async repairAbandonment(row: Candidate, channel: QrCreateChannel) {
    const abandonedAt = await channel.abandonWrite;
    if (
      !abandonedAt ||
      !channel.dispatched ||
      !channel.disconnected ||
      !row.instanceId ||
      !row.providerInstanceId ||
      !channel.closedBeforeWrite?.()
    )
      return;
    channel.trace?.emit('qr_abandon_repair_started');
    try {
      const { count } = await this.db.qrCreateDelivery.updateMany({
        where: {
          provisioningId: row.id,
          version: 1,
          state: 'pending',
          abandonedAt: null,
          deliveredAt: null,
          encryptedResult: { not: null },
          expiresAt: { gt: new Date() },
          provisioning: {
            state: 'committed',
            productId: row.productId,
            vpsProviderId: row.vpsProviderId,
            instanceId: row.instanceId,
            providerInstanceId: row.providerInstanceId,
            instanceName: row.instanceName,
          },
        },
        data: { state: 'abandoned', abandonedAt },
      });
      channel.trace?.emit(
        'qr_abandon_repair_finished',
        { count, decision: count ? 'restored' : 'unchanged' },
        count ? 'log' : 'warn',
      );
    } catch {
      channel.trace?.emit('qr_abandon_repair_failed', {}, 'error');
    }
  }

  async publish(
    tx: Prisma.TransactionClient,
    row: InstanceProvisioning,
    result: CreateResult,
    providerRevision: number,
    windowMs: number,
  ) {
    const snapshot = {
      result: { ...result, qrcode: undefined },
      providerRevision,
    };
    await tx.qrCreateDelivery.updateMany({
      where: {
        provisioningId: row.id,
        version: 1,
        state: { in: ['pending', 'abandoned'] },
        expiresAt: { gt: new Date() },
      },
      data: {
        encryptedResult: encryptAES256GCM(JSON.stringify(snapshot), this.key),
        expiresAt: new Date(Date.now() + windowMs),
      },
    });
  }

  private watch(
    row: Candidate,
    channel: QrCreateChannel,
    replay: boolean,
    encryptedResult?: string,
  ) {
    channel.watchWrite((sent) => {
      const state = sent ? 'delivered' : 'ambiguous';
      void this.db.qrCreateDelivery
        .updateMany({
          where: {
            provisioningId: row.id,
            state: 'writing',
            ...(encryptedResult ? { encryptedResult } : {}),
          },
          data: {
            state,
            deliveredAt: sent ? new Date() : null,
            ...(!sent || !replay ? { encryptedResult: null } : {}),
          },
        })
        .then(({ count }) => {
          if (count)
            this.report(
              'qr_create_' + (replay ? 'replay_' : '') + state,
              row,
              channel,
            );
        })
        .catch(() => this.failed(row, channel));
    });
  }

  async originalWrite(row: Candidate, channel: QrCreateChannel) {
    if (channel.disconnected) {
      this.report('qr_create_completed_after_disconnect', row, channel);
      await this.repairAbandonment(row, channel);
      return;
    }
    const { count } = await this.db.qrCreateDelivery.updateMany({
      where: { provisioningId: row.id, state: 'pending' },
      data: { state: 'writing' },
    });
    if (!count) return;
    if (channel.disconnected) {
      await this.db.qrCreateDelivery.updateMany({
        where: { provisioningId: row.id, state: 'writing' },
        data: { state: 'abandoned', abandonedAt: new Date() },
      });
      return;
    }
    channel.trace?.emit('qr_create_writing', { deliveryState: 'writing' });
    this.watch(row, channel, false);
  }

  private conflict(): never {
    throw new ConflictException(
      'Criação ainda em resolução para esta instância',
    );
  }

  async resume(
    productId: string,
    dto: CreateInstanceDto,
    execution: QrRequestContext,
  ): Promise<CreateResult | undefined> {
    const channel = execution.delivery;
    if (!channel || dto.qrcode !== true || !dto.instanceName) return;
    execution.assertActive();
    const started = performance.now();
    const hash = qrRequestHash(dto, this.key);
    const check500 = http500Enabled(this.config, productId);
    let admitted = false;
    let attemptId: string | undefined;
    const graceUntil = performance.now() + 250;
    let interval = 40;
    for (;;) {
      execution.assertActive();
      const row = await this.db.instanceProvisioning.findFirst({
        where: { productId, instanceName: dto.instanceName },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          productId: true,
          instanceName: true,
          instanceId: true,
          vpsProviderId: true,
          providerInstanceId: true,
          state: true,
          requestHash: true,
          qrDelivery: true,
          errorCode: true,
          outcomeEvidence: check500,
          product: { select: { isActive: true } },
        },
      });
      execution.assertActive();
      const delivery = row?.qrDelivery;
      // A completed HTTP 500 has no QR to await. Let admission check the same intent.
      if (row && check500 && eligibleHttp500(row)) return;
      if (
        row &&
        row.id === attemptId &&
        ['failed', 'released'].includes(row.state)
      )
        return;
      if (
        !row ||
        !row.product.isActive ||
        row.requestHash !== hash ||
        !delivery ||
        delivery.version !== 1 ||
        delivery.expiresAt.getTime() <= Date.now() ||
        (attemptId && attemptId !== row.id) ||
        !['creating', 'uncertain', 'committed'].includes(row.state)
      ) {
        if (row)
          channel.trace?.emit(
            'qr_resume_refused',
            {
              provisioningId: row.id,
              deliveryState: delivery?.state,
              reason: !row.product.isActive
                ? 'inactive'
                : row.requestHash !== hash
                  ? 'different_intent'
                  : !delivery || delivery.version !== 1
                    ? 'no_delivery'
                    : delivery.expiresAt.getTime() <= Date.now()
                      ? 'expired'
                      : attemptId && attemptId !== row.id
                        ? 'attempt_changed'
                        : 'ineligible_state',
            },
            'warn',
          );
        if (admitted) this.conflict();
        return;
      }
      attemptId = row.id;
      // A completed 500 cannot have delivered a successful QR. Reconciliation
      // must have committed the exact local and remote IDs before a replay.
      const recovered500 =
        check500 &&
        row.state === 'committed' &&
        !!row.instanceId &&
        !!row.providerInstanceId &&
        !!delivery.encryptedResult &&
        markedHttp500(row.outcomeEvidence);
      const pending500 =
        recovered500 &&
        delivery.state === 'pending' &&
        !delivery.deliveredAt &&
        !delivery.abandonedAt;
      if (delivery.state === 'pending' && !pending500) {
        const remainingGrace = graceUntil - performance.now();
        if (remainingGrace <= 0) {
          channel.trace?.emit(
            'qr_resume_refused',
            { provisioningId: row.id, reason: 'abandonment_not_observed' },
            'warn',
          );
          return;
        }
        interval = Math.min(interval, remainingGrace);
      } else if (
        pending500 ||
        (!!delivery.abandonedAt &&
          ['abandoned', 'refreshing'].includes(delivery.state)) ||
        (recovered500 && delivery.state === 'refreshing')
      ) {
        if (!admitted) {
          channel.trace?.bind(row);
          this.report('qr_create_joined', row, channel);
        }
        admitted = true;
        if (row.state !== 'committed') {
          const remaining =
            delivery.expiresAt.getTime() - delivery.windowMs - Date.now();
          if (remaining <= 0) {
            execution.abort('request_timeout');
            execution.assertActive();
          }
          interval = Math.min(interval, remaining);
        }
        if (
          row.state === 'committed' &&
          (delivery.state === 'abandoned' || pending500)
        ) {
          const result = await this.readCurrentQr(
            row,
            delivery,
            execution,
            channel,
          );
          if (result) {
            channel.trace?.emit('qr_resume_ready', {
              waitMs: Math.round(performance.now() - started),
              source: 'reader',
            });
            return result;
          }
        }
      } else if (
        admitted &&
        (delivery.abandonedAt || recovered500) &&
        delivery.state === 'delivered' &&
        delivery.encryptedResult
      ) {
        const { result, providerRevision } = this.decode(row, delivery);
        await this.checkSession(row, delivery, execution, providerRevision);
        if (!result.qrcode || delivery.expiresAt.getTime() <= Date.now())
          this.conflict();
        channel.trace?.emit('qr_resume_ready', {
          waitMs: Math.round(performance.now() - started),
          source: 'shared',
        });
        return result;
      } else if (!admitted || delivery.state !== 'writing') {
        channel.trace?.emit(
          'qr_resume_refused',
          {
            provisioningId: row.id,
            deliveryState: delivery.state,
            reason: 'delivery_state',
          },
          'warn',
        );
        if (admitted) this.conflict();
        return;
      }
      try {
        await delay(Math.min(interval, execution.remainingMs), undefined, {
          signal: execution.signal,
        });
      } catch (error) {
        execution.assertActive();
        throw error;
      }
      interval = Math.min(interval * 2, 300);
    }
  }

  private decode(row: Candidate, delivery: QrCreateDelivery): Snapshot {
    if (!delivery.encryptedResult || !row.instanceId || !row.providerInstanceId)
      this.conflict();
    const value = JSON.parse(
      decryptAES256GCM(delivery.encryptedResult, this.key),
    ) as Snapshot;
    if (
      value.result.hubId !== row.instanceId ||
      value.result.instanceId !== row.providerInstanceId ||
      value.result.instanceName !== row.instanceName
    )
      this.conflict();
    return value;
  }

  private async checkSession(
    row: Candidate,
    delivery: QrCreateDelivery,
    execution: QrRequestContext,
    providerRevision: number,
  ) {
    const instance = await this.db.instance.findFirst({
      where: {
        id: row.instanceId!,
        productId: row.productId,
        vpsProviderId: row.vpsProviderId,
        instanceName: row.instanceName,
        providerInstanceId: row.providerInstanceId,
        isActive: true,
        product: { isActive: true },
      },
      include: { vpsProvider: true },
    });
    const provider = instance?.vpsProvider;
    if (
      !instance ||
      !provider?.isActive ||
      provider.configurationRevision !== providerRevision ||
      provider.id !== row.vpsProviderId
    )
      this.conflict();
    execution.trace?.provider(provider.id, provider.label);
    execution.trace?.instance(instance.id, row.providerInstanceId);
    execution.providerId = provider.id;
    execution.instanceId = instance.id;
    execution.assertActive();
    const adapter = this.adapters.resolve(provider.adapterType);
    const ctx = {
      providerUrl: provider.providerUrl,
      providerApiKey: decryptAES256GCM(provider.providerApiKey, this.key),
      execution,
      strictInventory: true,
    };
    const remote = await adapter.fetchInstance(ctx, row.instanceName);
    execution.assertActive();
    if (
      remote.instanceName !== row.instanceName ||
      (remote.id ?? remote.instanceId) !== row.providerInstanceId ||
      !['connecting', 'close', 'closed', 'disconnected'].includes(
        remote.status,
      ) ||
      delivery.expiresAt.getTime() <= Date.now()
    ) {
      execution.trace?.emit(
        'qr_session_checked',
        {
          decision: 'refused',
          reason:
            delivery.expiresAt.getTime() <= Date.now()
              ? 'expired'
              : remote.instanceName !== row.instanceName ||
                  (remote.id ?? remote.instanceId) !== row.providerInstanceId
                ? 'identity_changed'
                : 'session_state',
        },
        'warn',
      );
      this.conflict();
    }
    execution.trace?.emit('qr_session_checked', { decision: 'accepted' });
    return { adapter, ctx };
  }

  private async readCurrentQr(
    row: Candidate,
    delivery: QrCreateDelivery,
    execution: QrRequestContext,
    channel: QrCreateChannel,
  ) {
    const snapshot = this.decode(row, delivery);
    const initialState = delivery.state;
    if (initialState !== 'pending' && initialState !== 'abandoned')
      this.conflict();
    const claimed = await this.db.qrCreateDelivery.updateMany({
      where: {
        provisioningId: row.id,
        version: 1,
        state: initialState,
        encryptedResult: delivery.encryptedResult,
        deliveredAt: null,
        expiresAt: { gt: new Date(), equals: delivery.expiresAt },
      },
      data: { state: 'refreshing' },
    });
    if (!claimed.count) return;
    channel.trace?.emit('qr_reader_claimed', {
      deliveryState: 'refreshing',
      source: initialState === 'pending' ? 'recovered_http500' : 'abandoned',
    });
    let writing = false;
    try {
      const { adapter, ctx } = await this.checkSession(
        row,
        delivery,
        execution,
        snapshot.providerRevision,
      );
      const qr = await adapter.connectInstance(ctx, row.instanceName);
      execution.assertActive();
      const base64 = typeof qr?.base64 === 'string' ? qr.base64 : undefined;
      const code = typeof qr?.code === 'string' ? qr.code : undefined;
      if (!base64 && !code)
        throw new BadGatewayException('QR indisponível para a instância');
      await this.checkSession(
        row,
        delivery,
        execution,
        snapshot.providerRevision,
      );
      const result = {
        ...snapshot.result,
        qrcode: { base64, code },
      };
      const expiresAt = new Date(
        Math.min(delivery.expiresAt.getTime(), Date.now() + 2000),
      );
      const encryptedResult = encryptAES256GCM(
        JSON.stringify({ ...snapshot, result }),
        this.key,
      );
      const provisioning = {
        state: 'committed',
        instanceId: row.instanceId,
        providerInstanceId: row.providerInstanceId,
        productId: row.productId,
        vpsProviderId: row.vpsProviderId,
      };
      const updated = await this.db.qrCreateDelivery.updateMany({
        where: {
          provisioningId: row.id,
          version: 1,
          state: 'refreshing',
          encryptedResult: delivery.encryptedResult,
          expiresAt: { gt: new Date(), equals: delivery.expiresAt },
          provisioning,
        },
        data: { state: 'writing', expiresAt, encryptedResult },
      });
      if (!updated.count) this.conflict();
      writing = true;
      if (
        execution.reason === 'client_disconnected' &&
        channel.closedBeforeWrite?.() &&
        !snapshot.result.qrcode
      ) {
        // No callback was armed and no response left the reader. Only undo our own write.
        try {
          const { count } = await this.db.qrCreateDelivery.updateMany({
            where: {
              provisioningId: row.id,
              version: 1,
              state: 'writing',
              encryptedResult,
              deliveredAt: null,
              abandonedAt: delivery.abandonedAt,
              expiresAt: { equals: expiresAt, gt: new Date() },
              provisioning,
            },
            data: {
              state: initialState,
              encryptedResult: delivery.encryptedResult,
              expiresAt: delivery.expiresAt,
            },
          });
          channel.trace?.emit(
            'qr_replay_interrupted_before_write',
            { count, decision: count ? 'restored' : 'unchanged' },
            'warn',
          );
        } catch {
          this.failed(row, channel);
        }
        execution.assertActive();
      }
      channel.trace?.emit('qr_create_replay_writing', {
        deliveryState: 'writing',
      });
      this.watch(row, channel, true, encryptedResult);
      execution.assertActive();
      return result;
    } finally {
      if (!writing)
        await this.db.qrCreateDelivery.updateMany({
          where: {
            provisioningId: row.id,
            state: 'refreshing',
            version: 1,
            encryptedResult: delivery.encryptedResult,
            expiresAt: { equals: delivery.expiresAt },
          },
          data: { state: initialState },
        });
    }
  }
}
