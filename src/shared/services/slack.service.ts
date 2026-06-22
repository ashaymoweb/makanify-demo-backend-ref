import { hostname } from 'node:os';

import { Request } from 'express';
import { IncomingWebhook } from '@slack/webhook';
import type { MessageAttachment } from '@slack/types';

import config from '@/shared/config/config.js';
import ApiError from '@/shared/utils/errors/ApiError.js';

const SLACK_MRKDWN_IN: MessageAttachment['mrkdwn_in'] = [
  'text',
  'pretext',
  'fields',
];

const MAX_FIELD_LENGTH = 2000;
const DEDUPE_TTL_MS = 15_000;
const SLACK_REQUEST_TIMEOUT_MS = 5000;

const lastNotified = new Map<string, number>();

function shouldDedupe(key: string): boolean {
  const now = Date.now();
  const last = lastNotified.get(key);
  if (last === undefined) 
    lastNotified.set(key, now);
   else if (now - last < DEDUPE_TTL_MS) 
    return true;
   else 
    lastNotified.set(key, now);
  
  // allow map to not grow unbounded
  if (lastNotified.size > 2000) {
    const cut = now - 60_000;
    for (const [k, t] of lastNotified) 
      if (t < cut) lastNotified.delete(k);
    
  }
  return false;
}

let webhook: IncomingWebhook | null = null;

function getWebhook(): IncomingWebhook | null {
  if (!config.slack.errorNotificationsEnabled || !config.slack.webhookUrl) 
    return null;
  
  if (!webhook)
    webhook = new IncomingWebhook(config.slack.webhookUrl, {
      timeout: SLACK_REQUEST_TIMEOUT_MS,
    });

  return webhook;
}

