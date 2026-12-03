# Exchange 2016 Support — Implementation Plan

- Status: **draft — awaiting review**
- Date: 2026-12-02
- Design: `packages/twenty-server/docs/EXCHANGE_2016_SUPPORT.md` (approved)
- Scope: new `EXCHANGE` provider for messaging — email via EWS (GetItem / List / GetAttachment), with attachments. Contacts and calendar follow the same driver pattern but are out of scope for this plan (same pattern, separate milestone).
- Non-goals: do not modify the existing IMAP/SMTP `aiagents@cock.li` channel; do not migrate any data; no calendar/contact sync yet.

## Architecture

Provider enum addition: `EXCHANGE = 'exchange'` in `twenty-shared`. A new driver folder `drivers/exchange/` mirrors the `drivers/imap/` shape:

```text
drivers/exchange/
  messaging-exchange-driver.module.ts        — Nest providers/exports
  constants/exchange-ews.constants.ts          — endpoint path, response-code mappings
  providers/exchange-client.provider.ts        — NTLM handshake + SOAP POST + XML parse
  services/exchange-get-message-list.service.ts
  services/exchange-get-messages.service.ts
  services/exchange-fetch-message-attachment.service.ts
  services/exchange-message-parser.service.ts
  utils/ntlm-handshake.util.ts                  — pure byte-level functions (unit-testable)
  utils/ews-soap-envelope.util.ts               — envelope builder (pure)
  utils/parse-exchange-response.util.ts         — SOAP parse + entity map (pure)
  utils/__tests__/*.spec.ts                      — fixture-based unit tests
  services/*.dev.spec.ts                          — real-instance integration tests
```

**Auth flow (first-class, not assumed):** NTLM Type 1 (empty POST → read `WWW-Authenticate: NTLM <base64-challenge>`) → Type 2 (parse target name + domain; build Type 2 message with MD4(`password`) + HMAC-MD5(`nt_hash`, challenge)) → Type 3 (POST with `Authorization: NTLM <base64>` + SOAP body). Cert is self-signed on the reference instance → the client must accept a `tlsSkipVerify` option (default **false**; ops-owned config, never hard-coded).

**Evidence the handshake works (2026-12-02, curl `--ntlm`, same host):** empty POST → `401` + `WWW-Authenticate: NTLM TlRMTVNT...` (no Basic offered); post-handshake → `400/500` with SOAP fault `ErrorInvalidRequest` = **server-side SOAP body mismatch**, not an auth failure. Server: `Microsoft-IIS/10.0`, `X-OWA-Version: 15.1.2242.12` (Exchange 2016 era), `X-FEServer: PFSRVMBX02`. See design doc for full transcripts.

## File map (create / modify)

| File | Action |
| --- | --- |
| `packages/twenty-shared/src/types/ConnectedAccountProvider.ts` | modify — add `EXCHANGE = 'exchange'` |
| `packages/twenty-server/package.json` | modify — add deps: `fast-xml-parser@^5.11.1` (pin ^5.11.2), `js-md4@^0.3.1` |
| `drivers/exchange/**` | create — as above |
| `services/messaging-get-message-list.service.ts` | modify — add `EXCHANGE` case |
| `services/messaging-get-messages.service.ts` | modify — add `EXCHANGE` case |
| `services/messaging-remote-attachment.service.ts` | modify — inject `ExchangeFetchMessageAttachmentService`, add case |
| `messaging-import-manager.module.ts` | modify — import `MessagingExchangeDriverModule` |
| `messaging-remote-attachment.module.ts` | modify — import `MessagingExchangeDriverModule` |
| `message-folder-manager/messaging-folder-sync-manager.module.ts` | modify — import module |
| `message-outbound-manager/messaging-send-manager.module.ts` | modify — import module |
| `onboarding-recent-messages-import/onboarding-recent-messages-import.module.ts` | modify — import module |
| any exhaustive `switch (provider)` with `assertUnreachable`/default | modify — add `EXCHANGE` case or default throw |

**Test conventions (match IMAP):** unit tests → `utils/__tests__/*.spec.ts`; integration tests → `services/*.dev.spec.ts` (`test.skipIf(process.env.EXCHANGE_DEV !== '1')` pattern, mirroring `microsoft-get-messages.service.dev.spec.ts`).

