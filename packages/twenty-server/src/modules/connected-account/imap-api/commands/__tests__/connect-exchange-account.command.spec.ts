import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConnectedAccountProvider } from 'twenty-shared/types';

import { TwentyConfigService } from 'src/engine/core-modules/twenty-config/twenty-config.service';
import { UserWorkspaceEntity } from 'src/engine/core-modules/user-workspace/user-workspace.entity';
import { ConnectedAccountEntity } from 'src/engine/metadata-modules/connected-account/entities/connected-account.entity';
import { ConnectExchangeAccountCommand } from 'src/modules/connected-account/imap-api/commands/connect-exchange-account.command';
import { ImapSmtpCalDavApiService } from 'src/modules/connected-account/services/imap-smtp-caldav-apis.service';
import { requestEwsWithNtlm } from 'src/modules/messaging/message-import-manager/drivers/exchange/providers/ews-ntlm-transport';

jest.mock(
  'src/modules/messaging/message-import-manager/drivers/exchange/providers/ews-ntlm-transport',
  () => ({ requestEwsWithNtlm: jest.fn() }),
);

const requestEwsMock = requestEwsWithNtlm as jest.MockedFunction<
  typeof requestEwsWithNtlm
>;

const FOLDER_RESPONSE = `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <FindFolderResponse>
      <ResponseMessages>
        <FindFolderResponseMessage ResponseClass="Success">
          <ResponseCode>NoError</ResponseCode>
          <RootFolder>
            <Folders>
              <Folders>
                <Folder><t:FolderId Id="AQMk" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"/><t:DisplayName>收件箱</t:DisplayName><t:FolderClass>IPF.Note</t:FolderClass></Folder>
              </Folders>
            </Folders>
          </RootFolder>
        </FindFolderResponseMessage>
      </ResponseMessages>
    </FindFolderResponse>
  </soap:Body>
</soap:Envelope>`;

const baseOptions = {
  workspaceId: 'workspace-id',
  userWorkspaceId: 'user-workspace-id',
  handle: 'noreply@phoenixfilters.com',
  host: 'mail.phoenixfilters.com',
  username: 'noreply',
  password: 'secret',
};

describe('ConnectExchangeAccountCommand', () => {
  let command: ConnectExchangeAccountCommand;
  let upsertConnectedAccount: jest.Mock;
  let findOneUserWorkspace: jest.Mock;
  let findOneConnectedAccount: jest.Mock;

  beforeEach(async () => {
    requestEwsMock.mockReset().mockResolvedValue(FOLDER_RESPONSE);
    upsertConnectedAccount = jest.fn().mockResolvedValue('account-id');
    findOneUserWorkspace = jest
      .fn()
      .mockResolvedValue({ id: 'user-workspace-id' });
    findOneConnectedAccount = jest.fn().mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConnectExchangeAccountCommand,
        {
          provide: ImapSmtpCalDavApiService,
          useValue: { upsertConnectedAccount },
        },
        {
          provide: TwentyConfigService,
          useValue: {
            get: (key: string) =>
              key === 'IMAP_SMTP_ALLOW_SELF_SIGNED' ? true : undefined,
          },
        },
        {
          provide: getRepositoryToken(UserWorkspaceEntity),
          useValue: { findOne: findOneUserWorkspace },
        },
        {
          provide: getRepositoryToken(ConnectedAccountEntity),
          useValue: { findOne: findOneConnectedAccount },
        },
      ],
    }).compile();

    command = module.get(ConnectExchangeAccountCommand);
  });

  it('verifies EWS access before storing anything', async () => {
    await command.run([], baseOptions);

    expect(requestEwsMock).toHaveBeenCalledTimes(1);
    expect(upsertConnectedAccount).toHaveBeenCalledTimes(1);
    // the write happens only after a successful probe
    expect(requestEwsMock.mock.invocationCallOrder[0]).toBeLessThan(
      upsertConnectedAccount.mock.invocationCallOrder[0],
    );
  });

  it('stores an exchange account with both channels', async () => {
    await command.run([], baseOptions);

    const input = upsertConnectedAccount.mock.calls[0][0];

    expect(input.provider).toBe(ConnectedAccountProvider.EXCHANGE);
    expect(input.createCalendarChannel).toBe(true);
    // headless provisioning must not leave the channel in PENDING_CONFIGURATION
    expect(input.skipChannelConfiguration).toBe(true);
    expect(input.workspaceId).toBe('workspace-id');
    expect(input.userWorkspaceId).toBe('user-workspace-id');
    expect(input.connectionParameters.IMAP).toEqual({
      host: 'mail.phoenixfilters.com',
      port: 443,
      username: 'noreply',
      password: 'secret',
      connectionSecurity: 'SSL_TLS',
    });
  });

  it('reuses the existing exchange account row', async () => {
    const existing = { id: 'existing-id' } as ConnectedAccountEntity;

    findOneConnectedAccount.mockResolvedValue(existing);

    await command.run([], baseOptions);

    expect(findOneConnectedAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: ConnectedAccountProvider.EXCHANGE,
        }),
      }),
    );
    expect(upsertConnectedAccount.mock.calls[0][0].existingAccount).toBe(
      existing,
    );
  });

  it('honours --skip-test and --port', async () => {
    await command.run([], {
      ...baseOptions,
      port: '8443',
      skipTest: 'true',
    });

    expect(requestEwsMock).not.toHaveBeenCalled();
    expect(
      upsertConnectedAccount.mock.calls[0][0].connectionParameters.IMAP.port,
    ).toBe(8443);
  });

  it('does not write when the EWS probe fails', async () => {
    requestEwsMock.mockRejectedValue(new Error('EWS FindItem: 401'));

    await expect(command.run([], baseOptions)).rejects.toThrow(
      'EWS FindItem: 401',
    );
    expect(upsertConnectedAccount).not.toHaveBeenCalled();
  });

  it('rejects an unknown member', async () => {
    findOneUserWorkspace.mockResolvedValue(null);

    await expect(command.run([], baseOptions)).rejects.toThrow(
      'UserWorkspace user-workspace-id not found',
    );
    expect(upsertConnectedAccount).not.toHaveBeenCalled();
  });

  it('rejects a malformed port', async () => {
    await expect(
      command.run([], { ...baseOptions, port: 'not-a-port' }),
    ).rejects.toThrow('Invalid --port value');
  });
});
