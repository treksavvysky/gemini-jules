import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, { timeout: 15_000 });
  return stdout.trim();
}

// ── Config ────────────────────────────────────────────────────────────────────

const API_KEY = process.env.JULES_API_KEY;
if (!API_KEY) {
  process.stderr.write('JULES_API_KEY environment variable is required\n');
  process.exit(1);
}

const BASE_URL = 'https://jules.googleapis.com/v1alpha';

// ── Security helpers ──────────────────────────────────────────────────────────

// Patterns that suggest a secret is embedded in a prompt/message
const SECRET_PATTERNS = [
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\b/,          // key-like tokens (e.g. AQ.xxx)
  /(?:api[_-]?key|secret|token|password)\s*[:=]\s*\S+/i,  // labelled secrets
  /AIza[0-9A-Za-z\-_]{35}/,                                // Google API key prefix
];

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((p) => p.test(text));
}

// Simple in-memory rate limiter — write operations only
class RateLimiter {
  private timestamps: number[] = [];
  constructor(private max: number, private windowMs: number) {}
  isAllowed(): boolean {
    const now = Date.now();
    this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
    if (this.timestamps.length >= this.max) return false;
    this.timestamps.push(now);
    return true;
  }
}

const writeLimiter = new RateLimiter(10, 60_000); // 10 creates per minute

// ── Jules API client ──────────────────────────────────────────────────────────

async function julesRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = `${BASE_URL}${endpoint}`;

  const res = await fetch(url, {
    ...options,
    headers: {
      'X-Goog-Api-Key': API_KEY!,
      'Content-Type': 'application/json',
      ...options.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const raw = await res.text();
    // Truncate to prevent leaking PII or large payloads into logs
    const body = raw.length > 500 ? raw.slice(0, 500) + '…[truncated]' : raw;
    throw new Error(`Jules API ${res.status}: ${body}`);
  }

  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

// ── MCP server ────────────────────────────────────────────────────────────────

const server = new McpServer({ name: 'jules-mcp', version: '1.0.0' });

// Shared session ID validation
const sessionId = z.string().regex(/^[\w-]+$/, 'Invalid session ID');

// ── Tools ─────────────────────────────────────────────────────────────────────

server.tool(
  'list_sources',
  'List GitHub repositories connected to Jules',
  {},
  async () => {
    const data = await julesRequest<unknown>('/sources');
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'list_sessions',
  'List Jules coding sessions',
  { page_size: z.number().min(1).max(100).default(20).optional() },
  async ({ page_size = 20 }) => {
    const data = await julesRequest<unknown>(`/sessions?pageSize=${page_size}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'get_session',
  'Get status and details of a Jules session. For one-off checks only — do NOT call in a loop. Use wait_for_session for monitoring.',
  { session_id: sessionId },
  async ({ session_id }) => {
    const data = await julesRequest<unknown>(`/sessions/${session_id}`);
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'list_activities',
  'Get the activity log for a Jules session',
  {
    session_id: sessionId,
    page_size: z.number().min(1).max(200).default(50).optional(),
  },
  async ({ session_id, page_size = 50 }) => {
    const data = await julesRequest<unknown>(
      `/sessions/${session_id}/activities?pageSize=${page_size}`,
    );
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'create_session',
  'Create a new Jules autonomous coding session. Requires plan approval by default.',
  {
    prompt: z
      .string()
      .min(10)
      .max(10_000)
      .refine((v) => !containsSecret(v), 'Prompt contains what looks like a secret — remove it first'),
    source: z
      .string()
      .regex(/^sources\/github\/[\w-]+\/[\w-]+$/, 'Must be sources/github/owner/repo'),
    branch: z.string().regex(/^[a-zA-Z0-9._/-]+$/).default('main').optional(),
    require_plan_approval: z.boolean().default(true).optional()
      .describe('Pause at AWAITING_PLAN_APPROVAL before Jules writes any code'),
    auto_create_pr: z.boolean().default(true).optional(),
    title: z.string().max(200).optional(),
  },
  async ({ prompt, source, branch = 'main', require_plan_approval = true, auto_create_pr = true, title }) => {
    if (!writeLimiter.isAllowed()) {
      throw new Error('Rate limit: max 10 session creates per minute');
    }

    const data = await julesRequest<{ id: string; state: string; url?: string }>(
      '/sessions',
      {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          title,
          sourceContext: {
            source,
            githubRepoContext: { startingBranch: branch },
          },
          automationMode: auto_create_pr ? 'AUTO_CREATE_PR' : 'AUTOMATION_MODE_UNSPECIFIED',
          requirePlanApproval: require_plan_approval,
        }),
      },
    );

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          sessionId: data.id,
          state: data.state,
          url: data.url,
          next: require_plan_approval
            ? 'Call manage_session(approve_plan) once you have reviewed the plan'
            : 'Session is executing automatically',
        }, null, 2),
      }],
    };
  },
);

server.tool(
  'manage_session',
  'Approve a plan, reject a plan, or send feedback to an active Jules session',
  {
    session_id: sessionId,
    action: z.enum(['approve_plan', 'reject_plan', 'send_message']),
    message: z
      .string()
      .min(1)
      .max(5_000)
      .refine((v) => !containsSecret(v), 'Message contains what looks like a secret')
      .optional()
      .describe('Required when action is send_message'),
  },
  async ({ session_id, action, message }) => {
    let data: unknown;

    if (action === 'approve_plan') {
      data = await julesRequest<unknown>(`/sessions/${session_id}:approvePlan`, {
        method: 'POST',
        body: '{}',
      });
    } else if (action === 'reject_plan') {
      data = await julesRequest<unknown>(`/sessions/${session_id}`, { method: 'DELETE' });
    } else {
      if (!message) throw new Error('message is required for send_message');
      data = await julesRequest<unknown>(`/sessions/${session_id}:sendMessage`, {
        method: 'POST',
        body: JSON.stringify({ prompt: message }),
      });
    }

    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
  },
);

server.tool(
  'wait_for_session',
  'Poll a Jules session for up to 45s per call. Returns terminal state or STILL_RUNNING. Keep calling until a terminal state is returned.',
  {
    session_id: sessionId,
    poll_interval_seconds: z.number().min(5).max(30).default(15).optional()
      .describe('How often to check within each call (default 15s)'),
  },
  async ({ session_id, poll_interval_seconds = 15 }) => {
    const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELED', 'AWAITING_USER_FEEDBACK', 'AWAITING_PLAN_APPROVAL']);
    // Stay well under Gemini CLI's 60s MCP tool timeout
    const deadline = Date.now() + 45_000;

    while (Date.now() < deadline) {
      const session = await julesRequest<{ id: string; state: string; url?: string; outputs?: { pullRequest?: { url?: string } }[] }>(
        `/sessions/${session_id}`,
      );

      const prUrl = session.outputs?.find((o) => o.pullRequest?.url)?.pullRequest?.url;

      if (TERMINAL.has(session.state)) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              sessionId: session.id,
              finalState: session.state,
              done: true,
              prUrl: prUrl ?? null,
              monitorUrl: session.url ?? `https://jules.google.com/sessions/${session.id}`,
            }, null, 2),
          }],
        };
      }

      const remaining = deadline - Date.now();
      if (remaining > poll_interval_seconds * 1000) {
        await new Promise((r) => setTimeout(r, poll_interval_seconds * 1000));
      } else {
        break;
      }
    }

    // Not done yet — tell Gemini to call again
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          sessionId: session_id,
          finalState: 'STILL_RUNNING',
          done: false,
          message: 'Jules is still working. Call wait_for_session again to continue monitoring.',
        }, null, 2),
      }],
    };
  },
);

