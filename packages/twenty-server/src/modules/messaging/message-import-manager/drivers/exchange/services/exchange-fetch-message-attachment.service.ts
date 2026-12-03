import { Injectable, Logger } from '@nestjs/common';

import { Readable } from 'node:stream';

import { type FetchMessageAttachmentParams } from 'src/modules/messaging/message-import-manager/types/fetch-message-attachment-params.type';
import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from 'src/modules/messaging/message-import-manager/drivers/exceptions/message-import-driver.exception';

import { ExchangeClientProvider } from '../providers/exchange-client.provider';
import { buildGetAttachmentBody } from '../utils/ews-soap-envelope.util';
import {
  extractAttachments,
  parseEwsSoapResponse,
  readItemAttribute,
  readItemField,
} from '../utils/parse-exchange-response.util';

@Injectable()
export class ExchangeFetchMessageAttachmentService {
  private readonly logger = new Logger(
    ExchangeFetchMessageAttachmentService.name,
  );

  constructor(
    private readonly exchangeClientProvider: ExchangeClientProvider,
  ) {}

  async fetchMessageAttachment(
    params: FetchMessageAttachmentParams,
  ): Promise<Readable | null> {
    const xml = await this.exchangeClientProvider.post({
      connectedAccountId: params.connectedAccountId,
      operation: 'GetAttachment',
      soapBody: buildGetAttachmentBody({
        attachmentIds: [params.attachmentExternalId],
      }),
    });
    const response = parseEwsSoapResponse({ xml, operation: 'GetAttachment' });
    const attachments = extractAttachments(response);

    if (attachments.length === 0) {
      this.logger.warn(
        `No attachment returned for ${params.attachmentExternalId}`,
      );

      return null;
    }

    const attachment =
      attachments.find(
        (candidate) =>
          readItemAttribute(candidate, 'AttachmentId', 'Id') ===
          params.attachmentExternalId,
      ) ?? attachments[0];
    const base64Content = readItemField(attachment, 'Content');

    if (base64Content.length === 0) {
      throw new MessageImportDriverException(
        `EWS returned an empty Content for attachment ${params.attachmentExternalId}`,
        MessageImportDriverExceptionCode.UNKNOWN,
      );
    }

    return Readable.from(Buffer.from(base64Content, 'base64'));
  }
}
