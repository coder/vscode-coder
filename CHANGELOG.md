# Change Log

<!-- When cutting a stable release, consolidate all pre-release entries into a
     single release section and remove them. The "Unreleased" header is omitted
     from published versions since it shows up in the VS Code extension changelog
     tab and is confusing to users. Add it back between releases if needed. -->

## [v1.19.0](https://github.com/coder/vscode-coder/releases/tag/v1.19.0) 2026-12-29

### Added

- The extension is now enabled by default in the VS Code Agents window.
- `Coder: Open Workspace in Agents Window` opens a workspace in the VS Code
  Agents window, starting it first if needed. It uses the template directory
  or a recently opened folder. If neither exists, open a folder on the
  workspace in the editor first. The command appears when you're signed in and
  your editor has the Agents window.
- The Agents window connects through `~/.ssh/config`. If your editor uses a
  different SSH config file whose `coder config-ssh` options conflict with it,
  the command shows an error instead of changing how the editor connects.

### Changed

- **Breaking:** the minimum supported Coder server and Coder CLI versions are
  now both 2.34.0, the oldest release Coder still supports. Older servers and
  CLIs are rejected with an upgrade message.
- The extension reports a missing Remote SSH extension only when you try to
  open a workspace or dev container in the editor, instead of every time it
  starts.

### Fixed

- `git`, `curl`, `coder external-auth` and other tools no longer fail in
  workspace terminals because of a proxy that only your own computer can reach.
  Your local proxy settings are still used to connect, but terminals in the
  workspace no longer pick them up. If a workspace needs a proxy, set it in the
  workspace or its template. Reopen any terminals that were already open.
- On Windows, when the SSH config can't use a `~/` path, such as when `HOME` is
  set, every SSH build now resolves the Coder include to the same folder.
  Existing configs are updated the next time you connect.
- Confirmation and error dialogs, such as the one for removing all credentials,
  work when no Remote SSH extension is installed.
- Opening a stopped workspace no longer asks again whether to start it when
  another VS Code window opens at the same time.

## [v1.18.6](https://github.com/coder/vscode-coder/releases/tag/v1.18.6) 2026-12-11

### Added

- `coder.sshConfigDirectory` and `CODER_SSH_CONFIG_DIR` choose where the
  generated SSH configs are stored. Set them only if the default can't be
  written. The default is `coder.coder-remote/ssh` in `%APPDATA%` on Windows
  (`%LOCALAPPDATA%` when `%APPDATA%` is a network path), in
  `~/Library/Application Support` on macOS, and in `$XDG_DATA_HOME` or
  `~/.local/share` on Linux. If a write fails, the error names the folder and
  offers to open the setting.

### Changed

- Cancelling an OAuth sign-in no longer shows an "OAuth authentication failed"
  error.
- When a deployment redirects to another origin while fetching workspaces or
  checking your session, the error offers to sign in to that origin instead of
  showing a generic message.

### Fixed

- On Windows, editors that use an open source Remote - SSH extension, such as
  Positron, can connect to Coder workspaces again. Since v1.18.4 they failed
  when `HOME` was set or the home folder was elsewhere, such as a network
  drive. The SSH config now has one path per `Include` line.
- On Windows, connecting no longer fails when `%APPDATA%` is a network (UNC)
  path. The generated SSH configs go to `%LOCALAPPDATA%` instead.

## [v1.18.5](https://github.com/coder/vscode-coder/releases/tag/v1.18.5) 2026-12-09

### Added

- When VS Code gives up on the remote connection, the extension offers to
  create a support bundle. If the deployment can't be reached, or the offer
  closes unanswered, it offers again the next time you connect to the
  workspace, for up to a day.
- **Coder: Create Support Bundle** works while you're signed out. When it can't
  collect deployment diagnostics, it saves a local-only bundle of VS Code logs,
  telemetry, and settings instead.
- Support bundles include the VS Code window log, which records the editor's
  remote connection and reconnect attempts.
- Deployments can set `ForwardAgent` to `yes` or `no`, and `SetEnv` to plain
  `NAME=value` pairs, in their SSH config options. Before the extension applies
  a deployment's `ForwardAgent yes`, it asks once per deployment, unless you set
  `ForwardAgent` in `coder.sshConfig`.

### Changed

- Connecting fails when your deployment's SSH config options include one that
  can run commands or override Coder's managed settings, such as
  `ProxyCommand`, `Match`, or `Include`, the same as `coder config-ssh`.
- Connections to the Coder deployment prefer the post-quantum hybrid key
  exchange `X25519MLKEM768` when VS Code and the deployment support it, and
  fall back to classical key exchange otherwise.
- On Coder 2.36 and later, restarting an up-to-date workspace from the
  Workspaces panel queues the stop and start in one build, so another operation
  can't claim the workspace in between.
- When a workspace is already open in another window, **Open Without Folder**
  uses the current window if it has no folder open, instead of opening another
  window.
- Opening a dev container that is already open in another window offers the
  same choices as opening a workspace.
- Opening a folder that is already open in another window from an empty
  window, such as the one VS Code opens for a dashboard link, offers to close
  the empty window instead of leaving it behind.

### Fixed

- Support bundles include logs from Cursor Glass workspaces.
- Errors that mention a host whose name contains a TLS alert name, such as a
  redirect to `certificate_expired.example.com`, are no longer reported as
  client certificate errors and no longer run `coder.tlsCertRefreshCommand`.

## [v1.18.4](https://github.com/coder/vscode-coder/releases/tag/v1.18.4) 2026-12-03

### Security

