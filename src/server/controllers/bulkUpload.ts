import prisma from "@/utils/db";
import {
  applyItemUpdates,
  canDeleteProductsForBatch,
  computeBatchStatus,
  createBatchWithItems,
  getBatchSummary,
  parseCsvBufferToRows,
  validateRow,
} from "../services/bulkUploadService";
import { AppError } from "../utils/error";

export async function uploadCsvAndCreateBatch(csvFile: File) {
  try {
    console.log("📦 Bulk upload request received");

    if (!csvFile || !(csvFile instanceof File)) {
      console.log("❌ No file uploaded");
      throw new AppError("CSV file is required (field name: 'file')", 400);
    }

    console.log("✅ File received:", csvFile.name, csvFile.size, "bytes");

    const buffer = Buffer.from(await csvFile.arrayBuffer());
    const rows = await parseCsvBufferToRows(buffer);
    console.log("📊 Parsed rows:", rows.length);

    if (!rows || rows.length === 0) {
      throw new AppError("CSV has no rows", 400);
    }

    const valid: any[] = [];
    const errors: { index: number; error: string }[] = [];
    for (let i = 0; i < rows.length; i++) {
      const { ok, data, error } = validateRow(rows[i]);
      if (ok) valid.push(data);
      else if (error) errors.push({ index: i + 1, error });
    }

    console.log("✅ Valid rows:", valid.length);
    console.log("❌ Invalid rows:", errors.length);

    const result = await prisma.$transaction(async (tx) => {
      const createdBatch = await tx.bulk_upload_batch.create({
        data: {
          fileName: csvFile.name,
          status: "PENDING",
          itemCount: valid.length,
          errorCount: errors.length,
        },
      });

      const { successCount, errorCount } = await createBatchWithItems(
        tx,
        createdBatch.id,
        valid,
        errors
      );

      const finalStatus = computeBatchStatus(successCount, errorCount);
      const batch = await tx.bulk_upload_batch.update({
        where: { id: createdBatch.id },
        data: {
          status: finalStatus,
          itemCount: successCount + errorCount,
          errorCount,
        },
      });

      return batch;
    });

    const summary = await getBatchSummary(prisma, result.id);

    return {
      batchId: result.id,
      status: result.status,
      ...summary,
      validationErrors: errors,
    };
  } catch (error: any) {
    console.error("Error in uploadCsvAndCreateBatch:", error);
    return {
      error: error.message || "Internal Server Error",
      status: error.status || 500,
    };
  }
}

export async function listBatches() {
  try {
    const batches = await prisma.bulk_upload_batch.findMany({
      orderBy: { createdAt: "desc" },
    });

    const batchesWithDetails = await Promise.all(
      batches.map(async (batch) => {
        const items = await prisma.bulk_upload_item.findMany({
          where: { batchId: batch.id },
        });

        const successfulRecords = items.filter(
          (item) => item.status === "CREATED" && item.productId !== null
        ).length;
        const failedRecords = items.filter(
          (item) => item.status === "ERROR" || item.error !== null
        ).length;

        const errors = items
          .filter((item) => item.error)
          .map((item) => item.error);

        return {
          id: batch.id,
          fileName: batch.fileName || `batch-${batch.id.substring(0, 8)}.csv`,
          totalRecords: items.length,
          successfulRecords,
          failedRecords,
          status: batch.status,
          uploadedBy: "Admin", // You can get this from session if needed
          uploadedAt: batch.createdAt,
          errors: errors.length > 0 ? errors : undefined,
        };
      })
    );

    return { batches: batchesWithDetails };
  } catch (error: any) {
    console.error("Error in listBatches:", error);
    return { error: error.message || "Internal Server Error", status: 500 };
  }
}

