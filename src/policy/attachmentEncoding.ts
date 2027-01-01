/** RFC 4648 standard alphabet, required padding and zero pad bits.
 * Only the final quartet can have unused bits. A full re-encode would hold a
 * second 11 MiB string for an 8 MiB file while preparing the outgoing POST.
 */
export function base64Size(encoded: string): number | undefined {
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return;
  const tail = encoded.slice(-4);
  if (Buffer.from(tail, "base64").toString("base64") !== tail) return;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return encoded.length / 4 * 3 - padding;
}

/** Only called after checking canonical Base64 and attachment limits. */
export function* attachmentText(encoded: string): Iterable<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const step = 64 * 1024; // whole Base64 quartets
  const bytes = Buffer.allocUnsafe(Math.min(step, encoded.length) / 4 * 3);
  for (let i = 0; i < encoded.length; i += step) {
    const written = bytes.write(encoded.slice(i, i + step), "base64");
    yield decoder.decode(bytes.subarray(0, written), { stream: i + step < encoded.length });
  }
}
