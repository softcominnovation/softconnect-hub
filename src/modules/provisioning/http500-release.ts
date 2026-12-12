import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { InstanceProvisioning, Prisma, VpsProvider } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readEvidence } from '../../common/create-outcome';
import { hashSHA256 } from '../../common/crypto.util';
import type { QrRequestContext } from '../../common/qr-request-context';
import type { PrismaService } from '../../prisma/prisma.service';
import type { InstanceDto } from '../../providers/whatsapp-provider.interface';
import {
  advanceOccupancy,
  assertNoLocalConflict,
  lockProduct,
  lockProvider,
} from './evolution-locks';
import { normalizeInventory } from './evolution-occupancy';

export function http500Enabled(config: ConfigService, productId: string) {
  return [
    'QR_CREATE_RELEASE_500_PRODUCT_IDS',
    'QR_CREATE_RESUME_PRODUCT_IDS',
  ].every((key) => {
    const ids = config.get<string>(key, '');
    return (
      typeof ids === 'string' &&
      ids.split(',').some((id) => id.trim() === productId)
    );
  });
}

export function http500Target(provider: VpsProvider) {
  return hashSHA256(
    JSON.stringify([
      provider.id,
      provider.configurationRevision,
      provider.adapterType,
      provider.providerUrl,
      provider.providerApiKey,
    ]),
  );
}

export function eligibleHttp500(
  row: Pick<
    InstanceProvisioning,
    | 'state'
    | 'outcomeEvidence'
    | 'instanceId'
    | 'providerInstanceId'
    | 'errorCode'
  >,
) {
  return (
    row.state === 'uncertain' &&
    !row.instanceId &&
    !row.providerInstanceId &&
    row.errorCode === 'upstream_unclassified' &&
    markedHttp500(row.outcomeEvidence)
  );
}

export function markedHttp500(value: unknown) {
  const e = readEvidence(value);
  return (
    !!e.verifyHttp500 &&
    !e.deletion &&
    !e.resolution &&
    !e.create?.remoteId &&
    e.create?.result === 'unknown' &&
    e.create.code === 'upstream_unclassified' &&
    e.create.status === 500
  );
}

function unavailable(execution: QrRequestContext, reason: string) {
  execution.trace?.emit(
    'http500_verification_refused',
    { reason, decision: 'keep_reserved' },
    'warn',
  );
  return unavailableForRetry();
}

function unavailableForRetry() {
  return new ServiceUnavailableException(
    'Verificação da criação em andamento. Tente novamente.',
  );
}

type Observation = {
  rows: InstanceDto[];
  released?: boolean;
  absences?: number;
};

