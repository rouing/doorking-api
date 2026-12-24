# BITMAP-1812.MD — `data1812.BIN` bit map (validated against DKS1812.exe)

Every offset below was read out of the shipped `DKS1812.exe` binary
(`sha256 b9b027d0f0083be982676403ac55259e4d7e5917c677bc39e73c98eca52d6b3f`,
VC6 debug build, PDB `DKS1812.pdb` sig `5fa37ef5` age 5) by static decompilation.
Function addresses are Ghidra image-base addresses. **Nothing was executed.**
Claims marked ⚠ are carried over from `1812PLAN.MD` and were **not** independently
confirmed in this pass; everything else is binary-observed.

## 1. Files and where they are produced

| File                            | Role                                                      | Evidence                                                                                      |
| ------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `data1812.BIN`                  | settings/resident image pulled from / pushed to the board | string `0x5e2c88`; used by upload thread `FUN_004b0850` and worker pump `FUN_004aec90` case 8 |
| `RCV_OUT.BIN`                   | transaction log image                                     | string `0x5e2c7f` (same call sites)                                                           |
| `_data1812.bin`, `_RCV_OUT.BIN` | underscore-prefixed local disk copies                     | strings `0x5e2a10`, `0x5e2a00`; refs at `0x4acc47`, `0x4b09cc`, `0x4ac68e`                    |

`FUN_004aec90` (worker-thread pump) case `0x8` builds the **GetDataFile request**:
a 10-byte command whose name field is overwritten with `"data1812.BIN"` (12 B)
when the transfer mode `DAT_0060babc == 2`, else `"RCV_OUT.BIN"` (11 B).
`DAT_0060babc` is set to 1/2/3 by the receive state machine `FUN_004ac414`.

## 2. Image geometry (binary-observed)

Built in `FUN_004b0850` (mode `DAT_00608704 == 1`):

```c
buf = malloc(0x6600);              // stored at Doc+0xd0 (DAT_0060b758)
memset(buf, 0xFF, 0x1980);         // 6,528 bytes of 0xFF
```

⚠ On-wire length, RESOLVED (see §6): the buffer is 0x1980 = 6,528 B of 0xFF
but the wire unit is a single 64-B block (one-byte size field), so only
96 × 64 B = **0x1800 (6,144 B) of image content is ever transmitted**; the
tail (0x17D4..0x17E8) rides inside the final blocks and the 0x1980 memset is
buffer slack only.

Pulled content (`FUN_0049de70`, log line `"We are on second block"`):

- **96 sequential 64-byte blocks** (`slot = 0x40`): `image[blockIdx * 0x40]`,
  block 0 first, progress checkpoint every 10 blocks (`FUN_004a15e0`).
