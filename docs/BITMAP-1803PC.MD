# BITMAP-1803PC.MD — the 1998 "DoorKing for Windows" (1803PC-era) software teardown

**Scope.** Reverse-engineering notes for the 1803PC programming software:
`~/research/dk1803-ram/DOORKING.EXE` (936,656 B, **Win16 NE**, Nov 25 1998,
MFC/VBX — `SAXCOM16.DLL` serial VBX, `WIDGETS.DLL`/`WIDGEVB.VBX` UI).
Sample data files shipped beside it (`ACCOUNT.DAT`, `RESIDENT.DAT`,
`TRANS01.TRA`, `FILE0001-0005.DAT` installer payload).

**Method.** NE header/segment parse, `strings`, i8086 disassembly of the
geometry/protocol sites (`objdump -D -b binary -m i8086`), MFC `CArchive`
parsing of the sample files. Nothing executed. Labels: **VERIFIED** (read
from code/samples) vs **UNVERIFIED** (inference).

**Naming warning.** This app is the ancestor of Remote Account Manager. It
covers the boards 6.x **cannot** program. Its own series universe (see §2)
is: **"ENHANCED 40"**, **40 series rev D+**, **40 series rev C or lower**,
**series 50** — there is **no series 30** (the 1833/1835/etc. didn't exist
yet) and the string `1803` never appears in the binary; the 1803PC is just
the phone-system product this software programmed.

---

## 1. Board-file inventory (VERIFIED from code + strings)

Same triad-plus-map scheme as 6.x, one directory per account:

```
ACCT%02d\NAMES.BIN  PHONE.BIN  CARDS.BIN   + NAMES.MAP  PHONE.MAP  CARDS.MAP
\RCV_OUT.BIN        \TRANS%02d.TRA (TRANS00..99)   \REPORT.TRA   COMM.tmp/comm.log
\BAK\{NAMES,PHONE,CARDS}.{BIN,MAP}      (backup copies before send)
```

- Status strings: `Sending Changed Data: ` / `Sending All Data: ` /
  `Receiving Data: ` / `Receiving transactions: ` / `%d%% done` — the same
  changed/all send split and progress protocol 6.x still uses.
- Errors: `*FAILED TO WRITE/READ/OPEN/CLOSE {PHONE,CARDS,NAMES}.{BIN,MAP}*`,
  `Checksum error.`, `Checksum request timed out, retry.`,
  `*FIRST BLOCK RESPONSE TIMED OUT*`, `*TIME OUT ON SETTING THE EE ADDRESS*`,
  `Set EE address: 0x%x` — block/checksum transfer with direct EEPROM
  addressing (the `.MAP` block-flag concept already present).
- `Mismatch master code` / `*MISMATCH MASTER CODE*` — same master-code gate
  as 6.x.

## 2. Series universe and geometry fork (VERIFIED, code @ file off 0x8a200)

