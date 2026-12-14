# 메모 라이트 (Memo Lite) Capacitor 네이티브 앱 빌드 가이드

메모 라이트는 **GitHub Pages(웹 PWA)**와 **Capacitor 네이티브 앱(Android / iOS)**을 같은 코드베이스로 지원합니다.

- **웹 / PWA 실행 시:** `IndexedDbStorageAdapter` 자동 선택 (`notes`, `images`, `image_meta`)
- **Capacitor 네이티브 실행 시:** `CapacitorStorageAdapter` 자동 선택 (`@capacitor-community/sqlite` + `@capacitor/filesystem` — Android `DATA`, iOS `LIBRARY_NO_CLOUD`)

---

## 가장 간단한 방법: GitHub Actions 자동 APK 빌드 (Android)

PC에 Node.js나 Android Studio를 설치하지 않아도, `main` 브랜치에 푸시되거나 GitHub **Actions → Build Android APK → Run workflow**를 실행하면 자동으로 `.apk`가 생성됩니다.

- **바로 설치하기 (권장):** GitHub 저장소의 **Releases → `android-latest`** 에서 `memo-lite-android.apk`를 스마트폰으로 직접 내려받아 설치하세요.
- **Release APK (`android:debuggable="false"`) & 덮어쓰기 업데이트 지원:** CI는 `./gradlew assembleRelease`로 릴리스 APK를 빌드하고 `zipalign`·`apksigner`로 서명·검증합니다(`aapt2 dump badging`으로 `application-debuggable` 미포함 검증).
  - **기본 호환 모드:** 전용 릴리스 시크릿이 없으면 기존 `ANDROID_DEBUG_KEYSTORE_BASE64` 고정 키로 릴리스 APK를 서명하므로, 기존에 설치된 앱을 삭제하지 않고 덮어쓰기 설치해도 저장된 메모와 사진이 그대로 유지되면서 `debuggable=false` 보안이 적용됩니다.
  - **전용 릴리스 키스토어 전환 방법 (선택):** 추후 Google Play 배포나 별도 릴리스 키로 전환하려면 저장소의 **Settings → Secrets and variables → Actions**에 아래 4개 시크릿을 모두 등록하세요. (`ANDROID_RELEASE_KEYSTORE_BASE64`가 설정되면 나머지 3개도 필수이며, 키가 바뀌면 기존 설치 앱은 백업 후 재설치가 필요합니다.)
    - `ANDROID_RELEASE_KEYSTORE_BASE64`: JKS/PKCS12 키스토어 파일의 Base64 문자열
    - `ANDROID_RELEASE_STORE_PASSWORD`: 키스토어 비밀번호
    - `ANDROID_RELEASE_KEY_ALIAS`: 서명 키 별칭(alias)
    - `ANDROID_RELEASE_KEY_PASSWORD`: 서명 키 비밀번호
- **워크플로 아티팩트:** 각 실행의 **Actions → Artifacts (`memo-lite-android-apk`)**에서도 30일간 다운로드할 수 있습니다.

---

## PC에서 직접 빌드할 때 (사전 준비)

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
  - `android:usesCleartextTraffic="false"` (평문 HTTP 트래픽 차단)
- **배경:** Android Auto Backup은 앱당 **25MB 용량 제한**이 있으며, Android 12+에서는 `allowBackup="false"`만으로 기기 간 전송(device-to-device transfer)이 차단되지 않습니다. `@capacitor-community/sqlite` 공식 문서에서도 `allowBackup="false"`와 `dataExtractionRules` 설정을 함께 권장합니다.
- **권장 백업 방법:** 기기 이전이나 백업이 필요할 때는 앱 내 사이드바의 **JSON 백업** 기능을 사용하세요.

### 2. iOS 카메라·사진 보관함 권한 문구 (`Info.plist`)

- **자동 패치 항목:** `ios/App/App/Info.plist`에 아래 3가지 필수 권한 설명 키를 자동 추가/갱신합니다. (누락 시 iOS에서 카메라·앨범 버튼 탭 즉시 앱이 크래시합니다.)
  - `NSCameraUsageDescription`: `"메모에 사진을 촬영해 첨부하기 위해 카메라 접근 권한이 필요합니다."`
  - `NSPhotoLibraryUsageDescription`: `"앨범에서 사진을 선택해 메모에 첨부하기 위해 사진 보관함 접근 권한이 필요합니다."`
  - `NSPhotoLibraryAddUsageDescription`: `"압축 보관된 메모 이미지를 기기 앨범에 저장하기 위해 사진 추가 권한이 필요합니다."`

### 3. iOS SQLite 경로 및 iCloud 백업 정책 (`capacitor.config.json` & `capacitorAdapter.js`)

- **기본 정책 (Android · iOS 모두 OS 클라우드 자동 백업 비활성화 — DB·사진 일관성 유지):**
  - `@capacitor-community/sqlite` 6.0.2는 `iosDatabaseLocation: "Library/CapacitorDatabase"` 생성 시(`UtilsFile.swift` `createDatabaseLocation`) **`isExcludedFromBackup = true`를 설정해 iCloud 백업에서 제외**합니다.
  - 만약 첨부 이미지를 iCloud 백업 대상인 `Directory.DATA`(iOS `Documents/`)에 두면 iCloud 복원 시 **사진만 복원되고 메모 DB는 없는 불일치**가 생깁니다. 이를 방지하기 위해 `CapacitorStorageAdapter`는 iOS에서 이미지를 **`Directory.LibraryNoCloud` (`LIBRARY_NO_CLOUD`)**에 저장하여 DB와 사진 모두 iCloud 자동 백업에서 일관되게 제외합니다.
  - 따라서 **Android와 iOS 모두 OS 자동 클라우드 백업은 꺼져 있으며**(SQLite WAL 파일 손상 및 Android 25MB 제한 방지), 기기 교체·분실 대비 백업은 앱 내 사이드바의 **JSON 백업(스트리밍)**으로 iCloud Drive·Google Drive·파일 앱에 저장하는 방식을 권장합니다.
- **참고 (iOS에서 iCloud 자동 백업을 직접 켜려는 경우):**
  - SQLite DB(`iosDatabaseLocation`)와 이미지 저장 디렉터리(`imageDirectory`)를 **둘 다** iCloud 백업 포함 경로(`Documents` / `Directory.DATA`)로 맞추어야 메모와 사진이 함께 백업·복원됩니다. 단, 실시간 쓰기 중인 SQLite DB를 OS 파일 백업에 맡기면 백업 시점에 따라 손상 위험이 있으며 iCloud 저장 용량을 차지합니다.

## 네이티브에서 자동으로 활성화되는 동작

1. **영구 저장 (SQLite + 앱 전용 파일 저장소):** 브라우저 저장소 정리 대상에서 벗어나며, 이미지는 `Capacitor.convertFileSrc()`로 디스크에서 직접 렌더링됩니다.
2. **앱 백그라운드 즉시 저장:** `@capacitor/app`의 `appStateChange` 이벤트에 맞춰 미저장 변경 사항을 즉시 커밋합니다.
3. **네이티브 백업 공유:** 사이드바의 **JSON 백업** 실행 시 임시 파일 작성 후 OS 공유 시트(`@capacitor/share`)로 파일 앱·클라우드·메신저에 바로 저장할 수 있습니다.
4. **Service Worker 자동 비활성화:** 네이티브 번들 WebView에서는 `sw.js`를 등록하지 않아 자산 충돌을 방지합니다.
