import { isDefined } from 'twenty-shared/utils';

import {
  buildMailServerCertificateOptions,
  type MailServerCertificateOptions,
} from 'src/engine/core-modules/imap-smtp-caldav-connection/utils/build-mail-server-certificate-options.util';
import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from 'src/modules/messaging/message-import-manager/drivers/exceptions/message-import-driver.exception';

import { buildEwsSoapRequest } from '../utils/ews-soap-envelope.util';

import {
  EXCHANGE_EWS_PATH,
  EXCHANGE_HTTP_TIMEOUT_MS,
} from '../constants/exchange-ews.constants';
import {
  buildNtlmType1Message,
  buildNtlmType3Message,
  decodeNtlmChallenge,
  encodeNtlmHeader,
  parseNtlmType2Message,
} from '../utils/ntlm-handshake.util';

import { Agent as HttpsAgent, request } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

export type ExchangeCredentials = {
  host: string;
  port: number;
  username: string;
  password: string;
};

export type EwsHttpResponse = {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
};

// Exchange 2016 EWS is NTLM-only on the reference deployment and fetch/undici
// has no NTLM, so the handshake goes over node:https.
const MAX_NTLM_ROUNDS = 4;

const isCertificateError = (error: Error): boolean =>
  'code' in error &&
  String((error as NodeJS.ErrnoException).code ?? '').startsWith('ERR_TLS_')
    ? true
    : /certificate|self[- ]signed|self signed/i.test(error.message);

const buildExceptionFromResponse = ({
  response,
  operation,
}: {
  response: EwsHttpResponse;
  operation: string;
}): MessageImportDriverException => {
  const { statusCode, body } = response;
  const summary = body.slice(0, 300).replace(/\s+/g, ' ');

  if (statusCode === 401 || statusCode === 403) {
    return new MessageImportDriverException(
      `EWS ${operation}: authentication rejected (${statusCode})`,
      MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
    );
  }

  if (statusCode === 404) {
    return new MessageImportDriverException(
      `EWS ${operation}: endpoint not found (${statusCode})`,
      MessageImportDriverExceptionCode.NOT_FOUND,
    );
  }

  if (statusCode >= 500) {
    return new MessageImportDriverException(
      `EWS ${operation}: server error ${statusCode}: ${summary}`,
      MessageImportDriverExceptionCode.TEMPORARY_ERROR,
    );
  }

  return new MessageImportDriverException(
    `EWS ${operation}: unexpected status ${statusCode}: ${summary}`,
    MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
  );
};

const requestOnce = ({
  connectHost,
  certOptions,
  port,
  agent,
  soapRequest,
  authorization,
}: {
  connectHost: string;
  certOptions: MailServerCertificateOptions;
  port: number;
  agent: HttpsAgent;
  soapRequest: string;
  authorization: string | undefined;
}): Promise<EwsHttpResponse> =>
  new Promise((resolve, reject) => {
    const payload = Buffer.from(soapRequest, 'utf-8');
    const req = request({
      host: connectHost,
      port,
      path: EXCHANGE_EWS_PATH,
      method: 'POST',
      agent,
      timeout: EXCHANGE_HTTP_TIMEOUT_MS,
      ...certOptions,
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        'Content-Length': payload.length,
        Accept: 'text/xml',
        ...(isDefined(authorization) ? { Authorization: authorization } : {}),
      },
    });

    req.on('timeout', () => {
      req.destroy(
        new MessageImportDriverException(
          'EWS request timed out',
          MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
        ),
      );
    });

    req.on('error', (error: Error) => {
      reject(
        new MessageImportDriverException(
          `EWS request failed: ${error.message}`,
          isCertificateError(error)
            ? MessageImportDriverExceptionCode.SERVER_CERTIFICATE_INVALID
            : MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
          { cause: error },
        ),
      );
    });

    req.on('response', (response) => {
      const chunks: Buffer[] = [];

      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({
          statusCode: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf-8'),
        }),
      );
      response.on('error', (error: Error) => reject(error));
    });

    req.write(payload);
    req.end();
  });

// NTLM binds to the TCP connection, so one keep-alive agent (one pooled socket)
// carries every round of a single call.
export const requestEwsWithNtlm = async ({
  hostname,
  connectHost,
  port,
  credentials,
  soapBody,
  operation,
  allowSelfSignedCertificate,
}: {
  hostname: string;
  connectHost: string;
  port: number;
  credentials: ExchangeCredentials;
  soapBody: string;
  operation: string;
  allowSelfSignedCertificate: boolean;
}): Promise<string> => {
  // callers pass the bare <m:Operation> body; wrapping here keeps the envelope
  // from ever being forgotten (an unwrapped body gets a bare HTTP 400)
  const soapRequest = buildEwsSoapRequest({ body: soapBody });
  const certOptions = buildMailServerCertificateOptions({
    host: hostname,
    isSelfSignedCertificateAllowed: allowSelfSignedCertificate,
  });
  const agent = new HttpsAgent({ keepAlive: true, ...certOptions });

  try {
    // curl --ntlm does the same: an unauthenticated request primes the
    // connection, Type1 gets the Type2 challenge, Type3 authenticates.
    // Starting at Type1 makes Exchange answer the Type3 with a bare 400.
    let authorization: string | undefined = undefined;

    for (let round = 0; round < MAX_NTLM_ROUNDS; round += 1) {
      const response = await requestOnce({
        connectHost,
        certOptions,
        port,
        agent,
        soapRequest,
        authorization,
      });

      if (response.statusCode === 200) {
        return response.body;
      }

      const challenge = response.headers['www-authenticate'];

      if (
        (response.statusCode !== 401 && response.statusCode !== 403) ||
        !isDefined(challenge) ||
        !challenge.toLowerCase().includes('ntlm')
      ) {
        throw buildExceptionFromResponse({ response, operation });
      }

      if (!challenge.toLowerCase().startsWith('ntlm ')) {
        authorization = encodeNtlmHeader(buildNtlmType1Message());
        continue;
      }

      const serverChallenge = parseNtlmType2Message(
        decodeNtlmChallenge(challenge),
      );

      authorization = encodeNtlmHeader(
        buildNtlmType3Message({
          credentials: {
            username: credentials.username,
            password: credentials.password,
          },
          serverChallenge,
        }),
      );
    }

    throw new MessageImportDriverException(
      `EWS ${operation}: NTLM handshake did not complete`,
      MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
    );
  } finally {
    agent.destroy();
  }
};
