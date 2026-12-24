# BITMAP-40E.MD — 4E vs Series 30 in DoorKing32.exe: bitmap / alignment differences

**Question.** Are there bit-map alignment differences between the 4E series boards ("40E") and the
30 series inside DoorKing32.exe? Empirical app test (user, 2026-12-06): **the 4E only supports
10 area codes.**

**Verdict.** No alignment difference between 4E and Series 30. Both route into the _same_
10-area-code file packer (`FUN_004ac9f0`) — identical entry sizes, directory layout, bit-map
(.MAP) arrays and pointer slots. In 10-AC mode, on-disk geometry forks by **transport** (IP →
`0xFA00`/`0xF80`, non-IP → `0xF680`/`0xC00`); in 255-AC mode (`FUN_004b2af0`, reachable **only**
for Series-30 boards), `names.bin` is **always** `0xFA00`/`0xF80` on every transport. The user's
app test is exactly what the dispatcher encodes.

**Naming.** The binary contains zero "40E" strings. Its own term is **"4e"** — SOAP actions
`StartSessionSeries4e` / `StartSessionSeries4eResult` vs `StartSessionSeries30` /
`StartSessionSeries30Result` (`DoorKing32-strings.txt` lines 1597–1598, 1700–1701, 2385–2389;
model 1834 uses the `4E` UI flag-0 branch). Internally each board row carries a type char (account series byte), whereas board firmware version bytes (`FUN_0045c080` / `FUN_0046caa0` in 6.5b; `FUN_1060_83f2` in RAM 5.6) occupy a separate namespace:

| byte         | meaning                                                                        |
| ------------ | ------------------------------------------------------------------------------ |
| `0x1E` (30)  | Account series: Series 30                                                      |
| `0x2A` (`*`) | Account series: Series 4E (Enhanced 40)                                        |
| `0x1F` (31)  | Firmware rev: Series 30 without Anti-Pass-Back support                         |
| `0x20–0x32`  | Firmware rev: Series 30 (`0x20`/`0x21` = 10-AC only; `0x32` = requires 255-AC) |

## 1. The dispatcher — `FUN_00455ac0` (`DoorKing32.exe.c` line 63183)

Reads the per-board type char (`*(char *)(boardIdx + *(app + 0x888))`, count at `app+0x88c`)
and the board's System-Info area-code mode string (array at `app+0x158`, count `0x15c`):

```
type == 0x1E && mode == "255 Area Codes"  →  FUN_004b2af0   (255-area packer)
type == 0x1E && mode != "255 Area Codes"  →  FUN_004ac9f0   (10-area packer)
type == '*'  (0x2A, 4E)                   →  FUN_004ac9f0   — area mode is NEVER consulted
anything else                             →  no packer (return null)
```

Re-verify:

```bash
cd ~/doorkings/api/research
sed -n '63195,63275p' DoorKing32.exe.c        # the two packer-selection branches
```

The `mbscmp(..., "255 Area Codes")` call sits **inside** the `type == 0x1E` branch, so for a 4E
board the System Info setting is dead. That is the binary-level proof of the app behaviour the
user observed: **4E is hard-wired to the 10-area-code path.** `FUN_0045b490` (the send/receive
validator, `functions/0x45b490.c`) enforces the same wall from the data side — with a 255-capable
board char (`' '` / `'!'`) and mode `"255 Area Codes"`, a board reporting < 11 area codes
(`*(byte *)(boardIdx + *(app + 0xa88)) < 0xb`) is rejected with _"Please change to 10 Area Codes
on the System Info screen and resubmit."_; the `"Please change to 255 Area Codes…"` strings fire
only for the `'2'` capability char.

## 2. The two packers are structural twins

