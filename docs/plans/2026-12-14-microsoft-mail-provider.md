# Microsoft Graph mailbox provider

Date: 2026-12-14. Status: approved design, implementation pending.

## Goal

Add Outlook.com, Hotmail, Live, and Microsoft 365 work/school mailboxes as a native
provider in the existing Mailbox connector. A user signs in with Microsoft in the
browser and then uses the same `mail_search`, `mail_read`, `mail_draft`, `mail_send`,
and `mail_update` tools, with the same confirmation and attachment rules, as any
IMAP or Gmail account.

No IMAP/SMTP password path is added. Microsoft's modern personal mailboxes require
OAuth, so Graph is the transport.

## Scope

- OAuth 2.0 authorization code flow with PKCE, through one Microsoft app owned by
  the DS Bot installation.
- Personal Microsoft accounts and work/school accounts, through the `common` tenant.
- Read, search, threads, attachments, drafts, send, read/flag/move/trash.
- A provider selector entry, sign-in button, pending state, account mark, and
  re-authentication when a refresh token stops working.
- A setup note that names the two environment variables and the redirect URI.

Not in this change: Calendar, Contacts, Teams, shared mailboxes, tenant-restricted
apps, large-attachment upload sessions, or changes to the existing IMAP and Gmail
paths.

## User experience

1. In Settings -> Connectors -> Mailbox, the user sees **Outlook** beside the other
   providers unconditionally, like Gmail, whether or not the Microsoft app is configured.
2. They choose Outlook, enter the address, and press **Sign in with Microsoft**.
   No password field or Add button is shown for this provider.
3. The browser opens Microsoft's sign-in. On return, DS Bot records the address
   Microsoft actually signed in with, saves the tokens in the Secrets vault, and
   shows the account as an Outlook mailbox.
4. The account works in every normal mail view and tool. A failed refresh changes
   the row to "Sign in again"; signing in again replaces that account's tokens.
5. The provider and its sign-in button render even when the app is not configured,
   so a typed Hotmail/Outlook/Live/MSN address still selects Outlook. Pressing
   **Sign in with Microsoft** then fails with a setup error naming the two env vars;
   the endpoint also refuses a direct sign-in request, so no unusable flow starts.
   Outlook never offers a password/Add fallback; **Other** remains the IMAP path.

The UI label is "Outlook". Hotmail, Outlook, Live, and MSN addresses are recognized
as Outlook when guessing the provider, independent of host configuration.

## Authentication

- Authorization endpoint: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize`
- Token endpoint: `https://login.microsoftonline.com/common/oauth2/v2.0/token`
- Redirect URI: `http://localhost:<ephemeral port>/callback`. The listener binds
  `localhost`. Microsoft's loopback exception matches the port dynamically when
  the host is `localhost`; a numeric loopback address is not used.
- Client: a confidential web/desktop app registration with a client secret. The
  app is configured with the "Mobile and desktop applications" platform and the
  redirect URI `http://localhost`.
- Scopes: `offline_access openid email profile User.Read Mail.ReadWrite Mail.Send`.
- The two settings are `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID` and
  `DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET`. They are read from the process
  environment, like the Google settings, and are never saved in the repository or
  in `state.json`.
- Sign-in uses a random `state` and the existing PKCE helper. The token request is
  pinned to the Microsoft token origin. Refresh tokens are written only if Microsoft
  rotates them, and all writes keep the existing per-address serialization,
  generation fence, rollback, and `invalid_grant` -> "Sign in again" behavior.
- The address is taken from Graph `/me` (`mail`, else `userPrincipalName`), not
  trusted from the form. Account metadata is `provider: 'outlook'`,
  `auth: 'microsoft'`. Tokens use the existing `MAIL_<address>_TOKEN` and
  `MAIL_<address>_REFRESH` secret names.

The sign-in and refresh code is shared with Gmail through a small provider
descriptor. Google's URLs, scopes, consent parameters, callback host, logs, and
account shape do not change.

## Transport behavior

A new transport implements the same session interface as Gmail: `search`, `read`,
`saveAttachment`, `draft`, `send`, `update`, `close`, and `usable`.

