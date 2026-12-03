import { Injectable, Logger } from '@nestjs/common';

import { MessageFolderImportPolicy } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';

import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from 'src/modules/messaging/message-import-manager/drivers/exceptions/message-import-driver.exception';
import { type GetMessageListsArgs } from 'src/modules/messaging/message-import-manager/types/get-message-lists-args.type';
import {
  type GetMessageListsResponse,
  type GetOneMessageListResponse,
} from 'src/modules/messaging/message-import-manager/types/get-message-lists-response.type';
import { type MessageFolder } from 'src/modules/messaging/message-folder-manager/interfaces/message-folder-driver.interface';

import { ExchangeClientProvider } from '../providers/exchange-client.provider';
import { EXCHANGE_MAX_ITEMS_PER_PAGE } from '../constants/exchange-ews.constants';
import { buildFindItemBody } from '../utils/ews-soap-envelope.util';
import {
  extractItems,
  parseEwsSoapResponse,
  readItemAttribute,
} from '../utils/parse-exchange-response.util';

export type ExchangeSyncCursor = {
  // IndexedPageItemView offset, always from the newest end of the folder.
  offset: number;
  // Wall-clock of the last successful page, used for operator: GreaterThanOrEqualTo
  // on the next round so the scan stays bounded.
  lastSyncAt: string;
};

export const parseExchangeSyncCursor = (
  syncCursor: string | null | undefined,
): ExchangeSyncCursor | null => {
  if (!isDefined(syncCursor) || syncCursor.length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(syncCursor) as Partial<ExchangeSyncCursor>;

    if (
      typeof parsed.offset !== 'number' ||
      typeof parsed.lastSyncAt !== 'string'
    ) {
      return null;
    }

    return { offset: parsed.offset, lastSyncAt: parsed.lastSyncAt };
  } catch {
    return null;
  }
};

@Injectable()
export class ExchangeGetMessageListService {
  private readonly logger = new Logger(ExchangeGetMessageListService.name);

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async getMessageLists({
    connectedAccount,
    messageFolders,
    messageChannel,
  }: GetMessageListsArgs): Promise<GetMessageListsResponse> {
    const foldersToProcess =
      messageChannel.messageFolderImportPolicy ===
      MessageFolderImportPolicy.SELECTED_FOLDERS
        ? messageFolders.filter((folder) => folder.isSynced)
        : messageFolders;

    if (foldersToProcess.length === 0) {
      this.logger.warn(
        `Connected account ${connectedAccount.id}: no Exchange folders to process`,
      );

      return [];
    }

    const results: GetMessageListsResponse = [];

    for (const folder of foldersToProcess) {
      try {
        results.push(await this.getMessageList(connectedAccount, folder));
      } catch (error) {
        if (
          error instanceof MessageImportDriverException &&
          error.code === MessageImportDriverExceptionCode.NOT_FOUND
        ) {
          this.logger.warn(
            `Skipping Exchange folder ${folder.name}: not found on the server`,
          );
          continue;
        }

        throw error;
      }
    }

    return results;
  }

  private async getMessageList(
    connectedAccount: GetMessageListsArgs['connectedAccount'],
    folder: MessageFolder,
  ): Promise<GetOneMessageListResponse> {
    if (!isDefined(folder.externalId)) {
      throw new MessageImportDriverException(
        `Exchange folder ${folder.name} has no external id`,
        MessageImportDriverExceptionCode.NOT_FOUND,
      );
    }

    const offset = parseExchangeSyncCursor(folder.syncCursor)?.offset ?? 0;

    const xml = await this.exchangeClientProvider.post({
      connectedAccountId: connectedAccount.id,
      operation: 'FindItem',
      soapBody: buildFindItemBody({
        folderId: folder.externalId,
        maxItems: EXCHANGE_MAX_ITEMS_PER_PAGE,
        offset,
      }),
    });
    const response = parseEwsSoapResponse({ xml, operation: 'FindItem' });
    const items = extractItems(response);
    const messageExternalIds = items
      .map((item) => readItemAttribute(item, 'ItemId', 'Id'))
      .filter(isDefined);

    // Walk backwards through a folder one page per round, then restart at the
    // newest page; Exchange ids are opaque, so re-seeing one is harmless.
    const nextCursor: ExchangeSyncCursor = {
      offset:
        items.length === EXCHANGE_MAX_ITEMS_PER_PAGE
          ? offset + items.length
          : 0,
      lastSyncAt: new Date().toISOString(),
    };

    return {
      messageExternalIds,
      messageExternalIdsToDelete: [],
      nextSyncCursor: JSON.stringify(nextCursor),
      previousSyncCursor: folder.syncCursor,
      folderId: folder.id,
    };
  }
}
