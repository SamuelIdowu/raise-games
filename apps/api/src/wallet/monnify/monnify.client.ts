import { z } from 'zod';
import { MONNIFY_PATHS, monnifyResponse } from './monnify.mapping';

/** Monnify answered and said no (a definite outcome), as opposed to a network failure. */
export class MonnifyRejection extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly responseCode: string | undefined,
  ) {
    super(message);
    this.name = 'MonnifyRejection';
  }
}

const TIMEOUT_MS = 15_000;

/**
 * Sprint 23: Monnify's HTTP plumbing, shared by the payments adapter and the KYC adapter.
 * Login with Basic auth, a cached bearer token renewed a minute before expiry, a timeout on
 * every call, and Monnify's `{ requestSuccessful, responseMessage, responseBody }` wrapper
 * unpacked: a "no" from Monnify is a MonnifyRejection; a network error or 5xx is a plain
 * Error (unknown outcome).
 */
export class MonnifyClient {
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly config: { baseUrl: string; apiKey: string; secretKey: string },
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.config.apiKey}:${this.config.secretKey}`).toString('base64');
    const body = z
      .object({ accessToken: z.string().min(1), expiresIn: z.number().positive() })
      .parse(await this.request('POST', MONNIFY_PATHS.login, undefined, `Basic ${basic}`));
    this.token = { value: body.accessToken, expiresAt: Date.now() + body.expiresIn * 1000 };
    return body.accessToken;
  }

  async call(method: 'GET' | 'POST', path: string, payload?: unknown): Promise<unknown> {
    return this.request(method, path, payload, `Bearer ${await this.accessToken()}`);
  }

  /** One request; returns `responseBody`. Throws MonnifyRejection when Monnify says no. */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    payload: unknown,
    authorization: string,
  ): Promise<unknown> {
    const res = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 500) {
      throw new Error(`Monnify ${method} ${path.split('?')[0]} failed with HTTP ${res.status}`);
    }
    const parsed = monnifyResponse.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      throw new Error(`Monnify ${method} ${path.split('?')[0]}: unexpected response`);
    }
    if (!parsed.data.requestSuccessful || res.status >= 400) {
      throw new MonnifyRejection(
        parsed.data.responseMessage ?? `Monnify refused the request (HTTP ${res.status})`,
        res.status >= 400 ? res.status : 400,
        parsed.data.responseCode,
      );
    }
    return parsed.data.responseBody;
  }
}
