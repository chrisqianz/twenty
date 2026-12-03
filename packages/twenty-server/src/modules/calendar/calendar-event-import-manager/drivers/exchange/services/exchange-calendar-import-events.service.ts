import { Injectable, Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { type FetchedCalendarEvent } from 'src/modules/calendar/common/types/fetched-calendar-event.type';
import { ExchangeClientProvider } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/exchange-client.provider';
import { EXCHANGE_MAX_ITEMS_PER_PAGE } from 'src/modules/messaging/message-import-manager/drivers/exchange/constants/exchange-ews.constants';
import { buildGetCalendarItemsBody } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/ews-soap-envelope.util';
import {
  extractItems,
  parseEwsSoapResponse,
} from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/parse-exchange-response.util';
import { mapExchangeItemToCalendarEvent } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/map-exchange-calendar-event.util';

@Injectable()
export class ExchangeCalendarImportEventsService {
  private readonly logger = new Logger(
    ExchangeCalendarImportEventsService.name,
  );

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async getCalendarEvents(
    connectedAccount: Pick<ConnectedAccountEntity, 'id'>,
    eventExternalIds: string[],
  ): Promise<FetchedCalendarEvent[]> {
    if (eventExternalIds.length === 0) {
      return [];
    }

    const events: FetchedCalendarEvent[] = [];

    for (
      let start = 0;
      start < eventExternalIds.length;
      start += EXCHANGE_MAX_ITEMS_PER_PAGE
    ) {
      const batch = eventExternalIds.slice(
        start,
        start + EXCHANGE_MAX_ITEMS_PER_PAGE,
      );
      const xml = await this.exchangeClientProvider.post({
        connectedAccountId: connectedAccount.id,
        operation: 'GetItem',
        soapBody: buildGetCalendarItemsBody({ itemIds: batch }),
      });
      const response = parseEwsSoapResponse({ xml, operation: 'GetItem' });

      for (const item of extractItems(response)) {
        const event = mapExchangeItemToCalendarEvent(item);

        if (isDefined(event) && event.id.length > 0) {
          events.push(event);
        }
      }
    }

    if (events.length < eventExternalIds.length) {
      this.logger.debug(
        `EWS returned ${events.length}/${eventExternalIds.length} calendar events for account ${connectedAccount.id}`,
      );
    }

    return events;
  }
}
