import {
  buildEwsSoapRequest,
  buildFindCalendarEventsBody,
  buildFindFolderBody,
  buildFindItemBody,
  buildGetAttachmentBody,
  buildGetCalendarItemsBody,
  buildGetItemBody,
  escapeXml,
} from 'src/modules/messaging/message-import-manager/drivers/exchange/utils/ews-soap-envelope.util';

describe('ews-soap-envelope', () => {
  describe('escapeXml', () => {
    it('escapes the five xml predefined entities', () => {
      expect(escapeXml(`Tom & Jerry's <"tag">`)).toBe(
        'Tom &amp; Jerry&apos;s &lt;&quot;tag&quot;&gt;',
      );
    });

    it('leaves plain text untouched', () => {
      expect(escapeXml('plain 文本 123')).toBe('plain 文本 123');
    });
  });

  describe('buildEwsSoapRequest', () => {
    it('wraps the body in the soap/trading/messages namespaces', () => {
      const xml = buildEwsSoapRequest({
        body: '<m:FindFolder /></m:FindFolder>',
        requestServerVersion: 'Exchange2013_SP1',
      });

      expect(xml).toContain(
        'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"',
      );
      expect(xml).toContain(
        'xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"',
      );
      expect(xml).toContain(
        'xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"',
      );
      expect(xml).toContain('<soap:Envelope xmlns:soap=');
      expect(xml).toContain('</soap:Envelope>');
      expect(xml).toContain('<soap:Body>');
      expect(xml).toContain('<m:FindFolder /></m:FindFolder>');
    });

    it('stamps the request server version', () => {
      expect(
        buildEwsSoapRequest({
          body: '<m:Ping />',
          requestServerVersion: 'Exchange2010_SP2',
        }),
      ).toContain('Version="Exchange2010_SP2"');
    });
  });

  describe('buildFindItemBody', () => {
    it('pages with IndexedPageItemView and sorts ascending', () => {
      const body = buildFindItemBody({
        folderId: 'FOLD/ER/1',
        maxItems: 200,
        offset: 400,
      });

      expect(body).toContain('<t:FolderId Id="FOLD/ER/1" />');
      // Verified on a live Exchange 2016: IndexedPageItemView takes
      // MaxEntriesReturned; MaxEntriesPerFolder is CalendarView-only.
      expect(body).toContain(
        '<m:IndexedPageItemView MaxEntriesReturned="200" Offset="400"',
      );
      expect(body).toContain('BasePoint="Beginning"');
      expect(body).toContain('OrderBy="datetimereceived:Descending"');
    });

    it('names the properties the mapping actually reads', () => {
      const body = buildFindItemBody({ maxItems: 10, offset: 0 });

      expect(body).toContain('<t:BaseShape>Default</t:BaseShape>');
      expect(body).toContain(
        '<t:FieldURI FieldURI="message:InternetMessageId" />',
      );
      expect(body).toContain('<t:FieldURI FieldURI="item:ConversationId" />');
      expect(body).toContain('<t:FieldURI FieldURI="message:ToRecipients" />');
    });

    it('targets a folder id instead of a well-known name when given', () => {
      const body = buildFindItemBody({
        folderId: 'AAMAGB',
        folderName: 'inbox',
        maxItems: 5,
        offset: 0,
      });

      expect(body).toContain('<t:FolderId Id="AAMAGB"');
      expect(body).not.toContain('DistinguishedFolderId');
    });
  });

  describe('buildGetItemBody', () => {
    it('asks for every requested item in one ItemIds block', () => {
      const body = buildGetItemBody({
        itemIds: ['ID-1', 'ID-2'],
        bodyType: 'HTML',
      });

      expect(body.match(/<t:ItemId Id="/g)).toHaveLength(2);
      expect(body).toContain('<t:BodyType>HTML</t:BodyType>');
    });
  });

  describe('buildGetAttachmentBody', () => {
    it('wraps attachment ids in AttachmentIds', () => {
      const body = buildGetAttachmentBody({ attachmentIds: ['ATT-1'] });

      expect(body).toContain('<m:AttachmentIds>');
      expect(body).toContain('<t:AttachmentId Id="ATT-1"');
      expect(body).toContain('</m:AttachmentIds>');
    });
  });

  describe('buildFindFolderBody', () => {
    it('walks the whole hierarchy from the message folder root', () => {
      const body = buildFindFolderBody();

      expect(body).toContain('<m:FindFolder Traversal="Deep">');
      expect(body).toContain('<m:FolderShape>');
      expect(body).toContain('<t:BaseShape>Default</t:BaseShape>');
      expect(body).toContain('<t:FieldURI FieldURI="folder:FolderClass" />');
      // FindFolder names its container ParentFolderIds and needs a paging view
      expect(body).toContain('<m:ParentFolderIds>');
      expect(body).toContain(
        '<m:IndexedPageFolderView MaxEntriesReturned="200"',
      );
      expect(body).toContain('<t:DistinguishedFolderId Id="msgfolderroot"');
    });

    it('scopes the walk to a folder id when given', () => {
      expect(buildFindFolderBody({ folderId: 'ROOT-ID' })).toContain(
        '<t:FolderId Id="ROOT-ID"',
      );
    });
  });

  describe('buildFindCalendarEventsBody', () => {
    it('uses a CalendarView window over the calendar folder', () => {
      const body = buildFindCalendarEventsBody({
        windowStart: '2026-11-03T00:00:00Z',
        windowEnd: '2027-02-03T00:00:00Z',
        maxItems: 200,
        offset: 0,
      });

      expect(body).toContain('<m:FindItem Traversal="Shallow">');
      expect(body).toContain('<t:DistinguishedFolderId Id="calendar"');
      expect(body).toContain('StartDate="2026-11-03T00:00:00Z"');
      expect(body).toContain('EndDate="2027-02-03T00:00:00Z"');
      expect(body).toContain('MaxEntriesPerFolder="200"');
      expect(body).toContain('BasePoint="Beginning"');
      expect(body).toContain('OrderBy="start:Ascending"');
    });

    it('escapes a calendar folder id', () => {
      expect(
        buildFindCalendarEventsBody({
          folderId: 'CAL&ID',
          windowStart: '2026-01-01T00:00:00Z',
          windowEnd: '2026-02-01T00:00:00Z',
          maxItems: 10,
          offset: 0,
        }),
      ).toContain('Id="CAL&amp;ID"');
    });
  });

  describe('buildGetCalendarItemsBody', () => {
    it('requests the text body shape for appointments', () => {
      const body = buildGetCalendarItemsBody({ itemIds: ['APPT-1'] });

      expect(body).toContain('<m:GetItem>');
      expect(body).toContain('<t:BodyType>Text</t:BodyType>');
      expect(body).toContain('<t:ItemId Id="APPT-1"');
    });
  });
});
