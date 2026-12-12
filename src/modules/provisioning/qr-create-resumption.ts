import { BadGatewayException, ConflictException, Logger } from '@nestjs/common';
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
  private readonly logger = new Logger(QrCreateResumption.name);

  constructor(
    private readonly db: PrismaService,
    private readonly adapters: AdapterResolverService,
    private readonly config: ConfigService,
  ) {}

  private get key() {
    return this.config.getOrThrow<string>('ENCRYPTION_KEY');
  }

  private report(event: string, row: Candidate, channel: QrCreateChannel) {
    this.logger.log(
      JSON.stringify({
        event,
        requestId: channel.requestId,
        provisioningId: row.id,
        productId: row.productId,
        providerId: row.vpsProviderId,
      }),
    );
  }

  private failed(id: string) {
    this.logger.error('event=qr_delivery_record_failed provisioningId=' + id);
  }

  observe(row: Candidate, channel: QrCreateChannel) {
    channel.onAbandon = () => {
      this.report('qr_create_abandoned', row, channel);
      void this.db.qrCreateDelivery
        .updateMany({
          where: { provisioningId: row.id, state: 'pending' },
          data: { state: 'abandoned', abandonedAt: new Date() },
        })
        .catch(() => this.failed(row.id));
    };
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

  private watch(row: Candidate, channel: QrCreateChannel, replay: boolean) {
    channel.watchWrite((sent) => {
      const state = sent ? 'delivered' : 'ambiguous';
      void this.db.qrCreateDelivery
        .updateMany({
          where: { provisioningId: row.id, state: 'writing' },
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
        .catch(() => this.failed(row.id));
    });
  }

  async originalWrite(row: Candidate, channel: QrCreateChannel) {
    if (channel.disconnected) {
      this.report('qr_create_completed_after_disconnect', row, channel);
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
    const hash = qrRequestHash(dto, this.key);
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
          product: { select: { isActive: true } },
        },
      });
      execution.assertActive();
      const delivery = row?.qrDelivery;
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
        if (admitted) this.conflict();
        return;
      }
      attemptId = row.id;
      if (delivery.state === 'pending') {
        const remainingGrace = graceUntil - performance.now();
        if (remainingGrace <= 0) return;
        interval = Math.min(interval, remainingGrace);
      } else if (
        delivery.abandonedAt &&
        ['abandoned', 'refreshing'].includes(delivery.state)
      ) {
        if (!admitted) this.report('qr_create_joined', row, channel);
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
        if (row.state === 'committed' && delivery.state === 'abandoned') {
          const result = await this.readCurrentQr(
            row,
            delivery,
            execution,
            channel,
          );
          if (result) return result;
        }
      } else if (
        admitted &&
        delivery.abandonedAt &&
        delivery.state === 'delivered' &&
        delivery.encryptedResult
      ) {
        const { result, providerRevision } = this.decode(row, delivery);
        await this.checkSession(row, delivery, execution, providerRevision);
        if (!result.qrcode || delivery.expiresAt.getTime() <= Date.now())
          this.conflict();
        return result;
      } else if (!admitted || delivery.state !== 'writing') {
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
    )
      this.conflict();
    return { adapter, ctx };
  }

  private async readCurrentQr(
    row: Candidate,
    delivery: QrCreateDelivery,
    execution: QrRequestContext,
    channel: QrCreateChannel,
  ) {
    const snapshot = this.decode(row, delivery);
    const claimed = await this.db.qrCreateDelivery.updateMany({
      where: {
        provisioningId: row.id,
        state: 'abandoned',
        expiresAt: { gt: new Date() },
      },
      data: { state: 'refreshing' },
    });
    if (!claimed.count) return;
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
      const updated = await this.db.qrCreateDelivery.updateMany({
        where: {
          provisioningId: row.id,
          state: 'refreshing',
          expiresAt: { gt: new Date() },
          provisioning: { state: 'committed', instanceId: row.instanceId },
        },
        data: {
          state: 'writing',
          expiresAt: new Date(
            Math.min(delivery.expiresAt.getTime(), Date.now() + 2000),
          ),
          encryptedResult: encryptAES256GCM(
            JSON.stringify({ ...snapshot, result }),
            this.key,
          ),
        },
      });
      if (!updated.count) this.conflict();
      writing = true;
      this.watch(row, channel, true);
      execution.assertActive();
      return result;
    } finally {
      if (!writing)
        await this.db.qrCreateDelivery.updateMany({
          where: { provisioningId: row.id, state: 'refreshing' },
          data: { state: 'abandoned' },
        });
    }
  }
}
