# BITMAP — board file address map

Which bytes of the board files hold which setting. Offsets are hex. The source of truth is the code:
`src/gate-settings.ts` (the `FIELDS` list, names.bin settings), `src/board-files.ts` (file layouts) and
`src/residents-edit.ts` (directory writes). The `BAK\` snapshots named below were deleted on 2026-11-12.

- **Block:** the `.MAP` files flag changed 128-byte blocks, one byte per block. Block = offset ÷ 128 (offset `>> 7`).
- **Key:** the setting's key in `gate-settings.ts`; the page is where the app edits it.
- **Read-only:** decoded, shown (System Settings) and stored, but users can't change them; written back from the
  stored value, so sent exactly as pulled. Taken from the decompiled DoorKing32 (`research/`, 2026-11-13) and checked
  against a pull, not by one-change diffs.
- **Blank:** DoorKing32 writes `FF` (spaces in display text) here on every send and nothing reads it.
- **Unknown:** not decoded. Blank and unknown bytes before the directory that hold anything but their blank value are
  stored as raw bytes (`gate_working.extra`, DB.md) and written back, so they are sent exactly as pulled.
- **Samples:** the values in this gate's pull of 2026-11-13.

Related docs: [`BITMAP-VALIDATION.md`](BITMAP-VALIDATION.md) (binary verification notes), [`BITMAP-40E.MD`](BITMAP-40E.MD) (Series 4E packer/layout details), [`BITMAP-1803PC.MD`](BITMAP-1803PC.MD) (1803PC notes), [`COMPATIBILITY.md`](COMPATIBILITY.md) (cross-model compatibility notes), and [`BITMAP-1812.md`](BITMAP-1812.md) (DoorKing 1812 Access Plus).

## Encodings

| Name       | Bytes | Meaning                                                                                                                                                                    |
| ---------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| digit      | 1     | `00`–`09`; `FF` = blank                                                                                                                                                    |
| tone       | 1     | `01`–`09`; `FF` = none                                                                                                                                                     |
| BCD        | 2     | packed decimal, e.g. `12 34` = 1234; `F` nibbles pad; `FF FF` = blank                                                                                                      |
| BE16       | 2     | 16-bit big-endian number; `FF FF` = blank                                                                                                                                  |
| on/off     | 1     | `00` = on, `FF` = off                                                                                                                                                      |
| digit flag | 1     | `01` = on, `0A` = off (written like a digit, `0A` = 0)                                                                                                                     |
| Unix time  | 4     | seconds since 1970-01-01 UTC, little-endian; `FF FF FF FF` = none                                                                                                          |
| time       | 2     | hour byte (`80` = set, `+20` = PM, low 5 bits = BCD hour 1–12), then BCD minute; `FF` hour = unset                                                                         |
| day mask   | 1     | MSB-first: `0x80` = Sun, `0x40` = Mon, `0x20` = Tue, `0x10` = Wed, `0x08` = Thu, `0x04` = Fri, `0x02` = Sat, `0x01` unused; `FF` = not set (kept apart from `00`, no days) |
| bit mask   | 1     | bit _n_ = relay _n_ (postal/rotary), elevator _n_+1, or hold-open row _n_+1 (bit 7 = Hol)                                                                                  |
| text       | n     | ASCII, space padded                                                                                                                                                        |

## names.bin (three stored shapes: S1, S2, S3)

Stored `names.bin` buffers take one of three shapes:

- **S1** (`64,000` B / `0xFA00`): directory at `0xF80`, 255 area codes at `0xA41`.
- **S2** (`64,000` B / `0xFA00`): directory at `0xF80`, 10 area codes at `0x44` (used when a 10-AC Series 30 image is packed over IP).
- **S3** (`63,104` B / `0xF680`): directory at `0xC00`, 10 area codes at `0x44` (non-IP 10-AC packer output).

The direct-link and `FULLHTTP.BIN` wire shape is **always** `64,000` bytes (S1 or S2). S3 differs from S2 only by `0x380` bytes of `0xFF` padding at `[0xC00, 0xF80)`.

### Header and settings

| Offset      | Size | Setting                                                  | Encoding                                                                                               | Key / page                                      | Notes                                                                                                                                                                                                                                                          |
| ----------- | ---- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `000`–`003` | 4    | Master code                                              | one digit per byte, `00` = 0                                                                           | `masterCode` / System Settings (read-only)      | written from the master code saved with the gate's login (`managed_gates`), not copied from the pull. `00` = 0 is what DoorKing32's send builders write (character − `'0'`) and its receive check expects; the app also reads `0A` as 0                        |
| `004`       | 1    | Relay 1 strike time (s)                                  | plain integer byte `0..99` (`0x00..0x63`), **not BCD**                                                 | `relay1Time` / Relays                           | `00` when Additional Relays / Tracker 1 is ticked                                                                                                                                                                                                              |
| `005`       | 1    | Relay 2 strike time (s)                                  | plain integer byte `0..99` (`0x00..0x63`), **not BCD**                                                 | `relay2Time` / Relays                           | `00` when Additional Relays / Tracker 2 is ticked                                                                                                                                                                                                              |
| `006`       | 1    | Multiple systems                                         | `01` = yes, `0A` = no (digit-style flag)                                                               | `multipleSystems` / System Settings (read-only) | System Information checkbox (account record `+0x118`); name from the manual's list; samples `0A`                                                                                                                                                               |
| `007`–`00A` | 4    | Relay 1 tones: Momentary, Hold, Release, Hold 1 Hr       | tone                                                                                                   | `relay1Tone…` / Relays                          |                                                                                                                                                                                                                                                                |
| `00B`–`00E` | 4    | Relay 2 tones                                            | tone                                                                                                   | `relay2Tone…` / Relays                          |                                                                                                                                                                                                                                                                |
| `00F`       | 1    | Dial type                                                | `01` = Rotary, `0A` = Tone                                                                             | `dialType` / System Settings (read-only)        | labelled "Dial Type:" in DoorKing32's settings report; samples `0A`                                                                                                                                                                                            |
| `010`       | 1    | Talk time                                                | seconds, `FF` = unset (shown m:ss)                                                                     | `talkTime` / System Settings                    |                                                                                                                                                                                                                                                                |
| `011`       | 1    | Relay 0 strike time (s)                                  | plain integer byte `0..99` (`0x00..0x63`), **not BCD**                                                 | `relay0Time` / Relays                           |                                                                                                                                                                                                                                                                |
| `012`       | 1    | blank (`FF`)                                             |                                                                                                        |                                                 |                                                                                                                                                                                                                                                                |
| `013`–`014` | 2    | Relay 1 entry code range To (write-only mirror)          | BCD                                                                                                    |                                                 | DoorKing32 mirrors Relay 1's entry code range To (`0B2`–`0B3`, `FF FF` when blank) here on send (`FUN_004aad40` / `FUN_004b0020`), while read-back reads `0B2`–`0B3` (some pulls may hold `FF FF` if written by an older tool or before the range was changed) |
| `015`–`018` | 4    | Last download stamp 1                                    | Unix time, little-endian                                                                               | `downloadStamp1` / System Settings (read-only)  | written by the program that last sent; on a receive DoorKing32 compares it with its own copy and, if different, switches to "Send All Data because another PC has downloaded to this System"; samples 2026-11-05 17:40:00 UTC                                  |
| `019`–`01C` | 4    | Last download stamp 2                                    | Unix time, little-endian                                                                               | `downloadStamp2` / System Settings (read-only)  | compared the same way; samples 5 seconds after stamp 1                                                                                                                                                                                                         |
| `01D`       | 1    | Outside line digit                                       | digit                                                                                                  | `outsideLineDigit` / System Settings            | confirmed with 9, 0, blank                                                                                                                                                                                                                                     |
| `01E`–`031` | 20   | Facility codes 1–10                                      | BE16 each (0–255)                                                                                      | `facilityCode1`–`10` / Facility Codes           |                                                                                                                                                                                                                                                                |
| `032`       | 1    | Facility codes enabled                                   | on/off                                                                                                 | `facilityEnabled` / Facility Codes              |                                                                                                                                                                                                                                                                |
| `033`–`03F` | 13   | blank (`FF`), except `037`                               |                                                                                                        |                                                 | `037` is unknown: `01` in samples, though DoorKing32 writes `FF`                                                                                                                                                                                               |
| `040`       | 1    | Num of digits in dir code                                | `01`–`04`                                                                                              | System Settings → Gate configuration            |                                                                                                                                                                                                                                                                |
| `041`       | 1    | Postal switch activates relays                           | bit mask (relay)                                                                                       | `relayPostalSwitch` / Relays                    | confirmed relays 0, 1 (`tracker5`)                                                                                                                                                                                                                             |
| `042`       | 1    | Rotary dial 9 activates relays                           | bit mask (relay)                                                                                       | `relayRotaryDial9` / Relays                     | confirmed relays 0, 1 (`tracker6`)                                                                                                                                                                                                                             |
| `043`       | 1    | unknown                                                  |                                                                                                        |                                                 | DoorKing32 writes `FF` (both modes); `01` in samples                                                                                                                                                                                                           |
| `044`–`057` | 20   | Area-code table, **10-area-code mode only** (10 × BCD)   | BCD                                                                                                    | Residents (phone area codes)                    | `FF` in 255 mode                                                                                                                                                                                                                                               |
| `058`–`05B` | 4    | Relay 0 tones                                            | tone                                                                                                   | `relay0Tone…` / Relays                          |                                                                                                                                                                                                                                                                |
| `05C`–`06E` | 19   | Hold Open relays 0–18 (`05C` + relay)                    | bit mask (row)                                                                                         | `holdOpenRelay0`–`18` / Hold Open               | confirmed relay 5 row 1 (`trk_relays_3_18`)                                                                                                                                                                                                                    |
| `06F`–`096` | 40   | Hold Open rows 1–7 + Hol, 5 bytes each (`06F` + row × 5) | time begin, time end, day mask                                                                         | `holdOpen{1–7,Hol}{Begin,End,Days}` / Hold Open |                                                                                                                                                                                                                                                                |
| `097`–`09E` | 8    | Elevator Reference ER1–ER8 floor-button time (s)         | byte, `FF` = unset                                                                                     | `elevator{1–8}Time` / Elevator Reference        |                                                                                                                                                                                                                                                                |
| `09F`–`0AB` | 13   | blank (`FF`)                                             |                                                                                                        |                                                 |                                                                                                                                                                                                                                                                |
| `0AC`–`0AF` | 4    | Relay 0 entry code range From, To                        | BCD, BCD                                                                                               | `relay0EntryCodeRange{From,To}` / Relays        | confirmed (`tracker7`)                                                                                                                                                                                                                                         |
| `0B0`–`0B3` | 4    | Relay 1 entry code range                                 | BCD, BCD                                                                                               | `relay1EntryCodeRange…` / Relays                |                                                                                                                                                                                                                                                                |
| `0B4`–`0B7` | 4    | Relay 2 entry code range                                 | BCD, BCD                                                                                               | `relay2EntryCodeRange…` / Relays                | confirmed (`tracker8`)                                                                                                                                                                                                                                         |
| `0B8`–`0BE` | 7    | blank (`FF`)                                             |                                                                                                        |                                                 |                                                                                                                                                                                                                                                                |
| `0BF`–`0C4` | 6    | System memory                                            | 24-bit BE end of the directory area (`F80` + memory × 20), then of `phone.bin` (`10D80` + memory × 10) | `systemMemory` / System Settings (read-only)    | written from the account's system memory, not the directory size; samples `00F9E0 0182B0` = 3000                                                                                                                                                               |
| `0C5`       | 1    | unknown                                                  |                                                                                                        |                                                 | never written by DoorKing32; `FF` in samples                                                                                                                                                                                                                   |
| `0C6`–`0CD` | 8    | Elevator Reference ER1–ER8 elevators                     | bit mask (elevator)                                                                                    | `elevator{1–8}Elevators` / Elevator Reference   |                                                                                                                                                                                                                                                                |
| `0CE`–`0F6` | 41   | blank (`FF`)                                             |                                                                                                        |                                                 |                                                                                                                                                                                                                                                                |
| `0F7`       | 1    | Relay / Elevator: relay 0                                | bit mask (elevator)                                                                                    | `relay0Elevators` / Relay / Elevator            | confirmed (`elev3_relay0_elev1`)                                                                                                                                                                                                                               |
| `0F8`–`0FA` | 3    | Middle shown directory entry pointer                     | 24-bit BE offset, counted from `F80` in all three shapes                                               | written on save (`residents-edit.ts`)           | browsing the directory on the gate starts here                                                                                                                                                                                                                 |
| `0FB`       | 1    | Memory chips (reported by the gate)                      | `00` Standard, `01` MemPLUS, `05` anti-pass back                                                       | `memoryChips` / System Settings (read-only)     | DoorKing32 writes its MemPLUS choice (0/1) on a send; on a receive (block 1, byte `7B`) it requires `05` for an anti-pass back account and refuses a mismatch ("MemPLUS ENABLE ERROR", "…does not have Anti Pass Back memory chips installed"); samples `05`   |
| `0FC`–`0FF` | 4    | blank (`FF`)                                             |                                                                                                        |                                                 |                                                                                                                                                                                                                                                                |

### Display

| Offset      | Size | Setting                                                      | Encoding                      | Key / page                    |
| ----------- | ---- | ------------------------------------------------------------ | ----------------------------- | ----------------------------- |
| `100`–`113` | 20   | blank (spaces)                                               |                               |                               |
| `114`–`143` | 48   | System message (single-line display)                         | text, space-padded to 48      | `systemMessage` / Display     |
| `144`       | 1    | blank (space)                                                |                               |                               |
| `145`–`178` | 52   | System instruction (single-line display)                     | text, space-padded to 52      | `systemInstruction` / Display |
| `179`–`18C` | 20   | blank (spaces)                                               |                               |                               |
| `18D`–`18F` | 3    | blank (`FF`)                                                 |                               |                               |
| `190`–`22F` | 160  | 8-line display: User message 1–4, Instructions 1–4 (20 each) | text, space-padded to 20 each | `displayLine1`–`8` / Display  |

> **Display text limit callout:** The hardware buffers are `0x114–0x143` = **48 bytes** (DoorKing32 `EM_SETLIMITTEXT=48`), `0x145–0x178` = **52 bytes**, and `0x190–0x22F` = **8 × 20 bytes**. As a product choice, DoorKing Gate Manager intentionally enforces a strict **27-character** input limit on `systemMessage`.

### Relay / Elevator, Security Levels, Holidays, Anti-Pass Back

| Offset      | Size | Setting                                                  | Encoding                                                                              | Key / page                                              | Notes                                          |
| ----------- | ---- | -------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------- |
| `230`       | 1    | not part of the Relay / Elevator table                   |                                                                                       | never written                                           | `FF` in samples                                |
| `231`–`242` | 18   | Relay / Elevator: relays 1–18 (`230` + relay)            | bit mask (elevator)                                                                   | `relay1Elevators`–`relay18Elevators` / Relay / Elevator | confirmed relays 2, 5                          |
| `243`–`982` | 1856 | Security Levels: 116 records × 16 (levels 02–30 × TZ1–4) | see below                                                                             | `sec{L}tz{T}…` / Security Levels                        |                                                |
| `983`–`9C2` | 64   | blank (`FF`)                                             |                                                                                       |                                                         | unused 30th security level slot (4 × 16 bytes) |
| `9C3`–`A02` | 64   | Holidays 1–32 (`9C3` + row × 2)                          | BCD month, BCD day                                                                    | `holiday1`–`32` / Holidays                              | names are not on the gate                      |
| `A03`       | 1    | Holidays for Security Levels                             | on/off                                                                                | `holidaysForSecurity` / Holidays                        | confirmed (`hol1_holidays_for_sl`)             |
| `A04`       | 1    | True Anti Passback mode                                  | `FF` Off, `01` Passive, `02` Active, `03` Trap                                        | `apbMode` / Anti-Pass Back                              |                                                |
| `A05`–`A0E` | 10   | APB Relays In                                            | up to 10 relay numbers, sorted, `FF` = empty                                          | `apbRelaysIn` / Anti-Pass Back                          | relay 12 confirmed                             |
| `A0F`–`A18` | 10   | APB Relays Out                                           | same                                                                                  | `apbRelaysOut` / Anti-Pass Back                         |                                                |
| `A19`       | 1    | Record Facility Counter Every                            | `FF` Off, `01` 15 Mins, `02` 30 Mins, `03` Hour                                       | `apbCounterEvery` / Anti-Pass Back                      |                                                |
| `A1A`–`A28` | 15   | blank (`FF`)                                             |                                                                                       |                                                         |                                                |
| `A29`–`A2A` | 2    | Reset Facility Counter to                                | BE16                                                                                  | `apbCounterReset` / Anti-Pass Back                      |                                                |
| `A2B`       | 1    | Re-Sync All Devices                                      | on/off                                                                                | `apbResyncAll` / Anti-Pass Back                         |                                                |
| `A2C`–`A36` | 11   | Re-Sync List                                             | `00` = on (`FF` = off), then 5 × BE16 (`0000` = empty box)                            | `apbResyncList` / Anti-Pass Back                        |                                                |
| `A37`       | 1    | Enable Scheduled Re-Sync All                             | on/off                                                                                | `apbScheduleEnabled` / Anti-Pass Back                   |                                                |
| `A38`–`A3E` | 7    | Scheduled Re-Sync All days                               | 7 bytes `Sun..Sat` (`i = 0..6`): checked = `i + 1` (`0x01..0x07`), unchecked = `0xFF` | `apbScheduleDays` / Anti-Pass Back                      |                                                |
| `A3F`–`A40` | 2    | Scheduled Re-Sync All time                               | time                                                                                  | `apbScheduleTime` / Anti-Pass Back                      |                                                |

**Security Levels record.** Base is `0x243` (SL `00` and `01` have no records). `offset(SL, TZ) = 0x243 + (SL - 2) * 0x40 + (TZ - 1) * 0x10` for `SL = 02..30`, `TZ = 1..4` (L02 TZ1 = `0x243`, L30 TZ4 = `0x973`). An all-`FF` record is unused. Relay-to-Elevator masks live at `0x0F7` (Relay 0) and `0x231–0x242` (Relays 1..18; `0x230` unused `0xFF`).

| Record byte | Size | Field       | Encoding                                                                                             | Notes                        |
| ----------- | ---- | ----------- | ---------------------------------------------------------------------------------------------------- | ---------------------------- |
| +0          | 2    | Begin       | time                                                                                                 |                              |
| +2          | 2    | End         | time                                                                                                 |                              |
| +4          | 1    | Days        | MSB-first day mask (`0x80` = Sun … `0x02` = Sat, `0x01` unused)                                      |                              |
| +5          | 3    | Relays 0–18 | 3-byte BE across `record[5..7]`: `record[7 - ((r + 5) >> 3)] \|= 1 << ((r + 5) & 7)` for `r = 0..18` | confirmed relays 0, 1, 7, 18 |
| +8          | 8    | Floors 1–64 | `record[15 - ((f - 1) >> 3)] \|= 1 << ((f - 1) & 7)` for `f = 1..64`                                 | binary-verified full range   |

With Holidays for Security Levels on (`A03`), TZ4 of every level is the Holiday time zone.

### Area codes and directory

| Offset (S1: 255 mode) | Offset (S2: 10 mode, 64,000 B) | Offset (S3: 10 mode, 63,104 B) | Size             | Content                                                                      |
| --------------------- | ------------------------------ | ------------------------------ | ---------------- | ---------------------------------------------------------------------------- |
| `A41`–`C3E`           | `044`–`057`                    | `044`–`057`                    | 255 / 10 × 2     | Area-code table, BCD (F-padded); phone.bin's area-code index picks the entry |
| `C3F`–`F7F`           | `A41`–`F7F`                    | `A41`–`BFF`                    | 833 / 1343 / 447 | blank (`FF`): between the area-code table and the directory                  |
| `F80`–                | `F80`–                         | `C00`–                         | 20 per entry     | Directory, A–Z                                                               |

**Directory entry (20 bytes)**

| Byte  | Size | Field          | Encoding                                                                                    |
| ----- | ---- | -------------- | ------------------------------------------------------------------------------------------- |
| 0–14  | 15   | Name           | text                                                                                        |
| 15    | 1    | Flag           | bit 0 = vendor (`01`), bit 5 = shown in directory (`20`, clear = hidden); `00` = empty slot |
| 16–19 | 4    | Directory code | ASCII digits, right-justified, space padded (length from `040`)                             |

The directory ends at the first entry without a valid code; free space after it is `FF`.

## phone.bin (10 bytes per directory code)

| Byte | Size | Field                                                                                    | Encoding                                                                                                                                                                                                                                                                      |
| ---- | ---- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0–1  | 2    | Directory code                                                                           | BCD, F-padded; `FF FF` = unused record                                                                                                                                                                                                                                        |
| 2    | 1    | Area-code index (255 mode)                                                               | `FF` = none                                                                                                                                                                                                                                                                   |
| 3–5  | 3    | Phone number, 7 digits (255 mode)                                                        | 24-bit BE (`FUN_00559c06`); `FF FF FF` = none; when high nibble of byte 3 is `0`–`9`, plain 24-bit BE integer (`0`–`9,999,999`); when high nibble is `A`–`F`, encodes (`hi` − 9) leading zeros (`A` = 1 … `F` = 6) followed by the lower 20-bit integer value (`0`–`999,999`) |
| 2–5  | 4    | 10 mode instead: high nibble of byte 2 = area-code index (`F` = none), then 7 BCD digits |                                                                                                                                                                                                                                                                               |
| 6–7  | 2    | Entry code                                                                               | BCD; `FF FF` = none                                                                                                                                                                                                                                                           |
| 8    | 1    | Security level (bits 0–4, 0–30) and Elevator reference (bits 5–7, stored 0–7, shown 1–8) | packed; `FF` = non-MemPLUS / unset sentinel (distinct from all valid MemPLUS values, whose max is `FE` = level 30 + ER 8)                                                                                                                                                     |
| 9    | 1    | Floor                                                                                    | byte; `FF` = unset                                                                                                                                                                                                                                                            |

Hidden lives in names.bin (directory flag), not here.

Real-sample note (2026-12-05): layout verified against a
live-gate pull — 3,008 records on disk vs 3,000 configured in names.bin
`sysmem` (8 records of file slack past the configured area, harmless);
byte 8 = `01` on exactly the 116 populated directory entries and `FF` on the
2,892 unused records, confirming the sentinel; BCD F-padding and the
24-bit BE number confirmed. Example (fictional values, 255 mode):
`f0 06 | 00 | 54 b0 3e | 12 34 | 01 | ff` = code 006, area-code index 0,
555-0142, entry 1234, level 1.

## cards.bin (4 bytes per card)

| Byte | Size | Field                        | Encoding                                                                                                                                                                                                                                                               |
| ---- | ---- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0–1  | 2    | Card number                  | BE16 (`0000`–`FF7D` = `00000–65405`; lower bound is `0`, not `1`; `65406` and up stay reserved — `FF7E`–`FF7F` unused, `FF80`–`FFFF` board status events)                                                                                                              |
| 2–3  | 2    | Directory code / Mass-Enable | BCD, F-padded; or Mass-Enable record `[cardHi, cardLo, AB, secLevel]` where byte 2 is `AB` and byte 3 is the security level (`00`–`1E`, 0–30) — **real-sample verified**: mass-enabled cards are written as `[BE16 card, AB, 01]`, replacing dir-code records in place |

An all-`FF` record is unused. DoorKing's software keeps the records **sorted by card number, packed from the first
record** (no unused records in between); the app does the same whenever cards change (`tidyBoard`), preserving any `AB` Mass-Enable records in sorted order while leaving `cards.bin` untouched on unrelated edits.

## rcv_out.bin (transactions, read only)

10,000 records of 10 bytes (a ring buffer), then a 6-byte trailer: bytes 0–1 = `99 99` (fixed magic), byte 2 = `99`
when the buffer has wrapped (`55` when unwrapped), bytes 3–5 = 24-bit BE next write address (`A0000` + index × 10).
Incremental modem pulls (`IM Server Modem`) return a flat _N_ × 10-byte buffer with no magic and no 6-byte trailer,
unlike the full `100,006`-byte (`0x186A6`) ring buffer above. Record layout from `parseRcvOut` (`src/board-files.ts`):
`[BCD month, BCD day, hour byte, BCD minute, type, 2-byte number (BCD for codes, 16-bit big-endian for cards), relay, FF, FF]`.

| Byte | Size | Field      | Encoding                                                                                                                                                             |
| ---- | ---- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | 1    | Month      | BCD                                                                                                                                                                  |
| 1    | 1    | Day        | BCD                                                                                                                                                                  |
| 2    | 1    | Hour       | bit 6 = admit (clear = deny), bits 7–6 = event flags, bit 5 = PM, bits 4–0 = BCD hour                                                                                |
| 3    | 1    | Minute     | BCD                                                                                                                                                                  |
| 4    | 1    | Event type | `0x00..0x25` (complete 38-entry table below; `decodeRcvEvent`)                                                                                                       |
| 5–6  | 2    | Number     | BCD (codes) or 16-bit big-endian (cards, or `FF80`–`FFFF` hardware status code when type = `02`)                                                                     |
| 7    | 1    | Relay      | `12` = Relay 0, `00` = Relay 1, `01` = Relay 2, `02`–`11` = Tracker Boards 1–16 (Relays 3–18), `FC`–`FF` = relay combinations; for types `20` and `21`, the sub-type |
| 8–9  | 2    | blank      | `FF FF`; DoorKing32's decoder reads bytes 0–7 only                                                                                                                   |

The board stores no year; it is inferred when the file is read.

### Event types (`0x00..0x25`, complete 38-entry table)

Decoded from DoorKing32's jump table (`0x53f928`, 38 entries) and matched by `decodeRcvEvent` in `src/board-files.ts`:

| Type   | Event / Text                                    | Notes / Sub-types                                                                                                                                          |
| ------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x00` | `Directory`                                     | 4-digit BCD directory code (`F`-blank)                                                                                                                     |
| `0x01` | `Entry Code`                                    | 4-digit BCD entry code                                                                                                                                     |
| `0x02` | Card / Transmitter / Board Status               | `0000`–`FF7D` card (`%05u`); `FF80`–`FFFF` → hardware status table below                                                                                   |
| `0x03` | _(unused)_                                      | skipped                                                                                                                                                    |
| `0x04` | `Open Request`                                  |                                                                                                                                                            |
| `0x05` | `System` — `H/U`                                | hang up                                                                                                                                                    |
| `0x06` | `System` — `Admit`                              |                                                                                                                                                            |
| `0x07` | `System` — `Hold`                               |                                                                                                                                                            |
| `0x08` | `System` — `Rels`                               |                                                                                                                                                            |
| `0x09` | `System` — `1 Hour`                             |                                                                                                                                                            |
| `0x0A` | `System` — `Hr Rel`                             |                                                                                                                                                            |
| `0x0B` | `Hold Begin`                                    | Hold                                                                                                                                                       |
| `0x0C` | `Hold End`                                      | Rels                                                                                                                                                       |
| `0x0D` | `Modem-to-Modem` — `Download Data`              |                                                                                                                                                            |
| `0x0E` | `Modem-to-Modem` — `Upload Data`                |                                                                                                                                                            |
| `0x0F` | `Modem-to-Modem` — `Upload Transaction`         |                                                                                                                                                            |
| `0x10` | `Modem-to-Modem` — `Unsuccessful`               |                                                                                                                                                            |
| `0x11` | `Modem-to-Modem` — `Download Changes Only Data` |                                                                                                                                                            |
| `0x12` | `Modem-to-Modem` — `Download Data Failed`       |                                                                                                                                                            |
| `0x13` | `Modem-to-Modem` — `Upload Data Failed`         |                                                                                                                                                            |
| `0x14` | `Modem-to-Modem` — `Upload Transactions Failed` |                                                                                                                                                            |
| `0x15` | `Modem-to-Modem` — `Download Chgs Only Failed`  |                                                                                                                                                            |
| `0x16` | `RS232` — `Download Data`                       |                                                                                                                                                            |
| `0x17` | `RS232` — `Upload Data`                         |                                                                                                                                                            |
| `0x18` | `RS232` — `Upload Trans`                        |                                                                                                                                                            |
| `0x19` | `RS232` — `Download Data - Failed`              |                                                                                                                                                            |
| `0x1A` | `RS232` — `Upload Data - Failed`                |                                                                                                                                                            |
| `0x1B` | `RS232` — `Upload Trans - Failed`               |                                                                                                                                                            |
| `0x1C` | `RS232` — `Unsuccessful`                        |                                                                                                                                                            |
| `0x1D` | `RS232` — `Database is Up To Date`              |                                                                                                                                                            |
| `0x1E` | `Modem` — `Database is Up To Date`              |                                                                                                                                                            |
| `0x1F` | _(unused)_                                      | skipped                                                                                                                                                    |
| `0x20` | `APB Re-Sync`                                   | byte 7: `0` = Re-Sync All Manually, `1` = Re-Sync All By Download, `2` = Re-Sync One Manually, `3` = Re-Sync List By Download, `4` = Scheduled Re-Sync All |
| `0x21` | `APB Counter`                                   | byte 7: `0` = Set Facility Counter Manually, `1` = Set Facility Counter By Download, `2` = Users In Facility, `3` = Dec Facility Counter Past Zero         |
| `0x22` | `APB Okay` (`IN`)                               | device `%05u`                                                                                                                                              |
| `0x23` | `APB Okay` (`OUT`)                              | device `%05u`                                                                                                                                              |
| `0x24` | `APB Violation` (`IN`)                          | device `%05u`                                                                                                                                              |
| `0x25` | `APB Violation` (`OUT`)                         | device `%05u`                                                                                                                                              |

