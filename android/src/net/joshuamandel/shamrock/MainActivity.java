package net.joshuamandel.shamrock;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.wifi.SoftApConfiguration;
import android.net.wifi.WifiConfiguration;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.ArrayList;
import java.util.List;

/** The game in a WebView, served by this phone's own hub; offline.html is the start page. */
public final class MainActivity extends Activity {
  private WebView web;
  private WifiManager.LocalOnlyHotspotReservation hotspot;
  private final Handler main = new Handler(Looper.getMainLooper());

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    Hub.start(this);
    try {
      if (Build.VERSION.SDK_INT >= 26) startForegroundService(new Intent(this, HubService.class));
    } catch (Exception ignored) {}
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    WebView.setWebContentsDebuggingEnabled(true);
    web = new WebView(this);
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setDatabaseEnabled(true);
    s.setMediaPlaybackRequiresUserGesture(false);
    web.setWebViewClient(new WebViewClient() {
      @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
        String scheme = r.getUrl().getScheme();
        if ("http".equals(scheme) || "https".equals(scheme)) return false;
        try { startActivity(new Intent(Intent.ACTION_VIEW, r.getUrl())); } catch (Exception ignored) {}
        return true;
      }
    });
    web.addJavascriptInterface(new Bridge(), "ShamrockApp");
    setContentView(web);
    immersive();
    if (saved != null) web.restoreState(saved);
    else web.loadUrl("http://127.0.0.1:" + Hub.PORT + "/offline.html");
  }

  private void immersive() {
    web.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
        | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
  }

  @Override public void onWindowFocusChanged(boolean focus) { super.onWindowFocusChanged(focus); if (focus) immersive(); }

  @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

  @Override public void onBackPressed() {
    if (web.canGoBack()) web.goBack();
    else super.onBackPressed();
  }

  @Override protected void onDestroy() {
    if (isFinishing()) {
      if (hotspot != null) { hotspot.close(); hotspot = null; Hub.wifiSsid = null; Hub.wifiPassword = null; }
      stopService(new Intent(this, HubService.class));
    }
    super.onDestroy();
  }

  private void js(String fn, String jsonArg) {
    main.post(() -> web.evaluateJavascript("window." + fn + "&&window." + fn + "(" + jsonArg + ")", null));
  }

  // ---- hotspot ------------------------------------------------------------------

  private static final int PERMS = 7;

  private String[] missingPermissions() {
    List<String> want = new ArrayList<>();
    if (Build.VERSION.SDK_INT >= 33) {
      want.add(Manifest.permission.NEARBY_WIFI_DEVICES);
      want.add(Manifest.permission.POST_NOTIFICATIONS);
    } else want.add(Manifest.permission.ACCESS_FINE_LOCATION);
    List<String> missing = new ArrayList<>();
    for (String p : want) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
    return missing.toArray(new String[0]);
  }

  private void startHotspot() {
    if (hotspot != null) { reportHotspot(); return; }
    String[] missing = missingPermissions();
    String essential = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.NEARBY_WIFI_DEVICES : Manifest.permission.ACCESS_FINE_LOCATION;
    if (checkSelfPermission(essential) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(missing, PERMS);
      return;
    }
    WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
    try {
      wm.startLocalOnlyHotspot(new WifiManager.LocalOnlyHotspotCallback() {
        @Override public void onStarted(WifiManager.LocalOnlyHotspotReservation r) {
          hotspot = r;
          String ssid = null, pass = null;
          if (Build.VERSION.SDK_INT >= 30) {
            SoftApConfiguration c = r.getSoftApConfiguration();
            ssid = c.getSsid();
            pass = c.getPassphrase();
          } else {
            WifiConfiguration c = r.getWifiConfiguration();
            if (c != null) { ssid = c.SSID; pass = c.preSharedKey; }
          }
          if (ssid != null && ssid.startsWith("\"") && ssid.endsWith("\"")) ssid = ssid.substring(1, ssid.length() - 1);
          Hub.wifiSsid = ssid;
          Hub.wifiPassword = pass;
          // The hotspot's address appears a moment after it starts.
          main.postDelayed(MainActivity.this::reportHotspot, 800);
        }
        @Override public void onStopped() {
          if (hotspot == null) return; // we stopped it
          hotspot = null; Hub.wifiSsid = null; Hub.wifiPassword = null;
          js("onHotspot", "{\"error\":\"The hotspot stopped.\"}");
        }
        @Override public void onFailed(int reason) {
          String why = reason == ERROR_INCOMPATIBLE_MODE
              ? "Turn off this phone's normal hotspot (or tethering) first, or keep it on and choose “Use my current Wi-Fi or hotspot”."
              : reason == ERROR_TETHERING_DISALLOWED ? "This phone doesn't allow hotspots (a work or carrier setting)."
              : "Android couldn't start a hotspot (code " + reason + "). Check that Wi-Fi is on, or use the normal hotspot in Settings.";
          js("onHotspot", "{\"error\":" + Hub.json(why) + "}");
        }
      }, main);
    } catch (SecurityException e) {
      js("onHotspot", "{\"error\":" + Hub.json("Permission needed: " + e.getMessage()) + "}");
    } catch (IllegalStateException e) {
      js("onHotspot", "{\"error\":" + Hub.json("A hotspot is already starting: " + e.getMessage()) + "}");
    }
  }

  private void reportHotspot() {
    js("onHotspot", "{\"ssid\":" + Hub.json(Hub.wifiSsid) + ",\"password\":" + Hub.json(Hub.wifiPassword) + "}");
  }

  @Override public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
    if (code != PERMS) return;
    String essential = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.NEARBY_WIFI_DEVICES : Manifest.permission.ACCESS_FINE_LOCATION;
    if (checkSelfPermission(essential) == PackageManager.PERMISSION_GRANTED) startHotspot();
    else js("onHotspot", "{\"error\":\"Shamrock needs the Nearby devices permission to make a hotspot. You can still use the normal hotspot in Settings.\"}");
  }

  final class Bridge {
    @JavascriptInterface public void startHotspot() { main.post(MainActivity.this::startHotspot); }
    @JavascriptInterface public void stopHotspot() {
      main.post(() -> { if (hotspot != null) hotspot.close(); hotspot = null; Hub.wifiSsid = null; Hub.wifiPassword = null; });
    }
    @JavascriptInterface public boolean hotspotOn() { return hotspot != null; }
    @JavascriptInterface public String addresses() {
      StringBuilder b = new StringBuilder("[");
      List<String> a = Hub.addresses();
      for (int i = 0; i < a.size(); i++) b.append(i > 0 ? "," : "").append(Hub.json(a.get(i)));
      return b.append(']').toString();
    }
  }
}
