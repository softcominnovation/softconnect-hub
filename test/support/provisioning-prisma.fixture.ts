// Stateful persistence double for the existing HTTP/timeout regression suites.
// Concurrency and SQL guarantees are tested separately against PostgreSQL.
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
export function provisionPersistence<T>(target: T): T {
  const prisma = target as any;
  prisma.instance.findMany ??= jest.fn(async (args) => {
    const row = await prisma.instance.findFirst(args);
    return row ? [row] : [];
  });
  prisma.$transaction = jest.fn((work) => work(prisma));
  let operation: any;
  let instance: any;
  prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 'fixture' }]);
  prisma.product.findUniqueOrThrow = jest.fn(async (args) =>
    prisma.product.findUnique(args),
  );
  prisma.product.updateMany = jest.fn();
  prisma.vpsProvider.findUniqueOrThrow = jest.fn(async (args) => ({
    ...(await prisma.vpsProvider.findUnique(args)),
    acceptingNewInstances: true,
    maxInstances: null,
    vps: { isActive: true },
  }));
  prisma.vpsProvider.update = jest.fn();
  prisma.productEvolution.findUnique = jest
    .fn()
    .mockResolvedValue({ acceptingNewInstances: true });
  prisma.evolutionInventoryEntry = {
    findFirst: jest.fn(),
    deleteMany: jest.fn(),
  };
  prisma.instanceProvisioning = {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn(async () => operation),
    findUniqueOrThrow: jest.fn(async () => operation),
    create: jest.fn(async ({ data }) => {
      operation = {
        id: 'intent-fixture',
        state: 'reserved',
        revision: 0,
        ...data,
      };
      return operation;
    }),
    update: jest.fn(async ({ data }) => {
      operation = {
        ...operation,
        ...data,
        revision: data.revision?.increment
          ? operation.revision + data.revision.increment
          : (data.revision ?? operation.revision),
      };
      return operation;
    }),
  };
  const create = prisma.instance.create;
  prisma.instance.create = jest.fn(async (args) => {
    const result = await create(args);
    instance = { ...args.data, ...result };
    return result;
  });
  // Keep tests free to replace create's implementation and inspect its calls.
  prisma.instance.findUniqueOrThrow = jest.fn(async () => instance);
  prisma.instance.findUnique = jest.fn(async (args) => {
    if (args.where.id && prisma.instance.create.mock.results.length) {
      const last = prisma.instance.create.mock.results.at(-1);
      return {
        ...prisma.instance.create.mock.calls.at(-1)[0].data,
        ...(await last.value),
      };
    }
    return prisma.instance.findFirst(args);
  });
  return target;
}

export function enableDeliveryFixture(target: unknown) {
  const db = target as any;
  let delivery: any = null;
  const read = () =>
    db.instanceProvisioning.findUnique({ where: { id: 'intent-fixture' } });
  db.instanceProvisioning.findFirst.mockImplementation(
    async ({ where, select }: any) => {
      const row = await read();
      if (
        !row ||
        (where.id?.not && row.id === where.id.not) ||
        (where.productId && row.productId !== where.productId) ||
        (where.instanceName && row.instanceName !== where.instanceName) ||
        (where.state && !where.state.in.includes(row.state))
      )
        return null;
      return select?.qrDelivery
        ? { ...row, qrDelivery: delivery, product: { isActive: true } }
        : row;
    },
  );
  db.instance.findFirst.mockImplementation(async ({ where, include }: any) => {
    const instance = await db.instance.findUniqueOrThrow({});
    if (
      !instance ||
      (where.id && where.id !== instance.id) ||
      (where.providerInstanceId &&
        where.providerInstanceId !== instance.providerInstanceId)
    )
      return null;
    return include?.vpsProvider
      ? {
          ...instance,
          vpsProvider: await db.vpsProvider.findUnique({
            where: { id: instance.vpsProviderId },
          }),
        }
      : instance;
  });
  db.qrCreateDelivery = {
    create: jest.fn(
      async ({ data }) =>
        (delivery = { version: 1, state: 'pending', ...data }),
    ),
    findUnique: jest.fn(async () => delivery),
    findUniqueOrThrow: jest.fn(async () => delivery),
    updateMany: jest.fn(async ({ where, data }) => {
      const row = await read();
      if (
        !delivery ||
        where.provisioningId !== delivery.provisioningId ||
        (where.state &&
          (typeof where.state === 'string'
            ? where.state !== delivery.state
            : !where.state.in.includes(delivery.state))) ||
        (where.expiresAt?.gt && where.expiresAt.gt >= delivery.expiresAt) ||
        (where.expiresAt?.equals &&
          +where.expiresAt.equals !== +delivery.expiresAt) ||
        ['version', 'encryptedResult', 'abandonedAt', 'deliveredAt'].some(
          (field) => {
            const value = where[field];
            if (value === undefined) return false;
            if (value instanceof Date) return +value !== +delivery[field];
            return value?.not === null
              ? delivery[field] == null
              : value !== (delivery[field] ?? null);
          },
        ) ||
        (where.provisioning &&
          Object.entries(where.provisioning as Record<string, unknown>).some(
            ([field, expected]: [string, any]) =>
              expected?.not === null
                ? row[field] == null
                : expected !== row[field],
          ))
      )
        return { count: 0 };
      delivery = { ...delivery, ...data };
      return { count: 1 };
    }),
    deleteMany: jest.fn(async ({ where }) => {
      if (
        !delivery ||
        (where.provisioningId &&
          where.provisioningId !== delivery.provisioningId) ||
        (where.expiresAt?.lte && delivery.expiresAt > where.expiresAt.lte)
      )
        return { count: 0 };
      delivery = null;
      return { count: 1 };
    }),
  };
}
