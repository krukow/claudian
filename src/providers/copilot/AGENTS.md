# Copilot Provider

`src/providers/copilot/` adapts the GitHub Copilot CLI through `@microsoft/copilot-sdk` over
a stdio JSON-RPC subprocess.

The provider is reachable from `src/main.ts` and ships switched off. It streams text,
reasoning, tools, approvals, and questions for chat and for the ephemeral title, inline
edit, and instruction-refinement runs, and runs selected MCP servers and enabled skills in persistent chat. Native history restoration reads local transcripts without starting the CLI. Rewind, fork, plan mode,
images, subagents, and plugins are absent, and `capabilities.ts` says so; do not describe
them as pending here.

## Dependency Boundary

- `sdk/CopilotSdkPort.ts` is the only description of `@microsoft/copilot-sdk` the rest of the
  provider may depend on. `sdk/copilotSdkModule.ts` and `sdk/CopilotSdkRuntime.ts` are the
  only modules that import the SDK. Tests substitute a runtime through that port, so the
  SDK and the `copilot` CLI stay the only mocked boundary.
- Provider settings, models, and SDK payloads stay provider-owned until normalized into
  core contracts.

## Ownership

| Component | Owns |
| --- | --- |
| `sdk/CopilotSdkRuntime` | SDK construction, the SDK defaulting mode and what it leaves Claudian to state, the start, session-opening, and shutdown bounds, and every capability switched off for Claudian |
| `sdk/CopilotNativeBudget` | How long a cold start and any one native acquisition or release may take, and what silence means |
| `sdk/CopilotClientFactory` | CLI resolution, runtime environment, client identity, and the auth gate |
| `sdk/CopilotRuntimeError` | Failure categorization onto `ProviderExecutionErrorCategory`, and what each category leaves unusable |
| `runtime/CopilotCliResolver` | Discovering the user-installed `copilot` binary from settings and the host |
| `runtime/CopilotBrowserLogin` | Supervised browser OAuth, secure-storage policy, and login cancellation |
| `app/CopilotConnectionCoordinator` | Connect/check/login/discover/confirm state and explicit model publication |
| `ui/CopilotConnectionModal` | In-app sign-in progress, cancellation, and model confirmation |
| `runtime/CopilotAbsolutePath` | What counts as an absolute path for a CLI spawned in the vault, the canonical form of one, and whether one path lies inside another by spelling |
| `runtime/CopilotCanonicalPath` | What the host filesystem calls a path that may not exist yet, and whether one path lies inside another through the links both are reached by |
| `runtime/CopilotCliEntry` | Narrowing a discovered path to the executable the SDK is handed, and requiring it to be absolute |
| `runtime/CopilotNativeCliBinary` | Where an npm install's native platform binary lives |
| `runtime/CopilotRuntimeEnvironment` | `COPILOT_HOME` placement, the CLI process environment, and the canonical form of a configured environment |
| `runtime/CopilotModelDiscoveryService` | Its own short-lived client and the discovered catalog |
| `env/CopilotSettingsReconciler` | The runtime-input fingerprint and what a change to it invalidates |
| `models.ts` | Model id encoding, catalog normalization, reasoning efforts, context-window reading, and catalog equality |
| `settings.ts` | Persisted provider settings, their defaults, their fail-closed decoding, and the merge that leaves other layers' fields alone |
| `app/CopilotWorkspaceServices` | Publishing a discovered catalog only under the runtime it was discovered from, and only from the newest refresh, and the settings tab the provider renders |
| `execution/CopilotBuiltinTools` | The captured CLI tool catalog, its read-only, mutating, and unsupported groups, and the permission kinds a read-only turn may still reach the user with |
| `execution/CopilotRequestEncoder` | What one turn becomes: tool selection, prompt and its context, system message, directories, reasoning effort, the inputs a live session is bound to, and the input the provider cannot carry |
| `execution/CopilotEventNormalizer` | Translating the SDK event stream into provider-neutral events, and which of a delta and its aggregate carries the text |
| `execution/CopilotUsageBuilder` | Projecting a usage report onto Claudian's contract, and what counts as resident context |
| `execution/CopilotInteractionHandler` | Which turn an approval or a question belongs to, and refusing the ones no turn owns or the policy forbids |
| `execution/CopilotExecutionSession` | The client, the live native session, the lease each turn leaves behind, and every fence between them |
| `history/CopilotConversationHistoryService` | Read-only conversation hydration, native session references, and what a runtime that lost a session changes |
| `history/CopilotHistoryStore` | Vault-owned transcript lookup, validation, and historical message projection |
| `capabilities.ts` | What the provider advertises, and therefore what the UI offers |
| `registration.ts` | The provider's place in the built-in catalog, its environment key claim, and explicit title-model overrides |
| `resources/CopilotResourceSettings` | The persisted shape of a selection, and its fail-closed normalization |
| `resources/CopilotHostResources` | Which computer a selection belongs to, and the by-host write that leaves other computers alone |
| `resources/CopilotResourceInventory` | What this computer offers, where it is looked for, and which non-secret metadata a selection may be made from |
| `resources/CopilotResourceResolver` | Turning references into the definitions one session runs with, and refusing what the SDK cannot carry |
| `commands/CopilotCommandCatalog` | How a selected skill appears in the command dropdown |
| `app/CopilotCommandMetadataProbe` | The runtime a command listing owns, and the lease it deletes afterwards |
| `app/CopilotCommandLoader` | The non-secret cache identity of a command listing, and when it is stale |
| `ui/CopilotResourceSettingsSection` | The resource surface: discovery, filtering, selection, and what a failed discovery leaves alone |
| `ui/CopilotChatUIConfig` | The models, reasoning options, and context windows the chat surface reads |
| `ui/CopilotSettingsTab` | The Copilot settings surface, composed from shared settings helpers |

