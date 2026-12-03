import { MessageParticipantRole } from 'twenty-shared/types';
import { isDefined } from 'twenty-shared/utils';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { computeMessageDirection } from 'src/modules/messaging/message-import-manager/drivers/gmail/utils/compute-message-direction.util';
import { type Participant } from 'src/modules/messaging/message-import-manager/drivers/gmail/types/gmail-message.type';
import { type MessageWithParticipants } from 'src/modules/messaging/message-import-manager/types/message.type';

import {
  asRecord,
  readItemAttribute,
  readItemField,
} from './parse-exchange-response.util';

type EwsSingleOrMany = Record<string, unknown> | Record<string, unknown>[];

const toList = (
  value: EwsSingleOrMany | undefined,
): Record<string, unknown>[] =>
  value === undefined
    ? []
    : Array.isArray(value)
      ? value
      : [value as Record<string, unknown>];

// Exchange addresses come back as `t:Mailbox` with Name / EmailAddress children,
// but a single participant is not wrapped in an array by fast-xml-parser.
const readMailboxParticipants = (
  item: Record<string, unknown>,
  field: string,
  role: MessageParticipantRole,
): Participant[] => {
  const container = item[field] as { Mailbox?: EwsSingleOrMany } | undefined;

  return toList(container?.Mailbox)
    .map((mailbox) => {
      const handle = readItemField(mailbox, 'EmailAddress')
        .replace(/\s/g, '')
        .toLowerCase();

      return handle.includes('@')
        ? {
            role,
            handle,
            displayName: readItemField(mailbox, 'Name'),
          }
        : null;
    })
    .filter(isDefined);
};

// GetItem returns `<t:Attachments>` holding `t:FileAttachment` / `t:ItemAttachment`;
// FindItem only returns HasAttachments. Embedded messages (`ItemAttachment`) carry
// no base64 Content, so they are skipped instead of failing the whole import.
const ATTACHMENT_TAGS = ['FileAttachment'];

const readAttachmentMetadata = (
  item: Record<string, unknown>,
): MessageWithParticipants['attachments'] => {
  const container = asRecord(
    (item.Attachments as Record<string, unknown> | undefined) ??
      (item.Attachment as Record<string, unknown> | undefined),
  );

  return Object.entries(container)
    .filter(([key]) => ATTACHMENT_TAGS.includes(key))
    .flatMap(([, value]) => toList(value as EwsSingleOrMany | undefined))
    .map((attachment) => ({
      externalId: readItemAttribute(attachment, 'AttachmentId', 'Id'),
      filename: readItemField(attachment, 'Name'),
      size: Number(readItemField(attachment, 'Size') || '0'),
      contentType: readItemField(attachment, 'ContentType'),
      isInline: readItemField(attachment, 'IsInline') === 'true',
    }));
};

const buildBody = (item: Record<string, unknown>): string =>
  // t:Body always carries a BodyType attribute, so its text sits under the
  // parser's text-node key rather than being the element value itself.
  readItemField(item, 'Body');

export const mapExchangeItemToMessage = ({
  item,
  folderExternalId,
  connectedAccount,
}: {
  item: Record<string, unknown>;
  folderExternalId: string;
  connectedAccount: Pick<ConnectedAccountEntity, 'handle' | 'handleAliases'>;
}): MessageWithParticipants => {
  const participants = [
    ...readMailboxParticipants(item, 'From', MessageParticipantRole.FROM),
    ...readMailboxParticipants(item, 'ToRecipients', MessageParticipantRole.TO),
    ...readMailboxParticipants(item, 'CcRecipients', MessageParticipantRole.CC),
    ...readMailboxParticipants(
      item,
      'ReplyTo',
      MessageParticipantRole.REPLY_TO,
    ),
  ];
  const senderAddress =
    participants.find(({ role }) => role === MessageParticipantRole.FROM)
      ?.handle ?? '';
  const externalId = readItemAttribute(item, 'ItemId', 'Id');
  const conversationId = readItemAttribute(item, 'ConversationId', 'Id');
  const receivedAt = readItemField(item, 'DateTimeReceived');

  return {
    externalId,
    messageThreadExternalId:
      conversationId.length > 0 ? conversationId : externalId,
    headerMessageId: readItemField(item, 'InternetMessageId') || externalId,
    subject: readItemField(item, 'Subject'),
    text: buildBody(item),
    receivedAt: new Date(receivedAt || Date.now()),
    direction: computeMessageDirection(senderAddress, connectedAccount),
    attachments: readAttachmentMetadata(item),
    participants,
    messageFolderExternalIds: [folderExternalId],
    isDraft: readItemField(item, 'IsDraft') === 'true',
    messageHeaders: [
      { name: 'x-exchange-item-id', value: externalId },
      {
        name: 'x-exchange-change-key',
        value: readItemAttribute(item, 'ItemId', 'ChangeKey'),
      },
    ],
  };
};
