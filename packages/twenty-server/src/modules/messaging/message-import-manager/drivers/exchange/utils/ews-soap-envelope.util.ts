import {
  EWS_DEFAULT_ITEM_SHAPE_BASE_PROPERTY_SET,
  EXCHANGE_MAX_ITEMS_PER_PAGE,
  EXCHANGE_REQUEST_SERVER_VERSION,
} from '../constants/exchange-ews.constants';

const SOAP_ENVELOPE_ATTRIBUTES = [
  'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"',
  'xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"',
  'xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"',
].join(' ');

// Verified against a live Exchange 2016: recipient/internet-header properties
// live under the message: schema, everything else under item:. A wrong prefix
// faults the whole FindItem call with ErrorInvalidRequest.
const MESSAGE_ITEM_FIELDS = [
  'item:Subject',
  'item:Preview',
  'item:Body',
  'item:DateTimeReceived',
  'item:DateTimeSent',
  'item:HasAttachments',
  'item:Attachments',
  'item:ItemClass',
  'item:Importance',
  'item:ConversationId',
  'item:Sensitivity',
  'message:From',
  'message:Sender',
  'message:ToRecipients',
  'message:CcRecipients',
  'message:BccRecipients',
  'message:ReplyTo',
  'message:IsRead',
  'message:InternetMessageId',
  'message:ConversationTopic',
];

const FOLDER_FIELDS = [
  'folder:DisplayName',
  'folder:FolderClass',
  'folder:ParentFolderId',
  'folder:FolderId',
  'folder:TotalCount',
  'folder:ChildFolderCount',
  'folder:UnreadCount',
];

// Same live-Exchange verification as MESSAGE_ITEM_FIELDS: appointment fields
// need the calendar: schema, Subject/Body/Sensitivity stay item:, and
// item:DateTimeLastModified faults the whole calendar FindItem call.
const CALENDAR_ITEM_FIELDS = [
  'item:Subject',
  'item:Body',
  'item:Sensitivity',
  'item:DateTimeCreated',
  'item:ItemClass',
  'calendar:Start',
  'calendar:End',
  'calendar:StartTimeZone',
  'calendar:EndTimeZone',
  'calendar:IsAllDayEvent',
  'calendar:LegacyFreeBusyStatus',
  'calendar:AppointmentState',
  'calendar:CalendarItemType',
  'calendar:IsRecurring',
  'calendar:Organizer',
  'calendar:RequiredAttendees',
  'calendar:OptionalAttendees',
  'calendar:Resources',
  'calendar:Recurrence',
  'calendar:AppointmentReplyTime',
  'calendar:MyResponseType',
  'calendar:IsCancelled',
  'calendar:MeetingWorkspaceUrl',
  'calendar:Location',
  'calendar:Duration',
  'calendar:OriginalStart',
  'calendar:UID',
  'calendar:ConferenceType',
];

export const escapeXml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

