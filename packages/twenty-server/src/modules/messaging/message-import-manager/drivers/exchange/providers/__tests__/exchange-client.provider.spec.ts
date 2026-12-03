import { EventEmitter } from 'events';
import { Readable } from 'stream';

import { ConnectedAccountProvider } from 'twenty-shared/types';

import { ExchangeClientProvider } from '../exchange-client.provider';
import { MessageImportDriverExceptionCode } from 'src/modules/messaging/message-import-manager/drivers/exceptions/message-import-driver.exception';
import { NTLM_SIGNATURE } from 'src/modules/messaging/message-import-manager/drivers/exchange/constants/exchange-ews.constants';

import { request } from 'node:https';

jest.mock('node:https', () => ({
  Agent: jest.fn().mockImplementation(() => ({ destroy: jest.fn() })),
  request: jest.fn(),
}));

const requestMock = request as jest.MockedFunction<typeof request>;

const TYPE2_MESSAGE = (): Buffer => {
  const targetInfo = Buffer.alloc(0);
  const header = Buffer.alloc(48);

  header.write(NTLM_SIGNATURE, 0, 'latin1');
  header.writeUInt32LE(2, 8);
  header.writeUInt32LE(0xe208_0205, 20);
  Buffer.from('0123456789abcdef', 'hex').copy(header, 24);
  header.writeUInt16LE(targetInfo.length, 40);
  header.writeUInt16LE(targetInfo.length, 42);
  header.writeUInt32LE(48, 44);

  return header;
};

const buildResponse = ({
  statusCode,
  headers = {},
  body = '',
}: {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
}): Readable => {
  const response = new Readable({ read() {} }) as Readable & {
    statusCode: number;
    headers: Record<string, string>;
  };

  response.statusCode = statusCode;
  response.headers = headers;
  response.push(Buffer.from(body, 'utf-8'));
  response.push(null);

  return response;
};

type RecordedRequest = {
  options: Record<string, unknown>;
  headers: Record<string, unknown>;
  body: string;
};

const recordRequests = (): RecordedRequest[] => {
  const recorded: RecordedRequest[] = [];

  requestMock.mockImplementation((options: unknown) => {
    const { headers = {}, ...rest } = options as {
      headers?: Record<string, unknown>;
    };
    const req = new EventEmitter() as EventEmitter & {
      write: jest.Mock;
      end: jest.Mock;
      destroy: jest.Mock;
    };
    const entry: RecordedRequest = {
      options: rest,
      headers: headers as Record<string, unknown>,
      body: '',
    };

    recorded.push(entry);
    req.write = jest.fn((chunk: Buffer) => {
      entry.body += chunk.toString('utf-8');

      return true;
    });
    req.end = jest.fn(() => {
      const next = pending.shift();

      if (!isNextDefined(next)) {
        req.emit('error', new Error('no canned response'));

        return;
      }
      req.emit('response', next);
    });
    req.destroy = jest.fn();

    return req as never;
  });

  return recorded;
};

const pending: Readable[] = [];

const isNextDefined = (value: Readable | undefined): value is Readable =>
  value !== undefined;

const queueResponses = (...responses: Readable[]): void => {
  pending.push(...responses);
};

const baseAccount = {
  id: 'connected-account-1',
  handle: 'noreply@phoenixfilters.com',
  workspaceId: 'workspace-1',
  provider: ConnectedAccountProvider.EXCHANGE,
  connectionParameters: {
    IMAP: {
      host: 'mail.phoenixfilters.com',
      port: 443,
      username: 'PFENYURE\\noreply',
      password: 'encrypted-blob',
      connectionSecurity: 'ssl_tls',
    },
  },
};

const buildProvider = ({
  connectedAccount = baseAccount,
  validatedHost = '192.168.124.20',
  allowSelfSigned = false,
}: {
  connectedAccount?: unknown;
  validatedHost?: string;
  allowSelfSigned?: boolean;
} = {}) => {
  const connectedAccountRepository = {
    findOne: jest.fn().mockResolvedValue(connectedAccount),
  };
  const secureHttpClientService = {
    getValidatedHost: jest.fn().mockResolvedValue(validatedHost),
  };
  const twentyConfigService = {
    get: jest.fn().mockReturnValue(allowSelfSigned),
  };
  const connectedAccountTokenEncryptionService = {
    decryptProtocolPassword: jest.fn().mockReturnValue({
      host: 'mail.phoenixfilters.com',
      port: 443,
      username: 'PFENYURE\\noreply',
      password: 'plain-secret',
      connectionSecurity: 'ssl_tls',
    }),
  };

  const provider = new ExchangeClientProvider(
    secureHttpClientService as never,
    twentyConfigService as never,
    connectedAccountTokenEncryptionService as never,
    connectedAccountRepository as never,
  );

  return {
    provider,
    connectedAccountRepository,
    secureHttpClientService,
    twentyConfigService,
    connectedAccountTokenEncryptionService,
  };
};

const postArgs = {
  connectedAccountId: 'connected-account-1',
  soapBody: '<soap:Envelope/>',
  operation: 'FindItem',
};

