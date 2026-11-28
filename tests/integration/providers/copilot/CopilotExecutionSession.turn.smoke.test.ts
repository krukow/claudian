// @test-ci {"native":true,"inputs":["tests/fixtures/copilot/protocol4-cli.js"]}
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import type {
  ProviderExecutionEvent,
  ProviderInteractionPort,
} from '@/core/execution';
import { CopilotExecutionBackend } from '@/providers/copilot/execution/CopilotExecutionBackend';
import { CopilotCLIResolver } from '@/providers/copilot/runtime/CopilotCLIResolver';
import type {
  CopilotSdkClient,
  CopilotSdkClientOptions,
  CopilotSDKRuntime,
} from '@/providers/copilot/sdk/CopilotSDKPort';
import { copilotSDKRuntime } from '@/providers/copilot/sdk/CopilotSDKRuntime';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';

/**
 * A `COPILOT_HOME` the Copilot CLI has already been signed in to, which opts this in.
 *
 * The same home the keychain smoke uses: the CLI records which account a home belongs to
 * inside that home, so only the operator knows which one is signed in. Without it there
 * is nothing to run a turn as, and the suite is skipped rather than failing a machine
 * that was never signed in.
 */
const signedInHome = process.env.CLAUDIAN_COPILOT_KEYCHAIN_SMOKE_HOME?.trim();

/**
 * Runs one real turn end to end: the production execution session, the real
 * `@microsoft/copilot-sdk`, and the user-installed `copilot` CLI.
 *
 * Nothing here is faked except where the CLI keeps its state. `CopilotClientFactory`
 * derives `COPILOT_HOME` from the vault, and a synthetic vault has never been signed in
 * to, so the runtime is wrapped to point the CLI at the home the operator opted in with.
 * Everything the turn then exercises — the client, the auth gate, session creation, the
 * event stream, and disposal — is the shipped path.
 *
 * `CLAUDIAN_COPILOT_SMOKE_MODEL` selects an explicit model from the account's catalog.
 *
 * The vault is a temporary directory holding one synthetic note, so no real note reaches
 * the CLI, and no token is read from the environment: sign-in comes from the CLI's own
 * credential store.
 */
const describeWhenSignedIn = signedInHome ? describe : describe.skip;

it('completes a protocol turn and reports a peer that does not support graceful shutdown', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'copilot-turn-fixture-'));
  try {
    for (const key of ['HOME', 'LOCALAPPDATA', 'XDG_STATE_HOME']) vi.stubEnv(key, home);
    const { host, settings, vault } = await createProviderHostFixture({
      overrides: { getResolvedProviderCliPath: async () => path.resolve(__dirname, '../../../fixtures/copilot/protocol4-cli.js') },
    });
    updateCopilotProviderSettings(settings, {
      discoveredModels: [{ displayName: 'Fixture', rawId: 'fixture', reasoningEfforts: [], supportsReasoning: false, supportsVision: false }],
      enabled: true, visibleModels: ['fixture'],
    });
    const questions: unknown[] = [];
    const session = new CopilotExecutionBackend(host.getRuntimeHost('copilot')).createSession({
      lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported', workingDirectory: vault.root,
      interactionPort: {
        ...refusingInteractionPort(),
        askUserQuestion: async request => {
          questions.push(request.input);
          return { interactionId: request.interactionId, answers: { 'Continue the fixture turn?': 'yes' } };
        },
      },
    });
    try {
      const events: ProviderExecutionEvent[] = [];
      const run = session.execute({
        input: [{ type: 'text', text: 'Complete the fixture turn.' }],
        configuration: { model: 'copilot/fixture', systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' } },
        signal: new AbortController().signal, toolPolicy: { kind: 'passive' },
      });
      for await (const event of run.events) events.push(event);
      expect(questions).toMatchObject([{ questions: [{ question: 'Continue the fixture turn?' }] }]);
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed', reason: 'completed' });
    } finally {
      await expect(session.dispose()).rejects.toThrow('Unhandled method runtime.shutdown');
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { force: true, recursive: true });
  }
});