export const buildEwsSoapRequest = ({
  body,
  requestServerVersion = EXCHANGE_REQUEST_SERVER_VERSION,
}: {
  body: string;
  requestServerVersion?: string;
}): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n` +
  `<soap:Envelope ${SOAP_ENVELOPE_ATTRIBUTES}>` +
  `<soap:Header><t:RequestServerVersion Version="${escapeXml(requestServerVersion)}" /></soap:Header>` +
  `<soap:Body>${body}</soap:Body>` +
  `</soap:Envelope>`;

const folderSelector = ({
  folderId,
  folderName,
  mailboxEmail,
}: {
  folderId?: string;
  folderName?: string;
  mailboxEmail?: string;
}): string => {
  if (folderId) {
    return `<t:FolderId Id="${escapeXml(folderId)}" />`;
  }

  // EWS reads the well-known name from @Id, not @Name, and needs the target
  // mailbox when the caller authenticates without an impersonated identity.
  const mailbox = mailboxEmail
    ? `<t:Mailbox><t:EmailAddress>${escapeXml(mailboxEmail)}</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType><t:MailboxType>Mailbox</t:MailboxType></t:Mailbox>`
    : '';

  return `<t:DistinguishedFolderId Id="${escapeXml(folderName ?? 'inbox')}">${mailbox}</t:DistinguishedFolderId>`;
};

const itemShape = ({
  bodyType = 'HTML',
  additionalFields = MESSAGE_ITEM_FIELDS,
}: {
  bodyType?: 'HTML' | 'Text' | 'BestBodyType';
  additionalFields?: string[];
}): string =>
  `<m:ItemShape>` +
  `<t:BaseShape>${EWS_DEFAULT_ITEM_SHAPE_BASE_PROPERTY_SET}</t:BaseShape>` +
  `<t:IncludeMimeContent>false</t:IncludeMimeContent>` +
  `<t:BodyType>${bodyType}</t:BodyType>` +
  // BaseShape=All already carries every first-class property, and naming a
  // FieldURI the server schema does not know fails the whole call, so calendar
  // reads deliberately ask for nothing extra.
  (additionalFields.length === 0
    ? ''
    : `<t:AdditionalProperties>` +
      additionalFields
        .map((field) => `<t:FieldURI FieldURI="${escapeXml(field)}" />`)
        .join('') +
      `</t:AdditionalProperties>`) +
  `</m:ItemShape>`;

export const buildFindItemBody = ({
  folderId,
  folderName,
  mailboxEmail,
  maxItems = EXCHANGE_MAX_ITEMS_PER_PAGE,
  offset = 0,
}: {
  folderId?: string;
  folderName?: string;
  mailboxEmail?: string;
  maxItems?: number;
  offset?: number;
}): string =>
  `<m:FindItem Traversal="Shallow">` +
  itemShape({}) +
  // newest first: a folder bigger than one page must still surface new mail
  `<m:IndexedPageItemView MaxEntriesReturned="${maxItems}" Offset="${offset}" BasePoint="Beginning" OrderBy="datetimereceived:Descending" />` +
  `<m:ParentFolderIds>${folderSelector({ folderId, folderName, mailboxEmail })}</m:ParentFolderIds>` +
  `</m:FindItem>`;

export const buildGetItemBody = ({
  itemIds,
  bodyType = 'HTML',
}: {
  itemIds: string[];
  bodyType?: 'HTML' | 'Text' | 'BestBodyType';
}): string =>
  `<m:GetItem>` +
  itemShape({ bodyType }) +
  `<m:ItemIds>` +
  itemIds.map((itemId) => `<t:ItemId Id="${escapeXml(itemId)}" />`).join('') +
  `</m:ItemIds>` +
  `</m:GetItem>`;

export const buildFindCalendarEventsBody = ({
  folderId,
  folderName = 'calendar',
  mailboxEmail,
  windowStart,
  windowEnd,
  maxItems = EXCHANGE_MAX_ITEMS_PER_PAGE,
  offset = 0,
}: {
  folderId?: string;
  folderName?: string;
  mailboxEmail?: string;
  windowStart: string;
  windowEnd: string;
  maxItems?: number;
  offset?: number;
}): string =>
  `<m:FindItem Traversal="Shallow">` +
  itemShape({ bodyType: 'Text', additionalFields: CALENDAR_ITEM_FIELDS }) +
  `<m:CalendarView StartDate="${escapeXml(windowStart)}" EndDate="${escapeXml(windowEnd)}" MaxEntriesPerFolder="${maxItems}" Offset="${offset}" BasePoint="Beginning" OrderBy="start:Ascending" />` +
  `<m:ParentFolderIds>${folderSelector({ folderId, folderName, mailboxEmail })}</m:ParentFolderIds>` +
  `</m:FindItem>`;

export const buildGetCalendarItemsBody = ({
  itemIds,
}: {
  itemIds: string[];
}): string =>
  `<m:GetItem>` +
  itemShape({ bodyType: 'Text', additionalFields: CALENDAR_ITEM_FIELDS }) +
  `<m:ItemIds>` +
  itemIds.map((itemId) => `<t:ItemId Id="${escapeXml(itemId)}" />`).join('') +
  `</m:ItemIds>` +
  `</m:GetItem>`;

export const buildGetAttachmentBody = ({
  attachmentIds,
}: {
  attachmentIds: string[];
}): string =>
  `<m:GetAttachment>` +
  `<m:AttachmentShape><t:IncludeHeaders>false</t:IncludeHeaders><t:IncludeMimeContent>false</t:IncludeMimeContent></m:AttachmentShape>` +
  `<m:AttachmentIds>` +
  attachmentIds
    .map((attachmentId) => `<t:AttachmentId Id="${escapeXml(attachmentId)}" />`)
    .join('') +
  `</m:AttachmentIds>` +
  `</m:GetAttachment>`;

export const buildFindFolderBody = ({
  folderId,
  folderName = 'msgfolderroot',
  mailboxEmail,
  maxItems = EXCHANGE_MAX_ITEMS_PER_PAGE,
  offset = 0,
}: {
  folderId?: string;
  folderName?: string;
  mailboxEmail?: string;
  maxItems?: number;
  offset?: number;
} = {}): string =>
  `<m:FindFolder Traversal="Deep">` +
  `<m:FolderShape><t:BaseShape>Default</t:BaseShape><t:AdditionalProperties>` +
  FOLDER_FIELDS.map((field) => `<t:FieldURI FieldURI="${field}" />`).join('') +
  `</t:AdditionalProperties></m:FolderShape>` +
  `<m:IndexedPageFolderView MaxEntriesReturned="${maxItems}" Offset="${offset}" BasePoint="Beginning" />` +
  // FindFolder names its container element ParentFolderIds; the FolderIds form
  // GetFolder uses makes Exchange answer ErrorInvalidIdMalformed.
  `<m:ParentFolderIds>${folderSelector({ folderId, folderName, mailboxEmail })}</m:ParentFolderIds>` +
  `</m:FindFolder>`;
