import { z } from 'zod'
// Enlaces e imágenes publicados en la tienda: ruta interna o https (nunca javascript:, data: ni //host).
import { safeLinkHref } from './store-settings.schema.js'
import {
  isStoreBannerPosition,
  type StoreBannerPosition,
} from '../../catalog/domain/store-banner.entity.js'
import { depositPolicySchema } from '../../catalog/domain/deposit-policy.js'

export const adminProductCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().max(8000).optional(),
  /** Obligatoria: la categoría se deriva de la subcategoría en el servidor. */
  subcategory_id: z.string().regex(/^[a-f0-9]{24}$/i, 'subcategory_id inválido'),
  brand: z.string().max(120).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  image_path: z.string().max(500).optional(),
  tax_rate: z.number().min(0).max(100).nullable().optional(),
})

export const adminProductPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .optional(),
    description: z.string().max(8000).optional().nullable(),
    /** null no es válido: todo producto con subcategoría asignada debe mantenerla. */
    subcategory_id: z.string().regex(/^[a-f0-9]{24}$/i, 'subcategory_id inválido').optional(),
    brand: z.string().max(120).optional().nullable(),
    status: z.enum(['active', 'inactive']).optional(),
    image_path: z.string().max(500).optional().nullable(),
    tax_rate: z.number().min(0).max(100).nullable().optional(),
    highlights: z.array(z.string().max(80)).max(8).optional().nullable(),
    option_axes: z
      .array(
        z.object({
          id: z.string().optional(),
          name: z.string().min(1).max(120),
          position: z.number().int().min(0).optional(),
          values: z
            .array(
              z.union([
                z.string(),
                z.object({
                  id: z.string().optional(),
                  optionId: z.string().optional(),
                  value: z.string().min(1).max(200),
                  slug: z.string().optional(),
                  position: z.number().int().min(0).optional(),
                }),
              ]),
            )
            .min(1),
        }),
      )
      .optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: 'Vacío' })

const catalogSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

const catalogStatusSchema = z.enum(['active', 'inactive'])

export const adminCategorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: catalogSlugSchema,
  description: z.string().trim().max(2000).nullable().optional(),
  image_path: z.string().trim().max(500).nullable().optional(),
  status: catalogStatusSchema.optional(),
  sort_order: z.number().int().min(0).max(100000).optional(),
})

export const adminCategoryPatchSchema = adminCategorySchema.partial()

export const adminCategoryStatusSchema = z.object({ status: catalogStatusSchema })

export const adminSubcategorySchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: catalogSlugSchema,
  description: z.string().trim().max(2000).nullable().optional(),
  image_path: z.string().trim().max(500).nullable().optional(),
  status: catalogStatusSchema.optional(),
  sort_order: z.number().int().min(0).max(100000).optional(),
})

export const adminSubcategoryPatchSchema = adminSubcategorySchema.partial()

export const adminOrderPatchSchema = z
  .object({
    status: z.enum(['pending', 'paid', 'shipped', 'delivered', 'cancelled', 'expired']).optional(),
    paymentStatus: z
      .enum([
        'unpaid',
        'pending',
        'in_process',
        'pending_manual',
        'paid',
        'refunded',
        'failed',
        'expired',
        'deposit_pending',
        'deposit_paid',
        'final_payment_pending',
        'payment_completed',
      ])
      .optional(),
    notes: z.string().max(2000).optional(),
    cancellationReason: z.string().max(1000).optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: 'Vacío' })

export const adminCancellationResolveSchema = z.object({
  resolution: z.enum(['approved', 'rejected', 'info_needed']),
  adminNote: z.string().max(1000).optional(),
  customerResponse: z.string().max(1000).optional(),
})

const productEntrySchema = z.object({
  product_slug: z.string().min(1).max(200),
  percent_off: z.union([z.number().min(0).max(100), z.null()]),
})

