# Microsoft mail (Outlook, Hotmail, Live, Microsoft 365)

DS Bot can add an Outlook.com, Hotmail, Live, or Microsoft 365 work/school mailbox to the Mailbox connector. You sign in with Microsoft in the browser; DS Bot then reads, searches, drafts, sends, and updates mail through Microsoft Graph with the same tools and confirmation cards as any other mailbox. No password is entered or stored.

## One-time app setup

DS Bot talks to Microsoft through one app registration that you own and configure on the machine that runs DS Bot. The site does not ship a shared app, so each installation needs its own free registration.

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com) → **App registrations** → **New registration**.
2. Name it (for example "DS Bot Mail") and choose **Accounts in any organizational directory and personal Microsoft accounts** as the supported account type.
3. Under **Redirect URI**, choose the **Mobile and desktop applications** platform and enter `http://localhost`. Do not use the Web platform. Microsoft matches the dynamic loopback port for `localhost`, and DS Bot answers on `http://localhost:<port>/callback`.
4. Copy the **Application (client) ID** from the app's Overview page.
5. Set `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID` to the Application (client) ID in the process that runs DS Bot, then restart it.

Do not create a client secret: this is a public/native app using PKCE, and Microsoft rejects secret-based token requests from such registrations (`AADSTS700025`). DS Bot sends only the client ID.

The client ID is read from the process environment, like `DS_BOT_GOOGLE_OAUTH_CLIENT_ID/SECRET`. It is not saved in `state.json` or the repository. The **Outlook** tab and **Sign in with Microsoft** button are always shown, like Gmail's; the client ID is needed when you sign in, not to render the button. Without it, pressing **Sign in with Microsoft** shows a setup error naming `DS_BOT_MICROSOFT_OAUTH_CLIENT_ID`.

## Sign in

Open **Settings → Connectors → Mailbox**, choose **Outlook** (or type a Hotmail, Outlook, Live, or MSN address), enter the address, and press **Sign in with Microsoft**. Outlook has no password field or Add button; use **Other** with an IMAP app password only for a mailbox that cannot use Microsoft sign-in. Finish signing in in the browser window; the account is added under the address Microsoft actually signed in with (from Graph `/me`), and its access and refresh tokens go into the Secrets vault like a Gmail account. The loopback callback checks the exact `state` before accepting a code, and discovery metadata must point at Microsoft's own authorization and token origins.

The app needs the delegated scopes `offline_access openid email profile User.Read Mail.ReadWrite Mail.Send`. Work or school tenants may require an administrator to grant consent the first time; personal Microsoft accounts do not.

## What is not included

Calendar, contacts, Teams, shared mailboxes, and large-attachment upload sessions (raw messages are limited to 3 MB) are out of scope. A tenant that restricts app registrations or consent cannot use this provider; use IMAP with an app password there instead.

## When sign-in stops working

If the refresh token stops working, the account shows **Sign in again**. Remove and re-add the account, or sign in again, to replace its tokens.
