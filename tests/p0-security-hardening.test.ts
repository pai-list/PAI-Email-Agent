import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class MockDurableObject<E = unknown> {
    protected ctx: unknown;
    protected env: E;
    constructor(ctx: unknown, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import emailRouter from '../worker/email-router/src/index.js';
import webhookProcessor from '../worker/webhook-processor/src/index.js';
import emailSender from '../worker/email-sender/src/index.js';
import { signJWT, verifyJWT, verifySvixWebhookSignature } from '../worker/shared/src/crypto.js';
import type { CloudflareEnv, ExecutionContext, KVNamespace } from '../worker/shared/src/types.js';

function createMockEnv(overrides: Partial<CloudflareEnv> = {}): CloudflareEnv {
  const emptyKv: KVNamespace = {
    get: vi.fn().mockResolvedValue(null),
    put: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue({ keys: [] }),
  };

  return {
    RESEND_API_KEY: 're_test',
    RESEND_API_URL: 'https://api.resend.com',
    RESEND_WEBHOOK_SECRET: 'whsec_' + btoa('super-secret-resend-key-32-bytes'),
    CF_API_TOKEN: 'cf_test',
    JWT_SECRET: 'jwt-test-secret-0123456789abcdef',
    WEBHOOK_SECRET: 'internal-webhook-secret-xyz',
    ADMIN_API_KEY: 'admin-secret-key-abc',
    ENVIRONMENT: 'production',
    JWT_ISSUER: 'pai-email-agent',
    JWT_AUDIENCE: 'pai-agents',
    DOMAIN: 'axiomid.app',
    EMAIL_KV: emptyKv,
    AGENT_KV: emptyKv,
    RATE_LIMIT_KV: emptyKv,
    WEBHOOK_KV: emptyKv,
    AGENT_INBOX_DO: {
      idFromName: vi.fn((n: string) => ({ toString: () => n })),
      newUniqueId: vi.fn(() => ({ toString: () => 'unique' })),
      get: vi.fn(() => ({
        fetch: vi.fn().mockResolvedValue(Response.json({ emails: [], total: 0 })),
      })),
    },
    ...overrides,
  };
}

const mockCtx: ExecutionContext = {
  waitUntil: vi.fn(),
  passThroughOnException: vi.fn(),
};

async function signSvix(payload: string, svixId: string, svixTimestamp: string, rawSecret: string): Promise<string> {
  const secretBytes = new TextEncoder().encode(rawSecret);
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${svixId}.${svixTimestamp}.${payload}`));
  let bin = '';
  for (const b of new Uint8Array(sig)) bin += String.fromCharCode(b);
  return `v1,${btoa(bin)}`;
}

describe('PAI-Email-Agent P0 Security Hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('email-router auth & DO routing', () => {
    it('rejects unauthenticated POST /email and GET /admin/inbox/* with 401', async () => {
      const env = createMockEnv();

      const res1 = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'a@b.com', to: ['alice@agents.axiomid.app'], subject: 'hi', headers: {}, attachments: [], rawSize: 10 }),
        }),
        env,
        mockCtx,
      );
      expect(res1.status).toBe(401);

      const res2 = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/admin/inbox/alice'),
        env,
        mockCtx,
      );
      expect(res2.status).toBe(401);

      const res3 = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/admin/inbox/alice/msg-1'),
        env,
        mockCtx,
      );
      expect(res3.status).toBe(401);
    });

    it('blocks cross-agent inbox access with 403 and allows own-agent JWT or X-PAI-Admin-Key', async () => {
      const stubFetch = vi.fn().mockResolvedValue(Response.json({ emails: [], total: 0 }));
      const env = createMockEnv({
        AGENT_INBOX_DO: {
          idFromName: vi.fn((n: string) => ({ toString: () => n })),
          newUniqueId: vi.fn(() => ({ toString: () => 'u' })),
          get: vi.fn(() => ({ fetch: stubFetch })),
        },
      });

      const bobToken = await signJWT(
        {
          sub: 'bob',
          agentName: 'bob',
          agentDomain: 'bob.axiomid.app',
          permissions: ['email:read'],
          emailQuota: { hourly: 10, daily: 100, monthly: 1000 },
        },
        env.JWT_SECRET,
        { issuer: env.JWT_ISSUER, audience: env.JWT_AUDIENCE },
      );

      // Bob trying to read Alice's inbox -> 403
      const forbidden = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/admin/inbox/alice', {
          headers: { Authorization: `Bearer ${bobToken}` },
        }),
        env,
        mockCtx,
      );
      expect(forbidden.status).toBe(403);
      expect(stubFetch).not.toHaveBeenCalled();

      // Bob reading Bob's inbox -> 200 and calls canonical /internal/admin/list path
      const allowed = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/admin/inbox/bob', {
          headers: { Authorization: `Bearer ${bobToken}` },
        }),
        env,
        mockCtx,
      );
      expect(allowed.status).toBe(200);
      const calledReq = stubFetch.mock.calls[0][0] as Request;
      expect(new URL(calledReq.url).pathname).toBe('/internal/admin/list');
    });

    it('normalizes inbound email shape and targets /internal/store on authenticated POST /email', async () => {
      const stubFetch = vi.fn().mockResolvedValue(
        Response.json({ id: 'msg-1', agentName: 'alice' }),
      );
      const env = createMockEnv({
        AGENT_INBOX_DO: {
          idFromName: vi.fn((n: string) => ({ toString: () => n })),
          newUniqueId: vi.fn(() => ({ toString: () => 'u' })),
          get: vi.fn(() => ({ fetch: stubFetch })),
        },
      });

      const res = await emailRouter.fetch(
        new Request('https://mail.axiomid.app/email', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-PAI-Internal-Secret': env.WEBHOOK_SECRET,
          },
          body: JSON.stringify({
            from: 'Sender <sender@example.com>',
            to: ['alice@agents.axiomid.app'],
            subject: 'Hello',
            text: 'Body',
            headers: {},
            attachments: [],
            rawSize: 42,
          }),
        }),
        env,
        mockCtx,
      );

      expect(res.status).toBe(202);
      const storeReq = stubFetch.mock.calls[0][0] as Request;
      expect(new URL(storeReq.url).pathname).toBe('/internal/store');
      const sentBody = (await storeReq.json()) as { email: { from: { email: string }; to: Array<{ email: string }> } };
      expect(sentBody.email.from.email).toBe('sender@example.com');
      expect(sentBody.email.to[0].email).toBe('alice@agents.axiomid.app');
    });
  });

  describe('webhook-processor admin auth', () => {
    it('rejects unauthenticated /process, /stats, /retry-failed with 401 and accepts X-PAI-Admin-Key', async () => {
      const env = createMockEnv();

      for (const [method, path] of [
        ['POST', '/process'],
        ['GET', '/stats'],
        ['POST', '/retry-failed'],
      ] as const) {
        const unauth = await webhookProcessor.fetch(
          new Request(`https://webhooks.axiomid.app${path}`, { method }),
          env,
          mockCtx,
        );
        expect(unauth.status).toBe(401);
      }

      const authStats = await webhookProcessor.fetch(
        new Request('https://webhooks.axiomid.app/stats', {
          headers: { 'X-PAI-Admin-Key': env.ADMIN_API_KEY! },
        }),
        env,
        mockCtx,
      );
      expect(authStats.status).toBe(200);
    });
  });

  describe('Resend / Svix webhook verification & JWT hardening', () => {
    it('verifies valid Svix headers and rejects forged or expired timestamps', async () => {
      const rawSecret = 'super-secret-resend-key-32-bytes';
      const whsec = `whsec_${btoa(rawSecret)}`;
      const payload = JSON.stringify({
        type: 'email.delivered',
        created_at: new Date().toISOString(),
        data: { email_id: 're_1', from: 'a@b.com', to: ['c@d.com'], subject: 'Hi' },
      });
      const svixId = 'msg_12345';
      const nowTs = Math.floor(Date.now() / 1000).toString();
      const validSig = await signSvix(payload, svixId, nowTs, rawSecret);

      expect(await verifySvixWebhookSignature(payload, svixId, nowTs, validSig, whsec)).toBe(true);
      expect(await verifySvixWebhookSignature(payload, svixId, nowTs, 'v1,bad', whsec)).toBe(false);

      // Expired timestamp (10 minutes old) must fail replay guard
      const staleTs = (Math.floor(Date.now() / 1000) - 600).toString();
      const staleSig = await signSvix(payload, svixId, staleTs, rawSecret);
      expect(await verifySvixWebhookSignature(payload, svixId, staleTs, staleSig, whsec)).toBe(false);

      // Missing Svix headers on /webhook/resend -> 400
      const env = createMockEnv({ RESEND_WEBHOOK_SECRET: whsec });
      const missingRes = await emailSender.fetch(
        new Request('https://mail.axiomid.app/webhook/resend', {
          method: 'POST',
          body: payload,
        }),
        env,
        mockCtx,
      );
      expect(missingRes.status).toBe(400);

      // Valid Svix headers -> 200
      const okRes = await emailSender.fetch(
        new Request('https://mail.axiomid.app/webhook/resend', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'svix-id': svixId,
            'svix-timestamp': nowTs,
            'svix-signature': validSig,
          },
          body: payload,
        }),
        env,
        mockCtx,
      );
      expect(okRes.status).toBe(200);
    });

    it('verifyJWT rejects empty secret and algorithm mismatch', async () => {
      const token = await signJWT({ sub: 'alice' }, 'real-secret');
      expect(await verifyJWT(token, '')).toBeNull();
      expect(await verifyJWT(token, 'real-secret', { algorithm: 'Ed25519' })).toBeNull();
    });
  });
});
