// 저장된 테마를 CSS 적용 전에 복원해 다크 모드 깜빡임(FOUC)을 방지합니다.
try {
  if (localStorage.getItem("vocaquest-theme") === "dark") {
    document.documentElement.dataset.theme = "dark";
  }
} catch {
  /* localStorage 사용 불가 환경에서는 라이트 모드 기본값 유지 */
}
