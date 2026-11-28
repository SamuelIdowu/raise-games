import { z } from 'zod';
import { phoneSchema, usernameSchema } from '@raise/schemas';

/** Closed-beta invite code (Sprint 16); validated against the alphabet in beta/invites. */
const inviteCodeField = z.string().trim().max(32).optional();

export const otpRequestSchema = z.object({
  phone: phoneSchema,
  turnstileToken: z.string().optional(),
  inviteCode: inviteCodeField,
});

export const otpVerifySchema = z.object({
  phone: phoneSchema,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  inviteCode: inviteCodeField,
});

/** GET /auth/username-available?username= — the raw entry; the service reports format issues. */
export const usernameQuerySchema = z.object({ username: z.string().max(64) });

export const refreshSchema = z.object({ refreshToken: z.string().min(1) });
export const logoutSchema = z.object({ refreshToken: z.string().min(1) });

export const updateMeSchema = z
  .object({
    displayName: usernameSchema.optional(),
    jurisdictionState: z.string().min(1).max(64).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });

export type OtpRequest = z.infer<typeof otpRequestSchema>;
export type OtpVerify = z.infer<typeof otpVerifySchema>;

/** A Clerk session token from the web app, exchanged once for a RAISE session. */
export const clerkSignInSchema = z.object({
  token: z.string().min(20).max(8192),
  inviteCode: inviteCodeField,
});
export type ClerkSignIn = z.infer<typeof clerkSignInSchema>;
export type RefreshRequest = z.infer<typeof refreshSchema>;
export type LogoutRequest = z.infer<typeof logoutSchema>;
export type UpdateMe = z.infer<typeof updateMeSchema>;
export type UsernameQuery = z.infer<typeof usernameQuerySchema>;
