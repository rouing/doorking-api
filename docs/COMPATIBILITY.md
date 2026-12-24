# COMPATIBILITY.md — DoorKing Model, Control Board, Software & Bitmap Compatibility Matrix

*Updated 2026-12-19.* Authoritative cross-reference for humans and AI agents
mapping **Entry-System Model × Control Board P/N × Board Revision × Software
Version × UI Account Combo × Wire Transport × Bitmap Spec**.

**Evidence tags:** `[RE]` = binary RE verified · `[MAN]` = official DKS manual
(`1835-066-K` V6.2, `1815-066-J`, `1815-065-J`, `2351-065-K`) · `[DKS]` = vendor
download page · `[TEST]` = live application test (ours).

---

## 1. AI Quick-Routing Table (Start Here)

Given a physical gate `(Model, Board P/N, Revision)` — look up the **exact row**
to know which desktop software, which account-creation combo, which transport,
and which bitmap doc/decoder to use.

| Model | Control Board P/N | Board Rev / Jumper | Series Name (Byte) | Firmware Rev Byte | Required Desktop Software | Exact Account Setup Combo in Software | Supported Transports & Baud | Area Codes | Bitmap Spec & File Sizes |
|---|---|---|---|---|---|---|---|---|---|
| **1803PC** | `1844-010` | **All Revs (A & B)** *(jumper ON)* | **40E / Enhanced 40** (`0x2A` `'*'`) | `0x15–0x1E` | **RAM 5.6** *(or 1998 v4.2/5.0; 6.5b works as generic 4E)* | `ENHANCED 40` (`4E`) · 10 Area Codes | RS-232 (9600), Modem (2400) — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` + `docs/BITMAP-1803PC.MD` §8: `NAMES` 64,000 (non-IP 63,104 in 6.x), `PAD` 4,992 `0xFF`, `PHONE` 30,080, `CARDS` 32,000 |
| **1803PC** | `1844-010` | *(only if security jumper OFF)* | **Plain 40** (`0x28` `'('`) | `0x0A–0x14` | **RAM 5.6** *(or 1998 v4.2/5.0)* — **6.x CANNOT program** | `"40"` series | RS-232 (9600), Modem (**2400 forced**) — **NO TCP/IP** | 10 AAC slots (`+0x44..0x57`) | `docs/BITMAP-1803PC.MD` §8: `NAMES` 61,056 disk (dir @`0x0400`) / 64,000 wire (dir @`0x0F80`), `PHONE` 27,008 (`3,000×9 B`), `CARDS` 40,064 (`10,000×4 B`), no `0x1380` gap |
| **1812** | 1812 Access Plus | All | **1812** *(own family)* | n/a | **DKS1812** (`Access Plus Account Manager` 1.04A–1.08A) + SOAP | 1812 Access Plus | RS-232, Modem, DKS Cloud/SOAP, direct TCP (port `1500`) | own | `docs/BITMAP-1812.md`: `data1812.BIN` 96×64 B (`0x17D4..0x17E8` Net/MAC), `RCV_OUT.BIN` 500×13 B |
| **1815** | `1852–1857` | All | **50 Series** *(own EPROM protocol)* | own | **RAM 5.6** *(or 4.0–5.2)* — **6.x CANNOT program** | `"50"` series | RS-232, Modem (1200/2400) — **NO TCP/IP** | 5 AAC slots (`+0x19..0x22`) | `docs/BITMAP-1803PC.MD` §8.2: **EPROM + `.MAP`** — `PHONE` 8,192 B, `NAMES` 8,192 (<256) or 32,768 B (≥256; 22 B/dir), `CARDS` 24,576 B (optional) |
| **1815** | `1840-010` | **Rev C or lower** *(or Rev D+ jumper OFF)* | **Plain 40** (`0x28` `'('`) | `0x0A–0x14` | **RAM 5.6** *(or 4.0–5.2)* — **6.x CANNOT program** | `"40"` series | RS-232, Modem (**2400 forced**) — **NO TCP/IP** | 10 AAC slots (`+0x44..0x57`) | `docs/BITMAP-1803PC.MD` §8: `NAMES` 61,056/64,000, `PHONE` 27,008, `CARDS` 40,064 |
| **1815** | `1840-010` | **Rev D or higher** *(jumper ON)* | **40E / Enhanced 40** (`0x2A` `'*'`) | `0x15–0x1E` | **DoorKing32 6.5b** *(or RAM 5.6)* | **`1815` + `4E`** *(auto-mapped at VA `0x222180`)* | RS-232 (9600), Modem-to-Modem, IM Server Modem — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD`: `NAMES` 63,104 (non-IP, dir @`0xC00`), `PHONE` 30,080, `CARDS` 32,000 |
| **1817** | `1852–1857` | All | **50 Series** *(own EPROM protocol)* | own | **RAM 5.6** — **6.x CANNOT program** | `"50"` series | RS-232, Modem — **NO TCP/IP** | 5 AAC slots | `docs/BITMAP-1803PC.MD` §8.2 (8 KB / 8–32 KB / 24 KB) |
| **1817** | `1841-010` | **Rev C or lower** *(or Rev D+ jumper OFF)* | **Plain 40** (`0x28` `'('`) | `0x0A–0x14` | **RAM 5.6** — **6.x CANNOT program** | `"40"` series | RS-232, Modem (**2400 forced**) — **NO TCP/IP** | 10 AAC slots | `docs/BITMAP-1803PC.MD` §8 |
| **1817** | `1841-010` | **Rev D or higher** *(jumper ON; manual cites F/G)* | **40E / Enhanced 40** (`0x2A` `'*'`) | `0x15–0x1E` | **DoorKing32 6.5b** *(or RAM 5.6)* | **`1817` + `4E`** *(auto-mapped at VA `0x222180`)* | RS-232, Modem-to-Modem, IM Server Modem — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **1818** | `1852–1857` | All | **50 Series** *(own EPROM protocol)* | own | **RAM 5.6** — **6.x CANNOT program** | `"50"` series | RS-232, Modem — **NO TCP/IP** | 5 AAC slots | `docs/BITMAP-1803PC.MD` §8.2 |
| **1818** | `1842-010` | **Rev C or lower** *(or Rev D+ jumper OFF)* | **Plain 40** (`0x28` `'('`) | `0x0A–0x14` | **RAM 5.6** — **6.x CANNOT program** | `"40"` series | RS-232, Modem (**2400 forced**) — **NO TCP/IP** | 10 AAC slots | `docs/BITMAP-1803PC.MD` §8 |
| **1818** | `1842-010` | **Rev D or higher** *(jumper ON)* | **40E / Enhanced 40** (`0x2A` `'*'`) | `0x15–0x1E` | **DoorKing32 6.5b** *(or RAM 5.6)* | **Generic `4E` account** *(no "1818" in 6.5b UI — see §5.2)* | RS-232, Modem-to-Modem, IM Server Modem — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` *(untested on physical 1818)* |
| **1833** | `1833-010` *(30-Series)* | **Rev A–D** | **30 Series** (`0x1E`) | `0x20–0x21` | **DoorKing32 6.5b** *(or RAM 5.6)* | **`1833/1835/1837/1838` + `30`** + **10 Area Codes** | RS-232 (**9600**), Modem, IM Server, TCP/IP (`1830-175`) | **10 only** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` (10-AC packer `FUN_004ac9f0`) |
| **1833** | `1833-010` | **Rev E–L** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** + **10 or 255 AC** | RS-232 (**9600**), Modem, IM Server, TCP/IP | **10 or 255** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` (`FUN_004b2af0` 255 / `FUN_004ac9f0` 10) |
| **1833** | `1833-010` | **Rev M+** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** + **10 or 255 AC** | RS-232 (**19200**), Modem, IM Server, TCP/IP, Live Stream | **10 or 255** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1833** | `40E` retrofit board | Rev D+ (4E) | **40E** (`0x2A`) | `0x15–0x1E` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `4E`** | RS-232, Modem, IM Server — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **1834** | `1834-010` / 30-Series | **Rev A–D / E–L / M+** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1834` + `30`** *(strips cards/SL/APB/elevator/Tracker/Relay 0)* | same as 1833 (`9600` A–L, `19200` M+, TCP/IP) | 10 (A–D) / 255 (E+) | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1834** | `40E` board | 4E | **40E** (`0x2A`) | `0x15–0x1E` | **DoorKing32 6.5b** | **`1834` + `4E`** *(flag-0 branch in 6.5b — see §5.1)* | RS-232, Modem, IM Server — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **1835** | `1835-010` | **Rev A–D / E–L / M+** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** *(10 AC on A–D; 255 AC on E+)* | RS-232 (`9600` A–L; **`19200` M+**), Modem, IM Server, TCP/IP | 10 (A–D) / 255 (E+) | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1835** | `40E` board | 4E | **40E** (`0x2A`) | `0x15–0x1E` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `4E`** | RS-232, Modem, IM Server — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **1837** | `1837-010` | **Rev A–D / E–L / M+** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** *(10 AC on A–D; 255 AC on E+)* | RS-232 (`9600` A–L; **`19200` M+**), Modem, IM Server, TCP/IP | 10 (A–D) / 255 (E+) | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1837** | `40E` board | 4E | **40E** (`0x2A`) | `0x15–0x1E` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `4E`** | RS-232, Modem, IM Server — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **1838** | `1838-010` | **Rev A–D** | **30 Series** (`0x1E`) | `0x20–0x21` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** + **10 AC** *(2 relays, no Relay 0, no keypad)* | RS-232 (**9600**), Modem, IM Server, TCP/IP | **10 only** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1838** | `1838-010` | **Rev E–K** | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** + **10 or 255 AC** | RS-232 (**9600**), Modem, IM Server, TCP/IP | **10 or 255** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1838** | `1838-010` | **Rev L+** *(earlier than 1833–37's Rev M!)* | **30 Series** (`0x1E`) | `0x1F–0x32` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `30`** + **10 or 255 AC** | RS-232 (**19200**), Modem, IM Server, TCP/IP, Live Stream | **10 or 255** | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` |
| **1838** | `40E` board | 4E | **40E** (`0x2A`) | `0x15–0x1E` | **DoorKing32 6.5b** | **`1833/1835/1837/1838` + `4E`** | RS-232, Modem, IM Server — **NO TCP/IP** | **10 only** | `docs/BITMAP-40E.MD` |
| **Any 30-Series** | `no-APB` build | *(missing APB memory chips)* | **30 no-APB** (`0x1E` acct / `0x1F` fw) | `0x1F` | **DoorKing32 6.5b** | Same as 30-Series above, **disable APB** | Same as 30-Series | Same as rev | `docs/BITMAP.md` minus APB block `0x0A04–0x0A40` |
| **1816 / 1820** | *(intercom)* | n/a | *(not programmable)* | — | Checkbox *"Interface with 1816/1820"* inside parent gate account | — | — | — | — |
| **Tracker 2351** | `2351-010` Rev E+ | expansion | *(relays 3–18)* | — | Enabled inside parent 30 / 40E account *(not 1834, not plain 40)* | Tracker 2 = boards 1–8 (Relay 2); Tracker 1 = boards 9–16 (Relay 1) | Wiegand to parent board | — | Inside parent `NAMES.BIN` / `CARDS.BIN` |

### Key Model Feature Deltas `[MAN]` `[RE]`

| Model | Relays | Electronic Directory | Cards / SL / APB / Elevator / Tracker | Special Quirk |
|---|---|---|---|---|
| **1833** | 3 (0, 1, 2) | None (paper) | Yes (30/4E) | 19200 baud requires **Rev M+** |
| **1834** | 2 (1, 2 — **no Relay 0**) | Yes | **NONE** (stripped on model switch!) | 6.5b UI flag-0 = `"1834"` ↔ `4E` |
| **1835** | 3 (0, 1, 2) | 1-line | Yes | 19200 baud requires **Rev M+** |
| **1837** | 3 (0, 1, 2) | 8-line | Yes | 19200 baud requires **Rev M+** |
| **1838** | 2 (1, 2 — **no Relay 0**) | None (no keypad) | Yes (multi-door card access) | Phone numbers optional; 19200 baud starts at **Rev L+** |
| **1803PC / 1815 / 1817 / 1818** | 3 (4E) / 2 (plain 40, no Relay 0 on fw `0x0A`) | 1803PC/1815/1817 yes; 1818 no keypad | Yes on **4E** (`1840/41/42 Rev D+` & **all `1844`**); Plain 40 binary supports 10 AAC slots (`+0x44..0x57`), 10×12 B TZ schedules (`FUN_1050_1f02`), and Tracker 1/2 strike overrides | **1844 (1803PC) = ALL Enhanced 40** `[MAN]` |

---

## 2. Control-Board Series Byte & Firmware Version Ladder `[RE]`

Two distinct byte namespaces exist — **never mix them up**:

1. **Account Series Byte** (stored in desktop account DB `doc+0x888`, printed by 6.5b report printer `DoorKing32.exe.c:191127`):
   - `0x1E` (`30`) → **30 Series** (10-AC & 255-AC packers in 6.5b)
   - `0x28` (`'('`) → **Plain 40 Series** (Rev C or lower, or Rev D+ jumper OFF — RAM 5.6 only)
   - `0x2A` (`'*'`) → **40E / Enhanced 40** (10-AC packer ONLY in 6.5b & RAM 5.6; 6.5b's 255-AC setting is dead for `0x2A` `[RE]` `[TEST]`)
   - *(50 Series uses its own separate EPROM packer `FUN_1038_9a62` in RAM 5.6.)*

2. **Wire Firmware Version Byte** (byte `0x0B` of the 12-byte board-info reply, validated by RAM 5.6 `FUN_1060_83f2`, and for 4E/30-Series by DoorKing32 6.5b `FUN_0045c080` / `FUN_0046caa0` / `FUN_004c9ac0` — 6.5b rejects `< 0x15` Plain 40; *50-Series uses its own separate EPROM protocol*):
   - `< 0x0A` or `> 0x32` → **Unsupported / incompatible**
   - **`0x0A`–`0x14` (10–20)** → **Plain 40 Series** (requires account `'('` / `0x28`; `0x0A` lacks Relay 0)
   - **`0x15`–`0x1E` (21–30)** → **Enhanced 40 (4E)** (requires account `'*'` / `0x2A`)
   - **`0x1F`–`0x32` (31–50)** → **30 Series** (requires account `0x1E`):
     - `0x1F` (31) = 30 Series **without Anti Pass Back**
     - `0x20` (`' '`, 32) = 30 Series **10-AC only (upgradeable)**
     - `0x21` (`'!'`, 33) = 30 Series **10-AC only (EPROM reprogrammable)**
     - `0x32` (`'2'`, 50) = 30 Series **255-AC firmware (requires 255-AC mode)**

Memory chip size is hardware — *"cannot be set from the software program"* `[MAN]`.

---

## 3. Binary & File-Layout Comparison Across All 5 Families `[RE]`

| Property | **50 Series** (`1852–1857`) | **Plain 40** (`1840–42 Rev C-`) | **40E / 4E** (`1840–42 Rev D+`, **all `1844`**) | **30 Series (10-AC)** (`Rev A+`) | **30 Series (255-AC)** (`Rev E+`) | **1812** |
|---|---|---|---|---|---|---|
| **Architecture** | Fixed EPROM + `.MAP` (`size >> 7`) | 128 B-block triad + `.MAP` | 128 B-block triad + `.MAP` | 128 B-block triad + `.MAP` | 128 B-block triad + `.MAP` | 64 B-block flat |
| **`NAMES.BIN`** | `8,192 B` (<256) or `32,768 B` (≥256)<br>140 B hdr (`+0..89` msg/prompt, `+8A` mid) + **22 B/dir** @`0x8C` | `61,056 B` disk (dir @**`0x0400`**) / `64,000 B` wire (dir @`0x0F80`, `+0xB80` gap)<br>**20 B/dir** | **Non-IP:** `63,104 B` (dir @`0xC00`)<br>**Wire/RAM 5.6:** `64,000 B` (dir @`0xF80`) | **Non-IP:** `63,104 B` (`0xC00`)<br>**IP:** `64,000 B` (`0xF80`) | **ALWAYS `64,000 B` (dir @`0x0F80`)** — 255-AC @`0xA41..0xC3E`, `0xFF` @`0xC3F..0xF7F` | `data1812.BIN` `6,144 B` (`96×64`) + `0x17D4..0x17E8` 21 B Network/MAC block |
| **`0x1380` Gap Pad** | n/a | **`0 B`** | **`4,992 B` (`0x1380`) pure `0xFF`** | **`4,992 B` (`0x1380`) pure `0xFF`** | **`4,992 B` (`0x1380`) pure `0xFF`** | n/a |
| **`PHONE.BIN`** | `8,192 B` fixed<br>hdr `+0x0F..0x22`, **4 B/phone** @`0x30` (lo-first, `'0'→0x0A`), **2 B/code** @`0x1E00`/`0x1800` (plain BCD lo-first) | `27,008 B`<br>**`3,000×9 B`** BCD + 8 B pad *(no floor byte!)* | `30,080 B`<br>3,008×10 B BCD (10-AC) | `30,080 B`<br>3,008×10 B BCD (10-AC) | `30,080 B`<br>3,008×10 B (255-AC: idx + BE24, `A–F` leading-zero trick) | inside `data1812.BIN` (`Residents @0x06C1..0x178C`) |
| **`CARDS.BIN`** | `24,576 B` (optional)<br>6,000×4 B + 8×8 B sched @`0x5DC0`/`0x5E20` (days hi-first) | `40,064 B` (optional: written when card reader / MemPLUS enabled)<br>**`10,000×4 B`** + 64 B pad | `32,000 B`<br>8,000×4 B | `32,000 B`<br>8,000×4 B | `32,000 B`<br>8,000×4 B | inside `data1812.BIN` (`DevicestoNotifyOn @0x02D1`, `Residents @0x06C1`) |
| **Full Wire Stream** | EPROM stream (`1038:9a62`) | **`131,072 B` (128 KB exact)**<br>`64000+0+27008+40064` | **`131,072 B` (128 KB exact)**<br>`64000+4992+30080+32000` | **`131,072 B` (128 KB exact)**<br>`64000+4992+30080+32000` | **`131,072 B` (128 KB exact)**<br>`64000+4992+30080+32000` | SOAP / 64 B blocks |
| **Database Sharing** | Own only (incompatible w/ 30/4E) | Own only (incompatible w/ 30/4E) | **Can share with 30-Series** `[MAN]` | **Can share with 40E** `[MAN]` | **Can share with 40E** `[MAN]` | Own only |
| **Authoritative Doc** | `docs/BITMAP-1803PC.MD` §8.2 | `docs/BITMAP-1803PC.MD` §8.1 | `docs/BITMAP-40E.MD` | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` | `docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` | `docs/BITMAP-1812.md` |

### Critical Traps for AI & API Decoders `[RE]`

1. **`0x1380` (4,992 B) is PURE `0xFF` PADDING — there is NO `EXTRA.BIN` file.** Proven in RAM 5.6 TX (`1060:690c`), 6.5b TX (`FUN_0046b020`), 6.5b RX (`FUN_0046b820` discards it), 6.5b `TMP.BIN` writer (`FUN_004ac9f0`/`FUN_004b2af0`), and 6.5b IP pull reader (`CFile::Seek(0x1380, SEEK_CUR)`). It pads `NAMES (0xFA00) + PAD (0x1380) + PHONE (0x7580) + CARDS (0x7D00) = 0x20000` (128 KB).
2. **Transport-keyed `NAMES.BIN` geometry (10-AC only, 6.x):** In **10-AC mode** (`FUN_004ac9f0`), IP pulls (`DKS Data over IP` / `DKS VoIP Voice + Data`) use `64,000 B` + dir base `0xF80`, while non-IP pulls use `63,104 B` + dir base `0xC00`. In **255-AC mode** (`FUN_004b2af0`), `NAMES.BIN` is **ALWAYS** `64,000 B` + dir base `0xF80` regardless of transport. An over-IP 30-Series 10-AC pull therefore has 255-style `NAMES.BIN` geometry while `PHONE.BIN` uses 10-AC BCD — disambiguate via `0x44..0x57` vs `0xA41..0xC3E` or explicit `modeHint` (`board-files.ts:namesLayout`).
3. **4E ignores System Info "255 Area Codes":** `FUN_00455ac0` checks `"255 Area Codes"` only inside the `0x1E` branch; `0x2A` always packs 10-AC and never uses TCP/IP.
4. **Clock sync runs unconditionally on EVERY send:** "Snd Data" (`0x802A`), "SET Time - Send All Data" (`0x8051`), and "Test Only" (`0x804D`) all send `'F'` + 6 BCD bytes (12-hour + AM/PM meridiem in high nibble) before uploading data.
5. **Clock & board-info handshake (`RAM 5.6` `FUN_1060_8a3a` → `FUN_1060_83f2` → `FUN_1058_766a`):** receives 12-byte board info (`1098:0000..000B`, version byte at `0x0B`), validates compatibility, sends `'F'` (`0x46`) + 6 BCD clock bytes, waits for `0x0B 0x0B 0x0B` (`CLOCK_SET_DONE`), then uploads data.

---

## 4. Software Version Ladder & Local Binary Archive

| Software | Version / Date | Boards Covered | Local Binary / Archive Path |
|---|---|---|---|
| **DoorKing for Windows (RAM)** | v4.2 / v5.0-era (Nov 1998, Win16 NE) | 50 Series, Plain 40, Enhanced 40 (1803PC/1815/1817/1818) — *no 30 Series* | `~/research/dk1803-ram/DOORKING.EXE` (Ghidra decomp `/tmp/ghidra_ne/out/ram1998_decomp.c`) |
| **Remote Account Manager** | v5.0/5.1-era (2001, Wise NE) | 50, 40, 4E | `~/research/Dksetup-2001.exe` |
| **Remote Account Manager** | **v5.6 (Mar 2005, Win16 NE)** | **ALL FOUR: 30, 4E, Plain 40, 50 Series** *(only recovered binary that programs Plain 40 + 50 Series)* | `~/research/accessplus/legacy-ram/DKSETUP-v56-2005-WISE.exe` (3,437,791 B) → `RAM56-2005/DOORKING.EXE` (**1,294,560 B**; Wayback `doorking.com/dksetup.exe` `20050307043519`; Ghidra decomp `/tmp/ghidra_ne/out/ram56_decomp.c`) |
| **Remote Account Manager** | v6.3bLE (2011) / v6.3f (2014) | 30 Series + 4E only | `~/research/SetupDoorKing63bLE.zip`, `~/research/accessplus/legacy-ram/` |
| **Remote Account Manager** | **v6.5b (current, x86 VC6/MFC)** | **30 Series + 4E only** *(conversion drops Plain 40 & 50: "only Enhanced 40 and 30 series accounts will be converted")* | `~/research/DoorKing32.exe` (md5 `f19f756f…`, byte-identical to live `SetupDoorking32-V65b.zip`; decomp `~/doorkings/api/research/DoorKing32.exe.c`) |
| **Access Plus Account Manager (= DKS1812)** | 1.04A (~2005) & **1.08A (2020)** | **1812 Access Plus ONLY** *(ships `DKS1812.exe` + `DKS_SOAP1812.dll` + `DKS1812.mdb`)* | `~/research/DKS1812.exe` (md5 `86965985…` = 1.08A), `~/research/accessplus/AP104A-files/` & `AP108A-files/` |

*Note on RAM 4.0/4.1:* Not archived on doorking.com (~260k Wayback CDX URLs swept), and no longer needed since RAM 5.6 contains the complete 40-Series and 50-Series packers and wire protocol. Full provenance & SHA-256 logs live in `~/research/accessplus/legacy-ram/README.md`.

*InstallShield carving note:* InstallScript containers store records as `[data][256-B NUL-padded name][Q=6][Q uncompressed][Q=0][u8=1][~28-B pad/hash]`; simplest extraction under Linux is `wine setup.exe /v"/L*v…"` and grabbing the MSI from `%LOCALAPPDATA%/Downloaded Installations/`.

---

## 5. Model Validation Notes `[RE]`

### 5.1 `1834` ↔ `4E` (CONFIRMED)
All five binary references agree: Add-Account wizard (`DoorKing32.exe.c:113124`) offers `"30"` (`0x1E`, flag 1) or `"4E"` (`0x2A`, flag 0); grid/CSV/sysconfig (`~217703`, `~219162`) decode flag `0 → "1834"` and `1 → "1833/1835/1837/1838"`; switching to `"1834"` (`FUN_00538fe0`) clears all devices, SL, elevator, and holiday schedules; report printer (`~191127`) prints `0x2A` as `"4E"`; packer dispatcher (`FUN_00455ac0`) routes `0x2A` strictly to the 10-AC packer.

### 5.2 `1818` — No Dedicated Entry in 6.5b; Rides `4E` / `30` (CONFIRMED)
- `1818` does not appear in `DoorKing32.exe`'s model→series table (VA `0x222180` has only `1815→'*'` and `1817→'*'`).
- DKS manual `1815-066-J` confirms 1818 uses board `1842-010` (Rev C- = Plain 40; Rev D+ jumper ON = Enhanced 40 / `4E`) or `1852–1857` (50 Series).
- **Path for an 1818 with `1842-010 Rev D+`:** create a generic **`4E`** account in DoorKing32 6.5b (the wire protocol is driven by the series byte, not the UI model string). Older `1842 Rev C-` or `50 Series` boards inside an 1818 require RAM 5.6.

---

## 6. Coverage Status & Residual Gaps

### Mapped ✅ (All 5 Control-Board Families Closed in Static RE)
1. **1812** (`docs/BITMAP-1812.md`) — complete (including `0x17D4..0x17E8` 21 B Network/MAC block).
2. **30 Series (Rev A–M+, 10-AC & 255-AC, incl. no-APB `0x1F`)** (`docs/BITMAP.md` + `docs/BITMAP-VALIDATION.md` §11) — complete, binary-verified (38-type `rcv_out` table, 35-row status table).
3. **40E / Enhanced 40 (`1840/41/42 Rev D+` & all `1844` / 1803PC)** (`docs/BITMAP-40E.MD`) — complete.
4. **Plain 40 (`1840/41/42 Rev C-`)** (`docs/BITMAP-1803PC.MD` §8.1 + offline capture at `~/research/legacy40-capture/`) — complete in static RE (0 unknown bytes in `0x000..0x3FF`).
5. **50 Series (`1852–1857`)** (`docs/BITMAP-1803PC.MD` §8.2) — complete in static RE.

### Remaining Live-Hardware / Cross-Version Status

**Cross-Version Verification (6 Binaries, 1998–2025 — ZERO layout drift across versions):**
- **Series 30 (10-AC & 255-AC) & 4E:** verified byte-identical across **RAM 5.6 (2005, 10-AC/4E)** → **6.3bLE (2011)** → **6.3f (2014)** → **6.5b (2025)** (`0xFA00/0xF680/0x7580/0x7D00/0x1380`, `0x0243`, `0x0983`, `0x09C3`, `0x0A04`, `0x0A41`, `0x0C3F`, `0x01BF`, `0x0341`). Every byte `0x000..0xF7F` accounted for (`0x01D` = outside-line digit `0xFF`/raw `0..9`; `0xFF` gaps: `0x012`, `0x033–0x03F`, `0x043` [10-AC] / `0x043–0x057` [255-AC], `0x09F–0x0AB`, `0x0B8–0x0BE`, `0x0C5`, `0x0CE–0x0F6`, `0x0FC–0x0FF`, `0x18D–0x18F`, `0x230`, `0x983–0x9C2`, `0xA1A–0xA28`, `0xA41–0xBFF` [10-AC] / `0xC3F–0xF7F` [255-AC]).
- **Plain 40 & 50 Series:** verified consistent across **1998 v4.2 (`DOORKING.EXE`)** → **2005 RAM 5.6 (`DOORKING.EXE`)** (`0xEE80/0x9C80/0x6980`, `0x5DC0/0x5E20`, `0x1E00/0x1800`), plus Plain 40 verified byte-for-byte against live offline packer output (`~/research/legacy40-capture/`).
- **1812:** verified consistent across **Access Plus 1.04A (~2005)** → **Access Plus 1.08A (2020)** (`0x1800` total, `0x0110` SystemRelayTimes, `0x02D1` DevicestoNotifyOn, `0x0321` Holiday, `0x06C1` Residents, `0x17D4..0x17E8` 21 B Network/MAC block).

**DoorKing Gate Manager (this server) and the 1812:** supports the **1812 Access Plus** (the handshake reports a 4-digit system ID, `1971` on known boards; other IDs are accepted with a logged warning, but the compatibility code must be `AA`). The standalone 1812 Plus and keypad-only 1812 Classic cannot be programmed from a computer and are not supported. `series1812` gates are supported over DKS Cellular, IM Server Modem, direct TCP (default port `1500`), RS-232, and Web Serial; DKS Data over IP, DKS VoIP, and Serial Bridge are refused. Sending changes to a 1812 board is disabled by default (`dks.enable1812Writes`, env `DKS_ENABLE_1812_WRITES`) and has not yet been verified on physical hardware; pulls, live relays, and working-copy editing do not depend on it.


**Only remaining non-static items:**
- **No physical gate capture yet** for Plain 40, 50 Series, 1803PC, or 1818 (static RE complete; hardware smoke-test pending).
- **1812 sends:** the post-send check pull and the board's behaviour on write (`0x0002..0x0005`, `0x17C0`) have not been observed on a physical 1812 board.
- In `docs/BITMAP-1812.md`: unmapped holes `0x0049–0x010F` (199 B), `0x0239–0x023A` (2 B), `0x0270–0x02D0` (97 B), `0x17D2–0x17D3` (2 B), and `0x17E9–0x17FF` (23 B) are verified untouched (`0xFF` / preserved verbatim); `0x0002–0x0009` IS written by `DKS1812.exe` (`sprintf(buf+2,"  %4d",rand())`, 7–8 B) and preserved verbatim by our encoder; `0x17D4–0x17E8` (21 B, opcode `0x19`) holds `IPAddress`, `GateWayAddress`, `Mask`, `PortNumber` (BE16), `MultipleSystem`, and reverse-order `MAC_Address`.
- Inside Series 30 (`docs/BITMAP-VALIDATION.md`): 8 queued doc corrections held in `BITMAP-VALIDATION.md` because `docs/BITMAP.md` is frozen by user rule.

---

## 7. Playbook — How an AI Agent Maps an Unknown Board Family

1. **Corpus:** Grab the era binary + SHA-256. For Win32 PE (`DoorKing32.exe`) use REA/Ghidra; for Win16 NE (`DOORKING.EXE` 1998 / RAM 5.6) use standalone Ghidra 12.2 `analyzeHeadless` with the native `NE` loader (do **not** use raw-x86 mode).
2. **Find the packer dispatcher:** Grep strings (`Sending Changed Data: `, `NAMES.BIN`, `PHONE.BIN`, `CARDS.BIN`) → trace to the series-byte fork (`FUN_00455ac0` in 6.5b; `FUN_1048_cafe` / `FUN_1050_0000` / `FUN_1038_9a62` in RAM 5.6).
3. **Map writers before readers:** Extract `(offset, length, encoding, blank value)` from every field writer. Check blank fills (`0xFF` vs `0x00` vs `' '`), nibble order (MSB-first vs lo-nibble-first BCD), bit order (day masks MSB-first `0x80 = Sun`), and `.MAP` block stride (`offset >> 7`).
4. **Verify against live pulls (when hardware exists):** Baseline pull → change ONE field → Send Changed → pull → diff `.MAP` then `.BIN`. Verify relay/APB fields via `RCV_OUT.BIN` / `TRANS*.TRA`.
5. **Preserve unknown bytes verbatim:** Any unmapped byte goes to `extra` (pulled, stored, written back untouched) — never zero it. Never modify `1812PLAN.MD` or frozen `docs/BITMAP.md`.