describeWhenSignedIn('Copilot turn against the installed CLI', () => {
  let vaultPath = '';

  beforeAll(() => {
    vaultPath = mkdtempSync(path.join(__dirname, 'copilot-smoke-vault-'));
    writeFileSync(
      path.join(vaultPath, 'note.md'),
      '# Synthetic note\n\nThe passphrase is ARTICHOKE.\n',
      'utf8',
    );
  });

  afterAll(() => {
    if (vaultPath) {
      rmSync(vaultPath, { force: true, recursive: true });
    }
  });

  it('streams an answer and releases the runtime', async () => {
    const cliPath = new CopilotCLIResolver().resolve(undefined, '', '');
    if (!cliPath) {
      throw new Error(
        'No `copilot` CLI was found on this host, so there is no runtime to send a turn to.',
      );
    }

    const model = await discoverSmokeModel(cliPath);
    const { host, settings } = await createProviderHostFixture({
      overrides: { workingDirectory: vaultPath, getResolvedProviderCliPath: async () => cliPath },
    });
    updateCopilotProviderSettings(settings, {
      discoveredModels: [{ displayName: model, rawId: model, reasoningEfforts: [], supportsReasoning: false, supportsVision: false }],
      enabled: true, visibleModels: [model],
    });
    const backend = new CopilotExecutionBackend(host.getRuntimeHost('copilot'), { runtime: runtimeWithSignedInHome() });
    const session = backend.createSession({
      interactionPort: refusingInteractionPort(),
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
      workingDirectory: vaultPath,
    });

    try {
      const events: ProviderExecutionEvent[] = [];
      for await (const event of session.execute({
        configuration: {
          model: `copilot/${model}`,
          systemInstructions: {
            instructions: 'Answer with one word and call no tools.',
            kind: 'explicit',
            purpose: 'inline-edit',
          },
        },
        input: [{ text: 'Reply with the single word READY.', type: 'text' }],
        signal: new AbortController().signal,
        toolPolicy: { kind: 'passive' },
      }).events) {
        events.push(event);
      }

      const text = events
        .filter((event): event is Extract<typeof event, { type: 'text_delta' }> => (
          event.type === 'text_delta'
        ))
        .map(event => event.text)
        .join('');

      expect(events.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
      expect(text.trim()).toBe('READY');
    } finally {
      await session.dispose();
    }
  }, 300_000);
});

async function discoverSmokeModel(cliPath: string): Promise<string> {
  const client = await copilotSDKRuntime.createClient({
    baseDirectory: signedInHome as string,
    cliPath,
    environment: { COPILOT_HOME: signedInHome as string, PATH: process.env.PATH ?? '' },
    workingDirectory: process.cwd(),
  });
  try {
    const requestedModel = process.env.CLAUDIAN_COPILOT_SMOKE_MODEL?.trim();
    const models = await client.listModels();
    const selected = models.find(model => (
      model.policy?.state !== 'disabled'
      && (requestedModel ? model.id === requestedModel : model.id !== 'auto')
    ));
    if (!selected) {
      throw new Error(requestedModel
        ? `The requested Copilot smoke model is unavailable: ${requestedModel}`
        : 'The signed-in Copilot account offers no explicit models.');
    }
    return selected.id;
  } finally {
    await client.stop();
  }
}

/** The shipped runtime, with the CLI pointed at the home the operator signed in to. */
function runtimeWithSignedInHome(): CopilotSDKRuntime {
  return {
    createClient: (options: CopilotSdkClientOptions): Promise<CopilotSdkClient> => (
      copilotSDKRuntime.createClient({
        ...options,
        baseDirectory: signedInHome as string,
        environment: { ...options.environment, COPILOT_HOME: signedInHome as string },
      })
    ),
  };
}

/** A passive turn asks for nothing, so every interaction that arrives is refused. */
function refusingInteractionPort(): ProviderInteractionPort {
  return {
    askUserQuestion: async request => ({ answers: {}, interactionId: request.interactionId }),
    dismissInteraction: () => {},
    requestApproval: async request => ({
      value: 'reject',
      interactionId: request.interactionId,
    }),
  };
}
