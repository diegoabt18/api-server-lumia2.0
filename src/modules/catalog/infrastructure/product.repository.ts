import { ObjectId, type Db } from 'mongodb'
import { BaseRepository, getCollection } from '../../../database/repositories/base.repository.js'
import {
  toProductDomain,
  type ProductDomain,
  type ProductEntity,
  type ProductWithVariants,
  type VariantDomain,
  type VariantEntity,
  type InventoryItemEntity,
} from '../domain/catalog.entity.js'
import {
  PRODUCT_SEARCH_FIELDS,
  productTextFilter,
  type ProductSearchMode,
} from '../domain/product-search.js'

/** Producto encontrado por la búsqueda común: identificación inequívoca (id y slug) y datos mínimos. */
export interface ProductSearchItem {
  id: string
  slug: string
  name: string
  status: string
  categorySlug: string | null
  /** Unidades disponibles (cantidad menos reservado) de todas las variantes. */
  available: number
  minPrice: number | null
  maxPrice: number | null
  variantCount: number
}

export interface ProductSearchQuery {
  query: string
  mode?: ProductSearchMode
  status?: 'active' | 'inactive' | 'draft'
  categorySlug?: string
  page?: number
  pageSize?: number
}

export const PRODUCT_SEARCH_MAX_PAGE_SIZE = 50

/** Tienda: cada palabra en nombre, slug, descripción o marca (búsqueda común, modo contains). */
function buildProductSearchClause(search: string): Record<string, unknown> | null {
  return productTextFilter(search, PRODUCT_SEARCH_FIELDS.storefront, 'contains')
}

export class ProductRepository extends BaseRepository<ProductEntity> {
  private readonly db: Db
  private readonly variants: ReturnType<typeof getCollection<VariantEntity>>
  private readonly inventory: ReturnType<typeof getCollection<InventoryItemEntity>>

  constructor(db: Db) {
    super(getCollection(db, 'products'))
    this.db = db
    this.variants = getCollection<VariantEntity>(db, 'variants')
    this.inventory = getCollection<InventoryItemEntity>(db, 'inventory_items')
  }

  async ensureIndexes(): Promise<void> {
    await super.ensureIndexes([
      { key: { slug: 1 }, unique: true },
      { key: { category_slug: 1 } },
      { key: { subcategory_id: 1 } },
      { key: { status: 1 } },
      { key: { sales_total_units: -1 } },
    ])
    await this.variants.createIndexes([
      { key: { sku: 1 }, unique: true },
      {
        key: { barcode: 1 },
        unique: true,
        partialFilterExpression: { barcode: { $type: 'string' } },
      },
    ])
  }

  private buildActiveFilter(
    search?: string,
    categorySlug?: string,
    subcategoryId?: string,
  ): Record<string, unknown> {
    const clauses: Record<string, unknown>[] = [
      { $or: [{ status: 'active' }, { status: { $exists: false } }] },
    ]

    if (categorySlug) {
      clauses.push({ category_slug: categorySlug })
    }
    if (subcategoryId && ObjectId.isValid(subcategoryId)) {
      clauses.push({ subcategory_id: new ObjectId(subcategoryId) })
    }

    const searchClause = search?.trim() ? buildProductSearchClause(search) : null
    if (searchClause) clauses.push(searchClause)

    return clauses.length === 1 ? clauses[0]! : { $and: clauses }
  }

  async findActivePaged(
    limit: number,
    skip: number,
    search?: string,
    categorySlug?: string,
    subcategoryId?: string,
  ): Promise<ProductDomain[]> {
    const filter = this.buildActiveFilter(search, categorySlug, subcategoryId)
    const docs = await this.findMany(filter as never, {
      skip,
      limit,
      sort: { created_at: -1 },
    })
    return docs.map(toProductDomain)
  }

  async countActive(search?: string, categorySlug?: string, subcategoryId?: string): Promise<number> {
    const filter = this.buildActiveFilter(search, categorySlug, subcategoryId)
    return this.count(filter as never)
  }

