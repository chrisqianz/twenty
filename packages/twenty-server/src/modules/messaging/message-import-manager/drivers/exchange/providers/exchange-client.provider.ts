import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { ConnectedAccountProvider } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { Repository } from 'typeorm';

import { SecureHttpClientService } from 'src/engine/core-modules/secure-http-client/secure-http-client.service';
import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';
import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ConnectedAccountTokenEncryptionService } from 'src/engine/metadata-modules/connected-account/services/connected-account-token-encryption.service';
import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from 'src/modules/messaging/message-import-manager/drivers/exceptions/message-import-driver.exception';

import { requestEwsWithNtlm } from './ews-ntlm-transport';

type ExchangeConnectionParams = {
  host: string;
  port: number;
  username: string;
  password: string;
};

@Injectable()
export class ExchangeClientProvider {
  private readonly logger = new Logger(ExchangeClientProvider.name);

  constructor(
    private readonly secureHttpClientService: SecureHttpClientService,
    private readonly twentyConfigService: TwentyConfigService,
    private readonly connectedAccountTokenEncryptionService: ConnectedAccountTokenEncryptionService,
    @InjectRepository(ConnectedAccountEntity)
    private readonly connectedAccountRepository: Repository<ConnectedAccountEntity>,
  ) {}

  async post({
    connectedAccountId,
    soapBody,
    operation,
  }: {
    connectedAccountId: string;
    soapBody: string;
    operation: string;
  }): Promise<string> {
    const connectedAccount =
      await this.loadConnectedAccount(connectedAccountId);
    const params = this.resolveConnectionParams(connectedAccount);
    const validatedHost = await this.secureHttpClientService.getValidatedHost(
      params.host,
    );

    return requestEwsWithNtlm({
      hostname: params.host,
      // the socket connects to the SSRF-pinned address, SNI keeps the hostname
      connectHost: validatedHost,
      port: params.port,
      credentials: params,
      soapBody,
      operation,
      allowSelfSignedCertificate: Boolean(
        this.twentyConfigService.get('IMAP_SMTP_ALLOW_SELF_SIGNED'),
      ),
    });
  }

  private async loadConnectedAccount(
    connectedAccountId: string,
  ): Promise<ConnectedAccountEntity> {
    const connectedAccount = await this.connectedAccountRepository.findOne({
      where: { id: connectedAccountId },
    });

    if (!isDefined(connectedAccount)) {
      throw new MessageImportDriverException(
        `Connected account ${connectedAccountId} not found`,
        MessageImportDriverExceptionCode.NOT_FOUND,
      );
    }

    return connectedAccount;
  }

  // EWS credentials live in the IMAP JSONB slot on purpose: encryptConnectionParameters
  // and the connectedAccount CHECK constraint only cover IMAP/SMTP/CALDAV, and
  // ACCOUNT_TYPES is baked into a committed upgrade command plus the settings UI.
  private resolveConnectionParams(
    connectedAccount: ConnectedAccountEntity,
  ): ExchangeConnectionParams {
    if (connectedAccount.provider !== ConnectedAccountProvider.EXCHANGE) {
      throw new MessageImportDriverException(
        `Connected account ${connectedAccount.id} is not an Exchange account`,
        MessageImportDriverExceptionCode.PROVIDER_NOT_SUPPORTED,
      );
    }

    const protocolParams = connectedAccount.connectionParameters?.IMAP;

    if (!isDefined(protocolParams)) {
      throw new MessageImportDriverException(
        `Missing Exchange EWS credentials for connected account ${connectedAccount.id}`,
        MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
      );
    }

    const decrypted =
      this.connectedAccountTokenEncryptionService.decryptProtocolPassword({
        protocolParams,
        workspaceId: connectedAccount.workspaceId,
      });

    return {
      host: decrypted.host,
      port: decrypted.port || 443,
      username: isDefined(decrypted.username)
        ? decrypted.username
        : connectedAccount.handle,
      password: decrypted.password,
    };
  }
}
