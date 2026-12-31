# SiDrip — Дневник CGM (Expo / Android)

Готовый проект для сборки установочного `.apk` через **Expo EAS**.

## Что включено
- Локальная БД `expo-sqlite` (`cgm_entries`, дедупликация `ON CONFLICT(ts)`)
- Импорт выгрузок xDrip+: JSON, ZIP (распаковка через `fflate`) и SQLite (`BgReadings`)
- Устойчивый опрос `http://127.0.0.1:17580` (`inFlightRef`, `AbortController`, пауза в фоне через `AppState`)
- **Прямой приём CGM Broadcast без xDrip+** (`plugins/withCgmBroadcast.js` — нативный Kotlin `BroadcastReceiver` для **SibiGlucoPro** / `Librepatched/640G` / `NS_EMULATOR` / `BgEstimate` / `AAPS NEW_SGV`, без лишних npm-пакетов)
- Встроенный плагин `plugins/withCleartextTraffic.js` (разрешает локальный HTTP на Android 9+ без лишних пакетов)
- Прогноз глюкозы на +15 / +30 / +60 / +120 мин (взвешенная регрессия, ускорение, IOB и прогноз подъёма от еды)
- 5-уровневый TIR (ATTD), GMI, CV% (цель ≤36%), счётчик эпизодов гипо, суточный профиль AGP (перцентили 10–90% / 25–75% / медиана)
- Уведомление об устаревших данных сенсора (>15 мин) и карточка «Правило 15» с таймером перепроверки на 15 мин
- «Сводка для врача» через системную кнопку Share (Telegram / WhatsApp / почта)
- Вращающийся вектор направления как в xDrip+ (угол наклона, двойная стрелка при быстром темпе)
- Мультимодальный ИИ-клиент (`OpenRouter`, `Gemini`, `Mistral`, `Groq`) с диалогом и ключами в `expo-secure-store`

## Сборка APK через EAS (на ПК или в GitHub Codespaces)
```bash
npm install
npx tsc --noEmit
npx eas-cli login
EAS_NO_VCS=1 npx eas-cli build -p android --profile preview
```

## Сборка с телефона без ПК
1. Загрузите содержимое архива в новый репозиторий на GitHub.
2. Откройте https://expo.dev → выберите проект → подключите репозиторий GitHub.
3. Нажмите **Build → Android → preview** (вы получите ссылку на скачивание `.apk`).
   Либо добавьте секрет `EXPO_TOKEN` в настройках репозитория и запустите Actions → **Build Android APK (EAS)**.

## Бесплатная сборка APK без лимитов Expo (GitHub Actions + Gradle)
Скопируйте `sidrip/.github/workflows/local-android-apk.yml` в `.github/workflows/local-android-apk.yml` в корне репозитория, сделайте `git push`, затем откройте вкладку **Actions → Build Android APK (Free Gradle) → Run workflow**. Готовый `.apk` появится в **Artifacts** (`sidrip-android-apk`).