## Runtime Rules

- The `copilot` CLI is user-installed and mandatory. Never resolve, bundle, or distribute
  the CLI that ships inside the SDK: an unresolvable binary is a configuration failure.
- A configured CLI path is an answer, not a preference. `runtime/CopilotCliResolver` tells
  an unset path apart from one that is set and does not resolve: where this host names a
  path — or, for a host that names none, where the legacy field does — that path is the
  only one considered, and it either resolves to an entry the SDK can be handed or
  resolves to nothing. Only a path box holding nothing but whitespace lets discovery
  search the host. Falling through a broken path would run whichever `copilot` the host
  happens to have, under a path the user never named and cannot see in settings, with the
  environment and vault access Claudian builds around it — and it would hide the moved,
  renamed, or removed install that is the actual fault. The failure names both ways out:
  fix the path, or clear it to let discovery run.
- The path handed to the SDK is always absolute and normalized, whether it was configured,
  found on the host's PATH, or resolved out of an npm install. The SDK spawns the CLI with
  the vault as the working directory, so a relative path names a note, an attachment, or a
  synced folder rather than an install, and the same setting would mean a different program
  in every vault. `runtime/CopilotCliEntry` gates that before it reads anything else from
  the path; a configured path that is still relative after expansion fails closed like
  any other configured path that does not resolve, because the CLI that then ran would not
  be the one settings named. On Windows only a drive-qualified or UNC path counts, which is the
  same distinction a launcher's own references are read with: `\tools\copilot.exe` and
  `C:copilot.exe` resolve against the working directory's drive, which is the vault's.
- The SDK spawns a CLI path that ends in a lowercase `.js` through `process.execPath`,
  which under Obsidian is Electron, and anything else directly. `runtime/CopilotCliEntry`
  narrows a discovered path to one of those two shapes — resolving the npm `copilot.cmd`
  launcher to the package's JavaScript entry, rewriting a `.JS` suffix to the spelling the
  SDK recognises, and failing closed when it names nothing resolvable — and the
  environment sets `ELECTRON_RUN_AS_NODE` for the JavaScript shape.
  `isCopilotJavaScriptEntrypoint` mirrors the SDK's own lowercase test rather than
  matching without regard to case, because telling Electron to behave as Node for a path
  the SDK would launch directly only hides the failure. The suffix rewrite is allowed only
  where the filesystem identifies both spellings as one file, by device and inode:
  existence does not say that, since a case-sensitive filesystem can hold two different
  programs under the two names, and `realpath` resolves symlinks while leaving the
  spelling as given, so on macOS it reports two paths for one file. The SDK owns all agent-runtime launches. Browser login alone uses `ManagedStdioProcess` in `CopilotBrowserLogin`, because the pinned SDK cannot initiate OAuth. That exception is enforced by the spawn gate in
  `scripts/check-architecture-boundaries.test.mjs`, which reads the syntax tree rather
  than the name, so `pattern.exec(line)` passes and a real spawn does not. It reads every
  route to the module — import, re-export, `require`, dynamic `import`, and
  `process.getBuiltinModule` — and reports a specifier it cannot resolve rather than
  passing it.
- Every supported npm install lands on `@github/copilot`'s `npm-loader.js`, which only
  `spawnSync`s the platform package's native binary. The SDK owns and force-stops the
  process it started, so handing it the loader would leave it stopping a Node process
  whose native child keeps running. `runtime/CopilotNativeCliBinary` resolves
  `@github/copilot-<platform>-<arch>` the way the loader's own module resolution would —
  nested first, then outward through every `node_modules` above it — and that binary is
  what reaches the SDK. A POSIX install puts a symlink on PATH rather than the launcher,
  so the link is followed before the name is read. A Copilot install with no platform
  package fails closed; a `npm-loader.js` belonging to another package is left alone,
  because this rule is about the CLI Claudian drives. Resolving the binary rather than
  spawning it keeps agent-process ownership with the SDK. The supervised login exception must use this same resolved entry rather than the npm wrapper.
- A launcher names its target relative to the directory it lives in, through `%~dp0`,
  `%dp0%` after a `SET dp0` line, `$basedir`, or `$PSScriptRoot`, and a launcher under
  `node_modules\.bin` points at the package beside it with a parent-relative path. All of
  those shapes resolve; a reference that names no directory is accepted only inside
  `node_modules`, so a `.js` word in a comment cannot become the CLI path.
- Only the stdio transport is supported. The in-process FFI transport, the BYOK request
  forwarder, the SQLite session store, and the SDK's `runtimeArtifacts` loader are replaced with fail-closed stubs at bundle
  time by `scripts/copilotSdkBundleEnvelope.js`, which also keeps the native `koffi`
  addon out of the bundle. `sdk/CopilotSdkRuntime` is written against that envelope, so
  adding an SDK feature that reaches those modules requires revisiting it, not deleting
  it.
