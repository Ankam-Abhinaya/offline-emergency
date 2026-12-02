package com.beaconmesh.sos

import android.annotation.SuppressLint
import android.content.Intent
import android.os.Bundle
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import com.google.firebase.messaging.FirebaseMessaging

/**
 * Companion Android Host Activity wrapping the FieldLink PWA in an authenticated WebView,
 * exposing window.AndroidMeshBridge (Nearby Connections + BLE + Wi-Fi Direct + Room DB),
 * handling lock-screen ACCEPT SOS / REJECT SOS intents, and synchronizing FCM tokens.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var bridge: SosWebAppBridge
    private lateinit var permissionsManager: AndroidPermissionsManager

    companion object {
        // Real published HTTPS FieldLink URL (or swap to your LAN/ngrok HTTPS URL during local USB dev)
        private const val FIELDLINK_APP_URL = "https://ais-pre-fluqjfbqoqadz7iwufl5e4-938919846307.asia-northeast1.run.app"
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        permissionsManager = AndroidPermissionsManager(this)
        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                syncNativeFcmToken()
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                val hasLocPerm =
                    androidx.core.content.ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        android.Manifest.permission.ACCESS_FINE_LOCATION
                    ) == android.content.pm.PackageManager.PERMISSION_GRANTED ||
                    androidx.core.content.ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        android.Manifest.permission.ACCESS_COARSE_LOCATION
                    ) == android.content.pm.PackageManager.PERMISSION_GRANTED
                callback?.invoke(origin, hasLocPerm, false)
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                request?.grant(request.resources)
            }
        }

        bridge = SosWebAppBridge(this, webView, this)
        webView.addJavascriptInterface(bridge, "AndroidMeshBridge")

        if (!permissionsManager.hasAllRequiredPermissions()) {
            permissionsManager.requestMissingPermissions(this)
        } else {
            bridge.startNearbyConnections()
        }

        syncNativeFcmToken()

        val initialUrl = buildLaunchUrlWithIntent(intent)
        webView.loadUrl(initialUrl)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val url = buildLaunchUrlWithIntent(intent)
        if (url != FIELDLINK_APP_URL) {
            webView.loadUrl(url)
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == AndroidPermissionsManager.REQUEST_CODE_MESH_PERMISSIONS) {
            val statusJson = org.json.JSONObject.quote(permissionsManager.getStatusJson())
            webView.post {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('android-permission-status', { detail: $statusJson }));",
                    null
                )
            }
            if (permissionsManager.hasAllRequiredPermissions()) {
                bridge.startNearbyConnections()
            }
        }
    }

    override fun onDestroy() {
        bridge.shutdown()
        webView.destroy()
        super.onDestroy()
    }

    private fun buildLaunchUrlWithIntent(launchIntent: Intent?): String {
        val action = launchIntent?.getStringExtra(SosFcmMessagingService.EXTRA_SOS_ACTION)
        val sosId = launchIntent?.getStringExtra(SosFcmMessagingService.EXTRA_SOS_ID)
        return if (!action.isNullOrEmpty() && !sosId.isNullOrEmpty()) {
            "$FIELDLINK_APP_URL/?sosAction=${java.net.URLEncoder.encode(action, "UTF-8")}&sosId=${java.net.URLEncoder.encode(sosId, "UTF-8")}"
        } else {
            FIELDLINK_APP_URL
        }
    }

    private fun syncNativeFcmToken() {
        FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            if (!token.isNullOrEmpty()) {
                val escaped = org.json.JSONObject.quote(token)
                webView.post {
                    webView.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('android-fcm-token', { detail: $escaped }));",
                        null
                    )
                }
            }
        }
    }
}
