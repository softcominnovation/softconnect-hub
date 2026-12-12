CREATE TABLE "QrCreateDelivery" (
    "provisioningId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "windowMs" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "encryptedResult" TEXT,
    "abandonedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    CONSTRAINT "QrCreateDelivery_pkey" PRIMARY KEY ("provisioningId"),
    CONSTRAINT "QrCreateDelivery_provisioningId_fkey" FOREIGN KEY ("provisioningId")
        REFERENCES "InstanceProvisioning"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "QrCreateDelivery_state_check" CHECK (
        "state" IN ('pending', 'abandoned', 'refreshing', 'writing', 'delivered', 'ambiguous')
    )
);

CREATE INDEX "QrCreateDelivery_expiresAt_idx" ON "QrCreateDelivery"("expiresAt");
CREATE INDEX "InstanceProvisioning_productId_instanceName_createdAt_idx"
    ON "InstanceProvisioning"("productId", "instanceName", "createdAt");
