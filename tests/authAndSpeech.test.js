
import {
  MAX_PIN_FAILED_ATTEMPTS,
  PIN_HASH_VERSION_PBKDF2,
  PIN_HASH_VERSION_SHA256,
  changeHiddenPin,
  getPinLockoutStatus,
  getPinSecurityWarning,
  hashPinPbkdf2,
  hashPinWithSalt,
  isCryptoAvailable,
  isPinConfigured,
  isSecurePinContext,
  setupHiddenPin,
  validatePinFormat,
  verifyHiddenPin,
} from "../src/core/hiddenAuth.js";
import { SpeechService } from "../src/core/speechService.js";
import { createDefaultSettings } from "../src/models/types.js";
import { VocaRepository, deleteIndexedDb } from "../src/storage/db.js";
import {
  assertEqual,
  assertThrows,
  assertTrue,
} from "./assert.js";

const AUTH_TEST_DB = "vocaquest_auth_test_db";

/**
 * 비동기 예외 발생을 검증합니다.
 * @param {() => Promise<unknown>} asyncFn - 실행할 비동기 함수
 * @param {Function} [ExpectedError] - 기대 예외 클래스
 * @returns {Promise<Error>} 발생한 예외
 */
async function assertRejects(asyncFn, ExpectedError = Error) {
  let caught = null;
  try {
    await asyncFn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error("예상된 비동기 예외가 발생하지 않았습니다.");
  }
  if (ExpectedError && !(caught instanceof ExpectedError)) {
    throw new Error(
      `비동기 예외 타입 불일치 (기대: ${ExpectedError.name}, 실제: ${caught.constructor.name})`
    );
  }
  return caught;
}

