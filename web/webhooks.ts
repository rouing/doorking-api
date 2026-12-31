/**
 * @module web/webhooks
 *
 * Outbound webhook dispatcher backed by the `webhook_deliveries` outbox (`src/webhooks.ts`).
 */
import * as dk from '../index.ts';
import type { WebhookEvent } from '../src/types.ts';
import type { ContextModule } from './context.ts';
import { logger, logMessages } from '../src/logging.ts';

/**
 * Creates the server's outbound webhook module.
 *
 * @param deps - Shared context dependencies.
 * @returns Webhook emission, delivery tick, and graceful-shutdown helpers.
 */
export function createWebhooks(deps: ContextModule) {
  const { store, webhookFetch } = deps;
  /**
   * One delivery batch at a time. A call while a batch runs (its rows already selected) asks for one more batch straight
   * after it, so the new webhook does not wait for the 30-second timer; a failed batch is not repeated for its own sake.
   * `delivering` is cleared in the same step that sees no further request, so no call can fall between the two.
   */
  const pendingEnqueues = new Set<Promise<unknown>>();
  let delivering: Promise<unknown> | null = null;
  let deliverAgain = false;
  function deliverWebhooks(): void {
    if (delivering) {
      deliverAgain = true;
      return;
    }
    delivering = (async () => {
      try {
        do {
          deliverAgain = false;
          try {
            await dk.deliverQueuedWebhooks(store, {
              fetchFn: webhookFetch,
              log: logMessages('server'),
            });
          } catch (err) {
            logger('server').error`Webhook outbox failed: ${(err as Error).message}`;
          }
        } while (deliverAgain);
      } finally {
        delivering = null;
      }
    })();
  }

  /**
   * Queues a webhook event for a gate and triggers immediate delivery; never throws to callers.
   *
   * @param phone - Gate system phone number.
   * @param event - Webhook event type.
   * @param data - Event data payload.
   */
  function emitWebhook(phone: string, event: WebhookEvent, data: Record<string, unknown>): void {
    const work = dk
      .queueWebhookEvent(store, phone, event, data)
      .then((count) => {
        if (count > 0) deliverWebhooks();
      })
      .catch(
        (err) =>
          logger('server').warn`Webhook enqueue failed (${event}): ${(err as Error).message}`,
      );
    pendingEnqueues.add(work);
    void work.finally(() => {
      pendingEnqueues.delete(work);
    });
  }

  /** Resolves when no webhook enqueue or delivery batch is in flight (waited for during shutdown). */
  async function webhooksIdle(): Promise<void> {
    while (pendingEnqueues.size > 0 || delivering !== null) {
      await Promise.allSettled([...pendingEnqueues, ...(delivering ? [delivering] : [])]);
    }
  }
  return { deliverWebhooks, emitWebhook, webhooksIdle };
}

export type WebhooksModule = ReturnType<typeof createWebhooks>;
