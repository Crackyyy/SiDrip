const { withAndroidManifest, withMainApplication, withDangerousMod } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const BROADCAST_ACTIONS = [
  'com.eveningoutpost.dexdrip.BgEstimate',
  'com.eveningoutpost.xdrip.BgEstimate',
  'com.eveningoutpost.dexdrip.NS_EMULATOR',
  'com.eveningoutpost.xdrip.NS_EMULATOR',
  'com.eveningoutpost.dexdrip.NEW_BG_ESTIMATE',
  'com.eveningoutpost.dexdrip.LibreAlarm',
  'com.eveningoutpost.dexdrip.BgEstimateNoData',
  'info.nightscout.client.NEW_SGV',
  'info.nightscout.client.NEW_TREATMENT',
  'com.librelink.app.ThirdPartyIntegration.GLUCOSE_READING',
  'com.fanqies.tomatofn.BgEstimate',
];

function buildReceiverKotlin(pkg) {
  const actionsList = BROADCAST_ACTIONS.map((a) => `            "${a}"`).join(',\n');
  return `package ${pkg}

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject
import java.util.TreeMap

class CgmBroadcastReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
        if (context == null || intent == null) return
        try {
            processIntent(context.applicationContext, intent)
        } catch (t: Throwable) {
            try {
                val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit()
                    .putString(KEY_LAST_ERROR, t.message ?: t.javaClass.simpleName)
                    .putLong(KEY_LAST_RECEIVED_AT, System.currentTimeMillis())
                    .apply()
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        const val PREFS_NAME = "sidrip_cgm_broadcast"
        const val KEY_ENTRIES = "entries_json"
        const val KEY_LAST_ACTION = "last_action"
        const val KEY_LAST_KEYS = "last_keys"
        const val KEY_LAST_MMOL = "last_mmol"
        const val KEY_LAST_TS = "last_ts"
        const val KEY_LAST_RECEIVED_AT = "last_received_at"
        const val KEY_TOTAL_COUNT = "total_count"
        const val KEY_RECENT_ACTIONS = "recent_actions"
        const val KEY_LAST_ERROR = "last_error"
        private const val MAX_ENTRIES = 300
        private const val MGDL_TO_MMOL = 18.0182

        val SUPPORTED_ACTIONS = listOf(
${actionsList}
        )

        fun buildIntentFilter(): IntentFilter {
            return IntentFilter().apply {
                for (action in SUPPORTED_ACTIONS) {
                    addAction(action)
                }
            }
        }

        private data class ParsedPoint(
            val ts: Long,
            val mmol: Double,
            val direction: String,
            val source: String
        )

        private fun normalizeDirection(raw: Any?): String {
            val s = raw?.toString()?.trim().orEmpty()
            return when (s) {
                "1" -> "DoubleUp"
                "2" -> "SingleUp"
                "3" -> "FortyFiveUp"
                "4" -> "Flat"
                "5" -> "FortyFiveDown"
                "6" -> "SingleDown"
                "7" -> "DoubleDown"
                "" -> "Flat"
                else -> s
            }
        }

        private fun toDoubleValue(raw: Any?): Double {
            return when (raw) {
                is Number -> raw.toDouble()
                is String -> raw.trim().replace(',', '.').toDoubleOrNull() ?: Double.NaN
                else -> Double.NaN
            }
        }

        private fun toTimestampMs(raw: Any?): Long {
            val d = toDoubleValue(raw)
            if (d.isFinite() && d > 0.0) {
                val l = d.toLong()
                return if (l < 1_000_000_000_000L) l * 1000L else l
            }
            return -1L
        }

        private fun normalizeMmol(rawVal: Double, isExplicitMmol: Boolean): Double {
            if (!rawVal.isFinite() || rawVal <= 0.0) return Double.NaN
            val mmol = if (!isExplicitMmol && rawVal > 35.0) rawVal / MGDL_TO_MMOL else rawVal
            if (mmol < 0.1 || mmol > 35.0) return Double.NaN
            return Math.round(mmol * 100.0) / 100.0
        }

        private fun parseJsonObject(obj: JSONObject, source: String, nowMs: Long): ParsedPoint? {
            val explicitMmol = toDoubleValue(obj.opt("mmol"))
            val rawBg = when {
                explicitMmol.isFinite() && explicitMmol > 0.0 -> explicitMmol
                obj.has("sgv") -> toDoubleValue(obj.opt("sgv"))
                obj.has("mgdl") -> toDoubleValue(obj.opt("mgdl"))
                obj.has("glucose") -> toDoubleValue(obj.opt("glucose"))
                obj.has("calculated_value") -> toDoubleValue(obj.opt("calculated_value"))
                obj.has("value") -> toDoubleValue(obj.opt("value"))
                obj.has("bg") -> toDoubleValue(obj.opt("bg"))
                else -> Double.NaN
            }
            val mmol = normalizeMmol(rawBg, explicitMmol.isFinite() && explicitMmol > 0.0)
            if (!mmol.isFinite()) return null

            val tsCandidates = listOf(
                obj.opt("date"),
                obj.opt("timestamp"),
                obj.opt("mills"),
                obj.opt("time"),
                obj.opt("ts")
            )
            var ts = -1L
            for (c in tsCandidates) {
                val parsed = toTimestampMs(c)
                if (parsed > 0L) {
                    ts = parsed
                    break
                }
            }
            if (ts <= 0L) ts = nowMs

            val dir = normalizeDirection(
                obj.opt("direction") ?: obj.opt("slopeName") ?: obj.opt("trend")
            )
            return ParsedPoint(ts = ts, mmol = mmol, direction = dir, source = source)
        }

        private fun parseJsonString(raw: String, source: String, nowMs: Long): List<ParsedPoint> {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return emptyList()
            val out = mutableListOf<ParsedPoint>()
            if (trimmed.startsWith("[")) {
                val arr = JSONArray(trimmed)
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    parseJsonObject(obj, source, nowMs)?.let { out.add(it) }
                }
            } else if (trimmed.startsWith("{")) {
                val obj = JSONObject(trimmed)
                parseJsonObject(obj, source, nowMs)?.let { out.add(it) }
            }
            return out
        }

        private fun extractPoints(extras: Bundle?, action: String, nowMs: Long): List<ParsedPoint> {
            if (extras == null) return emptyList()
            val found = mutableListOf<ParsedPoint>()
            val sourceTag = "broadcast"

            // 1) NS_EMULATOR (640g/Eversense / Librepatched / Juggluco)
            val collection = extras.getString("collection")?.lowercase().orEmpty()
            val dataStr = extras.getString("data")
            if (!dataStr.isNullOrBlank()) {
                try {
                    if (collection.isEmpty() || collection == "entries" || collection == "sgv" || collection == "bg") {
                        found.addAll(parseJsonString(dataStr, sourceTag, nowMs))
                    }
                } catch (_: Throwable) {
                }
            }

            // 2) AAPS / NSClient NEW_SGV
            val sgvsStr = extras.getString("sgvs") ?: extras.getString("entries")
            if (found.isEmpty() && !sgvsStr.isNullOrBlank()) {
                try {
                    found.addAll(parseJsonString(sgvsStr, sourceTag, nowMs))
                } catch (_: Throwable) {
                }
            }

            // 3) Standard xDrip+ BgEstimate extras
            if (found.isEmpty()) {
                val rawMmol = toDoubleValue(extras.get("mmol"))
                val rawVal = if (rawMmol.isFinite() && rawMmol > 0.0) {
                    rawMmol
                } else {
                    val keys = listOf(
                        "com.eveningoutpost.dexdrip.Extras.BgEstimate",
                        "com.eveningoutpost.xdrip.Extras.BgEstimate",
                        "BgEstimate",
                        "sgv",
                        "glucose",
                        "bg",
                        "value",
                        "mgdl",
                        "calculated_value"
                    )
                    var v = Double.NaN
                    for (k in keys) {
                        val cand = toDoubleValue(extras.get(k))
                        if (cand.isFinite() && cand > 0.0) {
                            v = cand
                            break
                        }
                    }
                    v
                }
                val mmol = normalizeMmol(rawVal, rawMmol.isFinite() && rawMmol > 0.0)
                if (mmol.isFinite()) {
                    val timeKeys = listOf(
                        "com.eveningoutpost.dexdrip.Extras.Time",
                        "com.eveningoutpost.xdrip.Extras.Time",
                        "Time",
                        "date",
                        "timestamp",
                        "time",
                        "mills",
                        "ts"
                    )
                    var ts = -1L
                    for (tk in timeKeys) {
                        val parsed = toTimestampMs(extras.get(tk))
                        if (parsed > 0L) {
                            ts = parsed
                            break
                        }
                    }
                    if (ts <= 0L) ts = nowMs

                    val dirRaw = extras.get("com.eveningoutpost.dexdrip.Extras.BgSlopeName")
                        ?: extras.get("com.eveningoutpost.xdrip.Extras.BgSlopeName")
                        ?: extras.get("BgSlopeName")
                        ?: extras.get("direction")
                        ?: extras.get("slopeName")
                        ?: extras.get("trend")
                    found.add(
                        ParsedPoint(
                            ts = ts,
                            mmol = mmol,
                            direction = normalizeDirection(dirRaw),
                            source = sourceTag
                        )
                    )
                }
            }

            // 4) Fallback JSON scan for non-standard key names
            if (found.isEmpty() && !action.contains("TREATMENT", ignoreCase = true)) {
                for (k in extras.keySet()) {
                    val s = extras.get(k) as? String ?: continue
                    val t = s.trim()
                    if (t.startsWith("{") || t.startsWith("[")) {
                        try {
                            found.addAll(parseJsonString(t, sourceTag, nowMs))
                        } catch (_: Throwable) {
                        }
                    }
                }
            }

            return found
        }

        fun processIntent(context: Context, intent: Intent) {
            val action = intent.action ?: "unknown"
            val nowMs = System.currentTimeMillis()
            val extras = try {
                intent.extras
            } catch (_: Throwable) {
                null
            }
            val keyNames = try {
                extras?.keySet()?.sorted()?.joinToString(", ") ?: ""
            } catch (_: Throwable) {
                ""
            }

            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val prevCount = prefs.getInt(KEY_TOTAL_COUNT, 0)
            val prevRecent = prefs.getString(KEY_RECENT_ACTIONS, "").orEmpty()
            val shortAction = action.substringAfterLast('.')
            val updatedRecent = (listOf(shortAction) + prevRecent.split(",").map { it.trim() }.filter { it.isNotBlank() && it != shortAction })
                .take(4)
                .joinToString(", ")

            val parsed = extractPoints(extras, action, nowMs)
            val editor = prefs.edit()
                .putString(KEY_LAST_ACTION, action)
                .putString(KEY_LAST_KEYS, keyNames.take(300))
                .putLong(KEY_LAST_RECEIVED_AT, nowMs)
                .putInt(KEY_TOTAL_COUNT, prevCount + 1)
                .putString(KEY_RECENT_ACTIONS, updatedRecent)
                .remove(KEY_LAST_ERROR)

            if (parsed.isNotEmpty()) {
                val map = TreeMap<Long, ParsedPoint>()
                val existingRaw = prefs.getString(KEY_ENTRIES, "[]") ?: "[]"
                try {
                    val existingArr = JSONArray(existingRaw)
                    for (i in 0 until existingArr.length()) {
                        val o = existingArr.optJSONObject(i) ?: continue
                        val ts = o.optLong("ts", -1L)
                        val mmol = o.optDouble("mmol", Double.NaN)
                        if (ts > 0L && mmol.isFinite()) {
                            map[ts] = ParsedPoint(
                                ts = ts,
                                mmol = mmol,
                                direction = o.optString("direction", "Flat"),
                                source = o.optString("source", "broadcast")
                            )
                        }
                    }
                } catch (_: Throwable) {
                }

                for (p in parsed) {
                    map[p.ts] = p
                }

                val entriesList = map.values.toList()
                val trimmed = if (entriesList.size > MAX_ENTRIES) {
                    entriesList.takeLast(MAX_ENTRIES)
                } else {
                    entriesList
                }

                val outArr = JSONArray()
                for (p in trimmed) {
                    outArr.put(
                        JSONObject().apply {
                            put("ts", p.ts)
                            put("mmol", p.mmol)
                            put("direction", p.direction)
                            put("source", p.source)
                        }
                    )
                }

                val latest = trimmed.last()
                editor
                    .putString(KEY_ENTRIES, outArr.toString())
                    .putString(KEY_LAST_MMOL, String.format(java.util.Locale.US, "%.2f", latest.mmol))
                    .putLong(KEY_LAST_TS, latest.ts)
            }

            editor.apply()
            SiDripBroadcastModule.notifyUpdate()
        }
    }
}
`;
}

