import { Injectable, Logger } from '@nestjs/common';

import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ExchangeClientProvider } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/exchange-client.provider';
import { EXCHANGE_MAX_ITEMS_PER_PAGE } from 'src/modules/messaging/message-import-manager/drivers/exchange/constants/exchange-ews.constants';
import { buildFindCalendarEventsBody } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/ews-soap-envelope.util';
import {
  extractItems,
  parseEwsSoapResponse,
  readItemAttribute,
  readTotalItemsInView,
} from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/parse-exchange-response.util';
import { type GetCalendarEventsResponse } from 'src/modules/calendar/calendar-event-import-manager/services/calendar-get-events.service';

export type ExchangeCalendarSyncCursor = {
  lastSyncAt: string;
};

@Injectable()
export class ExchangeCalendarGetEventsService {
  private readonly logger = new Logger(ExchangeCalendarGetEventsService.name);

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async getCalendarEvents(
    connectedAccount: Pick<ConnectedAccountEntity, 'id' | 'handle'>,
    _syncCursor?: string,
    recurringEventHorizon?: Date,
  ): Promise<GetCalendarEventsResponse> {
    const windowStart = new Date(
      Date.now() - 30 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const windowEnd = (recurringEventHorizon ?? new Date()).toISOString();
    const xml = await this.exchangeClientProvider.post({
      connectedAccountId: connectedAccount.id,
      operation: 'FindItem',
      soapBody: buildFindCalendarEventsBody({
        mailboxEmail: connectedAccount.handle,
        windowStart,
        windowEnd,
        maxItems: EXCHANGE_MAX_ITEMS_PER_PAGE,
      }),
    });
    const response = parseEwsSoapResponse({ xml, operation: 'FindItem' });
    const items = extractItems(response);
    const calendarEventIds = items
      .map((item) => readItemAttribute(item, 'ItemId', 'Id'))
      .filter(isDefined);

    if (items.length >= EXCHANGE_MAX_ITEMS_PER_PAGE) {
      const total = readTotalItemsInView(response);

      this.logger.warn(
        `EWS CalendarView hit the page cap for account ${connectedAccount.id} (${items.length}/${total ?? '?'})`,
      );
    }

    return {
      calendarEventIds,
      // Deleted-occurrence tracking needs FindDeletedItems + a synced
      // ItemIdChangeKey window; Phase 1 leaves cancellations to the item read.
      calendarEventIdsToDelete: [],
      recurringEventExternalIdsBeyondHorizon: [],
      nextSyncCursor: JSON.stringify({
        lastSyncAt: new Date().toISOString(),
      } satisfies ExchangeCalendarSyncCursor),
    };
  }
}