- The v2 SDK dispatches even the `connect` reply through `AsyncLocalStorage.run`. Never use Node async hooks in its renderer bundle: Node and Blink share the V8 continuation slot. The bundle envelope tracks the SDK's initialization callback tokens per client until response or disposal and rejects ambiguous re-entry. Workflow execution contexts are unsupported. Check both SDK imports and callback lifetimes when upgrading; do not replace all renderer imports or use a synchronous context stack.
- SDK lockfile entries use canonical public-registry URLs with verified integrity hashes. Contributor-specific registry mirrors belong in installation configuration, not the committed SDK artifact locations.
- Use `RuntimeConnection.forSpawnedStdio` with the resolved CLI, environment, vault working directory, and per-vault base directory. Omitting `runtime` lets SDK v2 select its in-process native runtime.
- The client is constructed with `mode: 'coding-agent'`, because `mode: 'empty'` is the one
  thing that writes `COPILOT_DISABLE_KEYTAR=1` into the environment the CLI is spawned
  with. The SDK writes it after the caller's own environment, so no entry can take it back
  out, and a CLI that cannot open its credential store reports itself signed out however
  recently the user signed in — leaving only the `gh` CLI or an explicit token to answer
  the auth gate, neither of which Claudian promises or owns. `github.useLoggedInUser` is stated
  for the same reason: it is what decides whether the CLI may use the sign-in it already
  has. `baseDirectory` is still checked for absoluteness before a client is built, and
  that check now matters more, not less: outside empty mode the SDK makes no persistence
  check at all, so an empty one silently leaves `COPILOT_HOME` unset — putting this
  vault's agent state in the user's shared `~/.copilot` and reading that install's plugins
  and configuration — and a relative one lands inside the notes.
- Leaving empty mode gives up every default it supplied, so `sdk/CopilotSdkRuntime` states
  each of them on every session it creates or resumes, and never at a call site: session
  telemetry, the shared on-disk embedding cache and embedding retrieval,
  MCP apps, remote sessions and remote export, the built-in session
  store, host git operations, memory, infinite sessions, scheduling, file hooks, plugin
  directories, custom instructions and their on-demand discovery, runtime configuration
  discovery, general experimental mode, the commit co-author trailer, and the runtime's own
  `environment_context` description of the host. MCP servers and skills are stated there
  too, from the caller's resources alone. Several of
  those default the other way outside empty mode, so an omission is not a smaller session
  but a coding-agent one. The port exposes none of them. MCP OAuth storage defaults to memory at the SDK boundary; resolved selected resources request native persistence by default unless the host turned it off. LLM judge enables only the native `AUTO_APPROVAL` feature flag, not general experimental mode.
- A session's installed plugins are the exception, and the reason `COPILOT_HOME` isolation
  is load-bearing rather than tidy. The SDK clears them only in empty mode, through the
  options patch it sends after create and resume, and exposes no session field for them;
  `plugins.builtinDirectories: []` clears nothing either, because the SDK only sends
  `plugins.builtin.set` when the list is non-empty. What a session loads is read from the
  runtime's `COPILOT_HOME`, where both the registry in `config.json` and the plugin cache
  live, so a per-vault directory of Claudian's own is what makes the list empty. Never
  point that directory at a shared Copilot install.
  `tests/integration/providers/copilot/copilotSdkKeychainMode.test.ts` pins all three SDK
  rules; check it when the SDK moves.
- Before publishing a created or resumed session, disable remote export and steering with `session.rpc.remote.disable()` and set `tools.filterPrecedence` to `excluded`. Omitting a filter update on resume preserves the session's existing precedence; an `excludedTools` entry must always win over `availableTools`.
- `availableTools` is required by the port rather than left to a later layer. Omitting it
  reads as "keep the CLI's own defaults", which is the ambient behaviour everything above
  exists to keep out, and the caller would not find out until a turn ran.
- Every tool policy therefore names an allow-list. A policy that restricts nothing says so
  as `builtin:*` — every builtin, and nothing an MCP server or a custom agent registered —
  rather than by staying silent, and it is the only shape that needs `excludedTools`,
  because it is the only one that would otherwise match the background-agent and workflow tools. Deny the protocol-4 workflow names as well as their factory aliases.
  The narrower policies name those families nowhere, so a second deny-list on them would
  restate one rule twice.
- The CLI does not inherit `process.env`. It receives a small forwarded base, then the
  configured entries the allow-list in `runtime/CopilotRuntimeEnvironment` names, and
  finally `COPILOT_HOME`, `PATH`, and `ELECTRON_RUN_AS_NODE`, which Claudian pins.
- What the vault may set and what only the host may set are two different lists. Proxy
  reachability and TLS trust are inherited from the host process and never configurable:
  they decide where an already-signed-in CLI sends its requests and which certificates it
  accepts, and provider settings are plain text in a vault that syncs and can be shared,
  so a `HTTPS_PROXY` or `NODE_EXTRA_CA_CERTS` entry there would be enough to route that
  CLI through someone else's proxy or make it trust someone else's certificate authority.
  The host process environment is trusted for them because it is the environment the user
  already runs Obsidian in. That leaves locale as the only configurable category, and it
  is an allow-list rather than a denial list because a denial list has to keep pace with
  every switch a CLI release adds. Adding a key to it is a security decision: it must be
  non-secret, must not choose where the CLI connects or what it trusts, must not name an
  endpoint the CLI would present a credential to, and must not make Node or Electron load
  code, attach a debugger, or change its bootstrap, because the CLI launches through
  `process.execPath`. Configured entries are matched without regard to case and written
  under the allow-list's own spelling, because Windows resolves environment variables
  that way and a second spelling would sit beside the forwarded value instead of
  replacing it.
- The host base is read without regard to case too, and for a second reason: outside
  Windows the conventional spelling of a proxy or certificate-authority variable is
  lowercase, so reading `HTTPS_PROXY` alone would drop the routing and TLS trust the host
  imposes and send an already-signed-in CLI direct. Each forwarded key reaches the CLI
  once, under the forwarded list's own spelling. Which of two coexisting spellings that
  value comes from is decided by the spellings, never by the order a host enumerates its
  environment in: the forwarded spelling itself wins whenever it carries a value, and
  otherwise the last remaining one by code unit does. An empty value is absent on both
  sides. This is about which host variable was set — it grants the vault nothing, and a
  configured proxy or CA entry is still refused however it is spelled.
