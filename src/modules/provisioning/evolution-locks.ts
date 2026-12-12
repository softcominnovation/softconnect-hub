import { NotFoundException, ConflictException } from '@nestjs/common';
import { readEvidence } from '../../common/create-outcome';
import { Prisma, type InstanceProvisioning } from '@prisma/client';

export const OPEN_PROVISIONING_STATES = [
  'reserved',
  'creating',
  'uncertain',
  'cleanup_pending',
];

export async function lockProduct(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Product" WHERE id = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('Produto não encontrado');
  return tx.product.findUniqueOrThrow({ where: { id } });
}

export async function lockProvider(tx: Prisma.TransactionClient, id: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "VpsProvider" WHERE id = ${id} FOR UPDATE`;
  if (!rows.length) throw new NotFoundException('VpsProvider não encontrado');
  return tx.vpsProvider.findUniqueOrThrow({
    where: { id },
    include: { vps: true },
  });
}

export async function advanceOccupancy(
  tx: Prisma.TransactionClient,
  providerId: string,
) {
  await tx.vpsProvider.update({
    where: { id: providerId },
    data: { occupancyRevision: { increment: 1 } },
  });
}

export async function assertNoLocalConflict(
  tx: Prisma.TransactionClient,
  row: InstanceProvisioning,
  observedId?: string,
) {
  const evidence = readEvidence(row.outcomeEvidence);
  const remoteId =
    observedId ??
    row.providerInstanceId ??
    evidence.deletion?.remoteId ??
    evidence.create?.remoteId;
  const identities = [
    { productId: row.productId, instanceName: row.instanceName },
    { vpsProviderId: row.vpsProviderId, instanceName: row.instanceName },
    ...(remoteId
      ? [{ vpsProviderId: row.vpsProviderId, providerInstanceId: remoteId }]
      : []),
  ];
  if (
    row.instanceId ||
    (await tx.instance.findFirst({
      where: {
        OR: identities,
      },
    })) ||
    (await tx.instanceProvisioning.findFirst({
      where: {
        id: { not: row.id },
        state: { in: OPEN_PROVISIONING_STATES },
        OR: [
          ...identities,
          ...(remoteId
            ? ['create', 'deletion'].map((key) => ({
                vpsProviderId: row.vpsProviderId,
                outcomeEvidence: {
                  path: [key, 'remoteId'],
                  equals: remoteId,
                },
              }))
            : []),
        ],
      },
    }))
  )
    throw new ConflictException(
      'Há identidade ou operação associada; reconcilie a instância',
    );
}
