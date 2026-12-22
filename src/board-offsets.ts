/**
 * @module src/board-offsets
 *
 * Pure Series-30 / Series-4E `names.bin` byte offset constants shared across leaf modules
 * (`board-profiles.ts`, `gate-settings.ts`, `residents-edit.ts`) without circular imports.
 */
/** `names.bin` byte of the Memory chips setting (`0x00` = no MemPLUS, `0x01` = MemPLUS, `0x05` = Anti-pass back). */
export const MEMORY_CHIPS_OFFSET = 0xfb;
/** Start offset of the 8-line display message/instruction text block in `names.bin`. */
export const DISPLAY_LINES_OFFSET = 0x190;
/** Start offset of the 32-row holiday table (2 bytes per row) in `names.bin`. */
export const HOLIDAY_OFFSET = 0x9c3;
/** Number of holiday rows in `names.bin`. */
export const HOLIDAY_ROWS = 32;
/** Write-only mirror of Relay 1's entry code range "to" value (`FUN_004aad40` / `FUN_004b0020`). */
export const RELAY1_RANGE_TO_MIRROR = 0x13;
