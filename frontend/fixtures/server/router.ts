// The fixture server: an in-memory implementation of the API contract. Each domain registers typed
// handlers keyed `'GET /api/mail'`; the transport matches requests to them. Handlers read and change
// the shared fixture store, so writes show up in later reads, as with the real backend.
import type { ApiRequest, Body, Method, OperationOf, Params, PathsWith, Query, Result, Schemas, Transport } from '../../api/client'

export type RouteKey = { [M in Method]: `${Uppercase<M>} ${PathsWith<M> & string}` }[Method]

type Split<K> = K extends `${infer M} ${infer P}` ? [Lowercase<M>, P] : never
type OperationFor<K extends RouteKey> = Split<K> extends [infer M extends Method, infer P]
  ? P extends PathsWith<M> ? OperationOf<M, P> : never
  : never

export interface HandlerInput<O> {
  params: [Params<O>] extends [never] ? {} : Params<O>
  query: [Query<O>] extends [never] ? {} : NonNullable<Query<O>>
  body: [Body<O>] extends [never] ? undefined : Body<O>
}

export type Handler<K extends RouteKey> = (input: HandlerInput<OperationFor<K>>) => Result<OperationFor<K>> | Promise<Result<OperationFor<K>>>
export type Routes = { [K in RouteKey]?: Handler<K> }

/** A handler's error response, with the contract's Problem body and, for the errors a client handles itself, its code. */
export class FixtureError extends Error {
  constructor(readonly status: number, message: string, readonly code?: Schemas['ProblemCode']) {
    super(message)
  }
}

export interface FixtureServerOptions {
  /** Milliseconds each response waits, to show loading states while building the UI. */
  latency?: number
  /** Called for every request: tests and the dev tools read it. */
  onRequest?: (request: ApiRequest) => void
}

const headersKey = Symbol('headers')

/** A handler's result with response headers, as `respond(page, { 'x-next-after-id': '42' })`. */
export function respond<T extends object>(body: T, headers: Record<string, string>): T {
  return Object.assign(body, { [headersKey]: headers })
}

export function fixtureTransport(routes: Routes, options: FixtureServerOptions = {}): Transport {
  return async request => {
    options.onRequest?.(request)
    if (options.latency) await new Promise(resolve => setTimeout(resolve, options.latency))
    const handler = routes[`${request.method.toUpperCase()} ${request.path}` as RouteKey] as
      ((input: { params: object; query: object; body: unknown }) => unknown) | undefined
    if (!handler) return { status: 501, body: { message: `The fixture server does not implement ${request.method.toUpperCase()} ${request.path}` } }
    try {
      // Copies keep handlers from sharing objects with the store; the real API serializes too.
      const result = await handler({ params: request.params, query: request.query, body: clone(request.body) })
      const headers = (result as { [headersKey]?: Record<string, string> } | null)?.[headersKey]
      return { status: 200, body: clone(result), headers: headers ?? {} }
    } catch (error) {
      if (error instanceof FixtureError) {
        return { status: error.status, body: error.code ? { message: error.message, code: error.code } : { message: error.message } }
      }
      throw error
    }
  }
}

export function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}
