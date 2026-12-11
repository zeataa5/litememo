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
# dist/ 갱신 + 네이티브 프로젝트 동기화 + 네이티브 설정 자동 패치
npm run cap:sync

# 네이티브 설정 패치만 단독 실행 (멱등)
npm run cap:configure

# IDE에서 열기
npm run cap:open:android
npm run cap:open:ios
```

## 네이티브 자동 설정 (`npm run cap:configure`)

`android/`와 `ios/` 디렉터리는 `.gitignore` 대상이므로, `cap:add:android`, `cap:add:ios`, `cap:sync` 실행 시 `scripts/configure-native.mjs`가 자동으로 호출되어 필수 네이티브 설정을 멱등하게 적용합니다.

### 1. Android 자동 백업·기기 전송 비활성화 (`AndroidManifest.xml` & `data_extraction_rules.xml`)

- **자동 패치 항목:** `android/app/src/main/AndroidManifest.xml`의 `<application>` 태그에 아래 속성을 적용하고, Android 12+(API 31+)용 `android/app/src/main/res/xml/data_extraction_rules.xml`을 생성합니다.
  - `android:allowBackup="false"`
  - `android:fullBackupContent="false"`
  - `android:dataExtractionRules="@xml/data_extraction_rules"` (`cloud-backup`·`device-transfer` 모두 DB/파일 제외)
- **배경:** Android Auto Backup은 앱당 **25MB 용량 제한**이 있으며, Android 12+에서는 `allowBackup="false"`만으로 기기 간 전송(device-to-device transfer)이 차단되지 않습니다. `@capacitor-community/sqlite` 공식 문서에서도 `allowBackup="false"`와 `dataExtractionRules` 설정을 함께 권장합니다.
- **권장 백업 방법:** 기기 이전이나 백업이 필요할 때는 앱 내 사이드바의 **JSON 백업** 기능을 사용하세요.

### 2. iOS 카메라·사진 보관함 권한 문구 (`Info.plist`)

- **자동 패치 항목:** `ios/App/App/Info.plist`에 아래 3가지 필수 권한 설명 키를 자동 추가/갱신합니다. (누락 시 iOS에서 카메라·앨범 버튼 탭 즉시 앱이 크래시합니다.)
  - `NSCameraUsageDescription`: `"메모에 사진을 촬영해 첨부하기 위해 카메라 접근 권한이 필요합니다."`
  - `NSPhotoLibraryUsageDescription`: `"앨범에서 사진을 선택해 메모에 첨부하기 위해 사진 보관함 접근 권한이 필요합니다."`
  - `NSPhotoLibraryAddUsageDescription`: `"압축 보관된 메모 이미지를 기기 앨범에 저장하기 위해 사진 추가 권한이 필요합니다."`

### 3. iOS SQLite 경로 및 iCloud 백업 정책 (`capacitor.config.json`)

- **기본 설정 (`Library/CapacitorDatabase` — iCloud 백업 포함):**
  - `capacitor.config.json`의 `plugins.CapacitorSQLite.iosDatabaseLocation`은 `"Library/CapacitorDatabase"`로 설정되어 있습니다.
  - 이 경로는 iCloud 백업 대상에 포함되며, 첨부 이미지를 저장하는 `@capacitor/filesystem`의 `Directory.DATA`(iOS `Documents/`) 역시 iCloud 백업 대상이므로 **메모 DB와 첨부 이미지의 백업 정책이 일관되게 유지**됩니다.
- **iCloud 백업에서 제외하려는 경우:**
  - SQLite DB 위치를 `Library/Caches` 등 비백업 경로로 바꾸거나 네이티브에서 `NSURLIsExcludedFromBackupKey`를 적용해야 하며, 첨부 이미지도 `@capacitor/filesystem`의 `Directory.LibraryNoCloud`(`'LIBRARY_NO_CLOUD'`)로 함께 맞춰 DB와 이미지의 백업 상태가 어긋나지 않도록 관리해야 합니다.

## 네이티브에서 자동으로 활성화되는 동작

1. **영구 저장 (SQLite + 앱 전용 파일 저장소):** 브라우저 저장소 정리 대상에서 벗어나며, 이미지는 `Capacitor.convertFileSrc()`로 디스크에서 직접 렌더링됩니다.
2. **앱 백그라운드 즉시 저장:** `@capacitor/app`의 `appStateChange` 이벤트에 맞춰 미저장 변경 사항을 즉시 커밋합니다.
3. **네이티브 백업 공유:** 사이드바의 **JSON 백업** 실행 시 임시 파일 작성 후 OS 공유 시트(`@capacitor/share`)로 파일 앱·클라우드·메신저에 바로 저장할 수 있습니다.
4. **Service Worker 자동 비활성화:** 네이티브 번들 WebView에서는 `sw.js`를 등록하지 않아 자산 충돌을 방지합니다.
