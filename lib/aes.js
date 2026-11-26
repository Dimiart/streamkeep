// Decrypts HLS segments encrypted with AES-128 (CBC, PKCS#7).
// This is standard stream encryption where the site itself serves the key.
// DRM (SAMPLE-AES, Widevine, FairPlay) is not supported.

export async function importKey(rawKey) {
  if (rawKey.byteLength !== 16) throw new Error("bad-key-length");
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, ["decrypt"]);
}

export async function decryptSegment(cryptoKey, iv, data) {
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, data);
  return new Uint8Array(plain);
}
