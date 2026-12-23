/**
 * Files of a multipart tool (oneplatform-mcp#27). They arrive as base64 text in
 * the tool arguments and NEVER as a URL or a path: the server downloads nothing
 * and reads nothing from disk. The type is decided by the bytes, not by what the
 * caller declares, and the decoded size of all files together is bounded.
 */
export interface FileRule {
  maxItems: number;
  maxTotalBytes: number;
}

export class UploadRejected extends Error {}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff]);

const SIGNATURES: ReadonlyArray<{type: string; extension: string; matches: (bytes: Buffer) => boolean}> = [
  {type: 'image/jpeg', extension: 'jpg', matches: (b) => b.subarray(0, 3).equals(JPEG)},
  {type: 'image/png', extension: 'png', matches: (b) => b.subarray(0, 8).equals(PNG)},
  {type: 'image/webp', extension: 'webp', matches: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'},
];

export interface Upload {
  filename: string;
  type: string;
  bytes: Buffer;
}

const decodedLength = (text: string): number => Math.floor((text.replace(/=+$/, '').length * 3) / 4);

export function decodeUploads(name: string, value: unknown, rule: FileRule): Upload[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > rule.maxItems) {
    throw new UploadRejected(`"${name}" takes a list of 1 to ${rule.maxItems} files, each one as base64 text.`);
  }
  let total = 0;
  return value.map((item: unknown, index) => {
    const where = `"${name}" file ${index + 1}`;
    if (typeof item !== 'string' || item.length % 4 !== 0 || !BASE64.test(item)) {
      throw new UploadRejected(`${where} is not base64 text. Send the file content itself: URLs, paths and data: prefixes are not accepted.`);
    }
    // Checked before decoding, so an oversized value never allocates its bytes.
    total += decodedLength(item);
    if (total > rule.maxTotalBytes) {
      throw new UploadRejected(`"${name}" is over ${rule.maxTotalBytes / (1024 * 1024)} MB in total.`);
    }
    const bytes = Buffer.from(item, 'base64');
    const found = SIGNATURES.find((s) => s.matches(bytes));
    if (!found) throw new UploadRejected(`${where} is not a JPEG, PNG or WebP image.`);
    return {filename: `${name}-${index + 1}.${found.extension}`, type: found.type, bytes};
  });
}

/** The multipart body: text fields as given, files decoded and checked. */
export function formData(fields: Record<string, unknown>, rules: Record<string, FileRule>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    const rule = rules[name];
    if (!rule) {
      form.append(name, String(value));
      continue;
    }
    const uploads = decodeUploads(name, value, rule);
    // The base64 text is as large as the files: drop it once decoded.
    (value as unknown[]).fill('');
    for (const upload of uploads) {
      form.append(name, new Blob([new Uint8Array(upload.bytes.buffer as ArrayBuffer, upload.bytes.byteOffset, upload.bytes.length)], {type: upload.type}), upload.filename);
    }
  }
  return form;
}
