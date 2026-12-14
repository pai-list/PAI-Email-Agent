/**
 * PAI Email Router - Inbound Email Handler
 *
 * Triggered by Cloudflare Email Routing catch-all rule for *@agents.axiomid.app
 * Parses emails, stores in Durable Object, delivers webhook to agent
 */

import { Router, type IRequest } from 'itty-router';
import { AgentInboxDO } from './storage.js';
import { extractAgentName, normalizeEmailForStorage, parseEmailMessage } from './router.js';
import { constantTimeEqual, generateCorrelationId, verifyJWT } from '../../shared/src/crypto.js';
import type {
  AgentPassportClaims,
  CloudflareEnv,
  EmailHeaders,
  EmailMessage,
  ForwardableEmailMessage,
  StoredEmail,
} from '../../shared/src/types.js';

// ──────────────────────────────────────────────────────────────
// Auth Helpers (Fail-Closed Security Boundaries)
// ──────────────────────────────────────────────────────────────

async function authorizeInboundHttpEmail(
  request: Request,
  env: CloudflareEnv,
): Promise<Response | null> {
  const internalSecret = request.headers.get('X-PAI-Internal-Secret')?.trim();
  if (internalSecret && env.WEBHOOK_SECRET && constantTimeEqual(internalSecret, env.WEBHOOK_SECRET)) {
    return null;
  }

  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ') && env.JWT_SECRET) {
    const token = authHeader.slice(7).trim();
    const claims = (await verifyJWT(token, env.JWT_SECRET, {
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    })) as AgentPassportClaims | null;
    if (claims && Array.isArray(claims.permissions) && claims.permissions.includes('email:receive')) {
      return null;
    }
    if (claims) {
      return new Response('Forbidden: email:receive permission required', { status: 403 });
    }
  }

  return new Response('Unauthorized', { status: 401 });
}

async function authorizeAdminInbox(
  request: Request,
  env: CloudflareEnv,
  targetAgentName: string,
): Promise<Response | null> {
  const adminKey = request.headers.get('X-PAI-Admin-Key')?.trim();
  const configuredAdminKey = env.ADMIN_API_KEY?.trim();
  if (adminKey && configuredAdminKey && constantTimeEqual(adminKey, configuredAdminKey)) {
    return null;
  }

  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ') && env.JWT_SECRET) {
    const token = authHeader.slice(7).trim();
    const claims = (await verifyJWT(token, env.JWT_SECRET, {
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    })) as AgentPassportClaims | null;
    if (!claims) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (!Array.isArray(claims.permissions) || !claims.permissions.includes('email:read')) {
      return new Response('Forbidden: email:read permission required', { status: 403 });
    }
    if (claims.agentName.toLowerCase() !== targetAgentName.toLowerCase()) {
      return new Response('Forbidden: cannot access another agent inbox', { status: 403 });
    }
    return null;
  }

  return new Response('Unauthorized', { status: 401 });
}

// ──────────────────────────────────────────────────────────────
// Main Handler
// ──────────────────────────────────────────────────────────────

const router = Router<IRequest, [CloudflareEnv, ExecutionContext]>();

// Health check
router.get('/health', () => new Response('OK', { status: 200 }));

// Email Routing trigger endpoint (HTTP fallback — authenticated)
router.post('/email', async (request, env, ctx) => {
  const authError = await authorizeInboundHttpEmail(request, env);
  if (authError) return authError;

  const correlationId = generateCorrelationId();
  const startTime = Date.now();

  try {
    // Parse the email from Cloudflare Email Routing (HTTP fallback)
    const emailMessage = await parseHttpEmail(request);

    // Extract agent name from recipient
    const agentName = extractAgentName(emailMessage.to);
    if (!agentName) {
      console.warn(`[${correlationId}] No valid agent found in recipients: ${emailMessage.to.join(', ')}`);
      return new Response('No valid agent recipient', { status: 400 });
    }

    // Get or create Durable Object for this agent's inbox
    const stub = getAgentInboxStub(env, agentName);

    // Store email in Durable Object (normalized to AgentInboxDO schema)
    const storedEmail = await storeEmail(stub, emailMessage, agentName, correlationId);

    // Deliver webhook to agent (async, don't block) - wrapped in waitUntil
    ctx.waitUntil(
      deliverWebhookAsync(stub, env, agentName, storedEmail, correlationId)
        .catch(err => console.error(`[${correlationId}] Webhook failed:`, err))
    );

    const latency = Date.now() - startTime;
    console.log(`[${correlationId}] Email routed to ${agentName} in ${latency}ms`);

    return new Response('Accepted', { status: 202 });

  } catch (error) {
    console.error(`[${correlationId}] Email routing error:`, error);
    return new Response('Internal Server Error', { status: 500 });
  }
});

// Admin / agent-scoped inbox endpoints (authenticated)
router.get('/admin/inbox/:agentName', async (request, env) => {
  const agentName = request.params.agentName!;
  const authError = await authorizeAdminInbox(request, env, agentName);
  if (authError) return authError;

  const stub = getAgentInboxStub(env, agentName);
  const url = new URL(request.url);
  const response = await stub.fetch(new Request(`https://agent-inbox/internal/admin/list${url.search}`));
  return response;
});

router.get('/admin/inbox/:agentName/:emailId', async (request, env) => {
  const agentName = request.params.agentName!;
  const emailId = request.params.emailId!;
  const authError = await authorizeAdminInbox(request, env, agentName);
  if (authError) return authError;

  const stub = getAgentInboxStub(env, agentName);
  const response = await stub.fetch(
    new Request(`https://agent-inbox/internal/admin/get/${encodeURIComponent(emailId)}`),
  );
  return response;
});

