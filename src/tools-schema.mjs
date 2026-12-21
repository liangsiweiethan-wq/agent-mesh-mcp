import { VALID_TARGETS } from './guards.mjs';

export function buildToolsSchema(caller = 'manual') {
  const allowedTargets = VALID_TARGETS.filter((t) => t !== caller);
  const targetEnum = allowedTargets.length > 0 ? allowedTargets : [...VALID_TARGETS];
  const targetProp = {
    type: 'string',
    enum: targetEnum,
    description: `Target agent to command (${targetEnum.join(' | ')}).`,
  };
  const profileProp = {
    type: 'string',
    description: 'Optional named runtime profile (primarily for pi multi-profile entries configured in piProfiles; defaults to "default").',
  };

  return [
    {
      name: 'agent_list',
      description:
        'List active and recent sessions on the target agent (claude, codex, agy Desktop+CLI, dsh, pi across profiles, zcode, or kimicode).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target'],
        properties: {
          target: targetProp,
          profile: profileProp,
          cwd: {
            type: 'string',
            description: 'Optional workspace path filter to narrow sessions to one repository.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum number of sessions to return (default 15).',
          },
          include_archived: {
            type: 'boolean',
            description: 'Include archived sessions when supported (default false).',
          },
        },
      },
    },
    {
      name: 'agent_read',
      description:
        'Inspect current state, recent messages/tool actions, and optional git diff --stat of a target session across all 7 supported agents.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'session_id'],
        properties: {
          target: targetProp,
          profile: profileProp,
          session_id: {
            type: 'string',
            description: 'Target session or thread ID (from agent_list or agent_send).',
          },
          last_n: {
            type: 'integer',
            minimum: 1,
            maximum: 30,
            description: 'How many recent turns/items/messages to include (default 8).',
          },
          include_git_stat: {
            type: 'boolean',
            description: 'Include git status/diff --stat for the session cwd when available (default true).',
          },
          max_chars: {
            type: 'integer',
            minimum: 500,
            maximum: 20000,
            description: 'Character cap for combined transcript text (default 8000).',
          },
        },
      },
    },
    {
      name: 'agent_send',
      description:
        'Start a new session (omit session_id) or send a next turn to an existing session on the target agent. Non-blocking by default (wait_sec=0). Supports idempotency_key to prevent duplicate dispatch on retry.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'prompt'],
        properties: {
          target: targetProp,
          profile: profileProp,
          prompt: {
            type: 'string',
            description: 'Task instructions or follow-up message for the target agent.',
          },
          session_id: {
            type: 'string',
            description: 'Existing session/thread ID to continue; omit to create a new session.',
          },
          cwd: {
            type: 'string',
            description: 'Absolute host workspace path (recommended when creating a new session).',
          },
          title: {
            type: 'string',
            description: 'Optional display title for newly created sessions.',
          },
          model: {
            type: 'string',
            description: 'Optional model override passed verbatim to the target.',
          },
          effort: {
            type: 'string',
            description: 'Optional reasoning effort override (e.g. low, medium, high, xhigh).',
          },
          wait_sec: {
            type: 'integer',
            minimum: 0,
            maximum: 120,
            description: 'Optional short wait after dispatch (0 returns immediately; default 0).',
          },
          idempotency_key: {
            type: 'string',
            description: 'Optional caller-chosen dedup key; retries with the same key return the original receipt without re-sending.',
          },
        },
      },
    },
    {
      name: 'agent_steer',
      description:
        'Inject mid-turn steering instructions into a running session (claude: ccdt tell; codex: turn/steer; pi: RPC steer; agy/dsh/zcode/kimicode: cancel+resume on managed jobs or report external active boundary).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'session_id', 'prompt'],
        properties: {
          target: targetProp,
          profile: profileProp,
          session_id: {
            type: 'string',
            description: 'Running session/thread ID to steer.',
          },
          prompt: {
            type: 'string',
            description: 'Course-correction or added instruction to inject immediately.',
          },
          turn_id: {
            type: 'string',
            description: 'Optional active turn ID for codex turn/steer (auto-resolved if omitted).',
          },
          idempotency_key: {
            type: 'string',
            description: 'Optional dedup key to prevent duplicate steering injection on retry.',
          },
        },
      },
    },
    {
      name: 'agent_interrupt',
      description:
        'Interrupt/stop a currently running turn on the target agent (claude: ccdt stop; codex: turn/interrupt; pi: RPC abort; agy/dsh/zcode/kimicode: terminate managed job).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'session_id'],
        properties: {
          target: targetProp,
          profile: profileProp,
          session_id: {
            type: 'string',
            description: 'Running session/thread ID to interrupt.',
          },
          turn_id: {
            type: 'string',
            description: 'Optional active turn ID for codex turn/interrupt (auto-resolved if omitted).',
          },
        },
      },
    },
    {
      name: 'agent_wait',
      description:
        'Wait up to timeout_sec (5-120s, default 45s) for the target session to complete its current turn or pause for approval/answer, returning compact progress.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'session_id'],
        properties: {
          target: targetProp,
          profile: profileProp,
          session_id: {
            type: 'string',
            description: 'Session/thread ID to wait on.',
          },
          timeout_sec: {
            type: 'integer',
            minimum: 5,
            maximum: 120,
            description: 'Maximum seconds to wait before returning running progress (default 45).',
          },
        },
      },
    },
    {
      name: 'agent_answer',
      description:
        'Approve, deny, or answer a pending question/request on the target session (full support on claude via ccdt approve/deny/answer; follow-up turn delivery on other targets).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'session_id', 'action'],
        properties: {
          target: targetProp,
          profile: profileProp,
          session_id: {
            type: 'string',
            description: 'Session/thread ID waiting for approval or answer.',
          },
          action: {
            type: 'string',
            enum: ['approve', 'deny', 'answer'],
            description: 'Action to deliver to the target session.',
          },
          answers: {
            type: 'array',
            items: { type: 'string' },
            description: 'Ordered answer strings when action="answer".',
          },
          reason: {
            type: 'string',
            description: 'Optional feedback message when action="deny" or single answer fallback.',
          },
          mode: {
            type: 'string',
            enum: ['auto', 'acceptEdits', 'default'],
            description: 'Optional permission mode when approving a Claude plan.',
          },
        },
      },
    },
  ];
}
