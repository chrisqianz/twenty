export const EXCHANGE_EWS_PATH = '/EWS/Exchange.asmx';

// Exchange 2016 speaks the Exchange2013 schema family; SP1 is the lowest
// version that accepts the ItemShape/IndexedPageView features we rely on.
export const EXCHANGE_REQUEST_SERVER_VERSION = 'Exchange2016';

export const EXCHANGE_HTTP_TIMEOUT_MS = 30_000;

export const EXCHANGE_MAX_ITEMS_PER_PAGE = 200;

export const NTLM_SIGNATURE = 'NTLMSSP\0';

export const NTLM_MESSAGE_TYPE_1 = 1;
export const NTLM_MESSAGE_TYPE_2 = 2;
export const NTLM_MESSAGE_TYPE_3 = 3;

export const NTLM_TYPE1_MIN_LENGTH = 32;
export const NTLM_TYPE2_MIN_LENGTH = 48;
// Fixed header size of the Type 3 message: payload starts right after it.
export const NTLM_TYPE3_HEADER_LENGTH = 64;

// Negotiate flag values follow MS-NLMP 2.2.2.5 as encoded by impacket
// (impacket/ntlm.py) — these are the bits IIS actually inspects.
export const NTLM_NEGOTIATE_UNICODE = 0x0000_0001;
export const NTLM_REQUEST_TARGET = 0x0000_0004;
export const NTLM_NEGOTIATE_SIGN = 0x0000_0010;
export const NTLM_NEGOTIATE_SEAL = 0x0000_0020;
export const NTLM_NEGOTIATE_NTLM = 0x0000_0200;
export const NTLM_NEGOTIATE_ALWAYS_SIGN = 0x0000_8000;
export const NTLM_NEGOTIATE_NTLM2_KEY = 0x0008_0000;
export const NTLM_NEGOTIATE_TARGET_INFO = 0x0080_0000;
export const NTLM_NEGOTIATE_128 = 0x2000_0000;
export const NTLM_NEGOTIATE_56 = 0x8000_0000;

// NTLM2_KEY + TARGET_INFO are what make the server send us the target info the
// NTLMv2 proof is computed over; without them some Exchange servers fall back
// to NTLMv1, which is disabled by default on modern Exchange. VERSION is
// deliberately absent: it obliges us to append an 8-byte os_version block.
export const NTLM_DEFAULT_NEGOTIATE_FLAGS =
  (NTLM_NEGOTIATE_UNICODE |
    NTLM_REQUEST_TARGET |
    NTLM_NEGOTIATE_SIGN |
    NTLM_NEGOTIATE_SEAL |
    NTLM_NEGOTIATE_NTLM |
    NTLM_NEGOTIATE_ALWAYS_SIGN |
    NTLM_NEGOTIATE_NTLM2_KEY |
    NTLM_NEGOTIATE_TARGET_INFO |
    NTLM_NEGOTIATE_128 |
    NTLM_NEGOTIATE_56) >>>
  0;

// Flags the server picked in Type 2 and expects to see echoed in Type 3.
export const NTLM_SERVER_CONTROLLED_FLAGS =
  (NTLM_NEGOTIATE_UNICODE |
    NTLM_REQUEST_TARGET |
    NTLM_NEGOTIATE_SIGN |
    NTLM_NEGOTIATE_NTLM |
    NTLM_NEGOTIATE_ALWAYS_SIGN |
    NTLM_NEGOTIATE_NTLM2_KEY |
    NTLM_NEGOTIATE_TARGET_INFO |
    NTLM_NEGOTIATE_128 |
    NTLM_NEGOTIATE_56) >>>
  0;

export const EWS_SUCCESS_RESPONSE_CODES = ['Success', 'NoError'];

export const EWS_DEFAULT_ITEM_SHAPE_BASE_PROPERTY_SET = 'Default';