function getAgentInboxStub(env: CloudflareEnv, agentName: string): DurableObjectStub<AgentInboxDO> {
  const namespace = env.AGENT_INBOX_DO as unknown as DurableObjectNamespace<AgentInboxDO>;
  return namespace.get(namespace.idFromName(agentName));
}

// ──────────────────────────────────────────────────────────────
// Helper Functions
// ──────────────────────────────────────────────────────────────

async function parseHttpEmail(request: Request): Promise<EmailMessage> {
  const contentType = request.headers.get('content-type') || '';

  if (contentType.includes('multipart/form-data')) {
    const formData = await request.formData();

    const from = (formData.get('from') as string) || '';
    const to = ((formData.get('to') as string) || '').split(',').map(s => s.trim()).filter(Boolean);
    const subject = (formData.get('subject') as string) || '';
    const text = (formData.get('text') as string) || undefined;
    const html = (formData.get('html') as string) || undefined;
    const headersJson = (formData.get('headers') as string) || '{}';
    const attachmentsJson = (formData.get('attachments') as string) || '[]';

    let headers: EmailMessage['headers'] = {} as EmailMessage['headers'];
    let attachments: EmailMessage['attachments'] = [];

    try { headers = JSON.parse(headersJson); } catch { /* ignore malformed headers */ }
    try { attachments = JSON.parse(attachmentsJson); } catch { /* ignore malformed attachments */ }

    const rawSize = new TextEncoder().encode(JSON.stringify({
      from, to, subject, text, html, headers, attachments
    })).length;

    return { from, to, subject, text, html, headers, attachments, rawSize };
  }

  try {
    return await request.json();
  } catch {
    throw new Error('Unable to parse email message');
  }
}

async function readRawMimeBody(rawStream?: ReadableStream<Uint8Array>): Promise<{ text?: string; html?: string }> {
  if (!rawStream) return {};
  const rawText = await new Response(rawStream).text();
  const sepIdx = rawText.indexOf('\r\n\r\n');
  const altSepIdx = rawText.indexOf('\n\n');
  const bodyStart = sepIdx !== -1 ? sepIdx + 4 : altSepIdx !== -1 ? altSepIdx + 2 : -1;
  if (bodyStart === -1) return {};

  const headerPart = rawText.slice(0, bodyStart).toLowerCase();
  const bodyPart = rawText.slice(bodyStart).trim();
  if (!bodyPart) return {};

  if (headerPart.includes('content-type: text/html')) {
    return { html: bodyPart };
  }
  return { text: bodyPart };
}

async function storeEmail(
  stub: DurableObjectStub<AgentInboxDO>,
  emailMessage: EmailMessage,
  agentName: string,
  correlationId: string
): Promise<StoredEmail> {
  const normalized = normalizeEmailForStorage(parseEmailMessage(emailMessage));
  const response = await stub.fetch(new Request('https://agent-inbox/internal/store', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      correlationId,
      agentName,
      email: {
        ...normalized,
        rawSize: emailMessage.rawSize,
      },
    }),
  }));

  if (!response.ok) {
    throw new Error(`Failed to store email: ${response.statusText}`);
  }

  return response.json();
}

function deliverWebhookAsync(
  stub: DurableObjectStub<AgentInboxDO>,
  env: CloudflareEnv,
  agentName: string,
  storedEmail: StoredEmail,
  correlationId: string
): Promise<void> {
  return (async () => {
    try {
      const response = await stub.fetch(new Request('https://agent-inbox/internal/deliver-webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          correlationId,
          agentName,
          emailId: storedEmail.id,
          env: {
            WEBHOOK_SECRET: env.WEBHOOK_SECRET,
          },
        }),
      }));

      if (!response.ok) {
        console.warn(`[${correlationId}] Webhook delivery failed: ${response.statusText}`);
      }
    } catch (error) {
      console.error(`[${correlationId}] Webhook delivery error:`, error);
    }
  })();
}

// ──────────────────────────────────────────────────────────────
// Export
// ──────────────────────────────────────────────────────────────

export { AgentInboxDO } from './storage.js';

export default {
  async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
    const res = await router.fetch(request, env, ctx);
    return res instanceof Response ? res : new Response('Not Found', { status: 404 });
  },

  // Cloudflare Email Routing "Send to Worker" handler
  async email(message: ForwardableEmailMessage, env: CloudflareEnv, ctx: ExecutionContext): Promise<void> {
    const correlationId = generateCorrelationId();
    const rawBodies = !message.text && !message.html ? await readRawMimeBody(message.raw) : {};
    const subjectFromHeader = message.headers.get('subject') || '';

    const emailMessage: EmailMessage = {
      from: message.from,
      to: [message.to],
      subject: message.subject || subjectFromHeader,
      text: message.text ?? rawBodies.text,
      html: message.html ?? rawBodies.html,
      headers: Object.fromEntries(message.headers.entries()) as EmailHeaders,
      attachments: message.attachments?.map(a => ({
        filename: a.filename,
        contentType: a.contentType,
        content: a.content,
        size: a.content.length,
      })) || [],
      rawSize: message.rawSize,
    };

    const agentName = extractAgentName(emailMessage.to);
    if (!agentName) return;

    const stub = getAgentInboxStub(env, agentName);
    const storedEmail = await storeEmail(stub, emailMessage, agentName, correlationId);

    ctx.waitUntil(
      deliverWebhookAsync(stub, env, agentName, storedEmail, correlationId)
        .catch(err => console.error(`[${correlationId}] Webhook failed:`, err))
    );
  },
} satisfies ExportedHandler<CloudflareEnv>;
