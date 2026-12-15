import type { CreateTrace } from '../../common/create-trace';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InstanceProvisioning, Prisma, VpsProvider } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { CacheService } from '../../cache/cache.service';
import { invalidateInstanceCache } from '../../cache/instance-cache';
import { relayWebhook } from '../webhook/relay-configuration';
import { decryptAES256GCM, hashSHA256 } from '../../common/crypto.util';
import { QrRequestContext } from '../../common/qr-request-context';
import { CreateOutcome, readEvidence } from '../../common/create-outcome';
import type {
  Http400Diagnostic,
  Http400Evidence,
} from '../../common/create-http400';
import { markHttp400, mergeHttp400Check } from './http400-recovery';
import { canonicalEvolutionEndpoint } from '../../prisma/evolution-identity';
import { ensureEvolutionLink } from '../../prisma/evolution-links';
import { PrismaService } from '../../prisma/prisma.service';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import type {
  CreateInstanceDto,
  InstanceCreatedDto,
} from '../../providers/whatsapp-provider.interface';
import {
  Http500Release,
  eligibleHttp500,
  http500Enabled,
  http500Target,
} from './http500-release';
import { EvolutionInventoryService } from './evolution-inventory.service';
import {
  advanceOccupancy,
  lockProduct,
  lockProvider,
  OPEN_PROVISIONING_STATES,
} from './evolution-locks';
import { normalizeInventory } from './evolution-occupancy';
import {
  QrCreateResumption,
  qrRequestHash,
  type CreateResult,
} from './qr-create-resumption';
import {
  decodePayload,
  encodePayload,
  ProvisioningPayload,
} from './provisioning-payload';

export type ProvisioningTicket = Pick<
  InstanceProvisioning,
  'id' | 'productId' | 'vpsProviderId' | 'leaseOwner'
>;
export type PreparedProvisioning = {
  ticket: InstanceProvisioning;
  provider: VpsProvider;
  payload: ProvisioningPayload;
};

