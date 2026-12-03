import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ConnectedAccountTokenEncryptionModule } from 'src/engine/metadata-modules/connected-account/services/connected-account-token-encryption.module';
import { SecureHttpClientModule } from 'src/engine/core-modules/secure-http-client/secure-http-client.module';
import { ExchangeClientProvider } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/exchange-client.provider';
import { ExchangeFetchMessageAttachmentService } from 'src/modules/messaging/message-import-manager/drivers/exchange/services/exchange-fetch-message-attachment.service';
import { ExchangeGetMessageListService } from 'src/modules/messaging/message-import-manager/drivers/exchange/services/exchange-get-message-list.service';
import { ExchangeGetMessagesService } from 'src/modules/messaging/message-import-manager/drivers/exchange/services/exchange-get-messages.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ConnectedAccountEntity]),
    SecureHttpClientModule,
    ConnectedAccountTokenEncryptionModule,
  ],
  providers: [
    ExchangeClientProvider,
    ExchangeGetMessageListService,
    ExchangeGetMessagesService,
    ExchangeFetchMessageAttachmentService,
  ],
  exports: [
    ExchangeClientProvider,
    ExchangeGetMessageListService,
    ExchangeGetMessagesService,
    ExchangeFetchMessageAttachmentService,
  ],
})
export class MessagingExchangeDriverModule {}
