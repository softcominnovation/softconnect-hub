import { ConfigService } from '@nestjs/config';
import { InstanceProvisioning, Prisma } from '@prisma/client';
import { CacheService } from '../../cache/cache.service';
import { encryptAES256GCM } from '../../common/crypto.util';
import { QrRequestContext } from '../../common/qr-request-context';
import { PrismaService } from '../../prisma/prisma.service';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import { EvolutionProvisioningService } from './evolution-provisioning.service';
import { EvolutionInventoryService } from './evolution-inventory.service';
import { EvolutionRecoveryService } from './evolution-recovery.service';
import {
  ProvisioningResolutionService,
  ResolutionInput,
} from './provisioning-resolution.service';

describe('resolução de uma sessão externa confirmada', () => {
  const key = 'a'.repeat(64);
  const host = {
    id: 'provider',
    providerUrl: 'https://provider.invalid',
    configurationRevision: 3,
    occupancyRevision: 7,
    adapterType: 'evolution',
    providerApiKey: encryptAES256GCM('fixture-key', key),
    isActive: true,
    acceptingNewInstances: true,
    maxInstances: null,
  };
  const product = {
    id: 'product',
    vpsProviderId: host.id,
    isActive: true,
    allocationMode: 'legacy',
    adapterType: 'evolution',
  };
  const session = {
    id: 'remote123',
    instanceName: 'loja',
    status: 'open',
    token: 'private',
  };
  const input: ResolutionInput = {
    action: 'delete_remote',
    expectedRevision: 1,
    confirmedName: 'loja',
    expectedRemoteId: session.id,
    expectedProviderRevision: 3,
    reason: 'Solicitação do cliente',
    acknowledgeUncertainOutcome: true,
    confirmExecutorsDrained: true,
  };
  let row: InstanceProvisioning;
  const adapter = { fetchInstances: jest.fn(), deleteInstance: jest.fn() };
  const instanceLookup = jest.fn();
  const otherProviders = jest.fn();
  let service: ProvisioningResolutionService;
  let provisioning: EvolutionProvisioningService;
  const run = (change: Partial<ResolutionInput> = {}) =>
    service.resolve(host.id, row.id, { ...input, ...change }, 'operador');
  beforeEach(() => {
    jest.resetAllMocks();
    row = {
      id: 'attempt',
      productId: 'product',
      vpsProviderId: host.id,
      instanceName: 'loja',
      state: 'uncertain',
      revision: 1,
      instanceId: null,
      providerInstanceId: null,
      outcomeEvidence: null,
      leaseExpiresAt: null,
      leaseOwner: null,
    } as InstanceProvisioning;
    adapter.fetchInstances.mockResolvedValue([session]);
    otherProviders.mockResolvedValue([]);
    let cachedName: string | null = session.instanceName;
    const db = {
      $queryRaw: jest.fn().mockResolvedValue([{}]),
      $transaction: (work: (tx: unknown) => unknown) => work(db),
      product: { findUnique: () => product, findUniqueOrThrow: () => product },
      productEvolution: {
        createMany: jest.fn(),
        findUnique: () => ({ acceptingNewInstances: true }),
      },
      productDefaultWebhook: { findUnique: () => null },
      vpsProvider: {
        findUnique: () => host,
        findUniqueOrThrow: () => host,
        findMany: otherProviders,
        update: jest.fn(),
      },
      instance: { findFirst: instanceLookup },
      evolutionInventoryEntry: {
        findFirst: ({ where }: { where: { instanceName: string } }) =>
          where.instanceName === cachedName
            ? { instanceName: cachedName }
            : null,
        deleteMany: ({
          where,
        }: {
          where: { vpsProviderId: string; instanceName: string };
        }) => {
          if (
            where.vpsProviderId === host.id &&
            where.instanceName === cachedName
          )
            cachedName = null;
        },
      },
      instanceProvisioning: {
        findMany: () => [row],
        findUnique: () => ({ ...row }),
        findFirst: ({
          where,
        }: {
          where: {
            id?: unknown;
            instanceName?: string;
            state?: { in: string[] };
          };
        }) => {
          if (where.id === row.id) return { ...row, vpsProvider: host };
          return where.instanceName === row.instanceName &&
            where.state?.in.includes(row.state)
            ? row
            : null;
        },
        create: ({
          data,
        }: {
          data: Prisma.InstanceProvisioningUncheckedCreateInput;
        }) => ({ ...data, id: 'new-attempt' }),
        findUniqueOrThrow: () => ({ ...row }),
        update: ({
          data,
        }: {
          data: Prisma.InstanceProvisioningUncheckedUpdateInput;
        }) => {
          row = {
            ...row,
            ...data,
            revision: data.revision ? row.revision + 1 : row.revision,
          } as InstanceProvisioning;
          return { ...row };
        },
        updateMany: jest.fn(),
      },
    };
    const adapters = {
      resolve: () => adapter,
    } as unknown as AdapterResolverService;
    const config = new ConfigService({ ENCRYPTION_KEY: key });
    provisioning = new EvolutionProvisioningService(
      db as unknown as PrismaService,
      {} as EvolutionInventoryService,
      adapters,
      config,
      {} as CacheService,
    );
    service = new ProvisioningResolutionService(
      db as unknown as PrismaService,
      provisioning,
      {} as EvolutionRecoveryService,
      adapters,
      config,
    );
  });

  function prepareHttp400() {
    const create = {
      status: 400,
      result: 'unknown',
      code: 'upstream_unclassified',
      observedAt: new Date(0).toISOString(),
      deadlineAt: new Date(1).toISOString(),
    };
    const info = {
      observedAt: create.observedAt,
      version: 1,
      policyVersion: 1,
      generation: null,
      mode: 'observe',
      target: '1'.repeat(64),
      configurationRevision: 3,
      allocationRevision: 2,
      seenBefore: false,
      reason: 'unknown',
      blocker: 'unknown_rejection',
    };
    row.outcomeEvidence = { version: 1, create, http400: info };
    return { create, info };
  }

  function allowHttp400Release() {
    const { create, info } = prepareHttp400();
    row.outcomeEvidence = {
      version: 1,
      create,
      http400: {
        ...info,
        mode: 'release',
        generation: 'a'.repeat(64),
        signature: 'evolution_237_schema_type',
        shape: 'validation',
        field: 'alwaysOnline',
        reason: 'invalid_parameter',
        decision: 'keep_reserved',
        blocker: 'awaiting_check',
      },
    };
    return create;
  }

  it.each(['present', 'absent', 'failure'])(
    'protects a marked 400 before inspecting the origin (%s)',
    async (mode) => {
      const create = allowHttp400Release();
      const updatedAt = new Date(0);
      row.updatedAt = updatedAt;
      adapter.fetchInstances.mockImplementationOnce(() => {
        expect(row.outcomeEvidence).toMatchObject({
          create,
          http400: { generation: null, blocker: 'admin_inspection' },
        });
        if (mode === 'failure') throw new Error('unavailable');
        return mode === 'present' ? [session] : [];
      });
      const inspection = service.inspect(host.id, row.id);
      if (mode === 'failure')
        await expect(inspection).rejects.toThrow('unavailable');
      else
        await expect(inspection).resolves.toEqual({
          revision: 1,
          providerRevision: 3,
          remote:
            mode === 'present'
              ? {
                  providerInstanceId: session.id,
                  instanceName: session.instanceName,
                  status: session.status,
                }
              : null,
        });
      expect(row).toMatchObject({
        revision: 1,
        updatedAt,
        leaseOwner: null,
        state: 'uncertain',
        outcomeEvidence: {
          create,
          http400: {
            generation: null,
            blocker: 'admin_inspection',
            seenBefore: mode === 'present',
          },
        },
      });
      const list = await service.list(host.id, { state: 'all', limit: 10 });
      expect(list.items[0].evidence).toEqual({ version: 1, create });
      expect(adapter.deleteInstance).not.toHaveBeenCalled();
    },
  );

  it('keeps the inspected revision valid for an explicit manual decision', async () => {
    allowHttp400Release();
    adapter.fetchInstances.mockResolvedValue([]);
    const { revision } = await service.inspect(host.id, row.id);
    const answer = await run({
      action: 'release_absent',
      expectedRevision: revision,
    });
    expect(answer.state).toBe('released');
    expect(answer.evidence.http400).toBeUndefined();
  });

  it('keeps observation-only inspections read-only', async () => {
    prepareHttp400();
    const original = row;
    await service.inspect(host.id, row.id);
    expect(row).toBe(original);
  });

  it('keeps a failed manual resolution from authorizing a later automatic release', async () => {
    const create = allowHttp400Release();
    await expect(run({ action: 'release_absent' })).rejects.toThrow(
      'Instância presente na Evolution',
    );
    expect(row.state).toBe('uncertain');
    expect(row.outcomeEvidence).toMatchObject({
      create,
      http400: { generation: null, blocker: 'admin_resolution' },
    });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });

  it('preserves private 400 diagnostics on rewrite without returning them on admin routes', async () => {
    const { create, info } = prepareHttp400();
    for (const state of ['open', 'all'] as const) {
      const list = await service.list(host.id, { state, limit: 10 });
      expect(list.items[0].evidence).toEqual({ version: 1, create });
    }
    adapter.fetchInstances.mockResolvedValue([]);
    const answer = await run({ action: 'release_absent' });
    expect(answer.evidence.http400).toBeUndefined();
    expect(row.outcomeEvidence).toMatchObject({
      create,
      http400: {
        reason: info.reason,
        decision: 'released',
        presence: 'absent',
      },
    });
  });

  it('inspects without mutating and exposes only the identity and connection status', async () => {
    expect(await service.inspect(host.id, row.id)).toEqual({
      revision: 1,
      providerRevision: 3,
      remote: {
        providerInstanceId: session.id,
        instanceName: session.instanceName,
        status: 'open',
      },
    });
    expect(row.revision).toBe(1);
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it('journals intent before DELETE and releases only after a new inventory confirms absence', async () => {
    adapter.fetchInstances
      .mockResolvedValueOnce([session])
      .mockResolvedValueOnce([]);
    adapter.deleteInstance.mockImplementation(() => {
      expect(row.outcomeEvidence).toMatchObject({
        deletion: { remoteId: session.id, actor: 'operador' },
      });
      expect(row.state).toBe('uncertain');
    });
    await expect(run()).resolves.toMatchObject({
      state: 'released',
      evidence: { resolution: { action: 'delete_remote', actor: 'operador' } },
    });
    expect(adapter.deleteInstance).toHaveBeenCalledTimes(1);
    expect(adapter.deleteInstance).toHaveBeenCalledWith(
      expect.objectContaining({ providerUrl: host.providerUrl }),
      'loja',
    );
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).toHaveBeenCalledTimes(1);
  });
  it.each([
    { confirmedName: 'outra' },
    { expectedRemoteId: 'substituta' },
    { expectedRevision: 0 },
    { expectedProviderRevision: 1 },
    { acknowledgeUncertainOutcome: false },
    { confirmExecutorsDrained: false },
  ])('rejects a stale or incomplete confirmation %j', async (change) => {
    await expect(run(change)).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it('refuses a remote orphan that has become linked in the Hub during inspection', async () => {
    instanceLookup
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'other' });
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it('refuses an ambiguous host alias or changed recorded remote identity', async () => {
    otherProviders.mockResolvedValue([{ providerUrl: host.providerUrl + '/' }]);
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it('rejects a replacement when the attempt knew the original ID', async () => {
    row.providerInstanceId = 'first-session';
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it('keeps the name blocked if the session remains after DELETE', async () => {
    await expect(run()).rejects.toMatchObject({ status: 409 });
    expect(adapter.deleteInstance).toHaveBeenCalledTimes(1);
    expect(row.state).toBe('uncertain');
  });
  it('leaves a durable record on timeout and never replays a DELETE on its own', async () => {
    adapter.deleteInstance.mockRejectedValue(new Error('timeout'));
    await expect(run()).rejects.toThrow('timeout');
    expect(row.state).toBe('uncertain');
    expect(row.outcomeEvidence).toMatchObject({
      deletion: { remoteId: session.id },
    });
    expect(adapter.deleteInstance).toHaveBeenCalledTimes(1);
  });
  it('refuses to delete an absent target and releases an absent target without issuing DELETE', async () => {
    adapter.fetchInstances.mockResolvedValue([]);
    await expect(run()).rejects.toMatchObject({ status: 409 });
    row.leaseExpiresAt = null;
    await expect(
      run({ action: 'release_absent', expectedRevision: row.revision }),
    ).resolves.toMatchObject({ state: 'released' });
    expect(adapter.deleteInstance).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'unblocks the normal creation path for the same name (session present=%s)',
    async (present) => {
      const prepare = () =>
        provisioning.prepare(
          product.id,
          { instanceName: row.instanceName },
          new QrRequestContext(5000, 5000),
        );
      adapter.fetchInstances.mockResolvedValue(present ? [session] : []);
      adapter.deleteInstance.mockImplementation(() => {
        adapter.fetchInstances.mockResolvedValue([]);
      });
      await expect(prepare()).rejects.toThrow('Criação ainda em resolução');
      const preview = await service.inspect(host.id, row.id);
      await run({
        action: preview.remote ? 'delete_remote' : 'release_absent',
        expectedRevision: preview.revision,
      });
      await expect(prepare()).resolves.toMatchObject({
        ticket: { id: 'new-attempt', instanceName: session.instanceName },
      });
      expect(adapter.deleteInstance).toHaveBeenCalledTimes(present ? 1 : 0);
    },
  );
  it('refuses stale provider confirmation even when the new inventory is empty', async () => {
    adapter.fetchInstances.mockResolvedValue([]);
    await expect(
      run({ action: 'release_absent', expectedProviderRevision: 2 }),
    ).rejects.toMatchObject({ status: 409 });
    expect(row.state).toBe('uncertain');
  });
  it('can finish an interrupted deletion after the deadline without a second DELETE', async () => {
    jest.useFakeTimers();
    try {
      adapter.deleteInstance.mockRejectedValue(new Error('timeout'));
      await expect(run()).rejects.toThrow('timeout');
      expect(row.errorCode).toBe('admin_delete_unconfirmed');
      jest.advanceTimersByTime(60000);
      adapter.fetchInstances.mockResolvedValue([]);
      await expect(
        run({ action: 'release_absent', expectedRevision: row.revision }),
      ).resolves.toMatchObject({
        state: 'released',
        evidence: { deletion: { remoteId: session.id } },
      });
      expect(adapter.deleteInstance).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