// ── GitHub tools ─────────────────────────────────────────────────────────────

const repo = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/, 'Must be owner/repo format');

server.tool(
  'list_issues',
  'List open GitHub issues for a repository so Gemini can pick work for Jules',
  {
    repo,
    limit: z.number().min(1).max(100).default(20).optional(),
    label: z.string().optional().describe('Filter by label e.g. "bug"'),
  },
  async ({ repo: repoName, limit = 20, label }) => {
    const args = [
      'issue', 'list',
      '--repo', repoName,
      '--state', 'open',
      '--limit', String(limit),
      '--json', 'number,title,body,labels,assignees,createdAt',
    ];
    if (label) args.push('--label', label);

    const output = await gh(args);
    return { content: [{ type: 'text', text: output }] };
  },
);

server.tool(
  'get_issue',
  'Fetch a single GitHub issue with its full comment thread. Read this before dispatching Jules so the full discussion context is included in the task prompt.',
  {
    repo,
    issue_number: z.number().int().positive(),
  },
  async ({ repo: repoName, issue_number }) => {
    const [issueRaw, commentsRaw] = await Promise.all([
      gh([
        'issue', 'view', String(issue_number),
        '--repo', repoName,
        '--json', 'number,title,body,labels,assignees,state,createdAt,updatedAt,milestone,reactionGroups',
      ]),
      gh([
        'issue', 'view', String(issue_number),
        '--repo', repoName,
        '--comments',
        '--json', 'comments',
      ]),
    ]);

    const issue = JSON.parse(issueRaw);
    const { comments } = JSON.parse(commentsRaw) as { comments: { author: { login: string }; body: string; createdAt: string }[] };

    const result = {
      ...issue,
      commentCount: comments.length,
      comments: comments.map((c) => ({
        author: c.author.login,
        createdAt: c.createdAt,
        body: c.body,
      })),
    };

    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  'check_pr_status',
  'Check CI status and review state of a Jules-created PR before merging',
  {
    pr_url: z.string().url('Must be a GitHub PR URL'),
  },
  async ({ pr_url }) => {
    const output = await gh([
      'pr', 'view', pr_url,
      '--json', 'number,title,state,mergeable,statusCheckRollup,reviews,headRefName',
    ]);
    return { content: [{ type: 'text', text: output }] };
  },
);

server.tool(
  'merge_pr',
  'Merge a GitHub PR created by Jules. Checks CI is passing first.',
  {
    pr_url: z.string().url('Must be a GitHub PR URL'),
    method: z.enum(['merge', 'squash', 'rebase']).default('squash').optional()
      .describe('Merge strategy (default: squash)'),
    delete_branch: z.boolean().default(true).optional()
      .describe('Delete the head branch after merging (default: true)'),
  },
  async ({ pr_url, method = 'squash', delete_branch = true }) => {
    // Verify CI before merging
    const statusRaw = await gh([
      'pr', 'view', pr_url,
      '--json', 'mergeable,statusCheckRollup',
    ]);
    const status = JSON.parse(statusRaw) as {
      mergeable: string;
      statusCheckRollup: { state: string }[];
    };

    if (status.mergeable === 'CONFLICTING') {
      throw new Error('PR has merge conflicts — resolve them before merging');
    }

    const failing = status.statusCheckRollup?.filter(
      (c) => c.state === 'FAILURE' || c.state === 'ERROR',
    );
    if (failing?.length) {
      throw new Error(`${failing.length} CI check(s) are failing — review before merging`);
    }

    const args = ['pr', 'merge', pr_url, `--${method}`];
    if (delete_branch) args.push('--delete-branch');

    const output = await gh(args);
    return { content: [{ type: 'text', text: output || `PR merged via ${method}` }] };
  },
);

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