  async findBySlugOrId(idOrSlug: string): Promise<ProductWithVariants | null> {
    const { ObjectId } = await import('mongodb')
    let doc = await this.findOne({ slug: idOrSlug } as never)
    if (!doc && ObjectId.isValid(idOrSlug)) {
      doc = await this.findOne({ _id: new ObjectId(idOrSlug) } as never)
    }
    if (!doc) return null

    const product = toProductDomain(doc)
    const variantDocs = await this.variants.find({ product_slug: product.slug }).sort({ sku: 1 }).toArray()
    const skus = variantDocs.map((v) => v.sku)
    const inventoryDocs =
      skus.length > 0
        ? await this.inventory.find({ sku: { $in: skus } }).toArray()
        : []
    const inventoryBySku = new Map<string, InventoryItemEntity[]>()
    for (const i of inventoryDocs) {
      const list = inventoryBySku.get(i.sku) ?? []
      list.push(i)
      inventoryBySku.set(i.sku, list)
    }

    const variants: VariantDomain[] = variantDocs.map((v) => {
      const invRows = inventoryBySku.get(v.sku) ?? []
      const quantity = invRows.reduce((sum, row) => sum + (row.quantity ?? 0), 0)
      const reserved = invRows.reduce((sum, row) => sum + (row.reserved ?? 0), 0)
      const optionValueIds = (v.option_value_ids ?? [])
        .map((x) => (x != null ? String(x) : ''))
        .filter(Boolean)
      const optionRules = (v.option_rules ?? []).map((r) => ({
        optionId: String(r.option_id),
        allowedValueIds: (r.allowed_value_ids ?? []).map((x) => String(x)),
      }))
      return {
        id: v._id != null ? String(v._id) : undefined,
        sku: v.sku,
        productSlug: v.product_slug,
        barcode: v.barcode ?? null,
        description: v.description,
        options: v.options ?? {},
        optionValueIds,
        optionRules,
        price: v.price,
        currency: v.currency ?? 'COP',
        compareAtPrice: v.compare_at_price,
        imagePath: v.image_path,
        stock: quantity,
        reserved,
        available: Math.max(0, quantity - reserved),
        // Modalidad de venta por pedido (G3): la tienda la usa para vender sin stock.
        isMadeToOrder: invRows.some((row) => row.is_per_order === true),
        inventory: invRows.map((row) => ({
          sku: row.sku,
          quantity: row.quantity ?? 0,
          reserved: row.reserved ?? 0,
          warehouse: row.warehouse ?? 'default',
          is_per_order: row.is_per_order === true,
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : String(row.updated_at ?? ''),
        })),
        productionRecipeId:
          v.production_recipe_id != null ? String(v.production_recipe_id) : null,
        pricingStatus: v.pricing_status ?? null,
        costStatus: v.cost_status ?? null,
        suggestedPrice: typeof v.suggested_price === 'number' ? v.suggested_price : null,
        productionData: v.production_data ?? null,
      }
    })

    const fromPrice =
      variants.length > 0 ? Math.min(...variants.map((v) => v.price)) : undefined

    return { ...product, variants, fromPrice }
  }

  async findTopSellingSlugs(topN: number): Promise<string[]> {
    const docs = await this.findMany(
      {
        sales_total_units: { $gt: 0 },
        $or: [{ status: 'active' }, { status: { $exists: false } }],
      } as never,
      { limit: topN, sort: { sales_total_units: -1 } },
    )
    return docs.map((d) => d.slug)
  }

  /** Panel: cada palabra en nombre, slug o descripción (búsqueda común, modo contains). */
  private buildAdminSearchFilter(search?: string): Record<string, unknown> {
    if (typeof search !== 'string') return {}
    return productTextFilter(search, PRODUCT_SEARCH_FIELDS.admin, 'contains') ?? {}
  }

  /** Filtro admin: búsqueda + jerarquía (categoría y/o subcategoría ya resueltas). Históricos incluidos. */
  private buildAdminFilter(
    search?: string,
    hierarchy?: { categorySlug?: string; subcategoryId?: string },
  ): Record<string, unknown> {
    const base = this.buildAdminSearchFilter(search) as Record<string, unknown>
    const clauses: Record<string, unknown>[] = []
    if (Object.keys(base).length) clauses.push(base)
    if (hierarchy?.categorySlug) clauses.push({ category_slug: hierarchy.categorySlug })
    if (hierarchy?.subcategoryId && ObjectId.isValid(hierarchy.subcategoryId)) {
      clauses.push({ subcategory_id: new ObjectId(hierarchy.subcategoryId) })
    }
    if (clauses.length === 0) return {}
    return clauses.length === 1 ? clauses[0]! : { $and: clauses }
  }

  async listAdmin(
    limit: number,
    skip: number,
    search?: string,
    hierarchy?: { categorySlug?: string; subcategoryId?: string },
  ): Promise<ProductDomain[]> {
    const docs = await this.findMany(this.buildAdminFilter(search, hierarchy) as never, {
      skip,
      limit,
      sort: { created_at: -1 },
    })
    return docs.map(toProductDomain)
  }

  async countAllAdmin(
    search?: string,
    hierarchy?: { categorySlug?: string; subcategoryId?: string },
  ): Promise<number> {
    return this.count(this.buildAdminFilter(search, hierarchy) as never)
  }

  async countActiveAdmin(): Promise<number> {
    return this.count({ status: { $ne: 'inactive' } } as never)
  }

  async createProduct(data: {
    name: string
    slug: string
    tax_rate?: number | null
    description?: string
    /** Derivado de la subcategoría: lo fija el servicio, nunca el cliente. */
    category_slug?: string
    subcategory_id?: string
    brand?: string
    status?: 'active' | 'inactive'
    image_path?: string
  }): Promise<ProductDomain> {
    const now = new Date()
    const id = await this.insertOne({
      name: data.name,
      slug: data.slug,
      tax_rate: data.tax_rate ?? null,
      description: data.description,
      category_slug: data.category_slug,
      subcategory_id: data.subcategory_id ? new ObjectId(data.subcategory_id) : undefined,
      brand: data.brand,
      status: data.status ?? 'active',
      image_path: data.image_path,
      created_at: now,
      updated_at: now,
    } as never)
    const doc = await this.findById(id)
    if (!doc) throw new Error('Failed to create product')
    return toProductDomain(doc)
  }

