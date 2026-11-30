import { apiFetch } from './fetch';

export interface OtpRequestResponse {
  resendAfterSeconds: number;
  turnstileRequired?: boolean;
}

export interface OtpVerifyResponse {
  accessToken: string;
  refreshToken: string;
}

export interface MeResponse {
  id: string;
  /** Masked. Null for players who signed up with email or Google. */
  phone: string | null;
  email: string | null;
  /** How this player can sign in: phone + code, Clerk (email code or Google), or both. */
  signInMethods: ('phone' | 'clerk')[];
  displayName: string | null;
  role: string;
  jurisdictionState: string | null;
  identityTier: string;
  createdAt: string;
}

export interface UsernameAvailability {
  username: string;
  available: boolean;
  /** Why it can't be used (format, reserved or taken); null when available. */
  reason: string | null;
}

export interface UpdateMeRequest {
  displayName?: string;
  jurisdictionState?: string;
}

export const authApi = {
  /** `inviteCode` is needed for new numbers while the closed beta is invite-only (Sprint 16). */
  requestOtp: (phone: string, turnstileToken?: string, inviteCode?: string) =>
    apiFetch<OtpRequestResponse>('/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify({ phone, turnstileToken, inviteCode: inviteCode || undefined }),
    }),

  verifyOtp: (phone: string, code: string, inviteCode?: string) =>
    apiFetch<OtpVerifyResponse>('/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ phone, code, inviteCode: inviteCode || undefined }),
    }),

  /**
   * Email-code or Google sign-in: exchanges a Clerk session token for the same RAISE tokens
   * `verifyOtp` returns. `inviteCode` is needed for new accounts while the beta is invite-only.
   */
  clerkSignIn: (token: string, inviteCode?: string) =>
    // No refresh-and-retry on 401: there is no session yet, and a refused sign-in must show
    // its own message, not "Your session ended".
    apiFetch<OtpVerifyResponse>(
      '/auth/clerk',
      { method: 'POST', body: JSON.stringify({ token, inviteCode: inviteCode || undefined }) },
      false,
    ),

  refresh: (refreshToken: string) =>
    apiFetch<OtpVerifyResponse>('/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    }),

  logout: (refreshToken: string) =>
    apiFetch<{ ok: boolean }>('/auth/logout', {
      method: 'POST',
      body: JSON.stringify({ refreshToken }),
    }),

  logoutAll: () =>
    apiFetch<{ ok: boolean; revoked: number }>('/auth/logout-all', {
      method: 'POST',
    }),

  me: () => apiFetch<MeResponse>('/auth/me'),

  /** Audit B28: everything held about the player (right of access). */
  exportMe: () => apiFetch<Record<string, unknown>>('/auth/me/export'),

  /** Audit B28: delete the account; the username must be typed to confirm. */
  deleteMe: (confirmUsername: string) =>
    apiFetch<{ deleted: true }>('/auth/me/delete', {
      method: 'POST',
      body: JSON.stringify({ confirmUsername }),
    }),

  /** Live check while typing: format, reserved names and whether another player has it. */
  usernameAvailable: (username: string, init?: { signal?: AbortSignal }) =>
    apiFetch<UsernameAvailability>(
      `/auth/username-available?username=${encodeURIComponent(username)}`,
      init,
    ),

  updateMe: (data: UpdateMeRequest) =>
    apiFetch<MeResponse>('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
};
