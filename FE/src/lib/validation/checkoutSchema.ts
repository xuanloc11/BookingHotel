import { z } from "zod";

import { sanitizePhoneNumber, sanitizeTextInput } from "./sanitize";

function cleanRequiredString(maxLength: number, label: string) {
  return z
    .string()
    .transform(sanitizeTextInput)
    .refine((value) => value.length > 0, `${label} is required.`)
    .refine(
      (value) => value.length <= maxLength,
      `${label} must be ${maxLength} characters or fewer.`,
    );
}

export const bookingGuestCountsSchema = z
  .object({
    adults: z.coerce.number().int().min(1).max(12),
    children: z.coerce.number().int().min(0).max(12),
    rooms: z.coerce.number().int().min(1).max(6),
  })
  .strict();

export const checkoutCustomerSchema = z
  .object({
    first_name: cleanRequiredString(80, "First name"),
    last_name: cleanRequiredString(80, "Last name"),
    email: z
      .string()
      .transform(sanitizeTextInput)
      .pipe(z.string().email().max(254))
      .transform((value) => value.toLowerCase()),
    phone: z
      .string()
      .transform(sanitizePhoneNumber)
      .refine((value) => value.length >= 7, "Phone number is too short.")
      .refine((value) => value.length <= 30, "Phone number is too long."),
    country: z
      .string()
      .optional()
      .transform((value) => (value ? sanitizeTextInput(value) : undefined)),
    special_requests: z
      .string()
      .optional()
      .transform((value) => (value ? sanitizeTextInput(value).slice(0, 500) : undefined)),
  })
  .strict();

export const bookingPaymentIntentSchema = z
  .object({
    method: z.enum(["pay_at_hotel", "bank_transfer", "card"]),
    provider: z.enum(["manual", "stripe", "vnpay", "momo"]).optional(),
    payment_token: z
      .string()
      .optional()
      .transform((value) => (value ? sanitizeTextInput(value).slice(0, 256) : undefined)),
    return_url: z.string().url().optional(),
  })
  .strict();

export const createBookingRequestSchema = z
  .object({
    quote_id: z.string().min(1).max(32),
    hold_id: z.string().min(1).max(50),
    idempotency_key: z.string().min(1).max(128),
    customer: checkoutCustomerSchema,
    payment: bookingPaymentIntentSchema,
  })
  .strict();

export type ParsedCreateBookingRequest = z.infer<typeof createBookingRequestSchema>;
