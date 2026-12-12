import { Logger } from '@nestjs/common';
import { CreateTrace } from './create-trace';
import { parseConsoleEvent } from '../../test/support/console-event';

describe('CreateTrace', () => {
  afterEach(() => jest.restoreAllMocks());
  it('links requests by a product-specific HMAC without emitting sensitive fields', () => {
    const out = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    for (const productId of ['p1', 'p1', 'p2']) {
      const trace = new CreateTrace('client', { productId });
      trace.identify(productId, 'shop_12345678901234', 'a'.repeat(64));
      const data = {
        reason: 'no_match',
        providerInstanceId: 'sensitive-token',
        providerLabel: 'log\nforgery',
        body: 'QRSECRET',
        headers: 'apikey',
        token: 'JWTSECRET',
        instanceName: 'shop_12345678901234',
      };
      trace.emit('qr_resume_failed', data, 'warn');
    }
    const lines = out.mock.calls.map(([msg]) => String(msg));
    expect(lines).toHaveLength(3);
    expect(lines.join('')).not.toMatch(
      /\n|forgery|12345678901234|sensitive-token|QRSECRET|apikey|JWTSECRET/,
    );
    const events = lines.map(parseConsoleEvent);
    expect(events[0].instanceRef).toMatch(/^[a-f0-9]{32}$/);
    expect(events[1].instanceRef).toEqual(events[0].instanceRef);
    expect(events[2].instanceRef).not.toEqual(events[0].instanceRef);
    expect(new Set(events.map((x) => x.traceId)).size).toBe(3);
  });
  it('keeps one searchable line for a successful request without a QR', () => {
    const out = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const trace = new CreateTrace('client', { productId: 'product-id' });
    trace.product('Loja Sul');
    trace.provider('provider-id', 'Mensageria1');
    trace.bind({
      id: 'intent-1',
      productId: 'product-id',
      vpsProviderId: 'provider-id',
      instanceName: 'secret',
    });
    trace.emit('instance_reserved');
    trace.emit('instance_creating');
    trace.emit('provider_call_started', { operation: 'create' });
    trace.emit('provider_call_finished', { upstreamStatusCode: 201 });
    trace.emit('instance_committed');
    trace.emit('instance_request_finished', {
      statusCode: 201,
      durationMs: 21,
    });
    expect(out).toHaveBeenCalledTimes(1);
    const line = String(out.mock.calls[0][0]);
    expect(parseConsoleEvent(line)).toMatchObject({
      event: 'instance_request_finished',
      statusCode: 201,
      durationMs: 21,
      provisioningId: 'intent-1',
      productName: 'Loja Sul',
      providerLabel: 'Mensageria1',
    });
    expect(line).not.toContain('secret');
  });
  it('preserves a late commit after a disconnect and falls back to safe IDs', () => {
    const out = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const trace = new CreateTrace('client', { productId: 'product-id' });
    trace.product('12345678901234');
    trace.provider('provider-id', 'bad\nvalue');
    trace.emit('instance_committed', { clientDisconnected: true });
    trace.emit('qr_request_finished', { statusCode: 201 });
    const lines = out.mock.calls.map(([entry]) => String(entry));
    expect(parseConsoleEvent(lines[0])).toMatchObject({
      event: 'instance_committed',
      clientDisconnected: true,
    });
    expect(parseConsoleEvent(lines[1])).toMatchObject({
      productId: 'product-id',
      providerId: 'provider-id',
    });
    expect(lines.join('')).not.toMatch(/12345678901234|bad|value/);
  });
  it('tolerates a broken logging transport', () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {
      throw Error('logging unavailable');
    });
    expect(() =>
      new CreateTrace('recovery').emit('instance_recovery_failed', {}, 'error'),
    ).not.toThrow();
  });
});