- `resolveCopilotConfigurableEnvironment` is the one answer to what a configured
  environment is: the allow-listed entries under the allow-list's spelling, the last of
  two spellings winning, ordered by key. Everything that has to agree on that goes through
  it, so a caller that read the settings text instead would disagree with the process that
  was started.
- No vault setting contributes to `PATH`, at either end. `resolveCopilotTrustedPath`
  builds the CLI process PATH from the host's own resolution and the CLI Claudian
  resolved, and `runtime/CopilotCliResolver` discovers the binary through the configured
  CLI path or that same host resolution. The CLI resolves everything it runs against that
  PATH — the Node interpreter for a JavaScript entry, Git, a shell, the executables a
  turn's tools call — so a PATH typed into the vault would choose them for a CLI that is
  already signed in. An install the host cannot resolve names its CLI path explicitly;
  Obsidian's minimal GUI environment is still covered, because `getEnhancedPath` searches
  the host's own Homebrew, nvm, volta, and fnm locations.
- Nothing else reaches the CLI from either side, so every switch that would let the
  runtime act without asking — `COPILOT_ALLOW_ALL`, `COPILOT_ASSISTED_APPROVAL`, the
  `GITHUB_COPILOT_PROMPT_MODE_*` trust switches, the instruction, skill, and MCP
  discovery directories, and `COPILOT_CLI_PATH` — is refused by construction rather than
  by being named.
- Claudian owns no GitHub credential. Sign-in belongs to the CLI and its keychain entry,
  and provider environment entries are persisted in plain text inside the vault, so no
  token key is configurable. A key the provider accepts is a key it offers to store, so
  accepting a token key would be offering to keep one. Nothing here falls back to the `gh`
  CLI either: `gh` may happen to be on the host's PATH and answer for the CLI, but it is
  not what Claudian promises, and a fix that relied on it would leave every host without
  it signed out. `npm run check:copilot-keychain` proves that against a real CLI with
  every `gh` directory removed from the PATH the CLI is handed, so an authenticated answer
  can only have come out of the keychain. It runs only when
  `CLAUDIAN_COPILOT_KEYCHAIN_SMOKE_HOME` names a `COPILOT_HOME` that has been signed in
  to, and is skipped otherwise, so no automated run depends on a machine being signed in.
  Run it when the SDK, the client options, or the CLI moves: it is the only check that
  sees a keychain the SDK boundary cannot.
- `COPILOT_HOME` is a per-vault directory under the OS application-state location, keyed
  by a hash of the vault path. Copilot session state is agent data, not vault content, so
  it must never live under the vault — including under `.claudian/`.
- The settings connection flow checks the vault's own `COPILOT_HOME`, launches browser sign-in only after a user action, then verifies authentication through SDK model discovery. Authentication errors direct users to Connect Copilot, never to a shell command.
- Browser sign-in sets `storeTokenPlaintext: false` in the isolated CLI home's `settings.json`, preserving other keys, and uses pipes with closed stdin rather than a PTY so the CLI cannot obtain consent for plaintext fallback. Do not copy global account records/tokens or disable keychain. A successful process exit alone is not proof of authentication.
- That directory is always absolute, by the same rule the CLI path is held to in
  `runtime/CopilotAbsolutePath`. Every host variable it is built from — `XDG_STATE_HOME`,
  `LOCALAPPDATA`, `HOME`, `USERPROFILE`, and the temporary-location variables — is
  untrusted input that may name a relative location, and a relative `COPILOT_HOME` is
  resolved against the vault the CLI is spawned in. One that does is read as naming
  nothing and the next candidate answers: the platform's own location, then the host's
  home, then the host's temporary location, then a platform constant. Nothing is ever
  derived from the vault or the working directory, which are the two places the store may
  not be. A temporary location is last because it is the one place the store is not
  expected to survive.
- Absolute is not enough on its own: a host names locations the vault holds whenever the
  vault is opened on the home directory, or on a folder above one — `HOME`,
  `XDG_STATE_HOME`, `LOCALAPPDATA`, and the temporary variables then point back into the
  notes. Every candidate is tested against the vault with
  `isCopilotPathWithinRootThroughLinks`, and a candidate the vault holds — or is — is
  refused exactly like a relative one, so the search continues to the next host root. The
  platform constants are held to the rule too, which is why there are two of them per
  platform: a vault opened on `/tmp` falls through to `/var/tmp`, and one on `C:\Temp` to
  `C:\Windows\Temp`.
- That test asks the spelling first, and the spelling alone is enough to refuse. It is
  asked about a store Claudian has not created yet, under host locations that may name
  nothing on this machine, so a directory the vault will hold the moment it is created is
  already held. Both sides are normalized, and Windows compares without regard to case
  because that is how it resolves two spellings to one directory.
- Spelling cannot see that two names reach one place, and on a real host they routinely
  do: macOS reaches every temporary directory through `/var`, which is a link to
  `/private/var`, and a vault on an external disk or a synced folder is commonly a link
  itself. So both sides are canonicalized through `runtime/CopilotCanonicalPath` and
  compared again. `realpath` answers only for a path that exists, so the nearest existing
  ancestor is resolved and the part that does not exist yet is appended — the same
  best-effort resolution `utils/path` performs for vault-relative paths.
