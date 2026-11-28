import { z } from 'zod'

export const registerPushDeviceSchema = z
  .object({
    fcmToken: z.string().min(20).max(4096),
    platform: z.enum(['android', 'ios']).default('android'),
    deviceLabel: z.string().trim().max(120).optional(),
    appVersion: z
      .string()
      .max(32)
      .regex(/^[0-9A-Za-z.+-]+$/)
      .optional(),
  })
  .strict()

export const unregisterPushDeviceSchema = z
  .object({
    fcmToken: z.string().min(20).max(4096),
  })
  .strict()

export const pushDeviceIdParamsSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) })
