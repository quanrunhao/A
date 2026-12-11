# LoopLab

Stable Audio Open으로 루프/파트를 만드는 개인용 사이트.

- `index.html` ... 화면(GitHub Pages로 서빙). 맨 위 `const VERSION='V00N'` 한 곳만 올리면 폰에 업데이트 알림이 뜹니다.
- `pc/server.py` ... PC(GPU)에서 도는 서버. `pc/start.bat`이 실행할 때마다 이 파일과 화면 파일을 자동으로 최신화합니다.
- `endpoint` 브랜치 ... PC가 현재 접속 주소를 기록하는 곳 (자동 갱신).

비밀값(접속 키, GitHub 토큰)은 PC의 `key.txt`, `gh_token.txt`에만 있고 저장소에는 올리지 않습니다.
