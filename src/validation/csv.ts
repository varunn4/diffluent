/**
 * RFC 4180 CSV parser (no dependency). Supports:
 *  - quoted fields with embedded commas, CR/LF line breaks and escaped quotes ("");
 *  - CRLF, LF or CR record separators; a UTF-8 BOM; a trailing newline;
 *  - blank records are skipped (a record with one empty unquoted field).
 * Unquoted fields are trimmed; quoted fields keep their content exactly.
 * Errors (unterminated quote, text after a closing quote) are reported per record, with the
 * record number counted from 1 = header, so the caller can quarantine that row only.
 */
export interface CsvRecord {
  /** 1-based record number (1 = header), counting non-blank records only. */
  readonly recordNumber: number;
  /** Physical line on which the record starts (1-based). */
  readonly line: number;
  readonly fields: readonly string[];
}

export interface CsvParseError {
  readonly recordNumber: number;
  readonly line: number;
  readonly message: string;
}

export interface CsvParseResult {
  readonly records: readonly CsvRecord[];
  readonly errors: readonly CsvParseError[];
}

/** Hard limits that keep a single upload inside the Forge function budget. */
export const CSV_MAX_BYTES = 5_000_000;
export const CSV_MAX_FIELD_CHARS = 10_000;

export function parseCsv(text: string): CsvParseResult {
  if (typeof text !== 'string') return { records: [], errors: [{ recordNumber: 0, line: 0, message: 'CSV content must be text.' }] };
  if (text.length > CSV_MAX_BYTES) return { records: [], errors: [{ recordNumber: 0, line: 0, message: `CSV content exceeds ${CSV_MAX_BYTES} characters.` }] };
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records: CsvRecord[] = [];
  const errors: CsvParseError[] = [];
  let line = 1;
  let i = 0;
  let recordNumber = 0;
  const n = src.length;

  while (i < n) {
    const startLine = line;
    const fields: string[] = [];
    const quotedFlags: boolean[] = [];
    let error: string | null = null;
    let endOfRecord = false;

    while (!endOfRecord) {
      let value = '';
      let quoted = false;
      if (src[i] === '"') {
        quoted = true;
        i++;
        let closed = false;
        while (i < n) {
          const c = src[i]!;
          if (c === '"') {
            if (src[i + 1] === '"') {
              value += '"';
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          if (c === '\n' || (c === '\r' && src[i + 1] !== '\n')) line++;
          value += c;
          i++;
        }
        if (!closed) {
          error = 'Unterminated quoted field.';
          i = n;
        } else {
          // Only spaces/tabs may follow a closing quote before the separator.
          while (i < n && (src[i] === ' ' || src[i] === '\t')) i++;
          if (i < n && src[i] !== ',' && src[i] !== '\n' && src[i] !== '\r') {
            error = 'Unexpected text after a closing quote.';
            while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
          }
        }
      } else {
        const start = i;
        while (i < n && src[i] !== ',' && src[i] !== '\n' && src[i] !== '\r') {
          if (src[i] === '"' && error === null) error = 'A quote inside an unquoted field must be escaped by quoting the whole field.';
          i++;
        }
        value = src.slice(start, i).trim();
      }
      if (value.length > CSV_MAX_FIELD_CHARS && error === null) error = `A field exceeds ${CSV_MAX_FIELD_CHARS} characters.`;
      fields.push(value);
      quotedFlags.push(quoted);

      if (i >= n) {
        endOfRecord = true;
      } else if (src[i] === ',') {
        i++;
        if (i >= n) {
          fields.push('');
          quotedFlags.push(false);
          endOfRecord = true;
        }
      } else {
        // record separator: CRLF, LF or CR
        if (src[i] === '\r' && src[i + 1] === '\n') i += 2;
        else i++;
        line++;
        endOfRecord = true;
      }
    }

    const blank = fields.length === 1 && fields[0] === '' && !quotedFlags[0];
    if (blank && error === null) continue;
    recordNumber++;
    if (error !== null) {
      errors.push({ recordNumber, line: startLine, message: error });
      continue;
    }
    records.push({ recordNumber, line: startLine, fields });
  }
  return { records, errors };
}
