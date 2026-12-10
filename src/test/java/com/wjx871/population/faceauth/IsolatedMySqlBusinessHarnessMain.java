package com.wjx871.population.faceauth;

import static com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.LOOPBACK;
import static com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.PROOF_VALUE;
import static com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.randomSecret;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.management.HotSpotDiagnosticMXBean;
import com.wjx871.population.PopulationMinitermApplication;
import com.wjx871.population.cache.OptionalRedisService;
import com.wjx871.population.faceauth.IsolatedBusinessHarnessMain.HarnessInstance;
import com.wjx871.population.faceauth.crypto.FaceTemplateCryptoService;
import com.wjx871.population.faceauth.inference.FaceInferenceClient;
import com.wjx871.population.faceauth.inference.FaceInferenceResult;
import com.wjx871.population.faceauth.inference.HttpFaceInferenceClient;
import com.wjx871.population.faceauth.ratelimit.FaceRateLimitService;
import com.wjx871.population.s2.trace.S2TraceContext;
import com.wjx871.population.security.DurableRevocationStore;
import com.wjx871.population.security.RevocationProperties;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.management.ManagementFactory;
import java.net.InetAddress;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.embedded.tomcat.TomcatWebServer;
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext;
import org.springframework.core.env.Environment;
import org.springframework.core.env.MapPropertySource;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.web.context.support.StandardServletEnvironment;

