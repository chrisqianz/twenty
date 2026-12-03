import {
  extractAttachments,
  extractFolders,
  extractItems,
  parseEwsSoapResponse,
  readItemAttribute,
} from '../parse-exchange-response.util';
import { MessageImportDriverExceptionCode } from '../../../exceptions/message-import-driver.exception';

const envelope = (body: string): string =>
  `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><s:Header><t:RequestServerVersion Version="Exchange2013_SP1"/></s:Header><s:Body>${body}</s:Body></s:Envelope>`;

const findItemResponse = (items: string, responseCode = 'Success'): string =>
  envelope(
    `<m:FindItemResponse><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>${responseCode}</m:ResponseCode><m:Items><t:Item><t:ItemId Id="AAMkAGI1" ChangeKey="DQAAABY"/></t:Item>${items}</m:Items></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse>`,
  );

describe('parseEwsSoapResponse', () => {
  it('returns the response messages and payload of a successful call', () => {
    const response = parseEwsSoapResponse({
      xml: findItemResponse(''),
      operation: 'FindItem',
    });

    expect(response.operation).toBe('FindItem');
    expect(response.responseMessages).toEqual([
      {
        responseCode: 'Success',
        responseMessageText: '',
        responseClass: 'Success',
      },
    ]);
    expect(extractItems(response)).toHaveLength(1);
  });

  it('keeps ItemId change keys alongside ids', () => {
    const [item] = extractItems(
      parseEwsSoapResponse({
        xml: findItemResponse(''),
        operation: 'FindItem',
      }),
    );

    expect(item.ItemId).toMatchObject({
      '@_Id': 'AAMkAGI1',
      '@_ChangeKey': 'DQAAABY',
    });
  });

  it('unwraps the soap envelope without leaking namespaces', () => {
    const response = parseEwsSoapResponse({
      xml: findItemResponse(''),
      operation: 'FindItem',
    });

    expect(Object.keys(response.payload)).toEqual(['ResponseMessages']);
  });

  it('maps ErrorAccessDenied to insufficient permissions', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: findItemResponse('', 'ErrorAccessDenied'),
        operation: 'FindItem',
      }),
    ).toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.INSUFFICIENT_PERMISSIONS,
      }),
    );
  });

  it('maps ErrorItemNotFound to not found', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: envelope(
          `<m:GetItemResponse><m:ResponseMessages><m:GetItemResponseMessage ResponseClass="Error"><m:MessageText>The item cannot be found.</m:MessageText><m:ResponseCode>ErrorItemNotFound</m:ResponseCode></m:GetItemResponseMessage></m:ResponseMessages></m:GetItemResponse>`,
        ),
        operation: 'GetItem',
      }),
    ).toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.NOT_FOUND,
      }),
    );
  });

  it('maps any other response code to a retryable error', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: findItemResponse('', 'ErrorServerBusy'),
        operation: 'FindItem',
      }),
    ).toThrow(
      expect.objectContaining({
        code: MessageImportDriverExceptionCode.TEMPORARY_ERROR,
      }),
    );
  });

  it('surfaces the server text of the failed response message', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: envelope(
          `<m:FindItemResponse><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Error"><m:MessageText>Mailbox is corrupt.</m:MessageText><m:ResponseCode>ErrorMailboxCorrupt</m:ResponseCode></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse>`,
        ),
        operation: 'FindItem',
      }),
    ).toThrow(/ErrorMailboxCorrupt/);
  });

  it('throws on a soap fault before looking at response messages', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: envelope(
          `<s:Fault><faultcode>s:VersionMismatch</faultcode><faultstring>Wrong version</faultstring></s:Fault>`,
        ),
        operation: 'FindItem',
      }),
    ).toThrow(/VersionMismatch|Wrong version/);
  });

  it('rejects a body that does not contain the expected response element', () => {
    expect(() =>
      parseEwsSoapResponse({
        xml: envelope(
          '<m:GetItemResponse><m:ResponseMessages/></m:GetItemResponse>',
        ),
        operation: 'FindItem',
      }),
    ).toThrow(/FindItemResponse/);
  });

  it('rejects malformed xml', () => {
    expect(() =>
      parseEwsSoapResponse({ xml: '<nonsense', operation: 'FindItem' }),
    ).toThrow(/parse/);
  });
});

