const REPLY_CAPACITY = 262144;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function loadBlood(module, exec) {
  let wasm;
  const bytes = (ptr, len) => new Uint8Array(wasm.memory.buffer, ptr >>> 0, len >>> 0);
  const text = (ptr, len) => decoder.decode(bytes(ptr, len));

  const sqlExec = (statementPtr, statementLen, paramsPtr, paramsLen, rowsPtr, rowsLen) => {
    let encoded;
    try {
      const rows = exec(text(statementPtr, statementLen), JSON.parse(text(paramsPtr, paramsLen)));
      encoded = encoder.encode(JSON.stringify(rows));
    } catch (error) {
      console.error("sql failed:", error.message);
      return -1n;
    }
    if (encoded.length > rowsLen >>> 0) return -2n;
    bytes(rowsPtr, rowsLen).set(encoded);
    return BigInt(encoded.length);
  };

  wasm = new WebAssembly.Instance(module, { env: { sql_exec: sqlExec } }).exports;
  wasm.__wasm_call_ctors();

  return {
    handle(request) {
      const input = encoder.encode(request);
      const inputPtr = wasm.blood_alloc(input.length, 16) >>> 0;
      const replyPtr = wasm.blood_alloc(REPLY_CAPACITY, 16) >>> 0;
      if (!inputPtr || !replyPtr) throw new Error("blood_alloc failed");
      bytes(inputPtr, input.length).set(input);
      const length = wasm.handle(inputPtr, input.length, replyPtr, REPLY_CAPACITY);
      const reply = text(replyPtr, length);
      wasm.blood_free(inputPtr, input.length);
      wasm.blood_free(replyPtr, REPLY_CAPACITY);
      return reply;
    },
  };
}
