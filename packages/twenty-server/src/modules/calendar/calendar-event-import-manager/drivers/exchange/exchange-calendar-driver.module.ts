import { Module } from '@nestjs/common';

import { ExchangeCalendarGetEventsService } from 'src/modules/calendar/calendar-event-import-manager/drivers/exchange/services/exchange-calendar-get-events.service';
import { ExchangeCalendarImportEventsService } from 'src/modules/calendar/calendar-event-import-manager/drivers/exchange/services/exchange-calendar-import-events.service';
import { MessagingExchangeDriverModule } from 'src/modules/messaging/message-import-manager/drivers/exchange/messaging-exchange-driver.module';

@Module({
  imports: [MessagingExchangeDriverModule],
  providers: [
    ExchangeCalendarGetEventsService,
    ExchangeCalendarImportEventsService,
  ],
  exports: [
    ExchangeCalendarGetEventsService,
    ExchangeCalendarImportEventsService,
  ],
})
export class ExchangeCalendarDriverModule {}
