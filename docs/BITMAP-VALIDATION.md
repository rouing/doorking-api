# BITMAP-VALIDATION.md — hand-verification of BITMAP.md against DoorKing32.exe

_(Merged 2026-12-06: this file supersedes both the former `docs/BITMAP-VALIDATION.md`
validation log **and** the former `research/BITMAP-VALIDATION.md` handoff digest.
Duplicates were deduplicated and claims retracted/closed by later passes were removed —
nothing was dropped that was still true. Retractions are annotated where they happened.)_

Target: `~/research/DoorKing32.exe`
(`sha256 2a4f95b93e98abd99623759eeded775128d3b3a0a80bb60d4b5cbf8a40d82116`,
PE32 x86, MSVC, 4 sections). Method: static decompilation (Ghidra 12.2 via
REA) of the settings writers (`0x4a9000–0x4b2000` region:
`FUN_004aad40`, `FUN_004a9300`, `FUN_004a9ce0`, …), the transaction decoder
(`FUN_0053ebd0`, `0x53e000–0x542000`), string-table analysis, and full-binary
byte searches. **Nothing was executed.** Status labels:

- **VERIFIED** — observed in decompiled code or disassembly
- **CORRECTED** — doc claim wrong, binary shows something else
- **REFUTED** — the claimed constant/behavior does not exist in the binary
- **UNVERIFIED** — not tested in any pass; doc claim stands unopposed

### Evidence map (where the artifacts live)

| Artifact                     | Path                                                     | What it is                                                                                                                                                                                   |
| ---------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch decompiles (1,210 fns) | `~/research/export/functions/0x*.c`                      | Ghidra 12.2 pseudocode, one file per function, named by entry address. Batch covered `0x437000–0x4b0000`; index in `~/research/export/decompile-index.json` (target sha256 matches the exe). |
| Transaction decoder          | `~/research/export/functions/0x53ebd0.c`                 | `FUN_0053ebd0` — outside the batch range, decompiled separately (header comment documents the read-view column offsets).                                                                     |
| Strings dump                 | `~/research/export/DoorKing32-strings.txt`               | All printable runs ≥6 bytes, as `0xVA  text` (11,856 lines).                                                                                                                                 |
| Real samples                 | `~/doorkings/api/research/DKSAM/` (+ `run2/`)            | Live gate pulls, Dec 5 2026 — see §7/§9/§10.                                                                                                                                                 |
| App cross-reference          | `~/doorkings/api/src/board-files.ts`, `gate-settings.ts` | The doc's stated source of truth for layouts/decoding.                                                                                                                                       |
| 4E/transport split           | `docs/BITMAP-40E.MD`                                     | Series-30 vs 4E packers; transport-keyed geometry (§11.4).                                                                                                                                   |

**Coordinate rule:** for `.text`/`.rdata`/`.data`, `file_offset = VA − 0x400000`
(verified: VA `0x667ee0` = file offset 2522848). All addresses below are VAs.

## 1. Overall verdict

BITMAP.md is **structurally accurate everywhere tested**: every offsets,
encoding, formula and layout claim we could test against the binary matched.
The one-time doubts about the 35-row hardware-status table were a VA→file-offset
dump bug and are **retracted** — the doc's table is 100% binary-true (§11.1.1).
Every previously open item (§2a/§5 lists) was closed in the §11 closure pass
plus the §11.4 transport addendum. The corrections in §6 were applied to
BITMAP.md on 2026-12-22.

## 2. Names.bin — verified claims

