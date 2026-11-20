package net.joshuamandel.shamrock;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Base64;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The offline hub (see web/hub.js; harness/hub.mjs is the same thing in Node):
 * serves the game from the app's assets, relays each table's messages between
 * the devices at it over WebSocket, and answers /hub-info, /join and /app.
 */
public final class Hub {
  static final int PORT = 8787;
  private static final String TAG = "ShamrockHub";
  private static Hub instance;

  private final Context context;
  private final Map<String, Map<String, Conn>> rooms = new HashMap<>();
  private final Map<String, String> invites = new HashMap<>();
  private String lastRoom, localRoom;
  /** The Wi-Fi this phone is sharing, when the app started a hotspot. */
  static volatile String wifiSsid, wifiPassword;
  private ServerSocket server;

  private Hub(Context c) { context = c.getApplicationContext(); }

  static synchronized Hub start(Context c) {
    if (instance == null) {
      instance = new Hub(c);
      instance.listen();
    }
    return instance;
  }

  private void listen() {
    try {
      server = new ServerSocket();
      server.setReuseAddress(true);
      server.bind(new InetSocketAddress(PORT), 64);
    } catch (IOException e) {
      Log.e(TAG, "bind", e);
      return;
    }
    Thread t = new Thread(() -> {
      while (true) {
        try {
          Socket s = server.accept();
          new Thread(() -> handle(s), "hub-conn").start();
        } catch (IOException e) {
          Log.e(TAG, "accept", e);
          return;
        }
      }
    }, "hub-accept");
    t.setDaemon(true);
    t.start();
    Thread ping = new Thread(() -> {
      while (true) {
        try { Thread.sleep(10000); } catch (InterruptedException e) { return; }
        for (Conn c : allConns()) c.sendText("{\"ping\":1}");
      }
    }, "hub-ping");
    ping.setDaemon(true);
    ping.start();
  }

  private synchronized List<Conn> allConns() {
    List<Conn> out = new ArrayList<>();
    for (Map<String, Conn> m : rooms.values()) out.addAll(m.values());
    return out;
  }

  // ---- HTTP ------------------------------------------------------------------

  private void handle(Socket s) {
    try {
      s.setTcpNoDelay(true);
      InputStream in = new BufferedInputStream(s.getInputStream());
      OutputStream out = s.getOutputStream();
      // One request per connection (Connection: close) keeps this simple.
      String line = readLine(in);
      if (line == null) { s.close(); return; }
      String[] parts = line.split(" ");
      if (parts.length < 2) { s.close(); return; }
      Map<String, String> headers = new HashMap<>();
      for (String h; (h = readLine(in)) != null && !h.isEmpty(); ) {
        int i = h.indexOf(':');
        if (i > 0) headers.put(h.substring(0, i).trim().toLowerCase(), h.substring(i + 1).trim());
      }
      String target = parts[1];
      int qi = target.indexOf('?');
      String path = URLDecoder.decode(qi < 0 ? target : target.substring(0, qi), "UTF-8");
      Map<String, String> query = parseQuery(qi < 0 ? "" : target.substring(qi + 1));
      if (path.equals("/hub") && "websocket".equalsIgnoreCase(headers.get("upgrade"))) {
        websocket(s, in, out, headers, query);
        return;
      }
      if (path.equals("/hub-info")) respond(out, 200, "application/json", hubInfo().getBytes(StandardCharsets.UTF_8), "Access-Control-Allow-Origin: *\r\n");
      else if (path.equals("/join")) join(out, query);
      else if (path.equals("/app")) app(out);
      else asset(out, path);
      out.flush();
      s.close();
    } catch (IOException e) {
      try { s.close(); } catch (IOException ignored) {}
    }
  }

  private static String readLine(InputStream in) throws IOException {
    ByteArrayOutputStream b = new ByteArrayOutputStream();
    for (int c; (c = in.read()) != -1; ) {
      if (c == '\n') return b.toString("UTF-8").replaceAll("\r$", "");
      if (b.size() > 16384) throw new IOException("header too long");
      b.write(c);
    }
    return b.size() > 0 ? b.toString("UTF-8") : null;
  }

  private static Map<String, String> parseQuery(String q) throws IOException {
    Map<String, String> m = new HashMap<>();
    for (String kv : q.split("&")) {
      if (kv.isEmpty()) continue;
      int i = kv.indexOf('=');
      m.put(URLDecoder.decode(i < 0 ? kv : kv.substring(0, i), "UTF-8"), i < 0 ? "" : URLDecoder.decode(kv.substring(i + 1), "UTF-8"));
    }
    return m;
  }

