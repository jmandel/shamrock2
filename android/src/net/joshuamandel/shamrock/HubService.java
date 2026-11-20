package net.joshuamandel.shamrock;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/** Keeps the hub (and so everyone's game) alive while the app is in the background. */
public final class HubService extends Service {
  private PowerManager.WakeLock wake;
  private WifiManager.WifiLock wifi;

  @Override public void onCreate() {
    super.onCreate();
    Hub.start(this);
    NotificationManager nm = getSystemService(NotificationManager.class);
    nm.createNotificationChannel(new NotificationChannel("hub", "Game server", NotificationManager.IMPORTANCE_LOW));
    PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    Notification n = new Notification.Builder(this, "hub")
        .setContentTitle("Shamrock table is open")
        .setContentText("Nearby phones can join while this runs.")
        .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
        .setContentIntent(open).setOngoing(true).build();
    if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
    else startForeground(1, n);
    wake = ((PowerManager) getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "shamrock:hub");
    wake.acquire();
    wifi = ((WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE)).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "shamrock:hub");
    wifi.acquire();
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) { return START_STICKY; }

  @Override public void onDestroy() {
    if (wake != null && wake.isHeld()) wake.release();
    if (wifi != null && wifi.isHeld()) wifi.release();
    super.onDestroy();
  }

  @Override public IBinder onBind(Intent intent) { return null; }
}
