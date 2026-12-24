import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import { createRequire } from 'node:module'
import { connect, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeApi } from '@dotpm/api/testing'
import { LocalApiServer } from './LocalApiServer'

const TOKEN = 'secret-token-0123456789'

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

describe('what the local server lets through', () => {
  let api: FakeApi
  let token: string
  let port: number
  let server: LocalApiServer

  beforeEach(async () => {
    vi.stubGlobal('window', { require: createRequire(import.meta.url) })
    api = new FakeApi()
    token = TOKEN
    port = await freePort()
    server = new LocalApiServer(
      { info: { name: 'dotpm', version: '9.9.9' }, authorize: (given) => (given === token ? api : null) },
      () => port
    )
    await server.start()
  })

  afterEach(async () => {
    await server.stop()
    vi.unstubAllGlobals()
  })

  async function freePort(): Promise<number> {
    const probe = createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const free = (probe.address() as AddressInfo).port
    await new Promise((resolve) => probe.close(resolve))
    return free
  }

  /** Sends the path as it is; `fetch` would tidy it up first. */
  function send(method: string, path: string, headers: Record<string, string> = {}, body = ''): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  const auth = (value = TOKEN): Record<string, string> => ({ authorization: `Bearer ${value}` })

  it.each([
    '/v1/projects',
    '/v1/health/../projects',
    '/v1/health/%2e%2e/projects',
    '//v1/health/../projects',
    '/v1/projects?path=/v1/health',
    '/v1/projects#/v1/health',
    `/v1/projects?token=${TOKEN}`,
    '/v1/health/projects',
    '/mcp?/v1/health'
  ])('wants the token for %s', async (path) => {
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
      const reply = await send(method, path)
      expect([method, reply.status]).toEqual([method, 401])
    }
    expect(api.calls).toEqual([])
  })

  it.each([
    ['another token of the same length', { authorization: `Bearer ${TOKEN.replace('9', '8')}` }],
    ['the start of the token', { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
    ['the token under another scheme', { authorization: `Basic ${TOKEN}` }],
    ['the token without a scheme', { authorization: TOKEN }],
    ['the token in a cookie', { cookie: `token=${TOKEN}` }]
  ])('refuses %s', async (_what, headers) => {
    const reply = await send('DELETE', '/v1/tasks/t1', headers as Record<string, string>)

    expect([400, 401]).toContain(reply.status)
    expect(api.calls).toEqual([])
  })

  it('gives a web page no access, preflight included', async () => {
    const origin = { origin: 'https://page.example.test' }
    const replies = [
      await send('GET', '/v1/health', origin),
      await send('GET', '/v1/projects', { ...origin, ...auth() }),
      await send('OPTIONS', '/v1/projects', {
        ...origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization'
      })
    ]

    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 401])
    for (const { headers } of replies) {
      expect(Object.keys(headers).filter((name) => name.startsWith('access-control-'))).toEqual([])
    }
  })

  it('refuses a token that was replaced while it runs', async () => {
    expect((await send('GET', '/v1/projects', auth())).status).toBe(200)

    token = 'new-token'

    expect((await send('GET', '/v1/projects', auth())).status).toBe(401)
    expect((await send('GET', '/v1/projects', auth('new-token'))).status).toBe(200)
  })

  it('creates nothing from a body that is too large or cut off', async () => {
    const title = 'x'.repeat(1024 * 1024)
    const tooLarge = await send('POST', '/v1/projects/p1/tasks', auth(), JSON.stringify({ title }))
    const cutOff = await send('POST', '/v1/projects/p1/tasks', auth(), '{"title": "Ro')

    expect([tooLarge.status, cutOff.status]).toEqual([413, 400])
    expect(api.project.tasks).toHaveLength(2)
    expect((await send('GET', '/v1/health')).status).toBe(200)
  })

  it('keeps umlauts and emoji in a body that arrives in pieces', async () => {
    const title = 'Größe ✅ '.repeat(20_000).trim()

    const reply = await send('POST', '/v1/projects/p1/tasks', auth(), JSON.stringify({ title }))

    expect(reply.status).toBe(201)
    expect((JSON.parse(reply.body) as { title: string }).title === title).toBe(true)
  })

  it('answers on this computer only', async () => {
    // Like any address of the network card, the second loopback address reaches a server that listens everywhere.
    const reached = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.2', port, timeout: 1000 })
      const settle = (answer: boolean) => (): void => {
        socket.destroy()
        resolve(answer)
      }
      socket.on('connect', settle(true)).on('error', settle(false)).on('timeout', settle(false))
    })

    expect(reached).toBe(false)
  })

  it('stops although a client keeps its connection busy', async () => {
    const socket = connect({ host: '127.0.0.1', port })
    const closed = new Promise((resolve) => socket.on('error', () => undefined).on('close', resolve))
    const answered = new Promise((resolve) => socket.once('data', resolve))
    // One request, and the start of a second that never gets its end.
    socket.write('GET /v1/health HTTP/1.1\r\nHost: x\r\n\r\nGET /v1/projects HTTP/1.1\r\n')
    await answered

    await server.stop()
    await closed

    expect(server.running).toBe(false)
    // Node itself drops such a client only after five seconds.
  }, 3000)

  it('reports a taken port and starts once it is free', async () => {
    const second = new LocalApiServer({ info: { name: 'dotpm', version: '9.9.9' }, authorize: () => null }, () => port)

    await expect(second.start()).rejects.toThrow(/EADDRINUSE/)
    expect([second.running, second.address]).toEqual([false, null])

    await server.stop()
    await second.start()
    expect((await send('GET', '/v1/projects', auth())).status).toBe(401)
    await second.stop()
  })

  it('answers nobody once stopped, and moves to a changed port on restart', async () => {
    const before = port
    port = await freePort()
    await server.restart()
    expect((await send('GET', '/v1/health')).status).toBe(200)
    expect(server.address).toBe(`http://127.0.0.1:${port}`)

    port = before
    await expect(send('GET', '/v1/health')).rejects.toThrow(/ECONNREFUSED/)
    await server.stop()
    await server.stop()
    expect(server.running).toBe(false)
  })
})
