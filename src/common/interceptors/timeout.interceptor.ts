import {
  CallHandler,
  ExecutionContext,
  Injectable,
  HttpException,
  Logger,
  NestInterceptor,
  RequestTimeoutException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreateTrace } from '../create-trace';
import { writeConsoleEvent } from '../console-event';
import { Reflector } from '@nestjs/core';
import type { FastifyReply } from 'fastify';
import {
  defer,
  Observable,
  Subscription,
  TimeoutError,
  throwError,
} from 'rxjs';
import { catchError, timeout } from 'rxjs/operators';
import {
  QR_TIMEOUT_PROFILE,
  QrHttpRequest,
  QrTimeoutProfile,
} from '../decorators/qr-timeout.decorator';
import { QrRequestContext, QrTimeoutException } from '../qr-request-context';
import {
  MEDIA_TIMEOUT_PROFILE,
  MediaHttpRequest,
} from '../decorators/media-timeout.decorator';
import {
  MEDIA_TIMEOUT_DEFAULTS,
  MediaRequestContext,
} from '../media-request-context';
import {
  MEDIA_ADMISSION,
  AdmittedMediaRequest,
} from '../../modules/media/media-http-admission';
import {
  SEND_RESPONSE_PROFILE,
  SendHttpRequest,
} from '../decorators/provider-response.decorator';
import { SendRequestContext } from '../send-request-context';

@Injectable()
export class TimeoutInterceptor implements NestInterceptor {
  private readonly logger = new Logger(TimeoutInterceptor.name);
  private readonly timeoutMs: number;

  constructor(
    private readonly config: ConfigService,
    private readonly reflector: Reflector,
  ) {
    this.timeoutMs = this.config.get<number>('PROXY_TIMEOUT_MS', 15000);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (
      this.reflector.get<boolean>(SEND_RESPONSE_PROFILE, context.getHandler())
    )
      return this.interceptMedia(context, next, true);
    if (
      this.reflector.get<boolean>(MEDIA_TIMEOUT_PROFILE, context.getHandler())
    )
      return this.interceptMedia(context, next);
    const profile = this.reflector.get<QrTimeoutProfile | undefined>(
      QR_TIMEOUT_PROFILE,
      context.getHandler(),
    );
    const request = context.switchToHttp().getRequest<QrHttpRequest>();
    const body = request.body as { qrcode?: unknown } | undefined;
    if (
      profile === 'connect' ||
      profile === 'create' ||
      profile === 'data-create'
    ) {
      return this.interceptQr(
        context,
        next,
        profile === 'connect' || body?.qrcode === true,
        profile === 'data-create',
      );
    }
    return next.handle().pipe(
      timeout(this.timeoutMs),
      catchError((err: unknown) => {
        if (err instanceof TimeoutError) {
          return throwError(
            () => new RequestTimeoutException('Request timeout'),
          );
        }
        return throwError(() => err);
      }),
    );
  }