export const promotionUpsertSchema = z
  .object({
    name: z.string().min(1).max(200),
    description: z.string().max(8000).optional().nullable(),
    banner_url: z
      .union([safeLinkHref, z.literal('')])
      .optional()
      .nullable(),
    color: z
      .union([z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Color HEX inválido (#rrggbb)'), z.literal('')])
      .optional()
      .nullable(),
    active: z.boolean().optional(),
    starts_at: z.string(),
    ends_at: z.string(),
    priority: z.number().int().min(0).max(999999).optional(),
    apply_general_discount: z.boolean(),
    general_percent_off: z.number().min(0).max(100).optional().nullable(),
    category_slugs: z.array(z.string().min(1).max(200)).optional(),
    product_entries: z.array(productEntrySchema).optional(),
    notification_image_slug: z
      .union([z.string().max(200), z.literal('')])
      .optional()
      .nullable(),
    notification_image_path: z
      .union([z.string().max(2000), z.literal('')])
      .optional()
      .nullable(),
  })
  .superRefine((data, ctx) => {
    const starts = new Date(data.starts_at)
    const ends = new Date(data.ends_at)
    if (Number.isNaN(starts.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'fecha inicio inválida',
        path: ['starts_at'],
      })
    }
    if (Number.isNaN(ends.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'fecha fin inválida',
        path: ['ends_at'],
      })
    }
    if (!Number.isNaN(starts.getTime()) && !Number.isNaN(ends.getTime()) && ends <= starts) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La fecha de fin debe ser posterior al inicio',
        path: ['ends_at'],
      })
    }
  })

export type PromotionUpsertInput = z.infer<typeof promotionUpsertSchema>

export const storeBannerUpsertSchema = z
  .object({
    active: z.boolean().optional(),
    position: z.string().refine((v): v is StoreBannerPosition => isStoreBannerPosition(v), {
      message: 'posición inválida',
    }),
    priority: z.number().int().min(0).max(999999).optional(),
    starts_at: z.string(),
    ends_at: z.string(),
    image_url: safeLinkHref,
    title: z.string().max(300).optional().nullable(),
    subtitle: z.string().max(800).optional().nullable(),
    cta_label: z.string().max(120).optional().nullable(),
    cta_href: z.union([safeLinkHref, z.literal('')]).optional().nullable(),
    promotion_id: z.string().max(64).optional().nullable(),
    category_slug: z.string().max(200).optional().nullable(),
    collection_slug: z.string().max(200).optional().nullable(),
  })
  .superRefine((data, ctx) => {
    const s = new Date(data.starts_at)
    const e = new Date(data.ends_at)
    if (Number.isNaN(s.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'fecha inicio inválida',
        path: ['starts_at'],
      })
    }
    if (Number.isNaN(e.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'fecha fin inválida',
        path: ['ends_at'],
      })
    }
    if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime()) && e <= s) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La fecha de fin debe ser posterior al inicio',
        path: ['ends_at'],
      })
    }
  })

export type StoreBannerUpsertInput = z.infer<typeof storeBannerUpsertSchema>

export const adminVariantCreateSchema = z.object({
  sku: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9._-]+$/),
  barcode: z
    .string()
    .trim()
    .min(4)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  price: z.number().positive(),
  currency: z.string().min(1).max(8),
  options: z.record(z.string()).optional(),
  compare_at_price: z.number().positive().optional(),
  image_path: z.string().max(500).optional(),
})

export const adminVariantPatchSchema = z
  .object({
    barcode: z
      .union([
        z
          .string()
          .trim()
          .min(4)
          .max(64)
          .regex(/^[A-Za-z0-9._-]+$/),
        z.null(),
      ])
      .optional(),
    price: z.number().positive().optional(),
    currency: z.string().min(1).max(8).optional(),
    options: z.record(z.string()).optional(),
    compare_at_price: z.number().positive().optional().nullable(),
    image_path: z.string().max(500).optional().nullable(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: 'Vacío' })

export const adminInventoryUpsertSchema = z
  .object({
    // Ausente = conservar el stock actual (permite actualizar solo la política de anticipo).
    quantity: z.number().int().min(0).optional(),
    reserved: z.number().int().min(0).optional(),
    warehouse: z.string().max(100).optional(),
    is_per_order: z.boolean().optional(),
    deposit_policy: depositPolicySchema.nullable().optional(),
    expected_version: z.number().int().min(0).optional(),
  })
  .refine((o) => Object.keys(o).length > 0, { message: 'Vacío' })
  .refine((o) => o.deposit_policy === undefined || o.expected_version !== undefined, {
    message: 'Falta la versión de la política (expected_version).',
    path: ['expected_version'],
  })

export const adminPromotionActiveSchema = z.object({
  active: z.boolean(),
})

export const adminDepositConfigureSchema = z.object({
  percentage: z.number().min(1).max(99),
})

export const adminPaymentAmountSchema = z.object({
  amount: z.number().min(0),
  note: z.string().max(500).optional(),
})

export const adminProductOptionsSchema = z.object({
  axes: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        position: z.number().int().min(0).optional(),
        values: z
          .array(
            z.object({
              value: z.string().min(1).max(200),
              position: z.number().int().min(0).optional(),
            }),
          )
          .min(1),
      }),
    )
    .max(3),
})

