import { Injectable, Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { type MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import {
  type DiscoveredMessageFolder,
  type MessageFolder,
  type MessageFolderDriver,
} from 'src/modules/messaging/message-folder-manager/interfaces/message-folder-driver.interface';

import { ExchangeClientProvider } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/exchange-client.provider';
import { buildFindFolderBody } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/ews-soap-envelope.util';
import {
  extractFolders,
  parseEwsSoapResponse,
  readItemAttribute,
  readItemField,
} from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/parse-exchange-response.util';
import { StandardFolder } from 'src/modules/messaging/message-import-manager/drivers/types/standard-folder.type';
import { getStandardFolderByRegex } from 'src/modules/messaging/message-import-manager/drivers/utils/get-standard-folder-by-regex';

// FindFolder on the mailbox root also walks calendar/contact/task containers.
const NON_MAIL_FOLDER_CLASSES = [
  'IPM.Appointment',
  'IPM.Contact',
  'IPM.Task',
  'IPM.StickyNote',
  'IPM.Journal',
  'IPM.Activity',
  'IPM.Note.Rule',
];

const isMailFolder = (folderClass: string): boolean =>
  folderClass.length === 0 ||
  !NON_MAIL_FOLDER_CLASSES.some((folderClassPrefix) =>
    folderClass.startsWith(folderClassPrefix),
  );

@Injectable()
export class ExchangeGetAllFoldersService implements MessageFolderDriver {
  private readonly logger = new Logger(ExchangeGetAllFoldersService.name);

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async getAllMessageFolders(
    connectedAccount: Pick<
      ConnectedAccountEntity,
      | 'provider'
      | 'accessToken'
      | 'refreshToken'
      | 'id'
      | 'handle'
      | 'connectionParameters'
      | 'workspaceId'
    >,
    _messageChannel: Pick<MessageChannelEntity, 'messageFolderImportPolicy'>,
    _existingFolders: MessageFolder[],
  ): Promise<DiscoveredMessageFolder[]> {
    const xml = await this.exchangeClientProvider.post({
      connectedAccountId: connectedAccount.id,
      operation: 'FindFolder',
      soapBody: buildFindFolderBody({
        mailboxEmail: connectedAccount.handle,
      }),
    });
    const response = parseEwsSoapResponse({ xml, operation: 'FindFolder' });
    const folders = extractFolders(response);

    if (folders.length === 0) {
      this.logger.warn(
        `EWS FindFolder returned no folders for account ${connectedAccount.id}`,
      );
    }

    return folders
      .map((folder) => {
        const externalId = readItemAttribute(folder, 'FolderId', 'Id');
        const name = readItemField(folder, 'DisplayName');
        const folderClass = readItemField(folder, 'FolderClass');

        if (externalId.length === 0 || name.length === 0) {
          return null;
        }

        if (!isMailFolder(folderClass)) {
          return null;
        }

        return {
          externalId,
          name,
          isSynced: true,
          // Sent Items shares IPF.Note with the inbox, so only the display
          // name tells the two apart on a localized mailbox
          isSentFolder: getStandardFolderByRegex(name) === StandardFolder.SENT,
          parentFolderId:
            readItemAttribute(folder, 'ParentFolderId', 'Id') || null,
        } satisfies DiscoveredMessageFolder;
      })
      .filter(isDefined);
  }
}
