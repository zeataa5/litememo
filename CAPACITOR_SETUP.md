# LiteMemo Capacitor 네이티브 앱 빌드 가이드

라이트메모는 **GitHub Pages(웹 PWA)**와 **Capacitor 네이티브 앱(Android / iOS)**을 같은 코드베이스로 지원합니다.

- **웹 / PWA 실행 시:** `IndexedDbStorageAdapter` 자동 선택 (`notes`, `images`, `image_meta`)
- **Capacitor 네이티브 실행 시:** `CapacitorStorageAdapter` 자동 선택 (`@capacitor-community/sqlite` + `@capacitor/filesystem` `DATA` 디렉터리)

---

## 사전 준비

- **Node.js 20 LTS 이상** (`node -v`, `npm -v`)
- **Android 빌드:** Android Studio + Android SDK
- **iOS 빌드:** macOS + Xcode + CocoaPods

## 최초 설치 및 네이티브 프로젝트 생성

```bash
# 1. Capacitor 및 네이티브 플러그인 설치
npm install

# 2. Android 프로젝트 생성 및 웹 자산 동기화 (dist/ 자동 생성)
npm run cap:add:android

# (macOS에서 iOS 프로젝트 추가 시)
npm run cap:add:ios
```

## 코드 수정 후 네이티브 앱 반영 및 실행

```bash
# dist/ 갱신 + 네이티브 프로젝트 동기화
npm run cap:sync

# IDE에서 열기
npm run cap:open:android
npm run cap:open:ios
```

## 네이티브에서 자동으로 활성화되는 동작

1. **영구 저장 (SQLite + 앱 전용 파일 저장소):** 브라우저 저장소 정리 대상에서 벗어나며, 이미지는 `Capacitor.convertFileSrc()`로 디스크에서 직접 렌더링됩니다.
2. **앱 백그라운드 즉시 저장:** `@capacitor/app`의 `appStateChange` 이벤트에 맞춰 미저장 변경 사항을 즉시 커밋합니다.
3. **네이티브 백업 공유:** 사이드바의 **JSON 백업** 실행 시 임시 파일 작성 후 OS 공유 시트(`@capacitor/share`)로 파일 앱·클라우드·메신저에 바로 저장할 수 있습니다.
4. **Service Worker 자동 비활성화:** 네이티브 번들 WebView에서는 `sw.js`를 등록하지 않아 자산 충돌을 방지합니다.