  private static void respond(OutputStream out, int code, String type, byte[] body, String extra) throws IOException {
    String status = code == 200 ? "OK" : code == 302 ? "Found" : "Not Found";
    String head = "HTTP/1.1 " + code + " " + status + "\r\nContent-Type: " + type + "\r\nContent-Length: " + body.length
        + "\r\nCache-Control: no-cache\r\nConnection: close\r\n" + extra + "\r\n";
    out.write(head.getBytes(StandardCharsets.UTF_8));
    out.write(body);
  }

  private static final Map<String, String> TYPES = new HashMap<>();
  static {
    TYPES.put("html", "text/html; charset=utf-8"); TYPES.put("js", "text/javascript; charset=utf-8");
    TYPES.put("wasm", "application/wasm"); TYPES.put("css", "text/css"); TYPES.put("json", "application/json");
    TYPES.put("svg", "image/svg+xml"); TYPES.put("woff2", "font/woff2"); TYPES.put("webmanifest", "application/manifest+json");
    TYPES.put("png", "image/png");
  }

  private void asset(OutputStream out, String path) throws IOException {
    if (path.contains("..")) { respond(out, 404, "text/plain", "not found".getBytes(), ""); return; }
    if (path.endsWith("/")) path += "index.html";
    AssetManager am = context.getAssets();
    try (InputStream a = am.open("web" + path)) {
      byte[] body = readAll(a);
      String ext = path.substring(path.lastIndexOf('.') + 1);
      String type = TYPES.containsKey(ext) ? TYPES.get(ext) : "application/octet-stream";
      respond(out, 200, type, body, "");
    } catch (IOException e) {
      respond(out, 404, "text/plain", "not found".getBytes(), "");
    }
  }

  private static byte[] readAll(InputStream in) throws IOException {
    ByteArrayOutputStream b = new ByteArrayOutputStream();
    byte[] buf = new byte[65536];
    for (int n; (n = in.read(buf)) > 0; ) b.write(buf, 0, n);
    return b.toByteArray();
  }

  private synchronized void join(OutputStream out, Map<String, String> q) throws IOException {
    String room = q.containsKey("room") ? q.get("room") : localRoom != null ? localRoom : lastRoom;
    // Nobody at a table yet: wait on a page that comes back here once there is one.
    if (room == null) { respond(out, 302, "text/plain", new byte[0], "Location: /offline.html?wait\r\n"); return; }
    StringBuilder loc = new StringBuilder("/?hub=here");
    if (room != null && invites.containsKey(room)) loc.append("&i=").append(URLEncoder.encode(invites.get(room), "UTF-8"));
    if (room != null) loc.append('#').append(URLEncoder.encode(room, "UTF-8").replace("+", "%20"));
    respond(out, 302, "text/plain", new byte[0], "Location: " + loc + "\r\n");
  }

  private void app(OutputStream out) throws IOException {
    File apk = new File(context.getApplicationInfo().sourceDir);
    String head = "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.android.package-archive\r\nContent-Length: " + apk.length()
        + "\r\nContent-Disposition: attachment; filename=\"shamrock.apk\"\r\nConnection: close\r\n\r\n";
    out.write(head.getBytes(StandardCharsets.UTF_8));
    try (InputStream in = new FileInputStream(apk)) {
      byte[] buf = new byte[65536];
      for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
    }
  }