| Doc claim                                                                                                       | Status                        | Evidence                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `000–003` master code, digit per byte                                                                           | VERIFIED (prior pass)         | send builders write char−`'0'`                                                                                                                                                                                                                                                                                                                           |
| `00F` dial type `01`/`0A`                                                                                       | VERIFIED                      | settings writer                                                                                                                                                                                                                                                                                                                                          |
| `013–014` relay-1 range-To mirror, BCD, `FF FF` blank                                                           | VERIFIED                      | `FUN_004aad40:559–573` writes BE BCD pair with FF blanks; re-verified on run2¹ (mirror followed Relay 1 To `9999`→`9000`)                                                                                                                                                                                                                                |
| `040` dir-code digit count drives ASCII blanking                                                                | VERIFIED                      | name packer `FUN_004a9ce0`; sample: 3 digits → 4th char blank (" 000", " 607")                                                                                                                                                                                                                                                                           |
| `05C+` hold-open rows, 5 B (begin/end/day)                                                                      | VERIFIED                      | `FUN_004aad40:739` (`+0x6F` row base); DKSAM row 1 decodes bit-exact (`0x91`/`0xA1`/Sat=`0x02`)                                                                                                                                                                                                                                                          |
| `06F–096` rows 1–7+Hol                                                                                          | VERIFIED (same writer family) |                                                                                                                                                                                                                                                                                                                                                          |
| `0BF–0C4` system memory: `F80 + mem×20` dir end, `10D80 + mem×10` phone end                                     | VERIFIED                      | receive check computes `(BE24@0xBF − 0xF80)/0x14`-family bounds; errors `*MEMORY SIZE ERROR*`, `"Board in field has memory size %d"`; exact on DKSAM both ends (`0xF9E0`, `0x182B0`)                                                                                                                                                                     |
| `0F8–0FA` middle pointer, 24-bit BE, **counted from `F80` in both modes**                                       | VERIFIED                      | writer stores MSB→LSB, value starts literal `0xF80`, `+0x14`/slot; sample `0x13A4` = slot 326                                                                                                                                                                                                                                                            |
| `0FB` memory chips: receive requires `05` for APB accounts                                                      | VERIFIED                      | block-1 byte `7B` check; `*MemPLUS ENABLE ERROR*`, `*ANTI PASS BACK MISMATCH*`, `*BOARD … ANTI PASS BACK MEMORY CHIPS*`, `*Unrecognizable Small Chip…*`                                                                                                                                                                                                  |
| `100/114/18D` display blanks (spaces / `FF`)                                                                    | VERIFIED                      | writer writes `0x20202020` at +0x100/+0x114 (`FUN_004aad40:776–780`), `0xFFFF` at +0x18D (`:881/887`)                                                                                                                                                                                                                                                    |
| `114/145/190–22F` text limits: 48 / 52 / 8×20 chars                                                             | VERIFIED                      | §11.3 table (`FUN_004840c0` `EM_SETLIMITTEXT=0xC5` + `FUN_004aad40:781–808`); no 27-char limit applies to `0x114`                                                                                                                                                                                                                                        |
| `145` system instruction field                                                                                  | VERIFIED (write observed)     |                                                                                                                                                                                                                                                                                                                                                          |
| `243` Security Levels base, 16-B records                                                                        | VERIFIED                      | §11.1.2: `FUN_004aac60` (10-AC) / `FUN_004aff40` (255-AC) write **29 SL (02..30) × 4 TZ × 16 B = 1,856 B** from `0x243`: `offset(SL,TZ) = 0x243 + (SL−2)·0x40 + (TZ−1)·0x10` (`0x243..0x982`); SL 00/01 have no records. (§10's interim "base `0x233`" reading is superseded — the `0x230..0x242` bytes are Relay→Elevator masks, `0x230`=`0xFF` unused) |
| SL record layout `[begH\|0x80, begMin BCD, endH\|0x80, endMin BCD, dayMask, 00, relayMask, 00, floorMask 15→8]` | VERIFIED                      | §10 run2² (schedule `81 00 82 00 7c 00…` = 01:00–02:00 entered M–F) + run3/run4 relay & floor runs; §11.1.3/§11.3 for the mask formulas                                                                                                                                                                                                                  |
| SL day mask: **MSB-first `0x80`=Sun … `0x02`=Sat**, `0x01` unused                                               | VERIFIED                      | §11.1.4 (`FUN_004aa590:46–72` Hold Open; SL Dialog 233 DLGINIT `S M T W T F S`). Corrects §10's LSB-first guess. Resolves `0x074–0x078` = `90 00 91 00 78` = **10–11 AM, Mon–Thu**                                                                                                                                                                       |
| SL relay mask: 3-byte BE bitfield across `record[5..7]`, `bit (r+5)`                                            | VERIFIED                      | §11.1.3: `record[7 − ((r+5) >> 3)] \|= 1 << ((r+5) & 7)`; `record[7]` bits 5–7 = relays 0–2, `record[6]` = relays 3–10, `record[5]` = relays 11–18 (refines §10's single-byte mod-8 reading)                                                                                                                                                             |
| SL floor mask `record[8..15]`, floors 1–64                                                                      | VERIFIED (full range)         | §11.3: `0x527251..0x527285`: `record[15 − ((f−1) >> 3)] \|= 1 << ((f−1) & 7)`; sample points: floors 1–8 → byte 15 `FF`, floor 64 → byte 8 `0x80`                                                                                                                                                                                                        |
| `044–057` / `A41–C3E` area codes                                                                                | VERIFIED                      | DKSAM: BCD F-padded (`f555`…); 255-AC table = 255 × 2-byte slots `0x0A41..0x0C3E` (§11.1.5)                                                                                                                                                                                                                                                              |
| `0AC–0B7` relay entry-code ranges, `[From BE16 BCD][To BE16 BCD]` @ `0AC + relay*4`                             | VERIFIED                      | §9 run2¹: non-overlap auto-clamps the previous relay's To (`0000/9999`→`0000/9000`; `9001/9999` written at `0B4–0B7`)                                                                                                                                                                                                                                    |
| `097–09E` elevator times (8 × uint8 s), `0C6–0CD` ER masks, `0F7`/`231–242` relay→elevator masks                | VERIFIED                      | §11.3 (`FUN_004aad40:750–771`, `FUN_0047abc0`, `FUN_0048a560`); `0x0F7 = 0x04` for Elevator 3 on Relay 0 (§10 run2)                                                                                                                                                                                                                                      |
| `004/005/011` strike times — **plain int seconds `0..99`**, `00` w/ Tracker                                     | VERIFIED                      | §11.3 (`FUN_0048a090:29–33`, `EM_SETLIMITTEXT=2`); run2⁴: `0x004`=`0x14` (20), `0x011`=`0x0A` (10) — **not BCD**                                                                                                                                                                                                                                         |
| `015–01C` download stamps, Unix LE, "another PC downloaded" check                                               | VERIFIED                      | §11.3: `FUN_0045afc0:88–178` compares board stamps vs PC's (`doc+0x8B4/0x8C8`); logs `"Changed to Send All Data because another"` / `"PC has downloaded to this System."` and upgrades to Send All                                                                                                                                                       |
| `010` talk time                                                                                                 | VERIFIED (sample)             | `0x3C` = 60 observed; plain-int family like strike times                                                                                                                                                                                                                                                                                                 |
| `9C3` holidays (BCD MM DD ×32)                                                                                  | VERIFIED                      | run2²: 3 × `[MM DD]` written (`02 03 04 19 05 08`), remainder `FF`                                                                                                                                                                                                                                                                                       |
| `A03` holidays-for-SL, `A04` APB mode, `A29/A2C` APB fields, `A38` APB days                                     | VERIFIED                      | writes observed; §11.3 APB block: **`A38–A3E` checked = `i+1` (`01..07`), unchecked `FF`** (corrects doc's `"7−day"` note)                                                                                                                                                                                                                               |
| Full APB block `0A04–0A40` (61 B)                                                                               | VERIFIED                      | §11.3 table (`FUN_004aa810` / `FUN_004afaf0` + DLGINIT 267): mode `FF`/`01`/`02`/`03`, IN/OUT relays `A05–A18`, counter cadence `A19`, reset BE16 `A29–A2A`, re-sync `A2B/A2C`, devices `A2D–A36`, schedule `A38–A40`                                                                                                                                    |
| `0A67` slot mystery                                                                                             | RESOLVED                      | §11.1.5: 255-AC area-code slots 19/20 (`f5 56` = 556 inserted, `f5 57` = 557 shifted)                                                                                                                                                                                                                                                                    |
| Encodings: on/off `00`=on/`FF`=off; digit flag `01`/`0A`; tone `01–09`, `FF`=off                                | VERIFIED                      | writers/strings (dial type `01`/`0A` digit-flag family); run2¹ tone rows (`FF` off sentinel)                                                                                                                                                                                                                                                             |
| Facility codes 0–255 range, BE16                                                                                | VERIFIED                      | report strings `"The valid facility code range is 0 - 255."`; tone labels `Momentary,Hold,Release,Hold 1 Hour`; relay report labels `Postal Switch,Rotary 9 Momentary,Entry Code From,Entry Code To`                                                                                                                                                     |

### 2a. Verification notes for §2 (all bytes now verified)

- `01D` outside-line digit — **VERIFIED** in both packers (`FUN_004aad40` at `DoorKing32.exe.c:118773–118780` and `FUN_004b0020` at `DoorKing32.exe.c:122218–122225`): empty string → `0xFF`, else `(char)_atol(s)` written to `param_1[0x99] + 0x1D`.
- Sample-file caveat: the `/tmp/dk-cache-*` fixtures are 1 KB synthetic
  files (all-`0x01`); everything above is code-derived + DKSAM-sample-derived,
  not fixture-derived.

### 2b. File-level geometry (verified; merged from the handoff digest)

| Mechanism                                                                            | Value                                                                                                                                                                                                                           | Evidence                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **10-AC `names.bin` geometry is TRANSPORT-keyed; 255-AC is ALWAYS `0xFA00`/`0xF80`** | 10-AC (`FUN_004ac9f0`): IP (`"DKS Data over IP"` / `"DKS VoIP Voice + Data"`) → `0xFA00` / dir `0xF80`, non-IP → `0xF680` / dir `0xC00`. 255-AC (`FUN_004b2af0`): **unconditionally `0xFA00` / dir `0xF80`** on every transport | `FUN_004ac9f0` lines 104–112 (`in_ECX[0xb1]`), 214–219 (`0x9a = 0xb5 + 0xf80` / `+ 0xc00`), again 318–321; `FUN_004b2af0` (`DoorKing32.exe.c:123452, 123552` — no `0xF680`/`0xC00` path). **Closes former OPEN item 2** — see §11.4                     |
| names.bin 32-byte FF tail                                                            | `F9E0–F9FF` (255-mode) / `F660–F67F` (10-mode) = FF-filled slack (one spare 20-B entry slot + 12 B)                                                                                                                             | max directory 3000 × 20 B ends `0xF9E0`/`0xF660`; whole buffer FF-filled (`FUN_004ac9f0:133` memset); no code refs `0xf9e0`/`0xea60`; `board-files.ts` reader consumes the first 20 B as a spare slot. Suggested doc line: declare the tail as FF slack |
| cards.bin capacity                                                                   | `0xB2 = 32000` = 8,000 × 4-B records (network-capability gate at line 114)                                                                                                                                                      | `FUN_004ac9f0:120`                                                                                                                                                                                                                                      |
| phone.bin capacity                                                                   | `0xB3 = 0x7580` (30,080) = 3,008 × 10-B records — 3,000 usable + 8 slack                                                                                                                                                        | `FUN_004ac9f0:128`; slack confirmed on DKSAM (3,008 on disk vs sysmem 3,000)                                                                                                                                                                            |
| `.MAP` changed-block files                                                           | `fileSize >> 7` bytes, one byte per 128-B block, `memset(...,1,…)`                                                                                                                                                              | `FUN_004ac9f0:110–127`; DKSAM: 500/250/235 B = length÷128 exactly                                                                                                                                                                                       |
| `rcv_out.bin` ring geometry (modem variant)                                          | `0x186A6` = 100,006 B: 10,000 × 10 B + 6-B trailer `[0x99, 0x99, 'U'\|0x99, BE24 nextWriteAddr]`, `< 0x0B86A0`                                                                                                                  | §11.3 (`FUN_00458eb0`, `FUN_00459040`, `FUN_0046be20`); real pulls are the flat incremental variant (§7)                                                                                                                                                |
| Mode-switch file-length delta                                                        | `0xF80 − 0xC00 = 0x380` (896 B)                                                                                                                                                                                                 | `FUN_004aad40:896` (10-AC header 3,072 B) vs `FUN_004b0020:899` (255-AC 3,968 B)                                                                                                                                                                        |
| Offsets calculator                                                                   | case 0 `n*0x400 + 0x10d80`; case 1 `n*0x400 − 32000 & 0x1ffff`; case 2 `<3 → n<<10`, `<0x3e → (min(n,0x3d)*8+7)*0x80`, else `(n+0x1b2)*0x80`; case 4 `(*(param+0x1d94)+0x280)*0x400 + *(param+0xa8c)*10`                        | `FUN_00456dd0` (`functions/0x456dd0.c`); setter `FUN_00456d30` writes `0x1d8c/0x1d90` from `0x1d98`. No series dependence                                                                                                                               |

## 3. phone.bin / cards.bin — verified claims

| Doc claim                                                                        | Status                                                                        | Evidence                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| phone.bin end `10D80 + mem×10`                                                   | VERIFIED                                                                      | `FUN_00456dd0`, `FUN_004aad40`                                                                                                                                                                                  |
| BCD with `F`-blank packing                                                       | VERIFIED                                                                      | staging builder (`FUN_004a9300` family)                                                                                                                                                                         |
| **phone.bin 255-AC leading-zeros encoding**                                      | VERIFIED                                                                      | §11.3: `FUN_004b1cc0` (`0x4b1fa6..0x4b2078`): `atol` → `%06lX` BE24; n = 1..6 leading `'0'`s → top nibble `0xA+(n−1)` (`A..F`); 7 zeros → `0xF00000`; empty → `0xFFFFFF`                                        |
| **phone.bin byte 8 = [level 0–4 in bits 4–0][elevator-ref 5–7, stored shown−1]** | VERIFIED                                                                      | §10 run2²: Elevator-2/level-16 resident reads `0x30` = 16 + ER 1; levels `0x1E` (30), `0x09` (9) also observed; DKSAM histogram `01`×116 + `FF`×2892 (sentinel on unused records)                               |
| **phone.bin byte 9 = plain floor 1–8, `FF` unset**                               | VERIFIED                                                                      | §10 run2² floors {1,3,4,5,6,7,8} observed (2 never seen — prose nit); SL-record floor _formula_ verified full range separately (§11.3)                                                                          |
| cards.bin Mass-Enable `[cardHi, cardLo, AB, secLevel]`, byte 2 literal `AB`      | VERIFIED                                                                      | builder writes staging `+8/+9` BE16 number, **`+10 = 0xAB` literal**, `+11` sec level (`0x4a9210`/`0x4aeed0`); run2¹ verified byte-for-byte on cards 9991–9999 (`[BE16, AB, 01]`, in place of dir-code records) |
| cards.bin sorted ascending, packed, `FF` runs; **minimum card `0000`**           | VERIFIED                                                                      | DKSAM (doc's "`0001`–`FF7D`" min should read `0000` — correction in §6)                                                                                                                                         |
| Directory-code records `[BE16 card, F-padding dir code]`                         | VERIFIED                                                                      | DKSAM format (synthetic): `0000f001` = card 0 → code 001; `04d2f123` = card 1234 → code 123                                                                                                                     |
| Sorted/packed record maintenance (`tidyBoard`)                                   | N/A — API-side policy (not a board-file byte format claim; binary-consistent) |                                                                                                                                                                                                                 |

## 4. rcv_out.bin — verified claims

`FUN_0053ebd0` (transaction display decoder) confirms:

| Doc claim                                                                                   | Status   | Evidence                                                                                                     |
| ------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| Hour byte: bit 5 = PM, bit 6 = Admit/Deny, low nibble BCD hour                              | VERIFIED | `(b & 0x20)` → AM/PM; `(b & 0x40)` → Admit/Deny; `(b & 0xf) + (b>>4 & 1)*10`                                 |
| Event types `00` Directory, `01` Entry Code, `02` Card, `04` Open Request                   | VERIFIED | switch on byte 4                                                                                             |
| Number bytes BCD with F-blanks (codes) / BE16 (cards)                                       | VERIFIED | nibble masks `(v & 0xf0) != 0xf0`, `(v & 0xf) != 0xf`                                                        |
| Card `FF80–FFFF` = reserved hardware-status range, **bounded to 128 slots at the consumer** | VERIFIED | `if (num - 0xff80U < 0x80)` in case 2                                                                        |
| Relay byte `12`=R0, `00`=R1, `01`=R2, `02–11`=Tracker 1–16, `FC–FF` combos                  | VERIFIED | switch: `0x12`→R0 col, `0`→R1, `1`→R2, `2–9`/`0xA–0x11`→Tracker columns, `0xFC/0xFD/0xFE/0xFF`→combo columns |
| Decoder reads bytes 0–7 only                                                                | VERIFIED | bytes 8–9 never referenced                                                                                   |
| Year inferred at read time, with −1 wrap                                                    | VERIFIED | `tm_year + 0x76c` logic                                                                                      |

**Status-string table (`.data:0x667e60`) — RESOLVED.** An interim pass concluded
the table had only 6 populated strings and that BITMAP.md's 35-row table was a
pool-order transcription artifact; that finding was caused by an incorrect
VA→file-offset dump and **is retracted**. Direct PE-section reads (`fo =
0x267e60`, 128 dwords) confirm **35 populated strings + 93 empty slots**
(exactly BITMAP.md's `FF80–FF82`, `FFA0–FFA3`, `FFE0–FFF8`, `FFFB–FFFD` rows);
the consumer is `FUN_0053ebd0` case `0x02` at `0x53f277..0x53f29f`:
`mov 0x667e60(,%edi,4)` with bounds `code − 0xFF80 < 0x80`, string into column
`+0x10`. Full details: §11.1.1; the re-verify script: §8.

**Complete event-type coverage:** the decoder handles `0,1,2,4–0x1e,0x20–0x25`;
types **`3` and `0x1f` fall to default (skip)**. The full 38-entry table
(`0x00..0x25`) with per-type texts and sub-switches is in §11.2 — this closes
the DKSAM "undecoded types" caveat (`0B`, `0C`, `16`, `17`, `18`, `1C` =
Hold Begin/End and RS232/Modem transfer events).

## 5. Items explicitly not covered by any pass

- "IM Server Modem returns a flat N × 10 buffer without the trailer" (the
  modem-variant ring of §2b was verified from the writers, not an IM-Server pull).
- The `Not on the gate` ACCOUNT.DAT table (offsets `312`, `449/44A`, `31F`,
  `127`, `12A`, `180E`, `197E`, `~1982`) — account-database side, out of
  scope for board-file verification.
- RESIDENT.DAT (header `CC FF 0B "VERSION 5.2"`, 13,061 B in DKSAM) — a
  DoorKing-desktop data file, **not** a Series-30 board file.
- DKS1812 / `data1812.BIN` (incl. its 500 × 13 `RCV_OUT.BIN` variant) —
  different product, different binary: see `docs/BITMAP-1812.md`.

## 6. Corrections carried into BITMAP.md

_(The corrections in §6 were applied to BITMAP.md on 2026-12-22.)_

1. **35-row hardware-status table** — no correction needed; it is binary-true
   (§11.1.1). The interim "shifted rows / 6-slot" claim is retracted.
2. `cards.bin` minimum card number: `0000` (observed), not `0001`.
3. `rcv_out.bin` type list: replace "…" with the full 38-type table (§11.2);
   the DKSAM-observed `0B/0C/16/17/18/1C` are Hold Begin/End + RS232/Modem
   transfer events.
4. phone.bin: footnote the 8-record file slack (3,008 on disk vs 3,000 in `sysmem`).
5. Strike times `004/005/011` are plain int seconds `0..99`, **not BCD**.
6. SL day-mask bit order is MSB-first `0x80`=Sun … `0x02`=Sat; APB scheduled
   days `A38–A3E` are `01..07` (i+1), `FF` unchecked (not "7−day").
7. SL base row: base `0x243`, formula `0x243 + (SL−2)·0x40 + (TZ−1)·0x10`
   (SL 00/01 have no records).
8. names.bin length row: in **10-AC mode** (`FUN_004ac9f0`), length and directory
   base are **transport-keyed** (§11.4) — IP → `0xFA00`/`0xF80`, non-IP →
   `0xF680`/`0xC00`; in **255-AC mode** (`FUN_004b2af0`), `names.bin` is **always**
   `0xFA00`/`0xF80` on every transport.
9. Display limits: System Message 48, System Instructions 52, 8-line display
   8 × 20 — no 27-char limit applies to `0x114`.

## 7. Real-sample verification (`research/DKSAM/`, 2026-12-05) — residual caveats closed

A full dump from a live Series 30 gate (synthetic area codes 555/556/557/558
in the table): `names.bin` 64,000 B, `phone.bin` 30,080 B, `cards.bin`
32,000 B, `RCV_OUT.BIN` 76,890 B, plus `*.MAP`, `RESIDENT.DAT`, `BAK/` and
`cache/` copies. Verified against the doc:

**names.bin — all checked claims hold:**

- Master code `[1,2,3,4]` digit-per-byte (synthetic); strikes `01/01/01`; mult-system
  `0x0A` (digit flag off); dial type `0x0A` (tone); tones `9..2` (range
  01–09); talk time 60; download stamps = Unix LE
  (`2026-01-15 12:00:00` and `+7 s`, synthetic) — stamp2 ≈ stamp1 confirmed.
- Facility codes all `FFFF` (blank BE16), enable `FF`; dir-code digits `3`;
  postal/rotary bit-masks `02/02` (relay 1).
- **Hold-open row 1 = Saturday `11:00 AM`–`1:00 PM`** — decodes exactly as
  the doc's hour encoding: `0x91` = set + BCD 11, PM clear = AM;
  `0xA1` = set + PM + BCD 01; days `0x02` = Saturday bit (order settled in §11.1.4).
- Elevator hold times `0x3C`×8 (60 s); ER masks `01 02 04 08 10 20 40 80`
  (elevator n+1 → bit n); relay ranges: relay 1 = `0000`/`9999` BCD full
  range with **mirror `013–014` = `9999` = relay-1 To** — mirror verified.
- **System memory formula exact on both ends:** `0xF9E0` = `F80 + 3000×20`,
  `0x182B0` = `10D80 + 3000×10`.
- Middle pointer `0x13A4` = `F80 + 326×20` (slot 326) — counts from `F80`.
- Chips `0x01` = MemPLUS; display/system-message/instruction/8-line text
  fields all ASCII with space padding, exactly as laid out.
- Security-level area, holidays, APB block: **all `FF`** (unused on this
  gate) — consistent with blank-`FF` defaults.
- Area codes: 20 entries, BCD F-padded (synthetic: `f555` = 555, `f556` = 556…) —
  the F-padding nibble trick verified in production data.
- Directory: 116 contiguous entries then all-`FF`; name 15-char ASCII;
  flag `0x20` (shown); codes ASCII right-justified (" 000", " 607") with
  count-driven blanking. Slot pattern matches the doc.

**phone.bin (3,008 × 10 B):** record layout decodes exactly per doc —
e.g. (synthetic) `f0 06 | 00 | 54 b0 3e | 12 34 | 01 | ff` = dir code 006 (BCD
F-padded), area index 0 (= 555), 24-bit BE number 5550142 (`555-0142`), entry code 1234,
byte 8 = `0x01` (level 1, no ER) with **`FF` sentinel on the 2,892 unused
records**, floor `FF`. Byte-8 histogram: `01`×116 + `FF`×2892. The
3,008-vs-3,000 slack is now a documented correction (§6.4).

**cards.bin (8,000 × 4 B):** sorted ascending ✔, packed, trailing all-`FF`
runs. Directory-code records decode as `[BE16 card, F-padding dir code]`.
**Card number `0000` observed** → §6.2 correction. No `AB` Mass-Enable
records on this gate — verified later in run2¹ (§9).

**RCV_OUT.BIN (7,689 × 10 B):** **the real-world file is the incremental
variant** — flat 10-byte records, **no `99 99` magic and no 6-byte trailer**
(the 10,000+trailer geometry of §2b was not produced by this gate). Records
decode as `[BCD month, BCD day, hour byte, BCD minute, type, u16 BE card /
4-digit BCD code (bytes 5–6), relay byte (byte 7), FF, FF]` — e.g. (synthetic)
`01 15 e2 30 02 04 d2 00 ff ff` = Jan 15, 2:30 PM, type `02` (card), card
**`01234`** (`0x04D2`, synthetic `"Resident A"`), relay `0x00`
(Relay 1). Verified in `FUN_0053ebd0` (`DoorKing32.exe` VA `0x53f258..0x53f263`:
`mov 0x5(%edi),%dh; mov 0x6(%edi),%dl` → `"%05u"`, `switch(rec[7])`). Type
histogram: `00`×596, `01`×3250, `02`×3683, plus `0B`×33, `0C`×33, `16`×6,
`17`×43, `18`×44, `1C`×1 — all now identified in §11.2 (Hold Begin/End;
RS232 download/upload/unsuccesful). Relay bytes observed (`rec[7]`): `00` =
Relay 1, `01` = Relay 2, `02`–`11` = Tracker 1–16, `12` = Relay 0.

**.MAP files:** `NAMES.MAP` 500 B, `CARDS.MAP` 250 B, `PHONE.MAP` 235 B —
all exactly `filesize ÷ 128` (§2b).

## 8. Re-verify toolbox

Walk the status-table pointers programmatically (settles any slot-alignment
question — do NOT eyeball hex dumps):

```bash
python3 - <<'EOF'
import os, struct
data = open(os.path.expanduser('~/research/DoorKing32.exe'),'rb').read()
def cstr(va):
    off = va-0x400000; return data[off:data.index(b'\0',off)].decode('latin1')
base = 0x667e60                                   # .data table base
raw  = data[base-0x400000:base-0x400000+128*4]    # 128 slots exactly
for i in range(128):
    p = struct.unpack_from('<I', raw, i*4)[0]
    if 0x62b200 <= p < 0x62b700 and cstr(p):
        print(f"{0xFF80+i:04X}  0x{p:06x}  {cstr(p)!r}")
EOF
```

Expected: exactly 35 non-empty rows matching BITMAP.md string-for-string;
table ends at `0x668060` (slot 128 is followed by small ints + MSVC RTTI
`.?AVCTransactionView@@`). Consumer xref (the only one):
`grep -n "667e60" export/functions/0x53ebd0.c` → `MOV EAX, [EDI*4 + 0x667e60]`
at VA `0x53f28d`, case `0x02`, bounds `lVar10 - 0xff80U < 0x80`. Empty slots
point at NUL terminators inside the string pool (linker empty-string sharing,
e.g. slots `FF86–FF9F` step `0x62b272..0x62b28b` +1 each) — not misalignment.

Other quick checks:

- `grep -n "MEMORY SIZE ERROR\|Anti Pass Back" export/DoorKing32-strings.txt`
  (receive checker `0x45b490` emits these; BITMAP.md quotes them verbatim).
- Mass-Enable literal: `0x4a9210.c` line 54 — staging byte 10 = `0xAB`.
- Geometry forks: `grep -n "0xf680\|0xfa00\|0xf80\|0xc00" export/functions/0x4ac9f0.c`.

## 9. run2¹ sample (Dec 5, before run2²) — Mass-Enable, relay entry-code ranges, tones

User actions: set **UI Relay 2 entry-code range = 9001–9999**, ran **Mass-Enable**
on cards 9991–9999, edited a directory entry (code 927 → 409). Diff vs the
base sample (189 B in names.bin, 17 B in phone.bin, 737 B in cards.bin):

- **cards.bin Mass-Enable format verified:** 9 records read
  `[BE16 card, AB, 01]` (cards `0x2707`–`0x270F` = 9991–9999, byte 3 =
  security level 1), written **in place of** the dir-code records that
  previously occupied those slots (e.g. record 32 was (synthetic) `[04D2 F123]`
  = card 1234/dir 123, now `[2707 AB 01]`). Confirmed byte-for-byte (§3).
- **Relay entry-code ranges verified — full table layout:** blocks of 4 at
  `0AC + relay*4`: `[From BE16 BCD][To BE16 BCD]`. Relay 0 = `FF FF FF FF`
  (unset, both samples); **Relay 1 = `0000/9999` → auto-clamped to
  `0000/9000`**; **Relay 2 = `FF FF FF FF` → `9001/9999`** (`0B4–0B7` =
  `90 01 99 99`). DoorKing enforces non-overlap by clamping the previous
  relay's To. The `013–014` write-mirror followed the new Relay 1 To
  (`9999`→`9000`) — mirror mechanics re-verified.
- **Relay tone rows verified by diff:** `007–00A` (Relay 1) and
  `00B–00E` (Relay 2) are [Momentary, Hold, Release, Hold 1 Hr] tone
  digits — old sample had real digits (`09 08 07 06` / `05 04 03 02`),
  run2 has them cleared to `FF` (off) except Momentary (`09` / `01`) —
  `FF` = off sentinel confirmed. (The pull cleared the hold/release
  tones; treat that as a settings reset by the desktop, not a bit-map
  change.)
- The directory-entry edit (927→409) shows up as expected in the name/code
  fields, phone.bin (17-B diff) and the sorted area-code text at `0x158C`.

## 10. run2² sample (Dec 5 16:36, Batch A+D flips) — SL records, day masks, holidays, APB, floors

User actions: levels 8/9/16/30 (+1 default) on individual residents, floors
spread across residents, **Elevator 2 + Floor 3** on one code, APB on,
3 holidays, Holiday-For-SL (TZ4) on, SL 02 scheduled in TZ 1 M–F 1–2 AM,
hold-open row 2 (weekdays). run2¹ state overwritten; base = `DKSAM/` root.
Diff: names.bin 220 B, phone.bin 17 records, cards.bin 4 B (AB records from
run2¹ no longer present — Mass-Enable undone on the board).

**VERIFIED this pass** (mask/bit-order claims finalized in §11.1):

- **16-B Security-Level record layout** (`0x243`):
  `[beginHour\|0x80, beginMin BCD, endHour\|0x80, endMin BCD, dayMask, 00,
relayMask (byte 6), 00, floorMask bytes 15→8]` — record `81 00 82 00 7c 00…`
  = 01:00–02:00 M–F, exactly the SL 02 schedule entered. Hour = BCD with
  bit 7 set; minute = BCD.
- **Day-mask layout:** SL 02's `0x7C` = M–F. §11.1.4 settles the bit order as
  **MSB-first `0x80`=Sun … `0x02`=Sat** (`0x7C` = `0x40|0x20|0x10|0x08|0x04`
  = Mon–Fri); the DKSAM Saturday hold-open mask `0x02` agrees. (§10's
  original LSB-first reading is corrected.)
- **phone.bin byte 8** = [level 4–0][ER 5–7 stored shown−1]: `0x30` = level 16
  - stored ER 1 (shown elevator 2); level 30 = `0x1E`, level 9 = `0x09`.
- **phone.bin byte 9** = plain floor 1–8, `FF` = unset: floors {1,3,4,5,6,7,8}
  observed on eight residents (3 twice, 2 never observed — "1–8 spread" was
  stronger than the data; formula itself verified full-range in §11.3).
- **Holiday table `0x9C3`:** 3 × `[MM DD]` BCD pairs (`02 03 04 19 05 08`),
  remainder `FF`.
- **Inverted on/off encoding `00` = on:** `0xA03` (Holiday-For-SL) and
  `0xA0F` flipped `FF`→`00` on enable; `0xA04` = `01` (APB mode).
- **`0x0A67` insertion** — resolved in §11.1.5 (255-AC area-code slots 19/20).
- Directory edit 927→409 reflected in names.bin text fields, phone.bin
  (old record deleted → all-FF, entry renumbered), cards.bin 4-B dir-code
  update. `.MAP` files again = filesize÷128.

**VERIFIED — floor formula (run2³, Dec 5 16:40):** after enabling Floors 1–8
on SL 2, the SL 2 record's **byte 15 went `00` → `FF`** — exactly
`byte[15 − ((floor−1) ÷ 8)] |= bit((floor−1) mod 8)` for floors 1–8. Floors ≥ 9
(bytes 14, 13…) were later confirmed by run2⁴'s floor-64 data point + §11.3
(full formula range).

**VERIFIED — relay-0 elevator mask:** enabling **Elevator 3 on Relay 0**
wrote **`0x0F7` = `0x04`** = bit (elevator − 1) = bit 2.

**VERIFIED — SL relay mask (run2⁴):** enabling **Relays 3 and 8 on SL 02**
wrote record byte 6 = **`0x21`** = bits 0 and 5 (relay r → `bit (r+5)`).
Refined in §11.1.3 into the full 3-byte `record[5..7]` bitfield.

**VERIFIED — floor formula upper range (run2⁴):** **Floor 64 on SL 02** wrote
record byte 8 = **`0x80`** — `byte[15 − ((64−1) ÷ 8)] = byte[8]`,
`bit((64−1) mod 8) = bit 7`. Combined with run2³'s byte-15 point, the formula
is verified across its entire byte range (15 through 8).

**VERIFIED — strike times, and an encoding correction (run2⁴):** Relay 0
strike/hold time flips wrote **`0x004` = `0x14` (20)** and **`0x011` =
`0x0A` (10)** — plain integer seconds, **not BCD**. (`0x010` = `0x3C` = 60
nearby, unchanged — same integer family.)

### §10 independent audit (re-derived from raw bytes, same session)

Every §10 claim re-verified against `run2/*.bin` directly. Confirmed: SL2
record `81 00 82 00 7c 00 21 00 80 00 00 00 00 00 00 ff` (1–2 AM M–F,
relays 3+8, floor 64); `0x230..0x242` = `ff 00×18` (later correctly
identified as Relay→Elevator masks, §11.1.2); holidays `02 03 04 19 05 08`;
`A03`/`A0F` = `00`, `A04` = `01`; strike `0x004`=`14`(20 s)/`0x011`=`0a`(10 s)
plain int; elevator `0x0F7`=`04`; phone byte-8 pack (`0x30` = level 16 + ER 1,
`0x1E` = level 30, `09` = level 9) and byte-9 floors.

Three nits (still accurate):

1. §10's original SL layout row "`[…, dayMask, 00×11]`" predated the floor
   runs; the final layout is the one in §2's table.
2. Floor-spread prose: observed floors {1,3,4,5,6,7,8}, 2 never observed.
3. cards.bin run2¹ AB records are gone in run2² (Mass-Enable undone); the 4-B
   residual diff is the entry renumber (927→409 + code 055→027 at record 214).

_(Removed as stale in this merge: §10's interim "SL base `0x233`" indexing
resolution — superseded by §11.1.2 — and its "still untested" list, all closed
in §11.)_

## 11. Full static-binary & `TRANS004.TRA` closure pass (2026-12-06)

Every remaining Series-30 open item from §2a, §4, §5, §7, and §10 was resolved directly from `DoorKing32.exe` (Ghidra 12.2 decompiles + `objdump` disassembly + PE `.rsrc`/`DLGINIT`/`.data` extraction) and cross-verified against `DKSAM/names.bin`, `DKSAM/run2/names.bin`, `DKSAM/RCV_OUT.BIN`, and `DKSAM/TRANS004.TRA`.

### 11.1 Critical corrections to earlier §4 / §6 / §10 claims

1. **`.data:0x667e60` hardware-status table — 35 rows RESTORED as VERIFIED (retracts §4/§6):**
   - Disassembly at `0x53f277..0x53f29f` (`FUN_0053ebd0`, case `0x02`): `lea -0xff80(%eax), %edi` → `cmp $0x7f, %edi` → `ja 0x53f2a9` → clears `+0x08` (Event) and `+0x0C` (Number), then `mov 0x667e60(,%edi,4), %eax` → `CString::operator=(&rec[+0x10], eax)` (populates the Name/Description column).
   - Direct PE-section VA→file-offset read of `.data:0x667e60` (`fo = 0x267e60`, 128 dwords) resolves **35 populated strings + 93 empty slots**:
     - `0xFF80` `Gate Close Edge Activated`, `0xFF81` `Gate Shut Down`, `0xFF82` `Gate Reset Pushed`
     - `0xFFA0` `Gate Shut Down` (`0x62b28c`), `0xFFA1` `Gate Reset Pushed`, `0xFFA2` `Gate Beam on 5 Minutes`, `0xFFA3` `Gate Max Run Timer Expired`
     - `0xFFE0` `Gate Operated 100 Times`, `0xFFE1` `Gate Forced`, `0xFFE2` `Gate Obstruction`, `0xFFE3` `Gate Power On`, `0xFFE4` `Gate Key 1 on 5 Minutes`, `0xFFE5` `Gate Key 2 on 5 Minutes`, `0xFFE6` `Gate Reverse on 5 Minutes`, `0xFFE7` `Gate 14ft on 5 Minutes`, `0xFFE8` `Gate Input on 5 Minutes Released`, `0xFFE9` `Gate Stop on 5 Minutes`, `0xFFEA` `Gate Reverse Loop on 5 Minutes`, `0xFFEB` `Gate Exit Loop on 5 Minutes`, `0xFFEC` `1601 Up on 5 Minutes`, `0xFFED` `1601 Down on 5 Minutes`, `0xFFEE` `1601 Up Loop on 5 Minutes`, `0xFFEF` `1601 Down Loop on 5 Minutes`, `0xFFF0` `1601 Power On`, `0xFFF1` `1601 Input on 5 Minutes Released`, `0xFFF2` `Pedestrian Gate Stuck Open`, `0xFFF3` `Pedestrian Gate Closed`, `0xFFF4` `1601 Obstruction`, `0xFFF5` `Gate Open on 5 Minutes`, `0xFFF6` `Gate Close on 5 Minutes`, `0xFFF7` `Gate 1 Power Off`, `0xFFF8` `1601 Power Off`, `0xFFFB` `Gate Open Beam on 5 Minutes`, `0xFFFC` `Gate Close Beam on 5 Minutes`, `0xFFFD` `Gate Open Edge Activated`.
   - `BITMAP.md`'s 35-row table was right all along; prior §4/§6 had a VA-offset read bug.

2. **Security-Level base IS `0x243` (SL 02 TZ1), NOT `0x233` (corrects §10):**
   - `FUN_004aad40:764–771` writes `0x0F7` = Relay 0 → Elevator mask and **`0x231..0x242` (18 bytes) = Relays 1..18 → Elevator masks** (`0x230` = `0xFF` unused). In `DKSAM/names.bin` and `run2/names.bin`, `0x230..0x242` reads `ff 00×18` — §10 saw `0x233..0x242` = `00×16` and misidentified it as "SL 1".
   - `FUN_004aac60` (10-AC) and `FUN_004aff40` (255-AC) both write **29 Security Levels (`SL 02..30`) × 4 Time Zones × 16 B = 1,856 B** starting at **`0x243`**: `offset(SL, TZ) = 0x243 + (SL - 2) * 0x40 + (TZ - 1) * 0x10` (`0x243..0x982`). SL 00 (Always Disabled) and SL 01 (Always Enabled) have no records.

3. **SL relay mask is a 3-BYTE BE bitfield across `record[5..7]`, NOT 1-byte mod-8 (corrects §10):**
   - Disassembly of Dialog 233 (`0x526fbe..0x527006` read, `0x5293be..0x529587` write) for relays `r = 0..18` (`grid[2]` headers `'0'..'18'`):
     - `bitIdx = r + 5` (range `5..23`)
     - **`record[7 - ((r + 5) >> 3)] |= 1 << ((r + 5) & 7)`**
     - `record[7]` bits 5–7 = Relays `0, 1, 2` (`0x20, 0x40, 0x80`); `record[6]` bits 0–7 = Relays `3..10`; `record[5]` bits 0–7 = Relays `11..18`.
   - Run2⁴ only toggled Relays 3 & 8 (both in `record[6]`, `0x01 | 0x20 = 0x21`), masking the 3-byte span.

4. **Day-of-week bitmask order is MSB-first `Sun..Sat` (`0x80..0x02`) (corrects §10):**
   - `FUN_004aa590:46–72` (Hold Open) and `0x526e70..0x526fb8` (SL Dialog 233; `DLGINIT` headers `S M T W T F S`) both map:
     - **`0x80` = Sun (bit 7), `0x40` = Mon (bit 6), `0x20` = Tue (bit 5), `0x10` = Wed (bit 4), `0x08` = Thu (bit 3), `0x04` = Fri (bit 2), `0x02` = Sat (bit 1)**, `0x01` = unused (`0`).
   - This immediately resolves **`names.bin 0x074–0x078 = 90 00 91 00 78`** (Hold Open Slot 1 / Row 2 at `0x06F + 5`): **`10:00 AM – 11:00 AM, Mon–Thu`** (`0x90 = 0x80|BCD(10)`, `0x91 = 0x80|BCD(11)`, `0x78 = 0x40|0x20|0x10|0x08`).

5. **`names.bin 0x0A67` (`f5 56 f5 57`, synthetic) RESOLVED — 255-Area-Code table slots 19 & 20:**
   - In 255-AC mode, `0x0A41..0x0C3E` holds 255 × 2-byte BCD F-padded area codes. Base `names.bin` had 20 area codes ending with slot 19 (`0x0A67`) = `f5 57` (`557`). Adding area code `556` in run2 inserted `f5 56` at slot 19 (`0x0A67`) and shifted `f5 57` to slot 20 (`0x0A69`).

### 11.2 Complete `RCV_OUT.BIN` event-type table (`0x00..0x25`) — CLOSED

Decoded from `FUN_0053ebd0` jump table `0x53f928` (38 entries) + sub-tables `0x53f9c0` (APB Re-Sync) & `0x53f9d4` (APB Counter), and cross-confirmed 1:1 on live records in `DKSAM/RCV_OUT.BIN` ↔ `DKSAM/TRANS004.TRA`:

| Type            | Event / Column text                             | Notes / Sub-types                                                                                                                                                                 |
| --------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x00`          | `Directory`                                     | 4-digit BCD dir code (`F`-blank)                                                                                                                                                  |
| `0x01`          | `Entry Code`                                    | 4-digit BCD entry code                                                                                                                                                            |
| `0x02`          | Card / Transmitter / Hardware Status            | `0000..FF7D` card (`%05u`); `FF80..FFFF` → `.data:0x667e60[code - 0xFF80]`                                                                                                        |
| `0x03`          | _(unused / skip)_                               | jumps to `0x53f8b4`                                                                                                                                                               |
| `0x04`          | `Open Request`                                  |                                                                                                                                                                                   |
| `0x05`          | `System` — `H/U`                                | Hang up                                                                                                                                                                           |
| `0x06`          | `System` — `Admit`                              |                                                                                                                                                                                   |
| `0x07`          | `System` — `Hold`                               |                                                                                                                                                                                   |
| `0x08`          | `System` — `Rels`                               |                                                                                                                                                                                   |
| `0x09`          | `System` — `1 Hour`                             |                                                                                                                                                                                   |
| `0x0A`          | `System` — `Hr Rel`                             |                                                                                                                                                                                   |
| `0x0B`          | `Hold Begin` (`Hold`)                           | Confirmed in `TRANS004.TRA` (e.g. `10/19 5:17PM`, `11/12 11:27PM`)                                                                                                                |
| `0x0C`          | `Hold End` (`Rels`)                             | Confirmed in `TRANS004.TRA` (e.g. `10/19 5:17PM`, `11/12 11:32PM`)                                                                                                                |
| `0x0D`          | `Modem-to-Modem` — `Download Data`              |                                                                                                                                                                                   |
| `0x0E`          | `Modem-to-Modem` — `Upload Data`                |                                                                                                                                                                                   |
| `0x0F`          | `Modem-to-Modem` — `Upload Transaction`         |                                                                                                                                                                                   |
| `0x10`          | `Modem-to-Modem` — `Unsuccessful`               |                                                                                                                                                                                   |
| `0x11`          | `Modem-to-Modem` — `Download Changes Only Data` |                                                                                                                                                                                   |
| `0x12`          | `Modem-to-Modem` — `Download Data Failed`       |                                                                                                                                                                                   |
| `0x13`          | `Modem-to-Modem` — `Upload Data Failed`         |                                                                                                                                                                                   |
| `0x14`          | `Modem-to-Modem` — `Upload Transactions Failed` |                                                                                                                                                                                   |
| `0x15`          | `Modem-to-Modem` — `Download Chgs Only Failed`  |                                                                                                                                                                                   |
| `0x16`          | `RS232` — `Download Data`                       | Confirmed in `TRANS004.TRA` (`10/20 5:53PM`, `11/05 5:41PM`, `11/16 3:50AM`, `12/01 6:22PM`)                                                                                      |
| `0x17`          | `RS232` — `Upload Data`                         | Confirmed in `TRANS004.TRA` (`10/15 8:41PM`, `8:58PM`, `10:13PM`)                                                                                                                 |
| `0x18`          | `RS232` — `Upload Trans`                        | Confirmed in `TRANS004.TRA` (`10/15 7:39PM`, `10:18PM`, `10/19 11:01AM`)                                                                                                          |
| `0x19`          | `RS232` — `Download Data - Failed`              |                                                                                                                                                                                   |
| `0x1A`          | `RS232` — `Upload Data - Failed`                |                                                                                                                                                                                   |
| `0x1B`          | `RS232` — `Upload Trans - Failed`               |                                                                                                                                                                                   |
| `0x1C`          | `RS232` — `Unsuccessful`                        | Confirmed in `TRANS004.TRA` (`11/20 9:04PM`)                                                                                                                                      |
| `0x1D`          | `RS232` — `Database is Up To Date`              |                                                                                                                                                                                   |
| `0x1E`          | `Modem` — `Database is Up To Date`              |                                                                                                                                                                                   |
| `0x1F`          | _(unused / skip)_                               | jumps to `0x53f8b4`                                                                                                                                                               |
| `0x20`          | `APB Re-Sync`                                   | Sub-switch `0x53f9c0`: `0`=Re-Sync All Manually, `1`=Re-Sync All By Download, `2`=Re-Sync One Manually (`%05u`), `3`=Re-Sync List By Download (`%05u`), `4`=Scheduled Re-Sync All |
| `0x21`          | `APB Counter`                                   | Sub-switch `0x53f9d4`: `0`=Set Facility Counter Manually, `1`=Set Facility Counter By Download, `2`=Users In Facility, `3`=Dec Facility Counter Past Zero                         |
| `0x22` / `0x23` | `APB Okay` (`IN` / `OUT`)                       | `0x22`=`IN`, `0x23`=`OUT`; device `%05u`                                                                                                                                          |
| `0x24` / `0x25` | `APB Violation` (`IN` / `OUT`)                  | `0x24`=`IN`, `0x25`=`OUT`; device `%05u`                                                                                                                                          |

### 11.3 Remaining §2a / §5 / `HANDOFF` items — all binary-verified

| Item                                                                                     | Status                    | Evidence (`DoorKing32.exe`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **SL floor mask (`record[8..15]`, floors 1–64)**                                         | **VERIFIED (full range)** | `0x527251..0x527285`: `record[15 - ((f-1) >> 3)] \|= 1 << ((f-1) & 7)` (closes middle bytes `14..9`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Elevator Reference `0x097–0x09E` & `0x0C6–0x0CD` + Relay/Elev `0x0F7`, `0x231–0x242`** | **VERIFIED**              | `FUN_004aad40:750–771`, `FUN_0047abc0` (`CDlgElevatorRef`), `FUN_0048a560`: `0x097–0x09E` = 8 × uint8 total seconds (`0..255`, shown `%0d:%02d`); `0x0C6–0x0CD` = 8 × ER elevator bitmask (`bit (elev-1)`); `0x0F7` = Relay 0 & `0x231–0x242` = Relays 1–18 elevator bitmasks (`bit (elev-1)`)                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Full APB block `0x0A04–0x0A40` (61 B)**                                                | **VERIFIED**              | `FUN_004aa810` / `FUN_004afaf0` + `DLGINIT 267`: `0xA04` mode (`FF`=Off, `01`=Passive, `02`=Active, `03`=Trap); `0xA05–A0E` 10 B IN relays (`0..18`, unused `FF`); `0xA0F–A18` 10 B OUT relays; `0xA19` Record Facility Counter Every (`FF`=Off, `01`=15 Mins, `02`=30 Mins, `03`=Hour); `0xA1A–A28` `FF` pad; `0xA29–A2A` Reset Counter To (BE16 / `FFFF`); `0xA2B` Re-Sync All (`00`/`FF`); `0xA2C` Enable Re-Sync List (`00`/`FF`); `0xA2D–A36` 5 × BE16 device numbers; `0xA37` Enable Scheduled Re-Sync (`00`/`FF`); **`0xA38–A3E` 7 B `Sun..Sat` (`i=0..6`): checked = `i+1` (`01..07`), unchecked = `FF`** (corrects doc's `"7−day"` note); `0xA3F–A40` `[hour, min]` (`FF FF` if `"00:00 AM"`) |
| **`phone.bin` 255-AC leading-zeros encoding**                                            | **VERIFIED**              | `FUN_004b1cc0` (`0x4b1fa6..0x4b2078`): `atol(phone)` formatted `%06lX` (BE24); if `n = 1..6` leading `'0'`s, top nibble replaced with `0xA + (n - 1)` (`A..F`); 7 zeros → `0xF00000`; empty → `0xFFFFFF`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **`rcv_out.bin` ring-buffer geometry (`0x186A6` = 100,006 B)**                           | **VERIFIED**              | `FUN_00458eb0`, `FUN_00459040`, `FUN_0046be20`: 10,000 × 10 B + 6-B trailer `[0x99, 0x99, 'U'(0x55)\|0x99, BE24 nextWriteAddr]`, validated `< 0x0B86A0` (`0x0A0000 + 100,000`), `slot = (addr - 0x0A0000) / 10`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Mode-switch `0x380` file-length delta**                                                | **VERIFIED**              | `FUN_004aad40:896` (`0xA41 + 0x1BF = 0xC00`, 10-AC header = 3,072 B) vs `FUN_004b0020:899` (`0xC3F + 0x341 = 0xF80`, 255-AC header = 3,968 B); exact delta = `0xF80 - 0xC00 = 0x380` (896 B)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **`.MAP` changed-block files (`offset >> 7`)**                                           | **VERIFIED**              | `FUN_004ac9f0:110–127` allocates `fileSize >> 7` bytes for `NAMES.MAP`/`PHONE.MAP`/`CARDS.MAP`, `memset(..., 1, fileSize >> 7)` (1 B per 128-B block)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Download stamp check (`0x015–0x01C`, "another PC downloaded")**                        | **VERIFIED**              | `FUN_0045afc0:88–178` compares board's `names.bin[0x15..0x18]` and `[0x19..0x1C]` against PC's stored stamps (`doc+0x8B4`, `doc+0x8C8`); mismatch logs two-line `"Changed to Send All Data because another"` / `"PC has downloaded to this System."` and upgrades to Send All                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Display text limits (`0x114`, `0x145`, `0x190..0x22F`)**                               | **VERIFIED**              | `FUN_004840c0` (`EM_SETLIMITTEXT=0xC5`) + `FUN_004aad40:781–808`: System Message `0x114–0x143` = **48 chars (`0x30`)**, System Instructions `0x145–0x178` = **52 chars (`0x34`)**, 8-line display `0x190–0x22F` = **8 × 20 chars (`0x14`)**, ASCII space-padded (`0x20`). No 27-char limit applies to `0x114`                                                                                                                                                                                                                                                                                                                                                                                          |
| **Strike time upper range (`0x004`/`0x005`/`0x011`)**                                    | **VERIFIED**              | `FUN_0048a090:29–33` (`CDlgRelay::OnInitDialog`) sets `EM_SETLIMITTEXT = 2` (`00..99` plain int seconds, `0x00..0x63`; `0x00` when Additional Relays ticked)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **1812 literals (`0x4C80`, `0xF423F`/`0x3D08FF`, `102`-loop)**                           | **CLOSED (1812 scope)**   | Already accounted for in `BITMAP-1812.md`; not Series-30 constants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### 11.4 Addendum (2026-12-06, from the 4E work): 10-AC `names.bin` geometry is TRANSPORT-keyed (255-AC is always `0xFA00`/`0xF80`) — closes former "OPEN item 2"

The handoff digest flagged "length chosen by TRANSPORT, not area-code mode" as
an open discrepancy needing a controlled 10-AC-over-IP pull. The binary answer
makes the pull unnecessary:

- Pack-orchestrator dispatcher **`FUN_00455ac0`** (`DoorKing32.exe.c` line 63183) routes by board type char: `0x1E` (Series 30) with System-Info mode
  `"255 Area Codes"` → 255-packer `FUN_004b2af0`; `0x1E` otherwise **or `0x2A`
  (`'*'` = 4E)** → 10-packer `FUN_004ac9f0`. The 255 check sits _inside_ the
  Series-30 branch, so a **4E can never enter 255 mode** (matches app
  behavior: 4E supports 10 area codes only).
- Only the 10-AC packer (`FUN_004ac9f0`) keys **names.bin length and
  directory base off the transport string** (§2b): IP → `0xFA00`/`0xF80`,
  non-IP → `0xF680`/`0xC00`. The 255-AC packer (`FUN_004b2af0`) ALWAYS
  writes `0xFA00`/`0xF80` regardless of transport (`DoorKing32.exe.c:123452, 123552`).
- 4E boards only support **Modem-to-Modem / IM Server Modem / RS232** (app
  behavior; per-board connection `CStringArray` at doc+`0x89c`/`0x8a0`, new
  accounts default `"IM Server Modem"`), none of which sets the IP flag —
  so a 4E **always** produces non-IP geometry.
- API consequence (`board-files.ts`): a Series-30 10-mode pull over IP yields
  255-style geometry, so `namesLayout()` disambiguates via `0x44..0x57` vs
  `0xA41..0xC3E` (plus optional `modeHint`). For a 4E the hazard cannot
  occur. Details + packer-twin tables: `docs/BITMAP-40E.MD`.

## Bottom line

- Every claim BITMAP.md makes — including `01D` outside-line digit (§2a) —
  is binary-confirmed; nothing contradicts the binary. The former exceptions
  are all resolved: the status table was a dump bug (§11.1.1), the
  length-attribution "open discrepancy" is 10-AC transport keying (§11.4),
  and the old §2a/§5 open lists are closed (§11.3).
- Only out-of-scope desktop DB items remain in §5 (`ACCOUNT.DAT`,
  `RESIDENT.DAT`, IM-Server flat buffer; DKS1812 → `BITMAP-1812.md`).