- Canonicalization is a parameter of `resolveCopilotHomeDirectory`, not a fixed call, so a
  host whose links this machine does not have can be stood in for. The default answers
  only for the platform the process runs on: a path spelled for another one names nothing
  here, and resolving `C:\Users\person` against a POSIX filesystem would answer with the
  working directory, which is the vault. Where either side has no canonical name — an
  unreadable root, a location that names nothing — the spelling stands, so a host that
  cannot be read never turns a refusal into consent.
- A vault opened on the filesystem root holds every location there is, so
  `resolveCopilotHomeDirectory` throws rather than answering. There is no directory left
  that keeps agent state out of the notes, and returning one inside them is the single
  thing this resolution exists to prevent; the failure says to open the vault on a folder.

## Resource Rules

- MCP servers and skills reach a session only through `CopilotSdkSessionConfig.resources`,
  which names each one. An empty map is not a replacement: the CLI still starts what its
  own `COPILOT_HOME` configuration and its plugins declare, and neither
  `enableConfigDiscovery: false` nor an empty tool list stops a server from being launched
  and authenticated. `sdk/CopilotSdkRuntime` therefore enumerates the ambient servers
  through `client.rpc.mcp.discover` before every create and resume and disables every one
  the caller did not name. An enumeration that fails opens no session, because a session
  without that list runs whatever the home holds.
- Skills are the same shape one level down. `skillDirectories` points at the selected
  package directory rather than its parent root, which would load the siblings, and the
  runtime still loads its own builtin skills whenever skills are enabled at all, so every
  loaded skill outside the selection is disabled before the session is handed back. Which
  skill a reported path belongs to is decided by spelling first and by the name the
  filesystem gives both sides second, through `runtime/CopilotCanonicalPath`: the runtime
  reports the path it reached a skill through, and on macOS every temporary directory is
  reached through `/var`, so comparing spellings alone would disable the selected skill.
- A selected server's tools are only knowable once it has connected, so the session's
  allow-list is widened after opening with the exact `mcp:<server>-<tool>` names
  `session.rpc.mcp.listTools` reports, intersected with the source config's own `tools`
  restriction. Never `mcp:*`. A server that did not connect contributes nothing and is
  reported through `resourceDiagnostics`, so a turn never runs as though it had answered.
- `resources` narrows; `availableTools` grants. An empty allow-list stays empty however
  many servers are selected, so the command-metadata probe and any other tool-free session
  connect their selected servers and receive none of their tools. Only a caller that
  already allows tools has its list widened. Do not infer a grant from the presence of a
  selection.
- Connecting a server is a process spawn and a handshake that happens while the session is
  opening, so `session.rpc.mcp.list` decides whether to wait: a `pending` server is waited
  for on the startup budget, for the same reason starting the CLI runs on it, and a
  `failed`, `needs-auth`, `disabled`, or `stopped` one is reported straight away rather
  than waited out. That state decides only whether to wait, never whether the session may
  ask — a runtime that reports no state leaves the tool listing as the authority, which
  answers for a connected server and fails with the runtime's own reason for one that is
  not. Do not turn this into a retry around `listTools`.
- Resource preparation has one startup-sized deadline covering all skills and MCP metadata operations. A failed state request is surfaced; timeout errors name the last setup operation or pending MCP servers, without treating responsive connection polling as RPC silence. Expiry cancels subsequent setup steps, cleans up the unpublished session, and terminates the client. Cleanup may delete a newly created session that never reached a caller, but never an existing session whose resume preparation failed.
- A skill command is invoked through `session.rpc.commands.invoke`, which answers with a
  prompt the caller submits. Sending `/name args` as ordinary text is not an invocation
  and must not be treated as one; the user's own message is what the turn displays.
- Only a persistent session under `provider-default` may carry
  resources. Ephemeral title, inline-edit, and instruction-refinement runs, and every
  narrowed tool policy, are resource-free by construction in
  `allowsCopilotResources`.
- Explicit selections and repository-skill opt-outs are host-scoped references, never definitions. Repository defaults are discovered independently from each computer's filesystem. Definitions are read again per turn and stay in memory. Nothing derived from
  them may reach settings, a command fingerprint, or an error message: the session
  identity names them by digest for that reason.
- Effective skills are explicit selections plus standard skill packages at the nearest containing Git root and vault-local packages inside that repository, minus per-skill opt-outs. `getEnabledCopilotSkillPaths` owns that merge. Both chat resolution and the isolated command probe must pass the vault directory to the resolver; auth and auxiliary sessions must not inherit defaults. Command availability and warmup must not use `selectedSkillPaths.length` as a gate, because repository defaults are not persisted selections.
- Resolve the vault's physical directory before walking for a Git root; compare skill selections and opt-outs by canonical package directory, without rewriting stored references. Personal skill roots retain opt-in ownership when they alias repository sources or the home directory is a Git root.
- Exclude opted-out packages before resolution reads their metadata; keep inventory diagnostics visible and do not suppress failures of enabled packages. Refuse all effective same-name skill candidates rather than relying on native listing order; use the shared package reader and duplicate-name rule across inventory and resolution.
- Inventory discovery is filesystem-only and must not mutate settings or start a runtime. Keep saved references unverified and skill changes disabled until discovery finishes. Type and text filters jointly scope bulk actions; preserve hidden choices and skip ambiguous sources when enabling. Keep resource rows keyed and update their labels and descriptions only when text changes.
- Resources are deliberately outside `computeCopilotEnvironmentHash`. Including them would
  clear the discovered model catalog and the conversation's native session on every
  toggle, neither of which a selection invalidates.