### Gate Operator / 1601 / Tracker hardware status codes (`type = 02`, number `FF80`–`FFFF`)

Binary-verified from `DoorKing32.exe` (`.data:00667e60`, 128 slots; 35 populated codes below, remaining 93 empty) and implemented identically in `BOARD_STATUS_EVENTS` (`src/board-files.ts`).

| Code (Hex / Dec) | Status string                      | Alarm     |
| ---------------- | ---------------------------------- | --------- |
| `FF80` (65408)   | `Gate Close Edge Activated`        |           |
| `FF81` (65409)   | `Gate Shut Down`                   | **Alarm** |
| `FF82` (65410)   | `Gate Reset Pushed`                |           |
| `FFA0` (65440)   | `Gate Shut Down`                   | **Alarm** |
| `FFA1` (65441)   | `Gate Reset Pushed`                |           |
| `FFA2` (65442)   | `Gate Beam on 5 Minutes`           |           |
| `FFA3` (65443)   | `Gate Max Run Timer Expired`       |           |
| `FFE0` (65504)   | `Gate Operated 100 Times`          |           |
| `FFE1` (65505)   | `Gate Forced`                      | **Alarm** |
| `FFE2` (65506)   | `Gate Obstruction`                 | **Alarm** |
| `FFE3` (65507)   | `Gate Power On`                    |           |
| `FFE4` (65508)   | `Gate Key 1 on 5 Minutes`          |           |
| `FFE5` (65509)   | `Gate Key 2 on 5 Minutes`          |           |
| `FFE6` (65510)   | `Gate Reverse on 5 Minutes`        |           |
| `FFE7` (65511)   | `Gate 14ft on 5 Minutes`           |           |
| `FFE8` (65512)   | `Gate Input on 5 Minutes Released` |           |
| `FFE9` (65513)   | `Gate Stop on 5 Minutes`           |           |
| `FFEA` (65514)   | `Gate Reverse Loop on 5 Minutes`   |           |
| `FFEB` (65515)   | `Gate Exit Loop on 5 Minutes`      |           |
| `FFEC` (65516)   | `1601 Up on 5 Minutes`             |           |
| `FFED` (65517)   | `1601 Down on 5 Minutes`           |           |
| `FFEE` (65518)   | `1601 Up Loop on 5 Minutes`        |           |
| `FFEF` (65519)   | `1601 Down Loop on 5 Minutes`      |           |
| `FFF0` (65520)   | `1601 Power On`                    |           |
| `FFF1` (65521)   | `1601 Input on 5 Minutes Released` |           |
| `FFF2` (65522)   | `Pedestrian Gate Stuck Open`       | **Alarm** |
| `FFF3` (65523)   | `Pedestrian Gate Closed`           |           |
| `FFF4` (65524)   | `1601 Obstruction`                 | **Alarm** |
| `FFF5` (65525)   | `Gate Open on 5 Minutes`           |           |
| `FFF6` (65526)   | `Gate Close on 5 Minutes`          |           |
| `FFF7` (65527)   | `Gate 1 Power Off`                 |           |
| `FFF8` (65528)   | `1601 Power Off`                   |           |
| `FFFB` (65531)   | `Gate Open Beam on 5 Minutes`      |           |
| `FFFC` (65532)   | `Gate Close Beam on 5 Minutes`     |           |
| `FFFD` (65533)   | `Gate Open Edge Activated`         |           |