- Deployments can no longer set SSH options that run commands on your machine
  or append lines to your files, such as `UserKnownHostsFile` or a `HostName`
  with shell syntax, or repeat an option in another case to override your
  `coder.sshConfig`
  ([GHSA-cqv4-g425-g3vc](https://github.com/coder/vscode-coder/security/advisories/GHSA-cqv4-g425-g3vc)).
- If a link that opens a workspace or dev container has an owner, workspace, or
  agent name with characters Coder names can't contain, the link is rejected
  before any prompt or request, so it can no longer send your session token to
  another path on the deployment, such as another user's workspace app
  ([GHSA-7mhv-q5fh-xhc4](https://github.com/coder/vscode-coder/security/advisories/GHSA-7mhv-q5fh-xhc4)).

### Added

- The slow-connection warning tooltip links to the networking troubleshooting
  guide. When you connect through a relay, it opens the relay section.

### Changed

- **Breaking:** of the SSH options your deployment sets, only connection
  settings such as timeouts, keepalives, and algorithms are applied. The rest,
  including options that used to stop the connection, are skipped with a
  warning. To keep any of them, add them to `coder.sshConfig`.

### Fixed

- On Linux and macOS, workspaces connect when `HOME` points somewhere other
  than your account's home directory, which is where ssh looks.
- On Windows, workspaces connect with Git for Windows ssh when your home folder
  is a network drive such as `H:\` or a UNC path and `HOME` is not set, and
  when `HOME` is in MSYS form such as `/h`.
- On Windows, workspaces connect with Windows OpenSSH 7.x, such as the one built
  into Windows Server 2019, when `HOME` points somewhere other than your user
  profile, and with every Windows OpenSSH version when `HOME` contains
  non-ASCII characters.
- In Cursor with its Remote-SSH extension 1.1.5 or later, the status bar shows
  the workspace connection's latency.
- In Cursor, and for deployments at an IPv6 address in every editor, the window
  title and recent folders label Coder workspaces as `Coder: owner∕workspace`
  instead of Remote-SSH's `SSH` label.
- When Remote-SSH's ssh does not read the Coder SSH config, a warning names the
  config files it read instead of showing a generic connection error.
- To return to an app's terminal session or see its details, click its latest
  status in the Workspaces panel or press Enter on it.
- In the workspace tree views, app statuses open on the workspace's owner and
  the agent that reported them.
- Screen readers announce the workspace name, **Agent** badge, and owner in a
  workspace row as separate items.
- Workspaces with many agents no longer scan the whole agent list for each tree
  row.
- Agent chat badges stay in place when the workspace list is briefly empty,
  without extra chat lookups. To check for chat changes, click
  **Refresh Workspaces**.
- After an unrecoverable connection error stops live updates such as agent
  metadata, **Refresh Workspaces** resumes them once access is restored.

## [v1.18.3](https://github.com/coder/vscode-coder/releases/tag/v1.18.3) 2026-11-25

> **Note:** The Coder sidebar has a new Workspaces panel, and some SSH options
> work differently. Entries marked **Breaking** tell you what changed and how to
> keep the old behavior.

### Added

- See and manage all your workspaces from the new Workspaces panel in the Coder
  sidebar:
  - Switch between your workspaces, workspaces shared with you, and, if you're
    an owner, all workspaces.
  - Find a workspace by name, owner, or template. Press `Ctrl+F` (`Cmd+F` on
    macOS) or click **Search**.
  - Spot unhealthy workspaces and agents at a glance, and see which workspaces
    have a Coder Agents chat.
  - Expand a workspace to see its agents, dev containers, app statuses, and
    agent metadata.
  - Start, stop, restart, update, and delete workspaces without leaving the
    editor. The panel asks before it deletes a workspace or interrupts the one
    you're connected to.
  - Open a workspace or a specific agent, or jump to its dashboard, sharing, or
    settings page.
  - Ping an agent, run a speed test, or collect a support bundle.
  - Keep working from the last results when your deployment can't be reached.

### Changed

- **Breaking:** the Workspaces panel replaces the My Workspaces, Shared
  Workspaces, and All Workspaces views. Prefer the old views? Choose **Switch to
  Legacy Tree Views** from the panel's **...** menu. To come back, choose
  **Switch to Workspaces Panel** from the **...** menu of **My Workspaces**. The
  sidebar switches right away, with no reload. You can also set
  `coder.workspacesPanel.enabled`.
- **Breaking:** if you have a keybinding for `coder.refreshWorkspaces`, change
  it to `coder.workspaces.refresh` (**Coder: Refresh Workspaces**), which
  refreshes every workspace view.
- The `coder.experimental.workspacesPanel` setting is gone. Use
  `coder.workspacesPanel.enabled` instead.

### Security

- **Breaking:** your deployment can no longer use SSH options to send your
  local environment variables or forward sockets from your machine, such as the
  Docker socket, to workspaces. If the deployment sets `SendEnv`, `SetEnv`,
  `User`, or `RemoteForward`, the extension skips them and shows a warning.
  Your connections keep working. If you need one of these options, add it to
  `coder.sshConfig`.
- **Breaking:** a `LocalCommand` in your SSH config no longer runs on your
  machine when you connect to a workspace. To run it, add
  `PermitLocalCommand yes` to `coder.sshConfig`.

### Fixed

- On Windows, workspaces connect again when your `HOME` folder is somewhere
  other than your user profile, such as a network drive.
- Workspaces connect when your user name or data folder path contains `%`.
- With `remote.SSH.enableRemoteCommand` turned on, a `RemoteCommand` works even
  when you set it in an `Include` file or `Match` block of your SSH config.
- Coder shows which editor you connected from, even with OpenSSH older than 7.8.
- On Devin 3.12.32 and later, workspaces connect when you use a custom SSH
  config file (`remote.devinSSH.configFile`).

## [v1.18.1](https://github.com/coder/vscode-coder/releases/tag/v1.18.1) 2026-11-18

### Security

- Deep links that repeat a query parameter now show an error instead of using
  the first value, so an encoded `&` in a value such as a folder path can no
  longer add or replace parameters like `url` or `token`
  ([GHSA-wrpj-428x-rw52](https://github.com/coder/vscode-coder/security/advisories/GHSA-wrpj-428x-rw52)).
- The extension now verifies the Coder CLI with Coder's new release signing key.
  For Coder 2.29.0 to 2.39.4, which predate the key, it uses signatures that
  ship with the extension.

### Fixed

- SSH config `Host` patterns containing regular expression characters such as
  `+`, `(` or `[` are now matched literally instead of mismatching or failing.
- Ping and speed test from an agent in the sidebar now target that agent
  instead of the workspace's first agent.
- If the workspace starts, stops, or gets a newer template version while you're
  entering parameters for an update, the update is now skipped and the
  workspace starts on its current version, the same as dismissing the prompt.

## [v1.18.0](https://github.com/coder/vscode-coder/releases/tag/v1.18.0) 2026-11-13

### Security

- Sessions, CLI credentials, SSH hosts, and the CLI binary cache are now stored
  per deployment origin (scheme, host, and port) instead of per hostname, so a
  session for `https://coder.example.com` is never sent to
  `http://coder.example.com` or to another port on that host
  ([GHSA-x24p-7cw4-4qm4](https://github.com/coder/vscode-coder/security/advisories/GHSA-x24p-7cw4-4qm4)).
- The session token and `coder.headerCommand` headers are now sent only to the
  deployment, never to a redirect target on another origin or to a
  `coder.binarySource` on another host
  ([GHSA-47qp-vp45-fhjf](https://github.com/coder/vscode-coder/security/advisories/GHSA-47qp-vp45-fhjf)).
- `http://` deployments now use the OS keyring only with Coder CLI 2.39.0 or
  later, so they can't read or sign out the session of an `https://`
  deployment on the same host. With an older CLI, the session is stored in a
  file and a notice says so
  ([GHSA-g92h-wph3-v9pm](https://github.com/coder/vscode-coder/security/advisories/GHSA-g92h-wph3-v9pm)).
- OAuth sign-in now rejects server metadata with endpoints on another origin or
  under a workspace app path (`/@user/...`), and OAuth requests no longer
  follow redirects to another origin
  ([GHSA-frg9-9vj4-2v84](https://github.com/coder/vscode-coder/security/advisories/GHSA-frg9-9vj4-2v84)).

> **Note:** HTTPS deployments on the default port keep their sessions. Any
> other origin (`http://`, or a port other than 443) needs one new sign-in and
> a fresh CLI download.

### Changed

- **Breaking:** Coder server 2.29.0 or later and Coder CLI 2.29.0 or later are
  now required. Older versions show an upgrade message. See
  [Compatibility](https://github.com/coder/vscode-coder#compatibility).
- **Breaking:** redirects to a different scheme, host, or port are no longer
  followed. With Coder CLI 2.38 or later, the extension also passes
  `--allow-redirects=false`, overriding `coder.globalFlags` and
  `CODER_ALLOW_REDIRECTS`. If your deployment URL redirects, for example after
  a domain move or from `http://` to `https://`, sign in with the new URL using
  the **Sign In to …** button.

### Fixed

- Workspace status, agent metadata, inbox notifications, and build and agent
  logs no longer miss the first message the server sends after connecting.
- WebSocket connections no longer hang when the server never completes the
  handshake. They now time out after 60 seconds and retry.
- `coder.headerCommand` output with an invalid header name now stops the
  connection with "Malformed line N from header command output". Header names
  may contain only letters, digits, and ``!#$%&'*+-.^_`|~``. A leading byte
  order mark, which PowerShell and some Windows editors add, is ignored.
- OAuth sign-in errors now appear in a dialog, so server text can't become a
  link.
- Switching to another deployment or account now cancels the previous
  session's pending requests, in local and remote windows, and canceled
  requests no longer refresh the token or show a sign-in prompt. Token
  refreshes for the same account keep pending requests running.
- A canceled OAuth token refresh no longer overwrites newer credentials.
- Setting `coder.tlsCertFile` or `coder.tlsKeyFile` no longer skips token
  sign-in, so deployments that use client certificates only for the connection
  can sign in. The extension now tries an empty token, which still works where
  the certificate signs you in, then the Coder CLI's token, then the OAuth or
  token prompt. It asks before signing you in as a different user. Submitting
  the token prompt empty also signs you in where the deployment accepts an
  empty token.
- An empty session token is no longer passed to `coder login`, which waited a
  minute for a token and then failed the connection. **Remove All** in **Coder:
  Manage Credentials** no longer signs the Coder CLI out of a deployment with
  an empty token.
- Clearing or dismissing the token prompt after entering a valid token no
  longer signs you in with an empty token.
- Startup script names, app status messages, and Coder CLI errors now appear as
  plain text in notifications. Template version messages and inbox titles keep
  their `http(s)://` links; other links appear as plain text.
- The **Open Settings** button for `coder.useKeyring` now appears only when the
  CLI fails to store your credentials.

## [v1.17.2](https://github.com/coder/vscode-coder/releases/tag/v1.17.2) 2026-10-28

### Changed

- Prefix Coder output channel lines with the full session ID instead of a
  shortened one, so it matches the ID the `coder` CLI, the agent and JetBrains
  Toolbox log and a search for it finds the session everywhere.
- API requests no longer read the `npm_config_proxy`, `npm_config_http_proxy`,
  `npm_config_https_proxy` and `npm_config_no_proxy` environment variables. Set
  `http.proxy`, `http.noProxy` or the standard `HTTP_PROXY`, `HTTPS_PROXY` and
  `NO_PROXY` variables instead.

### Fixed

- Fix a "settings changed. Reload window to apply." prompt for proxy settings
  that returned after every reload when `http.useLocalProxyConfiguration` is
  off. API requests now also keep using the local proxy settings after the
  remote connects.
- Fix API requests that kept using the old proxy after you removed `http.proxy`
  during a session.

## [v1.17.1](https://github.com/coder/vscode-coder/releases/tag/v1.17.1) 2026-10-15

### Changed

- Rename `coder.experimental.oauth` to `coder.oauth.enabled` now that OAuth is
  generally available. Existing values remain effective until the new setting is
  explicitly set in user settings. OAuth remains disabled by default.

### Fixed

- Fix "Premature close" since v1.17.0 in Positron, VSCodium and other editors
  that use the open source "Open Remote - SSH" extension (`open-remote-ssh`):
  the SSH `ProxyCommand` single-quoted `--url` and `--global-config`, and these
  editors passed the quotes to the CLI literally. `--token=` also merged with
  the next argument.
- `coder.headerCommand` now works with `open-remote-ssh` unless it contains `$`,
  a backtick, `\`, `%` or a line break.
- On Windows, a `coder.headerCommand` containing `"` was split into several
  arguments before it reached the CLI.
- On Windows, `open-remote-ssh` 0.4.0 dropped every `\` from the paths in the
  SSH `ProxyCommand`, so connections failed. Drive-letter paths are now written
  with `/`.

## [v1.17.0](https://github.com/coder/vscode-coder/releases/tag/v1.17.0) 2026-10-13

### Added

- Warn when the connected agent's startup scripts fail or time out, with
  **Show Logs** and **Open in Dashboard** actions. These failures used to appear
  only in the Coder output channel.
- Flush the buffered connection logs into the Coder output channel after several
  consecutive failed reconnect attempts, so the detail leading up to a "hangs on
  connecting" problem is captured even when the server is simply unreachable and
  the socket never reaches a terminal failure. The extension keeps retrying until
  the server is reachable again.

### Changed

- Report the editor you connect from, such as Cursor or Windsurf, to Coder
  for workspace session tracking. Requires Coder 2.38.0 or later; older
  versions keep reporting `vscode`.

### Fixed

- OAuth sign-in is offered only when the deployment enables Coder's OAuth2
  provider and allows dynamic client registration, which is off by default
  from Coder 2.37; otherwise a notice says sign-in uses a session token. OAuth
  becomes the default sign-in method in a future release, so ask your Coder
  administrator to enable them. For instructions, see
  [OAuth2 provider](https://coder.com/docs/admin/integrations/oauth2-provider).
- OAuth sign-in now works on deployments that enforce token scopes, and
  requests the permissions needed to refresh workspace external-auth links.
  Sessions missing required scopes stop refreshing and require sign-in when
  they expire.
- Preserve OAuth refresh credentials when reusing a stored token.
- Revoke OAuth tokens on logout and after successful session replacement, even
  when their scopes are outdated. Failed or canceled sign-ins do not revoke
  the stored session.
- Keep session tokens, OAuth tokens, and client secrets out of the Coder output
  channel and its buffered logs, including from failed requests.
- CLI commands and SSH connections that the extension starts ignore
  `CODER_SESSION_TOKEN` from the environment and use your stored session, so
  they no longer fail or run as a different user when that variable is set.
- Run workspace app commands as arguments to `coder ssh` instead of typing them
  into a local terminal. This requires Coder CLI v2.23.0 or later.
- Validate workspace, owner, and agent names from the deployment before using
  them in SSH hosts and paths, preserving legacy agents with underscores and
  leading or trailing hyphens.
- Reject deployment hostnames unsafe for directory names, with Windows-specific
  restrictions applied only on Windows.
- Show validation failures without rendering deployment-provided values in
  notifications; diagnostic details are available in Coder Output.
- Show the network tooltip's relay name as plain text instead of rendering
  deployment-provided markdown.
- Reject deployment URLs that contain shell metacharacters or `%` when building
  SSH commands. If an earlier version stored such a URL, or a URL with a
  non-ASCII hostname, you are asked to sign in again, and the URL is then
  stored in its ASCII form.
- Reject deployment URLs that include a username, password, query, or fragment
  when you sign in. If a proxy in front of your deployment needs credentials,
  send them with `coder.headerCommand`.
- Keep the stored URL of a deployment you are signed in to when a link names
  the same origin with a different path.
- Apply the SSH connection settings in Devin Desktop (formerly Windsurf), which
  reads them from `remote.devinSSH.*`, or `remote.windsurfSSH.*` on Windsurf
  2.0 to 2.3, instead of `remote.SSH.*`. Each editor now gets only the
  settings its Remote SSH extension reads, both on connect and in **Coder:
  Apply Recommended SSH Settings**.
- Escape glob characters in the SSH config `Include` path in a way OpenSSH for
  Windows understands, so a config directory whose path contains `*`, `?`, or
  `[` is included correctly on Windows.

## [v1.16.4](https://github.com/coder/vscode-coder/releases/tag/v1.16.4) 2026-09-23

### Added

- Add `coder.connectionLogBuffer.size` to keep recent below-level Coder output
  channel entries in memory and replay them into the channel when a connection
  fails terminally or you collect a support bundle, so Support can diagnose
  connection failures without asking you to reproduce with debug logging on. Set
  to `0` to disable.

### Fixed

- Stop retrying after an unrecoverable WebSocket close (`1002`/`1003`) and
  replay the buffered connection logs instead. Close codes never reached the
  reconnect logic, so these closes retried forever. Server-initiated normal
  closes (`1000`/`1001`) keep reconnecting.
- Repair permissions on the Windows SSH config files the extension generates,
  so connections stop failing with "Bad owner or permissions". Only you,
  SYSTEM, and Administrators keep access to them. The extension leaves your own
  SSH config untouched and needs no admin rights.
- Update a workspace in one build on Coder 2.36 and later. The connection's
  own autostart could take the build slot between the update's stop and start,
  so the workspace came back on the template version it already had.
- Ask whether to connect to the existing version when an update fails, instead
  of connecting to it with only a warning.
- Hide the Tasks panel on deployments before 2.29, which do not serve
  `/api/v2/tasks` and answered every poll with a 404.
- Remove the CLI download's progress log once the download finishes. A write
  still in flight could recreate the file after cleanup and leave it behind.

## [v1.16.3](https://github.com/coder/vscode-coder/releases/tag/v1.16.3) 2026-09-14

### Changed

- Store your session token in the OS keyring by default on macOS and Windows,
  shared with the `coder` CLI: signing in here also signs in the CLI. Requires
  Coder CLI 2.29.0 or later; Linux and older CLIs keep using a file. To opt
  out, set `coder.useKeyring` to `false`.
- Ask whether to sign the `coder` CLI out too when you sign out, or remove
  credentials with **Coder: Manage Credentials**, and the CLI shares your
  session.
- Pass `coder.useKeyring` to the CLI as `--use-keyring`, so it overrides the
  `CODER_USE_KEYRING` environment variable.
- Treat the `CODER_CONFIG_DIR` environment variable like `--global-config` in
  `coder.globalFlags`.
- Require Coder CLI 2.32.0 or later, up from 2.31.0, to sign in with the CLI's
  session or share its config directory.
- Ask before signing in with the `coder` CLI's session when it belongs to a
  different user.
- Show **Open Settings** when the CLI cannot store the token at login, and
  **Show Output** when signing out cannot remove every credential.
- Group the workspaces view's **...** menu: **Switch Deployment** and
  **Logout** first, then **Network Check**.

### Fixed

- Pass `--allow-redirects` to Coder CLI 2.38.0 or later, which otherwise
  refuses a redirected deployment URL and fails `coder login`, `coder logout`,
  and `coder ssh`.

## [v1.16.2](https://github.com/coder/vscode-coder/releases/tag/v1.16.2) 2026-08-25

### Fixed

- Reopen a workspace on the SSH host it was last opened on. v1.16.1 moved
  existing workspaces onto a host named after your editor, and an editor
  remembers a window by its full address, host included, so the workspace
  looked new: Cursor's chats, your window layout, and anything else kept per
  workspace appeared to be gone. Nothing was deleted. The host now follows the
  workspace wherever you open it from: the Coder panel, a dashboard or
  devcontainer link, or **File > Open Recent**, and whether it opens as a
  folder or as a multi-root workspace. Only a workspace you have never opened
  gets your editor's host.
- Mark the shared `coder-vscode` host as `(legacy)` in **File > Open Recent**,
  so a workspace listed on both hosts is no longer two identical lines. The
  folder picker lists each folder once.
- Look for a workspace's remote logs under the host it opens on when collecting
  a support bundle for a workspace you are not connected to. The lookup always
  used a host named after your editor, so a `remote.SSH.serverInstallPath` set
  for the shared host was missed and the bundle fell back to the default.
- Serve the shared `coder-vscode` host from one generated SSH config file
  instead of one per editor, so a connection over it always uses the CLI and
  credentials of the editor that started it. **Coder: Open Generated SSH
  Configuration File** can open that file too.

## [v1.16.1](https://github.com/coder/vscode-coder/releases/tag/v1.16.1) 2026-08-24

### Added

- Add a **Coder: Open Generated SSH Configuration File** command that opens
  this editor's generated workspace hosts file in a read-only editor. A
  connected window opens its own deployment's file; a local window asks which
  deployment to open when there are several.
- Prefix every line in the Coder output channel with a per-session ID, and
  send that same ID to your deployment and to the `coder` CLI. Searching for
  it in the logs or a support bundle picks out everything one session did,
  even when several windows are connected at once.
- Log workspace, agent, and lifecycle status changes as they happen, including
  agents that disappear. A slow or failed connection now leaves a record of
  what the workspace and its agents were doing at the time, instead of only
  the error at the end.

### Changed

- Write workspace SSH hosts to generated files under your platform's data
  directory (`coder.coder-remote/ssh`) instead of into your SSH config. Your
  config now carries only an include of that directory, which moves back to the
  top on every connection. Because ssh uses the first value it finds for each
  option, global options in your config, such as a catch-all `Host *`, no
  longer change how the extension connects. To override the generated options,
  set them in `coder.sshConfig`, which still takes precedence.
- Generate one file per editor and deployment, all behind the same include, so
  VS Code, Cursor, Windsurf, and other forks no longer overwrite one another's
  workspace hosts. Each fork keeps its own SSH host prefix, and legacy
  `coder-vscode` authorities are migrated by automatically reopening the window
  once.
- Stop aborting the connection with "Unexpected SSH Config Option". The include
  now sits at the top of your config, so the generated options always take
  effect and there is nothing left to warn about. Validation of the options
  your deployment sends is unchanged.
- The Tasks panel is deprecated. It is now titled **Coder Tasks
  (Deprecated)**, and is hidden entirely on Coder 2.35 and newer.

### Fixed

- Ignore the SSH config file setting on Antigravity and Windsurf/Devin. They
  launch ssh without pointing it at a config file, so it always reads
  `~/.ssh/config`, and honoring the setting wrote the workspace host where the
  connection never looked.
- Report a malformed response from your deployment or proxy as an error naming
  the endpoint that sent it, instead of an unrelated crash later on. Waiting on
  a workspace build now fails on a bad response rather than hanging forever.
- Stop showing stale progress in other windows waiting on the same CLI
  download.

## [v1.16.0](https://github.com/coder/vscode-coder/releases/tag/v1.16.0) 2026-08-06

### Added

- Show active deployment announcements in a megaphone status bar item, with a
  popup for announcements you haven't seen yet (respecting
  `coder.disableNotifications`; suppressed announcements highlight the status
  bar item instead). A new **Coder: View Announcements** command opens the full
  messages in a markdown preview.
- Ask for confirmation before creating a support bundle, with a summary of the
  data it collects.
- Collect the remote editor's server logs from the workspace in support
  bundles, alongside the local extension and SSH logs (requires a Coder
  2.36.0+ deployment).

### Changed

- Filter the Shared Workspaces view with the server-side `shared_with_user`
  query instead of filtering `shared:true` results on the client, so fewer
  workspaces are fetched and the view loads faster. Deployments too old to
  support the new filter now show a message explaining why instead of an
  empty list.
- Logging out now revokes the OAuth tokens at the server and warns when locally
  stored credentials could not be fully removed.
- Redact more sensitive data from HTTP logs: authorization and cookie headers
  regardless of casing, OAuth credential fields in request and response bodies,
  and headers produced by `coder.headerCommand`. Shell command output and the
  header command's output no longer appear in logs or error messages.

### Fixed

- Reject SSH options sent by the deployment that could run code or change how
  Coder connects, such as `ProxyCommand`, `LocalCommand`, and `Match`, matching
  the server's own validation of `--ssh-config-options`. One error reports
  every rejected option. Options you set yourself, in the `coder.sshConfig`
  setting or with `coder config-ssh --ssh-option`, stay allowed because your
  value takes precedence.
- Check the written SSH config the way OpenSSH reads it: option names are
  case-insensitive and the first value wins. Every unexpected value is
  reported in a single dialog.
- Ask for confirmation before a deep link connects to a deployment you have
  not logged in to before, and before a token in a link signs you in or
  switches accounts, naming the accounts involved. A link normally shows at
  most one of these prompts, and a link that signs in the same user on the
  same deployment stays silent.
- Write the SSH config to the file the active Remote-SSH extension actually
  reads. Windsurf/Devin and Antigravity renamed the `remote.SSH` settings
  section, so a custom config file set as `remote.devinSSH.configFile`,
  `remote.windsurfSSH.configFile`, or `remote.antigravitySSH.configFile` was
  ignored and the workspace host was written to `~/.ssh/config`, where those
  editors never looked.
- Apply a 60-second default timeout to REST requests, so requests hung on a
  half-open TCP connection don't stall pollers forever.
- Change `coder.binarySource`, `coder.binaryDestination`, `coder.headerCommand`,
  `coder.tlsCertFile`, `coder.tlsKeyFile`, `coder.tlsCaFile`, `coder.tlsAltHost`,
  `coder.tlsCertRefreshCommand`, `coder.proxyLogDirectory`, `coder.proxyBypass`,
  `coder.sshConfig`, `coder.sshFlags`, and `coder.globalFlags` from `machine`
  to `application` scope (still `ignoreSync`, unchanged from before). This
  keeps workspace/folder `settings.json` from overriding them (the original
  SEC-200 goal) while fixing #1032, where a `machine`-scoped value could
  revert to its default in a remote window.
- Delete the legacy file-based credentials after migrating them to secret
  storage, instead of leaving plaintext copies behind.
- Stop using saved logins that point at a different deployment than the one
  they were saved for, and warn instead of failing the connection when
  migrated file-based credentials carry such a mismatch.

## [v1.15.2](https://github.com/coder/vscode-coder/releases/tag/v1.15.2) 2026-06-30

> **Breaking:** API requests now respect `http.proxySupport: off`. Previously
> the extension applied VS Code's proxy settings (`http.proxy`, `http.noProxy`,
> `coder.proxyBypass`) to API requests even when `http.proxySupport` was `off`.
> Now `off` ignores those settings and only proxy environment variables are
> used. If you set those settings and relied on them while proxy support was
> `off`, either set `http.proxySupport` to `on` to keep using them, or move the
> values into the `HTTP_PROXY`/`HTTPS_PROXY` (from `http.proxy`) and `NO_PROXY`
> (from `http.noProxy`/`coder.proxyBypass`) environment variables.

### Fixed

- Honor `http.proxySupport: off` when deriving proxy settings for SSH and API
  connections, so VS Code's proxy settings are ignored while inherited proxy
  environment variables still apply.

## [v1.15.1](https://github.com/coder/vscode-coder/releases/tag/v1.15.1) 2026-06-26

### Added

- New **Coder: Network Check** command to run
  [`coder netcheck`](https://coder.com/docs/reference/cli/netcheck) from the
  command palette or the My Workspaces view menu. The report opens in a panel
  with an overall health banner, any warnings, a connectivity summary (UDP,
  IPv4/IPv6, NAT mapping, hairpinning, port mapping), per-region DERP/STUN
  results with latencies, and local interfaces. A View JSON action exposes the
  raw output. When a slow connection is detected, the network status bar
  tooltip also links to the network check alongside the latency test, for a
  deployment-wide view of the network path.
- Share login with the terminal `coder` CLI by setting `--global-config=<dir>`
  in `coder.globalFlags`; the extension reads file-based CLI credentials from
  that directory (requires a deployment on 2.31.0+).

### Changed

- File-based credentials are now written and cleared through `coder login` and
  `coder logout` rather than by the extension directly. The minimum supported
  Coder version is now v0.25.0.

- Workspace opens and `coder://` URI handling now log more diagnostics (target
  workspace, agent, and handoff) to make failed opens easier to trace. URI
  parameter values, including tokens, are never logged.

### Fixed

- Propagate VS Code's proxy settings (`http.proxy`, `http.noProxy`, and
  `coder.proxyBypass`) to the SSH environment as `HTTP_PROXY`/`HTTPS_PROXY`/
  `NO_PROXY`, so the `coder ssh` ProxyCommand connects through the configured
  proxy whether SSH runs as a child process or in a terminal.

## [v1.15.0](https://github.com/coder/vscode-coder/releases/tag/v1.15.0) 2026-06-12

### Added

- New **Shared Workspaces** view in the Coder sidebar that lists workspaces
  other users have shared with you, with search and refresh actions, so you
  can find and open them just like your own.
- New `coder.alternativeWebUrl` setting to open browser pages (dashboard,
  workspace pages, login) on a different URL than the one used for API, SSH,
  and CLI traffic. Useful when the API runs on a browser-restricted port
  (e.g. 7004) but the web UI is served on a standard one (e.g. 443).
- Local extension telemetry to help diagnose issues. Events are recorded on
  this machine only and never sent anywhere; payloads are bounded and never
  include raw workspace names, paths, queries, or command output. Configure
  via the new `coder.telemetry.level` setting (`local` by default, `off` to
  disable); see `coder.telemetry.local` for tunables. Every event, property,
  and measurement is documented in
  [EVENTS.md](https://github.com/coder/vscode-coder/blob/main/src/instrumentation/EVENTS.md).
  Coverage:
  - **Activation and commands**: extension activation phases and every
    `coder.*` command invocation, with durations and outcomes.
  - **Auth and deployment**: login/logout, token refresh, credential
    store/clear, recovery prompts, and session suspend/recover events.
  - **CLI**: binary resolution, download and signature verification, and
    SSH configuration, with durations and typed failure categories.
  - **Remote setup**: each phase of connecting to a workspace, from auth
    retrieval and workspace lookup through workspace and agent readiness,
    SSH config write, and connection handoff.
  - **Connections**: SSH process discovery/loss/recovery with sampled
    network stats, and reconnecting WebSocket open/drop/reconnect state
    transitions.
  - **Workspaces and HTTP**: workspace and agent state transitions with
    observed durations, start/update/open flows, and per-route
    `http.requests` rollups for HTTP health without one event per request.
- The new **Coder: Export Telemetry** command writes locally recorded
  telemetry for a selected date range to a file you choose, as a JSON array
  or an OTLP/JSON zip ready for OpenTelemetry tooling. The OTLP zip includes
  a `manifest.json` summarizing the export: date range, source file and
  event counts, per-signal record counts, and the telemetry schema version.
- **Coder: Create Support Bundle** now captures VS Code-side diagnostics in
  the bundle: a snapshot of `coder.*` and `remote.*` settings (values that
  can hold secrets are masked), recent extension and SSH proxy logs across
  sessions, and the local telemetry files, so a single bundle is usually
  enough to diagnose an issue.
- Path-like settings (`coder.binaryDestination`, `coder.tlsCertFile`,
  `coder.tlsKeyFile`, `coder.tlsCaFile`, `coder.tlsAltHost`,
  `coder.proxyLogDirectory`) and items in `coder.globalFlags` now support
  `${env:VAR}`, `${userHome}`, and a leading `~`. For `--flag=value` items
  in `coder.globalFlags`, the expansion applies to the value half, so
  `--cfg=~/coder` works.

### Changed

- The Coder CLI is now spawned directly instead of through a shell, so
  arguments reach the binary as-is. The extension no longer has to
  shell-escape values by hand. That escaping was error-prone (especially
  around `cmd.exe` on Windows) and a recurring command-injection risk
  when deployment-supplied values like workspace names or template
  parameters contained spaces, quotes, or shell metacharacters.

### Fixed

- Updating a workspace from VS Code no longer hangs when the new template
  version requires parameters. The extension now prompts for any missing
  required values through VS Code input boxes and passes them to
  `coder update` so the CLI runs non-interactively. If the CLI still asks
  for input, the update fails fast and the workspace falls back to starting
  on its existing template version with a warning, instead of stalling
  indefinitely.
- Updating a workspace on a CLI older than 2.24 (which can't run
  `coder update` non-interactively) now passes newly-required template
  parameters into the REST API fallback build, instead of silently omitting
  them and letting the server reject the build.
- Updating a workspace now re-prompts for an option or multi-select
  parameter whose stored value is no longer offered by the new template
  version, instead of carrying the stale value forward and failing the
  build. Immutable parameters without a stored value are prompted as well,
  matching the web dashboard's behavior.
- Workspaces on hostnames containing `--`, such as internationalized (IDN)
  domains with Punycode (`xn--`) labels, can now be opened from recent
  connections. The SSH authority parser previously split these names at the
  wrong separator and rejected the host as invalid.

## [v1.14.6](https://github.com/coder/vscode-coder/releases/tag/v1.14.6) 2026-05-26

### Changed

- Minimum supported VS Code lowered to 1.105 for Cursor compatibility.

### Removed

- The "Coder Chat (Experimental)" secondary sidebar and its `agents`
  experiment gate. Deeplinks that still include `chatId` continue to open
  the workspace; the parameter is now silently ignored.

### Fixed

- Sessions suspended by an mTLS or `coder.headerCommand` failure now
  auto-recover once the setting is corrected; a 401 from a mid-flight
  settings change is retried silently with the new settings and fresh
  headers instead of escalating to an interactive prompt.
- Logout, deployment switch, or dispose during an in-flight auth verify
  is no longer overwritten when the verify finishes, and no longer
  leaves stale deployment data in storage.
- Cross-window login keeps listening when the first token observed from
  another window is invalid, so a follow-up valid write still resolves
  the dialog.
- Config-change side-effects (reload prompt, recovery, reconnects) fire
  once after edits settle instead of on every event in a burst.

### Security

- Hardened the configuration scope of security-sensitive settings so that a
  malicious `.vscode/settings.json` cannot override them (SEC-200). Workspace
  and folder values are now ignored by VS Code for these settings. This closes
  a path where a workspace could redirect command execution
  (`coder.headerCommand`, `coder.tlsCertRefreshCommand`), substitute the CLI
  binary or its source (`coder.binarySource`, `coder.binaryDestination`,
  `coder.disableSignatureVerification`, `coder.enableDownloads`), inject
  CLI/SSH flags (`coder.globalFlags`, `coder.sshFlags`), swap TLS material or
  disable TLS verification (`coder.tlsCertFile`, `coder.tlsKeyFile`,
  `coder.tlsCaFile`, `coder.tlsAltHost`, `coder.insecure`), or override
  identity, networking, and credential storage (`coder.defaultUrl`,
  `coder.autologin`, `coder.useKeyring`, `coder.proxyBypass`,
  `coder.proxyLogDirectory`).
- Path-, command-, and network-dependent settings use `"scope": "machine"`
  (per-machine, not synced via Settings Sync), while user-wide preferences
  (`coder.defaultUrl`, `coder.autologin`, `coder.useKeyring`, `coder.insecure`,
  `coder.disableSignatureVerification`, `coder.enableDownloads`) use
  `"scope": "application"`, which preserves Settings Sync across your
  machines while still blocking workspace overrides. This follows VS Code's
  [recommended scope semantics](https://code.visualstudio.com/api/references/contribution-points#contributes.configuration).

## [v1.14.5](https://github.com/coder/vscode-coder/releases/tag/v1.14.5) 2026-04-30

### Added

- `coder.binaryDestination` now accepts a full file path (e.g. `/usr/bin/coder`) in addition
  to a directory. The extension checks the binary's version against the server and downloads a
  replacement when needed. When set to a directory, the simple name (`coder` / `coder.exe`) is
  tried as a fallback after the platform-specific name, so package-manager-installed CLIs work
  without symlinking.
- New **Coder: Speed Test Workspace** command to run
  [`coder speedtest`](https://coder.com/docs/reference/cli/speedtest) from the command palette or
  workspace sidebar. Choose a running workspace, optionally set the test duration, and view results
  in an interactive throughput chart with hover tooltips, a summary header, and a real-time progress
  bar while the CLI runs. A View JSON action exposes the raw output.
- New **Coder: Ping Workspace** command to run
  [`coder ping`](https://coder.com/docs/reference/cli/ping) from the command palette or workspace
  sidebar, with live connectivity diagnostics in a terminal.
- New **Coder: Create Support Bundle** command to run
  [`coder support bundle`](https://coder.com/docs/reference/cli/support_bundle) from VS Code and
  save the resulting diagnostics zip for troubleshooting. The bundle also includes VS Code-side
  logs (Remote SSH extension, SSH proxy, and extension output channels) for easier debugging.
  Available when your deployment supports support bundles.
- Coder SSH connections now default to `ServerAliveInterval=10` and `ServerAliveCountMax=3`,
  helping keep sessions alive through NATs and firewalls while detecting dead connections within
  about 30 seconds.
- New `coder.networkThreshold.latencyMs` setting (default: 250ms, set to `0` to disable) to warn
  when workspace latency stays high. The network status bar indicator turns yellow and offers quick
  actions to run **Coder: Ping Workspace** or open the setting.
- Opening a workspace that's already connected in another VS Code window now shows a prompt
  to **Duplicate Window** (preserving tabs and panels) or **Open Without Folder**, instead of
  just focusing the existing window with no way to open a second view of the same workspace.

### Fixed

- Cleanup of old/temp files in shared directories like `/usr/bin` is now scoped to the binary's
  own basename, preventing accidental removal of unrelated files.
- The **Coder: Update Workspace** flow now goes through the normal startup path for more reliable
  updates and restarts, and reconnecting to a stopped outdated workspace now offers **Start** or
  **Update and Start**.
- Outdated workspace notifications are now deferred until setup completes, so they no longer appear
  during an in-progress update.
- Workspace build logs now reliably appear in the **Coder: Workspace Build** output channel during
  startup.
- The **Coder: Workspace Build** output channel is no longer created when reconnecting to an
  already-running workspace, so the Output panel doesn't pop open empty.
- **Speed Test**, **Ping**, **Create Support Bundle**, and the app status terminal now refresh
  the stored credential file (or keyring on supported systems) before each invocation, so they
  no longer fail with a stale token after the session has been refreshed since the workspace was
  first opened. mTLS deployments continue to work with an empty token.
- Cancelling a long-running CLI command no longer surfaces as a misleading CLI failure.

## [v1.14.3](https://github.com/coder/vscode-coder/releases/tag/v1.14.3) 2026-03-30

### Added

- Coder Chat panel: delegate development tasks to AI coding agents directly from VS Code's
  sidebar. Describe a task and the agent handles workspace provisioning and execution
  automatically. Requires [Coder Agents](https://coder.com/docs/ai-coder/agents) (Early
  Access) to be enabled on your deployment.
- New `coder.disableNotifications` setting to suppress all notification prompts from the
  Coder deployment, including workspace update reminders and scheduling alerts.
- Automatically set `reconnectionGraceTime`, `serverShutdownTimeout`, and `maxReconnectionAttempts`
  on first connection to prevent disconnects during overnight workspace sleep.
- New **Coder: Apply Recommended SSH Settings** command to overwrite all recommended SSH settings at once.
- Proxy log directory now defaults to the extension's global storage when `coder.proxyLogDirectory`
  is not set, so SSH connection logs are always captured without manual configuration. Also respects
  the `CODER_SSH_LOG_DIR` environment variable as a fallback.
- SSH options from `coder config-ssh --ssh-option` are now applied to VS Code connections,
  with priority order: VS Code setting > `coder config-ssh` options > deployment config.
- Re-introduced OS keyring support for session tokens (reverted in v1.13.2), now delegating
  to the Coder CLI instead of native `@napi-rs/keyring` binaries. This keeps the credential
  format in sync with the CLI automatically.

### Fixed

- URI handler no longer falls back to the agent's `expanded_directory` when the `folder`
  query parameter is absent. An absent `folder` now opens a bare remote window, restoring
  pre-v1.10.0 behavior.
- Fixed SSH connections failing when a custom `RemoteCommand` is configured in SSH config.
- SSH connections now recover faster after laptop sleep/wake by detecting port changes
  and re-registering the label formatter.
- SSH process discovery now uses `ss` -> `netstat` -> `lsof` on Linux
  and `netstat` -> `lsof` on macOS, fixing systems where `netstat` was unavailable
  and the SSH PID could not be resolved, which broke network info display and log viewing.
- Fixed SSH config writes failing on Windows when antivirus, cloud sync software,
  or another process briefly locks the file.
- Fixed Tasks view container not showing in Cursor when not authenticated.
- `--use-keyring` and `--global-config` are now explicitly filtered from user-configured
  global CLI flags to prevent conflicts with the extension's auth mode.

### Changed

- **Breaking**: Minimum VS Code version is now 1.106.0.
- `coder.useKeyring` is now opt-in (default: false). Keyring storage requires CLI >= 2.29.0 for
  storage and logout sync, and >= 2.31.0 for syncing login from CLI to VS Code.
- Session tokens are now saved to the OS keyring at login time (when enabled and CLI >= 2.29.0),
  not only when connecting to a workspace.

## [v1.13.2](https://github.com/coder/vscode-coder/releases/tag/v1.13.2) 2026-03-05

### Fixed

- Removed OS Keyring behavior changes

## [v1.13.1](https://github.com/coder/vscode-coder/releases/tag/v1.13.1) 2026-03-04

### Added

- Session tokens are now stored in the OS keyring (Keychain on macOS, Credential Manager on
  Windows) instead of plaintext files, when using CLI >= 2.29.0. Falls back to file storage on
  Linux, older CLIs, or if the keyring write fails. Controlled via the `coder.useKeyring` setting.

### Fixed

- Fixed CLI binary downloads failing when servers or proxies compress responses unexpectedly.
- Clarified CLI download progress notification wording.

## [v1.13.0](https://github.com/coder/vscode-coder/releases/tag/v1.13.0) 2026-03-03

### Added

- Tasks panel: a new sidebar panel to create, view, and manage AI tasks directly from VS Code.
  Includes a task list with status indicators, a detail view with chat-style log streaming and
  real-time workspace build logs, and the ability to send messages or pause the agent without
  leaving the editor.
- New "Switch Deployment" command to change deployments without clearing credentials.
- New "Manage Credentials" command to view and remove stored credentials for individual deployments.

### Changed

- Logout now clears stored credentials for the current deployment.
- The workspace update confirmation button now reads "Update and Restart" to clarify that updating
  will restart the workspace.

## [v1.12.2](https://github.com/coder/vscode-coder/releases/tag/v1.12.2) 2026-01-27

### Added

- Support for VS Code's built-in proxy settings: `http.noProxy` (as fallback when `coder.proxyBypass`
  is not set), `http.proxyAuthorization`, and `http.proxyStrictSSL`.

### Fixed

- Fixed proxy scheme handling where URLs with schemes got duplicated and URLs without schemes
  were not normalized.

### Changed

- WebSocket connections are now more robust and reconnect less frequently, only when truly
  necessary, reducing unnecessary disconnections and improving stability.

## [v1.12.1](https://github.com/coder/vscode-coder/releases/tag/v1.12.1) 2026-01-23

### Fixed

- Fixed GPG signature verification failing when public keys have been reformatted.
- Fixed race conditions when multiple VS Code windows access deployments simultaneously.

### Changed

- Refined logging with clearer messages and more accurate severity levels for easier troubleshooting.

## [v1.12.0](https://github.com/coder/vscode-coder/releases/tag/v1.12.0) 2026-01-21

### Added

- Automatic TLS client certificate refresh via new `coder.tlsCertRefreshCommand` setting. Detects
  certificate errors (expired, revoked, etc.) and automatically refreshes and retries.
- OAuth 2.1 authentication support (experimental): Enable via `coder.experimental.oauth` setting.
  When connecting to an OAuth-enabled Coder deployment, you can choose between OAuth (with automatic
  token refresh) or legacy session tokens. OAuth tokens refresh automatically in the background,
  eliminating manual re-authentication.
- Multi-deployment support: The extension now remembers credentials for multiple Coder deployments.
  When you log into a different deployment, existing credentials are preserved and automatically
  restored if you log back in. Credentials sync automatically across VS Code windows.
- WebSocket connections now automatically reconnect when proxy, TLS, or header settings change
  (`coder.headerCommand`, `coder.insecure`, `coder.tlsCertFile`, `coder.tlsKeyFile`, `coder.tlsCaFile`,
  `coder.tlsAltHost`, `http.proxy`, `coder.proxyBypass`).

### Fixed

- Fixed `SetEnv` SSH config parsing and accumulation with user-defined values.
- Improved WebSocket error handling for more consistent behavior across connection failures.
- Commands now correctly appear/hide in the command palette based on login state and remote connection.
- Opening a workspace via URI (`vscode://coder.coder-remote/open?...`) now properly prompts for login
  when credentials are missing.
- Network info files are now automatically cleaned up, and the SSH process is re-detected after
  repeated failures to read network info.
- Proxy log files are now automatically cleaned up when the count exceeds 20 and the oldest files
  are more than 7 days old.

### Changed

- **Breaking**: Minimum VS Code version is now 1.95.0.

## [v1.11.6](https://github.com/coder/vscode-coder/releases/tag/v1.11.6) 2025-12-15

### Added

- Log file picker when viewing logs without an active workspace connection.

### Fixed

- Fixed false "setting changed" notifications appearing when connecting to a remote workspace.

## [v1.11.5](https://github.com/coder/vscode-coder/releases/tag/v1.11.5) 2025-12-10

### Added

- Support for paths that begin with a tilde (`~`).
- Support for `coder ssh` flag configurations through the `coder.sshFlags` setting.

### Fixed

- Fixed race condition when multiple VS Code windows download the Coder CLI binary simultaneously.
  Other windows now wait and display real-time progress instead of attempting concurrent downloads,
  preventing corruption and failures.
- Remove duplicate "Cancel" buttons on the workspace update dialog.

### Changed

- WebSocket connections now automatically reconnect on network failures, improving reliability when
  communicating with Coder deployments.
- Improved SSH process and log file discovery with better reconnect handling and support for
  VS Code forks (Cursor, Windsurf, Antigravity).

## [v1.11.4](https://github.com/coder/vscode-coder/releases/tag/v1.11.4) 2025-11-20

### Added

- Support for the `google.antigravity-remote-openssh` Remote SSH extension.

### Changed

- Improved workspace connection progress messages and enhanced the workspace build terminal
  with better log streaming. The extension now also waits for blocking startup scripts to
  complete before connecting, providing clear progress indicators during the wait.

## [v1.11.3](https://github.com/coder/vscode-coder/releases/tag/v1.11.3) 2025-10-22

### Fixed

- Fixed WebSocket connections not receiving headers from the configured header command
  (`coder.headerCommand`), which could cause authentication failures with remote workspaces.

## [v1.11.2](https://github.com/coder/vscode-coder/releases/tag/v1.11.2) 2025-10-07

### Changed

- Updated Visual Studio Marketplace badge in README to use img.shields.io service instead of vsmarketplacebadges.

## [v1.11.1](https://github.com/coder/vscode-coder/releases/tag/v1.11.1) 2025-10-07

### Fixed

- Logging in or out in one VS Code window now properly updates the authentication status in all other open windows.
- Fix an issue with JSON stringification errors occurring when logging circular objects.
- Fix resource cleanup issues that could leave lingering components after extension deactivation.

### Added

- Support for `CODER_BINARY_DESTINATION` environment variable to set CLI download location (overridden by extension setting `coder.binaryDestination` if configured).
- Search filter button to Coder Workspaces tree views for easier workspace discovery.

## [v1.11.0](https://github.com/coder/vscode-coder/releases/tag/v1.11.0) 2025-09-24

### Changed

- Always enable verbose (`-v`) flag when a log directory is configured (`coder.proxyLogDirectory`).
- Automatically start a workspace without prompting if it is explicitly opened but not running.

### Added

- Add support for CLI global flag configurations through the `coder.globalFlags` setting.
- Add logging for all REST traffic. Verbosity is configurable via `coder.httpClientLogLevel` (`none`, `basic`, `headers`, `body`).
- Add lifecycle logs for WebSocket creation, errors, and closures.
- Include UUIDs in REST and WebSocket logs to correlate events and measure duration.

## [1.10.1](https://github.com/coder/vscode-coder/releases/tag/v1.10.1) 2025-08-13

### Fixed

- The signature download fallback now uses only major.minor.patch without any
  extra labels (like the hash), since the releases server does not include those
  labels with its artifacts.

## [v1.10.0](https://github.com/coder/vscode-coder/releases/tag/v1.10.0) 2025-08-05

### Changed

- Coder output panel enhancements: all log entries now include timestamps, and
  you can filter messages by log level in the panel.

### Added

- Update `/openDevContainer` to support all dev container features when hostPath
  and configFile are provided.
- Add `coder.disableUpdateNotifications` setting to disable workspace template
  update notifications.
- Consistently use the same session for each agent. Previously, depending on how
  you connected, it could be possible to get two different sessions for an
  agent. Existing connections may still have this problem; only new connections
  are fixed.
- Add an agent metadata monitor status bar item, so you can view your active
  agent metadata at a glance.
- Add binary signature verification. This can be disabled with
  `coder.disableSignatureVerification` if you purposefully run a binary that is
  not signed by Coder (for example a binary you built yourself).

## [v1.9.2](https://github.com/coder/vscode-coder/releases/tag/v1.9.2) 2025-06-25

### Fixed

- Use `--header-command` properly when starting a workspace.

- Handle `agent` parameter when opening workspace.

### Changed

- The Coder logo has been updated.

## [v1.9.1](https://github.com/coder/vscode-coder/releases/tag/v1.9.1) 2025-05-27

### Fixed

- Missing or otherwise malformed `START CODER VSCODE` / `END CODER VSCODE`
  blocks in `${HOME}/.ssh/config` will now result in an error when attempting to
  update the file. These will need to be manually fixed before proceeding.
- Multiple open instances of the extension could potentially clobber writes to
  `~/.ssh/config`. Updates to this file are now atomic.
- Add support for `anysphere.remote-ssh` Remote SSH extension.

## [v1.9.0](https://github.com/coder/vscode-coder/releases/tag/v1.9.0) 2025-05-15

### Fixed

- The connection indicator will now show for VS Code on Windows, Windsurf, and
  when using the `jeanp413.open-remote-ssh` extension.

### Changed

- The connection indicator now shows if connecting through Coder Desktop.

## [v1.8.0](https://github.com/coder/vscode-coder/releases/tag/v1.8.0) (2025-04-22)

### Added

- Coder extension sidebar now displays available app statuses, and lets
  the user click them to drop into a session with a running AI Agent.

## [v1.7.1](https://github.com/coder/vscode-coder/releases/tag/v1.7.1) (2025-04-14)

### Fixed

- Fix bug where we were leaking SSE connections

## [v1.7.0](https://github.com/coder/vscode-coder/releases/tag/v1.7.0) (2025-04-03)

### Added

- Add new `/openDevContainer` path, similar to the `/open` path, except this
  allows connecting to a dev container inside a workspace. For now, the dev
  container must already be running for this to work.

### Fixed

- When not using token authentication, avoid setting `undefined` for the token
  header, as Node will throw an error when headers are undefined. Now, we will
  not set any header at all.

## [v1.6.0](https://github.com/coder/vscode-coder/releases/tag/v1.6.0) (2025-04-01)

### Added

- Add support for Coder inbox.

## [v1.5.0](https://github.com/coder/vscode-coder/releases/tag/v1.5.0) (2025-03-20)

### Fixed

- Fixed regression where autostart needed to be disabled.

### Changed

- Make the MS Remote SSH extension part of an extension pack rather than a hard dependency, to enable
  using the plugin in other VSCode likes (cursor, windsurf, etc.)

## [v1.4.2](https://github.com/coder/vscode-coder/releases/tag/v1.4.2) (2025-03-07)

### Fixed

- Remove agent singleton so that client TLS certificates are reloaded on every API request.
- Use Axios client to receive event stream so TLS settings are properly applied.
- Set `usage-app=vscode` on `coder ssh` to fix deployment session counting.
- Fix version comparison logic for checking wildcard support in "coder ssh"

## [v1.4.1](https://github.com/coder/vscode-coder/releases/tag/v1.4.1) (2025-02-19)

### Fixed

- Recreate REST client in spots where confirmStart may have waited indefinitely.

## [v1.4.0](https://github.com/coder/vscode-coder/releases/tag/v1.4.0) (2025-02-04)

### Fixed

- Recreate REST client after starting a workspace to ensure fresh TLS certificates.

### Changed

- Use `coder ssh` subcommand in place of `coder vscodessh`.

## [v1.3.10](https://github.com/coder/vscode-coder/releases/tag/v1.3.10) (2025-01-17)

### Fixed

- Fix bug where checking for overridden properties incorrectly converted host name pattern to regular expression.

## [v1.3.9](https://github.com/coder/vscode-coder/releases/tag/v1.3.9) (2024-12-12)

### Fixed

- Only show a login failure dialog for explicit logins (and not autologins).

## [v1.3.8](https://github.com/coder/vscode-coder/releases/tag/v1.3.8) (2024-12-06)

### Changed

- When starting a workspace, shell out to the Coder binary instead of making an
  API call. This reduces drift between what the plugin does and the CLI does. As
  part of this, the `session_token` file was renamed to `session` since that is
  what the CLI expects.

## [v1.3.7](https://github.com/coder/vscode-coder/releases/tag/v1.3.7) (2024-11-04)

### Added

- New setting `coder.tlsAltHost` to configure an alternative hostname to use for
  TLS verification. This is useful when the hostname in the certificate does not
  match the hostname used to connect.

## [v1.3.6](https://github.com/coder/vscode-coder/releases/tag/v1.3.6) (2024-11-04)

### Added

- Default URL setting that takes precedence over CODER_URL.
- Autologin setting that automatically initiates login when the extension
  activates using either the default URL or CODER_URL.

### Changed

- When a client certificate and/or key is configured, skip token authentication.

## [v1.3.5](https://github.com/coder/vscode-coder/releases/tag/v1.3.5) (2024-10-16)

### Fixed

- Error messages from the workspace watch endpoint were not logged correctly.
- Delay notifying about workspaces shutting down since the connection might bump
  the activity, making the notification misleading.

## [v1.3.4](https://github.com/coder/vscode-coder/releases/tag/v1.3.4) (2024-10-14)

### Fixed

- The "All Workspaces" view was not being populated due to visibility check.

### Added

- Log workspaces queries when running with `--log=debug`.
- Coder output logs will now have the date prefixed to each line.

## [v1.3.3](https://github.com/coder/vscode-coder/releases/tag/v1.3.3) (2024-10-14)

### Fixed

- The plugin no longer immediately starts polling workspaces when connecting to
  a remote. It will only do this when the Coder sidebar is open.

### Changed

- Instead of monitoring all workspaces for impending autostops and deletions,
  the plugin now only monitors the connected workspace.

## [v1.3.2](https://github.com/coder/vscode-coder/releases/tag/v1.3.2) (2024-09-10)

### Fixed

- Previously, if a workspace stopped or restarted causing the "Start" dialog to
  appear in VS Code, the start button would fire a start workspace request
  regardless of the workspace status.
  Now we perform a check to see if the workspace is still stopped or failed. If
  its status has changed out from under the IDE, it will not fire a redundant
  start request.
- Fix a conflict with HTTP proxies and the library we use to make HTTP
  requests. If you were getting 400 errors or similar from your proxy, please
  try again.

### Changed

- Previously, the extension would always log SSH proxy diagnostics to a fixed
  directory. Now this must be explicitly enabled by configuring a new setting
  `coder.proxyLogDirectory`. If you are having connectivity issues, please
  configure this setting and gather the logs before submitting an issue.

## [v1.3.1](https://github.com/coder/vscode-coder/releases/tag/v1.3.1) (2024-07-15)

### Fixed

- Avoid deleting the existing token when launching with a link that omits the
  token.

## [v1.3.0](https://github.com/coder/vscode-coder/releases/tag/v1.3.0) (2024-07-01)

### Added

- If there are multiple agents, the plugin will now ask which to use.

### Fixed

- If the workspace is stopping as the plugin tries to connect, it will wait for
  the stop and then try to start the workspace. Previously it would only start
  the workspace if it happened to be in a fully stopped state when connecting.
- Whenever the plugin wants to start a workspace, it will ask the user first to
  prevent constantly keeping a workspace up and defeating the point of
  auto-stop.

## [v1.2.1](https://github.com/coder/vscode-coder/releases/tag/v1.2.1) (2024-06-25)

### Fixed

- Fix the update dialog continually reappearing.

## [v1.2.0](https://github.com/coder/vscode-coder/releases/tag/v1.2.0) (2024-06-21)

### Added

- New setting `coder.proxyBypass` which is the equivalent of `no_proxy`. This
  only takes effect if `http.proxySupport` is `on` or `off`, otherwise VS Code
  overrides the HTTP agent the plugin sets.

## [v1.1.0](https://github.com/coder/vscode-coder/releases/tag/v1.1.0) (2024-06-17)

### Added

- Workspace and agent statuses now show in the sidebar. These are updated every
  five seconds.
- Support `http.proxy` setting and proxy environment variables. These only take
  effect if `http.proxySupport` is `on` or `off`, otherwise VS Code overrides
  the HTTP agent the plugin sets.

## [v1.0.2](https://github.com/coder/vscode-coder/releases/tag/v1.0.2) (2024-06-12)

### Fixed

- Redirects will now be followed when watching a workspace build, like when a
  workspace is automatically started.

## [v1.0.1](https://github.com/coder/vscode-coder/releases/tag/v1.0.1) (2024-06-07)

### Changed

- Improve an error message for when watching a build fails.

## [v1.0.0](https://github.com/coder/vscode-coder/releases/tag/v1.0.0) (2024-06-05)

### Added

- Support opening workspaces that belong to a different deployment than the one
  which is currently logged in. This will only work for new connections. If you
  have an existing connection that errors when connecting because of this,
  please connect it again using the plugin or the Coder dashboard. Optionally,
  you may also want to delete your old workspaces from the recents list.

### Fixed

- Escape variables in the header command. If you have a variable in the header
  command itself, like `echo TEST=$CODER_URL`, it will now work as expected
  instead of being substituted with a blank or erroneous value.

## [v0.1.37](https://github.com/coder/vscode-coder/releases/tag/v0.1.37) (2024-05-24)

### Added

- openRecent query parameter to open the most recent workspace or directory for
  that remote.
- Setting to disable downloading the binary. When disabled, the existing binary
  will be used as-is. If the binary is missing, the plugin will error.

### Fixed

- Increased timeout will apply to reconnects as well.

### Changed

- Show certificate errors under the token input.

## [v0.1.36](https://github.com/coder/vscode-coder/releases/tag/v0.1.36) (2024-04-09)

### Changed

- Automatically update a workspace if required by the template.
- Show more information when remote setup fails.

### Fixed

- Abort remote connection when remote setup fails.

## [v0.1.35](https://github.com/coder/vscode-coder/releases/tag/v0.1.35) (2024-03-12)

### Changed

- Support running within Cursor.

## [v0.1.34](https://github.com/coder/vscode-coder/releases/tag/v0.1.34) (2024-03-03)

### Changed

- Improve fetching the Coder binary. This is mostly just better logging but it
  also will avoid fetching if the existing binary version already matches, to
  support scenarios where the ETag is ignored.

## [v0.1.33](https://github.com/coder/vscode-coder/releases/tag/v0.1.33) (2024-02-20)

### Fixed

- Prevent updating template when automatically starting workspace.