// Only a complete HTTP 500 is eligible. Absence is a risk-based policy, never
// proof that the remote operation cannot surface after the last observation.
export class Http500Release {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
  ) {}

  // A successful subsequent binding supersedes this guard. Unsent/rejected
  // attempts do not erase the risk of a late session on the original host.
  async lastRelease(
    db: Prisma.TransactionClient,
    productId: string,
    instanceName: string,
  ) {
    const row = await db.instanceProvisioning.findFirst({
      where: {
        productId,
        instanceName,
        state: { in: ['released', 'committed'] },
        OR: [{ state: 'committed' }, { errorCode: 'http500_absent_released' }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        vpsProviderId: true,
        state: true,
        errorCode: true,
        outcomeEvidence: true,
      },
    });
    return row?.state === 'released' &&
      row.errorCode === 'http500_absent_released'
      ? row
      : undefined;
  }

  async claimRetry(
    candidate: InstanceProvisioning,
    execution: QrRequestContext,
  ) {
    return this.db.$transaction(async (tx) => {
      await lockProduct(tx, candidate.productId);
      const provider = await lockProvider(tx, candidate.vpsProviderId);
      const row = await tx.instanceProvisioning.findUniqueOrThrow({
        where: { id: candidate.id },
      });
      // A null owner with a future due date is recovery backoff, not a live POST.
      if (
        row.leaseOwner ||
        readEvidence(row.outcomeEvidence).recovery?.code ===
          'http500_session_observed' ||
        row.revision !== candidate.revision ||
        !eligibleHttp500(row) ||
        row.requestHash !== candidate.requestHash ||
        row.productId !== candidate.productId ||
        row.vpsProviderId !== provider.id ||
        row.instanceName !== candidate.instanceName ||
        !this.sameDestination(row, provider)
      )
        throw unavailable(execution, 'not_available');
      execution.assertActive();
      const ticket = await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          leaseOwner: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + execution.remainingMs + 5000),
          revision: { increment: 1 },
        },
      });
      return { ticket, provider };
    });
  }

  sameDestination(
    row: Pick<InstanceProvisioning, 'vpsProviderId' | 'outcomeEvidence'>,
    provider: VpsProvider,
  ) {
    return (
      provider.isActive &&
      provider.adapterType === 'evolution' &&
      row.vpsProviderId === provider.id &&
      readEvidence(row.outcomeEvidence).verifyHttp500?.target ===
        http500Target(provider)
    );
  }

  // Never fall through to another capacity candidate on an inconclusive read.
  async checkReleasedName(
    release: NonNullable<Awaited<ReturnType<Http500Release['lastRelease']>>>,
    provider: VpsProvider,
    name: string,
    execution: QrRequestContext,
    fetch: () => Promise<InstanceDto[]>,
  ) {
    const ids = { provisioningId: release.id, providerId: provider.id };
    execution.trace?.emit('http500_preflight_started', ids);
    let reason = 'destination_changed';
    try {
      if (!this.sameDestination(release, provider)) throw unavailableForRetry();
      reason = 'inventory_unavailable';
      const { sessions } = await this.inventory(execution, fetch, true);
      reason = 'late_session';
      if (sessions.some((item) => item.instanceName === name))
        throw unavailableForRetry();
      reason = 'incomplete_identity';
      if (sessions.some((s) => !s.providerInstanceId))
        throw unavailableForRetry();
      execution.trace?.emit('http500_preflight_finished', {
        ...ids,
        remotePresence: 'absent',
        decision: 'admit',
      });
    } catch {
      execution.trace?.emit(
        'http500_preflight_refused',
        {
          ...ids,
          reason,
          remotePresence:
            reason === 'late_session' ? 'present' : 'indeterminate',
          decision: 'stop',
        },
        'warn',
      );
      execution.assertActive();
      throw unavailableForRetry();
    }
  }

  private async inventory(
    execution: QrRequestContext,
    fetch: () => Promise<InstanceDto[]>,
    afterRelease = false,
  ) {
    execution.assertActive();
    execution.completeInventory = undefined;
    const rows = await fetch();
    execution.assertActive();
    if (!execution.completeInventory)
      throw afterRelease
        ? unavailableForRetry()
        : unavailable(execution, 'incomplete_inventory');
    const sessions = normalizeInventory(rows);
    return { rows, sessions };
  }

  async observe(
    ticket: InstanceProvisioning,
    provider: VpsProvider,
    execution: QrRequestContext,
    fetch: () => Promise<InstanceDto[]>,
    retry: boolean,
  ): Promise<Observation> {
    const evidence = readEvidence(ticket.outcomeEvidence);
    if (
      !this.sameDestination(ticket, provider) ||
      !eligibleHttp500(ticket) ||
      !http500Enabled(this.config, ticket.productId)
    )
      throw unavailable(execution, 'policy_or_destination_changed');
    const previous = evidence.recovery;
    let absences =
      retry || previous?.code !== 'remote_absent_outcome_unknown'
        ? 0
        : Math.min(2, previous.absences ?? 0);
    // Scheduled checks only count after the original deadline. A fresh client
    // POST can request the quicker path once the original executor has exited.
    const due = Date.parse(evidence.create!.deadlineAt);
    const source = retry ? 'retry' : 'recovery';
    for (;;) {
      execution.assertActive();
      const startedAt = Date.now();
      const { rows, sessions } = await this.inventory(execution, fetch);
      if (sessions.some((s) => s.instanceName === ticket.instanceName)) {
        execution.trace?.emit(
          'http500_verification_stopped',
          {
            source,
            remotePresence: 'present',
            decision: 'reconcile',
            count: absences,
          },
          'warn',
        );
        return { rows };
      }
      if (sessions.some((s) => !s.providerInstanceId))
        throw unavailable(execution, 'incomplete_identity');
      if (!retry && startedAt < due) return { rows };
      absences++;
      execution.trace?.emit(
        'http500_absence_observed',
        {
          source,
          remotePresence: 'absent',
          count: absences,
          decision: absences === 4 ? 'validate_release' : 'verify',
        },
        'warn',
      );
      if (absences === 4) {
        await this.release(ticket, provider, execution, source);
        return { rows, released: true };
      }
      if (absences < 3) {
        if (!retry) return { rows, absences };
        await delay(1000, undefined, { signal: execution.signal });
      }
      // The fourth inventory must be freshly read immediately before locking.
    }
  }

  private async release(
    ticket: InstanceProvisioning,
    provider: VpsProvider,
    execution: QrRequestContext,
    source: string,
  ) {
    const updated = await this.db.$transaction(async (tx) => {
      const product = await lockProduct(tx, ticket.productId);
      const current = await lockProvider(tx, ticket.vpsProviderId);
      const row = await tx.instanceProvisioning.findUniqueOrThrow({
        where: { id: ticket.id },
      });
      const evidence = readEvidence(row.outcomeEvidence);
      if (
        !ticket.leaseOwner ||
        row.leaseOwner !== ticket.leaseOwner ||
        row.revision !== ticket.revision ||
        !eligibleHttp500(row) ||
        !http500Enabled(this.config, row.productId) ||
        !product.isActive ||
        product.adapterType !== current.adapterType ||
        product.allocationRevision !==
          evidence.verifyHttp500?.allocationRevision ||
        (product.allocationMode !== 'capacity' &&
          product.vpsProviderId !== current.id) ||
        row.productId !== product.id ||
        row.linkProductId !== product.id ||
        row.linkVpsProviderId !== current.id ||
        row.instanceName !== ticket.instanceName ||
        row.requestHash !== ticket.requestHash ||
        !row.encryptedRequest ||
        row.encryptedRequest !== ticket.encryptedRequest ||
        current.occupancyRevision !== provider.occupancyRevision ||
        !this.sameDestination(row, current)
      )
        throw unavailable(execution, 'snapshot_changed');
      await assertNoLocalConflict(tx, row).catch((error: unknown) => {
        execution.trace?.emit(
          'http500_verification_refused',
          {
            reason: 'local_conflict_or_read_failure',
            decision: 'keep_reserved',
          },
          'warn',
        );
        throw error;
      });
      if (
        await tx.evolutionInventoryEntry.findFirst({
          where: { vpsProviderId: current.id, instanceName: row.instanceName },
        })
      )
        throw unavailable(execution, 'inventory_conflict');
      const delivery = await tx.qrCreateDelivery.findUnique({
        where: { provisioningId: row.id },
      });
      if (
        delivery &&
        (delivery.version !== 1 ||
          !['pending', 'abandoned'].includes(delivery.state) ||
          delivery.encryptedResult)
      )
        throw unavailable(execution, 'delivery_conflict');
      if (delivery) {
        const removed = await tx.qrCreateDelivery.deleteMany({
          where: {
            provisioningId: row.id,
            version: 1,
            state: { in: ['pending', 'abandoned'] },
            encryptedResult: null,
          },
        });
        if (removed.count !== 1)
          throw unavailable(execution, 'delivery_changed');
      }
      execution.assertActive();
      if (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= Date.now())
        throw unavailable(execution, 'lease_expired');
      const result = await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          state: 'released',
          leaseOwner: null,
          leaseExpiresAt: null,
          linkProductId: null,
          linkVpsProviderId: null,
          encryptedRequest: null,
          errorCode: 'http500_absent_released',
          revision: { increment: 1 },
          outcomeEvidence: {
            ...evidence,
            recovery: {
              code: 'http500_absent_released',
              observedAt: new Date().toISOString(),
              absences: 4,
            },
          },
        },
      });
      await advanceOccupancy(tx, current.id);
      return result;
    });
    if (execution.trace) execution.trace.quiet = false;
    execution.trace?.emit(
      'http500_absent_released',
      {
        source,
        fromState: 'uncertain',
        toState: 'released',
        decision: 'release',
        count: 4,
        revision: updated.revision,
        upstreamStatusCode: 500,
        remotePresence: 'absent',
      },
      'warn',
    );
  }
}
