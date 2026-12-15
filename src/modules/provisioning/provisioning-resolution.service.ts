import { CreateTrace } from '../../common/create-trace';
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InstanceProvisioning, Prisma, VpsProvider } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { readEvidence } from '../../common/create-outcome';
import { hashSHA256 } from '../../common/crypto.util';
import { QrRequestContext } from '../../common/qr-request-context';
import { PrismaService } from '../../prisma/prisma.service';
import { canonicalEvolutionEndpoint } from '../../prisma/evolution-identity';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import {
  advanceOccupancy,
  assertNoLocalConflict,
  lockProduct,
  lockProvider,
  OPEN_PROVISIONING_STATES,
} from './evolution-locks';
import { normalizeInventory } from './evolution-occupancy';
import { EvolutionProvisioningService } from './evolution-provisioning.service';
import { EvolutionRecoveryService } from './evolution-recovery.service';
import { blockHttp400, canBlockHttp400 } from './http400-recovery';

export interface ResolutionInput {
  expectedRevision: number;
  action: 'reconcile' | 'release_absent' | 'delete_remote';
  confirmedName?: string;
  expectedRemoteId?: string;
  expectedProviderRevision?: number;
  reason: string;
  acknowledgeUncertainOutcome?: boolean;
  confirmExecutorsDrained?: boolean;
}