- Remembered MCP sign-ins use the native cache by default on every host, including existing host selections without a saved choice; it may fall back to plaintext token files outside the vault. A later host-scoped off choice must persist as `false`, and malformed values fail closed. This is separate from GitHub login's plaintext-storage policy. Storage mode belongs in the resource digest so changing it cold-restarts the client.
- `CopilotMcpSignInCoordinator` owns a temporary, tool-free session containing only the selected server. An authorization URL means waiting; success requires the native connected event or the documented cached-login result. Native OAuth owns token handling and reconnection; no token copying, global MCP edits, or model turns belong in this flow.
- Missing Entra host configuration is a non-retryable configuration failure, not token expiry. Match the captured native error only at `CopilotRuntimeError`; preserve its recovery classification through aggregated sign-in and cleanup failures so the modal offers Close instead of Try again. Do not copy a CLI client ID or imply that an SDK upgrade supplies CLI authentication delegation.
- Sign-in has separate native-authentication and post-authentication runtime-publication lifetimes. Provider transition hooks may cancel and drain only native authentication; waiting for the encompassing sign-in flight would deadlock its own cache-refresh transition. Revalidate consent and provider generation before each native acquisition or OAuth initiation. Confirmed authentication survives cancellation and follow-up failures, but publication still waits for owned cleanup; cancellation and disposal must propagate teardown failures even after the dialog closes. A queued reopen belongs to its cancellation revision, not the cancelled flight.
- Refresh/fencing warnings belong to one sign-in attempt. Closing captures that attempt's failure and authentication outcome rather than reading a newer attempt's state; disposal retains only actual owned-release failures, not historical refresh warnings. A later clean attempt must not erase unresolved teardown evidence or repeat unrelated warnings.
- `CopilotMcpReadinessCoordinator`, retained by workspace services, runs at most three isolated checks of selected MCP servers, including their native cleanup. Refill idle workers when checks join an active run; the shared completion promise must include those workers. Drain every active probe before reporting cancellation or transition failure, even when another release fails. Readiness comes from the typed SDK boundary: explicit native connection plus successful tools/list, including an empty list; never parse diagnostics or infer readiness from cached credentials. Each probe has no skills or available tools and respects the existing native cache selection. Settings-view disposal only unsubscribes; workspace disposal owns cancellation. Filters/rerenders must not create probes, and selection, runtime generation, configuration, and client identity fence late results.
- Completed readiness is a workspace-lifetime snapshot of MCP selection, cache choice, runtime configuration, provider enablement, and whether an enabled model is available, not model choice, skill settings, or generic execution generation. Transitions still quiesce active probes and generation-fence their results, while skill-only updates reuse completed checks. Explicit Check, Refresh, and completed OAuth force fresh probes; workspace services own sign-in follow-up even when settings are closed. Failed native quiescence remains a visible transition failure; do not restart background probes from a failed quiescence or bypass the registry's settings-commit gate.
- `src/main.ts` starts the selected, enabled Copilot workspace after layout through `initializeCopilotMcpReadiness`; other providers remain lazy. Automatic checks require an enabled provider and model, run after relevant settings changes, and recheck on focus/visibility return after a 15-minute cooldown. Do not poll while idle or launch OAuth. Group newly auth-required servers in a notice, distinguish HTTP/SSE sign-in from local configuration, and suppress repeats until a successful connection; queued/checking/error states are not authentication recovery.
- Queued/checking readiness entries and their queued requests remain generation-bound. Retire stale unfinished work in the after-transition hook even when a failed chat-lease release skipped the before-transition hook; completed snapshots retain their separate reuse identity. A late probe's configuration or client-identity mismatch may invalidate only its own generation, never a newer check's result.
- Once a cancelled readiness probe has positively observed all owned releases succeed, its stale metadata/session-operation error must not veto the new settings mutation. Keep uncancelled operation errors visible and preserve the primary failure alongside any release failure. Factory acquisition failures do not certify cleanup and remain conservative; do not infer release success from their exception.
- A selection that changes while a client is alive ends that client and resumes the same
  native session on a fresh one. An exclusion list applies where the runtime starts
  servers — a create or a cold resume — and cannot stop what the resident process is
  already running, so a resident resume would leave the previous selection's servers up. A
  cold resume replaces the explicit map outright: servers named only by the previous
  session are gone rather than inherited, and ambient sources stay suppressed because the
  list is regenerated. `execution/CopilotExecutionSession` tracks the resources its client
  was started under for exactly this; the conversation keeps its native id across the
  restart. This is proven natively, not inferred — do not weaken it to a resident resume.
- Discovery and resolution never edit what the user chose. A configuration that is
  unreadable, a server that was renamed, and a skill that was deleted are reported —
  in settings as a row that is still selected, and on a turn as a warning — rather than
  silently unselected.

## Failure and Budget Rules

- The failure category alone decides recoverability and what native state is dropped, in
  `sdk/CopilotRuntimeError`. It is decided where the failure is observed rather than by
  matching SDK message text downstream, and a transport, process-exit, or authentication
  failure drops the client so the next runtime starts fresh and re-runs the auth gate.
  `ENOENT` is read as a wrong CLI path before the process-exit shape, because a CLI that
  cannot be spawned is fixed in settings, not by retrying.
- Persistent chat has no elapsed-time or inactivity cutoff: completion, Stop, or a CLI failure ends the wait. Keep `sendAndWait` for request-correlated completion, including its event fallback. SDK 2.0.1 re-arms long timers in chunks; `Infinity` never expires and does not overflow Node's timer. The integration test advances through multiple timer chunks; rerun it when the SDK changes. Ephemeral work retains its ten-minute limit.
- Two SDK failures carry no category and no keyword the categorizer reads, so each is
  matched by its whole message shape rather than by a word in it: a bounded turn that never
  reached completion (`waiting for session.idle` or `waiting for response completion`), and `Copilot CLI not found at <path>.`, which the SDK throws
  when the path it was handed names nothing. The second is a configuration failure, not
  the transport failure its call site would otherwise report — the CLI cannot be
  reinstalled by sending the turn again. Both shapes are quoted from the SDK; an SDK
  upgrade that rewords either one silently returns it to the fallback category, so check
  them when the SDK moves. Missing-CLI messages take precedence over broad keyword matches and direct users to Claudian's CLI-path settings, not the SDK's `COPILOT_CLI_PATH` environment hint; the installed-SDK regression must stay covered.
