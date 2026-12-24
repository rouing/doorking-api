/**
 * @module web/routing
 *
 * Route table types and helpers (registered on Fastify by web/requests.ts).
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { httpError } from '../src/errors.ts';
import type { Body, Gate, Reply, Session } from './context.ts';

/**
 * Route table. scope: 'public' (no session), 'user' (signed in), 'gate' (signed in with any role on the gate in
 * :phone, else 404), 'gate-admin' (admin role on it, else 403). Read-only users may view, pull and use the
 * cameras. Handlers get { session, gate, params, body, req, reply } and return [status, body], or answer through
 * `reply` (file downloads, streams, redirects) and return nothing / `reply`. A user who must change their password
 * reaches only the public routes and PUT /api/me/password until they do.
 */
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Scope = 'public' | 'user' | 'gate-resident' | 'gate' | 'gate-editor' | 'gate-admin';
type ParamNames<P extends string> = P extends `${string}:${infer Param}/${infer Rest}`
  ? Param | ParamNames<`/${Rest}`>
  : P extends `${string}:${infer Param}`
    ? Param
    : never;
type PathParams<P extends string> = string extends P
  ? Record<string, string>
  : { [K in ParamNames<P>]: string };
interface Ctx<S extends Scope, P extends string = string> {
  session: S extends 'public' ? Session | null : Session;
  gate: S extends `gate${string}` ? Gate : null;
  params: PathParams<P>;
  body: Body;
  req: FastifyRequest;
  reply: FastifyReply;
}
type Handler<S extends Scope, P extends string = string> = (
  ctx: Ctx<S, P>,
) => Reply | FastifyReply | undefined | void | Promise<Reply | FastifyReply | undefined | void>;
/**
 * webOnly: refused for API keys (gate login, users, API keys, deleting the gate's data, leaving).
 * stepUp: set from STEP_UP (sessions need a recent passkey confirmation).
 * leaseAuth: route is authorized by a short-lived local-sync lease acquired after step-up/strong admin checks at begin;
 *   skips mid-sync gateRequiresStrong re-verification while still enforcing authenticated gate-admin session + lease ownership.
 */
export type SocialAllowed = 'all' | 'pure-resident';
export interface Route {
  method: HttpMethod;
  pattern: string;
  scope: Scope;
  handler: Handler<Scope>;
  webOnly?: boolean;
  stepUp?: boolean;
  leaseAuth?: boolean;
  bodyLimit?: number;
  socialAllowed?: SocialAllowed;
}
/**
 * Web only.
 *
 * @param route - `Route` value.
 * @returns `Route` result.
 */
export const webOnly = (route: Route): Route => ({ ...route, webOnly: true });

/**
 * Route.
 *
 * @param method - `HttpMethod` value.
 * @param pattern - `string` value.
 * @param scope - `S` value.
 * @param handler - `Handler<S>` value.
 * @returns `Route` result.
 */
export function route<S extends Scope, P extends string>(
  method: HttpMethod,
  pattern: P,
  scope: S,
  handler: Handler<S, P>,
  opts?: { bodyLimit?: number; socialAllowed?: SocialAllowed; leaseAuth?: boolean },
): Route {
  // The request handler checks the scope first (web/requests.ts), so the context has what scope S promises.
  return {
    method,
    pattern,
    scope,
    handler: (ctx) => handler(ctx as Ctx<S, P>),
    ...(opts?.bodyLimit && { bodyLimit: opts.bodyLimit }),
    ...(opts?.socialAllowed && { socialAllowed: opts.socialAllowed }),
    ...(opts?.leaseAuth && { leaseAuth: true }),
  };
}

export const G = '/api/gates/:phone';

/** Validates a request body or query object with Zod, throwing HTTP 400 with the first issue message on failure. */
export function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw httpError(result.error.issues[0]?.message || 'Invalid request payload', 400);
  }
  return result.data;
}
