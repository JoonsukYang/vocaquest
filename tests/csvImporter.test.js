import {
  MAX_CSV_BYTES,
  MAX_CSV_FIELD_LENGTH,
  MAX_CSV_ROWS,
  decodeCsvBytes,
  importCsvBytes,
  parseCsvText,
  shuffleArray,
  splitDaysIntoStages,
} from "../src/core/csvImporter.js";
import { createVocabularyItem } from "../src/models/types.js";
import {
  assertEqual,
  assertThrows,
  assertTrue,
} from "./assert.js";

/**
 * 테스트용 30항목(단어 27 + 관용구 3)을 생성합니다.
 * @param {number} dayNumber - Day 번호
 * @returns {import("../src/models/types.js").VocabularyItem[]} 생성된 목록
 */
function buildStandardDayItems(dayNumber) {
  const items = [];
  for (let i = 1; i <= 27; i += 1) {
    items.push(
      createVocabularyItem({
        dayNumber,
        itemType: "word",
        english: `word_${dayNumber}_${i}`,
        korean: `단어뜻_${i}`,
      })
    );
  }
  for (let i = 1; i <= 3; i += 1) {
    items.push(
      createVocabularyItem({
        dayNumber,
        itemType: "idiom",
        english: `idiom_${dayNumber}_${i}`,
        korean: `관용구뜻_${i}`,
      })
    );
  }
  return items;
}

