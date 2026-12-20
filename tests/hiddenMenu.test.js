import { isCryptoAvailable, setupHiddenPin } from "../src/core/hiddenAuth.js";
import { SpeechService } from "../src/core/speechService.js";
import {
  canStartFirstQuiz,
  evaluateFirstQuizOutcome,
} from "../src/core/stageEngine.js";
import {
  createDefaultSettings,
  createStageRecord,
} from "../src/models/types.js";
import {
  openHiddenAuthModal,
  renderHiddenMenuView,
} from "../src/ui/hiddenMenuView.js";
import { assertEqual, assertTrue } from "./assert.js";

/**
 * 비동기 DOM 이벤트 처리를 한 틱 대기합니다.
 * @returns {Promise<void>}
 */
function flushAsync(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 조건이 참이 될 때까지 짧게 폴링하며 대기합니다.
 * @param {() => boolean} predicate - 대기 종료 조건
 * @param {number} [timeoutMs] - 최대 대기 시간(ms)
 * @returns {Promise<void>}
 */
async function waitUntil(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await flushAsync(10);
  }
}

/**
 * document.body에 부착된 숨김 테스트 호스트를 생성합니다.
 * @returns {HTMLDivElement} 테스트 컨테이너
 */
function createMountedHost() {
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.left = "-9999px";
  host.style.top = "-9999px";
  host.setAttribute("aria-hidden", "true");
  document.body.appendChild(host);
  return host;
}

