# Copilot Provider

Claudian can run turns through the GitHub Copilot CLI. This page covers what you need to install, how sign-in works, what the provider can and cannot do, and where its data lives.

The Copilot provider is disabled until you turn it on.

## Requirements

- The GitHub Copilot CLI, installed by you. Claudian never bundles, downloads, or updates it.
- A CLI that speaks SDK protocol 4. Claudian bundles `@microsoft/copilot-sdk` 2.0.1, paired upstream with CLI 1.0.114. Protocol 3 CLIs cannot connect to this build.
- A GitHub account with an active Copilot subscription. **Connect Copilot** handles sign-in.
- In-app connection requires a CLI whose `login` command supports `--web-flow`. Claudian checks this capability before starting sign-in.
- The same Obsidian and desktop requirements as the rest of Claudian.

Install the CLI using [GitHub's installation instructions](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli). A global npm install works:

```bash
npm install -g @github/copilot
copilot --version
```

Claudian resolves an npm install down to the platform binary the launcher would have started, so an npm install needs its `@github/copilot-<platform>-<arch>` package present. Reinstall the CLI if that package is missing.

## Install this fork from source on a new computer

Use [krukow/claudian](https://github.com/krukow/claudian) on `main`, not the upstream repository or Community Plugins release. Install Git, desktop Obsidian 1.13.0 or newer, Node.js 24.16.0 (the version in `.node-version`; the package requires Node 24), and the separate Copilot CLI described above. The commands below use Bash, including Git Bash on Windows.

Clone into a source directory **outside your vault**, activate Node 24.16.0, and install the exact lockfile dependencies:

```bash
git clone --branch main --single-branch https://github.com/krukow/claudian.git claudian
cd claudian
node --version # Must report v24.16.0.
npm ci
```

The install script creates `.env.local` from a commented example unless running in CI. Leave it commented: do not populate a real vault path. The build's existing-vault auto-copy targets `plugins/claudian`, not the manifest ID `realclaudian`. Explicitly override any inherited `OBSIDIAN_VAULT` with a verified-nonexistent path, and confirm the build leaves it absent:

```bash
(
  set -eu
  no_vault="$PWD/.context/absent-obsidian-vault"
  if [ -e "$no_vault" ] || [ -L "$no_vault" ]; then
    printf 'Choose a nonexistent build guard path: %s\n' "$no_vault" >&2
    exit 1
  fi
  OBSIDIAN_VAULT="$no_vault" npm run build
  test ! -e "$no_vault" && test ! -L "$no_vault"
)
```

After a successful build, open the intended vault once so its `.obsidian` directory exists, then close Obsidian. Replace the placeholder below with that vault's absolute path and copy **only these three files**; do not copy the source checkout, `node_modules`, or `.env.local`:

```bash
vault="/absolute/path/to/vault"
test -d "$vault/.obsidian" &&
  mkdir -p "$vault/.obsidian/plugins/realclaudian" &&
  cp main.js manifest.json styles.css "$vault/.obsidian/plugins/realclaudian/"
```

Reopen Obsidian and enable **Claudian** under Settings > Community plugins. Open Settings > Claudian > Providers > Copilot, select **Connect Copilot**, complete browser approval if requested, and explicitly choose **Use this model**. Copying the plugin files does not connect an account or enable a model. For updates, rebuild from this fork's `main`; a Community Plugins update can replace it with upstream.

When testing an update, close Obsidian and back up the existing three plugin files and `.claudian/` first. Replace only the three plugin files. On startup, Claudian migrates session metadata and keeps legacy `.inputs.json` files unchanged. To roll back, close Obsidian, keep a copy of any new sessions, and restore both the previous plugin files and the `.claudian/` backup. Do not delete the native CLI history. A disposable vault is best for a first chat. A vault at a different path has a different Copilot home, so it cannot verify that your original conversations reopen. Built-in Collab is no longer part of Claudian; keep your Collab data and use the [standalone plugin](https://github.com/YishenTu/claudian-collab) separately.

When opening history, Claudian can display the linked file or folder path from an accepted, text-only legacy input (`context.linkedContent.path` or `context.currentNote.path`). It shows the path only when one metadata record owns the input and the input matches one native turn. The original prompt, note contents, editor, browser and canvas selections, images, and unknown fields stay in the legacy file: Claudian does not import them or send them to a provider. The native journal remains the source of the displayed messages. Deleting a chat does not delete the legacy input file.

On the new computer, install or recreate only the MCP definitions and personal/custom skills you want, then reselect them under **Resources**. They stay opt-in, and selections and repository-skill opt-outs are machine-local. Repository skills are rediscovered from the nearest Git root at the vault's physical location, not from the plugin's source checkout. Do not copy credentials, keys, or native CLI session homes from another computer; use the sign-in flows on this one. No global MCP configuration is required.

## Sign-in

Select **Connect Copilot** in Settings > Claudian > Providers > Copilot. Claudian checks existing sign-in, opens GitHub in your browser if needed, discovers your models, and asks you to confirm one. It enables Copilot after that confirmation. Once the CLI is installed, connection requires no terminal commands or API keys.

Claudian runs the CLI with a `COPILOT_HOME` of this vault's own, so this vault's agent state, plugins, and configuration stay out of your shared Copilot install. The credential itself is shared — the CLI keeps one per host in the OS keychain — but the record of which account it belongs to lives in the home it was signed in with. A vault home nobody has signed in to therefore reports itself signed out, however recently you signed in elsewhere.

The CLI performs OAuth and stores credentials in the operating system's credential store. Claudian disables plaintext token storage in this vault's private CLI settings and never requests consent for a plaintext fallback. If secure storage is unavailable, connection fails instead of writing a token into the vault. Global Copilot configuration is not modified.

The browser still requires your GitHub approval and any organization SSO step. If it did not open automatically, use **Open GitHub sign-in** in the connection window. Closing the window or selecting **Cancel** stops the pending login; the browser tab itself is left open. You can retry if authorization expires or the connection is interrupted.

## Setting it up

1. Open Settings > Claudian > Providers > Copilot and select **Connect Copilot**.
2. Complete browser approval if asked.
3. Choose a model and select **Use this model**. Copilot is enabled and the chosen model is used for new chats. Existing chats are unchanged.

After setup, the **Models** section lets you discover additional models, enable them, and drag to order them. Only selected models appear in chat; the first is the provider's default. Existing selections are preserved when you connect again. You can give models aliases and choose supported reasoning efforts.

Leave **CLI path** empty for automatic discovery. Set an absolute path only when the CLI is installed somewhere this computer's PATH does not reach. A configured path is the only one tried, so a moved or removed install fails rather than silently launching a different CLI.

## Using it

- **Chat**: pick a Copilot model in the chat model selector and send a message. Text and reasoning stream as they arrive, tool calls appear as they start and finish, and usage is reported against the model's context window. Claudian does not stop chat because of elapsed time or silence. The turn continues until it finishes, you select **Stop**, or the CLI reports an error.
- **History**: open a session from the session manager or `/sessions` to restore messages, reasoning, and tool results from Copilot's local transcript. If the CLI split the transcript into numbered journals, keep those files alongside `events.jsonl` in this vault's Copilot home. Loading history does not start the CLI, connect MCP servers, or send a model request.
- **Stop a response**: select **Stop** in the active chat's composer, or press **Esc**. Stopping during submission withdraws that prompt; stopping during a response cancels it, including an approval wait. The conversation remains available and another session's turn is not stopped. If the CLI does not release the turn even after disconnecting, the next message starts a fresh CLI and resumes the saved conversation.
- **Tools**: Copilot runs its own built-in tools with the vault as its working directory, not a filesystem sandbox. Claudian excludes tools that manage background agents or create and run workflows.
- **Approvals**: use the single **Tool approvals** dropdown to choose **Ask**, **LLM judge**, or **Allow all** under Copilot's permission settings. The choice applies to chat on this computer, not auxiliary or restricted turns. Requests without a live owning turn are refused.
- **Deleting a chat**: choose the trash button on a session row, or right-click the row and choose **Delete**. Confirm the named chat to remove it from Claudian; archiving first is not required. Stop running work and wait for any rewind to finish before deleting the chat, including work in another pane. Your notes and provider-native history remain untouched, and deletion cannot be undone in Claudian.
- **Questions**: when the CLI asks a question, Claudian shows it with the choices the CLI offered.
- **Context**: linked vault content and editor, browser or canvas selections travel with the prompt. A linked folder is a reference; it does not change the working directory or grant additional permissions.
- **Projects and messages from other sessions**: a Copilot chat can use project instructions and receive a message from another session. Its tools do not let it list, read, steer, or send messages to other sessions. Use a provider with Claudian session tools for outbound coordination.
- **Auxiliary work**: conversation titles, inline edits, and instruction refinement each run in a separate session with a ten-minute limit. Their native session data is deleted when the work finishes, and none of them ever starts an MCP server or loads a skill.
- **Skills**: an enabled skill's slash command appears in the chat command list. Repository skills are enabled by default; personal and custom skills require selection. Choosing one asks the CLI to expand it and sends the prompt it produced; your message is shown as you typed it. A message that starts with a slash but names no enabled skill is sent as ordinary text.

## Capabilities

| Feature | Copilot |
| --- | --- |
| Streaming text and reasoning | Yes |
| Tool calls with output | Yes |
| Approval prompts and questions | Yes |
| Model selection and reasoning effort | Yes |
| Custom instructions | Yes |
| Linked vault files and folders | Yes |
| Conversation titles and inline edit | Yes |
| Image attachments | No — an attached image is reported as unsent rather than dropped |
| Native history restoration | Yes — existing Claudian chats from this vault's local Copilot transcripts |
| Rewind and fork | No |
| Read or message other Claudian sessions | No; receiving a session message is supported |
| Plan mode | No |
| Subagents and background agents | No |
| Provider slash commands | Yes — the slash commands of enabled skills |
| MCP servers | Yes — selected servers in chat, plus isolated connection checks and sign-in |
| Skills | Yes — repository defaults minus opt-outs, plus selected personal/custom folders, in chat |
| Plugin selection | No — see the plugin isolation limit below |

Unsupported capabilities are not offered in Claudian's UI.

## Permission modes

- **Ask** keeps the ordinary CLI approval prompts.
- **Allow all** uses the CLI's native permission mode to let available tools run commands, read or change files including paths outside the vault, and access unrestricted network destinations and URLs without asking. It does not enable additional tools or MCP servers.
- **LLM judge** uses the native CLI's assisted approval: an affirmative recommendation may approve a request, while uncertain, excluded, failed, or managed-human-approval requests still ask you. The native judge can make additional model requests and uses its own model selection.

These preferences apply only to persistent Copilot chat with the provider-default tool policy on this computer. They do not change global Copilot CLI configuration or another computer's choice. Titles, inline edits, instruction refinement, and restricted tool policies always use Ask.

Claudian configures each created or resumed session through the native `/permissions` command, enabling only the `AUTO_APPROVAL` feature flag for LLM judge. It does not enable general experimental mode or run a custom judge. A CLI that cannot configure the requested mode fails before a turn starts rather than silently using a different mode.

## MCP servers and skills

Copilot chat can use MCP servers and skills that already exist on this computer. MCP servers and personal/custom skills require selection. If the vault is inside a Git repository, skills at that repository's root and in the vault's standard skill folders are enabled automatically, with individual opt-outs.

**How it works**

1. Open Settings > Claudian > Providers > Copilot > **Resources**.
2. Optionally add absolute paths under **Additional MCP configuration files** or **Additional skill folders**, for sources outside the standard locations.
3. The list loads automatically. Use **All**, **MCP servers**, or **Skills**, together with the text search, to narrow the list by kind, name, source, or path. Discovery reads files; it does not connect to servers or start a model turn. Saved skills cannot be changed until discovery establishes their scope. **Refresh** reads the sources again.
4. Turn on the servers and personal/custom skills you want. Repository skills are marked as enabled by default; uncheck one to disable it on this computer. Selecting a server does not sign in to it. Choices take effect on the next chat turn: the Copilot CLI is restarted when its effective resources change, and the conversation keeps its Copilot session.

Bulk buttons name their scope: **Enable all skills / Disable all skills**, **Enable all MCP servers / Disable all MCP servers**, or **Enable all resources / Disable all resources**. While searching, they become **Enable search results / Disable search results**. They apply only to the current list and leave hidden choices unchanged. Bulk enable skips conflicting duplicate names so you can choose the intended source individually. Disabling repository skills records opt-outs; re-enabling removes them. Newly added repository skills follow the default-on policy, while newly discovered MCP servers and personal/custom skills remain off.

The checkbox controls enablement, not connection status. While Copilot is enabled and has an enabled model, Claudian automatically checks selected MCP servers after Obsidian finishes loading, without requiring you to open settings. Up to three checks run concurrently in isolated temporary sessions; additional checks use available slots immediately, and each slot stays occupied until that session and its CLI process have been released, including failed-start cleanup. Checks connect and list tools without invoking tools, loading skills, sending model turns, or opening browser sign-in. This uses your existing **Remember MCP sign-ins** choice without changing it. Filtering the list never starts checks.

Each MCP row separately shows **Not checked**, **Queued**, **Checking...**, **Connected (N tools)**, **Sign-in required**, or an actionable failure. Connected requires both a native connection and a successful tool listing; zero tools is valid. A cached credential or an earlier sign-in is not enough. **Check** retries or refreshes the result without forcing sign-in. Disabled servers are not started, and skills have neither connection status nor sign-in controls. Leaving the Copilot tab keeps checks running; reopening reuses their results. Unloading Claudian cancels queued work and drains all active checks within the native operation/cleanup budgets.

Returning to Obsidian checks selected servers again if at least 15 minutes have passed since the last completed check batch. There is no periodic polling while Obsidian is idle. A newly detected authentication requirement produces one grouped notification with the affected server names and next steps. Repeated checks do not repeat that notification until the server has connected successfully and later needs authentication again. Browser sign-in still requires your action; local servers instead direct you to their source configuration. Results are point-in-time checks, not a guarantee that credentials will remain valid.

**Remember MCP sign-ins** sits immediately above the resource connection summary. It is on by default for both new and existing computers, including existing selections that have no saved choice. An explicit off choice is saved for this computer. The summary counts selected HTTP/SSE servers that still need sign-in and tells you when to turn the credential-cache option back on before using **Sign in** beside each one. A local stdio server that needs authentication instead points to its own source configuration; it has no browser sign-in button.

Changing only skills preserves completed MCP checks instead of reconnecting every server. MCP selection, credential-cache, or runtime configuration changes invalidate those results and trigger fresh checks while Copilot is enabled and a model is available. Completing Copilot setup or rediscovering an available model also starts pending checks. **Check** and **Refresh** still perform fresh checks. MCP configuration files edited outside Claudian are read on the next check; use **Refresh** to check immediately. Runtime settings wait for all active native operations to stop before committing. A failed shutdown is reported as a failed settings change rather than silently applying it; retry after addressing the failure. A cancelled check's metadata or session-opening error does not block the change once Claudian has confirmed that all of that check's owned resources were released.

After editing a skill in place, click **Refresh** to reload its native command metadata and rebuild the chat runtime without changing your selections.

Repository detection follows filesystem links and uses the nearest containing `.git` directory or worktree `.git` file at the vault's physical location, including when the vault is a subdirectory such as `repo/content`. Skill selections and opt-outs identify the same package through directory aliases. Claudian does not scan the entire repository or inherit skills from a surrounding outer repository. The automatic defaults apply without visiting settings first. A vault outside a Git repository keeps its local skills opt-in. Personal skill roots remain opt-in even if the home directory is a Git repository or a repository source links to a personal root.

### MCP sign-in

A server marked `needs-auth` needs its own authentication; allowing tool permissions does not authenticate it. Chat groups HTTP/SSE servers that need sign-in into one warning with the path back to Copilot Resources and the next steps. It does not start browser sign-in on its own or grant tools from an unauthenticated server. Local server authentication failures are reported separately with configuration guidance.

Select the HTTP/SSE server and choose **Sign in** beside it when its state is unknown or sign-in is required. **Remember MCP sign-ins** is on by default; if you turned it off, turn it back on before signing in. A disabled **Sign in** button usually means the remember option is off; the button is also unavailable for an unselected or missing server or while settings are being saved. Continue through the browser link and wait for **Signed in**. The resource row automatically checks the connection and tools again after authentication completes, not merely after the browser link is offered. Connected servers offer **Check** instead of another Sign in button. Only the chosen server participates in sign-in; it receives no model tools. Existing Copilot chat runtimes are rebuilt after successful authentication to pick up the native credential cache; retry your chat message to use the server.

Skills and local stdio servers have no Sign in control. Skills are instruction packages, not authenticated services. The native OAuth and cache-reuse flow is covered with a loopback test server; compatibility with an individual remote service still depends on that service's OAuth support.

**Microsoft Entra limitation:** Importing an MCP server's configuration does not give Claudian the interactive CLI's Microsoft authentication setup. If the runtime reports that the host must configure an Entra client ID, in-app Microsoft sign-in and automatic reauthentication are unavailable. The dialog offers **Close**, not **Try again**. Reconnecting the server in the Copilot CLI can restore cached credentials but does not add automatic renewal. If the CLI instead reports that the account broker could not validate the server's advertised OAuth scopes, ask the server administrator to check those scopes. This is a different configuration error; retrying the same request will not fix it.

Remembered credentials use the Copilot CLI's cache on this computer. The CLI normally uses the OS keychain, but may fall back to plaintext token files outside the vault if the keychain is unavailable. Persistence is on by default, not a keychain-only guarantee; only selected servers can use it, and Claudian never starts browser sign-in without an explicit user action. Turning the option off changes future runtime storage; it does not revoke or delete credentials already cached by the CLI.

Sign-in is unavailable while resource choices are being saved, and runtime-setting transitions cancel pending authorization before committing. Closing and immediately reopening sign-in waits for the previous attempt's cleanup before starting another. Once native authentication is confirmed, closing the dialog or a failed runtime refresh cannot undo it: Claudian keeps the signed-in outcome, reports any cleanup or refresh failure separately, and rechecks readiness. Failed teardown also produces a notice after the dialog closes. A later successful sign-in does not replay an earlier attempt's refresh warning, while unresolved native cleanup failures remain reportable during shutdown.

**Where Claudian looks**

| Kind | Standard locations |
| --- | --- |
| MCP configuration | `~/.copilot/mcp-config.json`, `<vault>/.mcp.json`, `<vault>/.github/mcp.json` |
| Personal skills | `~/.copilot/skills/`, `~/.agents/skills/`, `~/.claude/skills/` |
| Vault skills | `<vault>/.github/skills/`, `<vault>/.agents/skills/`, `<vault>/.claude/skills/` |
| Repository skills | `<repo>/.github/skills/`, `<repo>/.agents/skills/`, `<repo>/.claude/skills/` at the nearest containing Git root |

An MCP configuration file is the format the Copilot CLI uses: a JSON document with an `mcpServers` map, keyed by server name. A skill is a folder containing `SKILL.md`; Claudian points the CLI at the folder of the skill you selected, so its siblings are not loaded.

**What is stored, and where**

- An explicit selection is stored as a reference — the file a server is declared in plus its name, or the path of a `SKILL.md` — under this computer's own key. Repository skill opt-outs use the same host-scoped storage. Definitions, including commands, arguments, environment entries, URLs, and headers, are read fresh each time a session needs them and are never written into your settings.
- Explicit selections and opt-outs do not become another computer's choices when the vault syncs. Repository defaults are discovered independently from that computer's Git root; they are not copied into the explicit selection.
- Claudian never edits your global Copilot configuration, and never adds, removes, or rewrites a server or a skill.

**Limits worth knowing**

- Selecting a server permits connecting to it, independently of tool permissions. A session with no tools receives none of the server's tools. The skill-command discovery session uses the same effective skills as chat, with no MCP servers, tools, or model turn. It starts no CLI when no skills are enabled.
- Two enabled skill packages with the same command name are ambiguous, including repository defaults. Neither is loaded; disable competing sources under **Resources** to choose one. Chat reports the conflict, and command discovery reports an error rather than silently choosing whichever package the CLI lists first.
- An opted-out skill does not block command discovery when its file becomes unreadable. Its inventory diagnostic remains visible. An actually enabled skill that cannot be read still produces a chat warning and a command-discovery error; fix its file before refreshing commands.
- Outside isolated MCP connection checks and sign-in, resources reach chat only, and only while the turn's tools are not restricted. A read-only or otherwise narrowed turn, and every title, inline edit, and instruction-refinement run, starts no server and loads no skill.
- Environment entries and headers are passed to the CLI exactly as your configuration file spells them. There is no variable substitution or credential lookup, so a server that needs a secret needs it written literally in the file it is declared in — keep such a file outside the vault and select it as an additional source.
- URL-discovered OAuth is supported through **Sign in**. Inline `auth`, `oauth`, `oidc`, `clientId`, `clientSecret`, and `deferTools` configuration fields are not supported; Claudian reports them rather than silently dropping them.
- Only the tools a selected server actually offers are allowed, and a server's own `tools` restriction is kept. A server that is still starting is waited for while the session opens; one that failed, needs authentication, or is disabled contributes no tools and is reported on the turn rather than waited out.
- Skills a selected package did not declare — including the CLI's own built-in skills — are disabled for the session before any turn runs.
- Selecting resources never changes your permission mode. **Ask**, **Allow all**, or **LLM judge** continues to govern the requests they make.

## Data, storage, and network

- **Sent to GitHub**: your message, the context above, the system instructions Claudian builds, and the results of tools the CLI runs. Requests are made by the Copilot CLI to GitHub's Copilot service under your own subscription.
- **Local transcript**: the CLI writes `session-state/<session-id>/events.jsonl` under a per-vault `COPILOT_HOME`. The usual location is `~/Library/Application Support/Claudian/copilot/<vault-hash>` on macOS, `%LOCALAPPDATA%\Claudian\copilot\<vault-hash>` on Windows, or `$XDG_STATE_HOME/claudian/copilot/<vault-hash>` on Linux (`~/.local/state` if unset). The hash comes from the vault path. Claudian reads saved journals without changing them. It cleans up its own temporary sessions and newly created sessions that fail setup.
- **Settings**: Copilot settings live in `.claudian/claudian-settings.json` inside the vault, in plain text. Never put a token or an API key there. Obsidian can write through linked settings files or directories; use a trusted vault and verify where a linked `.claudian` directory points before saving settings.
- **Environment**: Claudian forwards a small host environment to the CLI and accepts only `LANG` and `LC_ALL` from provider settings. PATH, proxy reachability, and certificate trust come from the environment Obsidian itself runs in, because a vault syncs and can be shared. `COPILOT_HOME` and PATH are set by Claudian and cannot be overridden.
- **Switched off for every session**: CLI session telemetry (`github.telemetryEnabled: false`), the shared on-disk embedding cache, MCP apps, remote sessions and export, the cross-session store, host git operations, memory, scheduling, file hooks, additional plugin directories, and ambient instruction/configuration discovery. Only explicitly selected MCP servers and the effective skill selection reach chat; every ambient server is named and disabled before the session opens. Repository skills are supplied explicitly after filesystem discovery, not by enabling broad runtime discovery. Selected servers use the native MCP credential cache by default; turn off **Remember MCP sign-ins** to keep future credentials in memory.
- **Plugin isolation limit**: the SDK mode needed for keychain sign-in does not clear plugins already installed in this vault's `COPILOT_HOME`. Keep that home dedicated to Claudian and do not install CLI plugins into it. Plugins installed there can affect sessions even though Claudian exposes no plugin controls; disabling additional plugin directories does not disable installed plugins.

**Checking for a synced copy:** Open [your Copilot session list](https://github.com/copilot) under the same GitHub account. Compare the session's time and activity, not just its local ID: GitHub can assign a different ID. If the CLI recorded a cloud session ID, look for `mc_session_id` in `workspace.yaml` beside the journal. A missing file or search result does not prove a copy was never stored. Likewise, `remoteSteerable: false` means remote control is off; it does not rule out a read-only synced copy.

For a read-only CLI check, use `session_store_sql` with `source: "cloud"`. Look for `events` in the relevant time window and use only rows marked `_query_source = cloud`. Do not use `/share link` or `/chronicle reindex` to check: those commands can upload data. See [GitHub's guide to Copilot session data](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data).

## Install footprint

Claudian depends on `@microsoft/copilot-sdk`, which declares the native `koffi` FFI addon and optional `@microsoft/copilot-sdk-<platform>-<arch>` runtime packages. Development installs may include these assets. The plugin does not bundle or load them. It starts the CLI you installed as a separate process and communicates over standard input and output.

## Troubleshooting

**"SDK protocol version mismatch"** — this happens before sign-in. If the SDK supports `3-3` and the server reports `4`, update Claudian and reload the plugin. If the SDK supports `4-4` and the server reports `3`, update the CLI selected in Settings > Claudian > Providers > Copilot. Retrying with the same pair will not help.

**"The Copilot CLI could not be launched" / "The Copilot CLI was not found"** — the path in settings does not resolve, or nothing named `copilot` is on this computer's PATH. Fix the path in Settings > Claudian > Providers > Copilot, or clear it to let Claudian search. Do not add `COPILOT_CLI_PATH` to the provider's environment settings; that key is intentionally ignored. The path must be absolute; a relative one would be read against the vault. On Windows, point it at `copilot.exe` or at the npm install rather than at a `.cmd` launcher, and name a JavaScript entry with a lowercase `.js`.

**"The Copilot CLI is not signed in for this vault"** — select **Connect Copilot** to sign in through your browser. A shared CLI login does not necessarily initialize this vault's private state. Expired credentials and organization SSO requirements may also need browser approval.

**Browser sign-in fails or times out** — retry **Connect Copilot**, complete GitHub's approval, and check that the system credential store is available. Browser sign-in has a five-minute deadline. Claudian does not enable plaintext credential storage as a fallback.

**Checking browser sign-in support fails or times out** — no browser sign-in was attempted. Check the installed CLI version and configured path; the `login --help` capability check has a ten-second deadline. A failed check does not by itself mean the CLI version is unsupported.

**No models after clicking Discover** — the CLI answered but the account offers none. Check that the signed-in account has an active Copilot subscription and that your organization's policy does not disable every model.

**"Could not load the Copilot model catalog"** — the CLI could not be started or did not answer. Check the CLI path, run `copilot --version` in a terminal, and confirm sign-in.

**"Failed to load conversation" when opening Copilot history** — the local transcript could not be read or was malformed. Claudian preserves the conversation and native session reference so loading can be retried; it does not substitute an empty history or start a new session. Copilot transcripts are local to the computer and the vault's path, so syncing metadata or moving the vault does not move its transcript store.

**"Timed out after 30 seconds preparing selected Copilot resources"** — read **Last step** in the error. It identifies permission configuration, skill loading, a tool listing, or the MCP servers still connecting. A server that remains pending can exhaust this budget even while the CLI answers status requests; the error does not necessarily mean the whole CLI was unresponsive. Check the named server or skill configuration before retrying. Claudian still releases the unprepared session and runtime rather than leaving startup work behind.

**OAuth challenges in native logs** — an initial HTTP 401 or `needs-auth` event may be followed by automatic recovery using remembered credentials. A cold CLI can report that a server needs sign-in before cached credentials take effect. Use **Check** to confirm current readiness before signing in again; immediate readiness on every reopen is not guaranteed.

**Turns fail with a transport error** — the CLI stopped answering and was terminated. Sending the message again starts a fresh one. If it repeats, run the CLI in a terminal with the same `COPILOT_HOME` to see what it reports.

**"Copilot did not resume the session within 30 seconds"** — the new CLI did not finish reopening the saved conversation in time. Retry in the same chat; the timeout does not delete its history. Check what the interrupted turn already completed before asking it to repeat any actions.

**"Select an enabled Copilot model before starting a turn"** — no Copilot model is selected in settings. Discover the catalog and select at least one.

**A selected server or skill is reported as not found** — the configuration file or skill folder moved, or the server was renamed. The selection is kept rather than removed: fix the file, or clear the selection under Resources. Chat reports the same thing on the turn instead of running as though the resource had answered.

## Native resource smoke

Contributors can exercise the real SDK and installed CLI against synthetic skill packages, local MCP servers, and a loopback-only model fixture:

```bash
CLAUDIAN_COPILOT_RESOURCE_SMOKE_CLI_PATH="/absolute/path/to/copilot" npm run check:copilot-resources
```

This opt-in smoke uses temporary state homes and no real account credentials or model endpoint. It covers resource isolation, automatic parent-repository skills with per-skill opt-outs and personal-skill exclusion, cold resume, MCP approval decisions, native allow-all, Allow all to Ask downgrades on resident and cold-client resumes, affirmative and failed native judge recommendations, and native skill expansion; it does not deploy the plugin or exercise the Obsidian UI.

The separate native OAuth check uses a loopback authorization server, synthetic tokens, and a temporary native credential cache:

```bash
CLAUDIAN_COPILOT_RESOURCE_SMOKE_CLI_PATH="/absolute/path/to/copilot" npm run check:copilot-mcp-sign-in
```
