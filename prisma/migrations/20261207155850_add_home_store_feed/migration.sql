-- AlterTable
ALTER TABLE "Store" ADD COLUMN     "averageRating" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "isFeatured" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "popularityScore" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "totalOrders" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "totalReviews" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "FavouriteStore" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FavouriteStore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreVisit" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "visitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreVisit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FavouriteStore_userId_createdAt_idx" ON "FavouriteStore"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "FavouriteStore_userId_storeId_key" ON "FavouriteStore"("userId", "storeId");

-- CreateIndex
CREATE INDEX "StoreVisit_userId_visitedAt_idx" ON "StoreVisit"("userId", "visitedAt" DESC);

-- CreateIndex
CREATE INDEX "StoreVisit_storeId_idx" ON "StoreVisit"("storeId");

-- CreateIndex
CREATE INDEX "Store_averageRating_idx" ON "Store"("averageRating");

-- CreateIndex
CREATE INDEX "Store_popularityScore_idx" ON "Store"("popularityScore");

-- CreateIndex
CREATE INDEX "Store_isFeatured_idx" ON "Store"("isFeatured");

-- CreateIndex
CREATE INDEX "Store_latitude_longitude_idx" ON "Store"("latitude", "longitude");

-- AddForeignKey
ALTER TABLE "FavouriteStore" ADD CONSTRAINT "FavouriteStore_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FavouriteStore" ADD CONSTRAINT "FavouriteStore_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreVisit" ADD CONSTRAINT "StoreVisit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreVisit" ADD CONSTRAINT "StoreVisit_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
