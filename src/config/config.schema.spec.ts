import { configSchema } from './config.schema';

const environment = {
  DATABASE_URL: 'postgresql://fixture.invalid/test',
  REDIS_URL: 'redis://fixture.invalid',
  ENCRYPTION_KEY: 'a'.repeat(64),
  JWT_SECRET: 'fixture-jwt-secret',
  ADMIN_SECRET: 'fixture-admin-secret',
};

describe('Send safety deadline configuration', () => {
  it('defaults to ten minutes and accepts an explicit Compose value', () => {
    expect(configSchema.parse(environment).SEND_PROVIDER_TIMEOUT_MS).toBe(
      600000,
    );
    expect(
      configSchema.parse({ ...environment, SEND_PROVIDER_TIMEOUT_MS: '300000' })
        .SEND_PROVIDER_TIMEOUT_MS,
    ).toBe(300000);
  });
  it.each([0, -1, 0.5, Infinity, 'invalid', 2147483648])(
    'rejects invalid safety deadline %s',
    (value) => {
      expect(
        configSchema.safeParse({
          ...environment,
          SEND_PROVIDER_TIMEOUT_MS: value,
        }).success,
      ).toBe(false);
    },
  );
});

describe('Media preparation configuration', () => {
  it('defaults to 50 decimal MB, two HTTP executions and no private-origin exceptions', () => {
    expect(configSchema.parse(environment)).toMatchObject({
      MEDIA_MAX_SIZE_MB: 50,
      MEDIA_MAX_CONCURRENT: 2,
      MEDIA_SOURCE_ALLOWED_HOSTS: '',
    });
    expect(configSchema.parse(environment).MEDIA_TMP_DIR).toBeUndefined();
  });
  it.each(['MEDIA_MAX_SIZE_MB', 'MEDIA_MAX_CONCURRENT'])(
    'rejects unsafe configuration for %s',
    (key) => {
      for (const value of [
        0,
        -1,
        1.5,
        Infinity,
        NaN,
        '',
        'invalid',
        Number.MAX_SAFE_INTEGER,
      ])
        expect(
          configSchema.safeParse({ ...environment, [key]: value }).success,
        ).toBe(false);
    },
  );
  it('accepts Compose strings and an absolute temporary path', () => {
    expect(
      configSchema.parse({
        ...environment,
        MEDIA_MAX_SIZE_MB: '25',
        MEDIA_MAX_CONCURRENT: '3',
        MEDIA_TMP_DIR: '/tmp/media',
        MEDIA_SOURCE_ALLOWED_HOSTS: 'https://files.fixture:8443',
      }),
    ).toMatchObject({ MEDIA_MAX_SIZE_MB: 25, MEDIA_MAX_CONCURRENT: 3 });
    expect(
      configSchema.safeParse({ ...environment, MEDIA_TMP_DIR: '../relative' })
        .success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        ...environment,
        MEDIA_SOURCE_ALLOWED_HOSTS: '*',
      }).success,
    ).toBe(false);
  });
});

describe('Media timeout configuration', () => {
  it('adds independent finite defaults without changing legacy or QR limits', () => {
    expect(configSchema.parse(environment)).toMatchObject({
      MEDIA_REQUEST_TIMEOUT_MS: 900000,
      MEDIA_PROVIDER_TIMEOUT_MS: 600000,
      MEDIA_DOWNLOAD_TIMEOUT_MS: 240000,
      PROXY_TIMEOUT_MS: 15000,
      QR_REQUEST_TIMEOUT_MS: 60000,
      QR_PROVIDER_TIMEOUT_MS: 50000,
    });
  });

  describe.each([
    'MEDIA_REQUEST_TIMEOUT_MS',
    'MEDIA_PROVIDER_TIMEOUT_MS',
    'MEDIA_DOWNLOAD_TIMEOUT_MS',
  ])('%s', (key) => {
    it.each([0, -1, Infinity, NaN, 1.5, 2147483648, '', 'invalid'])(
      'rejects an unsafe or unbounded value: %s',
      (value) => {
        expect(
          configSchema.safeParse({ ...environment, [key]: value }).success,
        ).toBe(false);
      },
    );
  });

  it('parses Compose strings and requires the full finish margin', () => {
    const values = {
      ...environment,
      MEDIA_REQUEST_TIMEOUT_MS: '330000',
      MEDIA_DOWNLOAD_TIMEOUT_MS: '60000',
      MEDIA_PROVIDER_TIMEOUT_MS: '240000',
    };
    expect(configSchema.parse(values)).toMatchObject({
      MEDIA_REQUEST_TIMEOUT_MS: 330000,
      MEDIA_DOWNLOAD_TIMEOUT_MS: 60000,
      MEDIA_PROVIDER_TIMEOUT_MS: 240000,
    });
    expect(
      configSchema.safeParse({ ...values, MEDIA_REQUEST_TIMEOUT_MS: 329999 })
        .success,
    ).toBe(false);
  });
});

describe('QR timeout configuration', () => {
  it('adds finite QR defaults without changing the legacy policy', () => {
    expect(configSchema.parse(environment)).toMatchObject({
      QR_REQUEST_TIMEOUT_MS: 60000,
      QR_PROVIDER_TIMEOUT_MS: 50000,
      QR_CREATE_RESUME_PRODUCT_IDS: '',
      QR_CREATE_OBSERVE_400_PRODUCT_IDS: '',
      QR_CREATE_RELEASE_400_PRODUCT_IDS: '',
      QR_CREATE_400_GENERATION: '',
      QR_CREATE_RESUME_WINDOW_MS: 30000,
      PROXY_TIMEOUT_MS: 15000,
      PROXY_MAX_RETRIES: 1,
    });
  });

  it.each([999, 120001, Infinity, 1500.5])(
    'rejects invalid create resume window %s',
    (windowMs) => {
      expect(
        configSchema.safeParse({
          ...environment,
          QR_CREATE_RESUME_WINDOW_MS: windowMs,
        }).success,
      ).toBe(false);
    },
  );

  it.each([0, -1, Infinity, NaN, 1.5])(
    'rejects provider timeout %s',
    (value) => {
      expect(
        configSchema.safeParse({
          ...environment,
          QR_PROVIDER_TIMEOUT_MS: value,
        }).success,
      ).toBe(false);
    },
  );

  it.each([0, -1, 1000, Infinity, NaN, 1.5, 2147483648])(
    'rejects request timeout %s',
    (value) => {
      expect(
        configSchema.safeParse({ ...environment, QR_REQUEST_TIMEOUT_MS: value })
          .success,
      ).toBe(false);
    },
  );

  it('requires the finish margin and accepts coordinated rollback values', () => {
    expect(
      configSchema.safeParse({
        ...environment,
        QR_REQUEST_TIMEOUT_MS: 15000,
        QR_PROVIDER_TIMEOUT_MS: 15000,
      }).success,
    ).toBe(false);
    expect(
      configSchema.parse({
        ...environment,
        QR_REQUEST_TIMEOUT_MS: '15000',
        QR_PROVIDER_TIMEOUT_MS: '14000',
      }),
    ).toMatchObject({
      QR_REQUEST_TIMEOUT_MS: 15000,
      QR_PROVIDER_TIMEOUT_MS: 14000,
    });
  });
});