@Injectable()
export class EvolutionProvisioningService {
  readonly http500: Http500Release;
  readonly resumption: QrCreateResumption;

  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: EvolutionInventoryService,
    private readonly adapters: AdapterResolverService,
    private readonly config: ConfigService,
    private readonly cache: CacheService,
  ) {
    this.http500 = new Http500Release(prisma, config);
    this.resumption = new QrCreateResumption(prisma, adapters, config);
  }

  private get key() {
    return this.config.getOrThrow<string>('ENCRYPTION_KEY');
  }

  context(provider: VpsProvider, execution: QrRequestContext) {
    return {
      providerUrl: provider.providerUrl,
      providerApiKey: decryptAES256GCM(provider.providerApiKey, this.key),
      execution,
      strictInventory: true,
    };
  }

  private unavailable() {
    return new ServiceUnavailableException(
      'Nenhuma Evolution disponível para nova instância',
    );
  }

  private async assertControlledIdentity(
    tx: Prisma.TransactionClient,
    provider: VpsProvider,
  ) {
    const canonical = canonicalEvolutionEndpoint(provider.providerUrl);
    if (
      !canonical ||
      provider.canonicalEndpoint !== canonical ||
      provider.identityStatus !== 'verified'
    )
      throw this.unavailable();
    const others = await tx.vpsProvider.findMany({
      where: { id: { not: provider.id } },
      select: { providerUrl: true },
    });
    if (
      others.some(
        (item) => canonicalEvolutionEndpoint(item.providerUrl) === canonical,
      )
    )
      throw this.unavailable();
  }

  private async admission(
    tx: Prisma.TransactionClient,
    productId: string,
    providerId: string,
    ownReservation = false,
  ) {
    const product = await lockProduct(tx, productId);
    const provider = await lockProvider(tx, providerId);
    const capacity = product.allocationMode === 'capacity';
    if (!product.isActive) throw new BadRequestException('Produto inativo');
    if (!capacity && !product.vpsProviderId)
      throw new BadRequestException('Produto sem VpsProvider associado');
    if (!capacity && product.vpsProviderId !== provider.id)
      throw this.unavailable();
    if (
      capacity &&
      !this.config.get<boolean>('EVOLUTION_ALLOCATION_ENABLED', false)
    )
      throw this.unavailable();
    if (!provider.isActive) {
      if (!capacity)
        throw new NotFoundException('VpsProvider nao encontrado ou inativo');
      throw this.unavailable();
    }
    if (provider.adapterType !== product.adapterType)
      throw new BadRequestException(
        'Incompatibilidade de adapter entre produto e provider',
      );
    if (!capacity) await ensureEvolutionLink(tx, productId, providerId, true);
    const link = await tx.productEvolution.findUnique({
      where: {
        productId_vpsProviderId: { productId, vpsProviderId: providerId },
      },
    });
    if (!provider.acceptingNewInstances || !link?.acceptingNewInstances)
      throw this.unavailable();
    if (capacity || provider.maxInstances !== null) {
      await this.assertControlledIdentity(tx, provider);
      if (!provider.vps.isActive || !this.inventory.isFresh(provider))
        throw this.unavailable();
      if (
        capacity &&
        product.hubRelay &&
        provider.callbackReadiness !== 'ready'
      )
        throw this.unavailable();
      const used = await this.inventory.readOccupancy(tx, providerId);
      if (
        used.ambiguous ||
        (provider.maxInstances !== null &&
          used.effective + (ownReservation ? 0 : 1) > provider.maxInstances)
      )
        throw this.unavailable();
    }
    return { product, provider };
  }

  private async retryHttp500(
    candidate: InstanceProvisioning,
    execution: QrRequestContext,
  ) {
    const trace = execution.trace;
    trace?.bind(candidate);
    trace?.emit('http500_verification_started', { source: 'retry' });
    let ticket: InstanceProvisioning | undefined;
    let released = false;
    try {
      const claim = await this.http500.claimRetry(candidate, execution);
      ticket = claim.ticket;
      const provider = claim.provider;
      trace?.provider(provider.id, provider.label);
      const adapter = this.adapters.resolve(provider.adapterType);
      const ctx = this.context(provider, execution);
      const check = await this.http500.observe(
        ticket,
        provider,
        execution,
        () => adapter.fetchInstances(ctx),
        true,
      );
      released = !!check.released;
      if (!released)
        await this.noteRecovery(ticket, 'http500_session_observed');
    } catch {
      trace?.emit(
        'http500_verification_failed',
        {
          source: 'retry',
          reason: ticket ? 'observation_or_state_changed' : 'not_claimed',
          decision: 'keep_reserved',
        },
        'warn',
      );
      if (ticket)
        await this.noteRecovery(ticket, 'recovery_failed').catch(() =>
          trace?.emit('evolution_recovery_evidence_failed', {}, 'error'),
        );
    } finally {
      if (ticket && !released) await this.abandon(ticket, trace);
    }
    execution.assertActive();
    if (!released)
      throw new ServiceUnavailableException(
        'Verificação da criação em andamento. Tente novamente.',
      );
  }

  async prepare(
    productId: string,
    dto: CreateInstanceDto,
    execution: QrRequestContext,
  ): Promise<PreparedProvisioning> {
    execution.assertActive();
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
    });
    if (!product) throw new NotFoundException('Produto não encontrado');
    if (!product.isActive) throw new BadRequestException('Produto inativo');
    execution.trace?.product(product.name);
    const pending = await this.prisma.instanceProvisioning.findFirst({
      where: {
        productId,
        instanceName: dto.instanceName,
        state: { in: OPEN_PROVISIONING_STATES },
      },
    });
    if (
      pending &&
      execution.delivery &&
      dto.qrcode === true &&
      eligibleHttp500(pending) &&
      http500Enabled(this.config, productId) &&
      pending.requestHash === qrRequestHash(dto, this.key)
    ) {
      await this.retryHttp500(pending, execution);
      execution.trace?.endAttempt();
    } else if (pending) {
      execution.trace?.emit(
        'instance_conflict',
        {
          reason: 'pending',
          provisioningId: pending.id,
          providerId: pending.vpsProviderId,
        },
        'warn',
      );
      throw new ConflictException(
        'Criação ainda em resolução para esta instância',
      );
    }
    const existing = await this.prisma.instance.findFirst({
      where: { productId, instanceName: dto.instanceName },
    });
    const checked = new Set<string>();
    if (existing) {
      const host = await this.prisma.vpsProvider.findUniqueOrThrow({
        where: { id: existing.vpsProviderId },
      });
      execution.assertActive();
      execution.trace?.provider(host.id, host.label);
      const remote = normalizeInventory(
        await this.adapters
          .resolve(host.adapterType)
          .fetchInstances(this.context(host, execution)),
      );
      if (remote.some((item) => item.instanceName === existing.instanceName))
        throw new ConflictException(
          `Instância "${dto.instanceName}" já existe neste produto e no provider (id: ${existing.id})`,
        );
      execution.assertActive();
      await this.removeConfirmed(existing.id, productId, host.id);
      checked.add(host.id);
    }
    // Check the provider that received the failed POST, even if routing has
    // changed or the allocation inventory is still considered fresh.
    const guard500 = http500Enabled(this.config, productId);
    const release = guard500
      ? await this.http500.lastRelease(this.prisma, productId, dto.instanceName)
      : undefined;
    if (release) {
      const origin = await this.prisma.vpsProvider.findUniqueOrThrow({
        where: { id: release.vpsProviderId },
      });
      execution.trace?.provider(origin.id, origin.label);
      await this.http500.checkReleasedName(
        release,
        origin,
        dto.instanceName,
        execution,
        () =>
          this.adapters
            .resolve(origin.adapterType)
            .fetchInstances(this.context(origin, execution)),
      );
      checked.add(origin.id);
    }
    const capacity = product.allocationMode === 'capacity';
    if (!capacity && !product.vpsProviderId)
      throw new BadRequestException('Produto sem VpsProvider associado');
    if (
      capacity &&
      !this.config.get<boolean>('EVOLUTION_ALLOCATION_ENABLED', false)
    )
      throw this.unavailable();
    const candidates = capacity
      ? (
          await this.prisma.productEvolution.findMany({
            where: { productId, acceptingNewInstances: true },
            orderBy: [{ allocationPriority: 'asc' }, { vpsProviderId: 'asc' }],
          })
        ).map((item) => item.vpsProviderId)
      : [product.vpsProviderId!];
    const webhook = await this.prisma.productDefaultWebhook.findUnique({
      where: { productId },
    });
    const token = dto.token || randomBytes(32).toString('hex');
    const payload: ProvisioningPayload = {
      token,
      clientToken: dto.token,
      request: { ...dto, token },
      webhookApplied: !webhook,
      webhook: webhook
        ? {
            enabled: webhook.enabled,
            url: webhook.url,
            headers: (webhook.headers ?? undefined) as
              | Record<string, string>
              | undefined,
            byEvents: webhook.byEvents,
            base64: webhook.base64,
            events: webhook.events,
          }
        : undefined,
    };
    for (const providerId of candidates) {
      execution.assertActive();
      let provider = await this.prisma.vpsProvider.findUnique({
        where: { id: providerId },
      });
      execution.trace?.provider(providerId, provider?.label);
      if (!provider?.isActive) {
        if (capacity) continue;
        throw new NotFoundException('VpsProvider nao encontrado ou inativo');
      }
      try {
        if (capacity || provider.maxInstances !== null) {
          if (!this.inventory.isFresh(provider))
            provider = await this.inventory.refresh(providerId, execution);
        } else if (!checked.has(providerId)) {
          const remote = normalizeInventory(
            await this.adapters
              .resolve(provider.adapterType)
              .fetchInstances(this.context(provider, execution)),
          );
          if (remote.some((item) => item.instanceName === dto.instanceName))
            throw new ConflictException(
              'Instância já existe no provider; remova-a ou importe-a antes de criar',
            );
        }
        execution.assertActive();
        const observedProvider = provider;
        if (product.hubRelay) {
          const supplied = (
            dto as CreateInstanceDto & {
              webhook?: ProvisioningPayload['webhook'];
            }
          ).webhook;
          const output = await this.prisma.webhookConfig.findFirst({
            where: { productId, isActive: true },
          });
          payload.webhook = await relayWebhook(
            this.prisma,
            this.config,
            providerId,
            payload.webhook ??
              supplied ?? {
                enabled: true,
                url: '',
                events: output?.events ?? [],
              },
          );
          payload.webhookApplied = false;
          if (supplied)
            payload.request = {
              ...payload.request,
              webhook: payload.webhook,
            } as CreateInstanceDto;
        }
        const result = await this.prisma.$transaction(async (tx) => {
          const current = await this.admission(tx, productId, providerId);
          // A preflight against an old destination/policy cannot authorize a POST
          // against a newly edited one. The caller can retry a bounded request.
          if (
            current.product.allocationRevision !== product.allocationRevision ||
            current.product.allocationMode !== product.allocationMode ||
            current.product.vpsProviderId !== product.vpsProviderId ||
            current.provider.configurationRevision !==
              observedProvider.configurationRevision ||
            current.provider.providerUrl !== observedProvider.providerUrl ||
            current.provider.adapterType !== observedProvider.adapterType
          )
            throw this.unavailable();
          if (guard500) {
            // A concurrent release must not bypass the live check. Use a
            // different exception here so capacity routing cannot skip it.
            const currentRelease = await this.http500.lastRelease(
              tx,
              productId,
              dto.instanceName,
            );
            if (
              currentRelease?.id !== release?.id ||
              (currentRelease &&
                !this.http500.sameDestination(
                  currentRelease,
                  currentRelease.vpsProviderId === providerId
                    ? current.provider
                    : await tx.vpsProvider.findUniqueOrThrow({
                        where: { id: currentRelease.vpsProviderId },
                      }),
                ))
            ) {
              execution.trace?.emit(
                'http500_preflight_refused',
                {
                  provisioningId: currentRelease?.id,
                  reason: 'snapshot_changed',
                  decision: 'stop',
                },
                'warn',
              );
              throw new HttpException(
                'A verificação da criação mudou. Tente novamente.',
                503,
              );
            }
          }
          if (capacity) {
            const currentCandidates = await tx.productEvolution.findMany({
              where: { productId, acceptingNewInstances: true },
              orderBy: [
                { allocationPriority: 'asc' },
                { vpsProviderId: 'asc' },
              ],
            });
            if (
              JSON.stringify(
                currentCandidates.map((item) => item.vpsProviderId),
              ) !== JSON.stringify(candidates)
            )
              throw this.unavailable();
          }
          execution.assertActive();
          const conflict = await tx.instance.findFirst({
            where: {
              instanceName: dto.instanceName,
              OR: [{ productId }, { vpsProviderId: providerId }],
            },
          });
          const unresolved = await tx.instanceProvisioning.findFirst({
            where: {
              instanceName: dto.instanceName,
              state: { in: OPEN_PROVISIONING_STATES },
              OR: [{ productId }, { vpsProviderId: providerId }],
            },
          });
          const external = await tx.evolutionInventoryEntry.findFirst({
            where: {
              vpsProviderId: providerId,
              instanceName: dto.instanceName,
            },
          });
          if (conflict || unresolved || external)
            throw new ConflictException(
              'Nome de instância já utilizado ou em resolução',
            );
          const channel = execution.delivery;
          if (channel) {
            payload.delivery = {
              windowMs: channel.windowMs,
              providerRevision: current.provider.configurationRevision,
            };
          }
          const ticket = await tx.instanceProvisioning.create({
            data: {
              productId,
              vpsProviderId: providerId,
              linkProductId: productId,
              linkVpsProviderId: providerId,
              instanceName: dto.instanceName,
              requestHash: channel
                ? qrRequestHash(dto, this.key)
                : hashSHA256(JSON.stringify(dto)),
              encryptedRequest: encodePayload(payload, this.key),
              leaseOwner: randomUUID(),
              leaseExpiresAt: new Date(
                Date.now() + execution.remainingMs + 5000,
              ),
            },
          });
          if (channel) {
            await tx.qrCreateDelivery.create({
              data: {
                provisioningId: ticket.id,
                windowMs: channel.windowMs,
                expiresAt: new Date(
                  Date.now() + execution.remainingMs + channel.windowMs,
                ),
              },
            });
          }
          await advanceOccupancy(tx, providerId);
          return { ticket, provider: current.provider, payload };
        });
        return result;
      } catch (error) {
        execution.assertActive();
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        )
          throw new ConflictException(
            'Nome de instância já utilizado ou em resolução',
          );
        if (capacity && error instanceof ServiceUnavailableException) continue;
        throw error;
      }
    }
    throw this.unavailable();
  }

  private async owned(
    tx: Prisma.TransactionClient,
    ticket: ProvisioningTicket,
  ) {
    const row = await tx.instanceProvisioning.findUniqueOrThrow({
      where: { id: ticket.id },
    });
    if (
      row.leaseOwner !== ticket.leaseOwner ||
      !OPEN_PROVISIONING_STATES.includes(row.state)
    )
      throw new ConflictException(
        'Provisionamento já assumido por outro executor',
      );
    return row;
  }

  async assertOwned(ticket: ProvisioningTicket) {
    return this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      if (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= Date.now())
        throw new ConflictException('Lease de provisionamento vencida');
      return row;
    });
  }

  async markCreating(ticket: ProvisioningTicket, execution: QrRequestContext) {
    return this.prisma.$transaction(async (tx) => {
      const { provider, product } = await this.admission(
        tx,
        ticket.productId,
        ticket.vpsProviderId,
        true,
      );
      const row = await this.owned(tx, ticket);
      execution.assertActive();
      if (
        row.state !== 'reserved' ||
        !row.leaseExpiresAt ||
        row.leaseExpiresAt.getTime() <= Date.now()
      )
        throw new ConflictException('Reserva não está disponível para envio');
      const http400 = execution.delivery
        ? markHttp400(this.config, row, provider, product.allocationRevision)
        : undefined;
      if (
        http400?.mode === 'release' &&
        readEvidence(row.outcomeEvidence).http400?.blocker === 'pending_webhook'
      ) {
        http400.generation = null;
        http400.blocker = 'pending_webhook';
      }
      execution.captureHttp400 = !!http400;
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          state: 'creating',
          revision: { increment: 1 },
          outcomeEvidence: {
            version: 1,
            ...(http400 ? { http400 } : {}),
            ...(execution.delivery &&
            provider.adapterType === 'evolution' &&
            http500Enabled(this.config, ticket.productId)
              ? {
                  verifyHttp500: {
                    target: http500Target(provider),
                    allocationRevision: product.allocationRevision,
                  },
                }
              : {}),
            create: {
              result: 'unknown',
              code: 'dispatch_started',
              observedAt: new Date().toISOString(),
              deadlineAt: new Date(
                Date.now() + execution.remainingMs,
              ).toISOString(),
            },
          },
        },
      });
      return provider;
    });
  }

  async recordCreated(ticket: ProvisioningTicket, result: InstanceCreatedDto) {
    const recorded = await this.prisma.$transaction(async (tx) => {
      await lockProduct(tx, ticket.productId);
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      const payload = decodePayload(row.encryptedRequest, this.key);
      if (!['creating', 'uncertain'].includes(row.state))
        throw new ConflictException(
          'Estado incompatível com criação confirmada',
        );
      if (row.instanceId)
        return tx.instance.findUniqueOrThrow({ where: { id: row.instanceId } });
      const instance = await tx.instance.create({
        data: {
          productId: row.productId,
          vpsProviderId: row.vpsProviderId,
          instanceName: row.instanceName,
          providerInstanceId: result.instanceId ?? null,
          instanceToken: payload.clientToken,
          hubToken: `hub_${row.productId}_${row.instanceName}`,
          status: 'disconnected',
        },
      });
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          instanceId: instance.id,
          providerInstanceId: result.instanceId ?? null,
          revision: { increment: 1 },
        },
      });
      await advanceOccupancy(tx, row.vpsProviderId);
      return instance;
    });
    await invalidateInstanceCache(this.cache, recorded);
    return recorded;
  }

  async recordOutcome(
    ticket: ProvisioningTicket,
    outcome: CreateOutcome,
    diagnostic?: Http400Diagnostic,
  ) {
    await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const current = await tx.instanceProvisioning.findUnique({
        where: { id: ticket.id },
      });
      if (!current || !OPEN_PROVISIONING_STATES.includes(current.state)) return;
      const row = await this.owned(tx, ticket);
      const evidence = readEvidence(row.outcomeEvidence);
      // A later default/cleanup error cannot erase evidence of a completed POST.
      if (
        evidence.create &&
        ['succeeded', 'rejected'].includes(evidence.create.result)
      )
        return;
      if (evidence.http400) {
        if (
          diagnostic &&
          outcome.status === 400 &&
          outcome.result === 'unknown' &&
          outcome.code === 'upstream_unclassified' &&
          evidence.create?.code === 'dispatch_started'
        ) {
          evidence.http400 = {
            ...evidence.http400,
            ...diagnostic,
            generation: diagnostic.createIssue
              ? null
              : evidence.http400.generation,
            observedAt: outcome.observedAt,
            decision: 'keep_reserved',
            blocker:
              evidence.http400.blocker ??
              diagnostic.createIssue ??
              (diagnostic.signature ? 'awaiting_check' : 'unknown_rejection'),
          };
        } else delete evidence.http400;
      }
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          outcomeEvidence: { ...evidence, create: outcome },
          revision: { increment: 1 },
          errorCode: outcome.result === 'succeeded' ? null : outcome.code,
        },
      });
    });
  }

  async noteRecovery(
    ticket: ProvisioningTicket,
    code: string,
    absences?: number,
    http400?: Http400Evidence,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      const evidence = readEvidence(row.outcomeEvidence);
      const previousBlocker = evidence.http400?.blocker;
      if (http400 && evidence.http400)
        evidence.http400 = mergeHttp400Check(evidence.http400, http400);
      const changed =
        evidence.recovery?.code !== code ||
        previousBlocker !== evidence.http400?.blocker;
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          outcomeEvidence: {
            ...evidence,
            recovery: {
              code,
              observedAt: new Date().toISOString(),
              ...(absences ? { absences } : {}),
            },
          },
          revision: { increment: 1 },
        },
      });
      return { changed, http400: evidence.http400 };
    });
  }

  async markWebhookApplied(ticket: ProvisioningTicket, webhook?: unknown) {
    await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      const payload = decodePayload(row.encryptedRequest, this.key);
      if (payload.delivery && webhook !== undefined)
        payload.delivery.webhook = webhook;
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          encryptedRequest: encodePayload(
            { ...payload, webhookApplied: true },
            this.key,
          ),
          revision: { increment: 1 },
        },
      });
    });
  }

  async finish(ticket: ProvisioningTicket, response?: CreateResult) {
    await this.prisma.$transaction(async (tx) => {
      await lockProduct(tx, ticket.productId);
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      const payload = decodePayload(row.encryptedRequest, this.key);
      if (
        !['creating', 'uncertain'].includes(row.state) ||
        !row.instanceId ||
        !payload.webhookApplied
      )
        throw new ConflictException('Criação ainda não confirmada');
      if (payload.delivery && response) {
        await this.resumption.publish(
          tx,
          row,
          {
            ...response,
            ...(payload.delivery.webhook !== undefined
              ? { webhook: payload.delivery.webhook }
              : {}),
          },
          payload.delivery.providerRevision,
          payload.delivery.windowMs,
        );
      }
      const evidence =
        row.state === 'uncertain'
          ? readEvidence(row.outcomeEvidence)
          : undefined;
      if (evidence?.http400?.observedAt && evidence.create?.status === 400) {
        const info = evidence.http400;
        info.presence = 'present';
        info.checkedAt = new Date().toISOString();
        info.seenBefore = true;
        info.decision = 'reconciled';
        delete info.blocker;
      }
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          state: 'committed',
          ...(evidence?.http400?.decision === 'reconciled'
            ? { outcomeEvidence: evidence }
            : {}),
          linkProductId: null,
          linkVpsProviderId: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          encryptedRequest: null,
          errorCode: null,
          revision: { increment: 1 },
        },
      });
      await tx.product.updateMany({
        where: {
          id: row.productId,
          allocationMode: 'capacity',
          capacityFirstAllocationAt: null,
        },
        data: { capacityFirstAllocationAt: new Date() },
      });
      await advanceOccupancy(tx, row.vpsProviderId);
    });
  }

  async markCleanup(ticket: ProvisioningTicket) {
    await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await this.owned(tx, ticket);
      if (!['creating', 'uncertain', 'cleanup_pending'].includes(row.state))
        throw new ConflictException('Estado incompatível com compensação');
      await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          state: 'cleanup_pending',
          errorCode: 'required_defaults_failed',
          revision: { increment: 1 },
        },
      });
    });
  }

  async assertDeletable(instanceId: string) {
    if (
      await this.prisma.instanceProvisioning.findFirst({
        where: {
          instanceId,
          state: { in: OPEN_PROVISIONING_STATES },
        },
      })
    )
      throw new ConflictException('Instância ainda em provisionamento');
  }

  async abandon(
    ticket: ProvisioningTicket,
    trace?: CreateTrace,
    hasDelivery = false,
  ) {
    const transition = await this.prisma.$transaction(async (tx) => {
      await lockProvider(tx, ticket.vpsProviderId);
      const row = await tx.instanceProvisioning.findUnique({
        where: { id: ticket.id },
      });
      if (
        !row ||
        row.leaseOwner !== ticket.leaseOwner ||
        !OPEN_PROVISIONING_STATES.includes(row.state)
      )
        return;
      const evidence = readEvidence(row.outcomeEvidence);
      const noInstance =
        !evidence.deletion &&
        !row.instanceId &&
        !row.providerInstanceId &&
        row.state !== 'cleanup_pending';
      const unsent =
        row.state === 'reserved' ||
        (noInstance && evidence.create?.result === 'not_sent');
      const rejected = noInstance && evidence.create?.result === 'rejected';
      const terminal = unsent || rejected;
      const updated = await tx.instanceProvisioning.update({
        where: { id: row.id },
        data: {
          state: unsent
            ? 'released'
            : rejected
              ? 'failed'
              : row.state === 'cleanup_pending'
                ? 'cleanup_pending'
                : 'uncertain',
          ...(terminal
            ? {
                linkProductId: null,
                linkVpsProviderId: null,
                encryptedRequest: null,
              }
            : {}),
          errorCode: unsent
            ? 'not_sent'
            : (row.errorCode ??
              evidence.create?.code ??
              'result_not_confirmed'),
          leaseOwner: null,
          leaseExpiresAt: terminal
            ? null
            : new Date(
                Date.now() +
                  this.config.get<number>(
                    'EVOLUTION_RECOVERY_INTERVAL_MS',
                    15000,
                  ),
              ),
          revision: { increment: 1 },
        },
      });
      if (terminal && hasDelivery)
        await tx.qrCreateDelivery.deleteMany({
          where: {
            provisioningId: row.id,
            version: 1,
            state: { in: ['pending', 'abandoned'] },
          },
        });
      await advanceOccupancy(tx, row.vpsProviderId);
      return {
        fromState: row.state,
        toState: updated.state,
        revision: updated.revision,
        nextCheckAt:
          updated.leaseExpiresAt instanceof Date
            ? updated.leaseExpiresAt.toISOString()
            : undefined,
        decision: terminal ? 'release' : 'verify',
        code: evidence.create?.code,
      };
    });
    if (transition && (!trace?.quiet || transition.decision === 'release'))
      trace?.emit(
        'instance_provisioning_state',
        transition,
        transition.decision === 'release' ? 'log' : 'warn',
      );
  }

  async removeConfirmed(
    instanceId: string,
    productId: string,
    providerId: string,
    ticket?: ProvisioningTicket,
    expectedIdentity?: { remoteId: string; name: string },
    maintenanceCheck?: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    const removed = await this.prisma.$transaction(async (tx) => {
      await lockProduct(tx, productId);
      await lockProvider(tx, providerId);
      if (maintenanceCheck) await maintenanceCheck(tx);
      if (ticket) await this.owned(tx, ticket);
      else if (
        await tx.instanceProvisioning.findFirst({
          where: { instanceId, state: { in: OPEN_PROVISIONING_STATES } },
        })
      )
        throw new ConflictException('Instância ainda em provisionamento');
      const instance = await tx.instance.findUnique({
        where: { id: instanceId, productId, vpsProviderId: providerId },
      });
      if (!instance) return null;
      if (
        expectedIdentity &&
        (instance.providerInstanceId !== expectedIdentity.remoteId ||
          instance.instanceName !== expectedIdentity.name)
      )
        throw new ConflictException(
          'Identidade da instância mudou; cadastro preservado',
        );
      await tx.evolutionInventoryEntry.deleteMany({
        where: {
          vpsProviderId: providerId,
          instanceName: instance.instanceName,
        },
      });
      await tx.instance.delete({ where: { id: instanceId } });
      if (ticket)
        await tx.instanceProvisioning.update({
          where: { id: ticket.id },
          data: {
            state: 'failed',
            linkProductId: null,
            linkVpsProviderId: null,
            leaseOwner: null,
            leaseExpiresAt: null,
            encryptedRequest: null,
            errorCode: 'cleanup_confirmed',
            revision: { increment: 1 },
          },
        });
      await advanceOccupancy(tx, providerId);
      return instance;
    });
    if (removed) {
      await invalidateInstanceCache(this.cache, removed);
    }
    return removed;
  }
}