/**
 * Unit 5 인증 및 TTS 서비스 테스트를 러너에 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerAuthAndSpeechTests(runner) {
  runner.test("hiddenAuth: PIN 미설정 상태 분기 및 형식 검증", async () => {
    const defaults = createDefaultSettings();
    assertEqual(isPinConfigured(defaults), false);

    await assertRejects(() => verifyHiddenPin(defaults, "1234"), Error);

    assertThrows(() => validatePinFormat("12345"), RangeError);
    assertThrows(() => validatePinFormat(" 123456 "), RangeError);
    assertEqual(validatePinFormat("258012"), "258012");
  });

  if (isCryptoAvailable()) {
    runner.test("hiddenAuth: 최초 PIN 등록(PBKDF2 v2) → 오입력 거부 → 정상 PIN 통과 → 암호 변경", async () => {
      const defaults = createDefaultSettings();
      const configured = await setupHiddenPin(defaults, "482910");

      assertEqual(isPinConfigured(configured), true);
      assertEqual(configured.hiddenPinHashVersion, PIN_HASH_VERSION_PBKDF2);
      assertTrue(
        configured.hiddenPinHash !== "482910",
        "원본 PIN이 평문으로 저장되면 안 됨"
      );
      assertTrue(
        configured.hiddenPinHash.length === 64,
        "PBKDF2-SHA256 64자 hex 해시 길이 확인"
      );

      await assertRejects(() => setupHiddenPin(configured, "999999"), Error);

      const wrongRes = await verifyHiddenPin(configured, "000000");
      assertEqual(wrongRes.verified, false);
      assertTrue(wrongRes.reason.length > 0);
      assertEqual(wrongRes.updatedSettings.hiddenPinFailedAttempts, 1);

      const emptyRes = await verifyHiddenPin(configured, "");
      assertEqual(emptyRes.verified, false);

      const okRes = await verifyHiddenPin(
        wrongRes.updatedSettings,
        "482910"
      );
      assertEqual(okRes.verified, true);
      assertEqual(okRes.reason, "");
      assertEqual(okRes.updatedSettings.hiddenPinFailedAttempts, 0);

      await assertRejects(
        () => changeHiddenPin(configured, "000000", "777711"),
        Error
      );

      const changed = await changeHiddenPin(configured, "482910", "777711");
      assertTrue(changed.hiddenPinSalt !== configured.hiddenPinSalt);
      assertEqual(changed.hiddenPinHashVersion, PIN_HASH_VERSION_PBKDF2);
      assertEqual((await verifyHiddenPin(changed, "482910")).verified, false);
      assertEqual((await verifyHiddenPin(changed, "777711")).verified, true);
    });

    if (typeof indexedDB !== "undefined") {
      runner.test("hiddenAuth + IndexedDB: PIN 저장 후 DB 재연결 시 검증 유지", async () => {
        await deleteIndexedDb(AUTH_TEST_DB);
        const repo1 = new VocaRepository(AUTH_TEST_DB);
        const initial = await repo1.getSettings();
        const withPin = await setupHiddenPin(initial, "202601");
        await repo1.saveSettings(withPin);
        repo1.close();

        const repo2 = new VocaRepository(AUTH_TEST_DB);
        const loaded = await repo2.getSettings();
        assertEqual(isPinConfigured(loaded), true);
        assertEqual(loaded.hiddenPinHashVersion, PIN_HASH_VERSION_PBKDF2);
        assertEqual((await verifyHiddenPin(loaded, "202601")).verified, true);
        assertEqual((await verifyHiddenPin(loaded, "123456")).verified, false);
        repo2.close();
      });
    }
  }

  runner.test("hiddenAuth (HTTP LAN 폴백 & PBKDF2 호환): 구 PIN 로그인 자동 재해시, 실패 잠금, 비보안 HTTP 경고", async () => {
    assertEqual(isCryptoAvailable(null), false);
    assertEqual(isCryptoAvailable({}), false);

    // 비보안 HTTP 경고 vs 보안 컨텍스트 확인
    assertEqual(
      isSecurePinContext({ protocol: "https:", hostname: "example.com" }, false),
      true
    );
    assertEqual(
      isSecurePinContext({ protocol: "http:", hostname: "localhost" }, true),
      true
    );
    assertEqual(
      isSecurePinContext({ protocol: "http:", hostname: "192.168.0.10" }, false),
      false
    );
    assertEqual(
      getPinSecurityWarning({ protocol: "https:", hostname: "example.com" }, true),
      ""
    );
    assertTrue(
      getPinSecurityWarning({ protocol: "http:", hostname: "192.168.0.10" }, false).includes("비보안 HTTP")
    );

    // HTTP(LAN IP) 환경 시뮬레이션: getRandomValues만 있고 subtle은 undefined
    const lanHttpCrypto =
      globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function"
        ? {
            getRandomValues: (arr) => globalThis.crypto.getRandomValues(arr),
          }
        : {
            getRandomValues: (arr) => {
              for (let i = 0; i < arr.length; i += 1) {
                arr[i] = (i * 37 + 13) & 0xff;
              }
              return arr;
            },
          };

    assertEqual(isCryptoAvailable(lanHttpCrypto), true);

    // 표준 SHA-256 테스트 벡터 검증: SHA-256("00:abc")
    const vectorHash = await hashPinWithSalt("abc", "00", lanHttpCrypto);
    assertEqual(
      vectorHash,
      "ca2927b9a1b4427bc9ddf869581ef6475584c83674298f035c8ae6019b36fd6f",
      "내장 SHA-256 폴백 해시가 표준 벡터와 일치해야 함"
    );

    const defaults = createDefaultSettings();
    const configured = await setupHiddenPin(defaults, "482910", lanHttpCrypto);
    assertEqual(isPinConfigured(configured), true);
    assertEqual(configured.hiddenPinHashVersion, PIN_HASH_VERSION_PBKDF2);
    assertEqual(configured.hiddenPinHash.length, 64);

    // 구 v1 SHA-256(4자 PIN) 로그인 시 검증 통과 + PBKDF2(v2) 자동 재해시 확인
    const legacySalt = "0123456789abcdef0123456789abcdef";
    const legacyHash = await hashPinWithSalt("4829", legacySalt, lanHttpCrypto);
    const legacySettings = createDefaultSettings({
      hiddenPinSalt: legacySalt,
      hiddenPinHash: legacyHash,
    });
    assertEqual(legacySettings.hiddenPinHashVersion, PIN_HASH_VERSION_SHA256);

    const legacyVerify = await verifyHiddenPin(
      legacySettings,
      "4829",
      lanHttpCrypto
    );
    assertEqual(legacyVerify.verified, true);
    assertEqual(legacyVerify.rehashed, true);
    assertEqual(
      legacyVerify.updatedSettings.hiddenPinHashVersion,
      PIN_HASH_VERSION_PBKDF2
    );
    assertEqual(
      (await verifyHiddenPin(legacyVerify.updatedSettings, "4829", lanHttpCrypto)).verified,
      true
    );

    // 실패 횟수 누적 및 잠금 테스트 (5회 실패 시 잠금, 만료 후 해제)
    let state = configured;
    const t0 = 1_700_000_000_000;
    for (let attempt = 1; attempt <= MAX_PIN_FAILED_ATTEMPTS; attempt += 1) {
      const failRes = await verifyHiddenPin(state, "000000", lanHttpCrypto, {
        nowMs: t0,
      });
      assertEqual(failRes.verified, false);
      state = failRes.updatedSettings;
      if (attempt < MAX_PIN_FAILED_ATTEMPTS) {
        assertEqual(failRes.locked, false);
      } else {
        assertEqual(failRes.locked, true);
      }
    }
    assertEqual(getPinLockoutStatus(state, t0 + 1000).locked, true);
    const blockedRes = await verifyHiddenPin(state, "482910", lanHttpCrypto, {
      nowMs: t0 + 1000,
    });
    assertEqual(blockedRes.verified, false, "잠금 중에는 정입력도 거부되어야 함");
    assertEqual(blockedRes.locked, true);

    const unlockedAfterWait = await verifyHiddenPin(
      state,
      "482910",
      lanHttpCrypto,
      { nowMs: t0 + 120_000 }
    );
    assertEqual(unlockedAfterWait.verified, true);
    assertEqual(unlockedAfterWait.updatedSettings.hiddenPinFailedAttempts, 0);
    assertEqual(unlockedAfterWait.updatedSettings.hiddenPinLockedUntil, null);

    // Web Crypto PBKDF2와 순수 JS PBKDF2 교차 검증
    if (globalThis.crypto?.subtle?.deriveBits) {
      const fixedSalt = "0123456789abcdef0123456789abcdef";
      for (const pin of ["123456", "한글암호🔐!"]) {
        const subtlePbkdf2 = await hashPinPbkdf2(
          pin,
          fixedSalt,
          globalThis.crypto,
          1000
        );
        const fallbackPbkdf2 = await hashPinPbkdf2(
          pin,
          fixedSalt,
          lanHttpCrypto,
          1000
        );
        assertEqual(
          fallbackPbkdf2,
          subtlePbkdf2,
          `폴백 PBKDF2와 Web Crypto PBKDF2 일치 확인 (${pin})`
        );
      }

      const subtleConfigured = await setupHiddenPin(defaults, "258012");
      assertEqual(
        (await verifyHiddenPin(subtleConfigured, "258012", lanHttpCrypto)).verified,
        true
      );
    }
  });

  runner.test("SpeechService: 미지원 환경 상태 코드 반환 및 잘못된 속도 거부", () => {
    const unsupported = new SpeechService({
      synth: null,
      UtteranceCtor: null,
    });
    assertEqual(unsupported.isSupported(), false);

    const res = unsupported.speak("apple");
    assertEqual(res.ok, false);
    assertEqual(res.status, "UNSUPPORTED");
    assertEqual(unsupported.stop().status, "UNSUPPORTED");

    assertThrows(() => unsupported.speak("apple", { rate: 2.0 }), RangeError);
  });

  runner.test("SpeechService: voiceschanged 비동기 음성 로딩 캐싱 및 dispose 정리", () => {
    let availableVoices = [];
    /** @type {Record<string, Function[]>} */
    const listeners = {};
    let cancelCalls = 0;

    class FakeUtterance {
      constructor(text) {
        this.text = text;
        this.voice = null;
        this.lang = "";
        this.rate = 1;
        this.onerror = null;
      }
    }

    const fakeSynth = {
      speaking: false,
      pending: false,
      getVoices() {
        return availableVoices;
      },
      addEventListener(name, fn) {
        listeners[name] = listeners[name] || [];
        listeners[name].push(fn);
      },
      removeEventListener(name, fn) {
        listeners[name] = (listeners[name] || []).filter((f) => f !== fn);
      },
      speak(utt) {
        this.lastUtterance = utt;
      },
      cancel() {
        cancelCalls += 1;
      },
    };

    const service = new SpeechService({
      synth: fakeSynth,
      UtteranceCtor: FakeUtterance,
    });

    // 초기에는 빈 배열이어도 이후 voiceschanged 이벤트로 캐싱되어야 함
    assertEqual(service.getEnglishVoices().length, 0);

    availableVoices = [
      { name: "Samantha", lang: "en-US", localService: true, voiceURI: "sam" },
    ];
    for (const fn of listeners.voiceschanged || []) {
      fn();
    }

    // getVoices가 일시적으로 빈 배열을 반환해도 캐시된 음성이 유지되어야 함
    availableVoices = [];
    assertEqual(service.getEnglishVoices().length, 1);

    service.speak("hello");
    assertEqual(fakeSynth.lastUtterance.voice.name, "Samantha");

    service.dispose();
    assertEqual((listeners.voiceschanged || []).length, 0);
    assertEqual(cancelCalls, 1);
  });

  runner.test("SpeechService: 영어 음성 선택, 중복 재생 방지(cancel), 오류 콜백 전파", () => {
    /** @type {Array<{ text: string, lang: string, rate: number, voice: unknown, onerror?: Function }>} */
    const spokenUtterances = [];
    let cancelCount = 0;

    class FakeUtterance {
      constructor(text) {
        this.text = text;
        this.lang = "";
        this.rate = 1;
        this.voice = null;
        this.onerror = null;
        this.onend = null;
      }
    }

    const fakeSynth = {
      speaking: false,
      pending: false,
      getVoices() {
        return [
          { name: "Yuna", lang: "ko-KR", localService: true, voiceURI: "yuna" },
          {
            name: "Daniel",
            lang: "en-GB",
            localService: true,
            voiceURI: "daniel",
          },
          {
            name: "Samantha",
            lang: "en-US",
            localService: true,
            voiceURI: "samantha",
          },
        ];
      },
      speak(utterance) {
        this.speaking = true;
        spokenUtterances.push(utterance);
      },
      cancel() {
        cancelCount += 1;
        this.speaking = false;
        this.pending = false;
      },
    };

    const service = new SpeechService({
      synth: fakeSynth,
      UtteranceCtor: FakeUtterance,
    });

    assertEqual(service.isSupported(), true);

    const blankRes = service.speak("   ");
    assertEqual(blankRes.ok, false);
    assertEqual(blankRes.status, "INVALID_INPUT");

    const firstRes = service.speak("achieve", { rate: 0.9 });
    assertEqual(firstRes.ok, true);
    assertEqual(firstRes.status, "STARTED");
    assertEqual(cancelCount, 0);
    assertEqual(spokenUtterances[0].voice.name, "Samantha");
    assertEqual(spokenUtterances[0].rate, 0.9);

    let capturedError = "";
    const secondRes = service.speak("take care of", {
      onError: (msg) => {
        capturedError = msg;
      },
    });
    assertEqual(secondRes.ok, true);
    assertEqual(cancelCount, 1);
    assertEqual(spokenUtterances[1].text, "take care of");

    spokenUtterances[1].onerror({ error: "canceled" });
    assertEqual(capturedError, "");
    spokenUtterances[1].onerror({ error: "audio-busy" });
    assertTrue(capturedError.includes("audio-busy"));

    const stopRes = service.stop();
    assertEqual(stopRes.ok, true);
    assertEqual(stopRes.status, "STOPPED");
    assertEqual(cancelCount, 2);
  });

  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    runner.test("SpeechService: 현재 브라우저 Web Speech API 객체 점검", () => {
      const realService = new SpeechService();
      assertEqual(realService.isSupported(), true);
      const voices = realService.getEnglishVoices();
      assertTrue(Array.isArray(voices), "음성 목록이 배열이어야 함");
      realService.dispose();
    });
  }
}


