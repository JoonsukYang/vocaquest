import {
  buildVocabularyMatchKey,
  createStageRecord,
  createVocabularyItem,
} from "../models/types.js";

const DEFAULT_STAGE_SIZE = 10;
const RECOMMENDED_ITEMS_PER_DAY = 30;
export const MAX_CSV_BYTES = 5 * 1024 * 1024;
export const MAX_CSV_ROWS = 10000;
export const MAX_CSV_FIELD_LENGTH = 1000;
export const SAMPLE_DECK_ITEM_COUNT = 60;

/** @type {Record<string, string[]>} */
const HEADER_ALIASES = {
  day: ["day", "day_number", "daynumber"],
  type: ["type", "item_type", "itemtype", "category"],
  english: ["english", "word", "en"],
  korean: ["korean", "meaning", "ko"],
  phonetic: ["phonetic", "pronunciation"],
  exampleEn: ["example_en", "exampleen", "example"],
  exampleKo: ["example_ko", "exampleko", "translation"],
};

const REQUIRED_FIELDS = ["day", "type", "english", "korean"];

/**
 * Fisher-Yates 알고리즘으로 배열을 무작위 섞은 새 배열을 반환합니다.
 * @template T
 * @param {T[]} items - 원본 배열
 * @param {() => number} [randomFn] - 0 이상 1 미만 난수 생성 함수
 * @returns {T[]} 섞인 새 배열
 */
export function shuffleArray(items, randomFn = Math.random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    const temp = copy[i];
    copy[i] = copy[j];
    copy[j] = temp;
  }
  return copy;
}

/**
 * 바이너리 바이트 배열을 UTF-8(우선) 또는 EUC-KR/CP949로 디코딩합니다.
 * 깨진 문자가 발생하면 조용히 치환하지 않고 예외를 발생시킵니다.
 * @param {ArrayBuffer | Uint8Array} input - CSV 파일의 원본 바이트
 * @returns {{ text: string, encoding: "utf-8" | "euc-kr" }} 디코딩된 문자열과 감지된 인코딩
 * @throws {TypeError | Error} 입력 타입이 잘못되었거나 UTF-8/EUC-KR 모두 디코딩 실패 시 발생
 */
export function decodeCsvBytes(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else {
    throw new TypeError("input은 ArrayBuffer 또는 Uint8Array여야 합니다.");
  }

  if (bytes.byteLength > MAX_CSV_BYTES) {
    throw new RangeError(
      `CSV 파일 크기(${bytes.byteLength}바이트)가 허용 상한(${MAX_CSV_BYTES}바이트)을 초과했습니다.`
    );
  }

  let utf8Error = null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      text: text.replace(/^\uFEFF/, ""),
      encoding: "utf-8",
    };
  } catch (err) {
    utf8Error = err;
  }

  try {
    const text = new TextDecoder("euc-kr", { fatal: true }).decode(bytes);
    return {
      text: text.replace(/^\uFEFF/, ""),
      encoding: "euc-kr",
    };
  } catch (eucKrError) {
    throw new Error(
      `CSV 인코딩을 해석할 수 없습니다. UTF-8(${utf8Error.message}) 및 EUC-KR(${eucKrError.message}) 디코딩에 모두 실패했습니다.`
    );
  }
}

/**
 * 따옴표, 이스케이프 따옴표(""), 줄바꿈(\r\n, \n)을 포함해 CSV 텍스트를 행 단위로 분해합니다.
 * @param {string} csvText - CSV 전체 문자열
 * @returns {Array<{ lineNumber: number, rawLine: string, fields: string[] }>} 파싱된 행 목록
 * @throws {TypeError | Error} 문자열이 아니거나 닫히지 않은 따옴표가 있을 때 발생
 */
export function parseCsvRows(csvText) {
  if (typeof csvText !== "string") {
    throw new TypeError("csvText는 문자열이어야 합니다.");
  }

  const normalized = csvText.replace(/^\uFEFF/, "");
  /** @type {Array<{ lineNumber: number, rawLine: string, fields: string[] }>} */
  const rows = [];

  let currentField = "";
  /** @type {string[]} */
  let currentRow = [];
  let inQuotes = false;
  let lineNumber = 1;
  let rowStartLine = 1;
  let rowStartOffset = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];

    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") {
          lineNumber += 1;
        } else if (ch === "\r" && normalized[i + 1] !== "\n") {
          lineNumber += 1;
        }
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(currentField);
      currentField = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && normalized[i + 1] === "\n") {
        i += 1;
      }
      currentRow.push(currentField);
      const rawLine = normalized.slice(rowStartOffset, i).replace(/\r$/, "");
      const isBlankRow =
        currentRow.length === 1 && currentRow[0].trim() === "";
      if (!isBlankRow) {
        rows.push({
          lineNumber: rowStartLine,
          rawLine,
          fields: currentRow,
        });
      }
      currentRow = [];
      currentField = "";
      lineNumber += 1;
      rowStartLine = lineNumber;
      rowStartOffset = i + 1;
    } else {
      currentField += ch;
    }
  }

  if (inQuotes) {
    throw new Error(
      `${rowStartLine}번째 줄에서 따옴표(")가 닫히지 않았습니다.`
    );
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    const rawLine = normalized.slice(rowStartOffset);
    const isBlankRow =
      currentRow.length === 1 && currentRow[0].trim() === "";
    if (!isBlankRow) {
      rows.push({
        lineNumber: rowStartLine,
        rawLine,
        fields: currentRow,
      });
    }
  }

  return rows;
}

