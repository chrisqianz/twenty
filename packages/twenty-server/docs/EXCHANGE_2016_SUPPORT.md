# Exchange 2016 Support — Messaging via EWS

- Status: **design — approved, not yet implemented**
- Date: 2026-12-02
- Scope: new Exchange 2016 (on-prem) support for the messaging module — email via EWS, with attachments. Calendar and contacts follow the same pattern but are out of scope for this doc.

## Background

The existing messaging stack supports Google Workspace (Graph), Microsoft (Graph), IMAP/SMTP, and the EMAIL_GROUP provider. None of them can talk to an on-premises Exchange 2016 server, which does not expose the Graph connector. The target is a new first-class `EXCHANGE` provider that talks to Exchange via Exchange Web Services (EWS) and reuses the existing messaging import-manager orchestration.

Verified 2026-12-02 against the operator's on-prem instance:

- Auth offered by the server: **NTLM + Negotiate only — Basic is never offered**.
- Server fingerprint: `Microsoft-IIS/10.0`, `X-OWA-Version: 15.1.2242.12` (Exchange 2016 era).
- The endpoint is reachable at `/EWS/Exchange.asmx` and responds to SOAP requests (the response is a SOAP fault with `ErrorInvalidRequest` until the request body is validated — that is expected, not an auth failure).
- See "Verification evidence" for the one probe performed.

## Scope

In scope:

- Add `packages/twenty-server/src/modules/messaging/message-import-manager/drivers/exchange/` alongside the imap and microsoft drivers
- Register `EXCHANGE` in `ConnectedAccountProvider` (`packages/twenty-shared/src/types/ConnectedAccountProvider.ts`) — backend first
- Implement EWS client: NTLM handshake + SOAP envelope + response parsing
- Implement email list + single-message fetch + attachment download
- Wire into the messaging import-manager switch (`messaging-get-message-list.service.ts`) with the same orchestration as imap/microsoft

Out of scope (not this work):

- Calendar provider — same EWS pattern, but implemented as a separate subsystem; the email driver lands first
- A dedicated contacts sync — Twenty has no contacts-sync concept; contacts continue to be created via email auto-creation (`contactAutoCreationPolicy`)
- Any change to the existing IMAP/SMTP, Graph, or calendar channels
- Graph/MAPI variants, SMB offline-address-book automation, delegated mailbox sync

## Architecture

```
drivers/exchange/
  exchange-client.service.ts      # EWS SOAP client (NTLM + XML parse)
  exchange-get-message-list.service.ts   # list driver
  exchange-get-messages.service.ts       # single-message driver (+ attachment fetch)
  exchange-sync.service.ts        # per-channel sync loop
```

- Reuse the existing import-manager: drivers are runner-level classes behind the same `messageImportManager`; the messaging cron (`2-59/5 * * * *` per channel) and `messagingQueue` (concurrency: 1, so channels of the same instance serialize) stay unchanged.
- Credentials: stored on `connectedAccount` exactly like IMAP (password encrypted at rest, `enc:v2:`), decrypted per protocol via the token-encryption service before use. No new credential concept.
- Writers into core entities (`message`, `messageThread`, `messageChannelMessageAssociation`, `messageAttachment`) reuse the IMAP/microsoft shapes unchanged — the Exchange driver is a source of mail, not a new model.

## Auth — NTLM (not Basic)

Exchange 2016 only offers Negotiate/NTLM. The server never advertises Basic (it offers neither `Authorization: Basic` nor a Basic challenge).

