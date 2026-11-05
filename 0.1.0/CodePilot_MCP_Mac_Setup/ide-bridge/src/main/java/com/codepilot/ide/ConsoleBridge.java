package com.codepilot.ide;

import com.intellij.execution.ExecutionManager;
import com.intellij.execution.impl.ConsoleViewImpl;
import com.intellij.execution.process.ProcessHandler;
import com.intellij.execution.ui.ExecutionConsole;
import com.intellij.execution.ui.RunContentDescriptor;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.startup.StartupActivity;
import com.intellij.openapi.util.Disposer;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermission;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.WeakHashMap;

/** A loopback-only bridge for already open Run/Debug console tabs. */
public final class ConsoleBridge implements StartupActivity.DumbAware, Disposable {
  private final Map<RunContentDescriptor, String> ids = new WeakHashMap<>();
  private Project project;
  private HttpServer server;
  private Path descriptorFile;
  private String token;

  @Override public void runActivity(Project project) {
    if (project.getBasePath() == null) return;
    new ConsoleBridge().start(project);
  }

  private void start(Project project) {
    this.project = project;
    try {
      byte[] random = new byte[32];
      new SecureRandom().nextBytes(random);
      token = Base64.getUrlEncoder().withoutPadding().encodeToString(random);
      server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
      server.createContext("/sessions", this::sessions);
      server.createContext("/console", this::console);
      server.start();
      Path dir = Path.of(System.getProperty("user.home"), ".codepilot-mcp", "ide-bridge");
      Files.createDirectories(dir);
      descriptorFile = dir.resolve(UUID.randomUUID() + ".json");
      String json = "{\"project_root\":" + quote(project.getBasePath()) + ",\"port\":" + server.getAddress().getPort() + ",\"token\":" + quote(token) + ",\"ide_build\":\"261\"}";
      Files.writeString(descriptorFile, json, StandardCharsets.UTF_8);
      Files.setPosixFilePermissions(descriptorFile, EnumSet.of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE));
      Disposer.register(project, this);
    } catch (Exception error) { dispose(); }
  }

  private boolean authorized(HttpExchange exchange) throws IOException {
    if (!exchange.getRemoteAddress().getAddress().isLoopbackAddress() || !(("Bearer " + token).equals(exchange.getRequestHeaders().getFirst("Authorization")))) {
      respond(exchange, 403, "{\"error\":\"forbidden\"}"); return false;
    }
    return true;
  }

  private List<RunContentDescriptor> descriptors() {
    return ExecutionManager.getInstance(project).getContentManager().getAllDescriptors();
  }

  private String id(RunContentDescriptor descriptor) { return ids.computeIfAbsent(descriptor, ignored -> UUID.randomUUID().toString()); }

  private void sessions(HttpExchange exchange) throws IOException {
    if (!authorized(exchange)) return;
    if (!exchange.getRequestMethod().equals("GET")) { respond(exchange, 405, "{}"); return; }
    StringBuilder body = new StringBuilder("{\"sessions\":[");
    List<RunContentDescriptor> all = descriptors();
    for (int i = 0; i < all.size(); i++) {
      RunContentDescriptor d = all.get(i);
      ProcessHandler h = d.getProcessHandler();
      ExecutionConsole console = d.getExecutionConsole();
      if (i > 0) body.append(',');
      body.append("{\"session_id\":").append(quote(id(d)))
        .append(",\"configuration_name\":").append(quote(d.getRunConfigurationName() == null ? d.getDisplayName() : d.getRunConfigurationName()))
        .append(",\"session_type\":").append(quote("Debug".equalsIgnoreCase(d.getContentToolWindowId()) ? "Debug" : "Run"))
        .append(",\"status\":").append(quote(h == null ? "unknown" : h.isProcessTerminated() ? "exited" : "running"))
        .append(",\"exit_code\":").append(h == null || h.getExitCode() == null ? "null" : h.getExitCode())
        .append(",\"console_available\":").append(console instanceof ConsoleViewImpl)
        .append(",\"console_chars\":").append(console instanceof ConsoleViewImpl cv ? cv.getContentSize() : 0)
        .append(",\"started_at\":null,\"ended_at\":null}");
    }
    body.append("],\"history_limit\":\"Only tabs still present in the IDE are enumerable; start/end timestamps are unavailable for older tabs.\"}");
    respond(exchange, 200, body.toString());
  }

  private void console(HttpExchange exchange) throws IOException {
    if (!authorized(exchange)) return;
    if (!exchange.getRequestMethod().equals("GET")) { respond(exchange, 405, "{}"); return; }
    Map<String, String> q = query(exchange.getRequestURI().getRawQuery());
    RunContentDescriptor descriptor = descriptors().stream().filter(d -> id(d).equals(q.get("session_id"))).findFirst().orElse(null);
    if (descriptor == null) { respond(exchange, 404, "{\"error\":\"session_not_found\"}"); return; }
    if (!(descriptor.getExecutionConsole() instanceof ConsoleViewImpl console)) { respond(exchange, 409, "{\"error\":\"console_type_unsupported\"}"); return; }
    int cursor;
    try { cursor = Math.max(0, Integer.parseInt(q.getOrDefault("cursor", "0"))); }
    catch (NumberFormatException e) { respond(exchange, 400, "{\"error\":\"invalid_cursor\"}"); return; }
    final String[] text = new String[1];
    ApplicationManager.getApplication().invokeAndWait(() -> text[0] = console.getText());
    String all = text[0] == null ? "" : text[0];
    if (cursor > all.length()) { respond(exchange, 416, "{\"error\":\"cursor_out_of_range\"}"); return; }
    int end = Math.min(all.length(), cursor + 64_000);
    String body = "{\"session_id\":" + quote(id(descriptor)) + ",\"text\":" + quote(all.substring(cursor, end)) + ",\"next_cursor\":" + end + ",\"more\":" + (end < all.length()) + "}";
    respond(exchange, 200, body);
  }

  private static Map<String, String> query(String raw) {
    Map<String, String> result = new HashMap<>();
    if (raw != null) for (String part : raw.split("&")) {
      String[] pair = part.split("=", 2);
      result.put(URLDecoder.decode(pair[0], StandardCharsets.UTF_8), pair.length == 2 ? URLDecoder.decode(pair[1], StandardCharsets.UTF_8) : "");
    }
    return result;
  }

  private static String quote(String value) {
    if (value == null) return "null";
    StringBuilder out = new StringBuilder("\"");
    for (char c : value.toCharArray()) {
      if (c == '\\' || c == '"') out.append('\\').append(c);
      else if (c == '\n') out.append("\\n");
      else if (c == '\r') out.append("\\r");
      else if (c == '\t') out.append("\\t");
      else if (c < 0x20) out.append(String.format("\\u%04x", (int)c));
      else out.append(c);
    }
    return out.append('"').toString();
  }

  private static void respond(HttpExchange exchange, int status, String body) throws IOException {
    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
    exchange.getResponseHeaders().set("Cache-Control", "no-store");
    exchange.sendResponseHeaders(status, bytes.length);
    try (var stream = exchange.getResponseBody()) { stream.write(bytes); }
  }

  @Override public void dispose() {
    if (server != null) server.stop(0);
    if (descriptorFile != null) try { Files.deleteIfExists(descriptorFile); } catch (IOException ignored) { }
  }
}