|                                         | `FUN_004ac9f0` (10-area; **all 4E** + S30/10-mode)                  | `FUN_004b2af0` (255-area; **S30 only**)                     |
| --------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------- |
| decompile                               | `functions/0x4ac9f0.c` (34 KB)                                      | `DoorKing32.exe.c` line 123351                              |
| names length field                      | `0xb1`                                                              | `0x2c4`                                                     |
| cards length                            | `0xb2` = 32000 (IP/network flag `0xab` only)                        | `0x2c8` = 32000 (flag `0x2ac`)                              |
| phone length                            | `0xb3` = `0x7580` (30080)                                           | `0x2cc` = `0x7580`                                          |
| names buffer / FF-fill                  | `0xb5`, line 133                                                    | `0x2d4`                                                     |
| phone buffer / FF-fill                  | `0xb6`, line 134                                                    | `0x2d8`                                                     |
| .MAP byte arrays (size>>7)              | `0xa1` (cards), `0xa2` (names), `0xa3` (phone)                      | `0x284`, `0x288`, `0x28c`                                   |
| CPtrArray ×512 (`0x200`)                | `0x39`, `0x3e` (lines 70–71)                                        | `0xe4`, `0xf8`                                              |
| CByteArray sized 10000                  | `0xa4` (lines 220–221)                                              | `0x290`                                                     |
| middle pointer slot                     | base+`0xF8`, MSB-first, base `0xF80` (`local_28 = 0xf80`, line 143) | same (`0x268 = 0x2d4 + 0xf80`)                              |
| `0x1380` `0xFF` EEPROM gap pad (4992 B) | `memset(0xFF)` in IP `TMP.BIN` path (`FUN_004ac9f0:119925`)         | `memset(0xFF)` in IP `TMP.BIN` path (`FUN_004b2af0:124138`) |

Same 20-byte names entries, same capacities, same map granularity (1 byte per 128 bytes of
buffer). Nothing about the 4E changes alignment — it changes nothing at all.

## 3. The fork that _does_ matter: TRANSPORT, not series, not mode

The 10-AC packer (`FUN_004ac9f0`) keys `names.bin` geometry off the transport string (`"DKS Data over IP"` /
`"DKS VoIP Voice + Data"` → IP flag `0xaa` = 1), whereas the 255-AC packer (`FUN_004b2af0`) **unconditionally**
uses `64,000 B` / dir `@0xF80` regardless of transport (`DoorKing32.exe.c:123452, 123552`):

| transport                    | 10-AC `names.bin` length | 10-AC directory base | 255-AC (`FUN_004b2af0`)          | evidence                                                                                                                  |
| ---------------------------- | ------------------------ | -------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| DKS Data over IP / VoIP      | `0xFA00` (64000)         | `0xF80` (3968)       | `0xFA00` / `0xF80`               | `0x4ac9f0.c` lines 106–108 (`0xb1 = 64000`) and **214–219** (`0x9a = 0xb5 + 0xf80`); `FUN_004b2af0` L123452/123552        |
| RS232 / modem / DKS Cellular | `0xF680` (63104)         | `0xC00` (3072)       | **`0xFA00` / `0xF80`** (always!) | `0x4ac9f0.c` lines 110–112 (`0xb1 = 0xf680`) and 215 (`0x9a = 0xb5 + 0xc00`); `FUN_004b2af0` has no `0xF680`/`0xC00` path |

Directory max = 3000 entries × 20 B: ends `0xF9E0` (0xF80 base) / `0xF660` (0xC00 base);
both files carry the 32-byte FF tail documented in `BITMAP-VALIDATION.md` §3.