@Injectable()
export class ProvisioningResolutionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly provisioning: EvolutionProvisioningService,
    private readonly recovery: EvolutionRecoveryService,
    private readonly adapters: AdapterResolverService,
    private readonly config: ConfigService,
  ) {}

  private view(row: InstanceProvisioning) {
    const evidence = readEvidence(row.outcomeEvidence);
    // Keep the recovery fingerprint and counters internal to the Hub.
    delete evidence.verifyHttp500;
    delete evidence.http400;
    if (evidence.recovery) delete evidence.recovery.absences;
    return {
      id: row.id,
      productId: row.productId,
      vpsProviderId: row.vpsProviderId,
      instanceName: row.instanceName,
      state: row.state,
      revision: row.revision,
      instanceId: row.instanceId,
      providerInstanceId: row.providerInstanceId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      leaseExpiresAt: row.leaseExpiresAt,
      errorCode: row.errorCode,
      evidence,
      actions: OPEN_PROVISIONING_STATES.includes(row.state)
        ? [
            'reconcile',
            ...(row.state === 'uncertain' && !row.instanceId
              ? ['release_absent', 'delete_remote']
              : []),
          ]
        : [],
    };
  }

  async list(
    providerId: string,
    query: { state: 'open' | 'all'; limit: number; cursor?: string },
  ) {
    if (
      !(await this.prisma.vpsProvider.findUnique({ where: { id: providerId } }))
    )
      throw new NotFoundException('Evolution não encontrada');
    const rows = await this.prisma.instanceProvisioning.findMany({
      where: {
        vpsProviderId: providerId,
        ...(query.state === 'open'
          ? { state: { in: OPEN_PROVISIONING_STATES } }
          : {}),
      },
      orderBy: { id: 'asc' },
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    return {
      items: rows.slice(0, query.limit).map((row) => this.view(row)),
      nextCursor: rows.length > query.limit ? rows[query.limit - 1].id : null,
    };
  }

  private recordedId(row: InstanceProvisioning) {
    const evidence = readEvidence(row.outcomeEvidence);
    return (
      row.providerInstanceId ??
      evidence.deletion?.remoteId ??
      evidence.create?.remoteId
    );
  }

  private budget() {
    const ms = Math.min(
      this.config.get<number>('EVOLUTION_RECOVERY_TIMEOUT_MS', 30000),
      Math.max(1000, this.config.get<number>('PROXY_TIMEOUT_MS', 15000) - 2000),
    );
    return new QrRequestContext(ms, ms);
  }

  private async observe(
    row: InstanceProvisioning,
    provider: VpsProvider,
    execution: QrRequestContext,
  ) {
    const adapter = this.adapters.resolve(provider.adapterType);
    const remote = normalizeInventory(
      await adapter.fetchInstances(
        this.provisioning.context(provider, execution),
      ),
    );
    const recorded = this.recordedId(row);
    const matches = remote.filter(
      (item) =>
        item.instanceName === row.instanceName ||
        (!!recorded && item.providerInstanceId === recorded),
    );
    const session = matches[0];
    if (
      matches.length > 1 ||
      (session &&
        (session.instanceName !== row.instanceName ||
          !session.providerInstanceId ||
          (recorded && session.providerInstanceId !== recorded)))
    ) {
      throw new ConflictException(
        'Identidade remota mudou ou está incompleta. Revise a sessão na Evolution.',
      );
    }
    return session ?? null;
  }

  private assertInspectable(
    row: InstanceProvisioning | null,
    providerId: string,
  ): asserts row is InstanceProvisioning {
    if (!row || row.vpsProviderId !== providerId)
      throw new NotFoundException('Provisionamento não encontrado');
    if (row.state !== 'uncertain' || row.instanceId)
      throw new ConflictException(
        'Esta pendência não admite liberação manual.',
      );
  }

  private async rememberPresence(providerId: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, providerId);
      const row = await tx.instanceProvisioning.findUnique({ where: { id } });
      if (!row || row.vpsProviderId !== providerId || row.state !== 'uncertain')
        return;
      const evidence = readEvidence(row.outcomeEvidence);
      const marker = evidence.http400;
      if (marker?.blocker !== 'admin_inspection' || marker.seenBefore) return;
      marker.seenBefore = true;
      marker.presence = 'present';
      marker.checkedAt = new Date().toISOString();
      await tx.instanceProvisioning.update({
        where: { id, revision: row.revision, state: row.state },
        data: { outcomeEvidence: evidence, updatedAt: row.updatedAt },
      });
    });
  }

  async inspect(providerId: string, id: string) {
    const initial = await this.prisma.instanceProvisioning.findFirst({
      where: { id, vpsProviderId: providerId },
      include: { vpsProvider: true },
    });
    this.assertInspectable(initial, providerId);
    const protect = canBlockHttp400(initial);
    const row = protect
      ? await this.prisma.$transaction(async (tx) => {
          const vpsProvider = await lockProvider(tx, providerId);
          const current = await tx.instanceProvisioning.findUnique({
            where: { id },
          });
          this.assertInspectable(current, providerId);
          if (canBlockHttp400(current))
            await blockHttp400(tx, current, 'admin_inspection');
          return { ...current, vpsProvider };
        })
      : initial;
    const execution = this.budget();
    const trace = (execution.trace = new CreateTrace('admin'));
    trace.bind(row);
    trace.provider(row.vpsProviderId, row.vpsProvider.label);
    trace.emit('provisioning_inspection_started');
    const remote = await this.observe(row, row.vpsProvider, execution).catch(
      (error: unknown) => {
        trace.emit(
          'provisioning_inspection_failed',
          { remotePresence: 'indeterminate' },
          'error',
        );
        throw error;
      },
    );
    if (
      remote &&
      (protect ||
        readEvidence(row.outcomeEvidence).http400?.blocker ===
          'admin_inspection')
    )
      await this.rememberPresence(providerId, id).catch(() =>
        trace.emit('provisioning_inspection_evidence_failed', {}, 'error'),
      );
    trace.emit('provisioning_inspected', {
      remotePresence: remote ? 'present' : 'absent',
      revision: row.revision,
    });
    return {
      revision: row.revision,
      providerRevision: row.vpsProvider.configurationRevision,
      remote,
    };
  }

  private async checkSnapshot(
    tx: Prisma.TransactionClient,
    ticket: InstanceProvisioning,
    provider: VpsProvider,
    execution: QrRequestContext,
    remoteId?: string,
  ) {
    await lockProduct(tx, ticket.productId);
    const current = await lockProvider(tx, provider.id);
    const row = await tx.instanceProvisioning.findUniqueOrThrow({
      where: { id: ticket.id },
    });
    if (
      row.revision !== ticket.revision ||
      row.leaseOwner !== ticket.leaseOwner ||
      row.state !== 'uncertain' ||
      !row.leaseExpiresAt ||
      row.leaseExpiresAt.getTime() <= Date.now() ||
      current.configurationRevision !== provider.configurationRevision ||
      current.occupancyRevision !== provider.occupancyRevision ||
      current.providerUrl !== provider.providerUrl ||
      current.providerApiKey !== provider.providerApiKey
    )
      throw new ConflictException(
        'Estado alterado durante consulta; repita a verificação',
      );
    await assertNoLocalConflict(tx, row, remoteId);
    execution.assertActive();
    return row;
  }

  async resolve(
    providerId: string,
    id: string,
    input: ResolutionInput,
    actor: string,
  ) {
    const candidate = await this.prisma.instanceProvisioning.findFirst({
      where: { id, vpsProviderId: providerId },
    });
    if (!candidate)
      throw new NotFoundException('Provisionamento não encontrado');
    const execution = this.budget();
    const trace = (execution.trace = new CreateTrace('admin'));
    trace.bind(candidate);
    trace.emit('provisioning_resolution_requested', {
      action: input.action,
      revision: input.expectedRevision,
    });
    try {
      return await this.resolveAttempt(
        id,
        input,
        actor,
        candidate,
        execution,
        trace,
      );
    } catch (error) {
      trace.emit(
        'provisioning_resolution_failed',
        {
          action: input.action,
          reason:
            error instanceof ConflictException
              ? 'conflict'
              : 'resolution_error',
        },
        error instanceof ConflictException ? 'warn' : 'error',
      );
      throw error;
    }
  }

  private async resolveAttempt(
    id: string,
    input: ResolutionInput,
    actor: string,
    candidate: InstanceProvisioning,
    execution: QrRequestContext,
    trace: CreateTrace,
  ) {
    const providerId = candidate.vpsProviderId;
    const claimed = await this.prisma.$transaction(async (tx) => {
      await lockProduct(tx, candidate.productId);
      const provider = await lockProvider(tx, providerId);
      const row = await tx.instanceProvisioning.findUniqueOrThrow({
        where: { id },
      });
      if (
        row.revision !== input.expectedRevision ||
        !OPEN_PROVISIONING_STATES.includes(row.state)
      )
        throw new ConflictException(
          'Estado ou revisão alterado; consulte novamente',
        );
      if (
        row.leaseOwner &&
        row.leaseExpiresAt &&
        row.leaseExpiresAt.getTime() > Date.now()
      )
        throw new ConflictException('Há executor ativo; aguarde sua conclusão');
      const evidence = readEvidence(row.outcomeEvidence);
      if (
        evidence.deletion &&
        (input.action === 'reconcile' ||
          evidence.deletion.endpointHash !==
            hashSHA256(
              canonicalEvolutionEndpoint(provider.providerUrl) ?? '',
            ) ||
          Date.parse(evidence.deletion.deadlineAt) > Date.now())
      )
        throw new ConflictException(
          'Exclusão anterior em verificação. Consulte a sessão antes de resolver.',
        );
      if (input.action !== 'reconcile') {
        if (
          input.expectedProviderRevision !== undefined &&
          provider.configurationRevision !== input.expectedProviderRevision
        )
          throw new ConflictException(
            'Configuração da Evolution alterada. Consulte a sessão novamente.',
          );
        if (row.state !== 'uncertain' || !input.acknowledgeUncertainOutcome)
          throw new ConflictException(
            'A resolução exige pendência incerta e confirmação explícita',
          );
        const deadline = evidence.create?.deadlineAt;
        if (deadline && Date.parse(deadline) > Date.now())
          throw new ConflictException('Prazo original ainda em andamento');
        if (!deadline && !input.confirmExecutorsDrained)
          throw new ConflictException(
            'Confirme a drenagem dos executores antigos',
          );
        if (
          input.action === 'delete_remote' &&
          (!input.expectedRemoteId ||
            input.confirmedName !== row.instanceName ||
            input.expectedProviderRevision === undefined ||
            ['.', '..'].includes(row.instanceName))
        )
          throw new ConflictException(
            'Nome ou provedor diferente do confirmado. Consulte a sessão novamente.',
          );
        await assertNoLocalConflict(
          tx,
          row,
          input.action === 'delete_remote' ? input.expectedRemoteId : undefined,
        );
      }
      execution.assertActive();
      const marker = evidence.http400;
      const stopAutoRelease =
        marker?.mode === 'release' &&
        marker.signature &&
        marker.generation &&
        marker.observedAt &&
        evidence.create?.status === 400;
      if (stopAutoRelease) {
        marker.generation = null;
        marker.blocker = 'admin_resolution';
      }
      const ticket = await tx.instanceProvisioning.update({
        where: { id },
        data: {
          leaseOwner: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + execution.remainingMs + 5000),
          revision: { increment: 1 },
          ...(stopAutoRelease ? { outcomeEvidence: evidence } : {}),
          ...(input.action === 'reconcile'
            ? {
                outcomeEvidence: {
                  ...evidence,
                  resolution: {
                    action: input.action,
                    actor,
                    reason: input.reason,
                    observedAt: new Date().toISOString(),
                    expectedRevision: input.expectedRevision,
                    acknowledged: false,
                    executorsDrained: false,
                  },
                },
              }
            : {}),
        },
      });
      return { ticket, provider };
    });
    let { ticket } = claimed;
    const { provider } = claimed;
    trace.provider(provider.id, provider.label);
    trace.emit('provisioning_resolution_claimed', {
      revision: ticket.revision,
    });
    try {
      if (input.action === 'reconcile') {
        await this.recovery.recover(id, ticket, execution);
      } else {
        let remote = await this.observe(ticket, provider, execution);
        trace.emit('provisioning_inspected', {
          remotePresence: remote ? 'present' : 'absent',
        });
        if (input.action === 'delete_remote') {
          const remoteId = input.expectedRemoteId;
          if (!remoteId || remote?.providerInstanceId !== remoteId)
            throw new ConflictException(
              'A sessão confirmada mudou ou já está ausente. Consulte novamente.',
            );
          ticket = await this.prisma.$transaction(async (tx) => {
            const row = await this.checkSnapshot(
              tx,
              ticket,
              provider,
              execution,
              remoteId,
            );
            const endpoint = canonicalEvolutionEndpoint(provider.providerUrl);
            const others = await tx.vpsProvider.findMany({
              where: { id: { not: provider.id } },
              select: { providerUrl: true },
            });
            if (
              !endpoint ||
              others.some(
                (other) =>
                  canonicalEvolutionEndpoint(other.providerUrl) === endpoint,
              )
            )
              throw new ConflictException(
                'Endereço da Evolution ambíguo. Exclusão recusada.',
              );
            return tx.instanceProvisioning.update({
              where: { id },
              data: {
                outcomeEvidence: {
                  ...readEvidence(row.outcomeEvidence),
                  deletion: {
                    remoteId,
                    providerRevision: provider.configurationRevision,
                    endpointHash: hashSHA256(endpoint),
                    actor,
                    reason: input.reason,
                    observedAt: new Date().toISOString(),
                    deadlineAt: new Date(
                      Date.now() + execution.remainingMs,
                    ).toISOString(),
                  },
                },
                errorCode: 'admin_delete_unconfirmed',
                revision: { increment: 1 },
              },
            });
          });
          execution.assertActive();
          await this.adapters
            .resolve(provider.adapterType)
            .deleteInstance(
              this.provisioning.context(provider, execution),
              ticket.instanceName,
            );
          remote = await this.observe(ticket, provider, execution);
        }
        if (remote)
          throw new ConflictException(
            'Instância presente na Evolution; liberação recusada',
          );
        execution.assertActive();
        await this.prisma.$transaction(async (tx) => {
          const row = await this.checkSnapshot(tx, ticket, provider, execution);
          const history = readEvidence(row.outcomeEvidence);
          if (history.http400?.observedAt && history.create?.status === 400) {
            history.http400.decision = 'released';
            history.http400.presence = 'absent';
            history.http400.checkedAt = new Date().toISOString();
            history.http400.seenBefore ||= !!history.deletion;
            delete history.http400.blocker;
          }
          await tx.evolutionInventoryEntry.deleteMany({
            where: {
              vpsProviderId: providerId,
              instanceName: ticket.instanceName,
            },
          });
          await tx.instanceProvisioning.update({
            where: { id },
            data: {
              state: 'released',
              errorCode: 'admin_confirmed_remote_absence',
              linkProductId: null,
              linkVpsProviderId: null,
              leaseOwner: null,
              leaseExpiresAt: null,
              encryptedRequest: null,
              revision: { increment: 1 },
              outcomeEvidence: {
                ...history,
                recovery: {
                  code: 'remote_absence_confirmed',
                  observedAt: new Date().toISOString(),
                },
                resolution: {
                  action: input.action,
                  actor,
                  reason: input.reason,
                  observedAt: new Date().toISOString(),
                  expectedRevision: input.expectedRevision,
                  acknowledged: true,
                  executorsDrained: input.confirmExecutorsDrained === true,
                },
              },
            },
          });
          await advanceOccupancy(tx, providerId);
        });
      }
      const result = await this.prisma.instanceProvisioning.findUniqueOrThrow({
        where: { id },
      });
      trace.emit('provisioning_resolution', {
        action: input.action,
        toState: result.state,
        revision: result.revision,
      });
      return this.view(result);
    } finally {
      // Do not destroy uncertainty evidence on failed administrative queries.
      await this.prisma.instanceProvisioning.updateMany({
        where: {
          id,
          leaseOwner: ticket.leaseOwner,
          state: { in: OPEN_PROVISIONING_STATES },
        },
        data: {
          leaseOwner: null,
          leaseExpiresAt: new Date(),
          revision: { increment: 1 },
        },
      });
    }
  }
}
