package com.dmerge.dcast;

import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 디스코드 최소 클라이언트 (받기: 채널 메시지 REST 폴링, 보내기: 메시지·임베드 카드·웹후크).
 * 외부 라이브러리 없이 빌드하므로 게이트웨이(WebSocket) 대신 REST만 쓴다.
 * 봇은 개발자 포털에서 MESSAGE CONTENT INTENT를 켜야 글 내용을 읽을 수 있다.
 */
final class Discord {
  static final int MAX = 1900;        // 일반 메시지 한도 2000자
  static final int CARD_MAX = 3900;   // 임베드 설명 한도 4096자
  static final String UA = "DiscordBot (https://github.com/TangSooYuk/d-cast, 1.0)";
  /** 시험에서만 바꾼다. 실제 동작은 항상 https://discord.com/api/v10 */
  static String base = "https://discord.com/api/v10";

  /** 받은 메시지 한 건(봇·웹후크 글은 빠진다) */
  static final class Msg {
    final long id, channelId, authorId; final String text;
    Msg(long id, long channelId, long authorId, String text) { this.id = id; this.channelId = channelId; this.authorId = authorId; this.text = text; }
  }

  static String http(String method, String url, String token, JSONObject body, int timeoutSec) throws Exception {
    for (int attempt = 0; ; attempt++) {
      HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
      c.setConnectTimeout(15000);
      c.setReadTimeout(timeoutSec * 1000);
      c.setRequestMethod(method);
      c.setRequestProperty("User-Agent", UA);
      if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bot " + token);
      if (body != null) {
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try (OutputStream o = c.getOutputStream()) { o.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
      } else if (method.equals("POST")) {
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(0);
      }
      int code = c.getResponseCode();
      InputStream in = code < 400 ? c.getInputStream() : c.getErrorStream();
      ByteArrayOutputStream buf = new ByteArrayOutputStream();
      byte[] b = new byte[8192];
      for (int n; in != null && (n = in.read(b)) > 0; ) buf.write(b, 0, n);
      String s = buf.toString("UTF-8");
      if (code == 429 && attempt < 3) { // 요청이 너무 잦음: 디스코드가 알려 준 만큼 쉬고 다시
        double wait = 1.0;
        try { wait = new JSONObject(s).optDouble("retry_after", 1.0); } catch (Exception ignored) {}
        Thread.sleep((long) (Math.min(wait, 30) * 1000) + 100);
        continue;
      }
      if (code >= 400) {
        String why = s;
        try { why = new JSONObject(s).optString("message", s); } catch (Exception ignored) {}
        throw new Exception(method + " " + code + ": " + why);
      }
      return s;
    }
  }

  /** 디스코드 ID(snowflake)는 숫자지만 JSON에선 글자로 온다 */
  static long id(JSONObject o, String key) {
    try { return Long.parseLong(o.optString(key, "0")); } catch (NumberFormatException e) { return 0; }
  }

  /** 채널의 가장 최근 메시지 ID. 처음 켤 때 지난 대화를 다시 처리하지 않으려고 쓴다 */
  static long latestId(String token, long channelId) throws Exception {
    JSONArray a = new JSONArray(http("GET", base + "/channels/" + channelId + "/messages?limit=1", token, null, 20));
    return a.length() == 0 ? 0 : id(a.getJSONObject(0), "id");
  }

  /** afterId 다음에 온 메시지들(오래된 것부터). 봇·웹후크·시스템 메시지는 뺀다. 마지막 ID는 last[0]에 */
  static List<Msg> after(String token, long channelId, long afterId, long[] last) throws Exception {
    JSONArray a = new JSONArray(http("GET", base + "/channels/" + channelId + "/messages?limit=50&after=" + afterId, token, null, 20));
    List<JSONObject> all = new ArrayList<>();
    for (int i = 0; i < a.length(); i++) all.add(a.getJSONObject(i));
    Collections.sort(all, (x, y) -> Long.compare(id(x, "id"), id(y, "id")));
    List<Msg> out = new ArrayList<>();
    long max = afterId;
    for (JSONObject m : all) {
      long mid = id(m, "id");
      if (mid > max) max = mid;
      JSONObject au = m.optJSONObject("author");
      if (au == null || au.optBoolean("bot") || m.has("webhook_id") && !m.isNull("webhook_id")) continue;
      int type = m.optInt("type", 0);
      if (type != 0 && type != 19) continue; // 일반 글과 답장만
      out.add(new Msg(mid, channelId, id(au, "id"), m.optString("content", "").trim()));
    }
    last[0] = max;
    return out;
  }

  /** AI 답에 섞인 @everyone·@here·사용자 멘션이 실제 알림을 울리지 않게 한다 */
  static JSONObject noPings() throws Exception { return new JSONObject().put("parse", new JSONArray()); }

  static List<String> split(String text, int max) {
    List<String> out = new ArrayList<>();
    String t = text;
    while (t.length() > max) {
      int cut = t.lastIndexOf('\n', max);
      if (cut < max / 2) cut = max;
      out.add(t.substring(0, cut));
      t = t.substring(cut).replaceFirst("^\n", "");
    }
    if (!t.isEmpty() || out.isEmpty()) out.add(t);
    return out;
  }

  /** 평문. 실패해도 예외를 던지지 않고 로그만 남긴다 */
  static void send(String token, long channelId, String text) {
    if (token.isEmpty() || channelId == 0) { Log.i(Driver.TAG, "[out] " + text); return; }
    for (String part : split(text, MAX)) {
      try {
        http("POST", base + "/channels/" + channelId + "/messages", token,
            new JSONObject().put("content", part).put("allowed_mentions", noPings()).put("flags", 4), 20); // 4: 링크 미리보기 끔
      } catch (Exception e) {
        Log.w(Driver.TAG, "discord send fail: " + e.getMessage());
      }
    }
  }

  /** 텔레그램용 HTML 머리말(<b>이름</b>, &amp;)을 디스코드 글자로 */
  static String plain(String html) {
    return html.replace("<b>", "").replace("</b>", "").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
  }

  /** 웹후크 주소는 디스코드 것만 받는다(토큰이 다른 곳으로 새지 않게) */
  static boolean validWebhook(String url) {
    return url != null && url.matches("^https://(discord\\.com|discordapp\\.com|canary\\.discord\\.com|ptb\\.discord\\.com)/api/webhooks/\\d+/[A-Za-z0-9_-]+$");
  }

  /**
   * 비서 답 카드: 색 막대가 있는 임베드. 긴 답은 여러 카드로 나눈다.
   * webhook이 있으면 비서 이름(username)으로 올라가서 단톡방처럼 보인다. 임베드가 거부되면 평문으로.
   */
  static void sendCard(String token, String webhook, long channelId, String header, String body, int color, String username) {
    String head = plain(header);
    boolean hook = validWebhook(webhook);
    if (!hook && (token.isEmpty() || channelId == 0)) { Log.i(Driver.TAG, "[out] " + body); return; }
    List<String> parts = split(body, CARD_MAX);
    for (int i = 0; i < parts.size(); i++) {
      try {
        JSONObject embed = new JSONObject().put("description", parts.get(i).isEmpty() ? "(빈 답)" : parts.get(i)).put("color", color);
        if (i == 0 && !head.isEmpty()) embed.put("author", new JSONObject().put("name", head.length() > 250 ? head.substring(0, 250) : head));
        if (parts.size() > 1) embed.put("footer", new JSONObject().put("text", (i + 1) + "/" + parts.size()));
        JSONObject msg = new JSONObject().put("embeds", new JSONArray().put(embed)).put("allowed_mentions", noPings());
        if (hook) {
          if (username != null && !username.isEmpty()) msg.put("username", username.length() > 80 ? username.substring(0, 80) : username);
          http("POST", webhook + "?wait=true", null, msg, 20);
        } else {
          http("POST", base + "/channels/" + channelId + "/messages", token, msg, 20);
        }
      } catch (Exception e) {
        Log.w(Driver.TAG, "discord card fail, 평문으로: " + e.getMessage());
        send(token, channelId, (i == 0 && !head.isEmpty() ? head + "\n" : "") + parts.get(i));
      }
    }
  }

  /** '입력 중…' 표시(약 10초 유지) */
  static void typing(String token, long channelId) {
    if (token.isEmpty() || channelId == 0) return;
    try { http("POST", base + "/channels/" + channelId + "/typing", token, null, 10); }
    catch (Exception ignored) {}
  }
}