/**
 * Unit 7 히든 메뉴 UI, PIN 인증 모달(포커스 트랩 포함), PWA 정적 자원 테스트를 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerHiddenMenuTests(runner) {
  if (typeof document === "undefined") {
    return;
  }

  if (isCryptoAvailable()) {
    runner.test("hiddenAuthModal: 최초 PIN 등록 → 불일치 거부 → 잠금 해제 및 Tab 포커스 트랩", async () => {
      const modalRoot = createMountedHost();
      const outsideBtn = document.createElement("button");
      outsideBtn.type = "button";
      outsideBtn.textContent = "outside";
      modalRoot.before(outsideBtn);
      let closeModal = () => {};

      try {
        outsideBtn.focus();
        let savedSettings = createDefaultSettings();
        let unlocked = false;

        closeModal = openHiddenAuthModal(modalRoot, savedSettings, {
          onPinSetup: async (updated) => {
            savedSettings = updated;
          },
          onUnlock: () => {
            unlocked = true;
          },
          onCancel: () => {},
        });

        // 포커스 트랩: 첫 요소에서 Shift+Tab 시 마지막 요소(#pin-cancel-btn)로 순환
        const primaryInput = modalRoot.querySelector("#pin-primary-input");
        const cancelBtn = modalRoot.querySelector("#pin-cancel-btn");
        primaryInput.focus();

        const shiftTabEvent = new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          cancelable: true,
        });
        window.dispatchEvent(shiftTabEvent);
        assertEqual(
          shiftTabEvent.defaultPrevented,
          true,
          "모달 내 Shift+Tab은 기본 이동을 막고 트랩 처리되어야 함"
        );
        if (document.hasFocus()) {
          assertEqual(document.activeElement, cancelBtn);
        }

        // 마지막 요소(#pin-cancel-btn)에서 Tab 시 첫 요소(#pin-primary-input)로 순환
        cancelBtn.focus();
        const forwardTabEvent = new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: false,
          cancelable: true,
        });
        window.dispatchEvent(forwardTabEvent);
        assertEqual(forwardTabEvent.defaultPrevented, true);
        if (document.hasFocus()) {
          assertEqual(document.activeElement, primaryInput);
        }

        // 1. 최초 등록 시 암호 불일치 차단 (최소 6자)
        primaryInput.value = "135790";
        modalRoot.querySelector("#pin-confirm-input").value = "999999";
        modalRoot.querySelector("#pin-submit-btn").click();
        await flushAsync();
        assertEqual(unlocked, false);
        assertEqual(modalRoot.querySelector("#pin-modal-error").hidden, false);

        // 2. 일치하는 암호로 등록 시 unlocked === true
        modalRoot.querySelector("#pin-confirm-input").value = "135790";
        modalRoot.querySelector("#pin-submit-btn").click();
        await waitUntil(() => unlocked === true);
        assertEqual(unlocked, true);
        assertTrue(savedSettings.hiddenPinHash !== null);

        // 3. 이미 등록된 상태에서 오입력 거부 후 정입력 통과
        unlocked = false;
        closeModal = openHiddenAuthModal(modalRoot, savedSettings, {
          onPinSetup: async () => {},
          onSettingsUpdate: async (updated) => {
            savedSettings = updated;
          },
          onUnlock: () => {
            unlocked = true;
          },
          onCancel: () => {},
        });

        modalRoot.querySelector("#pin-primary-input").value = "000000";
        modalRoot.querySelector("#pin-submit-btn").click();
        await waitUntil(() => savedSettings.hiddenPinFailedAttempts === 1);
        assertEqual(unlocked, false);
        assertEqual(modalRoot.querySelector("#pin-modal-error").hidden, false);
        assertEqual(savedSettings.hiddenPinFailedAttempts, 1);

        modalRoot.querySelector("#pin-primary-input").value = "135790";
        modalRoot.querySelector("#pin-submit-btn").click();
        await waitUntil(() => unlocked === true);
        assertEqual(unlocked, true);
        assertEqual(savedSettings.hiddenPinFailedAttempts, 0);
      } finally {
        closeModal();
        outsideBtn.remove();
        modalRoot.remove();
      }
    });
  }

  runner.test("hiddenMenuView: 1차 퀴즈 해금 조건·통과 기준 변경이 실제 퀴즈 판정에 즉시 반영", async () => {
    const host = createMountedHost();
    let cleanup = () => {};

    try {
      let persistedSettings = createDefaultSettings({
        requireFlashcardBeforeQuiz: true,
        firstQuizPassPercent: 80,
      });

      const stage1 = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: ["w1", "w2"],
        isUnlocked: true,
      });
      const stage2 = createStageRecord({
        stageNumber: 2,
        dayNumber: 1,
        stageIndexInDay: 2,
        itemIds: ["w3"],
        isUnlocked: false,
      });

      let manuallyUnlockedStage = null;

      cleanup = renderHiddenMenuView(
        host,
        {
          settings: persistedSettings,
          stages: [stage1, stage2],
          speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
        },
        {
          onSaveSettings: async (newSettings) => {
            persistedSettings = newSettings;
          },
          onImportCsv: async () => ({ totalItems: 0, totalStages: 0 }),
          onUnlockStage: async (stageNumber) => {
            manuallyUnlockedStage = stageNumber;
          },
          onExportBackup: async () => "{}",
          onRestoreBackup: async () => ({
            itemCount: 0,
            stageCount: 0,
            progressCount: 0,
          }),
          onResetSample: async () => {},
          onClearAll: async () => {},
          onBackToMap: () => {},
        }
      );

      assertEqual(canStartFirstQuiz(stage1, persistedSettings).allowed, false);

      host.querySelector("#setting-require-flashcard").checked = false;
      host.querySelector("#setting-first-pass").value = "60";
      host.querySelector("#setting-cum-allowed-wrong").value = "3";
      host.querySelector("#setting-quiz-direction").value = "en_to_ko";
      host.querySelector("#hidden-save-settings-btn").click();
      await flushAsync();

      assertEqual(persistedSettings.requireFlashcardBeforeQuiz, false);
      assertEqual(persistedSettings.firstQuizPassPercent, 60);
      assertEqual(persistedSettings.cumulativeAllowedWrongCount, 3);
      assertEqual(persistedSettings.cumulativeQuizPassPercent, 70);
      assertEqual(persistedSettings.quizDirection, "en_to_ko");

      assertEqual(canStartFirstQuiz(stage1, persistedSettings).allowed, true);
      const outcome60 = evaluateFirstQuizOutcome(
        stage1,
        6,
        10,
        false,
        persistedSettings
      );
      assertEqual(outcome60.passed, true);

      host.querySelector("#hidden-stage-select").value = "2";
      host.querySelector("#hidden-unlock-stage-btn").click();
      await flushAsync();
      assertEqual(manuallyUnlockedStage, 2);
    } finally {
      cleanup();
      host.remove();
    }
  });

  if (typeof DataTransfer === "function" && typeof File === "function") {
    runner.test("hiddenMenuView: 유효한 CSV 업로드 성공 및 오류 CSV 차단 검증", async () => {
      const host = createMountedHost();
      let cleanup = () => {};

      try {
        let importedCount = 0;
        let lastMode = "";

        cleanup = renderHiddenMenuView(
          host,
          {
            settings: createDefaultSettings(),
            stages: [],
            speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
          },
          {
            onSaveSettings: async () => {},
            onImportCsv: async (items, _stages, mode) => {
              importedCount = items.length;
              lastMode = mode;
              return { totalItems: items.length, totalStages: 1 };
            },
            onUnlockStage: async () => {},
            onExportBackup: async () => "{}",
            onRestoreBackup: async () => ({
              itemCount: 0,
              stageCount: 0,
              progressCount: 0,
            }),
            onResetSample: async () => {},
            onClearAll: async () => {},
            onBackToMap: () => {},
          }
        );

        const fileInput = host.querySelector("#hidden-csv-file-input");

        const badDt = new DataTransfer();
        badDt.items.add(
          new File(["day,type,english,korean\nbad,word,apple,사과"], "bad.csv", {
            type: "text/csv",
          })
        );
        fileInput.files = badDt.files;
        fileInput.dispatchEvent(new Event("change"));
        await flushAsync();

        assertEqual(importedCount, 0);
        assertEqual(host.querySelector("#hidden-csv-report").hidden, false);
        assertTrue(
          host.querySelector("#hidden-csv-report").textContent.includes("2행")
        );

        const goodDt = new DataTransfer();
        goodDt.items.add(
          new File(
            ["day,type,english,korean\n1,word,brave,용감한\n1,idiom,give up,포기하다"],
            "good.csv",
            { type: "text/csv" }
          )
        );
        fileInput.files = goodDt.files;
        fileInput.dispatchEvent(new Event("change"));
        await flushAsync();

        assertEqual(importedCount, 2);
        assertEqual(lastMode, "merge_by_day");
        assertTrue(
          host.querySelector("#hidden-csv-report").textContent.includes("성공")
        );
      } finally {
        cleanup();
        host.remove();
      }
    });

    runner.test("hiddenMenuView: 전체 교체·백업 복원 전 공통 확인창 건수 미리보기 표시 및 확인 후 실행", async () => {
      const host = createMountedHost();
      let cleanup = () => {};

      try {
        let importCalls = 0;
        let restoreCalls = 0;
        const stage1 = createStageRecord({
          stageNumber: 1,
          dayNumber: 1,
          stageIndexInDay: 1,
          itemIds: ["w1", "w2"],
          isUnlocked: true,
        });

        cleanup = renderHiddenMenuView(
          host,
          {
            settings: createDefaultSettings(),
            stages: [stage1],
            totalItemCount: 2,
            totalProgressCount: 1,
            speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
          },
          {
            onSaveSettings: async () => {},
            onImportCsv: async (items) => {
              importCalls += 1;
              return { totalItems: items.length, totalStages: 1 };
            },
            onUnlockStage: async () => {},
            onExportBackup: async () => "{}",
            onRestoreBackup: async () => {
              restoreCalls += 1;
              return { itemCount: 3, stageCount: 1, progressCount: 2 };
            },
            onResetSample: async () => {},
            onClearAll: async () => {},
            onBackToMap: () => {},
          }
        );

        // 1. 전체 교체(replace_all) 선택 후 CSV 업로드 시 확인 전까지 실행되지 않고 건수 미리보기 노출
        const modeSelect = host.querySelector("#csv-import-mode");
        modeSelect.value = "replace_all";
        const fileInput = host.querySelector("#hidden-csv-file-input");
        const csvDt = new DataTransfer();
        csvDt.items.add(
          new File(
            ["day,type,english,korean\n1,word,apple,사과\n1,word,book,책\n1,word,cat,고양이"],
            "replace.csv",
            { type: "text/csv" }
          )
        );
        fileInput.files = csvDt.files;
        fileInput.dispatchEvent(new Event("change"));
        await flushAsync();

        assertEqual(importCalls, 0, "확인 전에는 전체 교체가 실행되면 안 됨");
        const csvConfirmSlot = host.querySelector("#hidden-csv-confirm-slot");
        assertEqual(csvConfirmSlot.hidden, false);
        assertTrue(csvConfirmSlot.textContent.includes("단어 2개"));
        assertTrue(csvConfirmSlot.textContent.includes("단어 3개"));
        csvConfirmSlot.querySelector(".btn-danger").click();
        await flushAsync();
        assertEqual(importCalls, 1, "확인 클릭 후 전체 교체 실행");

        // 2. 백업 복원 시 확인 전까지 실행되지 않고 건수 미리보기 노출
        const restoreInput = host.querySelector("#hidden-restore-json-input");
        const backupDt = new DataTransfer();
        backupDt.items.add(
          new File(
            [
              JSON.stringify({
                version: 1,
                vocabularyItems: [{}, {}, {}],
                stages: [{}],
                wordProgress: [{}, {}],
              }),
            ],
            "backup.json",
            { type: "application/json" }
          )
        );
        restoreInput.files = backupDt.files;
        restoreInput.dispatchEvent(new Event("change"));
        await flushAsync();

        assertEqual(restoreCalls, 0, "확인 전에는 복원이 실행되면 안 됨");
        const restoreSlot = host.querySelector("#hidden-restore-confirm-slot");
        assertEqual(restoreSlot.hidden, false);
        assertTrue(restoreSlot.textContent.includes("단어 3개"));
        assertTrue(restoreSlot.textContent.includes("진도 2건"));
        restoreSlot.querySelector(".btn-danger").click();
        await flushAsync();
        assertEqual(restoreCalls, 1, "확인 클릭 후 복원 실행");
      } finally {
        cleanup();
        host.remove();
      }
    });
  }

  if (isCryptoAvailable()) {
    runner.test("hiddenMenuView: 암호 변경 폼 검증 및 새 암호 저장", async () => {
      const host = createMountedHost();
      let cleanup = () => {};

      try {
        let current = await setupHiddenPin(createDefaultSettings(), "111111");

        cleanup = renderHiddenMenuView(
          host,
          {
            settings: current,
            stages: [],
            speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
          },
          {
            onSaveSettings: async (updated) => {
              current = updated;
            },
            onImportCsv: async () => ({ totalItems: 0, totalStages: 0 }),
            onUnlockStage: async () => {},
            onExportBackup: async () => "{}",
            onRestoreBackup: async () => ({
              itemCount: 0,
              stageCount: 0,
              progressCount: 0,
            }),
            onResetSample: async () => {},
            onClearAll: async () => {},
            onBackToMap: () => {},
          }
        );

        const oldSalt = current.hiddenPinSalt;
        host.querySelector("#pin-current").value = "111111";
        host.querySelector("#pin-new").value = "222222";
        host.querySelector("#pin-new-confirm").value = "222222";
        host.querySelector("#hidden-change-pin-btn").click();
        await waitUntil(() => current.hiddenPinSalt !== oldSalt);

        assertTrue(current.hiddenPinSalt !== oldSalt, "새 솔트가 생성되어야 함");
        assertTrue(
          host.querySelector("#hidden-data-status").textContent.includes("변경")
        );
      } finally {
        cleanup();
        host.remove();
      }
    });

    runner.test("hiddenMenuView: 백업 복원 후 PIN 미설정 시 재설정 안내 및 새 암호 등록 동작", async () => {
      const host = createMountedHost();
      let cleanup = () => {};

      try {
        let current = createDefaultSettings();
        cleanup = renderHiddenMenuView(
          host,
          {
            settings: current,
            stages: [],
            speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
          },
          {
            onSaveSettings: async (updated) => {
              current = updated;
            },
            onImportCsv: async () => ({ totalItems: 0, totalStages: 0 }),
            onUnlockStage: async () => {},
            onExportBackup: async () => "{}",
            onRestoreBackup: async () => ({
              itemCount: 2,
              stageCount: 1,
              progressCount: 1,
              pinResetRequired: true,
            }),
            onResetSample: async () => {},
            onClearAll: async () => {},
            onBackToMap: () => {},
          }
        );

        assertEqual(
          host.querySelector("#pin-current").closest(".field-group").hidden,
          true,
          "PIN 미설정 상태에서는 현재 암호 입력이 숨겨져야 함"
        );
        host.querySelector("#pin-new").value = "654321";
        host.querySelector("#pin-new-confirm").value = "654321";
        host.querySelector("#hidden-change-pin-btn").click();
        await waitUntil(() => current.hiddenPinHash !== null);

        assertTrue(current.hiddenPinHash !== null);
        assertTrue(
          host.querySelector("#hidden-data-status").textContent.includes("등록")
        );
      } finally {
        cleanup();
        host.remove();
      }
    });
  }

  runner.test("hiddenMenuView: 확인창 작업 실패 시 오류 표시·재시도 가능 상태 유지 및 unhandled rejection 없음", async () => {
    const host = createMountedHost();
    let cleanup = () => {};
    const unhandled = [];
    const onUnhandled = (event) => {
      unhandled.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener("unhandledrejection", onUnhandled);
    try {
      cleanup = renderHiddenMenuView(
        host,
        {
          settings: createDefaultSettings(),
          stages: [],
          speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
        },
        {
          onSaveSettings: async () => {},
          onImportCsv: async () => ({
            totalItems: 0,
            totalStages: 0,
          }),
          onUnlockStage: async () => {},
          onExportBackup: async () => "{}",
          onRestoreBackup: async () => ({
            itemCount: 0,
            stageCount: 0,
            progressCount: 0,
          }),
          onResetSample: async () => {
            throw new Error("샘플 CSV 파싱 오류 테스트");
          },
          onClearAll: async () => {},
          onBackToMap: () => {},
        }
      );

      host.querySelector("#hidden-reset-sample-btn").click();
      const confirmSlot = host.querySelector(".inline-confirm-box");
      assertTrue(confirmSlot !== null && !confirmSlot.hidden);
      const yesBtn = Array.from(confirmSlot.querySelectorAll("button")).find(
        (btn) => btn.textContent.includes("예")
      );
      assertTrue(yesBtn !== undefined);
      yesBtn.click();
      await flushAsync();

      assertEqual(confirmSlot.hidden, false, "실패 시 확인창 유지");
      const alertEl = confirmSlot.querySelector('[role="alert"]');
      assertTrue(alertEl !== null && !alertEl.hidden, "오류 메시지 표시");
      assertTrue(alertEl.textContent.includes("샘플 CSV 파싱 오류 테스트"));
      assertEqual(yesBtn.disabled, false, "재시도 가능하도록 버튼 재활성화");
      assertEqual(unhandled.length, 0, "unhandled rejection 없음");
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
      cleanup();
      host.remove();
    }
  });

  runner.test("hiddenMenuView: 복원 버튼 키보드 접근 및 CSV 입력 aria-label 제공", () => {
    const host = createMountedHost();
    let cleanup = () => {};
    try {
      cleanup = renderHiddenMenuView(
        host,
        {
          settings: createDefaultSettings(),
          stages: [],
          speechService: new SpeechService({ synth: null, UtteranceCtor: null }),
        },
        {
          onSaveSettings: async () => {},
          onImportCsv: async () => ({ totalItems: 0, totalStages: 0 }),
          onUnlockStage: async () => {},
          onExportBackup: async () => "{}",
          onRestoreBackup: async () => ({
            itemCount: 0,
            stageCount: 0,
            progressCount: 0,
          }),
          onResetSample: async () => {},
          onClearAll: async () => {},
          onBackToMap: () => {},
        }
      );

      const restoreBtn = host.querySelector("#hidden-restore-json-btn");
      assertTrue(restoreBtn !== null, "키보드 접근 가능한 복원 버튼 존재");
      assertEqual(restoreBtn.tagName, "BUTTON");
      const restoreInput = host.querySelector("#hidden-restore-json-input");
      assertTrue(restoreInput !== null && restoreInput.hidden);
      assertEqual(
        host.querySelector("label.btn"),
        null,
        "숨긴 input을 감싼 label.btn 제거"
      );
      let triggered = 0;
      const originalClick = restoreInput.click.bind(restoreInput);
      restoreInput.click = () => {
        triggered += 1;
      };
      restoreBtn.click();
      restoreInput.click = originalClick;
      assertEqual(triggered, 1, "복원 버튼 클릭 시 파일 선택 input 트리거");

      const csvInput = host.querySelector("#hidden-csv-file-input");
      assertTrue(csvInput !== null);
      assertTrue(
        (csvInput.getAttribute("aria-label") || "").length > 0,
        "CSV 파일 입력에 aria-label 제공"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  if (typeof fetch === "function") {
    runner.test("index.html: CSP 메타 태그(script-src 'self') 및 외부 themeInit.js 분리 확인", async () => {
      const htmlRes = await fetch("../index.html");
      assertTrue(htmlRes.ok, "index.html 응답 확인");
      const html = await htmlRes.text();
      assertTrue(
        html.includes("Content-Security-Policy") &&
          html.includes("script-src 'self'"),
        "CSP script-src 'self' 메타 태그 확인"
      );
      assertTrue(
        html.includes('./src/themeInit.js"'),
        "외부 themeInit.js 스크립트 참조 확인"
      );
      const inlineScriptBlocks = html.match(/<script(?![^>]*\bsrc=)[^>]*>/gi);
      assertEqual(inlineScriptBlocks, null, "인라인 <script> 블록이 없어야 함");
    });

    runner.test("README.md: 번호 제목(## 1.~4.) 및 코드 블록 닫힘 구조 검증", async () => {
      const readmeRes = await fetch("../README.md");
      assertTrue(readmeRes.ok, "README.md 응답 확인");
      const md = await readmeRes.text();
      assertTrue(md.includes("## 1. 초기 실행 방법"), "1번 제목 확인");
      assertTrue(md.includes("## 2. 주요 기능"), "2번 제목 확인");
      assertTrue(md.includes("## 3. CSV 파일 형식"), "3번 제목 확인");
      assertTrue(md.includes("## 4. GitHub Pages에서 실행"), "4번 제목 확인");
      const fenceCount = (md.match(/```/g) || []).length;
      assertEqual(fenceCount % 2, 0, "모든 코드 블록 펜스가 닫혀 있어야 함");
    });
    runner.test("PWA 정적 자산(manifest.json, SVG/PNG 아이콘, sw.js) 정상 응답 검증", async () => {
      const manifestRes = await fetch("../manifest.json");
      assertTrue(manifestRes.ok, "manifest.json 응답 확인");
      const manifest = await manifestRes.json();
      assertEqual(manifest.display, "standalone");
      assertEqual(manifest.start_url, "./index.html");
      assertTrue(
        manifest.icons.some((i) => i.sizes === "192x192" && i.type === "image/png"),
        "192x192 PNG 아이콘 포함 확인"
      );
      assertTrue(
        manifest.icons.some((i) => i.sizes === "512x512" && i.type === "image/png"),
        "512x512 PNG 아이콘 포함 확인"
      );

      for (const path of [
        "../icons/icon.svg",
        "../icons/icon-180.png",
        "../icons/icon-192.png",
        "../icons/icon-512.png",
        "../sw.js",
      ]) {
        const res = await fetch(path);
        assertTrue(res.ok, `${path} 응답 확인 (HTTP ${res.status})`);
        if (path === "../sw.js") {
          const swText = await res.text();
          assertTrue(
            swText.includes("staleWhileRevalidateWithCache") &&
              swText.includes('cache: "no-cache"'),
            "sw.js 프로덕션 캐시 자동 갱신(SWR + no-cache) 확인"
          );
          assertTrue(
            /const CACHE_NAME = "vocaquest-shell-v\d+"/.test(swText),
            "버전별 캐시명 사용 확인"
          );
          assertTrue(
            swText.includes("await caches.delete(CACHE_NAME)"),
            "설치 실패 시 부분 캐시 정리 확인"
          );
          assertTrue(
            swText.includes("filter((key) => key !== CACHE_NAME)"),
            "활성화 시 이전 버전 캐시 삭제 확인"
          );
          assertTrue(
            swText.includes('hostname === "[::1]"'),
            "Service Worker 로컬 판정 IPv6 루프백 포함 확인"
          );
        }
      }
    });

    runner.test("Service Worker/문서/로컬 판정 일치 및 하드코딩 샘플 건수 제거 확인", async () => {
      const [swText, readmeText, mainText, hiddenText, mapText] =
        await Promise.all([
          fetch("../sw.js").then((res) => res.text()),
          fetch("../README.md").then((res) => res.text()),
          fetch("../src/main.js").then((res) => res.text()),
          fetch("../src/ui/hiddenMenuView.js").then((res) => res.text()),
          fetch("../src/ui/stageMapView.js").then((res) => res.text()),
        ]);

      assertTrue(
        swText.includes("isLocalDev") &&
          swText.includes('hostname === "[::1]"') &&
          swText.includes("networkFirstWithCache") &&
          swText.includes("staleWhileRevalidateWithCache"),
        "sw.js 네트워크 우선/SWR 분기와 IPv6 로컬 판정 확인"
      );
      assertTrue(
        readmeText.includes("네트워크 우선") &&
          readmeText.includes("Stale-While-Revalidate") &&
          readmeText.includes("[::1]"),
        "README가 실제 Service Worker 전략과 일치"
      );
      assertTrue(
        mainText.includes("isLocalLoopbackHostname(window.location.hostname)"),
        "main.js 로컬 보안 컨텍스트 판정 통일"
      );
      assertTrue(
        mainText.includes("report.errors.length > 0") &&
          !mainText.includes("60단어"),
        "샘플 재설정 시 파싱 오류 확인 및 60단어 하드코딩 제거"
      );
      assertTrue(
        !hiddenText.includes("60단어") && !mapText.includes("60단어"),
        "히든 메뉴/스테이지 맵 60단어 하드코딩 제거"
      );
      assertTrue(
        mainText.includes("function assertStageUnchanged(") &&
          (mainText.match(/assertStageUnchanged\(/g) || []).length >= 6,
        "플래시카드/퀴즈 저장 경로의 stale 스테이지 검증 연결"
      );
      assertTrue(
        mainText.includes("isDeckOrStageScope(change?.scope)") &&
          mainText.includes("스테이지 맵으로 이동했습니다"),
        "deck/stage 원격 변경 시 안내 후 스테이지 맵 이동"
      );
    });

    runner.test("다크 모드 텍스트 대비 WCAG AA(4.5:1) 및 적용 토큰 확인", async () => {
      const [cssText, quizText] = await Promise.all([
        fetch("../styles/main.css").then((res) => res.text()),
        fetch("../src/ui/quizView.js").then((res) => res.text()),
      ]);
      const darkMatch = cssText.match(
        /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/
      );
      assertTrue(darkMatch !== null, "다크 모드 토큰 블록 존재");
      const darkBlock = darkMatch[1];
      const readHex = (token) => {
        const m = darkBlock.match(
          new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})`)
        );
        assertTrue(m !== null, `${token} 토큰 존재`);
        return m[1];
      };
      const luminance = (hex) => {
        const channels = [1, 3, 5].map((idx) => {
          const value = parseInt(hex.slice(idx, idx + 2), 16) / 255;
          return value <= 0.03928
            ? value / 12.92
            : Math.pow((value + 0.055) / 1.055, 2.4);
        });
        return (
          0.2126 * channels[0] +
          0.7152 * channels[1] +
          0.0722 * channels[2]
        );
      };
      const contrast = (fg, bg) => {
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      };

      const successText = readHex("--success-text");
      const successBg = readHex("--success-bg");
      const dangerText = readHex("--danger-text");
      const dangerBg = readHex("--danger-bg");
      const surfaceBg = readHex("--bg-surface");
      assertTrue(
        contrast(successText, successBg) >= 4.5,
        `다크 success-text/success-bg 대비 ${contrast(successText, successBg).toFixed(2)}`
      );
      assertTrue(
        contrast(dangerText, surfaceBg) >= 4.5,
        `다크 danger-text/bg-surface 대비 ${contrast(dangerText, surfaceBg).toFixed(2)}`
      );
      assertTrue(
        contrast(dangerText, dangerBg) >= 4.5,
        `다크 danger-text/danger-bg 대비 ${contrast(dangerText, dangerBg).toFixed(2)}`
      );
      assertTrue(
        /\.btn-danger-outline\s*\{[^}]*color:\s*var\(--danger-text\)/.test(
          cssText
        ),
        "btn-danger-outline 텍스트 토큰 적용"
      );
      assertTrue(
        /\.stage-card\.cleared\s+\.stage-name\s*\{[^}]*color:\s*var\(--success-text\)/.test(
          cssText
        ),
        "cleared stage-name 텍스트 토큰 적용"
      );
      assertTrue(
        quizText.includes('inlineNotice.style.color = "var(--danger-text)"') &&
          !quizText.includes('inlineNotice.style.color = "var(--danger)"'),
        "퀴즈 안내문 danger-text 토큰 적용"
      );
    });
  }
}