  async updateProduct(
    idOrSlug: string,
    patch: Partial<{
      name: string
      slug: string
      tax_rate: number | null
      description?: string
      category_slug?: string
      subcategory_id?: string
      brand?: string
      status: 'active' | 'inactive'
      image_path?: string
      highlights?: string[]
    }>,
  ): Promise<ProductDomain | null> {
    let filter: Record<string, unknown> = { slug: idOrSlug }
    if (ObjectId.isValid(idOrSlug)) filter = { _id: new ObjectId(idOrSlug) }
    const { subcategory_id, ...rest } = patch
    const set: Record<string, unknown> = { ...rest, updated_at: new Date() }
    if (subcategory_id !== undefined) set.subcategory_id = new ObjectId(subcategory_id)
    const res = await this.collection.updateOne(filter as never, { $set: set })
    if (!res.matchedCount) return null
    const doc = await this.findOne(filter as never)
    return doc ? toProductDomain(doc) : null
  }

  async deleteProduct(idOrSlug: string): Promise<boolean> {
    const { ObjectId } = await import('mongodb')
    if (ObjectId.isValid(idOrSlug)) return this.deleteById(idOrSlug)
    const res = await this.collection.deleteOne({ slug: idOrSlug } as never)
    return res.deletedCount > 0
  }

  async findTopSelling(limit: number) {
    return this.collection
      .find({ status: { $ne: 'inactive' } })
      .sort({ sales_total_units: -1 })
      .limit(limit)
      .project({ slug: 1, name: 1, image_path: 1, category_slug: 1, sales_total_units: 1, popularity_score: 1 })
      .toArray()
  }

  async findNamesBySlugs(slugs: string[]): Promise<Map<string, string>> {
    if (!slugs.length) return new Map()
    const prods = await this.collection.find({ slug: { $in: slugs } }).project({ slug: 1, name: 1 }).toArray()
    return new Map(prods.map((p) => [p.slug, p.name]))
  }

  async findTopPopular(limit: number) {
    return this.collection
      .find({ status: { $ne: 'inactive' } })
      .sort({ popularity_score: -1 })
      .limit(limit)
      .project({ slug: 1, name: 1, image_path: 1, category_slug: 1, sales_total_units: 1, popularity_score: 1 })
      .toArray()
  }

  /** Disponibilidad por producto: suma de (cantidad - reservado) de sus variantes. */
  private availabilityStages() {
    return [
      { $match: { status: { $ne: 'inactive' } } },
      { $lookup: { from: 'variants', localField: 'slug', foreignField: 'product_slug', as: 'variants' } },
      { $unwind: { path: '$variants', preserveNullAndEmptyArrays: true } },
      { $lookup: { from: 'inventory_items', localField: 'variants.sku', foreignField: 'sku', as: 'inv' } },
      {
        $addFields: {
          variantAvailable: {
            $subtract: [{ $sum: '$inv.quantity' }, { $sum: '$inv.reserved' }],
          },
        },
      },
      { $group: { _id: '$slug', productId: { $first: '$_id' }, name: { $first: '$name' }, image_path: { $first: '$image_path' }, category_slug: { $first: '$category_slug' }, available: { $sum: '$variantAvailable' } } },
    ]
  }

  async findOutOfStock(limit: number) {
    return this.collection
      .aggregate([
        ...this.availabilityStages(),
        { $match: { available: { $lte: 0 } } },
        { $sort: { available: 1 } },
        { $limit: limit },
      ])
      .toArray()
  }

  /** Productos sin stock o con stock igual o menor al umbral (para iniciativas de Lumi). */
  async findStockAlerts(lowThreshold: number, limit: number): Promise<Array<{ id: string | null; slug: string; name: string; available: number }>> {
    const rows = await this.collection
      .aggregate<{ _id: string; productId?: unknown; name: string; available: number }>([
        ...this.availabilityStages(),
        { $match: { available: { $lte: lowThreshold } } },
        { $sort: { available: 1 } },
        { $limit: limit },
      ])
      .toArray()
    return rows.map((row) => ({
      id: row.productId ? String(row.productId) : null,
      slug: String(row._id),
      name: String(row.name ?? row._id),
      available: Number(row.available),
    }))
  }

  /**
   * Productos sin precio: ninguna de sus variantes tiene un precio mayor que cero (sin variantes,
   * precio nulo, ausente o 0). Solo lectura, para Lumi (capacidad «productos sin precio», fase E).
   */
  async findUnpriced(limit: number): Promise<{ items: Array<{ id: string; slug: string; name: string; status: string; variantCount: number }>; total: number }> {
    const [result] = await this.collection
      .aggregate<{ items: Array<{ _id: unknown; slug: string; name: string; status?: string; variantCount: number }>; total: Array<{ n: number }> }>([
        { $lookup: { from: 'variants', localField: 'slug', foreignField: 'product_slug', as: 'variants' } },
        {
          $project: {
            slug: 1,
            name: 1,
            status: 1,
            variantCount: { $size: '$variants' },
            priced: { $size: { $filter: { input: '$variants', as: 'v', cond: { $gt: ['$$v.price', 0] } } } },
          },
        },
        { $match: { priced: 0 } },
        { $sort: { name: 1, slug: 1 } },
        { $facet: { items: [{ $limit: limit }], total: [{ $count: 'n' }] } },
      ])
      .toArray()
    return {
      items: (result?.items ?? []).map((row) => ({
        id: String(row._id),
        slug: String(row.slug),
        name: String(row.name ?? row.slug),
        status: String(row.status ?? 'active'),
        variantCount: Number(row.variantCount ?? 0),
      })),
      total: result?.total[0]?.n ?? 0,
    }
  }