## Tasks

### Task 0 — Research: verify EWS SOAP schema + provider wiring details

**Input:** design doc + live probe session (user-provided dev credentials are acceptable for read-only probes; never recorded in code or docs).

**Steps:**
1. Re-confirm exact SOAP schema (`Exchange2013` MSG: `GetItem` response envelope with `<Items>` / `<Item>` / `<ItemId>` / `<Subject>` / `<Body>` / `<Attachments>` / `<ContentType>` / `<MessageId>`) against Microsoft documentation; pick schema version (2006.03 vs 2013.01) for the 2016 instance — 2013.01 is the default for 2016; verify with the real instance's SOAP fault pattern (e.g., send `GetItem` with an invalid ID and capture the fault body shape).
2. Confirm endpoint path (`/EWS/Exchange.asmx`) and `/EWS/ExchangeService.asmx` if present — first probe proved `/EWS/Exchange.asmx` responds.
3. Confirm pagination params: `ItemShape=Default`, `MaxEntries` (server-side limit — typical 1000), `Offset`.
4. Confirm response XML shape → map to `ListMessageResponse` / `GetMessageResponse` types (mirror `microsoft-message.service.ts` / `gmail-message.service.ts` shapes).

**Done when:** SOAP schema + entity mapping recorded in `packages/twenty-server/docs/EXCHANGE_2016_SUPPORT.md` ("Implementation notes" section) and the plan's Task 2/3/4 sections can cite concrete XML paths.

**Commands:**
```bash
curl -k --ntlm -X POST -H "Content-Type: text/xml" \
  -d '<?xml version="1.0"?><soap:Envelope ...></soap:Envelope>' \
  https://mail.phoenixfilters.com/EWS/Exchange.asmx
```

### Task 1 — Enum + shared constants + build

**Files:** `packages/twenty-shared/src/types/ConnectedAccountProvider.ts`

**Steps:**
1. Add `EXCHANGE = 'exchange'` (between `IMAP_SMTP_CALDAV` and `OIDC` to mirror README ordering).
2. Grep exhaustive switches on `ConnectedAccountProvider` across server (known: the three services; other known files from grep — `messaging-message-outbound.service.ts`, `connected-account-refresh-tokens.service.ts`, `email-alias-manager.service.ts`, webhook subscription services) and add `EXCHANGE` case or make the default throw `PROVIDER_NOT_SUPPORTED` (do NOT silently swallow).
3. `npx nx build twenty-shared` — confirm clean build.
4. `git status` → list every modified switch file.

**Done when:** `npx tsc -p packages/twenty-shared/tsconfig.json --noEmit` (or `npx nx run twenty-shared:build`) exits 0.

### Task 2 — EWS client provider + NTLM handshake (unit-testable core)

**Files (new):**
- `drivers/exchange/constants/exchange-ews.constants.ts` — `EXCHANGE_SOAP_PATH = '/EWS/Exchange.asmx'`, response-code mapping table
- `drivers/exchange/utils/ntlm-handshake.util.ts` — pure functions: `parseNtlmChallenge(challengeBase64): { targetName, domain, flags, ntProofTarget }`; `buildType2Message(...): string` (NTLMv1: MD4(password) → HMAC-MD5(nt_hash, target_info); NTLMv2: HMAC-MD5(MD4(password), target_info || challenge)); `buildType3Message(...): string`
- `drivers/exchange/utils/ews-soap-envelope.util.ts` — `buildSoapEnvelope(action: string, body: string, schemaVersion: '2013.01' | '2006.03'): string`
- `drivers/exchange/utils/parse-exchange-response.util.ts` — `parseSoapMessage<T>(xml: string, tag: string): T` via fast-xml-parser (`preserveOrder: false`), throwing `MessageImportDriverException` on fault
- `drivers/exchange/providers/exchange-client.provider.ts` — `ExchangeHttpClient.post(body): Promise<Buffer>`; NTLM Type 1 → Type 2 → Type 3 (httpOnly, no persisted credentials); `tlsSkipVerify` option (default false)
- `drivers/exchange/utils/__tests__/ntlm-handshake.util.spec.ts`
- `drivers/exchange/utils/__tests__/ews-soap-envelope.util.spec.ts`
- `drivers/exchange/utils/__tests__/parse-exchange-response.util.spec.ts`

