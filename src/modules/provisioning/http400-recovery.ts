import { ConflictException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { InstanceProvisioning, Prisma, VpsProvider } from '@prisma/client';
import type {
  Http400Blocker,
  Http400Evidence,
  Http400TransportIssue,
} from '../../common/create-http400';
import {
  HTTP400_POLICY_VERSION,
  mismatchedType,
} from '../../common/create-http400';
import { readEvidence } from '../../common/create-outcome';
import { hashSHA256 } from '../../common/crypto.util';
import type { QrRequestContext } from '../../common/qr-request-context';
import type { PrismaService } from '../../prisma/prisma.service';
import type { CreateInstanceDto } from '../../providers/whatsapp-provider.interface';
import {
  advanceOccupancy,
  assertNoLocalConflict,
  lockProduct,
  lockProvider,
} from './evolution-locks';

function policy(config: ConfigService, productId: string) {
  const includes = (key: string) => {
    const ids = config.get<string>(key, '');
    return (
      typeof ids === 'string' &&
      ids.split(',').some((id) => id.trim() === productId)
    );
  };
  if (!includes('QR_CREATE_RESUME_PRODUCT_IDS')) return;
  if (includes('QR_CREATE_OBSERVE_400_PRODUCT_IDS')) return 'observe';
  if (includes('QR_CREATE_RELEASE_400_PRODUCT_IDS')) return 'release';
}

function generation(config: ConfigService) {
  const value = config.get<string>('QR_CREATE_400_GENERATION', '');
  return typeof value === 'string' &&
    /^2\.3\.7:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
    ? hashSHA256(value)
    : null;
}

function target(row: InstanceProvisioning, provider: VpsProvider) {
  return hashSHA256(
    JSON.stringify([
      row.id,
      row.productId,
      row.instanceName,
      row.requestHash,
      row.encryptedRequest,
      provider.id,
      provider.configurationRevision,
      provider.providerUrl,
      provider.providerApiKey,
      provider.adapterType,
    ]),
  );
}

export function markHttp400(
  config: ConfigService,
  row: InstanceProvisioning,
  provider: VpsProvider,
  allocationRevision: number,
): Http400Evidence | undefined {
  const mode = policy(config, row.productId);
  if (!mode || provider.adapterType !== 'evolution') return;
  return {
    version: 1,
    policyVersion: HTTP400_POLICY_VERSION,
    mode,
    generation: generation(config),
    configurationRevision: provider.configurationRevision,
    allocationRevision,
    target: target(row, provider),
    seenBefore: false,
  };
}

function record(data: unknown): Record<string, unknown> {
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

const permanentVeto = new Set<Http400Blocker>([
  'admin_inspection',
  'admin_resolution',
  'policy_changed',
  'verification_interrupted',
  'pending_webhook',
  'identity_conflict',
  'destination_changed',
  'delivery_conflict',
  'local_conflict',
  'relay_unconfirmed',
]);

export function mergeHttp400Check(
  saved: Http400Evidence,
  check: Http400Evidence,
): Http400Evidence {
  const blocker =
    saved.blocker && permanentVeto.has(saved.blocker)
      ? saved.blocker
      : check.blocker;
  const latest =
    saved.checkedAt && (!check.checkedAt || saved.checkedAt > check.checkedAt)
      ? saved
      : check;
  return {
    ...saved,
    presence: latest.presence,
    checkedAt: latest.checkedAt,
    decision: check.decision,
    seenBefore: saved.seenBefore || check.seenBefore,
    blocker,
    generation:
      saved.generation === check.generation &&
      !(blocker && permanentVeto.has(blocker))
        ? saved.generation
        : null,
  };
}

export function canBlockHttp400(row: InstanceProvisioning) {
  const { http400, create } = readEvidence(row.outcomeEvidence);
  return !!(
    !row.instanceId &&
    !row.providerInstanceId &&
    http400?.mode === 'release' &&
    http400.generation &&
    (create?.code === 'dispatch_started' ||
      (create?.status === 400 && http400.signature))
  );
}

export async function blockHttp400(
  tx: Prisma.TransactionClient,
  row: InstanceProvisioning,
  reason: 'pending_webhook' | 'admin_inspection',
  early?: Http400Evidence,
) {
  const evidence = readEvidence(row.outcomeEvidence);
  const marker = early ?? evidence.http400;
  if (!marker || marker.mode !== 'release' || !marker.generation) return;
  evidence.http400 = { ...marker, generation: null, blocker: reason };
  await tx.instanceProvisioning.update({
    where: { id: row.id, revision: row.revision, state: row.state },
    data: { outcomeEvidence: evidence, updatedAt: row.updatedAt },
  });
}

export async function protectHttp400Webhook(
  db: PrismaService,
  config: ConfigService,
  candidates: InstanceProvisioning[],
) {
  const targets = candidates.filter(
    (row) =>
      canBlockHttp400(row) ||
      (row.state === 'reserved' && policy(config, row.productId) === 'release'),
  );
  if (!targets.length) return true;
  return db.$transaction(async (tx) => {
    let current = true;
    for (const candidate of targets.sort((a, b) =>
      a.vpsProviderId.localeCompare(b.vpsProviderId),
    )) {
      const provider = await lockProvider(tx, candidate.vpsProviderId);
      const row = await tx.instanceProvisioning.findUnique({
        where: { id: candidate.id },
      });
      if (
        !row ||
        row.vpsProviderId !== provider.id ||
        row.instanceName !== candidate.instanceName ||
        row.productId !== candidate.productId ||
        row.state === 'released' ||
        row.state === 'failed'
      ) {
        current = false;
        continue;
      }
      if (row.state === 'reserved') {
        const qr = await tx.qrCreateDelivery.findUnique({
          where: { provisioningId: row.id },
          select: {
            provisioning: {
              select: { product: { select: { allocationRevision: true } } },
            },
          },
        });
        if (qr)
          await blockHttp400(
            tx,
            row,
            'pending_webhook',
            markHttp400(
              config,
              row,
              provider,
              qr.provisioning.product.allocationRevision,
            ),
          );
      } else if (canBlockHttp400(row))
        await blockHttp400(tx, row, 'pending_webhook');
    }
    return current;
  });
}

export class Http400Recovery {
  private readonly startedAt = Date.now();
  private complete = false;
  private present = false;
  private ambiguous = false;
  private checkedAt?: string;
  private blocked?: Http400Blocker;
  private inventoryIssue?: Http400TransportIssue;

  constructor(
    private readonly ticket: InstanceProvisioning,
    private readonly marker: Http400Evidence,
    private readonly config: ConfigService,
  ) {}

  inspect(data: unknown, complete: boolean, issue?: Http400TransportIssue) {
    this.checkedAt = new Date().toISOString();
    this.inventoryIssue = issue;
    this.complete = complete && !issue && Array.isArray(data);
    if (!Array.isArray(data)) return;
    for (const item of data) {
      const entry = record(item);
      const nested = record(entry.instance);
      const names = [
        entry.instanceName,
        entry.name,
        nested.instanceName,
        nested.name,
      ].filter((v) => v !== undefined);
      const ids = [
        entry.id,
        entry.instanceId,
        nested.instanceId,
        nested.id,
        record(entry.Setting).instanceId,
      ].filter((v) => v !== undefined);
      if (names.includes(this.ticket.instanceName)) this.present = true;
      for (const list of [names, ids]) {
        if (
          new Set(list).size !== 1 ||
          typeof list[0] !== 'string' ||
          !list[0].trim() ||
          list[0].trim() !== list[0]
        )
          this.ambiguous = true;
      }
    }
  }

  result(failed = false): Http400Evidence {
    const seenBefore = this.present || this.marker.seenBefore;
    const previous = this.marker.blocker;
    let blocker = this.blocked;
    if (previous && permanentVeto.has(previous)) blocker = previous;
    else if (this.ambiguous || seenBefore) blocker = 'identity_conflict';
    else if (this.marker.createIssue) blocker = this.marker.createIssue;
    else if (failed) blocker = 'recovery_failed';
    else if (!this.complete)
      blocker =
        this.inventoryIssue && this.inventoryIssue !== 'partial_response'
          ? this.inventoryIssue
          : 'partial_inventory';
    else blocker ??= 'unknown_rejection';
    return {
      ...this.marker,
      decision: 'keep_reserved',
      generation: permanentVeto.has(blocker) ? null : this.marker.generation,
      checkedAt: this.checkedAt ?? new Date().toISOString(),
      seenBefore,
      presence: this.present
        ? 'present'
        : failed || !this.complete || this.ambiguous
          ? 'indeterminate'
          : 'absent',
      blocker,
    };
  }

  private refusal(
    row: InstanceProvisioning,
    provider: VpsProvider,
    request: CreateInstanceDto,
  ): Http400Blocker | undefined {
    const evidence = readEvidence(row.outcomeEvidence);
    const mark = evidence.http400;
    if (
      !mark ||
      mark.decision !== 'keep_reserved' ||
      mark.observedAt !== evidence.create?.observedAt ||
      !row.leaseOwner ||
      row.leaseOwner !== this.ticket.leaseOwner ||
      row.revision !== this.ticket.revision ||
      row.state !== 'uncertain' ||
      row.errorCode !== 'upstream_unclassified' ||
      row.instanceId ||
      row.providerInstanceId ||
      !row.encryptedRequest ||
      row.encryptedRequest !== this.ticket.encryptedRequest ||
      row.linkProductId !== row.productId ||
      row.linkVpsProviderId !== provider.id ||
      evidence.deletion ||
      evidence.resolution ||
      evidence.create?.remoteId ||
      evidence.create?.status !== 400 ||
      evidence.create.result !== 'unknown' ||
      evidence.create.code !== 'upstream_unclassified' ||
      request.qrcode !== true ||
      request.instanceName !== row.instanceName
    )
      return 'local_conflict';
    if (mark.blocker && permanentVeto.has(mark.blocker)) return mark.blocker;
    if (mark.policyVersion !== HTTP400_POLICY_VERSION) return 'policy_changed';
    if (mark.createIssue) return mark.createIssue;
    if (
      !provider.isActive ||
      provider.adapterType !== 'evolution' ||
      provider.id !== row.vpsProviderId ||
      mark.target !== target(row, provider) ||
      mark.configurationRevision !== provider.configurationRevision
    )
      return 'destination_changed';
    if (
      this.present ||
      this.ambiguous ||
      mark.seenBefore ||
      evidence.recovery?.code === 'remote_identity_insufficient'
    )
      return 'identity_conflict';
    if (!this.complete) return 'partial_inventory';
    if (
      mark.signature !== 'evolution_237_schema_type' ||
      mark.reason !== 'invalid_parameter' ||
      mark.shape !== 'validation' ||
      !mismatchedType(mark.field, request)
    )
      return 'unknown_rejection';
    if (mark.mode === 'observe') return 'observe_only';
    if (
      !mark.generation ||
      policy(this.config, row.productId) !== 'release' ||
      mark.generation !== generation(this.config)
    )
      return 'policy_changed';
    if (
      !this.checkedAt ||
      !(Date.parse(evidence.create.deadlineAt) <= this.startedAt)
    )
      return 'before_deadline';
  }

  async tryRelease(
    db: PrismaService,
    provider: VpsProvider,
    request: CreateInstanceDto,
    execution: QrRequestContext,
  ) {
    this.blocked = this.refusal(this.ticket, provider, request);
    if (this.blocked) return false;
    const ticket = this.ticket;
    const blocker = await db.$transaction(
      async (tx): Promise<Http400Blocker | undefined> => {
        const product = await lockProduct(tx, ticket.productId);
        const current = await lockProvider(tx, ticket.vpsProviderId);
        const row = await tx.instanceProvisioning.findUniqueOrThrow({
          where: { id: ticket.id },
        });
        const refusal = this.refusal(row, current, request);
        if (refusal) return refusal;
        if (
          !product.isActive ||
          product.id !== row.productId ||
          product.adapterType !== current.adapterType ||
          product.allocationRevision !== this.marker.allocationRevision ||
          (product.allocationMode !== 'capacity' &&
            product.vpsProviderId !== current.id) ||
          current.occupancyRevision !== provider.occupancyRevision ||
          current.inventoryRevision !== provider.inventoryRevision
        )
          return 'snapshot_changed';
        try {
          await assertNoLocalConflict(tx, row);
        } catch (error) {
          if (error instanceof ConflictException) return 'local_conflict';
          throw error;
        }
        if (
          await tx.evolutionInventoryEntry.findFirst({
            where: {
              vpsProviderId: current.id,
              instanceName: row.instanceName,
            },
          })
        )
          return 'local_conflict';
        if (
          await tx.pendingRelayEvent.findFirst({
            where: {
              AND: [
                {
                  OR: [{ vpsProviderId: current.id }, { vpsProviderId: null }],
                },
              ],
              OR: [
                {
                  originEvidence: { path: ['provisioningId'], equals: row.id },
                },
                {
                  instanceName: row.instanceName,
                  state: { in: ['waiting', 'pending', 'retained'] },
                },
              ],
            },
            select: { id: true },
          })
        )
          return 'pending_webhook';
        if (product.hubRelay) return 'relay_unconfirmed';
        const delivery = await tx.qrCreateDelivery.findUnique({
          where: { provisioningId: row.id },
        });
        if (
          delivery &&
          (delivery.version !== 1 ||
            !['pending', 'abandoned'].includes(delivery.state) ||
            delivery.deliveredAt ||
            delivery.encryptedResult)
        )
          return 'delivery_conflict';
        execution.assertActive();
        if (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= Date.now())
          return 'snapshot_changed';
        if (delivery) {
          const removed = await tx.qrCreateDelivery.deleteMany({
            where: {
              provisioningId: row.id,
              version: 1,
              state: { in: ['pending', 'abandoned'] },
              deliveredAt: null,
              encryptedResult: null,
            },
          });
          if (removed.count !== 1) throw new ConflictException();
        }
        execution.assertActive();
        if (
          this.refusal(row, current, request) ||
          row.leaseExpiresAt.getTime() <= Date.now()
        )
          throw new ConflictException();
        const evidence = readEvidence(row.outcomeEvidence);
        await tx.instanceProvisioning.update({
          where: {
            id: row.id,
            revision: row.revision,
            leaseOwner: row.leaseOwner,
            state: 'uncertain',
          },
          data: {
            state: 'released',
            leaseOwner: null,
            leaseExpiresAt: null,
            linkProductId: null,
            linkVpsProviderId: null,
            encryptedRequest: null,
            revision: { increment: 1 },
            outcomeEvidence: {
              ...evidence,
              http400: {
                ...this.marker,
                checkedAt: this.checkedAt,
                presence: 'absent',
                decision: 'released',
                blocker: undefined,
              },
              recovery: {
                code: 'remote_absence_confirmed',
                observedAt: new Date().toISOString(),
              },
            },
          },
        });
        await advanceOccupancy(tx, current.id);
      },
    );
    this.blocked = blocker;
    if (blocker) return false;
    execution.trace?.emit(
      'http400_rejection_released',
      {
        decision: 'release',
        fromState: 'uncertain',
        toState: 'released',
        remotePresence: 'absent',
        upstreamStatusCode: 400,
        reason: this.marker.reason,
      },
      'warn',
    );
    return true;
  }
}
