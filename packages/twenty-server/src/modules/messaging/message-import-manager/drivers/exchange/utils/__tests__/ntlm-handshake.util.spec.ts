import {
  buildNtlmType1Message,
  buildNtlmType3Message,
  computeLmChallengeResponse,
  computeNtChallengeResponse,
  computeNtowf1,
  computeNtowf2,
  decodeNtlmChallenge,
  encodeNtlmHeader,
  parseNtlmType2Message,
  splitNtlmIdentity,
} from '../ntlm-handshake.util';
import {
  NTLM_MESSAGE_TYPE_1,
  NTLM_MESSAGE_TYPE_3,
  NTLM_NEGOTIATE_NTLM,
  NTLM_NEGOTIATE_UNICODE,
  NTLM_SIGNATURE,
} from '../../constants/exchange-ews.constants';

// Reference values generated with impacket (independent NTLM implementation)
// for the example identity used by MS-NLMP 4.2.2.1, fixed challenges and timestamp 0.
const PASSWORD = 'Password';
const USERNAME = 'User';
const DOMAIN = 'Domain';
const SERVER_CHALLENGE = Buffer.from('0123456789abcdef', 'hex');
const CLIENT_CHALLENGE = Buffer.from('ffffffffc0014e60', 'hex');
const TARGET_INFO = Buffer.from(
  '01000c00530065007200760065007200' +
    '02000c0044006f006d00610069006e00' +
    '030024005300650072007600650072002e0074006500730074002e0064006f006d00610069006e00' +
    '0400160074006500730074002e0064006f006d00610069006e00' +
    '00000000',
  'hex',
);
const NTOWF1 = 'a4f49c406510bdcab6824ee7c30fd852';
const NTOWF2 = '0c868a403bfd7a93a3001ef22ef02e3f';
const NT_PROOF = '0e49d11458b7d03a34734599194fe726';
const LM_RESPONSE_PREFIX = 'c048b1ff96ecde5fd0c11c9f8787980d';

describe('ntlm password hashes', () => {
  it('hashes the password with MD4 over UTF-16LE', () => {
    expect(computeNtowf1(PASSWORD).toString('hex')).toBe(NTOWF1);
  });

  it('derives the user/domain key from the NT hash', () => {
    expect(
      computeNtowf2({
        username: USERNAME,
        password: PASSWORD,
        domain: DOMAIN,
      }).toString('hex'),
    ).toBe(NTOWF2);
  });

  it('uppercases the username before deriving the key', () => {
    expect(
      computeNtowf2({
        username: 'user',
        password: PASSWORD,
        domain: DOMAIN,
      }).toString('hex'),
    ).toBe(NTOWF2);
  });
});

describe('computeNtChallengeResponse', () => {
  const build = () =>
    computeNtChallengeResponse({
      username: USERNAME,
      password: PASSWORD,
      domain: DOMAIN,
      serverChallenge: SERVER_CHALLENGE,
      targetInfo: TARGET_INFO,
      clientChallenge: CLIENT_CHALLENGE,
    });

  it('matches the reference NTProofStr', () => {
    expect(build().subarray(0, 16).toString('hex')).toBe(NT_PROOF);
  });

  it('appends the 28-byte blob header plus server target info', () => {
    expect(build().length).toBe(16 + 28 + TARGET_INFO.length + 4);
  });

  it('is deterministic when the client challenge is fixed', () => {
    expect(build().toString('hex')).toBe(build().toString('hex'));
  });
});

describe('computeLmChallengeResponse', () => {
  it('matches the reference LMv2 response', () => {
    const lm = computeLmChallengeResponse({
      username: USERNAME,
      password: PASSWORD,
      domain: DOMAIN,
      serverChallenge: SERVER_CHALLENGE,
      clientChallenge: CLIENT_CHALLENGE,
    });

    expect(lm.length).toBe(24);
    expect(lm.subarray(0, 16).toString('hex')).toBe(LM_RESPONSE_PREFIX);
    expect(lm.subarray(16).toString('hex')).toBe(
      CLIENT_CHALLENGE.toString('hex'),
    );
  });
});

const buildType2Buffer = ({
  targetName = 'EX01',
  targetInfo = TARGET_INFO,
  serverChallenge = SERVER_CHALLENGE,
  flags = 0xe208_0205,
}: {
  targetName?: string;
  targetInfo?: Buffer;
  serverChallenge?: Buffer;
  flags?: number;
} = {}): Buffer => {
  const name = Buffer.from(targetName, 'utf16le');
  const header = Buffer.alloc(48);

  header.write(NTLM_SIGNATURE, 0, 'latin1');
  header.writeUInt32LE(2, 8);
  header.writeUInt16LE(name.length, 12);
  header.writeUInt16LE(name.length, 14);
  header.writeUInt32LE(48, 16);
  header.writeUInt32LE(flags, 20);
  serverChallenge.copy(header, 24);
  header.writeUInt16LE(targetInfo.length, 40);
  header.writeUInt16LE(targetInfo.length, 42);
  header.writeUInt32LE(48 + name.length, 44);

  return Buffer.concat([header, name, targetInfo]);
};

