import { validateAppSettings } from "../models/types.js";

const MIN_PIN_LENGTH = 4;
const MAX_PIN_LENGTH = 32;
const DEFAULT_SALT_BYTES = 16;
export const PIN_HASH_VERSION_SHA256 = 1;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

/**
 * 현재 실행 환경에서 히든 메뉴 암호 인증(난수 솔트 생성 및 SHA-256 해시)을 사용할 수 있는지 확인합니다.
 * 보안 컨텍스트(HTTPS/localhost)에서는 Web Crypto(crypto.subtle)를 우선 사용하고,
 * 비보안 HTTP(LAN IP) 환경에서는 crypto.getRandomValues + 내장 SHA-256 폴백으로 동작합니다.
 * @param {Crypto | null | undefined} [cryptoObj] - 점검할 Crypto 객체 (기본값: globalThis.crypto)
 * @returns {boolean} 암호 인증 기능 사용 가능 여부
 */
export function isCryptoAvailable(cryptoObj = globalThis.crypto) {
  return Boolean(
    cryptoObj &&
      typeof cryptoObj.getRandomValues === "function" &&
      typeof TextEncoder === "function"
  );
}

/**
 * Web Crypto SubtleCrypto SHA-256을 직접 사용할 수 있는지 확인합니다.
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체
 * @returns {boolean} subtle.digest 사용 가능 여부
 */
function hasSubtleDigest(cryptoObj = globalThis.crypto) {
  return Boolean(
    cryptoObj &&
      cryptoObj.subtle &&
      typeof cryptoObj.subtle.digest === "function"
  );
}

/**
 * 32비트 정수를 오른쪽으로 비트 순환 회전합니다.
 * @param {number} value - 32비트 정수
 * @param {number} shift - 회전 비트 수
 * @returns {number} 회전된 32비트 정수
 */
function rotr(value, shift) {
  return (value >>> shift) | (value << (32 - shift));
}

/**
 * Web Crypto(crypto.subtle)를 사용할 수 없는 비보안 HTTP(LAN IP) 환경을 위한
 * 순수 JavaScript SHA-256 해시 구현(FIPS 180-4)입니다.
 * @param {Uint8Array} bytes - 해시할 UTF-8 바이트 배열
 * @returns {string} 소문자 64자 16진수 SHA-256 해시
 */
