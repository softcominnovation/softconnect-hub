import { CreateTrace } from '../../common/create-trace';
import {
  Injectable,
  HttpException,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readEvidence } from '../../common/create-outcome';
import type { Http400Evidence } from '../../common/create-http400';
import { Http400Recovery } from './http400-recovery';
import { PrismaService } from '../../prisma/prisma.service';
import { QrRequestContext } from '../../common/qr-request-context';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import { eligibleHttp500, http500Enabled } from './http500-release';
import { EvolutionInventoryService } from './evolution-inventory.service';
import { EvolutionProvisioningService } from './evolution-provisioning.service';
import {
  advanceOccupancy,
  lockProvider,
  OPEN_PROVISIONING_STATES,
} from './evolution-locks';
import { normalizeInventory, remoteToken } from './evolution-occupancy';
import { decodePayload } from './provisioning-payload';
import { withoutRelayToken } from '../webhook/relay-configuration';

@Injectable()
export class EvolutionRecoveryService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(EvolutionRecoveryService.name);
  private timer?: NodeJS.Timeout;
  private readonly summaries = new Map<
    string,
    { time: number; skipped: number }
  >();
  private running = false;
  private stopped = false;
  private execution?: QrRequestContext;
  private administrativePreparation?: () => Promise<void>;
  private administrativeRunning = false;

  registerAdministrativePreparation(run: () => Promise<void>) {
    this.administrativePreparation = run;
  }

  async scanAdministrativePreparation() {
    if (
      this.stopped ||
      this.administrativeRunning ||
      !this.administrativePreparation
    )
      return;
    this.administrativeRunning = true;
    try {
      await this.administrativePreparation();
    } catch {
      this.logger.warn('event=evolution_preparation_scan_failed');
    } finally {
      this.administrativeRunning = false;
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly provisioning: EvolutionProvisioningService,
    private readonly inventory: EvolutionInventoryService,
    private readonly adapters: AdapterResolverService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('RUNTIME_MODE', 'api') !== 'api') return;
    this.timer = setInterval(
      () => {
        void this.scan();
        // Independent bounded lane: neither a slow creation recovery nor an
        // administrative preparation can starve the other on this replica.
        void this.scanAdministrativePreparation();
      },
      this.config.get<number>('EVOLUTION_RECOVERY_INTERVAL_MS', 15000),
    );
    this.timer.unref();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.execution?.abort('request_timeout');
  }

  private budget() {
    const limit = this.config.get<number>(
      'EVOLUTION_RECOVERY_TIMEOUT_MS',
      30000,
    );
    return new QrRequestContext(limit, limit);
  }

  async scan() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      try {
        const removed = await this.prisma.qrCreateDelivery.deleteMany({
          where: { expiresAt: { lte: new Date() } },
        });
        if (removed.count)
          new CreateTrace('purge').emit('qr_delivery_purged', {
            count: removed.count,
          });
      } catch {
        new CreateTrace('purge').emit('qr_delivery_purge_failed', {}, 'error');
      }
      const due = {
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }],
      };
      const rows = await this.prisma.instanceProvisioning.findMany({
        where: {
          ...due,
          state: { in: OPEN_PROVISIONING_STATES },
          AND: [
            {
              OR: [
                { errorCode: null },
                { errorCode: { not: 'admin_delete_unconfirmed' } },
              ],
            },
          ],
        },
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: 5,
      });
      for (const row of rows) {
        if (this.stopped) break;
        await this.recover(row.id);
      }
      const inventories = await this.prisma.evolutionReconciliation.findMany({
        where: { ...due, status: { in: ['pending', 'running'] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 5,
      });
      for (const item of inventories) {
        if (this.stopped) break;
        const execution = (this.execution = this.budget());
        const timer = setTimeout(
          () => execution.abort('request_timeout'),
          execution.remainingMs,
        );
        try {
          await this.inventory.refresh(item.vpsProviderId, execution);
        } catch {
          this.logger.warn('event=evolution_inventory_unconfirmed');
        } finally {
          clearTimeout(timer);
          this.execution = undefined;
        }
      }
    } catch {
      new CreateTrace('recovery').emit(
        'evolution_recovery_scan_failed',
        {},
        'error',
      );
    } finally {
      this.running = false;
    }
  }

  async recover(
    id: string,
    claimed?: Awaited<ReturnType<EvolutionRecoveryService['claim']>>,
    budget?: QrRequestContext,
  ) {
    const execution = budget ?? this.budget();
    const trace = (execution.trace ??= new CreateTrace('recovery', {
      provisioningId: id,
    }));
    if (!claimed) this.execution = execution;
    const timer = setTimeout(
      () => execution.abort('request_timeout'),
      execution.remainingMs,
    );
    let ticket: Awaited<ReturnType<EvolutionRecoveryService['claim']>> = null;
    let check400: Http400Recovery | undefined;
    try {
      ticket = claimed ?? (await this.claim(id, execution));
      if (!ticket) return;
      trace.bind(ticket);
      trace.identify(
        ticket.productId,
        ticket.instanceName,
        this.config.get<string>('ENCRYPTION_KEY', ''),
      );
      const previous = this.summaries.get(id);
      trace.quiet =
        !claimed && !!previous && Date.now() - previous.time < 60000;
      trace.emit('instance_recovery_claimed', {
        revision: ticket.revision,
        fromState: ticket.state,
      });
      const evidence = readEvidence(ticket.outcomeEvidence);
      // An interrupted administrative DELETE needs a fresh observation and
      // confirmation. Recovery must not adopt or delete a replacement session.
      if (evidence.deletion) {
        trace.emit(
          'instance_recovery_refused',
          { reason: 'deletion_in_progress' },
          'warn',
        );
        return;
      }
      if (
        !ticket.instanceId &&
        !ticket.providerInstanceId &&
        ticket.state !== 'cleanup_pending' &&
        ['not_sent', 'rejected'].includes(evidence.create?.result ?? '')
      )
        return;
      const provider = await this.prisma.vpsProvider.findUniqueOrThrow({
        where: { id: ticket.vpsProviderId },
      });
      trace.provider(provider.id, provider.label);
      const payload = decodePayload(
        ticket.encryptedRequest,
        this.config.getOrThrow<string>('ENCRYPTION_KEY'),
      );
      const adapter = this.adapters.resolve(provider.adapterType);
      const ctx = this.provisioning.context(provider, execution);
      execution.assertActive();
      const check500 =
        !claimed &&
        eligibleHttp500(ticket) &&
        http500Enabled(this.config, ticket.productId);
      if (
        evidence.http400?.observedAt &&
        evidence.create?.status === 400 &&
        evidence.create.result === 'unknown' &&
        evidence.create.code === 'upstream_unclassified' &&
        ticket.state === 'uncertain' &&
        !ticket.instanceId &&
        !ticket.providerInstanceId
      ) {
        check400 = new Http400Recovery(ticket, evidence.http400, this.config);
        execution.inspectInventory400 = check400.inspect.bind(check400);
      }
      const observation = check500
        ? await this.provisioning.http500.observe(
            ticket,
            provider,
            execution,
            () => adapter.fetchInstances(ctx),
            false,
          )
        : { rows: await adapter.fetchInstances(ctx) };
      if (observation.released) {
        this.summaries.delete(id);
        ticket = null; // No lease remains after the release transaction.
        return;
      }
      const { rows } = observation;
      const sessions = normalizeInventory(rows);
      const index = sessions.findIndex(
        (item) => item.instanceName === ticket!.instanceName,
      );
      // An empty snapshot after a possibly effective POST is not proof of failure.
      if (index < 0) {
        if (
          check400 &&
          !claimed &&
          (await check400.tryRelease(
            this.prisma,
            provider,
            payload.request,
            execution,
          ))
        ) {
          this.summaries.delete(id);
          ticket = null;
          return;
        }
        if (ticket.state === 'cleanup_pending' && ticket.instanceId) {
          await this.provisioning.removeConfirmed(
            ticket.instanceId,
            ticket.productId,
            ticket.vpsProviderId,
            ticket,
          );
          trace.quiet = false;
          trace.emit('instance_cleanup_finished', {
            remotePresence: 'absent',
            toState: 'failed',
          });
          this.summaries.delete(id);
        } else
          await this.pending(
            ticket,
            'remote_absent_outcome_unknown',
            trace,
            observation.absences,
            check400?.result(),
          );
        return;
      }
      const session = sessions[index];
      const recordedId =
        ticket.providerInstanceId ??
        (evidence.create?.result === 'succeeded'
          ? evidence.create.remoteId
          : undefined);
      const knownId = !!recordedId && recordedId === session.providerInstanceId;
      // Client tokens can be shared by many sessions. Only a generated token is
      // sufficient evidence when the POST's remote ID was never received.
      const uniqueToken =
        !payload.clientToken && payload.token === remoteToken(rows[index]);
      if (!session.providerInstanceId || (!knownId && !uniqueToken)) {
        await this.pending(
          ticket,
          'remote_identity_insufficient',
          trace,
          undefined,
          check400?.result(),
        );
        return;
      }
      if (
        ticket.providerInstanceId &&
        ticket.providerInstanceId !== session.providerInstanceId
      ) {
        await this.pending(ticket, 'remote_identity_insufficient', trace);
        return;
      }
      this.summaries.delete(id);
      trace.quiet = false;
      trace.emit('instance_recovery_observed', {
        remotePresence: 'present',
        providerInstanceId: session.providerInstanceId,
        decision: 'identified',
      });
      execution.assertActive();
      if (ticket.state === 'cleanup_pending') {
        await this.provisioning.assertOwned(ticket);
        await adapter.deleteInstance(ctx, ticket.instanceName);
        if (ticket.instanceId)
          await this.provisioning.removeConfirmed(
            ticket.instanceId,
            ticket.productId,
            ticket.vpsProviderId,
            ticket,
          );
        return;
      }
      const instance = await this.provisioning.recordCreated(ticket, {
        instanceName: ticket.instanceName,
        instanceId: session.providerInstanceId,
        status: session.status ?? 'disconnected',
      });
      trace.instance(instance.id, session.providerInstanceId);
      trace.emit('instance_bound');
      if (!payload.webhookApplied && payload.webhook) {
        if (!adapter.applyInstanceDefaults) return;
        execution.assertActive();
        await this.provisioning.assertOwned(ticket);
        let webhook: unknown;
        try {
          const applied = await adapter.applyInstanceDefaults(
            ctx,
            ticket.instanceName,
            {
              webhook: payload.webhook,
            },
          );
          webhook = withoutRelayToken(applied.webhook);
        } catch (error) {
          if (
            !execution.signal.aborted &&
            error instanceof HttpException &&
            ![408, 504].includes(error.getStatus())
          )
            await this.provisioning.markCleanup(ticket);
          throw error;
        }
        await this.provisioning.markWebhookApplied(ticket, webhook);
        trace.emit('instance_webhook_applied');
      }
      await this.provisioning.finish(ticket, {
        hubId: instance.id,
        instanceName: ticket.instanceName,
        instanceId: session.providerInstanceId,
        status: session.status ?? 'disconnected',
      });
      trace.emit('instance_reconciled', {
        fromState: ticket.state,
        toState: 'committed',
      });
    } catch {
      trace.emit(
        'instance_recovery_failed',
        {
          stage: ticket ? 'recovery' : 'claim',
          source: execution.reason ?? execution.failureSource ?? 'local',
        },
        'error',
      );
      if (ticket) {
        try {
          await this.pending(
            ticket,
            'recovery_failed',
            trace,
            undefined,
            check400?.result(true),
          );
        } catch {
          trace.emit('evolution_recovery_evidence_failed', {}, 'error');
          if (check400) ticket = null;
        }
      }
    } finally {
      clearTimeout(timer);
      if (this.execution === execution) this.execution = undefined;
      if (ticket) {
        try {
          await this.provisioning.abandon(ticket, trace);
        } catch {
          trace.emit('evolution_recovery_release_failed', {}, 'error');
        }
      }
    }
  }

  private async pending(
    ticket: NonNullable<Awaited<ReturnType<EvolutionRecoveryService['claim']>>>,
    code:
      | 'recovery_failed'
      | 'remote_absent_outcome_unknown'
      | 'remote_identity_insufficient',
    trace: CreateTrace,
    absences?: number,
    http400?: Http400Evidence,
  ) {
    const { changed, http400: recorded } = await this.provisioning.noteRecovery(
      ticket,
      code,
      absences,
      http400,
    );
    const previous = this.summaries.get(ticket.id);
    if (!changed && previous && trace.quiet && code !== 'recovery_failed') {
      previous.skipped++;
      return;
    }
    trace.quiet = false;
    trace.emit(
      'evolution_provisioning_pending',
      {
        code,
        recoveryCode: code,
        reason: recorded?.blocker,
        action:
          eligibleHttp500(ticket) &&
          http500Enabled(this.config, ticket.productId)
            ? 'verify_again'
            : 'admin_resolution',
        decision: 'keep_reserved',
        remotePresence:
          recorded?.presence ??
          (code === 'remote_absent_outcome_unknown'
            ? 'absent'
            : code === 'remote_identity_insufficient'
              ? 'present'
              : 'indeterminate'),
        count: (changed ? 0 : (previous?.skipped ?? 0)) + 1,
      },
      code === 'recovery_failed' ? 'error' : 'warn',
    );
    this.summaries.delete(ticket.id);
    if (this.summaries.size >= 512) {
      const oldest = this.summaries.keys().next();
      if (!oldest.done) this.summaries.delete(oldest.value);
    }
    this.summaries.set(ticket.id, { time: Date.now(), skipped: 0 });
  }

  private async claim(id: string, execution: QrRequestContext) {
    const candidate = await this.prisma.instanceProvisioning.findUnique({
      where: { id },
    });
    if (!candidate) return null;
    execution.trace?.bind(candidate);
    let expired = false;
    const claimed = await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, candidate.vpsProviderId);
      const row = await tx.instanceProvisioning.findUniqueOrThrow({
        where: { id },
      });
      if (
        !OPEN_PROVISIONING_STATES.includes(row.state) ||
        (row.leaseExpiresAt && row.leaseExpiresAt.getTime() > Date.now())
      )
        return null;
      execution.assertActive();
      if (row.state === 'reserved') {
        await tx.instanceProvisioning.update({
          where: { id },
          data: {
            state: 'released',
            linkProductId: null,
            linkVpsProviderId: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            encryptedRequest: null,
            errorCode: 'expired_before_send',
            revision: { increment: 1 },
          },
        });
        await advanceOccupancy(tx, row.vpsProviderId);
        expired = true;
        return null;
      }
      const evidence = row.leaseOwner
        ? readEvidence(row.outcomeEvidence)
        : undefined;
      if (evidence?.http400?.observedAt && evidence.http400.generation) {
        evidence.http400.generation = null;
        evidence.http400.blocker = 'verification_interrupted';
      }
      return tx.instanceProvisioning.update({
        where: { id },
        data: {
          ...(evidence?.http400?.observedAt
            ? { outcomeEvidence: evidence }
            : {}),
          leaseOwner: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + execution.remainingMs + 5000),
          revision: { increment: 1 },
        },
      });
    });
    if (!claimed)
      execution.trace?.emit(
        expired
          ? 'instance_provisioning_state'
          : 'instance_recovery_not_claimed',
        expired
          ? {
              fromState: 'reserved',
              toState: 'released',
              reason: 'expired_before_send',
            }
          : { reason: 'not_available' },
      );
    return claimed;
  }
}