  private interceptMedia(
    context: ExecutionContext,
    next: CallHandler,
    text = false,
  ): Observable<unknown> {
    const request = context.switchToHttp().getRequest<MediaHttpRequest>();
    const reply = context.switchToHttp().getResponse<FastifyReply>();
    const execution = text
      ? new SendRequestContext()
      : new MediaRequestContext(
          this.config.get<number>(
            'MEDIA_REQUEST_TIMEOUT_MS',
            MEDIA_TIMEOUT_DEFAULTS.request,
          ),
          this.config.get<number>(
            'MEDIA_PROVIDER_TIMEOUT_MS',
            MEDIA_TIMEOUT_DEFAULTS.provider,
          ),
          this.config.get<number>(
            'MEDIA_DOWNLOAD_TIMEOUT_MS',
            MEDIA_TIMEOUT_DEFAULTS.download,
          ),
        );
    if (text)
      (request as SendHttpRequest).sendExecution =
        execution as SendRequestContext;
    else request.mediaExecution = execution;
    if (!text)
      execution.takeAdmission = (request as AdmittedMediaRequest)[
        MEDIA_ADMISSION
      ]?.take;

    return new Observable((subscriber) => {
      let inner: Subscription | undefined;
      let settled = false;
      const removeListeners = () => {
        request.raw.removeListener('aborted', abandon);
        reply.raw.removeListener('close', onClose);
      };
      const finish = (statusCode: number, source: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        removeListeners();
        const effectiveStatus = execution.clientDisconnected ? 499 : statusCode;
        const failed = effectiveStatus >= 400;
        writeConsoleEvent(this.logger, failed ? 'error' : 'log', {
          event: text ? 'send_request_finished' : 'media_request_finished',
          requestId: request.id,
          route: request.routeOptions?.url,
          durationMs: Math.round(execution.elapsedMs),
          ...(failed
            ? {
                timeoutMs:
                  text || execution.providerStarted
                    ? (execution.callTimeoutMs ?? 0)
                    : execution.timeoutMs,
                ...execution.diagnostics(),
              }
            : { mediaBytes: execution.mediaBytes }),
          statusCode: effectiveStatus,
          upstreamStatusCode: execution.upstreamStatusCode,
          clientDisconnected: execution.clientDisconnected || undefined,
          source: execution.reason ?? source,
        });
      };
      const fail = (error: unknown) => {
        if (settled) return;
        finish(
          error instanceof HttpException ? error.getStatus() : 500,
          execution.failureSource ?? 'error',
        );
        subscriber.error(error);
      };
      const abandon = () => {
        if (settled) return;
        execution.disconnect();
        const error = execution.timeoutException('client_disconnected');
        if (!execution.providerStarted) fail(error);
        else subscriber.error(error);
      };
      const onClose = () => {
        if (!reply.raw.writableFinished) abandon();
      };
      const timer = Number.isFinite(execution.remainingMs)
        ? setTimeout(() => {
            if (execution.providerStarted && execution.waitForProvider) return;
            execution.abort('request_timeout');
            fail(execution.timeoutException('request_timeout'));
            inner?.unsubscribe();
          }, execution.remainingMs)
        : undefined;
      execution.onProviderStarted = () => clearTimeout(timer);

      request.raw.once('aborted', abandon);
      reply.raw.once('close', onClose);
      if (request.raw.aborted || reply.raw.destroyed) {
        abandon();
      } else {
        inner = defer(() => next.handle()).subscribe({
          next: (value: unknown) => {
            if (settled) return;
            try {
              execution.assertActive();
              if (execution.upstreamStatusCode !== undefined)
                reply.code(execution.upstreamStatusCode);
              finish(reply.statusCode, 'upstream_success');
              subscriber.next(value);
              subscriber.complete();
            } catch (error) {
              fail(error);
            }
          },
          error: fail,
          complete: () => {
            if (!settled) finish(reply.statusCode, 'completed');
            subscriber.complete();
          },
        });
      }

      return () => {
        removeListeners();
        if (settled) inner?.unsubscribe();
        else {
          execution.disconnect();
          if (!execution.providerStarted) {
            finish(499, 'client_disconnected');
            inner?.unsubscribe();
          }
          // After dispatch, observe the provider until the response or connection failure.
        }
      };
    });
  }