/**
 * CSV 헤더 행을 도메인 필드 인덱스로 매핑합니다.
 * @param {string[]} headerFields - 헤더 셀 배열
 * @returns {{ columnMap: Record<string, number>, missingFields: string[] }} 매핑 결과
 */
function mapHeaderColumns(headerFields) {
  /** @type {Record<string, number>} */
  const columnMap = {};
  const normalizedHeaders = headerFields.map((h) => h.trim().toLowerCase());

  for (const [canonicalField, aliases] of Object.entries(HEADER_ALIASES)) {
    const matchedIndex = normalizedHeaders.findIndex((h) =>
      aliases.includes(h)
    );
    if (matchedIndex !== -1) {
      columnMap[canonicalField] = matchedIndex;
    }
  }

  const missingFields = REQUIRED_FIELDS.filter(
    (field) => columnMap[field] === undefined
  );

  return { columnMap, missingFields };
}

/**
 * Day 문자열("1", "Day#1", "Day 1")을 1 이상의 정수로 변환합니다.
 * @param {string} rawDay - 원본 Day 문자열
 * @returns {number | null} 파싱된 Day 번호 (유효하지 않으면 null)
 */
function parseDayNumber(rawDay) {
  const match = rawDay.trim().match(/^(?:day\s*#?\s*)?(\d+)$/i);
  if (!match) {
    return null;
  }
  const value = Number.parseInt(match[1], 10);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

/**
 * 항목 유형 문자열을 "word" 또는 "idiom"으로 정규화합니다.
 * @param {string} rawType - 원본 type 문자열
 * @returns {"word" | "idiom" | null} 정규화된 ItemType (유효하지 않으면 null)
 */
function parseItemType(rawType) {
  const normalized = rawType.trim().toLowerCase();
  if (normalized === "word" || normalized === "단어") {
    return "word";
  }
  if (
    normalized === "idiom" ||
    normalized === "관용구" ||
    normalized === "숙어"
  ) {
    return "idiom";
  }
  return null;
}

/**
 * Day별 단어·관용구 목록을 스테이지(기본 10개 단위, 관용구 균등 배치)로 분할합니다.
 * @param {import("../models/types.js").VocabularyItem[]} items - 유효성이 검증된 단어 목록
 * @param {Object} [options] - 분할 옵션
 * @param {number} [options.stageSize] - 스테이지당 목표 항목 수 (기본값: 10)
 * @param {number} [options.startingStageNumber] - 시작 스테이지 번호 (기본값: 1)
 * @param {<T>(arr: T[]) => T[]} [options.shuffleFn] - 셔플 함수 (테스트 시 결정적 함수 주입 가능)
 * @returns {{ stages: import("../models/types.js").StageRecord[], warnings: string[] }} 분할된 스테이지와 경고
 * @throws {TypeError | RangeError} 입력 배열이나 옵션이 유효하지 않을 때 발생
 */
export function splitDaysIntoStages(items, options = {}) {
  if (!Array.isArray(items)) {
    throw new TypeError("items는 배열이어야 합니다.");
  }

  const stageSize = options.stageSize ?? DEFAULT_STAGE_SIZE;
  const startingStageNumber = options.startingStageNumber ?? 1;
  const shuffleFn = options.shuffleFn ?? shuffleArray;

  if (!Number.isInteger(stageSize) || stageSize < 1) {
    throw new RangeError("stageSize는 1 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(startingStageNumber) || startingStageNumber < 1) {
    throw new RangeError("startingStageNumber는 1 이상의 정수여야 합니다.");
  }
  if (typeof shuffleFn !== "function") {
    throw new TypeError("shuffleFn은 함수여야 합니다.");
  }

  /** @type {Map<number, import("../models/types.js").VocabularyItem[]>} */
  const itemsByDay = new Map();
  for (const item of items) {
    if (!itemsByDay.has(item.dayNumber)) {
      itemsByDay.set(item.dayNumber, []);
    }
    itemsByDay.get(item.dayNumber).push(item);
  }

  const sortedDays = Array.from(itemsByDay.keys()).sort((a, b) => a - b);

  /** @type {import("../models/types.js").StageRecord[]} */
  const stages = [];
  /** @type {string[]} */
  const warnings = [];
  let nextStageNumber = startingStageNumber;

  for (const dayNumber of sortedDays) {
    const dayItems = itemsByDay.get(dayNumber);
    const words = shuffleFn(
      dayItems.filter((item) => item.itemType === "word")
    );
    const idioms = shuffleFn(
      dayItems.filter((item) => item.itemType === "idiom")
    );

    const totalCount = dayItems.length;
    const numStages = Math.max(1, Math.ceil(totalCount / stageSize));

    if (totalCount !== RECOMMENDED_ITEMS_PER_DAY) {
      warnings.push(
        `Day#${dayNumber}: 전체 항목이 ${totalCount}개입니다(권장 ${RECOMMENDED_ITEMS_PER_DAY}개). ${numStages}개 스테이지로 분할합니다.`
      );
    }
    if (idioms.length !== numStages) {
      warnings.push(
        `Day#${dayNumber}: 관용구가 ${idioms.length}개입니다(스테이지 ${numStages}개 기준 각 1개 권장). 가능한 범위에서 균등 배치합니다.`
      );
    }

    /** @type {number[]} */
    const targetSizes = [];
    const baseSize = Math.floor(totalCount / numStages);
    const remainder = totalCount % numStages;
    for (let i = 0; i < numStages; i += 1) {
      targetSizes.push(baseSize + (i < remainder ? 1 : 0));
    }

    /** @type {import("../models/types.js").VocabularyItem[][]} */
    const buckets = Array.from({ length: numStages }, () => []);

    // 1. 관용구를 스테이지마다 1개씩 순환(Round-Robin) 균등 배치
    let bucketCursor = 0;
    for (const idiom of idioms) {
      let placed = false;
      for (let attempt = 0; attempt < numStages; attempt += 1) {
        const idx = (bucketCursor + attempt) % numStages;
        if (buckets[idx].length < targetSizes[idx]) {
          buckets[idx].push(idiom);
          bucketCursor = (idx + 1) % numStages;
          placed = true;
          break;
        }
      }
      if (!placed) {
        throw new Error(
          `Day#${dayNumber} 관용구 배치 중 버킷 용량을 초과했습니다.`
        );
      }
    }

    // 2. 남은 자리를 일반 단어로 채운 뒤 스테이지 내부 순서 다시 셔플
    let wordIndex = 0;
    for (let idx = 0; idx < numStages; idx += 1) {
      while (buckets[idx].length < targetSizes[idx]) {
        if (wordIndex >= words.length) {
          throw new Error(
            `Day#${dayNumber} 단어 수가 부족해 스테이지를 채울 수 없습니다.`
          );
        }
        buckets[idx].push(words[wordIndex]);
        wordIndex += 1;
      }

      const mixedItems = shuffleFn(buckets[idx]);
      stages.push(
        createStageRecord({
          stageNumber: nextStageNumber,
          dayNumber,
          stageIndexInDay: idx + 1,
          itemIds: mixedItems.map((item) => item.id),
          isUnlocked: nextStageNumber === 1,
        })
      );
      nextStageNumber += 1;
    }
  }

  return { stages, warnings };
}

/**
 * CSV 문자열을 파싱·검증하고 Day별 스테이지로 분할한 리포트를 반환합니다.
 * 오류가 1건이라도 있으면 stages는 빈 배열로 반환하여 부분 오염을 막습니다.
 * @param {string} csvText - CSV 원본 문자열
 * @param {Object} [options] - 스테이지 분할 옵션
 * @param {number} [options.stageSize] - 스테이지당 목표 항목 수
 * @param {number} [options.startingStageNumber] - 시작 스테이지 번호
 * @param {<T>(arr: T[]) => T[]} [options.shuffleFn] - 셔플 함수
 * @returns {import("../models/types.js").ImportReport} 파싱·분할 결과 리포트
 */
export function parseCsvText(csvText, options = {}) {
  if (typeof csvText !== "string" || csvText.trim() === "") {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: 1,
          rawLine: "",
          reason: "CSV 파일 내용이 비어 있습니다.",
        },
      ],
      warnings: [],
    };
  }
  if (csvText.length > MAX_CSV_BYTES) {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: 1,
          rawLine: "",
          reason: `CSV 텍스트 길이가 허용 상한(${MAX_CSV_BYTES}자)을 초과해 적재를 중단했습니다.`,
        },
      ],
      warnings: [],
    };
  }

  let rows;
  try {
    rows = parseCsvRows(csvText);
  } catch (syntaxError) {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: 1,
          rawLine: "",
          reason: syntaxError.message,
        },
      ],
      warnings: [],
    };
  }

  if (rows.length > MAX_CSV_ROWS) {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: 1,
          rawLine: "",
          reason: `CSV 행 수(${rows.length}행)가 허용 상한(${MAX_CSV_ROWS}행)을 초과해 적재를 중단했습니다.`,
        },
      ],
      warnings: [],
    };
  }

  if (rows.length < 2) {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: 1,
          rawLine: rows[0]?.rawLine ?? "",
          reason: "헤더와 최소 1개 이상의 데이터 행이 필요합니다.",
        },
      ],
      warnings: [],
    };
  }

  const headerRow = rows[0];
  const { columnMap, missingFields } = mapHeaderColumns(headerRow.fields);
  if (missingFields.length > 0) {
    return {
      items: [],
      stages: [],
      errors: [
        {
          lineNumber: headerRow.lineNumber,
          rawLine: headerRow.rawLine,
          reason: `필수 컬럼이 누락되었습니다: ${missingFields.join(", ")}`,
        },
      ],
      warnings: [],
    };
  }

  /** @type {import("../models/types.js").VocabularyItem[]} */
  const items = [];
  /** @type {import("../models/types.js").ImportRowError[]} */
  const errors = [];
  /** @type {Set<string>} */
  const seenKeys = new Set();

  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i];
    const tooLongField = row.fields.find(
      (field) => field.trim().length > MAX_CSV_FIELD_LENGTH
    );
    if (tooLongField !== undefined) {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine.slice(0, 120),
        reason: `필드 길이가 허용 상한(${MAX_CSV_FIELD_LENGTH}자)을 초과했습니다.`,
      });
      continue;
    }

    const getField = (key) => {
      const idx = columnMap[key];
      return idx !== undefined && idx < row.fields.length
        ? row.fields[idx].trim()
        : "";
    };

    const rawDay = getField("day");
    const rawType = getField("type");
    const english = getField("english");
    const korean = getField("korean");
    const phonetic = getField("phonetic");
    const exampleEn = getField("exampleEn");
    const exampleKo = getField("exampleKo");

    const dayNumber = parseDayNumber(rawDay);
    if (dayNumber === null) {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine,
        reason: `유효하지 않은 day 값입니다: "${rawDay}"`,
      });
      continue;
    }

    const itemType = parseItemType(rawType);
    if (itemType === null) {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine,
        reason: `type은 word(단어) 또는 idiom(관용구)이어야 합니다: "${rawType}"`,
      });
      continue;
    }

    if (english === "") {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine,
        reason: "english(영단어/관용구) 값이 비어 있습니다.",
      });
      continue;
    }

    if (korean === "") {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine,
        reason: "korean(한국어 뜻) 값이 비어 있습니다.",
      });
      continue;
    }

    const dedupKey = buildVocabularyMatchKey(dayNumber, english);
    if (seenKeys.has(dedupKey)) {
      errors.push({
        lineNumber: row.lineNumber,
        rawLine: row.rawLine,
        reason: `Day#${dayNumber}에 중복된 표현 "${english}"이 있습니다.`,
      });
      continue;
    }
    seenKeys.add(dedupKey);

    items.push(
      createVocabularyItem({
        dayNumber,
        itemType,
        english,
        korean,
        phonetic,
        exampleEn,
        exampleKo,
      })
    );
  }

  if (errors.length > 0) {
    return {
      items,
      stages: [],
      errors,
      warnings: [],
    };
  }

  const { stages, warnings } = splitDaysIntoStages(items, options);
  return {
    items,
    stages,
    errors: [],
    warnings,
  };
}

/**
 * 바이너리 CSV 데이터를 자동 인코딩 감지(UTF-8/EUC-KR) 후 파싱 및 스테이지 분할합니다.
 * @param {ArrayBuffer | Uint8Array} bytes - 파일 바이트 데이터
 * @param {Object} [options] - 스테이지 분할 옵션
 * @returns {import("../models/types.js").ImportReport & { encoding: "utf-8" | "euc-kr" }} 임포트 리포트
 * @throws {TypeError | Error} 인코딩 디코딩 실패 시 발생
 */
export function importCsvBytes(bytes, options = {}) {
  const { text, encoding } = decodeCsvBytes(bytes);
  const report = parseCsvText(text, options);
  return {
    ...report,
    encoding,
  };
}

