
# VocaQuest - 스테이지 영단어 암기 게임 (PWA)

중학생이 10개 단위 스테이지와 오답 가중치 누적 복습으로 영어 단어·관용구를 학습할 수 있도록 만든 순수 웹/PWA 애플리케이션입니다.
별도 빌드 도구나 Xcode 없이 macOS(12.7+), Windows, Android, iOS 브라우저에서 실행할 수 있습니다.

## 1. 초기 실행 방법 (로컬 개발 서버)

1. PNG 앱 아이콘 생성 (최초 1회):
   ```bash
   python3 scripts/generate_icons.py
   ```
2. 로컬 HTTP 서버 실행:
   ```bash
   python3 -m http.server 8000
   ```
3. 브라우저(Chrome 또는 Safari)에서 접속:
   - 게임 실행: `http://localhost:8000/index.html`
   - 자동 단위·통합 테스트: `http://localhost:8000/tests/testRunner.html`

## 2. 주요 기능

- **Day → 3스테이지 자동 분할**: Day별 30항목(단어 27 + 관용구 3)을 겹치지 않게 단어 9 + 관용구 1씩 3개 스테이지로 랜덤 배정
- **10개 플래시카드 스와이프**: 3D 카드 플립, 마우스/터치 드래그, 키보드(Space 뒤집기, ← 몰라요, → 외웠어요, A 발음, E 예문), Web Speech API 영어 발음 재생
- **양방향 타이핑 1차·누적 퀴즈**: 한↔영 혼합 / 한→영 / 영→한 설정 가능, 초성/스펠링 힌트, 이전 통과 스테이지에서 복습 기한(due) 기반 간격 반복(SRS) 누적 출제 (졸업 기준·재출제 간격·플래시카드 기록 방식은 히든 메뉴에서 조정)
- **암호 잠금 부모님 히든 메뉴**: 상단 VocaQuest 로고를 5회 연속 클릭해 진입 (PBKDF2 + 랜덤 Salt 인증)
  - 1차 퀴즈 해금 조건(플래시카드 완료 필수 여부), 1차 통과 기준(%), 누적 허용 오답 수(문제), 누적 문항 수, 오답 가중치, 출제 방향, TTS 속도 설정
  - CSV 가져오기(Day별 병합/전체 교체), 스테이지 수동 해금, JSON 전체 백업/복원

## 3. CSV 파일 형식

- 필수 컬럼: `day`, `type` (`word` 또는 `idiom`), `english`, `korean`
- 선택 컬럼: `phonetic`, `example_en`, `example_ko`
- 발음기호(`ə`, `ʃ`, `ː` 등)를 포함하는 경우 엑셀에서 반드시 **CSV UTF-8 (쉼표로 분리)** 형식으로 저장하세요.
- 저작권 보호를 위해 개인 교재 단어장은 로컬 브라우저(IndexedDB)에만 불러와 사용하세요.

## 4. GitHub Pages에서 실행 (HTTPS)

- 주소: `https://<사용자명>.github.io/vocaquest/`
- 모든 리소스가 상대경로(`./...`)라서 하위 경로 배포에 그대로 동작합니다.
- HTTPS 환경이므로 Service Worker(오프라인 캐시)와 Web Crypto(PIN 인증)가 모두 활성화됩니다.
- 학습 진도는 단어 데이터와 마찬가지로 기기별(IndexedDB)로 저장됩니다. 기기 간 이동이 필요하면 히든 메뉴의 JSON 백업 → 복원을 사용하세요.
- 프로덕션 Service Worker는 네트워크 백그라운드 재검증(Stale-While-Revalidate)으로 캐시를 자동 갱신합니다.