function truncate(s: string, max = MAX_FIELD_LENGTH): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 20)}\n\n…(truncated)`;
}

function shouldIgnoreError(statusCode: number, url: string): boolean {
  // Filter all 403 errors
  if (statusCode === 403) return true;
  
  // Filter 404 for bot/scanner paths
  if (statusCode === 404) {
    const ignoredPaths = [
      // Git & Version Control
      '/.git/',
      '/.svn/',
      
      // Environment & Config Files
      '/.env',
      '/.env.production',
      '/credentials',
      '/secrets.json',
      '/config/',
      '/.htaccess',
      '/web.config',
      '/.user.ini',
      
      // VPN/Security Scanners
      '/global-protect/',
      
      // Common Files
      '/favicon.ico',
      '/robots.txt',
      '/sitemap.xml',
      './sitemap.xml',
      '/.well-known/',
      '/.DS_Store',
      '/thumbs.db',

      // Env / config probes (non-standard paths)
      '/config.env',
      '/config.dev.php',
      '/twilio.env',

      // VPN / RDP / remote-admin scanners
      '/rdweb',
      '/remote',
      '/wsman',
      '/webconsole',
      '/webui/',
      '/web/login',
      '/webapps/login',
      '/webclient/',
      '/portal/webclient/',
      '/orion/login.aspx',

      // CMS / wiki / framework probes
      '/wiki',
      '/livewire/',
      
      // WordPress
      '/wp-admin/',
      '/wp-content/',
      '/wp-includes/',
      '/wordpress/',
      '/xmlrpc.php',
      
      // Other CMS/Frameworks
      '/joomla/',
      '/drupal/',
      '/magento/',
      '/laravel/',
      
      // Database Admin Tools
      '/phpMyAdmin/',
      '/phpmyadmin/',
      '/adminer.php',
      '/mysql/',
      '/myadmin/',
      '/db/',
      '/database/',
      
      // API Documentation Tools
      '/swagger/',
      '/api-docs/',
      '/swagger-ui/',
      '/v2/api-docs/',
      '/actuator/',
      
      // Common Exploit Paths
      '/cgi-bin/',
      '/fckeditor/',
      '/shell.php',
      '/c99.php',
      '/eval-stdin.php',
      '/phpinfo.php',
      '/old_phpinfo.php',
      
      // Admin/Management Panels
      '/admin/',
      '/administrator/',
      '/console/',
      '/jenkins/',
      '/solr/',
      
      // AWS & SSH
      '/.aws/',
      '/.ssh/',
      
      // Backup/Temp/Debug
      '/backup/',
      '/old/',
      '/test/',
      '/debug/',
      '/tmp/',
      '/temp/',
      '/log/',
      '/logs/',
      
      // Framework Debug/Dev Tools
      '/_ignition/',
      '/vendor/',
      
      // File Extensions (backup/dumps)
      '.sql',
      '.zip',
      '.tar.gz',
      '.bak',
      '.old',
      '.backup',
      
      // Path Traversal
      '/../',
      '/%2e%2e/',
      '/..;/',
      
      // Application-specific paths that were in original list
      '/metadatauploader',
      '/aaa9',
      '/reserveSlot',
      '/mcp.json',
    ];
    
    const lowerUrl = url.toLowerCase();
    return ignoredPaths.some(pattern => lowerUrl.includes(pattern.toLowerCase()));
  }
  
  return false;
}

const SENSITIVE_KEY_PATTERN =
  /password|token|secret|authorization|cookie|bearer|apikey|api_key/i;

function redactValue(key: string, value: unknown, depth: number): unknown {
  if (depth > 6) return '[Max depth]';
  if (SENSITIVE_KEY_PATTERN.test(key)) 
    return '[REDACTED]';
  
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' && value.length > 2000) 
    return `${value.slice(0, 2000)}…`;
  
  if (Array.isArray(value)) 
    return value.map((v, i) => redactValue(String(i), v, depth + 1));
  
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) 
      out[k] = redactValue(k, v, depth + 1);
    
    return out;
  }
  return value;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

type SafeUser = {
  id?: string;
  email?: string;
  userType?: string;
  companyId?: string;
};

function pickUserContext(req: Request): SafeUser | undefined {
  const u = (req as Request & { user?: Record<string, unknown> }).user;
  if (!u || typeof u !== 'object') return undefined;
  const id =
    (u['id'] as string | undefined)?.toString() ??
    (u['_id'] as { toString?: () => string } | undefined)?.toString?.();
  const email = u['email'] as string | undefined;
  const userType = u['userType'] as string | undefined;
  const companyRaw: unknown = u['company'];
  let companyId: string | undefined;
  if (companyRaw && typeof companyRaw === 'object' && 'id' in companyRaw) {
    const idVal = (companyRaw as { id: unknown }).id;
    if (idVal != null) 
      companyId =
        typeof idVal === 'string' || typeof idVal === 'number'
          ? String(idVal)
          : typeof (idVal as { toString?: () => string }).toString ===
              'function'
            ? (idVal as { toString: () => string }).toString()
            : String(idVal);
    
  } else if (typeof companyRaw === 'string') {
    companyId = companyRaw;
  }
  if (!id && !email) return { userType, companyId };
  return { id, email, userType, companyId };
}

function buildHeadersForSlack(
  req: Request,
): Record<string, string | string[] | undefined> {
  const raw = { ...req.headers } as Record<
    string,
    string | string[] | undefined
  >;
  for (const key of Object.keys(raw)) 
    if (SENSITIVE_KEY_PATTERN.test(key)) 
      raw[key] = '[REDACTED]';
    
  
  return raw;
}

function attachmentColor(statusCode: number, isProcess: boolean): string {
  if (isProcess) return '#8B0000';
  if (statusCode >= 500) return 'danger';
  if (statusCode >= 400) return 'warning';
  return '#36a64f';
}

async function postToSlack(payload: {
  text: string;
  attachments: MessageAttachment[];
}): Promise<void> {
  const client = getWebhook();
  if (!client) return;
  await client.send({
    text: payload.text,
    attachments: payload.attachments,
  });
}

/**
 * Server/API error: non-blocking. Failures are logged, never thrown to the caller.
 */
export function sendApiErrorToSlack(err: ApiError, req: Request): void {
  if (!config.slack.errorNotificationsEnabled) return;
  
  if (shouldIgnoreError(err.statusCode, req.originalUrl)) return;
  
  const dedupeKey = `api:${req.method}:${req.originalUrl}:${err.message}`;
  if (shouldDedupe(dedupeKey)) return;

  void (async () => {
    try {
      const user = pickUserContext(req);
      const body = redactValue('body', req.body, 0);
      const query = redactValue('query', req.query, 0);
      const headers = buildHeadersForSlack(req);

      const userBlock = user
        ? truncate(safeJson(user), 1500)
        : '_Not authenticated_';
      const bodyBlock = truncate(
        body === undefined ? '_empty_' : safeJson(body),
        2000,
      );
      const queryBlock = truncate(safeJson(query), 1500);
      const headersBlock = truncate(safeJson(headers), 2000);
      const stack = err.stack ? truncate(err.stack, 3000) : '_No stack_';

      const text = `*[${config.env}]* *API Error* ${err.statusCode} — ${err.message}`;

      await postToSlack({
        text: truncate(text, 200),
        attachments: [
          {
            color: attachmentColor(err.statusCode, false) as
              | 'good'
              | 'warning'
              | 'danger'
              | string,
            title: `API error (${config.env})`,
            // eslint-disable-next-line camelcase -- Slack API field name
            mrkdwn_in: SLACK_MRKDWN_IN,
            text: [
              `*Status:* ${err.statusCode}`,
              `*Error code:* ${err.errorCode}`,
              `*Operational:* ${err.isOperational}`,
              `*Method / URL:* \`${req.method} ${req.originalUrl}\``,
              `*IP:* ${req.ip ?? req.socket?.remoteAddress ?? 'n/a'}`,
              '',
              '*User*',
              userBlock,
              '',
              '*Query*',
              '```' + queryBlock + '```',
              '',
              '*Body*',
              '```' + bodyBlock + '```',
              '',
              '*Headers*',
              '```' + headersBlock + '```',
              '',
              '*Stack*',
              '```' + stack + '```',
            ].join('\n'),
          },
        ],
      });
    } catch (e) {
      // eslint-disable-next-line no-console -- fallback when Slack is down
      console.error('Slack API error notification failed:', e);
    }
  })();
}

