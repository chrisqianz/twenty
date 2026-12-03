import { createHmac, randomBytes } from 'crypto';

import {
  NTLM_MESSAGE_TYPE_1,
  NTLM_MESSAGE_TYPE_2,
  NTLM_MESSAGE_TYPE_3,
  NTLM_NEGOTIATE_128,
  NTLM_NEGOTIATE_56,
  NTLM_NEGOTIATE_NTLM,
  NTLM_NEGOTIATE_NTLM2_KEY,
  NTLM_NEGOTIATE_TARGET_INFO,
  NTLM_NEGOTIATE_UNICODE,
  NTLM_SERVER_CONTROLLED_FLAGS,
  NTLM_SIGNATURE,
  NTLM_TYPE1_MIN_LENGTH,
  NTLM_TYPE2_MIN_LENGTH,
  NTLM_TYPE3_HEADER_LENGTH,
  NTLM_DEFAULT_NEGOTIATE_FLAGS,
} from '../constants/exchange-ews.constants';
// eslint-disable-next-line @typescript-eslint/no-var-requires
import md4lib from 'js-md4';

import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from '../../exceptions/message-import-driver.exception';

export type NtlmServerChallenge = {
  serverChallenge: Buffer;
  targetName: string;
  targetInfo: Buffer;
  negotiateFlags: number;
};

export type NtlmCredentials = {
  username: string;
  password: string;
  domain?: string;
  workstation?: string;
};

export type NtlmType3Options = {
  credentials: NtlmCredentials;
  serverChallenge: NtlmServerChallenge;
  clientChallenge?: Buffer;
  // Exposed for deterministic tests only — production always generates it.
  timestamp?: Buffer;
};

const toUtf16Le = (value: string): Buffer => Buffer.from(value, 'utf16le');

// Callable form of js-md4 would hit crypto.createHash('md4'), absent on OpenSSL 3.
const md4 = (input: Buffer): Buffer =>
  Buffer.from(md4lib.buffer(new Uint8Array(input)));

const hmacMd5 = (key: Buffer, data: Buffer): Buffer =>
  createHmac('md5', key).update(data).digest();

const readSecurityBuffer = (
  message: Buffer,
  offset: number,
): { length: number; bufferOffset: number } => ({
  length: message.readUInt16LE(offset),
  bufferOffset: message.readUInt32LE(offset + 4),
});

const readUtf16LeAt = (
  message: Buffer,
  { length, bufferOffset }: { length: number; bufferOffset: number },
): string =>
  length === 0
    ? ''
    : message
        .subarray(bufferOffset, Math.min(bufferOffset + length, message.length))
        .toString('utf16le');