**This resolves the open item 2 in `BITMAP-VALIDATION.md`** ("length is chosen by TRANSPORT, not
area-code mode — OPEN DISCREPANCY"): confirmed for **10-AC mode** (`FUN_004ac9f0`), and it goes
deeper — the _directory base_ is also transport-keyed in 10-AC mode. A 10-area board **over IP
produces 255-style `names.bin` geometry** (`0xFA00`/`0xF80`) while still storing its 10 area codes
at `0x44..0x57` (leaving `0xA41..0xC3E` all `0xFF`) and encoding `phone.bin` in 10-AC BCD. A 255-AC
board (`FUN_004b2af0`) always uses `0xFA00`/`0xF80` on every transport.

### 3.1 Transport restriction for 4E (confirmed in app + binary)

4E boards only support **Modem-to-Modem, IM Server Modem, or RS232** connections (verified in the
app). Binary corroboration:

- Connection types live in a per-board `CStringArray` (doc `+0x89c`, count `+0x8a0`); a new account
  defaults to `"IM Server Modem"` (account-init loop, `DoorKing32.exe.c` ~line 113395).
- Only `"DKS Data over IP"` / `"DKS VoIP Voice + Data"` ever set the IP flag (`0xaa`/`0x2a8` = 1,
  `0x4ac9f0.c` lines 106–108) — none of the three 4E-allowed transports does.
- The full transport set is dispatched consistently elsewhere: connection-settings page (line
  59252+), receive-data spawner `FUN_00436a70` (line 36810+), TMP.BIN vs RCV_OUT.BIN handling
  (~line 75550+), and predicate `FUN_004913a0` (line 105267, true only for RS232 / Network /
  DKS Cellular).

**Consequence for §4:** a 4E can never be pulled over IP, so it always writes the non-IP layout
(names.bin `0xF680`, directory `0xC00`). The over-IP mislabel hazard in `namesLayout()` applies
**only to Series-30 boards** (10-mode over IP); for a 4E, length/directory probing is
unambiguous.

## 4. Implications for `~/doorkings/api/src/board-files.ts`

- `namesLayout(buf, modeHint?)` (`src/board-files.ts:97–108`) handles **10-mode pulls over IP**
  (64,000 B length, entries at `0xF80`) by checking `0x44..0x57` (10-AC table) vs `0xA41..0xC3E`
  (255-AC table) and accepts an optional `modeHint` for images where all area-code slots are empty
  (existing callers invoke `namesLayout(buf)` using the automatic area-code table probe).
- `packFullHttpBin` (`src/board-files.ts:614`) rejects 63,104-byte non-IP `names.bin` buffers
  because `FULLHTTP.BIN` always carries a 64,000-byte `names.bin` regardless of area-code mode.
- Remote-API surface: `StartSessionSeries4e` feeds the same `FUN_004ac9f0` layout as
  `StartSessionSeries30` in 10-mode; there is no 4E-specific bitmap anywhere in the send path.

## 5. Offsets calculator (context)

`FUN_00456dd0` (`functions/0x456dd0.c`), switch on `*(param+0x58)`:
case 0 `n*0x400 + 0x10d80`; case 1 `n*0x400 − 32000 & 0x1ffff`; case 2 (skipped when board
capability char `*(param+0x1d66) == '2'`): `<3 → n<<10`, `<0x3e → (min(n,0x3d)*8+7)*0x80`,
else `(n+0x1b2)*0x80`; case 4 `(*(param+0x1d94)+0x280)*0x400 + *(param+0xa8c)*10`.
Setter pair `FUN_00456d30` writes `0x1d8c`/`0x1d90` from `0x1d98`. No series dependence.

## Bottom line

- 4E vs Series 30: **zero bitmap alignment differences** — same packer, same layout, same maps.
- 4E is 10-area-code-only by construction (dispatcher never offers it 255 mode). User's test ✓.
- 4E is also transport-limited (Modem-to-Modem / IM Server Modem / RS232 only) ⇒ always non-IP
  geometry; the IP-geometry case is Series-30-only.
- **10-AC `names.bin` geometry is transport-keyed** (IP ⇒ `0xFA00`/`0xF80`, non-IP ⇒
  `0xF680`/`0xC00`); **255-AC (`FUN_004b2af0`) is always `0xFA00`/`0xF80`** on every transport,
  settling `BITMAP-VALIDATION.md` item 2.
