
const DEFAULT_TTS_RATE = 0.95;
const MIN_TTS_RATE = 0.5;
const MAX_TTS_RATE = 1.5;

/**
 * @typedef {"STARTED" | "STOPPED" | "UNSUPPORTED" | "INVALID_INPUT" | "PLAYBACK_ERROR"} SpeechStatus
 */

/**
 * @typedef {Object} SpeechActionResult
 * @property {boolean} ok - 요청 성공 여부
 * @property {SpeechStatus} status - 결과 상태 코드
 * @property {string} message - 상태 설명 또는 오류 메시지
 */

/**
 * Web Speech API(speechSynthesis) 기반 영어 발음 재생 서비스입니다.
 * iOS Safari 등 음성 목록이 비동기로 로드되는 브라우저를 위해 voiceschanged 이벤트를 캐싱합니다.
 */
export class SpeechService {
  /**
   * SpeechService 인스턴스를 생성합니다.
   * @param {Object} [dependencies] - 테스트용 의존성 주입 (미지정 시 브라우저 전역 객체 사용)
   * @param {SpeechSynthesis | null} [dependencies.synth] - SpeechSynthesis 인스턴스
   * @param {typeof SpeechSynthesisUtterance | null} [dependencies.UtteranceCtor] - 발화 객체 생성자
   */
  constructor(dependencies = {}) {
    this.synth =
      dependencies.synth !== undefined
        ? dependencies.synth
        : globalThis.speechSynthesis ?? null;
    this.UtteranceCtor =
      dependencies.UtteranceCtor !== undefined
        ? dependencies.UtteranceCtor
        : globalThis.SpeechSynthesisUtterance ?? null;

    /** @type {SpeechSynthesisVoice[]} */
    this.cachedVoices = [];
    this._handleVoicesChanged = () => {
      this.refreshVoices();
    };

    if (this.isSupported()) {
      this.refreshVoices();
      if (typeof this.synth.addEventListener === "function") {
        this.synth.addEventListener("voiceschanged", this._handleVoicesChanged);
      }
    }
  }

  /**
   * 현재 브라우저가 Web Speech TTS를 지원하는지 반환합니다.
   * @returns {boolean} 지원 여부
   */
  isSupported() {
    return Boolean(
      this.synth &&
        typeof this.synth.speak === "function" &&
        typeof this.synth.cancel === "function" &&
        this.UtteranceCtor
    );
  }

  /**
   * 브라우저 음성 목록을 다시 조회해 캐시를 갱신합니다.
   * @returns {SpeechSynthesisVoice[]} 캐시된 전체 음성 목록
   */
  refreshVoices() {
    if (!this.isSupported() || typeof this.synth.getVoices !== "function") {
      return this.cachedVoices;
    }

    const voices = this.synth.getVoices();
    if (Array.isArray(voices) && voices.length > 0) {
      this.cachedVoices = [...voices];
    }
    return this.cachedVoices;
  }

  /**
   * 사용 가능한 영어(en-*) 음성 목록을 en-US 및 로컬 기본 음성 우선으로 정렬해 반환합니다.
   * @returns {SpeechSynthesisVoice[]} 영어 음성 배열
   */
  getEnglishVoices() {
    if (!this.isSupported()) {
      return [];
    }

    this.refreshVoices();
    return this.cachedVoices
      .filter(
        (voice) =>
          typeof voice.lang === "string" &&
          voice.lang.toLowerCase().startsWith("en")
      )
      .sort((a, b) => {
        const aIsUs = a.lang.toLowerCase() === "en-us" ? 0 : 1;
        const bIsUs = b.lang.toLowerCase() === "en-us" ? 0 : 1;
        if (aIsUs !== bIsUs) {
          return aIsUs - bIsUs;
        }
        const aLocal = a.localService ? 0 : 1;
        const bLocal = b.localService ? 0 : 1;
        if (aLocal !== bLocal) {
          return aLocal - bLocal;
        }
        return (a.name || "").localeCompare(b.name || "");
      });
  }

