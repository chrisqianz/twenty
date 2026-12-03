import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import { Command, CommandRunner, Option } from 'nest-commander';
import { Repository } from 'typeorm';

import { ConnectedAccountProvider } from 'twenty-shared/types';

import {
  EmailConnectionSecurity,
  type PlaintextImapSmtpCaldavParams,
} from 'src/engine/core-modules/imap-smtp-caldav-connection/types/imap-smtp-caldav-connection.type';
import { connectionParametersSchema } from 'src/engine/core-modules/imap-smtp-caldav-connection/schemas/connection-parameters.schema';

import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ImapSmtpCalDavApiService } from 'src/modules/connected-account/services/imap-smtp-caldav-apis.service';
import { buildFindFolderBody } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/ews-soap-envelope.util';
import {
  extractFolders,
  parseEwsSoapResponse,
} from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/parse-exchange-response.util';
import { requestEwsWithNtlm } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/ews-ntlm-transport';

type ConnectExchangeAccountOptions = {
  workspaceId: string;
  handle: string;
  host: string;
  username: string;
  password: string;
  userWorkspaceId?: string;
  port?: string;
  skipTest?: string;
};

// The settings UI only offers IMAP/SMTP/CALDAV and Google/Microsoft OAuth, so
// this is how an on-prem Exchange mailbox gets its connected account + channels
// without a UI slice. Credentials go through the same encryption as IMAP.
@Command({
  name: 'exchange:connect',
  description: 'Attach an Exchange 2016 (EWS) mailbox to a workspace member',
})
export class ConnectExchangeAccountCommand extends CommandRunner {
  private readonly logger = new Logger(ConnectExchangeAccountCommand.name);

  constructor(
    private readonly imapSmtpCalDavApisService: ImapSmtpCalDavApiService,
    private readonly twentyConfigService: TwentyConfigService,
    @InjectRepository(UserWorkspaceEntity)
    private readonly userWorkspaceRepository: Repository<UserWorkspaceEntity>,
    @InjectRepository(ConnectedAccountEntity)
    private readonly connectedAccountRepository: Repository<ConnectedAccountEntity>,
  ) {
    super();
  }

  async run(
    _passedParam: string[],
    options: ConnectExchangeAccountOptions,
  ): Promise<void> {
    const port = Number(options.port ?? '443');

    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid --port value: ${String(options.port)}`);
    }

    const userWorkspace = await this.resolveUserWorkspace(options);
    const credentials = {
      host: options.host,
      port,
      username: options.username,
      password: options.password,
    };
    const connectionParameters: PlaintextImapSmtpCaldavParams = {
      // parsing gives the branded password and rejects empty host/password
      IMAP: connectionParametersSchema.parse({
        ...credentials,
        // EWS is HTTPS-only; the slot only carries credentials for the driver
        connectionSecurity: EmailConnectionSecurity.SSL_TLS,
      }),
    };
    const allowSelfSignedCertificate =
      this.twentyConfigService.get('IMAP_SMTP_ALLOW_SELF_SIGNED') === true;

    if (options.skipTest !== 'true') {
      const folderCount = await this.testEwsAccess({
        credentials,
        handle: options.handle,
        allowSelfSignedCertificate,
      });

      this.logger.log(
        `EWS access verified — ${folderCount} mail folders found`,
      );
    } else {
      this.logger.warn('Skipping the EWS connectivity test');
    }

    const existingAccount = await this.connectedAccountRepository.findOne({
      where: {
        handle: options.handle,
        workspaceId: options.workspaceId,
        userWorkspaceId: userWorkspace.id,
        provider: ConnectedAccountProvider.EXCHANGE,
      },
    });

    const connectedAccountId =
      await this.imapSmtpCalDavApisService.upsertConnectedAccount({
        handle: options.handle,
        userWorkspaceId: userWorkspace.id,
        workspaceId: options.workspaceId,
        provider: ConnectedAccountProvider.EXCHANGE,
        // EWS reads both mail and calendar, so the calendar channel exists
        // even though no CALDAV endpoint is configured
        createCalendarChannel: true,
        // no settings page step exists for this provider, so start syncing right away
        skipChannelConfiguration: true,
        connectionParameters,
        existingAccount,
      });

    this.logger.log(
      `Exchange account ready: ${connectedAccountId} (${options.handle})`,
    );
  }

  private async resolveUserWorkspace(options: ConnectExchangeAccountOptions) {
    if (!options.userWorkspaceId) {
      throw new Error(
        '--user-workspace-id is required (select id from core."userWorkspace" where "workspaceId" = <workspace>)',
      );
    }

    const userWorkspace = await this.userWorkspaceRepository.findOne({
      where: { id: options.userWorkspaceId, workspaceId: options.workspaceId },
    });

    if (!userWorkspace) {
      throw new Error(
        `UserWorkspace ${options.userWorkspaceId} not found in workspace ${options.workspaceId}`,
      );
    }

    return userWorkspace;
  }

  private async testEwsAccess({
    credentials,
    handle,
    allowSelfSignedCertificate,
  }: {
    credentials: {
      host: string;
      port: number;
      username: string;
      password: string;
    };
    handle: string;
    allowSelfSignedCertificate: boolean;
  }): Promise<number> {
    const xml = await requestEwsWithNtlm({
      hostname: credentials.host,
      connectHost: credentials.host,
      port: credentials.port,
      credentials,
      soapBody: buildFindFolderBody({ mailboxEmail: handle }),
      operation: 'FindFolder',
      allowSelfSignedCertificate,
    });
    const response = parseEwsSoapResponse({ xml, operation: 'FindFolder' });

    return extractFolders(response).length;
  }

  @Option({
    flags: '--workspace-id <id>',
    description: 'Workspace to attach the mailbox to',
    required: true,
  })
  parseWorkspaceId(val: string): string {
    return val;
  }

  @Option({
    flags: '--user-workspace-id <id>',
    description: 'Member the mailbox belongs to',
    required: true,
  })
  parseUserWorkspaceId(val: string): string {
    return val;
  }

  @Option({
    flags: '--handle <email>',
    description: 'Mailbox address shown in Twenty',
    required: true,
  })
  parseHandle(val: string): string {
    return val;
  }

  @Option({
    flags: '--host <hostname>',
    description: 'Exchange Client Access Server hostname',
    required: true,
  })
  parseHost(val: string): string {
    return val;
  }

  @Option({
    flags: '--username <name>',
    description: 'EWS account (DOMAIN\\user or user@domain are accepted)',
    required: true,
  })
  parseUsername(val: string): string {
    return val;
  }

  @Option({
    flags: '--password <password>',
    description: 'EWS account password',
    required: true,
  })
  parsePassword(val: string): string {
    return val;
  }

  @Option({
    flags: '--port <port>',
    description: 'EWS port, defaults to 443',
  })
  parsePort(val: string): string {
    return val;
  }

  @Option({
    flags: '--skip-test',
    description: 'Store the account without verifying EWS access',
  })
  parseSkipTest(): string {
    return 'true';
  }
}
