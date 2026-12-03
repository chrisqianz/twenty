import { mapExchangeItemToCalendarEvent } from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/map-exchange-calendar-event.util';

const attendee = (email: string, name: string, responseType = 'Accepted') => ({
  Mailbox: { Name: name, EmailAddress: email },
  ResponseType: responseType,
});

// Shapes mirror fast-xml-parser output for EWS appointments.
const appointment = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ItemId: { '@_Id': 'APPT-1', '@_ChangeKey': 'CK-1' },
  Subject: 'Roadmap review',
  UID: 'uid-1@corp.example',
  Body: { '#text': 'bring slides', '@_BodyType': 'Text' },
  Start: '2026-12-10T09:00:00Z',
  End: '2026-12-10T09:30:00Z',
  Location: 'Room 3',
  IsAllDayEvent: false,
  Sensitivity: 'Normal',
  ItemClass: 'IPM.Appointment',
  LegacyFreeBusyStatus: 'Busy',
  DateTimeCreated: '2026-12-01T10:00:00Z',
  RequiredAttendees: {
    Attendee: attendee('boss@corp.example', 'Boss', 'Organizer'),
  },
  Resources: {
    Attendee: attendee('room3@corp.example', 'Room 3'),
  },
  OptionalAttendees: { Attendee: [attendee('peer@corp.example', 'Peer')] },
  ...overrides,
});

describe('mapExchangeItemToCalendarEvent', () => {
  it('maps the fields the calendar importer persists', () => {
    expect(mapExchangeItemToCalendarEvent(appointment())).toMatchObject({
      id: 'APPT-1',
      iCalUid: 'uid-1@corp.example',
      title: 'Roadmap review',
      description: 'bring slides',
      startsAt: '2026-12-10T09:00:00Z',
      endsAt: '2026-12-10T09:30:00Z',
      location: 'Room 3',
      isFullDay: false,
      isCanceled: false,
      isPrivate: false,
      status: 'Busy',
      externalCreatedAt: '2026-12-01T10:00:00Z',
      externalUpdatedAt: '2026-12-01T10:00:00Z',
      organizerHandle: 'boss@corp.example',
    });
  });

  it('merges required, optional and resource attendees into participants', () => {
    const event = mapExchangeItemToCalendarEvent(
      appointment({
        Resources: {
          Attendee: attendee('projector@corp.example', 'Projector'),
        },
      }),
    );

    expect(event.participants.map(({ handle }) => handle)).toEqual([
      'boss@corp.example',
      'peer@corp.example',
      'projector@corp.example',
    ]);
    expect(event.resourceHandles).toEqual(['projector@corp.example']);
    expect(event.participants[0]).toMatchObject({
      isOrganizer: true,
      displayName: 'Boss',
      responseStatus: 'Organizer',
    });
  });

  it('flags a canceled meeting response as canceled', () => {
    expect(
      mapExchangeItemToCalendarEvent(
        appointment({ ItemClass: 'IPM.Schedule.Meeting.Canceled' }),
      ).isCanceled,
    ).toBe(true);
  });

  it('treats free busy status as a cancellation', () => {
    expect(
      mapExchangeItemToCalendarEvent(
        appointment({ LegacyFreeBusyStatus: 'Free' }),
      ).isCanceled,
    ).toBe(true);
  });

  it('keeps private appointments private', () => {
    expect(
      mapExchangeItemToCalendarEvent(appointment({ Sensitivity: 'Private' }))
        .isPrivate,
    ).toBe(true);
  });

  it('carries the online meeting url when present', () => {
    expect(
      mapExchangeItemToCalendarEvent(
        appointment({ MeetingWorkspaceUrl: 'https://teams.example/j/1' }),
      ).conferenceLinkUrl,
    ).toBe('https://teams.example/j/1');
  });

  it('flags all-day appointments', () => {
    expect(
      mapExchangeItemToCalendarEvent(appointment({ IsAllDayEvent: true }))
        .isFullDay,
    ).toBe(true);
  });

  it('falls back to a confirmed status when the server omits free/busy', () => {
    const withoutStatus = appointment();

    delete withoutStatus.LegacyFreeBusyStatus;

    expect(mapExchangeItemToCalendarEvent(withoutStatus).status).toBe(
      'CONFIRMED',
    );
  });

  it('derives an iCal uid from the item id when UID is absent', () => {
    const withoutUid = appointment();

    delete withoutUid.UID;

    expect(mapExchangeItemToCalendarEvent(withoutUid).iCalUid).toBe('APPT-1');
  });

  it('does not crash when no attendee block is present', () => {
    const bare = appointment();

    delete bare.RequiredAttendees;
    delete bare.OptionalAttendees;
    delete bare.Resources;

    expect(mapExchangeItemToCalendarEvent(bare)).toMatchObject({
      participants: [],
      organizerHandle: '',
      resourceHandles: [],
    });
  });

  it('ignores attendees without an email address', () => {
    const event = mapExchangeItemToCalendarEvent(
      appointment({
        RequiredAttendees: {
          Attendee: [
            attendee('not-an-email', 'Bot'),
            attendee('a@b.co', 'A', 'Organizer'),
          ],
        },
      }),
    );

    expect(event.participants.map(({ handle }) => handle)).toEqual([
      'a@b.co',
      'peer@corp.example',
      'room3@corp.example',
    ]);
  });
});
