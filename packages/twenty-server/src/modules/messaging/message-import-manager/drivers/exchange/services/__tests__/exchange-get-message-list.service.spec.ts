import {
  ConnectedAccountProvider,
  MessageFolderImportPolicy,
} from 'twenty-shared/types';

import { ExchangeGetMessageListService } from '../exchange-get-message-list.service';
import { EXCHANGE_MAX_ITEMS_PER_PAGE } from '../../constants/exchange-ews.constants';

const buildFindItemResponse = (count: number): string => {
  const items = Array.from({ length: count }, (_, index) => {
    return `<t:Message><t:ItemId Id="ITEM-${index}" ChangeKey="CK"/><t:Subject>Mail ${index}</t:Subject></t:Message>`;
  }).join('');

  return `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"><s:Body><m:FindItemResponse><m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:RootFolder TotalItemsInView="${count}" IncludesLastItemInRange="true"><t:Items>${items}</t:Items></m:RootFolder></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse></s:Body></s:Envelope>`;
};

const folder = (overrides: Partial<Record<string, unknown>> = {}) =>
  ({
    id: 'folder-1',
    name: '收件箱',
    externalId: 'AQMkAD',
    isSynced: true,
    isSentFolder: false,
    parentFolderId: null,
    syncCursor: null,
    pendingSyncAction: null,
    ...overrides,
  }) as never;

const connectedAccount = {
  id: 'connected-account-1',
  provider: ConnectedAccountProvider.EXCHANGE,
  handle: 'noreply@phoenixfilters.com',
} as never;

const messageChannel = {
  messageFolderImportPolicy: MessageFolderImportPolicy.ALL_FOLDERS,
} as never;

describe('ExchangeGetMessageListService', () => {
  const exchangeClientProvider = { post: jest.fn() };
  const service = new ExchangeGetMessageListService(
    exchangeClientProvider as never,
  );

  beforeEach(() => {
    exchangeClientProvider.post.mockReset();
  });

  const findItemOffsetOf = (calls: unknown[][]): string | undefined => {
    const body = (calls[0][0] as { soapBody: string }).soapBody;

    return /Offset="(\d+)"/.exec(body)?.[1];
  };

  it('starts at the newest page when the folder has no cursor', async () => {
    exchangeClientProvider.post.mockResolvedValue(buildFindItemResponse(2));

    const [list] = await service.getMessageLists({
      connectedAccount,
      messageFolders: [folder()],
      messageChannel,
    });

    expect(findItemOffsetOf(exchangeClientProvider.post.mock.calls)).toBe('0');
    expect(list.messageExternalIds).toEqual(['ITEM-0', 'ITEM-1']);
    expect(JSON.parse(list.nextSyncCursor).offset).toBe(0);
  });

  it('walks to the next page when a full page came back', async () => {
    exchangeClientProvider.post.mockResolvedValue(
      buildFindItemResponse(EXCHANGE_MAX_ITEMS_PER_PAGE),
    );

    const [list] = await service.getMessageLists({
      connectedAccount,
      messageFolders: [
        folder({
          syncCursor: JSON.stringify({
            offset: 200,
            lastSyncAt: '2026-12-03T00:00:00.000Z',
          }),
        }),
      ],
      messageChannel,
    });

    expect(findItemOffsetOf(exchangeClientProvider.post.mock.calls)).toBe(
      '200',
    );
    expect(JSON.parse(list.nextSyncCursor).offset).toBe(
      200 + EXCHANGE_MAX_ITEMS_PER_PAGE,
    );
  });

  it('restarts at the newest page once a folder is exhausted', async () => {
    exchangeClientProvider.post.mockResolvedValue(buildFindItemResponse(3));

    const [list] = await service.getMessageLists({
      connectedAccount,
      messageFolders: [
        folder({
          syncCursor: JSON.stringify({
            offset: 400,
            lastSyncAt: '2026-12-03T00:00:00.000Z',
          }),
        }),
      ],
      messageChannel,
    });

    expect(JSON.parse(list.nextSyncCursor).offset).toBe(0);
  });

  it('only syncs opted-in folders under the SELECTED_FOLDERS policy', async () => {
    exchangeClientProvider.post.mockResolvedValue(buildFindItemResponse(1));

    const lists = await service.getMessageLists({
      connectedAccount,
      messageFolders: [
        folder({ id: 'folder-synced', isSynced: true }),
        folder({ id: 'folder-skipped', isSynced: false }),
      ],
      messageChannel: {
        messageFolderImportPolicy: MessageFolderImportPolicy.SELECTED_FOLDERS,
      } as never,
    });

    expect(lists).toHaveLength(1);
    expect(lists[0].folderId).toBe('folder-synced');
    expect(exchangeClientProvider.post).toHaveBeenCalledTimes(1);
  });
});
