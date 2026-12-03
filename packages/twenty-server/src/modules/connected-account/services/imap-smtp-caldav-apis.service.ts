import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';

import {
  CalendarChannelSyncStage,
  ConnectedAccountProvider,
  MessageChannelSyncStage,
} from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';
import { EntityManager, Repository } from 'typeorm';
import { v4 } from 'uuid';

import { ChannelVisibilityRuleSyncSchedulerService } from 'src/engine/permissions/channel-visibility/services/channel-visibility-rule-sync-scheduler.service';
import { CreateCalendarChannelService } from 'src/engine/core-modules/auth/services/create-calendar-channel.service';
import { CreateMessageChannelService } from 'src/engine/core-modules/auth/services/create-message-channel.service';
import { NotFoundError } from 'src/engine/core-modules/graphql/utils/graphql-errors.util';
import { type PlaintextImapSmtpCaldavParams } from 'src/engine/core-modules/imap-smtp-caldav-connection/types/imap-smtp-caldav-connection.type';
import { InjectMessageQueue } from 'src/engine/core-modules/message-queue/decorators/message-queue.decorator';
import { MessageQueue } from 'src/engine/core-modules/message-queue/message-queue.constants';
import { MessageQueueService } from 'src/engine/core-modules/message-queue/services/message-queue.service';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { CalendarChannelEntity } from 'src/engine/metadata-modules/calendar-channel/entities/calendar-channel.entity';
import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ConnectedAccountTokenEncryptionService } from 'src/engine/metadata-modules/connected-account/services/connected-account-token-encryption.service';
import { MessageChannelEntity } from 'src/engine/metadata-modules/message-channel/entities/message-channel.entity';
import {
  CalendarEventListFetchJob,
  type CalendarEventListFetchJobData,
} from 'src/modules/calendar/calendar-event-import-manager/jobs/calendar-event-list-fetch.job';
import { CalendarChannelSyncStatusService } from 'src/modules/calendar/common/services/calendar-channel-sync-status.service';
import { AccountsToReconnectService } from 'src/modules/connected-account/services/accounts-to-reconnect.service';
import { MessageChannelSyncStatusService } from 'src/modules/messaging/common/services/message-channel-sync-status.service';
import { SyncMessageFoldersService } from 'src/modules/messaging/message-folder-manager/services/sync-message-folders.service';
import {
  MessagingMessageListFetchJob,
  type MessagingMessageListFetchJobData,
} from 'src/modules/messaging/message-import-manager/jobs/messaging-message-list-fetch.job';

@Injectable()
export class ImapSmtpCalDavApiService {
  private readonly logger = new Logger(ImapSmtpCalDavApiService.name);

  constructor(
    private readonly channelVisibilityRuleSyncSchedulerService: ChannelVisibilityRuleSyncSchedulerService,
    @InjectRepository(CalendarChannelEntity)
    private readonly calendarChannelRepository: Repository<CalendarChannelEntity>,
    @InjectRepository(ConnectedAccountEntity)
    private readonly connectedAccountRepository: Repository<ConnectedAccountEntity>,
    @InjectRepository(MessageChannelEntity)
    private readonly messageChannelRepository: Repository<MessageChannelEntity>,
    @InjectRepository(UserWorkspaceEntity)
    private readonly userWorkspaceRepository: Repository<UserWorkspaceEntity>,
    @InjectMessageQueue(MessageQueue.messagingQueue)
    private readonly messageQueueService: MessageQueueService,
    @InjectMessageQueue(MessageQueue.calendarQueue)
    private readonly calendarQueueService: MessageQueueService,
    private readonly createMessageChannelService: CreateMessageChannelService,
    private readonly createCalendarChannelService: CreateCalendarChannelService,
    private readonly syncMessageFoldersService: SyncMessageFoldersService,
    private readonly accountsToReconnectService: AccountsToReconnectService,
    private readonly messagingChannelSyncStatusService: MessageChannelSyncStatusService,
    private readonly calendarChannelSyncStatusService: CalendarChannelSyncStatusService,
    private readonly connectedAccountTokenEncryptionService: ConnectedAccountTokenEncryptionService,
  ) {}

