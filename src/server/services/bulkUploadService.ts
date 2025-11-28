import {
  bulk_upload_item as BulkUploadItem,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { DefaultArgs } from "@prisma/client/runtime/client";
import { parse } from "csv-parse/sync";

interface BulkUploadRow {
  title?: string;
  slug?: string;
  price?: number;
  categoryId?: string;
  inStock?: number;
  manufacturer?: string | null;
  description?: string | null;
  mainImage?: string | null;
}

interface BulkUploadResult {
  ok: boolean;
  data?: Required<BulkUploadRow>;
  error?: string;
}

type TX = Omit<
  PrismaClient<Prisma.PrismaClientOptions, never, DefaultArgs>,
  "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends"
>;

function validateRow(row: BulkUploadRow): BulkUploadResult {
  const errs: string[] = [];

  const clean: Required<BulkUploadRow> = {
    title: "",
    slug: "",
    price: 0,
    categoryId: "",
    inStock: 0,
    manufacturer: null,
    description: null,
    mainImage: null,
  };

  const title = String(row.title ?? "").trim();
  const slug = String(row.slug ?? "").trim();
  const price = Number(row.price);
  const categoryId = String(row.categoryId ?? "").trim();
  const inStock = Number(row.inStock ?? 0);

  if (!title) errs.push("title is required");
  if (!slug) errs.push("slug is required");
  if (!Number.isFinite(price) || price < 0)
    errs.push("price must be a non-negative number");
  if (!categoryId) errs.push("categoryId is required");
  if (!Number.isFinite(inStock) || inStock < 0)
    errs.push("inStock must be a non-negative number");

  if (errs.length) return { ok: false, error: errs.join(", ") };

  clean.title = title;
  clean.slug = slug;
  clean.price = Math.round(price * 100) / 100; // Keep 2 decimal places
  clean.categoryId = categoryId;
  clean.inStock = Math.floor(inStock); // Integer stock quantity

  clean.manufacturer = row.manufacturer
    ? String(row.manufacturer).trim()
    : null;
  clean.description = row.description ? String(row.description).trim() : null;
  clean.mainImage = row.mainImage ? String(row.mainImage).trim() : null;

  return { ok: true, data: clean };
}

async function parseCsvBufferToRows(buffer: Buffer) {
  const text = buffer.toString("utf-8");

  const records = parse(text, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });

  return records as BulkUploadRow[];
}

function computeBatchStatus(successCount: number, errorCount: number) {
  if (successCount > 0 && errorCount === 0) return "COMPLETED";
  if (successCount > 0 && errorCount > 0) return "PARTIAL";
  if (successCount === 0 && errorCount > 0) return "FAILED";
  return "PENDING";
}

// Create products + items for valid rows, error items for invalid
async function createBatchWithItems(
  tx: TX,
  batchId: string,
  validRows: Required<BulkUploadRow>[],
  errorRows: { index: number; error: string }[]
) {
  const uniqueCategoryIds = [
    ...new Set(
      validRows
        .map((r) => r.categoryId)
        .filter((id): id is string => typeof id === "string")
    ),
  ];

  // Fetch categories by both ID and name (case-insensitive)
  const categories = await tx.category.findMany({
    where: {
      OR: [
        { id: { in: uniqueCategoryIds } },
        { name: { in: uniqueCategoryIds } },
      ],
    },
    select: { id: true, name: true },
  });

  const categoryMap = new Map();
  categories.forEach((cat) => {
    categoryMap.set(cat.id, cat.id); // UUID -> UUID
    categoryMap.set(cat.name.toLowerCase(), cat.id); // name -> UUID
  });

  // Ensure we have a merchant to connect products to (required by Prisma's ProductCreateInput)
  const defaultMerchant = await tx.merchant.findFirst({ select: { id: true } });
  const defaultMerchantId = defaultMerchant?.id ?? null;

  let success = 0;
  let failed = 0;

  // If there's no merchant, mark all as errors and exit early
  if (!defaultMerchantId) {
    for (const row of validRows) {
      await tx.bulk_upload_item.create({
        data: {
          batchId,
          title: row.title,
          slug: row.slug,
          price: row.price,
          manufacturer: row.manufacturer,
          description: row.description,
          mainImage: row.mainImage,
          categoryId: row.categoryId,
          inStock: row.inStock,
          status: "ERROR",
          error: "No merchant available to associate product",
        },
      });
      failed++;
    }
    return;
  }

  for (const row of validRows) {
    // Try to resolve categoryId (could be UUID or category name)
    const resolvedCategoryId =
      categoryMap.get(row.categoryId) ||
      categoryMap.get(row.categoryId.toLowerCase());

    if (!resolvedCategoryId) {
      await tx.bulk_upload_item.create({
        data: {
          batchId,
          title: row.title,
          slug: row.slug,
          price: row.price,
          manufacturer: row.manufacturer,
          description: row.description,
          mainImage: row.mainImage,
          categoryId: row.categoryId,
          inStock: row.inStock,
          status: "ERROR",
          error: `Category not found: ${row.categoryId}`,
        },
      });
      failed++;
      continue;
    }

    try {
      const product = await tx.product.create({
        data: {
          title: row.title,
          slug: row.slug,
          price: row.price,
          rating: 5,
          description: row.description ?? "",
          manufacturer: row.manufacturer ?? "",
          mainImage: row.mainImage ?? "",
          inStock: row.inStock,
          category: { connect: { id: resolvedCategoryId } }, // connect required relation
          merchant: { connect: { id: defaultMerchantId } }, // connect required relation
        },
      });

      await tx.bulk_upload_item.create({
        data: {
          batchId,
          productId: product.id,
          title: row.title,
          slug: row.slug,
          price: row.price,
          manufacturer: row.manufacturer,
          description: row.description,
          mainImage: row.mainImage,
          categoryId: resolvedCategoryId, // Use resolved category ID
          inStock: row.inStock,
          status: "CREATED",
          error: null,
        },
      });
      success++;
    } catch (e) {
      await tx.bulk_upload_item.create({
        data: {
          batchId,
          title: row.title,
          slug: row.slug,
          price: row.price,
          manufacturer: row.manufacturer,
          description: row.description,
          mainImage: row.mainImage,
          categoryId: resolvedCategoryId || row.categoryId,
          inStock: row.inStock,
          status: "ERROR",
          error: (e as Error)?.message || "Create failed",
        },
      });
      failed++;
    }
  }
}