- `CopilotClient.stop` resolves with the errors it hit rather than rejecting. A stop that
  did not do all of it — reported errors, rejected, or never answered — escalates to a
  forced stop and is reported, because the CLI was killed rather than shut down.
- A client no caller will ever be handed is always force-stopped after the graceful
  attempt, and nothing that escalation hits may replace the failure the caller is already
  being given. `abandonCopilotClient` does that for a client the factory gave up on, and
  `sdk/CopilotSdkRuntime` does it for a start that went silent; a discovery probe's own
  client is shut down for the same reason, so a failed discovery leaves no CLI running.
- Each short native acquisition — the authentication gate, the model catalog, and opening a new session — is
  bounded by the release budget in `sdk/CopilotNativeBudget`, because an acquisition
  nothing interrupts holds its caller open and holds whatever is queued behind it open
  with it. A client that arrives after the budget belongs to nobody and is released where
  it arrives: `acquireNativeWithin` carries the resource so that release has something to
  act on. Silence acquiring is the same transport failure as silence releasing, from
  `copilotNativeSilenceError`, and it drops the runtime rather than reusing state whose
  condition the CLI never reported.
- Opening a session is bounded inside `sdk/CopilotSdkRuntime` rather than by its caller,
  and the CLI that went silent on one is stopped and force-stopped there before the
  failure is raised. Ending that process is something only the module holding the client
  can do, and a client whose next call would wait out the same silence is worth nothing to
  the caller, so the layer above is handed a bounded call and a terminated CLI instead of
  an unbounded request it would wrap a second deadline around without being able to clean
  up after it. A session that arrives afterwards is disconnected where it arrives. Do not
  add a second bound at a call site.
- Starting a client and resuming a session use the longer startup budget. Resume can require replaying the saved conversation on a fresh CLI. A
  start is not a release: spawning the CLI, waiting for it to listen, and handshaking
  versions is cold work a first launch, a slow disk, or a virus scanner stretches well
  past what a running runtime would ever take to answer, and `@microsoft/copilot-sdk` allows
  thirty seconds for its own half of it. Bounding a start on the release budget would
  abandon CLIs that were about to answer.
- A shutdown is bounded inside `sdk/CopilotSdkRuntime` rather than by its caller: a client
  being stopped is discarded either way, so the SDK boundary is both enough and the only
  place that covers every caller. Do not add a second bound at a call site. The start of a
  raw SDK client is bounded there for the same reason and one more: it is the only native
  call made while that client is still private to the module, so a bound anywhere else
  would be waiting on a process it was never handed and could not stop. A start that goes
  silent kills the CLI and returns no client. `sdk/CopilotClientFactory` must await this
  result without adding another deadline: the SDK runtime still owns the CLI during
  failed-start cleanup, and an outer timeout would release readiness slots or lifecycle
  ownership before that process has stopped.
- An abort and a disconnect are left to their caller to bound, because the caller has to
  decide what a silent runtime means for a session it might still reuse. The port says so;
  do not bind them to a budget here. Read `session.rpc.abort({}).success`: SDK 2.0.1's `session.abort()` ignores a negative acknowledgement. An abort or detach acknowledgement does not settle `sendAndWait`; both releases must also wait for the outstanding native send. If neither releases the turn, retire the owning client before resuming the saved session.

## Execution Rules

- A create or a resume is bounded at the SDK boundary, which also ends the CLI that went
  silent on one. `execution/CopilotExecutionSession` therefore calls both directly: a
  second deadline here would be waiting on a process this layer was never handed and could
  not stop, and it would report a silence the boundary has already turned into a transport
  failure about a CLI that is gone. What stays is the fencing, which is a different
  question: a session that arrives for a run that was cancelled, replaced, or disposed
  while the CLI was answering is released where it arrives rather than installed. If the acquisition instead reports a client failure after Stop, retire the client before the next acquisition; the cancelled turn will not run ordinary error recovery.
- Every native acquisition a turn starts is published on the session, so disposal drains it
  instead of tearing down beside it and leaving the late client or session unowned.
  Disposal terminates because a disposed session refuses further turns.
- A cancellation and a failure recovery both release native state before ending the run
  they belong to, and both are published as one lifecycle flight. Disposal joins that
  flight, so the run ends while its listeners are still attached and whatever the release
  could not do is reported by the disposal the caller is already waiting on. Only the first
  disposal waits; every later one repeats what that first one reported.
- A turn ends exactly once. A cancellation that is followed by a failure, a late native
  answer, or a disposal does not end it a second time.
- A main-agent `session.warning` with `warningType: "policy_blocked"` can be the only refusal signal even when the send succeeds. Report the refusal for that send, not a completed turn. Keep the client usable.
- Native session data is provider-owned and read-only. The only ids this layer deletes are
  the ephemeral ones it created itself, for a lease it promised to clean up; a deletion
  that fails is retried through the next client and reported when no next client can exist.