- At block `0x60` (96) the reader rewinds **6 blocks** and continues — the EE
  second-page swap (matches the plan doc's 10-block rewind family).
- After the block sweep it reads the opcode-`0x19` tail and stores
  **21 bytes at `image + 0x17D4`**
  (`memmove(image+0x17d4, &DAT_0060b6d3, 0x18 - 3)`).

```
0x0000 .. 0x06C0   settings block  (property pages write here directly)
0x06C1 .. 0x178C   residents: 100 slots x 43 bytes (0x2B)
0x178D .. 0x17D1   EmailInfo tail, CallerID On/Off, expansion relays, Account Name
0x17D2 .. 0x17D3   slack (0xFF)
0x17D4 .. 0x17E8   opcode-0x19 tail, 21 bytes
0x17E9 .. 0x17FF   wire slack (0xFF; 0x1800..0x197F buffer slack never transmitted)
```

## 3. Resident slot layout — area `0x6C1..0x178C`, stride `0x2B` (43 B), 100 slots

Field names per `1812PLAN.MD` §3.2 (read-only reference; read, never modified).
Binary corroboration from `FUN_004a2142` (page scan loop) **and now
`FUN_004944cc` (add-resident writers, fully corroborating the plan map):**

- Add-phone path writes, in order: 15-char name pack at slot+0x00, DirCode
  `slot+0x0F = i+1` (1..50; empty slots hold `0xFF`), phone pack at
  `slot+0x10` (20-B field), DevType packer at `slot+0x24`, Device uint24
  packer at `slot+0x25..+0x27`, then a **7-iteration checkbox loop doing
  `slot+0x28 |= 1 << bit`** — the TZ bits T0..T6 exactly as planned
  (MorH bit 7 set separately). Add-device path is identical but writes
  `slot+0x00 = 0xFF` (device-only DirCode).
- Page scan walks the DirCode column (`image + 0x6D0 + idx*0x2B` = slot
  0's `+0x0F` byte), which is why a naive reader lands 0x0F into the slot.

| Slot offset    | Field   | Encoding (observed / plan)                                                                                                       |
| -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `+0x00..+0x0E` | Name    | 15 B NUL-padded ASCII                                                                                                            |
| `+0x0F`        | DirCode | slots 0–49: `1..50` (`_itoa`-printed); slots 50–99: `0xFF` device-only                                                           |
| `+0x10..+0x23` | Phone   | 20 B NUL-padded ASCII                                                                                                            |
| `+0x24`        | DevType | `0=Card, 1=Transmitter, 2=Access Code, 3=Other, 0xFF=empty`; empty test `DevType==0xFF && DirCode∈{0x00,0xFF}` (binary-observed) |
| `+0x25..+0x27` | Device  | uint24 LE                                                                                                                        |
| `+0x28`        | TZ/MorH | bits 0–6 LSB-first `T0..T6`, bit 7 `MorH` 1=Hold/0=Momentary                                                                     |
| `+0x29..+0x2A` | padding | preserved                                                                                                                        |

`0x6C1..0x0F26` = slots 0–49 (phone-capable), `0x0F27..0x178C` = slots 50–99
(device-only). The plan's slot field map is **binary-corroborated end to
end** (name/DirCode/phone/DevType/Device/TZ writers all observed in place;
decode padding verified in §4a-2).

## 4. Field map (names from `1812PLAN.MD` §3.2; ✎ = write observed in `FUN_004944cc` and/or read in `FUN_004a2142`)

| Offset(s)          | Field                                           | Notes                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x0000..0x0001`   | Master Code (secret)                            | uint16 LE, decimal padStart(4)                                                                                                                                                                                                                                                                                                                                                      |
| `0x0002..0x000A`   | Header / rand stamp                             | `FUN_004944cc` writes `sprintf(buf+2,"  %4d",rand())` (7 B `0x0002..0x0008` when `rand()<10000`, 8 B `0x0002..0x0009` when `10000..32767`); `0x000A` untouched (`0xFF`); preserved verbatim on pull-modify-push                                                                                                                                                                     |
| `0x000B` ✎         | DoubleRing                                      |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x000C` ✎         | CallWaiting                                     |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x000D` ✎         | AllowTT/Speaker                                 | fwRev < 12 cannot be 0                                                                                                                                                                                                                                                                                                                                                              |
| `0x000E..0x0022`   | DialAfter + PhoneDARH                           | 20 B phone                                                                                                                                                                                                                                                                                                                                                                          |
| `0x0023` ✎         | TalkTime                                        | true total seconds `10..255` (`0:10..4:15`); `FUN_004c8a80` deletes `"00".."09"` from the `TalkTimeSec` combo box when `min==0`, so `FUN_004944cc`/`FUN_004a2142`'s `+10`/`−10` converts only between combo-box index `0..49` and wire seconds `10..59`                                                                                                                             |
| `0x0024` ✎         | NumberRings                                     | 2..9; recv ≥100 → 3                                                                                                                                                                                                                                                                                                                                                                 |
| `0x0025` ✎         | HangUp                                          | recv ≥10 → 0                                                                                                                                                                                                                                                                                                                                                                        |
| `0x0026`           | OverrideSec                                     | send-only                                                                                                                                                                                                                                                                                                                                                                           |
| `0x0027` ✎         | AnswerIn                                        |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x0028` ✎         | AnswerOnRings                                   | ≤ 12                                                                                                                                                                                                                                                                                                                                                                                |
| `0x0029..0x002A`   | MasterCodeNeeded / Shared                       |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x002B` ✎         | SystemAttNum                                    | 1-byte uint8, `0..9` UI range (`0` = blank; Receive `004a26b4..004a26bc` dumps `>9` as `"7"`, Send `00494d8b` writes 1 byte); followed immediately by `0x002C..0x003F` `SystemPhoneNum`                                                                                                                                                                                             |
| `0x002C..0x003F`   | SystemPhoneNum                                  | 20 B                                                                                                                                                                                                                                                                                                                                                                                |
| `0x0040` ✎         | IntercomMode                                    | inverted 0=Yes, 1=No                                                                                                                                                                                                                                                                                                                                                                |
| `0x0041` ✎         | TCPSupport                                      | 1=TCP, 0=UDP                                                                                                                                                                                                                                                                                                                                                                        |
| `0x0042..0x0047`   | Password (secret)                               |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x0048` ✎         | CallForward.ActiveFC                            |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x0049..0x010F`   | unmapped gap                                    | preserved                                                                                                                                                                                                                                                                                                                                                                           |
| `0x0110..0x0137` ✎ | SystemRelayTimes                                | 2 × 20 B: +0 Name 15 B, +0x0F strTime, +0x10 Momentary, +0x11 Hold, +0x12 Release, +0x13 Hold1Hour (tone 0..9 / 0x0C=None)                                                                                                                                                                                                                                                          |
| `0x0138..0x01AF`   | RelayTimes                                      | 6 × 20 B, same layout; relay names live in the Name fields (0x110..0x1AF)                                                                                                                                                                                                                                                                                                           |
| `0x01B0` ✎         | StrikeTimeTries                                 | 0..9 UI range (Send `00494f5b` accepts ≤10 else `"1"`; Receive `004a259e` clamps >9 to `"9"`, 0 = blank)                                                                                                                                                                                                                                                                            |
| `0x01B1` ✎         | SlaveMode                                       | inverted 0=Yes, 1=No                                                                                                                                                                                                                                                                                                                                                                |
| `0x01B2` ✎         | StrikeTimeMin                                   | 0..9 UI range (Send `0049501b` accepts ≤10 else `"1"`; Receive `004a262d` clamps >9 to `"9"`, 0 = blank)                                                                                                                                                                                                                                                                            |
| `0x01B3..0x0238` ✎ | EmailInfo head                                  | +0x1B3 Name 32 B, +0x1D3 OtherInfo 32 B, +0x1F3 EmailAddress, +0x213 SMTP 32 B, +0x233 DNS1 IPv4, +0x237 SMTP port u16 LE dflt 25                                                                                                                                                                                                                                                   |
| `0x0239..0x023A`   | unmapped gap                                    | 2 B, preserved                                                                                                                                                                                                                                                                                                                                                                      |
| `0x023B..0x026F` ✎ | TransactionstoNotifyOn                          | 53 × 0/1                                                                                                                                                                                                                                                                                                                                                                            |
| `0x0270..0x02D0`   | unmapped gap                                    | preserved                                                                                                                                                                                                                                                                                                                                                                           |
| `0x02D1..0x0320` ✎ | DevicestoNotifyOn                               | 20 × 4 B (DevType + uint24 LE; empty 0xFF)                                                                                                                                                                                                                                                                                                                                          |
| `0x0321..0x053C` ✎ | Holiday                                         | 30 × 18 B: Name 15 B, Month, Day, Year(2-digit)                                                                                                                                                                                                                                                                                                                                     |
| `0x053D..0x0558` ✎ | TimeZones                                       | 4 × 7 B: Active, Begin[min,hr24], End, Days+Hol MSB-first (0x80=Sun..0x02=Sat, 0x01=Hol), Relays mask                                                                                                                                                                                                                                                                               |
| `0x0559..0x0581` ✎ | CallForward                                     | +0x559 CallFrwrd 0/1/2, Name 15 B, Number 20 B, Begin 2 B (`0x57D..0x57E`), End 2 B (`0x57F..0x580`), +0x581 Days+Hol                                                                                                                                                                                                                                                               |
| `0x0582..0x0587` ✎ | DoNotDisturb                                    | Choice 0/1, Begin, End, Days+Hol                                                                                                                                                                                                                                                                                                                                                    |
| `0x0588..0x05A3`   | HoldOpen                                        | 4 × 7 B (TimeZones layout)                                                                                                                                                                                                                                                                                                                                                          |
| `0x05A4..0x05B7` ✎ | FacilityCode                                    | 10 × uint16 LE, 0xFFFF empty                                                                                                                                                                                                                                                                                                                                                        |
| `0x05B8..0x06A7` ✎ | FlashCodes                                      | 10 × 24 B: Name 15 B, Begin/End Month/Day, DevType, Device u24                                                                                                                                                                                                                                                                                                                      |
| `0x06A8..0x06C0` ✎ | Accounts CallerID                               | `+0x6A8` CallerID Number 10 B (ASCII digits, `isdigit`-validated) + `+0x6B2` CallerID Text 15 B                                                                                                                                                                                                                                                                                     |
| `0x06C1..0x178C`   | Residents                                       | 100 × 43 B, §3                                                                                                                                                                                                                                                                                                                                                                      |
| `0x178D` ✎         | GMT_offset                                      | int8                                                                                                                                                                                                                                                                                                                                                                                |
| `0x178E` ✎         | EmailAuthenticationEnb                          |                                                                                                                                                                                                                                                                                                                                                                                     |
| `0x178F..0x17AE`   | DSLUserID                                       | 32 B                                                                                                                                                                                                                                                                                                                                                                                |
| `0x17AF..0x17BE` ✎ | DSLUserPsswrd (secret)                          | 16 B; writer stores a 16-char string (`0x496986` site)                                                                                                                                                                                                                                                                                                                              |
| `0x17BF` ✎         | EmailDsbl                                       | default write `1`                                                                                                                                                                                                                                                                                                                                                                   |
| `0x17C0`           | RebootRequired                                  | `0x07` / `0x00`                                                                                                                                                                                                                                                                                                                                                                     |
| `0x17C1` ✎         | CallerID On/Off                                 | binary-named: 0/1 flag set from the "CallerID OnOff" control in `FUN_004944cc` (not the plan's unnamed byte)                                                                                                                                                                                                                                                                        |
| `0x17C2` ✎         | RS-485 expansion relay count                    | 8 expansion relays `0..6`                                                                                                                                                                                                                                                                                                                                                           |
| `0x17C3..0x17D1` ✎ | Account Name                                    | binary-named: 15-char ASCII pack (`0xf` length) read as CSV column "Account Name" in `FUN_004944cc`                                                                                                                                                                                                                                                                                 |
| `0x17D2..0x17D3`   | slack                                           | 2 B, `0xFF`                                                                                                                                                                                                                                                                                                                                                                         |
| `0x17D4..0x17E8` ✎ | Network / MAC config (opcode `0x19` tail, 21 B) | Pulled by `FUN_0049de70`, unpacked by `FUN_004a2142` (`L1821–1973`): `0x17D4..0x17D7` `IPAddress` (4 B IPv4), `0x17D8..0x17DB` `GateWayAddress` (4 B IPv4), `0x17DC..0x17DF` `Mask` (4 B IPv4), `0x17E0..0x17E1` `PortNumber` (BE16), `0x17E2` `MultipleSystem` (`0x00`=Yes, non-zero=No), `0x17E3..0x17E8` `MAC_Address` (6 B **reverse byte order**: `buf[0x17E8]:…:buf[0x17E3]`) |
| `0x17E9..0x17FF`   | slack                                           | 23 B, `0xFF`                                                                                                                                                                                                                                                                                                                                                                        |

Note on `0x17D4..0x17E8`: `FUN_0049de70` fills these 21 bytes from opcode `0x19` (`DAT_005e0cc4`) after the 96 data blocks complete. `FUN_004944cc` (upload writer) writes settings through `0x17D1`; `FUN_004a2142` reads the image back into the Access DB (`Accounts` table).

Write evidence: every ✎ offset above had a direct store/copy in
`FUN_004944cc` and/or `FUN_004a2142`; names come from `1812PLAN.MD` §3.2 (read-only). The dialog
resources are **obfuscated** (dialog titles decode to non-ASCII garbage at the
standard `DLGTEMPLATEEX` title offset; only the About box is plaintext), so UI
labels could not be pulled from `.rsrc` — plan doc is the naming authority.

## 5. `RCV_OUT.BIN` — verified in `FUN_0048dc00` (evidence: disassembly `0x48e900–0x48e9d0`)

The transaction-log image processor. Record walk, header handling and dedup
mechanics all binary-observed:

**Header (5 B at image+0):** `memcpy(hdr, image, 5)`. Byte 0: `0xFF` = empty,
else flags with **bit 0 = wrapped**. Bytes 1–4: two LE16 pointers (head/tail);
the reader takes the min of the two, maps `0 → 499`, caps at 499 — matching
the plan's `tail < head → head = tail` / `head === 0 → 499` / `≤ 499` rules.

**Records:** 500 × 13 B at `offset = idx*13 + 5` (verified:
`local_36c = ptr*0xd + 5`). Resume-point index back-computed as
`(offset − 5) / 0xd` (verified at `0x48e9b6`).

**Record fields** (names per plan §3.3; layout confirmed by the munging and
compare below): `+0` Month, `+1` Day, `+2` Minute, `+3` Hour24 (`& 0x1F`) +
EmailSent (`& 0x80`), `+4` DirCode (`0x26`/`0x27`), `+5` Reserved,
`+6..+8` Device uint24 LE, `+9` EventCode, `+0xA` RelayBitmask MSB-first,
`+0xB..+0xC` padding.

**DKS comparison munging — corrected.** Before its 11-byte dedup `memcmp`, DKS
munges a copy of the record:

```asm
mov  cl, [copy+2] / or cl, 0x80 / mov [copy+2], cl   ; rec[2] (Minute)  |= 0x80
mov  dl, [copy+3] / or dl, 0x60 / mov [copy+3], dl   ; rec[3] (Hour)    |= 0x60
for i in 4..9: if copy[i] == 0: copy[i] = 0xFF       ; zeros → 0xFF
memcmp(db_row, copy, 0xB)                            ; bytes +0..+0xA
```

`1812PLAN.MD` §3.3 states the OR munging lands on `rec[6]`/`rec[7]`
(Device/EventCode) — the binary applies it to **`rec[2]`/`rec[3]`**
(Minute/Hour). The plan's positions are wrong; effect (dedup normalization:
munged live records can never equal the all-`0xFF` empty pattern, and DKS's
zero-filled bytes compare equal to `0xFF`-padded rows) is unchanged since both
sides of the compare are munged identically. Event codes `0x64..0x6A` in the
plan's observed range are DKS-stored values, not products of this munging.

## 6. On-wire send path — VERIFIED in the Write thread `FUN_004750d0`

The send wrapper resolves to a dedicated socket thread. Binary-observed
mechanics:

- **Message-driven**: the thread loops `PeekMessageA` and accepts only
  message `0x6E5`; `lParam` = buffer pointer, `wParam` = length. Any other
  message logs `"Unexpected message posted to Write thread: %ui"`. Senders
  (`FUN_004b0850` posts `0x72A` to the UI, which kicks the pump; block posts
  arrive as `0x6E5`).
- **Wire unit is a per-packet buffer with a ONE-BYTE size field at offset 2**:
  `wParam` is validated against `Buffer[2]` (global staging at
  `DAT_0060b66c`, size byte at `DAT_0060b66e`), mismatching
  `"bufsize differs than Buffer[2] byte!"`. A single-byte size caps packets
  at 255 B — **64-byte image blocks are the wire unit; nothing monolithic is
  ever sent**. This is why the 0x1980 in-RAM buffer is not the wire length.
- **Transport**: `DAT_00605000 == 1` → TCP `send()`; else UDP `sendto()`.
  Socket in `DAT_0060ae64`; UDP peers get a master-code check
  (`DAT_0060b9fc`, error `*MISMATCH MASTER CODE*`).
- **ACK/retry markers are `0x10` / `0x11` / `0x16`** (Write-thread layer,
  `FUN_004750d0`): retry frame `{01 10 03}`; ACK check
  `data[0]==0x10 && data[1]==0x10 && data[2]==0x07 && recv==7` with an echo
  comparison; `0x11 0x11` = keep-waiting; `0x16` = switch to retry frame.
  Max 4 attempts, then abort.
- **Block framing byte `0x0E` — VERIFIED (correction of an earlier claim in
  this doc).** The block sender `FUN_00490920` prepends it per block:
  `local_80 = 0xe; memmove(&local_7f, staging, 64); send(len = 65)` —
  i.e. `[0x0E, 64 B]` per block, exactly as `1812PLAN.MD` states. An earlier
  revision of this doc said “`0x0E` appears nowhere in the exe”; that was a
  grep miss (Ghidra renders the constant as `0xe`, and only the socket
  wrapper had been decompiled). The plan is right on all three counts:
  block count 96, size 64, marker `0x0E`.
- **Conclusion**: wire length = 96 × 64 B = **0x1800 (6,144 B)** of image
  content (tail included, `0x17D4..0x17E8 < 0x1800`), one 64-B block per
  `0x6E5` post, `[0x0E + 64 B]` framing, one-byte size field per packet.
  The plan doc's `0x05` send framing is correct in full.

## 7. Transfer-shape verification state (ALL VERIFIED)

**Both `data1812` and `RCV_OUT` transfer shapes — VERIFIED (`FUN_0049de70`,
`FUN_0049e430`, `FUN_004ac414`):**

- The **data1812 pull collector `FUN_0049de70` is verified in full**: block
  size 0x40, count hardwired `0x60` = 96 (`while (0x60 <= collected)`),
  staging buffer at `DAT_0060b76c`, `memmove(image + i*0x40, staging, 0x40)`,
  progress every 10 blocks, handshake retries ×5, and at 96 blocks either
  **rewind −6** (EE page swap) or jump to the opcode-`0x19` tail read
  (`memmove(image + 0x17D4, DAT_0060b6d3, 0x18 − 3)` = 21 B) per flag
  `DAT_0060ba04`. No mode branch — this collector never pulls 102 blocks.
- The **RCV_OUT collector `FUN_0049e430` — 102×64 LOOP-VERIFIED** (found in
  the 0x497000–0x4AC000 gap): `count = 0x66`, `size = 0x40`,
  `do {collect} while (block < 0x66)`, same staging `DAT_0060b76c` and image
  base, progress every 10 blocks tagged `0x33`. After 102 blocks it
  **rewinds −2 blocks** and continues (EE page swap; data1812 rewinds −6).
  **No opcode-`0x19` tail** — the 21-B tail read is data1812-specific. Block
  1 checks `0x99` at staging+2 (`"Buffer is good"`), but that branch writes
  only dead local variables (`local_1c[1]`/`local_1c[2]`) never consumed by
  `FUN_0048dc00` — there is no `0x99` wrap marker in the 1812 `RCV_OUT.BIN`
  header (`0x99` is Series-30 only).
  The plan's "102×64" is fully verified, and its "check addr `0x4C80`" is
  confirmed as the BE16 constant at `DAT_005e0cec` (see §4a-2).
  **uint24 device bounds (`0xF423F`/`0x3D08FF`) — REFUTED for this exe.**
  Full-byte searches of `.text`/`.rdata` (ev_2d2e7d3e, ev_9e478e8d, ev_8d9a167):
  neither dword immediate (`3f 42 0f 00`, `ff 08 3d 00`) nor the decimal
  validation strings (`"999999"`, which would also match inside `"3999999"`)
  appear anywhere. The plan's bound constants do not exist in DKS1812.exe —
  treat the Device field as an unbounded uint24 at the file level, with any
  range limiting done in the UI by other means. Do not implement range checks
  against those constants for 1812 files.

**Resolved this pass:** `CellPass` is **a magic-password check, not an
image field and not a dialog control**: `Ordinal_1546` is MFC
`CString::Compare`, and when `DSLUserPsswrd == "CellPass"` the code
substitutes the literal password `"ZbnAe2319eCCks&B"` into the image at
`0x17AF` (16 B, `FUN_004944cc` `.text:004964e0–0049651a`). An earlier
revision of this doc called CellPass a “dialog control name” and the plan
row “spurious” — the plan's CellPass row is real. `0x17C1` = CallerID
On/Off, `0x17C3..0x17D1` = Account Name, plus new fields `0x6A8` CallerID
Number and `0x6B2` CallerID Text — all named from the CSV export builder's
own column labels (see §4). RCV_OUT 102×64 loop-verified in `FUN_0049e430`
(above). Resident decode padding resolved in §4a-2 below.

**Cross-review note (external):** an independent review of the full-program
export (`DKS1812.exe.c`) confirmed the RCV_OUT munging correction (§5,
`rec[2]`/`rec[3]` — the plan doc carries this fix at line 254) and caught
four false alarms in earlier revisions of this doc, all corrected above:
the `0x0E` framing byte (grep miss), the `0x4C80` BE16 constant, the
`0x0B–0x0E` label shift, `0x237/0x238` = SMTP Port, and the CellPass
password substitution. The plan doc had already replaced the stale uint24
device bounds (`0xF423F`/`0x3D08FF`) with ≤ 65535 Card/Transmitter and
0..16777214 Access Code ranges.

## 8. Source functions

| Address        | Role                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| `FUN_004aec90` | worker-thread pump; case 8 = GetDataFile request builder                                                 |
| `FUN_004ac414` | receive state machine; sets transfer mode `DAT_0060babc`                                                 |
| `FUN_004b0850` | upload thread; `malloc(0x6600)` / `memset(0xFF, 0x1980)`                                                 |
| `FUN_0049de70` | pull collector; 96×64-B blocks, −6 rewind at 0x60, tail to `0x17D4`                                      |
| `FUN_004a2142` | settings/resident page; in-place image edits, resident scan loop                                         |
| `FUN_0048dc00` | RCV_OUT processor: header/head-tail walk, record munging, 11-B dedup memcmp                              |
| `FUN_004750d0` | Write/send thread: `0x6E5` message pump, Buffer[2] size check, send/sendto, `0x10/0x11/0x16` ACK framing |
| `FUN_0049e430` | RCV_OUT pull collector: 102×64-B blocks, −2 rewind (`0x99` branch sets dead locals only)                 |

### §4a. Binary-named settings fields (control names from the writers themselves)

Source: string literals adjacent to each image write in `FUN_004944cc` /
`FUN_004a2142` (dialog control names). "Conflicts" = differs from plan doc.

| Offset         | Binary name                                            | Notes                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x0B`         | Double Ring                                            | ✔ verifies plan (`.text:004947ea–00494927` write order: 0x0B Double Ring, 0x0C Call Waiting, 0x0D AllowTT, 0x0E DialAfter)                                                                        |
| `0x0C`         | Call Waiting                                           | ✔ verifies plan                                                                                                                                                                                   |
| `0x0D`         | AllowTT (allow TouchTone)                              | ✔ verifies plan                                                                                                                                                                                   |
| `0x0E`         | DialAfter                                              | ✔ verifies plan                                                                                                                                                                                   |
| `0x2B`         | SystemAttNum                                           | `atoi` of control → count/index of system phone numbers (`SystemPhoneNum` follows at `0x2C..0x3F`)                                                                                                |
| `0x40`         | Intercom mode                                          | ✔ verifies plan (Intercom/Slave)                                                                                                                                                                  |
| `0x41`         | TCPSupport                                             | ✔ verifies plan (`1=TCP, 0=UDP`; Speaker/AllowTT is verified at `0x0D`)                                                                                                                           |
| `0x237/0x238`  | SMTP Port                                              | u16 LE, default `0x19` (25); `atoi` of the port control (`.text:004961c7–0049621b`). An earlier revision of this doc called this RebootRequired — that flag is `0x17C0`, after `JMP LAB_00496295` |
| `0x23B`        | Notify                                                 | flag                                                                                                                                                                                              |
| `0x2D1`        | DevType / DevNumber                                    | device page fields                                                                                                                                                                                |
| `0x321`        | Holiday table start                                    | Holiday/Month labels — ✔ plan's holidays                                                                                                                                                          |
| `0x53D..0x558` | Time-Zone schedule, 4 entries × 7 B                    | BeginTime/Select labels; entry stride 7                                                                                                                                                           |
| `0x559..0x581` | CallForward                                            | `0x559` = `CallFrwrd` (`0/1/2`), `0x55A..0x568` = `Name` (15 B), `0x569..0x57C` = `Number` (20 B), `0x57D..0x580` = Begin/End (2+2 B), `0x581` = Days+Hol                                         |
| `0x582..0x587` | DoNotDisturb                                           | `0x582` Choice (`0/1`), `0x583..0x586` Begin/End, `0x587` Days+Hol                                                                                                                                |
| `0x588..0x5A3` | HoldOpen schedule cluster                              | 4 × 7 B (TimeZones layout); SQL `UPDATE HoldOpen SET` builder adjacent                                                                                                                            |
| `0x5B8..0x6A7` | 10-entry × 24-B named-device table (FlashCodes, 240 B) | Name 15 B at +0x00..+0x0E; Begin/End Month/Day (0xFF = blank) at +0x0F..+0x12; DevType +0x13; Device u24 +0x14..+0x16; TZ/Hold +0x17                                                              |
| `0x178E`       | EmailAuthenticationEnb (flag)                          | cluster also shows the CellPass magic-password check + GMT_offset                                                                                                                                 |
| `0x17BF`       | EmailDsbl (email disabled flag)                        | ✔ plan's email region                                                                                                                                                                             |

_(All previously-unnamed single bytes from the ±15-line string scan — `0x23..0x28` TalkTime..AnswerOnRings, `0x48` CallForward.ActiveFC, `0x1B0..0x1B2` StrikeTimeTries/SlaveMode/StrikeTimeMin, `0x582..0x587` DoNotDisturb, `0x5A4..0x5B7` FacilityCode, `0x178D` GMT_offset — are mapped in §4 and decoded in §4a-2 below.)_

### §4a-2. Final decode pass (`FUN_004a2142`, gap dump) — last ⚠ items

- **`0x23` = TalkTime in true total seconds (single byte `10..255`, `0:10..4:15`, `min = v/60`, `sec = v%60`)** —
  `FUN_004c8a80` (`DKS1812.exe.c:129415-129466`) removes `"00".."09"` from the
  `TalkTimeSec` combo box when `min==0`, leaving `"10".."59"` at indices `0..49`.
  The `+10` on send (`FUN_004944cc`) and `−10` on receive (`FUN_004a2142`) convert
  between the 0-based combo-box index and true wire seconds `10..59`.
- **`0x24` = two-digit count (displayed only `< 100`)**; **`0x25` = single-
  digit count (displayed only `< 10`, else 0)** — small numeric settings
  read back with those clamps.
- **`0x1B0`/`0x1B2` = single-digit counts (displayed only `< 10`)**;
  **`0x1B1` = 0/1 flag** (two-branch display).
- **`0x178D` = GMT offset, signed byte** — decode does `if (v > 0x7F)
v -= 0x100`; sits in the EmailInfo/CellPass cluster next to
  `0x178E` (EmailAuthenticationEnb).
- **Resident `+0x29..+0x2A` (“padding”)** — no reader or writer anywhere in
  the decompiled set touches `0x6EA/0x6EB` (slot+0x29/+0x2A); the plan's
  “padding, preserved” stands as the correct description.
- **`0x4C80` — VERIFIED (correction of an earlier claim in this doc)**: it
  is stored as a **2-byte big-endian constant `4C 80`** at
  `.rdata:005e0cec` (`DAT_005e0cec`, = `0x3300 + 102 × 0x40`), passed to the
  collector by `FUN_0049e430`. The earlier “REFUTED” verdict scanned only
  for a 4-byte LE dword (`80 4c 00 00`) and missed the BE16 encoding. The
  plan's RCV_OUT end-address check is right.

With this pass, every plan-only ⚠ item is resolved: verified, refuted, or
(named) as a non-image control. The map is complete.
