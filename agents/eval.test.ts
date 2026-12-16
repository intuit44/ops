import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// `defineAgentEvalSuite` registers node:test tests, and a suite that is supposed
// to fail would fail this file if it ran in-process. So each case here writes a
// tiny suite to a temp file and runs it with `tsx --test` in a child process,
// which is the same thing `npm run agent:eval` does, and reads the exit code and
// the report back.

const ROOT = resolve(__dirname, '..')

const hasTsx = existsSync(join(ROOT, 'node_modules', 'tsx'))

// A model the SDK accepts and that answers with the agent's output schema.
// `holds` is what the judge answers; `capture` is written to disk so a test can
// read what the judge was sent.
const STUB = `
const model = (holds, capture) => ({
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'test',
  doGenerate: async (options) => {
    if (capture) {
      const { writeFileSync } = await import('node:fs')
      writeFileSync(capture, JSON.stringify(options))
    }
    // The judge call is the one whose response schema asks for holds and reason.
    const askedForJudgment = JSON.stringify(options).includes('"holds"')
    return {
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      content: [
        {
          type: 'text',
          text: askedForJudgment
            ? JSON.stringify({ holds, reason: holds ? 'yes' : 'it never says 2027' })
            : JSON.stringify({ resolved: true }),
        },
      ],
      warnings: [],
    }
  },
  doStream: async () => {
    throw new Error('not streamed')
  },
})
`

const suiteSource = (body: string) => `
import { z } from 'zod'
import { defineAgent } from ${JSON.stringify(join(ROOT, 'agents', 'types'))}
import { defineAgentEvalSuite } from ${JSON.stringify(join(ROOT, 'agents', 'eval'))}
${STUB}

const agent = defineAgent({
  id: 'sample',
  description: 'a test agent',
  instructions: 'You are the ticketing agent. Read the ticket, then answer.',
  model: 'bedrock:anthropic.claude-opus-5-5',
  input: z.object({ ticketId: z.string() }),
  prepare: (input) => ({ input }),
  output: z.object({ resolved: z.boolean() }),
  tools: () => ({}),
})

${body}
`

const runSuite = (body: string) => {
  // Inside the repo, so `zod` and the other workspace packages resolve from the
  // suite's own directory rather than from /tmp.
  const dir = mkdtempSync(join(__dirname, '.suite-'))
  const file = join(dir, 'suite.ts')
  writeFileSync(file, suiteSource(body))
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', file],
    {
      encoding: 'utf8',
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: homedir(),
        // The suite sets its own judge model to the stub via resolveModel, so no
        // credentials are looked for; unset anyway so a mistake cannot reach one.
        AGENT_JUDGE_MODEL: '',
      },
    },
  )
  rmSync(dir, { recursive: true, force: true })
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

const suite = (check: string, attempts = 1, holds = true, capture?: string) => `
defineAgentEvalSuite(
  agent,
  {
    tools: () => ({}),
    resolveModel: () => model(${holds}, ${capture ? JSON.stringify(capture) : 'undefined'}),
    attempts: ${attempts},
  },
  [
    {
      id: 'one case',
      request: { ticketId: 'x' },
      world: { instant: '2026-12-01T00:00:00Z' },
      check: ${check},
    },
  ],
)
`

describe('a suite case', () => {
  it('passes when the check and the judge both hold', (t) => {
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const { status } = runSuite(
      suite(`async ({ output, judgeThat }) => {
        if (output.resolved !== true) throw new Error('wrong answer')
        await judgeThat('the answer says the ticket is resolved')
      }`),
    )
    assert.equal(status, 0)
  })

  it('fails the attempt when the judge says the statement does not hold, and says why', (t) => {
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const { status, output } = runSuite(
      suite(`async ({ judgeThat }) => {
        await judgeThat('the answer names the term ending in 2027')
      }`, 1, false),
    )
    assert.notEqual(status, 0)
    assert.match(output, /it never says 2027/)
    assert.match(output, /attempt 1 of 1/)
  })

  it('fails the attempt when the judge is started but never awaited', (t) => {
    // A check may call judgeThat and return without waiting. Dropping that
    // verdict would pass a run whose judgment failed, which is the one thing a
    // judge exists to prevent.
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const { status, output } = runSuite(
      suite(`({ judgeThat }) => {
        void judgeThat('the answer names the term ending in 2027')
      }`, 1, false),
    )
    assert.notEqual(status, 0)
    assert.match(output, /it never says 2027/)
  })

  it('records a thrown assertion as only that attempt failing', (t) => {
    // Two attempts, the second asserts something false: the failure names the
    // attempt that disagreed rather than the case as a whole.
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const { status, output } = runSuite(`
      let seen = 0
      defineAgentEvalSuite(
        agent,
        { tools: () => ({}), resolveModel: () => model(true), attempts: 2 },
        [
          {
            id: 'one case',
            request: { ticketId: 'x' },
            world: { instant: '2026-12-01T00:00:00Z' },
            check: ({ output }) => {
              seen += 1
              if (seen === 2) throw new Error('the second attempt disagreed')
            },
          },
        ],
      )
    `)
    assert.notEqual(status, 0)
    assert.match(output, /attempt 2 of 2/)
    assert.match(output, /the second attempt disagreed/)
  })

  it('gives the judge the agent own instructions for context', (t) => {
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const capture = join(mkdtempSync(join(tmpdir(), 'agent-eval-judge-')), 'judge.json')
    const { status } = runSuite(
      suite(`async ({ judgeThat }) => {
        await judgeThat('the answer says the ticket is resolved')
      }`, 1, true, capture),
    )
    assert.equal(status, 0)
    const sent = readFileSync(capture, 'utf8')
    assert.match(sent, /You are the ticketing agent\./)
    assert.match(sent, /the answer says the ticket is resolved/)
  })

  it('fails the attempt when the judge throws instead of passing it', (t) => {
    // A judge that cannot answer (timeout, provider error, no credentials) is a
    // failed judgment, not an absent one. A check that did not await it must not
    // let the attempt pass.
    if (!hasTsx) return t.skip('needs node_modules/tsx to spawn a suite')
    const { status, output } = runSuite(`
      defineAgentEvalSuite(
        agent,
        {
          tools: () => ({}),
          resolveModel: () => ({
            specificationVersion: 'v2',
            provider: 'test',
            modelId: 'test',
            doGenerate: async (options: unknown) => {
              if (JSON.stringify(options).includes('"holds"')) {
                throw new Error('the judge is unreachable')
              }
              return {
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
                content: [{ type: 'text', text: JSON.stringify({ resolved: true }) }],
                warnings: [],
              }
            },
            doStream: async () => { throw new Error('not streamed') },
          }),
          attempts: 1,
        },
        [
          {
            id: 'one case',
            request: { ticketId: 'x' },
            world: { instant: '2026-12-01T00:00:00Z' },
            check: ({ judgeThat }) => {
              void judgeThat('the answer says the ticket is resolved')
            },
          },
        ],
      )
    `)
    assert.notEqual(status, 0)
    assert.match(output, /the judge could not answer/)
  })
})