export async function getBatchDetail(batchId: string) {
  try {
    if (!batchId) throw new AppError("Batch ID is required", 400);

    const batch = await prisma.bulk_upload_batch.findUnique({
      where: { id: batchId },
    });
    if (!batch) throw new AppError("Batch not found", 404);

    const items = await prisma.bulk_upload_item.findMany({
      where: { batchId },
      include: { product: true },
    });

    return { batch, items };
  } catch (error: any) {
    console.error("Error in getBatchDetail:", error);
    return {
      error: error.message || "Internal Server Error",
      status: error.status || 500,
    };
  }
}

export async function updateBatchItems(batchId: string, items: any[]) {
  try {
    if (!batchId) throw new AppError("Batch ID is required", 400);
    if (!Array.isArray(items) || items.length === 0) {
      throw new AppError("Items array is required", 400);
    }

    const updated = await prisma.$transaction(async (tx) => {
      return await applyItemUpdates(tx, batchId, items);
    });

    return { updatedCount: updated.length, items: updated };
  } catch (error: any) {
    console.error("Error in updateBatchItems:", error);
    return {
      error: error.message || "Internal Server Error",
      status: error.status || 500,
    };
  }
}

export async function deleteBatch(batchId: string, deleteProducts: boolean) {
  try {
    if (!batchId) throw new AppError("Batch ID is required", 400);

    console.log(
      `🗑️ Deleting batch ${batchId}, deleteProducts: ${deleteProducts}`
    );

    // Check if batch exists
    const batch = await prisma.bulk_upload_batch.findUnique({
      where: { id: batchId },
    });

    if (!batch) {
      throw new AppError("Batch not found", 404);
    }

    if (deleteProducts) {
      // Check if products can be deleted (not in orders)
      console.log("🔍 Checking if products can be deleted...");
      const check = await canDeleteProductsForBatch(prisma, batchId);
      console.log("Check result:", check);

      if (!check.canDelete) {
        const errorMsg =
          check.blockedProductIds && check.blockedProductIds.length > 0
            ? `Cannot delete products: ${
                check.reason
              }. Products in orders: ${check.blockedProductIds.join(", ")}`
            : `Cannot delete products: ${check.reason || "Unknown error"}`;

        throw new AppError(errorMsg, 409);
      }

      await prisma.$transaction(async (tx) => {
        const items = await tx.bulk_upload_item.findMany({
          where: { batchId, productId: { not: null } },
          select: { productId: true },
        });

        const productIds = items.map((i) => i.productId).filter(Boolean);
        console.log(`🗑️ Deleting ${productIds.length} products`);

        if (productIds.length > 0) {
          // Delete products
          const deletedProducts = await tx.product.deleteMany({
            where: { id: { in: productIds } },
          });
          console.log(`✅ Deleted ${deletedProducts.count} products`);
        }

        // Delete bulk_upload_items (cascade will handle this, but explicit is better)
        const deletedItems = await tx.bulk_upload_item.deleteMany({
          where: { batchId },
        });

        console.log(`✅ Deleted ${deletedItems.count} items`);

        // Delete batch
        await tx.bulk_upload_batch.delete({
          where: { id: batchId },
        });
        console.log(`✅ Deleted batch`);
      });

      console.log(`✅ Batch and products deleted successfully`);
      return {
        success: true,
        message: "Batch and products deleted successfully",
        deletedProducts: true,
      };
    } else {
      await prisma.$transaction(async (tx) => {
        const deletedItems = await tx.bulk_upload_item.deleteMany({
          where: { batchId },
        });

        console.log(`✅ Deleted ${deletedItems.count} items`);
        await tx.bulk_upload_batch.delete({
          where: { id: batchId },
        });

        console.log(`✅ Deleted batch`);
      });

      console.log(`✅ Batch deleted (products kept)`);
      return {
        success: true,
        message: "Batch deleted successfully (products kept)",
        deletedProducts: false,
      };
    }
  } catch (error: any) {
    console.error("Error in deleteBatch:", error);
    return {
      error: error.message || "Internal Server Error",
      status: error.status || 500,
    };
  }
}
