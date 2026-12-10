package com.wjx871.population.faceauth;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import java.io.IOException;
import java.net.URISyntaxException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/** Durable journal for the explicitly selected Stage A MySQL IT; no database or process actions on open. */
final class FaceR08StageARecovery {
    static final String FILE = "face_d2_app_r08-stage-a.json";
    static final String FIXTURE_PREFIX = "yixun-r08-stagea-selftest-";
    static final String REQUIRED = "R08_STAGE_A_RECOVERY_REQUIRED";
    static final List<String> PHASES = List.of("01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12");
    private static final List<String> ALL_PHASES = List.of("PREFLIGHT", "FIXTURE", "NODES", "01", "02", "03", "04",
            "05", "06", "07", "08", "09", "10", "11", "12", "TEARDOWN", "CLEANUP", "DONE");
    private static final int MAX_BYTES = 8192;
    private static final String TARGET = IsolatedMySqlBusinessHarnessMain.R08_SCHEMA;
    private static final ObjectMapper JSON = JsonMapper.builder(JsonFactory.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION).disable(StreamReadFeature.INCLUDE_SOURCE_IN_LOCATION)
            .build()).enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS,
                    DeserializationFeature.FAIL_ON_MISSING_CREATOR_PROPERTIES, DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES,
                    DeserializationFeature.FAIL_ON_NUMBERS_FOR_ENUMS)
            .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS).build();
    private static final LinkOption NOFOLLOW = LinkOption.NOFOLLOW_LINKS;
    private final Path directory;
    private final Path marker;
    private final Path pending;
    private Snapshot saved;

    private FaceR08StageARecovery(Path directory) throws IOException {
        this.directory = directory;
        marker = directory.resolve(FILE);
        pending = directory.resolve(FILE + ".pending");
        saved = inspect(false);
    }

    static FaceR08StageARecovery open() throws IOException {
        require(windows(), "R08_STAGE_A_WINDOWS_REQUIRED");
        Path known = cleanAbsolute(powershell("[Environment]::GetFolderPath('LocalApplicationData')", null));
        Path env = cleanAbsolute(System.getenv("LOCALAPPDATA"));
        require(known.equals(env), "R08_STAGE_A_LOCALAPPDATA_MISMATCH");
        Path directory = known.resolve("yixun").resolve("r08-stage-a-recovery");
        requireOutsideRepo(directory);
        checkChain(known, List.of());
        createDirectory(directory.getParent());
        checkChain(directory.getParent(), List.of());
        createDirectory(directory);
        return new FaceR08StageARecovery(directory);
    }

    static FaceR08StageARecovery openFixture(Path directory) throws IOException {
        Path tmp = Path.of(System.getProperty("java.io.tmpdir")).toRealPath();
        require(directory.isAbsolute() && directory.normalize().equals(directory) && tmp.equals(directory.getParent())
                        && directory.getFileName().toString().matches(FIXTURE_PREFIX + "[A-Za-z0-9-]{1,40}"),
                "R08_STAGE_A_UNSAFE_FIXTURE_PATH");
        return new FaceR08StageARecovery(directory);
    }

    private static void createDirectory(Path directory) throws IOException {
        try {
            Files.createDirectory(directory);
        } catch (FileAlreadyExistsException existing) {
            // The chain is verified after creation and before accessing any child.
        }
    }

    State state() { return saved.state(); }

    void requireStartPermitted() {
        State previous = state();
        require(previous == null || previous.status() == Status.COMPLETED || previous.status() == Status.RECONCILED, REQUIRED);
    }

    void begin(String run, String roleCode, long keyBase) throws IOException {
        requireStartPermitted();
        persist(new State(1, TARGET, Status.RUNNING, run, roleCode, keyBase, ProcessHandle.current().pid(),
                Instant.now().toString(), "PREFLIGHT", List.of(), List.of(), null, null, false, false));
    }

    void phase(String phase) throws IOException {
        var old = running();
        int index = ALL_PHASES.indexOf(old.currentPhase());
        require(index + 1 < ALL_PHASES.size() && ALL_PHASES.get(index + 1).equals(phase)
                        && (!PHASES.contains(old.currentPhase()) || old.phasesCompleted().contains(old.currentPhase()))
                        && !List.of("CLEANUP", "DONE").contains(phase), "R08_STAGE_A_PHASE_ORDER");
        persist(change(old, Status.RUNNING, phase, old.phasesCompleted(), old.nodes(), null, null, false, false));
    }

    void pass(String phase) throws IOException {
        var old = running();
        var phases = new ArrayList<>(old.phasesCompleted());
        require(phases.size() < PHASES.size() && phase.equals(old.currentPhase()) && phase.equals(PHASES.get(phases.size())),
                "R08_STAGE_A_PHASE_ORDER");
        phases.add(phase);
        persist(change(old, Status.RUNNING, phase, phases, old.nodes(), null, null, false, false));
    }

    void node(Node node) throws IOException {
        var old = running();
        require("NODES".equals(old.currentPhase()), "R08_STAGE_A_PHASE_ORDER");
        var nodes = new ArrayList<>(old.nodes());
        for (int i = 0; i < nodes.size(); i++) {
            if (nodes.get(i).nodeId().equals(node.nodeId())) {
                require(nodes.get(i).pid() == node.pid() && nodes.get(i).port() == 0, "R08_STAGE_A_NODE_CHANGED");
                nodes.set(i, node);
                persist(change(old, Status.RUNNING, "NODES", old.phasesCompleted(), nodes, null, null, false, false));
                return;
            }
        }
        nodes.add(node);
        persist(change(old, Status.RUNNING, "NODES", old.phasesCompleted(), nodes, null, null, false, false));
    }

    void abnormal(Throwable failure) throws IOException {
        var old = state();
        if (old == null || old.status() != Status.RUNNING) return;
        String name = failure.getClass().getName();
        if (!className(name)) name = failure.getClass().getSimpleName();
        if (!className(name)) name = "Throwable";
        persist(change(old, Status.ABNORMAL_PENDING_RECONCILE, old.currentPhase(), old.phasesCompleted(), old.nodes(),
                old.currentPhase(), name, old.verifiedZeroTransactions(), old.verifiedZeroAppSessions()));
    }

    void complete(boolean nodesExitedVerified, long activeInnoDbTransactions, long appSessions, Cleanup cleanup)
            throws Exception {
        var old = running();
        require("TEARDOWN".equals(old.currentPhase()) && PHASES.equals(old.phasesCompleted()) && completeNodes(old)
                        && nodesExitedVerified && activeInnoDbTransactions == 0 && appSessions == 0,
                "R08_STAGE_A_COMPLETION_UNVERIFIED");
        persist(change(old, Status.RUNNING, "CLEANUP", old.phasesCompleted(), old.nodes(), null, null, true, true));
        cleanup.run();
        persist(change(old, Status.COMPLETED, "DONE", old.phasesCompleted(), old.nodes(), null, null, true, true));
    }

    void reconcile(boolean nodesExitedVerified, long activeInnoDbTransactions, long appSessions, boolean dbStateVerified)
            throws IOException {
        var old = state();
        require(old != null && old.status() == Status.ABNORMAL_PENDING_RECONCILE && nodesExitedVerified
                        && activeInnoDbTransactions == 0 && appSessions == 0 && dbStateVerified,
                "R08_STAGE_A_RECONCILIATION_UNVERIFIED");
        persist(change(old, Status.RECONCILED, old.currentPhase(), old.phasesCompleted(), old.nodes(), old.failurePhase(),
                old.failureClass(), true, true));
    }

    private State running() {
        require(state() != null && state().status() == Status.RUNNING, REQUIRED);
        return state();
    }

    private static State change(State old, Status status, String phase, List<String> phases, List<Node> nodes,
                                String failurePhase, String failureClass, boolean zeroTransactions, boolean zeroSessions) {
        return new State(old.schemaVersion(), old.targetSchema(), status, old.runId(), old.roleCode(), old.keyBase(),
                old.parentPid(), old.startedAtUtc(), phase, List.copyOf(phases), List.copyOf(nodes), failurePhase,
                failureClass, zeroTransactions, zeroSessions);
    }

    @FunctionalInterface
    interface Cleanup { void run() throws Exception; }

    enum Status { RUNNING, ABNORMAL_PENDING_RECONCILE, COMPLETED, RECONCILED }

    record Node(String nodeId, String instanceId, long pid, int port, String configDigest, String sharedConfigDigest) {}

    record State(int schemaVersion, String targetSchema, Status status, String runId, String roleCode, long keyBase,
                 long parentPid, String startedAtUtc, String currentPhase, List<String> phasesCompleted, List<Node> nodes,
                 String failurePhase, String failureClass, boolean verifiedZeroTransactions, boolean verifiedZeroAppSessions) {}

    private record Snapshot(State state, BasicFileAttributes attributes) {}

    private static boolean className(String value) { return matches(value, "[A-Za-z0-9_.$]{1,64}"); }

    private static boolean matches(String value, String pattern) { return value != null && value.matches(pattern); }

    private static boolean completeNodes(State value) {
        if (value.nodes().size() != 2) return false;
        var first = value.nodes().get(0);
        var second = value.nodes().get(1);
        return first.port() > 0 && second.port() > 0 && first.port() != second.port()
                && !first.instanceId().equals(second.instanceId()) && first.configDigest().equals(second.configDigest())
                && first.sharedConfigDigest().equals(second.sharedConfigDigest());
    }

    private static void validate(State value) {
        boolean valid = value != null && value.schemaVersion() == 1 && TARGET.equals(value.targetSchema())
                && value.status() != null && matches(value.runId(), "[a-f0-9]{32}")
                && ("R08_" + value.runId()).equals(value.roleCode()) && value.keyBase() >= 100_000_000L
                && value.keyBase() < 600_000_000L && value.keyBase() % 10 == 0 && value.parentPid() > 0
                && value.startedAtUtc() != null && ALL_PHASES.contains(Objects.toString(value.currentPhase(), ""))
                && value.phasesCompleted() != null && value.phasesCompleted().size() <= PHASES.size()
                && PHASES.subList(0, value.phasesCompleted().size()).equals(value.phasesCompleted())
                && value.nodes() != null && value.nodes().size() <= 2
                && value.verifiedZeroTransactions() == value.verifiedZeroAppSessions();
        require(valid, REQUIRED);
        try {
            Instant.parse(value.startedAtUtc());
        } catch (RuntimeException invalid) {
            throw new IllegalStateException(REQUIRED);
        }
        for (int i = 0; i < value.nodes().size(); i++) {
            var node = value.nodes().get(i);
            require(node != null && ("r08-" + value.runId() + (i == 0 ? "-A" : "-B")).equals(node.nodeId())
                    && node.pid() > 0 && node.pid() != value.parentPid() && (i == 0 || node.pid() != value.nodes().get(0).pid())
                    && (node.port() == 0 ? node.instanceId() == null && node.configDigest() == null && node.sharedConfigDigest() == null
                    : node.port() > 0 && node.port() <= 65535 && matches(node.instanceId(), "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
                    && matches(node.configDigest(), "[a-f0-9]{64}") && matches(node.sharedConfigDigest(), "[a-f0-9]{64}")), REQUIRED);
        }
        int phase = ALL_PHASES.indexOf(value.currentPhase());
        int passed = value.phasesCompleted().size();
        require(passed >= Math.min(12, Math.max(0, phase - 3)) && passed <= Math.max(0, phase - 2)
                        && (phase < ALL_PHASES.indexOf("01") || completeNodes(value)), REQUIRED);
        boolean failure = value.status() == Status.ABNORMAL_PENDING_RECONCILE || value.status() == Status.RECONCILED;
        require(failure ? value.currentPhase().equals(value.failurePhase()) && className(value.failureClass())
                : value.failurePhase() == null && value.failureClass() == null, REQUIRED);
        require((value.status() == Status.COMPLETED) == "DONE".equals(value.currentPhase())
                        && (value.status() != Status.COMPLETED || value.verifiedZeroTransactions() && completeNodes(value))
                        && (value.status() != Status.RECONCILED || value.verifiedZeroTransactions())
                        && (value.status() != Status.RUNNING || value.verifiedZeroTransactions() == "CLEANUP".equals(value.currentPhase())), REQUIRED);
    }

    private Snapshot inspect(boolean ownPending) throws IOException {
        requireOutsideRepo(directory);
        require(attributes(directory).isDirectory() && directory.toRealPath().equals(directory), "R08_STAGE_A_UNSAFE_PATH");
        var files = new ArrayList<Path>();
        boolean hasMarker = false;
        try (var entries = Files.newDirectoryStream(directory)) {
            for (Path entry : entries) {
                String name = entry.getFileName().toString();
                // A pending file from a crashed or competing writer blocks until manually accounted for.
                require(name.equals(FILE) || ownPending && name.equals(FILE + ".pending"), REQUIRED);
                if (name.equals(FILE)) hasMarker = true;
                files.add(entry);
            }
        }
        checkChain(directory, files);
        if (!hasMarker) return new Snapshot(null, null);
        var before = attributes(marker);
        require(before.size() > 0 && before.size() <= MAX_BYTES, REQUIRED);
        byte[] bytes;
        try (var file = Files.newInputStream(marker, NOFOLLOW)) {
            bytes = file.readNBytes(MAX_BYTES + 1);
        }
        require(bytes.length == before.size() && unchanged(before, attributes(marker)), REQUIRED);
        State value;
        try {
            value = JSON.readValue(bytes, State.class);
        } catch (IOException malformed) {
            throw new IllegalStateException(REQUIRED);
        }
        validate(value);
        return new Snapshot(value, before);
    }

    private void persist(State next) throws IOException {
        validate(next);
        require(same(saved, inspect(false)), REQUIRED);
        byte[] payload = (JSON.writeValueAsString(next) + "\n").getBytes(StandardCharsets.UTF_8);
        BasicFileAttributes written;
        try (var out = FileChannel.open(pending, StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW, NOFOLLOW)) {
            var bytes = ByteBuffer.wrap(payload);
            while (bytes.hasRemaining()) out.write(bytes);
            out.force(true);
            written = attributes(pending);
        } catch (FileAlreadyExistsException competing) {
            throw new IllegalStateException(REQUIRED);
        }
        require(same(saved, inspect(true)) && unchanged(written, attributes(pending)), REQUIRED);
        Files.move(pending, marker, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        var installed = inspect(false);
        require(next.equals(installed.state()), REQUIRED);
        saved = installed;
    }

    private static BasicFileAttributes attributes(Path path) throws IOException {
        return Files.readAttributes(path, BasicFileAttributes.class, NOFOLLOW);
    }

    private static boolean unchanged(BasicFileAttributes a, BasicFileAttributes b) {
        if (a == null || b == null) return a == b;
        return Objects.equals(a.fileKey(), b.fileKey()) && a.size() == b.size()
                && a.lastModifiedTime().equals(b.lastModifiedTime()) && a.creationTime().equals(b.creationTime());
    }

    private static boolean same(Snapshot a, Snapshot b) {
        return Objects.equals(a.state(), b.state()) && unchanged(a.attributes(), b.attributes());
    }

    private static Path cleanAbsolute(String value) {
        require(value != null && value.matches("[A-Za-z]:[\\\\/][^:*?\"<>|\\p{Cntrl}]+"), "R08_STAGE_A_UNSAFE_PATH");
        for (String item : value.substring(3).split("[\\\\/]", -1)) {
            require(!item.isEmpty() && !item.endsWith(" ") && !item.endsWith("."), "R08_STAGE_A_UNSAFE_PATH");
        }
        return Path.of(value);
    }

    private static void requireOutsideRepo(Path directory) throws IOException {
        Path repo = Path.of("").toAbsolutePath();
        require(directory.isAbsolute() && !directory.startsWith(repo) && !directory.startsWith(repo.toRealPath()),
                "R08_STAGE_A_UNSAFE_PATH");
        // Tie the path check to the source checkout even if the verifier was launched from a subdirectory.
        try {
            var source = Path.of(FaceR08StageARecovery.class.getProtectionDomain().getCodeSource().getLocation().toURI());
            for (Path parent = source.toRealPath(); parent != null; parent = parent.getParent()) {
                if (Files.exists(parent.resolve(".git"), NOFOLLOW)) {
                    require(!directory.startsWith(parent), "R08_STAGE_A_UNSAFE_PATH");
                    return;
                }
            }
        } catch (URISyntaxException invalidSource) {
            throw new IllegalStateException("R08_STAGE_A_UNSAFE_PATH");
        }
    }

    private static void checkChain(Path directory, List<Path> files) throws IOException {
        var paths = new ArrayList<>(files);
        for (Path path = directory; path != null; path = path.getParent()) {
            require(attributes(path).isDirectory() && path.toRealPath().equals(path), "R08_STAGE_A_UNSAFE_PATH");
            paths.add(path);
        }
        for (Path path : files) {
            require(attributes(path).isRegularFile() && path.toRealPath().equals(path), "R08_STAGE_A_UNSAFE_PATH");
            if (!windows()) require(Integer.valueOf(1).equals(Files.getAttribute(path, "unix:nlink", NOFOLLOW)), REQUIRED);
        }
        if (windows()) {
            String result = powershell("""
                    foreach ($r08Path in (ConvertFrom-Json -InputObject $env:R08_STAGE_A_PATHS)) {
                      if ([IO.File]::GetAttributes($r08Path) -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
                      $r08Item = Get-Item -LiteralPath $r08Path -Force
                      if ($r08Item.LinkType) { exit 2 }
                    }
                    'OK'
                    """, JSON.writeValueAsString(paths.stream().map(Path::toString).toList()));
            require(result.equals("OK"), "R08_STAGE_A_UNSAFE_PATH");
        }
    }

    static boolean windows() { return System.getProperty("os.name").toLowerCase(Locale.ROOT).startsWith("windows"); }

    static String powershell(String script, String paths) throws IOException {
        var command = Base64.getEncoder().encodeToString(("$ErrorActionPreference='Stop';"
                + "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" + script).getBytes(StandardCharsets.UTF_16LE));
        var builder = new ProcessBuilder("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
                "-NoProfile", "-NonInteractive", "-EncodedCommand", command)
                .redirectError(ProcessBuilder.Redirect.DISCARD);
        if (paths != null) builder.environment().put("R08_STAGE_A_PATHS", paths);
        var process = builder.start();
        try {
            require(process.waitFor(10, TimeUnit.SECONDS) && process.exitValue() == 0, "R08_STAGE_A_WINDOWS_CHECK_FAILED");
            try (var output = process.getInputStream()) {
                var data = output.readNBytes(4097);
                require(data.length <= 4096, "R08_STAGE_A_WINDOWS_CHECK_FAILED");
                return new String(data, StandardCharsets.UTF_8).strip();
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("R08_STAGE_A_WINDOWS_CHECK_FAILED");
        } finally {
            if (process.isAlive()) process.destroyForcibly();
        }
    }

    private static void require(boolean accepted, String code) {
        if (!accepted) throw new IllegalStateException(code);
    }
}
