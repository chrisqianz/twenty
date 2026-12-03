import { Injectable, Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { type MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import { type MessageWithParticipants } from 'src/modules/messaging/message-import-manager/types/message.type';

import { ExchangeClientProvider } from '../providers/exchange-client.provider';
import { EXCHANGE_MAX_ITEMS_PER_PAGE } from '../constants/exchange-ews.constants';
import { buildGetItemBody } from '../utils/ews-soap-envelope.util';
import {
  extractItems,
  parseEwsSoapResponse,
} from '../utils/parse-exchange-response.util';
import { mapExchangeItemToMessage } from '../utils/map-exchange-item.util';

@Injectable()
export class ExchangeGetMessagesService {
  private readonly logger = new Logger(ExchangeGetMessagesService.name);

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async getMessages(
    messageIds: string[],
    connectedAccount: Pick<
      ConnectedAccountEntity,
      'id' | 'handle' | 'handleAliases' | 'connectionParameters' | 'workspaceId'
    >,
    messageChannel: Pick<MessageChannelEntity, 'messageFolders'>,
  ): Promise<MessageWithParticipants[]> {
    if (messageIds.length === 0) {
      return [];
    }

    const folderExternalId = messageChannel.messageFolders[0]?.externalId ?? '';
    const messages: MessageWithParticipants[] = [];

    for (
      let start = 0;
      start < messageIds.length;
      start += EXCHANGE_MAX_ITEMS_PER_PAGE
    ) {
      const batch = messageIds.slice(
        start,
        start + EXCHANGE_MAX_ITEMS_PER_PAGE,
      );
      const xml = await this.exchangeClientProvider.post({
        connectedAccountId: connectedAccount.id,
        operation: 'GetItem',
        soapBody: buildGetItemBody({ itemIds: batch }),
      });
      const response = parseEwsSoapResponse({ xml, operation: 'GetItem' });

      for (const item of extractItems(response)) {
        const message = mapExchangeItemToMessage({
          item,
          folderExternalId,
          connectedAccount,
        });

        if (isDefined(message)) {
          messages.push(message);
        }
      }

      if (extractItems(response).length === 0) {
        this.logger.warn(
          `EWS GetItem returned no items for ${batch.length} ids on account ${connectedAccount.id}`,
        );
      }
    }

    return messages;
  }
}
