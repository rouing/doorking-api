# DoorKing Gate Manager: user guide

> Browse the searchable documentation and API reference at [doorking-api.docs7.io](https://doorking-api.docs7.io).

DoorKing Gate Manager lets you look after your DoorKing telephone-entry gates from a web browser, Android, Wear OS, or Windows. It replaces the old DoorKing32 program ("DoorKing Account Manager"): you can view and edit residents, vendors, entry codes, cards, and gate settings, inspect gate activity and security insights, open or hold relays, and offer residents a self-service portal.

It talks to your **Series 30**, **Series 4E**, and **DoorKing 1812 Access Plus** gates through **DKS Cloud**, direct server links (**Network (TCP)**, **RS-232 Direct**, or **Serial Bridge**), or **Local RS-232 (Web Serial)** from a desktop browser. You sign in with your own account; each gate's login or link settings are saved once by its gate admin and shared across authorized users.

> **Only three things change the physical gate right away:** **Send to gate**, the buttons under **Live relay control** on the **Live Relays** page, and a resident tapping **Open** (or auto-synced self-service actions) in the **Resident Portal**. Everything else edits the working copy on the server first, until you send it.

Throughout the app, a small **?** next to a setting explains it in more detail: hover over it on a computer or tap it on a phone.

## Contents

1. [Quick start](#1-quick-start)
2. [Signing in](#2-signing-in)
3. [Your gates, roles, and User Settings](#3-your-gates-roles-and-user-settings)
4. [How changes reach the gate](#4-how-changes-reach-the-gate)
5. [Getting data from the gate and sending changes](#5-getting-data-from-the-gate-and-sending-changes)
6. [Residents and vendors](#6-residents-and-vendors)
7. [Activity and Insights](#7-activity-and-insights)
8. [Gate settings and Live Relays](#8-gate-settings-and-live-relays)
9. [History](#9-history)
10. [Schedules (scheduled transfers)](#10-schedules-scheduled-transfers)
11. [System Settings](#11-system-settings)
12. [Cameras](#12-cameras)
13. [Resident Portal](#13-resident-portal)
14. [Native apps and AI assistants](#14-native-apps-and-ai-assistants)
15. [Words used in this guide](#15-words-used-in-this-guide)
16. [When something goes wrong](#16-when-something-goes-wrong)

## 1. Quick start

1. **Sign in** with the username and password (or invitation link) a gate admin gave you. On your first password sign-in, choose your own password.
2. Your gates are listed. **Open** one. (To add a new gate, see [Your gates, roles, and User Settings](#3-your-gates-roles-and-user-settings).)
3. Click **Pull transactions** (bottom of the left-hand sidebar; on a phone, the **Gate** tab) to fetch the latest visits.
4. Make your changes in the working copy—for example, add or edit a resident (Admins and Editors).
5. Click **Send to gate** (Admins only) to write your working copy to the physical gate.

**Desktop layout:** the left-hand sidebar lists **Residents**, **Vendors**, **Activity**, and **Insights**, followed by the **System** section (**Display**, **Live Relays**, **Hold Open**, **Holidays**, **Security Levels**, **Facility Codes**, **Elevator Reference**, **Relay / Elevator**, **Anti-Pass Back**, **Gate Settings**) and the pinned bottom section (**History**, **Schedules**, **System Settings**), right above the **Gate connection** controls (**Send to gate**, **Reset to gate**, **Pull residents**, **Pull transactions**).

**On a phone:** the bottom bar takes you to **Residents**, **Vendors**, and **Activity**; **Gate** opens **Send to gate**, **Reset to gate**, **Pull residents**, **Pull transactions**, and **Live relays**; and **More** opens the full menu (**Insights**, **Board Settings**, **History**, **Schedules**, **System Settings**, and **User Settings**). On phones, all controller configuration pages (**Relays**, **Facility Codes**, **Holidays**, **Security Levels**, **Hold Open**, **Display**, **Anti-Pass Back**, **Elevators**, **Relay / Elev.**, **Device Assoc.**, and **Gate Settings**) are grouped into a single **Board Settings** hub with scrollable top tabs. The top bar shows the gate's name and sync state (such as "matches the gate" or "changes not sent to the gate"—tap it to open **Gate**) plus live transfer progress when the gate is being contacted.

**Install it as an app (PWA):** on Android or in Chrome/Edge on desktop, choose **Install app** in the browser menu; on an iPhone or iPad, open the site in Safari and choose Share → **Add to Home Screen**.

## 2. Signing in

Open the app in your browser at the address you were given (for example `https://gate.example.com`, a gate's custom domain such as `https://community.example.org`, or `http://localhost:8080` on the server itself) and sign in.

- Accounts are created or invited by gate admins (see [Gate users and roles](#gate-users-and-roles)). There is no public sign-up page.
- **First password sign-in:** when signing in with a temporary password set by an admin, the app requires you to choose your own password (at least 12 characters).
- **Sign in with a passkey:** once you register a passkey (see [User Settings](#user-settings)), click **Sign in with a passkey** and use your fingerprint, face, Windows Hello, or device PIN—no username or password needed. Your passkey is also offered automatically when you focus the **Username** field on supported browsers.
- **Automatic passkey upgrade:** after signing in with a password on a supported browser (such as Chrome), your password manager may quietly save your first passkey automatically. It appears in **User Settings → Passkeys** as "Saved after sign-in", and you receive a confirmation email.
- **Sign in with your work account (SSO):** if the server or your gate has OpenID Connect (OIDC) single sign-on configured (such as **Sign in with Microsoft** or **Sign in with Google**), type your username or work email first—if your gate uses email-first discovery, the matching **Sign in with …** button appears automatically (and hides the password field when SSO is required)—or click a visible provider button directly. Single sign-on is strictly for gate staff (**Admin**, **Editor**, **Read only**) and never for Resident Portal accounts.
- **Resident Social Login:** when the server operator configures consumer social sign-in (`socialLogin` in `config.json`: Google, Microsoft personal/MSA, Apple, Facebook, or LinkedIn) and a gate's admin leaves **Allow Resident Social Login** enabled (`allowSocialLogin`), residents can sign in or accept a Resident Portal invitation using **Continue with Google / Microsoft / Apple / Facebook / LinkedIn** (see [Resident Social Login](#resident-social-login) under Section 13).
- **Custom gate branding & custom domains:** when a gate admin uploads a gate logo or binds a custom domain (such as `community.example.org`), the sign-in screen automatically displays that gate's branding and sign-in methods. You can also bookmark `https://gate.example.com/?gate=<slug>`.
- **Opening links in the native app:** invitation and welcome emails include an **Open in DoorKing App** launcher link (`/open-app`) and direct `doorking://` deep links (`doorking://invite?server=...`, `doorking://signin?server=...`) alongside download links for the Android app and Windows desktop app.
- **Remember user** keeps only your username in this browser, never your password.
- Web sessions sign out after **30 minutes** without activity, or when you click **Sign out**.
- After 5 wrong passwords in a row, sign-in for that username is paused for 15 minutes.
- **Forgot your password?** Click **Forgot your password?** on the sign-in page and enter your username or email. If your account has a confirmed email, you receive a one-time reset link (valid 1 hour) that signs out all other active sessions once used.
- **Invitation email:** open the invitation link (valid 72 hours) to set your password and sign in immediately, or click **Accept with Microsoft** (or Google, etc.) to link your work account without a password.
- **Brand-new installation:** the first visit to a fresh server prompts to create the initial admin account using the one-time **setup code** printed in the server startup log.

## 3. Your gates, roles, and User Settings

After signing in, staff users see **your gates** (accounts with only **Resident** access go straight to the [Resident Portal](#13-resident-portal)).

- **Open** a gate to work on it. To switch gates, click the gate's name at the top of the left-hand sidebar (on a phone: **More**, then the gate name) and pick another gate, or click **All gates…** to return to the gate list. If you also have a resident unit on the gate, you can switch to **Resident View** from the menu.
- **Leave** removes your own access to a gate while keeping the gate's data intact for its other users. (A gate's last admin cannot leave.)
- **Add a gate:** choose its **System family**, optional **Model**, **Board revision**, and (on Series 4E) **MemPLUS**, its **connection type**—**DKS Cellular** (`dks_cellular`, default), **DKS Data over IP** (`dks_data_ip`), **DKS VoIP Voice + Data** (`dks_voip`), **IM Server Modem** (`im_server_modem`), **Local RS-232 (Web Serial)** (`local_serial`, from a desktop Chrome or Edge browser with a USB-to-RS-232 adapter), or (when enabled by the server operator in `config.json`) **Network (TCP)** (`network_tcp`), **RS-232 Direct** (`rs232`), or **Serial Bridge** (`serial_bridge`, via an ESP32-P4 bridge)—and enter its 4-digit **master code**, connection credentials or target (10-digit system phone and **DKS user/password** for DKS Cloud gates; host and TCP port for **Network (TCP)**; serial device and baud rate for **RS-232 Direct**; the 16-character **Bridge ID**, 8-character **Local Claim Code** (`bridgeClaimCode`), and optional **Bridge name** (`bridgeName`) at fixed `19200` 8N1 for **Serial Bridge**; or baud rate `9600`/`19200` for **Local RS-232 (Web Serial)**), and **gate configuration** (site name, memory size, area codes, anti-passback, interface 1816). For direct, Serial Bridge, or Local RS-232 links without a phone number—or a second panel sharing the same DKS System Phone (`dksPhone`) with a different master code—the server automatically assigns a synthetic 10-digit `900...` gate key. The server verifies the connection by pulling the residents list (over Web Serial in the browser for `local_serial`, or from the server for all other types) before saving the gate with **you as its Admin**.

### Gate users and roles

Every user on a gate has one of four roles:

| Role                       | What they can do                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Admin** (`admin`)        | Full control: edit the working copy, **Send to gate**, Reset to gate, pull from the gate, operate **Live Relays**, manage schedules, cameras, custom domains, SSO, webhooks, API keys, the gate's DKS login, and gate users.                                                                                                                                                                                     |
| **Editor** (`editor`)      | Edit the working copy (add/edit/delete residents, vendors, and board settings), revert changes in History, pull from the gate, pulse live relays (`POST /relays/{relay}/pulse`), view camera snapshots/live stream, and review suspicious activity reports and resident change requests. **Cannot** **Send to gate**, hold/release live relays, or manage gate login, users, security settings, or integrations. |
| **Read only** (`readonly`) | View residents, vendors, board settings, Activity, Insights, and History; pull from the gate; view camera snapshots and live stream; download instructions PDFs. **Cannot** edit the working copy or change settings.                                                                                                                                                                                            |
| **Resident** (`resident`)  | Access only the mobile-first **Resident Portal** for their assigned directory unit(s): buzz the gate open (when enabled), view or reroll their own 4-digit entry code, toggle directory visibility, view their own unit's activity, report unfamiliar activity, and submit change requests. Never sees other residents or admin pages.                                                                           |

Gate admins manage accounts under **System Settings → Gate users** and **Create or share a gate account** (see [System Settings](#11-system-settings)).

### User Settings

Open **User Settings** from the gate list or under your username at the bottom of the left-hand sidebar. Your settings follow your account across browsers and devices:

- **Appearance:** toggle **Dark mode**.
- **Visible gate relays:** choose which gate relays appear as quick-open buttons in **Resident View**, the **Android app** (including home-screen widgets and Quick Settings tiles), and **Android Auto**.
- **Email:** used for password resets, security alerts, and notifications. Adding or changing an email sends a **confirmation link** (valid 24 hours) and requires your current password if your account has one. Click **Send the link again** if needed.
- **Phone:** optional contact number shown to admins of your gates (in Resident Portal mode, labeled **Call-box phone number** and linked directly to your gate directory unit). Enter a 10-digit US/Canada number (for example `(214) 555-0100`) or `+` with country code.
- **Notifications & Gate Alerts:**
  - Toggle email notifications for **When I'm given access to a gate, removed from one, or my role changes**.
  - For gates you administer, **Gate Alerts** lets you independently toggle **Email** and **Push** delivery for six alert categories:
    1. **Gate & schedule failures** (send failures, failed schedules, and hold auto-release failures)
    2. **Suspicious activity reports** (when a resident flags an unfamiliar gate event)
    3. **Resident requests** (when a resident submits a change request)
    4. **Resident self-service changes** (entry code rerolls, call-box phone updates, and directory visibility changes)
    5. **Repeated denied entry codes** (multiple denied keypad codes within a short window)
    6. **Admin audit changes** (changes sent to gate, gate settings saved, or user access updated; off by default)
  - Account security emails (password changes/resets, passkey or biometric key changes, SSO link changes) are always sent.
- **Push notifications:** enable or disable browser **Web Push** notifications on the current device, send a **Test** notification across your active devices, and view or remove subscribed web browsers and **Android** (FCM) devices.
- **Single sign-on (SSO):** link or unlink your work account (Microsoft, Google, Okta, etc.) when SSO is configured. You cannot unlink your last remaining sign-in method.
- **Resident Social Login (`Social sign-in`):** for accounts with Resident Portal access, link or unlink personal Google, Microsoft, Apple, Facebook, or LinkedIn accounts (`GET / POST / DELETE /api/me/social*`). If you are a hybrid staff + resident user currently signed in via a social provider (`authClass: "social_resident"`, `accountSecurityLocked: true`), account security changes (passwords, passkeys, email, and social link changes) are locked until you sign in with your password, passkey, or staff SSO.
- **Passkeys:** add, rename, or remove WebAuthn passkeys (fingerprint, face, Windows Hello, or security key).
  - Once your account has a passkey, adding another passkey on a new device requires confirming it's you. You can:
    1. Scan the browser's cross-device QR code with your phone;
    2. Click **Approve with Android app** (when you have the DoorKing Android app registered for push notifications) and tap the matching **2-digit verification number** in the notification on your phone; or
    3. On an already-enrolled device, open **User Settings → Passkeys → Approve another device** to generate a 10-minute approval code or QR code.
- **Fingerprint step-up keys:** lists hardware-backed Android biometric signing keys registered by the DoorKing Android app for instant fingerprint step-up confirmations and push passkey approvals. Click **Revoke** to remove a device's key.
- **Connected AI Clients:** lists AI assistants (such as Gemini or Claude) authorized via Model Context Protocol (MCP) OAuth, showing the exact relays, **Recent activity**, or **Staging & relays** permissions granted and when the client was last used. Click **Revoke** to immediately end an AI assistant's access.
- **Privacy & diagnostics:** when configured on the server, lets you opt in or out of anonymous analytics and performance timings (zero personal info, phone numbers, or gate codes) and click **Send test diagnostic**.
- **Password:** change your password (signs out all other browsers). If your organization enforces required SSO with passwords disabled, this card notes that password sign-in is turned off.
- **Delete account:** permanently delete your own account (`DELETE /api/me` with confirmation). Blocked if you are the sole admin of a gate or the sole server admin.
- **Server administrators vs. gate administrators:** gate admins manage only their assigned gates (including gate-scoped custom bridge OTA releases and `GET /api/gates/:phone/login-audit`). Server administrators (`users.is_server_admin`, managed via `cli.ts`) also manage server-wide operations such as global bridge OTA releases and `GET /api/admin/login-audit`.

### Step-up confirmation ("Confirm it's you")

Sensitive admin actions require recent strong confirmation (**step-up**), which stays valid for **3 hours** (configurable on the server):

- **Protected actions:** **Send to gate**, adding/editing/running **Schedules**, managing **Gate users** (creating, inviting, sharing, editing roles/SSO/MFA, forcing password resets, removing), managing **API keys** and **Outbound webhooks**, changing the **Gate login** or master code, registering/revoking/forgetting or remotely configuring a **Serial Bridge** (saving bridge **Network & server** settings, changing **Radio** settings, sending **Advanced AT** commands, **Recover radio**, or **Restart bridge**), configuring **Single Sign-On**, **Custom Domain**, or **Email & Gate Alerts**, **deleting gate data**, and linking/unlinking SSO. If a gate admin enables **Require strong sign-in for all admin actions** under System Settings, every admin change on that gate requires step-up.
- **Ways to satisfy step-up:**
  1. **WebAuthn Passkey** in your browser or the **Windows 11 app** (via native **Windows Hello** / WebAuthn);
  2. **Hardware biometric step-up** in the **Android app** (hardware-backed fingerprint/biometric key);
  3. **Single sign-on with strong authentication** (when your identity provider asserts a configured multi-factor authentication context / `strong_acrs`).

## 4. How changes reach the gate

The server keeps two versions of each gate's data:

- **What the gate has**, as of the last time you pulled from it;
- **Your working copy**, where all edits from Admins and Editors are staged.

Your staged edits reach the physical gate only when an Admin clicks **Send to gate** (or when a scheduled send runs). Colors show where each field stands:

| Color     | Meaning                                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Blue**  | Changed on the current settings page but not saved yet: click **Save to working copy**, or **Discard unsaved** to undo. |
| **Green** | Saved in the working copy, waiting for **Send to gate**.                                                                |
| No color  | Matches what was last pulled from the gate.                                                                             |

Hover over a green field to compare it with the gate's current value. **Reset to gate** (Editors and Admins) discards all unsent working-copy changes across every page so the working copy matches the gate again.

## 5. Getting data from the gate and sending changes

Under the gate's name at the top of the left-hand sidebar, a status badge shows whether your working copy **matches the gate**, has **changes not sent to the gate**, or has conflicts to resolve. The buttons at the bottom of the sidebar talk to the gate over its configured link:

- **Send to gate** (Admins) and **Reset to gate** (Editors and Admins): send the working copy to the gate, or discard all unsent changes. (While a send is running, **Reset to gate**, restoring an archived pull, and reverting a History change that replaces the working copy are temporarily refused until the send ends.)
- **Pull residents**: fetches residents, vendors, cards, and all board settings from the gate.
- **Pull transactions**: fetches the latest gate activity log (and triggers automatic camera snapshots if configured).

**Send to gate** shows a diff of every staged change and asks you to confirm before connecting. After sending, the server automatically pulls residents back from the gate to verify the transfer succeeded.

- **If a send says the system was programmed from another PC:** on direct links and Web Serial, someone downloaded to the board directly since your last pull. Click **Pull residents** first to review their changes, or—if you are a signed-in gate **Admin** (not an API key or AI client)—use **Overwrite** to skip the check and push your working copy anyway (**Overwrite** does not change what a DKS Cloud send does).
- **If the post-send check fails:** the job message reports one of four outcomes: (1) what the gate does not hold is still unsent; (2) your unsent changes were dropped and the working copy now matches the gate; (3) your unsent changes were dropped and the working copy was converted back to the **Area codes** setting (unsent again); or (4) your unsent changes were dropped and the **Area codes** setting could not be converted back, so it must be saved again (with the refusal reason shown).
- **Download stamps (`dks.sendOldStamp`):** on by default. On DKS Cloud sends to Series 30 and Series 4E gates, the server writes fresh download stamps so other DoorKing software can tell the board was changed; DKS Cellular and IM Server Modem sends also include the last pull's stamps as `OldSendStamp`. This setting does not affect the direct-link or Web Serial stamp check.
- **DK Cloud sending (opt-in):** available only for Series 30 gates connected through DKS Cloud (Cellular, Data over IP, VoIP, or IM Server Modem), using the gate's existing DKS login. It stays off until a gate admin turns on **DK Cloud** in Gate login settings, clicks **Find entry systems**, and chooses an **Entry system**. Pulls and live relays keep working as before, and there is no cloud-only push. Every DK Cloud send is still a full send. DK Cloud sends require a configured, healthy `doorking-cloud` sidecar. Today, DK Cloud can save the single-line display message and instruction, relay strike times, ordinary system information settings (talk time, outside-line digit, relay tones, postal and rotary-dial switches, and entry-code ranges), security levels, holiday dates, and hold-open schedules. It still refuses changes to area-code mode, Tracker on or off, the switch that makes security levels follow holidays, the facility-code switch, anti-pass back, elevator pages, and any hold-open or security-level time window that crosses midnight. A send that includes one of these is refused as a whole, including its other changes, and nothing is written. You see a midnight-crossing refusal after pressing **Send**, once DoorKing's website has been read and before anything is changed; a window the website already has does not stop other changes. Memory and anti-passback labels were confirmed against a live portal; blank security levels remain unconfirmed and are refused when edited. For residents, floor values `1`–`64` or blank can be set in the app (when **Floors** is switched on under **Gate configuration → Show on the page**) and sent through DK Cloud. The Web UI vendor form has no floor field; a valid floor (`1`–`64`) already stored on a vendor is kept and no longer blocks a DK Cloud send. Adding a resident with a floor (`1`–`64`) and removing it via DK Cloud were confirmed on a real gate (`2027-01-01`); changing a floor on an existing entry and vendor floors have not been tried live. Out-of-range gate floor values (`0`, `65`–`254`) and invalid website text remain refused until corrected. Restoring a portal snapshot restores valid portal floor numbers (`1`–`64`) over the prior gate floor, skips invalid portal floor text (keeping the prior gate floor or blank and reporting a note), and lets a blank portal floor clear a valid gate floor while preserving an out-of-range gate floor (`0`, `65`–`254`) with a note.
- **When a preview changes before you send:** Send, Overwrite, and Web Serial Send check that the preview you reviewed still matches what is staged. If someone changed the gate or working copy in the meantime, the send stops so you can review the updated preview and try again.
- **When a DK Cloud send fails:** the job message tells you what to do next:
  - _Changes were made in DK Cloud:_ a gate admin can review and overwrite them (which replaces the portal changes and sets the gate clock); other users should ask a gate admin.
  - _Send did not finish applying:_ a gate admin can send again to finish applying the changes; other users should ask a gate admin.
  - _Item cannot be sent automatically:_ Fix the problem above, then send again. There is no overwrite option.
  - _Outcome unknown:_ it is not known whether the gate received the change. While DoorKing's account lock is still active, sending is refused with the time when you can try again. Once that lock ends, click **Send again** or **Pull residents**: sending always reads the gate fresh first (for both unclear and unverified sends) in the same job, stops cleanly if the change already arrived (without logging a new send), continues only if the gate holds the old data or your current pulled base and your confirmed preview still matches, and stops without writing anything if the gate holds unexpected changes. To recover from unexpected changes, click **Pull residents** to accept the gate's reading as the new base, resolve any conflicts, and click **Send again**. Scheduled sends stay skipped while an unclear outcome is unresolved.
- **Protecting settings from conflicting saves:** if another user saves gate login, preferences, or settings while you are editing, the server stops your save and keeps the newer values. The page then shows the newer values. Check them and save again. Passwords have to be typed again. This protects every gate, even without DK Cloud.

On **Local RS-232 (Web Serial)** gates—or when an Admin uses the **Sync via USB / RS-232 (Web Serial)** on-site fallback on any existing gate—your desktop Chrome or Edge browser opens the local USB-to-RS-232 serial port directly while the server prepares the board image, verifies the post-send check pull, and records History.

On a **DoorKing 1812** gate, **Send to gate** can be greyed out when the server's operator has switched 1812 sending off (the default). Editing and **Save to working copy** still work; see [DoorKing 1812 Access Plus gates](#doorking-1812-access-plus-gates).

If you **Pull residents** while you have unsent working-copy changes, the server merges new gate data underneath your staged edits:

- **Conflicts:** if someone changed the exact same resident or setting at the gate and you changed it differently, a red conflict banner appears listing the gate's value and yours. Choose **Keep mine** or **Take the gate's** for each conflict before sending.
- **Structural changes at the gate:** if directory-code digit length or area-code mode changed at the gate, the gate's version wins and unsent working-copy edits are reset.

## 6. Residents and vendors

**Residents** and **Vendors** list every entry in the gate's directory: directory code, name, hidden status, phone, entry code, security level, floor, elevator reference, cards, and notes. (The Web UI vendor form has no phone, hidden toggle, floor, or elevator field.)

A gate that uses 10 area codes can hold a resident phone number with a letter (`A` to `F`) in it. Such a number cannot be kept when you switch the gate to 255 area codes: the change stops with `409 PHONE_INVALID` and names the number. Replace or clear that phone number, or delete the entry, then try again.

### Browsing, importing, and exporting

- **Filter & sort:** type in **Filter rows** (or the search bar on a phone) to search by name, directory code, phone, entry code, card number, email, or notes. Click any column header (or mobile filter chip) to sort.
- **Export CSV** (desktop): downloads `residents-<phone>.csv` or `vendors-<phone>.csv` in DoorKing Cloud's `ResidentsExport.csv` format (every directory slot in directory order, including empty slots, up to 25 cards per row, and `RESIDENTNOTES`).
- **Bulk CSV Import** (**Import CSV** button, Admins and Editors): upload a `.csv` file or paste CSV rows using either simple headers (`directoryCode,name,phone,entryCode,securityLevel,cards,note`) or DoorKing's `ResidentsExport.csv` format. Click **Preview diff** to inspect the exact working-copy additions, updates, and any row validation errors before clicking **Apply import**.
- **Bulk Edit / Delete (multi-select):** tick the checkboxes next to multiple rows on a computer—or **long-press** a resident/vendor card on a phone—to select multiple entries at once. From the selection bar, you can **Set level** (bulk-update the security level, 0–30) or **Delete** all selected entries in a single working-copy History event.
- **Inspecting an entry:** click any row to expand that person's last 5 gate visits (green = admitted, red = denied, with camera snapshots if available), view **Last edited by …** with full field-by-field change history, or click **Edit**.

### Adding or editing a resident or vendor

| Field                               | What to enter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Directory code**                  | 1–4 digits (matching the gate's configuration). Suggested vacant codes skip `000` and `001`, which DoorKing reserves for maximum talk time (manager's office or emergency).                                                                                                                                                                                                                                                                                                                            |
| **Name**                            | Up to 15 characters as shown on the entry panel directory (plain letters, digits, spaces, and punctuation).                                                                                                                                                                                                                                                                                                                                                                                            |
| **Phone (area + number)**           | The number the gate dials: 7 digits, 10 digits with area code, or 11 digits starting with `1` for long distance (for example `2145550100`).                                                                                                                                                                                                                                                                                                                                                            |
| **Entry code**                      | 4-digit keypad code (two people cannot share one). Click **Generate** to ask the server for a random non-colliding 4-digit code (`GET /residents/suggest-code`) that avoids weak patterns (repeating digits, sequences, or years). On a DoorKing 1812 gate the code has 5 digits and the same idea applies, and it also avoids the keypad columns `25800`, `02580`, and `08520` and patterns like `aabbb` and `aaabb` (for example `11222` and `11122`).                                               |
| **Security level**                  | **Enabled** (level 1: always works), **Disabled** (level 0: never works), or a level **2–30** (works during the time zones configured on the Security Levels page).                                                                                                                                                                                                                                                                                                                                    |
| **Floor / Elevator reference**      | Shown when Floors or Elevators are enabled for the gate under System Settings.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Hide from entry-panel directory** | Switch to hide a resident's name on the gate's call-box screen even when they have a phone number (visitors must dial their directory code directly). Adding a phone number to an already-hidden resident keeps them hidden until you switch this off. New entries without a name and phone—and all vendors—are hidden, and clearing a resident's name or phone hides them; an entry already shown on the gate without a phone stays shown unless you hide it, clear its name, or mark it as a vendor. |
| **Resident Portal & Email**         | Enter the resident's email address (stored locally on the server) and toggle **Enable Resident Portal / gate access for this resident** to send them a portal invitation. While an invite is pending, click **Resend invite** to send a fresh link. Disabling portal access or changing the email immediately revokes the previous resident's sessions, password, and passkeys.                                                                                                                        |
| **Cards**                           | Up to 25 card or transmitter numbers (`00000`–`65405`) per person.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Notes**                           | Up to 500 characters of local notes (visible to staff managing this gate; never sent to the DoorKing controller).                                                                                                                                                                                                                                                                                                                                                                                      |

- **Welcome & PDF… (`ResidentInstructions.pdf`):** click **Welcome & PDF…** in the resident editor to open the **Resident welcome & instructions** dialog. You can customize or copy a ready-to-send welcome message to your clipboard, or click **Download PDF** to generate a personalized, pre-filled DoorKing **`ResidentInstructions.pdf`** handout (form 1834-066) containing the building manager/HOA phone number, Touch-Tone grant access digit, the resident's directory code, and their 4-digit entry code.
- **Delete vs. Remove code:** **Delete** clears the person's name, phone, entry code, and cards while leaving the directory code as a vacant slot on the gate. **Remove code** deletes the entry and removes the directory code slot from the gate completely.
- **Duplicates:** if two entries share a directory code, entry code, or card number, a red alert lists every conflict. **Send to gate** is blocked until all duplicates are resolved.

## 7. Activity and Insights

### Activity

The **Activity** page (formerly called Transactions) shows everything that happened at the gate, newest first: who was admitted, who was denied, and controller/portal events. The server keeps every event it has ever pulled, even after the gate hardware's own memory rolls over.

- Filter by time window (last 24 hours, 7 days, 30 days, or all), search text, or event type; sort by column; or click **Download CSV**.
- Up to 2,000 events load initially; click **Load older transactions** at the bottom to load earlier batches of 2,000.
- **Green** rows were admitted, **red** rows were denied, and **amber** rows are system/schedule events (such as scheduled hold-open start/end).
- Click a resident's or vendor's name or number to jump straight to their entry on the Residents or Vendors page.
- When cameras are configured, the **Camera** column displays event snapshots and video clips (see [Cameras](#12-cameras)).

### Insights

The **Insights** page analyzes your gate's activity history over a selectable **30**, **90**, **180**, or **365**-day window to surface access-hygiene issues and traffic patterns:

- **Summary KPIs & Hourly Activity chart:** displays **Total Events**, **Admits**, **Denies**, and **Open Cycles**, alongside an **Hourly Activity** bar chart showing peak gate usage by hour of day.
- **Dormant Residents:** residents who have an entry code or card assigned but have recorded zero gate activity during the selected period (click any row to open their directory entry).
- **Dormant Cards:** individual assigned card/transmitter numbers with zero uses in the selected window, so you can reclaim unused remotes.
- **Dormant Codes:** assigned 4-digit keypad entry codes that have not been used in the selected window.
- **Unknown Cards:** unassigned card numbers that attempted to open the gate, showing total attempts, admits vs. denies, last seen time, and a one-click **Camera snapshot** button to see who used the card.
- **High-Frequency Entry Codes:** keypad entry codes used unusually often (helping spot shared or leaked codes).
- **Daily Volume:** day-by-day breakdown of admits, denies, and total gate cycles over the selected period.

## 8. Gate settings and Live Relays

In the desktop sidebar, controller settings live under **System**; on phones, **Live Relays** is available from the **Gate** tab and all board configuration tabs are grouped under **Board Settings**. Except for **Live relay control**, edits on these pages go to the working copy first: click **Save to working copy**, then **Send to gate**.

### Live Relays & Timed Hold-Open

A **relay** is a switch inside the gate controller (typically relay 1 opens the main entry gate, relay 2 opens the exit gate, and relay 0 controls an auxiliary door or barrier).

- **Live relay control** (Admins for hold/release; Editors and Admins for momentary pulse via `POST /relays/{relay}/pulse`): **changes the physical gate immediately.** Each enabled relay appears as a live button (amber when held open, outlined when normal/closed).
- **DoorKing 1812 relays:** a 1812 has 8 relays (0–7), offers only **Hold open** and **Release**, shows **Unknown (comm error)** when an expansion relay is not answering, and over **Network (TCP)** is read only when you tap **Refresh state** (no background refresh). See [DoorKing 1812 Access Plus gates](#doorking-1812-access-plus-gates).
- **Timed Hold-Open:** before holding a relay open, choose a duration from the hold selector:
  - **Auto-release after 15 min**, **30 min**, **1 hour**, **2 hours**, or **4 hours**, or
  - **Hold until manually released**.
    When you hold a relay open with a timer, the server schedules an automatic release and displays an active countdown banner showing when the relay will release and who started it. You can release the relay early or click **Cancel timer** to keep it held open indefinitely. Timed hold-open auto-releases are **never abandoned** on any live-relay connection type: failed releases start retrying after **30 seconds** and double (exponential backoff) up to a **30-minute** cap until the relay is released or the timer is cancelled. If a Serial Bridge reconnects with its serial adapter ready, the server retries immediately. Gate admins are alerted on the **3rd failed attempt** and again every **24 hours** while the release keeps failing.
- **Visible Gate Relays filtering:** each user can choose which relays appear in their own Resident View, Android app, and Android Auto under **User Settings → Visible gate relays**.
- **Recorded relay holds & "Remove record":** every hold is recorded by the server (timed or untimed). If you try to change a gate's **Model**, **Board revision**, or **Connection type** while a relay is recorded as held and the new choice has no live relays (or removes that relay), the change is refused until you release the relay—or use **Remove record** under **Recorded relay holds** (nothing is sent to the gate; any auto-release timer for that record is dropped).
- **Relay settings** (under **Live Relays** on desktop or **Board Settings → Relays** on a phone): configure each relay's friendly **name**, **strike time** (`0`–`99` seconds on a momentary admit), **tone to open** digit (the phone keypad key a resident presses during an intercom call to open that relay—each digit can only be used once), **entry code range**, and postal switch / rotary dial 9 options. For Relays **0–2**, set **both** From and To (or leave both blank), keep **From ≤ To**, and do not overlap ranges across Relays 0–2.
- **Tracker expansion boards:** if your installer fitted Tracker expansion boards for relays 3–18, enable **Tracker** under **System Settings → Gate configuration** and tick the active expansion relays here. While Tracker 1 or Tracker 2 is active, its command relay strike time reads `0` (read-only) and your intended value stays saved so switching Tracker off restores it without silently overwriting it. Saving an explicit `0` while unlocked clears the remembered value.
- **Stored-not-in-use notes:** Board Settings, Send Preview, Preferences, Gate Email, and History show plain-language notes (`notes[]`) when a saved setting is dormant or paused, such as a disabled parent switch, an unsupported capability, paused custom SMTP, or a non-openable buzz relay.

### Display

Customizes the messages shown on the gate's screen (**Single Line** or **8 Line** display mode).

### Hold Open

Up to 7 recurring weekly schedules plus 1 holiday schedule when the gate holds selected relays open automatically (for example, weekday business hours).

### Holidays

Up to 32 holiday dates (`MM/DD`). Turning on **Holidays for Security Levels** makes the 4th time zone (**HOL**) of every security level apply on those dates.

### Security Levels

Configures levels **2–30**, each with 4 time zones specifying start/end times, days of the week, allowed relays, and (when enabled) elevator floors.

### Facility Codes

Enables facility-code checking and lists up to 10 facility codes (`000`–`255`) accepted by the gate's card readers.

### Elevator Reference and Relay / Elevator

Shown when **Elevators** is enabled under **System Settings → Gate configuration**. Configures which elevators and floor-button timeouts apply to each of the 8 elevator references.

### Anti-Pass Back

Prevents a single card from being passed back to let multiple cars in (**Passive**, **Active**, or **Trap** mode, "in" and "out" relays, counters, and re-sync settings for security levels 2–27).

### Gate Settings & Device Association

- **Gate Settings:** sets **Talk time** (maximum intercom call duration, up to 4 minutes 14 seconds) and the outside-line dial prefix, and displays read-only hardware values reported by the gate (**Dial type**, **Multiple systems**, **System memory**, **Memory chips**, and **Last download stamp 1 & 2**).
- **Device Association:** names ranges of card/transmitter numbers (`00000–65405`, such as `Residents 00001–00500`) so card events in **Activity** show the group name.

## 9. History

**History** (pinned at the bottom of the sidebar) records every action on the gate, newest first, with who performed it and when: pulls, sends, live relay commands, working-copy edits, reverts, resident notes, camera changes, gate login updates, user access changes, API keys, and webhooks.

- **Inspect & Revert:** click any event with change details to view the before-and-after values for every field. Admins and Editors can click **Revert** on working-copy changes to undo them in the working copy (ready for the next **Send to gate**).
- **Past pulls (`Past pulls` archive):** archives up to 50 distinct residents pulls per gate. Expand **Past pulls** to **Compare** any archived pull's diff against your current working copy, or click **Restore** (Admins and Editors) to restore that snapshot into the working copy (nothing touches the physical gate until **Send to gate**).
- **Login Audit** (Admins, collapsed accordion): lists recent successful sign-ins and failed authentication attempts for users of this gate, including timestamp, username, method (password, passkey, SSO, etc.), IP/client info, and failure reason.
- **Email delivery log** (Admins, collapsed accordion): shows up to 50 of the most recent gate alert and notification emails queued or sent for this gate, including recipient, category, subject, status (**Sent**, **Queued**, **Retrying**, or **Failed**), and any SMTP error message.

## 10. Schedules (scheduled transfers)

**Schedules** (labeled **Scheduled Transfers** in some views, Admins only) lets the server talk to the gate automatically on a recurring schedule—for example, pulling transactions and camera snapshots every night.

- Choose the days of the week, time of day (24-hour clock), and actions: **Send working copy to gate**, **Pull residents**, **Pull transactions**, and/or **Get camera snapshots**. Scheduled sends are skipped automatically when the working copy already matches the gate. (On **Local RS-232 (Web Serial)** gates, only **Get camera snapshots** can be added because gate transfers require a connected desktop browser; when editing an existing schedule, any previously saved actions that are paused under the current connection type or 1812 read-only mode stay intact unless you remove them.)
- Schedules use the gate's saved DKS login (**System Settings → Gate login**).
- Click **Run now** to trigger a schedule immediately, or **Edit** / **Delete** to update it. Each schedule shows the timestamp and result of its last run.

## 11. System Settings

Non-admin users (**Editor** and **Read only**) see the gate's configuration and Device Association here (read-only for `readonly` users). All other sections on **System Settings** are for gate **Admins**.

### Gate login & connection types

Stores the 4-digit **master code**, **connection type**, and either the **DKS user / password** (plus optional **DKS System Phone** override for dual-panel sites) or the direct/serial target (**Host / Port** for Network TCP, **Serial device / Baud rate** for RS-232 Direct, **Bridge device** for Serial Bridge, or **Baud rate** for Local RS-232 Web Serial) used by pulls, sends, live relay commands, and schedules for this gate. Leave the password or master code blank to keep the existing saved value. Unrelated Gate Login edits keep an already-stored `serialBaud` when the connection type stays the same. Direct-link target fields, `bridge`, and `dksPhone` are visible only to gate admins in **Gate login**. A new DKS login is verified with DKS Cloud before saving; a new master code, connection type, or target is verified by running a residents pull first (or via a browser Web Serial pull when changing the master code on a **Local RS-232 (Web Serial)** gate).

Eight connection types are supported (4 via DKS Cloud SOAP, 3 direct server-to-controller links when enabled in `config.json`, and 1 client-bridged browser Web Serial mode). **Series 4E** (`1803PC`/`1815`/`1817`/`1818`) gates can use **IM Server Modem**, **RS-232 Direct**, and **Local RS-232 (Web Serial)** only (no TCP/IP, no live relays, no 255 area codes, no outside-line digit; **MemPLUS Off** hides cards, security levels, elevators, and Tracker; **1818** removes Relay 0; Anti-Pass Back editing is hidden; Web Serial add uses the family's firmware range with no 255-area-code restriction). DoorKing 1812 gates can use five of them (DKS Cellular, IM Server Modem, Network (TCP), RS-232 Direct, and Local RS-232); DKS Data over IP, DKS VoIP, and Serial Bridge are for Series 30 gates only:

- **DKS Cellular** (`dks_cellular`, default): syncs individual board files (`names.bin`, `phone.bin`, `cards.bin`) with change maps on send, pulls the full transaction ring buffer, and supports live relay control (`/cellular`).
- **DKS Data over IP** (`dks_data_ip`) and **DKS VoIP Voice + Data** (`dks_voip`): client-mode DKS Cloud connections that pack and unpack a single `131,072`-byte `FULLHTTP.BIN` full board image on resident pulls and sends, pull the full transaction ring buffer, and support live relay control (`/client`).
- **IM Server Modem** (`im_server_modem`): dial-up modem connection via DKS IM Server (20-second default dial delay, 20-minute session timeout) that performs incremental transaction pulls using a saved 12-byte transaction cursor (`last_tx_marker`). Live relay control (`GetRelays` / `SetRelays`) and Resident Portal "Buzz Me In" remote gate opening are not available on IM Server Modem gates.
- **Network (TCP)** (`network_tcp`, when `transports.network.enabled` is on): connects directly from the server over TCP/IP (for example to a DoorKing 1830-185 network adapter on port `1040` or a DoorKing 1812 network adapter on port `1500`, when allowed by the server's `transports.network` settings), syncs the board image, pulls the transaction log, and supports live relay control without DKS Cloud credentials. A direct connection to a DoorKing 1812 pauses that panel's own transaction emails while it is open, so 1812 relays are refreshed only on demand.
- **RS-232 Direct** (`rs232`, when `transports.serial.enabled` is on and the optional `serialport` package is installed on the server): connects directly over a server-attached serial port (`/dev/ttyUSB0`, `/dev/ttyACM0`, `/dev/ttyS0`, or `COM3` at `9600` or `19200` baud; hardware flow control is on for Series 30 and off by default for DoorKing 1812), syncs the board image, and pulls the transaction log without DKS Cloud credentials. Supports live relay control on Series 30 panels (not on DoorKing 1812, where live relays require DKS Cellular or Network TCP).
- **Serial Bridge** (`serial_bridge`, when `transports.bridge.enabled` / `BRIDGE_ENABLED` is on): connects to a Waveshare **ESP32-P4** Serial Bridge at the gate site—**`p4-eth`** (`ESP32-P4-POE-ETH`, wired Ethernet/PoE only, no onboard wireless), **`p4-wifi6`** (`ESP32-P4-NANO-WIFI6-DB`, with onboard `ESP32-C5-MINI-1U` Wi-Fi 6 + BLE 5 over SDIO), or **`p4-nano`** (`ESP32-P4-NANO`, with onboard `ESP32-C6-MINI-1` Wi-Fi 6 + BLE 5 over SDIO)—driving a Waveshare USB-TO-LoRa stick (`1A86:55D3`) on its USB 2.0 HS OTG port at **fixed `19200` baud 8N1** (`UD-F4`; the gate controller's serial port must be set to `19200` baud, and a `serialBaudWarning` notice is shown if the selected controller model does not list `19200` baud). The bridge dials out over TLS (`wss://<PUBLIC_HOST>/api/bridge/v1`, port 443) with hardware-backed ECDSA P-256 authentication, requiring no inbound ports at the gate. Bridges are **owned by the gate** (`bridge_devices.gate_phone`) and managed by any **Admin** of that gate (`GET/POST /api/gates/{phone}/bridges`, `PUT/DELETE /api/gates/{phone}/bridges/{id}`, `POST /api/gates/{phone}/bridges/{id}/identify`, `POST /api/gates/{phone}/bridges/{id}/revoke`, plus remote administration under `/api/gates/{phone}/bridges/{id}/…`), staying attached to the gate even when switching the gate's active connection type away from `serial_bridge`. To claim a bridge when adding a gate or from **System Settings → Gate login** / **Bridge devices**, use any of the four browser provisioning paths in [Browser Bridge Provisioning & Gate-Owned Bridges](#browser-bridge-provisioning--gate-owned-bridges-system-settings--bridge-devices)—no physical BOOT button press is needed because `GPIO35` is shared with Ethernet RMII `TXD1`. Supports `131,072`-byte `FULLHTTP.BIN` resident pulls/sends (with automatic `+++\r\n` radio AT trigger-sequence checks on send previews, sends, and pulls), full transaction buffer pulls, live relay control (`M`/`P`/`R`/`T`), Resident Portal "Buzz Me In", scheduled transfers, and live remote administration (see [Remote Bridge Administration](#remote-bridge-administration-system-settings--bridge) below).
- **Local RS-232 (Web Serial)** (`local_serial`): connects directly from a gate admin's laptop (`Chrome` or `Edge` over HTTPS or `localhost`) using a USB-to-RS-232 adapter (`9600` or `19200` baud; hardware flow control is on for Series 30 and off by default for DoorKing 1812) with no DKS Cloud account and no server-side serial wiring. All working-copy editing, conflict detection, History, pull archive, and resident requests stay on the server; when you plug into the gate on-site, your browser bridges **Pull residents**, **Pull transactions**, **Send to gate**, and (on Series 30 panels only) **On-site Live Relays**. Server-initiated background pulls/sends, remote live relays, and Resident Portal "Buzz Me In" are disabled (`capabilities.serverInitiated: false`), while resident self-service code rerolls and directory visibility toggles stage cleanly in the working copy and alert admins to sync on-site.
- **On-site Web Serial fallback for any gate:** even when a gate's primary connection type is DKS Cellular, Data over IP, VoIP, IM Server Modem, Network TCP, RS-232 Direct, or Serial Bridge, a gate admin on-site with a laptop and USB-to-RS-232 cable can use **Sync via USB / RS-232 (Web Serial)** in the desktop browser to pull residents, pull transactions, send the working copy, or operate relays locally without changing the gate's saved `connType`.
- **Dual-panel sites sharing one DKS System Phone (`dksPhone`):** when two DoorKing controllers share one phone line / DKS System ID with different master codes, add the second panel with the shared 10-digit System Phone in `dksPhone`; the server allocates a unique synthetic `900...` gate key for URLs and storage while sending `dksPhone` to DKS Cloud.

### Model, board revision & MemPLUS

On **Add a gate** and **System Settings → Gate connection**, you can optionally set **Model**, **Board revision**, and (on Series 4E) **MemPLUS**. Leaving a field at **Not set** or **Unknown** hides nothing. Setting a model, revision, or **MemPLUS Off** hides features that hardware lacks (for example, `1834` removes Relay 0, cards, security levels, Anti-Pass Back, elevators, and Tracker; Series 30 revision cutoffs remove 255 area codes below `E`, remove `19200` baud below `L` on the `1838` and below `M` on the other Series 30 models, and remove live relays below `Y`). If a pull's `Memory chips` byte disagrees with your choice, the notice is advisory only and states what **the last pull reports**—never what the board definitely has.

### Browser Bridge Provisioning & Gate-Owned Bridges (System Settings → Bridge devices)

Under **System Settings → Bridge devices**, gate **Admins** can provision, claim, and manage every ESP32-P4 Serial Bridge owned by the gate:

- **Active & Standby gate-owned bridges:** lists each registered bridge with its online dot, **Active** / **Standby** / **Revoked** status chip, board variant badge (**`P4 PoE Ethernet`** for `p4-eth`, **`P4 Wi-Fi 6 + PoE`** for `p4-wifi6`, or **`P4 Nano`** for `p4-nano`), hardware identity key-source badge (**`Hardware-sealed (ECDSA eFuse)`** vs. **`Software NVS (bench)`**), serial readiness chip (**`Serial ready`** / **`Serial not ready`**), formatted 16-character `deviceId` (`xxxx-xxxx-xxxx-xxxx`), firmware version, and `19200 baud`.
- **Per-bridge actions:** click **Use for Serial Bridge** on a Standby bridge to switch the gate to `serial_bridge` and make that bridge Active in one click; **Rename** inline; **Identify** (enabled when `features` includes `"identify_led"`, or labeled **`Identify (console-only)`** when no external LED is wired); **Manage** to open the remote [Bridge Administration](#remote-bridge-administration-system-settings--bridge) panel; **Print label**; **Revoke** (step-up confirmation; immediately closes the live WebSocket with `4003` and stops any running transfer with `BRIDGE_REVOKED`); or **Forget** (step-up confirmation; disabled while a bridge is Active and not revoked).
- **Permanent `deviceId` QR label printing (`Print label`):** generates a printable equipment label containing the bridge's display name, formatted 16-hex **Device ID** (`xxxx-xxxx-xxxx-xxxx`), and a QR code encoding the permanent `deviceId`. The ephemeral RAM-only 8-character `claimCode` (`XXXX-XXXX`) is **never** printed on labels.

#### Four Browser Provisioning Paths

You can point a new bridge at this server (`wss://<PUBLIC_HOST>/api/bridge/v1`) and claim it into the current gate from **System Settings → Bridge devices** using any of four paths:

1. **Local Setup Page (`GET /`) LAN Handoff (`Provision over LAN`):**
   - Works in **every web browser**—including **iOS Safari**, **macOS Safari**, and **Firefox**—with **zero Mixed Content** because the HTTPS web app never calls `fetch()` to a local `http://` address directly (`PC-21`, `CP-9`).
   - Displays the server's `bridgeHost` (`<PUBLIC_HOST>`) with a copy button and accepts the bridge's LAN IPv4 address (for example `192.0.2.25`) or `<hostname>.local` to generate a one-click launch/copy link: `http://<bridge-ip-or-host>/?serverHost=<encoded bridgeHost>`.
   - Opening the link in a new tab loads the bridge's built-in `GET /` Local Setup Page with `serverHost` prefilled (and when the bridge is already linked, `GET /` runs protocomm Security 2 in pure JavaScript on `http://` where `crypto.subtle` is unavailable).
   - Copy the `deviceId` and 8-character `claimCode` (`XXXX-XXXX`) shown on the Local Setup Page and paste them directly into the dialog's registration form to claim the bridge.
2. **USB-C Web Serial (`Set up over USB-C (Web Serial)`, Desktop Chrome / Edge / Opera):**
   - Plug a standard USB-C cable into the ESP32-P4's dedicated **CH343P USB-C UART0** port (separate from the USB 2.0 HS OTG port that holds the Waveshare LoRa stick—no 3.3 V header adapter is needed).
   - Opens the port at **`115200` baud `8N1`** (`flowControl: "none"`) and **immediately de-asserts both DTR and RTS** (`port.setSignals({ dataTerminalReady: false, requestToSend: false })`, `C-10` / `PC-3`) before any read or write, never asserting either signal afterwards—because on both Waveshare P4 boards RTS drives `EN` (reset) and DTR drives `GPIO35` (Ethernet RMII `TXD1`). If the bridge was mid-boot when the OS opened the port, the provisioner automatically waits and retries `info`.
   - Exchanges `\n`-terminated NDJSON (`info`, `configure`, `identify`) while ignoring human console prompts (`dks> `) and ESP-IDF log lines, displays the bridge's hardware badges, lets you configure `serverHost` and Ethernet settings (plus Wi-Fi SSID/password **only** when `features` includes `"wifi"` on `p4-wifi6` or `p4-nano`), and claims the bridge in **one click** using the read `deviceId` and `claimCode`.
3. **Zero-Touch PoE Ethernet Claim:**
   - When a bridge is flashed with a firmware build that sets `CONFIG_DKS_DEFAULT_SERVER_HOST`, plugging in PoE Ethernet causes it to dial out to the server automatically on first boot.
   - Enter its 16-hex **Device ID**, a **Name**, and its 8-character Crockford Base32 **Claim code** (`XXXX-XXXX`, read from the USB-C console or Local Setup Page) in **Register a bridge**, tick **Switch gate to Serial Bridge after registering** if desired, and click **Register bridge** (requires step-up confirmation).
4. **Web Bluetooth (`Set up over Bluetooth (p4-wifi6 / p4-nano)`, Chrome / Edge on Desktop or Android):**
   - Available for **`p4-wifi6`** (`ESP32-P4-NANO-WIFI6-DB`) and **`p4-nano`** (`ESP32-P4-NANO`) bridges advertising `DKS-Bridge-*` (`d9a40000-7b3c-4f2e-9a1d-6c8e5f102b00`, `PC-2`, `CP-2`). On these wireless variants, BLE is active while unlinked (`linked == 0`) and re-enables automatically after 10 minutes (`600 s`) offline post-link (`AD-40`).
   - Reads `info` over the Control characteristic, prefills `deviceId` and unlinked `claimCode`, configures `serverHost`, Ethernet, and Wi-Fi, and claims the bridge.
   - **`p4-eth` note:** **`p4-eth`** (`ESP32-P4-POE-ETH`) has **no onboard wireless radio** (no Wi-Fi or Bluetooth); use **Local Setup Page (`GET /`) LAN Handoff**, **USB-C Web Serial**, or **Zero-Touch PoE Ethernet Claim** for `p4-eth`.

#### Browser Provisioning Matrix & `p4-eth` vs. `p4-wifi6` / `p4-nano` Capabilities

| Capability / Provisioning Path                                                               | `p4-eth` (`ESP32-P4-POE-ETH`)                         | `p4-wifi6` (`ESP32-P4-NANO-WIFI6-DB`) / `p4-nano` (`ESP32-P4-NANO`)                                                              | Desktop Chrome / Edge / Opera          | Android Chrome / Edge                  | Firefox & Safari (macOS / iOS)     |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------- | ---------------------------------- |
| **Onboard network hardware**                                                                 | 100 Mbps RJ45 Ethernet + PoE only (no wireless radio) | 100 Mbps RJ45 Ethernet + PoE **plus** `ESP32-C5-MINI-1U` (`p4-wifi6`) or `ESP32-C6-MINI-1` (`p4-nano`) Wi-Fi 6 & BLE 5 over SDIO | —                                      | —                                      | —                                  |
| **1. Local Setup Page (`GET /`) LAN Handoff** (`http://<bridge-ip-or-host>/?serverHost=...`) | Supported (Ethernet / PoE)                            | Supported (Ethernet / PoE or Wi-Fi)                                                                                              | Supported (zero Mixed Content)         | Supported (zero Mixed Content)         | Supported (universal browser path) |
| **2. USB-C Web Serial** (`115200` 8N1 over CH343P UART0, DTR/RTS de-asserted `C-10`)         | Supported (`serverHost` + Ethernet, 1-click claim)    | Supported (`serverHost` + Ethernet + Wi-Fi, 1-click claim)                                                                       | Supported (`'serial' in navigator`)    | Not supported                          | Not supported (use LAN `GET /`)    |
| **3. Zero-Touch PoE Ethernet Claim** (`CONFIG_DKS_DEFAULT_SERVER_HOST` + `claimCode`)        | Supported                                             | Supported                                                                                                                        | Supported                              | Supported                              | Supported                          |
| **4. Web Bluetooth** (`DKS-Bridge-*` GATT)                                                   | Not available (no BLE radio; use LAN or USB-C)        | Supported (unlinked or after 10 min offline)                                                                                     | Supported (`'bluetooth' in navigator`) | Supported (`'bluetooth' in navigator`) | Not supported (use LAN `GET /`)    |
| **Permanent `deviceId` QR Label Printing**                                                   | Supported (`claimCode` never printed)                 | Supported (`claimCode` never printed)                                                                                            | Supported                              | Supported                              | Supported                          |

### Remote Bridge Administration (System Settings → Bridge)

When a gate has one or more registered ESP32-P4 Serial Bridge devices, any **Admin** of that gate can inspect and manage them from the web app, Android app, or Windows app under **System Settings → Bridge** (or by opening a bridge in the gate's **Bridge Devices** card; see [Bridge Administration in the Android and Windows apps](#9-bridge-administration-in-the-android-and-windows-apps)). Every remote-administration request runs directly over the bridge's authenticated WebSocket (`Cache-Control: no-store`), allows one command in flight per bridge with a 30-second timeout and zero automatic retries (`INV-23`), and requires **step-up confirmation** for all state-changing actions (**Network & server**, **Radio**, **Advanced AT**, **Recover radio**, and **Restart**).

#### 1. `p4-eth` vs. `p4-wifi6` / `p4-nano` capability differences (`RC-26`)

The Bridge panel adapts automatically to the hardware variant and feature flags (`features`) reported by the bridge:

- **`p4-eth` (`ESP32-P4 PoE Ethernet`, `ESP32-P4-POE-ETH`):** wired Ethernet/PoE only (`!features.includes("wifi")`). Wi-Fi SSID, Wi-Fi RSSI (`null`), and all Wi-Fi setup hints are omitted and hidden across both **Status** and **Network & server**, and Bluetooth is not present.
- **`p4-wifi6` (`ESP32-P4 Wi-Fi 6 + PoE`, `ESP32-P4-NANO-WIFI6-DB`):** includes an onboard `ESP32-C5-MINI-1U` co-processor over SDIO for Wi-Fi 6 and BLE 5 (`features` includes `"wifi"` and `"ble"`). Shows live Wi-Fi SSID and RSSI in **Status**, and displays the current Wi-Fi SSID (read-only) in **Network & server**.
- **`p4-nano` (`ESP32-P4-NANO`):** includes an onboard `ESP32-C6-MINI-1` co-processor over SDIO for Wi-Fi 6 and BLE 5 (`features` includes `"wifi"` and `"ble"`). Shows live Wi-Fi SSID and RSSI in **Status**, and displays the current Wi-Fi SSID (read-only) in **Network & server**.
- **Hardware key-source badge (`keySource`):** displays **`Hardware-sealed (ECDSA eFuse)`** (`ecdsa_efuse`, where the P-256 identity private key is burned into ESP32-P4 `BLOCK_KEY5` and signatures are computed inside the hardware ECDSA peripheral) on locked production bridges, or **`Software NVS (bench)`** (`nvs_sw`) on unlocked bench bridges, alongside chip revision (`chipRev`), flash encryption (`flashEncryptionEnabled`), and NVS encryption (`nvsEncrypted`) state.
- **Identify LED (`identify_led`):** the **Identify** button blinks an external LED only when `features` includes `"identify_led"`; otherwise it is labeled **`Identify (console-only)`** because the identify command logs to the USB-C console.

#### 2. Live Status (`GET /api/gates/{phone}/bridges/{id}/status`)

Click **Refresh** to read live telemetry from the bridge (`status_get`, `RC-6`/`RC-26`; works even while a gate pull or send is running):

- **Hardware & firmware:** board variant (`p4-eth` / `p4-wifi6` / `p4-nano`), chip revision, key-source badge (`ECDSA eFuse` vs. `Software NVS`), flash/NVS encryption status, firmware and ESP-IDF versions, uptime, last reset reason, and any core-dump crash note (`The bridge restarted after a crash in <task>.`).
- **Diagnostics & memory (`diag` / `heap` / `stacks`):** free and minimum-free internal SRAM, free PSRAM, and per-task stack high-water marks.
- **Network & WebSocket (`network` / `ws`):** active link (`ethernet` or `wifi`), Ethernet link status, IPv4 mode (`dhcp` or `static`), IPv4 address, gateway, DNS server, WebSocket server host and connection state, and—on **`p4-wifi6`** and **`p4-nano`** only—Wi-Fi SSID and RSSI (`null` and hidden on **`p4-eth`**).
- **USB serial & radio (`usb` / `serial` / `radio`):** USB 2.0 HS OTG serial readiness (`ready`), fixed `19200` baud speed, USB VID/PID, `rxBytes` / `txBytes` / `dropped` byte counters, LoRa radio state (`ok`, `busy`, `unknown`, `updating`, or `replug_needed`), bench profile verification flag, last network trial outcome (`none`, `committed`, or `reverted`), and TLS monotonic clock floor (`clock`).

#### 3. Device Logs (`GET /api/gates/{phone}/bridges/{id}/logs`)

Reads the bridge's in-RAM boot log ring (`logs_get`, `RC-12`) in plain-text monospace:

- Use **Load older** / **Load newer** (`?since=&max=`) to page through log lines (`lines`, `next`).
- If older bytes have rolled out of the ring buffer (`lost: true`), the viewer notes `Older lines were overwritten.`
- The log ring never contains Wi-Fi passwords, private keys, nonces, signatures, or claim codes.

#### 4. Network & Server Settings + 300-Second Auto-Revert Trial (`GET/PUT /bridges/{id}/config`, `GET /bridges/{id}/config/trial`)

Step-by-step procedure to change a bridge's hostname, Ethernet IPv4 settings, or server host remotely:

1. Open the **Network & server** sub-card (`GET /bridges/{id}/config`).
2. Edit the **Hostname** (1–32 lowercase letters, digits, and hyphens), switch **IPv4 mode** between **DHCP** and **Static** (entering IPv4 address, netmask, gateway, and DNS such as `192.0.2.10`; leave **Gateway** or **DNS** empty to clear a saved static gateway or DNS server), or update the **Server host** (`gate.example.com`, optional `:443`).
3. **Wi-Fi password restriction (`INV-24`):** Wi-Fi passwords are never accepted or sent over remote administration. On **`p4-wifi6`** and **`p4-nano`**, the current **Wi-Fi SSID** is shown read-only with the note: `Wi-Fi can be changed only at the bridge (Bluetooth, USB-C console/Web Serial, or encrypted local setup).` On **`p4-eth`**, Wi-Fi fields and hints are omitted completely.
4. Click **Save** and complete **step-up confirmation** (`PUT /bridges/{id}/config`).
5. **300-second (5-minute) auto-revert safety trial (`RC-7`, `SB-21`):**
   - When any setting changes, the bridge snapshots its previous working network and `serverHost` configuration (`prev_net`), sets `trial = 1`, replies `202` (`{ restarting: true, trialSeconds: 300 }`), and restarts cleanly.
   - While the trial is active, the panel polls `GET /bridges/{id}/config/trial` (`pending` → `committed`, `reverted`, or `timed_out`).
   - **Committed:** if the bridge reconnects and completes `welcome` with the server within **300 seconds (5 minutes)**, it permanently commits the new configuration (`lastChange: "committed"`) and records `Bridge network change kept` in gate History.
   - **Auto-reverted:** if the new IP, gateway, DNS, or `serverHost` prevents the bridge from reaching the server within **300 seconds**, the bridge automatically restores its previous `prev_net` settings (`lastChange: "reverted"`) and restarts back onto the last working connection. When it reconnects, the server records `Bridge network change reverted after 300 s without reaching the server` in gate History and sends a `gateFailures` alert to gate admins.

#### 5. LoRa Radio Settings & Far-Unit On-Site Matching Warning (`GET/PUT /api/gates/{phone}/bridges/{id}/radio`)

Configures the Waveshare USB-TO-LoRa stick (`1A86:55D3`) attached to the bridge:

- **AT control disabled until bench-verified (`BRIDGE_RADIO_UNVERIFIED` / `BRIDGE_RADIO_QUERY_UNSUPPORTED`):** remote radio AT commands are enabled only when the bridge firmware advertises `"radio_at"` in `features` (after the radio's AT reply profile is verified on the hardware bench). Until verified, radio editing and AT controls are disabled with `AT control is disabled until the radio's replies are verified on the bench.` Likewise, live **Read from radio** is available only when `readSupported` is `true` (`config.transports.bridge.radioQueries`); otherwise `GET /bridges/{id}/radio` returns `BRIDGE_RADIO_QUERY_UNSUPPORTED` for live queries and displays the cached `DB-4` values last set by this server (`Last set by this server <time>` or `Not known yet`).
- **Editable `RC-9` parameters:** Spreading Factor (`SF`, `7`–`12`), Bandwidth (`BW`, `0` = 125 kHz, `1` = 250 kHz, `2` = 500 kHz), Coding Rate (`CR`, `1`–`4`), TX Power (`PWR`, `10`–`22` dBm), Network ID (`NETID`, `0`–`255`), TX Channel and RX Channel (`TXCH` / `RXCH`, `0`–`81`), Address (`ADDR`, `0`–`65535`), Listen Before Talk (`LBT`, `0` = off / `1` = on), and Encryption Key (`KEY`, `0` only — non-zero `KEY` enables AES-128-CBC 16-byte padding and corrupts Series 30 serial frames). Only fields you changed are sent (at most **8 commands** per save, in fixed order `SF`, `BW`, `CR`, `PWR`, `NETID`, `TXCH`, `RXCH`, `ADDR`, `LBT`, `KEY`).
- **Mandatory Far-Unit On-Site Matching Warning (`farUnitAcknowledged: true`):**
  > **Warning:** Changing radio settings here updates **only** the USB LoRa stick plugged into the bridge. It **cannot** change the remote RS-232/RS-485 LoRa radio unit wired to the DoorKing gate controller over the air. You must configure the radio unit at the gate on-site to the exact same values, or the gate will be unreachable until someone visits it.
  > Before saving, you must tick **`The radio at the gate will be changed to match`** (`farUnitAcknowledged: true`) in the confirmation dialog and complete **step-up confirmation**.

#### 6. Advanced AT Commands (`POST /api/gates/{phone}/bridges/{id}/radio/at`)

For diagnostics or advanced parameter checks once `"radio_at"` is bench-verified:

1. Enter **1 to 8** allow-listed `RC-9` AT commands (`<= 48` characters per line, strict decimal integers with no leading zeros except `0`), such as `AT+VER`, `AT+HELP`, `AT+BAUD?`, or allow-listed `AT+<NAME>?` / `AT+<NAME>=<value>` commands. Commands must fit within the **20 s** radio transaction budget (`9,100 ms` base + `2,000 ms` per `AT+VER`/`AT+HELP` + `1,000 ms` per other valid command — at most **5** `AT+VER`/`AT+HELP` commands, or fewer when mixed with other commands).
2. **Client and server `RC-9` allow-list validation:** every line is checked against the `RC-9` grammar before anything is sent to the bridge. Commands that could break transparent streaming or lock out the stick—including `AT+EXIT`, `+++`, `ATE`, `AT+ALLP`, `AT+RESTORE`, `AT+REBOOT`, `AT+PORT`, `AT+BAUD=`, or any unknown `AT+` command—are refused immediately (`422 BRIDGE_RADIO_REJECTED`) with the line number and reason.
3. Tick the far-unit matching acknowledgement, click **Send commands**, and complete **step-up confirmation**.
4. The results table (`command`, `reply`, `ok`) is displayed once in your browser and is never saved to the database, gate History, or server logs (`SB-22`, `SB-24`).

#### 7. Recover Radio (`POST /api/gates/{phone}/bridges/{id}/radio/recover`)

If the USB LoRa stick was left in AT command mode (for example, if `radio` reports `"unknown"` and the banner shows `The bridge's radio may be in command mode, so the gate cannot be reached. A gate admin can use Recover radio in System Settings → Bridge.`):

1. Click **Recover radio** (shown prominently whenever `radio !== "ok"`), confirm, and complete **step-up confirmation**.
2. The bridge runs a recovery transaction (`+++\r\n` entry check followed by `AT+EXIT\r\n`) to return the USB LoRa stick to normal transparent stream mode:
   - If `exitConfirmed` is `true`, the panel reports `Radio back in normal operation.` and clears the warning banner.
   - If the stick does not confirm exit (or fails command-mode entry with `BRIDGE_RADIO_NO_ENTRY`), the panel displays the error and advises power-cycling the bridge (unplugging its PoE/network or power cable) if the gate remains unreachable.

#### 8. Restart Bridge (`POST /api/gates/{phone}/bridges/{id}/restart`)

Click **Restart** in the Bridge panel, confirm (`The bridge restarts. A running pull or send is not possible meanwhile.`), and complete **step-up confirmation**. The bridge performs a clean software restart after 500 ms via its `dks_restart` gate (`202 { restarting: true }`). Restart is refused with `409 BRIDGE_IN_USE` while a pull, send, or relay command is using the bridge.

#### 9. Bridge Administration in the Android and Windows apps

The Android app and the Windows 11 app include the same remote administration, so you can manage a bridge without a browser. Open **System Settings → Gate login / Bridge devices**, then tap or click a bridge (Windows: its **Manage** button). The admin panel has these tabs: **Status**, **Logs**, **Network & Server**, **Device Settings**, **Radio & AT**, **Firmware OTA**, and **Audit**. Changes use the same step-up confirmation, one-command-at-a-time rule, and 300-second network auto-revert as the web panel. If the bridge is busy with another request, the app shows a "busy" message; wait a moment and retry.

- **Network & Server** adds Ethernet link speed, primary and backup DNS, mDNS name, network time (SNTP) and timezone, the server-link watchdog, remote syslog, and a Bluetooth provisioning radio switch (`p4-wifi6` and `p4-nano` only). Only hostname, IPv4, mDNS, and server host changes restart the bridge and start the auto-revert trial; the other settings apply immediately.
- **Device Settings** sets the bridge clock (sync from your phone or PC, or enter a Unix time), changes a log level by tag, downloads or erases a crash core dump, and shows the revoke and forget actions.
- **Radio & AT** follows the USB radio stick the bridge detects. A DSD TECH SH-L1A shows an **E220 LoRa radio** card with a **DoorKing 19200** preset button; a Waveshare USB-TO-LoRa stick shows the radio settings and **Advanced AT** console described above. With no radio detected, the tab is disabled with "No detected USB DTU Transceiver". Leave the E220 key blank to keep the existing key, or enter `0` to clear it.
- **Audit** lists the bridge's recent admin actions, newest first.
- **Android Bluetooth permission:** scanning for a bridge asks for **Nearby devices** permission the first time.

**Provision Bridge (LAN or Bluetooth).** In **Provision Bridge**, pick the **LAN** tab (find the bridge on your network, or type its IPv4 address or `<hostname>.local`) or the **Bluetooth** tab (`DKS-Bridge-*`, `p4-wifi6` and `p4-nano` only). Edit the network and server fields, then tap **Save & Claim**. The app writes the settings, waits up to about a minute for the bridge to reach the server (it shows the seconds elapsed), and registers it to the gate automatically. If the bridge is already configured, the button reads **Claim bridge**.

**Updating firmware (OTA).**

- **One tap:** when a bridge row shows an **Update** badge, tap or click it and confirm. The app pulls the latest bridge firmware release from GitHub (if the server does not already have it), starts the update, and follows progress on the **Firmware OTA** tab. The bridge restarts and shows its new version when it comes back online (the app waits up to about 40 seconds).
- **Server releases:** on the **Firmware OTA** tab, import the latest GitHub release, pick a release, and **Start update** or **Abort update**.
- **Local OTA without the server:** in **Provision Bridge**, after signing in to the bridge locally, choose GitHub, a server release, or a `.bin` file from your device and flash it over Bluetooth or the LAN. Wired-only `p4-eth` bridges use the LAN path.
- Uploading your own `.bin` to the server and printing QR labels stay in the web app, as does flashing a blank board over USB-C.

**Approve console sign-in.** When you sign in to a bridge's USB-C console, it shows an 8-character code (`XXXX-XXXX`). In the Android or Windows app, tap **Approve console sign-in**, enter the code, tap **Look up**, and approve (or **Deny**). For an unclaimed bridge you can name it and choose the gate to assign it to. The app also opens this dialog from a `doorking://approve?code=XXXX-XXXX` link. Approval needs a signed-in staff account and step-up confirmation.

### Gate users & Admin Edit User actions

Lists everyone with access to this gate (both staff and Resident Portal accounts), their role, linked SSO status, enrolled MFA count (passkeys and biometric keys), and last sign-in time.

- **Edit User dialog:** click **Edit** on any user row to:
  - Change their **Role** (**Admin**, **Editor**, **Read only**, or **Resident (Portal)** when linked to a unit);
  - Update their **Email** or **Phone** number;
  - Configure per-user **SSO mode** (**Off**, **Optional**, or **Required**) and assigned **SSO provider** (staff roles only);
  - **Force password reset**: optionally set a temporary password, revoke all active sessions immediately, require a new password on next sign-in, and email a reset link;
  - **Delete MFA**: clear all registered passkeys and hardware biometric keys from the user's account if they lost their devices;
  - **Resend invite**: send a fresh 72-hour invitation email to a pending user;
  - **Remove user / Remove portal user**: remove a staff member from this gate (keeping their account for any other gates they use) or deactivate a resident's portal access without deleting their directory entry.
- **Create or share a gate account:**
  - **Create an account for this gate:** enter a username, role (**Read only**, **Editor**, or **Admin**), and either an **Email** (sends a 72-hour invitation link) or a **Temporary password** (12+ characters). If the username already exists on the server, click **Share this gate with … instead**.
  - **Share with an existing account:** send a gate-share invitation (`POST /api/gates/:phone/share`) to an existing username or email with the chosen role; the recipient accepts or declines it from their incoming invitations (`GET /api/me/share-invites`, `POST /api/me/share-invites/:id/accept`, or `POST /api/me/share-invites/:id/decline`), and admins can revoke pending invites under **Share invites**.
- Every gate must always keep at least one **Admin**.

### Security & Resident Portal

- **Admin security (`Require strong sign-in for all admin actions`):** when enabled, every admin change on this gate requires a recent passkey, hardware biometric key, or MFA single sign-on step-up confirmation.
- **Resident Self-Service Portal:**
  - Toggle **Enable Resident Self-Service Portal** on or off for this gate.
  - **Enable "Buzz Me In" remote gate opening:** lets residents momentarily open selected relays with an automatic release timer. Choose which **Relays for residents** are available, set the **Pulse (sec)** duration (`2`–`15` seconds, default `4`), and optionally **Require passkey confirmation to buzz**. Explicit relay lists stay saved even if a relay is not currently openable; the check happens at buzz time and a note flags the inactive relay.
  - **Auto-send to gate immediately when a resident rerolls their entry code:** when on, code rerolls trigger an immediate background send to the gate; when off, changes save to the working copy and notify admins (or wait for the next scheduled send).
  - **Auto-send to gate immediately when a resident hides or unhides themselves:** immediately pushes directory visibility changes to the gate when toggled.
  - _(Note on notifications:_ when a resident self-service entry-code reroll or directory visibility toggle triggers an automatic background send, the server marks the job with `residentSelfService: true` and routes any completion notice to the **Resident self-service changes** (`residentChanges`) alert category rather than **Admin audit changes** (`adminAudit`), so admins are not spammed with "Changes sent to gate" admin-send notifications.)*
  - **Allow residents to view camera snapshots for their own unit's activity:** controls whether residents can view saved photos and video clips for their unit's events.
  - **Allow residents to submit self-service change requests:** enables the **Requests** tab in the Resident Portal.
  - **Allow Resident Social Login (`allowSocialLogin`, default on):** lets residents of this gate sign in or accept portal invitations using the server's configured consumer social providers (Google, Microsoft, Apple, Facebook, LinkedIn). Turning this off hides social sign-in buttons on this gate's custom domain or `?gate=<slug>` page and blocks social sign-in sessions from accessing this gate.
  - **Max entry code rerolls per 24h (`0`–`10`):** caps how many times a resident can generate a new 4-digit keypad code per day (`0` disables self-service rerolls).
- **Suspicious Activity Reports & Pending Resident Requests review queues:** Admins and Editors can review unfamiliar gate events flagged by residents (dismiss or resolve with a note) and approve or reject resident change requests (phone updates, directory listing changes, lost card/remote reports, or other notes).

### Single Sign-On (SSO)

Gate admins can configure up to 10 OpenID Connect (OIDC) providers (Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, Authentik, etc.) scoped **strictly to staff and admins of this gate**:

- Each provider gets a unique redirect URI (`https://gate.example.com/api/sso/g-<8-hex>/callback`) to register in your identity provider.
- **Test discovery** checks `<issuer>/.well-known/openid-configuration` and its signing keys (`jwks_uri`) and records when it passed.
- **Show on sign-in page** defaults to off so the provider is revealed only after a staff member types their username or work email (email-first discovery).
- **Apply to all staff** sets every non-resident user on this gate to **Optional** or **Required** SSO. Requiring SSO demands a passing **Test discovery** and at least one gate admin already linked to that provider so admins cannot lock themselves out. Disabling or deleting a provider is also refused if it would leave any linked staff member with no remaining way to sign in.
- **Multi-gate isolation**: a per-gate SSO provider only grants, maps roles for, or enforces password rules on this gate—never on other gates managed by the same server.

### Branding & logo

Upload custom **PNG, JPEG, or WebP** images for this gate across two independent layout slots (SVG is not accepted):

- **Icon logo (`icon` / `icon_dark`)**: square emblem or badge (up to 512 KB, automatically scaled to `<= 256×256` PNG) displayed in the Gate Picker and next to the site name.
- **Banner logo (`banner` / `banner_dark`)**: wide wordmark or header banner (up to 1 MB, automatically scaled to `<= 1024×256` PNG) displayed on the sign-in card, top bar, Resident Portal header, and outgoing gate emails.
- **Light & dark mode variants**: upload a separate dark-mode image (`icon_dark` and/or `banner_dark`) for dark themes, or reuse the light-mode image automatically. Logos render directly on the dark surface without a forced white pill background.
- **Dual Light / Dark live preview**: preview how your Icon and Banner look side by side on both Light and Dark surfaces before saving.
- **Display mode**: show the logo **Beside gate name** (`with_name`) or **Replace gate name** (`replace_name`) in the top bar, sign-in card, Resident Portal, and outgoing gate emails.
- **Direct sign-in link & branding URL slug**:
  - When this gate has a **verified custom domain** (for example `https://community.example.org`), that domain is shown as the primary direct sign-in link.
  - On **single-gate deployments**, the server automatically displays the gate's branding at the root URL (`https://gate.example.com` or `https://community.example.org`), so the `?gate=<slug>` hub slug setting is hidden unless a slug was previously configured.
  - On **multi-gate servers**, you can set an optional **Branding URL slug** (such as `maple-court`); the hub sign-in link (`https://<hub-origin>/?gate=maple-court`) is always anchored to the platform's canonical hub origin (`server.publicHost`) rather than a gate's custom domain.

### Custom Domain

Bind a dedicated HTTPS hostname (such as `community.example.org`) to this gate so residents and staff get a branded sign-in page, Resident Portal, and SSO callback URL on your community's own domain:

1. Enter your hostname (without `https://` or paths) and click **Save domain**.
2. Create the DNS records shown on the card:
   - Point the hostname at the server using either the **CNAME** target or the **A / AAAA** IP records displayed; and
   - Add the **`_doorking-verify.<hostname>` TXT** ownership verification record with the token shown (copy buttons are provided for each record).
3. Click **Verify DNS**. Once DNS checks pass, the domain status changes to **Verified**, automatic HTTPS (ACME / Let's Encrypt) is provisioned for that hostname, and visiting `https://community.example.org` automatically loads this gate's branding and sign-in flow.
4. Click **Remove domain** at any time to unbind the custom hostname.

### Outbound email & gate alerts

Under **Email & Gate Alerts**, gate admins control how outgoing gate-scoped emails and operational alerts work for this gate:

- **Platform Default**: sends through the server's global mail server (`config.json`), with an optional custom **From display name** (up to 100 characters, defaulting to the gate's site name) and **Reply-To address** (for example, your property manager or HOA board inbox).
- **Custom SMTP (BYO SMTP)**: sends this gate's emails through your organization's own SMTP server (Google Workspace, Microsoft 365, Fastmail, Postmark, or your domain mail host):
  - **Host & Port**: must be a public hostname or IP on port **25**, **465**, **587**, or **2525** (private/loopback/internal addresses and DNS rebinding are blocked automatically).
  - **Security**: **STARTTLS** (port 587/2525), **SMTPS / Implicit TLS** (port 465), or **Auto**.
  - **Credentials & From address**: the SMTP password is encrypted at rest with `doorking.key` (AES-256-GCM) and is never shown again. Leaving the password blank when saving keeps the stored password **only** if the SMTP host, port, security mode, and username are all unchanged; changing any of those requires re-entering the password so stored credentials can never be redirected to another host.
  - **Send Test Email**: sends a test message to your own verified account email address and records when the configuration last passed.
  - **Switching to Platform Default:** pauses custom SMTP and keeps your saved SMTP settings (with a note) so switching back to Custom SMTP reuses the saved password if host, port, security mode, and username still match.
  - **Reset to Default**: clears the gate's saved custom SMTP settings and returns to the platform default sender.
- **Gate Alerts rules & extra recipients:**
  - **Repeated denied entry codes:** enable or disable automatic alerts when multiple keypad codes are denied within a short window, and customize the **Denied attempts threshold** (`2`–`20`, default `3`) and **Time window in minutes** (`1`–`120`, default `10`).
  - **Extra email recipients:** add up to 10 non-user email addresses (such as a shared property-management inbox or security desk) and choose which alert categories each recipient receives.
  - **Send test alert:** sends a sample gate alert to verify delivery.
- Account-wide platform emails—confirming a user's email address, self-service **Forgot your password?** links, and account security alerts (password, passkey, biometric key, or SSO changes)—always use the server's global mail settings in `config.json`.

### Integrations (API keys & Webhooks)

- **API keys:** let external scripts, home automation (such as Home Assistant), or MCP bridges call `/api/gates/<phone>/…` using `Authorization: Bearer <key>` without a username or password.
  - Choose a **Name**, a **Role** (**Read only** `readonly`, **Editor** `editor`, or **Admin** `admin`), an **Expiration** (never, 30 days, 90 days, or 1 year), and an **Access scope preset**:
    - **Full role access**: grants all endpoints permitted by the key's role;
    - **MCP Read-Only**: restricts the key to read-only inspection scopes (`gate:read`, `directory:read`, `transactions:read`, `insights:read`, `history:read`, `settings:read`, `relays:read`, `schedules:read`, `cameras:read`);
    - **MCP Working-Copy Staging (no Send/Relays)**: allows reading, pulling, and staging working-copy edits (`directory:write`, `settings:write`, `gate:pull`) while blocking live relay toggles and `Send to gate`.
  - The secret key is shown **once** upon creation. No API key can ever change the gate login, users, SSO, API keys, or delete the gate's data. Click **API documentation ↗** (`/api/docs`) to explore and test endpoints interactively.
- **Outbound webhooks:** send HMAC-SHA256 signed JSON `POST` payloads (`X-DoorKing-Signature` header) to Slack, Home Assistant, or your own HTTPS endpoint whenever selected gate events occur:
  - Subscribe to any combination of **`send.completed`**, **`send.failed`**, **`relay.changed`**, and **`pull.completed`**.
  - Copy the one-time **signing secret** when creating the webhook.
  - Use **Test** to send a test payload and verify the HTTP response, **Pause** / **Enable** to toggle delivery, and inspect the recent delivery log at the bottom of the card.

### DoorKing 1812 Access Plus gates

The DoorKing 1812 Access Plus is a different panel from the Series 30 and Series 4E models and can be programmed from this app. It has RS-485 headers for readers, keypads, and RF receivers, up to 100 device codes (50 with phone numbers and 50 code-only), and 10 temporary codes. The standalone 1812 Plus and the keypad-only 1812 Classic cannot be programmed from a computer and are not supported. This server and its apps support Series 30, Series 4E, and 1812 Access Plus side by side. Use this section if one of your gates is an 1812 Access Plus. The board reports a 4-digit system ID (**1000**–**9999**; **1971** on known boards). Like DoorKing's own software, this app accepts other 4-digit IDs with a warning in the log, but the board's compatibility code must be `AA`.

**Adding a 1812 gate**

1. In **Add a gate**, set **System family** to **DoorKing 1812** _before_ anything else. The list of connection types and the gate configuration fields change to match the 1812. You cannot change a gate's family after it is added, so if you choose wrongly, delete the gate's stored data (**System Settings → Danger zone**) and add it again.
2. Pick a **Connection type**. A 1812 supports **DKS Cellular**, **IM Server Modem**, **Network (TCP)** (port **1500** unless you type another), **RS-232 Direct**, and **Local RS-232 (Web Serial)**. **DKS Data over IP**, **DKS VoIP**, and **Serial Bridge** are not offered for a 1812.
3. Enter the master code and the connection details (for example the DKS login, or the host and port for Network TCP) and add the gate. The server pulls the residents first; the gate is added only when that works.
4. For **Network (TCP)** and **RS-232 Direct**, the server's owner must have switched on the matching direct-connection setting, and for TCP the port must be on the server's allowed list (it allows **1040** and **1500** unless changed). See `INSTALL.md`.

**What is different on a 1812**

- **100 slots, 5-digit entry codes.** The panel holds 100 slots: 50 **directory** entries (a name that shows on the call box, with an optional phone number) and 50 **device-only** slots for cards, transmitters, or keypad codes that do not appear in the directory. When importing rows via CSV or `POST /residents/import` without a `directoryCode` or `slotIndex`, the server auto-assigns the next open slot (`0`–`49` for residents, or `50`–`99` for device-only rows marked `deviceOnly: true`). Entry codes are **5 digits** (suggested by the server). Phone numbers can be set on directory codes **24–50**, up to 20 characters (`0–9`, `*`, `#`, `,`, `-`, `(`, `)`).
- **One device per slot.** Each slot holds one **Card**, **Transmitter**, **Access code**, or **Other** device, with its own **relay mode** (Momentary or Hold) and **Time zones** **T0** to **T6**, which decide when that slot may open the gate. Some zones exclude each other: T0 excludes T1 to T6, and T1 and T2 exclude T3 to T6; picking a conflicting zone clears the earlier choice.
- **Relay names live on the panel.** The 8 relays (0 to 7: 2 built in, up to 6 expansion) take their names from the panel itself, 15 characters at most. Rename one on the **Live Relays** page or under **Board Settings → Relays**; the new name is saved to the working copy and reaches the panel on **Send to gate**.
- **Board Settings are grouped by firmware.** The groups are General, Relays, Time Zones, Hold Open, Call Forward, Do Not Disturb, Holidays, Facility Codes, Flash Codes, Board Email, Email Notifications, and Troubleshooting. An option that needs a newer panel firmware shows a note instead of a control. Passwords on the panel show as dots and are never displayed. **Call forward** reads **Off**, **Always**, or **Scheduled** (forward only during the scheduled times). The board email switch reads **Email enabled** or **Email disabled**.
- **Passwords you change before and during a send.** If you edit a board password before or while **Send to gate** is running, that edit stays pending in the working copy after the check pull as long as the panel still shows the old value or the value that was sent (even if you put the value back to the old one during the send). If the panel reports a different unexpected value, the change is flagged as not kept. A password the panel did not take stays waiting and shows as unsent. It is not yet confirmed whether the panel reports its passwords back, so until it has been tested on real hardware a password may keep showing as unsent after a send.
- **Transactions show "Email Sent".** On Activity, an event the panel already emailed about carries an **Email Sent** badge.
- **Not available on a 1812:** hiding a directory entry, changing the number of directory-code digits, setting security levels in bulk, Tracker expansion boards, elevators and floors, anti-pass back, and area codes. These controls are hidden or refused. Residents in the Resident Portal can reroll their entry code only when their slot holds an **Access code** (not a card or transmitter), and cannot hide their listing.

**Relays: Hold, Release, and Unknown**

- A 1812 relay has only two commands: **Hold open** (the relay stays on) and **Release** (it goes back to normal). There is no built-in "open for a second" command, so **Buzz Me In** and **Timed Hold-Open** work by holding the relay and releasing it again automatically after a short time. The server records a safety timer first, so the relay is still released if something goes wrong in between.
- **Unknown (comm error)** means the panel could not talk to one of its expansion relay boards, so its state is not known. The relay cannot be tapped while it shows this. Check the expansion board's power and cabling, then tap **Refresh state**.
- **Live relays work over DKS Cellular and Network (TCP)** only. IM Server Modem, RS-232 Direct, and Local RS-232 gates have no live relays on a 1812.
- **Relays are tap-to-act and do not refresh by themselves.** While a direct **Network (TCP)** connection is open, the 1812 pauses its own transaction emails. To avoid silencing them, the server and all apps connect only when you open the relay page or tap **Refresh state**, and disconnect straight away. Widgets, tiles, Android Auto, and watch screens do not check a Network TCP 1812 in the background either.

**Why Send may be disabled**
Sending changes to a 1812 can be switched off by the person who runs your server (the `DKS_ENABLE_1812_WRITES` setting). It is **off by default**, because sending to a 1812 has not yet been verified on a real panel. When it is off:

- **Send to gate** is greyed out with a note that sending is disabled on this server, and scheduled **Send to gate** actions are not available. Everything else keeps working: pulling residents and transactions, live relays, and editing.
- You can still edit residents and settings and **Save to working copy**. The changes wait there (green fields) until sending is turned on.
- Resident code rerolls in the Resident Portal stay in the working copy and are not sent to the panel.
  Ask your server's operator to enable it when you are ready to send to a 1812. Series 30 and Series 4E gates are not affected.

### Gate configuration & Working copy files

- **Gate configuration:** site name, system memory, area codes, anti-passback, interface 1816/1820, **Tracker** expansion board toggle, **Show on the page** toggles for **Floors** and **Elevators**, and **Num of digits in dir code** (`1`–`4`). These settings must match the physical controller; if the gate's last pull reported a different memory size or chip type, a warning highlights the mismatch.
- **Working copy files:** provides direct download links for the controller files reflecting all edits currently saved in the working copy (**`names.bin`**, **`names.map`**, **`phone.bin`**, and **`cards.bin`** on Series 30/4E, or **`data1812.bin`** and **`data1812.map`** on DoorKing 1812).
- **Device association:** configures named card ranges on desktop.

### Danger zone (Delete all gate data)

Permanently deletes everything stored on this server for the gate—all user access, saved DKS login and master code, working copy, transaction history, History, pull archive, schedules, and camera snapshots/clips. Nothing on the physical DoorKing controller is changed.

## 12. Cameras

If a **Dahua or Amcrest video recorder (NVR/DVR)** watches the gate, the server can capture snapshots (or 2-minute video clips) for each gate visit and stream the cameras live.

- **Setting up** (**System Settings → Cameras**): enter the recorder's P2P serial number (or IP/port), username, password, and active camera channels, then click **Save camera settings** and **Test (live picture)**.
- **Viewing snapshots & clips:** snapshots are fetched automatically after **Pull transactions**, on demand via **Get camera snapshots** on the **Activity** page, or by a schedule. Click any thumbnail in the **Camera** column on **Activity** (or **Insights → Unknown Cards**) to view all camera angles or play the recorded video clip.
- **Live view:** click the **camera icon** in the top bar to watch the gate cameras live.
- **Clock offset & retention:** adjust **Clock offset** if recorder timestamps drift from the gate controller's clock, and set **Keep pictures** to **15**, **30**, **60**, or **90 days**, or **Forever**.

## 13. Resident Portal

When a gate admin enables the **Resident Self-Service Portal** under **System Settings → Security & Resident Portal** and enables portal access on a resident's directory entry, that resident can sign in with their email address (using a password or passkey) to a dedicated mobile-first portal scoped strictly to their own unit(s). Staff who also live in the community can switch to it anytime via **Resident View**.

If a resident is linked to more than one unit (for example, a main residence and a guest suite), unit selector chips at the top of the screen let them switch between units. The bottom navigation bar has four tabs:

### 1. Gate tab

- **One-tap "Buzz Me In" (`Open <Relay>`):** when remote gate opening is enabled by management, large green **Open** buttons appear at the top of the screen for each allowed relay (respecting the user's **Visible gate relays** preferences). Tapping a button asks for confirmation (and passkey confirmation if required by the gate admin), momentarily opens the gate, logs a **Portal Open** event for the resident's unit, and shows live feedback if the gate connection is **Busy** (with progress percentage) or in post-buzz **Cooldown** (`Wait <N>s`).
- **My Gate Access & Entry Code:**
  - Displays the resident's **Unit #** and keypad **Entry code**. For privacy, the entry code is masked as **`#••••`** by default; tapping the eye icon reveals it and **automatically re-masks it after 30 seconds**. A copy button copies the code to the clipboard.
  - **Get a new gate code (reroll):** when allowed by the gate admin, residents can replace their 4-digit entry code with a new random safe code up to the daily limit (for example, `2/2 left today`). Depending on the gate's portal settings, the new code either syncs to the gate immediately or is saved to the working copy for the next scheduled/manual send.
  - **Instructions PDF & Copy text:** downloads the personalized **`ResidentInstructions-<unit>.pdf`** handout or copies a ready-to-share welcome summary for household members.
- **Call-box phone & Directory Visibility toggle:** shows the unit's current call-box phone number and a **Hide from directory** switch so the resident can choose whether their name is **Listed** on the entry panel directory or **Unlisted** (requiring visitors to dial their directory code directly).
- **Assigned remotes & cards:** lists the card and transmitter numbers assigned to the unit.

### 2. Activity tab

- Shows recent gate events for the resident's own unit only (keypad entries, card/remote admits and denies, intercom calls, and **Portal Open** events).
- When enabled by management, residents can tap **Photo** or **Video** on an event to view the gate camera snapshots or clip for their unit's visit.
- **Report suspicious:** residents can tap **Report suspicious** on any unfamiliar event and add an optional note. This marks the event as **Reported** and immediately alerts community admins and editors.

### 3. Requests tab

- **Request a Change:** lets residents submit a structured request to management for a **Phone update** (with validation for the new 7- or 10-digit call-box number), **Directory listing** change, **Lost remote / card**, or **Other** note.
- **Your Past Requests:** tracks the status (**pending**, **approved**, or **rejected**) and any management review notes for previously submitted requests.

### 4. Account tab

- Lets the resident toggle **Dark mode**, choose **Visible gate relays**, update their **Email** or **Call-box phone number** (updating a 10-digit US/Canada phone number here automatically updates their unit's call-box number in the working copy), manage **Push notifications**, **Social sign-in**, **Passkeys**, **Fingerprint step-up keys**, **Connected AI Clients**, and **Password**, or **Sign out**.

### Resident Social Login

Server operators can enable optional consumer social sign-in under `socialLogin` in `config.json` for **Google**, **Microsoft** (personal MSA `consumers` or `common`), **Apple**, **Facebook**, and **LinkedIn**:

- **Hub callback URIs:** all social providers use a single canonical callback URL per provider on the hub domain (`https://gate.example.com/api/social/<id>/callback`—`GET` for Google, Microsoft, Facebook, and LinkedIn; `POST` `form_post` for Sign in with Apple), even when a resident starts sign-in from a gate's custom domain (`https://community.example.org`). The server handles the cross-domain hop via `/api/social/begin` and returns the browser to `/api/social/finish` on the originating host.
- **Per-gate `allowSocialLogin` toggle:** gate admins can enable or disable Resident Social Login per gate under **System Settings → Security & Resident Portal** (`residentPortal.allowSocialLogin`, enabled by default).
- **Invite-only & email auto-linking:** social login never creates uninvited accounts. A resident can accept a Resident Portal invitation with a social button, or—when `allowEmailAutoLink: true` on the provider and the social provider asserts a verified email matching a pure-resident account—sign in directly and auto-link that provider.
- **Hybrid staff + resident isolation (`auth_class: 'social_resident'`):**
  - Staff-only accounts (users with no Resident Portal unit) cannot use social login.
  - If a user is both staff (`admin`, `editor`, or `readonly`) and a resident (`resident` on a gate), email auto-linking is blocked. To use social sign-in for their resident unit, they must first sign in with their password, passkey, or staff SSO (`auth_class: 'full'`), complete step-up verification, and link the social provider in **User Settings → Social sign-in**.
  - Signing in via a social provider always creates a restricted **`social_resident`** session (`authClass: "social_resident"`, `strongUntil: null`, `accountSecurityLocked: true`, `hasHiddenStaffGates: true` when the user also has staff gates). A `social_resident` session can only access Resident Portal routes on gates where the user has a portal unit and `allowSocialLogin` is on; all staff/admin routes, staff gates, and account security mutations (passwords, passkeys, email, biometric keys, and social link changes on hybrid accounts) are blocked unless the user signs out and signs back in with their password, passkey, or staff SSO.

## 14. Native apps and AI assistants

Alongside the web app and installable PWA, DoorKing Gate Manager supports native clients and AI assistants:

- **Android & Wear OS app:**
  - Native Material 3 Android client supporting both staff administration and the Resident Portal.
  - **Home-screen widgets & Quick Settings:** add resizable **4×2 Gate Control** widgets or compact **1×1 single-relay** widgets to your Android home screen, plus Android **Quick Settings tiles** in the notification shade for one-tap gate opening.
  - **Android Auto & Android 16+ AppFunctions:** open visible gate relays directly from your car's **Android Auto** dashboard display or through Android 16+ system assistant **AppFunctions**.
  - **Biometric security & Push Passkey Approval:** optional **Biometric App Lock** on launch, hardware-backed **Fingerprint step-up keys** for instant admin confirmations, and **Push Passkey Approval** (tap the matching 2-digit number in an Android push notification to approve adding a passkey on another computer or browser).
  - **Serial Bridge administration:** manage ESP32-P4 bridges from the app, including status, logs, network and radio settings, Bluetooth or LAN provisioning with **Save & Claim**, firmware updates, and console sign-in approval. See [Bridge Administration in the Android and Windows apps](#9-bridge-administration-in-the-android-and-windows-apps).
  - **Wear OS companion:** buzz open visible relays right from your wrist via the Wear OS app and tile.
- **Windows 11 desktop app:**
  - Native WinUI 3 desktop client with a **System Tray** icon and quick-buzz context menu for opening relays without opening a browser window.
  - Supports **Windows Hello** biometric app lock, native Windows 11 **WebAuthn passkey** sign-in and step-up verification, and `doorking://` universal deep links from invitation and welcome emails.
  - Includes the same **Serial Bridge administration** (Bridge Admin tabs, LAN and Bluetooth provisioning, one-click and local firmware updates, and **Approve console sign-in**).
- **MCP / AI Assistants (Gemini, Claude, ChatGPT, and MCP clients):**
  - The built-in Model Context Protocol (MCP) server lets you connect AI assistants using **OAuth 2.1 with PKCE**.
  - During the browser consent step, you can sign in with a passkey, password, staff SSO, or Resident Social Login and choose the exact permission level (**Read-only** inspection vs. **Working-copy staging & relays**) and tick the specific **gate relays** the AI assistant is allowed to buzz open. Sessions authenticated via Resident Social Login (`auth_class: 'social_resident'`) are strictly limited to minting `doorking:portal` grants for eligible resident gates.
  - You can audit or **Revoke** any connected AI assistant at any time under **User Settings → Connected AI Clients**.
  - **Device sign-in (RFC 8628, API):** Clients can also start a device authorization at `POST /oauth/device_authorization` and direct you to `/oauth/device`. On the **Authorize a device** page, check that the code matches what your tool displays before continuing; never enter a code sent by someone else, and remember that the client name shown is unverified and supplied by the requesting client. After continuing, you review the **Unverified client name** warning, permissions, and gate relays on the consent page before approving or denying. Both the device code and the consent step expire after **10 minutes**. Resetting your password or deleting your account cancels open device codes tied to your account; when a gate admin removes your passkeys and biometric keys, open codes lose their passkey confirmation. (This covers the API only; the MCP client's own device sign-in command is added in a later release.)

## 15. Words used in this guide

| Word                                      | Meaning                                                                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Pull**                                  | Fetch the latest residents, settings, or activity from the physical gate.                                                          |
| **Send**                                  | Write the server's working copy to the physical gate (**Send to gate**).                                                           |
| **Working copy**                          | Staged changes kept on the server until an Admin clicks **Send to gate**.                                                          |
| **Admin / Editor / Read only / Resident** | The four per-gate user roles (see [Gate users and roles](#gate-users-and-roles)).                                                  |
| **Step-up**                               | Extra confirmation (passkey, Android fingerprint key, Windows Hello, or MFA SSO) required before sensitive admin actions.          |
| **DKS login**                             | The DKS Cloud username and password that manage a gate, saved once per gate by its admin.                                          |
| **API key**                               | A gate-scoped bearer token (`Authorization: Bearer …`) that lets another system call this gate's API with its own role and scopes. |
| **Directory code**                        | The 1–4 digit number a visitor enters on the gate's call box to ring a resident.                                                   |
| **Entry code**                            | A private 4-digit keypad code a resident or vendor types to open the gate.                                                         |
| **Card / remote**                         | A card or wireless transmitter (`00000`–`65405`) that opens the gate.                                                              |
| **Relay**                                 | A switch in the gate controller that opens a gate, door, or barrier.                                                               |
| **Strike time**                           | How many seconds a relay stays open during a normal momentary admit.                                                               |
| **Tone to open**                          | The phone keypad digit a resident presses during an intercom call to let a visitor in.                                             |
| **Security level**                        | Determines when a code or card works (`1` = Enabled/always, `0` = Disabled/never, `2`–`30` = during set time zones).               |
| **Time zone**                             | A time window (start, end, days of week) inside a security level.                                                                  |
| **Hold open**                             | Keeping a relay open continuously (either on a recurring weekly schedule or via a live **Timed Hold-Open**).                       |
| **Vendor**                                | A delivery company, contractor, or service provider with an entry code or card but no call-box phone listing.                      |

## 16. When something goes wrong

| Message or problem                                                                                                                                              | What to do                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Wrong username or password"                                                                                                                                    | Check your credentials. If you forgot your password, click **Forgot your password?** (requires a confirmed email) or ask a gate admin to trigger a password reset.                                                                                                                |
| "This … link is invalid, used or expired"                                                                                                                       | Links work once and expire (email confirmation: 24 hours; password reset: 1 hour; invitation: 72 hours). Request or ask for a new link.                                                                                                                                           |
| No email arrives                                                                                                                                                | Check your spam folder and verify your email is confirmed in **User Settings**. Gate admins can also inspect **History → Email delivery log** for SMTP errors.                                                                                                                    |
| "Choose a new password first"                                                                                                                                   | Your password is a temporary one set by an admin; choose your own password (12+ characters) on the prompt shown.                                                                                                                                                                  |
| "The passkey request was cancelled or timed out"                                                                                                                | Try again and complete the fingerprint, face, Windows Hello, or PIN prompt.                                                                                                                                                                                                       |
| "Passkey sign-in failed: this passkey is not registered here"                                                                                                   | The passkey was removed, or it was registered on a different domain name. Sign in with your password or SSO, or register a passkey for this domain.                                                                                                                               |
| "This needs a passkey" / Step-up required                                                                                                                       | Register a passkey in **User Settings → Passkeys** (or use a registered Android fingerprint key or MFA SSO), then retry the action.                                                                                                                                               |
| "There is no account for … here" after signing in with Microsoft/Google                                                                                         | Your work account isn't linked yet. Ask a gate admin to invite you or link the provider under **User Settings → Single sign-on**.                                                                                                                                                 |
| "… password sign-in is turned off for it"                                                                                                                       | Your gate admin requires SSO for your account. Use the **Sign in with …** work account button or a passkey.                                                                                                                                                                       |
| "Only a gate admin can do this"                                                                                                                                 | Your role on this gate is **Read only** or **Editor**. Ask a gate **Admin** to perform the action or **Send to gate**.                                                                                                                                                            |
| "This gate is already managed here"                                                                                                                             | Ask one of the gate's existing admins to share the gate with your account under **System Settings → Create or share a gate account**.                                                                                                                                             |
| "DKS Cloud refused that DKS user and password"                                                                                                                  | The gate's saved DKS Cloud login was rejected. A gate admin should update it under **System Settings → Gate login**.                                                                                                                                                              |
| "Too many failed sign-ins"                                                                                                                                      | Wait 15 minutes before trying again.                                                                                                                                                                                                                                              |
| A pull fails with "… Mismatch"                                                                                                                                  | A **System Settings → Gate configuration** value (such as System memory or Anti-Passback) doesn't match the physical controller. Update the setting named in the error.                                                                                                           |
| "A gate connection is already running"                                                                                                                          | Another user, Resident Portal buzz, Web Serial sync lease, or schedule is currently communicating with this gate (or another gate sharing the same DKS login). Wait a moment and try again.                                                                                       |
| "This gate uses Local RS-232 (Web Serial)…"                                                                                                                     | Open the web app in Chrome or Edge on a desktop computer connected to the gate with a USB-to-RS-232 adapter to pull, send, or test relays on-site.                                                                                                                                |
| "The gate's bridge device is not connected…" or "The bridge device's serial adapter is not ready…"                                                              | Check that the ESP32-P4 Serial Bridge has power and network connectivity, and that the Waveshare USB-TO-LoRa stick (`1A86:55D3`) is plugged into its USB 2.0 HS OTG port.                                                                                                         |
| "This bridge is not ready to be registered or the claim code does not match…"                                                                                   | Confirm the bridge is connected to this server (`wss://<PUBLIC_HOST>/api/bridge/v1`) and enter the current 8-character Crockford Base32 **Local Claim Code** (`XXXX-XXXX`) shown on the bridge's USB-C serial console (`115200` 8N1) or Local Setup Page (`http://<bridge-ip>/`). |
| "One of the … values in the working copy contains the radio's command-mode sequence (`+++`)…"                                                                   | Edit the indicated section (`header`, `names`, `phone`, or `cards`) to remove the literal `+++\r\n` sequence so the USB LoRa stick cannot be knocked into AT command mode during a transfer.                                                                                      |
| "The bridge's radio may be in command mode…" or "The radio did not confirm command mode… use Recover radio."                                                    | Open **System Settings → Bridge** and click **Recover radio** (`POST /bridges/{id}/radio/recover`) to send `AT+EXIT` and return the USB LoRa stick to normal stream mode. If the gate stays unreachable, power-cycle the bridge (unplug its PoE/network cable).                   |
| "AT control is disabled until the radio's replies are verified on the bench." (`BRIDGE_RADIO_UNVERIFIED`)                                                       | The bridge firmware was built without `"radio_at"` enabled (`CONFIG_DKS_RADIO_AT_VERIFIED`). Configure the LoRa stick on a computer with Waveshare's tool until a bench-verified firmware profile is installed.                                                                   |
| "The gate's bridge is in use by a pull, send, relay call or update." (`BRIDGE_IN_USE`) or "Another change to this bridge is in progress." (`BRIDGE_ADMIN_BUSY`) | Wait for the running gate transfer, relay pulse, or in-flight bridge admin request to finish, then try again.                                                                                                                                                                     |
| "Bridge network change reverted after 300 s without reaching the server"                                                                                        | The new static IP, gateway, DNS, or `serverHost` prevented the bridge from reconnecting and completing `welcome` within the 5-minute safety trial, so the bridge automatically restored its previous working network settings. Check the address and try again.                   |
| **Send to gate** is blocked                                                                                                                                     | Check the red banner on **Residents** or **Vendors** for duplicate directory codes, entry codes, or card numbers, or resolve any pull conflicts (**Keep mine** vs. **Take the gate's**).                                                                                          |
| **Save to working copy** is disabled on the Relays page                                                                                                         | Two relays have the same **Tone to open** digit; change one of the highlighted red boxes.                                                                                                                                                                                         |
| Custom domain verification fails                                                                                                                                | Confirm both the CNAME (or A/AAAA) record and the `_doorking-verify` TXT record match the values shown under **System Settings → Custom Domain**, wait for DNS propagation, and click **Verify DNS** again.                                                                       |