The send builder calls the series accessor (`call far 0x3bd3:0x91ac` @0x8a1fc
→ `AL` = series char of the account's board) and forks the **file sizes** on
`AL == 0x2a`:

### 2.1 The size fork (instruction-verified)

The ONLY real geometry fork in the binary (encoded `66 c7 06 <slot> <imm32>`
writes to DGROUP slots; every other constant cluster in the exe is
data-table noise — checked 0x6a212/0x6a2a0 and 0x6e05f/0x6e064/0x6e067,
all false positives):

```asm
0x8a1fc  call far 0x3bd3:0x91ac     ; get series char
0x8a201  cmp  al,0x2a               ; '*' = ENHANCED 40
0x8a203  jne  0x8a22d
0x8a208  mov  DWORD PTR ds:0x1704,0x7d00   ; CARDS = 32000
0x8a211  mov  DWORD PTR ds:0x1708,0xfa00   ; NAMES = 64000
0x8a21a  mov  DWORD PTR ds:0x170c,0x7580   ; PHONE = 30080
0x8a223  mov  DWORD PTR ds:0x1710,0x1380   ; PAD   =  4992 (0xFF gap padding — NOT 5000!)
0x8a22c  jmp  0x8a256
0x8a22d  mov  DWORD PTR ds:0x1704,0x9c80   ; CARDS = 40064  (40 rev C-)
0x8a236  mov  DWORD PTR ds:0x1708,0xfa00   ; NAMES = 64000
0x8a23f  mov  DWORD PTR ds:0x170c,0x6980   ; PHONE = 27008
0x8a248  mov  DWORD PTR ds:0x1710,0x0000   ; PAD   =     0
0x8a251  mov  eax,ds:0x1710 ...            ; total = PAD+P+N+C
0x8a26c  mov  ds:0x1714,eax         ; stream total = 131,072 (0x20000 = 128 KB) in BOTH branches!
```

| DGROUP slot          | meaning                                   | series `0x2a` = "ENHANCED 40" / `0x1e` = 30 | legacy `0x28` = plain "40"       |
| -------------------- | ----------------------------------------- | ------------------------------------------- | -------------------------------- |
| `ds:0x1704`          | CARDS.BIN                                 | `0x7D00` = **32,000**                       | `0x9C80` = **40,064**            |
| `ds:0x1708`          | NAMES.BIN                                 | `0xFA00` = **64,000**                       | `0xFA00` = **64,000**            |
| `ds:0x170c`          | PHONE.BIN                                 | `0x7580` = **30,080**                       | `0x6980` = **27,008**            |
| `ds:0x1710`          | `0xFF` EEPROM gap padding (not a file!)   | `0x1380` = **4,992** (`39×128`)             | `0`                              |
| `ds:0x1714` (32-bit) | stream total                              | **131,072 (`0x20000` = 128 KB)**            | **131,072 (`0x20000` = 128 KB)** |
| `ds:0x16fe/0x1700`   | 32-bit progress counter (bytes assembled) | —                                           | —                                |

**Reading:** the "Enhanced 40" of 1998 already uses the **exact card/name/
phone sizes that 6.x still writes today** (32000/64000/30080) — the 4E
board-file geometry has been frozen since ≤1998. The legacy 40/50 geometry
(cards **40064**, phone **27008**) is one 6.x never had. NAMES.BIN here is a
flat 64000 in both branches — the 63104 (10-AC trim) / transport-keyed split
of 6.x does not exist yet.

### 2.2 Upload stream: section order and the pump (VERIFIED)

Five+ pump functions (`enter 0x20,0` frames at 0x88e78, 0x891c1, 0x893de,
0x89562, 0x896f8) each stream ONE section from the scratch object into the
modem pages. Section identity = which size slot the function compares the
progress counter (`ds:0x16fe/0x1700`) against; the position pushed at each
section-end checkpoint = (Σ sizes of preceding sections) + progress — all
checkpoints cross-check to ONE unique order:

```
NAMES (0x1708) → 0x1380 FF PAD (0x1710, 4E/30 only) → PHONE (0x170c) → CARDS (0x1704)
```

| fn                | gate (progress vs slot) | section         | checkpoint position arg                                                                                                 |
| ----------------- | ----------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| F0 (ends 0x88e77) | 0x1708                  | NAMES           | — (first section, pos 0)                                                                                                |
| F1 @0x88e78       | (0x170c)                | PHONE           | 0x88fdd: `0x1710+0x1708+prog` = \|PAD\|+\|NAMES\|                                                                       |
| F2 @0x893de       | 0x1710 (0x89465)        | `0x1380` FF PAD | 0x894df: `0x1708+prog` = \|NAMES\|                                                                                      |
| F3 @0x89562       | 0x170c (0x895e3)        | PHONE           | 0x89677: `0x1710+0x1708+prog`                                                                                           |
| F4 @0x896f8       | 0x1704 (0x89750)        | CARDS           | 0x89804: `0x1710+0x170c+0x1708+prog`                                                                                    |
| F5 @0x891c1       | 0x1704 (0x89126)        | CARDS           | 0x8918e: `0x1710+0x170c+0x1708+prog`; also 0x89369 pushes (`0x16fe`,`0x1714`) = (progress,total) → `call 0x2bb8:0x30b6` |

(Two CARDS functions = two sub-stages of the cards phase.) Pump mechanics:
pages are far objects at `this+0x1340/0x1344/0x1348`; 0x400-byte pages moved
through scratch at `this+0x29c` / `this+0x69c` via virtual calls
`es:[vtbl+0x2c]` (get) and `es:[vtbl+0x30]` (put); per-account state byte at
`this+0xf2`, substate `+0xf6`, retry counter `+0x28e` (abort via
`call 0x2843:0x41b2` when ≥ 0x12 = 18), record collection at `this+0xd0`
(entry size word at collection item `+0x14`).

### 2.3 State machine (`this+0xf2`) observed in the pump

| state  | set at                                               | meaning                                                                                                                                                                                                                          |
| ------ | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x4b` | 0x88e17, 0x88e64                                     | stream init (NAMES/EXTRA phase)                                                                                                                                                                                                  |
| `0x4c` | 0x88f41                                              | NAMES page stage done                                                                                                                                                                                                            |
| `0x4d` | 0x8911a                                              | PHONE stage entry                                                                                                                                                                                                                |
| `0x43` | 0x892c2                                              | NAMES tail, 4E branch (`cmp al,0x2a` @0x8927d after `call 0x259a:0x91ac`)                                                                                                                                                        |
| `0x44` | 0x89334, 0x894d6                                     | tail-copy stage                                                                                                                                                                                                                  |
| `0x45` | 0x8966e                                              | PHONE tail stage                                                                                                                                                                                                                 |
| `0x4e` | 0x89885                                              | stream complete: sends `'X'` (push 0x58 @0x8983c → `call 0x305e:0xd4ce`), `call 0x2edd:0xce36`, stores 1 byte from `[ds:0x1432 seg]:0xb` at ring `[this+0x1c obj]+0x66c+si` (si from `call 0x2a8b:0x91de`), sets `this+0xf6 = 3` |
| `0x2a` | 0x88f06, 0x890bd, 0x893a0, 0x8951c, 0x896b9, 0x897ba | **ERROR state** in this code (error print via `…:0xe984`, then `…:0x7c40`) — NOT the 4E series char; same byte, different namespace                                                                                              |

### 2.4 Enhanced-40 file layout (structure VERIFIED; field offsets from the modern twin)

**names.bin — 64000 B.** Directory entries are **20 bytes** — verified
directly in the receive-side parser (five copy loops `cmp WORD 0x14`, stride
`0x14`, at 0x8f881–0x8f9b1: entries from a 20-byte-stride far array at
doc+0x1f2, src offsets `0x1a4, 0x1b8, 0x1cc, 0x1e0, 0x1f4` → CString array
doc+0x21e+8k (0x21e/0x226/0x22e/0x236/0x23e), each alloc `0x15` = 20 chars

- NUL). With length 64000 the only consistent fit is the modern
  **255-style geometry** our api already decodes (`board-files.ts`
  `NAMES_LAYOUTS[255]`):

| names.bin offset | content                                                 |
| ---------------- | ------------------------------------------------------- |
| `0x00–0x3F`      | header block                                            |
| `0x40`           | "digits in directory code"                              |
| `0xF8`           | middle-entry pointer, 3-byte MSB-first                  |
| `0xF80`          | directory start, 3000 × 20-byte entries → ends `0xF9E0` |
| `0xF9E0–0xF9FF`  | 32-byte FF tail                                         |

(entry = 15-byte space-padded name, flag byte, 4-byte dir-code field.)

**phone.bin — 30080 B** = 3008 × **10-byte records** (modern 10-AC encoding:
nibble-packed BCD digits). 3008 records vs 3000 directory slots — same +8
quirk as modern files.

**cards.bin — 32000 B** = 8000 × **4-byte records** (card number, 4E mode;
record size arithmetic-only).

**Gap padding (`0x1380` = 4,992 B — 4E & 30-Series only, between NAMES and PHONE in full 128 KB streams) — VERIFIED 100% PURE `0xFF` PADDING (no `EXTRA.BIN` file exists):**

- **RAM 5.6 TX (`1060:690c`)** & **DoorKing32 6.5b TX (`FUN_0046b020`, lines 78730–78780)**: if series is `'*'` (4E) or `0x1E` (30), fills a `0x400`-byte scratch buffer with `0xFF` and sends `4 × 0x400 + 1 × 0x380 = 0x1380` (4,992 bytes) of pure `0xFF` on the wire.
- **DoorKing32 6.5b RX (`FUN_0046b820`, lines 79103–79176)**: counts incoming bytes up to `DAT_0066b258` (`0x1380`) and **discards all 4,992 bytes** — never writes them to any file; overflow past `0x1380` starts `PHONE.BIN`.
- **DoorKing32 6.5b `TMP.BIN` / IP packer (`FUN_004ac9f0:119925` & `FUN_004b2af0:124138`)**: `malloc(0x1380)`, `memset(buf, 0xFF, 0x1380)`, writes it directly between `NAMES` (`0xFA00`) and `PHONE` (`0x7580`).
- **DoorKing32 6.5b IP pull reader (lines 238302 & 240907)**: `CFile::Read(f, names, 64000)` → **`CFile::Seek(f, 0x1380, SEEK_CUR)`** (skips & ignores it) → `CFile::Read(f, phone, 0x7580)`.
- **Why it exists:** Legacy 40 used `64000 + 27008 + 40064 = 131,072` (`0x20000` = 128 KB). When 4E/30 shrunk `CARDS` (`40064→32000`, `−8064 B`) and grew `PHONE` (`27008→30080`, `+3072 B`), it left an unused `4,992`-byte (`0x1380`) EEPROM hole at `0x0FA00–0x10D7F` (`PHONE` starts at `0x10D80`, matching `FUN_00456dd0` case 0 `n*0x400 + 0x10D80`). There is **zero** data in those bytes. _(Note: earlier draft §2.1 misconverted `0x1380` to decimal `5000` and coined the name "EXTRA"; there is no `EXTRA.BIN` anywhere in 1998 v4.2, RAM 5.6, or 6.5b.)_

**.MAP files** — one flag byte per 128-byte block: names.map 500 B,
phone.map 235 B, cards.map 250 B (4E sizes).

### 2.5 Legacy 40/50 branch — superseded by §8 (see §8.1–§8.2 for verified byte layouts)

_(Historical note from initial pass — fully solved in §8 via Ghidra NE decompilation of RAM 5.6: Plain 40 `PHONE.BIN` = `3,000 × 9 B + 8 = 27,008 B`, `CARDS.BIN` = `10,000 × 4 B + 64 = 40,064 B`, `NAMES.BIN` = `61,056 B` disk dir @ `0x0400` / `64,000 B` wire dir @ `0x0F80`; 50-Series = fixed-EPROM `8 KB / 8–32 KB / 24 KB`.)_

Capability walls from the UI strings:
series-40 needs a 2400-baud modem, no relay 0, single AAC, no time zones,
no Tracker relays.

Series-selector UI strings (VERIFIED, one per radio button):

- _"Choose this if the board in the field is a series 50 control board."_
- _"…40 series control board … revision C or lower, or … revision D and the
  security level jumper is off … regular time zone functions."_
- _"…40 series … revision D or higher … security level and elevator control
  features. The security level jumper needs to be on."_
- _"\"ENHANCED 40\" series control board"_

Capability walls enforced at send time (VERIFIED strings): series 40 accounts
**require a 2400-baud modem** (_"You must use a 2400 baud modem for series 40
accounts. The specified 1200 baud rate … will be ignored."_); relay 0 not
supported (_"Phone system does not support the relay 0 function."_); only one
Alternate Area Code on non-enhanced boards; no time zones on non-enhanced
boards; Tracker relays 3–18 not supported; _"Regular 40 series is compatible."_

## 3. Wire protocol (VERIFIED — full firmware table & serial framing in §8.3–§8.4)

- Init string: `ATX1&C1&D0S11=100`; dial: `ATDT%s;`, `ATDT#2;`, `ATDT*13`,
  `ATDT*13%s` (direct-connect/pseudo-carriers); expect `CONNECT`,
  `Carrier Detected`; `Handshake timed out`, `*BUSY*`,
  `*MODEM INITIALIZATION FAILED*`, `Send +++` to escape.
- Baud: `9600,N,8,1` (direct), 2400 forced for series-40 modems, 1200
  selectable in port config (ignored for series 40).
- Handshake: `PHONE SYSTEM VERSION NUMBER = %d` — the board reports its
  firmware version byte in the 12-byte board-info reply (`1098:000B`),
  validated by `FUN_1060_83f2` (RAM 5.6) and `FUN_0045c080` / `FUN_0046caa0` /
  `FUN_004c9ac0` (6.5b, which rejects `< 0x15` Plain 40) — see **§8.3** for
  the exact verified firmware byte table.
- `Your phone system doesn't support SEND CHANGES ONLY. All data will be
sent.` — changed-data send is negotiated, not guaranteed.
- `*REMOTE SYSTEM HAS NO TRANSACTION FEATURE*`, `*MemPLUS ENABLE ERROR*`,
  `*MEMORY SIZE ERROR*`, `***BAD MEMORY CHIP. CONTACT YOUR DEALER***` —
  same memory-chip model as today.

## 4. Desktop-side files (VERIFIED from samples; MFC `CArchive`)

All are MFC-serialized (`0B "VERSION x.y"` length-prefixed header, class-name
strings inline). **These are the app's own database, not board files.**

- `ACCOUNT.DAT` (6,532 B): header `0B "VERSION 4.2"`, then the app config —
  per-port blocks (`2400`+`COM2`+`ATX1&C1&D0S11=100`, `20`+`COM2`+`LPT1`),
  account entries (name `Example`, contact `Ed Manager`), defaults
  (`9999` master, `Relay 0/1/2` names, `01` codes, `____` blanks, `0000`/
  `9999` code ranges, digits `9..2`, the display-message defaults
  _"This Space is For Your User Programmable Message"_, _"Push A-Z To Find
  Name Or No. Enter Code Or Push Call"_, keypad-busy strings).
- `RESIDENT.DAT` (196 B): `0B "VERSION 4.2"`, class `C42ResidentRecord`
  (**42 = board schema 4.2**). Per record: name, contact phone, dir code,
  second string, relay/tone fields, `FF FF` blanks — e.g. `RESIDENT A`,
  `555-1234`, `100`, `1234`, `00412`, `01`, … `RESIDENT C` shows `1818` and
  `102`/`00004`. (`DKSAM/RESIDENT.DAT` from 6.x is the same scheme at
  `VERSION 5.2` / later class.)
- `TRANS01.TRA` (571 B): `0A "VERSION 42"`, class `CTranRecord` — the
  **board's transaction download** (Nov 1998 real data): `11/18/98`,
  `12:24PM`, code `65528`, `1601 Power Off`, `Relay 3`; `Gate 1 Power Off`;
  `Modem`/`Upload Transaction`. `VERSION 32`/`VERSION 41` = sibling schema
  stamps (32 = 30-series-era schema, 41 = 4.1). `REPORT.TRA` = print export.

## 5. Early Static Gaps — ALL CLOSED IN §8 (Historical Log)

_(All items originally listed here — legacy Plain-40 `CARDS.BIN` 40,064 B / `PHONE.BIN` 27,008 B / `NAMES.BIN` 61,056 B, 50-Series 3-file EPROM layout, the `0x1380` = 4,992 B `0xFF` gap pad [NOT "EXTRA 5000"], and the board firmware version table — were **100% resolved** by Ghidra 12.2 NE decompilation of RAM 5.6 in **§8** below. Subsections §5.1–§5.2 and §7 are preserved strictly as historical research notes.)_

## 5.1 Why the record packers are hard to reach (2026-12-06 addendum)

Follow-up RE session (objdump i8086 full-file dump, REA/Ghidra bound but
its raw-x86 provider cannot analyze 16-bit NE code — only 9 garbage
"procedures", so objdump did all the work):

- **Series char `0x28` = `(` exists** — a THIRD series (plain "40").
  Seen in the per-account feature-clear function at 0x8a700-0x8a834:
  `lcall 0x3f7c:0x91ac; cmp $0x28,%al; je …` skips the zeroing that the
  `0x2a` (4E) branch performs on doc arrays at account+0x141a/0x141e.
  Series universe is therefore `0x1e`(30)/`0x1f`(no-APB)/`0x28`(40)/
  `0x2a`(4E) — matches the 4 radio buttons in the send dialog
  ("30"/"ENHANCED 40"/"40"/"50" map onto these chars).
- **Per-field UI mapper** at 0x7b2fa-0x7bde5 (11 series forks): maps grid
  field # → offset in a ~539-byte in-memory account record. Field counts
  DIFFER by series: 4E uses 29/31/61-field layouts where legacy uses
  26/39/59 (offsets 0x21b/0x1f4 vs 0xfa/0x139/0x1f). Confirms the legacy
  account record is a genuinely different shape — but this is the EDITOR
  record, not the wire/file layout.
- **The upload page builders are virtualized.** The section driver
  (0x88a0c-0x88d40) pulls fully-built 0x400-byte pages from page objects
  (`this+0x1340/0x1344/0x1348`) via `lcall *%es:0x2c(%bx)` and pushes them
  onward via `+0x30`; per-account iterations go through
  `lcall *%es:0x100(%bx)`. The 4E vs legacy fork in the driver only picks
  WHICH page object/scratch (0x69c vs 0x29c) and page count — the actual
  record→bytes packers are virtual implementors registered at runtime
  (vtables in relocated data; static objdump cannot resolve the far thunks:
  the same in-segment offset appears under many segment values, e.g.
  0x91ac under 0x3bd3/0x3600/0x3702/…).
- **Consequence (historical — solved in §8 via route (b), Ghidra 12.2 native NE loader):** Plain-40 `CARDS.BIN` (40,064 B = `10,000 × 4 B + 64`), `PHONE.BIN` (27,008 B = `3,000 × 9 B + 8`), the `0x1380` (4,992 B) pure `0xFF` gap pad, 50-Series 3-file EPROM layout, and the firmware version table are all statically verified in §8.
- Firmware version-byte meanings are verified in **§8.3** (`FUN_1060_83f2` in RAM 5.6; `FUN_0045c080` / `FUN_0046caa0` in 6.5b); the earlier 1998-binary attribution at `0x8a729` was the series-char feature-clear.

## 5.2 Second addendum — overlay discovery, config-object field map, and

### the 6.5b converter verdict (2026-12-06)

**Why REA/NE loaders and static relocation resolution are impossible here:**
this DOORKING.EXE is a 936 KB Borland build whose NE module (16 segments,
segtab at ne+0x40, alignment shift 2 ⇒ max addressable file offset 0x3FFFC)
covers only file 0x28C–0x2BAB1. **Everything from ~0x32450 to 0xE4AD0 is
internal Borland overlay code** — the entire board-file packer/pump layer
(incl. the size fork at 0x8a200 and the pump at 0x88e00–0x898a2) lives in
overlays whose far-call segments are assigned at load time by the overlay
manager; no relocation table resolves them statically. No external .OVL
file ships. (Corrected NE header map: seg COUNT is u16 at ne+0x1C = 16,
not ne+0x1E; entry table at ne+0x04 = 0x97F len 15; auto-data = DGROUP.)

**6.5b converter verdict (from DoorKing32.exe.c line 157685):**
`"Conversion will overwrite all the existing data and only Enhanced 40 and
30 series accounts will be converted.  Proceed ? "` — 6.5b never parsed
legacy 40/50 either; RAM 5.6 (1998) is confirmed as the ONLY binary that
reads/writes the legacy layout. Its converter entry:
`"Select ACCOUNT.DAT to convert"` (0x5????? near line 157602).

**Config-object field map (decoded from the area-code/phone decoder at
overlay 0x9020d–0x90701 and the init writer at 0x9247e/0x9250c):**

| offset              | field                                                                  |
| ------------------- | ---------------------------------------------------------------------- |
| `+0x122` … `+0x16A` | 10 area-code slots, 8 bytes each (stride 0x8)                          |
| `+0x1F4`            | dword flag field (written `0x00080007` at 0x8D4DC)                     |
| `+0x256`            | record count (word) — loop bound of the 10-byte walk                   |
| `+0x260`            | word[10] — per-area-code enable flags (nonzero = active)               |
| `+0x270`            | cards size word (`0x7D00` = 32000 for 4E; 0x1/0x0 defaults at 0x91C53) |
| `+0x272`            | phone size word (`0x7580` = 30080 for 4E)                              |

**Phone-record decode idiom (VERIFIED in-binary, overlay 0x9020d+):**
records are walked with **stride 10** (`addw $0xa,%es:0x8(%bx)`); an empty
record starts with two 0xFF bytes; bytes 0–1 = a 16-bit little-endian
number; bytes 2–3 hold **four BCD nibbles** (hi/lo per byte, `0xF` nibble =
blank → 0) assembled as d1\*1000+d2\*100+d3\*10+d4 via `imul $0xa` chains;
sentinel `0xAB` tested at byte 2. The 8000-card limit (`cmpw $0x1F40`)
confirms the 4E cards table. This matches the 6.x 10-AC phone encoding —
the 1998 4E path is byte-compatible with modern phone.bin decoding.

**Historical note (superseded by §8):** The static blocker above was due to
misreading the NE segment count offset (`+0x1E` instead of `+0x1C` = 21 segments);
standalone Ghidra 12.2 with its native `NE` loader decompiled the entire RAM 5.6
binary cleanly — see **§8** for the complete verified layouts.

## 6. Bottom line

The 1998 software already has: the NAMES/PHONE/CARDS + `.MAP` triad, changed
vs all sends, checksummed block transfer with EE addressing, master-code
mismatch detection, version-compat refusal, and a **4E geometry identical to
today's**: stream order `NAMES → 0x1380 FF pad → PHONE → CARDS`, 20-byte directory entries
verified in-binary, `names.bin` 64000 = dir at `0xF80` (3000 × 20 B + 32-byte FF
tail; 63,104 B / dir `0xC00` in 6.x non-IP), `phone.bin` 30080 = 3008 × 10-byte **10-AC BCD** records, `cards.bin` 32000,
`.MAP` = 1 byte per 128-byte block. Enhanced-40 (4E) is strictly **10-AC** — decode
with `board-files.ts` using 10-AC mode (`modeHint: 10` for 64,000 B wire/IP images, never 255-AC `phone.bin` decoding).
The lost families (Plain 40 & 50-Series) are completely mapped in **§8** below; the mapping playbook is `COMPATIBILITY.md` §7.

## 7. BREAKTHROUGH (2026-12-06 late): legacy-40 board files CAPTURED and partially decoded

The RAM 5.6 build ran under dosbox-x (Win3.11 image `/tmp/hdd.img`, FAT16,
partition at byte offset **32256** — mtools: `mdir -i /tmp/hdd.img@@32256`).
Account `LEGACY40` (series char `0x28` = plain 40) with one test resident
(phone 0205551234). Its board files were written to the account directory
**without any board attached** — the packer runs fully offline at send time:

    ::/DK1803/ACCT01/
      NAMES.BIN  61,056 = 477 slots × 128 B   (DIR base 0x0000, no offset gap!)
      NAMES.MAP     477 = 1 valid-flag byte per 128-byte slot
      PHONE.BIN  27,008 = 211 slots × 128 B
      PHONE.MAP     211
      RESIDENT.DAT  104

    (ACCT02 = the 4E example account, nearly empty. COMM.LOG = SAXCOM modem
    log. COMM.TMP = 0 bytes. ACCOUNT.DAT = 12,515 B.)

**The 128-byte triad-era record structure is UNIVERSAL.** 61,056/128 = 477,
27,008/128 = 211, and today's 30-series sizes are the same stride:
63,104/128 = 493, 64,000/128 = 500. The "alignment differences" between
series are ONLY slot counts and per-record field encodings — not a new
structure.

_(Historical capture note — superseded by the exact Ghidra NE field map in §8 below! Files are preserved at `~/research/legacy40-capture/`: `NAMES.BIN`, `NAMES.MAP`, `PHONE.BIN`, `PHONE.MAP`, `RESIDENT-ACCT01.DAT`, `RESIDENT-ACCT02.DAT`, `RESIDENT-ROOT.DAT`, `ACCOUNT.DAT`, `COMM.LOG`.)_

---

## 8. CLOSURE (2026-12-06): Full Ghidra NE Decompilation of RAM 5.6 (`DOORKING.EXE`)

**Correction to §5.1–§5.2:** `RAM56-2005/DOORKING.EXE` (**1,294,560 B**, extracted from
`DKSETUP-v56-2005-WISE.exe`, 16-bit NE executable — _note: 936,656 B is the older 1998 `dk1803-ram/DOORKING.EXE`, which has 16 NE segments_) is **NOT** a Borland
overlay binary — it is a **Microsoft Visual C++ 1.5x / MFC 2.5x Win16 NE
binary** with **21 normal NE segments** (`1000`–`10a0`: 18 Code `1000..1088` + 3 Data `1090..10a0`; `10a8..1138` are resource blocks), 100% cleanly loaded
and decompiled by standalone Ghidra 12.2 (`analyzeHeadless` with the native
`NE` loader, 1,701 functions decompiled into `/tmp/ghidra_ne/out/ram56_decomp.c`).
The earlier "Borland overlays" conclusion came from reading the wrong NE
header offset (`+0x1E` instead of `+0x1C` = 21 segments, segtab at `ne+0x22`).
Every single Legacy-40, 4E, 50-Series packer, firmware table, and wire
protocol state machine is now **100% statically verified**.

### 8.1 Legacy-40 vs Enhanced-40 (4E) Complete File Layouts (`1048` / `1050` / `1058` / `1060`)

| File                                                     | Legacy 40 (`0x28`)                                                                                                                                                                                                                                            | Enhanced 40 / 4E (`0x2A`)                                                                                                                                                         | Record Layout (VERIFIED)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NAMES.BIN`                                              | **61,056 B** (`0xEE80`, 477×128 B disk) / **64,000 B** (`0xFA00` wire)<br>Disk: `0x000–0x3FF` hdr, dir @ **`0x0400`** (`3,000×20 B` + 32 B pad).<br>Wire inserts `0xB80` (2,944 B) gap between `0x0400` and `0x0F80` so board EEPROM sees dir @ **`0x0F80`**. | **64,000 B** (`0xFA00`, 500×128 B wire/IP) or **63,104 B** (`0xF680`, 493×128 B 6.x non-IP)<br>hdr `0x000–0xF7F` (IP) / `0x000–0xBFF` (non-IP), dir @ **`0x0F80`** / **`0x0C00`** | Both hold **3,000 × 20-byte** directory entries + 32-byte `0xFF` tail. `0xEE80 - 0x0400 = 0xFA00 - 0x0F80 = 0xF680 - 0x0C00 = 60,032 = 3000×20 + 32`. **Directory entry (`FUN_1050_19da`, verified in `legacy40-capture/NAMES.BIN` `0x400..0x427` — identical to Series 30!):** `+0x00..0x0E` = 15-byte space-padded ASCII name; `+0x0F` = display flag (`0x20` shown / `0x00` hidden / `0x01` vendor); `+0x10..0x13` = 4-byte space-padded ASCII dir code (e.g. `' 002'`, `' 003'`). **Header pointers are 3-byte BE24:** `0x0BF..0x0C1` = dir end (`0x0F80 + mem*20`, capture `00 11 74`), `0x0C2..0x0C4` = phone end (**`0xFA00 + mem*9`** — `0xFA00`-based!, capture `00 FA E1`), `0x0F8..0x0FA` = middle shown entry (`0x0F80 + mid*20`, written by **`FUN_1048_cafe`**, capture `00 0F 94`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `NAMES.BIN` Header (`0x000..0x3FF`, **0 unknown bytes**) | `FUN_1050_0000` + `FUN_1050_1f02` + `FUN_1048_cafe`                                                                                                                                                                                                           | `FUN_1068_15b6` / 6.5b `FUN_004ac9f0` (`0x000..0xBFF` / `0xF7F`)                                                                                                                  | **Plain 40 complete byte map (`1050:0046..1224` + `legacy40-capture/NAMES.BIN`):** `+0x00..0x03` Master Code (4 B, `ASCII-0x30`); `+0x04` Relay 1 strike (s, Tracker 1 override); `+0x05` Relay 2 strike (s, Tracker 2 override); `+0x06` Multiple Systems (`0x01` yes / `0x0A` no); `+0x07..0x0A` Relay 1 tones (Mom/Hold/Rel/Hold1Hr, `ASCII-0x30`, `0xFF` blank); `+0x0B..0x0E` Relay 2 tones; `+0x0F` Dial Type (`0x01` Rotary / `0x0A` Tone); `+0x10` Talk Time (`min*60+sec`); `+0x11` Relay 0 strike (s); `+0x12` `0xFF` (1 B); `+0x13..0x14` Relay 1 entry-code range To mirror (4-nibble BCD, `0xFF 0xFF` blank); `+0x15..0x18` & `+0x19..0x1C` two 4-B LE download timestamps (`doc+0x5c0`/`0x5ce`); `+0x1D..0x3F` `0xFF` (35 B); `+0x40` dir-code digit count; `+0x41` Postal switch relay mask (bits 0..2); `+0x42` Rotary dial-9 relay mask (bits 0..2); `+0x43` `0xFF` (1 B); `+0x44..0x57` **10 × 2 B BCD Area Codes** (`FUN_1050_1246`, right-aligned `0xF`-pad); `+0x58..0x5B` Relay 0 tones; `+0x5C..0x63` `0xFF` (8 B); `+0x64..0x93` 4×12 B schedules (idx 6–9); `+0x94..0xAB` 2×12 B schedules (idx 4–5); `+0xAC..0xB7` Relay 0 (`+0xAC..0xAF`), Relay 1 (`+0xB0..0xB3`), Relay 2 (`+0xB4..0xB7`) entry-code ranges From/To (`FUN_1050_1710` BCD); `+0xB8..0xBE` `0xFF` (7 B); `+0xBF..0xC1` dir-end BE24 (`0x0F80 + mem*20`); `+0xC2..0xC4` phone-end BE24 (**`0xFA00 + mem*9`**); `+0xC5..0xC7` `0xFF` (3 B); `+0xC8..0xF7` 4×12 B schedules (idx 0–3); `+0xF8..0xFA` mid-entry BE24 (`0x0F80`-based, `FUN_1048_cafe`); `+0xFB` MemPLUS flag (`0x01`/`0x00`); `+0xFC..0xFF` `0xFF` (4 B); `+0x100..0x113` 20 spaces; `+0x114..0x143` 48 B msg; `+0x144` `' '`; `+0x145..0x178` 52 B instr; `+0x179..0x18C` 20 spaces; **`+0x18D..0x18F` 3 B `0xFF`**; `+0x190..0x1DF` 80 B msg; `+0x1E0..0x22F` 80 B instr; **`+0x230..0x3FF` `0xFF` (464 B = `0x1D0`, explicit `FUN_1018_4162` memset at `1050:1210`)**. 4E/30-Series adds full 30-SL (`0x243..0x982`), holidays (`0x9C3..0xA03`), APB (`0xA04..0xA40`). |
| `PHONE.BIN`                                              | **27,008 B** (`0x6980`, 211×128 B)<br>**`3,000 × 9-byte`** records + 8 B pad (`FUN_1050_13ce`, `LAB_1048_cc3d:L192`)                                                                                                                                          | **30,080 B** (`0x7580`, 235×128 B)<br>**`3,008 × 10-byte`** records                                                                                                               | **Plain 40 (9 B/rec, VERIFIED against `legacy40-capture/PHONE.BIN` rec 0 @ `+0x00`, rec 1 @ `+0x09`):** `+0..1` 4-nibble BCD dir code (`0xF`-left-pad); `+2` hi=AAC idx (`0xF` blank, else `0..9`), lo=digit 0; `+3..5` digits 1–6 BCD; `+6..7` 4-nibble BCD entry code (`FUN_1050_1710`); `+8` TZ/access mask (`FUN_1050_1e20`: `0x0F`=none, `0xFF`=all, `0x8F`=TZ2, `0x4F`=TZ3, `0x2F`=TZ4, `0x1F`=TZ5; high nibble bitmask for TZ 2–5, low nibble `0xF`). No floor byte! **4E/30 (10 B/rec):** adds 10th byte for elevator/SL (byte-compatible with 6.x 10-AC `phone.bin`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `CARDS.BIN`                                              | **40,064 B** (`0x9C80`, 313×128 B, **optional — written only when `this+0x312 != 0`**, i.e. card reader / MemPLUS enabled, else `0 B`)<br>**`10,000 × 4-byte`** records + 64 B (`0x40`) pad (`ram56:66450..66480`, `LAB_1048_cc3d:L201`)                      | **32,000 B** (`0x7D00`, 250×128 B)<br>**`8,000 × 4-byte`** records                                                                                                                | **Plain 40 (4 B/rec, `FUN_1050_17c8` + `FUN_1050_189a`):** `+0..1` BE16 card #; `+2..3` = `[0x99, tz_mask]` (standalone card; `tz_mask` from `FUN_1050_1e20`: `0x0F` none / `0xFF` all / `0x8F`=TZ2 / `0x4F`=TZ3 / `0x2F`=TZ4 / `0x1F`=TZ5) OR 4-nibble BCD dir code (`0xF`-left-pad, resident-linked card). Empty = `0xFF`-filled. **4E/30 (4 B/rec):** `+0..1` BE16 card #, `+2..3` SL/flags.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `0x1380` EEPROM gap pad _(not a file)_                   | `0 B` (plain 40 sums to 128 KB with no gap)                                                                                                                                                                                                                   | **4,992 B** (`0x1380`, `39×128`) pure `0xFF`                                                                                                                                      | **VERIFIED pure `0xFF` padding** (no `EXTRA.BIN` exists): TX `memset(0xFF)` in RAM 5.6 `1060:690c` & 6.5b `FUN_0046b020` (`4×0x400+0x380`), RX discarded in 6.5b `FUN_0046b820`, IP `TMP.BIN` `memset(0xFF)` in `FUN_004ac9f0`/`FUN_004b2af0`, IP reader `CFile::Seek(0x1380, SEEK_CUR)` skips it. Pads `0xFA00+0x1380+0x7580+0x7D00 = 0x20000` (128 KB exact).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `.MAP` files                                             | 1 byte per 128-byte block                                                                                                                                                                                                                                     | 1 byte per 128-byte block                                                                                                                                                         | `NAMES.MAP` (477 / 493 / 500 B), `PHONE.MAP` (211 / 235 B), `CARDS.MAP` (313 / 250 B); `0x01` = dirty/send, `0x00` = unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### 8.2 50-Series Complete Byte-by-Byte 3-File Layout (`1038:9a62`, `b370`, `be56`, `bd76`, `c470`, `c4f0`, `c75e`, `c7b2`, `bbec`, `b31a`)

**Key finding:** 50-Series (P/N 1852–1857) uses an older fixed-EPROM 3-file
layout written by `FUN_1038_9a62` (still accompanied by `size >> 7` `.MAP`
dirty-block files: 64 B / 256 B / 192 B, `0x01` per 128-B block). All three
data buffers start `0xFF`-filled. **Watch nibble order:** phone digits,
area codes, and entry codes are **LO-nibble first**, whereas schedule day
nibbles (`1038:c4f0`) are **HI-nibble first**:

1. **`PHONE.BIN` — fixed 8,192 B (`0x2000`)** (size slot `puVar3 + 0x4aa`, buffer `+0x12b2`):
   - `+0x00..+0x0E` (15 B): `0xFF` (untouched; board clock/runtime RAM overlay).
   - **System header `+0x0F..+0x22`** (20 B, `FUN_1038_b370`):
     - **`+0x0F`**: `~byte(relay2_strike_sec)` (bitwise inverted; `doc+0x144` / Tracker 2 override)
     - `+0x10..+0x11`: **4-digit Master Code**, packed BCD **lo-nibble first** (`d1<<4 | d0`, `d3<<4 | d2`)
     - **`+0x12`**: `~byte(relay1_strike_sec)` (bitwise inverted; `doc+0x136` / Tracker 1 override)
     - `+0x13`: `0xFF`
     - `+0x14`: system option bitmask (`0x20` = Multiple Systems [`doc+0x462`], `0x10` = Rotary Dial [`doc+0x4b6`], `0x02` = system option `doc+0x4d2`)
     - `+0x15`: **board capacity code** (`20→0xC0`, `52→0xA0`, `116/244→0x90`, `500→0x20`, `988→0x40`) OR'd with `0x01` if card reader enabled
     - **`+0x16..+0x17`**: **all four Relay 1 tones** (`doc+0x1e8..0x212`) packed via `1038:b31a` (`+0x16` lo = R1 Momentary, hi = R1 Hold; `+0x17` lo = R1 Release, hi = R1 Hold 1 Hr; `'0'→0x0A`, `'1'..'9'→1..9`, blank `0x0F`)
     - **`+0x18`**: `~(byte)((mins * 60 + secs) / 3)` (bitwise-inverted talk time in seconds ÷ 3)
     - `+0x19..+0x22` (10 B): 5 × 2-byte alternate area-code slots (`1038:bbec`, up to 4 digits right-justified with `0xF` pad, `'0'→0x0A`, **LO-nibble first**: `b0 = (d1<<4)|(d0&0xF)`, `b1 = (d3<<4)|(d2&0xF)`; blank `0xFF 0xFF`)
   - `+0x23..+0x2F` (13 B): `0xFF` padding.
   - **Phone table @ `+0x30`** (`puVar3[0x25]`, **4 bytes/slot**, `1038:be56`, up to `capacity` slots; unused = `0xFF`):
     - Digit encoder `1038:c334`: **`'0' → 0x0A`**, **`' ' → 0x0F`**, **`'1'..'9' → 1..9`**
     - Byte 0: `(c334(phone[0]) << 4) | prefix` (`prefix`: `0 → 0x0A`, `1..4 → 1..4`, blank → `0x0F`)
     - Bytes 1–3 (`1038:c358`, **LO-nibble first**): `b1 = (c334(phone[2]) << 4) | c334(phone[1])`, `b2 = (c334(phone[4]) << 4) | c334(phone[3])`, `b3 = (c334(phone[6]) << 4) | c334(phone[5])`
   - **Entry-code table @ `+0x1E00`** (when `puVar3[0x4a7] < 0x200`, where `puVar3[0x4a7] = capacity + 12`, i.e. cap `20/52/116/244`, `0x1E00..0x1FFF` = 256×2 B) or **`+0x1800`** (when `puVar3[0x4a7] >= 0x200`, i.e. cap `500/988`, `0x1800..0x1FFF` = 1,024×2 B) (`puVar3[0x26]`, **2 bytes/slot**, `1038:be56`):
     - **Plain `0..9` BCD, LO-nibble first (`0` stays `0x0` — does NOT use `c334` / `0x0A`!)**:
       - Byte 0 = `((code % 1000) / 100) << 4 | (code / 1000)`
       - Byte 1 = `(code % 10) << 4 | ((code % 100) / 10)`
     - Unused gap between phone table end and entry-code table start = `0xFF`.
2. **`NAMES.BIN` — 8,192 B (`0x2000`) if `puVar3[0x4a7] < 0x200` (`20/52/116/244`), or 32,768 B (`0x8000`) if `>= 0x200` (`500/988`)** (size slot `puVar3 + 0x4a9`, buffer `+0x12ae`):
   - **Header `+0x00..+0x8B`** (140 B = `0x8C`, `FUN_1038_9a62` / `0x629f2..0x62ac3`):
     - `+0x00..+0x13` (20 B): `0x20` space fill
     - `+0x14..+0x43` (48 B): `"%48s"` user welcome message
     - `+0x44..+0x78` (53 B): hardcoded prompt string at data offset `1038:c830` (`" PUSH A-Z TO FIND NAME OR NO. ENTER CODE OR PUSH CALL"`)
     - `+0x79..+0x89` (17 B): `0x20` space fill
     - `+0x8A..+0x8B`: **LE16** middle pointer = `((num_residents - 1) / 2) * 0x16 + 0xA0` (`= 0x008C + 0x14 + mid * 0x16`, pointing to the `+0x14` BE16 self-offset word of the middle sorted directory entry).
   - **Directory entries @ `+0x8C`** (**22 bytes = `0x16` stride**, `1038:be56`; remaining tail to `0x2000` / `0x8000` = `0xFF`):
     - `+0x00..+0x10`: 17-byte space-padded ASCII name
     - `+0x11..+0x13`: 3-digit ASCII directory code (`'0' + slot/100`, `'0' + (slot%100)/10`, `'0' + slot%10`)
     - `+0x14..+0x15`: **BE16** self-offset pointer (`0x008C + i * 0x16`, written before incrementing by `0x16`)
3. **`CARDS.BIN` — 24,576 B (`0x6000`), optional (written only if card-reader flag `puVar3[0x4a5] != 0`)** (size slot `+0x12a6`, buffer `+0x12aa`):
   - **`+0x0000..+0x5DBF`** (24,000 B = **6,000 × 4-byte** sorted card records, `1038:bd76` + `1040:dc44`; unused = `0xFF`):
     - Bytes 0–1: **BE16** card number
     - Byte 2: **Time Zone / SL high nibble ONLY** (`1038:c38e`: `""`/`"0"` → `0x00`, `"1"` → `0xF0`, `'2'→0x80`, `'3'→0x40`, `'4'→0x20`, `'5'→0x10`, up to 3 chars OR'd — no facility bits) OR'd with `slot / 100`
     - Byte 3: BCD `((slot%100)/10)<<4 | (slot%10)`
   - **`+0x5DC0..+0x5DDF`** (32 B = 4 × 8-byte schedules, indices 0–3, `1038:c470` / `c4f0`):
     - Bytes 0–3 (`1038:c75e` + `1038:c7b2`): Byte 0 = start hour (`0x80` AM / `0xA0` PM `| 0x10` if hr≥10 `| hr%10`), Byte 1 = start min BCD, Byte 2 = stop hour (same), Byte 3 = stop min BCD
     - Bytes 4–7 (`1038:c4f0` @ `0x65330..0x65458`): active days `1..7` padded with `0x0F` to 8 nibbles, packed **HI-nibble first** (`out[4+i] = (vec[2*i] << 4) | vec[2*i+1]`)
   - **`+0x5DE0..+0x5E1F`** (64 B): `0xFF` padding (verified untouched).
   - **`+0x5E20..+0x5E3F`** (32 B = 4 × 8-byte schedules, indices 6–9): same 8-byte schedule layout.
   - **`+0x5E40..+0x5FFF`** (448 B): `0xFF` tail padding (verified untouched).

### 8.3 Board Firmware Version Byte Table (`FUN_1060_83f2` in RAM 5.6; `FUN_0045c080` / `FUN_0046caa0` / `FUN_004c9ac0` in 6.5b, VERIFIED)

Sent at byte `0x0B` of the 12-byte board-info reply (`1098:0000..000B`, received by `FUN_1060_8a3a`). RAM 5.6 (`FUN_1060_83f2`) accepts all three ranges below; DoorKing32 6.5b (`FUN_0045c080`, `FUN_0046caa0`, `FUN_004c9ac0`) enforces the same `4E` (`0x15–0x1E`) and `30-Series` (`0x1F–0x32`) ranges while **rejecting `< 0x15` (Plain 40)** _(50-Series uses its own separate EPROM protocol; `FUN_0045b490` in 6.5b is the 10-AC vs 255-AC send/receive area-code validator)_:

| Wire Firmware Byte (`*(byte*)0xB`)     | Verified Board Family                                            | Required Account Series Char | Exact Error String on Mismatch (RAM 5.6)                                                          |
| -------------------------------------- | ---------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `< 0x0A` (`< 10`) or `> 0x32` (`> 50`) | **Unsupported / incompatible**                                   | —                            | `1058:0c02`: _"The board in the field is not compatible with the PC software."_                   |
| **`0x0A`–`0x14`** (**10–20**)          | **Plain 40 Series** (`1840/41/42 Rev C-` or jumper OFF)          | **`0x28`** (`'('`)           | `1058:846c`: _"...Regular 40 series is compatible."_ (`0x0A` also checks Relay 0 via `1058:853c`) |
| **`0x15`–`0x1E`** (**21–30**)          | **Enhanced 40 (4E)** (`1840/41/42 Rev D+` jumper ON, all `1844`) | **`0x2A`** (`'*'`)           | `1060:9626`: _"...Regular 4E series is compatible."_                                              |
| **`0x1F`–`0x32`** (**31–50**)          | **30 Series** (`1833/34/35/37/38`)                               | **`0x1E`** (`30`)            | `1060:9686`: _"...30 series is compatible."_                                                      |
| └─ `0x1F` (31)                         | 30 Series **without Anti Pass Back**                             | `0x1E` (APB off)             | `1058:8212`: _"The board in the field does not support Anti Pass Back."_                          |
| └─ `0x20` (`' '`, 32)                  | 30 Series **10-AC only (upgradeable)**                           | `0x1E` (10 AC)               | `1058:824a`: _"...upgrade your board to support 255 Area Codes."_                                 |
| └─ `0x21` (`'!'`, 33)                  | 30 Series **10-AC only (EPROM reprogrammable)**                  | `0x1E` (10 AC)               | `1058:82dc`: _"...reprogram your board to support 255 Area Codes."_                               |
| └─ `0x32` (`'2'`, 50)                  | 30 Series **255-AC firmware (requires 255-AC mode)**             | `0x1E` (255 AC)              | `1058:83b8` / `1058:8400`: _"Please change to 255 Area Codes on the System Info screen..."_       |

### 8.4 Verified Wire Protocol Anchors in RAM 5.6 (`1050` / `1058` / `1060` / `1038`)

- **Board-info & version check (`FUN_1060_8a3a` → `FUN_1060_83f2`)**: receives 12-byte info block (`1098:0000..000B`), validates memory size `((hi<<8)+lo - 0xF80)/20 == memory`, validates MemPLUS (`DAT_1098_000a`) and firmware byte (`*(byte*)0xB` in §8.3), then transmits `'F'` (`0x46`) + 6 BCD clock bytes via `FUN_1050_cc8a`.
- **Clock-set confirmation (`FUN_1058_766a`)**: receives 3 bytes (`0x0B 0x0B 0x0B` = `CLOCK_SET_DONE`), transmits `0x0A` (`\n`) via `FUN_1050_ccd6`, and advances transfer state to `0x34` (data upload).
- **`0x1380` `0xFF` gap TX (`FUN_1060_690c`)**: on `'*'` (4E) or `0x1E` (30-Series), transmits `4 × 0x400 + 1 × 0x380 = 0x1380` pure `0xFF` bytes between `NAMES` and `PHONE` (Plain 40 skips it, since `64000 + 27008 + 40064 = 131,072` exact).
- **Serial byte/command transmitters (`FUN_1050_cc8a`, `FUN_1050_ccd6`)**: driven by `FUN_1050_b690`, `FUN_1050_b7c8`, `FUN_1050_bc52`, `FUN_1058_584a`, `FUN_1058_6824`; 50-Series transaction/transfer handling lives in segment `1038` (`FUN_1038_757a`).
- **Stream order on 4E/30/40**: `NAMES` → (`0x1380` `0xFF` pad on 4E/30) → `PHONE` → `CARDS`, skipping clean 128-byte blocks when `.MAP[block] == 0` in Changed-Data mode.
