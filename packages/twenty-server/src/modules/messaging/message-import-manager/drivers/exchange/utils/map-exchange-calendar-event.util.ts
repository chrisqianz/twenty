import { isDefined } from 'twenty-shared/utils';

import { type FetchedCalendarEvent } from 'src/modules/calendar/common/types/fetched-calendar-event.type';

import {
  readItemAttribute,
  readItemField,
} from './parse-exchange-response.util';

const toList = (value: unknown): Record<string, unknown>[] =>
  value === undefined
    ? []
    : Array.isArray(value)
      ? (value as Record<string, unknown>[])
      : [value as Record<string, unknown>];

type EwsSingleOrMany = Record<string, unknown> | Record<string, unknown>[];

const readAttendees = (
  item: Record<string, unknown>,
  field: string,
): FetchedCalendarEvent['participants'] =>
  // t:RequiredAttendees wraps each attendee in its own t:Attendee child element
  toList((item[field] as { Attendee?: EwsSingleOrMany } | undefined)?.Attendee)
    .map((attendee) => {
      const mailbox = attendee?.Mailbox as Record<string, unknown> | undefined;
      const handle = readItemField(mailbox, 'EmailAddress')
        .replace(/\s/g, '')
        .toLowerCase();

      return handle.includes('@')
        ? {
            handle,
            displayName: readItemField(mailbox, 'Name'),
            responseStatus: readItemField(attendee, 'ResponseType'),
            isOrganizer:
              readItemField(attendee, 'ResponseType') === 'Organizer',
          }
        : null;
    })
    .filter(isDefined);

const readBodyText = (item: Record<string, unknown>): string =>
  // t:Body carries a BodyType attribute, so its text lives under the text-node key
  readItemField(item, 'Body');

export const mapExchangeItemToCalendarEvent = (
  item: Record<string, unknown>,
): FetchedCalendarEvent => {
  const id = readItemAttribute(item, 'ItemId', 'Id');
  const required = readAttendees(item, 'RequiredAttendees');
  const optional = readAttendees(item, 'OptionalAttendees');
  const resources = readAttendees(item, 'Resources');
  const organizer =
    [...required, ...optional].find(({ isOrganizer }) => isOrganizer) ??
    [...required, ...optional][0];
  const itemClass = readItemField(item, 'ItemClass');
  const startsAt = readItemField(item, 'Start');
  const endsAt = readItemField(item, 'End');

  return {
    id,
    title: readItemField(item, 'Subject'),
    iCalUid: readItemField(item, 'UID') || id,
    description: readBodyText(item),
    startsAt: startsAt || new Date().toISOString(),
    endsAt: endsAt || startsAt || new Date().toISOString(),
    location: readItemField(item, 'Location'),
    isFullDay: readItemField(item, 'IsAllDayEvent') === 'true',
    isCanceled:
      readItemField(item, 'IsCancelled') === 'true' ||
      itemClass.startsWith('IPM.Schedule.Meeting.Canceled') ||
      readItemField(item, 'LegacyFreeBusyStatus') === 'Free',
    isPrivate: readItemField(item, 'Sensitivity') === 'Private',
    conferenceLinkLabel: '',
    conferenceLinkUrl: readItemField(item, 'MeetingWorkspaceUrl'),
    externalCreatedAt: readItemField(item, 'DateTimeCreated'),
    externalUpdatedAt: readItemField(item, 'DateTimeCreated'),
    conferenceSolution: readItemField(item, 'ConferenceType'),
    organizerHandle: organizer?.handle ?? '',
    resourceHandles: resources.map(({ handle }) => handle),
    participants: [...required, ...optional, ...resources],
    status: readItemField(item, 'LegacyFreeBusyStatus') || 'CONFIRMED',
  };
};
