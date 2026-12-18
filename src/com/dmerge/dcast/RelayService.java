package com.dmerge.dcast;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 중계 본체. 텔레그램 단톡방 ↔ 비서 앱.
 * 화면은 하나라 비서 앱 조작은 한 줄로 세워 차례로 한다(screen). 텔레그램 받기는 따로 돈다.
 */
public class RelayService extends Service {
  static final String TAG = Driver.TAG;
  static volatile RelayService I;

  Config cfg;
  Stats stats;
  final ExecutorService screen = Executors.newSingleThreadExecutor();
  final ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
  /** 단톡방에 올리는 순서를 지키려고 한 줄로 보낸다 */
  final ExecutorService outbox = Executors.newSingleThreadExecutor();
  final AtomicInteger queued = new AtomicInteger();
  final List<String> history = Collections.synchronizedList(new ArrayList<String>());
  /** 비서별로 이미 단톡방에 옮긴(또는 원래 있던) 화면 글자 — 나중에 온 답만 골라내려고 */
  final Map<String, Set<String>> seen = new HashMap<>();
  /** 답이 늦는 비서 → 다시 확인할 마감 시각 */
  final Map<String, Long> pending = new HashMap<>();
  final Map<String, Long> lastNotif = new HashMap<>();
  /** 비서별 마지막으로 보낸 글 — 나중에 거둘 때 그 말풍선 아래만 새 답으로 본다 */
  final Map<String, String> lastSent = new HashMap<>();
  /** 비서별 마지막 답 전문(/full 로 볼 수 있음). 단톡방에는 요약만 올린다 */
  final Map<String, String> lastFull = new HashMap<>();
  volatile String lastFullWho = "";
  /** 단톡방에 올리는 비서 답의 최대 길이(요약 블록이 없을 때) */
  static final int BRIEF = 350;

  /** 리더가 일을 나눠 준 한 묶음. 넘긴 일이 모두 끝나면 결과 전문을 모아 정리 담당에게 보낸다 */
  static final class Round {
    final String request;
    final List<String[]> results = new ArrayList<>();
    int pending;
    final Set<String> synthTried = new HashSet<>();
    Round(String request) { this.request = request; }
  }

  /** 비서에게 보낼 일 하나. origin = 처음 사용자 요청 */
  static final class Task {
    final Router.Agent a;
    final String from, text, origin;
    final int hops;
    Round round;
    boolean synth, recorded;
    Task(Router.Agent a, String from, String text, int hops, String origin) {
      this.a = a; this.from = from; this.text = text; this.hops = hops; this.origin = origin;
    }
  }
  volatile String driving = "";
  private Thread poller;

  static void start(Context c) {
    c.startForegroundService(new Intent(c, RelayService.class));
  }