describe('ExchangeClientProvider.post', () => {
  beforeEach(() => {
    requestMock.mockReset();
    pending.length = 0;
  });

  it('completes the NTLM challenge and returns the xml body', async () => {
    const recorded = recordRequests();
    const xml = '<soap:Envelope>ok</soap:Envelope>';

    queueResponses(
      // Exchange only hands out the Type2 challenge after it has seen Type1,
      // so the sequence starts with an unauthenticated probe
      buildResponse({
        statusCode: 401,
        headers: { 'www-authenticate': 'Negotiate, NTLM' },
      }),
      buildResponse({
        statusCode: 401,
        headers: {
          'www-authenticate': `NTLM ${TYPE2_MESSAGE().toString('base64')}`,
        },
      }),
      buildResponse({ statusCode: 200, body: xml }),
    );

    const { provider } = buildProvider();
    const result = await provider.post(postArgs);

    expect(result).toBe(xml);
    expect(recorded).toHaveLength(3);
    expect(recorded[0].headers.Authorization).toBeUndefined();
    expect(String(recorded[1].headers.Authorization)).toMatch(/^NTLM /);
    expect(String(recorded[2].headers.Authorization)).toMatch(/^NTLM /);
    expect(recorded[2].headers.Authorization).not.toBe(
      recorded[1].headers.Authorization,
    );
    expect(recorded[2].body).toContain('<soap:Envelope/>');
  });

  it('wraps the operation body in a SOAP envelope', async () => {
    const recorded = recordRequests();

    queueResponses(
      buildResponse({
        statusCode: 401,
        headers: {
          'www-authenticate': `NTLM ${TYPE2_MESSAGE().toString('base64')}`,
        },
      }),
      buildResponse({ statusCode: 200, body: '<x/>' }),
    );

    const { provider } = buildProvider();

    await provider.post(postArgs);

    const last = recorded[recorded.length - 1];

    expect(last.body).toContain('<soap:Envelope');
    expect(last.body).toContain('<soap:Body>');
    expect(last.body).toContain('<soap:Envelope/>');
  });

  it('posts to the EWS endpoint of the SSRF-pinned host', async () => {
    const recorded = recordRequests();

    queueResponses(
      buildResponse({
        statusCode: 401,
        headers: {
          'www-authenticate': `NTLM ${TYPE2_MESSAGE().toString('base64')}`,
        },
      }),
      buildResponse({ statusCode: 200, body: '<x/>' }),
    );

    const { provider, secureHttpClientService } = buildProvider({
      validatedHost: '10.0.0.9',
    });

    await provider.post(postArgs);

    expect(secureHttpClientService.getValidatedHost).toHaveBeenCalledWith(
      'mail.phoenixfilters.com',
    );
    expect(recorded[0].options.host).toBe('10.0.0.9');
    expect(recorded[0].options.path).toBe('/EWS/Exchange.asmx');
    expect(recorded[0].options.method).toBe('POST');
    expect(recorded[0].headers['Content-Type']).toBe('text/xml; charset=utf-8');
  });

  it('trusts the certificate only when self-signed servers are allowed', async () => {
    recordRequests();

    queueResponses(
      buildResponse({
        statusCode: 401,
        headers: {
          'www-authenticate': `NTLM ${TYPE2_MESSAGE().toString('base64')}`,
        },
      }),
      buildResponse({ statusCode: 200, body: '<x/>' }),
    );

    const { provider, twentyConfigService } = buildProvider({
      allowSelfSigned: true,
    });

    await provider.post(postArgs);

    expect(twentyConfigService.get).toHaveBeenCalledWith(
      'IMAP_SMTP_ALLOW_SELF_SIGNED',
    );
  });

  it('rejects when the account is missing', async () => {
    recordRequests();

    const { provider } = buildProvider({ connectedAccount: null });

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.NOT_FOUND,
      }),
    );
  });

  it('rejects a non Exchange account before any network call', async () => {
    const recorded = recordRequests();

    const { provider } = buildProvider({
      connectedAccount: {
        ...baseAccount,
        provider: ConnectedAccountProvider.GOOGLE,
      },
    });

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.PROVIDER_NOT_SUPPORTED,
      }),
    );
    expect(recorded).toHaveLength(0);
  });

  it('rejects when the EWS credentials are absent', async () => {
    recordRequests();

    const { provider } = buildProvider({
      connectedAccount: { ...baseAccount, connectionParameters: {} },
    });

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
      }),
    );
  });

  it('fails with insufficient permissions on 401 without a NTLM challenge', async () => {
    recordRequests();

    queueResponses(buildResponse({ statusCode: 401, body: 'denied' }));

    const { provider } = buildProvider();

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
      }),
    );
  });

  it('fails with a retryable error on a server error', async () => {
    recordRequests();

    queueResponses(buildResponse({ statusCode: 503, body: 'unavailable' }));

    const { provider } = buildProvider();

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.TEMPORARY_ERROR,
      }),
    );
  });

  it('fails with not found when EWS is not exposed', async () => {
    recordRequests();

    queueResponses(buildResponse({ statusCode: 404, body: 'no handler' }));

    const { provider } = buildProvider();

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.NOT_FOUND,
      }),
    );
  });

  it('maps a transport failure to a network error', async () => {
    requestMock.mockImplementation(() => {
      const req = new EventEmitter() as EventEmitter & {
        write: jest.Mock;
        end: jest.Mock;
        destroy: jest.Mock;
      };

      req.write = jest.fn();
      req.end = jest.fn(() => {
        req.emit(
          'error',
          Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
        );
      });
      req.destroy = jest.fn();

      return req as never;
    });

    const { provider } = buildProvider();

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
      }),
    );
  });

  it('maps a certificate failure to an explicit code', async () => {
    requestMock.mockImplementation(() => {
      const req = new EventEmitter() as EventEmitter & {
        write: jest.Mock;
        end: jest.Mock;
        destroy: jest.Mock;
      };

      req.write = jest.fn();
      req.end = jest.fn(() => {
        req.emit(
          'error',
          Object.assign(
            new Error('self-signed certificate in certificate chain'),
            { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
          ),
        );
      });
      req.destroy = jest.fn();

      return req as never;
    });

    const { provider } = buildProvider();

    await expect(provider.post(postArgs)).rejects.toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.SERVER_CERTIFICATE_INVALID,
      }),
    );
  });
});