const assertNtlmSignature = (message: Buffer, step: string): void => {
  if (message.subarray(0, 8).toString('latin1') !== NTLM_SIGNATURE) {
    throw new MessageImportDriverException(
      `Malformed NTLM ${step} message: bad signature`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }
};

// `DOMAIN\\user` and `user@domain` are both accepted by Exchange, and NTLM
// needs the two halves separately.
export const splitNtlmIdentity = (
  username: string,
  explicitDomain?: string,
): { domain: string; user: string } => {
  if (username.includes('\\')) {
    const [domain, ...rest] = username.split('\\');

    return { domain, user: rest.join('\\') };
  }

  if (username.includes('@')) {
    const [user, domain] = username.split('@');

    return { domain, user };
  }

  return { domain: explicitDomain ?? '', user: username };
};

export const buildNtlmType1Message = (): Buffer => {
  const type1 = Buffer.alloc(NTLM_TYPE1_MIN_LENGTH);

  type1.write(NTLM_SIGNATURE, 0, 'latin1');
  type1.writeUInt32LE(NTLM_MESSAGE_TYPE_1, 8);
  type1.writeUInt32LE(NTLM_DEFAULT_NEGOTIATE_FLAGS, 12);

  return type1;
};

export const parseNtlmType2Message = (type2: Buffer): NtlmServerChallenge => {
  if (type2.length < NTLM_TYPE2_MIN_LENGTH) {
    throw new MessageImportDriverException(
      'NTLM Type 2 message is too short',
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  assertNtlmSignature(type2, 'Type 2');

  const messageType = type2.readUInt32LE(8);

  if (messageType !== NTLM_MESSAGE_TYPE_2) {
    throw new MessageImportDriverException(
      `Unexpected NTLM message type ${messageType}`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  const targetName = readUtf16LeAt(type2, readSecurityBuffer(type2, 12));
  const negotiateFlags = type2.readUInt32LE(20);
  const serverChallenge = Buffer.from(type2.subarray(24, 32));
  const targetInfo = (() => {
    const { length, bufferOffset } = readSecurityBuffer(type2, 40);

    return length === 0
      ? Buffer.alloc(0)
      : Buffer.from(type2.subarray(bufferOffset, bufferOffset + length));
  })();

  return { serverChallenge, targetName, targetInfo, negotiateFlags };
};

export const computeNtowf1 = (password: string): Buffer =>
  md4(toUtf16Le(password));

export const computeNtowf2 = ({
  username,
  password,
  domain,
}: {
  username: string;
  password: string;
  domain: string;
}): Buffer =>
  // impacket-compat: HMAC-MD5(NTOWFv1, UTF16LE(UPPER(user) + domain))
  hmacMd5(
    computeNtowf1(password),
    toUtf16Le(`${username.toUpperCase()}${domain}`),
  );

// MS-NLMP 3.1.4.1.2: temp = respType/hiRespType + reserved + timestamp +
// clientChallenge + reserved + targetInfo + reserved.
export const buildNtlmV2Temp = ({
  clientChallenge,
  targetInfo,
  timestamp = Buffer.alloc(8),
}: {
  clientChallenge: Buffer;
  targetInfo: Buffer;
  timestamp?: Buffer;
}): Buffer =>
  Buffer.concat([
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    timestamp,
    clientChallenge,
    Buffer.alloc(4),
    targetInfo,
    Buffer.alloc(4),
  ]);

export const computeNtChallengeResponse = ({
  username,
  password,
  domain,
  serverChallenge,
  targetInfo,
  clientChallenge,
  timestamp,
}: {
  username: string;
  password: string;
  domain: string;
  serverChallenge: Buffer;
  targetInfo: Buffer;
  clientChallenge: Buffer;
  timestamp?: Buffer;
}): Buffer => {
  const ntowf2 = computeNtowf2({ username, password, domain });
  const temp = buildNtlmV2Temp({ clientChallenge, targetInfo, timestamp });
  const ntProofStr = hmacMd5(ntowf2, Buffer.concat([serverChallenge, temp]));

  return Buffer.concat([ntProofStr, temp]);
};

// LMv2 response, still required by the Type 3 layout even though LM is dead.
export const computeLmChallengeResponse = ({
  username,
  password,
  domain,
  serverChallenge,
  clientChallenge,
}: {
  username: string;
  password: string;
  domain: string;
  serverChallenge: Buffer;
  clientChallenge: Buffer;
}): Buffer => {
  const ntowf2 = computeNtowf2({ username, password, domain });
  const response = hmacMd5(
    ntowf2,
    Buffer.concat([serverChallenge, clientChallenge]),
  );

  return Buffer.concat([response, clientChallenge]);
};

const writeSecurityBuffer = (
  message: Buffer,
  fieldOffset: number,
  payload: Buffer,
  payloadOffset: number,
): void => {
  message.writeUInt16LE(payload.length, fieldOffset);
  message.writeUInt16LE(payload.length, fieldOffset + 2);
  message.writeUInt32LE(payloadOffset, fieldOffset + 4);
  payload.copy(message, payloadOffset);
};

export const buildNtlmType3Message = ({
  credentials,
  serverChallenge,
  clientChallenge = randomBytes(8),
  timestamp,
}: NtlmType3Options): Buffer => {
  const { domain: identityDomain, user } = splitNtlmIdentity(
    credentials.username,
    credentials.domain,
  );
  const domain = toUtf16Le(identityDomain);
  const userBuffer = toUtf16Le(user);
  const workstation = toUtf16Le(credentials.workstation ?? '');
  const lmResponse = computeLmChallengeResponse({
    username: user,
    password: credentials.password,
    domain: identityDomain,
    serverChallenge: serverChallenge.serverChallenge,
    clientChallenge,
  });
  const ntResponse = computeNtChallengeResponse({
    username: user,
    password: credentials.password,
    domain: identityDomain,
    serverChallenge: serverChallenge.serverChallenge,
    targetInfo: serverChallenge.targetInfo,
    clientChallenge,
    timestamp,
  });
  // No session key exchange: we advertise neither KEY_EXCH nor signing/seal
  // requirements, so the encrypted random session key stays empty.
  const sessionKey = Buffer.alloc(0);
  const negotiateFlags =
    ((serverChallenge.negotiateFlags & NTLM_SERVER_CONTROLLED_FLAGS) |
      NTLM_NEGOTIATE_UNICODE |
      NTLM_NEGOTIATE_NTLM |
      NTLM_NEGOTIATE_NTLM2_KEY |
      NTLM_NEGOTIATE_TARGET_INFO |
      NTLM_NEGOTIATE_128 |
      NTLM_NEGOTIATE_56) >>>
    0;

  const fields: [number, Buffer][] = [
    [12, lmResponse],
    [20, ntResponse],
    [28, domain],
    [36, userBuffer],
    [44, workstation],
    [52, sessionKey],
  ];
  const payloadLength = fields.reduce(
    (total, [, payload]) => total + payload.length,
    0,
  );
  const message = Buffer.alloc(NTLM_TYPE3_HEADER_LENGTH + payloadLength);

  message.write(NTLM_SIGNATURE, 0, 'latin1');
  message.writeUInt32LE(NTLM_MESSAGE_TYPE_3, 8);
  message.writeUInt32LE(negotiateFlags, 60);

  let payloadOffset = NTLM_TYPE3_HEADER_LENGTH;

  for (const [fieldOffset, payload] of fields) {
    writeSecurityBuffer(message, fieldOffset, payload, payloadOffset);
    payloadOffset += payload.length;
  }

  return message;
};

export const encodeNtlmHeader = (message: Buffer): string =>
  `NTLM ${message.toString('base64')}`;

export const decodeNtlmChallenge = (wwwAuthenticate: string): Buffer => {
  const encoded = wwwAuthenticate.replace(/^NTLM/i, '').trim();

  if (encoded.length === 0) {
    throw new MessageImportDriverException(
      'NTLM challenge is empty',
      MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
    );
  }

  return Buffer.from(encoded, 'base64');
};