async function getBatchSummary(prisma: PrismaClient, batchId: string) {
  const total = await prisma.bulk_upload_item.count({ where: { batchId } });

  const errors = await prisma.bulk_upload_item.count({
    where: { batchId, status: "ERROR" },
  });

  const created = await prisma.bulk_upload_item.count({
    where: { batchId, status: "CREATED" },
  });

  const updated = await prisma.bulk_upload_item.count({
    where: { batchId, status: "UPDATED" },
  });

  return { total, errors, created, updated };
}

async function canDeleteProductsForBatch(prisma: TX, batchId: string) {
  const items = await prisma.bulk_upload_item.findMany({
    where: { batchId, productId: { not: null } },
    select: { productId: true },
  });

  const productIds = items.map((i) => i.productId).filter(Boolean) as string[];

  if (productIds.length === 0) {
    return { canDelete: true, blockedProductIds: [] };
  }

  const referenced = await prisma.customer_order_product.findMany({
    where: { productId: { in: productIds } },
    select: { productId: true },
  });

  const blocked = new Set(referenced.map((r) => r.productId));
  const blockedList = productIds.filter((id) => blocked.has(id));

  if (blockedList.length > 0) {
    return {
      canDelete: false,
      reason: "Some products are in orders",
      blockedProductIds: blockedList,
    };
  }

  return { canDelete: true, blockedProductIds: [] };
}

interface ItemUpdateParams {
  itemId: string;
  price: number;
  inStock: number;
}

async function applyItemUpdates(
  tx: TX,
  batchId: string,
  updates: ItemUpdateParams[]
): Promise<BulkUploadItem[]> {
  const ids = updates.map((u: any) => u.itemId);
  const items = await tx.bulk_upload_item.findMany({
    where: { id: { in: ids }, batchId },
    select: { id: true, productId: true },
  });

  const byId = new Map(items.map((i) => [i.id, i]));
  const result: BulkUploadItem[] = [];

  for (const upd of updates) {
    const current = byId.get(upd.itemId);
    if (!current) continue;

    const price = Math.round(Number(upd.price));
    const inStock = Number(upd.inStock) === 1 ? 1 : 0;

    if (current.productId) {
      await tx.product.update({
        where: { id: current.productId },
        data: { price, inStock },
      });
    }

    const updatedItem = await tx.bulk_upload_item.update({
      where: { id: upd.itemId },
      data: { price, inStock, status: "UPDATED", error: null },
    });

    result.push(updatedItem);
  }

  return result;
}

export {
  parseCsvBufferToRows,
  validateRow,
  createBatchWithItems,
  computeBatchStatus,
  getBatchSummary,
  canDeleteProductsForBatch,
  applyItemUpdates,
};
