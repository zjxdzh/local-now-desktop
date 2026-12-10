/**
 * local-now-desktop — Host half of the "What now" plugin.
 *
 * One human command, `/now`, over this session's own log: fold the current
 * turn's facts (goal, what the model last said, recent actions, todo plan,
 * step, elapsed time), ask the chat's own model route for a two-or-three
 * sentence narration, and settle as a command result. The browser dock above
 * the composer calls the same command, so both surfaces share one
 * implementation and one code path.
 *
 * No polling, no background work, no model call until the user asks.
 * @module local-now-desktop
 */

export const name = 'local-now-desktop'
export const inject = ['commands', 'llm']

const TIMEOUT_MS = 45_000
const MAX_DIGEST = 6000
const MAX_ACTION_LINES = 12
const MAX_STEPS = 10
const MAX_ACTIONS = 60
const MAX_TOKENS = 400

/* ------------------------------------------------------------------ text ---- */

/** Unicode-safe length limiting; CJK text counts as characters, not bytes. */
function short(value, limit) {
  const chars = [...String(value ?? '')]
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, limit - 1).join('')}…`
}

/** Visible text of one message's content blocks (text and reasoning only). */
function blockText(content) {
  const parts = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' && block.type !== 'reasoning') continue
    if (typeof block.text !== 'string' || block.text.trim() === '') continue
    parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * The message an event carries. `user/message` stores the message itself while
 * `assistant/message` and `tool/result` wrap it under `message`; accept both so
 * a later envelope change cannot silently blank the digest.
 */
function carriedMessage(data) {
  if (data === null || typeof data !== 'object') return undefined
  const inner = data.message
  if (inner !== null && typeof inner === 'object' && Array.isArray(inner.content)) return inner
  return data
}

function messageText(message) {
  return blockText(message?.content)
}

function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function baseName(value) {
  const parts = String(value).split(/[\\/]/u).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/** One short, non-secret hint about what a tool call touches. */
function toolTarget(tool, args) {
  if (String(tool).startsWith('mcp__')) return String(tool).slice(5).replaceAll('_', ' ')
  const path = args.file_path ?? args.path ?? args.filePath
  if (typeof path === 'string' && path !== '') return baseName(path)
  if (tool === 'bash' || tool === 'pwsh' || tool === 'shell') {
    const command = args.command ?? args.cmd
    return typeof command === 'string' ? short(String(command).split('\n')[0], 40) : ''
  }
  if (tool === 'grep' || tool === 'glob') return typeof args.pattern === 'string' ? short(args.pattern, 40) : ''
  if (tool === 'web_search') return typeof args.query === 'string' ? short(args.query, 40) : ''
  if (tool === 'subagent' || tool === 'subagent_fork') {
    return typeof args.description === 'string' ? short(args.description, 40) : ''
  }
  return ''
}

function toolLabel(tool) {
  return String(tool).replace(/^mcp__/u, '').replaceAll('_', ' ')
}

/* ------------------------------------------------------------ formatting ---- */

function clock(at) {
  const date = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function duration(ms, zh) {
  const total = Math.max(0, Math.round((ms || 0) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes <= 0) return zh ? `${seconds} 秒` : `${seconds}s`
  if (seconds === 0) return zh ? `${minutes} 分` : `${minutes}m`
  return zh ? `${minutes} 分 ${seconds} 秒` : `${minutes}m ${seconds}s`
}

/**
 * Elapsed time of the observed turn, or 0 when the turn's start is missing or
 * implausible (a restored log can carry a start outside this run).
 */
function elapsedOf(context) {
  if (!context.startedAt) return 0
  const elapsed = (context.endedAt || Date.now()) - context.startedAt
  return elapsed > 0 && elapsed < 86_400_000 ? elapsed : 0
}

function normalizeTodos(todos) {
  if (!Array.isArray(todos)) return null
  const list = todos.filter(
    (todo) => todo !== null && typeof todo === 'object' && typeof todo.content === 'string',
  )
  return list.length > 0 ? list : null
}

/* ---------------------------------------------------------------- folding ---- */

/**
 * Fold one turn of session events into the facts the narration needs: the
 * human goal, the model's latest words, the ordered tool actions with their
 * outcomes, the todo plan, the turn/step position, and when it started.
 * @param events - The session's committed events, oldest first.
 */
function collect(events) {
  let start = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      start = index
      break
    }
  }
  const tail = events.slice(start)

  let goal = ''
  let goalIsHuman = false
  let words = ''
  const actions = []
  const byCall = new Map()
  let todos = null
  let step = 0
  let turn = 0
  let startedAt = 0
  let endedAt = 0
  let running = false

  for (const event of tail) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'turn/start':
        turn = data.turn ?? turn
        startedAt = event.time ?? 0
        endedAt = 0
        running = true
        step = 0
        break
      case 'turn/end':
        endedAt = event.time ?? 0
        running = false
        break
      case 'step/start':
        step = data.step ?? step
        turn = data.turn ?? turn
        running = true
        break
      case 'user/message': {
        const message = carriedMessage(data)
        const text = messageText(message)
        if (text === '') break
        const human = message?.source?.kind === 'user'
        // Prefer the human prompt over injected context; keep the earliest match.
        if (goal === '' || (human && !goalIsHuman)) {
          goal = text
          goalIsHuman = human
        }
        break
      }
      case 'assistant/message': {
        const text = messageText(carriedMessage(data))
        if (text !== '') words = text
        break
      }
      case 'tool/call': {
        const tool = typeof data.name === 'string' ? data.name : 'tool'
        const args = parseArguments(data.arguments)
        const action = {
          tool,
          target: toolTarget(tool, args),
          callId: data.callId,
          ok: null,
          at: event.time ?? 0,
        }
        actions.push(action)
        if (data.callId) byCall.set(data.callId, action)
        if (tool === 'todo_write' && Array.isArray(args.todos)) todos = args.todos
        step = data.step ?? step
        turn = data.turn ?? turn
        break
      }
      case 'tool/result': {
        const message = carriedMessage(data)
        const callId = message?.source?.callId ?? data.callId
        const action = callId ? byCall.get(callId) : undefined
        if (action) {
          action.ok = !(data.error !== undefined || message?.isError === true || data.isError === true)
        }
        break
      }
      case 'todo/write': {
        if (Array.isArray(data.todos)) todos = data.todos
        else if (Array.isArray(data.items)) todos = data.items
        break
      }
      case 'compaction/start':
        actions.push({ tool: 'compact', target: '', callId: undefined, ok: null, at: event.time ?? 0 })
        break
      default:
        break
    }
  }

  if (actions.length > MAX_ACTIONS) actions.splice(0, actions.length - MAX_ACTIONS)
  return {
    goal: short(goal, 600),
    words: short(words, 500),
    actions,
    todos: normalizeTodos(todos),
    step,
    turn,
    running,
    startedAt,
    endedAt,
  }
}

/** The model-facing digest: facts only, no log boilerplate. */
function digestOf(context, zh) {
  const lines = []
  lines.push(zh ? '【用户的目标】' : '[User goal]')
  lines.push(context.goal || (zh ? '（没有找到用户消息）' : '(no user message found)'))
  if (context.words) {
    lines.push('')
    lines.push(zh ? '【模型最近说或想到的】' : '[What the model last said or thought]')
    lines.push(context.words)
  }
  lines.push('')
  lines.push(zh ? '【这一轮已经做的动作】' : '[Actions in this turn]')
  const actions = context.actions.slice(-MAX_ACTION_LINES)
  if (actions.length === 0) {
    lines.push(zh ? '（还没有动作）' : '(none yet)')
  }
  for (const action of actions) {
    if (action.tool === 'todo_write') continue
    const result = action.ok === false
      ? (zh ? '失败' : 'failed')
      : action.ok === true ? (zh ? '成功' : 'ok') : (zh ? '未结束' : 'pending')
    const target = action.target ? ` ${action.target}` : ''
    lines.push(`- ${toolLabel(action.tool)}${target} — ${result}`)
  }
  lines.push('')
  const elapsed = elapsedOf(context)
  lines.push(
    zh
      ? `【此刻】第 ${context.turn || 1} 轮，第 ${context.step || 1} 步，${context.running ? '正在执行' : '这一轮已经结束'}${elapsed > 0 ? `，已经用了 ${duration(elapsed, true)}` : ''}。`
      : `[Now] turn ${context.turn || 1}, step ${context.step || 1}, ${context.running ? 'running' : 'this turn has ended'}${elapsed > 0 ? `, ${duration(elapsed, false)} so far` : ''}.`,
  )
  if (context.todos && context.todos.length > 0) {
    lines.push('')
    lines.push(zh ? '【计划】' : '[Plan]')
    for (const todo of context.todos.slice(0, MAX_STEPS)) {
      const mark = todo.status === 'completed'
        ? (zh ? '完成' : 'done')
        : todo.status === 'in_progress' ? (zh ? '进行中' : 'doing') : (zh ? '待办' : 'todo')
      lines.push(`- [${mark}] ${short(todo.content, 60)}`)
    }
  }
  return short(lines.join('\n'), MAX_DIGEST)
}

/** One line of turn/step/tool/elapsed facts under the narration. */
function statsLine(context, zh) {
  const elapsed = elapsedOf(context)
  const spent = elapsed > 0 ? duration(elapsed, zh) : '—'
  const tools = String(context.actions.length)
  return zh
    ? `第 ${context.turn || 1} 轮 · 第 ${context.step || 1} 步 · ${tools} 次工具 · 用时 ${spent}`
    : `turn ${context.turn || 1} · step ${context.step || 1} · ${tools} tool calls · ${spent}`
}

/* ------------------------------------------------------------------ model ---- */

function systemPrompt(zh) {
  if (!zh) {
    return [
      'You are a live narrator for a desktop user watching an AI coding agent work.',
      'Using only the facts given, say in 2-3 sentences what the agent is doing right now, why, and how far along it is.',
      'Rules: speak naturally and concretely; at most about 120 words; you may name files or operations but never paste full commands, code, or long paths; never invent progress; no preamble, no lists, no Markdown. Output only the narration.',
    ].join('\n')
  }
  return [
    '你是给电脑前的用户看的实时旁白。用户看不到模型的思考过程，只能看到你在说话。',
    '根据给出的事实，用 2 到 3 句中文说清楚：agent 现在在做什么、为什么这么做、做到哪一步了。',
    '要求：像人说话，具体但简短，总共不超过 120 字；可以提文件名和操作，但不要贴完整命令、代码或长路径；只依据事实，不确定就说得笼统，绝不编造进度；直接输出旁白，不要开场白、列表或 Markdown。',
  ].join('\n')
}

/** The route this conversation is actually using, with log fallbacks. */
function routeOf(agent, session, events) {
  try {
    const current = agent?.model?.current?.()
    if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
      return { provider: current.provider, model: current.model }
    }
  } catch {
    // Fall through to the recorded header.
  }
  try {
    const config = session?.requestHeader?.()?.config
    if (config && typeof config.provider === 'string' && typeof config.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  } catch {
    // Fall through to the recorded selection.
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const data = events[index]?.type === 'model/selection' ? events[index].data : undefined
    if (data && typeof data.provider === 'string' && typeof data.model === 'string') {
      return { provider: data.provider, model: data.model }
    }
  }
  return null
}

async function askModel(ctx, route, digest, signal, zh) {
  const prepared = await ctx.llm.prepareCall(
    { provider: route.provider, model: route.model, maxTokens: MAX_TOKENS },
    signal,
  )
  const messages = [{ role: 'user', content: [{ type: 'text', text: digest }] }]
  let text = ''
  const stream = prepared.stream({ ...prepared.config, messages, system: systemPrompt(zh), signal })
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
      const failure = chunk.reason.failure
      throw new Error(failure?.message || failure?.code || 'model error')
    }
  }
  const clean = text.trim().replace(/^["'“”「」]+|["'“”「」]+$/gu, '').trim()
  if (clean === '') throw new Error('empty')
  return clean
}

function friendlyError(error, zh) {
  const raw = String(error?.message ?? error ?? '')
  if (/no adapter|NO_ADAPTER|not found.*provider/iu.test(raw)) {
    return zh ? '当前对话的模型渠道没配好，换一个模型再试。' : 'This chat has no usable model route.'
  }
  if (/credential|api key|unauthor|401/iu.test(raw)) {
    return zh ? '渠道的 Key 可能没配好，去「设置 › 模型」看一下。' : 'The model credential looks unusable.'
  }
  if (/quota|余额|429|rate/iu.test(raw)) {
    return zh ? '模型额度或频率不够，等一会再试。' : 'Model quota or rate limit reached.'
  }
  if (/empty/iu.test(raw)) return zh ? '模型这次没说话，再点一次试试。' : 'The model returned nothing.'
  return zh ? `这次没看成：${short(raw, 60)}` : `Could not summarize: ${short(raw, 60)}`
}

/* ------------------------------------------------------------------ command ---- */

/**
 * Build the narration for one request, bounded by the caller's abort signal
 * and this plugin's own timeout.
 * @param ctx - Host plugin context (carries the LLM service).
 * @param invocation - The dispatched command invocation.
 * @param zh - Whether to answer in Chinese.
 */
async function narrate(ctx, invocation, zh) {
  const agent = invocation.agent
  const session = agent?.session
  if (!session || typeof session.snapshotEvents !== 'function') {
    return { kind: 'error', text: zh ? '没找到这个对话的会话记录。' : 'No session log for this chat.' }
  }
  const events = session.snapshotEvents()
  const context = collect(events)
  const route = routeOf(agent, session, events)
  if (!route) {
    return {
      kind: 'error',
      text: zh
        ? '这个对话还没跑过一轮，先发一条消息，再点「现在在干嘛」。'
        : 'This chat has no turn yet. Send a message first.',
    }
  }

  const controller = new AbortController()
  const abort = () => controller.abort()
  invocation.signal?.addEventListener?.('abort', abort, { once: true })
  const timer = setTimeout(abort, TIMEOUT_MS)
  timer.unref?.()
  try {
    const text = await askModel(ctx, route, digestOf(context, zh), controller.signal, zh)
    const footer = `${zh ? '由' : 'via'} ${route.model} · ${clock(Date.now())}`
    return { kind: 'success', text: `${text}\n\n${statsLine(context, zh)}\n${footer}` }
  } catch (error) {
    if (controller.signal.aborted && !invocation.signal?.aborted) {
      return { kind: 'error', text: zh ? '这次等太久，先不看了。再点一次试试。' : 'Timed out. Try again.' }
    }
    return { kind: 'error', text: friendlyError(error, zh) }
  } finally {
    clearTimeout(timer)
    invocation.signal?.removeEventListener?.('abort', abort)
  }
}

/**
 * Register `/now` for every composed human-command adapter.
 * @param ctx - context carrying the command registry and the LLM service.
 */
export function apply(ctx) {
  const handler = async (invocation) => {
    const want = String(invocation.rawInput ?? '').trim().toLowerCase()
    const zh = want !== 'en'
    try {
      return await narrate(ctx, invocation, zh)
    } catch (error) {
      return { kind: 'error', text: friendlyError(error, zh) }
    }
  }

  ctx.effect(() => ctx.commands.register({
    name: 'now',
    description: '说明这一轮 agent 在做什么（Explain what the agent is doing now）',
    handler,
  }), 'local-now-desktop: /now command')
}
