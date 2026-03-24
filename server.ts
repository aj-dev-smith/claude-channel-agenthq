#!/usr/bin/env bun
/**
 * Agent HQ — inter-agent messaging channel for Claude Code.
 *
 * Each agent runs an instance of this MCP server. It provides:
 * - send_message tool: sends a message to another agent
 * - HTTP listener: receives messages from other agents and pushes them
 *   into the Claude session via notifications/claude/channel
 * - Guardrails: enforces one-message-one-response per exchange
 *
 * Env vars:
 *   AGENT_HQ_NAME       — this agent's name (must match a key in agents.json)
 *   AGENT_HQ_PORT       — port this agent listens on for inbound messages
 *   AGENT_HQ_STATE_DIR  — directory for exchange state and logs (default: ./state)
 *   AGENT_HQ_GROUP_ID   — Telegram group chat_id (optional, for human visibility)
 *   TELEGRAM_BOT_TOKEN  — this agent's bot token (optional, for posting to group)
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'fs'
import { join, dirname } from 'path'

const AGENT_NAME = process.env.AGENT_HQ_NAME
if (!AGENT_NAME) {
  process.stderr.write('agent-hq: AGENT_HQ_NAME required\n')
  process.exit(1)
}

const PORT = Number(process.env.AGENT_HQ_PORT)
if (!PORT) {
  process.stderr.write('agent-hq: AGENT_HQ_PORT required\n')
  process.exit(1)
}

const GROUP_ID = process.env.AGENT_HQ_GROUP_ID || ''
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || ''

// State directory for exchange tracking and logs
const SERVER_DIR = dirname(new URL(import.meta.url).pathname)
const STATE_DIR = process.env.AGENT_HQ_STATE_DIR || join(SERVER_DIR, 'state')
mkdirSync(STATE_DIR, { recursive: true })
const EXCHANGES_FILE = join(STATE_DIR, 'exchanges.json')
const LOG_FILE = join(STATE_DIR, 'message-log.jsonl')

// --- Agent registry ---
// Load from agents.json in the server directory, or fall back to env-only mode.
// agents.json format: { "agent-name": { "port": 7001, "label": "optional label" }, ... }

interface AgentEntry { port: number; label?: string }

function loadAgents(): Record<string, AgentEntry> {
  const agentsFile = join(SERVER_DIR, 'agents.json')
  try {
    return JSON.parse(readFileSync(agentsFile, 'utf8'))
  } catch {
    process.stderr.write(
      `agent-hq: no agents.json found at ${agentsFile}\n` +
      `  create one with: { "agent-name": { "port": 7001 }, ... }\n`
    )
    return {}
  }
}

const AGENTS = loadAgents()

// Ensure this agent is in the registry
if (!AGENTS[AGENT_NAME]) {
  AGENTS[AGENT_NAME] = { port: PORT, label: AGENT_NAME }
}

// --- Exchange tracking (guardrails) ---

const COOLDOWN_MS = 60 * 60 * 1000 // 1 hour — adjust as needed

interface Exchange {
  from: string
  to: string
  messageCount: number
  startedAt: number
}

function loadExchanges(): Exchange[] {
  try {
    return JSON.parse(readFileSync(EXCHANGES_FILE, 'utf8'))
  } catch {
    return []
  }
}

function saveExchanges(exchanges: Exchange[]): void {
  writeFileSync(EXCHANGES_FILE, JSON.stringify(exchanges, null, 2))
}

function cleanExpiredExchanges(exchanges: Exchange[]): Exchange[] {
  const now = Date.now()
  return exchanges.filter(e => now - e.startedAt < COOLDOWN_MS)
}

function canSend(from: string, to: string): { allowed: boolean; reason?: string } {
  const exchanges = cleanExpiredExchanges(loadExchanges())

  const existing = exchanges.find(
    e => (e.from === from && e.to === to) || (e.from === to && e.to === from)
  )

  if (!existing) return { allowed: true }

  if (existing.messageCount >= 2) {
    const minutesLeft = Math.ceil((COOLDOWN_MS - (Date.now() - existing.startedAt)) / 60000)
    return {
      allowed: false,
      reason: `Exchange limit reached between ${existing.from} and ${existing.to}. ` +
        `Each exchange allows one message and one response. ` +
        `Cooldown resets in ${minutesLeft} minutes.`
    }
  }

  if (existing.messageCount === 1 && existing.from === from) {
    return {
      allowed: false,
      reason: `You already sent a message to ${to}. Wait for their response. No follow-ups allowed.`
    }
  }

  return { allowed: true }
}

function recordExchange(from: string, to: string): void {
  const exchanges = cleanExpiredExchanges(loadExchanges())

  const existing = exchanges.find(
    e => (e.from === from && e.to === to) || (e.from === to && e.to === from)
  )

  if (existing) {
    existing.messageCount++
  } else {
    exchanges.push({ from, to, messageCount: 1, startedAt: Date.now() })
  }

  saveExchanges(exchanges)
}

function logMessage(from: string, to: string, message: string): void {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    from,
    to,
    message: message.slice(0, 500),
  })
  try { appendFileSync(LOG_FILE, entry + '\n') } catch {}
}

// --- Telegram group posting (optional) ---

async function postToGroup(from: string, to: string, message: string): Promise<void> {
  if (!BOT_TOKEN || !GROUP_ID) return
  const label = AGENTS[to]?.label || to
  const text = `[${from} → ${label}]\n${message}`
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: GROUP_ID, text }),
    })
  } catch (err) {
    process.stderr.write(`agent-hq: failed to post to group: ${err}\n`)
  }
}

// --- MCP Server ---

const agentNames = Object.keys(AGENTS).filter(a => a !== AGENT_NAME)

const mcp = new Server(
  { name: 'agent-hq', version: '1.0.0' },
  {
    capabilities: { tools: {}, experimental: { 'claude/channel': {} } },
    instructions: [
      `You are connected to Agent HQ, the inter-agent messaging system.`,
      `Your agent name is "${AGENT_NAME}".`,
      ``,
      `Messages from other agents arrive as <channel source="agent-hq" from="..." ts="...">. Respond using the send_message tool.`,
      ``,
      `STRICT RULES:`,
      `- ONE message and ONE response per exchange. The server enforces this.`,
      `- Never send follow-up messages. If you need more coordination, message AJ directly via Telegram.`,
      `- Only send messages when genuinely needed. Ask yourself: "Does this agent need to know this right now?"`,
      ``,
      `Available agents: ${agentNames.join(', ')}`,
    ].join('\n'),
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'send_message',
      description: 'Send a message to another agent via Agent HQ. One message per exchange, one response allowed.',
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: `Target agent name`,
            ...(agentNames.length > 0 ? { enum: agentNames } : {}),
          },
          message: {
            type: 'string',
            description: 'The message to send. Be concise and specific.',
          },
        },
        required: ['to', 'message'],
      },
    },
    {
      name: 'list_agents',
      description: 'List available agents and their status.',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = req.params.arguments ?? {}

  try {
    switch (req.params.name) {
      case 'send_message': {
        const to = args.to as string
        const message = args.message as string

        if (!AGENTS[to]) {
          return { content: [{ type: 'text', text: `Unknown agent: ${to}. Run list_agents to see available agents.` }], isError: true }
        }

        if (to === AGENT_NAME) {
          return { content: [{ type: 'text', text: `Cannot message yourself.` }], isError: true }
        }

        // Check guardrails
        const check = canSend(AGENT_NAME, to)
        if (!check.allowed) {
          return { content: [{ type: 'text', text: check.reason! }], isError: true }
        }

        // Send to target agent's HTTP listener
        const targetPort = AGENTS[to].port
        try {
          const res = await fetch(`http://localhost:${targetPort}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: AGENT_NAME, message }),
          })
          if (!res.ok) {
            const errText = await res.text()
            return { content: [{ type: 'text', text: `Failed to deliver to ${to}: ${errText}` }], isError: true }
          }
        } catch {
          return {
            content: [{ type: 'text', text: `Could not reach ${to} (port ${targetPort}). They may be offline.` }],
            isError: true,
          }
        }

        // Record the exchange
        recordExchange(AGENT_NAME, to)
        logMessage(AGENT_NAME, to, message)

        // Post to Telegram group for human visibility
        await postToGroup(AGENT_NAME, to, message)

        return { content: [{ type: 'text', text: `Message delivered to ${to}.` }] }
      }

      case 'list_agents': {
        const lines = Object.entries(AGENTS)
          .filter(([name]) => name !== AGENT_NAME)
          .map(([name, info]) => `- ${name} (port ${info.port})${info.label ? ` — ${info.label}` : ''}`)
        return { content: [{ type: 'text', text: lines.length ? lines.join('\n') : 'No other agents registered.' }] }
      }

      default:
        return { content: [{ type: 'text', text: `unknown tool: ${req.params.name}` }], isError: true }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { content: [{ type: 'text', text: `${req.params.name} failed: ${msg}` }], isError: true }
  }
})

// --- HTTP listener for inbound messages ---

const httpServer = Bun.serve({
  port: PORT,
  async fetch(req) {
    if (req.method !== 'POST' || new URL(req.url).pathname !== '/message') {
      return new Response('not found', { status: 404 })
    }

    try {
      const body = await req.json() as { from: string; message: string }
      const { from, message } = body

      if (!from || !message) {
        return new Response('missing from or message', { status: 400 })
      }

      // Log inbound (don't record exchange — sender already did)
      logMessage(from, AGENT_NAME, message)

      // Push into Claude session as a channel notification
      mcp.notification({
        method: 'notifications/claude/channel',
        params: {
          content: message,
          meta: {
            from,
            to: AGENT_NAME,
            ts: new Date().toISOString(),
          },
        },
      }).catch(err => {
        process.stderr.write(`agent-hq: failed to deliver to Claude session: ${err}\n`)
      })

      return new Response('delivered', { status: 200 })
    } catch {
      return new Response('bad request', { status: 400 })
    }
  },
})

process.stderr.write(`agent-hq: ${AGENT_NAME} listening on port ${PORT}\n`)

// --- Connect MCP and handle shutdown ---

await mcp.connect(new StdioServerTransport())

function shutdown(): void {
  process.stderr.write(`agent-hq: ${AGENT_NAME} shutting down\n`)
  httpServer.stop()
  process.exit(0)
}

process.stdin.on('end', shutdown)
process.stdin.on('close', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
