import { MessageDirection } from 'src/modules/messaging/common/enums/message-direction.enum';

import { type ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';

import { mapExchangeItemToMessage } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/map-exchange-item.util';

const account = {
  handle: 'me@corp.example',
  handleAliases: [],
} as Pick<ConnectedAccountEntity, 'handle' | 'handleAliases'>;

// Shapes mirror fast-xml-parser output for EWS: attribute-free elements become
// strings, attribute-bearing ones become objects with @_ keys.
const mailbox = (name: string, emailAddress: string) => ({
  Name: name,
  EmailAddress: emailAddress,
});

const item = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ItemId: { '@_Id': 'ITEM-1', '@_ChangeKey': 'CK-1' },
  ParentFolderId: { '@_Id': 'INBOX-ID' },
  InternetMessageId: '<msg-1@corp.example>',
  ConversationId: { '@_Id': 'CONV-1' },
  Subject: 'Weekly sync',
  Preview: 'Agenda',
  Body: { '#text': '<p>Agenda</p>', '@_BodyType': 'HTML' },
  From: { Mailbox: mailbox('Alice', 'ALICE@Corp.Example') },
  ToRecipients: { Mailbox: mailbox('Me', 'me@corp.example') },
  CcRecipients: { Mailbox: mailbox('Bob', 'bob@corp.example') },
  DateTimeReceived: '2026-12-03T08:00:00Z',
  DateTimeSent: '2026-12-03T07:59:00Z',
  IsRead: true,
  HasAttachments: false,
  ...overrides,
});

describe('mapExchangeItemToMessage', () => {
  it('maps the identity and body fields EWS hands back', () => {
    const message = mapExchangeItemToMessage({
      item: item(),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message).toMatchObject({
      externalId: 'ITEM-1',
      messageThreadExternalId: 'CONV-1',
      headerMessageId: '<msg-1@corp.example>',
      subject: 'Weekly sync',
      text: '<p>Agenda</p>',
      isDraft: false,
    });
    expect(message.messageFolderExternalIds).toEqual(['INBOX-ID']);
    expect(message.receivedAt).toEqual(new Date('2026-12-03T08:00:00Z'));
    expect(message.messageHeaders).toEqual(
      expect.arrayContaining([
        { name: 'x-exchange-item-id', value: 'ITEM-1' },
        { name: 'x-exchange-change-key', value: 'CK-1' },
      ]),
    );
  });

  it('tags a message from someone else as incoming', () => {
    const message = mapExchangeItemToMessage({
      item: item(),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message.direction).toBe(MessageDirection.INCOMING);
    expect(message.participants).toEqual(
      expect.arrayContaining([
        { role: 'FROM', handle: 'alice@corp.example', displayName: 'Alice' },
        { role: 'TO', handle: 'me@corp.example', displayName: 'Me' },
        { role: 'CC', handle: 'bob@corp.example', displayName: 'Bob' },
      ]),
    );
  });

  it('tags a message sent by the account owner as outgoing', () => {
    const message = mapExchangeItemToMessage({
      item: item({
        From: { Mailbox: mailbox('Me', 'me@corp.example') },
        ToRecipients: { Mailbox: mailbox('Alice', 'alice@corp.example') },
      }),
      folderExternalId: 'SENT-ID',
      connectedAccount: account,
    });

    expect(message.direction).toBe(MessageDirection.OUTGOING);
  });

  it('treats a handle alias as the account owner too', () => {
    const message = mapExchangeItemToMessage({
      item: item({ From: { Mailbox: mailbox('Me', 'alias@corp.example') } }),
      folderExternalId: 'SENT-ID',
      connectedAccount: {
        handle: 'me@corp.example',
        handleAliases: ['alias@corp.example'],
      } as Pick<ConnectedAccountEntity, 'handle' | 'handleAliases'>,
    });

    expect(message.direction).toBe(MessageDirection.OUTGOING);
  });

  it('reads multiple recipients even though one is not an array', () => {
    const message = mapExchangeItemToMessage({
      item: item({
        ToRecipients: {
          Mailbox: [
            mailbox('Me', 'me@corp.example'),
            mailbox('Zoe', 'zoe@corp.example'),
          ],
        },
      }),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(
      message.participants
        .filter(({ role }) => role === 'TO')
        .map(({ handle }) => handle),
    ).toEqual(['me@corp.example', 'zoe@corp.example']);
  });

  it('marks draft items as drafts', () => {
    expect(
      mapExchangeItemToMessage({
        item: item({ IsDraft: true }),
        folderExternalId: 'DRAFTS-ID',
        connectedAccount: account,
      }).isDraft,
    ).toBe(true);
  });

  it('skips embedded messages, which carry no downloadable content', () => {
    const message = mapExchangeItemToMessage({
      item: item({
        HasAttachments: true,
        Attachments: {
          ItemAttachment: {
            AttachmentId: { '@_Id': 'ATT-2' },
            Name: 'forwarded mail',
            ContentType: 'message/rfc822',
            Size: '13428',
            IsInline: false,
          },
          FileAttachment: {
            AttachmentId: { '@_Id': 'ATT-3' },
            Name: 'report.xlsx',
            ContentType: 'application/vnd.ms-excel',
            Size: '2048',
            IsInline: false,
          },
        },
      }),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message.attachments).toEqual([
      {
        externalId: 'ATT-3',
        filename: 'report.xlsx',
        size: 2048,
        contentType: 'application/vnd.ms-excel',
        isInline: false,
      },
    ]);
  });

  it('falls back to the item id when the conversation id is missing', () => {
    const withoutConversation = item();

    delete withoutConversation.ConversationId;

    expect(
      mapExchangeItemToMessage({
        item: withoutConversation,
        folderExternalId: 'INBOX-ID',
        connectedAccount: account,
      }).messageThreadExternalId,
    ).toBe('ITEM-1');
  });

  it('keeps attachment metadata without downloading the bytes', () => {
    const message = mapExchangeItemToMessage({
      item: item({
        HasAttachments: true,
        // real GetItem shape: container is Attachments, children are FileAttachment
        Attachments: {
          FileAttachment: {
            AttachmentId: { '@_Id': 'ATT-1' },
            Name: 'spec.pdf',
            Size: '1024',
            ContentType: 'application/pdf',
            IsInline: false,
          },
        },
      }),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message.attachments).toEqual([
      {
        externalId: 'ATT-1',
        filename: 'spec.pdf',
        size: 1024,
        contentType: 'application/pdf',
        isInline: false,
      },
    ]);
  });

  it('drops participants whose mailbox has no usable address', () => {
    const message = mapExchangeItemToMessage({
      item: item({ ToRecipients: { Mailbox: mailbox('Undisclosed', '') } }),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message.participants.filter(({ role }) => role === 'TO')).toEqual(
      [],
    );
  });

  it('keeps reply-to addresses so replies land in the right place', () => {
    const message = mapExchangeItemToMessage({
      item: item({
        ReplyTo: { Mailbox: mailbox('List', 'list@corp.example') },
      }),
      folderExternalId: 'INBOX-ID',
      connectedAccount: account,
    });

    expect(message.participants).toEqual(
      expect.arrayContaining([
        { role: 'REPLY_TO', handle: 'list@corp.example', displayName: 'List' },
      ]),
    );
  });
});
