package io.github.karbowiak.postroom

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewFeature
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebViewClient
import com.getcapacitor.CapConfig
import org.json.JSONObject
import java.io.ByteArrayInputStream

class MainActivity : BridgeActivity() {
    private lateinit var screen: LinearLayout
    private var origin: String? = null
    private var edgeSwipe = false

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(PostroomNativePlugin::class.java)
        registerPlugin(PostroomUpdatesPlugin::class.java)
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val web = bridge?.webView
                when {
                    web != null && web.canGoBack() -> web.goBack()
                    origin == null -> finish()
                    else -> AlertDialog.Builder(this@MainActivity)
                        .setItems(arrayOf(getString(R.string.server_settings), getString(R.string.close_postroom))) { _, choice ->
                            if (choice == 0) showServerSettings() else finish()
                        }
                        .setNegativeButton(android.R.string.cancel, null)
                        .show()
                }
            }
        })
    }

    override fun load() {
        origin = PushState.preferences(this).getString("server", null)?.let(ServerAddress::parse)
        val content = findViewById<ViewGroup>(android.R.id.content)
        val webContainer = content.getChildAt(0)
        val web = webContainer.findViewById<WebView>(com.getcapacitor.android.R.id.webview)
        content.removeView(webContainer)
        screen = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        setContentView(screen)
        applyInsets()
        val server = origin
        if (server == null) {
            web.destroy()
            ServerAddress(this).showIn(screen, null, ::connect)
            return
        }

        if (!secureWebView()) {
            web.destroy()
            screen.addView(TextView(this).apply {
                setText(R.string.server_no_webview)
                setPadding(dp(24), dp(24), dp(24), dp(24))
            })
            return
        }

        screen.addView(webContainer, LinearLayout.LayoutParams(-1, 0, 1f))
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
        val pluginConfig = JSONObject().put("SystemBars", JSONObject().put("insetsHandling", "disable"))
        config = CapConfig.Builder(this)
            .setHostname(Uri.parse(server).encodedAuthority)
            .setServerUrl(server)
            .setStartPath(takeNotificationPath(intent) ?: "/mail/inbox")
            .setPluginsConfiguration(pluginConfig)
            .setResolveServiceWorkerRequests(false)
            .setUseLegacyBridge(false)
            .setAllowMixedContent(false)
            .setWebContentsDebuggingEnabled(false)
            .setLoggingEnabled(false)
            .create()
        super.load()
        web.settings.apply {
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }
        bridge.setWebViewClient(OriginClient(server))
        web.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> excludeEdge(web) }
    }

    /** While the web menu can open, its edge swipe gets a strip of the left edge instead of system Back. */
    fun setEdgeSwipe(enabled: Boolean) {
        edgeSwipe = enabled
        bridge?.webView?.let(::excludeEdge)
    }

    private fun excludeEdge(web: WebView) {
        // Android honours at most 200 dp of exclusions per edge; centre the strip on the WebView.
        val height = minOf(dp(200), web.height)
        val top = (web.height - height) / 2
        val strip = if (edgeSwipe) listOf(Rect(0, top, dp(24), top + height)) else emptyList()
        ViewCompat.setSystemGestureExclusionRects(web, strip)
    }

    private fun secureWebView(): Boolean =
        WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

    private fun applyInsets() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        ViewCompat.setOnApplyWindowInsetsListener(screen) { view, insets ->
            val padding = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    private fun connect(server: String) {
        if (origin != server) PushState.clear(this)
        PushState.preferences(this).edit().putString("server", server).apply()
        recreate()
    }

    fun showServerSettings() {
        origin?.let { ServerAddress(this).showDialog(it, ::connect) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val path = takeNotificationPath(intent) ?: return
        val server = origin ?: return
        bridge?.webView?.loadUrl(server + path)
    }

    private fun takeNotificationPath(intent: Intent?): String? {
        val path = intent?.getStringExtra(PushState.PATH_EXTRA) ?: return null
        intent.removeExtra(PushState.PATH_EXTRA)
        val binding = PushState.binding(this) ?: return null
        return path.takeIf {
            PushState.notificationPath(it) && binding.nonce == intent.getStringExtra(PushState.NONCE_EXTRA)
        }
    }

    fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

    private inner class OriginClient(private val server: String) : BridgeWebViewClient(bridge) {
        private fun trusted(url: Uri): Boolean =
            ServerAddress.origin(url) == server && url.path?.startsWith("/_capacitor_") != true

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (trusted(url)) return false
            if (!request.isForMainFrame) return url.toString() != "about:blank"
            if (url.scheme in listOf("https", "http", "mailto", "tel")) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
                } catch (_: ActivityNotFoundException) {
                    AlertDialog.Builder(this@MainActivity).setMessage(url.toString())
                        .setPositiveButton(android.R.string.ok, null).show()
                }
            }
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            // Let Chromium handle HTTPS, including first-party cookies and the document CSP.
            // Capacitor injects the bridge at document start without its local asset/file server.
            if (request.isForMainFrame && !trusted(request.url)) {
                return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(byteArrayOf()))
            }
            return null
        }

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (!trusted(Uri.parse(url))) {
                view.stopLoading()
                return
            }
            super.onPageStarted(view, url, favicon)
        }
    }
}