  /**
   * Productos sin IVA configurado: `tax_rate` ausente, null o no numérico (el Server nunca asume una
   * tasa). Un 0 % es una tasa configurada y no cuenta. Solo lectura, para Lumi.
   */
  async findUntaxed(limit: number): Promise<{ items: Array<{ id: string; slug: string; name: string; status: string }>; total: number }> {
    const filter = { tax_rate: { $not: { $type: 'number' } } } as never
    const [total, docs] = await Promise.all([
      this.collection.countDocuments(filter),
      this.collection
        .find(filter, { projection: { slug: 1, name: 1, status: 1 } })
        .sort({ name: 1, slug: 1 })
        .limit(limit)
        .toArray(),
    ])
    return {
      items: docs.map((doc) => ({
        id: String(doc._id),
        slug: String(doc.slug),
        name: String(doc.name ?? doc.slug),
        status: String(doc.status ?? 'active'),
      })),
      total,
    }
  }

  /**
   * Productos con IVA configurado: `tax_rate` numérico (0 % incluido). Inversa de `findUntaxed`.
   * Orden alfabético. Solo lectura, para Lumi.
   */
  async findTaxed(limit: number): Promise<{ items: Array<{ id: string; slug: string; name: string; status: string; taxRate: number }>; total: number }> {
    const filter = { tax_rate: { $type: 'number' } } as never
    const [total, docs] = await Promise.all([
      this.collection.countDocuments(filter),
      this.collection
        .find(filter, { projection: { slug: 1, name: 1, status: 1, tax_rate: 1 } })
        .sort({ name: 1, slug: 1 })
        .limit(limit)
        .toArray(),
    ])
    return {
      items: docs.map((doc) => ({
        id: String(doc._id),
        slug: String(doc.slug),
        name: String(doc.name ?? doc.slug),
        status: String(doc.status ?? 'active'),
        taxRate: Number(doc.tax_rate),
      })),
      total,
    }
  }

  /**
   * Búsqueda común de productos (modo `exact` o `contains`), paginada, con identificación inequívoca
   * (id y slug), disponibilidad (cantidad menos reservado) y rango de precios. Busca en nombre y slug.
   * Sin texto no busca nada: nunca devuelve el catálogo entero.
   */
  async searchProducts(input: ProductSearchQuery): Promise<{ items: ProductSearchItem[]; total: number; page: number; pageSize: number }> {
    const page = Math.max(1, Math.floor(input.page ?? 1))
    const pageSize = Math.min(Math.max(1, Math.floor(input.pageSize ?? 10)), PRODUCT_SEARCH_MAX_PAGE_SIZE)
    const text = productTextFilter(input.query, PRODUCT_SEARCH_FIELDS.assistant, input.mode ?? 'contains')
    if (!text) return { items: [], total: 0, page, pageSize }
    const clauses: Record<string, unknown>[] = [text]
    if (input.status) clauses.push({ status: input.status })
    if (input.categorySlug) clauses.push({ category_slug: input.categorySlug })
    const match = (clauses.length === 1 ? clauses[0]! : { $and: clauses }) as never
    const [total, rows] = await Promise.all([
      this.collection.countDocuments(match),
      this.collection
        .aggregate<{ _id: ObjectId; slug: string; name: string; status?: string; category_slug?: string | null; available: number; minPrice: number | null; maxPrice: number | null; variantCount: number }>([
          { $match: match },
          // Orden estable: por nombre y, a igualdad, por slug (único).
          { $sort: { name: 1, slug: 1 } },
          { $skip: (page - 1) * pageSize },
          { $limit: pageSize },
          { $lookup: { from: 'variants', localField: 'slug', foreignField: 'product_slug', as: 'variants' } },
          { $lookup: { from: 'inventory_items', localField: 'variants.sku', foreignField: 'sku', as: 'inv' } },
          {
            $project: {
              slug: 1,
              name: 1,
              status: 1,
              category_slug: 1,
              available: { $subtract: [{ $sum: '$inv.quantity' }, { $sum: '$inv.reserved' }] },
              minPrice: { $min: '$variants.price' },
              maxPrice: { $max: '$variants.price' },
              variantCount: { $size: '$variants' },
            },
          },
          { $sort: { name: 1, slug: 1 } },
        ])
        .toArray(),
    ])
    return {
      items: rows.map((row) => ({
        id: String(row._id),
        slug: String(row.slug),
        name: String(row.name ?? row.slug),
        status: String(row.status ?? 'active'),
        categorySlug: row.category_slug ?? null,
        available: Number(row.available ?? 0),
        minPrice: typeof row.minPrice === 'number' ? row.minPrice : null,
        maxPrice: typeof row.maxPrice === 'number' ? row.maxPrice : null,
        variantCount: Number(row.variantCount ?? 0),
      })),
      total,
      page,
      pageSize,
    }
  }

  async findEmptyCategories(limit: number) {
    return this.db
      .collection('categories')
      .aggregate([
        { $lookup: { from: 'products', localField: 'slug', foreignField: 'category_slug', as: 'products' } },
        { $addFields: { productCount: { $size: '$products' } } },
        { $match: { productCount: 0 } },
        { $sort: { name: 1 } },
        { $limit: limit },
        { $project: { products: 0 } },
      ])
      .toArray()
  }