function buildModuleKotlin(pkg) {
  return `package ${pkg}

import android.content.Context
import android.os.Build
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference

class SiDripBroadcastModule(private val reactCtx: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactCtx) {

    private var dynamicReceiver: CgmBroadcastReceiver? = null
    private var isListening: Boolean = false

    override fun getName(): String = "SiDripBroadcast"

    override fun initialize() {
        super.initialize()
        activeContextRef = WeakReference(reactCtx)
        try {
            val receiver = CgmBroadcastReceiver()
            val filter = CgmBroadcastReceiver.buildIntentFilter()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                reactCtx.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                reactCtx.registerReceiver(receiver, filter)
            }
            dynamicReceiver = receiver
            isListening = true
        } catch (_: Throwable) {
            isListening = false
        }
    }

    override fun invalidate() {
        try {
            dynamicReceiver?.let { reactCtx.unregisterReceiver(it) }
        } catch (_: Throwable) {
        }
        dynamicReceiver = null
        isListening = false
        activeContextRef = null
        super.invalidate()
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for React Native NativeEventEmitter compatibility
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for React Native NativeEventEmitter compatibility
    }

    @ReactMethod
    fun getBufferedData(promise: Promise) {
        try {
            val prefs = reactCtx.getSharedPreferences(
                CgmBroadcastReceiver.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            val map = Arguments.createMap().apply {
                putString("entriesJson", prefs.getString(CgmBroadcastReceiver.KEY_ENTRIES, "[]") ?: "[]")
                putString("lastAction", prefs.getString(CgmBroadcastReceiver.KEY_LAST_ACTION, "") ?: "")
                putString("lastKeys", prefs.getString(CgmBroadcastReceiver.KEY_LAST_KEYS, "") ?: "")
                putString("lastMmol", prefs.getString(CgmBroadcastReceiver.KEY_LAST_MMOL, "") ?: "")
                putDouble("lastTs", prefs.getLong(CgmBroadcastReceiver.KEY_LAST_TS, 0L).toDouble())
                putDouble("lastReceivedAt", prefs.getLong(CgmBroadcastReceiver.KEY_LAST_RECEIVED_AT, 0L).toDouble())
                putInt("totalCount", prefs.getInt(CgmBroadcastReceiver.KEY_TOTAL_COUNT, 0))
                putString("recentActions", prefs.getString(CgmBroadcastReceiver.KEY_RECENT_ACTIONS, "") ?: "")
                putString("lastError", prefs.getString(CgmBroadcastReceiver.KEY_LAST_ERROR, "") ?: "")
                putBoolean("isListening", isListening)
            }
            promise.resolve(map)
        } catch (t: Throwable) {
            promise.reject("BROADCAST_READ_ERR", t.message, t)
        }
    }

    @ReactMethod
    fun clearBufferedData(promise: Promise) {
        try {
            val prefs = reactCtx.getSharedPreferences(
                CgmBroadcastReceiver.PREFS_NAME,
                Context.MODE_PRIVATE
            )
            prefs.edit().clear().apply()
            promise.resolve(true)
        } catch (t: Throwable) {
            promise.reject("BROADCAST_CLEAR_ERR", t.message, t)
        }
    }

    companion object {
        const val EVENT_NAME = "SiDripCgmBroadcast"
        private var activeContextRef: WeakReference<ReactApplicationContext>? = null

        fun notifyUpdate() {
            try {
                val ctx = activeContextRef?.get() ?: return
                if (!ctx.hasActiveReactInstance()) return
                ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(EVENT_NAME, Arguments.createMap())
            } catch (_: Throwable) {
            }
        }
    }
}
`;
}