  @Override public void onCreate() {
    super.onCreate();
    I = this;
    cfg = new Config(this);
    stats = new Stats(cfg);
    NotificationManager nm = getSystemService(NotificationManager.class);
    nm.createNotificationChannel(new NotificationChannel("relay", "중계 상태", NotificationManager.IMPORTANCE_LOW));
    Notification n = new Notification.Builder(this, "relay").setContentTitle("D-Cast · AI 단톡방 중계 중")
        .setSmallIcon(R.drawable.ic_stat).setColor(0xff0a0a0a).setOngoing(true)
        .setContentIntent(android.app.PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), android.app.PendingIntent.FLAG_IMMUTABLE))
        .build();
    startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
    timer.scheduleWithFixedDelay(this::checkPending, 120, 120, TimeUnit.SECONDS);
    timer.scheduleWithFixedDelay(this::runSchedule, 30, 30, TimeUnit.SECONDS);
    resumeJobs();
    restartPoller();
    Log.i(TAG, "service up");
  }

  @Override public int onStartCommand(Intent i, int f, int id) { return START_STICKY; }
  @Override public IBinder onBind(Intent i) { return null; }

  @Override public void onDestroy() {
    I = null;
    if (poller != null) poller.interrupt();
    screen.shutdownNow();
    timer.shutdownNow();
    outbox.shutdown();
    super.onDestroy();
  }

  Router router() { return new Router(cfg.agents(), cfg.lead()); }

  // ---------- 텔레그램 받기 ----------

  synchronized void restartPoller() {
    if (poller != null) poller.interrupt();
    if (cfg.hubToken().isEmpty()) { Log.i(TAG, "hubToken 없음: " + cfg.platformName() + " 대기 안 함"); return; }
    if (cfg.discord() && cfg.chatId() == 0) { Log.i(TAG, "디스코드 chatId(채널 ID) 없음: 대기 안 함"); return; }
    poller = cfg.discord() ? new Thread(this::discordLoop, "dc-poll") : new Thread(this::pollLoop, "tg-poll");
    poller.start();
  }

  /** 마지막으로 텔레그램 받기가 성공한 때(첫 화면 상태 표시용) */
  volatile long tgOkAt;
  volatile boolean tgFail;

  private void pollLoop() {
    long offset = cfg.json.optLong("offset", 0);
    while (!Thread.currentThread().isInterrupted()) {
      try {
        JSONArray us = Telegram.updates(cfg.hubToken(), offset);
        tgOkAt = System.currentTimeMillis(); tgFail = false;
        for (int i = 0; i < us.length(); i++) {
          JSONObject u = us.getJSONObject(i);
          offset = u.getLong("update_id") + 1;
          JSONObject m = u.optJSONObject("message");
          // 작업을 저장(addJob)한 뒤에 '받았음'을 기록 → 그 사이에 꺼져도 텔레그램이 다시 준다
          try { if (m != null) onTelegram(m); } catch (Exception e) { Log.w(TAG, "msg: " + e); }
          cfg.put("offset", offset);
        }
      } catch (Exception e) {
        Log.w(TAG, "poll: " + e.getMessage());
        tgFail = true;
        SystemClock.sleep(5000);
      }
    }
  }

  // ---------- 디스코드 받기: 정한 채널 하나를 1.5초마다 확인 ----------

  private void discordLoop() {
    JSONObject last = cfg.json.optJSONObject("dcLast");
    if (last == null) last = new JSONObject();
    while (!Thread.currentThread().isInterrupted()) {
      try {
        for (long channel : cfg.channels()) {
          String key = String.valueOf(channel);
          long after = last.optLong(key, 0);
          if (after == 0) { // 처음 보는 채널: 지난 대화는 건너뛰고 지금부터
            after = Discord.latestId(cfg.hubToken(), channel);
            last.put(key, after); cfg.put("dcLast", last);
          }
          long[] max = {after};
          java.util.List<Discord.Msg> ms = Discord.after(cfg.hubToken(), channel, after, max);
          for (Discord.Msg m : ms) {
            try { onMessage(m.text, m.channelId, m.authorId, false, true); } catch (Exception e) { Log.w(TAG, "msg: " + e); }
            last.put(key, m.id); cfg.put("dcLast", last);
          }
          if (max[0] > after) { last.put(key, max[0]); cfg.put("dcLast", last); }
        }
        tgOkAt = System.currentTimeMillis(); tgFail = false;
        SystemClock.sleep(1500);
      } catch (Exception e) {
        Log.w(TAG, "discord poll: " + e.getMessage());
        tgFail = true;
        SystemClock.sleep(5000);
      }
    }
  }

  void onTelegram(JSONObject m) throws Exception {
    String text = m.optString("text", "").trim();
    JSONObject chat = m.getJSONObject("chat"), from = m.optJSONObject("from");
    long chatId = chat.getLong("id"), uid = from == null ? 0 : from.getLong("id");
    boolean isPrivate = "private".equals(chat.optString("type"));
    onMessage(text, chatId, uid, isPrivate, false);
  }

  /**
   * 텔레그램·디스코드 공통 처리. 디스코드는 설정한 채널 하나만 읽으므로
   * /claim은 그 채널에서 받는다(ownerIds를 설정 파일에 직접 넣는 쪽이 더 안전).
   * 디스코드에서 /로 시작하는 글은 앱이 명령 고르기 창을 띄우므로 !도 명령으로 받는다.
   */
  void onMessage(String text, long chatId, long uid, boolean isPrivate, boolean discord) throws Exception {
    if (discord && text.startsWith("!")) text = "/" + text.substring(1);
    if (discord) isPrivate = false;
    if (text.isEmpty()) return;

    if (!cfg.hasOwner() && (isPrivate || discord) && text.startsWith("/claim")) {
      cfg.put("ownerIds", new JSONArray().put(uid));
      say(chatId, "주인으로 등록했어요(ID " + uid + "). 단톡방에서 /bind 를 보내 주세요.");
      return;
    }
    if (!cfg.isOwner(uid)) { Log.i(TAG, "무시(주인 아님): " + uid); return; }
    if (discord && text.startsWith("/bind")) { say(chatId, "디스코드는 설정 파일의 chatId(지휘실)와 agents.<이름>.panel(패널 채널)로 채널을 정해요."); return; }
    if (text.startsWith("/bind")) {
      cfg.put("chatId", chatId);
      say(chatId, "이 방을 AI 비서 단톡방으로 연결했어요.");
      return;
    }
    String panelOf = discord ? cfg.panelOwner(chatId) : null;
    if (chatId != cfg.chatId() && !isPrivate && panelOf == null) return;
    if (text.startsWith("/")) { command(text, chatId); return; }
    if (panelOf != null && chatId != cfg.chatId()) { // 패널 채널에 쓴 글은 그 패널에게만
      Router.Agent a = router().find(panelOf);
      if (a == null || !a.enabled) { say(chatId, (a == null ? panelOf : a.name) + "은(는) 꺼져 있어요. !on " + panelOf + " 로 켜 주세요."); return; }
      remember("사용자", text);
      ask(new Task(a, "사용자", text, 0, text), 0);
      return;
    }
    userSays(text);
  }

  void command(String text, long chatId) {
    String[] p = text.split("\\s+");
    String cmd = p[0].replaceAll("@.*", "");
    // 단톡방 카드 끝의 "더보기 /full_perplexity"를 누르면 오는 명령
    if (cmd.startsWith("/full_")) { sendFull(cmd.substring(6), chatId); return; }
    if ((cmd.equals("/on") || cmd.equals("/off")) && p.length > 1) {
      Router.Agent a = router().find(p[1].replace("@", ""));
      if (a != null) { cfg.setAgent(a.id, "enabled", cmd.equals("/on")); }
      say(chatId, a == null ? "그런 비서가 없어요." : a.name + (cmd.equals("/on") ? " 켬" : " 끔"));
      return;
    }
    if (cmd.equals("/lead") && p.length > 1) {
      Router.Agent a = router().find(p[1].replace("@", ""));
      if (a != null) cfg.put("lead", a.id);
      say(chatId, a == null ? "그런 비서가 없어요." : "기본 담당: " + a.name);
      return;
    }
    if (cmd.equals("/stats")) {
      if (p.length > 1 && p[1].equals("reset")) { stats.reset(); say(chatId, "사용량 기록을 비웠어요."); }
      else say(chatId, stats.report(cfg.agents()));
      return;
    }
    if (cmd.equals("/check")) { checkAll(true); return; }
    if (cmd.equals("/full")) { sendFull(p.length > 1 ? p[1].replace("@", "") : "", chatId); return; }
    say(chatId, status());
  }

  // ---------- 연결 점검: 글은 보내지 않고 앱이 열리는지·로그인됐는지·입력창이 있는지만 본다 ----------

  void checkAll(final boolean report) {
    final List<Router.Agent> list = new ArrayList<>();
    for (Router.Agent a : cfg.agents()) if (a.enabled) list.add(a);
    queued.incrementAndGet();
    screen.submit(() -> {
      queued.decrementAndGet();
      StringBuilder b = new StringBuilder("🔎 연결 점검\n");
      try {
        for (Router.Agent a : list) {
          driving = a.name + " 점검";
          String h = checkOne(a);
          stats.health(a.id, h);
          b.append(h.equals("정상") ? "✅ " : "⚠️ ").append(a.name).append(" — ").append(h).append("\n");
        }
      } catch (Throwable t) { Log.e(TAG, "check", t); b.append("점검 중 오류: ").append(t.getMessage()); }
      finally { driving = ""; if (queued.get() == 0) rest(); }
      Log.i(TAG, b.toString());
      if (report) post(null, b.toString().trim());
    });
  }

  private String checkOne(Router.Agent a) {
    for (int i = 0; i < 30 && Driver.I == null; i++) SystemClock.sleep(1000);
    Driver d = Driver.I;
    if (d == null) return "화면 조작 권한 꺼짐";
    if (getPackageManager().getLaunchIntentForPackage(a.launch) == null) return "앱이 설치되어 있지 않음";
    wake(d);
    if (!d.open(a.launch, a.pkg, 8000)) return "앱을 열지 못함";
    SystemClock.sleep(1500);
    if (d.onLoginScreen(a.pkg)) return "로그인 필요";
    if (!d.ensureChannel(a.pkg, cfg.tune(a.id, "channel"))) return "'" + cfg.tune(a.id, "channel") + "' 채널을 못 찾음";
    d.ensureOff(a.pkg, cfg.tune(a.id, "off"));
    if (d.findInput(a.pkg) == null) return "입력창을 못 찾음(첫 화면 안내 확인)";
    return "정상";
  }

  String status() {
    StringBuilder s = new StringBuilder("D-Cast · AI 단톡방 중계\n");
    s.append("화면 조작: ").append(Driver.I != null ? "연결됨" : "꺼짐(접근성 권한 필요)").append('\n');
    s.append("대기 작업: ").append(queued.get()).append(driving.isEmpty() ? "" : " (지금 " + driving + ")").append('\n');
    s.append("기본 담당: ").append(cfg.lead()).append('\n');
    synchronized (pending) { if (!pending.isEmpty()) s.append("이어지는 답 살피는 중: ").append(pending.keySet()).append('\n'); }
    for (Router.Agent a : cfg.agents()) s.append(a.enabled ? "✅ " : "⛔ ").append(a.name).append(" — ").append(a.role).append('\n');
    s.append("명령: /status, /stats, /check, /full 이름, /on 이름, /off 이름, /lead 이름");
    return s.toString();
  }

  /** 사용자 메시지 → 담당 비서들에게 */
  void userSays(String text) {
    remember("사용자", text);
    for (Router.Agent a : router().targetsForUser(text)) ask(new Task(a, "사용자", text, 0, text), 0);
  }

  /** 대화 기록은 전문으로 둔다(한 줄 최대 4000자). 비서에게 붙일 때 평소엔 줄마다 400자, 정리 요청이면 길게 자른다 */
  void remember(String who, String text) {
    String t = text.length() > 4000 ? text.substring(0, 4000) + "…" : text;
    history.add(who + ": " + t);
    while (history.size() > 40) history.remove(0);
  }

  /** /full 이름 — 그 비서의 마지막 답 전문(텔레그램 한 번에 3500자씩) */
  void sendFull(String who, long chatId) {
    Router.Agent a = who.isEmpty() ? router().find(lastFullWho) : router().find(who);
    String full;
    synchronized (lastFull) { full = a == null ? null : lastFull.get(a.id); }
    if (full == null) { say(chatId, "보관된 전문이 없어요. 예: /full 퍼플렉시티"); return; }
    card(a, chatId, badge(a) + " · 전문", full);
  }

  // ---------- 비서에게 묻기 ----------

  void ask(final Router.Agent a, final String fromName, final String text, final int hops) {
    ask(new Task(a, fromName, text, hops, text), 0);
  }

  private void ask(final Task t, int tries) {
    final Router.Agent a = t.a;
    final long job = addJob(a, t.from, t.text, t.hops, tries);
    queued.incrementAndGet();
    screen.submit(() -> {
      queued.decrementAndGet();
      driving = a.name;
      try { doAsk(t); }
      catch (Throwable e) { Log.e(TAG, "ask " + a.id, e); post(null, "⚠️ " + a.name + " 중계 오류: " + e.getMessage()); }
      finally {
        removeJob(job); driving = ""; if (queued.get() == 0) rest();
        // 실패로 끝나도 묶음은 이어가야 한다(정리가 멈추지 않게)
        if (t.round != null && !t.recorded) {
          if (t.synth) { t.recorded = true; synthFallback(t.round, a); }
          else roundDone(t, "");
        }
      }
    });
  }

  // ---------- 묶음 정리 ----------

  private void roundDone(Task t, String reply) {
    if (t.recorded || t.round == null) return;
    t.recorded = true;
    Round rd = t.round;
    boolean go;
    synchronized (rd) { rd.results.add(new String[]{t.a.name, reply}); go = --rd.pending <= 0; }
    if (go) synthesize(rd);
  }

  /** 정리 담당: 리더 → 대체 담당(기본 Gemini). 꺼졌거나 한도에 걸렸거나 이미 실패한 쪽은 건너뛴다 */
  private Router.Agent pickSynth(Round rd) {
    Router r = router();
    for (String id : new String[]{cfg.lead(), cfg.json.optString("synthFallback", "gemini")}) {
      Router.Agent a = r.find(id);
      if (a == null || !a.enabled || rd.synthTried.contains(a.id)) continue;
      if (stats.flag(a.id).startsWith("⚠️ 한도")) continue;
      return a;
    }
    return null;
  }

  private void synthesize(Round rd) { synthesize(rd, false); }

  private void synthesize(Round rd, boolean quiet) {
    Router.Agent s = pickSynth(rd);
    if (s == null) { post(null, "⚠️ 결과를 정리할 비서가 없어요(리더·대체 담당이 꺼졌거나 한도). 각 비서의 요약은 위에 있어요."); return; }
    rd.synthTried.add(s.id);
    if (!quiet) post(null, "🧩 넘긴 일의 결과가 모두 모였어요(" + rd.results.size() + "건). " + s.name + "이(가) 정리합니다.");
    Task t = new Task(s, "중계", router().synthPrompt(s, rd.request, rd.results, 10000), cfg.maxHops(), rd.request);
    t.round = rd;
    t.synth = true;
    ask(t, 0);
  }

  private void synthFallback(Round rd, Router.Agent failed) {
    Router.Agent s = pickSynth(rd);
    if (s == null) { post(null, "⚠️ " + failed.name + "이(가) 정리하지 못했어요. 각 비서의 요약은 위에 있어요."); return; }
    post(null, "↪️ " + failed.name + "이(가) 정리하지 못해 " + s.name + "이(가) 대신 정리합니다.");
    synthesize(rd, true);
  }

  // ---------- 줄 선 작업 저장 (재부팅·강제 종료 뒤 이어서) ----------

  private final java.util.concurrent.atomic.AtomicLong jobSeq = new java.util.concurrent.atomic.AtomicLong(System.currentTimeMillis());

  private long addJob(Router.Agent a, String from, String text, int hops, int tries) {
    long id = jobSeq.incrementAndGet();
    synchronized (jobSeq) {
      try {
        JSONArray js = cfg.json.optJSONArray("jobs");
        if (js == null) js = new JSONArray();
        js.put(new JSONObject().put("id", id).put("agent", a.id).put("from", from).put("text", text).put("hops", hops).put("tries", tries));
        cfg.put("jobs", js);
      } catch (Exception e) { Log.w(TAG, "addJob: " + e); }
    }
    return id;
  }

  private void removeJob(long id) {
    synchronized (jobSeq) {
      JSONArray js = cfg.json.optJSONArray("jobs"), keep = new JSONArray();
      if (js == null) return;
      for (int i = 0; i < js.length(); i++) { JSONObject j = js.optJSONObject(i); if (j != null && j.optLong("id") != id) keep.put(j); }
      cfg.put("jobs", keep);
    }
  }

  /** 지난번에 끝내지 못한 작업을 다시 줄 세운다. 두 번 재시도해도 안 끝나면(앱이 그 작업에서 계속 죽으면) 버린다. */
  private void resumeJobs() {
    JSONArray js;
    synchronized (jobSeq) { js = cfg.json.optJSONArray("jobs"); cfg.put("jobs", new JSONArray()); }
    if (js == null || js.length() == 0) return;
    Router r = router();
    for (int i = 0; i < js.length(); i++) {
      JSONObject j = js.optJSONObject(i);
      if (j == null) continue;
      Router.Agent a = r.find(j.optString("agent"));
      String text = j.optString("text");
      if (a == null || !a.enabled) continue;
      int tries = j.optInt("tries") + 1;
      if (tries > 2) { post(null, "⚠️ " + a.name + "에게 보낼 요청을 처리하지 못해 건너뜁니다: " + cut(text, 60)); continue; }
      post(null, "↻ D-Cast가 다시 시작되어 이어서 처리합니다: " + a.name + " ← " + cut(text, 60));
      ask(new Task(a, j.optString("from"), text, j.optInt("hops"), text), tries);
    }
  }

  private static String cut(String s, int n) { return s.length() > n ? s.substring(0, n) + "…" : s; }

  private void fail(Router.Agent a, String why, String msg) {
    stats.failed(a.id, why);
    post(null, "⚠️ " + msg);
  }

  private void doAsk(Task t) {
    Router.Agent a = t.a;
    stats.request(a.id);
    Driver d = prepare(a);
    if (d == null) { stats.failed(a.id, "앱 열기 실패"); return; }
    if (d.onLoginScreen(a.pkg)) { fail(a, "로그인 필요", a.name + " 앱이 로그인 화면이에요. 휴대폰에서 로그인해 주세요. (/off " + a.id + " 로 잠시 끌 수 있어요)"); return; }
    d.ensureOff(a.pkg, cfg.tune(a.id, "off"));
    AccessibilityNodeInfo in = d.findInput(a.pkg);
    if (in == null) { fail(a, "입력창 없음", a.name + " 앱에서 입력창을 못 찾았어요. 로그인·첫 화면 안내가 끝났는지 확인해 주세요."); return; }

    List<String> before;
    synchronized (history) { before = new ArrayList<>(history); }
    // 정리 요청이면 앞선 답들을 전문에 가깝게 붙인다(최대 1만 자). 묶음 정리는 이미 전문이 담긴 글을 그대로 보낸다
    boolean longCtx = Router.isSummaryRequest(t.text);
    String req = t.text;
    // 같은 묶음에서 먼저 끝난 멤버의 결과를 붙인다(예: '퍼플렉시티가 고른 후보마다…')
    if (t.round != null && !t.synth) {
      StringBuilder prev = new StringBuilder();
      synchronized (t.round) {
        for (String[] x : t.round.results) if (!x[0].endsWith("(계획)") && x[1] != null && !x[1].isEmpty())
          prev.append("■ ").append(x[0]).append("\n").append(Router.clip(x[1], 2000)).append("\n");
      }
      if (prev.length() > 0) req = req + "\n\n[먼저 끝난 멤버의 결과]\n" + prev.toString().trim();
    }
    String prompt = t.synth ? t.text : router().prompt(a, t.from, req, before.subList(0, Math.max(0, before.size() - 1)),
        longCtx ? 10000 : 1200, longCtx ? 3000 : 400);
    List<String> base = d.screenTexts(a.pkg);
    if (!d.type(in, prompt)) { fail(a, "입력 실패", a.name + " 입력창에 글을 넣지 못했어요."); return; }
    JSONObject ac = cfg.agentCfg(a.id);
    if (!d.send(a.pkg, in, ac.optString("send", ""))) { fail(a, "보내기 실패", a.name + " 보내기 버튼을 못 찾았어요."); return; }
    Log.i(TAG, "sent to " + a.id);
    stats.sent(a.id, prompt);
    synchronized (lastSent) { lastSent.put(a.id, prompt); }
    long t0 = SystemClock.uptimeMillis();

    String ign = cfg.tune(a.id, "ignore");
    ReplyCollector rc = new ReplyCollector(base, prompt, ign.isEmpty() ? null : Pattern.compile(ign));
    Result r = waitReply(d, a, rc, cfg.timeoutSec() * 1000L);
    if (r.text.isEmpty() && !r.done) stats.failed(a.id, "답 없음(시간 초과)");
    else stats.replied(a.id, r.text, SystemClock.uptimeMillis() - t0 - (r.done ? cfg.stableSec() * 1000L : 0), r.done);
    finish(t, r.text, r.done, false);
  }

  static final class Result { String text; boolean done, approvalPosted; }

  private static final Pattern APPROVAL = Pattern.compile("(세션을 시작할까요\\?|권한 요청: Claude에게 보내는 메시지)");

  /** Duet이 PC 세션 시작·메시지 전송 승인을 기다리는 카드가 화면에 있는지 */
  static boolean needsApproval(List<String> screen) {
    for (String s : screen) if (s != null && APPROVAL.matcher(s).find()) return true;
    return false;
  }

  /** 답이 멈출 때까지(글자 변화 없음 + 멈춤 버튼 없음) 지켜본다. */
  Result waitReply(Driver d, Router.Agent a, ReplyCollector rc, long giveUpIfEmptyMs) {
    long start = SystemClock.uptimeMillis(), lastChange = start, lastTyping = 0;
    long timeout = cfg.timeoutSec() * 1000L, stable = cfg.stableSec() * 1000L;
    String prev = "";
    List<String> scr = Collections.emptyList();
    Set<String> viewed = new HashSet<>(d.screenTexts(a.pkg));
    Result r = new Result();
    while (SystemClock.uptimeMillis() - start < timeout) {
      SystemClock.sleep(1000);
      if (!a.pkg.equals(d.foreground())) d.open(a.launch, a.pkg, 5000); // 다른 창이 끼어들면 되돌림
      scr = d.screenTexts(a.pkg);
      if (d.dismissRate(a.pkg)) scr = d.screenTexts(a.pkg);
      if (!r.approvalPosted && needsApproval(scr)) {
        r.approvalPosted = true;
        post(null, "🖥 " + a.name + "이(가) PC 작업 승인을 기다려요. 휴대폰 " + a.name + " 앱에서 '세션 시작'(또는 '항상 허용')을 눌러 주세요.");
      }
      // 보낸 뒤 스스로 맨 아래로 안 내려가는 앱(Grok 등): 새 글이 안 보이면 4초마다 맨 아래로
      long idle = SystemClock.uptimeMillis() - lastChange;
      if (rc.isEmpty() && idle > 3000 && (idle / 1000) % 4 == 0) { d.scrollToBottom(a.pkg); scr = d.screenTexts(a.pkg); }
      viewed.addAll(scr);
      rc.add(scr);
      if (Log.isLoggable("RelayDbg", Log.DEBUG)) Log.d("RelayDbg", "screen=" + scr);
      String cur = rc.text();
      long now = SystemClock.uptimeMillis();
      if (!cur.equals(prev)) { prev = cur; lastChange = now; }
      if (now - lastTyping > 5000) { if (cfg.discord()) Discord.typing(tokenFor(a), cfg.chatId()); else Telegram.typing(tokenFor(a), cfg.chatId()); lastTyping = now; }
      if (!rc.isEmpty() && now - lastChange >= stable && !d.busy(a.pkg)) { r.done = true; break; }
      if (rc.isEmpty() && now - start > giveUpIfEmptyMs) break;
    }
    rc.dropVanished(scr);
    r.text = rc.text();
    synchronized (seen) {
      // 한 번 본 글은 계속 쌓아 둔다 → 나중에 거둘 때 옛 글을 다시 올리지 않음
      Set<String> s = seen.get(a.id);
      if (s == null) { s = new HashSet<>(); seen.put(a.id, s); }
      s.addAll(viewed);
      if (s.size() > 3000) { s.clear(); s.addAll(viewed); }
    }
    return r;
  }

  /** 답 전문은 보관·전달하고 단톡방에는 요약만 올린다. 답 속 '@이름' 넘기기와 묶음 정리를 처리한다. */
  void finish(Task t, String reply, boolean done, boolean followUp) {
    Router.Agent a = t.a;
    boolean limited = Router.hitLimit(reply);
    if (limited) {
      boolean first = !stats.flag(a.id).startsWith("⚠️");
      stats.limit(a.id);
      if (first) post(null, "⚠️ " + a.name + "이(가) 사용 한도에 걸린 것 같아요. 한도가 풀릴 때까지 /off " + a.id + " 로 꺼 둘 수 있어요.");
    }
    if (t.synth && (reply.isEmpty() || limited)) { t.recorded = true; synthFallback(t.round, a); return; }
    String keep = reply;
    if (followUp && !reply.isEmpty()) {
      String prevFull;
      synchronized (lastFull) { prevFull = lastFull.get(a.id); }
      // 다시 거두면 이미 올린 답도 화면에 함께 보인다 → 새로 붙은 부분만 올린다
      String part = Router.newPart(prevFull, reply);
      if (part.isEmpty()) { Log.i(TAG, "이미 올린 답이라 건너뜀: " + a.id); return; }
      if (prevFull != null && !part.equals(reply)) keep = prevFull + "\n" + part;
      reply = part;
    }
    if (!reply.isEmpty()) {
      synchronized (lastFull) { lastFull.put(a.id, keep); lastFullWho = a.id; }
      remember(a.name, reply);
      if (t.synth) postMain(a, "📋 정리\n" + Router.more(Router.clip(reply, 1500), reply, a.id));
      else post(a, (followUp ? "(이어서) " : "") + Router.more(Router.brief(reply, BRIEF), reply, a.id) + (done ? "" : "\n…(아직 작업 중, 이어지는 답이 오면 올릴게요)"));
    } else if (!done) {
      post(a, "…작업 중이에요. 답이 오면 올릴게요.");
    }
    // 답이 '끝나면 알려 드릴게요'처럼 나중 결과를 약속하면(예: Duet이 PC 세션에 맡김) 30분 동안 계속 거둔다
    // 일을 나눠 준 답('결과가 오면 정리할게요')은 D-Cast가 묶음 정리로 처리하므로 약속으로 보지 않는다
    boolean later = !done || (Router.promisesFollowUp(reply) && router().handoffs(a, reply).isEmpty());
    synchronized (pending) {
      // 약속이 없어도 한동안 더 살핀다(Claude Code처럼 시간을 두고 이어서 답하는 경우). 기본 Duet 30분, 나머지 3분
      long watch = later ? 30 : cfg.tuneInt(a.id, "watchMin", a.id.equals("duet") ? 30 : 3);
      if (watch > 0) pending.put(a.id, System.currentTimeMillis() + watch * 60_000L); else pending.remove(a.id);
    }
    if (t.synth) { t.recorded = true; return; }
    List<Router.Handoff> hs = reply.isEmpty() ? Collections.<Router.Handoff>emptyList() : router().handoffs(a, reply);
    if (!hs.isEmpty() && t.hops >= cfg.maxHops()) { Log.i(TAG, "넘기기 한도 도달"); hs = Collections.emptyList(); }
    if (!hs.isEmpty()) {
      Round rd = t.round;
      // 리더(또는 누구든)가 처음 일을 나눠 주면 묶음을 만든다. 나중에 거둔 답(followUp)의 넘기기는 묶음 없이
      if (rd == null && !followUp) { rd = new Round(t.origin); rd.results.add(new String[]{a.name + "(계획)", reply}); }
      if (rd != null) synchronized (rd) { rd.pending += hs.size(); } // 먼저 다 세어 둬야 첫 답이 일찍 끝나도 정리가 너무 빨리 시작되지 않는다
      for (Router.Handoff h : hs) {
        post(null, "↪️ " + a.name + " → " + h.to.name + ": " + cut(h.text.replace('\n', ' '), 60));
        Task c = new Task(h.to, a.name, h.text, t.hops + 1, t.origin);
        c.round = rd;
        ask(c, 0);
      }
    }
    if (t.round != null) roundDone(t, reply);
  }

  /** 나중에 거둔 답 */
  void finish(Router.Agent a, String reply, boolean done, int hops, boolean followUp) {
    finish(new Task(a, "", "", hops, ""), reply, done, followUp);
  }

  // ---------- 늦게 온 답 거두기 ----------

  /** 비서 앱에서 알림이 오면(답이 끝났다는 신호) 그 앱을 열어 새 글을 거둔다. */
  void onAgentNotification(String pkg) {
    for (final Router.Agent a : cfg.agents()) {
      if (!a.pkg.equals(pkg) || !a.enabled || a.name.equals(driving)) continue;
      // Gemini처럼 구글 앱 화면을 빌려 쓰는 비서는 그 앱의 다른 알림(뉴스 등)이 많다 → 답 기다리는 중일 때만
      if (!a.pkg.equals(a.launch)) { synchronized (pending) { if (!pending.containsKey(a.id)) continue; } }
      long now = System.currentTimeMillis();
      synchronized (lastNotif) {
        Long last = lastNotif.get(a.id);
        if (last != null && now - last < 20_000) return;
        lastNotif.put(a.id, now);
      }
      harvest(a, false);
    }
  }

  void checkPending() {
    List<Router.Agent> due = new ArrayList<>();
    synchronized (pending) {
      long now = System.currentTimeMillis();
      for (Router.Agent a : cfg.agents()) {
        Long dl = pending.get(a.id);
        if (dl == null) continue;
        if (now > dl) pending.remove(a.id); else due.add(a);
      }
    }
    for (Router.Agent a : due) harvest(a, true);
  }

  /** onlyIfPending: 줄 서 있는 동안 답이 이미 끝났으면(대기 해제) 건너뛴다. */
  void harvest(final Router.Agent a, final boolean onlyIfPending) {
    queued.incrementAndGet();
    screen.submit(() -> {
      queued.decrementAndGet();
      synchronized (pending) { if (onlyIfPending && !pending.containsKey(a.id)) return; }
      driving = a.name;
      try {
        Driver d = prepare(a);
        if (d == null) return;
        d.scrollToBottom(a.pkg);
        List<String> base;
        synchronized (seen) { base = new ArrayList<>(seen.containsKey(a.id) ? seen.get(a.id) : new HashSet<String>()); }
        String sentBefore;
        synchronized (lastSent) { sentBefore = lastSent.containsKey(a.id) ? lastSent.get(a.id) : ""; }
        String ign = cfg.tune(a.id, "ignore");
        ReplyCollector rc = new ReplyCollector(base, sentBefore, ign.isEmpty() ? null : Pattern.compile(ign));
        Result r = waitReply(d, a, rc, 20_000L);
        if (!r.text.isEmpty()) stats.harvested(a.id, r.text);
        if (!r.text.isEmpty() || r.done) finish(a, r.text, r.done, 0, true);
      } catch (Throwable t) {
        Log.e(TAG, "harvest " + a.id, t);
      } finally { driving = ""; if (queued.get() == 0) rest(); }
    });
  }

  // ---------- 공통 ----------

  /** 화면 켜고 잠금 풀고 앱 열기 */
  private Driver prepare(Router.Agent a) {
    // 재시작 직후엔 접근성 연결이 몇 초 늦게 붙는다
    for (int i = 0; i < 30 && Driver.I == null; i++) SystemClock.sleep(1000);
    Driver d = Driver.I;
    if (d == null) { post(null, "⚠️ 화면 조작 권한(접근성)이 꺼져 있어요."); return null; }
    d.skip = cfg.tune(a.id, "skip").trim().isEmpty() ? new String[0] : cfg.tune(a.id, "skip").split("\\s*,\\s*");
    wake(d);
    if (!d.open(a.launch, a.pkg, 8000)) { post(null, "⚠️ " + a.name + " 앱을 열지 못했어요."); return null; }
    String ch = cfg.tune(a.id, "channel");
    if (!d.ensureChannel(a.pkg, ch)) { post(null, "⚠️ " + a.name + " 앱에서 '" + ch + "' 채널로 들어가지 못해 보내지 않았어요. 채널 이름을 확인해 주세요."); return null; }
    return d;
  }

  /** 화면 켜기·밀어서 잠금 풀기는 WakeActivity가, 작업 중 꺼지지 않게는 Driver 오버레이가 맡는다.
   *  (삼성은 화면 깨우는 wake lock을 '남용'으로 보고 바로 끈다) */
  private void wake(Driver d) {
    PowerManager pm = getSystemService(PowerManager.class);
    KeyguardManager km = getSystemService(KeyguardManager.class);
    if (!pm.isInteractive() || km.isKeyguardLocked()) {
      d.startActivity(new Intent(this, WakeActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
      for (int i = 0; i < 25 && (!pm.isInteractive() || km.isKeyguardLocked()); i++) SystemClock.sleep(200);
    }
    d.keepScreenOn(true);
  }

  private static void rest() {
    Driver d = Driver.I;
    if (d != null) d.keepScreenOn(false);
  }

  String tokenFor(Router.Agent a) {
    String t = a == null ? "" : cfg.agentCfg(a.id).optString("token", "");
    return t.isEmpty() ? cfg.hubToken() : t;
  }

  /** a가 null이면 중계 알림. 비서 전용 봇이 없으면 허브 봇으로 [이름] 붙여 올린다. */
  void post(Router.Agent a, String text) {
    String token = tokenFor(a);
    boolean own = a != null && !cfg.agentCfg(a.id).optString("token", "").isEmpty();
    String body = a == null || own ? text : "[" + a.name + "] " + text;
    Log.i(TAG, "post " + (a == null ? "relay" : a.id) + ": " + body);
    if (a == null) { final long ch = cfg.chatId(); outbox.submit(() -> say(ch, text)); return; } // 중계 알림은 짧게 평문
    final long ch = cfg.chatId();
    if (cfg.discord()) {
      long panel = cfg.panel(a.id);
      if (panel != 0 && panel != ch && !a.id.equals(cfg.lead())) {
        // 패널은 자기 채널에서 일하고, 지휘실엔 한 줄 소식만(최종 보고는 리더의 정리)
        String first = text.replaceFirst("^\\s+", "");
        int nl = first.indexOf('\n');
        String line = cut((nl > 0 ? first.substring(0, nl) : first).replace("[요약]", "").trim(), 80);
        outbox.submit(() -> card(a, panel, badge(a), text));
        outbox.submit(() -> say(ch, RelayService.dot(a) + " " + a.name + " → <#" + panel + ">  " + line));
        return;
      }
      outbox.submit(() -> card(a, ch, badge(a), text));
      return;
    }
    String header = own ? "" : badge(a);
    outbox.submit(() -> Telegram.sendCard(token, ch, header, text));
  }

  /** 패널 채널과 상관없이 지휘실(chatId)에 올린다: 리더의 최종 정리 */
  void postMain(Router.Agent a, String text) {
    final long ch = cfg.chatId();
    Log.i(TAG, "post main " + a.id + ": " + text);
    if (cfg.discord()) outbox.submit(() -> card(a, ch, badge(a), text));
    else post(a, text);
  }

  // ---------- 매일 정해진 시각에 자동으로 맡기기 ----------
  // 설정: "schedule": [{"at": "07:30", "text": "@그록 @퍼플렉시티 오늘 네이버·X 이슈 5개 정리"}, ...]
  // at은 폰 시계 기준 HH:mm, days를 주면 그 요일만("월화수목금"). 한 항목은 하루 한 번만 돈다.

  void runSchedule() {
    try {
      JSONArray sc = cfg.json.optJSONArray("schedule");
      if (sc == null || sc.length() == 0) return;
      java.util.Calendar now = java.util.Calendar.getInstance();
      String hm = String.format(java.util.Locale.US, "%02d:%02d", now.get(java.util.Calendar.HOUR_OF_DAY), now.get(java.util.Calendar.MINUTE));
      String day = String.format(java.util.Locale.US, "%tF", now);
      String dow = "일월화수목금토".substring(now.get(java.util.Calendar.DAY_OF_WEEK) - 1, now.get(java.util.Calendar.DAY_OF_WEEK));
      JSONObject fired = cfg.json.optJSONObject("scheduleFired");
      if (fired == null) fired = new JSONObject();
      for (int i = 0; i < sc.length(); i++) {
        JSONObject e = sc.optJSONObject(i);
        if (e == null) continue;
        String at = e.optString("at", ""), text = e.optString("text", "").trim(), days = e.optString("days", "");
        if (text.isEmpty() || at.compareTo(hm) > 0 || !days.isEmpty() && !days.contains(dow)) continue;
        String key = i + "@" + at;
        if (day.equals(fired.optString(key))) continue;
        // 늦게 켜졌어도 30분 안이면 돌리고, 그보다 늦으면 오늘은 건너뛴다
        int late = minutes(hm) - minutes(at);
        fired.put(key, day);
        cfg.put("scheduleFired", fired);
        if (late > 30) { Log.i(TAG, "예약 건너뜀(늦음): " + at); continue; }
        post(null, "⏰ 예약 작업 " + at + ": " + cut(text, 80));
        userSays(text);
      }
    } catch (Exception ex) {
      Log.w(TAG, "schedule: " + ex);
    }
  }

  private static int minutes(String hm) {
    try { return Integer.parseInt(hm.substring(0, 2)) * 60 + Integer.parseInt(hm.substring(3, 5)); } catch (Exception e) { return 0; }
  }

  /** 짧은 평문 알림(허브 봇 이름으로) */
  void say(long chatId, String text) {
    if (cfg.discord()) Discord.send(cfg.hubToken(), chatId, text);
    else Telegram.send(cfg.hubToken(), chatId, text);
  }

  /**
   * 비서 답 카드. 디스코드: 웹후크가 있으면 비서 이름으로, 비서 전용 봇 토큰이 있으면 그 봇으로,
   * 둘 다 없으면 허브 봇이 색 카드에 이름을 달아 올린다.
   */
  void card(Router.Agent a, long chatId, String header, String body) {
    if (!cfg.discord()) { Telegram.sendCard(tokenFor(a), chatId, header, body); return; }
    body = body.replace("▶ 더보기 /full_", "▶ 더보기 !full "); // 디스코드에선 /명령이 링크가 아니다
    boolean own = a != null && !cfg.agentCfg(a.id).optString("token", "").isEmpty();
    // 웹후크는 만든 채널에만 올라간다 → 지휘실은 webhookUrl, 패널 채널은 그 패널의 panelWebhook
    String owner = chatId == cfg.chatId() ? null : cfg.panelOwner(chatId);
    String hook = own ? "" : chatId == cfg.chatId() ? cfg.webhook()
        : owner == null ? "" : cfg.agentCfg(owner).optString("panelWebhook", "");
    boolean named = own || Discord.validWebhook(hook);
    String head = named ? header.replaceFirst("^\\S+ <b>[^<]*</b>( · )?", "") : header; // 이름으로 올라가면 머리말의 이름은 뺀다
    Discord.sendCard(tokenFor(a), hook, chatId, head, body, color(a), a == null ? "" : a.name);
  }

  /** 디스코드 카드 색(badge의 동그라미와 같은 색) */
  static int color(Router.Agent a) {
    switch (a == null ? "" : a.id) {
      case "duet": return 0x9B59B6;
      case "chatgpt": return 0x2ECC71;
      case "gemini": return 0x3498DB;
      case "perplexity": return 0x8D6E63;
      case "grok": return 0x2C2F33;
      case "muse": return 0xE67E22;
      case "pickle": return 0xF1C40F;
      default: return 0xBDC3C7;
    }
  }

  /** 비서마다 색 표시 + 굵은 이름 */
  static String badge(Router.Agent a) { return dot(a) + " <b>" + Telegram.esc(a.name) + "</b>"; }

  static String dot(Router.Agent a) {
    String dot;
    switch (a.id) {
      case "duet": dot = "🟣"; break;
      case "chatgpt": dot = "🟢"; break;
      case "gemini": dot = "🔵"; break;
      case "perplexity": dot = "🟤"; break;
      case "grok": dot = "⚫"; break;
      case "muse": dot = "🟠"; break;
      case "pickle": dot = "🟡"; break;
      default: dot = "⚪";
    }
    return dot;
  }
}
