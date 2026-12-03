import { XMLParser } from 'fast-xml-parser';
import { isDefined, isPlainObject } from 'twenty-shared/utils';

import { EWS_SUCCESS_RESPONSE_CODES } from '../constants/exchange-ews.constants';

import {
  MessageImportDriverException,
  MessageImportDriverExceptionCode,
} from '../../exceptions/message-import-driver.exception';

export type EwsResponseMessage = {
  responseCode: string;
  responseMessageText: string;
  responseClass?: string;
};

export type ParsedEwsResponse = {
  operation: string;
  responseMessages: EwsResponseMessage[];
  // Body of `<Operation>Response`, namespaces stripped — e.g. `{ Items, ResponseMessages }`.
  payload: Record<string, unknown>;
};

const ARRAY_TAGS = [
  'Item',
  'FileAttachment',
  'ItemAttachment',
  'Attachment',
  'Folder',
  'AdditionalProperties',
];

const soapParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  isArray: (name) =>
    ARRAY_TAGS.includes(name) || name.endsWith('ResponseMessage'),
});

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

export const asRecord = (value: unknown): Record<string, unknown> =>
  isPlainObject(value) ? (value as Record<string, unknown>) : {};

const textOf = (value: unknown): string => {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    // EWS booleans/numbers come back typed ("<t:IsRead>true</t:IsRead>" → true)
    // because fast-xml-parser coerces tag values.
    return String(value);
  }

  const record = asRecord(value);
  // an element that carries attributes holds its text under fast-xml-parser's
  // text-node key ("<t:Body BodyType="HTML">x</t:Body>" → { '#text': 'x' })
  const text = record['#text'] ?? record.value;

  return typeof text === 'string' ||
    typeof text === 'number' ||
    typeof text === 'boolean'
    ? String(text)
    : '';
};

const readFaultReason = (parsed: unknown): string | undefined => {
  const fault = asRecord(
    asRecord(asRecord(asRecord(parsed).Envelope).Body).Fault,
  );
  const reason = textOf(fault.faultstring);

  return reason.length > 0 ? reason : textOf(fault.Reason);
};

// EWS names each response message after the operation (FindItemResponseMessage,
// GetItemResponseMessage, …), so the key cannot be hardcoded.
const collectResponseMessages = (
  container: Record<string, unknown>,
): Record<string, unknown>[] =>
  asArray(container.ResponseMessages).flatMap((messages) =>
    Object.entries(asRecord(messages))
      .filter(([key]) => key.endsWith('ResponseMessage'))
      .flatMap(([, value]) => asArray(value).map(asRecord)),
  );

const toResponseMessage = (
  message: Record<string, unknown>,
): EwsResponseMessage => ({
  responseCode: textOf(message['@_ResponseCode'] ?? message.ResponseCode),
  responseMessageText: textOf(
    message['@_ResponseMessageText'] ?? message.MessageText,
  ),
  responseClass: message['@_ResponseClass']
    ? textOf(message['@_ResponseClass'])
    : undefined,
});

const mapResponseCodeToExceptionCode = (
  responseCode: string,
): MessageImportDriverExceptionCode => {
  if (
    responseCode.includes('ErrorAccessDenied') ||
    responseCode.includes('ErrorImpersonationDenied') ||
    responseCode.includes('ErrorMailboxLogonFailed')
  ) {
    return MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS;
  }

  if (
    responseCode.includes('ErrorItemNotFound') ||
    responseCode.includes('ErrorMailRecipientNotFound') ||
    responseCode.includes('ErrorFolderNotFound') ||
    responseCode.includes('ErrorObjectNotFound')
  ) {
    return MessageImportDriverExceptionCode.NOT_FOUND;
  }

  if (
    responseCode.includes('ErrorServerBusy') ||
    responseCode.includes('ErrorServiceVersion')
  ) {
    return MessageImportDriverExceptionCode.TEMPORARY_ERROR;
  }

  return MessageImportDriverExceptionCode.UNKNOWN;
};

