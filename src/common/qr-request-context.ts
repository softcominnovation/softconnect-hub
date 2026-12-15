import { RequestTimeoutException } from '@nestjs/common';
import type { CreateOutcome } from './create-outcome';
import type {
  Http400Diagnostic,
  Http400TransportIssue,
} from './create-http400';
import type { CreateTrace } from './create-trace';

export const QR_FINISH_MARGIN_MS = 1000;

export type QrStopReason =
  | 'request_timeout'
  | 'provider_timeout'
  | 'client_disconnected';

export type QrOperation =
  | 'lookup'
  | 'create'
  | 'connect'
  | 'webhook'
  | 'proxy'
  | 'delete';

export class QrTimeoutException extends RequestTimeoutException {
  constructor(readonly reason: QrStopReason) {
    super('Request timeout');
  }
}

export interface QrCreateChannel {
  windowMs: number;
  requestId: string;
  watchWrite: (record: (finished: boolean) => void) => void;
  trace?: CreateTrace;
  closedBeforeWrite?: () => boolean;
  abandonWrite?: Promise<Date | undefined>;
  onAbandon?: () => void;
  dispatched?: boolean;
  disconnected?: boolean;
}

export class QrRequestContext {
  private readonly controller = new AbortController();
  private readonly startedAt = performance.now();
  readonly signal = this.controller.signal;
  reason?: QrStopReason;
  outcome?: { statusCode: number; source: string };
  failureSource?: 'upstream_http' | 'transport_error' | 'circuit_open';
  providerId?: string;
  instanceId?: string;
  productId?: string;
  calls = 0;
  lastOperation?: QrOperation;
  completeInventory?: boolean;
  inspectInventory400?: (
    data: unknown,
    complete: boolean,
    issue?: Http400TransportIssue,
  ) => void;
  captureHttp400?: boolean;
  http400Diagnostic?: Http400Diagnostic;
  callTimeoutMs?: number;
  createOutcome?: CreateOutcome;
  delivery?: QrCreateChannel;
  trace?: CreateTrace;

  disconnect() {
    this.finish(499, 'client_disconnected');
    if (this.delivery?.dispatched) {
      if (!this.delivery.disconnected) {
        this.delivery.disconnected = true;
        this.delivery.onAbandon?.();
      }
    } else {
      this.abort('client_disconnected');
    }
  }

  constructor(
    readonly timeoutMs: number,
    readonly providerTimeoutMs: number,
    private readonly finishMarginMs = QR_FINISH_MARGIN_MS,
  ) {}

  get elapsedMs(): number {
    return performance.now() - this.startedAt;
  }

  get remainingMs(): number {
    return Math.max(0, this.timeoutMs - this.elapsedMs);
  }

  abort(reason: QrStopReason): void {
    if (this.signal.aborted) return;
    this.reason = reason;
    this.controller.abort(new QrTimeoutException(reason));
  }

  assertActive(): void {
    if (!this.signal.aborted && this.remainingMs <= 0) {
      this.abort('request_timeout');
    }
    if (this.reason) throw new QrTimeoutException(this.reason);
  }

  callTimeout(limitMs: number): number {
    this.assertActive();
    const remaining = Math.floor(this.remainingMs - this.finishMarginMs);
    if (remaining <= 0) {
      this.abort('request_timeout');
      this.assertActive();
    }
    return Math.min(limitMs, remaining);
  }

  finish(statusCode: number, source: string): void {
    this.outcome ??= { statusCode, source: this.reason ?? source };
  }
}
