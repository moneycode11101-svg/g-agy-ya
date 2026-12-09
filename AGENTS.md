# 버전관리 정책 — 1티어 · 공개 (`1-public`)

- **등급**: **1티어 · 공개** (`g-agy-ya` 공개 저장소).
- 코드 수정·생성·삭제 검증 통과 시 `~/.skills-vault/core/git-ship/SKILL.md` 절차로 파일명을 명시해 **로컬 커밋 + 1줄 보고**까지만 수행한다.
- **자동 푸시 금지.** 원격 `git push`·PR·릴리즈는 개인정보·시크릿 점검 후 사용자 명시 승인 또는 `git-ship` 요청 시에만 수행한다.
- `git push --force`·`reset --hard` 금지.