| Operation | Microsoft Graph mapping |
| --- | --- |
| Search | `GET /me/messages` or `/me/mailFolders/{folder}/messages`. Text fields (`from`, `to`, `subject`, free text) use KQL `$search`; unread and date limits use `$filter` on `isRead` and `receivedDateTime`. `limit` becomes `$top`. |
| Folder names | Normalize case and spaces for `inbox`, `sentitems`/`sent items`, `drafts`, `deleteditems`/`deleted items`/`trash`, `archive`, `junkemail`/`junk email`; otherwise use the value as a folder id. Unknown names fail clearly. |
| Read | Fetch the message, then convert HTML to text when needed. The `uid` is the Graph message id. |
| Thread | Read the message by id, then list messages with the same `conversationId`, fetch them, and sort by received time. |
| Attachments | List `/attachments` metadata and download the chosen file through `/attachments/{id}/$value`; write bytes directly. |
| Draft | Build MIME with the shared builder, encode it as standard base64, and `POST /me/messages`. |
| Send | Build MIME, encode as standard base64, and `POST /me/sendMail`. The send guard (`assertBeforeDispatch`) runs before the single network dispatch. |
| Seen / flagged | `PATCH /me/messages/{id}` with `isRead` and/or `flag.flagStatus`. |
| Move / trash | `POST /me/messages/{id}/move`; `trash` maps to `deleteditems`. |

Search rows have the same fields as Gmail rows: `uid`, `folder`, `from`, `to`,
`subject`, `date`, `seen`, `flagged`. Message bodies and headers use the same fields
the mail view already consumes; `messageId` is `internetMessageId`, and references
come from `In-Reply-To`/`References` headers when Graph returns them.

The shared MIME builder returns raw bytes; Gmail continues to encode it as base64url
and Microsoft encodes it as standard base64. Microsoft Graph's simple send request is
limited to about 3 MiB of MIME, so a message whose raw MIME exceeds 3 MiB is rejected
before the network call with a clear error. Larger attachments need an upload session
and are outside this change.

A `401` from Graph triggers one token refresh and one retry, as Gmail does. Other
non-2xx responses report the Graph status without exposing tokens or message bodies.
A body is never fetched from a URL supplied by message data.

## Security and privacy

- Tokens and the client secret stay in the Secrets vault/process environment and are
  never logged, put in `state.json`, or returned by the UI.
- The OAuth listener binds only loopback, accepts only `/callback`, checks `state`,
  and closes on completion, timeout, cancellation, or host disposal.
- The token endpoint origin is checked before the client secret or refresh token is
  sent. Authorization codes are exchanged exactly once.
- Graph URLs are built from fixed Microsoft origins; message, folder, and attachment
  ids are path-encoded. Only the raw attachment endpoint is used for file bytes.
- Account removal keeps the existing behavior: local secrets and the session are
  removed. Revoking the grant in Microsoft is left to the user.

## Failure behavior

- App not configured: Outlook and its sign-in button still render; pressing it or sending a direct sign-in request is refused with a setup error naming `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID` and `DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET`.
- User cancels or Microsoft returns an error: the pending row goes away, the user
  can try again.
- Exchange or `/me` fails: no account is saved; the error is shown on the form.
- Refresh is rejected: the account row says "Sign in again"; the next successful
  sign-in restores it.
- A Graph 403 caused by missing consent or policy is shown as an error; the provider
  does not silently retry with fewer scopes.
- A message over the simple-send limit is not sent; the user gets a clear size error.

## Setup and validation

The PR includes a short setup section in the docs: create an app registration that
accepts personal and organizational accounts, add the `http://localhost` redirect
URI under Mobile and desktop applications, create a client secret, and set the two
environment variables in the DS Bot process. No secret is stored in the repository.

Unit and integration tests use a fake Graph server/fetch. A real Hotmail sign-in is
required for final confidence but is not available to the implementing agent unless
the user supplies the app configuration. The implementation is complete when the
automated suite, linter, client build check, and smoke test pass, and the PR reports
the one manual step still needed from the user.

## Project constraints

- Work in `ds-bot/`; branch from latest `dev` and target `dev`.
- Only original code and already-attributed official marks; no new runtime dependency.
- Do not edit generated `client.js` by hand; rebuild it.
- Keep the existing Gmail and IMAP behavior and tests intact.
- The human requester remains the git author; no AI co-author trailer.
