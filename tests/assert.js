/**
 * @typedef {Object} TestCaseResult
 * @property {string} name - 테스트 케이스 이름
 * @property {boolean} passed - 성공 여부
 * @property {Error | null} error - 실패 시 발생한 오류
 * @property {number} durationMs - 실행 시간(ms)
 */

/**
 * 두 값의 깊은 동등성을 비교합니다.
 * @param {unknown} actual - 실제 값
 * @param {unknown} expected - 기대 값
 * @returns {boolean} 동등 여부
 */
function isDeepEqual(actual, expected) {
  if (Object.is(actual, expected)) {
    return true;
  }

  if (
    actual === null ||
    expected === null ||
    typeof actual !== "object" ||
    typeof expected !== "object"
  ) {
    return false;
  }

  if (Array.isArray(actual) !== Array.isArray(expected)) {
    return false;
  }

  if (Array.isArray(actual)) {
    if (actual.length !== expected.length) {
      return false;
    }
    for (let i = 0; i < actual.length; i += 1) {
      if (!isDeepEqual(actual[i], expected[i])) {
        return false;
      }
    }
    return true;
  }

  const keysActual = Object.keys(actual);
  const keysExpected = Object.keys(expected);
  if (keysActual.length !== keysExpected.length) {
    return false;
  }

  for (const key of keysActual) {
    if (
      !Object.prototype.hasOwnProperty.call(expected, key) ||
      !isDeepEqual(actual[key], expected[key])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 조건이 참인지 검증합니다.
 * @param {boolean} condition - 검증할 조건
 * @param {string} [message] - 실패 시 메시지
 * @returns {void}
 * @throws {Error} 조건이 참이 아닐 때 발생
 */
export function assertTrue(condition, message = "조건이 참이 아닙니다.") {
  if (condition !== true) {
    throw new Error(message);
  }
}

/**
 * 두 값이 엄격히(Object.is) 일치하는지 검증합니다.
 * @param {unknown} actual - 실제 값
 * @param {unknown} expected - 기대 값
 * @param {string} [message] - 실패 시 접두 메시지
 * @returns {void}
 * @throws {Error} 값이 일치하지 않을 때 발생
 */
export function assertEqual(actual, expected, message = "값이 일치하지 않습니다.") {
  if (!Object.is(actual, expected)) {
    throw new Error(
      `${message} (기대값: ${JSON.stringify(expected)}, 실제값: ${JSON.stringify(actual)})`
    );
  }
}

/**
 * 두 객체 또는 배열이 구조적으로 일치하는지 검증합니다.
 * @param {unknown} actual - 실제 값
 * @param {unknown} expected - 기대 값
 * @param {string} [message] - 실패 시 접두 메시지
 * @returns {void}
 * @throws {Error} 구조가 일치하지 않을 때 발생
 */
export function assertDeepEqual(actual, expected, message = "객체 구조가 일치하지 않습니다.") {
  if (!isDeepEqual(actual, expected)) {
    throw new Error(
      `${message} (기대값: ${JSON.stringify(expected)}, 실제값: ${JSON.stringify(actual)})`
    );
  }
}

/**
 * 동기 함수 호출 시 기대한 예외가 발생하는지 검증합니다.
 * @param {() => unknown} fn - 실행할 함수
 * @param {Function} [ExpectedError] - 기대하는 Error 생성자
 * @param {string} [message] - 실패 시 메시지
 * @returns {Error} 발생한 예외 객체
 * @throws {Error} 예외가 발생하지 않거나 타입이 다를 때 발생
 */
export function assertThrows(
  fn,
  ExpectedError = Error,
  message = "예상된 예외가 발생하지 않았습니다."
) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }

  if (!caught) {
    throw new Error(message);
  }
  if (ExpectedError && !(caught instanceof ExpectedError)) {
    throw new Error(
      `예외 타입 불일치 (기대: ${ExpectedError.name}, 실제: ${caught.constructor.name}: ${caught.message})`
    );
  }
  return caught;
}

/**
 * 테스트 케이스를 등록하고 순차 실행하는 경량 러너 클래스입니다.
 */
export class TestRunner {
  constructor() {
    /** @type {Array<{name: string, fn: () => (void | Promise<void>)}>} */
    this.cases = [];
  }

  /**
   * 단위 테스트 케이스를 등록합니다.
   * @param {string} name - 테스트 이름
   * @param {() => (void | Promise<void>)} fn - 테스트 본문 (동기/비동기)
   * @returns {void}
   */
  test(name, fn) {
    if (typeof name !== "string" || name.trim() === "") {
      throw new TypeError("테스트 이름은 비어 있을 수 없습니다.");
    }
    if (typeof fn !== "function") {
      throw new TypeError("테스트 본문은 함수여야 합니다.");
    }
    this.cases.push({ name, fn });
  }

  /**
   * 등록된 모든 테스트를 실행하고 결과를 반환합니다.
   * @returns {Promise<{passedCount: number, failedCount: number, results: TestCaseResult[]}>} 실행 요약
   */
  async runAll() {
    /** @type {TestCaseResult[]} */
    const results = [];
    let passedCount = 0;
    let failedCount = 0;

    for (const testCase of this.cases) {
      const start = performance.now();
      try {
        await testCase.fn();
        passedCount += 1;
        results.push({
          name: testCase.name,
          passed: true,
          error: null,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
        });
      } catch (error) {
        failedCount += 1;
        results.push({
          name: testCase.name,
          passed: false,
          error: error instanceof Error ? error : new Error(String(error)),
          durationMs: Math.round((performance.now() - start) * 100) / 100,
        });
      }
    }

    return { passedCount, failedCount, results };
  }
}