  private interceptQr(
    context: ExecutionContext,
    next: CallHandler,
    qr = true,
    dataCreate = false,
  ): Observable<unknown> {
    const request = context.switchToHttp().getRequest<QrHttpRequest>();
    const reply = context.switchToHttp().getResponse<FastifyReply>();
    const execution = new QrRequestContext(
      qr
        ? this.config.get<number>('QR_REQUEST_TIMEOUT_MS', 60000)
        : this.timeoutMs,
      qr
        ? this.config.get<number>('QR_PROVIDER_TIMEOUT_MS', 50000)
        : this.timeoutMs,
      qr ? undefined : Math.min(1000, Math.floor(this.timeoutMs / 10)),
    );
    request.qrExecution = execution;
    const productId = (
      request as QrHttpRequest & { product?: { productId: string } }
    ).product?.productId;
    if (dataCreate && productId) {
      execution.trace = new CreateTrace('client', {
        requestId: request.id,
        productId,
      });
    }
    const products = this.config.get<string>(
      'QR_CREATE_RESUME_PRODUCT_IDS',
      '',
    );
    if (
      dataCreate &&
      qr &&
      productId &&
      typeof products === 'string' &&
      products.split(',').some((id) => id.trim() === productId)
    ) {
      execution.delivery = {
        windowMs:
          this.config.get<number>('QR_CREATE_RESUME_WINDOW_MS', 30000) ?? 30000,
        requestId: request.id,
        trace: execution.trace,
        closedBeforeWrite: () =>
          reply.raw.destroyed === true &&
          reply.raw.headersSent === false &&
          reply.raw.writableEnded === false &&
          reply.raw.writableFinished === false,
        watchWrite: (record) => {
          const raw = reply.raw;
          const settled = (complete: boolean) => {
            raw.removeListener('finish', written);
            raw.removeListener('close', closed);
            record(complete && raw.statusCode === 201);
          };
          const written = () => settled(true);
          const closed = () => settled(raw.writableFinished);
          if (raw.destroyed || raw.writableFinished) closed();
          else {
            raw.once('finish', written);
            raw.once('close', closed);
          }
        },
      };
    }

    return new Observable((subscriber) => {
      let inner: Subscription | undefined;
      const fail = (error: unknown) => {
        execution.finish(
          execution.reason === 'client_disconnected'
            ? 499
            : error instanceof HttpException
              ? error.getStatus()
              : 500,
          execution.failureSource ?? 'error',
        );
        subscriber.error(error);
      };
      const abandon = () => {
        execution.disconnect();
        subscriber.error(new QrTimeoutException('client_disconnected'));
      };
      const onClose = () => {
        if (!reply.raw.writableFinished) abandon();
      };
      const timer = setTimeout(() => {
        execution.abort('request_timeout');
        fail(new QrTimeoutException('request_timeout'));
      }, execution.remainingMs);

      request.raw.once('aborted', abandon);
      reply.raw.once('close', onClose);
      if (request.raw.aborted || reply.raw.destroyed) {
        abandon();
      } else {
        inner = defer(() => next.handle()).subscribe({
          next: (value: unknown) => {
            try {
              execution.assertActive();
              execution.finish(reply.statusCode, 'success');
              subscriber.next(value);
            } catch (error) {
              fail(error);
            }
          },
          error: fail,
          complete: () => subscriber.complete(),
        });
      }

      return () => {
        clearTimeout(timer);
        request.raw.removeListener('aborted', abandon);
        reply.raw.removeListener('close', onClose);
        inner?.unsubscribe();
        const event = qr ? 'qr_request_finished' : 'instance_request_finished';
        const summary = {
          requestId: request.id,
          route: request.routeOptions?.url,
          profile: qr ? 'qr' : 'create',
          durationMs: Math.round(execution.elapsedMs),
          timeoutMs: execution.timeoutMs,
          providerTimeoutMs: execution.providerTimeoutMs,
          lastOperation: execution.lastOperation,
          callTimeoutMs: execution.callTimeoutMs,
          calls: execution.calls,
          productId: execution.productId,
          providerId: execution.providerId,
          instanceId: execution.instanceId,
          ...execution.outcome,
        };
        if (execution.trace) {
          const status = summary.statusCode ?? 0;
          execution.trace.emit(
            event,
            {
              ...summary,
              clientDisconnected: status === 499,
              dispatched:
                execution.delivery?.dispatched === true ||
                (!!execution.createOutcome &&
                  execution.createOutcome.result !== 'not_sent'),
            },
            status >= 500 ? 'error' : status >= 400 ? 'warn' : 'log',
          );
        } else {
          const { requestId, route, durationMs, statusCode, source } = summary;
          writeConsoleEvent(this.logger, 'log', {
            event,
            ...(statusCode && statusCode < 400
              ? { requestId, route, durationMs, statusCode, source }
              : summary),
          });
        }
      };
    });
  }
}