  async enrichFavoriteSlugs(rows: Array<{ slug: string; favorites: number }>) {
    if (!rows.length) return []
    const slugs = rows.map((r) => r.slug)
    const prods = await this.collection
      .find({ slug: { $in: slugs } })
      .project({ slug: 1, name: 1, image_path: 1, category_slug: 1, sales_total_units: 1, popularity_score: 1 })
      .toArray()
    const map = new Map(prods.map((p) => [p.slug, p]))
    return rows.map((r) => ({ slug: r.slug, favorites: r.favorites, ...map.get(r.slug) }))
  }

  async listVariantsByProductSlug(productSlug: string): Promise<VariantEntity[]> {
    return this.variants.find({ product_slug: productSlug }).sort({ sku: 1 }).toArray()
  }

  async getVariantBySku(sku: string): Promise<VariantEntity | null> {
    return this.variants.findOne({ sku })
  }

  async findVariantByBarcode(barcode: string): Promise<VariantEntity | null> {
    return this.variants.findOne({ barcode } as never)
  }

  async updateVariantBarcode(sku: string, barcode: string | null): Promise<VariantEntity | null> {
    const res = await this.variants.updateOne(
      { sku } as never,
      { $set: { barcode, updated_at: new Date() } },
    )
    if (!res.matchedCount) return null
    return this.variants.findOne({ sku })
  }