export const adminBankTransferDetailsSchema = z
  .object({
    bankName: z.string().trim().min(1).max(120),
    accountNumber: z.string().trim().min(1).max(80),
    accountHolder: z.string().trim().min(1).max(160),
    taxId: z.string().trim().max(40).optional(),
    instructions: z.string().trim().max(500).optional(),
  })
  .nullable()

export const adminPaymentMethodsSchema = z.object({
  methods: z
    .array(
      z.object({
        methodId: z.enum(['mercadopago', 'manual', 'cash', 'bank_transfer']),
        isActive: z.boolean(),
        displayName: z.string().trim().min(1).max(80).optional(),
        description: z.string().trim().max(300).optional(),
        estimatedProcessingTime: z.string().trim().max(60).optional(),
      }),
    )
    .min(1)
    .max(10),
  bankTransferDetails: adminBankTransferDetailsSchema.optional(),
})

export const adminRevokeSessionSchema = z.object({
  sessionId: z.string().min(1),
})

export const adminFeedbackReviewPatchSchema = z.object({
  hidden: z.boolean().optional(),
  featured: z.boolean().optional(),
})

export const adminFeedbackQuestionPatchSchema = z.object({
  hidden: z.boolean().optional(),
  answered: z.boolean().optional(),
})

export const adminAssignRecipeSchema = z.object({
  recipeId: z.string().min(1),
})

export const adminVariantRecipePatchSchema = z.object({
  recipeId: z.string().nullable(),
})

export const adminPricingCalculateSchema = z.object({
  costTotal: z.number().min(0),
  costPerUnit: z.number().min(0),
  marginPercentage: z.number().min(0).max(1000),
})

export const adminPricingSimulateSchema = z.object({
  costPerUnit: z.number().min(0),
  margins: z.array(z.number().min(0).max(1000)).optional(),
})

export const adminPricingSuggestMarginSchema = z.object({
  costPerUnit: z.number().min(0),
})

export const adminVariantCostCalculateSchema = z.object({
  margin: z.number().min(0).max(1000).optional(),
  autoApprove: z.boolean().optional(),
})

const costBreakdownCategorySchema = z.object({
  label: z.string(),
  amount: z.number(),
  details: z.array(z.object({ name: z.string(), amount: z.number() })).optional(),
})

export const adminCostSnapshotSchema = z.object({
  marginPercentage: z.number().min(0).max(1000),
  suggestedPrice: z.number().min(0),
  totalCost: z.number().min(0),
  costPerUnit: z.number().min(0),
  priceApplied: z.number().optional(),
  currency: z.string().default('COP'),
  recipeId: z.string(),
  recipeVersion: z.number(),
  breakdown: z.object({
    materials: costBreakdownCategorySchema,
    packaging: costBreakdownCategorySchema,
    labor: costBreakdownCategorySchema,
    services: costBreakdownCategorySchema,
    indirectCosts: costBreakdownCategorySchema,
    waste: costBreakdownCategorySchema,
  }),
})

export const adminRegistryModuleSchema = z.object({
  key: z.string().min(1).max(100),
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  icon: z.string().nullable().optional(),
  route: z.string().nullable().optional(),
  section: z.string().nullable().optional(),
  parentKey: z.string().nullable().optional(),
  order: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
})