  /** This phone's IPv4 addresses that other devices can reach, the hotspot first. */
  static List<String> addresses() {
    List<String[]> found = new ArrayList<>();
    try {
      for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
        if (!ni.isUp() || ni.isLoopback()) continue;
        for (InetAddress a : Collections.list(ni.getInetAddresses())) {
          if (a instanceof Inet4Address && !a.isLoopbackAddress()) found.add(new String[] { ni.getName(), a.getHostAddress() });
        }
      }
    } catch (Exception ignored) {}
    Collections.sort(found, (x, y) -> rank(x[0]) - rank(y[0]));
    List<String> out = new ArrayList<>();
    for (String[] f : found) if (rank(f[0]) < 9) out.add(f[1] + ":" + PORT);
    return out;
  }

  private static int rank(String name) {
    if (name.startsWith("ap") || name.startsWith("swlan") || name.startsWith("softap")) return 0;
    if (name.startsWith("wlan")) return wifiSsid != null ? (name.equals("wlan0") ? 2 : 1) : 1;
    if (name.startsWith("rndis") || name.startsWith("eth") || name.startsWith("p2p")) return 3;
    if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("tun") || name.startsWith("dummy")) return 9;
    return 5;
  }

  private synchronized String hubInfo() {
    StringBuilder b = new StringBuilder("{\"addresses\":[");
    List<String> a = addresses();
    for (int i = 0; i < a.size(); i++) b.append(i > 0 ? "," : "").append(json(a.get(i)));
    b.append("],\"wifi\":");
    if (wifiSsid != null) b.append("{\"ssid\":").append(json(wifiSsid)).append(",\"password\":").append(json(wifiPassword)).append('}');
    else b.append("null");
    String room = localRoom != null ? localRoom : lastRoom;
    b.append(",\"app\":true,\"room\":").append(json(room)).append(",\"invite\":").append(json(room == null ? null : invites.get(room))).append('}');
    return b.toString();
  }

  static String json(String s) {
    if (s == null) return "null";
    StringBuilder b = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }

  // ---- WebSocket relay ----------------------------------------------------------

  private void websocket(Socket s, InputStream in, OutputStream out, Map<String, String> headers, Map<String, String> q) throws IOException {
    String key = headers.get("sec-websocket-key");
    String accept;
    try {
      MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
      accept = Base64.encodeToString(sha1.digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)), Base64.NO_WRAP);
    } catch (Exception e) { throw new IOException(e); }
    out.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
    out.flush();
    String room = q.containsKey("room") ? q.get("room") : "";
    String device = q.containsKey("device") ? q.get("device") : "";
    long id;
    try { id = Long.parseLong(device) & 0xffffffffL; } catch (NumberFormatException e) { id = 0; }
    Conn c = new Conn(s, out, id);
    boolean local = s.getInetAddress().isLoopbackAddress();
    synchronized (this) {
      lastRoom = room;
      if (local) localRoom = room;
      if (q.containsKey("i") && !q.get("i").isEmpty()) invites.put(room, q.get("i"));
      Map<String, Conn> members = rooms.get(room);
      if (members == null) rooms.put(room, members = new LinkedHashMap<>());
      Conn old = members.get(device);
      if (old != null) old.close();
      for (Map.Entry<String, Conn> e : members.entrySet()) {
        if (e.getKey().equals(device)) continue;
        e.getValue().sendText("{\"join\":" + id + "}");
        c.sendText("{\"join\":" + e.getValue().id + "}");
      }
      members.put(device, c);
    }
    try {
      while (true) {
        int b0 = in.read(), b1 = in.read();
        if (b0 < 0 || b1 < 0) break;
        int op = b0 & 0x0f;
        long len = b1 & 0x7f;
        if (len == 126) len = (readByte(in) << 8) | readByte(in);
        else if (len == 127) { len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | readByte(in); }
        if (len > 8 << 20) break;
        byte[] mask = new byte[4];
        boolean masked = (b1 & 0x80) != 0;
        if (masked) readFully(in, mask);
        byte[] data = new byte[(int) len];
        readFully(in, data);
        if (masked) for (int i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        if (op == 8) break;
        if (op == 9) { c.send(10, data); continue; }
        if (op != 2) continue; // text and pongs: nothing to relay
        byte[] framed = new byte[4 + data.length];
        framed[0] = (byte) (id >>> 24); framed[1] = (byte) (id >>> 16); framed[2] = (byte) (id >>> 8); framed[3] = (byte) id;
        System.arraycopy(data, 0, framed, 4, data.length);
        List<Conn> others = new ArrayList<>();
        synchronized (this) {
          Map<String, Conn> members = rooms.get(room);
          if (members != null) for (Conn o : members.values()) if (o != c) others.add(o);
        }
        for (Conn o : others) o.send(2, framed);
      }
    } catch (IOException ignored) {
    } finally {
      c.close();
      synchronized (this) {
        Map<String, Conn> members = rooms.get(room);
        if (members != null && members.get(device) == c) {
          members.remove(device);
          for (Conn o : members.values()) o.sendText("{\"leave\":" + id + "}");
          if (members.isEmpty()) rooms.remove(room);
        }
      }
    }
  }

  private static int readByte(InputStream in) throws IOException {
    int b = in.read();
    if (b < 0) throw new EOFException();
    return b;
  }

  private static void readFully(InputStream in, byte[] buf) throws IOException {
    for (int off = 0; off < buf.length; ) {
      int n = in.read(buf, off, buf.length - off);
      if (n < 0) throw new EOFException();
      off += n;
    }
  }

  private static final class Conn {
    final Socket socket;
    final OutputStream out;
    final long id;
    volatile boolean closed;

    Conn(Socket s, OutputStream o, long id) { socket = s; out = o; this.id = id; }

    void sendText(String t) { send(1, t.getBytes(StandardCharsets.UTF_8)); }

    synchronized void send(int op, byte[] data) {
      if (closed) return;
      try {
        int n = data.length;
        if (n < 126) out.write(new byte[] { (byte) (0x80 | op), (byte) n });
        else if (n < 65536) out.write(new byte[] { (byte) (0x80 | op), 126, (byte) (n >>> 8), (byte) n });
        else out.write(new byte[] { (byte) (0x80 | op), 127, 0, 0, 0, 0, (byte) (n >>> 24), (byte) (n >>> 16), (byte) (n >>> 8), (byte) n });
        out.write(data);
        out.flush();
      } catch (IOException e) {
        close();
      }
    }

    void close() {
      closed = true;
      try { socket.close(); } catch (IOException ignored) {}
    }
  }
}
