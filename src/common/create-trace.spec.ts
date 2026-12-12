import { Logger } from '@nestjs/common';
import { CreateTrace } from './create-trace';

describe('CreateTrace', () => {
  afterEach(() => jest.restoreAllMocks());
  it('links requests by a product-specific HMAC without emitting sensitive fields', () => {
    const out = jest
      .spyOn(Logger.prototype, 'log')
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
      trace.emit('qr_session_checked', data);
    }
    const lines = out.mock.calls.map(([msg]) => String(msg));
    expect(lines).toHaveLength(3);
    expect(lines.join('')).not.toMatch(
      /\n|forgery|12345678901234|sensitive-token|QRSECRET|apikey|JWTSECRET/,
    );
    const events = lines.map(
      (x) => JSON.parse(x) as { instanceRef: string; traceId: string },
    );
    expect(events[0].instanceRef).toMatch(/^[a-f0-9]{32}$/);
    expect(events[1].instanceRef).toEqual(events[0].instanceRef);
    expect(events[2].instanceRef).not.toEqual(events[0].instanceRef);
    expect(new Set(events.map((x) => x.traceId)).size).toBe(3);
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