- TCP 3-message handshake, implemented in-process with native `fetch`:
  - Type 1: POST empty body + `Authorization: Negotiate` → 401 with `WWW-Authenticate: NTLM <challenge>` + `Negotiate`
  - Type 2: compute NTLMv2 response (challenge → HMAC, `js-md4` for the LM hash + Node `crypto` HMAC — **exact primitives to be validated against Microsoft's NTLM/NTLMv2 spec**, no third-party NTLM library) → POST with `Authorization: Negotiate <Type 2>`
  - Response 200 (or 400/500 from EWS itself, never 401) means auth passed
- Self-signed/internal cert: align with the existing IMAP/SMTP handling (`IMAP_SMTP_ALLOW_SELF_SIGNED` / TLS acceptance config pattern). Verify at implementation; do not hard-disable verification in code.

Note: `curl --ntlm` is a reliable smoke-test tool for the handshake during validation, but production code is the in-process Type 1/2/3 handshake.

## SOAP / XML

- Envelope: `POST /EWS/Exchange.asmx` with `Content-Type: text/xml; charset=utf-8`.
- Parse with `fast-xml-parser` (no XML parser exists in the repo; `fast-xml-parser@5.x` is the npm candidate — verify against the Exchange schema during implementation).
- **SOAP semantics are unvalidated** — the only verified fact is that the server responds and rejects an unvalidated envelope with `ErrorInvalidRequest`. Every EWS operation (GetFolder / GetMessages / SyncFolderItems / GetItem) must be verified against Microsoft's EWS documentation during implementation. Do not ship an operation whose exact request/response shape has not been validated.
- First-pass scope: email only.

## Data flow

- Account creation: `connectedAccount` row with `provider = EXCHANGE`, credentials encrypted (same pattern as IMAP).
- List sync: per channel on cron — fetch latest mail page, write into `core.message` + `messageThread`, set the existing `syncStatus`/`syncStage`.
- Single message: `GetItem`-style fetch → body + headers + attachments (base64 → decode → save, matching `imap-fetch-message-attachment.service.ts`).
- No persistent SyncKey in v1 (no delta-state bookkeeping). Pagination is the boundary for the first pass: fetch recent mail, upsert, done.

## Scope of the first pass

- Latest N messages per channel (no full-mailbox backfill)
- Attachments: included (`GetItem` → base64 → decode → save)
- Sync cadence: the existing per-channel 5×/day cron — unchanged
- No calendar, no delegated mailbox, no shared inbox on v1

## Testing

- Unit tests: SOAP envelope construction + response parsing with fixture XML (mock `fetch`)
- Dev integration spec: mirrors the microsoft/imap driver test patterns
- Real-instance validation (required before provider coding): NTLM handshake + a minimal single `GetItem` against the operator's server — this is a verification step, not a unit test
- No test should hit an external service; all network is mocked

## Key decisions

1. **EWS over IMAP-proxy**: Exchange 2016 on-prem exposes EWS natively; an IMAP bridge would duplicate IMAP's auth, cert, and URL-config surface. No.
2. **自研 NTLM + fast-xml-parser over a mature library**: no mature EWS library exists (see note), existing NTLM deps are unmaintained or request-era. Cost is ~100 lines of handshake, bounded and testable.
3. **No SyncKey on v1**: avoids delta-state bookkeeping in mail models. Pagination + upsert is enough for "recent mail over time".
4. **Email first, calendar separate**: the driver reuses the messaging import-manager orchestration; calendar is a second provider, not a re-design of the first.

## Verification evidence (one probe, 2026-12-02)

- Endpoint `/EWS/Exchange.asmx` responds.
- Auth offered: NTLM + Negotiate; Basic is never offered.
- With `curl --ntlm` handshake the credential is accepted — the response is **not** 401 after the handshake (it is a 500 with a SOAP fault for the unvalidated request body). This proves NTLM works against this instance.
- Self-signed cert is being used (`-k` was required at the probe time) — TLS acceptance is an implementation decision, not a permanent bypass.

## Open questions — resolved during implementation

- List operation: `FindItem` + `IndexedPageItemView` (paged), no `SyncKey`. `SyncFolderItems` was rejected because delta state would have to live in the mail models.
- Attachment shape: `FindItem` only reports `HasAttachments`; the list comes from `GetItem` as `<t:Attachments>` holding `t:FileAttachment` / `t:ItemAttachment`. Bytes need a second `GetAttachment` call returning base64 `Content`, which the attachment driver decodes into a stream. `ItemAttachment` (an embedded `message/rfc822`) has no `Content`, so the mapper only maps `FileAttachment`.
- Pagination cap: `EXCHANGE_MAX_ITEMS_PER_PAGE = 200`, well under the usual 500–1000 server cap.
- Calendar: implemented in `calendar-event-import-manager/drivers/exchange` with `CalendarView` over a 30-day back window, reusing the same EWS client.
- Connection surface: **no UI.** `imap-smtp-caldav-connection.resolver.ts` only accepts `IMAP_SMTP_CALDAV` and the settings page offers Google/Microsoft OAuth or IMAP/SMTP/CALDAV. Instead of adding a settings slice, provisioning goes through the `exchange:connect` server command (see below), which reuses the IMAP credential storage, creates the message + calendar channels, runs the first folder sync and lets cron take over.

## EWS wire notes (verified against a live Exchange 2016, not from docs)

- **HTTP 200 does not mean the operation worked.** EWS answers business failures with 200 + `ResponseClass="Error"` + `<e:ResponseCode>`; only the SOAP envelope tells success from failure. Judging by status code alone silently turns faults into empty result sets.
- The operation body must be wrapped in the SOAP envelope (`buildEwsSoapRequest`), which also carries `RequestServerVersion` and `TimeZoneContext`. Sending a bare `<m:FindItem>` gets a bare IIS 400 with no fault body.
- `ItemShape` is `m:`-namespaced (`<m:ItemShape>`), not `t:`. `BaseShape` accepts `IdOnly`/`Default`; `All` is a _folder_ property set and faults.
- Paged view: `IndexedPageItemView` takes `MaxEntriesReturned`; `CalendarView` takes `MaxEntriesPerFolder`. Mixing them faults the whole call.
- Folder targeting: `FindItem`/`FindFolder` use `<m:ParentFolderIds>`, `GetFolder` uses `<m:FolderIds>`; a well-known folder is `<t:DistinguishedFolderId Id="inbox">` (**`Id`, not `Name`**) plus a `<t:Mailbox>` block, while folders discovered by `FindFolder` must be addressed with `<t:FolderId Id="…">`.
- `FindFolder` must use `BaseShape=Default` for the folder shape: `folder:TotalCount`/`folder:ChildFolderCount` naming combined with unknown FieldURIs faults the request.
- FieldURIs are namespace-sensitive and the split is not intuitive: `message:From|Sender|ToRecipients|CcRecipients|BccRecipients|ReplyTo|IsRead|InternetMessageId|ConversationTopic`, `item:Subject|Body|Preview|DateTimeReceived|DateTimeSent|HasAttachments|Attachments|ItemClass|Importance|ConversationId|Sensitivity`, `calendar:Start|End|…|Resources|MyResponseType|IsCancelled|MeetingWorkspaceUrl`. The wrong prefix is `ErrorInvalidRequest` — it does not hint at the field.
- Attendee collections nest one more level than the plural tag suggests: `<t:RequiredAttendees><t:Attendee><t:Mailbox>` — read `Attendee` inside the collection.
- Sent Items shares `IPF.Note` with the inbox, so `isSentFolder` can only come from the display name; the mailbox here is localized (`已发送邮件`), which is why the driver reuses `getStandardFolderByRegex` (Chinese patterns added there) instead of the folder class.
- An element that carries attributes holds its text under fast-xml-parser's text-node key (`<t:Body BodyType="HTML">x</t:Body>` → `{ '#text': 'x', '@_BodyType': 'HTML' }`), so every body/subject read goes through `textOf`, which accepts `#text`, `value`, and primitives.
- Tag values are coerced: `<t:IsRead>true</t:IsRead>` arrives as the boolean `true`, hence `textOf` stringifies booleans/numbers.
- Single-valued children are plain objects, not arrays; only tags listed in `ARRAY_TAGS` are forced to arrays.
- Items are named **by message class** (`<t:Message>`, `<t:CalendarItem>`, `<t:PostItem>`), never a generic `<t:Item>`, and `FindItem` nests the page under `RootFolder/Items` while `GetItem` does not. Recognising items therefore keys off the presence of an `ItemId` attribute rather than the tag name.
- Ordering matters for coverage: `IndexedPageItemView` is issued with `OrderBy="datetimereceived:Descending"`, so offset 0 is the newest page; the folder cursor stores the offset and walks backwards one page per round, wrapping to 0 when a page comes back short.

## Transport notes

- NTLM binds to the TCP connection: rounds have to share one socket, so a single `HttpsAgent({ keepAlive: true })` is created per `post()` and destroyed afterwards. Handing node a manually-created socket (`agent: false` + `createConnection`) dies with `ECONNRESET` because the client sends `Connection: close` and Exchange drops the connection on the intermediate 401.
- The handshake starts with an **unauthenticated request**: Exchange answers it with `WWW-Authenticate: Negotiate, NTLM` (no Type2 blob) and only issues Type2 once it has seen Type1. Going straight to Type1 gets the Type3 answered with a bare 400.
- Negotiate flags must match MS-NLMP bit-for-bit; three of them were wrong and the only symptom was an anonymous 401 with no challenge. Authoritative values: `impacket/ntlm.py`.

## Verification (2026-12-03, implemented)

- `npx tsgo -p tsconfig.json --noEmit` (packages/twenty-server): 0 errors.
- `npx jest "drivers/exchange" "get-standard-folder-by-regex" --config=packages/twenty-server/jest.config.mjs`: 7 suites / 89 tests passed (+1 dev suite skipped by default).
- `npx jest "message-import-manager" "calendar-event-import-manager" "message-folder-manager"`: 80 suites / 917 tests passed.
- `npx oxlint --type-aware -c .oxlintrc.json <changed files>`: 0 warnings; `npx oxfmt --check`: clean.
- NTLM vectors come from impacket (`computeResponseNTLMv2`), not from memory — see the spec fixtures.
- Real-instance round trip passes: `EXCHANGE_DEV_RUN=1 EXCHANGE_DEV_HOST=… EXCHANGE_DEV_USERNAME=… EXCHANGE_DEV_PASSWORD=… EXCHANGE_DEV_HANDLE=… IMAP_SMTP_ALLOW_SELF_SIGNED=true npx jest exchange-driver.dev --config=packages/twenty-server/jest.config.mjs` → 7 tests passed against Exchange 2016 `15.1.2242.12` (FindItem on the inbox, GetItem with participants, attachment download when the mailbox has a file attachment, FindFolder discovery, calendar window listing, reading a folder back by its EWS id). It stays opt-in because it reaches a real mailbox.
- End-to-end against the live server after `exchange:connect`: 121 messages + participants imported into the workspace schema, 15 folders discovered, calendar channel synced (that mailbox genuinely holds no appointments in the window). Its attachments are all embedded `message/rfc822` items, so **the `FileAttachment` download path is covered only by unit tests against the captured `GetItem` shape**, not by that mailbox.
- Deploying into the published `twentycrm/twenty` image: the changed driver files, the new dependencies (`fast-xml-parser`, `js-md4`) **and** `packages/twenty-shared/dist` all have to be copied into both the server and worker containers — the bundled `twenty-shared` predates `ConnectedAccountProvider.EXCHANGE`, and because the switch cases then collapse to `case undefined:` the failure looks like "provider not supported" rather than a type error.

## Attaching a mailbox

```bash
node dist/command/command exchange:connect \
  --workspace-id <workspace uuid> \
  --user-workspace-id <userWorkspace uuid> \
  --handle noreply@phoenixfilters.com \
  --host mail.phoenixfilters.com \
  --username noreply \
  --password '<password>'
```

Run it where the server runs (`packages/twenty-server`, `command:prod` entrypoint). The workspace id comes from `core."workspace"` and the user workspace id from `core."userWorkspace"` — the command refuses to guess the member, because that row decides which member owns the imported threads.

`--port` defaults to 443 and `--skip-test` stores the account without verifying EWS access. Without `--skip-test` the command runs a read-only `FindFolder` first, so a wrong password fails before anything is written. Self-signed certificates are accepted only when `IMAP_SMTP_ALLOW_SELF_SIGNED=true`, the same switch the IMAP driver uses.

## Still out of scope

1. Settings UI for `provider=exchange` — the command above covers operator setup; the page would only be a form around the same service call.
2. Contact sync — dropped by product decision: Twenty has no contact-folder pipeline at all (contacts only come from messages), so EWS `Contacts` would be a whole new subsystem rather than a driver.
3. Outbound mail — `messaging-message-outbound.service.ts` throws for EXCHANGE.
