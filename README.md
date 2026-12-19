# GLM Fast Translator (SillyTavern Extension)

SillyTavern에서 GLM 모델의 장점은 살리고, 특유의 문체 단점(대시 남발, 과한 비유, 느끼한 번역투)을 번역 단계에서 빠르고 담백하게 다듬어주는 확장 프로그램입니다.

## 주요 기능
- **실리태번 연결 프로필(Connection Profile) 연동**: 별도 API 키 입력 없이 저장된 번역용 프로필(예: 일반 Gemma 등)을 선택해 바로 사용
- **확장 내부 스트리밍**: SillyTavern 메인 채팅 스트리밍이 꺼져 있어도 번역 결과는 실시간으로 빠르게 출력
- **장문 병렬 쪼개기**: 긴 답변은 문단 단위로 최대 3등분하여 동시 번역
- **GLM 문체 교정 필터**:
  - 대시(`—`, `–`) 자동 정리
  - 과한 비유 및 직역투 순화
  - 장황한 지문 20% 다이어트 (옵션)

## 설치 방법 (SillyTavern)
SillyTavern 상단 **확장(Extensions)** → **확장 설치(Install Extension)**에 이 저장소 URL을 입력하거나, 아래 명령어로 직접 클론하세요:

```bash
git clone https://github.com/zpdl2331-cyber/st-glm-fast-translator.git
```