function sha256Hex(bytes) {
  const byteLen = bytes.length;
  const blockCount = Math.ceil((byteLen + 9) / 64);
  const padded = new Uint8Array(blockCount * 64);
  padded.set(bytes);
  padded[byteLen] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(byteLen / 0x20000000);
  const lowBits = (byteLen << 3) >>> 0;
  view.setUint32(padded.length - 8, highBits, false);
  view.setUint32(padded.length - 4, lowBits, false);

  let [h0, h1, h2, h3, h4, h5, h6, h7] = SHA256_INIT;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * 바이트 배열을 소문자 16진수 문자열로 변환합니다.
 * @param {Uint8Array} bytes - 바이트 배열
 * @returns {string} 16진수 문자열
 */
function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 두 문자열을 상수 시간(Constant-Time)으로 비교합니다.
 * @param {string} a - 첫 번째 문자열
 * @param {string} b - 두 번째 문자열
 * @returns {boolean} 일치 여부
 */
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * PIN/암호 입력 형식의 유효성을 검증합니다.
 * @param {string} pin - 검증할 암호 문자열
 * @returns {string} 검증된 암호 문자열
 * @throws {TypeError | RangeError} 문자열이 아니거나 길이·공백 규칙 위반 시 발생
 */
export function validatePinFormat(pin) {
  if (typeof pin !== "string") {
    throw new TypeError("암호는 문자열이어야 합니다.");
  }
  if (pin !== pin.trim()) {
    throw new RangeError("암호 앞뒤에는 공백을 넣을 수 없습니다.");
  }
  if (pin.length < MIN_PIN_LENGTH || pin.length > MAX_PIN_LENGTH) {
    throw new RangeError(
      `암호는 ${MIN_PIN_LENGTH}자 이상 ${MAX_PIN_LENGTH}자 이하로 입력해 주세요.`
    );
  }
  return pin;
}

/**
 * 암호학적으로 안전한 랜덤 솔트(16진수 문자열)를 생성합니다.
 * @param {number} [byteLength] - 솔트 바이트 길이 (기본값: 16)
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체 (기본값: globalThis.crypto)
 * @returns {string} 16진수 솔트 문자열
 * @throws {RangeError | Error} 길이 오류 또는 Web Crypto 미지원 시 발생
 */
export function generateSaltHex(
  byteLength = DEFAULT_SALT_BYTES,
  cryptoObj = globalThis.crypto
) {
  if (!Number.isInteger(byteLength) || byteLength < 8) {
    throw new RangeError("byteLength는 8 이상의 정수여야 합니다.");
  }
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("난수 생성기(crypto.getRandomValues)를 사용할 수 없습니다.");
  }
  const bytes = new Uint8Array(byteLength);
  cryptoObj.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * 솔트와 암호를 결합해 SHA-256 해시(16진수 문자열)를 계산합니다.
 * 보안 컨텍스트에서는 Web Crypto(crypto.subtle.digest)를 사용하고,
 * HTTP(LAN IP) 등 비보안 컨텍스트에서는 내장 순수 JS SHA-256 폴백을 사용합니다.
 * @param {string} pin - 평문 암호
 * @param {string} saltHex - 16진수 솔트 문자열
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체 (기본값: globalThis.crypto)
 * @returns {Promise<string>} SHA-256 해시(64자 hex)
 * @throws {TypeError | Error} 인자 오류 또는 TextEncoder 미지원 시 발생
 */
export async function hashPinWithSalt(
  pin,
  saltHex,
  cryptoObj = globalThis.crypto
) {
  if (typeof pin !== "string" || pin.length === 0) {
    throw new TypeError("해시할 암호가 비어 있습니다.");
  }
  if (typeof saltHex !== "string" || saltHex.length === 0) {
    throw new TypeError("saltHex가 비어 있습니다.");
  }
  if (typeof TextEncoder !== "function") {
    throw new Error("TextEncoder를 지원하지 않는 환경입니다.");
  }

  const encoded = new TextEncoder().encode(`${saltHex}:${pin}`);
  if (hasSubtleDigest(cryptoObj)) {
    const digest = await cryptoObj.subtle.digest("SHA-256", encoded);
    return bytesToHex(new Uint8Array(digest));
  }

  return sha256Hex(encoded);
}

/**
 * 현재 설정에 히든 메뉴 암호가 이미 등록되어 있는지 확인합니다.
 * @param {import("../models/types.js").AppSettings} settings - 앱 설정 객체
 * @returns {boolean} 암호 등록 여부
 */
export function isPinConfigured(settings) {
  if (!settings || typeof settings !== "object") {
    throw new TypeError("settings 객체가 필요합니다.");
  }
  return (
    typeof settings.hiddenPinHash === "string" &&
    settings.hiddenPinHash.length > 0 &&
    typeof settings.hiddenPinSalt === "string" &&
    settings.hiddenPinSalt.length > 0
  );
}

/**
 * 히든 메뉴 암호가 미설정 상태일 때 최초 암호를 등록한 새 설정 객체를 반환합니다.
 * @param {import("../models/types.js").AppSettings} settings - 현재 설정
 * @param {string} newPin - 등록할 암호 (4~32자)
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체 (기본값: globalThis.crypto)
 * @returns {Promise<import("../models/types.js").AppSettings>} 해시·솔트가 반영된 새 설정
 * @throws {Error} 이미 암호가 설정되어 있거나 암호 형식이 잘못되었을 때 발생
 */
export async function setupHiddenPin(
  settings,
  newPin,
  cryptoObj = globalThis.crypto
) {
  if (isPinConfigured(settings)) {
    throw new Error(
      "히든 메뉴 암호가 이미 설정되어 있습니다. 암호 변경 기능을 사용해 주세요."
    );
  }

  const validPin = validatePinFormat(newPin);
  const salt = generateSaltHex(DEFAULT_SALT_BYTES, cryptoObj);
  const hash = await hashPinWithSalt(validPin, salt, cryptoObj);

  return validateAppSettings({
    ...settings,
    hiddenPinSalt: salt,
    hiddenPinHash: hash,
    hiddenPinHashVersion: PIN_HASH_VERSION_SHA256,
  });
}

/**
 * 입력된 암호가 저장된 해시와 일치하는지 검증합니다.
 * @param {import("../models/types.js").AppSettings} settings - 현재 설정
 * @param {string} inputPin - 사용자가 입력한 암호
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체 (기본값: globalThis.crypto)
 * @returns {Promise<{ verified: boolean, reason: string }>} 검증 결과
 * @throws {Error} 암호가 아직 설정되지 않았거나 해시 환경 미지원 시 발생
 */
export async function verifyHiddenPin(
  settings,
  inputPin,
  cryptoObj = globalThis.crypto
) {
  if (!isPinConfigured(settings)) {
    throw new Error("히든 메뉴 암호가 아직 설정되지 않았습니다.");
  }

  if (typeof inputPin !== "string" || inputPin.length === 0) {
    return {
      verified: false,
      reason: "암호를 입력해 주세요.",
    };
  }

  const hashVersion = settings.hiddenPinHashVersion ?? PIN_HASH_VERSION_SHA256;
  if (hashVersion !== PIN_HASH_VERSION_SHA256) {
    throw new RangeError(`지원하지 않는 PIN 해시 버전입니다: ${String(hashVersion)}`);
  }

  const computedHash = await hashPinWithSalt(
    inputPin,
    settings.hiddenPinSalt,
    cryptoObj
  );
  const matched = timingSafeEqual(computedHash, settings.hiddenPinHash);

  return {
    verified: matched,
    reason: matched ? "" : "암호가 일치하지 않습니다.",
  };
}

/**
 * 기존 암호를 확인한 뒤 새로운 솔트와 해시로 암호를 변경합니다.
 * @param {import("../models/types.js").AppSettings} settings - 현재 설정
 * @param {string} currentPin - 기존 암호
 * @param {string} newPin - 새 암호 (4~32자)
 * @param {Crypto | null | undefined} [cryptoObj] - Crypto 객체 (기본값: globalThis.crypto)
 * @returns {Promise<import("../models/types.js").AppSettings>} 새 암호가 반영된 설정
 * @throws {Error} 기존 암호가 틀리거나 새 암호 형식이 잘못되었을 때 발생
 */
export async function changeHiddenPin(
  settings,
  currentPin,
  newPin,
  cryptoObj = globalThis.crypto
) {
  const verification = await verifyHiddenPin(settings, currentPin, cryptoObj);
  if (!verification.verified) {
    throw new Error("현재 암호가 일치하지 않아 변경할 수 없습니다.");
  }

  const validNewPin = validatePinFormat(newPin);
  const newSalt = generateSaltHex(DEFAULT_SALT_BYTES, cryptoObj);
  const newHash = await hashPinWithSalt(validNewPin, newSalt, cryptoObj);

  return validateAppSettings({
    ...settings,
    hiddenPinSalt: newSalt,
    hiddenPinHash: newHash,
    hiddenPinHashVersion: PIN_HASH_VERSION_SHA256,
  });
}