/**
 * uncaughtException / unhandledRejection: await this before exit so the message is sent.
 */
export async function sendProcessErrorToSlack(reason: unknown): Promise<void> {
  if (!config.slack.errorNotificationsEnabled) return;
  const key =
    reason instanceof Error
      ? `proc:${reason.message}:${reason.name}`
      : `proc:${String(reason)}`;
  if (shouldDedupe(key)) return;

  const client = getWebhook();
  if (!client) return;

  const message = reason instanceof Error ? reason.message : String(reason);
  const stack =
    reason instanceof Error && reason.stack
      ? truncate(reason.stack, 4000)
      : '_No stack_';
  const text = `*[${config.env}]* *Process error* — ${message}`;

  try {
    await postToSlack({
      text: truncate(text, 200),
      attachments: [
        {
          color: attachmentColor(500, true) as
            | 'good'
            | 'warning'
            | 'danger'
            | string,
          title: `Process error (${config.env})`,
          // eslint-disable-next-line camelcase -- Slack API field name
          mrkdwn_in: SLACK_MRKDWN_IN,
          text: [
            `*Message:* ${message}`,
            `*Name:* ${
              reason instanceof Error ? reason.name : typeof reason
            }`,
            '',
            '*Stack*',
            '```' + stack + '```',
            '',
            `*Process:* \`${config.env}\`  *Host:* \`${hostname()}\``,
            `*PID:* \`${process.pid}\``,
          ].join('\n'),
        },
      ],
    });
  } catch (e) {
    // eslint-disable-next-line no-console -- fallback when Slack is down
    console.error('Slack process error notification failed:', e);
  }
}
