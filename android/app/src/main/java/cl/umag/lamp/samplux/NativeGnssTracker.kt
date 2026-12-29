package cl.umag.lamp.samplux

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.GnssStatus
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Native Android GNSS / Location tracker for Samplux Field Lab.
 * Captures raw GPS/Network/Fused fixes, Time-To-First-Fix (TTFF), GnssStatus satellite
 * constellations & CN0 signal strength, mock-location flags, and kinematic breadcrumbs.
 */
class NativeGnssTracker(private val context: Context) {

    private val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()

    private var tracking = false
    private var trackingStartElapsedMs: Long = 0L
    private var firstFixElapsedMs: Long = 0L
    private var ttffMs: Long = -1L

    private var latestFix: Location? = null
    private var lastFixElapsedMs: Long = 0L

    private var satsInView: Int = 0
    private var satsUsedInFix: Int = 0
    private var avgCn0DbHz: Double = 0.0
    private var maxCn0DbHz: Double = 0.0
    private val constellations = mutableMapOf<String, Int>()

    private var mockCount: Int = 0
    private var teleportFlags: Int = 0
    private var maxImpliedSpeedMps: Double = 0.0

    private val breadcrumbs = mutableListOf<JSONObject>()
    private var prevBreadcrumb: Location? = null

    private val isoFormat = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
    }

    private val locationListener = object : LocationListener {
        override fun onLocationChanged(location: Location) {
            handleLocation(location)
        }

        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
    }

    private val gnssStatusCallback = object : GnssStatus.Callback() {
        override fun onSatelliteStatusChanged(status: GnssStatus) {
            val count = status.satelliteCount
            var used = 0
            var cn0Sum = 0.0
            var cn0Count = 0
            var cn0Max = 0.0
            val byConst = mutableMapOf<String, Int>()

            for (i in 0 until count) {
                val cName = constellationName(status.getConstellationType(i))
                byConst[cName] = (byConst[cName] ?: 0) + 1
                val cn0 = status.getCn0DbHz(i).toDouble()
                if (cn0 > 0.0) {
                    cn0Sum += cn0
                    cn0Count++
                    if (cn0 > cn0Max) cn0Max = cn0
                }
                if (status.usedInFix(i)) {
                    used++
                }
            }

            synchronized(lock) {
                satsInView = count
                satsUsedInFix = used
                avgCn0DbHz = if (cn0Count > 0) cn0Sum / cn0Count else 0.0
                maxCn0DbHz = cn0Max
                constellations.clear()
                constellations.putAll(byConst)
            }
        }
    }

    fun hasLocationPermission(): Boolean {
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        return fine || coarse
    }

    @SuppressLint("MissingPermission")
    fun startTracking(minTimeMs: Long = 1000L): Boolean {
        if (!hasLocationPermission()) return false
        val clampedMs = minTimeMs.coerceIn(500L, 30_000L)
        synchronized(lock) {
            if (tracking) return true
            tracking = true
            trackingStartElapsedMs = SystemClock.elapsedRealtime()
            firstFixElapsedMs = 0L
            ttffMs = -1L
        }

        mainHandler.post {
            try {
                // Seed with last known fix if available (does not count as fresh TTFF)
                val lastGps = runCatching { locationManager.getLastKnownLocation(LocationManager.GPS_PROVIDER) }.getOrNull()
                val lastNet = runCatching { locationManager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) }.getOrNull()
                val bestLast = listOfNotNull(lastGps, lastNet).maxByOrNull { it.time }
                if (bestLast != null) {
                    synchronized(lock) {
                        if (latestFix == null) {
                            latestFix = bestLast
                            lastFixElapsedMs = bestLast.elapsedRealtimeNanos / 1_000_000L
                        }
                    }
                }

                if (locationManager.allProviders.contains(LocationManager.GPS_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER,
                        clampedMs,
                        0f,
                        locationListener,
                        Looper.getMainLooper()
                    )
                }
                if (locationManager.allProviders.contains(LocationManager.NETWORK_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER,
                        (clampedMs * 2).coerceAtLeast(3000L),
                        0f,
                        locationListener,
                        Looper.getMainLooper()
                    )
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                    locationManager.allProviders.contains(LocationManager.FUSED_PROVIDER)
                ) {
                    runCatching {
                        locationManager.requestLocationUpdates(
                            LocationManager.FUSED_PROVIDER,
                            clampedMs,
                            0f,
                            locationListener,
                            Looper.getMainLooper()
                        )
                    }
                }

                runCatching {
                    locationManager.registerGnssStatusCallback(gnssStatusCallback, mainHandler)
                }
            } catch (_: SecurityException) {
                synchronized(lock) { tracking = false }
            } catch (_: Exception) {
                // Keep tracking flag if at least one provider registered
            }
        }
        return true
    }

    fun stopTracking() {
        synchronized(lock) {
            if (!tracking) return
            tracking = false
        }
        mainHandler.post {
            runCatching { locationManager.removeUpdates(locationListener) }
            runCatching { locationManager.unregisterGnssStatusCallback(gnssStatusCallback) }
        }
    }

    fun clearBreadcrumbs() {
        synchronized(lock) {
            breadcrumbs.clear()
            prevBreadcrumb = null
            mockCount = 0
            teleportFlags = 0
            maxImpliedSpeedMps = 0.0
            firstFixElapsedMs = 0L
            ttffMs = -1L
            if (tracking) {
                trackingStartElapsedMs = SystemClock.elapsedRealtime()
            }
        }
    }

    private fun handleLocation(loc: Location) {
        val nowElapsed = SystemClock.elapsedRealtime()
        val mock = isLocationMock(loc)

        synchronized(lock) {
            // Prefer GPS over Network if a fresh GPS fix arrived within the last 8s
            val current = latestFix
            val currentIsRecentGps = current != null &&
                current.provider == LocationManager.GPS_PROVIDER &&
                (nowElapsed - lastFixElapsedMs) < 8_000L
            if (loc.provider == LocationManager.NETWORK_PROVIDER && currentIsRecentGps) {
                return
            }

            if (firstFixElapsedMs == 0L && trackingStartElapsedMs > 0L) {
                firstFixElapsedMs = nowElapsed
                ttffMs = (nowElapsed - trackingStartElapsedMs).coerceAtLeast(0L)
            }
            latestFix = loc
            lastFixElapsedMs = nowElapsed

            if (mock) mockCount++

            // Kinematic jump check against previous breadcrumb
            val prev = prevBreadcrumb
            var impliedSpeed = 0.0
            var teleport = false
            if (prev != null) {
                val dtSec = ((loc.elapsedRealtimeNanos - prev.elapsedRealtimeNanos) / 1_000_000_000.0)
                if (dtSec > 0.2) {
                    val distM = haversineM(prev.latitude, prev.longitude, loc.latitude, loc.longitude)
                    impliedSpeed = distM / dtSec
                    if (impliedSpeed > maxImpliedSpeedMps) maxImpliedSpeedMps = impliedSpeed
                    val combinedAcc = (loc.accuracy + prev.accuracy).toDouble().coerceAtLeast(15.0)
                    if (distM > combinedAcc * 2.5 && impliedSpeed > 120.0) {
                        teleport = true
                        teleportFlags++
                    }
                }
            }

            val pt = locationToJson(loc, nowElapsed)
            pt.put("impliedSpeedMps", round2(impliedSpeed))
            pt.put("teleportFlag", teleport)
            pt.put("satsUsed", satsUsedInFix)
            pt.put("satsInView", satsInView)

            if (breadcrumbs.size >= 500) {
                breadcrumbs.removeAt(0)
            }
            breadcrumbs.add(pt)
            prevBreadcrumb = loc
        }
    }

    fun getGnssSnapshotJson(): String {
        val nowElapsed = SystemClock.elapsedRealtime()
        val gpsEnabled = runCatching { locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER) }.getOrDefault(false)
        val netEnabled = runCatching { locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER) }.getOrDefault(false)

        synchronized(lock) {
            val root = JSONObject()
            root.put("source", "android_native")
            root.put("permissionGranted", hasLocationPermission())
            root.put("tracking", tracking)
            root.put("gpsEnabled", gpsEnabled)
            root.put("networkEnabled", netEnabled)
            root.put("ttffMs", if (ttffMs >= 0L) ttffMs else JSONObject.NULL)
            root.put("breadcrumbCount", breadcrumbs.size)

            val fix = latestFix
            if (fix != null) {
                root.put("fix", locationToJson(fix, nowElapsed))
            } else {
                root.put("fix", JSONObject.NULL)
            }

            val constObj = JSONObject()
            for ((k, v) in constellations) constObj.put(k, v)
            val sats = JSONObject()
                .put("inView", satsInView)
                .put("usedInFix", satsUsedInFix)
                .put("avgCn0DbHz", round2(avgCn0DbHz))
                .put("maxCn0DbHz", round2(maxCn0DbHz))
                .put("constellations", constObj)
            root.put("satellites", sats)

            val mock = JSONObject()
                .put("anyMockFlag", mockCount > 0)
                .put("mockCount", mockCount)
                .put("teleportFlags", teleportFlags)
                .put("maxImpliedSpeedMps", round2(maxImpliedSpeedMps))
            root.put("mockSummary", mock)

            return root.toString()
        }
    }

    fun getBreadcrumbsJson(): String {
        synchronized(lock) {
            val arr = JSONArray()
            for (pt in breadcrumbs) arr.put(pt)
            return arr.toString()
        }
    }

    private fun locationToJson(loc: Location, nowElapsedMs: Long): JSONObject {
        val fixElapsedMs = loc.elapsedRealtimeNanos / 1_000_000L
        val ageMs = (nowElapsedMs - fixElapsedMs).coerceAtLeast(0L)
        val obj = JSONObject()
        obj.put("lat", loc.latitude)
        obj.put("lon", loc.longitude)
        obj.put("accuracyM", round2(loc.accuracy.toDouble()))
        obj.put("altitudeM", if (loc.hasAltitude()) round2(loc.altitude) else JSONObject.NULL)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && loc.hasVerticalAccuracy()) {
            obj.put("verticalAccuracyM", round2(loc.verticalAccuracyMeters.toDouble()))
        } else {
            obj.put("verticalAccuracyM", JSONObject.NULL)
        }
        obj.put("speedMps", if (loc.hasSpeed()) round2(loc.speed.toDouble()) else JSONObject.NULL)
        obj.put("bearingDeg", if (loc.hasBearing()) round2(loc.bearing.toDouble()) else JSONObject.NULL)
        obj.put("provider", loc.provider ?: "unknown")
        obj.put("isMock", isLocationMock(loc))
        obj.put("fixTimeMs", loc.time)
        obj.put("fixIso", synchronized(isoFormat) { isoFormat.format(Date(loc.time)) })
        obj.put("elapsedRealtimeNanos", loc.elapsedRealtimeNanos)
        obj.put("ageMs", ageMs)
        return obj
    }

    private fun isLocationMock(loc: Location): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            loc.isMock
        } else {
            @Suppress("DEPRECATION")
            loc.isFromMockProvider
        }
    }

    private fun constellationName(type: Int): String = when (type) {
        GnssStatus.CONSTELLATION_GPS -> "GPS"
        GnssStatus.CONSTELLATION_SBAS -> "SBAS"
        GnssStatus.CONSTELLATION_GLONASS -> "GLONASS"
        GnssStatus.CONSTELLATION_QZSS -> "QZSS"
        GnssStatus.CONSTELLATION_BEIDOU -> "BEIDOU"
        GnssStatus.CONSTELLATION_GALILEO -> "GALILEO"
        7 -> "IRNSS"
        else -> "OTHER"
    }

    private fun haversineM(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
        val r = 6_371_000.0
        val dLat = Math.toRadians(lat2 - lat1)
        val dLon = Math.toRadians(lon2 - lon1)
        val a = sin(dLat / 2).pow(2) + cos(Math.toRadians(lat1)) * cos(Math.toRadians(lat2)) * sin(dLon / 2).pow(2)
        return 2 * r * asin(sqrt(a.coerceIn(0.0, 1.0)))
    }

    private fun round2(v: Double): Double = kotlin.math.round(v * 100.0) / 100.0
}