  async upsertConnectedAccount(input: {
    handle: string;
    userWorkspaceId: string;
    workspaceId: string;
    connectionParameters: PlaintextImapSmtpCaldavParams;
    existingAccount?: ConnectedAccountEntity | null;
    // Exchange reuses this path (credential storage + channel creation + folder
    // sync) and only differs by provider; EWS calendar needs a channel without
    // any CALDAV parameters.
    provider?: ConnectedAccountProvider;
    createCalendarChannel?: boolean;
    // headless provisioning has no settings step to flip the channel out of
    // PENDING_CONFIGURATION, which cron skips forever
    skipChannelConfiguration?: boolean;
  }): Promise<string> {
    const { handle, workspaceId, userWorkspaceId } = input;
    const provider =
      input.provider ?? ConnectedAccountProvider.IMAP_SMTP_CALDAV;
    const mailEnabled = isDefined(input.connectionParameters.IMAP);
    const calendarEnabled =
      isDefined(input.connectionParameters.CALDAV) ||
      input.createCalendarChannel === true;

    const userWorkspace = await this.userWorkspaceRepository.findOne({
      where: { id: userWorkspaceId, workspaceId },
    });

    if (!isDefined(userWorkspace)) {
      throw new NotFoundError(
        `UserWorkspace with id ${userWorkspaceId} not found in workspace ${workspaceId}`,
      );
    }

    const existingAccount =
      input.existingAccount ??
      (await this.connectedAccountRepository.findOne({
        where: {
          handle,
          userWorkspaceId,
          workspaceId,
          provider,
        },
      }));

    const newOrExistingAccountId = existingAccount?.id ?? v4();
    const wasArchived = isDefined(existingAccount?.archivedAt);

    const existingMessageChannel = existingAccount
      ? await this.messageChannelRepository.findOne({
          where: { connectedAccountId: existingAccount.id, workspaceId },
        })
      : null;

    const existingCalendarChannel = existingAccount
      ? await this.calendarChannelRepository.findOne({
          where: { connectedAccountId: existingAccount.id, workspaceId },
        })
      : null;

    const shouldCreateMessageChannel =
      !isDefined(existingMessageChannel) && mailEnabled;

    const shouldCreateCalendarChannel =
      !isDefined(existingCalendarChannel) && calendarEnabled;

    await this.connectedAccountRepository.manager.transaction(
      async (transactionManager: EntityManager) => {
        const encryptedConnectionParameters =
          this.connectedAccountTokenEncryptionService.encryptConnectionParameters(
            {
              connectionParameters: input.connectionParameters,
              workspaceId,
            },
          );

        await transactionManager.getRepository(ConnectedAccountEntity).save({
          id: newOrExistingAccountId,
          handle,
          provider,
          connectionParameters: encryptedConnectionParameters,
          userWorkspaceId,
          workspaceId,
          authFailedAt: null,
          authFailedReason: null,
          archivedAt: null,
        });

        if (shouldCreateMessageChannel) {
          await this.createMessageChannelService.createMessageChannel({
            workspaceId,
            connectedAccountId: newOrExistingAccountId,
            handle,
            skipMessageChannelConfiguration: input.skipChannelConfiguration,
            transactionManager,
          });
        }

        if (shouldCreateCalendarChannel) {
          await this.createCalendarChannelService.createCalendarChannel({
            workspaceId,
            connectedAccountId: newOrExistingAccountId,
            handle,
            skipMessageChannelConfiguration: input.skipChannelConfiguration,
            transactionManager,
          });
        }

        if (wasArchived && isDefined(existingMessageChannel) && mailEnabled) {
          await transactionManager
            .getRepository(MessageChannelEntity)
            .update(
              { id: existingMessageChannel.id, workspaceId },
              { isSyncEnabled: true },
            );
        }

        if (
          wasArchived &&
          isDefined(existingCalendarChannel) &&
          calendarEnabled
        ) {
          await transactionManager
            .getRepository(CalendarChannelEntity)
            .update(
              { id: existingCalendarChannel.id, workspaceId },
              { isSyncEnabled: true },
            );
        }
      },
    );

    await this.channelVisibilityRuleSyncSchedulerService.scheduleSync(
      workspaceId,
    );

    if (isDefined(existingAccount)) {
      await this.accountsToReconnectService.removeAccountToReconnect(
        userWorkspace.userId,
        workspaceId,
        newOrExistingAccountId,
      );
    }

    if (shouldCreateMessageChannel) {
      const newMessageChannel = await this.messageChannelRepository.findOne({
        where: {
          connectedAccountId: newOrExistingAccountId,
          workspaceId,
        },
        relations: ['connectedAccount', 'messageFolders'],
      });

      if (isDefined(newMessageChannel)) {
        try {
          await this.syncMessageFoldersService.syncMessageFolders({
            messageChannel: newMessageChannel,
            workspaceId,
          });
        } catch (error) {
          this.logger.warn(
            `Initial folder sync failed for account ${newOrExistingAccountId}, will retry on next scheduled sync: ${error?.message}`,
          );
        }
      }
    }

    if (
      isDefined(existingMessageChannel) &&
      mailEnabled &&
      existingMessageChannel.syncStage !==
        MessageChannelSyncStage.PENDING_CONFIGURATION
    ) {
      await this.messagingChannelSyncStatusService.resetAndMarkAsMessagesListFetchPending(
        [existingMessageChannel.id],
        workspaceId,
      );

      await this.messageQueueService.add<MessagingMessageListFetchJobData>(
        MessagingMessageListFetchJob.name,
        { workspaceId, messageChannelId: existingMessageChannel.id },
        {
          workspaceId,
          isWorkspaceJob: true,
        },
      );
    }

    if (
      isDefined(existingCalendarChannel) &&
      calendarEnabled &&
      existingCalendarChannel.syncStage !==
        CalendarChannelSyncStage.PENDING_CONFIGURATION
    ) {
      await this.calendarChannelSyncStatusService.resetAndMarkAsCalendarEventListFetchPending(
        [existingCalendarChannel.id],
        workspaceId,
      );

      await this.calendarQueueService.add<CalendarEventListFetchJobData>(
        CalendarEventListFetchJob.name,
        { workspaceId, calendarChannelId: existingCalendarChannel.id },
        {
          workspaceId,
          isWorkspaceJob: true,
        },
      );
    }

    return newOrExistingAccountId;
  }
}