export const parseEwsSoapResponse = ({
  xml,
  operation,
}: {
  xml: string;
  operation: string;
}): ParsedEwsResponse => {
  let parsed: unknown;

  try {
    parsed = soapParser.parse(xml);
  } catch (error) {
    throw new MessageImportDriverException(
      `Failed to parse EWS ${operation} response: ${(error as Error).message}`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  const faultReason = readFaultReason(parsed) ?? '';

  if (faultReason.length > 0) {
    throw new MessageImportDriverException(
      `EWS ${operation} soap fault: ${faultReason}`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  const body = asRecord(asRecord(asRecord(parsed).Envelope).Body);
  const container = asRecord(body[`${operation}Response`]);

  if (Object.keys(container).length === 0) {
    throw new MessageImportDriverException(
      `EWS ${operation} response is missing the ${operation}Response node`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  const responseMessages =
    collectResponseMessages(container).map(toResponseMessage);

  if (responseMessages.length === 0) {
    throw new MessageImportDriverException(
      `EWS ${operation} response carries no ResponseMessage`,
      MessageImportDriverExceptionCode.UNKNOWN_NETWORK_ERROR,
    );
  }

  const failed = responseMessages.find(
    ({ responseCode }) => !EWS_SUCCESS_RESPONSE_CODES.includes(responseCode),
  );

  if (isPlainObject(failed)) {
    throw new MessageImportDriverException(
      `EWS ${operation} failed with ${failed.responseCode}${
        failed.responseMessageText ? `: ${failed.responseMessageText}` : ''
      }`,
      mapResponseCodeToExceptionCode(failed.responseCode),
    );
  }

  return { operation, responseMessages, payload: container };
};

const firstOf = <T>(value: T | T[] | undefined): T | undefined =>
  asArray(value)[0];

const hasItemId = (value: unknown): boolean =>
  asArray(value).some((entry) => isDefined(asRecord(entry).ItemId));

// EWS names the item elements by message class (`t:Message`, `t:CalendarItem`,
// `t:PostItem`, …), never a generic `t:Item`, so recognise them by ItemId
const itemsContainers = (
  message: Record<string, unknown>,
): Record<string, unknown>[] => [
  ...asArray(message.Items).map(asRecord),
  // FindItem nests the page under RootFolder, GetItem does not
  ...asArray(message.RootFolder).flatMap((root) =>
    asArray(asRecord(root).Items).map(asRecord),
  ),
];

const itemsOfMessage = (
  message: Record<string, unknown>,
): Record<string, unknown>[] =>
  itemsContainers(message).flatMap((items) =>
    Object.entries(asRecord(items))
      .filter(([key, value]) => !key.startsWith('@_') && hasItemId(value))
      .flatMap(([, value]) => asArray(value).map(asRecord)),
  );

// Payload nodes (Items, RootFolder, Attachments) live inside the per-operation
// response message, not next to ResponseMessages.
const payloadOf = (
  response: ParsedEwsResponse,
  key: string,
): Record<string, unknown>[] =>
  collectResponseMessages(response.payload).flatMap((message) =>
    asArray(message[key]).map(asRecord),
  );

export const extractItems = (
  response: ParsedEwsResponse,
): Record<string, unknown>[] =>
  collectResponseMessages(response.payload).flatMap(itemsOfMessage);

export const extractFolders = (
  response: ParsedEwsResponse,
): Record<string, unknown>[] =>
  payloadOf(response, 'RootFolder').flatMap((root) =>
    asArray(asRecord(root.Folders).Folder).map(asRecord),
  );

export const extractAttachments = (
  response: ParsedEwsResponse,
): Record<string, unknown>[] =>
  collectResponseMessages(response.payload).flatMap((message) =>
    asArray(message.Attachments).flatMap((attachments) =>
      Object.entries(asRecord(attachments))
        .filter(([key]) => key.endsWith('Attachment'))
        .flatMap(([, value]) => asArray(value).map(asRecord)),
    ),
  );

export const readItemField = (
  item: Record<string, unknown> | undefined,
  field: string,
): string => textOf(item?.[field]);

export const readItemAttribute = (
  item: Record<string, unknown>,
  field: string,
  attribute: string,
): string => textOf(asRecord(item[field])[`@_${attribute}`]);

export const readTotalItemsInView = (
  response: ParsedEwsResponse,
): number | undefined => {
  const holders = [
    ...payloadOf(response, 'Items'),
    ...payloadOf(response, 'RootFolder'),
  ];
  const value = textOf(firstOf(holders)?.['@_TotalItemsInView']);

  return value.length > 0 ? Number(value) : undefined;
};