  /**
   * 선호 URI 또는 기본 우선순위에 맞는 영어 음성을 선택합니다.
   * @param {string | null} [preferredVoiceURI] - 선호하는 음성 URI
   * @returns {SpeechSynthesisVoice | null} 선택된 음성 또는 null
   */
  pickPreferredEnglishVoice(preferredVoiceURI = null) {
    const englishVoices = this.getEnglishVoices();
    if (englishVoices.length === 0) {
      return null;
    }

    if (typeof preferredVoiceURI === "string" && preferredVoiceURI.length > 0) {
      const matched = englishVoices.find(
        (voice) =>
          voice.voiceURI === preferredVoiceURI ||
          voice.name === preferredVoiceURI
      );
      if (matched) {
        return matched;
      }
    }

    return englishVoices[0];
  }

  /**
   * 영어 단어나 예문을 음성으로 재생합니다.
   * Safari 자동재생 정책을 준수하기 위해 사용자 이벤트 호출 스택에서 동기적으로 speak()를 실행합니다.
   * @param {string} text - 재생할 영어 문자열
   * @param {Object} [options] - 재생 옵션
   * @param {number} [options.rate] - 재생 속도 (0.5~1.5, 기본값 0.95)
   * @param {string} [options.lang] - 언어 태그 (기본값 "en-US")
   * @param {string | null} [options.voiceURI] - 특정 음성 지정
   * @param {(errorMessage: string) => void} [options.onError] - 비동기 재생 오류 콜백
   * @param {() => void} [options.onEnd] - 발음 종료 콜백
   * @returns {SpeechActionResult} 재생 요청 결과
   * @throws {RangeError} rate가 허용 범위를 벗어날 때 발생
   */
  speak(text, options = {}) {
    const rate = options.rate ?? DEFAULT_TTS_RATE;
    if (
      typeof rate !== "number" ||
      Number.isNaN(rate) ||
      rate < MIN_TTS_RATE ||
      rate > MAX_TTS_RATE
    ) {
      throw new RangeError(
        `TTS 속도(rate)는 ${MIN_TTS_RATE}~${MAX_TTS_RATE} 사이여야 합니다.`
      );
    }

    if (typeof text !== "string" || text.trim() === "") {
      return {
        ok: false,
        status: "INVALID_INPUT",
        message: "발음할 영어 텍스트가 비어 있습니다.",
      };
    }

    if (!this.isSupported()) {
      return {
        ok: false,
        status: "UNSUPPORTED",
        message: "이 브라우저는 음성 발음(Web Speech TTS)을 지원하지 않습니다.",
      };
    }

    if (this.synth.speaking || this.synth.pending) {
      this.synth.cancel();
    }

    try {
      const utterance = new this.UtteranceCtor(text.trim());
      utterance.lang = options.lang ?? "en-US";
      utterance.rate = rate;

      const selectedVoice = this.pickPreferredEnglishVoice(
        options.voiceURI ?? null
      );
      if (selectedVoice) {
        utterance.voice = selectedVoice;
      }

      utterance.onerror = (event) => {
        const errorCode = event?.error ?? "unknown";
        if (errorCode === "canceled" || errorCode === "interrupted") {
          return;
        }
        const message = `음성 재생 중 오류가 발생했습니다 (${errorCode}).`;
        console.error("[TTS Playback Error]", event);
        if (typeof options.onError === "function") {
          options.onError(message);
        }
      };

      if (typeof options.onEnd === "function") {
        utterance.onend = () => options.onEnd();
      }

      this.synth.speak(utterance);
      return {
        ok: true,
        status: "STARTED",
        message: "",
      };
    } catch (error) {
      console.error("[TTS Speak Exception]", error);
      return {
        ok: false,
        status: "PLAYBACK_ERROR",
        message: `발음 재생 요청에 실패했습니다: ${error.message}`,
      };
    }
  }

  /**
   * 현재 재생 중이거나 대기 중인 발음을 즉시 중단합니다.
   * @returns {SpeechActionResult} 중단 결과
   */
  stop() {
    if (!this.isSupported()) {
      return {
        ok: false,
        status: "UNSUPPORTED",
        message: "이 브라우저는 음성 발음(Web Speech TTS)을 지원하지 않습니다.",
      };
    }

    this.synth.cancel();
    return {
      ok: true,
      status: "STOPPED",
      message: "",
    };
  }

  /**
   * voiceschanged 리스너와 현재 재생 중인 음성을 정리합니다.
   * @returns {void}
   */
  dispose() {
    this.stop();
    if (this.synth && typeof this.synth.removeEventListener === "function") {
      this.synth.removeEventListener(
        "voiceschanged",
        this._handleVoicesChanged
      );
    }
  }
}


