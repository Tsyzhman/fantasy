/** @spec spec://modules/machete/FEAT-001-global-ranking-strategy#forecast-input-readiness */
export async function boundedText(response: Response, maxBytes: number) {
  if (!response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("SIZE");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length).toString("utf8");
      length += value.byteLength;
      if (length > maxBytes) throw new Error("SIZE");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