/**
 * Unit 2 CSV 임포터 및 스테이지 분할 테스트를 러너에 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerCsvImporterTests(runner) {
  runner.test("decodeCsvBytes: UTF-8 BOM 제거 및 EUC-KR 폴백 디코딩", () => {
    const utf8Bom = new Uint8Array([
      0xef, 0xbb, 0xbf, 0x61, 0x70, 0x70, 0x6c, 0x65,
    ]);
    const utf8Result = decodeCsvBytes(utf8Bom);
    assertEqual(utf8Result.encoding, "utf-8");
    assertEqual(utf8Result.text, "apple");

    // EUC-KR: "가나다" = B0 A1 B3 AA B4 D9
    const eucKrBytes = new Uint8Array([
      0x61, 0x2c, 0xb0, 0xa1, 0xb3, 0xaa, 0xb4, 0xd9,
    ]);
    const eucKrResult = decodeCsvBytes(eucKrBytes);
    assertEqual(eucKrResult.encoding, "euc-kr");
    assertEqual(eucKrResult.text, "a,가나다");

    // UTF-8과 EUC-KR 모두에서 유효하지 않은 바이트
    const invalidBytes = new Uint8Array([0xff, 0xfe, 0x80]);
    assertThrows(() => decodeCsvBytes(invalidBytes), Error);
  });

  runner.test("parseCsvText: 따옴표 포함 쉼표, 이스케이프 따옴표, 한글 type 지원", () => {
    const csv = [
      "day,type,english,korean,phonetic,example_en,example_ko",
      'Day#1,단어,apple,"사과, 능금",[ˈæpl],"He said, ""Eat an apple!""","그는 ""사과를 먹어!""라고 말했다."',
      "1,관용구,give up,포기하다,,Never give up.,절대 포기하지 마라.",
    ].join("\r\n");

    const report = parseCsvText(csv);
    assertEqual(report.errors.length, 0);
    assertEqual(report.items.length, 2);
    assertEqual(report.items[0].dayNumber, 1);
    assertEqual(report.items[0].itemType, "word");
    assertEqual(report.items[0].korean, "사과, 능금");
    assertEqual(report.items[0].exampleEn, 'He said, "Eat an apple!"');
    assertEqual(report.items[1].itemType, "idiom");
  });

  runner.test("splitDaysIntoStages: 30개(단어27+관용구3)를 3스테이지(각 10개, 관용구 1개씩)로 분할", () => {
    const items = buildStandardDayItems(1);
    const { stages, warnings } = splitDaysIntoStages(items);

    assertEqual(warnings.length, 0);
    assertEqual(stages.length, 3);

    const itemById = new Map(items.map((item) => [item.id, item]));
    const assignedIds = new Set();

    stages.forEach((stage, idx) => {
      assertEqual(stage.stageNumber, idx + 1);
      assertEqual(stage.dayNumber, 1);
      assertEqual(stage.stageIndexInDay, idx + 1);
      assertEqual(stage.itemIds.length, 10);
      assertEqual(stage.isUnlocked, idx === 0);

      let wordCount = 0;
      let idiomCount = 0;
      for (const id of stage.itemIds) {
        assignedIds.add(id);
        const found = itemById.get(id);
        assertTrue(found !== undefined, "배정된 ID가 원본에 존재해야 함");
        if (found.itemType === "word") {
          wordCount += 1;
        } else {
          idiomCount += 1;
        }
      }

      assertEqual(wordCount, 9, `Stage ${stage.stageNumber} 단어 수는 9개`);
      assertEqual(idiomCount, 1, `Stage ${stage.stageNumber} 관용구 수는 1개`);
    });

    assertEqual(assignedIds.size, 30, "중복·누락 없이 30개 전체 배정");
  });

  runner.test("splitDaysIntoStages: 30개 미만 또는 관용구 수 불일치 시 경고 생성", () => {
    const items = [];
    for (let i = 1; i <= 14; i += 1) {
      items.push(
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: `w${i}`,
          korean: `뜻${i}`,
        })
      );
    }
    items.push(
      createVocabularyItem({
        dayNumber: 1,
        itemType: "idiom",
        english: "take off",
        korean: "이륙하다",
      })
    );

    const { stages, warnings } = splitDaysIntoStages(items);
    assertEqual(stages.length, 2);
    assertEqual(stages[0].itemIds.length, 8);
    assertEqual(stages[1].itemIds.length, 7);
    assertEqual(warnings.length, 2);
  });

  runner.test("splitDaysIntoStages: 21개(7/7/7)·11개(6/5) 균등 분할로 마지막 1개 스테이지 방지", () => {
    const items21 = Array.from({ length: 21 }, (_, idx) =>
      createVocabularyItem({
        dayNumber: 1,
        itemType: "word",
        english: `w21_${idx + 1}`,
        korean: `뜻_${idx + 1}`,
      })
    );
    const res21 = splitDaysIntoStages(items21);
    assertEqual(res21.stages.length, 3);
    assertEqual(res21.stages[0].itemIds.length, 7);
    assertEqual(res21.stages[1].itemIds.length, 7);
    assertEqual(res21.stages[2].itemIds.length, 7);

    const items11 = Array.from({ length: 11 }, (_, idx) =>
      createVocabularyItem({
        dayNumber: 2,
        itemType: "word",
        english: `w11_${idx + 1}`,
        korean: `뜻_${idx + 1}`,
      })
    );
    const res11 = splitDaysIntoStages(items11);
    assertEqual(res11.stages.length, 2);
    assertEqual(res11.stages[0].itemIds.length, 6);
    assertEqual(res11.stages[1].itemIds.length, 5);
  });


  runner.test("parseCsvText: 내부 공백만 다른 동일 표현 중복 차단", () => {
    const csv = [
      "day,type,english,korean",
      "1,idiom,give up,포기하다",
      "1,idiom,give  up,포기하다",
    ].join("\n");
    const report = parseCsvText(csv);
    assertEqual(report.items.length < 2, true, "중복 항목은 적재 대상에서 제외");
    assertEqual(report.stages.length, 0, "중복 오류가 있으면 스테이지를 생성하지 않음");
    assertEqual(report.errors.length, 1);
    assertTrue(report.errors[0].reason.includes("중복"));
  });
  runner.test("parseCsvText: 행별 오류(잘못된 day, 잘못된 type, 빈 뜻, 중복) 보고 및 스테이지 미생성", () => {
    const brokenCsv = [
      "day,type,english,korean",
      "abc,word,apple,사과",
      "1,noun,book,책",
      "1,word,cat,",
      "1,word,dog,개",
      "1,word,dog,강아지",
    ].join("\n");

    const report = parseCsvText(brokenCsv);
    assertEqual(report.stages.length, 0, "오류가 있으면 스테이지를 생성하지 않음");
    assertEqual(report.errors.length, 4);
    assertEqual(report.errors[0].lineNumber, 2);
    assertEqual(report.errors[1].lineNumber, 3);
    assertEqual(report.errors[2].lineNumber, 4);
    assertEqual(report.errors[3].lineNumber, 6);
  });

  runner.test("parseCsvText: 필수 컬럼 누락 및 닫히지 않은 따옴표 오류 처리", () => {
    const missingCol = parseCsvText("day,english,korean\n1,apple,사과");
    assertEqual(missingCol.errors.length, 1);
    assertTrue(missingCol.errors[0].reason.includes("type"));

    const unclosedQuote = parseCsvText(
      'day,type,english,korean\n1,word,apple,"사과'
    );
    assertEqual(unclosedQuote.errors.length, 1);
    assertTrue(unclosedQuote.errors[0].reason.includes("따옴표"));
  });

  runner.test("importCsvBytes: EUC-KR CSV 바이트 전체 임포트 통합 검증", () => {
    // "day,type,english,korean\n1,word,apple,가나다"
    const headerAndPrefix = new TextEncoder().encode(
      "day,type,english,korean\n1,word,apple,"
    );
    const eucKrMeaning = new Uint8Array([0xb0, 0xa1, 0xb3, 0xaa, 0xb4, 0xd9]);
    const combined = new Uint8Array(
      headerAndPrefix.length + eucKrMeaning.length
    );
    combined.set(headerAndPrefix, 0);
    combined.set(eucKrMeaning, headerAndPrefix.length);

    const report = importCsvBytes(combined);
    assertEqual(report.encoding, "euc-kr");
    assertEqual(report.errors.length, 0);
    assertEqual(report.items.length, 1);
    assertEqual(report.items[0].korean, "가나다");
    assertEqual(report.stages.length, 1);
  });

  runner.test("parseCsvText & decodeCsvBytes: 크기·행 수·필드 길이 상한 초과 시 적재 중단", () => {
    assertTrue(MAX_CSV_BYTES > 0 && MAX_CSV_ROWS > 0 && MAX_CSV_FIELD_LENGTH > 0);

    const longWord = "a".repeat(MAX_CSV_FIELD_LENGTH + 1);
    const fieldTooLongReport = parseCsvText(
      `day,type,english,korean\n1,word,${longWord},사과`
    );
    assertEqual(fieldTooLongReport.stages.length, 0);
    assertEqual(fieldTooLongReport.errors.length, 1);
    assertTrue(fieldTooLongReport.errors[0].reason.includes("허용 상한"));

    const tooManyRows = ["day,type,english,korean"];
    for (let i = 1; i <= MAX_CSV_ROWS; i += 1) {
      tooManyRows.push(`1,word,w_${i},뜻_${i}`);
    }
    const rowLimitReport = parseCsvText(tooManyRows.join("\n"));
    assertEqual(rowLimitReport.stages.length, 0);
    assertEqual(rowLimitReport.errors.length, 1);
    assertTrue(rowLimitReport.errors[0].reason.includes("행 수"));

    const oversizedBytes = new Uint8Array(MAX_CSV_BYTES + 1);
    assertThrows(() => decodeCsvBytes(oversizedBytes), RangeError);
  });

  runner.test("shuffleArray: 통합 셔플 함수 불변성 및 원소 보존 확인", () => {
    const original = [1, 2, 3, 4, 5];
    const shuffled = shuffleArray(original, () => 0);
    assertEqual(original.join(","), "1,2,3,4,5");
    assertEqual(shuffled.length, 5);
    assertEqual([...shuffled].sort((a, b) => a - b).join(","), "1,2,3,4,5");
  });

  if (typeof window !== "undefined" && typeof fetch === "function") {
    runner.test("sample_vocab.csv 실제 파일 파싱(60항목, 6스테이지, 오류 0건)", async () => {
      const response = await fetch("../data/sample_vocab.csv");
      assertTrue(response.ok, `sample_vocab.csv 로드 실패 (${response.status})`);
      const buffer = await response.arrayBuffer();
      const report = importCsvBytes(buffer);

      assertEqual(report.errors.length, 0, "샘플 CSV 오류가 없어야 함");
      assertEqual(report.warnings.length, 0, "샘플 CSV 경고가 없어야 함");
      assertEqual(report.items.length, 60);
      assertEqual(report.stages.length, 6);

      const itemById = new Map(report.items.map((item) => [item.id, item]));
      for (const stage of report.stages) {
        assertEqual(stage.itemIds.length, 10);
        const idioms = stage.itemIds.filter(
          (id) => itemById.get(id)?.itemType === "idiom"
        );
        assertEqual(idioms.length, 1, `Stage ${stage.stageNumber} 관용구 1개`);
      }
    });
  }
}