describe('buildNtlmType1Message', () => {
  it('emits a 32 byte negotiate message with NTLM and Unicode flags', () => {
    const type1 = buildNtlmType1Message();

    expect(type1.length).toBe(32);
    expect(type1.subarray(0, 7).toString('latin1')).toBe('NTLMSSP');
    expect(type1.readUInt32LE(8)).toBe(NTLM_MESSAGE_TYPE_1);
    expect(type1.readUInt32LE(12) & NTLM_NEGOTIATE_NTLM).toBe(
      NTLM_NEGOTIATE_NTLM,
    );
    expect(type1.readUInt32LE(12) & NTLM_NEGOTIATE_UNICODE).toBe(
      NTLM_NEGOTIATE_UNICODE,
    );
  });
});

describe('parseNtlmType2Message', () => {
  it('reads the challenge, target name and target info', () => {
    const parsed = parseNtlmType2Message(buildType2Buffer());

    expect(parsed.serverChallenge.toString('hex')).toBe('0123456789abcdef');
    expect(parsed.targetName).toBe('EX01');
    expect(parsed.targetInfo).toEqual(TARGET_INFO);
    expect(parsed.negotiateFlags).toBe(0xe208_0205);
  });

  it('tolerates a challenge without target info', () => {
    const parsed = parseNtlmType2Message(
      buildType2Buffer({ targetInfo: Buffer.alloc(0) }),
    );

    expect(parsed.targetInfo).toEqual(Buffer.alloc(0));
  });

  it('rejects a buffer that is too short', () => {
    expect(() => parseNtlmType2Message(Buffer.alloc(47))).toThrow(
      /NTLM Type 2 message is too short/,
    );
  });

  it('rejects a buffer with a bad signature', () => {
    const corrupted = buildType2Buffer();

    corrupted.write('NTLMSXP', 0, 'latin1');

    expect(() => parseNtlmType2Message(corrupted)).toThrow(/signature/);
  });

  it('rejects a message that is not type 2', () => {
    const wrongType = buildType2Buffer();

    wrongType.writeUInt32LE(1, 8);

    expect(() => parseNtlmType2Message(wrongType)).toThrow(/type 1/);
  });
});

describe('buildNtlmType3Message', () => {
  const serverChallenge = {
    serverChallenge: SERVER_CHALLENGE,
    targetName: 'EX01',
    targetInfo: TARGET_INFO,
    negotiateFlags: 0xe208_0205,
  };

  it('points every security buffer at the payload and round-trips the identity', () => {
    const type3 = buildNtlmType3Message({
      credentials: { username: USERNAME, password: PASSWORD, domain: DOMAIN },
      serverChallenge,
      clientChallenge: CLIENT_CHALLENGE,
    });

    expect(type3.subarray(0, 7).toString('latin1')).toBe('NTLMSSP');
    expect(type3.readUInt32LE(8)).toBe(NTLM_MESSAGE_TYPE_3);

    const readField = (lengthOffset: number): string => {
      const length = type3.readUInt16LE(lengthOffset);
      const offset = type3.readUInt32LE(lengthOffset + 4);

      return type3.subarray(offset, offset + length).toString('utf16le');
    };

    expect(readField(28)).toBe(DOMAIN);
    expect(readField(36)).toBe(USERNAME);
    expect(type3.readUInt16LE(44)).toBe(0);
    expect(type3.length).toBeGreaterThan(64);
  });

  it('keeps the LM and NT responses at the advertised lengths', () => {
    const type3 = buildNtlmType3Message({
      credentials: { username: USERNAME, password: PASSWORD, domain: DOMAIN },
      serverChallenge,
      clientChallenge: CLIENT_CHALLENGE,
    });

    expect(type3.readUInt16LE(12)).toBe(24);
    expect(type3.readUInt16LE(20)).toBe(16 + 28 + TARGET_INFO.length + 4);
  });
});

describe('splitNtlmIdentity', () => {
  it('prefers an embedded DOMAIN\\user prefix', () => {
    expect(splitNtlmIdentity('CORP\\alice')).toEqual({
      domain: 'CORP',
      user: 'alice',
    });
  });

  it('falls back to the UPN suffix', () => {
    expect(splitNtlmIdentity('alice@corp.example')).toEqual({
      domain: 'corp.example',
      user: 'alice',
    });
  });

  it('uses the explicit domain when the handle has none', () => {
    expect(splitNtlmIdentity('alice', 'CORP')).toEqual({
      domain: 'CORP',
      user: 'alice',
    });
  });

  it('leaves the domain empty for a bare handle', () => {
    expect(splitNtlmIdentity('alice')).toEqual({ domain: '', user: 'alice' });
  });
});

describe('NTLM header encoding', () => {
  it('encodes a message as an NTLM challenge header', () => {
    const message = buildNtlmType1Message();

    expect(encodeNtlmHeader(message)).toBe(
      `NTLM ${message.toString('base64')}`,
    );
  });

  it('decodes a challenge header back into bytes', () => {
    const message = buildNtlmType1Message();

    expect(decodeNtlmChallenge(encodeNtlmHeader(message))).toEqual(message);
  });

  it('rejects a header without a base64 payload', () => {
    expect(() => decodeNtlmChallenge('NTLM')).toThrow();
    expect(() => decodeNtlmChallenge('NTLM   ')).toThrow();
  });
});