## Not on the gate

DoorKing32 keeps these in `ACCOUNT.DAT` only; one-change diffs left every board file unchanged. The app keeps
them in its own database (or uses a built-in list), never in the board files.

| Setting                                     | ACCOUNT.DAT     | In the app                                                              |
| ------------------------------------------- | --------------- | ----------------------------------------------------------------------- |
| Tracker                                     | `312`           | System Settings → Tracker                                               |
| Additional Relays For Tracker 1 / Tracker 2 | `449` / `44A`   | Relays page                                                             |
| Interface with 1816/1820                    | `31F`           | Gate configuration; sent as the `Interface1816` cloud session parameter |
| Relay names 0–18                            | —               | System Settings → Relay names                                           |
| Holiday names                               | ~`1982`         | built-in list                                                           |
| Device association                          | `CDeviceRecord` | System Settings → Device association                                    |

DoorKing32 also mirrors some gate settings in `ACCOUNT.DAT`, for example relay 0 postal switch `127`, relay 0
rotary dial 9 `12A`, Relay / Elevator table `180E` (19 bytes) and Holidays for Security Levels `197E`. The gate
uses the names.bin bytes.

## Series 4E (`40E`) delta

- **Identity:** models `1803PC`, `1815`, `1817`, `1818`; account series byte `0x2A`; direct-link firmware range `0x15`–`0x1E`; DKS Cloud session call `StartSessionSeries4e` with 10 parameters (`UserID`, `password`, `UserTime`, `DialDelay`, `MasterCode`, `MemorySize`, `PhoneNumber`, `Relay012Hold`, `Interface1816`, `MemPlus`); connection types `im_server_modem`, `rs232`, and `local_serial` only.
- **Layout:** uses the Series 30 10-area-code packer (`FUN_004ac9f0`) only, so stored shapes are **S2** or **S3** and never **S1**.
- **Capabilities:** 19 relays (3 built-in; `1818` removes Relay 0); cards, security levels, elevators, and Tracker match Series 30 when MemPLUS is On/Not set and are hidden/refused when MemPLUS is Off. No live relays (including local Web Serial relays), no 255 area codes, no TCP/IP, and no outside-line digit.
- **Untested on physical 4E hardware:** anti-pass-back on a 4E (existing bytes are preserved; editing is hidden) and direct-link framing (`rs232` / `local_serial`).
- Plain 40 and 50 Series are separate from this document (see [`COMPATIBILITY.md`](COMPATIBILITY.md)). Detailed 4E notes live in [`BITMAP-40E.MD`](BITMAP-40E.MD) and [`BITMAP-1803PC.MD`](BITMAP-1803PC.MD).