describe('extractItems', () => {
  it('returns every Item of a multi-item response', () => {
    const response = parseEwsSoapResponse({
      xml: findItemResponse(
        '<t:Item><t:ItemId Id="AAMkAGI2" ChangeKey="DQAAABY2"/><t:Subject>Second</t:Subject></t:Item>',
      ),
      operation: 'FindItem',
    });

    expect(extractItems(response)).toHaveLength(2);
    expect(extractItems(response)[1].Subject).toBe('Second');
  });

  it('returns items named by message class, as a real Exchange replies', () => {
    // 2026-12-03 against Exchange 2016 CU: `<t:Items><t:Message>` — never `t:Item`
    const response = parseEwsSoapResponse({
      xml: envelope(
        `<m:FindItemResponse xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages"><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:RootFolder TotalItemsInView="2" IncludesLastItemInRange="false"><t:Items xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><t:Message><t:ItemId Id="AAMkAAA1" ChangeKey="CQAAABY1"/><t:ItemClass>IPM.Note</t:ItemClass><t:Subject>Re: T100</t:Subject></t:Message><t:Message><t:ItemId Id="AAMkAAA2" ChangeKey="CQAAABY2"/><t:ItemClass>IPM.Note</t:ItemClass><t:Subject>FW: T100</t:Subject></t:Message></t:Items></m:RootFolder></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse>`,
      ),
      operation: 'FindItem',
    });

    const items = extractItems(response);

    expect(items).toHaveLength(2);
    expect(readItemAttribute(items[0], 'ItemId', 'Id')).toBe('AAMkAAA1');
    expect(items[1].Subject).toBe('FW: T100');
  });

  it('returns an empty array when the server found nothing', () => {
    const response = parseEwsSoapResponse({
      xml: envelope(
        `<m:FindItemResponse><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>Success</m:ResponseCode><m:Items/></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse>`,
      ),
      operation: 'FindItem',
    });

    expect(extractItems(response)).toEqual([]);
  });
});

describe('extractFolders', () => {
  it('reads folder ids and display names from a FindFolder response', () => {
    const response = parseEwsSoapResponse({
      xml: envelope(
        `<m:FindFolderResponse><m:ResponseMessages><m:FindFolderResponseMessage ResponseClass="Success"><m:ResponseCode>Success</m:ResponseCode><m:RootFolder TotalItemsInView="2" IncludesLastItemInRange="true"><t:Folders><t:Folder><t:FolderId Id="AQAb" ChangeKey="AQAA"/><t:DisplayName>Inbox</t:DisplayName></t:Folder><t:Folder><t:FolderId Id="AQAc" ChangeKey="AQAB"/><t:DisplayName>Sent Items</t:DisplayName></t:Folder></t:Folders></m:RootFolder></m:FindFolderResponseMessage></m:ResponseMessages></m:FindFolderResponse>`,
      ),
      operation: 'FindFolder',
    });

    expect(
      extractFolders(response).map((folder) => folder.DisplayName),
    ).toEqual(['Inbox', 'Sent Items']);
  });
});

describe('extractAttachments', () => {
  it('reads base64 content out of a GetAttachment response', () => {
    const response = parseEwsSoapResponse({
      xml: envelope(
        `<m:GetAttachmentResponse><m:ResponseMessages><m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>Success</m:ResponseCode><m:Attachments><t:FileAttachment><t:AttachmentId Id="AAQ"/>t:<t:Name>report.pdf</t:Name><t:Size>1024</t:Size><t:Content>SGVsbG8=</t:Content></t:FileAttachment></m:Attachments></m:GetAttachmentResponseMessage></m:ResponseMessages></m:GetAttachmentResponse>`,
      ),
      operation: 'GetAttachment',
    });

    expect(extractAttachments(response)).toHaveLength(1);
    const [attachment] = extractAttachments(response);

    expect(attachment.Name).toBe('report.pdf');
    expect(attachment.Content).toBe('SGVsbG8=');
  });
});