function buildPackageKotlin(pkg) {
  return `package ${pkg}

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SiDripBroadcastPackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(SiDripBroadcastModule(reactContext))

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
        emptyList()
}
`;
}

function patchMainApplication(contents) {
  if (contents.includes('SiDripBroadcastPackage')) return contents;
  const applyPattern = /PackageList\(this\)\.packages\.apply\s*\{/;
  if (applyPattern.test(contents)) {
    return contents.replace(
      applyPattern,
      'PackageList(this).packages.apply {\n          add(SiDripBroadcastPackage())'
    );
  }
  const returnPattern = /return\s+PackageList\(this\)\.packages/;
  if (returnPattern.test(contents)) {
    return contents.replace(
      returnPattern,
      'return PackageList(this).packages.apply { add(SiDripBroadcastPackage()) }'
    );
  }
  console.warn('[withCgmBroadcast] Could not find PackageList(this).packages in MainApplication.kt');
  return contents;
}

module.exports = function withCgmBroadcast(config) {
  const pkg = config.android?.package || 'com.sidrip.cgm';

  config = withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (!app) return cfg;
    if (!Array.isArray(app.receiver)) app.receiver = [];
    app.receiver = app.receiver.filter((r) => r?.$?.['android:name'] !== '.CgmBroadcastReceiver');
    app.receiver.push({
      $: {
        'android:name': '.CgmBroadcastReceiver',
        'android:enabled': 'true',
        'android:exported': 'true',
      },
      'intent-filter': [
        {
          action: BROADCAST_ACTIONS.map((name) => ({ $: { 'android:name': name } })),
        },
      ],
    });
    return cfg;
  });

  config = withMainApplication(config, (cfg) => {
    if (cfg.modResults.contents) {
      cfg.modResults.contents = patchMainApplication(cfg.modResults.contents);
    }
    return cfg;
  });

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const pkgPath = pkg.split('.');
      const targetDir = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'java',
        ...pkgPath
      );
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'CgmBroadcastReceiver.kt'), buildReceiverKotlin(pkg), 'utf8');
      fs.writeFileSync(path.join(targetDir, 'SiDripBroadcastModule.kt'), buildModuleKotlin(pkg), 'utf8');
      fs.writeFileSync(path.join(targetDir, 'SiDripBroadcastPackage.kt'), buildPackageKotlin(pkg), 'utf8');
      return cfg;
    },
  ]);

  return config;
};