**Steps:**
1. Add deps to `packages/twenty-server/package.json`: `fast-xml-parser@^5.11.2`, `js-md4@^0.3.1`. Run `yarn install` at the repo root (workspace install).
2. Write unit tests first (red): parse NTLM Type 1 challenge fixture (known base64 from real instance — from Task 0 probe); build Type 2 → verify HMAC; envelope builder → verify XML declaration + Envelope/Body tags; parser on fixture 2006/2013 response. Run:
   ```bash
   npx jest packages/twenty-server/src/modules/messaging/message-import-manager/drivers/exchange/utils/__tests__ --config=packages/twenty-server/jest.config.mjs
   ```
3. Write `ntlm-handshake.util.ts` (parse + builders + hash helpers) and `ews-soap-envelope.util.ts`.
4. Write `exchange-client.provider.ts` — the Nest injectable wrapping the above; `post(soapBody: string): Promise<Buffer>` does Type 1 → Type 2 → Type 3 with an `{ timeout: 30000 }` and `tlsSkipVerify` option (default false). TLS self-signed is handled via `https.Agent({ rejectUnauthorized: false })` **only when `tlsSkipVerify: true` is passed in** (config, not hard-coded).
5. Integration-smoke (red/green): one manual `post()` call against the real instance with an empty SOAP body → expect `400` with SOAP fault containing `ErrorInvalidRequest` (same as curl probe).
6. Add `parse-exchange-response.util.ts`: parse envelope → `Items` / `GetItemResponse` → `Item(s)`; map to internal types.

**Done when:** unit tests green; provider compiles; manual smoke matches curl behavior.

### Task 3 — Exchange list service + wire

**Files (new):**
- `drivers/exchange/services/exchange-get-message-list.service.ts` — inject `ExchangeClientProvider`; `getMessageLists({ messageChannel, connectedAccount, messageFolders }): Promise<GetMessageListsResponse>` — one SOAP `FindItem` per folder (`$filter=IsRead eq false`, `$top=20`), decrypt + link to channel
- `drivers/exchange/utils/exchange-folder-resolver.util.ts` — map `MessageFolder.path` to folder ID via `SearchFolders` (if folder list is needed)

**Files (modify):**
- `messaging-get-message-list.service.ts` — add `case ConnectedAccountProvider.EXCHANGE: return this.exchangeGetMessageListService.getMessageLists({...})`
- `messaging-import-manager.module.ts` — import `MessagingExchangeDriverModule`; add `ExchangeGetMessageListService` injection
- `drivers/exchange/messaging-exchange-driver.module.ts` — providers + exports

**Steps:**
1. Unit test: SOAP `FindItem` response fixture → `GetMessageListsResponse` mapping (mirror `imap-get-message-list.service.ts` test shape — no spec exists yet for IMAP; this is the pre-existing gap).
2. Run: `npx jest packages/twenty-server/src/modules/messaging/message-import-manager/drivers/exchange/services --config=packages/twenty-server/jest.config.mjs`

**Done when:** unit tests green; `npx tsc -p packages/twenty-server/tsconfig.json --noEmit` clean for the new file.

### Task 4 — Exchange fetch-message service + parsing + wire

**Files (new):**
- `drivers/exchange/services/exchange-get-messages.service.ts` — inject `ExchangeClientProvider`; `getMessage(messageExternalId): Promise<Message>` (GetItem by id) for single-message import (mirror `imap-get-messages.service.ts`)
- `drivers/exchange/services/exchange-message-parser.service.ts` — pure: `parseExchangeMessage(soapItem): { messageId, subject, bodyText, bodyHtml, receivedAt, sender, recipient, isRead, attachments: [{id, filename, contentType, size}] }`
- `utils/__tests__/exchange-message-parser.spec.ts` — fixture-based

**Files (modify):**
- `messaging-get-messages.service.ts` — add `case ConnectedAccountProvider.EXCHANGE`
- `messaging-import-manager.module.ts` — export `ExchangeGetMessagesService`

**Done when:** unit tests green; `npx tsc -p packages/twenty-server/tsconfig.json --noEmit` clean.

### Task 5 — Exchange attachment service + wire