- History hydration starts at `session-state/<sessionId>/events.jsonl` under `resolveCopilotHomeDirectory(vaultPath)`. Follow `session.journal_link` only to numbered predecessors in that session's directory; checkpoint copies are replay state, not additional chat messages. Never use provider-configured paths, another session's files, or a CLI launch. Reject escaping references, mismatched sessions, and malformed journals without deleting or resetting the conversation.
- Native aggregate events, not live deltas or the execution normalizer, are the history source. Group the main agent's text, readable reasoning, and tools between canonical user messages; exclude internal skill/agent prompts and subagent output. Return history proposals to the repository; leave incomplete historical tools non-running. Missing or unreadable journals never justify replacing a saved session ID.
- Approvals, questions, and events all carry the identity of the live session they came
  from, so a session Claudian dropped can never answer for the run that replaced it.
- Permission modes are host-scoped and apply only to persistent chat with a `provider-default` tool policy. `CopilotExecutionSession` snapshots the effective mode before asynchronous acquisition and includes it in session identity; auxiliary and restricted turns always use Ask. Approval modes never widen available or excluded tools.
- Before publishing a created or resumed session, the SDK boundary sets `experiments.flags.AUTO_APPROVAL` through `session.rpc.options.update`, then calls `session.rpc.commands.invoke({ name: 'permissions', input })`, where input is `default`, `assisted`, or `allow-all`. Generated permission RPCs are not a compatibility substitute for this native command; changing that path requires a native CLI compatibility check. Do not enable general experimental mode.
- Assisted approvals have one event-aware response owner. The SDK invokes its ordinary callback before public events and does not give the callback the event's request ID. Only while the event owner is attached in judge mode does the callback return `no-result`. Only an affirmative recommendation without a managed-human requirement may approve once. Keep request, turn, cancellation, and disposal fences, and never attribute an AI or standing approval with `approvedInteractively`.
- Input the provider cannot carry is reported on the turn rather than dropped. An image
  reaches nothing — the CLI receives a text prompt and `capabilities.ts` advertises no
  image support — so the turn says which attachments were not sent.
- Execution resolves an omitted model to the first enabled model before constructing the run, so native calls and usage share one selection. Without an enabled model it remains a configuration error, never a request for the CLI's default. Registration forwards only enabled title-model overrides; a stale Copilot-qualified title selection stays routed to Copilot and uses execution's default resolution.

## Model and Settings Rules

- Connection confirmation persists catalog, enablement, and model choices, then commits the future-chat selection only if the initiating choice is still current. These writes do not change runtime inputs and must not quiesce existing execution leases. CLI and environment edits retain the runtime-settings transition boundary.
- SDK v2 accepts arbitrary reasoning-effort strings. Keep `COPILOT_REASONING_EFFORTS` as the provider's allow-list for persisted and discovered values; do not send an unrecognized value to `setModel`.
- Keep an explicit native default of `none` unless the user chooses another supported effort. The shared `high` default selects an effort; it must not turn reasoning on for a model that advertises it off.
- Only explicitly enabled models are selectable. There is no synthetic entry, no hidden
  session model, and no provider-default fallback when the enabled list is empty.
- Persisted provider configuration is untrusted input. Every field is decoded, and an
  empty catalog is read as "not rediscovered yet" rather than as authority: a selection,
  its order, its aliases, and its reasoning preferences are retained across an
  invalidation and dropped only against a catalog that has models in it.
- `updateCopilotProviderSettings` merges into the persisted provider configuration rather
  than replacing it. That configuration is one object shared with every layer built on
  this one, so a field this module does not know about belongs to a layer that does, or to
  a newer Claudian than the vault is currently opened with.
- Read the CLI's context window as whole positive tokens. When it does not report a window, preserve the shared `UsageInfo.contextWindow` unknown value; never compute occupancy against a guessed limit.
- Catalog equality compares every field, not the id. A model whose context window,
  display name, reasoning efforts, or vision support changed is written back rather than
  hidden behind an id that stayed the same.
- The environment fingerprint in `env/CopilotSettingsReconciler` names the CLI path and
  the configured environment the CLI receives, resolved through
  `resolveCopilotConfigurableEnvironment` rather than read as settings text: the
  allow-list decides which entries exist, case decides which of two spellings is the same
  variable, and order decides which of them wins, so the text would give one identity to
  two settings that start different CLIs and two identities to settings that start the
  same one. The host-inherited base is deliberately outside it — no vault edit moves it,
  and Obsidian is restarted to change it. A change to the fingerprint clears the
  discovered catalog and invalidates live Copilot sessions.
- Model discovery uses its own short-lived client so it never contends with a chat
  session, and drops models the account policy disables. The fingerprint is captured
  before discovery starts and revalidated inside the conditional settings transaction that
  would publish the catalog, because transactions are serialized and a check made outside
  one can be outrun by an edit queued ahead of it. A catalog the user's own edits outran is
  discarded rather than persisted under inputs it was never discovered under.
- The fingerprint says what the runtime inputs are, not whether they held still, and the
  probe resolves its own CLI path and environment after the fingerprint is taken. Settings
  that changed and changed back while the CLI was answering produce the fingerprint
  discovery started under while the catalog belongs to the runtime in between, so the
  provider's execution generation — which moves once per runtime settings transition and
  never moves back — is captured and revalidated beside the fingerprint. Read that
  generation from `executionLifecycleRegistry`; a revision persisted in settings would
  duplicate it and would have to be kept correct twice.
- Neither the fingerprint nor the generation says which request an answer belongs to, so
  two refreshes running against settings that never moved both pass those checks and an
  older probe answering last would overwrite the catalog the newer one just published.
  Each refresh takes a monotonic ticket revalidated inside the same transaction: only the
  newest may publish, and a superseded one reports no change and leaves the catalog it was
  outrun by alone.
