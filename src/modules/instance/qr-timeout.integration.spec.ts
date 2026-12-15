import { readEvidence } from '../../common/create-outcome';
import { parseConsoleEvent } from '../../../test/support/console-event';
import { EvolutionMediaService } from '../../adapters/evolution/evolution.media';
import { EvolutionProvisioningService } from '../provisioning/evolution-provisioning.service';
import { EvolutionRecoveryService } from '../provisioning/evolution-recovery.service';
import { ProvisioningResolutionService } from '../provisioning/provisioning-resolution.service';
import { RelayIngressService } from '../queue/relay-ingress.service';
import type { Queue } from 'bullmq';
import { EvolutionInventoryService } from '../provisioning/evolution-inventory.service';
import {
  enableDeliveryFixture,
  provisionPersistence,
} from '../../../test/support/provisioning-prisma.fixture';
import { ExecutionContext, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createServer, get, request as httpRequest, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { EvolutionAdapter } from '../../adapters/evolution/evolution.adapter';
import { EvolutionHttpService } from '../../adapters/evolution/evolution.http';
import { AuditInterceptor } from '../../audit/audit.interceptor';
import { AuditService } from '../../audit/audit.service';
import { ApiKeyGuard } from '../../auth/apikey.guard';
import { JwtGuard } from '../../auth/jwt.guard';
import { RateLimitGuard } from '../../auth/rate-limit.guard';
import { CacheService } from '../../cache/cache.service';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { TimeoutInterceptor } from '../../common/interceptors/timeout.interceptor';
import { QrRequestContext } from '../../common/qr-request-context';
import { PrismaService } from '../../prisma/prisma.service';
import { AdapterResolverService } from '../../providers/adapter-resolver.service';
import { InstanceResolverService } from '../../resolver/instance.resolver';
import { AdminInstancesController } from '../admin/instances/admin-instances.controller';
import { AdminInstancesService } from '../admin/instances/admin-instances.service';
import { MessageService } from '../message/message.service';
import { InstanceController } from './instance.controller';
import { InstanceService } from './instance.service';

jest.mock('../../common/crypto.util', () => {
  const actual = jest.requireActual<typeof import('../../common/crypto.util')>(
    '../../common/crypto.util',
  );
  return {
    ...actual,
    decryptAES256GCM: (value: string, key: string) =>
      value.split(':').length === 3 && value.length > 100
        ? actual.decryptAES256GCM(value, key)
        : 'fixture-key',
  };
});

// Only loopback HTTP is real. No AppModule, database, Redis, queue or external Evolution.
describe('QR timeout — local HTTP integration', () => {
  let upstream: Server;
  let app: NestFastifyApplication;
  let providerUrl: string;
  let hubUrl: string;
  let responseBody: unknown;
  let proxySetBody: unknown;
  let proxyFindBody: unknown;
  let responseStatus: number;
  let responseStatuses: Record<string, number>;
  let responseHeaders: Record<string, Record<string, string>>;
  let hang: boolean;
  let calls: string[];
  let requestBodies: Record<string, string>;
  let started: Promise<void>;
  let closed: Promise<void>;
  let onStarted: () => void;
  let onClosed: () => void;
  let audit: jest.Mock;
  let terminalLog: jest.SpyInstance;
  let warningLog: jest.SpyInstance;
  let values: Record<string, unknown>;
  let delays: Record<string, number>;
  let stalledPaths: Set<string>;
  let peer: NestFastifyApplication | undefined;
  let observePath: string | undefined;
  let session:
    | { id: string; instanceName: string; status: string; token?: string }
    | undefined;
  let latestQr: Record<string, unknown>;
  let legacyTimeoutMs = 100;
  let prisma: {
    $transaction: jest.Mock;
    product: { findUnique: jest.Mock };
    productEvolution: { createMany: jest.Mock };
    instance: {
      findFirst: jest.Mock;
      create: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    productDefaultWebhook: { findUnique: jest.Mock };
    productDefaultProxy: { findUnique: jest.Mock };
  };
  const publicConnect = '/api/v1/instance/hub-fixture/connect';
  const adminConnect =
    '/api/v1/admin/products/product-fixture/instances/hub-fixture/connect';

  it.each([false, true])(
    'releases a definitive create rejection, then accepts the corrected request (qrcode=%s)',
    async (qrcode) => {
      const db = app.get(PrismaService);
      (db.instanceProvisioning.findFirst as jest.Mock).mockImplementation(
        async () => {
          const row = await db.instanceProvisioning.findUnique({
            where: { id: 'intent-fixture' },
          });
          return row &&
            ['reserved', 'creating', 'uncertain', 'cleanup_pending'].includes(
              row.state,
            )
            ? row
            : null;
        },
      );
      const body = {
        status: 400,
        error: 'Bad Request',
        response: { message: ['Invalid integration'] },
      };
      responseStatuses['/instance/create'] = 400;
      responseBody = body;
      const rejected = await app.inject({
        method: 'POST',
        url: '/api/v1/instance/create',
        payload: { instanceName: 'diagnostic', integration: 'INVALID', qrcode },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toEqual(body);
      const row = await db.instanceProvisioning.findUniqueOrThrow({
        where: { id: 'intent-fixture' },
      });
      expect(row.state).toBe('failed');
      expect(row.encryptedRequest).toBeNull();
      expect(row.errorCode).toBe('invalid_integration');
      responseStatuses['/instance/create'] = 201;
      responseBody = {
        instance: {
          instanceName: 'diagnostic',
          instanceId: 'remote-created',
          status: 'close',
        },
      };
      const corrected = await app.inject({
        method: 'POST',
        url: '/api/v1/instance/create',
        payload: {
          instanceName: 'diagnostic',
          integration: 'WHATSAPP-BAILEYS',
          qrcode,
        },
      });
      expect(corrected.statusCode).toBe(201);
      expect(corrected.json()).toMatchObject({
        hubId: 'hub-created',
        instanceId: 'remote-created',
      });
      expect(calls.filter((path) => path === '/instance/create')).toHaveLength(
        2,
      );
    },
  );

  it('keeps an unclassified upstream 400 uncertain and does not issue another POST', async () => {
    const db = app.get(PrismaService);
    (db.instanceProvisioning.findFirst as jest.Mock).mockImplementation(
      async () => {
        const row = await db.instanceProvisioning.findUnique({
          where: { id: 'intent-fixture' },
        });
        return row &&
          ['reserved', 'creating', 'uncertain', 'cleanup_pending'].includes(
            row.state,
          )
          ? row
          : null;
      },
    );
    responseStatuses['/instance/create'] = 400;
    responseBody = { message: 'Unclassified failure' };
    const payload = {
      instanceName: 'uncertain-diagnostic',
      integration: 'WHATSAPP-BAILEYS',
      qrcode: true,
    };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/instance/create',
          payload,
        })
      ).statusCode,
    ).toBe(400);
    const row = await db.instanceProvisioning.findUniqueOrThrow({
      where: { id: 'intent-fixture' },
    });
    expect(row.state).toBe('uncertain');
    expect(row.errorCode).toBe('upstream_unclassified');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/instance/create',
          payload,
        })
      ).statusCode,
    ).toBe(409);
    expect(calls.filter((path) => path === '/instance/create')).toHaveLength(1);
  });
  const product = {
    productId: 'product-fixture',
    apiKeyHash: 'fixture-hash',
    isActive: true,
    origins: [],
    hubRelay: false,
    adapterType: 'evolution',
    vpsProviderId: 'provider-fixture',
    batchWebhookEnabled: false,
    batchWebhookUrl: null,
  };

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const path = req.url ?? '';
      calls.push(path);
      if (path === observePath) onStarted();
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        requestBodies[path] = body;
      });
      req.resume();
      if (path.includes('/connect/') || stalledPaths.has(path)) {
        res.once('close', onClosed);
        onStarted();
        if (hang || stalledPaths.has(path)) return;
      }
      const respond = () => {
        res.statusCode = responseStatuses[path] ?? responseStatus;
        res.setHeader('Content-Type', 'application/json');
        for (const [key, value] of Object.entries(responseHeaders[path] ?? {}))
          res.setHeader(key, value);
        if (observePath && path.startsWith('/instance/fetchInstances')) {
          res.end(
            JSON.stringify(
              session && calls.includes('/instance/create') ? [session] : [],
            ),
          );
          return;
        }
        if (observePath && path.startsWith('/instance/connect/')) {
          res.end(JSON.stringify(latestQr));
          return;
        }
        res.end(
          JSON.stringify(
            path === '/instance/fetchInstances'
              ? []
              : path.startsWith('/webhook/set/')
                ? { enabled: true }
                : path.startsWith('/proxy/set/')
                  ? proxySetBody
                  : path.startsWith('/proxy/find/')
                    ? proxyFindBody
                    : responseBody,
          ),
        );
      };
      if (delays[path]) {
        const timer = setTimeout(respond, delays[path]);
        res.once('close', () => clearTimeout(timer));
      } else respond();
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    providerUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    peer = undefined;
    observePath = undefined;
    session = undefined;
    latestQr = { base64: 'current-qr', code: 'current-code' };
    responseBody = { base64: 'fixture-qr-must-not-be-logged' };
    proxySetBody = { enabled: true };
    proxyFindBody = null;
    responseStatus = 200;
    responseStatuses = {};
    responseHeaders = {};
    hang = false;
    delays = {};
    stalledPaths = new Set();
    calls = [];
    requestBodies = {};
    started = new Promise((resolve) => {
      onStarted = resolve;
    });
    closed = new Promise((resolve) => {
      onClosed = resolve;
    });
    audit = jest.fn();
    terminalLog = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    warningLog = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    values = {
      PROXY_TIMEOUT_MS: legacyTimeoutMs,
      PROXY_MAX_RETRIES: 1,
      QR_REQUEST_TIMEOUT_MS: 2000,
      QR_PROVIDER_TIMEOUT_MS: 250,
      CIRCUIT_BREAKER_THRESHOLD: 5,
      CIRCUIT_BREAKER_RESET_MS: 30000,
      ENCRYPTION_KEY: 'a'.repeat(64),
    };
    prisma = {
      $transaction: jest.fn((work: (tx: unknown) => unknown) => work(prisma)),
      product: {
        findUnique: jest.fn().mockResolvedValue({
          ...product,
          id: product.productId,
          allocationMode: 'legacy',
          allocationRevision: 1,
        }),
      },
      productEvolution: { createMany: jest.fn() },
      instance: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'hub-created' }),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      productDefaultWebhook: { findUnique: jest.fn().mockResolvedValue(null) },
      productDefaultProxy: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    app = await application();
    hubUrl = await app.getUrl();
    terminalLog.mockClear();
  });

  async function application(shared?: PrismaService) {
    const module = await Test.createTestingModule({
      controllers: [InstanceController, AdminInstancesController],
      providers: [
        InstanceService,
        EvolutionProvisioningService,
        { provide: EvolutionInventoryService, useValue: {} },
        AdminInstancesService,
        EvolutionHttpService,
        EvolutionAdapter,
        { provide: EvolutionMediaService, useValue: {} },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) => values[key],
            getOrThrow: (key: string) => values[key],
          },
        },
        {
          provide: PrismaService,
          useValue:
            shared ??
            provisionPersistence({
              vpsProvider: {
                findUnique: jest.fn().mockResolvedValue({
                  id: product.vpsProviderId,
                  configurationRevision: 1,
                  occupancyRevision: 1,
                  providerUrl,
                  providerApiKey: 'fixture-encrypted',
                  adapterType: 'evolution',
                  isActive: true,
                  maxInstances: null,
                  acceptingNewInstances: true,
                }),
              },
              ...prisma,
            }),
        },
        { provide: CacheService, useValue: { del: jest.fn() } },
        { provide: MessageService, useValue: {} },
        {
          provide: InstanceResolverService,
          useValue: {
            resolveById: jest.fn().mockResolvedValue({
              providerUrl,
              providerApiKey: 'fixture-key',
              vpsProviderId: product.vpsProviderId,
              instanceId: 'hub-fixture',
              instanceName: 'fixture',
              adapterType: 'evolution',
            }),
          },
        },
        {
          provide: AdapterResolverService,
          inject: [EvolutionAdapter],
          useFactory: (adapter: EvolutionAdapter) => ({
            resolve: () => adapter,
          }),
        },
        { provide: AuditService, useValue: { log: audit } },
        { provide: APP_FILTER, useClass: HttpExceptionFilter },
        { provide: APP_INTERCEPTOR, useClass: TimeoutInterceptor },
        { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
      ],
    })
      .overrideGuard(ApiKeyGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context
            .switchToHttp()
            .getRequest<{ product: typeof product }>().product = product;
          return true;
        },
      })
      .overrideGuard(RateLimitGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(JwtGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const server = module.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
      { logger: false },
    );
    server.setGlobalPrefix('api/v1');
    await server.listen(0, '127.0.0.1');
    return server;
  }

  afterEach(async () => {
    upstream.closeAllConnections();
    await peer?.close();
    await app.close();
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
  });

  describe('retomada de create QR no Data Plane', () => {
    const create = '/instance/create';
    const url = '/api/v1/instance/create';
    const name = 'fixture';
    const payload = {
      instanceName: name,
      qrcode: true,
      token: 'fixture-token',
      integration: 'WHATSAPP-BAILEYS',
      extension: { b: 2, a: 1 },
    };
    const retry = {
      extension: { a: 1, b: 2 },
      integration: payload.integration,
      qrcode: true,
      token: payload.token,
      instanceName: name,
    };
    let db: PrismaService;
    let second: NestFastifyApplication;
    async function setup(path = create) {
      db = app.get(PrismaService);
      enableDeliveryFixture(db);
      observePath = path;
      values.QR_CREATE_RESUME_PRODUCT_IDS = product.productId;
      values.QR_CREATE_RESUME_WINDOW_MS = 30000;
      values.QR_REQUEST_TIMEOUT_MS = 6000;
      values.QR_PROVIDER_TIMEOUT_MS = 4800;
      responseBody = {
        instance: {
          instanceName: name,
          instanceId: 'remote-created',
          status: 'connecting',
        },
        qrcode: { base64: 'old-qr' },
      };
      session = {
        id: 'remote-created',
        instanceName: name,
        status: 'connecting',
      };
      delays[path] = 240;
      second = peer = await application(db);
    }
    const send = (value: Record<string, unknown> = retry) =>
      second.inject({ method: 'POST', url, payload: value });
    const ticket = () =>
      db.instanceProvisioning.findUniqueOrThrow({
        where: { id: 'intent-fixture' },
      });
    const delivery = () =>
      db.qrCreateDelivery.findUniqueOrThrow({
        where: { provisioningId: 'intent-fixture' },
      });
    async function until(check: () => Promise<boolean>) {
      for (let i = 0; i < 150; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('Timeout waiting for HTTP test state');
    }
    async function interrupt(path = url) {
      const caller = httpRequest(hubUrl + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      caller.on('error', () => undefined);
      caller.end(JSON.stringify(payload));
      await started;
      caller.destroy();
      await until(() =>
        Promise.resolve(
          audit.mock.calls.some(
            ([entry]) => (entry as { statusCode: number }).statusCode === 499,
          ),
        ),
      );
    }
    function singleCreate() {
      expect(calls.filter((x) => x === create)).toHaveLength(1);
      expect(
        calls.filter((x) => x.startsWith('/instance/delete/')),
      ).toHaveLength(0);
      expect(db.instance.create).toHaveBeenCalledTimes(1);
      expect(db.instanceProvisioning.create).toHaveBeenCalledTimes(1);
    }
    it('preserves a 10s disconnect, accepts a retry at 12s and returns the 14s result over HTTP', async () => {
      await setup();
      values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
      values.QR_CREATE_400_GENERATION =
        '2.3.7:275c23ec-49b3-42ea-886c-abb098a600de';
      values.QR_CREATE_RELEASE_500_PRODUCT_IDS = product.productId;
      delays[create] = 14000;
      values.QR_REQUEST_TIMEOUT_MS = 60000;
      values.QR_PROVIDER_TIMEOUT_MS = 50000;
      const start = Date.now();
      const at = (ms: number) =>
        new Promise<void>((resolve) =>
          setTimeout(resolve, Math.max(0, start + ms - Date.now())),
        );
      const first = httpRequest(hubUrl + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      first.on('error', () => undefined);
      first.end(JSON.stringify(payload));
      await started;
      await at(10000);
      first.destroy();
      await at(12000);
      expect((await ticket()).state).toBe('creating');
      expect((await delivery()).state).toBe('abandoned');
      const peerUrl = await second.getUrl();
      const list = await fetch(
        peerUrl + '/api/v1/instance/list?instance_name=fixture',
      );
      expect(await list.json()).toEqual([]);
      const result = await fetch(peerUrl + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(retry),
        signal: AbortSignal.timeout(10000),
      });
      expect(result.status).toBe(201);
      expect(await result.json()).toMatchObject({
        instanceId: 'remote-created',
        hubId: 'hub-created',
        qrcode: latestQr,
      });
      expect(Date.now() - start).toBeGreaterThanOrEqual(14000);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 499,
          errorMsg: 'client_disconnected',
        }),
      );
      expect(audit).not.toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 409 }),
      );
      expect((await ticket()).state).toBe('committed');
      await until(async () => (await delivery()).state === 'delivered');
      singleCreate();
    }, 26000);
    it('waits for the abandonment record when a retry races with the disconnect', async () => {
      await setup();
      const update = db.qrCreateDelivery.updateMany;
      (update as jest.Mock).mockImplementationOnce(async (args: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return update(args as Parameters<typeof update>[0]);
      });
      await interrupt();
      expect((await send()).statusCode).toBe(201);
      singleCreate();
    });
    it.each([false, true])(
      'repairs a failed abandonment write even when failure follows commit (%s)',
      async (late) => {
        await setup();
        let reject!: (e: Error) => void;
        const pending = new Promise<never>((_, fail) => {
          reject = fail;
        });
        const updates = db.qrCreateDelivery.updateMany as jest.Mock;
        updates.mockImplementationOnce(() => pending);
        await interrupt();
        if (late)
          await until(async () => (await ticket()).state === 'committed');
        reject(new Error('temporary failure'));
        await until(async () => (await delivery()).state === 'abandoned');
        const result = await send();
        expect(result.statusCode).toBe(201);
        expect(result.json()).toMatchObject({
          qrcode: latestQr,
          hubId: 'hub-created',
        });
        expect((await send()).statusCode).toBe(409);
        const marks = (
          updates.mock.calls as [
            { data: { state?: string; abandonedAt?: Date } },
          ][]
        ).filter(([x]) => x.data.state === 'abandoned');
        expect(marks).toHaveLength(2);
        expect(marks[0][0].data.abandonedAt).toEqual(
          marks[1][0].data.abandonedAt,
        );
        singleCreate();
      },
    );
    it('keeps the confirmed binding when both attempts to record abandonment fail', async () => {
      await setup();
      const updates = db.qrCreateDelivery.updateMany as jest.Mock;
      const write = updates.getMockImplementation() as (
        args: unknown,
      ) => Promise<unknown>;
      let attempts = 0;
      updates.mockImplementation((args: { data: { state?: string } }) => {
        if (args.data.state === 'abandoned') {
          attempts++;
          return Promise.reject(new Error('write unavailable'));
        }
        return write(args);
      });
      await interrupt();
      await until(async () => (await ticket()).state === 'committed');
      expect((await send()).statusCode).toBe(409);
      expect(attempts).toBe(2);
      expect((await delivery()).state).toBe('pending');
      singleCreate();
    });
    it.each(['closed', 'changed', 'expired', 'sent'])(
      'fences a pre-write disconnect on the second socket (%s)',
      async (mode) => {
        await setup();
        await interrupt();
        await until(async () => (await ticket()).state === 'committed');
        const original = await delivery();
        const updates = db.qrCreateDelivery.updateMany as jest.Mock;
        const write = updates.getMockImplementation() as (
          args: unknown,
        ) => Promise<unknown>;
        let signal!: () => void;
        const writing = new Promise<void>((resolve) => {
          signal = resolve;
        });
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
          release = resolve;
        });
        updates
          .mockImplementationOnce(write)
          .mockImplementationOnce(async (args: unknown) => {
            const result = await write(args);
            signal();
            await wait;
            return result;
          });
        const caller = httpRequest((await second.getUrl()) + url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        });
        caller.on('error', () => undefined);
        caller.end(JSON.stringify(retry));
        await writing;
        caller.destroy();
        await until(() =>
          Promise.resolve(
            (audit.mock.calls as [{ statusCode: number }][]).filter(
              ([x]) => x.statusCode === 499,
            ).length === 2,
          ),
        );
        if (mode !== 'closed')
          await write({
            where: { provisioningId: original.provisioningId },
            data:
              mode === 'expired'
                ? { expiresAt: new Date(0) }
                : mode === 'sent'
                  ? { state: 'delivered' }
                  : { encryptedResult: 'different-reader' },
          });
        release();
        await until(() => Promise.resolve(updates.mock.calls.length >= 5));
        if (mode === 'closed') {
          const restored = await delivery();
          expect(restored).toEqual(original);
          latestQr = { code: 'new-current-code' };
          expect((await send()).json()).toMatchObject({
            qrcode: latestQr,
            hubId: 'hub-created',
          });
          expect(calls.filter((x) => x.includes('/connect/'))).toHaveLength(2);
        } else {
          expect((await delivery()).state).toBe(
            mode === 'sent' ? 'delivered' : 'writing',
          );
          expect((await send()).statusCode).toBe(409);
        }
        singleCreate();
      },
    );
    it('keeps a confirmed instance when the caller never retries and resumption is disabled', async () => {
      await setup();
      await interrupt();
      await until(async () => (await ticket()).state === 'committed');
      expect((await delivery()).state).toBe('abandoned');
      expect(calls).not.toContain('/instance/connect/fixture');
      values.QR_CREATE_RESUME_PRODUCT_IDS = '';
      expect((await send()).statusCode).toBe(409);
      expect((await ticket()).state).toBe('committed');
      singleCreate();
    });
    it('reconciles a lost executor after saving a remote ID, even with a client token', async () => {
      await setup();
      values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
      values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
      (db.instance.create as jest.Mock).mockRejectedValueOnce(
        new Error('Interrupted local write'),
      );
      await interrupt();
      await until(async () => (await ticket()).state === 'uncertain');
      const recovery = new EvolutionRecoveryService(
        db,
        second.get(EvolutionProvisioningService),
        second.get(EvolutionInventoryService),
        second.get(AdapterResolverService),
        second.get(ConfigService),
      );
      await recovery.recover('intent-fixture');
      expect((await ticket()).state).toBe('uncertain');
      await db.instanceProvisioning.update({
        where: { id: 'intent-fixture' },
        data: { leaseExpiresAt: new Date(0) },
      });
      await recovery.recover('intent-fixture');
      expect((await ticket()).state).toBe('committed');
      const result = await send();
      expect(result.statusCode).toBe(201);
      expect(result.json()).toMatchObject({
        instanceId: 'remote-created',
        qrcode: latestQr,
      });
      expect(calls.filter((x) => x === create)).toHaveLength(1);
      expect(db.instanceProvisioning.create).toHaveBeenCalledTimes(1);
    });
    it('does not continue a request that disconnected while looking up the inventory', async () => {
      await setup('/instance/fetchInstances');
      await interrupt();
      expect(calls).not.toContain(create);
      expect(db.instanceProvisioning.create).not.toHaveBeenCalled();
      expect((await send()).statusCode).toBe(201);
      singleCreate();
    });
    it('joins across two Hub apps, including list by name, concurrent clicks and QR rotation', async () => {
      await setup();
      await interrupt();
      const list = await second.inject({
        method: 'GET',
        url: '/api/v1/instance/list?instance_name=fixture',
      });
      expect(list.json()).toEqual([]);
      const results = await Promise.all([send(), send()]);
      for (const result of results) {
        expect(result.statusCode).toBe(201);
        expect(result.json()).toEqual({
          hubId: 'hub-created',
          instanceId: 'remote-created',
          instanceName: name,
          status: 'connecting',
          qrcode: latestQr,
        });
      }
      singleCreate();
      expect(
        calls.filter((x) => x === '/instance/connect/fixture'),
      ).toHaveLength(1);
      expect((await ticket()).state).toBe('committed');
      expect((await send()).statusCode).toBe(409);
      expect(JSON.stringify(await delivery())).not.toContain('current-qr');
      expect(JSON.stringify(terminalLog.mock.calls)).not.toContain(
        'current-qr',
      );
    });
    it('replays after lost delivery during proxy setup without applying defaults twice', async () => {
      await setup('/proxy/set/fixture');
      const stored = {
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
      };
      prisma.productDefaultProxy.findUnique.mockResolvedValue(stored);
      proxyFindBody = { instanceName: name, proxy: stored };
      await interrupt();
      await until(async () => (await ticket()).state === 'committed');
      const list = await second.inject({
        method: 'GET',
        url: '/api/v1/instance/list?instance_name=fixture',
      });
      expect(list.json()).toHaveLength(1);
      const result = await send();
      expect(result.statusCode).toBe(201);
      expect(result.json()).toMatchObject({ proxy: stored, qrcode: latestQr });
      expect(calls.filter((x) => x === '/proxy/set/fixture')).toHaveLength(1);
      singleCreate();
    });
    it('keeps ordinary concurrent and delivered duplicates as conflicts', async () => {
      await setup();
      const original = app
        .inject({ method: 'POST', url, payload })
        .then((r) => r.statusCode);
      await started;
      expect((await send()).statusCode).toBe(409);
      expect(await original).toBe(201);
      expect((await send()).statusCode).toBe(409);
      expect((await delivery()).state).toBe('delivered');
      expect((await delivery()).encryptedResult).toBeNull();
      singleCreate();
    });
    it('does not share between different requests or extend the delivery window', async () => {
      await setup();
      await interrupt();
      await until(async () => (await ticket()).state === 'committed');
      for (const other of [
        { token: 'different' },
        { integration: 'OTHER' },
        { extension: { a: 1, b: 3 } },
        { qrcode: false },
      ]) {
        expect((await send({ ...payload, ...other })).statusCode).toBe(409);
      }
      await db.qrCreateDelivery.updateMany({
        where: { provisioningId: 'intent-fixture' },
        data: { expiresAt: new Date(0) },
      });
      expect((await send()).statusCode).toBe(409);
      expect(calls).not.toContain('/instance/connect/fixture');
      singleCreate();
    });
    it.each(['replaced', 'connected', 'absent', 'ambiguous'])(
      'refuses a %s session or delivery',
      async (mode) => {
        await setup();
        await interrupt();
        await until(async () => (await ticket()).state === 'committed');
        if (mode === 'replaced') session!.id = 'replacement';
        if (mode === 'connected') session!.status = 'open';
        if (mode === 'absent') session = undefined;
        if (mode === 'ambiguous')
          await db.qrCreateDelivery.updateMany({
            where: { provisioningId: 'intent-fixture' },
            data: { state: 'ambiguous' },
          });
        expect([404, 409]).toContain((await send()).statusCode);
        expect(calls).not.toContain('/instance/connect/fixture');
        singleCreate();
      },
    );
    it('retains the admission after a second abandonment, without restarting the create', async () => {
      await setup();
      await interrupt();
      const caller = httpRequest((await second.getUrl()) + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      caller.on('error', () => undefined);
      caller.end(JSON.stringify(retry));
      await until(() =>
        Promise.resolve(
          JSON.stringify(terminalLog.mock.calls).includes('qr_create_joined'),
        ),
      );
      caller.destroy();
      await until(async () => (await ticket()).state === 'committed');
      expect((await send()).statusCode).toBe(201);
      singleCreate();
    });
    it('does not invent success when the provider has no QR', async () => {
      await setup();
      await interrupt();
      latestQr = { instance: { state: 'open' } };
      expect((await send()).statusCode).toBe(502);
      singleCreate();
    });
    it('does not publish a QR if the remote identity changes while reading it', async () => {
      await setup();
      await interrupt();
      delays['/instance/connect/fixture'] = 150;
      const pending = send().then((result) => result.statusCode);
      await until(() =>
        Promise.resolve(calls.includes('/instance/connect/fixture')),
      );
      session!.id = 'different-id';
      expect(await pending).toBe(409);
      singleCreate();
    });
    it('retains the first provider timeout without extending the original deadline', async () => {
      await setup();
      values.QR_REQUEST_TIMEOUT_MS = 1550;
      values.QR_PROVIDER_TIMEOUT_MS = 400;
      delays[create] = 2000;
      await interrupt();
      values.QR_REQUEST_TIMEOUT_MS = 6000;
      const result = await send();
      expect(result.statusCode).toBe(408);
      expect(result.json()).toMatchObject({ error: 'REQUEST_TIMEOUT' });
      expect((await ticket()).state).toBe('uncertain');
      expect(calls.filter((path) => path === create)).toHaveLength(1);
      expect(db.instance.create).not.toHaveBeenCalled();
    });
    it('keeps an in-flight create alive when the product is switched off', async () => {
      await setup();
      await interrupt();
      values.QR_CREATE_RESUME_PRODUCT_IDS = '';
      await until(async () => (await ticket()).state === 'committed');
      expect((await send()).statusCode).toBe(409);
      singleCreate();
    });
    it('preserves the response of the required webhook and applies it only once', async () => {
      await setup();
      prisma.productDefaultWebhook.findUnique.mockResolvedValue({
        enabled: true,
        url: 'https://fixture.invalid',
        events: [],
      });
      await interrupt();
      const result = await send();
      expect(result.statusCode).toBe(201);
      expect(result.json()).toMatchObject({
        webhook: { enabled: true },
        qrcode: latestQr,
      });
      expect(
        calls.filter((path) => path.startsWith('/webhook/set/')),
      ).toHaveLength(1);
      singleCreate();
    });
    const records = (...loggers: jest.SpyInstance[]) =>
      loggers.flatMap((logger) =>
        (logger.mock.calls as unknown[][])
          .map(([entry]) => String(entry))
          .filter((line) => line.includes('scope=instance_create'))
          .map(parseConsoleEvent),
      );
    it('writes a single plain-text summary for a normal create and QR delivery', async () => {
      await setup();
      terminalLog.mockClear();
      warningLog.mockClear();
      delays[create] = 0;
      expect((await send()).statusCode).toBe(201);
      await until(async () => (await delivery()).state === 'delivered');
      const lines = (terminalLog.mock.calls as unknown[][]).map(([entry]) =>
        String(entry),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0].length).toBeLessThan(300);
      expect(parseConsoleEvent(lines[0])).toMatchObject({
        scope: 'instance_create',
        event: 'qr_request_finished',
        provisioningId: 'intent-fixture',
        statusCode: 201,
        durationMs: expect.any(Number) as unknown,
      });
      expect(lines[0]).not.toMatch(
        /fixture-token|current-qr|old-qr|fixture-key|timeoutMs|lastOperation/i,
      );
      expect(warningLog).not.toHaveBeenCalled();
      singleCreate();
    });
    it('traces abandonment and delivery on a different connection without exposing QR, token or name', async () => {
      await setup();
      await interrupt();
      expect((await send()).statusCode).toBe(201);
      await until(async () => (await delivery()).state === 'delivered');
      const events = records(terminalLog, warningLog);
      const first = events.find((e) => e.event === 'qr_create_abandoned');
      const last = events.find((e) => e.event === 'qr_create_replay_delivered');
      expect(first).toMatchObject({
        provisioningId: 'intent-fixture',
        level: 'WARN',
      });
      expect(last).toMatchObject({
        provisioningId: 'intent-fixture',
        level: 'INFO',
      });
      expect(first?.traceId).not.toBe(last?.traceId);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: 'qr_request_finished',
            statusCode: 499,
            traceId: first?.traceId,
            provisioningId: 'intent-fixture',
          }),
          expect.objectContaining({
            event: 'qr_request_finished',
            statusCode: 201,
            traceId: last?.traceId,
            provisioningId: 'intent-fixture',
          }),
          expect.objectContaining({
            event: 'provider_call_finished',
            operation: 'create',
            traceId: first?.traceId,
            clientDisconnected: true,
          }),
        ]),
      );
      expect(JSON.stringify(events)).not.toMatch(
        /fixture-token|current-qr|current-code|old-qr|fixture-key|instanceName/,
      );
      singleCreate();
    });
    describe('opt-in HTTP 500 verification and HTTP 400 isolation', () => {
      const inventory = '/instance/fetchInstances';
      async function fail(status = 500, mode = 'legacy-unlimited') {
        await setup();
        await freshInventory(mode);
        values.QR_CREATE_RELEASE_500_PRODUCT_IDS =
          'other, ' + product.productId;
        values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
        values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        session = undefined;
        delays[create] = 0;
        const success = responseBody;
        responseBody = { status, error: 'original provider error' };
        responseStatuses[create] = status;
        const result = await send();
        expect(result.statusCode).toBe(status);
        expect(result.json()).toEqual(responseBody);
        expect((await ticket()).state).toBe('uncertain');
        responseBody = success;
        responseStatuses[create] = 201;
      }
      const recoveryService = () =>
        new EvolutionRecoveryService(
          db,
          second.get(EvolutionProvisioningService),
          second.get(EvolutionInventoryService),
          second.get(AdapterResolverService),
          second.get(ConfigService),
        );
      const recover = async () => {
        const service = recoveryService();
        await db.instanceProvisioning.update({
          where: { id: 'intent-fixture' },
          data: { leaseExpiresAt: new Date(0) },
        });
        await service.recover('intent-fixture');
      };
      const afterDeadline = async () => {
        const row = await ticket();
        const evidence = readEvidence(row.outcomeEvidence);
        await db.instanceProvisioning.update({
          where: { id: row.id },
          data: {
            outcomeEvidence: {
              ...evidence,
              create: {
                ...evidence.create!,
                deadlineAt: new Date(0).toISOString(),
              },
            },
          },
        });
      };
      const absenceCount = async () =>
        readEvidence((await ticket()).outcomeEvidence).recovery?.absences;
      async function simulateReconciliation(disconnect = false) {
        await setup();
        values.QR_CREATE_RELEASE_500_PRODUCT_IDS = product.productId;
        values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
        values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        session = undefined;
        responseStatuses[create] = 500;
        responseBody = { status: 500, error: 'provider error' };
        const request = { ...retry, token: undefined };
        if (disconnect) {
          const caller = httpRequest(hubUrl + url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
          });
          caller.on('error', () => undefined);
          caller.end(JSON.stringify(request));
          await started;
          caller.destroy();
          await until(async () => (await ticket()).state === 'uncertain');
        } else {
          const result = await send(request);
          expect(result.statusCode).toBe(500);
          expect(result.json()).toEqual(responseBody);
        }
        const { token } = JSON.parse(requestBodies[create]) as {
          token: string;
        };
        session = {
          id: 'remote-created',
          instanceName: name,
          status: 'connecting',
          token,
        };
        if (!disconnect) expect((await send(request)).statusCode).toBe(503);
        await recover();
        expect((await ticket()).state).toBe('committed');
        expect((await delivery()).state).toBe(
          disconnect ? 'abandoned' : 'pending',
        );
        return request;
      }
      it.each([true, false])(
        'replays a confirmed 500 recovery without a new POST or a fabricated disconnect (disconnect=%s)',
        async (disconnect) => {
          const request = await simulateReconciliation(disconnect);
          const result = await send(request);
          expect(result.statusCode).toBe(201);
          expect(result.json()).toMatchObject({
            hubId: 'hub-created',
            instanceId: 'remote-created',
            qrcode: latestQr,
          });
          await until(async () => (await delivery()).state === 'delivered');
          expect(!!(await delivery()).abandonedAt).toBe(disconnect);
          expect((await send(request)).statusCode).toBe(409);
          singleCreate();
        },
      );
      it('restores a pending 500 delivery after QR lookup fails and shares a single reader across replicas', async () => {
        const request = await simulateReconciliation();
        const connect = '/instance/connect/' + name;
        responseStatuses[connect] = 503;
        expect((await send(request)).statusCode).toBe(503);
        expect((await delivery()).state).toBe('pending');
        responseStatuses[connect] = 200;
        delays[connect] = 180;
        const responses = await Promise.all([
          send(request),
          app.inject({ method: 'POST', url, payload: request }),
        ]);
        for (const r of responses) {
          expect(r.statusCode).toBe(201);
          expect(r.json()).toMatchObject({
            hubId: 'hub-created',
            instanceId: 'remote-created',
            qrcode: latestQr,
          });
        }
        expect(calls.filter((x) => x === connect)).toHaveLength(2);
        singleCreate();
      });
      it.each([
        'different-intent',
        'expired',
        'changed-id',
        'connected',
        'disabled',
        'ambiguous',
      ])('does not replay a 500 recovery for %s', async (mode) => {
        const request = await simulateReconciliation();
        if (mode === 'disabled') values.QR_CREATE_RELEASE_500_PRODUCT_IDS = '';
        if (mode === 'changed-id') session!.id = 'replacement';
        if (mode === 'connected') session!.status = 'open';
        if (mode === 'expired' || mode === 'ambiguous')
          await db.qrCreateDelivery.updateMany({
            where: { provisioningId: 'intent-fixture' },
            data:
              mode === 'expired'
                ? { expiresAt: new Date(0) }
                : { state: 'ambiguous' },
          });
        const next = await send(mode === 'different-intent' ? retry : request);
        expect(next.statusCode).toBe(409);
        expect(
          calls.some((path) => path.startsWith('/instance/connect/')),
        ).toBe(false);
        singleCreate();
      });
      async function freshInventory(mode: string) {
        if (mode === 'legacy-unlimited') return;
        const capacity = mode === 'capacity';
        values.EVOLUTION_ALLOCATION_ENABLED = true;
        values.EVOLUTION_INVENTORY_MAX_AGE_MS = 300000;
        values.EVOLUTION_HEALTH_MAX_AGE_MS = 180000;
        const original = await db.vpsProvider.findUniqueOrThrow({
          where: { id: product.vpsProviderId },
        });
        const provider = {
          ...original,
          maxInstances: 100,
          isHealthy: true,
          lastHealthAt: new Date(),
          inventoryStatus: 'ready',
          inventoryObservedAt: new Date(Date.now() - 145000),
          canonicalEndpoint: providerUrl,
          identityStatus: 'verified',
          inventoryRevision: 1,
        };
        (db.vpsProvider.findUnique as jest.Mock).mockResolvedValue(provider);
        (db.vpsProvider.findUniqueOrThrow as jest.Mock).mockResolvedValue({
          ...provider,
          vps: { isActive: true },
        });
        Object.assign(db.vpsProvider, {
          findMany: jest.fn().mockResolvedValue([]),
        });
        prisma.product.findUnique.mockResolvedValue({
          ...product,
          id: product.productId,
          allocationMode: capacity ? 'capacity' : 'legacy',
          allocationRevision: 1,
        });
        Object.assign(db.productEvolution, {
          findMany: jest.fn().mockResolvedValue([
            {
              productId: product.productId,
              vpsProviderId: product.vpsProviderId,
              acceptingNewInstances: true,
              allocationPriority: 1,
            },
          ]),
        });
        Object.assign(db.evolutionInventoryEntry, {
          findMany: jest.fn().mockResolvedValue([]),
        });
        Object.assign(db.instanceProvisioning, {
          findMany: jest.fn(async () => {
            const current = await ticket();
            return current &&
              ['reserved', 'creating', 'uncertain', 'cleanup_pending'].includes(
                current.state,
              )
              ? [current]
              : [];
          }),
        });
        Object.assign(db, {
          evolutionReconciliation: {
            findFirst: jest.fn().mockResolvedValue({
              result: { inventoryRevision: 1, absentInstanceIds: [] },
              collectionStartedAt: new Date(),
            }),
          },
        });
        const actual = new EvolutionInventoryService(
          db,
          second.get(AdapterResolverService),
          second.get(ConfigService),
        );
        Object.assign(second.get(EvolutionInventoryService), {
          isFresh: actual.isFresh.bind(actual),
          readOccupancy: actual.readOccupancy.bind(actual),
        });
      }
      describe('HTTP 400 recovery', () => {
        const generation = '2.3.7:275c23ec-49b3-42ea-886c-abb098a600de';
        const invalid = { ...retry, alwaysOnline: 'yes' };
        const validation = {
          status: 400,
          error: 'Bad Request',
          response: { message: [['alwaysOnline is not of a type(s) boolean']] },
        };
        const relay = jest.fn();
        let errorLog: jest.SpyInstance;
        async function submit(
          body: unknown = validation,
          mode = 'legacy-unlimited',
          enabled = true,
          beforeSend?: () => void,
        ) {
          await setup();
          await freshInventory(mode);
          values.QR_CREATE_RELEASE_500_PRODUCT_IDS = product.productId;
          values.QR_CREATE_400_GENERATION = generation;
          if (enabled)
            values.QR_CREATE_RELEASE_400_PRODUCT_IDS =
              'another, ' + product.productId;
          values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
          values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
          Object.assign(db, {
            pendingRelayEvent: {
              findFirst: relay.mockReset().mockResolvedValue(null),
            },
          });
          errorLog = jest
            .spyOn(Logger.prototype, 'error')
            .mockImplementation(() => undefined);
          delays[create] = 0;
          session = undefined;
          responseStatuses[create] = 400;
          responseBody = body;
          beforeSend?.();
          const response = await send(invalid);
          expect(response.statusCode).toBe(400);
          expect(response.json()).toEqual(body);
          expect((await ticket()).state).toBe('uncertain');
          expect(calls.filter((x) => x === create)).toHaveLength(1);
        }
        const result = async () =>
          readEvidence((await ticket()).outcomeEvidence);

        const resolution = () =>
          new ProvisioningResolutionService(
            db,
            second.get(EvolutionProvisioningService),
            recoveryService(),
            second.get(AdapterResolverService),
            second.get(ConfigService),
          );

        it.each([true, false])(
          'keeps the inspection veto when an older recovery finishes (expired=%s)',
          async (expired) => {
            await submit();
            values.PROXY_TIMEOUT_MS = 10000;
            if (expired) await afterDeadline();
            const adapter = second.get(EvolutionAdapter);
            const fetch = adapter.fetchInstances.bind(adapter);
            let inspection:
              | Awaited<ReturnType<ProvisioningResolutionService['inspect']>>
              | undefined;
            jest
              .spyOn(adapter, 'fetchInstances')
              .mockImplementationOnce(async (ctx) => {
                const absent = await fetch(ctx);
                session = {
                  instanceName: name,
                  id: 'seen-by-admin',
                  status: 'open',
                };
                inspection = await resolution().inspect(
                  product.vpsProviderId,
                  'intent-fixture',
                );
                session = undefined;
                return absent;
              });
            await recover();
            expect(inspection).toMatchObject({
              remote: { providerInstanceId: 'seen-by-admin' },
            });
            if (!expired) await afterDeadline();
            await recover();
            expect((await ticket()).state).toBe('uncertain');
            expect((await result()).http400).toMatchObject({
              decision: 'keep_reserved',
              generation: null,
              blocker: 'admin_inspection',
              seenBefore: true,
            });
            expect(db.qrCreateDelivery.deleteMany).not.toHaveBeenCalled();
            expect(calls.filter((x) => x === create)).toHaveLength(1);
          },
        );

        function incoming(
          eventCreate: jest.Mock,
          authenticated: boolean,
          candidates?: Awaited<ReturnType<typeof ticket>>[],
        ) {
          Object.assign(db.instanceProvisioning, {
            findMany: jest.fn(
              () => candidates ?? ticket().then((row) => [row]),
            ),
          });
          Object.assign(db.pendingRelayEvent, { create: eventCreate });
          Object.assign(db.vpsProvider, {
            findMany: jest
              .fn()
              .mockResolvedValue(
                candidates?.map((row) => ({ id: row.vpsProviderId })) ?? [
                  { id: product.vpsProviderId },
                ],
              ),
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          });
          const ingress = new RelayIngressService(
            db,
            second.get(ConfigService),
            {} as Queue,
          );
          const body = { instance: name, event: 'connection.update' };
          if (authenticated) {
            (db.vpsProvider.findUnique as jest.Mock).mockResolvedValueOnce({
              id: product.vpsProviderId,
              adapterType: 'evolution',
              callbackTokenEncrypted: 'fixture-encrypted',
            });
            return ingress.receiveAuthenticated(
              product.vpsProviderId,
              'fixture-key',
              body,
            );
          }
          return ingress.receiveLegacy('evolution', body, {
            ip: '127.0.0.1',
            headers: {},
          });
        }

        it.each([true, false])(
          'prevents release before webhook persistence finishes (authenticated=%s)',
          async (authenticated) => {
            await submit();
            await afterDeadline();
            let finish!: () => void;
            const delayed = new Promise<void>((resolve) => {
              finish = resolve;
            });
            const insert = jest.fn(() => delayed);
            const event = incoming(insert, authenticated);
            try {
              await until(() =>
                Promise.resolve(insert.mock.calls.length === 1),
              );
              await recover();
              expect((await ticket()).state).toBe('uncertain');
              expect((await result()).http400).toMatchObject({
                generation: null,
                blocker: 'pending_webhook',
                decision: 'keep_reserved',
              });
              expect(insert.mock.calls).toMatchObject([
                [
                  {
                    data: {
                      state: 'waiting',
                      originEvidence: {
                        provisioningId: 'intent-fixture',
                      },
                    },
                  },
                ],
              ]);
            } finally {
              finish();
              await event;
            }
            await recover();
            expect((await ticket()).state).toBe('uncertain');
            expect(db.qrCreateDelivery.deleteMany).not.toHaveBeenCalled();
          },
        );

        it('keeps a webhook veto across a failed write and a new recovery executor', async () => {
          await submit();
          await afterDeadline();
          const insert = jest
            .fn()
            .mockRejectedValue(new Error('write interrupted'));
          await expect(incoming(insert, true)).rejects.toThrow(
            'write interrupted',
          );
          await recover();
          expect((await result()).http400?.blocker).toBe('pending_webhook');
          expect((await ticket()).state).toBe('uncertain');
        });

        it('does not overwrite an ingress veto with an older absence or stale log reason', async () => {
          await submit();
          const adapter = second.get(EvolutionAdapter);
          const fetch = adapter.fetchInstances.bind(adapter);
          const insert = jest.fn().mockResolvedValue({});
          jest
            .spyOn(adapter, 'fetchInstances')
            .mockImplementationOnce(async (ctx) => {
              const rows = await fetch(ctx);
              await incoming(insert, false);
              return rows;
            });
          await recover();
          expect(insert).toHaveBeenCalledTimes(1);
          expect(records(warningLog)).toContainEqual(
            expect.objectContaining({
              event: 'evolution_provisioning_pending',
              reason: 'pending_webhook',
            }),
          );
          await afterDeadline();
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect((await result()).http400?.blocker).toBe('pending_webhook');
        });

        it('keeps an ambiguous legacy event unbound and protects the matching 400', async () => {
          await submit();
          await afterDeadline();
          const row = await ticket();
          const insert = jest.fn().mockResolvedValue({});
          await incoming(insert, false, [
            row,
            {
              ...row,
              id: 'other',
              vpsProviderId: 'different-provider',
              outcomeEvidence: null,
            },
          ]);
          expect(insert.mock.calls).toMatchObject([
            [{ data: { state: 'retained', errorCode: 'identity_unproven' } }],
          ]);
          expect(insert.mock.calls[0]).not.toHaveProperty(
            '0.data.originEvidence.provisioningId',
          );
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect((await result()).http400?.blocker).toBe('pending_webhook');
        });

        it('does not associate a callback or inspect a closed ticket from a stale read', async () => {
          await submit();
          await afterDeadline();
          const stale = await ticket();
          await recover();
          expect((await ticket()).state).toBe('released');
          (
            db.instanceProvisioning.findFirst as jest.Mock
          ).mockResolvedValueOnce(stale);
          await expect(
            resolution().inspect(product.vpsProviderId, stale.id),
          ).rejects.toMatchObject({ status: 409 });
          const insert = jest.fn().mockResolvedValue({});
          await incoming(insert, false, [stale]);
          expect(insert.mock.calls).toMatchObject([
            [
              {
                data: {
                  state: 'retained',
                  errorCode: 'identity_unproven',
                },
              },
            ],
          ]);
          expect(insert.mock.calls[0]).not.toHaveProperty(
            '0.data.originEvidence.provisioningId',
          );
          expect((await ticket()).state).toBe('released');
        });

        it.each(['reserved', 'creating'])(
          'keeps a webhook received while %s through the original 400',
          async (stage) => {
            const insert = jest.fn().mockResolvedValue({});
            await submit(validation, 'legacy-unlimited', true, () => {
              const service = second.get(EvolutionProvisioningService);
              if (stage === 'reserved') {
                const dispatch = service.markCreating.bind(service);
                jest
                  .spyOn(service, 'markCreating')
                  .mockImplementationOnce(async (...args) => {
                    (
                      db.qrCreateDelivery.findUnique as jest.Mock
                    ).mockResolvedValueOnce({
                      provisioning: { product: { allocationRevision: 1 } },
                    });
                    await incoming(insert, false);
                    return dispatch(...args);
                  });
              } else {
                const record = service.recordOutcome.bind(service);
                jest
                  .spyOn(service, 'recordOutcome')
                  .mockImplementationOnce(async (...args) => {
                    await incoming(insert, false);
                    return record(...args);
                  });
              }
            });
            expect(insert).toHaveBeenCalledTimes(1);
            await afterDeadline();
            await recover();
            expect((await result()).http400).toMatchObject({
              reason: 'invalid_parameter',
              generation: null,
              blocker: 'pending_webhook',
            });
            expect((await ticket()).state).toBe('uncertain');
          },
        );

        it.each(['off', 'observe', 'unknown', '500'])(
          'adds no webhook transaction outside an eligible release (%s)',
          async (mode) => {
            if (mode === 'observe')
              values.QR_CREATE_OBSERVE_400_PRODUCT_IDS = product.productId;
            if (mode === '500') {
              values.QR_CREATE_400_GENERATION = generation;
              values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
              await fail(500);
              Object.assign(db, {
                pendingRelayEvent: {
                  findFirst: relay.mockReset().mockResolvedValue(null),
                },
              });
            } else
              await submit(
                mode === 'unknown' ? {} : validation,
                'legacy-unlimited',
                mode !== 'off',
              );
            const before = await ticket();
            const insert = jest.fn().mockResolvedValue({});
            (db.$transaction as jest.Mock).mockClear();
            await incoming(insert, false);
            expect(db.$transaction).not.toHaveBeenCalled();
            expect(insert.mock.calls).toMatchObject([
              [
                {
                  data: {
                    state: 'waiting',
                    originEvidence: { provisioningId: before.id },
                  },
                },
              ],
            ]);
            expect(await ticket()).toEqual(before);
          },
        );
        it.each(['legacy-unlimited', 'legacy-limited', 'capacity'])(
          'keeps unknown 400 reserved across empty reads (%s)',
          async (mode) => {
            await submit(
              {
                status: 400,
                error: 'Bad Request',
                response: { message: ['private-error-text'] },
              },
              mode,
            );
            await afterDeadline();
            const start = calls.length;
            for (let i = 0; i < 5; i++) await recover();
            expect(await result()).toMatchObject({
              create: {
                status: 400,
                result: 'unknown',
                code: 'upstream_unclassified',
              },
              recovery: { code: 'remote_absent_outcome_unknown' },
              http400: {
                reason: 'unknown',
                shape: 'native',
                presence: 'absent',
                seenBefore: false,
                blocker: 'unknown_rejection',
                decision: 'keep_reserved',
              },
            });
            expect(
              JSON.stringify((await ticket()).outcomeEvidence),
            ).not.toContain('private-error-text');
            expect((await send(invalid)).statusCode).toBe(409);
            expect(calls.slice(start)).toEqual(Array(5).fill(inventory));
            expect(relay).not.toHaveBeenCalled();
            expect(db.instance.create).not.toHaveBeenCalled();
          },
        );
        it.each(['legacy-unlimited', 'legacy-limited', 'capacity'])(
          'releases proven schema rejection once after the deadline (%s)',
          async (mode) => {
            await submit(validation, mode);
            await recover();
            expect((await result()).http400?.blocker).toBe('before_deadline');
            expect((await send(invalid)).statusCode).toBe(409);
            await afterDeadline();
            const start = calls.length;
            await recover();
            expect(calls.slice(start)).toEqual([inventory]);
            expect(await ticket()).toMatchObject({
              state: 'released',
              leaseOwner: null,
              linkProductId: null,
              linkVpsProviderId: null,
              encryptedRequest: null,
              errorCode: 'upstream_unclassified',
            });
            expect(await result()).toMatchObject({
              create: { status: 400, code: 'upstream_unclassified' },
              http400: {
                decision: 'released',
                presence: 'absent',
                field: 'alwaysOnline',
                reason: 'invalid_parameter',
              },
            });
            expect((await result()).http400?.blocker).toBeUndefined();
            expect(
              await db.qrCreateDelivery.findUnique({
                where: { provisioningId: 'intent-fixture' },
              }),
            ).toBeNull();
            await recover();
            expect(db.qrCreateDelivery.deleteMany).toHaveBeenCalledTimes(1);
            expect(db.instance.create).not.toHaveBeenCalled();
            expect(calls.filter((x) => x === create)).toHaveLength(1);
            expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
            responseStatuses[create] = 201;
            responseBody = {
              instance: {
                instanceName: name,
                instanceId: 'after-release',
                status: 'connecting',
              },
              qrcode: latestQr,
            };
            expect(
              (await send({ ...retry, alwaysOnline: true })).statusCode,
            ).toBe(201);
            expect(calls.filter((x) => x === create)).toHaveLength(2);
          },
        );
        it.each([
          'observe',
          'disabled',
          'generation',
          'partial',
          'inconsistent',
          'nested_name',
          'nested_id',
          'webhook',
          'relay',
          'ambiguous_delivery',
          'expired_owner',
          'changed_provider',
          'interrupted',
          'unverified',
        ] as const)('blocks release on %s', async (scenario) => {
          if (scenario === 'observe')
            values.QR_CREATE_OBSERVE_400_PRODUCT_IDS = product.productId;
          await submit();
          await afterDeadline();
          if (scenario === 'disabled')
            values.QR_CREATE_RELEASE_400_PRODUCT_IDS = '';
          if (scenario === 'generation')
            values.QR_CREATE_400_GENERATION =
              '2.3.7:275c23ec-49b3-42ea-886c-abb098a600df';
          if (scenario === 'unverified') values.QR_CREATE_400_GENERATION = '';
          if (scenario === 'partial') responseStatuses[inventory] = 206;
          if (scenario === 'inconsistent')
            session = Object.assign(
              { instanceName: 'other', status: 'open', id: 'one' },
              { name, instanceId: 'two' },
            );
          if (scenario === 'nested_name' || scenario === 'nested_id')
            session = Object.assign(
              { instanceName: 'other', status: 'open', id: 'one' },
              {
                instance: scenario === 'nested_name' ? { name } : { id: 'two' },
              },
            );
          if (scenario === 'webhook')
            relay.mockResolvedValue({ id: 'waiting-event' });
          if (scenario === 'relay')
            prisma.product.findUnique.mockResolvedValue({
              ...product,
              id: product.productId,
              allocationMode: 'legacy',
              allocationRevision: 1,
              hubRelay: true,
            });
          if (scenario === 'ambiguous_delivery')
            await db.qrCreateDelivery.updateMany({
              where: { provisioningId: 'intent-fixture' },
              data: { state: 'ambiguous' },
            });
          if (scenario === 'changed_provider') {
            const host = await db.vpsProvider.findUniqueOrThrow({
              where: { id: product.vpsProviderId },
            });
            (db.vpsProvider.findUnique as jest.Mock).mockResolvedValue({
              ...host,
              configurationRevision: 2,
            });
          }
          if (scenario === 'expired_owner')
            await db.instanceProvisioning.update({
              where: { id: 'intent-fixture' },
              data: { leaseOwner: 'lost' },
            });
          if (scenario === 'interrupted') responseStatuses[inventory] = 503;
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect((await result()).http400?.blocker).toBe(
            {
              observe: 'observe_only',
              disabled: 'policy_changed',
              generation: 'policy_changed',
              partial: 'partial_inventory',
              inconsistent: 'identity_conflict',
              nested_name: 'identity_conflict',
              nested_id: 'identity_conflict',
              webhook: 'pending_webhook',
              relay: 'relay_unconfirmed',
              ambiguous_delivery: 'delivery_conflict',
              expired_owner: 'verification_interrupted',
              changed_provider: 'destination_changed',
              interrupted: 'recovery_failed',
              unverified: 'policy_changed',
            }[scenario],
          );
          if (
            [
              'observe',
              'disabled',
              'generation',
              'webhook',
              'inconsistent',
              'nested_name',
              'nested_id',
              'unverified',
            ].includes(scenario)
          ) {
            values.QR_CREATE_OBSERVE_400_PRODUCT_IDS = '';
            values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
            values.QR_CREATE_400_GENERATION = generation;
            session = undefined;
            await recover();
            if (scenario === 'webhook')
              expect((await result()).http400?.blocker).toBe('pending_webhook');
            expect((await ticket()).state).toBe('uncertain');
          }
          expect(db.qrCreateDelivery.deleteMany).not.toHaveBeenCalled();
          expect(calls.filter((x) => x === create)).toHaveLength(1);
        });
        it('does not confuse activation of a different product or a prefix with opt-in', async () => {
          values.QR_CREATE_RELEASE_400_PRODUCT_IDS =
            'other,' + product.productId + '-copy';
          values.QR_CREATE_OBSERVE_400_PRODUCT_IDS = 'other';
          await submit(validation, 'legacy-unlimited', false);
          expect((await result()).http400).toBeUndefined();
        });
        it('logs a sanitized creation reason and the decision without raw data', async () => {
          await submit({
            status: 400,
            error: 'Bad Request',
            response: {
              message: ['This name "private-text" is already in use.'],
            },
          });
          await afterDeadline();
          await recover();
          const events = records(terminalLog, warningLog, errorLog);
          expect(events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                event: 'instance_create_failed',
                upstreamStatusCode: 400,
                reason: 'name_conflict',
                provisioningId: 'intent-fixture',
              }),
              expect.objectContaining({
                event: 'evolution_provisioning_pending',
                reason: 'unknown_rejection',
                decision: 'keep_reserved',
                provisioningId: 'intent-fixture',
              }),
            ]),
          );
          const stored = JSON.stringify([
            events,
            (await ticket()).outcomeEvidence,
          ]);
          expect(stored).not.toContain('private-text');
          expect(stored).not.toContain(retry.token);
        });
        it.each([
          'inventory',
          'instance',
          'allocation',
          'lease',
          'generation',
        ] as const)(
          'revalidates %s in the release transaction',
          async (change) => {
            await submit();
            await afterDeadline();
            const adapter = second.get(EvolutionAdapter);
            const fetch = adapter.fetchInstances.bind(adapter);
            jest
              .spyOn(adapter, 'fetchInstances')
              .mockImplementationOnce(async (ctx) => {
                const rows = await fetch(ctx);
                if (change === 'inventory')
                  (
                    db.evolutionInventoryEntry.findFirst as jest.Mock
                  ).mockResolvedValueOnce({ instanceName: name });
                if (change === 'instance')
                  (db.instance.findFirst as jest.Mock).mockResolvedValueOnce({
                    id: 'different',
                  });
                if (change === 'allocation')
                  prisma.product.findUnique.mockResolvedValue({
                    ...product,
                    id: product.productId,
                    allocationRevision: 2,
                  });
                if (change === 'lease')
                  await db.instanceProvisioning.update({
                    where: { id: 'intent-fixture' },
                    data: { leaseOwner: 'another-owner' },
                  });
                if (change === 'generation')
                  values.QR_CREATE_400_GENERATION = '';
                return rows;
              });
            await recover();
            expect((await ticket()).state).toBe('uncertain');
            expect(await delivery()).toBeTruthy();
            expect(
              records(warningLog).some(
                (e) => e.event === 'http400_rejection_released',
              ),
            ).toBe(false);
          },
        );
        it('does not reclassify an old or disabled attempt', async () => {
          await submit(validation, 'legacy-unlimited', false);
          values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
          await afterDeadline();
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect((await result()).http400).toBeUndefined();
        });
        it('remembers an observed identity even after it vanishes', async () => {
          await submit();
          await afterDeadline();
          session = {
            instanceName: name,
            id: 'late',
            status: 'open',
            token: retry.token,
          };
          await recover();
          expect((await result()).http400).toMatchObject({
            presence: 'present',
            seenBefore: true,
          });
          session = undefined;
          await recover();
          expect((await result()).http400).toMatchObject({
            presence: 'absent',
            seenBefore: true,
            blocker: 'identity_conflict',
          });
          expect((await ticket()).state).toBe('uncertain');
        });
        it('reconciles a proven late identity but never replays a 400 as a 500', async () => {
          await setup();
          values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
          values.QR_CREATE_RELEASE_500_PRODUCT_IDS = product.productId;
          values.QR_CREATE_400_GENERATION = generation;
          values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
          values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
          responseStatuses[create] = 400;
          responseBody = {
            status: 400,
            error: 'Bad Request',
            response: { message: ['Invalid proxy'] },
          };
          session = undefined;
          delays[create] = 0;
          const original = { ...retry, token: undefined };
          expect((await send(original)).statusCode).toBe(400);
          const { token } = JSON.parse(requestBodies[create]) as {
            token: string;
          };
          session = {
            instanceName: name,
            id: 'late-session',
            status: 'connecting',
            token,
          };
          await recover();
          expect((await ticket()).state).toBe('committed');
          expect((await result()).http400).toMatchObject({
            reason: 'configuration_rejected',
            decision: 'reconciled',
            presence: 'present',
            seenBefore: true,
          });
          expect((await send(original)).statusCode).toBe(409);
          expect(calls.filter((x) => x === create)).toHaveLength(1);
          expect(calls.some((x) => x.includes('/connect/'))).toBe(false);
        });
        it.each(['disabled', 'noQR', 'admin'] as const)(
          'does not mark an ineligible %s creation',
          async (mode) => {
            await setup();
            values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
            values.QR_CREATE_400_GENERATION = generation;
            if (mode === 'disabled')
              values.QR_CREATE_RESUME_PRODUCT_IDS = 'other';
            responseStatuses[create] = 400;
            responseBody = validation;
            session = undefined;
            delays[create] = 0;
            const response = await second.inject({
              url:
                mode === 'admin'
                  ? '/api/v1/admin/products/' + product.productId + '/instances'
                  : url,
              method: 'POST',
              payload: { ...invalid, qrcode: mode !== 'noQR' },
            });
            expect(response.statusCode).toBe(400);
            expect((await result()).http400).toBeUndefined();
            expect((await ticket()).state).toBe('uncertain');
          },
        );
        it.each<[Record<string, string>, string]>([
          [{ Age: '900', 'X-Cache': 'HIT' }, 'cached_response'],
          [{ 'Cache-Status': 'edge; hit' }, 'cached_response'],
          [{ 'CF-Cache-Status': 'STALE' }, 'cached_response'],
          [{ 'Cache-Control': 'public, max-age=30' }, 'cached_response'],
          [{ 'X-Pages': '2' }, 'partial_inventory'],
          [{ 'X-Has-Next-Page': 'true' }, 'partial_inventory'],
          [{ 'Content-Range': 'items 0-0/2' }, 'partial_inventory'],
          [{ Link: '</private-location>; rel="next"' }, 'partial_inventory'],
          [{ 'X-Cursor': 'private-cursor' }, 'partial_inventory'],
          [
            { 'X-Unfamiliar-Metadata': 'private-metadata' },
            'unverified_response',
          ],
          [{ 'Content-Type': 'text/plain' }, 'unverified_response'],
        ])(
          'never treats inventory with %j as proof of absence',
          async (headers, blocker) => {
            await submit();
            await afterDeadline();
            const before = await ticket();
            const start = calls.length;
            responseHeaders[inventory] = headers;
            await recover();
            expect(await ticket()).toMatchObject({
              state: 'uncertain',
              encryptedRequest: before.encryptedRequest,
              linkProductId: before.linkProductId,
              linkVpsProviderId: before.linkVpsProviderId,
            });
            expect((await result()).http400).toMatchObject({
              decision: 'keep_reserved',
              presence: 'indeterminate',
              blocker,
            });
            expect(
              JSON.stringify((await ticket()).outcomeEvidence),
            ).not.toContain('private-');
            expect((await send(invalid)).statusCode).toBe(409);
            expect(calls.slice(start)).toEqual([inventory]);
            delete responseHeaders[inventory];
            await recover();
            expect((await ticket()).state).toBe('released');
            expect(calls.slice(start)).toEqual([inventory, inventory]);
          },
        );
        it.each<[Record<string, string>, string]>([
          [{ Age: '0' }, 'cached_response'],
          [{ 'X-Cache': 'HIT' }, 'cached_response'],
          [{ 'X-Next-Page': '2' }, 'partial_response'],
          [{ 'X-Unrecognized': 'private-header' }, 'unverified_response'],
        ])(
          'never authorizes a 400 with %j even after clean inventories',
          async (headers, blocker) => {
            await submit(validation, 'legacy-unlimited', true, () => {
              responseHeaders[create] = headers;
            });
            await afterDeadline();
            await recover();
            await recover();
            const evidence = (await result()).http400;
            expect(evidence).toMatchObject({
              generation: null,
              blocker,
              createIssue: blocker,
              reason: 'invalid_parameter',
              shape: 'validation',
              field: 'alwaysOnline',
            });
            expect(evidence?.signature).toBeUndefined();
            expect(JSON.stringify(evidence)).not.toContain('private-header');
            expect((await ticket()).state).toBe('uncertain');
          },
        );
        it.each(['POST', 'GET', 'round-trip'])(
          'rejects redirected evidence even after a successful final response (%s)',
          async (mode) => {
            const hops: string[] = [];
            const other = createServer((req, res) => {
              req.resume();
              hops.push(req.method + ' ' + req.url);
              if (mode === 'round-trip') {
                delete responseStatuses[inventory];
                delete responseHeaders[inventory];
                res.writeHead(302, { Location: providerUrl + inventory });
                res.end();
                return;
              }
              res.writeHead(mode === 'POST' ? 400 : 200, {
                'Content-Type': 'application/json',
              });
              res.end(JSON.stringify(mode === 'POST' ? validation : []));
            });
            await new Promise<void>((resolve) =>
              other.listen(0, '127.0.0.1', resolve),
            );
            try {
              const location =
                'http://127.0.0.1:' +
                (other.address() as AddressInfo).port +
                '/private-target';
              await submit(validation, 'legacy-unlimited', true, () => {
                if (mode !== 'POST') return;
                responseStatuses[create] = 302;
                responseHeaders[create] = { Location: location };
              });
              if (mode !== 'POST') {
                responseStatuses[inventory] = 307;
                responseHeaders[inventory] = { Location: location };
              }
              await afterDeadline();
              await recover();
              expect(hops).toEqual(['GET /private-target']);
              const evidence = (await result()).http400;
              expect(evidence?.blocker).toBe('redirected_response');
              expect(JSON.stringify(evidence)).not.toContain('private-target');
              expect((await ticket()).state).toBe('uncertain');
              if (mode === 'POST') {
                expect(evidence?.generation).toBeNull();
                expect(evidence?.signature).toBeUndefined();
                await recover();
                expect((await ticket()).state).toBe('uncertain');
              } else expect(evidence?.presence).toBe('indeterminate');
            } finally {
              other.closeAllConnections();
              await new Promise<void>((resolve) =>
                other.close(() => resolve()),
              );
            }
          },
        );
        it('allows a complete direct JSON response with ordinary non-caching headers', async () => {
          const headers = {
            'Cache-Control':
              'no-store, no-cache, must-revalidate, private, max-age=0',
            Pragma: 'no-cache',
            ETag: '"fixture"',
            'Access-Control-Allow-Origin': '*',
          };
          await submit(validation, 'legacy-unlimited', true, () => {
            responseHeaders[create] = headers;
          });
          responseHeaders[inventory] = headers;
          await afterDeadline();
          await recover();
          expect((await ticket()).state).toBe('released');
        });
        it('retains a 400 authorized under the old policy without transport checks', async () => {
          await submit();
          await afterDeadline();
          const evidence = await result();
          await db.instanceProvisioning.update({
            where: { id: 'intent-fixture' },
            data: {
              outcomeEvidence: {
                ...evidence,
                http400: { ...evidence.http400!, policyVersion: 1 },
              },
            },
          });
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect((await result()).http400).toMatchObject({
            policyVersion: 1,
            generation: null,
            blocker: 'policy_changed',
          });
        });
        it('preserves the HTTP 500 journal and release policy with both flags enabled', async () => {
          values.QR_CREATE_RELEASE_400_PRODUCT_IDS = product.productId;
          values.QR_CREATE_400_GENERATION = generation;
          await fail();
          expect((await result()).http400).toBeUndefined();
          expect((await result()).verifyHttp500).toBeDefined();
          await afterDeadline();
          for (let i = 0; i < 3; i++) await recover();
          expect((await ticket()).errorCode).toBe('http500_absent_released');
          expect(await absenceCount()).toBe(4);
        });
      });
      async function released(mode: string) {
        await fail(500, mode);
        await afterDeadline();
        for (let i = 0; i < 3; i++) await recover();
        expect((await ticket()).state).toBe('released');
      }
      it.each(['capacity', 'legacy-limited', 'legacy-unlimited'])(
        'requires a live lookup before reusing an automatically released name (%s)',
        async (mode) => {
          await released(mode);
          session = {
            id: 'late-session',
            instanceName: name,
            status: 'connecting',
          };
          const before = calls.length;
          expect((await send()).statusCode).toBe(503);
          expect(calls.slice(before)).toEqual([inventory]);
          expect((await ticket()).state).toBe('released');
          expect(db.instanceProvisioning.create).toHaveBeenCalledTimes(1);
          expect(db.instance.create).not.toHaveBeenCalled();
          expect(records(warningLog)).toContainEqual(
            expect.objectContaining({
              event: 'http500_preflight_refused',
              reason: 'late_session',
            }),
          );
          session = undefined;
          expect((await send()).statusCode).toBe(201);
          expect(calls.slice(before)).toEqual([inventory, inventory, create]);
        },
      );
      it.each([206, 503])(
        'does not skip a failed or partial check after release (%i)',
        async (status) => {
          await released('capacity');
          responseStatuses[inventory] = status;
          const before = calls.length;
          expect((await send()).statusCode).toBe(503);
          expect(calls.slice(before)).toEqual([inventory]);
          expect(db.instanceProvisioning.create).toHaveBeenCalledTimes(1);
          expect((await ticket()).state).toBe('released');
        },
      );
      it('fences a change in release history between the fresh read and locked admission', async () => {
        await released('capacity');
        const service = second.get(EvolutionProvisioningService).http500;
        const original = service.lastRelease.bind(service);
        const previous = await original(db, product.productId, name);
        jest
          .spyOn(service, 'lastRelease')
          .mockResolvedValueOnce(previous)
          .mockResolvedValueOnce({ ...previous!, id: 'new-release' });
        expect((await send()).statusCode).toBe(503);
        expect(db.instanceProvisioning.create).toHaveBeenCalledTimes(1);
        expect(calls.filter((x) => x === create)).toHaveLength(1);
      });
      it('checks the same request before conflict and admits one fresh create after four absences', async () => {
        await fail();
        const before = calls.length;
        const next = send();
        const pending = next.then((r) => r.statusCode);
        await until(() => Promise.resolve(calls.length > before));
        expect(
          (await app.inject({ method: 'POST', url, payload })).statusCode,
        ).toBe(503);
        expect(await pending).toBe(201);
        expect(calls.slice(before)).toEqual([
          inventory,
          inventory,
          inventory,
          inventory,
          inventory,
          create,
        ]);
        expect(db.instance.create).toHaveBeenCalledTimes(1);
        expect((await ticket()).state).toBe('committed');
        expect(records(warningLog)).toContainEqual(
          expect.objectContaining({
            event: 'http500_absent_released',
            source: 'retry',
            count: 4,
          }),
        );
      }, 10000);
      it('automatically releases a completed 500 across independent cycles even without a retry', async () => {
        await fail();
        await recover();
        expect(await absenceCount()).toBeUndefined();
        await afterDeadline();
        for (let i = 1; i <= 2; i++) {
          await recover();
          expect(await absenceCount()).toBe(i);
          expect((await ticket()).state).toBe('uncertain');
        }
        const before = calls.length;
        await recover();
        expect(calls.slice(before)).toEqual([inventory, inventory]);
        expect(await ticket()).toMatchObject({
          state: 'released',
          linkProductId: null,
          linkVpsProviderId: null,
          encryptedRequest: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          errorCode: 'http500_absent_released',
          outcomeEvidence: {
            create: { status: 500, code: 'upstream_unclassified' },
            recovery: { code: 'http500_absent_released', absences: 4 },
          },
        });
        expect(await delivery()).toBeNull();
        expect(db.instance.create).not.toHaveBeenCalled();
        expect(calls.filter((x) => x === create)).toHaveLength(1);
        expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
        await recover();
        expect(
          records(warningLog).filter(
            (e) => e.event === 'http500_absent_released',
          ),
        ).toHaveLength(1);
        expect((await send()).statusCode).toBe(201);
      });
      it.each([206, 503])(
        'never counts a partial or failed inventory (%i) and resets the sequence',
        async (status) => {
          await fail();
          await afterDeadline();
          await recover();
          expect(await absenceCount()).toBe(1);
          responseStatuses[inventory] = status;
          await recover();
          expect(await absenceCount()).toBeUndefined();
          responseStatuses[inventory] = 200;
          await recover();
          expect(await absenceCount()).toBe(1);
          expect((await ticket()).state).toBe('uncertain');
        },
      );
      it.each([
        'destination',
        'occupancy',
        'product',
        'instance',
        'lease',
        'revision',
        'disabled',
        'late-session',
      ])('refuses release on the final check if %s changes', async (mode) => {
        await fail();
        await afterDeadline();
        await recover();
        await recover();
        expect(await absenceCount()).toBe(2);
        const adapter = second.get(EvolutionAdapter);
        const fetch = adapter.fetchInstances.bind(adapter);
        let lookups = 0;
        jest
          .spyOn(adapter, 'fetchInstances')
          .mockImplementation(async (ctx) => {
            if (++lookups === 2) {
              if (mode === 'late-session')
                session = {
                  id: 'appeared',
                  instanceName: name,
                  status: 'connecting',
                };
              if (mode === 'disabled')
                values.QR_CREATE_RELEASE_500_PRODUCT_IDS = '';
              if (mode === 'instance')
                (db.instance.findFirst as jest.Mock).mockResolvedValueOnce({
                  id: 'already-bound',
                });
              if (mode === 'product')
                prisma.product.findUnique.mockResolvedValue({
                  ...product,
                  id: product.productId,
                  allocationRevision: 2,
                });
              if (mode === 'destination' || mode === 'occupancy') {
                const provider = await db.vpsProvider.findUniqueOrThrow({
                  where: { id: product.vpsProviderId },
                });
                (db.vpsProvider.findUnique as jest.Mock).mockResolvedValue({
                  ...provider,
                  [mode === 'destination'
                    ? 'configurationRevision'
                    : 'occupancyRevision']: 2,
                });
              }
              if (mode === 'lease' || mode === 'revision')
                await db.instanceProvisioning.update({
                  where: { id: 'intent-fixture' },
                  data:
                    mode === 'lease'
                      ? { leaseOwner: 'other' }
                      : { revision: { increment: 1 } },
                });
            }
            return fetch(ctx);
          });
        await recover();
        expect(lookups).toBe(2);
        expect((await ticket()).state).toBe('uncertain');
        expect(await delivery()).toBeTruthy();
        expect(calls.filter((x) => x === create)).toHaveLength(1);
        expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
        expect(
          records(warningLog).some(
            (e) => e.event === 'http500_absent_released',
          ),
        ).toBe(false);
      });
      it('does not retroactively release a 500 recorded before activation', async () => {
        await fail();
        const row = await ticket();
        const evidence = readEvidence(row.outcomeEvidence);
        delete evidence.verifyHttp500;
        await db.instanceProvisioning.update({
          where: { id: row.id },
          data: { outcomeEvidence: evidence },
        });
        await afterDeadline();
        for (let i = 0; i < 4; i++) await recover();
        expect((await ticket()).state).toBe('uncertain');
        expect((await send()).statusCode).toBe(409);
        expect(calls.filter((x) => x === create)).toHaveLength(1);
      });
      it('never recreates or deletes if a retry sees a remote session, and leaves recovery due', async () => {
        await fail();
        session = { id: 'other', instanceName: name, status: 'connecting' };
        expect((await send()).statusCode).toBe(503);
        const { revision, leaseExpiresAt } = await ticket();
        expect((await send()).statusCode).toBe(503);
        expect(await ticket()).toMatchObject({ revision, leaseExpiresAt });
        await recover();
        expect(
          readEvidence((await ticket()).outcomeEvidence).recovery?.code,
        ).toBe('remote_identity_insufficient');
        expect(calls.filter((x) => x === create)).toHaveLength(1);
        expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
      });
      it('never returns a new success when the retry cannot read the inventory', async () => {
        await fail();
        responseStatuses[inventory] = 503;
        expect((await send()).statusCode).toBe(503);
        expect((await ticket()).state).toBe('uncertain');
        expect(calls.filter((x) => x === create)).toHaveLength(1);
        expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
      });
      it('does not extend the exception to 502', async () => {
        await fail(502);
        await afterDeadline();
        for (let i = 0; i < 4; i++) await recover();
        expect((await ticket()).state).toBe('uncertain');
        expect((await send()).statusCode).toBe(409);
        expect(calls.filter((x) => x === create)).toHaveLength(1);
      });
      it('keeps regular conflicts for a different intent or a disabled product', async () => {
        await fail();
        expect((await send({ ...retry, token: 'another' })).statusCode).toBe(
          409,
        );
        values.QR_CREATE_RELEASE_500_PRODUCT_IDS = 'other';
        expect((await send()).statusCode).toBe(409);
        expect(calls.filter((x) => x === create)).toHaveLength(1);
      });
    });
    it.each(['absent', 'late', 'client-token', 'unavailable'])(
      'keeps HTTP 500 distinct from the recovery outcome (%s)',
      async (mode) => {
        await setup();
        values.EVOLUTION_RECOVERY_TIMEOUT_MS = 4000;
        values.EVOLUTION_RECOVERY_INTERVAL_MS = 15000;
        const errors = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        responseStatuses[create] = 500;
        responseBody = {
          status: 500,
          error: 'Internal Server Error',
          response: { message: ['sensitive-provider-text'] },
        };
        const original = session!;
        session = undefined;
        const request = {
          ...retry,
          token: mode === 'client-token' ? retry.token : undefined,
        };
        expect((await send(request)).statusCode).toBe(500);
        const recovery = new EvolutionRecoveryService(
          db,
          second.get(EvolutionProvisioningService),
          second.get(EvolutionInventoryService),
          second.get(AdapterResolverService),
          second.get(ConfigService),
        );
        const recover = async () => {
          await db.instanceProvisioning.update({
            where: { id: 'intent-fixture' },
            data: { leaseExpiresAt: new Date(0) },
          });
          await recovery.recover('intent-fixture');
        };
        if (mode === 'unavailable')
          responseStatuses['/instance/fetchInstances'] = 503;
        for (let i = 0; i < 3; i++) {
          await recover();
          expect((await ticket()).state).toBe('uncertain');
          expect(db.instance.create).not.toHaveBeenCalled();
        }
        const events = records(terminalLog, warningLog, errors);
        const pending = events.filter(
          (e) => e.event === 'evolution_provisioning_pending',
        );
        expect(pending[0]).toMatchObject({
          provisioningId: 'intent-fixture',
          decision: 'keep_reserved',
          recoveryCode:
            mode === 'unavailable'
              ? 'recovery_failed'
              : 'remote_absent_outcome_unknown',
          remotePresence: mode === 'unavailable' ? 'indeterminate' : 'absent',
        });
        if (mode !== 'unavailable') expect(pending).toHaveLength(1);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              event: 'instance_create_failed',
              upstreamStatusCode: 500,
              code: 'upstream_unclassified',
              provisioningId: 'intent-fixture',
            }),
            expect.objectContaining({
              event: 'provider_call_finished',
              operation: 'create',
              upstreamStatusCode: 500,
              level: 'ERROR',
              provisioningId: 'intent-fixture',
            }),
            expect.objectContaining({
              event: 'qr_request_finished',
              statusCode: 500,
              provisioningId: 'intent-fixture',
            }),
          ]),
        );
        const token = (JSON.parse(requestBodies[create]) as { token: string })
          .token;
        expect(JSON.stringify(events)).not.toContain(token);
        expect(JSON.stringify(events)).not.toContain('sensitive-provider-text');
        if (mode === 'late' || mode === 'client-token') {
          session = { ...original, token };
          await recover();
          expect((await ticket()).state).toBe(
            mode === 'late' ? 'committed' : 'uncertain',
          );
          expect(db.instance.create).toHaveBeenCalledTimes(
            mode === 'late' ? 1 : 0,
          );
        }
        expect(calls.filter((x) => x === create)).toHaveLength(1);
        expect(calls.some((x) => x.includes('/delete/'))).toBe(false);
      },
    );
    it('clears the temporary QR data and releases the name only on a proven rejection', async () => {
      await setup();
      session = undefined;
      responseStatuses[create] = 400;
      const success = responseBody;
      const error = {
        status: 400,
        error: 'Bad Request',
        response: { message: ['Invalid integration'] },
      };
      responseBody = error;
      const rejected = await send();
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toEqual(error);
      expect(await ticket()).toMatchObject({
        state: 'failed',
        leaseOwner: null,
        encryptedRequest: null,
        linkProductId: null,
        linkVpsProviderId: null,
      });
      expect(
        await db.qrCreateDelivery.findUnique({
          where: { provisioningId: 'intent-fixture' },
        }),
      ).toBeNull();
      expect(db.instance.create).not.toHaveBeenCalled();
      expect(calls.filter((x) => x === create)).toHaveLength(1);
      responseStatuses[create] = 201;
      responseBody = success;
      expect((await send()).statusCode).toBe(201);
      expect(db.instance.create).toHaveBeenCalledTimes(1);
      expect(calls.filter((x) => x === create)).toHaveLength(2);
      expect(calls.some((x) => x.startsWith('/instance/delete/'))).toBe(false);
    });
    it('preserves the real gateway error and keeps unknown outcomes reserved', async () => {
      await setup();
      responseStatuses[create] = 502;
      expect((await send()).statusCode).toBe(502);
      expect((await ticket()).state).toBe('uncertain');
      expect((await send()).statusCode).toBe(409);
      expect(calls.filter((x) => x === create)).toHaveLength(1);
    });
    it.each(['admin', 'disabled', 'noQR'])(
      'preserves cancellation for %s',
      async (mode) => {
        await setup();
        if (mode === 'disabled')
          values.QR_CREATE_RESUME_PRODUCT_IDS = 'another-product';
        const path =
          mode === 'admin'
            ? '/api/v1/admin/products/product-fixture/instances'
            : url;
        const caller = httpRequest(hubUrl + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        });
        caller.on('error', () => undefined);
        caller.end(JSON.stringify({ ...payload, qrcode: mode !== 'noQR' }));
        await started;
        caller.destroy();
        await until(async () => (await ticket()).state === 'uncertain');
        expect((await ticket()).errorCode).toBe('transport_unknown');
        expect(db.qrCreateDelivery.create).not.toHaveBeenCalled();
      },
    );
  });

  it.each([publicConnect, adminConnect])(
    'returns the existing 408 envelope and closes a stalled upstream: %s',
    async (url) => {
      hang = true;
      const response = await app.inject({ method: 'GET', url });
      await closed;
      expect(response.statusCode).toBe(408);
      expect(response.json<unknown>()).toEqual({
        statusCode: 408,
        error: 'REQUEST_TIMEOUT',
        message: 'Request timeout',
      });
      expect(calls).toEqual(['/instance/connect/fixture']);
      expect(terminalLog).toHaveBeenCalledTimes(1);
      expect(terminalLog).toHaveBeenCalledWith(
        expect.stringContaining('provider_timeout'),
      );
    },
  );

  it.each([
    { base64: 'fixture-qr-must-not-be-logged' },
    { instance: { instanceName: 'fixture', state: 'open' } },
    { count: 0 },
  ])('preserves connect response without requiring a QR: %p', async (body) => {
    responseBody = body;
    const response = await app.inject({ method: 'GET', url: publicConnect });
    expect(response.statusCode).toBe(200);
    expect(response.json<unknown>()).toEqual(body);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200, errorMsg: undefined }),
    );
    expect(JSON.stringify(terminalLog.mock.calls)).not.toContain(
      'fixture-qr-must-not-be-logged',
    );
    expect(JSON.stringify(terminalLog.mock.calls)).not.toContain('fixture-key');
  });

  it.each([400, 408, 504])(
    'preserves an actual upstream HTTP %s and labels its origin internally',
    async (status) => {
      responseStatus = status;
      responseBody = { message: 'fixture upstream failure' };
      const response = await app.inject({ method: 'GET', url: publicConnect });
      expect(response.statusCode).toBe(status);
      expect(response.json<unknown>()).toEqual(responseBody);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: status,
          errorMsg: 'upstream_http',
        }),
      );
      expect(calls).toHaveLength(1);
    },
  );

  it.each([
    ['/api/v1/instance/create', true],
    ['/api/v1/admin/products/product-fixture/instances', true],
    ['/api/v1/instance/create', false],
  ] as const)(
    'preserves successful create status/body: %s qrcode=%s',
    async (url, qrcode) => {
      responseBody = {
        instance: {
          instanceName: 'fixture',
          instanceId: 'remote-created',
          status: 'connecting',
        },
        qrcode: { base64: 'fixture' },
      };
      const response = await app.inject({
        method: 'POST',
        url,
        payload: { instanceName: 'fixture', qrcode },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        instanceName: 'fixture',
        instanceId: 'remote-created',
        status: 'connecting',
        qrcode: { base64: 'fixture' },
        hubId: 'hub-created',
      });
      expect(calls).toEqual(['/instance/fetchInstances', '/instance/create']);
    },
  );

  it('keeps a concurrent status request independent of a cancelled QR', async () => {
    hang = true;
    responseBody = { instance: { state: 'open' } };
    const qr = app
      .inject({ method: 'GET', url: publicConnect })
      .then((response) => response);
    await started;
    const status = await app.inject({
      method: 'GET',
      url: '/api/v1/instance/hub-fixture/status',
    });
    expect(status.statusCode).toBe(200);
    expect(status.json<unknown>()).toEqual(responseBody);
    expect((await qr).statusCode).toBe(408);
    expect(calls).toEqual([
      '/instance/connect/fixture',
      '/instance/connectionState/fixture',
    ]);
  });

  it.each([
    '/api/v1/instance/create',
    '/api/v1/admin/products/product-fixture/instances',
  ])(
    'finishes lookup and both defaults beyond the legacy limit: %s',
    async (url) => {
      const finish = jest.spyOn(QrRequestContext.prototype, 'finish');
      values.QR_REQUEST_TIMEOUT_MS = 3000;
      values.QR_PROVIDER_TIMEOUT_MS = 1000;
      responseBody = {
        instance: {
          instanceName: 'fixture',
          instanceId: 'remote-created',
          status: 'connecting',
        },
        qrcode: { base64: 'fixture-qr-must-not-be-logged' },
      };
      prisma.productDefaultWebhook.findUnique.mockResolvedValue({
        enabled: true,
        url: 'https://fixture.invalid/webhook',
      });
      prisma.productDefaultProxy.findUnique.mockResolvedValue({
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
        username: 'fixture-proxy-user',
        password: 'fixture-proxy-secret',
      });
      proxyFindBody = {
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
        username: 'fixture-proxy-user',
        password: 'fixture-proxy-secret',
      };
      delays = {
        '/instance/fetchInstances': 200,
        '/webhook/set/fixture': 200,
        '/proxy/set/fixture': 200,
      };

      const response = await app.inject({
        method: 'POST',
        url,
        payload: { instanceName: 'fixture', qrcode: true },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        instanceName: 'fixture',
        instanceId: 'remote-created',
        status: 'connecting',
        qrcode: { base64: 'fixture-qr-must-not-be-logged' },
        hubId: 'hub-created',
        webhook: { enabled: true },
        proxy: {
          enabled: true,
          host: 'fixture.invalid',
          port: '8080',
          protocol: 'http',
          username: 'fixture-proxy-user',
        },
      });
      expect(response.body).not.toContain('fixture-proxy-secret');
      expect(calls).toEqual([
        '/instance/fetchInstances',
        '/instance/create',
        '/webhook/set/fixture',
        '/proxy/set/fixture',
        '/proxy/find/fixture',
      ]);
      expect(prisma.instance.create).toHaveBeenCalledTimes(1);
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(
        JSON.parse(requestBodies['/proxy/set/fixture']) as unknown,
      ).toEqual({
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
        username: 'fixture-proxy-user',
        password: 'fixture-proxy-secret',
      });
      expect(warningLog).not.toHaveBeenCalled();
      const log = parseConsoleEvent(
        String(
          [
            ...(terminalLog.mock.calls as unknown[][]),
            ...(warningLog.mock.calls as unknown[][]),
          ].find(([entry]) =>
            String(entry).includes('qr_request_finished'),
          )?.[0],
        ),
      );
      expect(log.statusCode).toBe(201);
      const execution = finish.mock.contexts[0] as QrRequestContext;
      expect(execution).toMatchObject({
        timeoutMs: 3000,
        providerTimeoutMs: 1000,
        lastOperation: 'proxy',
        calls: 5,
        outcome: { statusCode: 201 },
      });
      // The monotonic remaining budget can lose a millisecond before dispatch.
      expect(execution.callTimeoutMs).toBeGreaterThanOrEqual(990);
      expect(execution.callTimeoutMs).toBeLessThanOrEqual(1000);
      expect(JSON.stringify(terminalLog.mock.calls)).not.toMatch(
        /fixture-key|fixture-proxy-secret|fixture-qr-must-not-be-logged|fixture\.invalid/,
      );
    },
  );

  it.each(['lookup', 'proxy'] as const)(
    'bounds a stalled %s without retry or deletion',
    async (operation) => {
      const finish = jest.spyOn(QrRequestContext.prototype, 'finish');
      responseBody = {
        instance: { instanceName: 'fixture', instanceId: 'remote-created' },
      };
      prisma.productDefaultProxy.findUnique.mockResolvedValue({
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
      });
      stalledPaths.add(
        operation === 'lookup'
          ? '/instance/fetchInstances'
          : '/proxy/set/fixture',
      );
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/instance/create',
        payload: { instanceName: 'fixture', qrcode: true },
      });
      await closed;
      expect(response.statusCode).toBe(operation === 'lookup' ? 408 : 201);
      if (operation === 'lookup') {
        expect(response.json<unknown>()).toEqual({
          statusCode: 408,
          error: 'REQUEST_TIMEOUT',
          message: 'Request timeout',
        });
      } else {
        expect(response.json<unknown>()).toEqual({
          instanceName: 'fixture',
          instanceId: 'remote-created',
          status: 'connecting',
          hubId: 'hub-created',
        });
        expect(warningLog).toHaveBeenCalledWith(
          expect.stringContaining('instance_default_proxy_unconfirmed'),
        );
      }
      expect(prisma.instance.create).toHaveBeenCalledTimes(
        operation === 'lookup' ? 0 : 1,
      );
      expect(prisma.instance.delete).not.toHaveBeenCalled();
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(calls).toEqual(
        operation === 'lookup'
          ? ['/instance/fetchInstances']
          : [
              '/instance/fetchInstances',
              '/instance/create',
              '/proxy/set/fixture',
            ],
      );
      const log = parseConsoleEvent(
        String(
          [
            ...(terminalLog.mock.calls as unknown[][]),
            ...(warningLog.mock.calls as unknown[][]),
          ].find(([entry]) =>
            String(entry).includes('qr_request_finished'),
          )?.[0],
        ),
      );
      expect(log.statusCode).toBe(operation === 'lookup' ? 408 : 201);
      expect(finish.mock.contexts[0]).toMatchObject({
        lastOperation: operation,
        outcome: {
          source: operation === 'lookup' ? 'provider_timeout' : 'success',
          statusCode: operation === 'lookup' ? 408 : 201,
        },
      });
      if (operation === 'lookup')
        expect(log).toMatchObject({
          lastOperation: operation,
          source: 'provider_timeout',
        });
    },
  );

  it.each([
    ['/api/v1/instance/create', 400],
    ['/api/v1/admin/products/product-fixture/instances', 504],
  ] as const)(
    'returns the created instance and QR despite a default proxy HTTP failure: %s',
    async (url, status) => {
      responseBody = {
        instance: {
          instanceName: 'fixture',
          instanceId: 'remote-created',
          status: 'connecting',
        },
        qrcode: { base64: 'fixture-qr-secret' },
      };
      responseStatuses['/proxy/set/fixture'] = status;
      prisma.productDefaultProxy.findUnique.mockResolvedValue({
        enabled: true,
        host: 'proxy-secret.invalid',
        port: '8080',
        protocol: 'http',
        password: 'proxy-secret',
      });
      const response = await app.inject({
        method: 'POST',
        url,
        payload: { instanceName: 'fixture', qrcode: true },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        instanceName: 'fixture',
        instanceId: 'remote-created',
        status: 'connecting',
        hubId: 'hub-created',
        qrcode: { base64: 'fixture-qr-secret' },
      });
      expect(calls).toEqual([
        '/instance/fetchInstances',
        '/instance/create',
        '/proxy/set/fixture',
      ]);
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(warningLog).toHaveBeenCalledWith(
        expect.stringContaining('upstream_http'),
      );
      expect(
        JSON.stringify([warningLog.mock.calls, terminalLog.mock.calls]),
      ).not.toMatch(/proxy-secret|fixture-qr-secret/);
    },
  );

  it('confirms a valid proxy slower than 5 seconds within the shared QR budget', async () => {
    values.QR_REQUEST_TIMEOUT_MS = 9000;
    values.QR_PROVIDER_TIMEOUT_MS = 8000;
    responseBody = {
      instance: { instanceName: 'fixture', instanceId: 'remote-created' },
      qrcode: { base64: 'fixture' },
    };
    const stored = {
      enabled: true,
      host: 'fixture.invalid',
      port: '8080',
      protocol: 'http',
      username: 'fixture-proxy-user',
      password: 'fixture-proxy-secret',
    };
    prisma.productDefaultProxy.findUnique.mockResolvedValue(stored);
    proxyFindBody = { instanceName: 'fixture', proxy: stored };
    delays = { '/proxy/set/fixture': 6000 };
    const begin = performance.now();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/products/product-fixture/instances',
      payload: { instanceName: 'fixture', qrcode: true },
    });
    expect(performance.now() - begin).toBeGreaterThanOrEqual(5900);
    expect(response.statusCode).toBe(201);
    expect(response.json<unknown>()).toEqual({
      instanceName: 'fixture',
      instanceId: 'remote-created',
      status: 'connecting',
      hubId: 'hub-created',
      qrcode: { base64: 'fixture' },
      proxy: {
        enabled: true,
        host: 'fixture.invalid',
        port: '8080',
        protocol: 'http',
        username: 'fixture-proxy-user',
      },
    });
    expect(response.body).not.toContain('fixture-proxy-secret');
    expect(calls).toEqual([
      '/instance/fetchInstances',
      '/instance/create',
      '/proxy/set/fixture',
      '/proxy/find/fixture',
    ]);
    expect(prisma.instance.create).toHaveBeenCalledTimes(1);
    expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
    expect(warningLog).not.toHaveBeenCalled();
    expect(terminalLog).toHaveBeenCalledWith(
      expect.stringContaining('statusCode=201 source=success'),
    );
  }, 15000);

  it('omits an unconfirmed proxy instead of returning an empty disabled state', async () => {
    responseBody = {
      instance: { instanceName: 'fixture', instanceId: 'remote-created' },
    };
    prisma.productDefaultProxy.findUnique.mockResolvedValue({
      enabled: true,
      host: 'fixture.invalid',
      port: '8080',
      protocol: 'http',
    });
    proxyFindBody = {
      enabled: false,
      host: '',
      port: '',
      protocol: '',
      username: '',
      password: '',
    };
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/instance/create',
      payload: { instanceName: 'fixture', qrcode: true },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<unknown>()).toEqual({
      instanceName: 'fixture',
      instanceId: 'remote-created',
      status: 'connecting',
      hubId: 'hub-created',
    });
    expect(calls).toEqual([
      '/instance/fetchInstances',
      '/instance/create',
      '/proxy/set/fixture',
      '/proxy/find/fixture',
      '/proxy/find/fixture',
      '/proxy/find/fixture',
    ]);
    expect(warningLog).toHaveBeenCalledWith(
      expect.stringContaining('confirmation_mismatch'),
    );
  });

  describe.each([
    ['/api/v1/instance/create', true],
    ['/api/v1/instance/create', false],
    ['/api/v1/admin/products/product-fixture/instances', true],
    ['/api/v1/admin/products/product-fixture/instances', false],
  ] as const)('proxy confirmation contract %s QR=%s', (url, qrcode) => {
    const stored = {
      enabled: true,
      host: 'fixture.invalid',
      port: '8080',
      protocol: 'http',
      username: 'fixture-user',
      password: 'fixture-proxy-secret',
    };

    beforeAll(() => {
      legacyTimeoutMs = 2000;
    });
    afterAll(() => {
      legacyTimeoutMs = 100;
    });

    beforeEach(() => {
      responseBody = {
        instance: { instanceName: 'fixture', instanceId: 'remote-created' },
      };
      prisma.productDefaultProxy.findUnique.mockResolvedValue(stored);
      proxyFindBody = stored;
    });

    it('keeps the persisted instance when the set response identifies another instance', async () => {
      proxySetBody = { instanceName: 'other', proxy: stored };
      const response = await app.inject({
        method: 'POST',
        url,
        payload: { instanceName: 'fixture', qrcode },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        instanceName: 'fixture',
        instanceId: 'remote-created',
        status: 'connecting',
        hubId: 'hub-created',
      });
      expect(prisma.instance.create).toHaveBeenCalledTimes(1);
      expect(prisma.instance.delete).not.toHaveBeenCalled();
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(calls).toEqual([
        '/instance/fetchInstances',
        '/instance/create',
        '/proxy/set/fixture',
      ]);
      const diagnostic = (warningLog.mock.calls as unknown[][]).find(
        ([entry]) =>
          typeof entry === 'string' &&
          entry.includes('instance_default_proxy_unconfirmed'),
      )?.[0] as string | undefined;
      expect(diagnostic).toBeDefined();
      expect(parseConsoleEvent(diagnostic!)).toMatchObject({
        reason: 'confirmation_invalid',
        operation: 'set',
        reads: 0,
        durationMs: expect.any(Number) as unknown,
      });
      expect(
        JSON.stringify([warningLog.mock.calls, terminalLog.mock.calls]),
      ).not.toContain(stored.password);
    });

    it('returns the confirmed proxy without wrappers, repeated identity or password', async () => {
      proxySetBody = {
        proxy: {
          instanceName: 'fixture',
          proxy: { enabled: false, host: '', password: 'placeholder' },
        },
      };
      const response = await app.inject({
        method: 'POST',
        url,
        payload: { instanceName: 'fixture', qrcode },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        instanceName: 'fixture',
        instanceId: 'remote-created',
        status: 'connecting',
        hubId: 'hub-created',
        proxy: {
          enabled: true,
          host: stored.host,
          port: stored.port,
          protocol: stored.protocol,
          username: stored.username,
        },
      });
      expect(calls).toEqual([
        '/instance/fetchInstances',
        '/instance/create',
        '/proxy/set/fixture',
        '/proxy/find/fixture',
      ]);
      expect(prisma.instance.create).toHaveBeenCalledTimes(1);
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(warningLog).not.toHaveBeenCalled();
      expect(response.body).not.toMatch(/password|fixture-proxy-secret/);
    });
  });

  it('skips an optional proxy with no legacy budget and keeps the non-QR contract', async () => {
    responseBody = {
      instance: { instanceName: 'fixture', instanceId: 'remote-created' },
    };
    prisma.productDefaultProxy.findUnique.mockResolvedValue({
      enabled: true,
      host: 'fixture.invalid',
      port: '8080',
      protocol: 'http',
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/instance/create',
      payload: { instanceName: 'fixture', qrcode: false },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<unknown>()).toEqual({
      instanceName: 'fixture',
      instanceId: 'remote-created',
      status: 'connecting',
      hubId: 'hub-created',
    });
    expect(calls).toEqual(['/instance/fetchInstances', '/instance/create']);
    expect(warningLog).toHaveBeenCalledWith(
      expect.stringContaining('budget_exhausted'),
    );
  });

  it('still propagates mandatory webhook failure before trying the optional proxy', async () => {
    responseBody = {
      instance: { instanceName: 'fixture', instanceId: 'remote-created' },
    };
    prisma.productDefaultWebhook.findUnique.mockResolvedValue({
      enabled: true,
      url: 'https://fixture.invalid',
    });
    prisma.productDefaultProxy.findUnique.mockResolvedValue({ enabled: true });
    responseStatuses['/webhook/set/fixture'] = 400;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/instance/create',
      payload: { instanceName: 'fixture', qrcode: true },
    });
    expect(response.statusCode).toBe(400);
    expect(calls).toEqual([
      '/instance/fetchInstances',
      '/instance/create',
      '/webhook/set/fixture',
      '/instance/delete/fixture',
    ]);
    expect(prisma.instance.delete).toHaveBeenCalledTimes(1);
  });

  it('cancels the optional proxy when the real create caller disconnects, preserving the binding', async () => {
    values.QR_REQUEST_TIMEOUT_MS = 90000;
    values.QR_PROVIDER_TIMEOUT_MS = 80000;
    responseBody = {
      instance: { instanceName: 'fixture', instanceId: 'remote-created' },
    };
    prisma.productDefaultProxy.findUnique.mockResolvedValue({
      enabled: true,
      host: 'fixture.invalid',
      port: '8080',
      protocol: 'http',
    });
    stalledPaths.add('/proxy/set/fixture');
    const caller = httpRequest(`${hubUrl}/api/v1/instance/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    caller.on('error', () => undefined);
    try {
      caller.end(JSON.stringify({ instanceName: 'fixture', qrcode: true }));
      await started;
      caller.destroy();
      await closed;
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 499,
          errorMsg: 'client_disconnected',
        }),
      );
      expect(prisma.instance.create).toHaveBeenCalledTimes(1);
      expect(prisma.instance.deleteMany).not.toHaveBeenCalled();
      expect(calls).toEqual([
        '/instance/fetchInstances',
        '/instance/create',
        '/proxy/set/fixture',
      ]);
    } finally {
      caller.destroy();
    }
  });

  it('honors a real intermediary that closes after 15 seconds even with the 60-second QR budget', async () => {
    values.QR_REQUEST_TIMEOUT_MS = 60000;
    values.QR_PROVIDER_TIMEOUT_MS = 50000;
    hang = true;
    const proxy = createServer((_req, res) => {
      const forwarding = get(
        `${hubUrl}${publicConnect}`,
        (forwardedResponse) => {
          clearTimeout(timer);
          res.writeHead(forwardedResponse.statusCode ?? 502);
          forwardedResponse.pipe(res);
        },
      );
      forwarding.on('error', () => undefined);
      const timer = setTimeout(() => {
        forwarding.destroy();
        res.writeHead(504);
        res.end('intermediary timeout');
      }, 15000);
      res.once('close', () => {
        clearTimeout(timer);
        forwarding.destroy();
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const status = await new Promise<number>((resolve, reject) => {
        get(
          `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        ).on('error', reject);
      });
      await closed;
      expect(status).toBe(504);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 499,
          errorMsg: 'client_disconnected',
        }),
      );
      expect(calls).toEqual(['/instance/connect/fixture']);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 25000);

  it('aborts the real outbound socket when the real caller disconnects', async () => {
    hang = true;
    const caller = get(`${hubUrl}${publicConnect}`);
    caller.on('error', () => undefined);
    try {
      await started;
      caller.destroy();
      await closed;
      expect(calls).toHaveLength(1);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 499,
          errorMsg: 'client_disconnected',
        }),
      );
      expect(terminalLog).toHaveBeenCalledTimes(1);
    } finally {
      caller.destroy();
    }
  });
});
