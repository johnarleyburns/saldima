<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Owner tasks (J)

Agents cannot do these. They stop only at the point shown.

## Do soon

- **If you use bank sync now:** until W2 is live, import each sync on the day you run it. To
  recover anything already missed, use Backfill for the affected months.
- **Check branch protection** on both repos. Auto-merge is only as safe as its required
  checks. Web needs `typecheck, lint, gates, unit`. iOS needs both the Linux and the
  iOS compile jobs.

## Tasks

| #   | Task                                                                                                                                                                                                                                                                                             | Blocks                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| O1  | Submit to both directories after W1. OpenAI: verify identity, upload the ZIP, domain token, demo video, reviewer login. Claude: `claude.ai/directory/manage`                                                                                                                                     | Nothing; the review wait runs alongside |
| O2  | **Done 2026-12-23** (from your other apps). Give the agent your Apple Team ID for `APPLE_TEAM_ID` (public, not a secret)                                                                                                                                                                         | W4.1 in production                      |
| O3  | Sender address: production email comes from `arley@arleyxu.com`. Sign-up codes to strangers should come from `@saldima.com` with SPF, DKIM and DMARC                                                                                                                                             | Turning on `APP_SIGNUP`                 |
| O4  | App Store Connect: Paid Apps agreement, banking, tax, and the Small Business Program (15% instead of 30%)                                                                                                                                                                                        | O5                                      |
| O5  | Create the subscription group and both products. Turn on Billing Grace Period. Create an In-App Purchase key and set `APPLE_IAP_KEY`, `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID` as Worker secrets. Set the notification URL `https://saldima.com/apple/notifications` for production and sandbox | Turning on `APPLE_BILLING`; I5.3        |
| O6  | Read W7's privacy and terms changes with your attorney. First deploy of `saldima-eraser`. Then turn on `ACCOUNT_DELETION`, and `ACCOUNT_PURGE` after checking one disposable account                                                                                                             | App Store submission                    |
| O7  | If any TestFlight install holds a real on-device book, export it before I0.2 merges                                                                                                                                                                                                              | I0.2                                    |
| O8  | Add the Associated Domains capability to App ID `guru.parso.saldima`, regenerate the provisioning profile, and update `BUILD_PROVISION_PROFILE_BASE64`                                                                                                                                           | I1.4                                    |
| O9  | Test on your phone at each milestone. Submit to the App Store                                                                                                                                                                                                                                    | Release                                 |

## Step by step to the App Store

The app's side is done except for the Subscribe screen, which needs step 2. The texts to paste
are in the iPhone repo, `docs/app-store.md`.

1. **Agreements (O4).** App Store Connect, Business: accept the Paid Apps agreement, add the bank
   account and the tax forms, and wait until it says Active. Then apply for the Small Business
   Program at `developer.apple.com/app-store/small-business-program`.
2. **Products (O5).** App Store Connect, the app, Subscriptions: create the group `Saldima`, then
   `guru.parso.saldima.yearly` and `guru.parso.saldima.monthly`, exactly so. Set the prices. Turn
   on Billing Grace Period.
3. **Key (O5).** Users and Access, Integrations, In-App Purchase: make a key and download it. It
   can be downloaded once. In the Cloudflare dashboard, the `saldima` Worker, Settings, Variables
   and Secrets, add three secrets: `APPLE_IAP_KEY` (the whole text of the file),
   `APPLE_IAP_KEY_ID` and `APPLE_IAP_ISSUER_ID`. Never paste the key into a chat or a file.
4. **Notifications (O5).** The app, App Information, App Store Server Notifications: for both
   production and sandbox, `https://saldima.com/apple/notifications`, version 2.
5. **Tell the agent that 2 to 4 are done.** It builds the Subscribe screen (I5.3) and prepares the
   PR that turns on `APPLE_BILLING`. You buy once in TestFlight, which costs nothing.
6. **Mail (O3).** Make a mailbox at `@saldima.com` with SPF, DKIM and DMARC, and change the sender.
7. **Wording (O6).** Have your attorney read the terms and the privacy policy with the flags on.
8. **Eraser (O6).** Deploy it as below. The agent then turns on `ACCOUNT_DELETION`, and last
   `APP_SIGNUP`.
9. **Test on your phone.** Largest text size, VoiceOver, a new account from start to deletion.
10. **Submit (O9).** Paste the texts, upload the screenshots, type in the demo login, and send it.

## Defaults you can change

Edit this table before the phase begins. The agent follows whatever it says.

| Choice                               | Default                                        | Phase |
| ------------------------------------ | ---------------------------------------------- | ----- |
| Sign-up method                       | Passkey only. No password or authenticator app | W5    |
| Second factor on a recovered account | Emailed code, unless TOTP is on                | W5    |
| Apple price                          | $4.99 a month, $49.99 a year                   | O5    |
| Free trial                           | None                                           | O5    |
| Undo period for deletion             | 7 days                                         | W7    |
| Auto-lock                            | 5 minutes                                      | I1    |
| Default assistant                    | Ask the first time                             | I4    |

## Read the new wording (O6)

Turning `ACCOUNT_DELETION` on changes the privacy, terms and home pages with it. To give your
attorney the text first, run the app locally with the flag on and open `/privacy#retention` and
`/terms`. In the PR that turns the flag on, also change the date `EFFECTIVE` in
`apps/web/src/legal.ts`.

## First deploy of the archive eraser (O6)

Once, from your own machine, in the repo:

1. `pnpm exec wrangler deploy --config apps/eraser/wrangler.jsonc`
2. In GitHub, Settings, Variables: add `ERASER_DEPLOYED` with the value `true`.

Later changes deploy themselves. It does nothing until the purge leaves it a record.

## Turning a flag on

Order: `APPLE_BILLING`, then `ACCOUNT_DELETION`, then `APP_SIGNUP` last, so nobody can join
before they can pay or leave. `ACCOUNT_PURGE` after its check, and only once `saldima-eraser` is deployed.

One PR that changes one word in `wrangler.jsonc`, in `env.production.vars`. To undo it,
revert that PR.
