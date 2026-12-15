import { diagnoseHttp400, mismatchedType } from './create-http400';
import { readEvidence } from './create-outcome';

describe('Evolution create HTTP 400 evidence', () => {
  const message = 'alwaysOnline is not of a type(s) boolean';
  const body = (value: unknown) => ({
    status: 400,
    error: 'Bad Request',
    response: { message: value },
  });
  const request = { alwaysOnline: 'not-a-boolean' };

  it('requires an exact nested validator error and a matching outgoing type error', () => {
    const diagnostic = diagnoseHttp400(body([[message]]), request);
    expect(diagnostic).toEqual({
      reason: 'invalid_parameter',
      field: 'alwaysOnline',
      shape: 'validation',
      signature: 'evolution_237_schema_type',
    });
    for (const other of [
      null,
      {},
      { alwaysOnline: true },
      { alwaysOnline: false },
    ])
      expect(
        diagnoseHttp400(body([[message]]), other).signature,
      ).toBeUndefined();
    expect(mismatchedType('webhookEvents', { webhookEvents: [] })).toBe(false);
    expect(mismatchedType('webhookEvents', { webhookEvents: 'oops' })).toBe(
      true,
    );
    expect(mismatchedType('constructor', {})).toBe(false);
  });
  it.each([
    body([message]),
    body([[message + ' ']]),
    body([[message, 'other']]),
    body([['secret is not of a type(s) boolean']]),
    body([[message], ['another']]),
    body(['Invalid proxy']),
    body(['number is required']),
    body(['Invalid integration']),
    { ...body([[message]]), id: 'conflicting' },
    { ...body([[message]]), status: 403 },
    {
      ...body([[message]]),
      response: { message: [[message]], instance: { id: 'present' } },
    },
    { message: [[message]] },
    { status: 400 },
    null,
    '',
  ])(
    'never proves a rejection from a different or ambiguous payload %#',
    (data) => {
      expect(diagnoseHttp400(data, request).signature).toBeUndefined();
    },
  );
  it('bounds the persisted fields even for a private or malformed error', () => {
    const name = 'private-session-name';
    expect(
      diagnoseHttp400(
        body(['This name "' + name + '" is already in use.']),
        request,
      ),
    ).toEqual({
      reason: 'name_conflict',
      shape: 'native',
      field: 'instanceName',
    });
    expect(diagnoseHttp400(body([name]), request)).toEqual({
      reason: 'unknown',
      shape: 'native',
    });
    expect(diagnoseHttp400(body(['Invalid proxy']), request).reason).toBe(
      'configuration_rejected',
    );
    expect(diagnoseHttp400(body(['Invalid integration']), request).reason).toBe(
      'invalid_integration',
    );
    expect(diagnoseHttp400(body([['private-token']]), request)).toEqual({
      shape: 'validation',
      reason: 'validation_error',
    });
    expect(
      diagnoseHttp400(
        {
          get response() {
            throw new Error('fixture');
          },
        },
        request,
      ),
    ).toEqual({ shape: 'other', reason: 'unknown' });
  });
  it('keeps the v1 journal readable if the isolated block is corrupt or from another version', () => {
    const legacy = {
      version: 1,
      verifyHttp500: { target: '0'.repeat(64), allocationRevision: 2 },
      recovery: {
        code: 'remote_absent_outcome_unknown',
        observedAt: new Date().toISOString(),
        absences: 4,
      },
    };
    for (const http400 of [
      null,
      { version: 2 },
      { version: 1, field: 'private-token' },
      { signature: 'fake' },
    ]) {
      const parsed = readEvidence({ ...legacy, http400 });
      expect(parsed).toMatchObject(legacy);
      expect(parsed.http400).toBeUndefined();
    }
  });
});