/** Test-only normal Java runtime on an explicitly provisioned, isolated MySQL 8.4 schema. */
public final class IsolatedMySqlBusinessHarnessMain {
    static final String PROFILE = "ISOLATED_MYSQL";
    static final String REVOCATION_MODE = "DURABLE_DB_REQUIRED";
    static final String R08_SCHEMA = "face_d2_app_r08";
    static final String R08_MYSQL_OPT_IN = "face.r08.mysql84.required";
    private static final int BOOTSTRAP_BYTES = 8 * 1024;
    private static final int READ_TIMEOUT_MS = 5000;
    private static final int CONNECT_TIMEOUT_MS = 1500;
    private static final String HEAP_DUMP_OPTION = "HeapDumpOnOutOfMemoryError";
    private static final Duration PROBE_DEADLINE = Duration.ofSeconds(2);
    private static final Pattern ORIGIN = Pattern.compile("http://127\\.0\\.0\\.1:([1-9][0-9]{0,4})");
    private static final Pattern IDENTIFIER = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");
    private static final Pattern NODE_ID = Pattern.compile("[A-Za-z0-9._-]{1,64}");
    private static final Pattern JSON_MEDIA_TYPE = Pattern.compile(
            "application/json(?:[ \\t]*;[ \\t]*charset[ \\t]*=[ \\t]*(?:utf-8|\"utf-8\"))?",
            Pattern.CASE_INSENSITIVE);
    private static final Set<String> REQUIRED = Set.of("dbUrl", "dbUsername", "dbPassword", "expectedSchema",
            "expectedServerUuid", "expectedDatadir", "inferenceBaseUrl", "inferenceToken", "modelBundleVersion",
            "preprocessVersion", "policyVersion", "proofKey");
    private static final Set<String> OPTIONAL = Set.of("businessPort", "hikariMaxPoolSize", "consentVersion",
            "templateKeyVersion", "templateMasterKey", "templatePreviousKeys", "rateLimitKey", "jwtSecret", "nodeId",
            "faceAuthEnabled");
    private static final Set<String> R08_EXPLICIT_FIELDS = Set.of("nodeId", "consentVersion", "templateKeyVersion",
            "templateMasterKey", "templatePreviousKeys", "rateLimitKey", "jwtSecret");
    private static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(4)
                    .maxStringLength(BOOTSTRAP_BYTES).build())
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .disable(StreamReadFeature.INCLUDE_SOURCE_IN_LOCATION).build())
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);

    private IsolatedMySqlBusinessHarnessMain() {}

    public static void main(String[] args) {
        if (args.length != 0 || !IsolatedBusinessHarnessMain.noRetry()) {
            System.err.println("P2_D2_HARNESS_REQUIRES_NO_ARGUMENTS_AND_NO_CONNECT_RETRY");
            System.exit(2);
        }
        String stage = "CONFIG";
        try (var input = new BufferedInputStream(System.in)) {
            Config config = readConfig(input);
            boolean r08OptIn = Boolean.getBoolean(R08_MYSQL_OPT_IN);
            if (r08OptIn || R08_SCHEMA.equals(config.db().expectedSchema())) {
                requireR08Database(r08OptIn, config.db());
            }
            configureNodeId(config.nodeId());
            stage = "DATABASE_PREFLIGHT";
            FaceP1MySql84TestDb.verifyD2(config.db());
            stage = "INFERENCE_PREFLIGHT";
            if (config.faceAuthEnabled()) probeInference(config);
            stage = "BUSINESS_STARTUP";
            var timings = new InferenceTimings();
            String digest = configDigest(config);
            try (var instance = new HarnessInstance(Base64.getUrlDecoder().decode(config.proofKey()), digest, timings);
                    var r07 = R07aBusinessHarnessControl.fromEnvironment()) {
                var base = settings(config);
                var app = application(r07 == null ? base : r07.settings(base), instance, timings);
                try (var context = (ServletWebServerApplicationContext) app.run()) {
                    int actualPort = verifyRuntime(context, config, timings);
                    if (r07 != null) r07.verifyServletConfig(context);
                    instance.ready(actualPort);
                    var fields = new LinkedHashMap<String, Object>();
                    fields.put("status", "READY");
                    fields.put("port", actualPort);
                    fields.put("profile", PROFILE);
                    fields.put("instanceId", instance.instanceId);
                    fields.put("pid", instance.pid);
                    fields.put("configDigest", digest);
                    fields.put("dbPort", config.db().port());
                    fields.put("inferencePort", config.inferenceOrigin().getPort());
                    fields.put("revocationMode", REVOCATION_MODE);
                    fields.put("hikariMaxPoolSize", config.hikariMaxPoolSize());
                    fields.put("modelBundleVersion", config.modelBundleVersion());
                    fields.put("preprocessVersion", config.preprocessVersion());
                    fields.put("policyVersion", config.policyVersion());
                    fields.put("faceAuthEnabled", config.faceAuthEnabled());
                    fields.put("jvmHeapDumpDisabled", jvmHeapDumpDisabled());
                    if (config.nodeId() != null) {
                        fields.put("nodeId", config.nodeId());
                        fields.put("sharedConfigDigest", sharedConfigDigest(context.getEnvironment()));
                    }
                    System.out.println(JSON.writeValueAsString(fields));
                    System.out.flush();
                    stage = "STDIN";
                    if (r07 != null || config.nodeId() != null) {
                        var reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8));
                        var pool = config.nodeId() == null ? null : context.getBean("primaryDataSource", HikariDataSource.class);
                        if (r07 != null) r07.serveReadOnly(reader, System.out, pool);
                        else R07aBusinessHarnessControl.servePoolOnly(reader, System.out, pool);
                    } else {
                        while (input.read() != -1) {
                            // The operator holds the pipe open. EOF closes Spring/Tomcat/Hikari.
                        }
                    }
                }
            }
        } catch (Exception failure) {
            // A phase code carries no config, exception, SQL, request or provider details.
            System.err.println("P2_D2_HARNESS_" + stage + "_FAILED");
            System.exit(1);
        }
    }

    record Config(FaceP1MySql84TestDb.D2Settings db, URI inferenceOrigin, String inferenceToken,
                  String modelBundleVersion, String preprocessVersion, String policyVersion, String proofKey,
                  int businessPort, int hikariMaxPoolSize, String consentVersion, String templateKeyVersion,
                  String templateMasterKey, String templatePreviousKeys, String rateLimitKey, String jwtSecret,
                  String nodeId, boolean faceAuthEnabled) {
        @Override public String toString() { return "D2 Harness configuration"; }
    }

    static Config readConfig(InputStream input) throws IOException {
        byte[] line = new byte[BOOTSTRAP_BYTES];
        JsonNode fields;
        try {
            // One bounded UTF-8 JSON line; preserve the still-open pipe after the delimiter.
            int length = 0;
            for (int next; (next = input.read()) != '\n'; ) {
                if (next < 0 || length == line.length) throw invalid();
                line[length++] = (byte) next;
            }
            fields = JSON.readTree(StandardCharsets.UTF_8.newDecoder()
                    .decode(ByteBuffer.wrap(line, 0, length)).toString());
        } catch (IOException | IllegalArgumentException malformed) {
            throw invalid();
        } finally {
            Arrays.fill(line, (byte) 0);
        }
        if (fields == null || !fields.isObject()) throw invalid();
        var names = new HashSet<String>();
        fields.fieldNames().forEachRemaining(names::add);
        if (!names.containsAll(REQUIRED)) throw invalid();
        names.removeAll(REQUIRED);
        if (!OPTIONAL.containsAll(names)) throw invalid();

        var db = new FaceP1MySql84TestDb.D2Settings(requiredText(fields, "dbUrl"), requiredText(fields, "dbUsername"),
                requiredText(fields, "dbPassword"), requiredText(fields, "expectedSchema"),
                requiredText(fields, "expectedServerUuid"), requiredText(fields, "expectedDatadir"));
        if (R08_SCHEMA.equals(db.expectedSchema()) && !names.containsAll(R08_EXPLICIT_FIELDS)) throw invalid();
        String nodeId = fields.has("nodeId") ? requiredText(fields, "nodeId") : null;
        if (nodeId != null && !NODE_ID.matcher(nodeId).matches()) throw invalid();
        JsonNode enabled = fields.get("faceAuthEnabled");
        if (enabled != null && !enabled.isBoolean()) throw invalid();
        int dbPort;
        try {
            dbPort = db.port();
        } catch (IllegalStateException unsafeDatabase) {
            throw invalid();
        }
        URI origin = inferenceOrigin(requiredText(fields, "inferenceBaseUrl"));
        int businessPort = integer(fields, "businessPort", 0, 0, 65_535);
        if (origin.getPort() == dbPort || businessPort == dbPort || businessPort == origin.getPort()) throw invalid();
        String token = requiredText(fields, "inferenceToken");
        String proof = requiredText(fields, "proofKey");
        if (!token.matches("[!-~]{1,512}") || token.contains("${") || !PROOF_VALUE.matcher(proof).matches()) {
            throw invalid();
        }
        String model = requiredText(fields, "modelBundleVersion");
        String preprocess = requiredText(fields, "preprocessVersion");
        String policy = requiredText(fields, "policyVersion");
        if (!IsolatedBusinessHarnessMain.MODEL.equals(model) || !IsolatedBusinessHarnessMain.PREPROCESS.equals(preprocess)
                || !IsolatedBusinessHarnessMain.POLICY.equals(policy)) throw invalid();

        String keyVersion = identifier(fields, "templateKeyVersion", "p2-d2-ephemeral");
        String masterKey = fields.has("templateMasterKey") ? key(requiredText(fields, "templateMasterKey"), true)
                : randomSecret(32, false);
        String rateKey = fields.has("rateLimitKey") ? key(requiredText(fields, "rateLimitKey"), false)
                : randomSecret(32, false);
        String jwt = fields.has("jwtSecret") ? requiredText(fields, "jwtSecret") : randomSecret(48, false);
        if (!jwt.matches("[!-~]{32,256}") || jwt.contains("${")
                || "local-development-jwt-secret-change-before-production-2026".equals(jwt)) throw invalid();
        return new Config(db, origin, token, model, preprocess, policy, proof, businessPort,
                integer(fields, "hikariMaxPoolSize", 10, 6, 32),
                identifier(fields, "consentVersion", "face-consent-v0.2"), keyVersion, masterKey,
                previousKeys(fields, keyVersion), rateKey, jwt, nodeId, enabled == null || enabled.booleanValue());
    }

    static FaceP1MySql84TestDb.D2Settings requireR08Database(boolean required, FaceP1MySql84TestDb.D2Settings db) {
        if (!required) throw new IllegalStateException("R08 MySQL requires -D" + R08_MYSQL_OPT_IN + "=true");
        if (db == null || !R08_SCHEMA.equals(db.expectedSchema())) {
            throw new IllegalStateException("R08 MySQL requires its dedicated face_d2_app_r08 schema");
        }
        db.port(); // Pure D2 coordinate validation; do not open a connection here.
        return db;
    }

    /** Verify both parsed bootstraps before starting either R08 child. */
    static void verifyR08Pair(Config a, Config b) {
        if (a == null || b == null || !R08_SCHEMA.equals(a.db().expectedSchema())
                || !a.db().equals(b.db()) || !a.inferenceOrigin().equals(b.inferenceOrigin())
                || !a.inferenceToken().equals(b.inferenceToken())
                || !a.modelBundleVersion().equals(b.modelBundleVersion())
                || !a.preprocessVersion().equals(b.preprocessVersion())
                || !a.policyVersion().equals(b.policyVersion()) || !a.consentVersion().equals(b.consentVersion())
                || !a.templateKeyVersion().equals(b.templateKeyVersion()) || !a.templateMasterKey().equals(b.templateMasterKey())
                || !a.templatePreviousKeys().equals(b.templatePreviousKeys()) || !a.rateLimitKey().equals(b.rateLimitKey())
                || !a.jwtSecret().equals(b.jwtSecret()) || a.hikariMaxPoolSize() != b.hikariMaxPoolSize()
                || a.faceAuthEnabled() != b.faceAuthEnabled()
                || a.nodeId() == null || b.nodeId() == null
                || a.nodeId().equals(b.nodeId()) || a.proofKey().equals(b.proofKey())
                || (a.businessPort() != 0 && a.businessPort() == b.businessPort())) {
            throw new IllegalStateException("R08 MySQL node bootstraps disagree or share a node identity");
        }
    }

    static void configureNodeId(String nodeId) {
        if (nodeId == null) return;
        String property = System.getProperty("s2.instanceId");
        String environment = System.getenv("INSTANCE_ID");
        if (!NODE_ID.matcher(nodeId).matches() || (property != null && !property.equals(nodeId))
                || (environment != null && !environment.equals(nodeId))) {
            throw new IllegalStateException("Harness nodeId conflicts with JVM or environment identity");
        }
        // S2TraceContext captures the property once when its class first initializes.
        System.setProperty("s2.instanceId", nodeId);
    }

    static void verifyNodeId(String nodeId, Environment environment) {
        if (nodeId != null && (!nodeId.equals(S2TraceContext.instanceId())
                || !nodeId.equals(environment.getProperty("population.instance-id")))) {
            throw new IllegalStateException("Harness runtime nodeId differs from trace or Spring identity");
        }
    }

    private static String requiredText(JsonNode object, String key) {
        JsonNode value = object.get(key);
        if (value == null || !value.isTextual() || value.textValue().isEmpty()) throw invalid();
        return value.textValue();
    }

    private static int integer(JsonNode object, String key, int fallback, int min, int max) {
        JsonNode value = object.get(key);
        if (value == null) return fallback;
        if (!value.isIntegralNumber() || !value.canConvertToInt() || value.intValue() < min || value.intValue() > max) {
            throw invalid();
        }
        return value.intValue();
    }

    private static String identifier(JsonNode object, String name, String fallback) {
        String value = object.has(name) ? requiredText(object, name) : fallback;
        if (!IDENTIFIER.matcher(value).matches()) throw invalid();
        return value;
    }

    private static String key(String value, boolean hexAllowed) {
        byte[] raw;
        if (hexAllowed && value.matches("[A-Fa-f0-9]{64}")) {
            raw = HexFormat.of().parseHex(value);
        } else if (value.matches("[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=?")) {
            raw = Base64.getDecoder().decode(value);
        } else {
            throw invalid();
        }
        try {
            // Require full-size key material and rule out an all-zero placeholder.
            int bits = 0;
            for (byte item : raw) bits |= item;
            if (raw.length != 32 || bits == 0) throw invalid();
            return value;
        } finally {
            Arrays.fill(raw, (byte) 0);
        }
    }

    private static String previousKeys(JsonNode object, String activeVersion) {
        JsonNode node = object.get("templatePreviousKeys");
        if (node == null) return "";
        if (!node.isTextual() || node.textValue().length() > 1024) throw invalid();
        String value = node.textValue();
        if (value.isEmpty()) return value;
        var versions = new HashSet<>(Set.of(activeVersion));
        for (String entry : value.split(",", -1)) {
            int separator = entry.indexOf('=');
            if (separator < 1) throw invalid();
            String version = entry.substring(0, separator);
            if (!IDENTIFIER.matcher(version).matches() || !versions.add(version)) throw invalid();
            key(entry.substring(separator + 1), true);
        }
        return value;
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("D2_BOOTSTRAP_REJECTED");
    }

    private static URI inferenceOrigin(String source) {
        var target = ORIGIN.matcher(source);
        if (!target.matches() || Integer.parseInt(target.group(1)) > 65_535) throw invalid();
        return URI.create(source);
    }

    static String configDigest(Config config) {
        var db = config.db();
        String material = String.join("\n", "profile=" + PROFILE, "dbHost=" + LOOPBACK, "dbPort=" + db.port(),
                "dbSchema=" + db.expectedSchema(), "dbServerUuid=" + db.expectedServerUuid().toLowerCase(Locale.ROOT),
                "dbDatadirSha256=" + sha256(db.expectedDatadir()), "revocationMode=" + REVOCATION_MODE,
                "inferenceOrigin=" + config.inferenceOrigin(), "modelBundleVersion=" + config.modelBundleVersion(),
                "preprocessVersion=" + config.preprocessVersion(), "policyVersion=" + config.policyVersion(),
                "readTimeoutMs=" + READ_TIMEOUT_MS);
        return sha256(config.faceAuthEnabled() ? material : material + "\nfaceAuthEnabled=false");
    }

    /** Fingerprint the resolved settings, never the caller's copy of the bootstrap. */
    static String sharedConfigDigest(Environment environment) {
        var values = new ArrayList<String>();
        values.add("R08-SHARED-CONFIG-V1");
        for (String name : List.of("face.auth.enabled", "face.auth.consent-version", "face.auth.template-key.version",
                "face.auth.inference.base-url", "face.auth.inference.connect-timeout-ms",
                "face.auth.inference.read-timeout-ms", "spring.datasource.hikari.maximum-pool-size",
                "population.redis.enabled", "population.datasource.replica.enabled",
                "face.auth.model-bundle-version", "face.auth.preprocess-version", "face.auth.policy-version",
                "security.jwt.revocation.mode", "security.jwt.revocation.production",
                "security.jwt.revocation.allow-zero-cutoff-for-test")) {
            String value = sharedSetting(environment, name);
            values.add(name + "=" + value.length() + ":" + value);
        }
        for (String name : List.of("security.jwt.secret", "face.auth.template-key.material",
                "face.auth.template-key.previous", "face.auth.rate-limit.key", "face.auth.inference.token")) {
            values.add(name + ".sha256=" + sha256(sharedSetting(environment, name)));
        }
        return sha256(String.join("\n", values));
    }

    private static String sharedSetting(Environment environment, String name) {
        String value = environment.getProperty(name);
        if (value == null || (value.isBlank() && !(value.isEmpty() && name.equals("face.auth.template-key.previous")))) {
            throw new IllegalStateException("R08 effective setting is missing: " + name);
        }
        return value;
    }

    private static String sha256(String source) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(source.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 unavailable");
        }
    }

    static Map<String, Object> settings(Config config) {
        var pinned = Map.<String, Object>ofEntries(
                Map.entry("spring.config.location", "classpath:/application.properties"),
                Map.entry("spring.main.banner-mode", "off"),
                Map.entry("spring.main.allow-bean-definition-overriding", "false"),
                Map.entry("logging.config", "classpath:org/springframework/boot/logging/log4j2/log4j2.xml"),
                Map.entry("logging.level.root", "OFF"),
                Map.entry("logging.level.com.wjx871.population.faceauth", "OFF"),
                Map.entry("logging.level.org.springframework.web.client.RestTemplate", "OFF"),
                Map.entry("server.address", LOOPBACK),
                Map.entry("server.port", Integer.toString(config.businessPort())),
                Map.entry("spring.datasource.url", config.db().url()),
                Map.entry("spring.datasource.driver-class-name", "com.mysql.cj.jdbc.Driver"),
                Map.entry("spring.datasource.username", config.db().username()),
                Map.entry("spring.datasource.password", config.db().password()),
                Map.entry("spring.datasource.hikari.maximum-pool-size", Integer.toString(config.hikariMaxPoolSize())),
                Map.entry("spring.datasource.hikari.minimum-idle", "0"),
                Map.entry("spring.datasource.hikari.connection-timeout", "5000"),
                Map.entry("spring.datasource.hikari.data-source-properties[connectTimeout]", "4000"),
                Map.entry("spring.datasource.hikari.data-source-properties[socketTimeout]", "5000"),
                Map.entry("spring.sql.init.mode", "never"),
                Map.entry("population.datasource.replica.enabled", "false"),
                Map.entry("population.redis.enabled", "false"),
                Map.entry("population.rabbitmq.enabled", "false"),
                Map.entry("population.ai.precheck.enabled", "false"),
                Map.entry("population.ai.precheck.rabbit-enabled", "false"),
                Map.entry("population.ai.precheck.resolution-cleanup-enabled", "false"),
                Map.entry("population.s2.remote.enabled", "false"),
                Map.entry("population.scheduling.enabled", "false"),
                Map.entry("policy.python.enabled", "false"),
                Map.entry("policy.rag.enabled", "false"),
                Map.entry("policy.ai.enabled", "false"),
                Map.entry("face.auth.mock-shell.enabled", "false"),
                Map.entry("security.jwt.secret", config.jwtSecret()),
                Map.entry("security.jwt.revocation.mode", REVOCATION_MODE),
                Map.entry("security.jwt.revocation.production", "false"),
                Map.entry("security.jwt.revocation.allow-zero-cutoff-for-test", "false"),
                Map.entry("face.auth.enabled", Boolean.toString(config.faceAuthEnabled())),
                Map.entry("face.auth.service-available", "true"),
                Map.entry("face.auth.consent-version", config.consentVersion()),
                Map.entry("face.auth.template-key.version", config.templateKeyVersion()),
                Map.entry("face.auth.template-key.material", config.templateMasterKey()),
                Map.entry("face.auth.template-key.previous", config.templatePreviousKeys()),
                Map.entry("face.auth.rate-limit.key", config.rateLimitKey()),
                Map.entry("face.auth.model-bundle-version", config.modelBundleVersion()),
                Map.entry("face.auth.preprocess-version", config.preprocessVersion()),
                Map.entry("face.auth.policy-version", config.policyVersion()),
                Map.entry("face.auth.inference.base-url", config.inferenceOrigin().toString()),
                Map.entry("face.auth.inference.token", config.inferenceToken()),
                Map.entry("face.auth.inference.connect-timeout-ms", Integer.toString(CONNECT_TIMEOUT_MS)),
                Map.entry("face.auth.inference.read-timeout-ms", Integer.toString(READ_TIMEOUT_MS)));
        if (config.nodeId() == null) return pinned;
        var withNodeId = new LinkedHashMap<>(pinned);
        withNodeId.put("population.instance-id", config.nodeId());
        return Map.copyOf(withNodeId);
    }

    private static SpringApplication application(Map<String, Object> pinned, HarnessInstance instance,
            InferenceTimings timings) {
        var environment = new StandardServletEnvironment();
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().remove(StandardEnvironment.SYSTEM_PROPERTIES_PROPERTY_SOURCE_NAME);
        environment.getPropertySources().addFirst(new MapPropertySource("p2-d2-isolated-mysql", pinned));
        var app = new SpringApplication(PopulationMinitermApplication.class);
        app.setEnvironment(environment);
        app.setAddCommandLineProperties(false);
        app.addInitializers(ctx -> {
            IsolatedBusinessHarnessMain.verifyEnvironment(ctx.getEnvironment(), pinned);
            var beanFactory = ctx.getBeanFactory();
            beanFactory.registerSingleton("p2D2HarnessReadinessGate", instance.readinessRegistration());
            beanFactory.registerSingleton("p2D2HarnessInstanceFilter", instance.registration());
            beanFactory.addBeanPostProcessor(new BeanPostProcessor() {
                @Override
                public Object postProcessAfterInitialization(Object bean, String name) {
                    return bean instanceof HttpFaceInferenceClient client ? timings.decorate(client) : bean;
                }
            });
        });
        return app;
    }

    private static int verifyRuntime(ServletWebServerApplicationContext context, Config config, InferenceTimings timings)
            throws SQLException {
        verifyNodeId(config.nodeId(), context.getEnvironment());
        var server = (TomcatWebServer) context.getWebServer();
        var connector = server.getTomcat().getConnector();
        Object address = connector.getProperty("address");
        int port = server.getPort();
        if (!(address instanceof InetAddress ip) || !LOOPBACK.equals(ip.getHostAddress())
                || server.getTomcat().getService().findConnectors().length != 1
                || port < 1 || port == config.db().port() || port == config.inferenceOrigin().getPort()
                || config.businessPort() != 0 && port != config.businessPort()
                || !(context.getBean(FaceInferenceClient.class) instanceof TimedInferenceClient timed)
                || timed.timings() != timings || !(timed.delegate() instanceof HttpFaceInferenceClient)
                || !timed.isConfigured()
                || context.getBeanProvider(FaceMockShell.class).getIfAvailable() != null
                || context.getBean(FaceAuthAvailability.class).available() != config.faceAuthEnabled()
                || context.getBean(FaceAuthProperties.class).isEnabled() != config.faceAuthEnabled()
                || !context.getBean(FaceRateLimitService.class).hasKey()
                || !context.getBean(FaceTemplateCryptoService.class).hasActiveKey()
                || context.getBean(OptionalRedisService.class).enabled()) {
            throw new IllegalStateException("D2 runtime settings differ");
        }
        var primary = context.getBean("primaryDataSource", HikariDataSource.class);
        var revocation = context.getBean(RevocationProperties.class);
        var store = context.getBeanProvider(DurableRevocationStore.class).getIfAvailable();
        if (context.containsBean("replicaDataSource") || !config.db().url().equals(primary.getJdbcUrl())
                || !config.db().username().equals(primary.getUsername())
                || !config.db().password().equals(primary.getPassword())
                || !"com.mysql.cj.jdbc.Driver".equals(primary.getDriverClassName())
                || primary.getMaximumPoolSize() != config.hikariMaxPoolSize() || primary.getMinimumIdle() != 0
                || primary.getConnectionTimeout() != 5000
                || !"4000".equals(primary.getDataSourceProperties().getProperty("connectTimeout"))
                || !"5000".equals(primary.getDataSourceProperties().getProperty("socketTimeout"))
                || revocation.getMode() != RevocationProperties.Mode.DURABLE_DB_REQUIRED || revocation.isProduction()
                || revocation.isAllowZeroCutoffForTest() || store == null) {
            throw new IllegalStateException("D2 datasource or revocation settings differ");
        }
        try (var connection = primary.getConnection()) {
            FaceP1MySql84TestDb.verifyD2(connection, config.db());
        }
        var checkpoint = store.probeAuthoritativeStore();
        if (checkpoint == null || !checkpoint.isReady() || checkpoint.minValidIatEpochMs() <= 0) {
            throw new IllegalStateException("D2 durable revocation checkpoint is not ready");
        }
        return port;
    }

    static boolean jvmHeapDumpDisabled() {
        try {
            var diagnostics = ManagementFactory.getPlatformMXBean(HotSpotDiagnosticMXBean.class);
            return diagnostics != null && heapDumpDisabled(ManagementFactory.getRuntimeMXBean().getInputArguments(),
                    diagnostics.getVMOption(HEAP_DUMP_OPTION).getValue());
        } catch (RuntimeException | LinkageError unavailable) {
            // Do not report a safe state if the JVM does not expose both checks.
            return false;
        }
    }

    static boolean heapDumpDisabled(List<String> arguments, String effectiveValue) {
        if (!"false".equals(effectiveValue)) return false;
        boolean explicitlyDisabled = false;
        for (String argument : arguments) {
            if (argument.equals("-XX:HeapDumpPath") || argument.startsWith("-XX:HeapDumpPath=")) return false;
            if (argument.equals("-XX:-" + HEAP_DUMP_OPTION)) explicitlyDisabled = true;
            else if (argument.equals("-XX:+" + HEAP_DUMP_OPTION)) explicitlyDisabled = false;
        }
        return explicitlyDisabled;
    }

    static void probeInference(Config config) throws IOException {
        URI origin = inferenceOrigin(config.inferenceOrigin().toString());
        if (origin.getPort() == config.db().port() || origin.getPort() == config.businessPort()) throw invalid();
        var http = HttpClient.newBuilder().proxy(ProxySelector.of(null)).followRedirects(HttpClient.Redirect.NEVER)
                .connectTimeout(Duration.ofMillis(CONNECT_TIMEOUT_MS)).version(HttpClient.Version.HTTP_1_1).build();
        try {
            // Both unauthenticated gates must succeed before the first credential-bearing request.
            var unauthorized = probe(http, origin.resolve("/internal/v1/health"), null);
            if (unauthorized.statusCode() != 401 || unauthorized.body().length != 0
                    || probe(http, origin.resolve("/diag/v1/health"), null).statusCode() != 404) {
                throw probeRejected();
            }
            verifyStatus(probe(http, origin.resolve("/internal/v1/health"), config.inferenceToken()), "UP");
            verifyStatus(probe(http, origin.resolve("/internal/v1/ready"), config.inferenceToken()), "READY");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw probeRejected();
        } catch (IOException | ExecutionException | TimeoutException | RuntimeException failure) {
            throw probeRejected();
        }
    }

    private static HttpResponse<byte[]> probe(HttpClient http, URI uri, String token)
            throws InterruptedException, ExecutionException, TimeoutException {
        var builder = HttpRequest.newBuilder(uri).GET().timeout(PROBE_DEADLINE).header("Accept", "application/json");
        if (token != null) builder.header("X-Face-Internal-Token", token);
        var subscription = new ProbeBody();
        var result = http.sendAsync(builder.build(), ignored -> subscription);
        try {
            // A JDK request timeout alone may stop at response headers.
            return result.get(PROBE_DEADLINE.toMillis(), TimeUnit.MILLISECONDS);
        } finally {
            if (!result.isDone()) {
                result.cancel(true);
                subscription.cancel();
            }
        }
    }

    private static void verifyStatus(HttpResponse<byte[]> reply, String expected) throws IOException {
        var type = reply.headers().allValues("Content-Type");
        var encoding = reply.headers().allValues("Content-Encoding");
        if (reply.statusCode() != 200 || type.size() != 1 || !JSON_MEDIA_TYPE.matcher(type.get(0)).matches()
                || !(encoding.isEmpty() || encoding.size() == 1 && "identity".equalsIgnoreCase(encoding.get(0)))) {
            throw probeRejected();
        }
        JsonNode body = JSON.readTree(StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(reply.body())).toString());
        if (body == null || !body.isObject() || body.size() != 1 || !body.path("status").isTextual()
                || !expected.equals(body.path("status").textValue())) throw probeRejected();
    }

    private static IOException probeRejected() {
        return new IOException("D2_INFERENCE_CONTRACT_REJECTED");
    }

    private static final class ProbeBody implements HttpResponse.BodySubscriber<byte[]> {
        private final byte[] bytes = new byte[1024];
        private final CompletableFuture<byte[]> result = new CompletableFuture<>();
        private Flow.Subscription active;
        private int size;

        @Override public CompletableFuture<byte[]> getBody() { return result; }

        @Override public synchronized void onSubscribe(Flow.Subscription next) {
            if (active != null || result.isDone()) next.cancel();
            else {
                active = next;
                next.request(1);
            }
        }

        @Override public synchronized void onNext(List<ByteBuffer> chunks) {
            if (result.isDone()) return;
            for (ByteBuffer chunk : chunks) {
                int count = chunk.remaining();
                if (count > bytes.length - size) {
                    cancel();
                    return;
                }
                chunk.get(bytes, size, count);
                size += count;
            }
            active.request(1);
        }

        @Override public synchronized void onComplete() { result.complete(Arrays.copyOf(bytes, size)); }

        @Override public synchronized void onError(Throwable ignored) { result.completeExceptionally(probeRejected()); }

        synchronized void cancel() {
            result.completeExceptionally(probeRejected());
            if (active != null) active.cancel();
        }
    }

    private enum Purpose { ENROLL, UPDATE, LOGIN, OTHER }
    private enum Action { TURN_LEFT, TURN_RIGHT, OTHER }
    private enum Outcome { SUCCESS, REJECTED, UNAVAILABLE, ERROR }
    private record Timing(Purpose purpose, Action expectedAction, int frameCount, long elapsedMs,
                          Outcome outcome, boolean timedOut) {}

    /** Fixed-size storage of discrete observations only. Never retains a frame, vector, identifier or exception. */
    static final class InferenceTimings {
        private static final int MAX_SAMPLES = 4096;
        private static final Pattern LOWER_HEX_HMAC = Pattern.compile("[0-9a-f]{64}");
        private final List<Timing> samples = new ArrayList<>();
        private long droppedCount;

        FaceInferenceClient decorate(FaceInferenceClient delegate) {
            return new TimedInferenceClient(delegate, this);
        }

        private synchronized void record(Timing sample) {
            if (samples.size() < MAX_SAMPLES) samples.add(sample);
            else if (droppedCount != Long.MAX_VALUE) droppedCount++;
        }

        private synchronized Snapshot snapshot() {
            return new Snapshot(List.copyOf(samples), droppedCount);
        }

        void serve(HarnessInstance instance, String digest, HttpServletRequest request,
                   HttpServletResponse response) throws IOException {
            response.setHeader("Cache-Control", "no-store");
            if (!"GET".equals(request.getMethod()) || request.getQueryString() != null) {
                response.setStatus(404);
                return;
            }
            String nonce = HarnessInstance.singleHeader(request, "X-D2-Nonce");
            String auth = HarnessInstance.singleHeader(request, "X-D2-Authorization");
            if (nonce == null || !PROOF_VALUE.matcher(nonce).matches()
                    || auth == null || !LOWER_HEX_HMAC.matcher(auth).matches()) {
                response.setStatus(401);
                return;
            }
            var reply = new LinkedHashMap<String, Object>();
            try {
                String message = String.join("\n", "D2-TIMING-REQUEST-V1", nonce, instance.instanceId, digest);
                if (!MessageDigest.isEqual(instance.sign(message).getBytes(StandardCharsets.US_ASCII),
                        auth.getBytes(StandardCharsets.US_ASCII))) {
                    response.setStatus(401);
                    return;
                }
                Snapshot snapshot = snapshot();
                List<Timing> values = snapshot.samples();
                long[] durations = values.stream().mapToLong(Timing::elapsedMs).sorted().toArray();
                int count = durations.length;
                var byPurpose = new LinkedHashMap<String, Object>();
                long timeouts = 0;
                var breakdown = new ArrayList<String>();
                for (Purpose purpose : Purpose.values()) {
                    long observationCount = values.stream().filter(sample -> sample.purpose() == purpose).count();
                    long timeoutCount = values.stream().filter(sample -> sample.purpose() == purpose
                            && sample.timedOut()).count();
                    byPurpose.put(purpose.name(), Map.of("count", observationCount, "timeoutCount", timeoutCount));
                    breakdown.add(purpose.name() + "=" + observationCount + "," + timeoutCount);
                    timeouts += timeoutCount;
                }
                long p50 = quantile(durations, 50);
                long p95 = quantile(durations, 95);
                long max = quantile(durations, 100);
                reply.put("instanceId", instance.instanceId);
                reply.put("configDigest", digest);
                reply.put("sampleCount", count);
                reply.put("droppedCount", snapshot.droppedCount());
                reply.put("timeoutCount", timeouts);
                reply.put("p50Ms", p50);
                reply.put("p95Ms", p95);
                reply.put("maxMs", max);
                reply.put("byPurpose", byPurpose);
                String signed = String.join("\n", "D2-TIMING-RESPONSE-V1", nonce, instance.instanceId, digest,
                        Integer.toString(count), Long.toString(snapshot.droppedCount()), Long.toString(timeouts),
                        Long.toString(p50), Long.toString(p95), Long.toString(max), String.join("\n", breakdown));
                reply.put("proof", instance.sign(signed));
            } catch (GeneralSecurityException failure) {
                response.setStatus(503);
                return;
            }
            byte[] body = JSON.writeValueAsBytes(reply);
            response.setContentType("application/json");
            response.setContentLength(body.length);
            response.getOutputStream().write(body);
        }

        private static long quantile(long[] ordered, int percent) {
            return ordered.length == 0 ? 0 : ordered[(ordered.length * percent + 99) / 100 - 1];
        }

        private record Snapshot(List<Timing> samples, long droppedCount) {}
    }

    private record TimedInferenceClient(FaceInferenceClient delegate, InferenceTimings timings)
            implements FaceInferenceClient {
        @Override public boolean isConfigured() { return delegate.isConfigured(); }

        @Override
        public FaceInferenceResult analyze(String purpose, String expectedAction, List<byte[]> frames) {
            long started = System.nanoTime();
            Outcome outcome = Outcome.ERROR;
            try {
                FaceInferenceResult result = delegate.analyze(purpose, expectedAction, frames);
                outcome = Outcome.SUCCESS;
                return result;
            } catch (FaceAuthException failure) {
                outcome = failure.code() == FaceErrorCode.FACE_SERVICE_UNAVAILABLE ? Outcome.UNAVAILABLE
                        : Outcome.REJECTED;
                throw failure;
            } finally {
                long elapsed = Math.max(0, System.nanoTime() - started);
                // The production boundary intentionally does not expose the specific transport failure cause.
                boolean atDeadline = outcome == Outcome.UNAVAILABLE
                        && elapsed >= TimeUnit.MILLISECONDS.toNanos(READ_TIMEOUT_MS);
                timings.record(new Timing(safePurpose(purpose), safeAction(expectedAction),
                        frames == null ? 0 : Math.min(frames.size(), 9), (elapsed + 999_999) / 1_000_000,
                        outcome, atDeadline));
            }
        }

        private static Purpose safePurpose(String value) {
            if ("ENROLL".equals(value)) return Purpose.ENROLL;
            if ("UPDATE".equals(value)) return Purpose.UPDATE;
            if ("LOGIN".equals(value)) return Purpose.LOGIN;
            return Purpose.OTHER;
        }

        private static Action safeAction(String value) {
            if ("TURN_LEFT".equals(value)) return Action.TURN_LEFT;
            if ("TURN_RIGHT".equals(value)) return Action.TURN_RIGHT;
            return Action.OTHER;
        }
    }
}