  /**
   * Búsqueda para POS: nombre/slug/marca de producto o SKU/código de barras/descripción de variante.
   * Devuelve productos hidratados con variantes e inventario para evitar múltiples viajes del cliente.
   */
  async searchForPos(
    term: string,
    page: number,
    pageSize: number,
    hierarchy: { categorySlug?: string; subcategoryId?: string } = {},
  ): Promise<{ items: ProductWithVariants[]; total: number }> {
    const trimmed = term.trim()
    const hierarchyClause: Record<string, unknown> = {}
    if (hierarchy.categorySlug) hierarchyClause.category_slug = hierarchy.categorySlug
    if (hierarchy.subcategoryId && ObjectId.isValid(hierarchy.subcategoryId)) {
      hierarchyClause.subcategory_id = new ObjectId(hierarchy.subcategoryId)
    }
    const hasHierarchy = Object.keys(hierarchyClause).length > 0
    if (!trimmed && !hasHierarchy) return { items: [], total: 0 }

    let match: Record<string, unknown> = { ...hierarchyClause }
    if (trimmed) {
      // Búsqueda común (modo contains): producto por nombre/slug/marca o variante por SKU/código/descripción.
      const productFilter = productTextFilter(trimmed, PRODUCT_SEARCH_FIELDS.posProduct, 'contains') ?? {}
      const variantFilter = productTextFilter(trimmed, PRODUCT_SEARCH_FIELDS.posVariant, 'contains') ?? {}
      // Distinct slugs keep the match set small: only slugs are transferred, not documents.
      const [productSlugs, variantSlugs] = await Promise.all([
        this.collection.distinct('slug', productFilter as never),
        this.variants.distinct('product_slug', variantFilter as never),
      ])
      const slugs = [...new Set([...productSlugs, ...variantSlugs].map(String))]
      if (!slugs.length) return { items: [], total: 0 }
      match = { ...match, slug: { $in: slugs } }
    }
    const matchFilter = match as never
    const [total, pageDocs] = await Promise.all([
      this.collection.countDocuments(matchFilter),
      this.collection
        .find(matchFilter)
        .project({ slug: 1, name: 1 })
        .sort({ name: 1, slug: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
    ])

    const hydrated = await Promise.all(pageDocs.map((d) => this.findBySlugOrId(String(d.slug))))
    return {
      items: hydrated.filter((p): p is ProductWithVariants => Boolean(p)),
      total,
    }
  }

  async createVariant(data: {
    product_slug: string
    sku: string
    barcode?: string | null
    price: number
    currency: string
    options?: Record<string, string>
    option_value_ids?: unknown[]
    option_rules?: Array<{ option_id: unknown; allowed_value_ids?: unknown[] }>
    compare_at_price?: number
    image_path?: string
    description?: string
  }): Promise<VariantEntity> {
    const existing = await this.variants.findOne({ sku: data.sku })
    if (existing) {
      const err = new Error('DUPLICATE_SKU')
      ;(err as Error & { code?: string }).code = 'DUPLICATE_SKU'
      throw err
    }
    const barcode = data.barcode?.trim() || null
    if (barcode) {
      const barcodeOwner = await this.variants.findOne({ barcode } as never)
      if (barcodeOwner) {
        const err = new Error('DUPLICATE_BARCODE')
        ;(err as Error & { code?: string }).code = 'DUPLICATE_BARCODE'
        throw err
      }
    }
    const now = new Date()
    const doc: VariantEntity = {
      product_slug: data.product_slug,
      sku: data.sku.trim(),
      barcode,
      price: data.price,
      currency: data.currency.trim().toUpperCase(),
      options: data.options ?? {},
      ...(data.option_value_ids ? { option_value_ids: data.option_value_ids } : {}),
      ...(data.option_rules ? { option_rules: data.option_rules } : {}),
      compare_at_price: data.compare_at_price,
      image_path: data.image_path,
      description: data.description,
      created_at: now,
    }
    await this.variants.insertOne(doc as never)
    return doc
  }

  async updateVariant(
    sku: string,
    patch: Partial<
      Pick<
        VariantEntity,
        'price' | 'currency' | 'options' | 'option_value_ids' | 'option_rules' | 'compare_at_price' | 'image_path' | 'description' | 'barcode'
      >
    >,
  ): Promise<VariantEntity | null> {
    const res = await this.variants.updateOne({ sku }, { $set: patch })
    if (!res.matchedCount) return null
    return this.variants.findOne({ sku })
  }

  async deleteVariant(sku: string): Promise<boolean> {
    const res = await this.variants.deleteOne({ sku })
    if (res.deletedCount > 0) {
      await this.inventory.deleteOne({ sku })
      return true
    }
    return false
  }

  async getProductRawByIdOrSlug(idOrSlug: string): Promise<(ProductEntity & { productionRecipeId?: string; production?: Record<string, unknown> }) | null> {
    const { ObjectId } = await import('mongodb')
    let filter: Record<string, unknown> = { slug: idOrSlug }
    if (ObjectId.isValid(idOrSlug)) filter = { _id: new ObjectId(idOrSlug) }
    return this.collection.findOne(filter as never) as Promise<(ProductEntity & { productionRecipeId?: string; production?: Record<string, unknown> }) | null>
  }

  async assignProductionRecipe(idOrSlug: string, recipeId: string): Promise<boolean> {
    const { ObjectId } = await import('mongodb')
    let filter: Record<string, unknown> = { slug: idOrSlug }
    if (ObjectId.isValid(idOrSlug)) filter = { _id: new ObjectId(idOrSlug) }
    const res = await this.collection.updateOne(filter as never, {
      $set: { productionRecipeId: recipeId, updated_at: new Date() },
    })
    return res.matchedCount > 0
  }

  async unassignProductionRecipe(idOrSlug: string): Promise<boolean> {
    const { ObjectId } = await import('mongodb')
    let filter: Record<string, unknown> = { slug: idOrSlug }
    if (ObjectId.isValid(idOrSlug)) filter = { _id: new ObjectId(idOrSlug) }
    const res = await this.collection.updateOne(filter as never, {
      $unset: { productionRecipeId: '' },
      $set: { updated_at: new Date() },
    })
    return res.matchedCount > 0
  }

  async updateVariantRecipe(productSlug: string, sku: string, recipeId: string | null): Promise<boolean> {
    const { ObjectId } = await import('mongodb')
    const update =
      recipeId && ObjectId.isValid(recipeId)
        ? { $set: { production_recipe_id: new ObjectId(recipeId) } }
        : { $set: { production_recipe_id: null } }
    const res = await this.variants.updateOne({ product_slug: productSlug, sku }, update as never)
    return res.matchedCount > 0
  }

  async getVariantRaw(productSlug: string, sku: string): Promise<VariantEntity | null> {
    return this.variants.findOne({ product_slug: productSlug, sku })
  }

  async updateProductProduction(idOrSlug: string, production: Record<string, unknown>): Promise<boolean> {
    const { ObjectId } = await import('mongodb')
    let filter: Record<string, unknown> = { slug: idOrSlug }
    if (ObjectId.isValid(idOrSlug)) filter = { _id: new ObjectId(idOrSlug) }
    const set: Record<string, unknown> = { updated_at: new Date() }
    for (const [k, v] of Object.entries(production)) {
      set[`production.${k}`] = v
    }
    const res = await this.collection.updateOne(filter as never, { $set: set })
    return res.matchedCount > 0
  }

  async updateVariantProductionData(
    productSlug: string,
    sku: string,
    data: Record<string, unknown>,
  ): Promise<boolean> {
    const set: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(data)) {
      set[`production_data.${k}`] = v
    }
    const res = await this.variants.updateOne({ product_slug: productSlug, sku }, { $set: set })
    return res.matchedCount > 0
  }

  async insertCostSnapshot(doc: Record<string, unknown>): Promise<string> {
    const col = this.db.collection('variant_cost_snapshots')
    const result = await col.insertOne({ ...doc, calculated_at: new Date() })
    return result.insertedId.toString()
  }

  async listCostSnapshots(productId: string, variantSku: string, limit = 50) {
    const { ObjectId } = await import('mongodb')
    const col = this.db.collection('variant_cost_snapshots')
    return col
      .find({ product_id: new ObjectId(productId), variant_sku: variantSku })
      .sort({ calculated_at: -1 })
      .limit(limit)
      .toArray()
  }

  async getLatestSnapshotsByProduct(productId: string): Promise<
    Array<{
      _id: string
      suggested_price?: number
      margin_percentage?: number
      calculated_at?: Date
    }>
  > {
    const { ObjectId } = await import('mongodb')
    const col = this.db.collection('variant_cost_snapshots')
    return col
      .aggregate<{
        _id: string
        suggested_price?: number
        margin_percentage?: number
        calculated_at?: Date
      }>([
        { $match: { product_id: new ObjectId(productId) } },
        { $sort: { calculated_at: -1 } },
        {
          $group: {
            _id: '$variant_sku',
            suggested_price: { $first: '$suggested_price' },
            margin_percentage: { $first: '$margin_percentage' },
            calculated_at: { $first: '$calculated_at' },
          },
        },
      ])
      .toArray()
  }

  async listPromotionPicker(params: {
    skip: number
    limit: number
    search?: string
    category?: string
    brand?: string
    status?: 'active' | 'inactive'
    stock?: 'in' | 'out' | 'all'
    minPrice?: number
    maxPrice?: number
    includedCategorySlugs: Set<string>
  }) {
    const productMatch: Record<string, unknown> = {}
    if (params.search?.trim()) {
      const s = params.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      productMatch.$or = [{ name: { $regex: s, $options: 'i' } }, { slug: { $regex: s, $options: 'i' } }]
    }
    if (params.category) productMatch.category_slug = params.category
    if (params.brand) productMatch.brand = params.brand
    if (params.status) productMatch.status = params.status

    const rows = await this.collection
      .aggregate([
        { $match: productMatch },
        {
          $lookup: {
            from: 'variants',
            let: { productSlug: '$slug' },
            pipeline: [
              { $match: { $expr: { $eq: ['$product_slug', '$$productSlug'] } } },
              { $sort: { price: 1 } },
              { $limit: 1 },
              { $project: { sku: 1, price: 1 } },
            ],
            as: 'firstVariant',
          },
        },
        {
          $lookup: {
            from: 'variants',
            let: { productSlug: '$slug' },
            pipeline: [{ $match: { $expr: { $eq: ['$product_slug', '$$productSlug'] } } }, { $project: { sku: 1 } }],
            as: 'variantSkus',
          },
        },
        {
          $lookup: {
            from: 'inventory_items',
            let: { skus: '$variantSkus.sku' },
            pipeline: [
              { $match: { $expr: { $in: ['$sku', '$$skus'] } } },
              { $project: { quantity: 1, reserved: 1 } },
            ],
            as: 'inventoryRows',
          },
        },
        {
          $addFields: {
            minVariant: { $arrayElemAt: ['$firstVariant', 0] },
            availableStock: {
              $sum: {
                $map: {
                  input: '$inventoryRows',
                  as: 'inv',
                  in: { $max: [0, { $subtract: ['$$inv.quantity', { $ifNull: ['$$inv.reserved', 0] }] }] },
                },
              },
            },
          },
        },
        {
          $project: {
            _id: 1,
            slug: 1,
            name: 1,
            brand: 1,
            status: 1,
            category_slug: 1,
            image_path: 1,
            sku: '$minVariant.sku',
            basePrice: '$minVariant.price',
            availableStock: 1,
          },
        },
      ])
      .toArray()

    const filtered = rows.filter((r) => {
      const st = Number((r as { availableStock?: number }).availableStock ?? 0)
      const price = Number((r as { basePrice?: number }).basePrice ?? 0)
      if (params.stock === 'in' && st <= 0) return false
      if (params.stock === 'out' && st > 0) return false
      if (params.minPrice != null && Number.isFinite(params.minPrice) && price < params.minPrice) return false
      if (params.maxPrice != null && Number.isFinite(params.maxPrice) && price > params.maxPrice) return false
      return true
    })

    const total = filtered.length
    const pageRows = filtered.slice(params.skip, params.skip + params.limit)
    const items = pageRows.map((r) => {
      const row = r as {
        _id: unknown
        slug: string
        name: string
        brand?: string
        status?: string
        category_slug?: string
        image_path?: string
        sku?: string
        basePrice?: number
        availableStock?: number
      }
      const categorySlug = row.category_slug ? String(row.category_slug) : null
      return {
        id: String(row._id),
        slug: String(row.slug),
        name: String(row.name),
        brand: row.brand ? String(row.brand) : null,
        status: row.status ? String(row.status) : 'active',
        categorySlug,
        imagePath: row.image_path ? String(row.image_path) : null,
        sku: row.sku ? String(row.sku) : null,
        basePrice: typeof row.basePrice === 'number' ? row.basePrice : null,
        stock: Number(row.availableStock ?? 0),
        alreadyIncludedByCategory: categorySlug ? params.includedCategorySlugs.has(categorySlug) : false,
      }
    })

    return { items, total }
  }

  async listForProduction(options: {
    search?: string
    limit: number
    skip: number
    /** Si true, trae hasta 500 productos (para filtrar en memoria por repostStatus). */
    fetchAllForFilter?: boolean
  }) {
    const filter: Record<string, unknown> = {}
    if (options.search?.trim()) {
      const s = options.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      filter.$or = [{ name: { $regex: s, $options: 'i' } }, { slug: { $regex: s, $options: 'i' } }]
    }

    const fetchAll = options.fetchAllForFilter === true
    const [products, total] = await Promise.all([
      this.collection
        .find(filter, {
          projection: { _id: 1, name: 1, slug: 1, status: 1, image_path: 1, productionRecipeId: 1 },
        })
        .sort({ name: 1 })
        .skip(fetchAll ? 0 : options.skip)
        .limit(fetchAll ? 500 : options.limit)
        .toArray(),
      this.collection.countDocuments(filter),
    ])

    const productSlugs = products.map((p) => p.slug).filter(Boolean) as string[]
    const variantsBySlug = new Map<
      string,
      Array<{
        sku: string
        productionRecipeId: string | null
        costStatus: string | null
        pricingStatus: string | null
      }>
    >()
    const variantRecipeMap: Record<string, Set<string>> = {}

    if (productSlugs.length > 0) {
      const variants = await this.variants
        .find(
          { product_slug: { $in: productSlugs } },
          {
            projection: {
              product_slug: 1,
              sku: 1,
              production_recipe_id: 1,
              cost_status: 1,
              pricing_status: 1,
            },
          },
        )
        .toArray()

      for (const v of variants) {
        const slug = String(v.product_slug)
        const recipeId = v.production_recipe_id != null ? String(v.production_recipe_id) : null
        if (!variantsBySlug.has(slug)) variantsBySlug.set(slug, [])
        variantsBySlug.get(slug)!.push({
          sku: String(v.sku),
          productionRecipeId: recipeId,
          costStatus: (v as { cost_status?: string }).cost_status ?? null,
          pricingStatus: (v as { pricing_status?: string }).pricing_status ?? null,
        })
        if (recipeId) {
          if (!variantRecipeMap[slug]) variantRecipeMap[slug] = new Set()
          variantRecipeMap[slug].add(recipeId)
        }
      }
    }

    const data = products.map((p) => {
      const pid = String(p._id)
      const slug = String(p.slug ?? '')
      const recipeId = (p as unknown as { productionRecipeId?: unknown }).productionRecipeId
        ? String((p as unknown as { productionRecipeId: unknown }).productionRecipeId)
        : null
      const variants = variantsBySlug.get(slug) ?? []
      const variantRecipeCount = variantRecipeMap[slug]?.size ?? 0

      return {
        id: pid,
        name: String(p.name),
        slug,
        status: String((p as { status?: string }).status ?? 'active'),
        imagePath: (p as { image_path?: string }).image_path ?? null,
        variantCount: variants.length,
        hasRecipe: !!(recipeId || variantRecipeCount > 0),
        hasProductRecipe: !!recipeId,
        variantRecipeCount,
        productionRecipeId: recipeId,
        variants,
        variantRecipeIds: [...(variantRecipeMap[slug] ?? [])],
      }
    })

    return { data, total }
  }

  async findAssociatedWithRecipe(recipeId: string) {
    const { ObjectId } = await import('mongodb')
    const oid = ObjectId.isValid(recipeId) ? new ObjectId(recipeId) : recipeId

    const [products, variants] = await Promise.all([
      this.collection
        .find({
          $or: [{ productionRecipeId: recipeId }, { productionRecipeId: oid }],
        } as never)
        .project({ _id: 1, name: 1, slug: 1 })
        .toArray(),
      this.variants
        .find({
          $or: [{ production_recipe_id: recipeId }, { production_recipe_id: oid }],
        } as never)
        .project({ _id: 1, product_slug: 1, sku: 1 })
        .toArray(),
    ])

    return {
      products: products.map((p) => ({
        id: String(p._id),
        name: String(p.name),
        slug: String(p.slug),
        type: 'product' as const,
      })),
      variants: variants.map((v) => ({
        id: String(v._id),
        productSlug: String(v.product_slug),
        sku: String(v.sku),
        type: 'variant' as const,
      })),
      totalAssociated: products.length + variants.length,
    }
  }

  async updateVariantPrice(sku: string, price: number): Promise<boolean> {
    const result = await this.variants.updateOne(
      { sku } as never,
      { $set: { price, updated_at: new Date() } },
    )
    return result.matchedCount > 0
  }

  async updateVariantPricingState(
    productSlug: string,
    sku: string,
    patch: {
      suggestedPrice: number
      pricingStatus: string
      costStatus: string
      productionData?: Record<string, unknown>
    },
  ): Promise<boolean> {
    const set: Record<string, unknown> = {
      suggested_price: patch.suggestedPrice,
      pricing_status: patch.pricingStatus,
      cost_status: patch.costStatus,
      updated_at: new Date(),
    }
    if (patch.productionData) {
      for (const [k, v] of Object.entries(patch.productionData)) {
        set[`production_data.${k}`] = v
      }
    }
    const result = await this.variants.updateOne({ product_slug: productSlug, sku } as never, { $set: set })
    return result.matchedCount > 0
  }


  /** Resumen de valoración denormalizado para tarjetas de catálogo (lo escribe el módulo de reseñas). */
  async updateRatingSummary(productSlug: string, average: number, count: number): Promise<void> {
    await this.collection.updateOne(
      { slug: productSlug } as never,
      { $set: { average_rating: average, reviews_count: count, updated_at: new Date() } } as never,
    )
  }
  /** Tasas de IVA por slug en una sola consulta (para congelar la tasa en cada línea de la orden). */
  async findTaxRatesBySlugs(slugs: string[]): Promise<Map<string, number | null>> {
    const unique = [...new Set(slugs.filter(Boolean))]
    const rates = new Map<string, number | null>()
    if (!unique.length) return rates
    const docs = await this.collection
      .find({ slug: { $in: unique } } as never)
      .project({ slug: 1, tax_rate: 1 })
      .toArray()
    for (const doc of docs) rates.set(String(doc.slug), typeof doc.tax_rate === 'number' ? doc.tax_rate : null)
    return rates
  }

}