**Files (new):**
- `drivers/exchange/services/exchange-fetch-message-attachment.service.ts` — inject `ExchangeClientProvider`; `fetchMessageAttachment({ messageExternalId, attachmentId }): Promise<Readable | null>` (GetAttachment → base64 → Buffer → Readable)
- `utils/__tests__/exchange-fetch-message-attachment.spec.ts` — fixture-based unit test (shape-only + base64 decode)

**Files (modify):**
- `messaging-remote-attachment.service.ts` — `constructor` injects `ExchangeFetchMessageAttachmentService`; `fetchFromProvider` switch → case `EXCHANGE` returns `this.exchangeFetchMessageAttachmentService.fetchMessageAttachment(params)`; default still `assertUnreachable`
- `messaging-remote-attachment.module.ts` — import `MessagingExchangeDriverModule`

**Done when:** unit tests green; `npx tsc -p packages/twenty-server/tsconfig.json --noEmit` clean; existing attachment specs (e.g. imap mock) still pass via `npx jest packages/twenty-server/src/modules/messaging/message-import-manager/services/messaging-remote-attachment.service.spec.ts --config=packages/twenty-server/jest.config.mjs`.

### Task 6 — Exchange module registration + wiring in 5 importing modules

**Files (modify):**
- `messaging-import-manager.module.ts` — add `MessagingExchangeDriverModule` to imports
- `messaging-remote-attachment.module.ts` — same
- `message-folder-manager/messaging-folder-sync-manager.module.ts` — same
- `message-outbound-manager/messaging-send-manager.module.ts` — same
- `onboarding-recent-messages-import/onboarding-recent-messages-import.module.ts` — same

**Steps:**
1. `grep -rn "MessagingIMAPDriverModule" packages/twenty-server/src --include="*.ts"` → 5 importer modules + the driver's own module file; add the Exchange module to each.
2. `npx tsc -p packages/twenty-server/tsconfig.json --noEmit` — full-package typecheck (expect only the 1-2 pre-existing TS errors if any; no new ones from Exchange).
3. `npx jest packages/twenty-server/src/modules/messaging/message-import-manager --config=packages/twenty-server/jest.config.mjs` — full import-manager test suite.

**Done when:** typecheck green; full test suite green.

### Task 7 — Dev integration spec + real-instance smoke + verification

**Files (new):**
- `drivers/exchange/services/exchange-get-message-list.service.dev.spec.ts` — `test.skipIf(process.env.EXCHANGE_DEV !== '1')`
- `drivers/exchange/services/exchange-get-messages.service.dev.spec.ts`

**Steps:**
1. Write dev specs mirroring `microsoft-get-message-list.service.dev.spec.ts` — read-only: `getMessageLists({...})` and `getMessage(externalId)`; no writes, no mailbox modification.
2. Run: `EXCHANGE_DEV=1 npx jest <dev-spec-paths> --config=packages/twenty-server/jest.config.mjs` — expect list shape + single-message shape match the live server.
3. Full verification: `npx tsc -p packages/twenty-server/tsconfig.json --noEmit`; `npx jest packages/twenty-server/src/modules/messaging/message-import-manager/drivers/exchange --config=packages/twenty-server/jest.config.mjs`; then `npx nx typecheck twenty-server` (if the repo has it).
4. Update `packages/twenty-server/docs/EXCHANGE_2016_SUPPORT.md` status to **implemented**; append verification section with final smoke output.

**Done when:** all tests green; dev specs pass; doc updated.

## Risks & open questions (from design doc)

1. **Self-signed cert** — expected on the reference instance; `tlsSkipVerify` config option, never hard-coded.
2. **NTLM in production** — NTLM-only policy is ops-owned; password from OOP config, never logged.
3. **Schema version** — Task 0 must verify 2006.03 vs 2013.01 with the live instance.
4. **Pagination limit** — server-side `MaxEntries` (typically 500–1000); verify per Task 0 before relying on it for bulk lists.
5. **Pagination fields in response** — verify `ListMessageResponse` mapping against real response; do NOT trust microsoft/gmail shape blindly.

## Execution

Execute via subagent-driven-development or inline with checkpoints. Each task is independently committed. Recommend running `npx nx build twenty-shared` before any dependent package test.
