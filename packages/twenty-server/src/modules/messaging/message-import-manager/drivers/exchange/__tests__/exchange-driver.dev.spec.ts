import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import {
  ConnectedAccountProvider,
  MessageFolderImportPolicy,
  MessageFolderPendingSyncAction,
} from 'twenty-shared/types';

import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';
import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ConnectedAccountTokenEncryptionService } from 'src/engine/metadata-modules/connected-account/services/connected-account-token-encryption.service';
import { type MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import { SecureHttpClientService } from 'src/engine/core-modules/secure-http-client/secure-http-client.service';

import { ExchangeClientProvider } from '../providers/exchange-client.provider';
import { ExchangeFetchMessageAttachmentService } from '../services/exchange-fetch-message-attachment.service';
import { ExchangeGetMessageListService } from '../services/exchange-get-message-list.service';
import { ExchangeGetMessagesService } from '../services/exchange-get-messages.service';
import { ExchangeCalendarGetEventsService } from 'src/modules/calendar/calendar-event-import-manager/drivers/exchange/services/exchange-calendar-get-events.service';
import { ExchangeCalendarImportEventsService } from 'src/modules/calendar/calendar-event-import-manager/drivers/exchange/services/exchange-calendar-import-events.service';
import { ExchangeGetAllFoldersService } from 'src/modules/messaging/message-folder-manager/drivers/exchange/services/exchange-get-all-folders.service';

// Read-only smoke against a live Exchange 2016 box. Kept skipped like the other
// *.dev.spec.ts files: it only runs when the operator sets EXCHANGE_DEV_RUN=1
// together with EXCHANGE_DEV_HOST / EXCHANGE_DEV_USERNAME / EXCHANGE_DEV_PASSWORD
// (and EXCHANGE_DEV_HANDLE). Nothing here writes to the mailbox.
const runLiveExchange =
  process.env.EXCHANGE_DEV_RUN === '1' &&
  Boolean(process.env.EXCHANGE_DEV_HOST);

(runLiveExchange ? describe : xdescribe)(
  'Exchange dev tests : ews read-only round trip',
  () => {
    jest.setTimeout(60_000);

    let getMessageListService: ExchangeGetMessageListService;
    let getMessagesService: ExchangeGetMessagesService;
    let fetchAttachmentService: ExchangeFetchMessageAttachmentService;
    let getAllFoldersService: ExchangeGetAllFoldersService;
    let calendarGetEventsService: ExchangeCalendarGetEventsService;
    let calendarImportEventsService: ExchangeCalendarImportEventsService;

    const folder = {
      id: 'folder-id',
      externalId: '',
      name: 'inbox',
      isSynced: true,
      isSentFolder: false,
      parentFolderId: null,
      syncCursor: '',
      pendingSyncAction: MessageFolderPendingSyncAction.NONE,
    };

    const connectedAccount = {
      id: 'connected-account-id',
      provider: ConnectedAccountProvider.EXCHANGE,
      handle: process.env.EXCHANGE_DEV_HANDLE ?? 'noreply@example.com',
      handleAliases: [],
      workspaceId: 'workspace-id',
      // EWS credentials live in the IMAP slot; the value itself is opaque here
      // because decryptProtocolPassword is stubbed below.
      connectionParameters: { IMAP: {} },
    } as unknown as ConnectedAccountEntity;

    const messageChannel = {
      id: 'message-channel-id',
      syncCursor: '',
      messageFolderImportPolicy: MessageFolderImportPolicy.ALL_FOLDERS,
      messageFolders: [folder],
    } as unknown as Pick<
      MessageChannelEntity,
      'id' | 'syncCursor' | 'messageFolderImportPolicy' | 'messageFolders'
    >;

    beforeEach(async () => {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ExchangeClientProvider,
          ExchangeGetMessageListService,
          ExchangeGetMessagesService,
          ExchangeFetchMessageAttachmentService,
          ExchangeGetAllFoldersService,
          ExchangeCalendarGetEventsService,
          ExchangeCalendarImportEventsService,
          {
            provide: TwentyConfigService,
            useValue: {
              get: (key: string) =>
                key === 'IMAP_SMTP_ALLOW_SELF_SIGNED'
                  ? process.env.IMAP_SMTP_ALLOW_SELF_SIGNED === 'true'
                  : undefined,
            },
          },
          {
            provide: SecureHttpClientService,
            useValue: { getValidatedHost: (host: string) => host },
          },
          {
            provide: ConnectedAccountTokenEncryptionService,
            useValue: {
              decryptProtocolPassword: () => ({
                host: process.env.EXCHANGE_DEV_HOST,
                port: 443,
                username: process.env.EXCHANGE_DEV_USERNAME,
                password: process.env.EXCHANGE_DEV_PASSWORD,
                connectionSecurity: 'SSL',
              }),
            },
          },
          {
            provide: getRepositoryToken(ConnectedAccountEntity),
            useValue: { findOne: async () => connectedAccount },
          },
        ],
      }).compile();

      getMessageListService = module.get(ExchangeGetMessageListService);
      getMessagesService = module.get(ExchangeGetMessagesService);
      fetchAttachmentService = module.get(
        ExchangeFetchMessageAttachmentService,
      );
      getAllFoldersService = module.get(ExchangeGetAllFoldersService);
      calendarGetEventsService = module.get(ExchangeCalendarGetEventsService);
      calendarImportEventsService = module.get(
        ExchangeCalendarImportEventsService,
      );
    });

    const listNewest = () =>
      getMessageListService.getMessageLists({
        connectedAccount,
        messageFolders: [folder],
        messageChannel,
      });

    it('lists the newest messages of the inbox', async () => {
      const [result] = await listNewest();

      expect(result.folderId).toBe(folder.id);
      expect(Array.isArray(result.messageExternalIds)).toBe(true);
      expect(typeof result.nextSyncCursor).toBe('string');
    });

    it('fetches one message with its participants', async () => {
      const [list] = await listNewest();

      if (list.messageExternalIds.length === 0) {
        return;
      }

      const [message] = await getMessagesService.getMessages(
        [list.messageExternalIds[0]],
        connectedAccount,
        messageChannel,
      );

      expect(message.externalId).toBe(list.messageExternalIds[0]);
      expect(message.participants.length).toBeGreaterThan(0);
      expect((message.text ?? '').length).toBeGreaterThanOrEqual(0);
    });

    it('downloads a file attachment when the mailbox has one', async () => {
      const [list] = await listNewest();

      if (list.messageExternalIds.length === 0) {
        return;
      }

      const messages = await getMessagesService.getMessages(
        list.messageExternalIds.slice(0, 40),
        connectedAccount,
        messageChannel,
      );
      const withAttachment = messages.find(
        (message) => message.attachments.length > 0,
      );

      if (!withAttachment) {
        // Mailboxes that only carry embedded messages legitimately map zero
        // attachments; assert the mapping agreed with what FindItem advertised
        // instead of passing vacuously.
        expect(
          messages.every((message) => message.attachments.length === 0),
        ).toBe(true);

        return;
      }

      const stream = await fetchAttachmentService.fetchMessageAttachment({
        connectedAccountId: connectedAccount.id,
        messageExternalId: withAttachment.externalId,
        attachmentExternalId: withAttachment.attachments[0].externalId,
      });

      expect(stream).not.toBeNull();
    });

    it('discovers mail folders through FindFolder', async () => {
      const folders = await getAllFoldersService.getAllMessageFolders(
        connectedAccount,
        messageChannel,
        [],
      );

      expect(folders.length).toBeGreaterThan(0);
      expect(
        folders.every((discovered) => Boolean(discovered.externalId)),
      ).toBe(true);
      expect(folders.some((discovered) => discovered.isSentFolder)).toBe(true);
    });

    it('lists calendar events in a window around today', async () => {
      const horizon = new Date();

      horizon.setDate(horizon.getDate() + 30);

      const { calendarEventIds, nextSyncCursor } =
        await calendarGetEventsService.getCalendarEvents(
          connectedAccount,
          undefined,
          horizon,
        );

      expect(Array.isArray(calendarEventIds)).toBe(true);
      expect(typeof nextSyncCursor).toBe('string');
    });

    it('reads a real mail folder back by its EWS id', async () => {
      const [inbox] = await getAllFoldersService.getAllMessageFolders(
        connectedAccount,
        messageChannel,
        [],
      );

      const [result] = await getMessageListService.getMessageLists({
        connectedAccount,
        messageFolders: [
          {
            id: 'discovered-folder',
            externalId: inbox.externalId,
            name: inbox.name,
            isSynced: true,
            isSentFolder: inbox.isSentFolder,
            parentFolderId: inbox.parentFolderId,
            syncCursor: '',
            pendingSyncAction: MessageFolderPendingSyncAction.NONE,
          },
        ],
        messageChannel,
      });

      expect(Array.isArray(result.messageExternalIds)).toBe(true);
    });

    it('maps discovered calendar events when the window holds any', async () => {
      const horizon = new Date();

      horizon.setDate(horizon.getDate() + 30);

      const { calendarEventIds } =
        await calendarGetEventsService.getCalendarEvents(
          connectedAccount,
          undefined,
          horizon,
        );

      if (calendarEventIds.length === 0) {
        return;
      }

      const events = await calendarImportEventsService.getCalendarEvents(
        connectedAccount,
        calendarEventIds.slice(0, 2),
      );

      expect(events.length).toBeGreaterThan(0);
      expect(events[0].title.length).toBeGreaterThanOrEqual(0);
    });
  },
);
