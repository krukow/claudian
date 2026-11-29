// @test-ci {"native":true}
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { CopilotCLIResolver } from '@/providers/copilot/runtime/CopilotCLIResolver';
import { buildCopilotRuntimeEnvironment } from '@/providers/copilot/runtime/CopilotRuntimeEnvironment';
import { describeError } from '@/providers/copilot/sdk/CopilotRuntimeError';
import type { CopilotSdkClient, CopilotSdkSessionConfig } from '@/providers/copilot/sdk/CopilotSDKPort';
import { copilotSDKRuntime } from '@/providers/copilot/sdk/CopilotSDKRuntime';

import { type OAuthMcpFixture, startOAuthMcpServer } from './native-fixtures/OAuthMCPServer';

const configuredCli = process.env.CLAUDIAN_COPILOT_RESOURCE_SMOKE_CLI_PATH?.trim() ?? '';
const describeNative = configuredCli ? describe : describe.skip;

describeNative('Copilot native selected MCP sign-in', { timeout: 120_000 }, () => {
  let root = '';
  let fixture: OAuthMcpFixture | undefined;
  let client: CopilotSdkClient | undefined;

  afterEach(async () => {
    await client?.stop();
    await fixture?.close();
    client = undefined;
    fixture = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function openFixture(authorization: 'dynamic' | 'entra' = 'dynamic') {
    root = mkdtempSync(path.join(os.tmpdir(), 'claudian-mcp-oauth-'));
    const home = path.join(root, 'home');
    const vault = path.join(root, 'vault');
    mkdirSync(home);
    mkdirSync(vault);
    fixture = await startOAuthMcpServer({ authorization });
    const cliPath = new CopilotCLIResolver().resolve(undefined, configuredCli, '');
    if (!cliPath) throw new Error('Configured native CLI could not be resolved.');
    const clientOptions = {
      baseDirectory: home,
      cliPath,
      environment: {
        ...buildCopilotRuntimeEnvironment({
          baseDirectory: home, cliPath, providerEnvironment: {},
          trustedPath: path.dirname(process.execPath),
        }),
        HOME: home,
        USERPROFILE: home,
        COPILOT_DISABLE_KEYTAR: '1',
      },
      workingDirectory: vault,
    };
    const config: CopilotSdkSessionConfig = {
      availableTools: [],
      lifecycle: 'ephemeral',
      model: 'gpt-5-mini',
      onEvent: () => {},
      onPermissionRequest: async () => ({ kind: 'reject' }),
      onUserInputRequest: async () => { throw new Error('The fixture cannot answer user questions.'); },
      resources: {
        mcpServers: { 'protected-fixture': { type: 'http', url: fixture.url } },
        mcpOAuthTokenStorage: 'persistent',
        skillDirectories: [],
      },
      systemMessage: { mode: 'replace', content: 'Synthetic MCP authentication only.' },
      workingDirectory: vault,
    };
    client = await copilotSDKRuntime.createClient(clientOptions);
    return { clientOptions, config, client, fixture };
  }

  it('signs in one selected loopback server and reuses its native cache on a new client', async () => {
    const { clientOptions, config, client: started, fixture } = await openFixture();
    let connected = false;
    const session = await started.createSession({
      ...config,
      onEvent: event => {
        if (event.type === 'session.mcp_server_status_changed'
          && event.data.serverName === 'protected-fixture'
          && event.data.status === 'connected') connected = true;
      },
    });
    expect(await session.checkMcpServer('protected-fixture')).toEqual({ phase: 'needs-auth' });
    const login = await session.signInMcpServer('protected-fixture');
    if (!login.authorizationUrl) throw new Error('The fresh fixture did not request authorization.');
    expect(connected).toBe(false);
    await fixture.approve(login.authorizationUrl);
    const deadline = Date.now() + 15_000;
    while (!connected && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    expect(connected).toBe(true);
    expect(fixture.tokenExchanges).toBe(1);
    expect(await session.checkMcpServer('protected-fixture')).toEqual({
      phase: 'connected', toolCount: 1,
    });
    await started.stop();
    client = undefined;

    client = await copilotSDKRuntime.createClient(clientOptions);
    const next = await client.createSession(config);
    expect(next.resourceDiagnostics).toEqual([]);
    expect(await next.checkMcpServer('protected-fixture')).toEqual({
      phase: 'connected', toolCount: 1,
    });
    expect(await next.signInMcpServer('protected-fixture')).toEqual({});
    expect(fixture.tokenExchanges).toBe(1);
  });

  it('reports the native Entra configuration refusal without requesting browser authorization', async () => {
    const { client, config, fixture } = await openFixture('entra');
    const session = await client.createSession(config);

    const refusal = await session.signInMcpServer('protected-fixture').then(
      () => { throw new Error('The Entra fixture unexpectedly accepted sign-in.'); },
      (error: Error) => error,
    );
    expect(refusal).toMatchObject({
      category: 'configuration',
      recoverable: false,
      message: expect.stringContaining('Claudian cannot sign in to this Microsoft MCP server'),
    });
    const prefix = 'Request session.mcp.oauth.login failed with message: ';
    // The fixture has neither host registration nor a resource-qualified scope. The recovery must match the native cause.
    const recoveryByNativeCause = new Map([
      [`${prefix}Microsoft Entra authentication requires the host to configure an Entra client ID`,
        'requires Entra host configuration that this integration does not provide'],
      [`${prefix}Microsoft Entra sign-in for ${fixture.url} failed: this server's advertised scopes could not be safely validated for the account broker`,
        'Ask the server administrator to check its advertised OAuth scopes'],
    ]);
    const nativeCause = describeError(refusal.cause);
    expect([...recoveryByNativeCause.keys()]).toContain(nativeCause);
    expect(refusal.message).toContain(recoveryByNativeCause.get(nativeCause));
    expect(fixture.tokenExchanges).toBe(0);
    expect(await session.checkMcpServer('protected-fixture')).toEqual({ phase: 'needs-auth' });
  });
});
